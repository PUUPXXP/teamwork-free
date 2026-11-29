# Teamwork Free — 改造交接与复核说明

本文件面向下一位复核者（Gemini），用于在不重跑全部历史对话的前提下，快速确认 4 阶段改造、阶段 5 收口的范围、证据、真实 CLI 验证结果与仍未收口的风险。

- 复核日期：2026-11-29
- 仓库：`https://github.com/PUUPXXP/teamwork-free.git`
- 分支：`main`
- 基线提交：`cdb30bb`（初始公开版本）
- 阶段 5 前提交：`a7673b5`
- 阶段 5 提交主题：`fix(audit): harden project_dir boundary, commit-aware worktree audit and error gates`
- 自动化测试：`61/61` 通过，完整 TAP 日志见 `test-results/npm-test-2026-11-29-stage5.tap`

---

## 1. 提交链

| 顺序 | Commit | 阶段 | 内容 |
| :--- | :--- | :--- | :--- |
| 0 | `cdb30bb` | 基线 | 初始公开版本 |
| 1 | `ed5edbe` | 阶段 1 | 写令牌鉴权、严格 CORS、Host 白名单、项目目录边界、前端 XSS 修复 |
| 2 | `07ec303` | 阶段 2 | git worktree 并发隔离、全量变更审计、文件锁、合规合并与冲突回滚 |
| 3 | `d5fecc3` | 阶段 3 | server 模块化、模型配置外置与免费白名单硬校验、verdict 门禁、`--test-cmd` |
| 4 | `dc4af21` | 阶段 4 | 超时进程组杀树、prompt 400、请求体超限断连、终态任务归档、文档纠偏 |
| 5 | `0928aaf` | 实机修正 | 豆包 `--permission-mode always_allow` 改为已验证的 `ask_risky` |
| 6 | `a7673b5` | 交接材料 | 新增 `HANDOFF.md` 与 50/50 TAP 证据 |
| 7 | 本次提交 | 阶段 5 | `project_dir` 边界、commit 感知审计、适配器错误门禁、旧 crossReview 清除、状态门禁、精确免费白名单、细节清理 |

说明：`0928aaf` 不是新增阶段，而是在真实 macOS CLI 验证中发现 `always_allow` 被 `doubao 2.38.4` 拒绝后做的参数修正。阶段 5 是最后一次收口，不改变既有架构，只修复明确列出的缺陷。

---

## 2. 四阶段改造要点

### 阶段 1：安全边界

- 写令牌：24 字节随机 hex，持久化到 `data/secret`，权限 `0600`
- 所有写/执行 API 强制 `x-tf-token`
- 严格同源 CORS 与 Host 白名单
- 读接口同源闸门
- 项目目录使用 `fs.realpathSync` 做真实路径边界校验
- 高危根目录硬禁
- 前端移除 `innerHTML` 注入面
- `tf.mjs` 自动读取令牌并附带请求头

关键文件：

- `scripts/core/security.mjs`
- `web/app.js`
- `scripts/tf.mjs`

### 阶段 2：worktree 隔离与归属审计

- 每次 `run` / `cross-review` / `escalate-codex` 创建独立 worktree 与一次性分支
- 任务结束无论成败强制销毁 worktree 与临时分支
- `inspectWorktreeChanges` 先 `git add -A`，再用 `git diff --cached --name-status -z <baseCommit>` 对比任务基线；无论 worker 是否自行 `git commit`，新增、修改、删除、重命名/复制双路径都进入审计
- 非只读任务必须声明 `--allow-files`，仅显式 `--unscoped` 关闭文件锁
- 合规变更先在 worktree 内提交，再通过项目级互斥锁在主工作区 `git merge --no-ff`
- 合并冲突自动 `merge --abort`，任务标记 `merge_conflict`

关键文件：

- `scripts/core/workspace.mjs`
- `tests/worktree-ownership.test.mjs`

### 阶段 3：模块化与硬门禁

- `scripts/server.mjs` 从约 1477 行降至约 1048 行，只保留 HTTP 路由、SSE、终端与启动装配
- 新增 `scripts/config/models.json`，模型 ID 外置
- 启动时仍用源码内置免费白名单硬校验，豆包/CodeBuddy 必须 `free_tier_verified: true` 且命中白名单，否则 `exit 1`
- `verdict passed` 无 `task.crossReview` 返回 `409`，只有 `force: true` 可跳过
- `init-project --test-cmd` 持久化到项目状态与 `.teamwork/BRIEF.md`
- 新增 `lastAssignedWorker`，修复异构换 worker 的派单统计
- 前端通过率使用 `Math.min(100, ...)` 封顶

关键文件：

- `scripts/config/models.json`
- `scripts/adapters/doubao.mjs`
- `scripts/adapters/codebuddy.mjs`
- `scripts/adapters/codex.mjs`
- `scripts/core/state.mjs`
- `tests/state-gates.test.mjs`

### 阶段 4：稳定性收口

