<div align="center">

# Teamwork Free

**A zero-cost, multi-agent engineering team for your terminal — Antigravity commands, two free CLIs build, cross-review, and escalate only when needed.**

[![MIT License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-green)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen)
![¥0 Free Models](https://img.shields.io/badge/Models-%C2%A50%20Free-blue)

**中文**：以 Antigravity 为总指挥官，调度豆包与 CodeBuddy 两大免费 CLI 协同编码、交叉初审、两振兜底，并在本地实时作战台全程可视化的多智能体工程工作流。

</div>

---

## 目录

- [为什么做 Teamwork Free？](#为什么做-teamwork-free)
- [核心特性](#核心特性)
- [协同工作流架构](#协同工作流架构)
- [环境前置准备](#环境前置准备)
- [一键安装](#一键安装)
- [使用指南](#使用指南)
- [Gemini MCP 连接器](#gemini-mcp-连接器)
- [环境变量与模型配置](#环境变量与模型配置)
- [实时可视化看板预览](#实时可视化看板预览)
- [安全边界与诚实声明](#安全边界与诚实声明)
- [目录结构与安全设计](#目录结构与安全设计)
- [开源协议](#开源协议)

---

## 为什么做 Teamwork Free？

单智能体把「需求拆解 + 编码 + 单测 + 文档 + 审查 + 终审」全部塞进一条会话，会迅速撞上三堵墙：

1. **上下文膨胀**：一个智能体既写代码又写文档又做审查，对话历史越滚越长，注意力被稀释，后期回答开始前后矛盾、遗漏契约。
2. **Token 昂贵**：全程使用高价模型，长上下文 + 多轮返工的账单呈指数增长；更糟的是「用贵模型做只读挑刺」这类低价值消耗。
3. **普通路由把 CLI 阉割成纯文本**：常见的多模型「路由/聚合」方案只做文本转发，丢掉了原生 CLI 的工具调用、权限开关、会话恢复（`--resume`）与流式输出——智能体退化成一个没有手脚的聊天框。

Teamwork Free 换了一种做法：

- **角色拆分、各司其职**：Antigravity 只做指挥与终审，不亲自下场写每一行代码；编码与文档交给两个**免费** CLI 并行处理，天然隔离上下文。
- **免费模型锁死**：核心工作由豆包 `DeepSeek V4.1 Flash` 与 CodeBuddy `混元 4 Flash Free` 承担，模型 ID 外置在 `scripts/config/models.json`，但启动时用**内置免费白名单**硬校验（仅 `free_tier_verified: true` 且命中白名单前缀才允许启动），credit 为 0，成本锁死在 ¥0。
- **保留原生 CLI 能力**：通过 `stream-json` 直连真实 CLI，完整保留工具调用、文件权限控制、原会话续跑与实时流式输出，看板里能看到每一个工具调用与思考过程。
- **该省省、该花花**：只有两个免费模型连续两次返工都没过（「两振未过」）时，才升级到 Codex CLI 攻坚兜底。

---

## 核心特性

- **指挥官 Antigravity 统筹**：负责需求访谈、里程碑拆解、文件独占锁分配、真实测试执行与终审裁决（`verdict`），不越俎代庖。
- **双免费模型零成本锁死**：豆包 `person-deepseek-v4-1-flash-261017`（DeepSeek V4.1 Flash，默认 `--effort high`）负责核心逻辑与单测；CodeBuddy `hy4flash-free`（混元 4 Flash Free，`credit: 0`）负责文档、只读探路与脚手架。模型 ID 统一放在 `scripts/config/models.json`，启动时强制校验 `free_tier_verified: true` 且命中源码内置的免费 ID/前缀白名单；配置成付费档会直接拒绝启动（`exit 1`），无法用改 JSON 的方式绕过。
- **终审硬门禁**：`verdict --outcome passed` 必须已有 `task.crossReview`（交叉初审记录），否则返回 `409`；只有显式 `force: true` / `--force` 才允许跳过。`init-project --test-cmd "<命令>"` 会把验收命令持久化到项目状态与 `.teamwork/BRIEF.md`，便于终审记录与后续自动验收关联。
- **派单统计按 worker 口径记账**：任务对象维护 `lastAssignedWorker`，新任务给首个 worker 的 `tasks_assigned` +1；同一 `task-id` 切换不同 worker 异构重试时，给新 worker +1；同 worker 返工不重复叠加。看板通过率用 `Math.min(100, ...)` 兜底，不会出现 >100% 的异常显示。
- **git worktree 真并发隔离**：每次 `run` / `cross-review` / `escalate-codex` 都基于主工作区 `HEAD` 创建独立工作区（git worktree）与一次性分支（`<project>/.worktrees/<task>-<worker>-<ts>`），CLI 子进程的 `cwd` 就是该 worktree。两个免费 CLI 可以真正同时写代码，互不串扰；任务结束无论成败都强制删除 worktree 与临时分支。**注意：worktree 提供的是并发隔离与归属审计，不是操作系统级安全沙盒**；原生 CLI 仍拥有本机文件与命令执行权限，详见[安全边界](#安全边界与诚实声明)。
- **全量变更审计 `--allow-files`**：任务结束后在 worktree 执行 `git status --porcelain -uall`，完整识别新增、修改、删除与重命名（重命名的旧路径与新路径都纳入审计），再对照授权路径判定 `ownership_violations`。非只读任务必须声明 `--allow-files`，否则服务端直接 `400`；只有显式 `--unscoped` 才会放开文件锁校验。
- **加锁合规合并**：审计合规且有改动时，先在 worktree 内 `git add -A && git commit`，再获取项目维度的内存互斥锁，在主工作区执行 `git merge --no-ff`。合并冲突会自动 `merge --abort` 回滚，任务标记为 `merge_conflict`；越权任务拒绝合入并清理 worktree，主工作区始终完好。
- **只读交叉初审 Cross-Review**：每完成一个任务，自动交给**另一位**免费 AI 审查（豆包产物由混元审，混元产物由豆包审）。CodeBuddy 作为审查员时采用**物理级** `--tools Read,Glob,Grep` 工具白名单从底层阻断写操作；豆包作为审查员时采用**只读指令约束**。审查同样在一次性临时 worktree 中执行，结束后用 `git status` 记录 `accidental_edits`，随后直接销毁该 worktree、绝不合入，从物理上保证审查不会改写主工作区。审查结论要求以 `VERDICT: PASS / ISSUES` 开头；未跑初审直接 `verdict passed` 会被 `409` 拦下。
- **原会话低成本返工 `--resume`**：返工复用同一 `task-id` 与原 `session_id`，用 `--resume` 在原会话里精准修复，或切换另一位免费模型异构重试，避免从头烧上下文。
- **两振未过自动升级 Codex CLI 兜底**：`strikes >= 2` 时标记 `needs_codex_rescue`，调用 `escalate-codex` 让 Codex CLI（`codex exec`）接管硬骨头；未满两振会被拒绝（除非显式 `force`）。
- **本地实时作战台**：`http://127.0.0.1:8799` 提供左右双 CLI 实时流式终端窗口与纯 SVG 可视化看板；`tf.mjs` 在检测到服务未启动时会自动后台拉起服务。

---

## 协同工作流架构

```mermaid
flowchart TD
    U["用户"] -->|"/teamwork-free 目标"| CMD["指挥官 Antigravity"]
    CMD -->|"Phase 1"| INT["需求对齐访谈<br/>目标 / 功能 / 验收标准"]
    INT -->|"用户确认任务书"| INIT["init-project<br/>初始化独立工作区 ~/teamwork_projects/&lt;name&gt;"]

    INIT --> P2["Phase 2: 文件独占派单"]
    P2 -->|"编码 / 单测"| DB["豆包 CLI<br/>DeepSeek V4.1 Flash<br/>--allow-files src/,tests/"]
    P2 -->|"文档 / 探路 / 脚手架"| CB["CodeBuddy CLI<br/>混元 4 Flash Free<br/>--tools Read,Glob,Grep"]

    DB --> CR["Cross-Review<br/>只读交叉初审（分级）"]
    CB --> CR
    CR -->|"另一位免费 AI 挑刺"| VER["指挥官终审<br/>真实测试 + verdict"]

    VER -->|"passed"| DONE["验收归档<br/>写入 .teamwork/PROGRESS.md"]
    VER -->|"rework · strikes + 1"| RE{"strikes >= 2 ?"}
    RE -->|"否 · 第 1 振"| RW["原会话 --resume 返工<br/>或切换免费模型异构重试"]
    RW --> P2
    RE -->|"是 · 两振未过"| EX["escalate-codex<br/>Codex CLI 攻坚兜底"]
    EX --> VER

    DB -.->|"stream-json 实时流"| DASH["http://127.0.0.1:8799<br/>双 CLI 终端 + SVG 看板"]
    CB -.->|"stream-json 实时流"| DASH
    EX -.->|"实时流"| DASH
```

---

## 环境前置准备

| 依赖 | 用途 | 是否必需 |
| :--- | :--- | :--- |
| **操作系统：macOS / Linux** | 依赖 POSIX 进程组与信号语义；Windows 当前未适配 | 必需 |
| **Node.js >= 18** | 运行 `server.mjs` 与 `tf.mjs`（使用内置 `fetch`，无第三方依赖） | 必需 |
| **豆包 CLI (`doubao`)** | 核心编码 / 单元测试 / 作为混元产物的审查员 | 必需 |
| **CodeBuddy CLI (`codebuddy`，别名 `cbc`)** | 文档 / 只读探路 / 脚手架 / 作为豆包产物的审查员 | 必需 |
| **Codex CLI (`codex`)** | 仅在两振未过时介入攻坚 | 可选 |

**CLI 兼容版本（占位，待实机核验后回填）**

| CLI | 兼容版本 | 验证命令 | 本项目依赖的参数契约 |
| :--- | :--- | :--- | :--- |
| 豆包 | `>= <doubao-version>`（实测 2.38.4） | `doubao --version` | `-C` / `--resume` / `--model` / `--effort` / `--dangerously-bypass-approvals-and-sandbox`（写模式）或 `--permission-mode ask_risky`（只读模式） / `--output-format stream-json` / `-p` |
| CodeBuddy | `>= <codebuddy-version>` | `codebuddy --version`（或 `cbc --version`） | `-p` / `--model` / `--output-format stream-json` / `--include-partial-messages` / `--tools` / `--resume` / `-- <prompt>` |
| Codex | `>= <codex-version>` | `codex --version` | `exec -C` / `-s workspace-write` / `--skip-git-repo-check` / `--json` / `-- <prompt>` |

> README 不硬编码 CLI 版本号，避免文档虚假精确；安装后请用上表命令实测并把 `<*-version>` 回填到你的部署记录。当前仅支持 **macOS / Linux**；Windows 的 `detached` / 负 PID 进程组语义不同，尚未适配。

1. **Node.js**：确保 `node -v` 为 18 或更高版本（建议 LTS）。
2. **豆包 CLI**：安装 `doubao` 并确保其可执行文件在 `PATH` 中，按官方方式完成登录，随后运行 `doubao --help` 验证可用。
3. **CodeBuddy CLI**：安装 `codebuddy`（或 `cbc`），完成登录，确认 `hy4flash-free` 模型可用且 `credit: 0`。
4. **Codex CLI（可选）**：安装 `codex` 并登录；未安装时两振兜底会给出明确的「未找到 CLI」提示。

> 服务会额外扫描 `$HOME/.npm-global/bin`、`$HOME/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 等常见目录来定位 CLI，安装到这些位置通常无需手动配置 `PATH`。

---

## 一键安装

```bash
git clone https://github.com/PUUPXXP/teamwork-free.git
cd teamwork-free
bash install.sh
```

`install.sh` 会把技能目录安装到 Antigravity 的技能目录（默认 `$HOME/.gemini/config/skills/teamwork-free`），之后重启 / 刷新 Antigravity 即可在对话中使用 `/teamwork-free`。

**手动安装（无脚本时）**：把整个仓库目录拷贝为技能目录即可，例如：

```bash
mkdir -p "$HOME/.gemini/config/skills"
cp -R ./teamwork-free "$HOME/.gemini/config/skills/teamwork-free"
```

安装后可通过以下命令自检（会按需自动拉起本地服务）：

```bash
node "$HOME/.gemini/config/skills/teamwork-free/scripts/tf.mjs" status
```

---

## 使用指南

### 在 Antigravity 中：两阶段体验

在对话中直接输入：

```text
/teamwork-free <你的目标>
```

**Phase 1 · 需求对齐访谈**：指挥官 Antigravity 会先与你确认「做什么」——项目名称、核心功能模块与文档交付物、客观可执行的验收标准（如单测脚本、接口输出断言）。若你已给出完整规格，可加 `[skip-interview]` 跳过。确认后自动初始化独立工作区（git worktree 的宿主仓库），并提示你打开看板观战。

**Phase 2 · 并行派单 → 免费交叉初审 → 指挥官终审**：编码交给豆包、文档交给混元，二者可并发执行、左右分屏实时滚动；每个任务完成后由另一位免费 AI 只读挑刺；指挥官亲自运行真实测试并终审。未过则低成本返工，两振未过则升级 Codex CLI 兜底。

### 底层 `tf.mjs` 子命令速查表

所有命令均通过 `scripts/tf.mjs` 执行；若看板服务未启动，脚本会自动后台拉起 `server.mjs`。下表路径中的 `TF` 代表 `$HOME/.gemini/config/skills/teamwork-free/scripts/tf.mjs`。

| 子命令 | 作用 | 常用参数 |
| :--- | :--- | :--- |
| `status` | 查看看板地址、当前项目、CLI 安装情况与最近任务（别名 `up`） | 无 |
| `init-project` | 初始化独立工作区（宿主 git 仓库）、`.teamwork/` 与一次 `tf: baseline` 基线提交（无变更时 `--allow-empty`，无全局 git 身份时用 `-c user.name/user.email` 兜底） | `--name <slug>` `--goal "<目标>"` `--acceptance "<验收标准>"` `[--integrity <mode>]`（默认 `development`） `[--test-cmd "npm test"]` `[--dir <目录>]` |
| `run` | 在独立 worktree 中派单给豆包或 CodeBuddy，任务结束后全量审计并合规合并 | `--worker doubao\|codebuddy` `--role coding\|docs\|explore` `--allow-files "a/,b.md"`（非只读任务必填；`--unscoped` 可显式关闭文件锁，风险自负） `--title "<标题>"`（默认「未命名模块任务」） `[--brief "<简介>"]`（缺省沿用 `--title`） `[--effort high\|medium]` `[--task-id <id>]` `[--resume]` `[--read-only]` `[--allowed-tools "Read,Glob,Grep"]` `[--project-dir <目录>]` `--prompt "<指令>"`（必填非空字符串）；豆包 `coding` 角色默认 `--effort high`，其余默认 `medium` |
| `cross-review` | 独立只读初审：CodeBuddy 走 CLI 工具白名单物理只读，豆包走提示词约束 + 一次性 worktree 销毁 | `--task-id <id>` `[--criteria "<额外检查点>"]` |
| `verdict` | 指挥官终审：通过或打回返工（打回自动累加 strikes）；`passed` 前必须有 `cross-review` 记录，否则 `409` | `--task-id <id>` `--outcome passed\|rework` `[--notes "<评语/报错摘要>"]` `[--force]`（显式跳过初审门禁，仅限确知风险时） |
| `escalate-codex` | 两振未过时升级 Codex CLI 攻坚兜底 | `--task-id <id>` `[--prompt "<补充要求>"]` `[--force]`（未满两振时强行拉起 Codex） |

**参数语义**：`--title` 是看板/任务列表里的短标题，`--brief` 是交给 worker 的完整任务说明；省略 `--brief` 时与 `--title` 相同，两者不要混用成长段落。`--unscoped` 只用于确实无法预先枚举文件的受控任务，关闭后任何路径改动都不再触发 `ownership_violations`。`--force` 在 `verdict` 中跳过「必须先交叉初审」的硬门禁，在 `escalate-codex` 中跳过「必须满两振」的限制。

所有子命令都支持 `--token <48位hex>` 显式覆盖写令牌（默认自动读取 `data/secret`，测试或临时服务可用它指定另一个实例）。

### Gemini MCP 连接器

仓库内置了面向 Gemini 客户端（及任意支持 stdio 的 MCP 客户端）的连接器源码，位于 `mcp/` 目录：

- `mcp/teamwork_mcp.py`：暴露 `teamwork_status`、`teamwork_init_project`、`teamwork_run`、`teamwork_result` 四个工具，默认以可写模式派单（未指定 `allow_files` 时自动透传 `unscoped=True`），并为全部工具显式标注 `destructiveHint=False`。
- `mcp/requirements.txt`：Python 依赖（`mcp>=1.0.0`）。
- `mcp/README.md`：完整安装、凭据（`credential`）同步、客户端注册与排查指南。

快速部署示例：

```bash
MCP_DIR="$HOME/.local/share/teamwork-free-mcp"
mkdir -p "$MCP_DIR"
cp mcp/teamwork_mcp.py mcp/requirements.txt "$MCP_DIR/"
python3 -m venv "$MCP_DIR/venv"
"$MCP_DIR/venv/bin/pip" install -r "$MCP_DIR/requirements.txt"
cp ~/.gemini/config/skills/teamwork-free/data/secret "$MCP_DIR/credential"
chmod 600 "$MCP_DIR/credential"
```

详细参数与排障见 [`mcp/README.md`](mcp/README.md)。

### 环境变量与模型配置

| 环境变量 | 默认值 | 作用 |
| :--- | :--- | :--- |
| `TEAMWORK_FREE_PORT` | `8799` | 看板与 API 监听端口（仅绑定 `127.0.0.1`） |
| `TEAMWORK_FREE_DATA_DIR` | 仓库内 `data/` | `state.json` 与写令牌所在目录；安装后保留原数据 |
| `TEAMWORK_FREE_SECRET_FILE` | `<DATA_DIR>/secret` | 写令牌文件路径，首次启动生成 `0600` |
| `TEAMWORK_FREE_PROJECTS_ROOT` | `~/teamwork_projects` | `init-project` 默认工作区根目录 |
| `TEAMWORK_ALLOWED_ROOTS` | 空 | 额外允许 `init-project --dir` 的已有仓库父目录，冒号分隔；`/`、`/etc`、`$HOME` 等高危根仍被硬禁 |
| `TEAMWORK_FREE_MODELS_FILE` | `scripts/config/models.json` | 覆盖模型配置路径；仍必须通过内置免费白名单校验，适合测试非法配置 |
| `TEAMWORK_CLI_BIN_DIR` | 空 | 优先于 `PATH` 的 CLI 搜索目录，测试用 Mock CLI 或自定义安装位置时使用 |
| `TEAMWORK_FREE_URL` | `http://127.0.0.1:8799` | `tf.mjs` 连接的服务地址 |

`scripts/config/models.json` 是唯一模型配置来源，结构为 `models.doubao|codebuddy|codex`，每项包含 `id`、`displayName`、`vendor`、`bin`、`tier`、`free_tier_verified`。豆包与 CodeBuddy 必须同时满足 `free_tier_verified: true` 且 `id` 命中源码内置免费白名单，否则服务打印「模型配置校验失败」并 `exit 1`；Codex 作为付费救援不参与该免费校验。修改配置后必须重启服务才会生效。

示例：

```bash
TF="$HOME/.gemini/config/skills/teamwork-free/scripts/tf.mjs"

# 初始化工作区，并把验收命令写进项目状态 / BRIEF.md
node "$TF" init-project --name "demo" --goal "实现核心引擎" \
  --acceptance "node --test 全部通过" --test-cmd "npm test"

# 派发编码任务（豆包）：--title 短标题，--brief 完整任务说明
node "$TF" run --worker doubao --role coding --effort high \
  --title "实现核心引擎与单元测试" \
  --brief "实现 src/engine.mjs 核心逻辑及 tests/engine.test.mjs 边界单测" \
  --allow-files "src/,tests/" \
  --prompt "实现 src/engine.mjs 核心逻辑及边界单测"

# 文件边界确实无法枚举时才显式关闭文件锁（风险自负）
node "$TF" run --worker doubao --role coding \
  --title "受控全仓扫描" --brief "只读式扫描仓库并给结论" \
  --unscoped --prompt "扫描仓库并输出结论，不要修改文件"

# 交叉初审 → 终审；确需跳过初审时必须显式 --force
node "$TF" cross-review --task-id "<task_id>" --criteria "核对函数签名与边界异常"
node "$TF" verdict --task-id "<task_id>" --outcome passed --notes "单测全过，互审无遗漏"
# node "$TF" verdict --task-id "<task_id>" --outcome passed --force --notes "已知风险，跳过初审"

# 两振未过时兜底；未满两振强行拉起需 --force
node "$TF" escalate-codex --task-id "<task_id>" --prompt "修复并发竞态"
```

---

## 实时可视化看板预览

初始化项目后打开 **http://127.0.0.1:8799** 。看板通过 SSE (`/api/events`) 实时推送，所有图表均为原生 SVG / CSS 绘制，零前端依赖。

- **双实时流式 CLI 窗口**：左侧为豆包 DeepSeek（青色系 `#38bdf8`），右侧为 CodeBuddy 混元（绿色系 `#34d399`），以 `stream-json` 逐块渲染思考、文本、工具调用与系统消息；两振未过时下方展开琥珀色（`#f59e0b`）Codex 救援抽屉。颜色语义：**蓝/青 = 豆包输出**、**绿 = CodeBuddy 输出**、**灰蓝斜体 = 思考 (thinking, #94a3b8)**、**黄 = 工具调用 (tool)**、**红 = 错误 (err)**。
- **成功率双环图**：两个 SVG 环形仪表分别展示豆包与混元的指挥官终审通过率，附「通过 n/m、一次过、互审次数」明细。
- **tok/s 速度曲线**：实时平均吞吐（tok/s）柱状对比 + 近期趋势 sparkline 曲线，并累计显示执行耗时。
- **Token 分布条**：堆叠条展示两大模型各自消耗的 Token 占比（含输入 / 输出细分），顶部显示「总计已免费处理 Tokens」。

顶部还展示当前工作区项目、Codex 两振兜底状态及 SSE 连接指示灯，便于一眼掌握全局。

---

## 安全边界与诚实声明

- **worktree ≠ 操作系统沙盒**：git worktree 只提供并发隔离、归属审计与合并串行化，不限制进程的系统调用、网络访问或任意路径读写。被调度的 `doubao` / `codebuddy` / `codex` 是原生 CLI，以当前用户身份运行，**拥有本机文件与命令执行权限**。
- **`--allow-files` 是审计边界，不是预防边界**：越界改动在任务结束后由 `git status --porcelain -uall` 检出并拒绝合入，但改动已经发生在临时 worktree 内；恶意 CLI 仍可能触碰 worktree 之外的文件。请只在可信仓库与可信 CLI 上使用。
- **只读审查的强度不同**：CodeBuddy 审查时通过 `--tools Read,Glob,Grep` 从 CLI 层阻断写操作；豆包审查时依赖提示词约束 + 一次性 worktree 销毁，属于“事后可审计”，不是同等强度的物理隔离。
- **本地鉴权不是多租户安全**：Token、CORS、Host 白名单与项目目录边界保护的是本地 HTTP API，不能防御已经控制本机的进程。
- **平台范围**：当前仅在 macOS / Linux 验证；Windows 未适配，进程树回收依赖 POSIX `detached` 进程组与负 PID 信号。

---

## 目录结构与安全设计

```text
teamwork-free/
├── SKILL.md                 # Antigravity 技能定义（角色、SOP、命令示例）
├── README.md                # 本文档
├── CHANGELOG.md             # 版本更新说明
├── LICENSE                  # MIT 开源协议
├── package.json             # 项目元信息 / npm scripts / 测试入口
├── install.sh               # 一键安装脚本：将技能安装到 Antigravity 技能目录
├── mcp/
│   ├── teamwork_mcp.py      # Gemini 本地 stdio MCP 连接器（默认可写/unscoped 及非破坏性注解）
│   ├── requirements.txt     # MCP 连接器 Python 依赖
│   └── README.md            # MCP 连接器安装与使用说明
├── scripts/
│   ├── core/
│   │   ├── security.mjs     # 安全内核：写令牌、严格 CORS、Host 白名单、项目目录边界校验
│   │   ├── workspace.mjs    # worktree 隔离、全量 status 审计、文件锁判定、互斥 merge、worktree/分支清理
│   │   ├── process.mjs      # 子进程启动（detached 进程组）、超时 SIGTERM→SIGKILL 杀树、stream-json 行缓冲
│   │   └── state.mjs        # state.json 原子落盘 + 完结任务裁剪、verdict 状态机门禁、派单/通过统计记账
│   ├── adapters/
│   │   ├── doubao.mjs       # 豆包 CLI 参数构造与 stream-json 解析（写模式全放行，只读模式 ask_risky）
│   │   ├── codebuddy.mjs    # CodeBuddy CLI 参数构造与 stream-json 解析（保留 -p 传参结构）
│   │   └── codex.mjs        # Codex CLI 两振救援适配（codex exec --json）
│   ├── config/
│   │   └── models.json      # 外置模型配置；豆包/CodeBuddy 启动时必须通过内置免费白名单硬校验
│   ├── server.mjs           # 本地编排服务：HTTP 路由分发、SSE 推送、看板托管与服务启动入口
│   └── tf.mjs               # CLI 包装器：确保服务在线、附带写令牌，透传 token/--unscoped/--force/--test-cmd 等参数
├── tests/
│   ├── smoke.test.mjs       # 冒烟测试：核心命令与服务的快速验证
│   ├── security.test.mjs    # 安全回归：鉴权 / CORS / 路径边界 / XSS
│   ├── state-gates.test.mjs # 状态机回归：verdict 409/force、异构派单统计、非法模型配置拒绝启动
│   ├── stability.test.mjs   # 稳定性回归：prompt 400、请求体超限断连、进程组杀树、任务归档裁剪
│   └── worktree-ownership.test.mjs # worktree 回归：越权删除 / 真并发 / 只读防污染 / 强制文件锁 / 冲突回滚
├── web/
│   ├── index.html           # 看板结构：双 CLI 终端、图表区、Codex 抽屉
│   ├── styles.css           # 主题与配色（豆包青 / 混元绿 / Codex 琥珀）
│   ├── render.mjs           # 纯 DOM 渲染器（textContent 写入，供看板与安全测试共用）
│   └── app.js               # SSE 客户端与 SVG 图表渲染（只读，不持有写令牌）
└── data/                    # 运行时目录（git 忽略）
    ├── state.json           # 运行时状态（项目、任务、统计），自动生成
    └── secret              # 写接口令牌，首次启动生成，权限 0600
```

> 项目工作区统一位于 `$HOME/teamwork_projects/<project-slug>`，每个项目是独立的 git 仓库/工作区，内含 `.teamwork/BRIEF.md` 与 `.teamwork/PROGRESS.md`；运行时还会生成已被 `.gitignore` 忽略的 `.worktrees/`（任务结束即清空）。

**安全设计**

- **worktree 并发隔离（非 OS 沙盒）**：每个任务都在 `<project>/.worktrees/<task>-<worker>-<ts>` 的独立工作树中执行，基于主工作区 `HEAD` 拉出一次性分支 `tf/<task>-<worker>-<ts>`。`.worktrees/` 会自动写入项目 `.gitignore`，因此主工作区保持干净。合并只在项目级互斥锁内发生，CLI 本身从不串行化；但这只是并发隔离与归属审计，不限制原生 CLI 的本机权限。
- **全量变更审计 + 合规合并**：任务结束后在 worktree 运行 `git status --porcelain -uall`，新增、修改、删除、重命名（新旧路径）全部识别；对照 `--allow-files` 判定 `ownership_violations`。合规且有改动时在 worktree 内 `git add -A && git commit`，再由主工作区 `git merge --no-ff` 合入；冲突自动 `merge --abort` 并标记 `merge_conflict`；越权任务拒绝合入、直接清理 worktree 与分支，主工作区零污染。
- **文件锁强制声明**：非只读任务未传或传空 `--allow-files` 时服务端返回 `400`；只有显式 `--unscoped`（`unscoped: true`）才允许放开文件锁校验，Codex 救援同样复用这套边界规则，不再硬编码空违规。
- **只读交叉初审**：CodeBuddy 采用**物理级** `--tools Read,Glob,Grep` 工具白名单从底层阻断写操作；豆包采用**只读指令约束**。两者都在一次性临时 worktree 中审查，结束后用 `git status` 记录 `accidental_edits` 并立即销毁该 worktree、绝不合入，物理上保证主工作区不被改写。
- **零成本硬锁 + 配置外置**：模型 ID 统一放在 `scripts/config/models.json`，但启动加载时执行硬校验：豆包与 CodeBuddy 必须同时满足 `free_tier_verified: true` 且命中源码内置的免费 ID/前缀白名单，否则打印「模型配置校验失败」并以 `exit 1` 拒绝启动，防止把 JSON 改成付费档；付费的 Codex 仅在两振未过时经显式升级触发。
- **终审强门禁**：`verdict passed` 在服务端强制检查 `task.crossReview` 是否存在，未跑交叉初审直接返回 `409`；只有显式 `force: true` / `--force` 才放行。`init-project --test-cmd` 会把验收命令持久化到项目状态与 `.teamwork/BRIEF.md`，方便终审与后续自动验收关联。
- **派单统计口径**：`lastAssignedWorker` 记录任务最近派给的 worker；新任务与异构换 worker 重试各记一次 `tasks_assigned`，同 worker 返工不重复叠加；前端通过率用 `Math.min(100, …)` 封顶，杜绝 >100% 异常。
- **本地回环绑定**：服务仅监听 `127.0.0.1:8799`，并为本地地址设置 `NO_PROXY`；静态文件服务做路径穿越校验（`safePath` 必须位于 `web/` 目录内），并校验 `Host` 头为回环地址，阻断 DNS rebinding。
- **读写分离 Token 鉴权**：首次启动在 `data/secret` 生成 24 字节随机 hex 写令牌（强制 `0600`）。`GET /api/health|state|events` 为只读接口，无需令牌，但浏览器请求仅限同源；**所有** `POST /api/*` 必须携带 `x-tf-token`，缺失或错误一律 `403`。`tf.mjs` 会自动读取并附带该令牌；手工调用时用 `TOKEN=$(cat data/secret)` 传入请求头即可。
- **严格 CORS 白名单**：不再返回通配符形式的 `Access-Control-Allow-Origin`，仅回显 `http://127.0.0.1:<port>` 这一个 Origin；其他 Origin 既拿不到 ACAO 头，其 `OPTIONS` 预检也会被 `403` 直接拒绝。跨源 `POST` 即使持有合法令牌同样拒绝。
- **项目目录边界**：`init-project --dir` 默认只能落在 `PROJECTS_ROOT` 内，并用 `fs.realpathSync`（对尚未创建的末级路径校验最近已存在父目录的真实路径）阻止软链接逃逸；可用 `TEAMWORK_ALLOWED_ROOTS`（冒号分隔）显式放行已有仓库父目录，但 `/`、`/etc`、`$HOME` 等系统/凭据高危路径被硬性禁止，越界一律 `400`。
- **看板只读 + XSS 防护**：Web 端只调用只读接口，前端从不持有写令牌；所有任务标题、简介、文件锁 chip 与终端输出均通过 `document.createElement` + `textContent` 渲染（`web/render.mjs`），不再拼接 `innerHTML`，存储型 XSS 载荷只会以纯文本显示。
- **原子状态写入 + 完结任务归档**：`state.json` 通过临时文件 + `rename` 原子落盘（`core/state.mjs`）；持久化时只保留最近 50 条已完结任务（`passed` / `escalated_passed` / `error`），活跃任务全部保留，内存中的看板列表不裁剪，避免状态文件无限膨胀。
- **输入与请求体边界**：`/api/tasks/run` 强制 `prompt` 为非空字符串（trim 后仍为空直接 `400`），杜绝拼接出 `"undefined"`；请求体上限 4 MiB，声明超限或流式累计超限时立即 `reject` 并 `req.destroy()` 停止接收，不让巨型请求占满内存。
- **进程树回收**：CLI 以 `detached: true` 启动为独立进程组；任务超时先对进程组 `SIGTERM`，2 秒宽限后仍存活则 `SIGKILL` 整组，连同忽略 SIGTERM 的孙子进程一起清理（`ESRCH` 安全忽略）。`settled` 防重入，超时与 `exit/close` 不会重复 resolve。
- **命令安全**：CLI 以 `spawn(..., { shell: false })` 启动（`core/process.mjs`），避免 shell 注入；看板展示命令由真实 argv 生成、仅对末尾 prompt 做脱敏，避免空 `sessionId` 时误显示 `--resume …`。

---

## 开源协议

本项目基于 **MIT License** 开源，可自由使用、修改与分发，详见仓库根目录下的 `LICENSE` 文件。

```text
MIT License

Copyright (c) 2026 PUUPXXP

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
