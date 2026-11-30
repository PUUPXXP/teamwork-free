# Teamwork Free Gemini MCP 连接器

`mcp/teamwork_mcp.py` 是 Teamwork Free 的本地 stdio MCP（Model Context Protocol）连接器，用于让 Gemini 桌面端或其他支持 stdio MCP 的客户端直接向本机 `127.0.0.1:8799` 上的 Teamwork Free 服务派单、查询状态与获取执行结果。

## 前置条件

1. 已安装并启动 Teamwork Free 后端服务（默认监听 `http://127.0.0.1:8799`）：
   ```bash
   node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs status
   ```
2. 本机已安装 Python 3.10+。

## 安装与配置

### 1. 创建虚拟环境并安装依赖

既可以直接在仓库的 `mcp/` 目录下运行，也可以同步到独立安装目录（如 `~/.local/share/teamwork-free-mcp`）：

```bash
# 示例：使用独立目录运行
MCP_DIR="$HOME/.local/share/teamwork-free-mcp"
mkdir -p "$MCP_DIR"
cp /Users/puupxxp/teamwork_projects/teamwork-free/mcp/teamwork_mcp.py "$MCP_DIR/"
cp /Users/puupxxp/teamwork_projects/teamwork-free/mcp/requirements.txt "$MCP_DIR/"

python3 -m venv "$MCP_DIR/venv"
"$MCP_DIR/venv/bin/pip" install -r "$MCP_DIR/requirements.txt"
```

### 2. 配置派单凭据（`credential`）

连接器会自动读取与 `teamwork_mcp.py` 同目录下的 `credential` 文件（48 位 hex 写令牌），内容必须与当前运行中后端服务的 `data/secret` 一致：

```bash
cp ~/.gemini/config/skills/teamwork-free/data/secret "$MCP_DIR/credential"
chmod 600 "$MCP_DIR/credential"
```

> **安全提示**：`credential` 已被加入 `.gitignore`，严禁将凭据文件提交到 Git 仓库。

### 3. 在 MCP 客户端中注册

以 stdio 方式配置启动命令：

- **Command**：`~/.local/share/teamwork-free-mcp/venv/bin/python`
- **Args**：`["~/.local/share/teamwork-free-mcp/teamwork_mcp.py"]`

修改 `teamwork_mcp.py` 后，需重连或重启客户端使新代码生效。

## 工具说明

连接器对外暴露 4 个 MCP 工具（均已显式设置 `destructiveHint=False`）：

| 工具名 | 作用 | 主要参数 |
| :--- | :--- | :--- |
| `teamwork_status` | 检查 `8799` 服务连通性、凭据可用状态、当前项目与各 worker 状态 | 无 |
| `teamwork_init_project` | 初始化 Teamwork 项目并记录目标与验收标准 | `name`, `goal`, `acceptance` |
| `teamwork_run` | 向指定 worker 派发任务并返回 `task_id` | `project_dir`, `title`, `prompt`, `worker` (`"doubao"` \| `"codebuddy"`, 默认 `"doubao"`), `read_only` (默认 `False`), `allow_files` (可选), `unscoped` (默认 `False`) |
| `teamwork_result` | 根据 `task_id` 查询任务执行结果、worker 回复与文件变更审计 | `task_id` |

### `teamwork_run` 权限模式说明

- **默认无锁可写模式**：不传 `read_only` 与 `allow_files` 时，`read_only=False` 且自动透传 `unscoped=True`，允许豆包在非只读模式下执行 CLI 与文件操作（需配合后端 `scripts/adapters/doubao.mjs` 的全放行模式）。
- **项目内文件锁模式**：传入 `allow_files=["src/foo.js"]`（且 `unscoped=False`）时，保留 Teamwork 的文件归属审计与越权拦截。
- **只读模式**：显式传入 `read_only=True` 时，后端注入只读红线约束，豆包以 `--permission-mode ask_risky` 执行。

## 常见问题

- **`credential_available: false`**：检查同目录 `credential` 文件是否存在且为 48 位十六进制字符串。
- **`Teamwork HTTP 403: 写操作鉴权失败`**：`credential` 与当前运行中后端服务的 `data/secret` 不一致，重新拷贝当前服务的 `data/secret` 覆盖 `credential` 即可。
- **修改 `teamwork_mcp.py` 后未生效**：stdio MCP 进程常驻内存，修改脚本后需重连 MCP 连接器或重启客户端。
