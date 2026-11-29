---
name: teamwork-free
description: >-
  Orchestrates a zero-cost multi-agent engineering team modeled after /teamwork,
  with Antigravity as the Commander/Auditor, Doubao CLI (DeepSeek V4.1 Flash free)
  for core coding and unit tests, CodeBuddy CLI (Hunyuan 4 Flash free) for project
  documentation, read-only exploration, and scaffolding, free mutual cross-reviews,
  two-strike escalation to Codex CLI, and a dedicated real-time dual-CLI visual
  dashboard at http://127.0.0.1:8799. Activate when the user invokes /teamwork-free
  or asks to run Teamwork Free.
---

# Teamwork Free (`teamwork-free`)

`teamwork-free` 复刻官方 `/teamwork` 的两阶段多智能体工程工作流，采用 **Antigravity 担任总指挥官与终审官**，调度本机两大零成本 CLI（豆包 `DeepSeek V4.1 Flash` + CodeBuddy `混元 4 Flash Free`）协同开发、交叉初审，并在独立可视化作战台 `http://127.0.0.1:8799` 实时呈现双 CLI 终端流与图表统计。

## 1. 团队角色与免费模型红线

> 模型 ID 统一维护在 `scripts/config/models.json`；服务启动时会用**源码内置的免费白名单**硬校验豆包与 CodeBuddy：必须 `free_tier_verified: true` 且命中免费 ID/前缀，否则打印「模型配置校验失败」并拒绝启动。

| 角色 | 执行主体 | 锁定模型（外置配置） | 核心职责与权限边界 |
| :--- | :--- | :--- | :--- |
| **总指挥官 & 终审官** | 当前主智能体 (Antigravity) | 当前会话主模型 | 阶段一需求访谈、拆解里程碑、分配独占文件锁、执行真实测试与终审验收 |
| **主力研发工程师** | 豆包 CLI (`doubao`) | `person-deepseek-v4-1-flash-261017` | 核心业务逻辑、算法、后端模块、单元测试（默认 `--effort high`） |
| **首席文档与探路官** | CodeBuddy CLI (`codebuddy`) | `hy4flash-free` (`credit: 0`) | 只读代码探路（`--tools Read,Glob,Grep`）、编写 `README.md`/架构/API 文档、样板脚手架 |
| **两振救援专家** | Codex CLI (`codex`) | `codex-default` | **仅限**某个高难模块经两个免费模型连续 **2 次返工未过**（`strikes >= 2`）时介入攻坚 |

## 2. 标准两阶段执行 SOP

所有命令均通过配套编排脚本 [tf.mjs](./scripts/tf.mjs) 执行（若 `127.0.0.1:8799` 看板服务未启动，`tf.mjs` 会自动在后台拉起 [server.mjs](./scripts/server.mjs)）。

### Phase 1：需求对齐访谈（Scoping Interview）
除非用户显式附加 `[skip-interview]` 或已给出完整规格，否则动工前先与用户对齐**“做什么（What）”**：
1. 项目名称（用于创建独立沙盒目录 `~/teamwork_projects/<project-slug>`）；
2. 核心功能模块与文档交付物；
3. 客观可执行的验收标准（如单元测试脚本、接口输出断言）。

用户确认任务书后，立即初始化独立沙盒项目并告知用户可打开实时看板 `http://127.0.0.1:8799` 观战：
```bash
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs init-project \
  --name "<project-slug>" \
  --goal "<项目核心目标>" \
  --acceptance "<可测试的验收标准>" \
  --test-cmd "npm test"
```
`--test-cmd` 会持久化到项目状态与 `.teamwork/BRIEF.md`，终审时直接复用同一条命令，避免验收口径漂移。

### Phase 2：文件独占派单 → 免费交叉初审 → 指挥官终审

#### Step A：并行或分步派发任务（严格声明 `--allow-files` 文件独占锁）
当编码任务与文档/脚手架任务涉及不同文件时，可在两个并发命令中同时调用 `doubao` 与 `codebuddy`，使网页看板左右两个 CLI 窗口同步实时滚动。每次派单都会基于主工作区 `HEAD` 创建独立 `git worktree`，任务结束后按 `--allow-files` 全量审计（含删除与重命名）并合规合并；非只读任务必须提供 `--allow-files`，仅显式 `--unscoped` 才放开校验。

```bash
# 1) 派发核心编码/单测给豆包 (DeepSeek V4.1 Flash)
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs run \
  --worker doubao \
  --role coding \
  --effort high \
  --title "实现核心引擎与单元测试" \
  --brief "实现 src/engine.mjs 核心逻辑及 tests/engine.test.mjs 边界单测" \
  --allow-files "src/,tests/" \
  --prompt "<清晰具体的接口契约与实现要求>"

# 2) 派发项目文档/规范给 CodeBuddy (混元 4 Flash Free)
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs run \
  --worker codebuddy \
  --role docs \
  --title "编写项目架构说明与使用文档" \
  --brief "根据项目契约编写 README.md 与 docs/architecture.md" \
  --allow-files "README.md,docs/" \
  --prompt "<文档结构、使用示例与接口说明要求>"
```

#### Step B：开启免费交叉初审（Cross-Review）
每个任务完成后，在指挥官耗费算力精审前，先让**另一位免费 AI** 以物理只读模式交叉挑刺（豆包产物由混元审，混元产物由豆包审）：
```bash
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs cross-review \
  --task-id "<task_id>" \
  --criteria "核对函数签名、边界异常与文档参数是否完全一致"
```

#### Step C：指挥官独立验证与终审裁决（Auditor Verdict）
指挥官亲自在 `~/teamwork_projects/<project-slug>` 下运行真实测试命令（如 `node --test` / `pytest`）并检查 `ownership_violations`：
```bash
# 验证通过：
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs verdict \
  --task-id "<task_id>" \
  --outcome passed \
  --notes "全部单测通过，交叉初审无遗漏"

# 验证未过（打回返工，自动累加 strikes）：
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs verdict \
  --task-id "<task_id>" \
  --outcome rework \
  --notes "<精简报错与修复要求>"
```
- **终审硬门禁**：`--outcome passed` 前必须已经执行过 `cross-review`（任务上存在 `crossReview` 记录），否则服务端返回 `409`。确需跳过时必须显式追加 `--force`，并在 `--notes` 里写明跳过原因。
- **第 1 ~ 2 次返工**：使用同一 `--task-id` 重新调用 `tf.mjs run`（同模型传 `--resume` 原会话低成本修复，或切换另一位免费 `--worker` 异构重试）。统计按 worker 口径记账：新任务与异构换 worker 各 +1 次 `tasks_assigned`，同 worker 返工不重复叠加。
- **两振未过（`needs_codex_rescue: true`）**：当两个免费模型两次返工仍未通过时，调用 Codex CLI 攻坚兜底：
  ```bash
  node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs escalate-codex \
    --task-id "<task_id>" \
    --prompt "<关键难点与测试失败堆栈>"
  ```
  Codex 修复完成后，指挥官再次运行测试并执行 `tf.mjs verdict --outcome passed` 归档。
