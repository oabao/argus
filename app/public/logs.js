// logs.js —— 后台运行日志页（v2.15.28）
//
// 独立页面：不加载主应用的 app.js（那边一进来就会拉评审上下文，日志页不需要）。
// 数据源只有三个 owner 专属接口：
//   GET  /api/logs/meta        开关状态、保留天数、文件列表
//   GET  /api/logs/tail?since= 增量拉取（用 seq 游标，不重复不丢）
//   POST /api/logs/config      页面内的开关 / 保留天数（开完立即能看）
// 轮询而不是 SSE：零依赖、断线自愈简单，1.5s 间隔对本地日志足够。
'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  let cursor = 0;
  let paused = false;
  let timer = null;
  let meta = null;
  const MAX_ROWS = 800;          // DOM 上限：太多行会卡，超出丢最旧
  const POLL_MS = 1500;

  function fmtTime(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return iso || '';
    const p = (n) => (n < 10 ? '0' + n : n);
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }
  function fmtSize(n) {
    if (!n) return '0B';
    if (n < 1024) return n + 'B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'K';
    return (n / 1024 / 1024).toFixed(1) + 'M';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // 一行摘要：API 记「方法 路径 → 状态 耗时」，模型/agent 记「模型 长度 耗时」
  function summary(e) {
    if (e.kind === 'api') {
      return (e.method || '') + ' ' + (e.path || '') + ' → ' + (e.status == null ? '?' : e.status) +
        (e.ms != null ? ' · ' + e.ms + 'ms' : '') + (e.actor ? ' · ' + e.actor : '');
    }
    if (e.kind === 'model') {
      const head = (e.ok === false ? '失败 ' : '') + (e.model || 'model') + ' @' + (e.host || '');
      return head + (e.promptChars != null ? ' · prompt ' + e.promptChars + ' 字' : '') +
        (e.resChars != null ? ' → ' + e.resChars + ' 字' : '') + (e.ms != null ? ' · ' + e.ms + 'ms' : '') +
        (e.err ? ' · ' + e.err : '');
    }
    if (e.kind === 'agent') {
      const head = (e.ok === false ? '失败 ' : '') + (e.agent || 'agent') + (e.callKind ? ' · ' + e.callKind : '');
      return head + (e.resChars != null ? ' → ' + e.resChars + ' 字' : '') + (e.steps ? ' · ' + e.steps + ' 步' : '') +
        (e.ms != null ? ' · ' + e.ms + 'ms' : '') + (e.err ? ' · ' + e.err : '');
    }
    return (e.path || e.message || e.err || JSON.stringify(e).slice(0, 120));
  }

  function addRow(e) {
    const tb = $('rows');
    const tr = document.createElement('tr');
    tr.className = 'lv-' + (e.level || 'info');
    tr.innerHTML = '<td class="ts">' + esc(fmtTime(e.ts)) + '</td>' +
      '<td class="kind k-' + esc(e.kind || 'job') + '">' + esc(e.kind || '') + '</td>' +
      '<td class="sum">' + esc(summary(e)) + '</td>';
    tr.addEventListener('click', () => {
      const next = tr.nextElementSibling;
      if (next && next.classList.contains('detail')) { next.remove(); return; }
      const d = document.createElement('tr');
      d.className = 'detail';
      d.innerHTML = '<td colspan="3"><pre>' + esc(JSON.stringify(e, null, 2)) + '</pre></td>';
      tr.after(d);
    });
    tb.appendChild(tr);
    while (tb.children.length > MAX_ROWS) tb.removeChild(tb.firstElementChild);
    $('empty').style.display = 'none';
  }

  function renderMeta(m) {
    meta = m;
    $('stateChip').textContent = m.enabled ? '记录中' : '未开启';
    $('stateChip').className = 'chip ' + (m.enabled ? 'on' : 'off');
    $('retChip').textContent = '保留 ' + m.retentionDays + ' 天';
    const files = (m.files || []).map(f => f.name + '（' + fmtSize(f.size) + '）').join('、') || '暂无文件';
    $('meta').innerHTML = '日志目录：<code>' + esc(m.dir) + '</code> · 单条上限 ' + m.fieldMax + ' 字符 · 文件：' + esc(files);
    const n = $('notice');
    if (!m.enabled) {
      n.style.display = '';
      n.innerHTML = '<b>后台日志当前是关闭的。</b>开始记录后，模型调用、本地 agent 调用与全部 API 请求/响应都会写到这里；' +
        '日志只保留最近 ' + m.retentionDays + ' 天（可在主页面「设置 → 后台运行日志」调整）。<br>' +
        '<button id="btnEnable" class="primary" style="margin-top:8px">开始记录</button>';
      const b = $('btnEnable');
      if (b) b.addEventListener('click', () => setConfig({ enabled: true }));
    } else {
      n.style.display = 'none';
    }
  }

  async function apiGet(path) {
    const r = await fetch(path, { headers: { 'Accept': 'application/json' } });
    if (r.status === 401) throw new Error('未登录：请先在主页面登录，再打开这个页面');
    if (r.status === 403) throw new Error('仅所有者可查看后台日志（当前账号权限不足）');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  async function loadMeta() {
    try { renderMeta(await apiGet('/api/logs/meta')); }
    catch (e) {
      $('notice').style.display = '';
      $('notice').innerHTML = '<b>加载失败：</b>' + esc(e.message);
      $('stateChip').textContent = '不可用';
      $('stateChip').className = 'chip off';
    }
  }

  async function poll() {
    if (paused) return;
    const q = new URLSearchParams();
    q.set('since', String(cursor));
    q.set('limit', '300');
    if ($('fKind').value) q.set('kind', $('fKind').value);
    if ($('fLevel').value) q.set('level', $('fLevel').value);
    if ($('fQ').value.trim()) q.set('q', $('fQ').value.trim());
    try {
      const d = await apiGet('/api/logs/tail?' + q.toString());
      if (Array.isArray(d.entries) && d.entries.length) {
        // 首次加载：把已有日志一次性铺开（最多 300 条），之后只追加增量
        for (const e of d.entries) addRow(e);
      }
      cursor = Math.max(cursor, Number(d.seq) || 0);
      if (meta && (meta.enabled !== d.enabled || meta.retentionDays !== d.retentionDays)) loadMeta();
    } catch (e) {
      $('notice').style.display = '';
      $('notice').innerHTML = '<b>读取日志失败：</b>' + esc(e.message) + '（页面会继续重试）';
    }
  }

  async function setConfig(patch) {
    try {
      const r = await fetch('/api/logs/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      renderMeta(d.meta || {});
    } catch (e) {
      $('notice').style.display = '';
      $('notice').innerHTML = '<b>设置失败：</b>' + esc(e.message);
    }
  }

  function resetCursorAndReload() {
    cursor = 0;
    $('rows').innerHTML = '';
    poll();
  }

  $('btnPause').addEventListener('click', () => {
    paused = !paused;
    $('btnPause').textContent = paused ? '继续' : '暂停';
    $('btnPause').classList.toggle('primary', paused);
  });
  $('btnClear').addEventListener('click', () => {
    $('rows').innerHTML = '';
    $('empty').style.display = '';
  });
  $('btnDownload').addEventListener('click', () => {
    const day = meta && meta.files && meta.files.length ? meta.files[meta.files.length - 1].day : '';
    location.href = '/api/logs/download' + (day ? '?day=' + encodeURIComponent(day) : '');
  });
  $('fKind').addEventListener('change', resetCursorAndReload);
  $('fLevel').addEventListener('change', resetCursorAndReload);
  let qTimer = 0;
  $('fQ').addEventListener('input', () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(resetCursorAndReload, 350);
  });
  // 页面不可见时停止轮询（别让一个忘关的标签页一直读盘）
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearInterval(timer); timer = null; }
    else if (!timer) { timer = setInterval(poll, POLL_MS); poll(); }
  });

  (async () => {
    await loadMeta();
    await poll();
    timer = setInterval(poll, POLL_MS);
  })();
})();