- CLI 子进程 `spawn` 启用 `detached: true`，成为独立进程组
- 超时对负 PID 发 `SIGTERM`，2 秒内未退出补发 `SIGKILL`
- `ESRCH` 安全忽略
- `settled` 防重入，避免 timeout 与 exit 重复 resolve
- `body.prompt` 必须为非空字符串，否则 `400`
- `readJsonBody` 声明超限或流式累计超限立即 reject 并 `req.destroy()`
- `state.json` 仅保留最近 50 条终态任务（`passed` / `escalated_passed` / `error`），活跃任务全留，内存不裁剪
- 命令展示由真实 argv 生成，只脱敏末尾 prompt
- README / SKILL 统一“独立工作区（git worktree）”措辞，明确非 OS 级安全沙盒
- 补充 macOS / Linux 支持声明与 CLI 版本占位

关键文件：

- `scripts/core/process.mjs`
- `scripts/core/state.mjs`
- `tests/stability.test.mjs`
- `README.md`
- `SKILL.md`

### 阶段 5：最后收口

- `/api/tasks/run` 显式 `project_dir` 先过 `evaluateProjectDir`，越界直接 `400`，不创建 worktree；只有未传时才沿用 `activeProject.dir`
- worktree 审计改为从 `workspace.baseCommit` 起算：先 `git add -A`，再 `git diff --cached --name-status -z <baseCommit>`，覆盖 worker 自行 commit 与未 commit 变更
- 合并条件补齐 `HEAD !== baseCommit`：worker 已自行 commit 且工作区干净时不会被误判为空改动
- CodeBuddy 适配器识别 `type: "error"`；豆包适配器识别 `type: "error"` 与 `result.is_error`，进程退出 0 也必须抛错
- CodeBuddy 跨 worktree `--resume` 不再透传，改为把上一轮 `attempt.summary` 与 `commanderNotes` 注入本轮 prompt；豆包仍保留 `--resume`
- 复用 `task_id` 开新轮次、以及 `escalate-codex` 开新轮次时清空 `task.crossReview`
- `evaluateVerdictGate` 拒绝 `ownership_warning` / `merge_conflict` / `error` / `running` / `codex_rescuing` 直接通过
- 免费模型白名单改为精确 `ids`，移除 `prefixes`
- 非法 JSON 请求体 `400`；`ensureRepoBaseline` 增加一次 `git worktree prune`；SKILL / README / HANDOFF 的只读强度表述统一

关键文件：

- `scripts/server.mjs`
- `scripts/core/workspace.mjs`
- `scripts/core/state.mjs`
- `scripts/adapters/doubao.mjs`
- `scripts/adapters/codebuddy.mjs`
- `tests/security.test.mjs`
- `tests/worktree-ownership.test.mjs`
- `tests/state-gates.test.mjs`
- `tests/stability.test.mjs`
- `tests/adapter-errors.test.mjs`
- `SKILL.md`
- `README.md`

---

## 3. 自动化测试证据

执行命令：

```bash
npm test
```

最终结果：

```text
# tests 61
# suites 0
# pass 61
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 11082.438167
```

完整 TAP 输出已提交：

- `test-results/npm-test-2026-11-29-stage5.tap`
- 上一轮 50/50 证据保留在 `test-results/npm-test-2026-11-29.tap`

测试文件：

- `tests/smoke.test.mjs`
- `tests/security.test.mjs`
- `tests/worktree-ownership.test.mjs`
- `tests/state-gates.test.mjs`
- `tests/stability.test.mjs`
- `tests/adapter-errors.test.mjs`

测试端口分配：

- smoke：`18899`
- security：`18999`
- worktree：`18997`
- state-gates：`18996`
- stability：`18995`

---

## 4. 真实 macOS CLI 验证结果

验证环境：

| CLI | 版本 | 路径 |
| :--- | :--- | :--- |
| 豆包 | `2.38.4` | `/opt/homebrew/bin/doubao` |
| CodeBuddy | `2.187.0` | `/opt/homebrew/bin/codebuddy` |
| Codex | `0.172.0` | `/opt/homebrew/bin/codex` |

### 豆包

已验证可用：

```bash
doubao -C "$TMP" \
  --model person-deepseek-v4-1-flash-261017 \
  --effort high \
  --permission-mode ask_risky \
  --output-format stream-json \
  -p "只回复一行 OK" < /dev/null
```

验证结果：

- 只读提示成功，输出 `OK`，退出 `0`
- 写入文件成功，调用 `Write` 工具
- 使用 Bash 工具创建文件成功
- `--resume <session-id>` 成功，输出 `OK`

已验证失败：

```text
--permission-mode always_allow
→ exit 2
→ invalid_arguments
→ "所选权限模式不可用。"
```

因此 `scripts/adapters/doubao.mjs` 已固定为 `ask_risky`。

### CodeBuddy

只读已验证：

```bash
codebuddy -p \
  --model hy4flash-free \
  --output-format stream-json \
  --include-partial-messages \
  --tools Read,Glob,Grep \
  -- "只回复一行 OK" < /dev/null
```

结果：退出 `0`，输出 `result: "OK"`，`credits: 0`。

写路径已验证：

