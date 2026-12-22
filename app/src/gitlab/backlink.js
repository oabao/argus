// gitlab/backlink.js —— GitLab ↔ 智鉴 Argus 的「回链」（深链）纯逻辑
//
// 需求（用户原话）：「在 gitlab 上可以通过连接点开到这个平台吗」
//   —— webhook 跑完评审后，GitLab 侧要有一个能点进来的入口，点进去直接是这个 MR 的评审，
//      不用回来手输仓库 / 分支 / MR 号。
//
// 三个设计决定（都不是随手选的）：
//
// ① **链接基址必须用户显式配置**（`gitlab.publicBaseUrl`），绝不自动猜。
//    服务端只能看到 127.0.0.1 / 容器内网卡地址，猜出来的链接在别人浏览器里必然打不开
//    —— 那种「贴了个点不动的链接」比不贴更糟。没配就明说「暂无回链」。
//
// ② **深链只用 key**（`#/review/<key>`），不塞 projectId/iid/base/target。
//    key 是 MR 产物的唯一标识（storeKey 的前 16 位），一份产物就一个 key；
//    而 base/target 在历史数据里有方向相反的写法，靠它们反推会算到另一份产物上。
//
// ③ **评论只留一条**（先 post「已开始」，跑完 edit 成结论）。
//    一个 MR 改 5 次就 5 条评论，会把讨论区刷成流水账；编辑同一条既保留了时间线，
//    又让人只看得到「最新一次」的结论。
//
// 本模块零 IO（不读 config、不调 GitLab），config 由调用方传入，
// 因此 /api/gitlab/badge-template 与 webhook 分支用的是同一套拼装逻辑，不会两处不一致。
'use strict';

const KEY_RE = /^[0-9a-f]{16}$/;
// 徽章默认名（界面上展示、文档里引用同一个字符串，避免两处漂移）
const BADGE_NAME = '智鉴 Argus 评审';

/** 归一基址：去尾斜杠、去空白；非 http(s) 视为未配置（避免拼出 javascript: 之类）。 */
function normalizeBase(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s.replace(/\/+$/, '');
}

/** 平台首页（GitLab 项目徽章要指这里；带 mr 参数时前端会自动定位）。 */
function homeUrl(base) {
  const b = normalizeBase(base);
  return b ? b + '/' : '';
}

/** 某份 MR 评审的深链。key 不合法时返回 ''（宁可没有链接，也不给一个点开 404 的）。 */
function reviewUrl(base, key, opts) {
  const b = normalizeBase(base);
  const k = String(key || '');
  if (!b || !KEY_RE.test(k)) return '';
  const jobs = (opts && opts.jobId) ? String(opts.jobId) : '';
  const tail = jobs && /^[A-Za-z0-9_-]{1,64}$/.test(jobs) ? '?jobs=' + jobs : '';
  return `${b}/#/review/${k}${tail}`;
}

/**
 * 评论正文（Markdown）。
 * @param {object} o  { kind:'started'|'done'|'failed', base, key, jobId, mr:{iid}, findings?:{total,bySeverity,open}, reason?:string }
 * @returns {string}
 */
// 状态图标：一眼能看出「跑完了没」，不必读文字
// v2.27（任务状态管理规范 3.4）：canceled / abandoned 必须与 failed 分开。
// 抢占时旧任务会被取消/放弃 —— 那是**正常调度**，把它显示成「未能完成」等于把
// 「我们按规范换了目标版本」说成了故障（用户会去查一个不存在的错误）。
const ICON = { partial: '⚠️', done: '✅', running: '🟡', queued: '⏳', failed: '⚠️', skipped: '⏭️', canceled: '⏹️', abandoned: '↩️' };

/**
 * 把队列里的任务记录压成评论用的一行（v2.20.8）。
 * 用户诉求：「gitlab 上能不能有个进度说明，比如说进行中或者已完成这些」
 * @returns {{state:string, step?:string, doing?:string, label?:string}|null}
 */
