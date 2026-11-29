#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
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
  commitWorktreeChanges,
  createProjectMutex,
  createTaskWorktree,
  disposeWorktree,
  ensureRepoBaseline,
  inspectWorktreeChanges,
  mergeBranch
} from './core/workspace.mjs';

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

const EXTRA_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.npm-global', 'bin'),
  path.join(os.homedir(), '.local', 'bin')
];
// Test/advanced hook: lets an operator (or the regression suite) put mock CLIs
// ahead of the system ones without touching the real doubao/codebuddy/codex.
const CLI_BIN_OVERRIDE = process.env.TEAMWORK_CLI_BIN_DIR
  ? path.resolve(process.env.TEAMWORK_CLI_BIN_DIR)
  : '';

// Hard-locked free models to guarantee zero credit / zero cash cost
const LOCKED_MODELS = {
  doubao: {
    id: 'person-deepseek-v4-1-flash-261017',
    displayName: 'DeepSeek V4.1 Flash',
    vendor: '豆包 CLI (免费锁死)',
    bin: 'doubao'
  },
  codebuddy: {
    id: 'hy4flash-free',
    displayName: '混元 4 Flash Free',
    vendor: 'CodeBuddy CLI (免费锁死)',
    bin: 'codebuddy'
  },
  codex: {
    id: 'codex-default',
    displayName: 'Codex 攻坚救援',
    vendor: 'Codex CLI (两振升级兜底)',
    bin: 'codex'
  }
};

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(PROJECTS_ROOT, { recursive: true });

// Read/write split auth: the web dashboard is read-only and never sees this token.
// It is persisted at data/secret with 0o600 so only the local operator can read it.
const SECRET_STATE = ensureSecret(SECRET_FILE);
const verifyWriteToken = createTokenVerifier(SECRET_STATE.token);
const corsPolicy = createCorsPolicy({ port: PORT, originHost: HOST });
const hostPolicy = createHostPolicy({ port: PORT, host: HOST });
const allowedRoots = resolveAllowedRoots(ALLOWED_ROOTS_RAW, { homeDir: os.homedir() });

