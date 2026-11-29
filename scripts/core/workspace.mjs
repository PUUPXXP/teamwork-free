/**
 * Teamwork Free · git worktree workspace isolation (zero third-party dependency).
 *
 * Every worker run gets its own worktree + throwaway branch based on the main
 * workspace HEAD, so two CLI workers can truly run in parallel without touching
 * each other's files. Changes are audited from the task's base commit (staged
 * snapshot diff), so both uncommitted edits and worker self-commits are seen;
 * they are committed inside the worktree and only merged back (`--no-ff`) under
 * a per-project in-memory mutex when the audit is clean. Read-only reviews are
 * never merged and the worktree is destroyed.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_IDENTITY = {
  name: 'Teamwork Free',
  email: 'teamwork-free@localhost'
};

const WORKTREES_DIR = '.worktrees';
const WORKTREES_IGNORE = '.worktrees/';

export class GitError extends Error {
  constructor(message, { args = [], stderr = '', code = null } = {}) {
    super(message);
    this.name = 'GitError';
    this.args = args;
    this.stderr = stderr;
    this.code = code;
  }
}

function execGit(args, { cwd, allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024
    });
  } catch (err) {
    if (allowFailure) return null;
    const stderr = String(err.stderr || '').trim();
    throw new GitError(`git ${args.join(' ')} 失败${stderr ? `: ${stderr}` : ''}`, {
      args,
      stderr,
      code: err.status ?? null
    });
  }
}

function git(args, options) {
  const out = execGit(args, options);
  return out === null ? null : out.trim();
}

function hasHead(cwd) {
  return Boolean(git(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, allowFailure: true }));
}

function revParse(cwd, ref = 'HEAD', { allowFailure = false } = {}) {
  return git(['rev-parse', ref], { cwd, allowFailure });
}

/** Fall back to a bot identity only for the fields the environment is missing. */
function identityFlags(cwd) {
  const flags = [];
  const required = [
    ['user.name', DEFAULT_IDENTITY.name],
    ['user.email', DEFAULT_IDENTITY.email]
  ];
  for (const [key, fallback] of required) {
    const configured = git(['config', '--get', key], { cwd, allowFailure: true });
    if (!configured) flags.push('-c', `${key}=${fallback}`);
  }
  return flags;
}

function sanitizeSegment(value, maxLength = 48) {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (cleaned || 'task').slice(0, maxLength);
}

/** Append `.worktrees/` to the project's .gitignore once; returns true if changed. */
export function ensureWorktreesIgnored(projectDir) {
  const file = path.join(projectDir, '.gitignore');
  let content = '';
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    content = '';
  }
  const already = content
    .split(/\r?\n/)
    .some((line) => line.trim() === WORKTREES_IGNORE || line.trim() === WORKTREES_DIR);
  if (already) return false;
  const separator = content && !content.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(file, `${content}${separator}${WORKTREES_IGNORE}\n`, 'utf8');
  return true;
}

function isIgnoredPath(projectDir, relativePath) {
  const result = execGit(['check-ignore', '-q', relativePath], { cwd: projectDir, allowFailure: true });
  return result !== null;
}

/**
 * Guarantee the project is a git repository with a valid HEAD.
 *
 * - Fresh repo (no HEAD): stage everything once so the baseline contains the
 *   project scaffolding; `--allow-empty` keeps an empty directory usable.
 * - Existing repo: only commit the Teamwork scaffolding (`.teamwork/`,
 *   `.gitignore`) via pathspec, skipping paths the project already ignores
 *   (e.g. a repo that intentionally gitignores `.teamwork/`) and never
 *   swallowing the user's staged work.
 */
export function ensureRepoBaseline(projectDir, { message = 'tf: baseline' } = {}) {
  fs.mkdirSync(projectDir, { recursive: true });
  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    git(['init', '-q'], { cwd: projectDir });
  }

  // Clean stale worktree metadata left behind by an abnormal crash. This is
  // best-effort: a repository with no registered worktrees simply no-ops.
  execGit(['worktree', 'prune'], { cwd: projectDir, allowFailure: true });

  ensureWorktreesIgnored(projectDir);

  if (!hasHead(projectDir)) {
    git(['add', '-A'], { cwd: projectDir });
    git([...identityFlags(projectDir), 'commit', '--allow-empty', '-m', message], { cwd: projectDir });
    return { created: true, empty: false, commit: revParse(projectDir, 'HEAD') };
  }

  const candidates = ['.teamwork', '.gitignore'].filter((entry) => fs.existsSync(path.join(projectDir, entry)));
  const scaffolding = candidates.filter((entry) => !isIgnoredPath(projectDir, entry));
  if (scaffolding.length === 0) {
    return { created: false, commit: revParse(projectDir, 'HEAD') };
  }

  git(['add', '--', ...scaffolding], { cwd: projectDir });
  const staged = git(['diff', '--cached', '--name-only', '--', ...scaffolding], { cwd: projectDir });
  if (!staged) {
    return { created: false, commit: revParse(projectDir, 'HEAD') };
  }

  git([...identityFlags(projectDir), 'commit', '-m', message, '--', ...scaffolding], { cwd: projectDir });
  return { created: true, commit: revParse(projectDir, 'HEAD') };
}

