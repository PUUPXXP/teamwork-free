/**
 * Shared process runtime: CLI binary resolution, child-process lifecycle,
 * timeout control and stream-json line plumbing.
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

const TERMINATE_GRACE_MS = 2000;

/**
 * Run a CLI process and stream its stdout lines to `onLine`.
 * The worker is spawned as its own process-group leader (`detached: true`) so a
 * timeout can tear down the whole tree, not just the direct child. On timeout:
 * SIGTERM the group, then SIGKILL the group after a 2s grace period.
 * Resolves `{ code, stderr, durationMs }`; rejects on spawn error or timeout.
 */
export function runCliProcess({ bin, args, cwd, timeoutMs = 240000, timeoutMessage = 'CLI 执行超时', onLine = () => {} }) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    let stderr = '';
    let lineBuf = '';
    let timer = null;
    let child = null;

    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      settle(value);
    };

    const groupExists = () => {
      if (!child?.pid) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        // ESRCH means the whole group is already gone; anything else (e.g.
        // EPERM) is treated as "still there" so we still attempt SIGKILL.
        return err.code !== 'ESRCH';
      }
    };

    const signalGroup = (signal) => {
      if (!child?.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (err) {
        // The group may have exited between the existence check and the kill.
        return err.code === 'ESRCH' ? false : true;
      }
    };

    const emitLine = (line) => {
      try {
        onLine(line);
      } catch {
        // A malformed stream line must never take down the orchestrator.
      }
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

    timer = setTimeout(() => {
      signalGroup('SIGTERM');
      finish(reject, new Error(timeoutMessage));
      // Keep this timer referenced: the orchestrator must not exit before the
      // grace period has elapsed and SIGKILL has been delivered to stubborn
      // grandchildren that ignore SIGTERM.
      setTimeout(() => {
        if (groupExists()) signalGroup('SIGKILL');
      }, TERMINATE_GRACE_MS);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const line of lines) emitLine(line);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => finish(reject, err));

    child.on('close', (code) => {
      if (lineBuf.trim()) emitLine(lineBuf);
      finish(resolve, { code, stderr, durationMs: Date.now() - startedAt });
    });
  });
}
