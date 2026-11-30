#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN_HEADER, isWellFormedToken } from './core/security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.join(__dirname, 'server.mjs');
const BASE_URL = (process.env.TEAMWORK_FREE_URL || 'http://127.0.0.1:8799').replace(/\/+$/, '');
const DATA_DIR = process.env.TEAMWORK_FREE_DATA_DIR
  ? path.resolve(process.env.TEAMWORK_FREE_DATA_DIR)
  : path.join(__dirname, '..', 'data');
const SECRET_FILE = process.env.TEAMWORK_FREE_SECRET_FILE
  ? path.resolve(process.env.TEAMWORK_FREE_SECRET_FILE)
  : path.join(DATA_DIR, 'secret');

let cachedToken = '';
let explicitToken = '';

function readTokenFromDisk() {
  if (explicitToken) return explicitToken;
  if (cachedToken) return cachedToken;
  try {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (isWellFormedToken(raw)) cachedToken = raw.toLowerCase();
  } catch {
    // Server not booted yet — the write-token helper below retries.
  }
  return cachedToken;
}

/** Read the write token, retrying briefly because the server generates it on boot. */
async function getWriteToken(timeoutMs = 1500) {
  if (explicitToken) return explicitToken;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const token = readTokenFromDisk();
    if (token) return token;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `无法读取写令牌 ${SECRET_FILE}。请确认 Teamwork Free 服务已启动（node scripts/server.mjs），` +
      `或检查 TEAMWORK_FREE_DATA_DIR / TEAMWORK_FREE_SECRET_FILE 设置。`
  );
}

function withToken(headers = {}, token = '') {
  const merged = { ...headers };
  if (token) merged[TOKEN_HEADER] = token;
  return merged;
}

async function ensureServer() {
  const healthHeaders = () => withToken({}, readTokenFromDisk());
  try {
    const r = await fetch(`${BASE_URL}/api/health`, { headers: healthHeaders() });
    if (r.ok) return;
  } catch {
    // spawn background daemon
  }
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1'
    }
  });
  child.unref();

  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const check = await fetch(`${BASE_URL}/api/health`, { headers: healthHeaders() });
      if (check.ok) return;
    } catch {
      // wait
    }
  }
  throw new Error(`无法启动或连接 Teamwork Free 服务 (${BASE_URL})`);
}

function parseFlags(argv) {
  const cmd = argv[2] || 'status';
  const opts = {};
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    }
  }
  return { cmd, opts };
}

async function postJson(endpoint, body) {
  const token = await getWriteToken();
  const resp = await fetch(`${BASE_URL}${endpoint}`, {
    method: 'POST',
    headers: withToken({ 'Content-Type': 'application/json' }, token),
    body: JSON.stringify(body)
  });
  const raw = await resp.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { error: raw };
  }
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

async function main() {
  const { cmd, opts } = parseFlags(process.argv);
  if (opts.token) {
    const token = String(opts.token).trim();
    if (!isWellFormedToken(token)) {
      throw new Error('--token 必须是 48 位十六进制写令牌（见 data/secret）');
    }
    explicitToken = token.toLowerCase();
  }
  await ensureServer();

  if (cmd === 'up' || cmd === 'status') {
    const token = readTokenFromDisk();
    const resp = await fetch(`${BASE_URL}/api/state`, { headers: withToken({}, token) });
    if (!resp.ok) {
      throw new Error(`读取项目状态失败: HTTP ${resp.status}`);
    }
    const st = await resp.json();
    console.log(
      JSON.stringify(
        {
          dashboard_url: BASE_URL,
          active_project: st.activeProject,
          cli_installed: st.cliInstalled,
          workers: st.workers,
          recent_tasks: st.tasks.slice(0, 6).map((t) => ({
            id: t.id,
            title: t.title,
            worker: t.primaryWorker,
            status: t.status,
            strikes: t.strikes
          }))
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'init-project') {
    const data = await postJson('/api/projects/init', {
      name: opts.name,
      goal: opts.goal || '',
      acceptance: opts.acceptance || '',
      integrity: opts.integrity || 'development',
      test_cmd: opts['test-cmd'] || '',
      custom_dir: opts.dir || undefined
    });
    console.log(JSON.stringify({ dashboard_url: BASE_URL, ...data }, null, 2));
    return;
  }

  if (cmd === 'run') {
    if (!opts.prompt) throw new Error('缺少 --prompt 参数');
    const data = await postJson('/api/tasks/run', {
      task_id: opts['task-id'] || undefined,
      worker: opts.worker || 'doubao',
      title: opts.title || '模块开发任务',
      brief: opts.brief || opts.title || '',
      role: opts.role || (opts.worker === 'codebuddy' ? 'docs' : 'coding'),
      project_dir: opts['project-dir'] || undefined,
      allow_files: opts['allow-files'] || '',
      allowed_tools: opts['allowed-tools'] || undefined,
      unscoped: Boolean(opts.unscoped),
      effort: opts.effort || undefined,
      read_only: Boolean(opts['read-only']),
      resume: Boolean(opts.resume),
      timeout_ms: opts['timeout-ms'] !== undefined ? Number(opts['timeout-ms']) : undefined,
      idle_timeout_ms: opts['idle-timeout-ms'] !== undefined ? Number(opts['idle-timeout-ms']) : undefined,
      prompt: opts.prompt
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'cross-review') {
    if (!opts['task-id']) throw new Error('缺少 --task-id 参数');
    const data = await postJson('/api/tasks/cross-review', {
      task_id: opts['task-id'],
      extra_criteria: opts.criteria || ''
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'verdict') {
    if (!opts['task-id'] || !opts.outcome) throw new Error('需要提供 --task-id 与 --outcome (passed|rework)');
    const data = await postJson('/api/tasks/verdict', {
      task_id: opts['task-id'],
      outcome: opts.outcome,
      notes: opts.notes || '',
      force: Boolean(opts.force)
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'escalate-codex') {
    if (!opts['task-id']) throw new Error('缺少 --task-id 参数');
    const data = await postJson('/api/tasks/escalate-codex', {
      task_id: opts['task-id'],
      prompt: opts.prompt || '',
      force: Boolean(opts.force)
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  console.error(
    `用法:\n` +
      `  node tf.mjs status\n` +
      `  node tf.mjs init-project --name <slug> --goal "<目标>" [--acceptance "<验收标准>"] [--test-cmd "npm test"]\n` +
      `  node tf.mjs run --worker doubao|codebuddy --title "<简介>" [--task-id <id>] [--role coding|docs|explore] [--allow-files "a.js,b.md"] [--unscoped] [--effort high] [--resume] --prompt "<指令>"\n` +
      `  node tf.mjs cross-review --task-id <id> [--criteria "<额外检查点>"]\n` +
      `  node tf.mjs verdict --task-id <id> --outcome passed|rework [--notes "<评语/报错摘要>"] [--force]\n` +
      `  node tf.mjs escalate-codex --task-id <id> [--prompt "<补充要求>"]\n` +
      `\n注意：非只读 run 必须声明 --allow-files；只有显式 --unscoped 才会放开文件锁校验。`
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(`[Teamwork Free Error] ${err.message}`);
  process.exit(1);
});
