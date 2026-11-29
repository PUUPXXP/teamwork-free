import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-adapter-errors-'));
const BIN_DIR = path.join(ROOT, 'bin');
fs.mkdirSync(BIN_DIR, { recursive: true });

const MOCK_SOURCE = `#!/usr/bin/env node
'use strict';
const path = require('node:path');
const name = path.basename(process.argv[1] || '');
if (name === 'doubao') {
  console.log(JSON.stringify({
    type: 'result',
    is_error: true,
    error: { code: 'invalid_arguments' },
    errors: ['所选权限模式不可用。'],
    result: { content: '' },
    session_id: 'mock-doubao'
  }));
} else {
  console.log(JSON.stringify({
    type: 'error',
    error: 'No conversation found with session ID: mock-session',
    session_id: 'mock-codebuddy'
  }));
}
process.exit(0);
`;

for (const name of ['doubao', 'codebuddy']) {
  const file = path.join(BIN_DIR, name);
  fs.writeFileSync(file, MOCK_SOURCE, 'utf8');
  fs.chmodSync(file, 0o755);
}

const previousBinDir = process.env.TEAMWORK_CLI_BIN_DIR;
process.env.TEAMWORK_CLI_BIN_DIR = BIN_DIR;

const { createDoubaoAdapter } = await import('../scripts/adapters/doubao.mjs');
const { createCodebuddyAdapter } = await import('../scripts/adapters/codebuddy.mjs');

test('adapter error events are fatal even when the CLI exits 0', async (t) => {
  try {
    await t.test('豆包 result.is_error 必须 reject，不能当作成功返回', async () => {
      const run = createDoubaoAdapter({ model: { id: 'person-deepseek-v4-1-flash-261017' } });
      await assert.rejects(
        run({
          projectDir: ROOT,
          prompt: 'mock prompt',
          effort: 'high',
          timeoutMs: 5000
        }),
        /invalid_arguments/
      );
    });

    await t.test('CodeBuddy type:error 必须 reject，不能返回 ok + 空 output', async () => {
      const run = createCodebuddyAdapter({ model: { id: 'hy4flash-free' } });
      await assert.rejects(
        run({
          projectDir: ROOT,
          prompt: 'mock prompt',
          readOnly: true,
          timeoutMs: 5000
        }),
        /No conversation found/
      );
    });
  } finally {
    if (previousBinDir === undefined) delete process.env.TEAMWORK_CLI_BIN_DIR;
    else process.env.TEAMWORK_CLI_BIN_DIR = previousBinDir;
    fs.rmSync(ROOT, { recursive: true, force: true });
  }
});
