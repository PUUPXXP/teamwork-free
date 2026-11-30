#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  TOKEN_HEADER,
  createCorsPolicy,
  createHostPolicy,
  createTokenVerifier,
  ensureSecret,
  evaluateProjectDir,
  evaluateReadAccess,
  evaluateWriteAccess,
  resolveAllowedRoots
} from './core/security.mjs';
import {
  checkOwnershipViolations,
  commitWorktreeChanges,
  createProjectMutex,
  createTaskWorktree,
  disposeWorktree,
  ensureRepoBaseline,
  inspectWorktreeChanges,
  mergeBranch
} from './core/workspace.mjs';
import {
  evaluateVerdictGate,
  loadState,
  recordTaskAssignment,
  recordWorkerRunMetrics,
  saveStateAtomic
} from './core/state.mjs';
import { resolveCliBin, resolveTimeoutConfig } from './core/process.mjs';
import { createDoubaoAdapter } from './adapters/doubao.mjs';
import { createCodebuddyAdapter } from './adapters/codebuddy.mjs';
import { createCodexAdapter } from './adapters/codex.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(SKILL_ROOT, 'web');
const DATA_DIR = process.env.TEAMWORK_FREE_DATA_DIR
  ? path.resolve(process.env.TEAMWORK_FREE_DATA_DIR)
  : path.join(SKILL_ROOT, 'data');
const SECRET_FILE = process.env.TEAMWORK_FREE_SECRET_FILE
  ? path.resolve(process.env.TEAMWORK_FREE_SECRET_FILE)
  : path.join(DATA_DIR, 'secret');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const PROJECTS_ROOT = process.env.TEAMWORK_FREE_PROJECTS_ROOT
  ? path.resolve(process.env.TEAMWORK_FREE_PROJECTS_ROOT)
  : path.join(os.homedir(), 'teamwork_projects');
const ALLOWED_ROOTS_RAW = process.env.TEAMWORK_ALLOWED_ROOTS || '';
const PORT = Number(process.env.TEAMWORK_FREE_PORT || 8799);
const HOST = '127.0.0.1';
const MODELS_FILE = process.env.TEAMWORK_FREE_MODELS_FILE
  ? path.resolve(process.env.TEAMWORK_FREE_MODELS_FILE)
  : path.join(__dirname, 'config', 'models.json');

// Built-in free whitelist. It deliberately does NOT come from models.json,
// otherwise a bad config could whitelist its own paid model.
const FREE_MODEL_RULES = {
  doubao: {
    ids: ['person-deepseek-v4-1-flash-261017']
  },
  codebuddy: {
    ids: ['hy4flash-free']
  }
};

function loadModels(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`无法读取模型配置 ${file}: ${err.message}`);
  }
  const models = parsed && parsed.models;
  if (!models || typeof models !== 'object') {
    throw new Error('模型配置缺少 models 对象');
  }
  for (const key of ['doubao', 'codebuddy', 'codex']) {
    const model = models[key];
    if (!model || typeof model !== 'object') {
      throw new Error(`缺少 ${key} 模型配置`);
    }
    for (const field of ['id', 'displayName', 'bin']) {
      if (typeof model[field] !== 'string' || !model[field].trim()) {
        throw new Error(`${key}.${field} 必须是非空字符串`);
      }
    }
    if (key === 'doubao' || key === 'codebuddy') {
      if (model.free_tier_verified !== true) {
        throw new Error(`${key} 未标记 free_tier_verified: true，拒绝启动`);
      }
      const rule = FREE_MODEL_RULES[key];
      if (!rule.ids.includes(model.id)) {
        throw new Error(`${key} 模型 ${model.id} 不在内置免费白名单，疑似付费档，拒绝启动`);
      }
    }
  }
  return models;
}