function taskView(job) {
  if (!job) return null;
  const st = String(job.status || '');
  const prog = Array.isArray(job.progress) ? job.progress : [];
  // 取「最近一条 (i/n) 步骤行」，这样进度数字是当前值而不是最早那条
  const stepLine = [...prog].reverse().find((l) => /^\(\d+\/\d+\)/.test(String(l).trim())) || '';
  const m = /^\((\d+)\/(\d+)\)\s*(.*)$/.exec(String(stepLine).trim());
  const state = (job.abandoned || st === 'abandoned') ? 'abandoned'
    : st === 'running' ? 'running'
      : st === 'done' ? (job.error ? 'failed' : job.partial?.failed ? 'partial' : 'done')
        : st === 'failed' ? 'failed'
          : st === 'canceled' ? 'canceled'
            : 'queued';
  return {
    state,
    label: job.label || '',
    step: m ? `${m[1]}/${m[2]}` : '',
    doing: m ? String(m[3]).replace(/…+$/, '').trim() : ''
  };
}

/** 一行进度文案（给评论正文用）。 */
function progressText(t) {
  if (!t || !t.state) return '';
  if (t.state === 'partial') return '部分完成，有失败项';
  if (t.state === 'done') return '已完成';
  if (t.state === 'canceled') return '已取消（当前版本未完成）';
  if (t.state === 'abandoned') return '已被新一轮取代';
  if (t.state === 'failed') return '未能完成';
  if (t.state === 'queued') return '排队中';
  return t.step ? `进行中（第 ${t.step} 个文件${t.doing ? '：' + t.doing : ''}）` : '进行中…';
}

/**
 * 评论正文（Markdown）。
 *
 * v2.20.8（用户诉求）：「gitlab 上能不能有个进度说明，比如说进行中或者已完成这些，
 *   然后深链到平台可以看到进度，就像手动点过生成 AI 说明和运行 AI 检查那样」
 *
 * @param {object} o
 *   kind      'started' | 'progress' | 'done' | 'failed'
 *   base      publicBaseUrl（拼深链）
 *   key       评审 key
 *   jobId     可选，深链里带 ?jobs=<id> 便于定位那次任务
 *   mr        { iid }
 *   findings  { total, bySeverity:{blocker,major,minor,info}, open }
 *   progress  { explain?: TaskView, findings?: TaskView }
 *   reason    失败原因
 * @returns {string}
 */
// v2.27（任务状态管理规范 3.4）：状态 → 评论标题。
// 为什么标题要由状态决定：用户先看标题。把 completed_with_skips 写成「完成」、
// 或把 canceled 写成「完成」，等于用一句假话替掉了本来能自证的状态（铁律 13）。
const STATE_TITLE = {
  completed: ['**【智鉴 Argus】AI 评审完成** ✅', ''],
  completed_with_skips: ['**【智鉴 Argus】AI 评审完成（部分文件按规则未处理）** ✅', ''],
  completed_no_changes: ['**【智鉴 Argus】本次没有可评审的代码改动** ✅', ''],
  running: ['**【智鉴 Argus】AI 评审进行中** 🟡', ''],
  queued: ['**【智鉴 Argus】AI 评审排队中** ⏳', ''],
  preempting: ['**【智鉴 Argus】检测到新提交，正在切换到最新版本** 🟡', ''],
  partially_failed: ['**【智鉴 Argus】AI 评审部分完成** ⚠️', ''],
  canceled: ['**【智鉴 Argus】AI 评审已取消** ⏹️', ''],
  abandoned: ['**【智鉴 Argus】上一轮未能正常退出，已由新一轮取代** ⚠️', ''],
  blocked: ['**【智鉴 Argus】AI 评审无法完成** ⚠️', '']
};

