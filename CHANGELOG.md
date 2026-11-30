# 更新说明（Changelog）

## [1.1.0] - 2026-12-01

### 变更内容

- **豆包 CLI 非只读模式支持全放行执行**（`scripts/adapters/doubao.mjs`）
  - 非只读任务（`readOnly === false`）改用 `--dangerously-bypass-approvals-and-sandbox`（与 `--permission-mode` 互斥），解除豆包在后台非交互模式下执行删除（`rm`）等高风险 CLI 操作时的自动拦截。
  - 只读任务与只读交叉审查（`readOnly === true`）仍保留 `--permission-mode ask_risky`，维持只读审查安全边界。
- **CodeBuddy CLI 非只读模式补齐终端执行权限**（`scripts/adapters/codebuddy.mjs`、`scripts/server.mjs`）
  - 非只读任务默认 `--tools` 白名单由 `Read,Write,Edit,Glob,Grep` 扩展为 `Bash,Read,Write,Edit,Glob,Grep`（保留 `--permission-mode bypassPermissions`），支持执行本机 CLI 命令；只读模式仍保持物理只读 `--tools Read,Glob,Grep`。
- **双层超时机制与进程组无竞态回收**（`scripts/core/process.mjs`、`scripts/adapters/*.mjs`、`scripts/server.mjs`、`scripts/tf.mjs`、`mcp/teamwork_mcp.py`、`tests/stability.test.mjs`）
  - 新增 **5 分钟空闲超时（`idleTimeoutMs = 300000`）+ 30 分钟总时长上限（`maxTimeoutMs = 1800000`）**，替代原有的 240s 固定一刀切超时。
  - 仅有效输出（非空文本、有效 stderr、工具事件）可重置空闲计时器；纯空白、ANSI 控制字符与已知心跳事件（`ping`/`heartbeat` 等）不会续命。
  - 支持任务级参数（`timeout_ms` / `idle_timeout_ms`）→ 服务级环境变量（`TEAMWORK_CLI_TIMEOUT_MS` / `TEAMWORK_CLI_IDLE_TIMEOUT_MS`）→ 默认值三级优先级，并统一校验正整数、`idle <= max` 且 `timeout_ms <= 3540000`（为 MCP 3600s 超时预留余量）。
  - 修复超时回收竞态：`SIGTERM → 2s → SIGKILL` 等整组进程彻底退出后再 reject，确保 worker 释放与 worktree 清理安全无残留；API 错误响应新增 `timeout_reason`（`idle_timeout` / `max_timeout`）、`elapsed_ms` 与 `idle_ms`。
- **并入 Gemini MCP 连接器与使用说明**（`mcp/teamwork_mcp.py`、`mcp/requirements.txt`、`mcp/README.md`、`.gitignore`）
  - 将原独立维护的 Gemini 本地 stdio MCP 连接器正式并入仓库 `mcp/` 目录（不包含本地 `credential` 凭据，且已在 `.gitignore` 中忽略 `mcp/credential` 与 `mcp/venv/`）。
  - `teamwork_run` 默认将 `read_only` 由 `True` 调整为 `False`，新增 `unscoped: bool = False` 参数。
  - 移除 `Editing requires allow_files` 强制拦截：当 `read_only=False` 且未传入 `allow_files` 时自动以 `unscoped=True` 透传给后端；若显式传入 `allow_files` 仍保留项目内文件锁审计，显式传入 `read_only=True` 仍保持只读模式。
  - 为 `teamwork_status`、`teamwork_result`、`teamwork_run`、`teamwork_init_project` 显式声明 `ToolAnnotations(..., destructiveHint=False)`，消除因缺省 `destructiveHint=true` 导致的频繁破坏性操作确认提示。
  - 补充 `mcp/README.md` 与 `mcp/requirements.txt`，完整说明安装、凭据同步、客户端注册、工具参数及排障方式。
- **主文档同步**（`README.md`）
  - 更新豆包 CLI 参数契约、目录结构说明，新增「Gemini MCP 连接器」章节。

### 实机验证记录

- 已通过 `install.sh` 同步至运行副本 `~/.gemini/config/skills/teamwork-free` 并重启 `127.0.0.1:8799` 后端服务。
- 已实测通过 MCP 派发豆包在 `/Users/puupxxp/Downloads` 下创建 `hello_world.txt` 并执行 `rm -f` 删除及 `ls` 核验（均执行成功，无越权报错）。

### 升级说明

1. 同步后端安装副本：
   ```bash
   bash /Users/puupxxp/teamwork_projects/teamwork-free/install.sh
   ```
2. 重启 8799 端口上的后端服务：
   ```bash
   lsof -tiTCP:8799 -sTCP:LISTEN | xargs kill
   sleep 1 && node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs status
   ```
3. 如使用独立安装的 Gemini MCP 连接器，同步 `mcp/teamwork_mcp.py` 至 `~/.local/share/teamwork-free-mcp/teamwork_mcp.py` 后重启/重连客户端生效。

---

## [1.0.0] - 2026-11-29

- 初始开源版本：双免费模型（豆包 DeepSeek V4.1 Flash + CodeBuddy 混元 4 Flash Free）协同编码、git worktree 并发隔离、只读交叉初审、两振升级 Codex 救援、本地实时可视化看板及全套安全与稳定性回归测试。
