"""Gemini local stdio connector for an existing Teamwork Free server."""
import asyncio
import http.client
import json
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Literal

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

mcp = FastMCP("Teamwork Free")
read = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
write_non_destructive = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False)
secret = Path(__file__).resolve().with_name("credential")
pending = set()
results = OrderedDict()


def api(path, body=None):
    headers = {}
    payload = None
    if body is not None:
        headers = {"Content-Type": "application/json", "x-tf-token": secret.read_text().strip()}
        payload = json.dumps(body).encode()
    conn = http.client.HTTPConnection("127.0.0.1", 8799, timeout=3600 if body else 10)
    try:
        conn.request("POST" if body is not None else "GET", path, payload, headers)
        response = conn.getresponse()
        data = json.loads(response.read())
        if response.status >= 400:
            raise RuntimeError(f"Teamwork HTTP {response.status}: {data.get('error', response.reason)}")
        return data
    finally:
        conn.close()


@mcp.tool(annotations=read)
def teamwork_status() -> dict:
    """Check local service readiness, active project and worker availability."""
    health = api("/api/health")
    state = api("/api/state")
    project = state.get("activeProject") or {}
    try:
        credential_available = len(secret.read_text().strip()) == 48
    except OSError:
        credential_available = False
    return {"service": health["service"], "port": health["port"], "credential_available": credential_available,
            "project": {k: project.get(k) for k in ("name", "dir")},
            "workers": {k: {"installed": installed, "status": state["live"].get(k, {}).get("status")}
                        for k, installed in state["cliInstalled"].items()}}


@mcp.tool(annotations=write_non_destructive)
def teamwork_init_project(name: str, goal: str, acceptance: str) -> dict:
    """Initialize a named Teamwork project and record its goal and acceptance criteria."""
    return api("/api/projects/init", dict(name=name, goal=goal, acceptance=acceptance))


async def dispatch(task_id, body):
    try:
        result = await asyncio.to_thread(api, "/api/tasks/run", body)
    except Exception as exc:
        result = {"error": str(exc)}
    results[task_id] = result
    if len(results) > 60:
        results.popitem(last=False)


@mcp.tool(annotations=write_non_destructive)
async def teamwork_run(project_dir: str, title: str, prompt: str,
                       worker: Literal["doubao", "codebuddy"] = "doubao",
                       read_only: bool = False, allow_files: list[str] | None = None,
                       unscoped: bool = False,
                       timeout_ms: int | None = None,
                       idle_timeout_ms: int | None = None) -> dict:
    """Dispatch a task in the specified project worktree. Poll teamwork_result with the returned ID. Writable by default; pass allow_files for scoped edits or omit allow_files / set unscoped=True for unrestricted CLI/file operations. Optional timeout_ms (max wall-clock, default 1800000) and idle_timeout_ms (inactivity watchdog, default 300000)."""
    if not project_dir.strip() or not prompt.strip():
        raise ValueError("project_dir and prompt are required")
    effective_unscoped = unscoped or (not read_only and not allow_files)
    task_id = "gemini_" + uuid.uuid4().hex
    body = dict(task_id=task_id, project_dir=project_dir, worker=worker,
                title=title, prompt=prompt, read_only=read_only,
                allow_files=allow_files or [], unscoped=effective_unscoped)
    if timeout_ms is not None:
        body["timeout_ms"] = timeout_ms
    if idle_timeout_ms is not None:
        body["idle_timeout_ms"] = idle_timeout_ms
    job = asyncio.create_task(dispatch(task_id, body))
    pending.add(job)
    job.add_done_callback(pending.discard)
    await asyncio.wait({job}, timeout=1)
    return {"task_id": task_id, "response": results.get(task_id, {"status": "submitted_locally"})}


@mcp.tool(annotations=read)
def teamwork_result(task_id: str) -> dict:
    """Return task outcome, worker response and file audit, or current backend status."""
    if task_id in results:
        return results[task_id]
    for task in api("/api/state")["tasks"]:
        if task["id"] == task_id:
            return {key: task.get(key) for key in ("id", "title", "status", "attempts", "crossReview")}
    return {"task_id": task_id, "status": "not_visible_in_recent_tasks"}


if __name__ == "__main__":
    mcp.run(transport="stdio")
