/**
 * Persistent state, task status gates and worker accounting.
 * `state.json` writes stay atomic (temp file + rename).
 */
import fs from 'node:fs';
import path from 'node:path';

const WORKER_KEYS = ['doubao', 'codebuddy', 'codex'];
const TERMINAL_TASK_STATUSES = new Set(['passed', 'escalated_passed', 'error']);
const PERSISTED_TERMINAL_TASK_LIMIT = 50;

export function createEmptyWorkerStats(workerKey, model = {}) {
  return {
    worker: workerKey,
    model_id: model.id || '',
    display_name: model.displayName || workerKey,
    vendor: model.vendor || '',
    runs: 0,
    tasks_assigned: 0,
    tasks_passed: 0,
    first_pass_count: 0,
    rework_count: 0,
    cross_reviews_done: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    total_duration_ms: 0,
    avg_tps: 0,
    tps_samples: []
  };
}

export function loadState({ stateFile, models }) {
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && parsed.workers && Array.isArray(parsed.tasks)) {
        for (const key of WORKER_KEYS) {
          if (!parsed.workers[key]) parsed.workers[key] = createEmptyWorkerStats(key, models[key]);
        }
        // Backfill the assignment marker for tasks created before stage 3.
        for (const task of parsed.tasks) {
          if (!task.lastAssignedWorker) {
            const lastAttempt = Array.isArray(task.attempts) && task.attempts.length
              ? task.attempts[task.attempts.length - 1]
              : null;
            task.lastAssignedWorker = lastAttempt?.worker || task.primaryWorker || '';
          }
        }
        return parsed;
      }
    }
  } catch {
    // fall through to a clean state
  }
  return {
    activeProject: null,
    projects: [],
    workers: {
      doubao: createEmptyWorkerStats('doubao', models.doubao),
      codebuddy: createEmptyWorkerStats('codebuddy', models.codebuddy),
      codex: createEmptyWorkerStats('codex', models.codex)
    },
    tasks: [],
    updatedAt: new Date().toISOString()
  };
}

/**
 * `state.json` must not grow forever. Only terminal tasks are capped; every
 * active/pending task is kept regardless of count. The in-memory `state.tasks`
 * is left untouched so the dashboard can still show the full session.
 */
export function pruneTasksForPersistence(tasks, limit = PERSISTED_TERMINAL_TASK_LIMIT) {
  if (!Array.isArray(tasks)) return [];
  const terminal = tasks.filter((task) => TERMINAL_TASK_STATUSES.has(task?.status));
  if (terminal.length <= limit) return tasks;
  const taskTime = (task) => {
    const stamp = Date.parse(task?.updatedAt || task?.createdAt || '');
    return Number.isFinite(stamp) ? stamp : 0;
  };
  const keep = new Set(
    [...terminal].sort((a, b) => taskTime(b) - taskTime(a)).slice(0, limit)
  );
  return tasks.filter((task) => !TERMINAL_TASK_STATUSES.has(task?.status) || keep.has(task));
}

export function saveStateAtomic(stateFile, state) {
  state.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const persisted = { ...state, tasks: pruneTasksForPersistence(state.tasks) };
  const tmp = `${stateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8');
  fs.renameSync(tmp, stateFile);
}

export function recordWorkerRunMetrics(state, workerKey, { promptTokens, completionTokens, durationMs, isCrossReview = false }) {
  const worker = state.workers[workerKey];
  if (!worker) return;
  worker.runs += 1;
  if (isCrossReview) worker.cross_reviews_done += 1;
  worker.prompt_tokens += promptTokens;
  worker.completion_tokens += completionTokens;
  worker.total_tokens += promptTokens + completionTokens;
  worker.total_duration_ms += durationMs;
  const tps = Number((completionTokens / Math.max(0.2, durationMs / 1000)).toFixed(1));
  worker.tps_samples = [...(worker.tps_samples || []).slice(-11), tps];
  const totalSec = Math.max(0.2, worker.total_duration_ms / 1000);
  worker.avg_tps = Number((worker.completion_tokens / totalSec).toFixed(1));
}

/**
 * Count a task assignment exactly once per worker:
 * - new task: +1 for its first worker
 * - same task, same worker retry/rework: no double count
 * - same task, different worker (heterogeneous retry): +1 for the new worker
 */
export function recordTaskAssignment(state, task, workerKey, { isNewTask = false } = {}) {
  const previous =
    task.lastAssignedWorker ||
    (Array.isArray(task.attempts) && task.attempts.length
      ? task.attempts[task.attempts.length - 1].worker
      : task.primaryWorker || '');
  const shouldCount = isNewTask || previous !== workerKey;
  task.lastAssignedWorker = workerKey;
  if (shouldCount && state.workers[workerKey]) {
    state.workers[workerKey].tasks_assigned += 1;
  }
  return shouldCount;
}

/**
 * Hard gate for `verdict passed`: cross-review must have been executed first
 * for this round, and the task must not be in a non-reviewable state.
 * `force: true` (CLI `--force`) is the only bypass.
 */
export function evaluateVerdictGate(task, { force = false } = {}) {
  if (force) return { ok: true, forced: true };

  const blockedStatuses = {
    ownership_warning: '任务存在越权文件改动，必须先处理归属告警',
    merge_conflict: '任务合并冲突，必须先解决冲突并重新验证',
    error: '任务上一轮执行失败，必须重新运行成功后才能验收',
    running: '任务仍在执行中，不能提前验收',
    codex_rescuing: 'Codex 救援仍在执行中，不能提前验收'
  };
  if (blockedStatuses[task.status]) {
    return {
      ok: false,
      status: 409,
      code: 'STATE_GATE_BLOCKED',
      error: `当前任务状态为 ${task.status}：${blockedStatuses[task.status]}；如确需跳过，请显式传 force: true (--force)。`
    };
  }

  if (!task.crossReview) {
    return {
      ok: false,
      status: 409,
      code: 'CROSS_REVIEW_REQUIRED',
      error: '终审通过前必须先执行 cross-review（交叉初审），当前任务尚无 crossReview 记录；如确需跳过，请显式传 force: true (--force)。'
    };
  }
  return { ok: true, forced: false };
}