function noteBody(o) {
  const x = o || {};
  const link = reviewUrl(x.base, x.key, { jobId: x.jobId });
  // 「没配」和「配了但拼不出来」是两回事，提示必须分开 —— 否则用户照着提示去填了 publicBaseUrl，
  // 评论里还是同一句「未配置」，会以为功能坏了（最常见的原因是填了 `127.0.0.1:8799` 少了 http://）。
  const rawBase = String(x.base == null ? '' : x.base).trim();
  let where;
  if (link) where = `[在智鉴 Argus 中查看本次评审](${link})`;
  else if (rawBase) where = `（\`gitlab.publicBaseUrl\` 填的是 \`${rawBase.slice(0, 60)}\`，不是 http:// 或 https:// 开头的地址，暂时拼不出链接）`;
  else where = '（未配置 `gitlab.publicBaseUrl`，暂无回链 —— 填好后新触发的评审会自动带上链接）';

  const sev = (x.findings && x.findings.bySeverity) || {};
  const line = x.findings
    ? `共 ${x.findings.total} 条发现：阻塞 ${sev.blocker || 0} · 严重 ${sev.major || 0} · 一般 ${sev.minor || 0} · 提示 ${sev.info || 0}` +
      `（待处理 ${x.findings.open || 0}）`
    : '';

  // ---- 进度块：说明 / 检查 各一行 ----
  // 为什么分两行而不合成一句：两个任务独立跑，合成会出现「说明完成但检查还在第 1 个文件」
  // 这种自相矛盾的描述；分开写用户能直接看出哪一半还没好。
  const pg = x.progress || {};
  const rows = [];
  for (const pair of [['explain', 'AI 说明'], ['findings', 'AI 检查']]) {
    const t = pg[pair[0]];
    if (!t || !t.state) continue;
    rows.push(`- ${ICON[t.state] || '•'} **${pair[1]}**：${progressText(t)}`);
  }
  const progressBlock = rows.join('\n');

  // ---- v2.27（任务状态管理规范 3.3/3.4）：状态优先 ----
  // 调用方给了 state 就用状态说话：标题与结论都来自状态机（core/taskstate.js），
  // 不再由调用方各自拼一句话 —— 否则「已完成」这条会被三处各写一遍再漂移。
  if (x.state) {
    const t = STATE_TITLE[String(x.state)] || ['**【智鉴 Argus】状态未知** ⚠️', ''];
    const lines = [t[0], ''];
    if (x.conclusion) lines.push(`> ${String(x.conclusion).slice(0, 300)}`);
    if (x.findings && x.findings.total) {
      lines.push('> ' + line);
      lines.push('> AI 发现仅辅助判断，采纳 / 驳回由评审人决定。');
    }
    if (progressBlock) lines.push('', progressBlock);
    if (x.detail) lines.push('', `> ${String(x.detail).slice(0, 300)}`);
    lines.push('', where);
    return lines.join('\n');
  }

  if (x.kind === 'failed') {
    return [
      '**【智鉴 Argus】AI 评审未能完成** ⚠️',
      '',
      `> ${String(x.reason || '未知原因').slice(0, 300)}`,
      ...(progressBlock ? ['', progressBlock] : []),
      '',
      where
    ].join('\n');
  }
  if (x.kind === 'started') {
    return [
      '**【智鉴 Argus】已开始 AI 评审** 🟡',
      '',
      `> MR !${(x.mr && x.mr.iid) || ''} 已入队，完成后本评论会更新为结论。`,
      ...(progressBlock ? ['', progressBlock] : []),
      '',
      where
    ].join('\n');
  }
  if (x.kind === 'progress') {
    return [
      '**【智鉴 Argus】AI 评审进行中** 🟡',
      '',
      progressBlock || '> 正在处理…',
      '',
      where
    ].join('\n');
  }
  // done
  const states = Object.values(pg).map(t => t?.state);
  const failed = states.includes('failed') || states.includes('partial');
  const incomplete = failed ? (states.includes('done') || states.includes('partial') ? 'partially_failed' : 'blocked')
    : states.includes('abandoned') ? 'abandoned' : states.includes('canceled') ? 'canceled' : '';
  const anyRunning = states.includes('running') || states.includes('queued');
  const title = incomplete ? STATE_TITLE[incomplete][0] : anyRunning
    ? '**【智鉴 Argus】AI 评审部分完成** 🟡'
    : '**【智鉴 Argus】AI 评审完成** ✅';
  return [
    title,
    '',
    `> ${line || '本次没有产出发现。'}`,
    '> AI 发现仅辅助判断，采纳 / 驳回由评审人决定。',
    ...(progressBlock ? ['', progressBlock] : []),
    '',
    where
  ].join('\n');
}