function resolveBin(name) {
  const dirs = [CLI_BIN_OVERRIDE, ...EXTRA_BIN_DIRS, ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  const candidates = name === 'codebuddy' ? ['codebuddy', 'cbc'] : [name];
  for (const c of candidates) {
    for (const d of dirs) {
      const full = path.join(d, c);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function estimateTokens(text = '') {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 1.1 + other / 3.8));
}

function createEmptyWorkerStats(workerKey) {
  return {
    worker: workerKey,
    model_id: LOCKED_MODELS[workerKey].id,
    display_name: LOCKED_MODELS[workerKey].displayName,
    vendor: LOCKED_MODELS[workerKey].vendor,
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

function loadInitialState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (parsed && parsed.workers && parsed.tasks) {
        for (const k of ['doubao', 'codebuddy', 'codex']) {
          if (!parsed.workers[k]) parsed.workers[k] = createEmptyWorkerStats(k);
        }
        return parsed;
      }
    }
  } catch {
    // fallback to clean state
  }
  return {
    activeProject: null,
    projects: [],
    workers: {
      doubao: createEmptyWorkerStats('doubao'),
      codebuddy: createEmptyWorkerStats('codebuddy'),
      codex: createEmptyWorkerStats('codex')
    },
    tasks: [],
    updatedAt: new Date().toISOString()
  };
}

const state = loadInitialState();

// Merges into one main workspace are serialized; CLI workers keep running in
// parallel inside their own worktrees.
const projectMutex = createProjectMutex();

// Live in-memory runtime state for real-time CLI panes
const liveRuntime = {
  doubao: { status: 'idle', activeTask: null, startedAt: 0, elapsedMs: 0, liveTokens: 0, liveTps: 0, buffer: [] },
  codebuddy: { status: 'idle', activeTask: null, startedAt: 0, elapsedMs: 0, liveTokens: 0, liveTps: 0, buffer: [] },
  codex: { status: 'idle', activeTask: null, startedAt: 0, elapsedMs: 0, liveTokens: 0, liveTps: 0, buffer: [] }
};

const MAX_TERM_ITEMS = 240;
const sseClients = new Set();

function saveState() {
  state.updatedAt = new Date().toISOString();
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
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
  for (const worker of ['doubao', 'codebuddy', 'codex']) {
    const rt = liveRuntime[worker];
    if (rt.status !== 'idle' && rt.startedAt > 0) {
      rt.elapsedMs = Date.now() - rt.startedAt;
      const sec = Math.max(0.2, rt.elapsedMs / 1000);
      rt.liveTps = Number((rt.liveTokens / sec).toFixed(1));
      broadcast('worker_tick', {
        worker,
        status: rt.status,
        elapsedMs: rt.elapsedMs,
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
    lockedModels: LOCKED_MODELS,
    cliInstalled: {
      doubao: Boolean(resolveBin('doubao')),
      codebuddy: Boolean(resolveBin('codebuddy')),
      codex: Boolean(resolveBin('codex'))
    },
    activeProject: state.activeProject,
    projects: state.projects.slice(0, 10),
    workers: state.workers,
    live: liveRuntime,
    tasks: state.tasks.slice(0, 30),
    updatedAt: state.updatedAt
  };
}

function checkOwnershipViolations(touchedFiles, allowFiles = [], { readOnly = false, unscoped = false } = {}) {
  const files = Array.from(new Set(touchedFiles || []));
  // Explicit `--unscoped` is the only way to turn the file lock off.
  if (unscoped) return [];
  // Read-only workers are not allowed to change anything at all.
  if (readOnly) return files;
  const normalizedAllow = (Array.isArray(allowFiles) ? allowFiles : [])
    .map((f) => String(f).trim().replace(/^\.\//, '').replace(/\\/g, '/'))
    .filter(Boolean);
  if (normalizedAllow.includes('*')) return [];
  // No silent pass: a write task without declared files treats every touched
  // path as a violation. The API rejects this case with 400 before running.
  if (normalizedAllow.length === 0) return files;
  return files.filter((file) => {
    return !normalizedAllow.some((rule) => {
      if (rule.endsWith('/')) return file.startsWith(rule);
      if (rule.endsWith('*')) return file.startsWith(rule.slice(0, -1));
      return file === rule || file.startsWith(`${rule}/`);
    });
  });
}

function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  const target = input.file_path || input.path || input.filePath || input.pattern || input.command || '';
  if (!target) return '';
  const str = String(target);
  return str.length > 72 ? `${str.slice(0, 69)}...` : str;
}

function recordWorkerRunMetrics(workerKey, { promptTokens, completionTokens, durationMs, isCrossReview = false }) {
  const w = state.workers[workerKey];
  if (!w) return;
  w.runs += 1;
  if (isCrossReview) w.cross_reviews_done += 1;
  w.prompt_tokens += promptTokens;
  w.completion_tokens += completionTokens;
  w.total_tokens += promptTokens + completionTokens;
  w.total_duration_ms += durationMs;
  const tps = Number((completionTokens / Math.max(0.2, durationMs / 1000)).toFixed(1));
  w.tps_samples = [...(w.tps_samples || []).slice(-11), tps];
  const totalSec = Math.max(0.2, w.total_duration_ms / 1000);
  w.avg_tps = Number((w.completion_tokens / totalSec).toFixed(1));
}

function executeDoubaoCli({ projectDir, prompt, effort = 'high', sessionId, resume = false, readOnly = false, timeoutMs = 240000 }) {
  return new Promise((resolve, reject) => {
    const bin = resolveBin('doubao');
    if (!bin) return reject(new Error('未找到 doubao CLI，请检查安装状态'));

    const modelId = LOCKED_MODELS.doubao.id;
    const permMode = 'always_allow';
    const args = ['-C', projectDir];
    if (resume && sessionId) {
      args.push('--resume', sessionId);
    }
    args.push(
      '--model',
      modelId,
      '--effort',
      effort,
      '--permission-mode',
      permMode,
      '--output-format',
      'stream-json',
      '-p',
      prompt
    );

    const displayCmd = `$ doubao -C ${projectDir} ${resume && sessionId ? `--resume ${sessionId.slice(0, 10)}… ` : ''}--model ${modelId} --effort ${effort} -p "<任务指令>"`;
    pushTerm('doubao', 'cmd', `\n${displayCmd}\n`);
    if (readOnly) {
      pushTerm('doubao', 'sys', `[沙箱策略] 只读交叉审查模式 · 禁止修改任何文件\n`);
    }

    const env = {
      ...process.env,
      PATH: [...EXTRA_BIN_DIRS, process.env.PATH || ''].join(path.delimiter)
    };

    const startedAt = Date.now();
    const child = spawn(bin, args, { cwd: projectDir, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`豆包 CLI 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    let capturedSessionId = sessionId || '';
    let streamedText = '';
    let thinkingText = '';
    let toolTokensText = '';
    let finalResultText = '';
    let usage = null;
    let stderr = '';
    let lineBuf = '';

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line || line.startsWith('[cli-chat]')) return;
      if (line.startsWith('·')) {
        pushTerm('doubao', 'tool', `${line}\n`);
        return;
      }
      try {
        const obj = JSON.parse(line);
        if (obj.session_id) capturedSessionId = obj.session_id;
        if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block.type === 'tool_use') {
              toolTokensText += JSON.stringify(block.input || {});
              liveRuntime.doubao.liveTokens = estimateTokens(thinkingText + toolTokensText + streamedText);
              pushTerm('doubao', 'tool', `⚡ [${block.name}] ${summarizeToolInput(block.input)}\n`);
            }
          }
        } else if (obj.type === 'stream_event') {
          const delta = obj.event?.delta;
          if (delta?.type === 'thinking_delta' || typeof delta?.thinking === 'string') {
            const t = delta.thinking || delta.text || '';
            if (t) {
              thinkingText += t;
              liveRuntime.doubao.liveTokens = estimateTokens(thinkingText + toolTokensText + streamedText);
              pushTerm('doubao', 'think', t);
            }
          } else if (delta?.type === 'text_delta' && delta.text) {
            streamedText += delta.text;
            liveRuntime.doubao.liveTokens = estimateTokens(thinkingText + toolTokensText + streamedText);
            pushTerm('doubao', 'out', delta.text);
          }
        } else if (obj.type === 'result') {
          if (obj.result?.content) finalResultText = obj.result.content;
          usage = obj.result?.usage || obj.usage || usage;
          if (obj.is_error) {
            pushTerm('doubao', 'err', `\n[错误] ${JSON.stringify(obj.result || obj)}\n`);
          }
        }
      } catch {
        // non-JSON line
      }
    };

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr += s;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      pushTerm('doubao', 'err', `\n[进程异常] ${err.message}\n`);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      const durationMs = Date.now() - startedAt;
      const content = (finalResultText || streamedText).trim();
      if (code !== 0 && !content) {
        const msg = (stderr || `exit code ${code}`).trim().slice(0, 300);
        pushTerm('doubao', 'err', `\n[退出码 ${code}] ${msg}\n`);
        return reject(new Error(`豆包 CLI 异常退出: ${msg}`));
      }
      const promptTokens = Number(usage?.input_tokens || usage?.prompt_tokens) || estimateTokens(prompt);
      const completionTokens =
        Number(usage?.output_tokens || usage?.completion_tokens) ||
        Math.max(estimateTokens(thinkingText + toolTokensText + content), 1);
      const tps = Number((completionTokens / Math.max(0.2, durationMs / 1000)).toFixed(1));
      pushTerm('doubao', 'sys', `\n✓ 执行完成 · ${(durationMs / 1000).toFixed(1)}s · 输出 ${completionTokens} tok (${tps} tok/s)\n`);
      resolve({
        worker: 'doubao',
        model: modelId,
        sessionId: capturedSessionId,
        content,
        durationMs,
        promptTokens,
        completionTokens,
        tps
      });
    });
  });
}

function executeCodebuddyCli({ projectDir, prompt, sessionId, resume = false, readOnly = false, allowedTools = 'Read,Write,Edit,Glob,Grep', timeoutMs = 240000 }) {
  return new Promise((resolve, reject) => {
    const bin = resolveBin('codebuddy');
    if (!bin) return reject(new Error('未找到 codebuddy CLI，请检查安装状态'));

    const modelId = LOCKED_MODELS.codebuddy.id; // Hard-locked hy4flash-free (0 credit)
    const args = ['-p', '--model', modelId, '--output-format', 'stream-json', '--include-partial-messages'];

    if (resume && sessionId) {
      args.push('--resume', sessionId);
    }
    if (readOnly) {
      args.push('--tools', 'Read,Glob,Grep');
    } else {
      args.push('--permission-mode', 'bypassPermissions', '--tools', allowedTools);
    }
    args.push('--', prompt);

    const toolBadge = readOnly ? '--tools "Read,Glob,Grep" (只读沙箱)' : `--tools "${allowedTools}"`;
    const displayCmd = `$ codebuddy -p --model ${modelId} ${toolBadge} "<任务指令>"`;
    pushTerm('codebuddy', 'cmd', `\n${displayCmd}\n`);

    const env = {
      ...process.env,
      PATH: [...EXTRA_BIN_DIRS, process.env.PATH || ''].join(path.delimiter)
    };

    const startedAt = Date.now();
    const child = spawn(bin, args, { cwd: projectDir, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`CodeBuddy CLI 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    let capturedSessionId = sessionId || '';
    let streamedText = '';
    let thinkingText = '';
    let assistantText = '';
    let resultText = '';
    let usage = null;
    let errorMsg = '';
    let stderr = '';
    let lineBuf = '';

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      try {
        const obj = JSON.parse(line);
        if (obj.session_id) capturedSessionId = obj.session_id;
        if (obj.type === 'stream_event') {
          const delta = obj.event?.delta;
          if (delta?.type === 'thinking_delta' && delta.thinking) {
            thinkingText += delta.thinking;
            liveRuntime.codebuddy.liveTokens = estimateTokens(thinkingText + streamedText);
            pushTerm('codebuddy', 'think', delta.thinking);
          } else if (delta?.type === 'text_delta' && delta.text) {
            streamedText += delta.text;
            liveRuntime.codebuddy.liveTokens = estimateTokens(thinkingText + streamedText);
            pushTerm('codebuddy', 'out', delta.text);
          }
        } else if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          for (const c of obj.message.content) {
            if (c.type === 'tool_use') {
              pushTerm('codebuddy', 'tool', `⚡ [${c.name}] ${summarizeToolInput(c.input)}\n`);
            } else if (c.type === 'text' && c.text) {
              assistantText = c.text;
            }
          }
          if (obj.message?.usage) usage = obj.message.usage;
        } else if (obj.type === 'result') {
          if (obj.usage) usage = obj.usage;
          if (obj.is_error) {
            errorMsg = (Array.isArray(obj.errors) && obj.errors[0]) || 'CodeBuddy 执行返回错误';
          } else if (typeof obj.result === 'string') {
            resultText = obj.result;
          }
        }
      } catch {
        // ignore non-JSON
      }
    };

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      pushTerm('codebuddy', 'err', `\n[进程异常] ${err.message}\n`);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      const durationMs = Date.now() - startedAt;
      if (errorMsg) {
        pushTerm('codebuddy', 'err', `\n[错误] ${errorMsg}\n`);
        return reject(new Error(errorMsg));
      }
      const content = (resultText || assistantText || streamedText).trim();
      if (code !== 0 && !content) {
        const msg = (stderr || `exit code ${code}`).trim().slice(0, 300);
        pushTerm('codebuddy', 'err', `\n[退出码 ${code}] ${msg}\n`);
        return reject(new Error(`CodeBuddy CLI 异常退出: ${msg}`));
      }
      const promptTokens = Number(usage?.input_tokens) || estimateTokens(prompt);
      const completionTokens =
        Number(usage?.output_tokens) || Math.max(estimateTokens(thinkingText + content), 1);
      const tps = Number((completionTokens / Math.max(0.2, durationMs / 1000)).toFixed(1));
      pushTerm('codebuddy', 'sys', `\n✓ 执行完成 · credit: 0 · ${(durationMs / 1000).toFixed(1)}s · 输出 ${completionTokens} tok (${tps} tok/s)\n`);
      resolve({
        worker: 'codebuddy',
        model: modelId,
        sessionId: capturedSessionId,
        content,
        durationMs,
        promptTokens,
        completionTokens,
        tps
      });
    });
  });
}

function executeCodexRescueCli({ projectDir, prompt, timeoutMs = 300000 }) {
  return new Promise((resolve, reject) => {
    const bin = resolveBin('codex');
    if (!bin) return reject(new Error('未找到 codex CLI，无法执行两振救援'));

    const args = ['exec', '-C', projectDir, '-s', 'workspace-write', '--skip-git-repo-check', '--json', '--', prompt];
    pushTerm('codex', 'cmd', `\n$ codex exec -C ${projectDir} -s workspace-write --json "<两振升级攻坚指令>"\n`);

    const env = {
      ...process.env,
      PATH: [...EXTRA_BIN_DIRS, process.env.PATH || ''].join(path.delimiter)
    };

    const startedAt = Date.now();
    const child = spawn(bin, args, { cwd: projectDir, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Codex CLI 救援超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    let outputText = '';
    let thinkingText = '';
    let usage = null;
    let stderr = '';
    let lineBuf = '';

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'turn.completed' && ev.usage) {
          usage = ev.usage;
        } else if (ev.type === 'item.completed' && ev.item) {
          const item = ev.item;
          if (item.type === 'reasoning' && item.text) {
            thinkingText += item.text;
            liveRuntime.codex.liveTokens = estimateTokens(thinkingText + outputText);
            pushTerm('codex', 'think', `${item.text}\n`);
          } else if (item.type === 'command_execution') {
            pushTerm('codex', 'tool', `⚡ [$ ${item.command}] -> exit ${item.exit_code ?? 0}\n`);
          } else if (item.type === 'file_change') {
            pushTerm('codex', 'tool', `⚡ [文件变更] ${JSON.stringify(item.changes || '')}\n`);
          } else if (item.type === 'agent_message' && item.text) {
            outputText += (outputText ? '\n' : '') + item.text;
            liveRuntime.codex.liveTokens = estimateTokens(thinkingText + outputText);
            pushTerm('codex', 'out', `${item.text}\n`);
          }
        }
      } catch {
        // ignore
      }
    };

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      pushTerm('codex', 'err', `\n[进程异常] ${err.message}\n`);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      const durationMs = Date.now() - startedAt;
      if (code !== 0 && !outputText) {
        const msg = (stderr || `exit code ${code}`).trim().slice(0, 300);
        pushTerm('codex', 'err', `\n[退出码 ${code}] ${msg}\n`);
        return reject(new Error(`Codex CLI 异常退出: ${msg}`));
      }
      const promptTokens = Number(usage?.input_tokens ?? estimateTokens(prompt));
      const completionTokens = Number(usage?.output_tokens ?? Math.max(estimateTokens(thinkingText + outputText), 1));
      const tps = Number((completionTokens / Math.max(0.2, durationMs / 1000)).toFixed(1));
      pushTerm('codex', 'sys', `\n✓ Codex 攻坚完成 · ${(durationMs / 1000).toFixed(1)}s · 输出 ${completionTokens} tok (${tps} tok/s)\n`);
      resolve({
        worker: 'codex',
        model: 'codex-cli',
        sessionId: '',
        content: outputText.trim(),
        durationMs,
        promptTokens,
        completionTokens,
        tps
      });
    });
  });
}

