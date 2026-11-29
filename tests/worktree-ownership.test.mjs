import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRepoBaseline } from '../scripts/core/workspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'scripts', 'server.mjs');

const PORT = 18997;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const HEALTH_TIMEOUT_MS = 20000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const IDENTITY = ['-c', 'user.name=Worktree Test', '-c', 'user.email=worktree@test.local'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* --------------------------------------------------------------- mock CLI */

const MOCK_CLI_SOURCE = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const cwd = process.cwd();
const args = process.argv.slice(2);
const markerArg = args.find(function (a) { return a.indexOf('@@TFMOCK@@') !== -1; }) || '';
const matched = markerArg.match(/@@TFMOCK@@([A-Za-z0-9+/=]+)@@END@@/);
let spec = {};
if (matched) {
  try {
    spec = JSON.parse(Buffer.from(matched[1], 'base64').toString('utf8'));
  } catch (err) {
    console.error('mock: invalid payload: ' + err.message);
    process.exit(2);
  }
}

function inside(target) {
  return target === cwd || target.indexOf(cwd + path.sep) === 0;
}

if (Number(spec.sleepMs) > 0) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Number(spec.sleepMs));
}

const ops = Array.isArray(spec.ops) ? spec.ops : [];
for (let i = 0; i < ops.length; i++) {
  const op = ops[i] || {};
  const target = path.resolve(cwd, String(op.path || ''));
  const to = op.to ? path.resolve(cwd, String(op.to)) : '';
  if (!inside(target) || (to && !inside(to))) {
    console.error('mock: path escapes workspace: ' + target);
    process.exit(2);
  }
  if (op.op === 'write') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(op.content == null ? '' : op.content));
  } else if (op.op === 'append') {
    fs.appendFileSync(target, String(op.content == null ? '' : op.content));
  } else if (op.op === 'delete') {
    fs.rmSync(target, { force: true, recursive: true });
  } else if (op.op === 'rename') {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(target, to);
  } else if (op.op === 'commit') {
    execFileSync('git', ['add', '-A'], { cwd, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=Mock CLI', '-c', 'user.email=mock@test.local', 'commit', '-m', String(op.message || 'mock self-commit')],
      { cwd, stdio: 'ignore' }
    );
  }
}

const say = String(spec.say || 'mock done');
const name = path.basename(process.argv[1] || '');
if (name === 'doubao') {
  console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: say } } }));
  console.log(JSON.stringify({ type: 'result', result: { content: say, usage: { input_tokens: 12, output_tokens: 6 } } }));
} else if (name === 'codebuddy') {
  console.log(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: say } } }));
  console.log(JSON.stringify({ type: 'result', result: say, usage: { input_tokens: 12, output_tokens: 6 } }));
} else {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: say } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 6 } }));
}
process.exit(0);
`;

function writeMockBinaries(binDir) {
  for (const name of ['doubao', 'codebuddy', 'codex']) {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, MOCK_CLI_SOURCE, 'utf8');
    fs.chmodSync(file, 0o755);
  }
}

function mockPrompt(spec) {
  return `请执行下面的受控模拟指令。@@TFMOCK@@${Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')}@@END@@`;
}

/* --------------------------------------------------------------- harness */

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-worktree-'));
  const dataDir = path.join(root, 'data');
  const projectsRoot = path.join(root, 'projects');
  const binDir = path.join(root, 'mock-bin');
  fs.mkdirSync(projectsRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  writeMockBinaries(binDir);
  return { root, dataDir, projectsRoot, binDir };
}

function startServer(sandbox) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TEAMWORK_FREE_PORT: String(PORT),
      TEAMWORK_FREE_DATA_DIR: sandbox.dataDir,
      TEAMWORK_FREE_PROJECTS_ROOT: sandbox.projectsRoot,
      TEAMWORK_CLI_BIN_DIR: sandbox.binDir,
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

function authHeaders(token) {
  return { 'Content-Type': 'application/json', 'x-tf-token': token };
}

async function postJson(endpoint, body, token) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: 'POST',
    headers: token ? authHeaders(token) : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = {};
  const raw = await res.text();
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { error: raw };
  }
  return { status: res.status, body: data };
}

