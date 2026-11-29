import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFileChips, buildTaskFeedRow } from '../web/render.mjs';
import { evaluateProjectDir, resolveAllowedRoots } from '../scripts/core/security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'scripts', 'server.mjs');
const APP_JS = path.join(REPO_ROOT, 'web', 'app.js');

const PORT = 18999;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ALLOWED_ORIGIN = `http://127.0.0.1:${PORT}`;
const EVIL_ORIGIN = 'https://evil.example';
const HEALTH_TIMEOUT_MS = 20000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const XSS_PAYLOAD = '<img src=x onerror=alert(1)>';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-security-'));
  const dataDir = path.join(root, 'data');
  const projectsRoot = path.join(root, 'projects');
  const allowedRoot = path.join(root, 'repos', 'local');
  fs.mkdirSync(projectsRoot, { recursive: true });
  fs.mkdirSync(allowedRoot, { recursive: true });
  return { root, dataDir, projectsRoot, allowedRoot };
}

function startServer(sandbox) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TEAMWORK_FREE_PORT: String(PORT),
      TEAMWORK_FREE_DATA_DIR: sandbox.dataDir,
      TEAMWORK_FREE_PROJECTS_ROOT: sandbox.projectsRoot,
      TEAMWORK_ALLOWED_ROOTS: sandbox.allowedRoot,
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

async function waitForHealth(server) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.logs.exited) {
      throw new Error(
        `server.mjs 在健康检查前退出 (code=${server.logs.code})\n` +
          `stdout: ${tail(server.logs.stdout)}\nstderr: ${tail(server.logs.stderr)}`
      );
    }
    try {
      const res = await fetch(`${BASE_URL}/api/health`, { headers: { Connection: 'close' } });
      if (res.ok) {
        const body = await res.json();
        if (body?.ok === true) return body;
      }
    } catch {
      // socket not ready yet
    }
    await sleep(100);
  }
  throw new Error(
    `等待 ${BASE_URL}/api/health 超时 (${HEALTH_TIMEOUT_MS}ms)\n` +
      `stdout: ${tail(server.logs.stdout)}\nstderr: ${tail(server.logs.stderr)}`
  );
}

async function stopServer(server) {
  if (!server || server.logs.exited) return;
  const exited = new Promise((resolve) => server.child.once('exit', resolve));
  const timeout = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), ms);
      exited.then(() => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  server.child.kill('SIGTERM');
  const timedOut = await timeout(SHUTDOWN_TIMEOUT_MS);
  if (timedOut && !server.logs.exited) {
    server.child.kill('SIGKILL');
    await timeout(2000);
  }
}

const jsonHeaders = (extra = {}) => ({ 'Content-Type': 'application/json', ...extra });

async function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: jsonHeaders(headers),
    body: JSON.stringify(body)
  });
}

/* ------------------------------------------------- fake DOM for XSS tests */

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.attributes = new Map();
    this.children = [];
    this.className = '';
    this._text = '';
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }
}

function createFakeDocument() {
  return { createElement: (tag) => new FakeElement(tag) };
}

/**
 * Serialize a fake DOM tree the way a browser would emit it: attribute values
 * and text content are HTML-escaped, so a text node can never become markup.
 */
function serialize(node) {
  const attrs = [...node.attributes.entries()].map(([key, value]) => ` ${key}="${escapeHtml(value)}"`).join('');
  const cls = node.className ? ` class="${escapeHtml(node.className)}"` : '';
  const inner = node.children.length
    ? node.children.map((child) => serialize(child)).join('')
    : escapeHtml(node.textContent);
  return `<${node.tagName}${cls}${attrs}>${inner}</${node.tagName}>`;
}

/* ------------------------------------------------------------------- tests */