let MODELS;
try {
  MODELS = loadModels(MODELS_FILE);
} catch (err) {
  console.error(`[Teamwork Free] 模型配置校验失败：${err.message}`);
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(PROJECTS_ROOT, { recursive: true });

// Read/write split auth: the web dashboard is read-only and never sees this token.
// It is persisted at data/secret with 0o600 so only the local operator can read it.
const SECRET_STATE = ensureSecret(SECRET_FILE);
const verifyWriteToken = createTokenVerifier(SECRET_STATE.token);
const corsPolicy = createCorsPolicy({ port: PORT, originHost: HOST });
const hostPolicy = createHostPolicy({ port: PORT, host: HOST });
const allowedRoots = resolveAllowedRoots(ALLOWED_ROOTS_RAW, { homeDir: os.homedir() });
const SERVICE_TIMEOUT = resolveTimeoutConfig();
if (!SERVICE_TIMEOUT.ok) {
  console.error(`[Teamwork Free] 超时环境变量配置无效：${SERVICE_TIMEOUT.error}`);
  process.exit(1);
}

const state = loadState({ stateFile: STATE_FILE, models: MODELS });

// Merges into one main workspace are serialized; CLI workers keep running in
// parallel inside their own worktrees.
const projectMutex = createProjectMutex();

// Live in-memory runtime state for real-time CLI panes
const liveRuntime = {
  doubao: { status: 'idle', activeTask: null, startedAt: 0, lastActivityAt: 0, elapsedMs: 0, idleMs: 0, liveTokens: 0, liveTps: 0, buffer: [] },
  codebuddy: { status: 'idle', activeTask: null, startedAt: 0, lastActivityAt: 0, elapsedMs: 0, idleMs: 0, liveTokens: 0, liveTps: 0, buffer: [] },
  codex: { status: 'idle', activeTask: null, startedAt: 0, lastActivityAt: 0, elapsedMs: 0, idleMs: 0, liveTokens: 0, liveTps: 0, buffer: [] }
};

const MAX_TERM_ITEMS = 240;
const sseClients = new Set();

function saveState() {
  saveStateAtomic(STATE_FILE, state);
}

function broadcast(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

function pushTerm(worker, kind, text) {
  if (!text) return;
  const rt = liveRuntime[worker];
  if (!rt) return;
  const last = rt.buffer[rt.buffer.length - 1];
  // Merge consecutive streaming chunks of same kind ('out' or 'think') to keep buffer compact
  if (last && last.kind === kind && (kind === 'out' || kind === 'think') && last.text.length < 1600) {
    last.text += text;
    last.ts = Date.now();
  } else {
    rt.buffer.push({ kind, text, ts: Date.now() });
    if (rt.buffer.length > MAX_TERM_ITEMS) {
      rt.buffer.splice(0, rt.buffer.length - MAX_TERM_ITEMS);
    }
  }
  broadcast('term', { worker, kind, text, ts: Date.now() });
}

// Live 400ms ticker for active CLI panes
setInterval(() => {
  const now = Date.now();
  for (const worker of ['doubao', 'codebuddy', 'codex']) {
    const rt = liveRuntime[worker];
    if (rt.status !== 'idle' && rt.startedAt > 0) {
      rt.elapsedMs = now - rt.startedAt;
      rt.idleMs = rt.lastActivityAt > 0 ? Math.max(0, now - rt.lastActivityAt) : rt.elapsedMs;
      const sec = Math.max(0.2, rt.elapsedMs / 1000);
      rt.liveTps = Number((rt.liveTokens / sec).toFixed(1));
      broadcast('worker_tick', {
        worker,
        status: rt.status,
        elapsedMs: rt.elapsedMs,
        idleMs: rt.idleMs,
        liveTokens: rt.liveTokens,
        liveTps: rt.liveTps,
        activeTask: rt.activeTask
      });
    }
  }
}, 400);

function buildPublicSnapshot() {
  return {
    port: PORT,
    projectsRoot: PROJECTS_ROOT,
    lockedModels: MODELS,
    cliInstalled: {
      doubao: Boolean(resolveCliBin('doubao')),
      codebuddy: Boolean(resolveCliBin('codebuddy')),
      codex: Boolean(resolveCliBin('codex'))
    },
    activeProject: state.activeProject,
    projects: state.projects.slice(0, 10),
    workers: state.workers,
    live: liveRuntime,
    tasks: state.tasks.slice(0, 30),
    updatedAt: state.updatedAt
  };
}

// Adapter wiring: adapters own argv/stream parsing, server owns the terminal.
const executeDoubaoCli = createDoubaoAdapter({
  model: MODELS.doubao,
  onTerm: (kind, text) => pushTerm('doubao', kind, text),
  onLiveTokens: (tokens) => {
    liveRuntime.doubao.liveTokens = tokens;
  }
});

const executeCodebuddyCli = createCodebuddyAdapter({
  model: MODELS.codebuddy,
  onTerm: (kind, text) => pushTerm('codebuddy', kind, text),
  onLiveTokens: (tokens) => {
    liveRuntime.codebuddy.liveTokens = tokens;
  }
});

const executeCodexRescueCli = createCodexAdapter({
  model: MODELS.codex,
  onTerm: (kind, text) => pushTerm('codex', kind, text),
  onLiveTokens: (tokens) => {
    liveRuntime.codex.liveTokens = tokens;
  }
});

function setWorkerBusy(worker, status, activeTask) {
  const now = Date.now();
  const rt = liveRuntime[worker];
  rt.status = status;
  rt.activeTask = activeTask;
  rt.startedAt = now;
  rt.lastActivityAt = now;
  rt.elapsedMs = 0;
  rt.idleMs = 0;
  rt.liveTokens = 0;
  rt.liveTps = 0;
  broadcast('state_changed', buildPublicSnapshot());
}

function touchWorkerActivity(worker, ts = Date.now()) {
  const rt = liveRuntime[worker];
  if (!rt || rt.status === 'idle') return;
  rt.lastActivityAt = ts;
  rt.idleMs = 0;
}

function setWorkerIdle(worker) {
  const now = Date.now();
  const rt = liveRuntime[worker];
  rt.elapsedMs = rt.startedAt ? now - rt.startedAt : 0;
  rt.idleMs = rt.lastActivityAt ? Math.max(0, now - rt.lastActivityAt) : 0;
  rt.status = 'idle';
  rt.activeTask = null;
  rt.startedAt = 0;
  rt.lastActivityAt = 0;
  broadcast('state_changed', buildPublicSnapshot());
}

function buildTimeoutErrorFields(err) {
  if (err?.code !== 'idle_timeout' && err?.code !== 'max_timeout') return {};
  return {
    timeout_reason: err.code,
    elapsed_ms: err.elapsedMs,
    idle_ms: err.idleMs
  };
}

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let receivedBytes = 0;
    let settled = false;

    const fail = (err, { destroy = false } = {}) => {
      if (settled) return;
      settled = true;
      reject(err);
      if (destroy) {
        // Stop consuming the oversized body immediately instead of buffering
        // up to Content-Length while the client keeps streaming.
        try {
          req.destroy();
        } catch {
          // socket already closed
        }
      }
    };

    const declaredLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      fail(err, { destroy: true });
      return;
    }

    req.on('data', (chunk) => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_JSON_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        fail(err, { destroy: true });
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        const invalid = new Error(`Invalid JSON: ${err.message}`);
        invalid.statusCode = 400;
        reject(invalid);
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj, null, 2));
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, service: 'teamwork-free', port: PORT });
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, buildPublicSnapshot());
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(buildPublicSnapshot())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'POST' && pathname === '/api/terminal/clear') {
    const body = await readJsonBody(req);
    const w = body.worker;
    if (w && liveRuntime[w]) {
      liveRuntime[w].buffer = [];
      broadcast('state_changed', buildPublicSnapshot());
    } else {
      for (const k of ['doubao', 'codebuddy', 'codex']) liveRuntime[k].buffer = [];
      broadcast('state_changed', buildPublicSnapshot());
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/projects/init') {
    const body = await readJsonBody(req);
    const rawName = String(body.name || '').trim();
    if (!rawName) return sendJson(res, 400, { error: '必须提供项目名称 (name)' });
    const slug = rawName
      .toLowerCase()
      .replace(/[^a-z0-9_\-\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '') || `project-${Date.now()}`;

    // Path boundary: `custom_dir` must resolve (via fs.realpathSync, incl. the
    // nearest existing parent for a not-yet-created leaf) inside PROJECTS_ROOT
    // or an explicit TEAMWORK_ALLOWED_ROOTS entry. Anything else is a 400.
    const rawCustomDir = body.custom_dir === undefined || body.custom_dir === null ? '' : String(body.custom_dir).trim();
    const candidateDir = rawCustomDir || path.join(PROJECTS_ROOT, slug);
    const boundary = evaluateProjectDir(candidateDir, {
      projectsRoot: PROJECTS_ROOT,
      extraRoots: allowedRoots.accepted,
      homeDir: os.homedir()
    });
    if (!boundary.ok) {
      return sendJson(res, rawCustomDir ? 400 : 500, {
        error: `${rawCustomDir ? 'custom_dir 校验未通过' : '默认项目目录不可用'}：${boundary.error}`
      });
    }
    const projectDir = boundary.dir;
    const twDir = path.join(projectDir, '.teamwork');
    fs.mkdirSync(twDir, { recursive: true });

    const goal = String(body.goal || '').trim();
    const acceptance = String(body.acceptance || '').trim();
    const integrity = String(body.integrity || 'development').trim();
    const testCmd = String(body.test_cmd || '').trim();

    const briefMd = `# Project Brief: ${rawName}\n\n- **Directory**: \`${projectDir}\`\n- **Integrity Mode**: \`${integrity}\`\n- **Test Command**: \`${testCmd || '(未配置)'}\`\n- **Created At**: ${new Date().toISOString()}\n\n## Goal\n${goal || '(待补充)'}\n\n## Acceptance Criteria\n${acceptance || '(由指挥官执行独立验证)'}\n\n## Test Command\n${testCmd ? '```sh\n' + testCmd + '\n```' : '(未配置，终审时由指挥官手工验证)'}\n`;
    fs.writeFileSync(path.join(twDir, 'BRIEF.md'), briefMd, 'utf8');
    if (!fs.existsSync(path.join(twDir, 'PROGRESS.md'))) {
      fs.writeFileSync(path.join(twDir, 'PROGRESS.md'), `# Milestone Progress: ${rawName}\n\n`, 'utf8');
    }

    // Always leave a valid HEAD: worktrees are cut from it. `ensureRepoBaseline`
    // also appends `.worktrees/` to .gitignore and falls back to a bot identity
    // (`-c user.name/user.email`) when the machine has no git config.
    let baseline;
    try {
      baseline = ensureRepoBaseline(projectDir, { message: 'tf: baseline' });
    } catch (err) {
      return sendJson(res, 500, { error: `初始化 git 基线失败：${err.message}` });
    }

    const projRecord = {
      name: rawName,
      slug,
      dir: projectDir,
      goal,
      integrity,
      testCmd,
      baselineCommit: baseline.commit,
      createdAt: new Date().toISOString()
    };
    state.activeProject = projRecord;
    state.projects = [projRecord, ...state.projects.filter((p) => p.dir !== projectDir)].slice(0, 15);
    saveState();
    broadcast('state_changed', buildPublicSnapshot());
    return sendJson(res, 200, {
      ok: true,
      project: projRecord,
      baseline: { commit: baseline.commit, created: baseline.created }
    });
  }

  if (req.method === 'POST' && pathname === '/api/tasks/run') {
    const body = await readJsonBody(req);
    const rawPrompt = body.prompt;
    if (typeof rawPrompt !== 'string' || rawPrompt.trim().length === 0) {
      return sendJson(res, 400, { error: 'prompt 必须是非空字符串（trim 后长度必须大于 0）' });
    }
    const prompt = rawPrompt.trim();
    const worker = body.worker === 'codebuddy' ? 'codebuddy' : 'doubao';
    if (liveRuntime[worker].status !== 'idle') {
      return sendJson(res, 409, { error: `${worker} 当前正在执行另一个任务，请等待其完成或派发给另一位免费 AI` });
    }

    let projectDir;
    if (Object.prototype.hasOwnProperty.call(body, 'project_dir')) {
      const candidate = String(body.project_dir ?? '').trim();
      if (!candidate) {
        return sendJson(res, 400, { error: 'project_dir 不能为空' });
      }
      const boundary = evaluateProjectDir(candidate, {
        projectsRoot: PROJECTS_ROOT,
        extraRoots: allowedRoots.accepted,
        homeDir: os.homedir()
      });
      if (!boundary.ok) {
        return sendJson(res, 400, { error: `project_dir 校验未通过：${boundary.error}` });
      }
      projectDir = boundary.dir;
    } else {
      projectDir = state.activeProject?.dir;
    }
    if (!projectDir || !fs.existsSync(projectDir)) {
      return sendJson(res, 400, { error: '项目隔离目录不存在，请先调用 init-project 初始化 ~/teamwork_projects/<name>' });
    }

    const taskId = body.task_id || `tf_${crypto.randomBytes(4).toString('hex')}`;
    const title = String(body.title || '未命名模块任务').trim();
    const brief = String(body.brief || title).trim();
    const role = String(body.role || (worker === 'codebuddy' ? 'docs' : 'coding')).trim();
    const allowFiles = Array.isArray(body.allow_files)
      ? body.allow_files
      : String(body.allow_files || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    const readOnly = Boolean(body.read_only || role === 'explore');
    const unscoped = Boolean(body.unscoped);
    const effort = String(body.effort || (role === 'coding' ? 'high' : 'medium'));
    const resume = Boolean(body.resume);

    const timeoutCfg = resolveTimeoutConfig({
      taskTimeoutMs: body.timeout_ms,
      taskIdleTimeoutMs: body.idle_timeout_ms
    });
    if (!timeoutCfg.ok) {
      return sendJson(res, 400, { error: timeoutCfg.error });
    }

    // Hard rule: a write task must declare its file lock. Only an explicit
    // `unscoped: true` (CLI `--unscoped`) may turn the ownership audit off.
    if (!readOnly && !unscoped && allowFiles.length === 0) {
      return sendJson(res, 400, {
        error: '非只读任务必须通过 allow_files (--allow-files) 声明授权路径；如确需放开文件锁校验，请显式传 unscoped: true (--unscoped)。'
      });
    }

    // Isolate the worker in a throwaway worktree cut from the main HEAD.
    let workspace;
    try {
      workspace = createTaskWorktree({ projectDir, taskId, worker });
    } catch (err) {
      return sendJson(res, 400, { error: `无法创建隔离工作树：${err.message}` });
    }

    let task = state.tasks.find((t) => t.id === taskId);
    const isNewTask = !task;
    if (!task) {
      task = {
        id: taskId,
        title,
        brief,
        role,
        projectDir,
        projectName: state.activeProject?.name || path.basename(projectDir),
        primaryWorker: worker,
        allowFiles,
        unscoped,
        status: 'running',
        strikes: 0,
        needsCodexRescue: false,
        attempts: [],
        crossReview: null,
        sessions: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      state.tasks.unshift(task);
      recordTaskAssignment(state, task, worker, { isNewTask: true });
    } else {
      // A reused task_id starts a new round: the previous round's review must
      // never authorize this round's `verdict passed`.
      task.crossReview = null;
      task.status = 'running';
      task.updatedAt = new Date().toISOString();
      if (allowFiles.length > 0) task.allowFiles = allowFiles;
      if (unscoped) task.unscoped = true;
      // Heterogeneous retry: switching worker on the same task counts one new
      // assignment for the new worker; same-worker rework does not double count.
      recordTaskAssignment(state, task, worker);
    }
    saveState();

    const ownershipInstruction = readOnly
      ? `\n\n【Teamwork 权限红线】当前为只读探路模式，严禁创建、修改或删除任何文件！`
      : task.allowFiles.length > 0
      ? `\n\n【Teamwork 文件独占锁】你仅被授权创建、修改或删除以下路径：${task.allowFiles.join(', ')}。严禁触碰任何其他文件，也不要运行破坏性命令！`
      : `\n\n【Teamwork 无锁模式】本任务已显式声明 unscoped，仍请只改与任务相关的文件，保持工作区整洁。`;

    const previousAttempt = task.attempts[task.attempts.length - 1];
    const codebuddyResumeContext =
      worker === 'codebuddy' && resume && previousAttempt
        ? [
            `\n\n【CodeBuddy 返工上下文】`,
            `- 上一轮输出摘要：${String(previousAttempt.summary || '(无摘要)').trim().slice(0, 4000)}`,
            `- 指挥官返工意见：${String(task.commanderNotes || '(无)').trim().slice(0, 2000)}`,
            `- 本次必须针对上述问题完成修正，不要重复上一轮的失败路径。`
          ].join('\n')
        : '';

    const fullPrompt = `${prompt}${ownershipInstruction}${codebuddyResumeContext}`;
    const attemptNo = task.attempts.length + 1;

    setWorkerBusy(worker, 'running', {
      taskId: task.id,
      title: task.title,
      brief: task.brief,
      role: task.role,
      allowFiles: task.allowFiles,
      attemptNo,
      effort
    });

    let responseStatus = 200;
    let responsePayload = null;
    try {
      const prevSessionId = task.sessions?.[worker] || '';
      const execRes =
        worker === 'doubao'
          ? await executeDoubaoCli({
              projectDir: workspace.path,
              prompt: fullPrompt,
              effort,
              sessionId: prevSessionId,
              resume: resume && Boolean(prevSessionId),
              readOnly,
              timeoutMs: timeoutCfg.timeoutMs,
              idleTimeoutMs: timeoutCfg.idleTimeoutMs,
              onActivity: (ts) => touchWorkerActivity('doubao', ts)
            })
          : await executeCodebuddyCli({
              projectDir: workspace.path,
              prompt: fullPrompt,
              sessionId: prevSessionId,
              // CodeBuddy stores conversations under a cwd-derived path; its
              // --resume cannot find a session once the old worktree is gone.
              // Keep the CLI non-resuming and inject context into the prompt.
              resume: false,
              readOnly,
              allowedTools: body.allowed_tools || 'Bash,Read,Write,Edit,Glob,Grep',
              timeoutMs: timeoutCfg.timeoutMs,
              idleTimeoutMs: timeoutCfg.idleTimeoutMs,
              onActivity: (ts) => touchWorkerActivity('codebuddy', ts)
            });

      // Full audit from the worktree's base commit: covers both uncommitted
      // edits and files the worker committed by itself inside the worktree.
      const audit = inspectWorktreeChanges(workspace.path, { baseCommit: workspace.baseCommit });
      const touchedFiles = audit.paths;
      const violations = checkOwnershipViolations(touchedFiles, task.allowFiles, { readOnly, unscoped });

      const headAdvanced = audit.head !== workspace.baseCommit;
      let mergeInfo = { attempted: false, merged: false, conflict: false, commit: null, error: '' };
      if (!readOnly && violations.length === 0 && (touchedFiles.length > 0 || headAdvanced)) {
        const commitResult = commitWorktreeChanges(
          workspace.path,
          `tf: ${task.id} attempt ${attemptNo} (${worker})`
        );
        mergeInfo.attempted = true;
        mergeInfo.commit = commitResult.commit;
        // Serialize only the merge, never the worker itself.
        const mergeResult = await projectMutex.withLock(workspace.repoDir, () =>
          mergeBranch({
            projectDir: workspace.repoDir,
            branch: workspace.branch,
            message: `tf: merge ${workspace.branch}`
          })
        );
        mergeInfo.merged = mergeResult.merged;
        mergeInfo.conflict = mergeResult.conflict;
        mergeInfo.error = mergeResult.error || '';
      }

      if (execRes.sessionId) {
        task.sessions[worker] = execRes.sessionId;
      }
      recordWorkerRunMetrics(state, worker, {
        promptTokens: execRes.promptTokens,
        completionTokens: execRes.completionTokens,
        durationMs: execRes.durationMs,
        isCrossReview: false
      });

      const attemptRecord = {
        attemptNo,
        worker,
        model: execRes.model,
        durationMs: execRes.durationMs,
        promptTokens: execRes.promptTokens,
        completionTokens: execRes.completionTokens,
        tps: execRes.tps,
        touchedFiles,
        ownershipViolations: violations,
        mergeStatus: mergeInfo.conflict ? 'merge_conflict' : mergeInfo.merged ? 'merged' : 'not_merged',
        mergeCommit: mergeInfo.commit,
        summary: execRes.content.slice(0, 1200),
        ts: new Date().toISOString()
      };
      task.attempts.push(attemptRecord);
      task.status =
        violations.length > 0 ? 'ownership_warning' : mergeInfo.conflict ? 'merge_conflict' : 'awaiting_review';
      task.updatedAt = new Date().toISOString();
      saveState();
      setWorkerIdle(worker);

      responsePayload = {
        ok: true,
        task_id: task.id,
        is_new_task: isNewTask,
        attempt_no: attemptNo,
        worker,
        model: execRes.model,
        session_id: execRes.sessionId,
        duration_ms: execRes.durationMs,
        prompt_tokens: execRes.promptTokens,
        completion_tokens: execRes.completionTokens,
        tps: execRes.tps,
        touched_files: touchedFiles,
        ownership_violations: violations,
        task_status: task.status,
        worktree_branch: workspace.branch,
        merged: mergeInfo.merged,
        merge_conflict: mergeInfo.conflict,
        merge_error: mergeInfo.error,
        output: execRes.content
      };
    } catch (err) {
      task.status = 'error';
      task.updatedAt = new Date().toISOString();
      saveState();
      setWorkerIdle(worker);
      responseStatus = 502;
      responsePayload = { error: err.message, task_id: task.id, ...buildTimeoutErrorFields(err) };
    } finally {
      // Violations and read-only reviews are discarded here: the main workspace
      // never sees them. Merged branches are already in main, so both are safe.
      disposeWorktree({ projectDir: workspace.repoDir, worktreePath: workspace.path, branch: workspace.branch });
    }
    // Only answer after the worktree + branch are fully gone, otherwise a fast
    // client can observe the still-registered throwaway branch.
    return sendJson(res, responseStatus, responsePayload);
  }

  if (req.method === 'POST' && pathname === '/api/tasks/cross-review') {
    const body = await readJsonBody(req);
    const task = state.tasks.find((t) => t.id === body.task_id);
    if (!task) return sendJson(res, 404, { error: `未找到任务 ${body.task_id}` });

    const lastAttempt = task.attempts[task.attempts.length - 1];
    const authorWorker = lastAttempt?.worker || task.primaryWorker;
    const reviewer = authorWorker === 'doubao' ? 'codebuddy' : 'doubao';

    if (liveRuntime[reviewer].status !== 'idle') {
      return sendJson(res, 409, { error: `交叉审查员 ${reviewer} 当前忙碌中，请稍候再试` });
    }

    const filesList =
      (lastAttempt?.touchedFiles?.length ? lastAttempt.touchedFiles : task.allowFiles).join(', ') || '项目内相关文件';

    const reviewPrompt = [
      `你是 Teamwork Free 的独立只读交叉初审员（Critic）。刚刚另一位工程师 (${authorWorker}) 完成了以下任务：`,
      `- 任务标题：${task.title}`,
      `- 任务要求：${task.brief}`,
      `- 涉及文件：${filesList}`,
      body.extra_criteria ? `- 补充检查项：${body.extra_criteria}` : '',
      ``,
      `请你直接读取上述文件（严禁修改任何文件！），严格检查：`,
      `1. 功能逻辑/文档内容是否完整覆盖了任务要求，有无明显 Bug、遗漏、参数名不一致或空壳实现；`,
      `2. 边界条件与错误处理是否稳妥。`,
      ``,
      `请在回复第一行明确输出 \`VERDICT: PASS\` 或 \`VERDICT: ISSUES\`，随后用精炼要点列出检查结论（不超过 250 字）。`
    ]
      .filter(Boolean)
      .join('\n');

    // Reviews run in a one-shot throwaway worktree: any edit the "read-only"
    // reviewer makes is recorded as `accidental_edits` and then destroyed, so
    // the main workspace is physically protected.
    let workspace;
    try {
      workspace = createTaskWorktree({
        projectDir: task.projectDir,
        taskId: `${task.id}-xrev`,
        worker: reviewer
      });
    } catch (err) {
      return sendJson(res, 400, { error: `无法创建只读审查工作树：${err.message}` });
    }

    task.status = 'cross_reviewing';
    saveState();

    setWorkerBusy(reviewer, 'cross_review', {
      taskId: task.id,
      title: `[交叉初审] ${task.title}`,
      brief: `审查 ${authorWorker === 'doubao' ? '豆包 DeepSeek' : 'CodeBuddy 混元'} 的产物 (${filesList})`,
      role: 'cross_review',
      allowFiles: [],
      attemptNo: task.attempts.length
    });

    let responseStatus = 200;
    let responsePayload = null;
    try {
      const execRes =
        reviewer === 'codebuddy'
          ? await executeCodebuddyCli({
              projectDir: workspace.path,
              prompt: reviewPrompt,
              readOnly: true,
              timeoutMs: SERVICE_TIMEOUT.timeoutMs,
              idleTimeoutMs: SERVICE_TIMEOUT.idleTimeoutMs,
              onActivity: (ts) => touchWorkerActivity('codebuddy', ts)
            })
          : await executeDoubaoCli({
              projectDir: workspace.path,
              prompt: reviewPrompt,
              effort: 'medium',
              readOnly: true,
              timeoutMs: SERVICE_TIMEOUT.timeoutMs,
              idleTimeoutMs: SERVICE_TIMEOUT.idleTimeoutMs,
              onActivity: (ts) => touchWorkerActivity('doubao', ts)
            });

      const audit = inspectWorktreeChanges(workspace.path, { baseCommit: workspace.baseCommit });
      const accidentalEdits = audit.paths;

      recordWorkerRunMetrics(state, reviewer, {
        promptTokens: execRes.promptTokens,
        completionTokens: execRes.completionTokens,
        durationMs: execRes.durationMs,
        isCrossReview: true
      });

      const passed = /VERDICT:\s*PASS/i.test(execRes.content) && !/VERDICT:\s*ISSUES/i.test(execRes.content);
      task.crossReview = {
        reviewer,
        model: execRes.model,
        passed,
        durationMs: execRes.durationMs,
        tokens: execRes.promptTokens + execRes.completionTokens,
        tps: execRes.tps,
        accidentalEdits,
        report: execRes.content,
        ts: new Date().toISOString()
      };
      task.status = passed ? 'cross_passed' : 'cross_flagged';
      task.updatedAt = new Date().toISOString();
      saveState();
      setWorkerIdle(reviewer);

      responsePayload = {
        ok: true,
        task_id: task.id,
        reviewer,
        model: execRes.model,
        cross_passed: passed,
        duration_ms: execRes.durationMs,
        tps: execRes.tps,
        accidental_edits: accidentalEdits,
        report: execRes.content
      };
    } catch (err) {
      task.status = 'awaiting_review';
      saveState();
      setWorkerIdle(reviewer);
      responseStatus = 502;
      responsePayload = { error: err.message, task_id: task.id, ...buildTimeoutErrorFields(err) };
    } finally {
      // Never merged: the review worktree is always thrown away.
      disposeWorktree({
        projectDir: workspace.repoDir,
        worktreePath: workspace.path,
        branch: workspace.branch
      });
    }
    return sendJson(res, responseStatus, responsePayload);
  }

  if (req.method === 'POST' && pathname === '/api/tasks/verdict') {
    const body = await readJsonBody(req);
    const task = state.tasks.find((t) => t.id === body.task_id);
    if (!task) return sendJson(res, 404, { error: `未找到任务 ${body.task_id}` });

    const outcome = body.outcome === 'passed' ? 'passed' : 'rework';
    const notes = String(body.notes || '').trim();
    const lastAttempt = task.attempts[task.attempts.length - 1];
    const creditWorker = lastAttempt?.worker || task.primaryWorker;

    if (outcome === 'passed') {
      const gate = evaluateVerdictGate(task, { force: Boolean(body.force) });
      if (!gate.ok) {
        return sendJson(res, gate.status, { error: gate.error, code: gate.code || 'CROSS_REVIEW_REQUIRED' });
      }
      const wasAlreadyPassed = task.status === 'passed' || task.status === 'escalated_passed';
      task.status = creditWorker === 'codex' ? 'escalated_passed' : 'passed';
      task.commanderNotes = notes;
      task.updatedAt = new Date().toISOString();

      if (!wasAlreadyPassed && state.workers[creditWorker]) {
        if (creditWorker === 'codex') {
          state.workers.codex.tasks_passed += 1;
        } else {
          state.workers[creditWorker].tasks_passed += 1;
          if (task.strikes === 0 && task.attempts.length === 1) {
            state.workers[creditWorker].first_pass_count += 1;
          }
        }
      }

      // Append milestone entry to .teamwork/PROGRESS.md
      try {
        const progressFile = path.join(task.projectDir, '.teamwork', 'PROGRESS.md');
        if (fs.existsSync(path.dirname(progressFile))) {
          const line = `- [x] **${task.title}** (${creditWorker} · ${task.attempts.length} 轮) — ${notes || '指挥官终审通过'}\n`;
          fs.appendFileSync(progressFile, line, 'utf8');
        }
      } catch {
        // ignore
      }
    } else {
      task.strikes += 1;
      if (state.workers[creditWorker]) {
        state.workers[creditWorker].rework_count += 1;
      }
      task.needsCodexRescue = task.strikes >= 2;
      task.status = task.needsCodexRescue ? 'needs_codex_rescue' : 'rework_needed';
      task.commanderNotes = notes;
      task.updatedAt = new Date().toISOString();
    }

    saveState();
    broadcast('state_changed', buildPublicSnapshot());
    return sendJson(res, 200, {
      ok: true,
      task_id: task.id,
      status: task.status,
      strikes: task.strikes,
      needs_codex_rescue: task.needsCodexRescue,
      recommendation: task.needsCodexRescue
        ? '免费模型已连续两次返工未过（两振出局），请调用 escalate-codex 让 Codex CLI 介入攻坚！'
        : outcome === 'rework'
        ? `当前第 ${task.strikes} 振，建议携带审查报错返工（可原会话 --resume 或切换另一位免费模型异构重试）。`
        : '任务已正式验收归档！'
    });
  }

  if (req.method === 'POST' && pathname === '/api/tasks/escalate-codex') {
    const body = await readJsonBody(req);
    const task = state.tasks.find((t) => t.id === body.task_id);
    if (!task) return sendJson(res, 404, { error: `未找到任务 ${body.task_id}` });

    if (task.strikes < 2 && !body.force) {
      return sendJson(res, 400, {
        error: `该任务当前仅返工 ${task.strikes} 次（未满两振），请优先使用免费双模型返工；确需强行拉起可传 force=true。`
      });
    }
    if (liveRuntime.codex.status !== 'idle') {
      return sendJson(res, 409, { error: 'Codex CLI 当前正在执行另一项攻坚任务' });
    }

    // The rescue path is a write path too: it must declare its file lock or
    // explicitly opt into unscoped mode.
    const unscoped = Boolean(task.unscoped);
    if ((!Array.isArray(task.allowFiles) || task.allowFiles.length === 0) && !unscoped) {
      return sendJson(res, 400, {
        error: '该任务未声明 allow_files，Codex 救援无法确定文件边界；请先用带 --allow-files 的任务重建，或显式使用 --unscoped 放开校验。'
      });
    }

    let workspace;
    try {
      workspace = createTaskWorktree({
        projectDir: task.projectDir,
        taskId: `${task.id}-codex`,
        worker: 'codex'
      });
    } catch (err) {
      return sendJson(res, 400, { error: `无法创建 Codex 隔离工作树：${err.message}` });
    }

    recordTaskAssignment(state, task, 'codex');
    // A Codex rescue is a fresh round; old cross-review must not gate-bypass it.
    task.crossReview = null;
    task.status = 'codex_rescuing';
    saveState();

    const rescuePrompt = [
      `【Teamwork Free 两振升级攻坚任务】`,
      `两个免费模型已完成前期尝试但连续两次返工未通过验收，现在由你（Codex CLI）接管解决该硬骨头模块：`,
      `- 任务标题：${task.title}`,
      `- 任务目标：${task.brief}`,
      task.allowFiles?.length ? `- 授权修改文件：${task.allowFiles.join(', ')}` : '',
      task.commanderNotes ? `- 前序失败原因与审查反馈：${task.commanderNotes}` : '',
      body.prompt ? `\n补充攻坚要求：\n${body.prompt}` : '',
      `\n请直接修复问题并确保逻辑严密、边界完整，完成后简明总结修复点。`
    ]
      .filter(Boolean)
      .join('\n');

    setWorkerBusy('codex', 'rescuing', {
      taskId: task.id,
      title: `[两振升级救援] ${task.title}`,
      brief: body.prompt || task.commanderNotes || task.brief,
      role: 'codex_rescue',
      allowFiles: task.allowFiles,
      attemptNo: task.attempts.length + 1
    });

    let responseStatus = 200;
    let responsePayload = null;
    try {
      const attemptNo = task.attempts.length + 1;
      const execRes = await executeCodexRescueCli({
        projectDir: workspace.path,
        prompt: rescuePrompt,
        timeoutMs: SERVICE_TIMEOUT.timeoutMs,
        idleTimeoutMs: SERVICE_TIMEOUT.idleTimeoutMs,
        onActivity: (ts) => touchWorkerActivity('codex', ts)
      });

      const audit = inspectWorktreeChanges(workspace.path, { baseCommit: workspace.baseCommit });
      const touchedFiles = audit.paths;
      const violations = checkOwnershipViolations(touchedFiles, task.allowFiles, { readOnly: false, unscoped });

      const headAdvanced = audit.head !== workspace.baseCommit;
      let mergeInfo = { attempted: false, merged: false, conflict: false, commit: null, error: '' };
      if (violations.length === 0 && (touchedFiles.length > 0 || headAdvanced)) {
        const commitResult = commitWorktreeChanges(
          workspace.path,
          `tf: ${task.id} attempt ${attemptNo} (codex)`
        );
        mergeInfo.attempted = true;
        mergeInfo.commit = commitResult.commit;
        const mergeResult = await projectMutex.withLock(workspace.repoDir, () =>
          mergeBranch({
            projectDir: workspace.repoDir,
            branch: workspace.branch,
            message: `tf: merge ${workspace.branch}`
          })
        );
        mergeInfo.merged = mergeResult.merged;
        mergeInfo.conflict = mergeResult.conflict;
        mergeInfo.error = mergeResult.error || '';
      }

      recordWorkerRunMetrics(state, 'codex', {
        promptTokens: execRes.promptTokens,
        completionTokens: execRes.completionTokens,
        durationMs: execRes.durationMs,
        isCrossReview: false
      });

      task.attempts.push({
        attemptNo,
        worker: 'codex',
        model: 'codex-cli',
        durationMs: execRes.durationMs,
        promptTokens: execRes.promptTokens,
        completionTokens: execRes.completionTokens,
        tps: execRes.tps,
        touchedFiles,
        ownershipViolations: violations,
        mergeStatus: mergeInfo.conflict ? 'merge_conflict' : mergeInfo.merged ? 'merged' : 'not_merged',
        mergeCommit: mergeInfo.commit,
        summary: execRes.content.slice(0, 1200),
        ts: new Date().toISOString()
      });
      task.status =
        violations.length > 0 ? 'ownership_warning' : mergeInfo.conflict ? 'merge_conflict' : 'awaiting_review';
      task.updatedAt = new Date().toISOString();
      saveState();
      setWorkerIdle('codex');

      responsePayload = {
        ok: true,
        task_id: task.id,
        worker: 'codex',
        duration_ms: execRes.durationMs,
        prompt_tokens: execRes.promptTokens,
        completion_tokens: execRes.completionTokens,
        tps: execRes.tps,
        touched_files: touchedFiles,
        ownership_violations: violations,
        task_status: task.status,
        worktree_branch: workspace.branch,
        merged: mergeInfo.merged,
        merge_conflict: mergeInfo.conflict,
        merge_error: mergeInfo.error,
        output: execRes.content
      };
    } catch (err) {
      task.status = 'needs_codex_rescue';
      saveState();
      setWorkerIdle('codex');
      responseStatus = 502;
      responsePayload = { error: err.message, task_id: task.id, ...buildTimeoutErrorFields(err) };
    } finally {
      disposeWorktree({ projectDir: workspace.repoDir, worktreePath: workspace.path, branch: workspace.branch });
    }
    return sendJson(res, responseStatus, responsePayload);
  }

  return sendJson(res, 404, { error: `Unknown API endpoint: ${pathname}` });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (urlObj.pathname.startsWith('/api/')) {
      // Strict CORS: only the allow-listed dashboard Origin gets ACAO; never `*`.
      const allowedOrigin = corsPolicy.apply(req, res);

      if (!hostPolicy.isAllowed(req.headers.host)) {
        return sendJson(res, 403, { error: `Host 头被拒绝: ${req.headers.host}` });
      }

      if (req.method === 'OPTIONS') {
        if (!allowedOrigin) {
          return sendJson(res, 403, { error: '预检请求被拒绝：Origin 不在白名单内' });
        }
        res.writeHead(204, {
          'Access-Control-Allow-Origin': allowedOrigin,
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': `Content-Type, ${TOKEN_HEADER}`,
          'Access-Control-Max-Age': '600'
        });
        return res.end();
      }

      // Read/write split: GET/HEAD are token-free but same-origin only;
      // every POST is cross-origin-blocked and requires x-tf-token.
      const isWriteMethod = req.method !== 'GET' && req.method !== 'HEAD';
      const gate = isWriteMethod
        ? evaluateWriteAccess({
            origin: req.headers.origin,
            token: req.headers[TOKEN_HEADER],
            policy: corsPolicy,
            verifyToken: verifyWriteToken
          })
        : evaluateReadAccess({
            origin: req.headers.origin,
            secFetchSite: req.headers['sec-fetch-site'],
            policy: corsPolicy
          });

      if (!gate.ok) {
        return sendJson(res, 403, { error: gate.error });
      }
      return await handleApi(req, res, urlObj);
    }

    const relPath = urlObj.pathname === '/' ? 'index.html' : urlObj.pathname.replace(/^\/+/, '');
    const safePath = path.normalize(path.join(WEB_DIR, relPath));
    const insideWebDir = safePath === WEB_DIR || safePath.startsWith(`${WEB_DIR}${path.sep}`);
    if (!insideWebDir || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }

    const ext = path.extname(safePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(safePath).pipe(res);
  } catch (err) {
    if (res.destroyed || res.writableEnded) return;
    sendJson(res, Number(err?.statusCode) || 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[Teamwork Free] Live Dashboard & Orchestrator listening on http://${HOST}:${PORT}`);
  const secretLabel = path.relative(SKILL_ROOT, SECRET_FILE);
  const displaySecret = secretLabel && !secretLabel.startsWith('..') ? secretLabel : SECRET_FILE;
  console.log(
    `[Teamwork Free] write token ${SECRET_STATE.created ? 'generated' : 'loaded'} at ${displaySecret} (mode 0600) · every POST /api/* requires ${TOKEN_HEADER}`
  );
  if (allowedRoots.rejected.length > 0) {
    console.warn(
      `[Teamwork Free] TEAMWORK_ALLOWED_ROOTS 忽略了 ${allowedRoots.rejected.length} 个条目: ` +
        allowedRoots.rejected.map((r) => `${r.entry} (${r.reason})`).join('; ')
    );
  }
});