/* ------------------------------------------------------------------ git */

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitAll(cwd, message) {
  git(cwd, [...IDENTITY, 'add', '-A']);
  git(cwd, [...IDENTITY, 'commit', '-m', message]);
}

function mainStatus(projectDir) {
  return git(projectDir, ['status', '--porcelain', '-uall']);
}

function tfBranches(projectDir) {
  return git(projectDir, ['branch', '--list', 'tf/*'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function worktreeEntries(projectDir) {
  try {
    return fs.readdirSync(path.join(projectDir, '.worktrees'));
  } catch {
    return [];
  }
}

function assertWorkspaceClean(projectDir) {
  assert.equal(mainStatus(projectDir), '', '主工作区 git status 必须干净');
  assert.deepEqual(worktreeEntries(projectDir), [], '.worktrees 目录不应残留任务工作树');
  assert.deepEqual(tfBranches(projectDir), [], '不应残留 tf/* 临时分支');
}

/* ----------------------------------------------------------------- tests */

test('worktree ownership isolation: full audit, parallel merge, read-only protection', async (t) => {
  const sandbox = makeSandbox();
  let server = null;
  let projectDir = '';
  try {
    server = startServer(sandbox);
    await waitForHealth(server);

    const token = fs.readFileSync(path.join(sandbox.dataDir, 'secret'), 'utf8').trim();

    const initRes = await postJson(
      '/api/projects/init',
      { name: 'worktree-demo', goal: 'worktree isolation regression' },
      token
    );
    assert.equal(initRes.status, 200, JSON.stringify(initRes.body));
    projectDir = fs.realpathSync(initRes.body.project.dir);

    // Seed a small but realistic repository: a root victim file, an allowed
    // src/ directory and an existing README for the reviewer to touch.
    fs.writeFileSync(path.join(projectDir, 'victim.txt'), 'precious\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'README.md'), '# demo\n', 'utf8');
    fs.writeFileSync(path.join(projectDir, 'shared.txt'), 'base\n', 'utf8');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'src', 'keep.txt'), 'keep\n', 'utf8');
    commitAll(projectDir, 'seed project files');

    const baseBody = (extra) => ({ project_dir: projectDir, title: 'worktree regression', ...extra });

    await t.test('init-project 生成有效 HEAD 并把 .worktrees/ 加入 .gitignore', () => {
      assert.ok(git(projectDir, ['rev-parse', '--verify', 'HEAD']), 'HEAD 必须有效');
      const ignore = fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
      assert.match(ignore, /^\.worktrees\/$/m);
      assert.equal(initRes.body.baseline.commit.length, 40);
    });

    await t.test('已有 HEAD 且 .teamwork 被 gitignore 时基线不报错也不跟踪 .teamwork', () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-ignored-teamwork-'));
      try {
        const repo = path.join(temp, 'repo');
        fs.mkdirSync(repo, { recursive: true });
        git(repo, ['init', '-q']);
        fs.writeFileSync(path.join(repo, '.gitignore'), '.teamwork/\n', 'utf8');
        fs.mkdirSync(path.join(repo, '.teamwork'));
        fs.writeFileSync(path.join(repo, '.teamwork', 'BRIEF.md'), '# brief\n', 'utf8');
        git(repo, [...IDENTITY, 'add', '.gitignore']);
        git(repo, [...IDENTITY, 'commit', '-m', 'init ignored teamwork']);

        const first = ensureRepoBaseline(repo);
        const second = ensureRepoBaseline(repo);
        assert.ok(first.commit);
        assert.equal(second.created, false);
        assert.equal(git(repo, ['ls-files', '.teamwork']), '', '.teamwork/ 不应被强制跟踪');
        assert.match(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), /^\.worktrees\/$/m);
        assert.equal(git(repo, ['status', '--porcelain', '-uall']), '');
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });

    await t.test('防删除漏报：越权删除根文件会被审计，主工作区原文件仍在', async () => {
      const res = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          allow_files: 'src/',
          prompt: mockPrompt({ ops: [{ op: 'delete', path: 'victim.txt' }], say: 'deleted victim' })
        }),
        token
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.merged, false, '越权任务绝不能合入');
      assert.equal(res.body.task_status, 'ownership_warning');
      assert.ok(res.body.ownership_violations.includes('victim.txt'), JSON.stringify(res.body.ownership_violations));
      assert.ok(fs.existsSync(path.join(projectDir, 'victim.txt')), '主工作区 victim.txt 必须完好');
      assertWorkspaceClean(projectDir);
    });

    await t.test('真并发：两个 worktree 同时写不同文件，双方合规且都合入', async () => {
      const p1 = postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'engine',
          allow_files: 'src/',
          prompt: mockPrompt({
            sleepMs: 800,
            ops: [{ op: 'write', path: 'src/engine.mjs', content: 'export const engine = 1;\n' }],
            say: 'engine done'
          })
        }),
        token
      );
      const p2 = postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'codebuddy',
          role: 'docs',
          title: 'docs',
          allow_files: 'docs/',
          prompt: mockPrompt({
            sleepMs: 800,
            ops: [{ op: 'write', path: 'docs/README.md', content: '# docs\n' }],
            say: 'docs done'
          })
        }),
        token
      );
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200, JSON.stringify(r1.body));
      assert.equal(r2.status, 200, JSON.stringify(r2.body));
      assert.deepEqual(r1.body.ownership_violations, []);
      assert.deepEqual(r2.body.ownership_violations, []);
      assert.equal(r1.body.merged, true, '豆包任务的变更必须合入');
      assert.equal(r2.body.merged, true, 'CodeBuddy 任务的变更必须合入');
      assert.notEqual(r1.body.task_id, r2.body.task_id, '两个任务必须是不同任务');
      assert.equal(fs.readFileSync(path.join(projectDir, 'src', 'engine.mjs'), 'utf8'), 'export const engine = 1;\n');
      assert.equal(fs.readFileSync(path.join(projectDir, 'docs', 'README.md'), 'utf8'), '# docs\n');
      assertWorkspaceClean(projectDir);
    });

    await t.test('只读物理防污染：cross-review 的改动只记入 accidental_edits，主工作区不变', async () => {
      const author = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'review target',
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/base.mjs', content: 'export const base = 1;\n' }],
            say: 'base done'
          })
        }),
        token
      );
      assert.equal(author.status, 200, JSON.stringify(author.body));

      const review = await postJson(
        '/api/tasks/cross-review',
        {
          task_id: author.body.task_id,
          extra_criteria: mockPrompt({
            ops: [
              { op: 'write', path: 'README.md', content: '# hacked by reviewer\n' },
              { op: 'delete', path: 'victim.txt' },
              { op: 'write', path: 'docs/hacked.md', content: 'hacked\n' }
            ],
            say: 'VERDICT: ISSUES · reviewer accidentally edited files'
          })
        },
        token
      );
      assert.equal(review.status, 200, JSON.stringify(review.body));
      assert.ok(Array.isArray(review.body.accidental_edits), 'accidental_edits 必须是数组');
      for (const expected of ['README.md', 'victim.txt', 'docs/hacked.md']) {
        assert.ok(review.body.accidental_edits.includes(expected), `accidental_edits 应包含 ${expected}`);
      }
      assert.equal(review.body.cross_passed, false);
      assert.equal(fs.readFileSync(path.join(projectDir, 'README.md'), 'utf8'), '# demo\n');
      assert.ok(fs.existsSync(path.join(projectDir, 'victim.txt')));
      assert.equal(fs.existsSync(path.join(projectDir, 'docs', 'hacked.md')), false);
      assertWorkspaceClean(projectDir);
    });

    await t.test('强制声明文件锁：缺省 400，显式 unscoped 才放行', async () => {
      const rejected = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'no lock declaration',
          prompt: mockPrompt({ ops: [{ op: 'write', path: 'misc/blocked.txt', content: 'x' }] })
        }),
        token
      );
      assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
      assert.match(rejected.body.error || '', /allow[-_ ]?files|unscoped/i);

      const allowed = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'explicit unscoped',
          unscoped: true,
          prompt: mockPrompt({ ops: [{ op: 'write', path: 'misc/free.txt', content: 'free\n' }] })
        }),
        token
      );
      assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
      assert.deepEqual(allowed.body.ownership_violations, []);
      assert.equal(allowed.body.merged, true);
      assert.equal(fs.readFileSync(path.join(projectDir, 'misc', 'free.txt'), 'utf8'), 'free\n');
      assertWorkspaceClean(projectDir);
    });

    await t.test('重命名审计：旧路径与新路径都进入 touched_files，越界新路径被拦下', async () => {
      const res = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'rename audit',
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'rename', path: 'src/keep.txt', to: 'docs/moved.txt' }],
            say: 'renamed'
          })
        }),
        token
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.touched_files.includes('src/keep.txt'), '旧路径必须纳入审计');
      assert.ok(res.body.touched_files.includes('docs/moved.txt'), '新路径必须纳入审计');
      assert.ok(res.body.ownership_violations.includes('docs/moved.txt'));
      assert.equal(res.body.merged, false);
      assert.ok(fs.existsSync(path.join(projectDir, 'src', 'keep.txt')));
      assert.equal(fs.existsSync(path.join(projectDir, 'docs', 'moved.txt')), false);
      assertWorkspaceClean(projectDir);
    });

    await t.test('worker 自行 git commit 越权文件后仍审计拦截，主工作区无污染', async () => {
      const res = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'self-commit ownership bypass',
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [
              { op: 'write', path: 'victim.txt', content: 'stolen by worker commit\n' },
              { op: 'commit', message: 'worker self-commit victim' },
              { op: 'write', path: 'src/after-self-commit.mjs', content: 'export const after = 1;\n' }
            ],
            say: 'self-commit violation done'
          })
        }),
        token
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.task_status, 'ownership_warning');
      assert.equal(res.body.merged, false, '自 commit 的越权变更绝不能合入');
      assert.ok(res.body.touched_files.includes('victim.txt'), '已 commit 的越权文件必须进入审计');
      assert.ok(
        res.body.touched_files.includes('src/after-self-commit.mjs'),
        'commit 之后的合规文件也必须进入审计'
      );
      assert.deepEqual(res.body.ownership_violations, ['victim.txt']);
      assert.equal(
        fs.readFileSync(path.join(projectDir, 'victim.txt'), 'utf8'),
        'precious\n',
        '主工作区 victim.txt 必须保持原样'
      );
      assert.equal(fs.existsSync(path.join(projectDir, 'src', 'after-self-commit.mjs')), false);
      assertWorkspaceClean(projectDir);
    });

    await t.test('worker 自行 git commit 合规文件且工作区干净时仍能正确合并', async () => {
      const res = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'self-commit compliant merge',
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [
              { op: 'write', path: 'src/self-committed.mjs', content: 'export const selfCommitted = 1;\n' },
              { op: 'commit', message: 'worker self-commit allowed file' }
            ],
            say: 'self-commit compliant done'
          })
        }),
        token
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.task_status, 'awaiting_review');
      assert.deepEqual(res.body.ownership_violations, []);
      assert.ok(res.body.touched_files.includes('src/self-committed.mjs'), '已 commit 的合规文件必须进入审计');
      assert.equal(res.body.merged, true, '已 commit 的合规变更必须合入主分支');
      assert.equal(
        fs.readFileSync(path.join(projectDir, 'src', 'self-committed.mjs'), 'utf8'),
        'export const selfCommitted = 1;\n'
      );
      assertWorkspaceClean(projectDir);
    });

    await t.test('合并冲突：后合入的 worktree 回滚，任务标记 merge_conflict 且主工作区无损', async () => {
      const attempt = (worker, content) =>
        postJson(
          '/api/tasks/run',
          baseBody({
            worker,
            role: 'coding',
            title: `conflict-${worker}`,
            allow_files: 'shared.txt',
            prompt: mockPrompt({
              sleepMs: 600,
              ops: [{ op: 'write', path: 'shared.txt', content }],
              say: `${worker} wrote shared`
            })
          }),
          token
        );
      const [r1, r2] = await Promise.all([attempt('doubao', 'from doubao\n'), attempt('codebuddy', 'from codebuddy\n')]);
      assert.equal(r1.status, 200, JSON.stringify(r1.body));
      assert.equal(r2.status, 200, JSON.stringify(r2.body));

      const merged = [r1, r2].filter((res) => res.body.merged === true);
      const conflicted = [r1, r2].filter((res) => res.body.merge_conflict === true);
      assert.equal(merged.length, 1, '必须先有一个分支成功合入');
      assert.equal(conflicted.length, 1, '后合入的同一文件必须冲突');
      assert.equal(conflicted[0].body.task_status, 'merge_conflict');
      assert.deepEqual(conflicted[0].body.ownership_violations, []);

      const winner = merged[0].body.worker === 'doubao' ? 'from doubao\n' : 'from codebuddy\n';
      assert.equal(fs.readFileSync(path.join(projectDir, 'shared.txt'), 'utf8'), winner, '主工作区必须保留已合入版本');
      assertWorkspaceClean(projectDir);
    });

    await t.test('Codex 救援复用 worktree 审计，不再硬编码空违规', async () => {
      const seed = await postJson(
        '/api/tasks/run',
        baseBody({
          worker: 'doubao',
          role: 'coding',
          title: 'codex rescue target',
          task_id: 'tf_codex_rescue',
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/codex-seed.mjs', content: 'export const seed = 1;\n' }],
            say: 'seed done'
          })
        }),
        token
      );
      assert.equal(seed.status, 200, JSON.stringify(seed.body));

      const okRescue = await postJson(
        '/api/tasks/escalate-codex',
        {
          task_id: 'tf_codex_rescue',
          force: true,
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/codex-fix.mjs', content: 'export const fix = 1;\n' }],
            say: 'codex fixed'
          })
        },
        token
      );
      assert.equal(okRescue.status, 200, JSON.stringify(okRescue.body));
      assert.deepEqual(okRescue.body.ownership_violations, []);
      assert.equal(okRescue.body.merged, true);
      assert.ok(fs.existsSync(path.join(projectDir, 'src', 'codex-fix.mjs')));

      const badRescue = await postJson(
        '/api/tasks/escalate-codex',
        {
          task_id: 'tf_codex_rescue',
          force: true,
          prompt: mockPrompt({ ops: [{ op: 'delete', path: 'victim.txt' }], say: 'codex deleted victim' })
        },
        token
      );
      assert.equal(badRescue.status, 200, JSON.stringify(badRescue.body));
      assert.deepEqual(badRescue.body.ownership_violations, ['victim.txt']);
      assert.equal(badRescue.body.merged, false);
      assert.equal(badRescue.body.task_status, 'ownership_warning');
      assert.ok(fs.existsSync(path.join(projectDir, 'victim.txt')));
      assertWorkspaceClean(projectDir);
    });

    await t.test('无全局 git 身份时基线提交用 -c 兜底', () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-no-identity-'));
      const previous = {};
      const keys = ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'];
      for (const key of keys) previous[key] = process.env[key];
      try {
        process.env.HOME = path.join(temp, 'home');
        fs.mkdirSync(process.env.HOME, { recursive: true });
        process.env.GIT_CONFIG_GLOBAL = '/dev/null';
        process.env.GIT_CONFIG_SYSTEM = '/dev/null';
        process.env.GIT_CONFIG_NOSYSTEM = '1';

        const repo = path.join(temp, 'repo');
        const baseline = ensureRepoBaseline(repo);
        assert.ok(baseline.commit, '必须创建基线提交');
        const author = execFileSync('git', ['log', '-1', '--format=%an|%ae'], {
          cwd: repo,
          encoding: 'utf8'
        }).trim();
        assert.equal(author, 'Teamwork Free|teamwork-free@localhost');
        assert.equal(git(repo, ['status', '--porcelain', '-uall']), '');
      } finally {
        for (const key of keys) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });
  } finally {
    await stopServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});