/** Throw when the project cannot host isolated worktrees yet. */
export function assertProjectReady(projectDir) {
  const repoDir = fs.realpathSync(projectDir);
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    throw new GitError('项目不是 git 仓库，请先执行 init-project');
  }
  if (!hasHead(repoDir)) {
    throw new GitError('项目缺少有效 HEAD（请先执行 init-project 生成基线提交）');
  }
  const ignored = execGit(['check-ignore', '-q', path.join(WORKTREES_DIR, '.tf-probe')], {
    cwd: repoDir,
    allowFailure: true
  });
  if (ignored === null) {
    throw new GitError(`${WORKTREES_DIR}/ 未被 .gitignore 忽略，请重新执行 init-project`);
  }
  return repoDir;
}

/**
 * Create `<project>/.worktrees/<taskId>-<worker>-<timestamp>` on a throwaway
 * branch `tf/<taskId>-<worker>-<timestamp>` based on the current HEAD.
 */
export function createTaskWorktree({ projectDir, taskId, worker, baseRef = 'HEAD' }) {
  const repoDir = assertProjectReady(projectDir);
  const baseCommit = revParse(repoDir, baseRef);
  const taskSlug = sanitizeSegment(taskId, 40);
  const workerSlug = sanitizeSegment(worker, 16);
  const stamp = Date.now();

  let relPath = '';
  let branch = '';
  for (let attempt = 1; attempt <= 50; attempt++) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    relPath = path.join(WORKTREES_DIR, `${taskSlug}-${workerSlug}-${stamp}${suffix}`);
    branch = `tf/${taskSlug}-${workerSlug}-${stamp}${suffix}`;
    const branchTaken = Boolean(git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: repoDir,
      allowFailure: true
    }));
    if (!branchTaken && !fs.existsSync(path.join(repoDir, relPath))) break;
    if (attempt === 50) throw new GitError(`无法为任务 ${taskId} 分配唯一 worktree 路径`);
  }

  fs.mkdirSync(path.join(repoDir, WORKTREES_DIR), { recursive: true });
  git(['worktree', 'add', '-b', branch, relPath, baseCommit], { cwd: repoDir });

  return {
    repoDir,
    path: path.join(repoDir, relPath),
    relPath,
    branch,
    baseCommit,
    createdAt: new Date().toISOString()
  };
}

/**
 * Parse `git status --porcelain -uall -z`.
 * Rename/copy records carry the new path first and the original path in the
 * following NUL-separated chunk, so both paths end up in the audit.
 */
export function parsePorcelainZ(raw) {
  const tokens = String(raw || '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (!line) continue;
    const status = line.slice(0, 2);
    const changedPath = line.slice(3);
    if (status.includes('R') || status.includes('C')) {
      const oldPath = tokens[i + 1] || '';
      i++;
      entries.push({ status, path: changedPath, oldPath, kind: 'rename' });
    } else {
      entries.push({ status, path: changedPath, oldPath: null, kind: 'change' });
    }
  }
  return entries;
}

/**
 * Parse `git diff --cached --name-status -z` records.
 * Format: `<status>\0<path>\0` or `<R|C><score>\0<old>\0<new>\0`.
 */
export function parseNameStatusZ(raw) {
  const tokens = String(raw || '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = tokens[i++] || '';
      const newPath = tokens[i++] || '';
      entries.push({ status, path: newPath, oldPath, kind: 'rename' });
    } else {
      const changedPath = tokens[i++] || '';
      entries.push({ status, path: changedPath, oldPath: null, kind: 'change' });
    }
  }
  return entries;
}

/**
 * Full worktree change audit from the task's base commit.
 *
 * `git add -A` first snapshots both untracked files and current index content;
 * then `git diff --cached --name-status -z <baseCommit>` compares that snapshot
 * against the base commit. This catches:
 * - uncommitted additions/modifications/deletions/renames, and
 * - changes the worker committed by itself inside the worktree.
 *
 * Callers must pass `workspace.baseCommit`; otherwise a self-commit would
 * disappear from `git status` and be silently dropped from the audit.
 */
