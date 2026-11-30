import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCommandForDisplay, runCliProcess } from '../scripts/core/process.mjs';
import { saveStateAtomic } from '../scripts/core/state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'scripts', 'server.mjs');

const PORT = 18995;
const HOST = '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;
const HEALTH_TIMEOUT_MS = 20000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-stability-'));
  const dataDir = path.join(root, 'data');
  const projectsRoot = path.join(root, 'projects');
  fs.mkdirSync(projectsRoot, { recursive: true });
  return { root, dataDir, projectsRoot };
}

function startServer(sandbox) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TEAMWORK_FREE_PORT: String(PORT),
      TEAMWORK_FREE_DATA_DIR: sandbox.dataDir,
      TEAMWORK_FREE_PROJECTS_ROOT: sandbox.projectsRoot,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const logs = { stdout: '', stderr: '', exited: false, code: null };
  child.stdout.on('data', (chunk) => {
    logs.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    logs.stderr += chunk.toString('utf8');
  });
  child.on('exit', (code, signal) => {
    logs.exited = true;
    logs.code = code ?? signal;
  });
  return { child, logs };
}

function tail(text, max = 1200) {
  const trimmed = (text || '').trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed || '(空)';
}

async function waitForHealth(server) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.logs.exited) {
      throw new Error(
        `server.mjs 在健康检查前退出 (code=${server.logs.code})\n` +
          `stdout: ${tail(server.logs.stdout)}\nstderr: ${tail(server.logs.stderr)}`
      );
    }
    try {
      const res = await fetch(`${BASE_URL}/api/health`, { headers: { Connection: 'close' } });
      if (res.ok) return res.json();
    } catch {
      // not ready
    }
    await sleep(100);
  }
  throw new Error(`等待 ${BASE_URL}/api/health 超时；stderr: ${tail(server.logs.stderr)}`);
}

async function stopServer(server) {
  if (!server || server.logs.exited) return;
  const exited = new Promise((resolve) => server.child.once('exit', resolve));
  const timeout = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), ms);
      exited.then(() => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  server.child.kill('SIGTERM');
  const timedOut = await timeout(SHUTDOWN_TIMEOUT_MS);
  if (timedOut && !server.logs.exited) {
    server.child.kill('SIGKILL');
    await timeout(2000);
  }
}

async function postJson(endpoint, body, token) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tf-token': token },
    body: JSON.stringify(body)
  });
  const raw = await res.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { error: raw };
  }
  return { status: res.status, body: data };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidsGone(pids, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !processAlive(pid))) return true;
    await sleep(100);
  }
  return pids.every((pid) => !processAlive(pid));
}

/**
 * Send a raw HTTP request and require the server to close the socket. We do not
 * require a 413 response: the contract is "reject + destroy immediately".
 */
function expectConnectionDestroyed(headers, bodyParts = []) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(PORT, HOST);
    const startedAt = Date.now();
    let finished = false;
    const done = (err) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(Date.now() - startedAt);
    };
    socket.setTimeout(5000, () => done(new Error('服务端未在 5s 内断开超限请求')));
    socket.on('connect', () => {
      socket.write(headers);
      for (const part of bodyParts) {
        try {
          socket.write(part);
        } catch {
          // EPIPE is expected once the server destroys the socket.
        }
      }
    });
    socket.on('close', () => done());
    socket.on('error', (err) => {
      if (['ECONNRESET', 'EPIPE'].includes(err.code)) done();
      else done(err);
    });
  });
}