function setWorkerBusy(worker, status, activeTask) {
  const rt = liveRuntime[worker];
  rt.status = status;
  rt.activeTask = activeTask;
  rt.startedAt = Date.now();
  rt.elapsedMs = 0;
  rt.liveTokens = 0;
  rt.liveTps = 0;
  broadcast('state_changed', buildPublicSnapshot());
}

function setWorkerIdle(worker) {
  const rt = liveRuntime[worker];
  rt.elapsedMs = rt.startedAt ? Date.now() - rt.startedAt : 0;
  rt.status = 'idle';
  rt.activeTask = null;
  rt.startedAt = 0;
  broadcast('state_changed', buildPublicSnapshot());
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c.toString('utf8');
      if (raw.length > 4 * 1024 * 1024) reject(new Error('Payload too large'));
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`));
      }
    });
    req.on('error', reject);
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

    const briefMd = `# Project Brief: ${rawName}\n\n- **Directory**: \`${projectDir}\`\n- **Integrity Mode**: \`${integrity}\`\n- **Created At**: ${new Date().toISOString()}\n\n## Goal\n${goal || '(待补充)'}\n\n## Acceptance Criteria\n${acceptance || '(由指挥官执行独立验证)'}\n`;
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
    const worker = body.worker === 'codebuddy' ? 'codebuddy' : 'doubao';
    if (liveRuntime[worker].status !== 'idle') {
      return sendJson(res, 409, { error: `${worker} 当前正在执行另一个任务，请等待其完成或派发给另一位免费 AI` });
    }

    const projectDir = body.project_dir || state.activeProject?.dir;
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
      state.workers[worker].tasks_assigned += 1;
    } else {
      task.status = 'running';
      task.updatedAt = new Date().toISOString();
      if (allowFiles.length > 0) task.allowFiles = allowFiles;
      if (unscoped) task.unscoped = true;
    }
    saveState();

    const ownershipInstruction = readOnly
      ? `\n\n【Teamwork 权限红线】当前为只读探路模式，严禁创建、修改或删除任何文件！`
      : task.allowFiles.length > 0
      ? `\n\n【Teamwork 文件独占锁】你仅被授权创建、修改或删除以下路径：${task.allowFiles.join(', ')}。严禁触碰任何其他文件，也不要运行破坏性命令！`
      : `\n\n【Teamwork 无锁模式】本任务已显式声明 unscoped，仍请只改与任务相关的文件，保持工作区整洁。`;

    const fullPrompt = `${String(body.prompt || '')}${ownershipInstruction}`;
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
              readOnly
            })
          : await executeCodebuddyCli({
              projectDir: workspace.path,
              prompt: fullPrompt,
              sessionId: prevSessionId,
              resume: resume && Boolean(prevSessionId),
              readOnly,
              allowedTools: body.allowed_tools || 'Read,Write,Edit,Glob,Grep'
            });

      // Full audit: added / modified / deleted / renamed paths (both halves of a rename).
      const audit = inspectWorktreeChanges(workspace.path);
      const touchedFiles = audit.paths;
      const violations = checkOwnershipViolations(touchedFiles, task.allowFiles, { readOnly, unscoped });

      let mergeInfo = { attempted: false, merged: false, conflict: false, commit: null, error: '' };
      if (!readOnly && violations.length === 0 && touchedFiles.length > 0) {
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
      recordWorkerRunMetrics(worker, {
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
      responsePayload = { error: err.message, task_id: task.id };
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
              readOnly: true
            })
          : await executeDoubaoCli({
              projectDir: workspace.path,
              prompt: reviewPrompt,
              effort: 'medium',
              readOnly: true
            });

      const audit = inspectWorktreeChanges(workspace.path);
      const accidentalEdits = audit.paths;

      recordWorkerRunMetrics(reviewer, {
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
      responsePayload = { error: err.message, task_id: task.id };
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

    state.workers.codex.tasks_assigned += 1;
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
        prompt: rescuePrompt
      });

      const audit = inspectWorktreeChanges(workspace.path);
      const touchedFiles = audit.paths;
      const violations = checkOwnershipViolations(touchedFiles, task.allowFiles, { readOnly: false, unscoped });

      let mergeInfo = { attempted: false, merged: false, conflict: false, commit: null, error: '' };
      if (violations.length === 0 && touchedFiles.length > 0) {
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

      recordWorkerRunMetrics('codex', {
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
      responsePayload = { error: err.message, task_id: task.id };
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
    sendJson(res, 500, { error: err.message });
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
