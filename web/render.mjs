/**
 * Teamwork Free · dashboard DOM builders (browser ESM, zero dependency).
 *
 * Shared by `web/app.js` and `tests/security.test.mjs`. Every value coming from
 * the server (task titles, briefs, file names, status text …) is written with
 * `textContent` or `setAttribute` — never concatenated into an HTML string —
 * so a payload such as `<img src=x onerror=alert(1)>` can only ever be shown
 * as literal text. No `innerHTML` is used in the dashboard.
 */

const WORKER_KEYS = new Set(['doubao', 'codebuddy', 'codex']);
const CLASS_TOKEN_RE = /^[a-z0-9_-]+$/i;

function safeWorkerKey(workerKey) {
  return WORKER_KEYS.has(workerKey) ? workerKey : 'unknown';
}

function safeClassToken(value, fallback = '') {
  const token = String(value ?? '');
  return CLASS_TOKEN_RE.test(token) ? token : fallback;
}

export function buildFileChip(doc, label, { locked = false } = {}) {
  const chip = doc.createElement('span');
  chip.className = 'file-chip';
  chip.textContent = `${locked ? '🔒 ' : ''}${String(label ?? '')}`;
  return chip;
}

export function buildFileChips(doc, files, { locked = false, limit = 5 } = {}) {
  const list = Array.isArray(files) ? files : [];
  return list.slice(0, limit).map((file) => buildFileChip(doc, file, { locked }));
}

/**
 * One row of the milestone feed.
 * view: { brief, workerKey, workerLabel, title, metaText, statusCls, statusText }
 */
export function buildTaskFeedRow(doc, view = {}) {
  const row = doc.createElement('div');
  row.className = 'feed-row';
  row.setAttribute('title', String(view.brief ?? ''));

  const left = doc.createElement('div');
  left.className = 'feed-left';

  const workerTag = doc.createElement('span');
  workerTag.className = `feed-worker-tag tag-${safeWorkerKey(view.workerKey)}`;
  workerTag.textContent = String(view.workerLabel ?? '');

  const title = doc.createElement('span');
  title.className = 'feed-title';
  title.textContent = String(view.title ?? '');

  left.appendChild(workerTag);
  left.appendChild(title);

  const right = doc.createElement('div');
  right.className = 'feed-right';

  const meta = doc.createElement('span');
  meta.textContent = String(view.metaText ?? '');

  const pill = doc.createElement('span');
  pill.className = `state-pill ${safeClassToken(view.statusCls, 'st-running')}`;
  pill.textContent = String(view.statusText ?? '');

  right.appendChild(meta);
  right.appendChild(pill);

  row.appendChild(left);
  row.appendChild(right);
  return row;
}

export function buildEmptyFeed(doc, text) {
  const box = doc.createElement('div');
  box.className = 'empty-feed';
  box.textContent = String(text ?? '');
  return box;
}
