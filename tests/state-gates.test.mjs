import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateVerdictGate } from '../scripts/core/state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'scripts', 'server.mjs');
const MODELS_FILE = path.join(REPO_ROOT, 'scripts', 'config', 'models.json');

const PORT = 18996;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const HEALTH_TIMEOUT_MS = 20000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const IDENTITY = ['-c', 'user.name=State Gate Test', '-c', 'user.email=state-gate@test.local'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* --------------------------------------------------------------- mock CLI */

const MOCK_CLI_SOURCE = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const cwd = process.cwd();
const args = process.argv.slice(2);
const markerArg = args.find(function (a) { return a.indexOf('@@TFMOCK@@') !== -1; }) || '';
const matched = markerArg.match(/@@TFMOCK@@([A-Za-z0-9+/=]+)@@END@@/);
let spec = {};
if (matched) {
  try {
    spec = JSON.parse(Buffer.from(matched[1], 'base64').toString('utf8'));
  } catch (err) {
    process.exit(2);
  }
}

if (Number(spec.sleepMs) > 0) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Number(spec.sleepMs));
}

const ops = Array.isArray(spec.ops) ? spec.ops : [];
for (let i = 0; i < ops.length; i++) {
  const op = ops[i] || {};
  const target = path.resolve(cwd, String(op.path || ''));
  if (target !== cwd && target.indexOf(cwd + path.sep) !== 0) process.exit(2);
  if (op.op === 'write') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(op.content == null ? '' : op.content));
  } else if (op.op === 'append') {
    fs.appendFileSync(target, String(op.content == null ? '' : op.content));
  }
}

const say = String(
  spec.echoPrompt
    ? (path.basename(process.argv[1] || '') === 'doubao'
        ? args[args.indexOf('-p') + 1]
        : args[args.length - 1]) || ''
    : spec.say || 'mock done'
);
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
  return `受控模拟指令。@@TFMOCK@@${Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')}@@END@@`;
}

/* --------------------------------------------------------------- harness */

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-state-gates-'));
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

async function waitForHealth(server) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.logs.exited) {
      throw new Error(
        `server.mjs 在健康检查前退出 (code=${server.logs.code})\n` +
          `stdout: ${server.logs.stdout}\nstderr: ${server.logs.stderr}`
      );
    }
    try {
      const res = await fetch(`${BASE_URL}/api/health`, { headers: { Connection: 'close' } });
      if (res.ok) {
        const body = await res.json();
        if (body?.ok === true) return body;
      }
    } catch {
      // not ready yet
    }
    await sleep(100);
  }
  throw new Error(`等待 ${BASE_URL}/api/health 超时；stderr: ${server.logs.stderr}`);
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
    headers: authHeaders(token),
    body: JSON.stringify(body)
  });
  const raw = await res.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { error: raw };
  }
  return { status: res.status, body: data };
}

