/**
 * Shared process runtime: CLI binary resolution, child-process lifecycle,
 * dual-layer timeout control (idle watchdog + max wall-clock cap) and
 * stream-json line plumbing.
 *
 * Adapters only build argv + interpret events; everything about spawning and
 * buffering lives here so the three CLIs behave identically.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXTRA_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.npm-global', 'bin'),
  path.join(os.homedir(), '.local', 'bin')
];

// Test/advanced hook: put mock CLIs ahead of the system ones.
export const CLI_BIN_OVERRIDE = process.env.TEAMWORK_CLI_BIN_DIR
  ? path.resolve(process.env.TEAMWORK_CLI_BIN_DIR)
  : '';

export const DEFAULT_IDLE_TIMEOUT_MS = 300_000; // 5 minutes
export const DEFAULT_MAX_TIMEOUT_MS = 1_800_000; // 30 minutes
// Leave a 60s margin below MCP's 3600s POST socket timeout for teardown + reply.
export const MAX_ALLOWED_TIMEOUT_MS = 3_540_000;

const TERMINATE_GRACE_MS = 2000;
const REAP_POLL_MS = 50;
const POST_SIGKILL_WAIT_MS = 500;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const HEARTBEAT_EVENT_TYPES = new Set(['ping', 'pong', 'heartbeat', 'keepalive', 'keep_alive']);

export function resolveCliBin(name) {
  const dirs = [CLI_BIN_OVERRIDE, ...EXTRA_BIN_DIRS, ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  const candidates = name === 'codebuddy' || name === 'cbc' ? ['codebuddy', 'cbc'] : [name];
  for (const candidate of candidates) {
    for (const dir of dirs) {
      const full = path.join(dir, candidate);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

export function cliEnv() {
  return {
    ...process.env,
    PATH: [CLI_BIN_OVERRIDE, ...EXTRA_BIN_DIRS, process.env.PATH || ''].filter(Boolean).join(path.delimiter)
  };
}

export function estimateTokens(text = '') {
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

export function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return '';
  const target = input.file_path || input.path || input.filePath || input.pattern || input.command || '';
  if (!target) return '';
  const str = String(target);
  return str.length > 72 ? `${str.slice(0, 69)}...` : str;
}

export function computeTps(completionTokens, durationMs) {
  return Number((completionTokens / Math.max(0.2, durationMs / 1000)).toFixed(1));
}

/**
 * Render the exact argv a worker runs, with the trailing prompt redacted.
 * Using the real args (instead of a hand-written string) keeps the dashboard
 * command line in sync with what actually executed: no phantom `--resume`,
 * no truncated session id, no missing permission flag.
 */
export function formatCommandForDisplay(program, args = [], prompt = '') {
  const quote = (value) => (/[\s"'\\$`]/.test(value) ? JSON.stringify(value) : value);
  const displayArgs = args.map((arg, index) => {
    if (index === args.length - 1 && prompt && arg === prompt) return '"<任务指令>"';
    return quote(String(arg));
  });
  return `$ ${[program, ...displayArgs].join(' ')}`;
}

export function stripAnsi(text = '') {
  return String(text).replace(ANSI_ESCAPE_RE, '');
}

/**
 * Decide whether a complete stdout line counts as meaningful worker activity
 * (resetting the idle watchdog). Pure whitespace, ANSI control sequences, and
 * known heartbeat/keepalive JSON events do NOT reset the idle timer.
 */
export function isMeaningfulOutputLine(rawLine) {
  const cleaned = stripAnsi(rawLine).trim();
  if (!cleaned) return false;

  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      const obj = JSON.parse(cleaned);
      if (!obj || typeof obj !== 'object') return false;
      const topType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
      if (HEARTBEAT_EVENT_TYPES.has(topType)) return false;

      if (topType === 'stream_event') {
        const ev = obj.event || {};
        const evType = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
        if (HEARTBEAT_EVENT_TYPES.has(evType)) return false;
        if (ev.delta && typeof ev.delta === 'object') {
          const text = ev.delta.text ?? ev.delta.thinking ?? ev.delta.partial_json;
          if (typeof text === 'string') return stripAnsi(text).trim().length > 0;
        }
        return true;
      }

      if (topType === 'assistant' && Array.isArray(obj.message?.content)) {
        return obj.message.content.some((block) => {
          if (!block || typeof block !== 'object') return false;
          if (block.type === 'tool_use') return true;
          if (typeof block.text === 'string') return stripAnsi(block.text).trim().length > 0;
          if (typeof block.thinking === 'string') return stripAnsi(block.thinking).trim().length > 0;
          return false;
        });
      }

      return true;
    } catch {
      // Non-JSON line that happens to start/end with braces: fall through.
    }
  }

  return true;
}