```bash
codebuddy -p \
  --model hy4flash-free \
  --output-format stream-json \
  --include-partial-messages \
  --permission-mode bypassPermissions \
  --tools Read,Write,Edit,Glob,Grep \
  -- "创建 verify.txt，内容为 CODEBUDDY_OK，然后只回复 DONE" < /dev/null
```

结果：退出 `0`，实际调用 `Write`，输出 `DONE`。

**阶段 5 已处理的 CodeBuddy 跨 worktree `--resume` 问题。**

CodeBuddy 的会话文件按 cwd 存放：

```text
~/.codebuddy/projects/<encoded-cwd>/<session-id>.jsonl
```

任务结束后 worktree 被销毁，直接 `--resume` 会返回：

```text
No conversation found with session ID: ...
```

当前策略：

- 不对 CodeBuddy 透传 `--resume`
- 当 `worker === 'codebuddy' && resume` 时，把上一轮 `attempt.summary`（最多 4000 字符）与 `task.commanderNotes`（最多 2000 字符）注入新一轮 prompt
- CodeBuddy 适配器已把 `type: "error"` 识别为失败并抛出，不再返回 `ok: true` + 空 `output`
- 豆包仍保留原生 `--resume`

### Codex

已验证命令形态：

```bash
codex exec \
  -C "$TMP" \
  -s workspace-write \
  --skip-git-repo-check \
  --json \
  -- "只回复一行 OK" < /dev/null
```

结果：退出 `0`，输出 `agent_message: "OK"` 与 `turn.completed`。

stderr 会出现 `Reading additional input from stdin...`，但服务端使用 `stdio: ['ignore', ...]`，不影响正常运行。

---

## 5. 服务级冒烟结果

安装目录：

```text
~/.gemini/config/skills/teamwork-free
```

服务：

```text
http://127.0.0.1:8799
```

已完成的服务级验证：

- 健康检查 `200`
- 无令牌写请求 `403`
- 恶意 Origin 写请求 `403`
- 缺失 `prompt` 的 `run` 请求 `400`，任务数不变
- 豆包只读任务成功，输出 `OK`
- CodeBuddy 只读任务成功，输出 `OK`
- 豆包任务交叉初审返回 `VERDICT: PASS`
- 豆包任务终审 `passed`
- 未交叉初审直接 `verdict passed` 被硬门禁拒绝，退出 `1`

---

## 6. Gemini 复核清单

建议按以下顺序复核：

1. **安全边界**
   - `scripts/core/security.mjs`：令牌、CORS、Host、读/写闸门、路径边界
   - 确认 `data/secret` 权限为 `0600`
   - 确认没有把令牌写入日志或前端

2. **worktree 隔离**
   - `scripts/core/workspace.mjs`
   - 核对 `git status --porcelain -uall -z` 是否覆盖重命名双路径
   - 核对越权文件、只读任务、合并冲突三条路径

3. **状态机与模型门禁**
   - `scripts/core/state.mjs`
   - `scripts/config/models.json`
   - 确认免费白名单硬校验不能通过修改 JSON 绕过
   - 确认 `verdict passed` 的 `409` 门禁

4. **进程回收**
   - `scripts/core/process.mjs`
   - 核对 `detached: true`、负 PID、`SIGTERM → 2s → SIGKILL`、`ESRCH`、`settled`

5. **输入与归档边界**
   - `body.prompt` 非空字符串校验
   - `readJsonBody` 超限 `req.destroy()`
   - 终态任务 50 条裁剪、活跃任务不裁剪

6. **文档诚实度**
   - README / SKILL 是否统一使用“独立工作区（git worktree）”
   - 是否明确“不是 OS 级安全沙盒”
   - 是否注明 macOS / Linux 与 CLI 版本占位

7. **真实 CLI 参数**
   - 复核 `scripts/adapters/doubao.mjs` 的 `ask_risky`
   - 复核 CodeBuddy 写路径参数
   - 复核 Codex `exec` 参数
   - 复核 CodeBuddy `resume` 的 prompt 上下文注入路径，确认没有再透传失效的 `--resume`

---

## 7. 复现命令

```bash
git clone https://github.com/PUUPXXP/teamwork-free.git
cd teamwork-free
npm test
bash install.sh
node ~/.gemini/config/skills/teamwork-free/scripts/tf.mjs status
```

直接手工验证 CLI 时必须关闭 stdin，否则豆包会等待管道输入：

```bash
< /dev/null
```

---

## 8. 当前未收口事项

- 豆包 `ask_risky` 是当前版本唯一验证可用的非交互权限模式，高风险操作仍可能被 CLI 拒绝
- Windows 未适配，依赖 POSIX 进程组与负 PID 信号语义
- 豆包只读审查仍是“提示词约束 + worktree 销毁”，不是 CLI 物理只读
- CodeBuddy 的 `resume` 已改为上下文注入，不再复用原会话；这是 CLI 会话目录随 cwd 变化的客观限制

已收口：

- CodeBuddy 跨 worktree `--resume` 失效
- CodeBuddy / 豆包适配器吞掉 `type: "error"` / `result.is_error`
- `project_dir` 绕过、worktree 自 commit 漏审、旧 `crossReview` 绕过、非可验收状态直通

以上为当前代码与实机验证的客观状态，未把未验证项写成已通过。