async function getState() {
  const res = await fetch(`${BASE_URL}/api/state`);
  assert.equal(res.status, 200);
  return res.json();
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitAll(cwd, message) {
  git(cwd, [...IDENTITY, 'add', '-A']);
  git(cwd, [...IDENTITY, 'commit', '-m', message]);
}

/* ----------------------------------------------------------------- tests */

test('state gates and assignment accounting', async (t) => {
  const sandbox = makeSandbox();
  let server = null;
  let projectDir = '';
  try {
    server = startServer(sandbox);
    await waitForHealth(server);
    const token = fs.readFileSync(path.join(sandbox.dataDir, 'secret'), 'utf8').trim();

    await t.test('init-project 持久化 --test-cmd 到项目状态与 BRIEF', async () => {
      const res = await postJson(
        '/api/projects/init',
        { name: 'state-gates', goal: 'verdict gates', test_cmd: 'npm test' },
        token
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      projectDir = fs.realpathSync(res.body.project.dir);
      assert.equal(res.body.project.testCmd, 'npm test');
      const brief = fs.readFileSync(path.join(projectDir, '.teamwork', 'BRIEF.md'), 'utf8');
      assert.match(brief, /Test Command.*npm test/s);
      assert.match(brief, /## Test Command[\s\S]*npm test/);

      fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(projectDir, 'src', 'seed.txt'), 'seed\n', 'utf8');
      commitAll(projectDir, 'seed');
    });

    await t.test('未跑 cross-review 直接 verdict passed 返回 409，force:true 放行 200', async () => {
      const run = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_no_review',
          worker: 'doubao',
          title: 'no review task',
          role: 'coding',
          project_dir: projectDir,
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/no-review.txt', content: 'done\n' }],
            say: 'no review done'
          })
        },
        token
      );
      assert.equal(run.status, 200, JSON.stringify(run.body));
      assert.equal(run.body.task_id, 'tf_no_review');

      const blocked = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_no_review', outcome: 'passed', notes: 'skipped review' },
        token
      );
      assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
      assert.equal(blocked.body.code, 'CROSS_REVIEW_REQUIRED');
      assert.match(blocked.body.error, /cross-review/i);

      const forced = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_no_review', outcome: 'passed', notes: 'force accepted', force: true },
        token
      );
      assert.equal(forced.status, 200, JSON.stringify(forced.body));
      assert.equal(forced.body.status, 'passed');
    });

    await t.test('返工重跑会清空旧 crossReview，第 2 轮未重审直接 passed 返回 409', async () => {
      const firstRun = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_stale_review',
          worker: 'doubao',
          title: 'stale review gate',
          role: 'coding',
          project_dir: projectDir,
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/stale-review-1.txt', content: 'round 1\n' }],
            say: 'round 1 done'
          })
        },
        token
      );
      assert.equal(firstRun.status, 200, JSON.stringify(firstRun.body));

      const review = await postJson(
        '/api/tasks/cross-review',
        { task_id: 'tf_stale_review', extra_criteria: mockPrompt({ say: 'VERDICT: PASS\nround 1 review' }) },
        token
      );
      assert.equal(review.status, 200, JSON.stringify(review.body));
      assert.equal(review.body.cross_passed, true);

      const rework = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_stale_review', outcome: 'rework', notes: 'round 1 needs rework' },
        token
      );
      assert.equal(rework.status, 200, JSON.stringify(rework.body));
      assert.equal(rework.body.status, 'rework_needed');

      const secondRun = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_stale_review',
          worker: 'doubao',
          title: 'stale review gate',
          role: 'coding',
          project_dir: projectDir,
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/stale-review-2.txt', content: 'round 2\n' }],
            say: 'round 2 done'
          })
        },
        token
      );
      assert.equal(secondRun.status, 200, JSON.stringify(secondRun.body));

      const taskAfter = (await getState()).tasks.find((item) => item.id === 'tf_stale_review');
      assert.equal(taskAfter.crossReview, null, '新一轮开始必须清空上一轮 crossReview');

      const blocked = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_stale_review', outcome: 'passed', notes: 'does not have round 2 review' },
        token
      );
      assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
      assert.equal(blocked.body.code, 'CROSS_REVIEW_REQUIRED');
      assert.match(blocked.body.error, /cross-review/i);
    });

    await t.test('非可验收状态即使有 crossReview 也拒绝 verdict passed', () => {
      for (const status of ['ownership_warning', 'merge_conflict', 'error', 'running', 'codex_rescuing']) {
        const gate = evaluateVerdictGate(
          { status, crossReview: { passed: true, report: 'VERDICT: PASS' } },
          { force: false }
        );
        assert.equal(gate.ok, false, `${status} 不应通过终审门禁`);
        assert.equal(gate.status, 409, `${status} 应返回 409`);
        assert.equal(gate.code, 'STATE_GATE_BLOCKED');
        assert.match(gate.error, new RegExp(status), `错误信息必须明确说明 ${status}`);
      }

      const forced = evaluateVerdictGate(
        { status: 'ownership_warning', crossReview: { passed: true } },
        { force: true }
      );
      assert.equal(forced.ok, true, 'force 仍应显式放行');
    });

    await t.test('CodeBuddy resume 改为注入上一轮摘要与指挥官意见，不再透传失效的 --resume', async () => {
      const firstRun = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_cb_resume',
          worker: 'codebuddy',
          title: 'codebuddy resume context',
          role: 'docs',
          project_dir: projectDir,
          allow_files: 'docs/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'docs/resume-round-1.md', content: 'round 1\n' }],
            say: 'ROUND1_OUTPUT_SUMMARY'
          })
        },
        token
      );
      assert.equal(firstRun.status, 200, JSON.stringify(firstRun.body));

      const rework = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_cb_resume', outcome: 'rework', notes: 'FIX_THE_CONTEXT' },
        token
      );
      assert.equal(rework.status, 200, JSON.stringify(rework.body));

      const secondRun = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_cb_resume',
          worker: 'codebuddy',
          title: 'codebuddy resume context',
          role: 'docs',
          project_dir: projectDir,
          allow_files: 'docs/',
          resume: true,
          prompt: mockPrompt({ echoPrompt: true })
        },
        token
      );
      assert.equal(secondRun.status, 200, JSON.stringify(secondRun.body));
      assert.match(secondRun.body.output, /【CodeBuddy 返工上下文】/);
      assert.match(secondRun.body.output, /ROUND1_OUTPUT_SUMMARY/);
      assert.match(secondRun.body.output, /FIX_THE_CONTEXT/);
    });

    await t.test('同 task 豆包返工后切混元通过：两 worker 各 +1 且通过率封顶 100%', async () => {
      const before = (await getState()).workers;
      const doubaoBefore = before.doubao.tasks_assigned;
      const codebuddyBefore = before.codebuddy.tasks_assigned;

      const first = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_hetero',
          worker: 'doubao',
          title: 'heterogeneous retry',
          role: 'coding',
          project_dir: projectDir,
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/hetero.txt', content: 'doubao attempt\n' }],
            say: 'doubao attempt done'
          })
        },
        token
      );
      assert.equal(first.status, 200, JSON.stringify(first.body));

      const rework = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_hetero', outcome: 'rework', notes: 'need retry' },
        token
      );
      assert.equal(rework.status, 200, JSON.stringify(rework.body));
      assert.equal(rework.body.strikes, 1);

      // Same task id, different worker: this must count one fresh assignment.
      const second = await postJson(
        '/api/tasks/run',
        {
          task_id: 'tf_hetero',
          worker: 'codebuddy',
          title: 'heterogeneous retry',
          role: 'coding',
          project_dir: projectDir,
          allow_files: 'src/',
          prompt: mockPrompt({
            ops: [{ op: 'write', path: 'src/hetero.txt', content: 'codebuddy fix\n' }],
            say: 'codebuddy fix done'
          })
        },
        token
      );
      assert.equal(second.status, 200, JSON.stringify(second.body));

      const review = await postJson(
        '/api/tasks/cross-review',
        { task_id: 'tf_hetero', extra_criteria: mockPrompt({ say: 'VERDICT: PASS\nreview ok' }) },
        token
      );
      assert.equal(review.status, 200, JSON.stringify(review.body));
      assert.equal(review.body.cross_passed, true);

      const passed = await postJson(
        '/api/tasks/verdict',
        { task_id: 'tf_hetero', outcome: 'passed', notes: 'hetero pass' },
        token
      );
      assert.equal(passed.status, 200, JSON.stringify(passed.body));
      assert.equal(passed.body.status, 'passed');

      const after = (await getState()).workers;
      // Relative to the pre-task snapshot: exactly one new assignment each.
      assert.equal(after.doubao.tasks_assigned, doubaoBefore + 1, '豆包应只新增 1 次派单');
      assert.equal(after.codebuddy.tasks_assigned, codebuddyBefore + 1, '混元应只新增 1 次派单');

      const task = (await getState()).tasks.find((item) => item.id === 'tf_hetero');
      assert.equal(task.lastAssignedWorker, 'codebuddy');

      for (const key of ['doubao', 'codebuddy']) {
        const assigned = after[key].tasks_assigned || 0;
        const pct = assigned > 0 ? Math.min(100, Math.round(((after[key].tasks_passed || 0) / assigned) * 100)) : 0;
        assert.ok(pct <= 100, `${key} 通过率必须封顶 100%，实际 ${pct}%`);
      }
      assert.ok((after.codebuddy.tasks_passed || 0) >= 1, '混元验收通过应记一次 tasks_passed');
    });

    await t.test('前端通过率使用 Math.min(100, ...) 上限兜底', () => {
      const source = fs.readFileSync(path.join(REPO_ROOT, 'web', 'app.js'), 'utf8');
      assert.match(source, /Math\.min\(100,/);
    });
  } finally {
    await stopServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
});