test('stability boundaries: prompt guard, body cutoff, process-tree reap, task archival', async (t) => {
  const sandbox = makeSandbox();
  let server = null;
  try {
    server = startServer(sandbox);
    await waitForHealth(server);
    const token = fs.readFileSync(path.join(sandbox.dataDir, 'secret'), 'utf8').trim();

    await t.test('prompt 缺失或空白时返回 400，不启动任何 CLI', async () => {
      const missing = await postJson(
        '/api/tasks/run',
        { worker: 'doubao', title: 'missing prompt', allow_files: 'src/', project_dir: sandbox.projectsRoot },
        token
      );
      assert.equal(missing.status, 400, JSON.stringify(missing.body));
      assert.match(missing.body.error, /prompt/i);

      const blank = await postJson(
        '/api/tasks/run',
        {
          worker: 'doubao',
          title: 'blank prompt',
          allow_files: 'src/',
          project_dir: sandbox.projectsRoot,
          prompt: '   \n\t  '
        },
        token
      );
      assert.equal(blank.status, 400, JSON.stringify(blank.body));
      assert.match(blank.body.error, /prompt/i);
    });

    await t.test('非法 JSON 请求体返回 400 而非 500', async () => {
      const res = await fetch(`${BASE_URL}/api/tasks/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tf-token': token },
        body: '{"prompt":'
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error || '', /Invalid JSON/i);
    });

    await t.test('Content-Length 超过上限时立即断开连接', async () => {
      const oversized = MAX_BODY_BYTES + 1024;
      const headers =
        `POST /api/tasks/run HTTP/1.1\r\n` +
        `Host: ${HOST}:${PORT}\r\n` +
        `x-tf-token: ${token}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${oversized}\r\n` +
        `Connection: close\r\n\r\n`;
      const elapsed = await expectConnectionDestroyed(headers, ['{']);
      assert.ok(elapsed < 4000, `应在 4s 内断开，实际 ${elapsed}ms`);
    });

    await t.test('流式 chunked 超过上限时断开连接，服务仍健康', async () => {
      const chunk = 'a'.repeat(1_100_000);
      const chunked =
        `POST /api/tasks/run HTTP/1.1\r\n` +
        `Host: ${HOST}:${PORT}\r\n` +
        `x-tf-token: ${token}\r\n` +
        `Content-Type: application/json\r\n` +
        `Transfer-Encoding: chunked\r\n` +
        `Connection: close\r\n\r\n`;
      const parts = [];
      for (let i = 0; i < 4; i++) {
        parts.push(`${Buffer.byteLength(chunk).toString(16)}\r\n${chunk}\r\n`);
      }
      const elapsed = await expectConnectionDestroyed(chunked, parts);
      assert.ok(elapsed < 4000, `应在 4s 内断开，实际 ${elapsed}ms`);

      const health = await fetch(`${BASE_URL}/api/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true, service: 'teamwork-free', port: PORT });
    });

    await t.test('看板展示命令由真实 argv 生成：sessionId 为空时不伪造 --resume', () => {
      const noResume = formatCommandForDisplay(
        'doubao',
        ['-C', '/tmp/project', '--model', 'free-model', '-p', 'secret prompt'],
        'secret prompt'
      );
      assert.equal(noResume, '$ doubao -C /tmp/project --model free-model -p "<任务指令>"');
      assert.equal(noResume.includes('--resume'), false);

      const withResume = formatCommandForDisplay(
        'doubao',
        ['-C', '/tmp/project', '--resume', 'session-abc', '-p', 'secret prompt'],
        'secret prompt'
      );
      assert.match(withResume, /--resume session-abc/);
      assert.equal(withResume.includes('…'), false, '展示命令不得截断 sessionId 或伪造省略号');
      assert.equal(withResume.includes('secret prompt'), false, 'prompt 必须脱敏');
    });

    await t.test('timeout_ms / idle_timeout_ms 非法参数返回 400', async () => {
      const dummyProject = path.join(sandbox.projectsRoot, 'timeout-check');
      fs.mkdirSync(dummyProject, { recursive: true });

      const badIdle = await postJson(
        '/api/tasks/run',
        {
          worker: 'doubao',
          title: 'bad idle',
          read_only: true,
          project_dir: dummyProject,
          prompt: 'hello',
          timeout_ms: 10000,
          idle_timeout_ms: 20000
        },
        token
      );
      assert.equal(badIdle.status, 400, JSON.stringify(badIdle.body));
      assert.match(badIdle.body.error || '', /idle_timeout_ms/i);

      const overMax = await postJson(
        '/api/tasks/run',
        {
          worker: 'doubao',
          title: 'over max',
          read_only: true,
          project_dir: dummyProject,
          prompt: 'hello',
          timeout_ms: 3_600_000
        },
        token
      );
      assert.equal(overMax.status, 400, JSON.stringify(overMax.body));
      assert.match(overMax.body.error || '', /timeout_ms/i);
    });

    await t.test('进程超时杀整个进程组：忽略 SIGTERM 的孙子进程也会在 reject 前被 SIGKILL 清理完成', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-proc-tree-'));
      let pids = [];
      try {
        const script = path.join(dir, 'tree.js');
        const pidFile = path.join(dir, 'pids.txt');
        fs.writeFileSync(
          script,
          `'use strict';
const fs = require('node:fs');
const { spawn } = require('node:child_process');
process.on('SIGTERM', () => {});
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
fs.writeFileSync(process.argv[2], process.pid + ' ' + grandchild.pid);
setInterval(() => {}, 1000);
`,
          'utf8'
        );

        await assert.rejects(
          runCliProcess({
            bin: process.execPath,
            args: [script, pidFile],
            cwd: dir,
            timeoutMs: 1200,
            timeoutMessage: 'tree timeout'
          }),
          (err) => {
            assert.match(err.message, /tree timeout/);
            assert.equal(err.code, 'max_timeout');
            return true;
          }
        );

        pids = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
        assert.equal(pids.length, 2, '必须记录父进程与孙子进程 PID');
        assert.ok(Number.isInteger(pids[0]) && Number.isInteger(pids[1]));

        const gone = await waitForPidsGone(pids, 1000);
        assert.equal(gone, true, `父进程/孙子进程未被清理: ${pids.map((pid) => `${pid}=${processAlive(pid)}`).join(', ')}`);
      } finally {
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // already reaped
          }
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await t.test('静默进程触发空闲超时 (idle_timeout)', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-idle-'));
      try {
        await assert.rejects(
          runCliProcess({
            bin: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            cwd: dir,
            timeoutMs: 5000,
            idleTimeoutMs: 400,
            idleTimeoutMessage: 'idle watchdog fired'
          }),
          (err) => {
            assert.match(err.message, /idle watchdog fired/);
            assert.equal(err.code, 'idle_timeout');
            assert.ok(err.elapsedMs < 3500, `应在远早于总超时前触发空闲超时，实际 ${err.elapsedMs}ms`);
            return true;
          }
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await t.test('持续有效输出能越过空闲阈值，但仍受总上限 (max_timeout) 约束', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-max-cap-'));
      try {
        await assert.rejects(
          runCliProcess({
            bin: process.execPath,
            args: [
              '-e',
              'let i = 0; setInterval(() => console.log(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "tick-" + (++i) } } })), 150);'
            ],
            cwd: dir,
            timeoutMs: 1200,
            idleTimeoutMs: 450,
            timeoutMessage: 'max cap reached',
            idleTimeoutMessage: 'unexpected idle timeout'
          }),
          (err) => {
            assert.match(err.message, /max cap reached/);
            assert.equal(err.code, 'max_timeout');
            assert.ok(err.elapsedMs >= 1000, `应越过 450ms 空闲阈值并在总上限触发，实际 ${err.elapsedMs}ms`);
            return true;
          }
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await t.test('纯空白、ANSI 控制字符与已知心跳事件无法续命，仍触发空闲超时', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-heartbeat-'));
      try {
        await assert.rejects(
          runCliProcess({
            bin: process.execPath,
            args: [
              '-e',
              'const lines = ["   ", "\\x1b[32m   \\x1b[0m", JSON.stringify({ type: "ping" }), JSON.stringify({ type: "heartbeat" })]; let i = 0; setInterval(() => console.log(lines[i++ % lines.length]), 120);'
            ],
            cwd: dir,
            timeoutMs: 4000,
            idleTimeoutMs: 450,
            idleTimeoutMessage: 'heartbeat cannot reset idle'
          }),
          (err) => {
            assert.match(err.message, /heartbeat cannot reset idle/);
            assert.equal(err.code, 'idle_timeout');
            assert.ok(err.elapsedMs < 3000, `心跳/空白不应续命到总超时，实际 ${err.elapsedMs}ms`);
            return true;
          }
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  } finally {
    await stopServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});

test('state.json 只保留最近 50 条完结任务，活跃任务不受影响', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-archive-'));
  try {
    const now = Date.now();
    const active = { id: 'tf_active', status: 'running', updatedAt: new Date(now + 1000).toISOString() };
    const terminal = [];
    for (let i = 0; i < 60; i++) {
      terminal.push({
        id: `tf_done_${i}`,
        status: i % 2 === 0 ? 'passed' : 'error',
        updatedAt: new Date(now - i * 1000).toISOString()
      });
    }
    const state = {
      activeProject: null,
      projects: [],
      workers: {},
      tasks: [active, ...terminal],
      updatedAt: new Date().toISOString()
    };
    const stateFile = path.join(dir, 'state.json');

    saveStateAtomic(stateFile, state);

    // In-memory state is untouched; only the persisted JSON is trimmed.
    assert.equal(state.tasks.length, 61, '内存任务列表不应被裁剪');
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.tasks.length, 51, '持久化后应为 50 条完结 + 1 条活跃');
    assert.ok(persisted.tasks.some((task) => task.id === 'tf_active'), '活跃任务必须保留');

    const persistedTerminal = persisted.tasks.filter((task) => task.status !== 'running');
    assert.equal(persistedTerminal.length, 50);
    const terminalIds = new Set(persistedTerminal.map((task) => task.id));
    for (let i = 50; i < 60; i++) {
      assert.equal(terminalIds.has(`tf_done_${i}`), false, `最旧的 tf_done_${i} 应被裁掉`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
