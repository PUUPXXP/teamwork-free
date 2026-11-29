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
- [实时可视化看板预览](#实时可视化看板预览)
- [目录结构与安全设计](#目录结构与安全设计)
- [开源协议](#开源协议)

---

## 为什么做 Teamwork Free？

单智能体把「需求拆解 + 编码 + 单测 + 文档 + 审查 + 终审」全部塞进一条会话，会迅速撞上三堵墙：

1. **上下文膨胀**：一个智能体既写代码又写文档又做审查，对话历史越滚越长，注意力被稀释，后期回答开始前后矛盾、遗漏契约。
2. **Token 昂贵**：全程使用高价模型，长上下文 + 多轮返工的账单呈指数增长；更糟的是「用贵模型做只读挑刺」这类低价值消耗。
3. **普通路由把 CLI 阉割成纯文本**：常见的多模型「路由/聚合」方案只做文本转发，丢掉了原生 CLI 的工具调用、权限沙箱、会话恢复（`--resume`）与流式输出——智能体退化成一个没有手脚的聊天框。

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
- **git worktree 真并发隔离**：每次 `run` / `cross-review` / `escalate-codex` 都基于主工作区 `HEAD` 创建独立 worktree 与一次性分支（`<project>/.worktrees/<task>-<worker>-<ts>`），CLI 子进程的 `cwd` 就是该 worktree。两个免费 CLI 可以真正同时写代码，互不串扰；任务结束无论成败都强制删除 worktree 与临时分支。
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
    INT -->|"用户确认任务书"| INIT["init-project<br/>初始化独立沙盒 ~/teamwork_projects/&lt;name&gt;"]

    INIT --> P2["Phase 2: 文件独占派单"]
    P2 -->|"编码 / 单测"| DB["豆包 CLI<br/>DeepSeek V4.1 Flash<br/>--allow-files src/,tests/"]
    P2 -->|"文档 / 探路 / 脚手架"| CB["CodeBuddy CLI<br/>混元 4 Flash Free<br/>--tools Read,Glob,Grep"]

    DB --> CR["Cross-Review<br/>物理只读交叉初审"]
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
| **Node.js >= 18** | 运行 `server.mjs` 与 `tf.mjs`（使用内置 `fetch`，无第三方依赖） | 必需 |
| **豆包 CLI (`doubao`)** | 核心编码 / 单元测试 / 作为混元产物的审查员 | 必需 |
| **CodeBuddy CLI (`codebuddy`，别名 `cbc`)** | 文档 / 只读探路 / 脚手架 / 作为豆包产物的审查员 | 必需 |
| **Codex CLI (`codex`)** | 仅在两振未过时介入攻坚 | 可选 |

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

**Phase 1 · 需求对齐访谈**：指挥官 Antigravity 会先与你确认「做什么」——项目名称、核心功能模块与文档交付物、客观可执行的验收标准（如单测脚本、接口输出断言）。若你已给出完整规格，可加 `[skip-interview]` 跳过。确认后自动初始化独立沙盒，并提示你打开看板观战。

**Phase 2 · 并行派单 → 免费交叉初审 → 指挥官终审**：编码交给豆包、文档交给混元，二者可并发执行、左右分屏实时滚动；每个任务完成后由另一位免费 AI 只读挑刺；指挥官亲自运行真实测试并终审。未过则低成本返工，两振未过则升级 Codex CLI 兜底。

### 底层 `tf.mjs` 子命令速查表

所有命令均通过 `scripts/tf.mjs` 执行；若看板服务未启动，脚本会自动后台拉起 `server.mjs`。下表路径中的 `TF` 代表 `$HOME/.gemini/config/skills/teamwork-free/scripts/tf.mjs`。

| 子命令 | 作用 | 常用参数 |
| :--- | :--- | :--- |
| `status` | 查看看板地址、当前项目、CLI 安装情况与最近任务（别名 `up`） | 无 |
| `init-project` | 初始化独立沙盒项目、`.teamwork/` 与一次 `tf: baseline` 基线提交（无变更时 `--allow-empty`，无全局 git 身份时用 `-c user.name/user.email` 兜底） | `--name <slug>` `--goal "<目标>"` `--acceptance "<验收标准>"` `[--integrity <mode>]`（默认 `development`） `[--test-cmd "npm test"]` `[--dir <目录>]` |
| `run` | 在独立 worktree 中派单给豆包或 CodeBuddy，任务结束后全量审计并合规合并 | `--worker doubao\|codebuddy` `--role coding\|docs\|explore` `--allow-files "a/,b.md"`（非只读任务必填） `[--unscoped]` `[--brief "<简介>"]` `[--effort high\|medium]` `[--task-id <id>]` `[--resume]` `[--read-only]` `[--allowed-tools "Read,Glob,Grep"]` `[--project-dir <目录>]` `--prompt "<指令>"`；豆包 `coding` 角色默认 `--effort high`，其余默认 `medium` |
| `cross-review` | 让另一位免费 AI 以物理只读模式交叉初审 | `--task-id <id>` `[--criteria "<额外检查点>"]` |
| `verdict` | 指挥官终审：通过或打回返工（打回自动累加 strikes）；`passed` 前必须有 `cross-review` 记录，否则 `409` | `--task-id <id>` `--outcome passed\|rework` `[--notes "<评语/报错摘要>"]` `[--force]`（显式跳过初审门禁） |
| `escalate-codex` | 两振未过时升级 Codex CLI 攻坚兜底 | `--task-id <id>` `[--prompt "<补充要求>"]` `[--force]` |

所有子命令都支持 `--token <48位hex>` 显式覆盖写令牌（默认自动读取 `data/secret`，测试或临时服务可用它指定另一个实例）。

示例：

```bash
TF="$HOME/.gemini/config/skills/teamwork-free/scripts/tf.mjs"

# 初始化项目
node "$TF" init-project --name "demo" --goal "实现核心引擎" --acceptance "node --test 全部通过"

# 派发编码任务（豆包）
node "$TF" run --worker doubao --role coding --effort high \
  --title "实现核心引擎与单元测试" \
  --allow-files "src/,tests/" \
  --prompt "实现 src/engine.mjs 核心逻辑及边界单测"

# 交叉初审 → 终审
node "$TF" cross-review --task-id "<task_id>" --criteria "核对函数签名与边界异常"
node "$TF" verdict --task-id "<task_id>" --outcome passed --notes "单测全过，互审无遗漏"

# 两振未过时兜底
node "$TF" escalate-codex --task-id "<task_id>" --prompt "修复并发竞态"
```

---

## 实时可视化看板预览

初始化项目后打开 **http://127.0.0.1:8799** 。看板通过 SSE (`/api/events`) 实时推送，所有图表均为原生 SVG / CSS 绘制，零前端依赖。

- **双实时流式 CLI 窗口**：左侧为豆包 DeepSeek（青色系 `#38bdf8`），右侧为 CodeBuddy 混元（绿色系 `#34d399`），以 `stream-json` 逐块渲染思考、文本、工具调用与系统消息；两振未过时下方展开琥珀色（`#f59e0b`）Codex 救援抽屉。颜色语义：**蓝/青 = 豆包输出**、**绿 = CodeBuddy 输出**、**灰蓝斜体 = 思考 (thinking, #94a3b8)**、**黄 = 工具调用 (tool)**、**红 = 错误 (err)**。
- **成功率双环图**：两个 SVG 环形仪表分别展示豆包与混元的指挥官终审通过率，附「通过 n/m、一次过、互审次数」明细。
- **tok/s 速度曲线**：实时平均吞吐（tok/s）柱状对比 + 近期趋势 sparkline 曲线，并累计显示执行耗时。
- **Token 分布条**：堆叠条展示两大模型各自消耗的 Token 占比（含输入 / 输出细分），顶部显示「总计已免费处理 Tokens」。

顶部还展示当前沙盒项目、Codex 两振兜底状态及 SSE 连接指示灯，便于一眼掌握全局。

---

## 目录结构与安全设计

```text
teamwork-free/
├── SKILL.md                 # Antigravity 技能定义（角色、SOP、命令示例）
├── README.md                # 本文档
├── LICENSE                  # MIT 开源协议
├── package.json             # 项目元信息 / npm scripts / 测试入口
├── install.sh               # 一键安装脚本：将技能安装到 Antigravity 技能目录
├── scripts/
│   ├── core/
│   │   ├── security.mjs     # 安全内核：写令牌、严格 CORS、Host 白名单、项目目录边界校验
│   │   ├── workspace.mjs    # worktree 隔离、全量 status 审计、文件锁判定、互斥 merge、worktree/分支清理
│   │   ├── process.mjs      # 子进程启动、超时 SIGTERM、stream-json 行缓冲与公共解析工具
│   │   └── state.mjs        # state.json 原子落盘、verdict 状态机门禁、派单/通过统计记账
│   ├── adapters/
│   │   ├── doubao.mjs       # 豆包 CLI 参数构造与 stream-json 解析（保留 always_allow 待实机核验）
│   │   ├── codebuddy.mjs    # CodeBuddy CLI 参数构造与 stream-json 解析（保留 -p 传参结构）
│   │   └── codex.mjs        # Codex CLI 两振救援适配（codex exec --json）
│   ├── config/
│   │   └── models.json      # 外置模型配置；豆包/CodeBuddy 启动时必须通过内置免费白名单硬校验
│   ├── server.mjs           # 本地编排服务：仅 HTTP 路由分发、SSE 推送、看板托管与服务启动入口
│   └── tf.mjs               # CLI 包装器：确保服务在线、附带写令牌，透传 token/--unscoped/--force/--test-cmd 等参数
├── tests/
│   ├── smoke.test.mjs       # 冒烟测试：核心命令与服务的快速验证
│   ├── security.test.mjs    # 安全回归：鉴权 / CORS / 路径边界 / XSS
│   ├── state-gates.test.mjs # 状态机回归：verdict 409/force、异构派单统计、非法模型配置拒绝启动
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

> 项目沙盒统一位于 `$HOME/teamwork_projects/<project-slug>`，每个项目内含独立的 `.teamwork/BRIEF.md` 与 `.teamwork/PROGRESS.md`；运行时还会生成已被 `.gitignore` 忽略的 `.worktrees/`（任务结束即清空）。

**安全设计**

- **worktree 物理隔离（真并发）**：每个任务都在 `<project>/.worktrees/<task>-<worker>-<ts>` 的独立工作树中执行，基于主工作区 `HEAD` 拉出一次性分支 `tf/<task>-<worker>-<ts>`。`.worktrees/` 会自动写入项目 `.gitignore`，因此主工作区保持干净。合并只在项目级互斥锁内发生，CLI 本身从不串行化。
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
- **原子状态写入**：`state.json` 通过临时文件 + `rename` 原子落盘（`core/state.mjs`），避免中断导致状态损坏。
- **命令安全**：CLI 以 `spawn(..., { shell: false })` 启动（`core/process.mjs`），避免 shell 注入；任务超时自动 `SIGTERM` 回收。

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