export function isMeaningfulStderrChunk(chunk) {
  return stripAnsi(chunk).trim().length > 0;
}

function parsePositiveInt(raw, label) {
  if (raw === undefined || raw === null || raw === '') return { provided: false, value: undefined };
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num <= 0) {
    return { provided: true, error: `${label} 必须是正整数（毫秒）` };
  }
  return { provided: true, value: num };
}

/**
 * Resolve effective `{ timeoutMs, idleTimeoutMs }` with priority:
 * task params -> service env -> built-in defaults.
 * Enforces positive integers, `timeoutMs <= MAX_ALLOWED_TIMEOUT_MS`, and
 * `idleTimeoutMs <= timeoutMs`.
 */
export function resolveTimeoutConfig({
  taskTimeoutMs,
  taskIdleTimeoutMs,
  envTimeoutMs = process.env.TEAMWORK_CLI_TIMEOUT_MS,
  envIdleTimeoutMs = process.env.TEAMWORK_CLI_IDLE_TIMEOUT_MS,
  defaultTimeoutMs = DEFAULT_MAX_TIMEOUT_MS,
  defaultIdleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
} = {}) {
  const parsedTaskMax = parsePositiveInt(taskTimeoutMs, 'timeout_ms');
  if (parsedTaskMax.error) return { ok: false, error: parsedTaskMax.error };
  const parsedTaskIdle = parsePositiveInt(taskIdleTimeoutMs, 'idle_timeout_ms');
  if (parsedTaskIdle.error) return { ok: false, error: parsedTaskIdle.error };

  const parsedEnvMax = parsePositiveInt(envTimeoutMs, 'TEAMWORK_CLI_TIMEOUT_MS');
  if (parsedEnvMax.error) return { ok: false, error: parsedEnvMax.error };
  const parsedEnvIdle = parsePositiveInt(envIdleTimeoutMs, 'TEAMWORK_CLI_IDLE_TIMEOUT_MS');
  if (parsedEnvIdle.error) return { ok: false, error: parsedEnvIdle.error };

  const timeoutMs = parsedTaskMax.provided
    ? parsedTaskMax.value
    : parsedEnvMax.provided
    ? parsedEnvMax.value
    : defaultTimeoutMs;

  if (timeoutMs > MAX_ALLOWED_TIMEOUT_MS) {
    return {
      ok: false,
      error: `timeout_ms 不能超过 ${MAX_ALLOWED_TIMEOUT_MS}ms（需为 MCP 3600s 超时预留回收与响应余量）`
    };
  }

  const idleExplicit = parsedTaskIdle.provided || parsedEnvIdle.provided;
  let idleTimeoutMs = parsedTaskIdle.provided
    ? parsedTaskIdle.value
    : parsedEnvIdle.provided
    ? parsedEnvIdle.value
    : defaultIdleTimeoutMs;

  if (idleTimeoutMs > timeoutMs) {
    if (idleExplicit) {
      return {
        ok: false,
        error: `idle_timeout_ms (${idleTimeoutMs}) 不能大于 timeout_ms (${timeoutMs})`
      };
    }
    idleTimeoutMs = timeoutMs;
  }

  return { ok: true, timeoutMs, idleTimeoutMs };
}

/**
 * Run a CLI process and stream its stdout lines to `onLine`.
 * The worker is spawned as its own process-group leader (`detached: true`) so a
 * timeout can tear down the whole tree, not just the direct child.
 *
 * Dual-layer timeout:
 * - `idleTimeoutMs`: resets whenever meaningful stdout/stderr activity arrives.
 * - `timeoutMs`: hard wall-clock ceiling from process start.
 *
 * On timeout: SIGTERM the group, wait up to 2s for the process group to exit,
 * escalate to SIGKILL if still alive, and ONLY reject after the group is reaped
 * so callers can safely release the worker and dispose the worktree.
 */
