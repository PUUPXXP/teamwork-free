/**
 * Teamwork Free · security core (zero third-party dependency, Node.js >= 18 ESM).
 *
 * Provides the primitives used by the local orchestrator and its CLI wrapper:
 *  - read/write split token auth: a 24-byte hex write token persisted at data/secret (0o600);
 *  - strict CORS / same-origin policy for the read-only web dashboard;
 *  - Host allow-list (DNS-rebinding defence for a loopback-only service);
 *  - filesystem boundary checks for `init-project --dir` (`fs.realpathSync` based,
 *    so symlinked parents cannot escape the allow-list).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SECRET_BYTES = 24;
export const SECRET_FILE_MODE = 0o600;
export const DATA_DIR_MODE = 0o700;
export const TOKEN_HEADER = 'x-tf-token';

const TOKEN_RE = /^[a-f0-9]{32,}$/i;

/** Roots that must never be used as a project sandbox, even via TEAMWORK_ALLOWED_ROOTS. */
const DANGEROUS_PATHS = new Set([
  '/',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/var',
  '/private',
  '/private/etc',
  '/private/var',
  '/private/tmp',
  '/tmp',
  '/opt',
  '/root',
  '/home',
  '/Users',
  '/Volumes',
  '/System',
  '/Library',
  '/Applications',
  '/cores'
]);

/** Credential / key material directories inside the home dir. */
const SENSITIVE_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.password-store'];

/* ------------------------------------------------------------------ tokens */

export function generateToken(bytes = SECRET_BYTES) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function isWellFormedToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value.trim());
}