/**
 * GitLab 项目徽章的配置说明（用户要自己在 GitLab 管理员界面点一次，平台不能代劳）。
 * 返回结构化字段，前端直接渲染成「复制粘贴」清单，避免用户去猜该填哪个框。
 */
function badgeTemplate(base) {
  const b = normalizeBase(base);
  const home = homeUrl(b);
  const ok = !!home;
  return {
    configured: ok,
    homeUrl: home,
    // GitLab 徽章 URL 支持 %{project_path} / %{default_branch} 等占位符；
    // MR 列表页用 -/merge_requests 即可，点进去是项目在这个平台上的入口。
    badgeUrl: ok ? `${home}?repo=%{project_path}` : '',
    badgeImageUrl: ok ? `${home}favicon.ico` : '',
    // 复制到 GitLab「设置 → 徽章 → 添加徽章」的各字段（顺序即界面顺序）
    fields: [
      { label: '名称', value: BADGE_NAME },
      { label: '链接', value: ok ? `${home}?repo=%{project_path}` : '' },
      { label: '徽章图片 URL', value: ok ? `${home}favicon.ico` : '' }
    ],
    hint: ok
      ? '在 GitLab 项目「设置 → 徽章」里添加一次即可（需 Maintainer 以上角色）；之后项目首页和 MR 页面都能点进来。'
      : '还没配置回链基址：在 config.yaml 的 gitlab.publicBaseUrl 填一个同事浏览器能打开的地址（如 http://192.168.1.10:8799）后重启。'
  };
}

/**
 * webhook 事件是否该触发评审。
 * 默认只认 open / reopen —— update 太吵：改描述、加标签、改 MR 目标分支都会发 update，
 * 每次都跑一遍评审既费钱又没新增信息（真正改了代码会有新的 lastCommit，幂等键也随之变化）。
 */
// v2.20.3：默认把 update 也放进来 —— 「推代码」发的正是 update。
// 真正的门槛移到「diff 指纹有没有变」：改描述/加标签指纹不变 → 不跑（零成本）；
// 推了新改动 → 指纹变 → 只补新出现的那几处。
// 这一条是用户实测纠正的：之前默认 [open, reopen]，推了新文件平台完全不动。
const DEFAULT_ON_ACTIONS = Object.freeze(['open', 'update', 'reopen']);
function shouldTrigger(action, onActions) {
  const a = String(action || '');
  const list = Array.isArray(onActions) && onActions.length ? onActions : DEFAULT_ON_ACTIONS;
  return list.map(s => String(s).trim()).includes(a);
}

/**
 * 配置里的「开关」读成真布尔。
 * 为什么需要：项目自带的极简 YAML 解析把 `explain: true` 读成字符串 'true'（曾经把
 * `autoReview.onActions` 整条读成 "[open, reopen]" 字面量），如果这里用 `=== false` 判断，
 * 用户写 `explain: false` 会被当成「没说 → 默认开」——反向配置静默失效。
 */
function onOff(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  return dflt;
}

module.exports = { noteBody, taskView, progressText, normalizeBase, homeUrl, reviewUrl, noteBody, badgeTemplate, shouldTrigger, onOff, DEFAULT_ON_ACTIONS, KEY_RE, BADGE_NAME };
