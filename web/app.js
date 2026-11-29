import { buildEmptyFeed, buildFileChips, buildTaskFeedRow } from './render.mjs';

(() => {
  const CIRCUMFERENCE = 2 * Math.PI * 46; // ~289.03

  const el = (id) => document.getElementById(id);

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function svgNode(tag) {
    return document.createElementNS(SVG_NS, tag);
  }

  function setAttrs(node, attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value));
    }
    return node;
  }

  function fmtNum(n) {
    const v = Number(n || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
    return String(v);
  }

  function fmtSec(ms) {
    return `${(Number(ms || 0) / 1000).toFixed(1)}s`;
  }

  function roleLabel(role) {
    const map = {
      coding: '🛠️ 核心编码 / 单测',
      docs: '📝 项目文档编写',
      explore: '🔭 只读代码探路',
      cross_review: '🔍 免费交叉初审',
      codex_rescue: '🛡️ Codex 两振攻坚'
    };
    return map[role] || role || '执行任务';
  }

  function statusBadgeInfo(status) {
    if (status === 'running') return { cls: 'running', text: '● 执行中' };
    if (status === 'cross_review') return { cls: 'review', text: '🔍 交叉初审中' };
    if (status === 'rescuing') return { cls: 'running', text: '🛡️ 攻坚救援中' };
    return { cls: 'idle', text: '待命中' };
  }

  function taskStatusPill(t) {
    const map = {
      passed: { cls: 'st-passed', text: t.crossReview?.passed ? '互审✓ · 终审通过' : '终审通过' },
      escalated_passed: { cls: 'st-warn', text: 'Codex兜底通过' },
      running: { cls: 'st-running', text: '编码中' },
      cross_reviewing: { cls: 'st-xrev', text: '交叉初审中' },
      cross_passed: { cls: 'st-xrev', text: '互审通过·待终审' },
      cross_flagged: { cls: 'st-warn', text: '互审发现问题' },
      awaiting_review: { cls: 'st-running', text: '待初审/终审' },
      rework_needed: { cls: 'st-warn', text: `返工 (${t.strikes}/2)` },
      needs_codex_rescue: { cls: 'st-warn', text: '两振·待Codex' },
      codex_rescuing: { cls: 'st-warn', text: 'Codex救援中' },
      ownership_warning: { cls: 'st-warn', text: '文件越界告警' },
      merge_conflict: { cls: 'st-warn', text: '合并冲突' },
      error: { cls: 'st-warn', text: '执行异常' }
    };
    return map[t.status] || { cls: 'st-running', text: t.status };
  }

  function appendTermNode(worker, kind, text) {
    const container = el(`term-${worker}`);
    if (!container || !text) return;
    const placeholder = container.querySelector('.term-placeholder');
    if (placeholder) placeholder.remove();

    const last = container.lastElementChild;
    const cls = `t-${kind || 'out'}`;
    if (last && last.classList.contains(cls) && (kind === 'out' || kind === 'think')) {
      last.textContent += text;
    } else {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      container.appendChild(span);
    }

    // Keep DOM node count bounded
    while (container.childNodes.length > 260) {
      container.removeChild(container.firstChild);
    }
    container.scrollTop = container.scrollHeight;
  }

  function renderTerminalBuffer(worker, buffer = []) {
    const container = el(`term-${worker}`);
    if (!container) return;
    container.replaceChildren();
    if (!buffer.length) {
      const ph = document.createElement('div');
      ph.className = 'term-placeholder';
      ph.textContent =
        worker === 'doubao'
          ? '$ doubao 就绪 · 等待指挥官派发任务…'
          : worker === 'codebuddy'
          ? '$ codebuddy --model hy4flash-free 就绪 · 等待指挥官派发任务…'
          : '$ codex exec 待命中 · 尚未触发两振升级';
      container.appendChild(ph);
      return;
    }
    for (const item of buffer) {
      appendTermNode(worker, item.kind, item.text);
    }
  }

  function renderSparkline(svgId, samples = [], color) {
    const svg = el(svgId);
    if (!svg) return;
    const vals = samples.length ? samples : [0];
    const width = 260;
    const height = 38;
    const pad = 5;
    const maxV = Math.max(...vals, 20);
    const stroke = /^#[0-9a-f]{3,8}$/i.test(String(color || '')) ? String(color) : '#38bdf8';

    if (vals.length === 1) {
      const y = height - pad - (vals[0] / maxV) * (height - pad * 2);
      svg.replaceChildren(
        setAttrs(svgNode('line'), {
          x1: 0,
          y1: y.toFixed(2),
          x2: width,
          y2: y.toFixed(2),
          stroke,
          'stroke-width': 2,
          'stroke-dasharray': '4 4',
          opacity: '0.65'
        })
      );
      return;
    }

    const pts = vals.map((v, idx) => {
      const x = (idx / (vals.length - 1)) * width;
      const y = height - pad - (v / maxV) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });

    const gradId = `grad-${svgId}`;
    const defs = svgNode('defs');
    const gradient = setAttrs(svgNode('linearGradient'), { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' });
    gradient.appendChild(setAttrs(svgNode('stop'), { offset: '0%', 'stop-color': stroke, 'stop-opacity': '0.36' }));
    gradient.appendChild(setAttrs(svgNode('stop'), { offset: '100%', 'stop-color': stroke, 'stop-opacity': '0.0' }));
    defs.appendChild(gradient);

    const areaPts = `0,${height} ${pts.join(' ')} ${width},${height}`;
    const polygon = setAttrs(svgNode('polygon'), { points: areaPts, fill: `url(#${gradId})` });
    const polyline = setAttrs(svgNode('polyline'), {
      points: pts.join(' '),
      fill: 'none',
      stroke,
      'stroke-width': '2.2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    });

    svg.replaceChildren(defs, polygon, polyline);
  }

  function updateWorkerBrief(worker, liveInfo, lastTaskForWorker) {
    const card = el(`card-${worker}`);
    const statusBadge = el(`status-${worker}`);
    const info = statusBadgeInfo(liveInfo?.status || 'idle');
    if (statusBadge) {
      statusBadge.className = `worker-status-badge ${info.cls}`;
      statusBadge.textContent = info.text;
    }
    if (card) {
      card.classList.toggle('busy', (liveInfo?.status || 'idle') !== 'idle');
    }

    const active = liveInfo?.activeTask;
    const roleTag = el(`role-tag-${worker}`);
    const titleEl = el(`task-title-${worker}`);
    const descEl = el(`task-desc-${worker}`);
    const filesEl = el(`files-${worker}`);

    if (active) {
      roleTag.textContent = `${roleLabel(active.role)} · 第 ${active.attemptNo || 1} 轮`;
      titleEl.textContent = active.title;
      descEl.textContent = active.brief || active.title;
      filesEl.replaceChildren(...buildFileChips(document, active.allowFiles || [], { locked: true }));
      el(`live-time-${worker}`).textContent = fmtSec(liveInfo.elapsedMs);
      el(`live-tps-${worker}`).textContent = Number(liveInfo.liveTps || 0).toFixed(1);
      el(`live-tok-${worker}`).textContent = fmtNum(liveInfo.liveTokens || 0);
    } else if (lastTaskForWorker) {
      const lastAttempt = [...(lastTaskForWorker.attempts || [])].reverse().find((a) => a.worker === worker);
      roleTag.textContent = `最近完成 · ${roleLabel(lastTaskForWorker.role)}`;
      titleEl.textContent = lastTaskForWorker.title;
      descEl.textContent = lastTaskForWorker.brief || '已完成上一轮执行，当前空闲待命';
      const touched = lastAttempt?.touchedFiles || lastTaskForWorker.allowFiles || [];
      filesEl.replaceChildren(...buildFileChips(document, touched));
      if (lastAttempt) {
        el(`live-time-${worker}`).textContent = fmtSec(lastAttempt.durationMs);
        el(`live-tps-${worker}`).textContent = Number(lastAttempt.tps || 0).toFixed(1);
        el(`live-tok-${worker}`).textContent = fmtNum(lastAttempt.completionTokens || 0);
      }
    }
  }

  function renderSnapshot(snap) {
    if (!snap) return;

    // Top bar project
    if (snap.activeProject) {
      el('projectNameText').textContent = snap.activeProject.name;
      el('projectDirText').textContent = snap.activeProject.dir;
    }

    // Codex status pill & drawer
    const codexRuns = snap.workers?.codex?.runs || 0;
    const codexBusy = snap.live?.codex?.status && snap.live.codex.status !== 'idle';
    const codexBtn = el('codexToggleBtn');
    codexBtn.classList.toggle('active', codexBusy || codexRuns > 0);
    el('codexStatusText').textContent = codexBusy
      ? '🚨 Codex 正在攻坚救援！'
      : `Codex 两振兜底 · ${codexRuns > 0 ? `已介入 ${codexRuns} 次` : '待命 (0)'}`;

    if (codexBusy) {
      el('codexDrawer').classList.remove('hidden');
      el('codexBriefText').textContent = snap.live.codex.activeTask?.title || '正在处理两振升级模块';
    }

    // Dual worker briefs
    const tasks = snap.tasks || [];
    for (const w of ['doubao', 'codebuddy']) {
      const lastTask = tasks.find((t) => t.primaryWorker === w || (t.attempts || []).some((a) => a.worker === w));
      updateWorkerBrief(w, snap.live?.[w], lastTask);
    }

    // Donut gauges
    for (const w of ['doubao', 'codebuddy']) {
      const ws = snap.workers?.[w] || {};
      const assigned = ws.tasks_assigned || 0;
      const passed = ws.tasks_passed || 0;
      const pct = assigned > 0 ? Math.min(100, Math.round((passed / assigned) * 100)) : 0;
      const dash = assigned > 0 ? (pct / 100) * CIRCUMFERENCE : 0;
      el(`donut-${w}`).setAttribute('stroke-dasharray', `${dash.toFixed(1)} ${CIRCUMFERENCE.toFixed(1)}`);
      el(`rate-${w}`).textContent = assigned > 0 ? `${pct}%` : '—';
      el(`pass-${w}`).textContent = `${passed}/${assigned}`;
      el(`first-${w}`).textContent = ws.first_pass_count || 0;
      el(`xrev-${w}`).textContent = ws.cross_reviews_done || 0;
    }

    // Speed & Duration charts
    const dStats = snap.workers?.doubao || {};
    const cStats = snap.workers?.codebuddy || {};
    const maxTps = Math.max(dStats.avg_tps || 0, cStats.avg_tps || 0, 60);

    el('avg-tps-doubao').textContent = Number(dStats.avg_tps || 0).toFixed(1);
    el('tot-time-doubao').textContent = fmtSec(dStats.total_duration_ms || 0);
    el('tps-bar-doubao').style.width = `${Math.max(4, Math.min(100, ((dStats.avg_tps || 0) / maxTps) * 100))}%`;
    renderSparkline('spark-doubao', dStats.tps_samples || [], '#38bdf8');

    el('avg-tps-codebuddy').textContent = Number(cStats.avg_tps || 0).toFixed(1);
    el('tot-time-codebuddy').textContent = fmtSec(cStats.total_duration_ms || 0);
    el('tps-bar-codebuddy').style.width = `${Math.max(4, Math.min(100, ((cStats.avg_tps || 0) / maxTps) * 100))}%`;
    renderSparkline('spark-codebuddy', cStats.tps_samples || [], '#34d399');

    // Token breakdown
    const dTok = dStats.total_tokens || 0;
    const cTok = cStats.total_tokens || 0;
    const grandTok = dTok + cTok;
    el('grandTotalTokens').textContent = fmtNum(grandTok);
    el('tot-tok-doubao').textContent = fmtNum(dTok);
    el('io-tok-doubao').textContent = `(入${fmtNum(dStats.prompt_tokens)}/出${fmtNum(dStats.completion_tokens)})`;
    el('tot-tok-codebuddy').textContent = fmtNum(cTok);
    el('io-tok-codebuddy').textContent = `(入${fmtNum(cStats.prompt_tokens)}/出${fmtNum(cStats.completion_tokens)})`;

    if (grandTok > 0) {
      const dPct = Math.max(8, Math.min(92, Math.round((dTok / grandTok) * 100)));
      el('tok-seg-doubao').style.width = `${dPct}%`;
      el('tok-seg-codebuddy').style.width = `${100 - dPct}%`;
    } else {
      el('tok-seg-doubao').style.width = '50%';
      el('tok-seg-codebuddy').style.width = '50%';
    }

    // Mini milestone task feed
    const feed = el('taskFeed');
    if (!tasks.length) {
      feed.replaceChildren(buildEmptyFeed(document, '暂无历史里程碑任务 · 启动首个项目后在此展示'));
    } else {
      const rows = tasks.slice(0, 6).map((t) => {
        const lastAttempt = t.attempts?.[t.attempts.length - 1];
        const wKey = lastAttempt?.worker || t.primaryWorker;
        const wLabel = wKey === 'doubao' ? 'DeepSeek' : wKey === 'codebuddy' ? '混元4' : 'Codex';
        const pill = taskStatusPill(t);
        const tok = (t.attempts || []).reduce((s, a) => s + (a.promptTokens || 0) + (a.completionTokens || 0), 0);
        const dur = (t.attempts || []).reduce((s, a) => s + (a.durationMs || 0), 0);
        return buildTaskFeedRow(document, {
          brief: t.brief || '',
          workerKey: wKey,
          workerLabel: wLabel,
          title: t.title || '',
          metaText: `${fmtSec(dur)} · ${fmtNum(tok)} tok`,
          statusCls: pill.cls,
          statusText: pill.text
        });
      });
      feed.replaceChildren(...rows);
    }
  }

  // Bind buttons — the dashboard is read-only: "清屏" only clears the local view.
  // It never calls a write endpoint and never holds the data/secret write token.
  document.querySelectorAll('[data-clear]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const worker = btn.getAttribute('data-clear');
      renderTerminalBuffer(worker, []);
    });
  });

  el('codexToggleBtn').addEventListener('click', () => {
    el('codexDrawer').classList.toggle('hidden');
  });
  el('codexCloseBtn').addEventListener('click', () => {
    el('codexDrawer').classList.add('hidden');
  });

  // Connect SSE stream
  let initializedBuffers = false;
  function connectSse() {
    const es = new EventSource('/api/events');
    const badge = el('sseBadge');
    const sseText = el('sseText');

    es.addEventListener('open', () => {
      badge.classList.add('online');
      sseText.textContent = '实时流在线';
    });

    es.addEventListener('snapshot', (e) => {
      const snap = JSON.parse(e.data);
      if (!initializedBuffers) {
        for (const w of ['doubao', 'codebuddy', 'codex']) {
          renderTerminalBuffer(w, snap.live?.[w]?.buffer || []);
        }
        initializedBuffers = true;
      }
      renderSnapshot(snap);
    });

    es.addEventListener('state_changed', (e) => {
      const snap = JSON.parse(e.data);
      for (const w of ['doubao', 'codebuddy', 'codex']) {
        if ((snap.live?.[w]?.buffer || []).length === 0) {
          renderTerminalBuffer(w, []);
        }
      }
      renderSnapshot(snap);
    });

    es.addEventListener('term', (e) => {
      const { worker, kind, text } = JSON.parse(e.data);
      appendTermNode(worker, kind, text);
    });

    es.addEventListener('worker_tick', (e) => {
      const tick = JSON.parse(e.data);
      const w = tick.worker;
      if (w === 'doubao' || w === 'codebuddy') {
        el(`live-time-${w}`).textContent = fmtSec(tick.elapsedMs);
        el(`live-tps-${w}`).textContent = Number(tick.liveTps || 0).toFixed(1);
        el(`live-tok-${w}`).textContent = fmtNum(tick.liveTokens || 0);
      }
    });

    es.onerror = () => {
      badge.classList.remove('online');
      sseText.textContent = '重连中…';
    };
  }

  connectSse();
})();