export function runCliProcess({
  bin,
  args,
  cwd,
  timeoutMs = DEFAULT_MAX_TIMEOUT_MS,
  idleTimeoutMs,
  timeoutMessage = 'CLI 执行超时',
  idleTimeoutMessage,
  onLine = () => {},
  onActivity = () => {},
  isActivityLine = isMeaningfulOutputLine
}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let settled = false;
    let terminating = false;
    let childClosed = false;
    let stderr = '';
    let lineBuf = '';
    let maxTimer = null;
    let idleTimer = null;
    let child = null;

    // Backward compatibility: if a caller passes only a short `timeoutMs`
    // without `idleTimeoutMs`, disable the idle timer so the wall-clock
    // `timeoutMessage` fires as expected.
    const effectiveIdleTimeoutMs =
      idleTimeoutMs === null || idleTimeoutMs === false
        ? null
        : idleTimeoutMs !== undefined
        ? idleTimeoutMs
        : timeoutMs >= DEFAULT_IDLE_TIMEOUT_MS
        ? DEFAULT_IDLE_TIMEOUT_MS
        : null;

    const clearTimers = () => {
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      settle(value);
    };

    const groupExists = () => {
      if (!child?.pid) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return err.code !== 'ESRCH';
      }
    };

    const signalGroup = (signal) => {
      if (!child?.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (err) {
        return err.code === 'ESRCH' ? false : true;
      }
    };

    const waitGroupGone = (maxWaitMs) =>
      new Promise((done) => {
        if (!groupExists() && childClosed) {
          done(true);
          return;
        }
        const deadline = Date.now() + maxWaitMs;
        const poll = setInterval(() => {
          if (!groupExists() || Date.now() >= deadline) {
            clearInterval(poll);
            done(!groupExists());
          }
        }, REAP_POLL_MS);
      });

    const triggerTimeout = async (reason, message) => {
      if (settled || terminating) return;
      terminating = true;
      clearTimers();

      const elapsedMs = Date.now() - startedAt;
      const idleMs = Date.now() - lastActivityAt;

      signalGroup('SIGTERM');
      const exitedGracefully = await waitGroupGone(TERMINATE_GRACE_MS);
      if (!exitedGracefully && groupExists()) {
        signalGroup('SIGKILL');
        await waitGroupGone(POST_SIGKILL_WAIT_MS);
      }

      const err = new Error(message);
      err.code = reason;
      err.elapsedMs = elapsedMs;
      err.idleMs = idleMs;
      finish(reject, err);
    };

    const resetIdleTimer = () => {
      if (effectiveIdleTimeoutMs === null || settled || terminating) return;
      if (idleTimer) clearTimeout(idleTimer);
      const msg =
        idleTimeoutMessage || `CLI 空闲超时 (${Math.round(effectiveIdleTimeoutMs / 1000)}s 无有效输出)`;
      idleTimer = setTimeout(() => {
        triggerTimeout('idle_timeout', msg);
      }, effectiveIdleTimeoutMs);
    };

    const markActivity = () => {
      if (settled || terminating) return;
      lastActivityAt = Date.now();
      resetIdleTimer();
      try {
        onActivity(lastActivityAt);
      } catch {
        // ignore callback errors
      }
    };

    const emitLine = (line) => {
      try {
        onLine(line);
      } catch {
        // A malformed stream line must never take down the orchestrator.
      }
      let active = false;
      try {
        active = Boolean(isActivityLine(line));
      } catch {
        active = false;
      }
      if (active) markActivity();
    };

    try {
      child = spawn(bin, args, {
        cwd,
        env: cliEnv(),
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      finish(reject, err);
      return;
    }

    maxTimer = setTimeout(() => {
      triggerTimeout('max_timeout', timeoutMessage);
    }, timeoutMs);
    resetIdleTimer();

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const line of lines) emitLine(line);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (isMeaningfulStderrChunk(text)) markActivity();
    });

    child.on('error', (err) => {
      if (!terminating) finish(reject, err);
    });

    child.on('close', (code) => {
      childClosed = true;
      if (terminating) return;
      if (lineBuf.trim()) emitLine(lineBuf);
      finish(resolve, { code, stderr, durationMs: Date.now() - startedAt });
    });
  });
}