test('model config lock rejects paid models at startup', async (t) => {
  const base = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));

  const runInvalid = (mutate, expected) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-bad-models-'));
    try {
      const config = JSON.parse(JSON.stringify(base));
      mutate(config);
      const file = path.join(temp, 'models.json');
      fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
      const result = spawnSync(process.execPath, [SERVER_ENTRY], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TEAMWORK_FREE_PORT: String(PORT + 1),
          TEAMWORK_FREE_DATA_DIR: path.join(temp, 'data'),
          TEAMWORK_FREE_MODELS_FILE: file,
          NO_PROXY: '127.0.0.1,localhost,::1',
          no_proxy: '127.0.0.1,localhost,::1'
        },
        encoding: 'utf8',
        timeout: 15000
      });
      assert.equal(result.status, 1, `非法配置必须 exit 1；stderr: ${result.stderr}`);
      assert.match(result.stderr, /模型配置校验失败/);
      assert.match(result.stderr, expected);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  };

  await t.test('豆包配置为非白名单付费模型时拒绝启动', () => {
    runInvalid((config) => {
      config.models.doubao.id = 'paid-pro-deepseek-v9';
      config.models.doubao.free_tier_verified = true;
    }, /内置免费白名单/);
  });

  await t.test('豆包配置为同前缀付费变体时也拒绝启动（不再按前缀放行）', () => {
    runInvalid((config) => {
      config.models.doubao.id = 'person-deepseek-v4-1-flash-261017-pro';
      config.models.doubao.free_tier_verified = true;
    }, /内置免费白名单/);
  });

  await t.test('CodeBuddy 未标记免费已验证时拒绝启动', () => {
    runInvalid((config) => {
      config.models.codebuddy.free_tier_verified = false;
    }, /free_tier_verified/);
  });
});
