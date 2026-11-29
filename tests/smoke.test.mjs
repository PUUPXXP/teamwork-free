import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'scripts', 'server.mjs');

const PORT = 18899;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const HEALTH_TIMEOUT_MS = 20000;
const SHUTDOWN_TIMEOUT_MS = 5000;

const LOCKED_DOUBAO_MODEL = 'person-deepseek-v4-1-flash-261017';
const LOCKED_CODEBUDDY_MODEL = 'hy4flash-free';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startServer() {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TEAMWORK_FREE_PORT: String(PORT),
      // Never let a proxy intercept loopback traffic while polling health.
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const logs = { stdout: '', stderr: '', exited: false, code: null };
  child.stdout.on('data', (chunk) => {
    logs.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    logs.stderr += chunk.toString('utf8');
  });
  child.on('exit', (code, signal) => {
    logs.exited = true;
    logs.code = code ?? signal;
  });

  return { child, logs };
}

function tail(text, max = 1200) {
  const trimmed = (text || '').trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed || '(空)';
}

async function waitForHealth({ child, logs }) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (logs.exited) {
      throw new Error(
        `server.mjs 在健康检查前退出 (code=${logs.code})\n` +
          `stdout: ${tail(logs.stdout)}\nstderr: ${tail(logs.stderr)}`
      );
    }
    try {
      const res = await fetch(`${BASE_URL}/api/health`, { headers: { Connection: 'close' } });
      if (res.ok) {
        const body = await res.json();
        if (body && body.ok === true) return body;
      }
    } catch {
      // Server socket not ready yet — keep polling.
    }
    await sleep(100);
  }
  throw new Error(
    `等待 ${BASE_URL}/api/health 超时 (${HEALTH_TIMEOUT_MS}ms)\n` +
      `stdout: ${tail(logs.stdout)}\nstderr: ${tail(logs.stderr)}`
  );
}

async function stopServer({ child, logs }) {
  if (logs.exited) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));

  const timeout = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), ms);
      exited.then(() => {
        clearTimeout(timer);
        resolve(false);
      });
    });

  child.kill('SIGTERM');
  const timedOut = await timeout(SHUTDOWN_TIMEOUT_MS);

  if (timedOut && !logs.exited) {
    child.kill('SIGKILL');
    await timeout(2000);
  }
}

test('teamwork-free dashboard smoke test', async (t) => {
  let server;
  try {
    server = startServer();

    const health = await waitForHealth(server);

    await t.test('GET /api/health reports ok:true', () => {
      assert.equal(health.ok, true);
      assert.equal(health.service, 'teamwork-free');
      assert.equal(health.port, PORT);
    });

    await t.test('GET /api/state exposes the hard-locked free models', async () => {
      const res = await fetch(`${BASE_URL}/api/state`, { headers: { Connection: 'close' } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /application\/json/);

      const state = await res.json();
      assert.ok(state.lockedModels, '响应中缺少 lockedModels');

      const lockedDoubao = state.lockedModels.doubao;
      const lockedCodebuddy = state.lockedModels.codebuddy;
      assert.ok(lockedDoubao, 'lockedModels 中缺少 doubao 条目');
      assert.ok(lockedCodebuddy, 'lockedModels 中缺少 codebuddy 条目');
      assert.equal(lockedDoubao.id, LOCKED_DOUBAO_MODEL);
      assert.equal(lockedCodebuddy.id, LOCKED_CODEBUDDY_MODEL);

      // Guard against a future refactor that drops the IDs from the payload.
      const raw = JSON.stringify(state);
      assert.ok(raw.includes(LOCKED_DOUBAO_MODEL), `state 中未出现 ${LOCKED_DOUBAO_MODEL}`);
      assert.ok(raw.includes(LOCKED_CODEBUDDY_MODEL), `state 中未出现 ${LOCKED_CODEBUDDY_MODEL}`);

      assert.equal(typeof state.cliInstalled, 'object');
      assert.ok(Array.isArray(state.tasks), 'state.tasks 应为数组');
      assert.ok(Array.isArray(state.projects), 'state.projects 应为数组');
      assert.equal(state.port, PORT);
    });

    await t.test('GET / serves the dashboard HTML', async () => {
      const res = await fetch(`${BASE_URL}/`, { headers: { Connection: 'close' } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/html/);

      const html = await res.text();
      assert.ok(html.length > 0, '看板首页内容为空');
      assert.match(html, /<!DOCTYPE html>/i);
      assert.match(html, /Teamwork Free/);
    });
  } finally {
    if (server) await stopServer(server);
  }
});