test('security hardening: split token auth, strict CORS, path boundary, XSS', async (t) => {
  const sandbox = makeSandbox();
  let server = null;
  try {
    server = startServer(sandbox);
    await waitForHealth(server);

    const secretPath = path.join(sandbox.dataDir, 'secret');
    const token = fs.readFileSync(secretPath, 'utf8').trim();

    await t.test('data/secret is a 24-byte hex token with 0o600 permissions', () => {
      assert.match(token, /^[a-f0-9]{48}$/);
      const mode = fs.statSync(secretPath).mode & 0o777;
      assert.equal(mode, 0o600, `secret 权限应为 600，实际为 ${mode.toString(8)}`);
      assert.equal(mode & 0o077, 0, 'secret 不应对同组或其他用户可读');
    });

    await t.test('write API rejects a request without x-tf-token (403)', async () => {
      const res = await postJson(`${BASE_URL}/api/terminal/clear`, { worker: 'doubao' });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.match(body.error || '', /x-tf-token/);
    });

    await t.test('write API rejects an incorrect x-tf-token (403)', async () => {
      const res = await postJson(`${BASE_URL}/api/terminal/clear`, { worker: 'doubao' }, { 'x-tf-token': 'a'.repeat(48) });
      assert.equal(res.status, 403);
    });

    await t.test('write API accepts the real token (not 403)', async () => {
      const res = await postJson(`${BASE_URL}/api/terminal/clear`, { worker: 'doubao' }, { 'x-tf-token': token });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
    });

    await t.test('preflight from a non-whitelisted Origin is rejected with 403 and no ACAO', async () => {
      const res = await fetch(`${BASE_URL}/api/tasks/run`, {
        method: 'OPTIONS',
        headers: {
          Origin: EVIL_ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type, x-tf-token'
        }
      });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    });

    await t.test('POST from a non-whitelisted Origin is rejected even with a valid token, and leaks no ACAO', async () => {
      const res = await postJson(
        `${BASE_URL}/api/terminal/clear`,
        { worker: 'doubao' },
        { Origin: EVIL_ORIGIN, 'x-tf-token': token }
      );
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    });

    await t.test('cross-origin read is rejected (dashboard read isolation)', async () => {
      const res = await fetch(`${BASE_URL}/api/state`, { headers: { Origin: EVIL_ORIGIN } });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    });

    await t.test('Sec-Fetch-Site: cross-site read is rejected', async () => {
      const res = await fetch(`${BASE_URL}/api/state`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
      assert.equal(res.status, 403);
    });

    await t.test('Sec-Fetch-Site: same-origin read is allowed', async () => {
      const res = await fetch(`${BASE_URL}/api/state`, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
      assert.equal(res.status, 200);
    });

    await t.test('same-origin preflight is allowed and echoes the exact Origin', async () => {
      const res = await fetch(`${BASE_URL}/api/tasks/run`, {
        method: 'OPTIONS',
        headers: {
          Origin: ALLOWED_ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type, x-tf-token'
        }
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
      assert.match(res.headers.get('access-control-allow-headers') || '', /x-tf-token/);
    });

    await t.test('GET /api/state stays readable for same-origin / non-browser clients and never leaks the secret', async () => {
      const res = await fetch(`${BASE_URL}/api/state`);
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.ok(!raw.includes(token), '看板状态响应中不得出现写令牌');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    });

    await t.test('dangerous system roots are rejected even when explicitly allow-listed', () => {
      for (const bad of ['/', '/etc', os.homedir()]) {
        const verdict = evaluateProjectDir(bad, {
          projectsRoot: sandbox.projectsRoot,
          homeDir: os.homedir(),
          extraRoots: [bad]
        });
        assert.equal(verdict.ok, false, `${bad} 不应被接受为项目目录`);
      }

      const roots = resolveAllowedRoots(`${sandbox.allowedRoot}:/etc:${os.homedir()}`, { homeDir: os.homedir() });
      assert.deepEqual(roots.accepted, [fs.realpathSync(sandbox.allowedRoot)]);
      assert.equal(roots.rejected.length, 2, '高危根目录必须被 TEAMWORK_ALLOWED_ROOTS 拒绝');
    });

    await t.test('custom_dir outside the allowed roots is rejected with 400', async () => {
      const res = await postJson(
        `${BASE_URL}/api/projects/init`,
        { name: 'evil-test', custom_dir: '/tmp/evil-test' },
        { 'x-tf-token': token }
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error || '', /custom_dir|目录越界/);
    });

    await t.test('POST /api/tasks/run rejects an out-of-bound project_dir with 400 and creates no worktree', async () => {
      const outside = path.join(sandbox.root, 'outside-project');
      fs.mkdirSync(outside, { recursive: true });
      const before = await (await fetch(`${BASE_URL}/api/state`)).json();
      const res = await postJson(
        `${BASE_URL}/api/tasks/run`,
        {
          worker: 'doubao',
          role: 'coding',
          project_dir: outside,
          allow_files: 'src/',
          prompt: 'attempt path boundary bypass'
        },
        { 'x-tf-token': token }
      );
      const body = await res.json();
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(body.error || '', /project_dir|目录越界/);
      assert.equal(fs.existsSync(path.join(outside, '.worktrees')), false, '越界目录不得创建 worktree');
      assert.equal(fs.existsSync(path.join(outside, '.git')), false, '越界目录不得被初始化为 git 仓库');

      const after = await (await fetch(`${BASE_URL}/api/state`)).json();
      assert.equal(after.tasks.length, before.tasks.length, '越界请求不得创建任务');
    });

    await t.test('custom_dir cannot escape PROJECTS_ROOT through a symlinked parent', async () => {
      const linkDir = path.join(sandbox.projectsRoot, 'link-to-tmp');
      fs.symlinkSync('/tmp', linkDir);
      const escapedName = `tf-escape-${path.basename(sandbox.root)}`;
      const res = await postJson(
        `${BASE_URL}/api/projects/init`,
        { name: 'symlink-escape', custom_dir: path.join(linkDir, escapedName) },
        { 'x-tf-token': token }
      );
      assert.equal(res.status, 400);
      assert.ok(!fs.existsSync(path.join('/tmp', escapedName)), '软链接逃逸路径不应被创建');
    });

    await t.test('custom_dir inside TEAMWORK_ALLOWED_ROOTS is accepted', async () => {
      const target = path.join(sandbox.allowedRoot, 'repo-demo');
      const res = await postJson(
        `${BASE_URL}/api/projects/init`,
        { name: 'repo-demo', custom_dir: target, goal: 'allowed root smoke' },
        { 'x-tf-token': token }
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.project.dir, fs.realpathSync(target));
      assert.ok(fs.existsSync(path.join(target, '.teamwork', 'BRIEF.md')));
    });

    await t.test('default project dir stays inside PROJECTS_ROOT', async () => {
      const res = await postJson(
        `${BASE_URL}/api/projects/init`,
        { name: 'default-demo' },
        { 'x-tf-token': token }
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      const rel = path.relative(fs.realpathSync(sandbox.projectsRoot), body.project.dir);
      assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    });

    await t.test('task feed rendering keeps a stored XSS payload as inert text', () => {
      const doc = createFakeDocument();
      const row = buildTaskFeedRow(doc, {
        brief: `brief ${XSS_PAYLOAD}`,
        workerKey: 'doubao',
        workerLabel: '<script>alert(2)</script>',
        title: XSS_PAYLOAD,
        metaText: '1.0s · 12 tok',
        statusCls: 'st-passed',
        statusText: '<b>pwn</b>'
      });

      const html = serialize(row);
      assert.ok(!/<img/i.test(html), `渲染结果中不应出现 img 标签: ${html}`);
      assert.ok(!/<script/i.test(html), `渲染结果中不应出现 script 标签: ${html}`);
      assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), '标题必须以转义文本形式出现');
      assert.match(html, /title="brief &lt;img src=x onerror=alert\(1\)&gt;"/);
      assert.equal(row.children[0].children[1].textContent, XSS_PAYLOAD);
    });

    await t.test('file-name chips keep a stored XSS payload as inert text', () => {
      const doc = createFakeDocument();
      const chips = buildFileChips(doc, [XSS_PAYLOAD, 'src/app.js'], { locked: true });
      assert.equal(chips.length, 2);
      assert.equal(chips[0].textContent, `🔒 ${XSS_PAYLOAD}`);
      const html = chips.map((chip) => serialize(chip)).join('');
      assert.ok(!/<img/i.test(html), `文件锁 chip 不应生成 img 标签: ${html}`);
      assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    });

    await t.test('dashboard source uses DOM text nodes only and never holds the write token', () => {
      const source = fs.readFileSync(APP_JS, 'utf8');
      assert.ok(!/\.innerHTML\s*=/.test(source), 'app.js 不应再出现 innerHTML 赋值');
      assert.ok(!/x-tf-token/i.test(source), 'app.js 不得引用写令牌请求头');
      assert.ok(!/fetch\(\s*['"`]\/api\/terminal\/clear/.test(source), '看板不得调用写接口');
    });
  } finally {
    await stopServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});