/** Read the persisted write token; returns null when missing or malformed. */
export function readSecret(secretPath) {
  try {
    const raw = fs.readFileSync(secretPath, 'utf8').trim();
    return isWellFormedToken(raw) ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Ensure data/secret exists with a random 24-byte hex token and 0o600 permissions.
 * The write is atomic (temp file in the same directory + rename) so a crashed
 * boot can never leave a half-written secret behind.
 */
export function ensureSecret(secretPath, { bytes = SECRET_BYTES, mode = SECRET_FILE_MODE } = {}) {
  const dir = path.dirname(secretPath);
  fs.mkdirSync(dir, { recursive: true, mode: DATA_DIR_MODE });
  try {
    fs.chmodSync(dir, DATA_DIR_MODE);
  } catch {
    // Best effort: only the token file permission is a hard requirement.
  }

  const existing = readSecret(secretPath);
  if (existing) {
    try {
      fs.chmodSync(secretPath, mode);
    } catch {
      // ignore
    }
    return { token: existing, created: false, path: secretPath };
  }

  const token = generateToken(bytes);
  const tmp = `${secretPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode });
  fs.renameSync(tmp, secretPath);
  try {
    fs.chmodSync(secretPath, mode);
  } catch {
    // ignore
  }
  return { token, created: true, path: secretPath };
}

/**
 * Constant-time-ish verifier. Both values are SHA-256 hashed before the
 * comparison so token length never leaks through `timingSafeEqual`.
 */
export function createTokenVerifier(expectedToken) {
  const expected = String(expectedToken || '').trim().toLowerCase();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  const expectedLength = expected.length;

  return function verify(provided) {
    const raw = Array.isArray(provided) ? provided[0] : provided;
    if (!expectedLength || typeof raw !== 'string') return false;
    const got = raw.trim().toLowerCase();
    if (!got) return false;
    const gotDigest = crypto.createHash('sha256').update(got).digest();
    const sameDigest = crypto.timingSafeEqual(gotDigest, expectedDigest);
    return sameDigest && got.length === expectedLength;
  };
}

/* ------------------------------------------------------------------- CORS */

export function normalizeOrigin(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

export function createCorsPolicy({ port, originHost = '127.0.0.1', extraOrigins = [] } = {}) {
  const allowedOrigins = new Set();
  const add = (origin) => {
    const normalized = normalizeOrigin(origin);
    if (normalized) allowedOrigins.add(normalized);
  };
  add(`http://${originHost}:${port}`);
  for (const extra of extraOrigins) add(extra);

  return {
    allowedOrigins,
    isAllowed(origin) {
      const normalized = normalizeOrigin(origin);
      return Boolean(normalized) && allowedOrigins.has(normalized);
    },
    /**
     * Emit CORS response headers. `Access-Control-Allow-Origin` is only ever
     * written for an allow-listed Origin — never `*`.
     */
    apply(req, res) {
      const origin = normalizeOrigin(req.headers?.origin);
      res.setHeader('Vary', 'Origin');
      if (origin && allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        return origin;
      }
      return '';
    }
  };
}

/* -------------------------------------------------------------------- Host */

/** Loopback-only Host allow-list: blocks DNS-rebinding style requests. */
export function createHostPolicy({ port, host = '127.0.0.1' } = {}) {
  const allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  return {
    allowedHosts,
    isAllowed(hostHeader) {
      const value = String(hostHeader || '').trim().toLowerCase();
      if (!value) return true; // HTTP/1.0 clients without Host cannot be rebound browsers
      return allowedHosts.has(value);
    }
  };
}

/* --------------------------------------------------------------- access gates */

/**
 * Read access: no token required, but a browser request must be same-origin.
 * Non-browser clients (CLI / curl) send neither Origin nor Sec-Fetch-Site and
 * are allowed; browsers always identify cross-origin requests.
 */
export function evaluateReadAccess({ origin, secFetchSite, policy }) {
  const originValue = normalizeOrigin(origin);
  if (originValue) {
    if (policy.isAllowed(originValue)) return { ok: true };
    return { ok: false, error: `跨源读取被拒绝：Origin 不在白名单 (${originValue})` };
  }
  const site = String(secFetchSite || '').trim().toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    return { ok: false, error: `跨站读取被拒绝：Sec-Fetch-Site=${site}` };
  }
  return { ok: true };
}

/**
 * Write access: cross-origin browsers are rejected outright, and a valid
 * `x-tf-token` is mandatory for every write/execute API.
 */
export function evaluateWriteAccess({ origin, token, policy, verifyToken }) {
  const originValue = normalizeOrigin(origin);
  if (originValue && !policy.isAllowed(originValue)) {
    return { ok: false, error: `跨源写请求被拒绝：Origin 不在白名单 (${originValue})` };
  }
  if (typeof verifyToken !== 'function' || !verifyToken(token)) {
    return { ok: false, error: `写操作鉴权失败：缺少或错误的 ${TOKEN_HEADER} 令牌` };
  }
  return { ok: true };
}

/* ------------------------------------------------------- filesystem boundary */

function expandHome(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function isInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function closestExisting(target) {
  const tail = [];
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  return { probe, tail };
}

/**
 * Resolve a path that may not exist yet.
 * For a missing leaf the *existing* parent chain is resolved with
 * `fs.realpathSync`, so a symlinked parent cannot be used to escape a root.
 */
export function resolveRealTarget(rawTarget) {
  const resolved = path.resolve(expandHome(String(rawTarget)));
  const { probe, tail } = closestExisting(resolved);
  let probeReal;
  try {
    probeReal = fs.realpathSync(probe);
  } catch (err) {
    throw new Error(`无法解析真实路径 (${probe}): ${err.message}`);
  }
  let stat;
  try {
    stat = fs.statSync(probeReal);
  } catch (err) {
    throw new Error(`无法读取路径状态 (${probeReal}): ${err.message}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`最近存在的父路径不是目录: ${probeReal}`);
  }
  const realPath = tail.length ? path.join(probeReal, ...tail) : probeReal;
  return { resolved, realPath, existingParent: probeReal, createdSegments: tail };
}

function realpathOrNull(target) {
  try {
    return fs.realpathSync(path.resolve(expandHome(String(target))));
  } catch {
    return null;
  }
}

function isDangerousPath(realPath, resolvedPath, homeReal) {
  for (const candidate of [resolvedPath, realPath]) {
    const normalized = path.resolve(candidate);
    if (DANGEROUS_PATHS.has(normalized)) {
      return `禁止使用高危系统路径作为项目目录: ${normalized}`;
    }
  }
  if (homeReal) {
    if (realPath === homeReal || resolvedPath === homeReal) {
      return '禁止将用户主目录本身作为项目目录';
    }
    for (const dirName of SENSITIVE_HOME_DIRS) {
      const sensitive = path.join(homeReal, dirName);
      if (isInsideOrEqual(sensitive, realPath) || isInsideOrEqual(sensitive, resolvedPath)) {
        return `禁止在敏感凭据目录内创建项目: ${sensitive}`;
      }
    }
  }
  return '';
}

/**
 * Validate TEAMWORK_ALLOWED_ROOTS (colon separated) entries.
 * Only existing directories deeper than a top-level system folder are accepted.
 */
export function resolveAllowedRoots(rawValue, { homeDir = os.homedir() } = {}) {
  const accepted = [];
  const rejected = [];
  const entries = String(rawValue || '')
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const homeReal = realpathOrNull(homeDir);
  for (const entry of entries) {
    const real = realpathOrNull(entry);
    if (!real) {
      rejected.push({ entry, reason: '目录不存在或无法解析' });
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(real);
    } catch {
      rejected.push({ entry, reason: '无法读取目录状态' });
      continue;
    }
    if (!stat.isDirectory()) {
      rejected.push({ entry, reason: '不是目录' });
      continue;
    }
    const depth = real.split(path.sep).filter(Boolean).length;
    if (depth < 2) {
      rejected.push({ entry, reason: '根目录层级过高（禁止放行顶层系统目录）' });
      continue;
    }
    if (homeReal && real === homeReal) {
      rejected.push({ entry, reason: '禁止放行用户主目录本身' });
      continue;
    }
    if (DANGEROUS_PATHS.has(real)) {
      rejected.push({ entry, reason: '高危系统路径' });
      continue;
    }
    if (!accepted.includes(real)) accepted.push(real);
  }
  return { accepted, rejected };
}

/**
 * Validate a `custom_dir` / project sandbox request.
 * The resolved real path must live strictly inside PROJECTS_ROOT or one of the
 * explicitly allow-listed roots, and must not be a dangerous system location.
 */
export function evaluateProjectDir(rawTarget, { projectsRoot, extraRoots = [], homeDir = os.homedir() } = {}) {
  const raw = String(rawTarget ?? '').trim();
  if (!raw) return { ok: false, error: '目录路径为空' };
  if (raw.includes('\0')) return { ok: false, error: '目录路径包含非法字符' };

  const projectsReal = realpathOrNull(projectsRoot);
  if (!projectsReal) {
    return { ok: false, error: `PROJECTS_ROOT 不存在或不可解析: ${projectsRoot}` };
  }

  let resolved;
  let realPath;
  try {
    ({ resolved, realPath } = resolveRealTarget(raw));
  } catch (err) {
    return { ok: false, error: err.message };
  }

  let stat = null;
  try {
    stat = fs.statSync(realPath);
  } catch {
    stat = null; // leaf does not exist yet: creation is allowed inside a root
  }
  if (stat && !stat.isDirectory()) {
    return { ok: false, error: `目标路径已存在但不是目录: ${realPath}` };
  }

  const homeReal = realpathOrNull(homeDir);
  const dangerous = isDangerousPath(realPath, resolved, homeReal);
  if (dangerous) return { ok: false, error: dangerous };

  const roots = [projectsReal];
  for (const extra of extraRoots || []) {
    const real = realpathOrNull(extra);
    if (real && !roots.includes(real)) roots.push(real);
  }

  const matchedRoot = roots.find((root) => realPath !== root && isInsideOrEqual(root, realPath));
  if (!matchedRoot) {
    return {
      ok: false,
      error: `目录越界：${realPath} 不在允许的项目根目录内 (${roots.join(' , ')})。如需放行已有本地仓库父目录，请设置 TEAMWORK_ALLOWED_ROOTS。`
    };
  }

  return { ok: true, dir: realPath, root: matchedRoot, resolved };
}