export function inspectWorktreeChanges(worktreePath, { baseCommit = 'HEAD' } = {}) {
  git(['add', '-A'], { cwd: worktreePath });
  const raw = execGit(['diff', '--cached', '--name-status', '-z', baseCommit], {
    cwd: worktreePath
  }) || '';
  const entries = parseNameStatusZ(raw);
  const paths = [];
  for (const entry of entries) {
    if (entry.oldPath && !paths.includes(entry.oldPath)) paths.push(entry.oldPath);
    if (entry.path && !paths.includes(entry.path)) paths.push(entry.path);
  }
  return {
    entries,
    paths,
    clean: paths.length === 0,
    head: revParse(worktreePath, 'HEAD', { allowFailure: true }) || '',
    baseCommit
  };
}

/** Commit every change inside the worktree; no-op when nothing changed. */
export function commitWorktreeChanges(worktreePath, message) {
  git(['add', '-A'], { cwd: worktreePath });
  const staged = git(['diff', '--cached', '--name-only'], { cwd: worktreePath });
  if (!staged) {
    return { committed: false, commit: revParse(worktreePath, 'HEAD') };
  }
  git([...identityFlags(worktreePath), 'commit', '-m', message], { cwd: worktreePath });
  return { committed: true, commit: revParse(worktreePath, 'HEAD') };
}

/**
 * Merge a worktree branch into the main workspace with `--no-ff`.
 * On any failure the merge is aborted (main workspace restored) and the caller
 * is told it was a conflict so the task can be marked `merge_conflict`.
 */
export function mergeBranch({ projectDir, branch, message = `tf: merge ${branch}` }) {
  const before = revParse(projectDir, 'HEAD', { allowFailure: true });
  try {
    git([...identityFlags(projectDir), 'merge', '--no-ff', branch, '-m', message], { cwd: projectDir });
    return {
      ok: true,
      merged: true,
      conflict: false,
      before,
      commit: revParse(projectDir, 'HEAD'),
      error: ''
    };
  } catch (err) {
    execGit(['merge', '--abort'], { cwd: projectDir, allowFailure: true });
    return {
      ok: false,
      merged: false,
      conflict: true,
      before,
      commit: before,
      error: err.message,
      stderr: err.stderr || ''
    };
  }
}

/** Force-remove the worktree directory and its throwaway branch. */
export function disposeWorktree({ projectDir, worktreePath, branch }) {
  if (worktreePath) {
    execGit(['worktree', 'remove', '--force', worktreePath], { cwd: projectDir, allowFailure: true });
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  execGit(['worktree', 'prune'], { cwd: projectDir, allowFailure: true });
  if (branch) {
    execGit(['branch', '-D', branch], { cwd: projectDir, allowFailure: true });
    execGit(['worktree', 'prune'], { cwd: projectDir, allowFailure: true });
  }
}

/**
 * Compare an audit's touched paths against `--allow-files`.
 * - `unscoped` explicitly disables the lock.
 * - read-only workers may touch nothing.
 * - a write task without declared files treats every path as a violation.
 */
export function checkOwnershipViolations(touchedFiles, allowFiles = [], { readOnly = false, unscoped = false } = {}) {
  const files = Array.from(new Set(touchedFiles || []));
  if (unscoped) return [];
  if (readOnly) return files;
  const normalizedAllow = (Array.isArray(allowFiles) ? allowFiles : [])
    .map((file) => String(file).trim().replace(/^\.\//, '').replace(/\\/g, '/'))
    .filter(Boolean);
  if (normalizedAllow.includes('*')) return [];
  if (normalizedAllow.length === 0) return files;
  return files.filter((file) => {
    return !normalizedAllow.some((rule) => {
      if (rule.endsWith('/')) return file.startsWith(rule);
      if (rule.endsWith('*')) return file.startsWith(rule.slice(0, -1));
      return file === rule || file.startsWith(`${rule}/`);
    });
  });
}

/**
 * Per-project in-memory mutex: merges into the same main workspace are serialized,
 * while the CLI workers themselves keep running in parallel in their own worktrees.
 */
export function createProjectMutex() {
  const chains = new Map();
  return {
    async withLock(key, task) {
      const previous = chains.get(key) || Promise.resolve();
      const run = previous.then(task, task);
      const guard = run.then(
        () => {},
        () => {}
      );
      chains.set(key, guard);
      try {
        return await run;
      } finally {
        if (chains.get(key) === guard) chains.delete(key);
      }
    }
  };
}
