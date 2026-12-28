// app.js —— AI 代码评审平台 v2 前端逻辑（自 v1 代码走读站演进而来）
// v2 新增：AI 评审发现（Findings）面板与处置、一键评审报告、明暗双主题、风险徽章
// v2.5 新增：站点工作目录首次启动引导、来源互斥显隐、历史来源记录与 git 恢复先更新代码
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  // v2.6.30：真实滚动容器是 <main>（页脚布局改造后 body 定高 flex，只有 main 滚动）。
  // 滚动位置的读 / 写统一走 getScroller()，直接用 window.scrollY / window.scrollTo 会拿到恒为 0 的假位置
  function getScroller() {
    return document.querySelector('main') || document.scrollingElement || document.documentElement;
  }
  // 把「页面绝对坐标」换算用的滚动偏移也收敛到这里（划词小按钮的锚点换算）
  function scrollerXY() {
    const sc = getScroller();
    return { x: sc ? sc.scrollLeft : 0, y: sc ? sc.scrollTop : 0 };
  }
  const EXPAND_N = 20; // 每次展开的上下文行数

  const state = {
    repo: null, branches: [], base: null, target: null,
    key: null, files: [], store: null,
    storeError: null,          // v2.6.30：产物读取失败留痕（reviewMeta 显示「点击重试」），不再伪装成空数据
    mr: null,                    // 当前评审对象是 GitLab MR 时保存 {projectId, iid, title, webUrl…}
    authEnabled: false, user: null,
    userReady: false,          // v2.22.0：身份探测完成（无论登录与否）—— 只读访客判定必须先满足它
    needSetup: false,          // 用户表为空 → 引导「创建所有者账号」
    allowSignup: true,         // 是否开放自助注册（邀请制时为 false）
    members: [],               // 成员列表（评论 @ 提示用）：{id, username, displayName, role}
    // v2.18：评审组合（Review Preset）—— 生成/检查各自选一个组合并各自记忆
    //（允许「说明用轻组合、检查用严组合」，这是刻意保留的灵活性；工具条徽章必须同时展示两者）
    presets: [],                 // 可见组合 DTO 缓存（GET /api/presets 的 presets）
    // v2.23：多 GitLab 实例（面板数据只在内存里，不进 settingsCache / localStorage）
    glInstances: [],             // GET /api/gitlab/instances 的 instances
    glInstancesLoaded: false,    // 拉过一次（面板打开时 force 刷）
    glInstancesError: null,      // 拉取失败留痕 —— 面板顶部红条，绝不静默成空列表
    glInstanceEditing: '',       // 展开编辑中的实例 id（空 = 都折叠）
    glSecret: null,              // { id, value, until } —— **唯一**允许短暂持有明文的地方（30 秒后清）
    glLegacyAllowed: true,       // 老地址（不带 gl）现在还能不能用（多实例时为 false）
    glActiveInstanceId: '',      // 面板里「项目搜索 / 回链模板」针对哪个实例（多实例必须带 instanceId）
    presetsLoaded: false,        // 拉过一次（打开确认窗时先 await，避免空下拉闪一下）
    presetsError: null,          // 拉取失败留痕（不阻塞主流程，落空态兜底）
    genPresetId: '',             // 本次说明用哪个组合（id）
    fndPresetId: '',             // 本次检查用哪个组合（id）
    presetSeedDone: false,       // 本会话已尝试过自动种默认组合（配合 localStorage 持久标记）
    presetSeedId: '',            // 刚种出来的那个组合 id（列表里打「首次自动创建」标）
    presetSeedNote: '',          // 种完之后的一次性说明（中性灰字，不弹 toast）
    presetForm: null,            // 编辑视图的草稿 { id, name, scope, models[], agents[], viaAgent, arbitrator, canEdit }
    presetFormOrig: null,        // 打开编辑视图时的快照（dirty 判定用）
    presetFocusId: '',           // 从工具条徽章「修复」跳进来时要高亮的组合
    presetDelArmed: '',          // 行内二次删除态：待确认删除的组合 id（3 秒回退）
    presetNote: '',              // 中性行内提示（原组合已删除，已切到 X）
    presetOrigin: '',            // 管理页是从哪个入口打开的（explain/check），保存新组合后就选它
    presetDiscardArmed: false,   // 编辑视图 dirty 时「放弃修改」的二次确认标记
    fndHasFiles: null,           // 检查确认窗估算是否还有可检查的文件（null = 还没估出来）
    // v2.16.0：最近一次 AI 检查的失败账目（全部来自服务端 job.failureSummary / job.failedPaths）
    // fndFail  = 当前还要给用户看的失败摘要（null = 没有失败，或这一轮还没结果）
    // fndLast  = 最近一次**已结束**的检查结果 { failed, total }，发现面板的空态据此区分
    //            「没检查成功」与「检查过、确实没有问题」—— 前者不能说成后者。
    fndFail: null,
    fndLast: null,
    sevFilter: null,           // 严重度筛选（null = 全部）：点风险徽章/面板徽章切换
    findNav: null,             // 从评审发现跳转后的导航上下文 {ids:[hunkId], i}
    src: 'local',              // v2.4：仓库来源 local（本地目录）/ git（git 地址拉到工作目录）
    wsState: null,             // v2.4：工作目录探针结果 missing/file/empty/nonempty/repo
    prefs: null,                 // v2.19（T03b）：当前仓库的「本次偏好」（服务端 /api/project-defaults）
    reviewModelCount: 1,         // 参与并行评审的模型数（含主模型）
    reviewAgentCount: 0,         // v2.2：参与并行评审的本地 agent 数
    threads: {}, pinned: false, currentHunkId: null, currentFile: null,
    viewMode: localStorage.getItem('dw_view') || 'unified',
    src: localStorage.getItem('dw_src') || 'local',  // v2.4：仓库来源 'local' | 'git'（记住上次选择）
    wsState: null,          // v2.4：工作目录探针结果 missing|file|empty|nonempty|repo（null = 未探测）
    useKb: localStorage.getItem('dw_usekb') === '1',
    kbDocs: 0,
    // v2.15.0：git 知识库来源缓存（确认窗提示「会先同步到待评审分支」用，避免每次开窗都请求）
    kbSources: null,           // null = 还没拉过；[] = 拉过且确实没有来源
    kbSourcesRepo: null,       // 缓存对应的仓库（换仓库即视为失效）
    blobs: {},                 // path -> {baseLines, targetLines}
    blobLoading: new Set(),
    fileCache: new Map(),      // path -> 已加载的完整 hunks（懒加载）
    fileLoading: new Set(),    // 正在加载的文件 path
    loadErrors: new Set(),     // v2.7.0：懒加载失败的文件 path（占位块显示「加载失败，点击重试」）
    gapCount: new Map(),       // `${fi}:${gi}` -> 已展开行数
    openFolders: new Set(),
    filter: '',
    // v2.9.8：文件树是否显示「已排除目录」里的文件（👁 开关，默认隐藏）
    showExcluded: localStorage.getItem('crv_show_excluded') === '1',
    // v2.9.9：文件树「全部展开」状态（个人习惯，记住）
    openAll: localStorage.getItem('crv_open_all') === '1',
    estimate: null,
    estimateError: null,      // v2.6.30：预估读取失败留痕（genEstimate 显示「点击重试」），不再静默当成无预估
    stale: null,           // 当前 diff 与已生成说明的差异（变更提示 + 增量重建）
    switching: false,      // 重渲染中（抑制卡片自动隐藏）
    selecting: false,      // 正在拖选代码：期间不弹说明卡片
    activePath: null,      // 当前选中的文件，重渲染后恢复高亮
    treeFocusKey: null,    // v2.13.0：文件树键盘焦点所在行（'file:路径' / 'dir:前缀'），重渲染后恢复
    pendingScroll: null,   // 从文件树点进来、等待加载完成后对齐的文件
    site: null,            // v2.5：/api/site/config 的快照（dataDir / defaultCodeDir 等）
    // v2.20：工具检测结果 —— **只在内存，绝不落盘**。
    // key = 工具的稳定检测 id：'main-model' / 'm_xxxxxxxx' / 'main-agent' / 'a_xxxxxxxx'；
    //   还没保存的草案用本地 key（m_new_1 / a_new_1，见 probeKey()），添加后会自动带过去。
    // value 形如 { status:'ok'|'fail'|'running'|'idle', stage?:'config'|'network'|'http'|'parse',
    //              ms?: number, error?: string, at?: ISO 时间, note?: string, diag?: object }
    // 为什么不落盘：可用性随 VPN / 网关 / 本机 CLI 变化，过期的绿色勾比没有勾更危险。
    probe: {}
  };

  const SEV_ORDER = ['blocker', 'major', 'minor', 'info'];
  const SEV_RANK = { blocker: 0, major: 1, minor: 2, info: 3 };
  const SEV_LABEL = { blocker: '阻塞', major: '严重', minor: '一般', info: '提示' };
  // 复核后的「有效严重度」：详情顶部的「严重 → 一般」来自 verification.finalSeverity，
  // 但 finding.severity 刻意保留原值用于追溯。diff 徽章/清单筛选/行着色/统计必须用有效严重度，
  // 否则复核已降级的发现仍按原等级计数（用户报障：降级后严重问题数量不变）。
  // 口径与 src/core/contract.js 的 effectiveSeverity 一致：规则只降不升。
  function effectiveSev(f) {
    const orig = f && f.severity;
    const fin = f && f.verification && f.verification.finalSeverity;
    if (SEV_RANK[orig] === undefined || SEV_RANK[fin] === undefined) return orig;
    return SEV_RANK[fin] >= SEV_RANK[orig] ? fin : orig;
  }
  // 用于严重度标签的悬停说明：被复核降级时仍能看到原判等级（可追溯）。
  function sevOrigTip(f) {
    const eff = effectiveSev(f);
    return eff !== f.severity
      ? ' title="复核后等级（原判：' + esc(SEV_LABEL[f.severity] || f.severity) + '）"'
      : '';
  }
  const CAT_LABEL = { bug: '缺陷', security: '安全', performance: '性能', concurrency: '并发', style: '风格', design: '设计', 'test-missing': '缺测试' };
  // v2.7.0：状态词统一 —— 原来的「待处理」「草稿」「AI 草稿」是同一件事的三种叫法，统一成「待处置（草稿）」
  const ST_LABEL = { draft: '待处置（草稿）', adopted: '已采纳', dismissed: '已驳回' };
  // v2.26（增量重生成 §1.4）：这条检查结论是怎么来的 —— 四种状态必须分开说，
  // 否则「复用了上次的结论」会被读成「本轮检查过，没问题」。
  const FSTATE_LABEL = {
    fresh: '本次重新检查',
    'reused-unchanged': '内容未变复用',
    'reused-no-dependency': '未发现依赖变化暂复用',
    degraded: '已降级为模型直连',
    failed: '检查失败',
    pending: '尚未重新验证'
  };
  const FSTATE_TIP = {
    fresh: '这处在本轮任务里真的重新检查过',
    'reused-unchanged': '这处改动内容没有变，沿用了上一轮的检查结论',
    'reused-no-dependency': '这处改动内容没有变，引用扫描也没发现依赖变化，暂时沿用上一轮结论',
    degraded: '这处只有模型返回有效结论，所选 Agent 未完成检查',
    failed: '本次检查没有返回有效结论，保留的旧发现尚未通过重新验证',
    pending: '这处可能受本次提交影响，还没重新检查完 —— 旧的结论不算数'
  };

  // 全部发现（拍平），按严重度排序；附带 _hid/_li 便于处置时定位原条目
  // opts.includeSuppressed：连被自动复核过滤掉的一起取（详情面板与「已过滤」区要用它定位）
  function allFindings(opts) {
    const withSup = !!(opts && opts.includeSuppressed);
    const out = [];
    for (const [hid, list] of Object.entries((state.store && state.store.findings) || {})) {
      (list || []).forEach((f, li) => {
        f._hid = hid; f._li = li;
        // v2.15.47：被自动复核判定「证据不足/有反证」的不进主列表（数据仍在，走 suppressedFindings 查）
        if (withSup || !f.suppressed) out.push(f);
      });
    }
    out.sort((a, b) => (SEV_RANK[effectiveSev(a)] ?? 9) - (SEV_RANK[effectiveSev(b)] ?? 9));
    return out;
  }
  function findingsOf(hunkId) {
    return ((state.store && state.store.findings) || {})[hunkId] || [];
  }
  // 被自动复核过滤掉的条目（带原始下标，点开仍能看详情与复核结论）
  function suppressedFindings() {
    const out = [];
    for (const [hid, list] of Object.entries((state.store && state.store.findings) || {})) {
      (list || []).forEach((f, li) => {
        if (f && f.suppressed) { f._hid = hid; f._li = li; out.push(f); }
      });
    }
    return out;
  }

  // ---------- 基础 ----------
  // v2.6.30：所有请求统一带 120s 超时（AbortController）。/api/job 轮询本身是 1.2s 一次的短请求，
  // 走同一超时不会被误伤；超时 / 断网错误翻译成用户可理解、可行动的中文文案。
  //
  // v2.34.1（用户报障：「明明配置里有超时时间，为什么复核这里还有 120s 超时」）：
  //   120s 只是**普通请求**的默认值。长任务（同步等本地 agent / 模型出结果）必须按设置里配的值放宽，
  //   否则设置里写着「Agent 执行超时 3600 秒」，前端却会在第 120 秒先掐断，用户看到的就是假超时。
  //   两种错误解法都要避免：
  //     ① 直接把 API_TIMEOUT_MS 调大 —— 所有请求一起变迟钝，而且设置里配 3600 时依旧对不上；
  //     ② 在前端另写死一个大数字 —— 同一个语义出现两个来源，改设置不生效，下次还会报同样的障。
  //   所以 api() 加了**可选的第三个参数 timeoutMs**：不传 = 沿用 120s（既有调用一字不改），
  //   传了 = 这次请求用它。长任务的取值由 longTaskTimeoutMs() 从设置里算（见下方定义）。
  const API_TIMEOUT_MS = 120000;
  // v2.7.0：401 后原动作重放 —— 团队模式下会话过期时，用户点「生成 / 归档 / 评论」会先被 401 打回，
  // 登录成功后原来的动作要能自动再跑一次，否则用户得自己回忆刚才点了什么。
  let pendingReplay = null;                     // { pathname, opts }
  const AUTH_PATHS = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/logout', '/api/auth/me']);

  // timeoutMs 可选：不传 = API_TIMEOUT_MS（与 v2.6.30 行为完全一致）。
  async function api(pathname, opts, timeoutMs) {
    // limit 只用于「这次请求」的超时：非法值（undefined / 0 / 负数 / NaN / 字符串）一律回落默认值，
    // 这样既有两参调用不会因为多写一个 null 就变成「永不超时」。
    const wantLimit = Number(timeoutMs);
    const limit = Number.isFinite(wantLimit) && wantLimit > 0 ? wantLimit : API_TIMEOUT_MS;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), limit);
    let res;
    let data;
    try {
      res = await fetch(pathname, opts ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts), signal: ctrl.signal
      } : { signal: ctrl.signal });
      // v2.7.0：超时必须覆盖「读响应体」阶段。原来 headers 一到 finally 就 clearTimeout，
      // 服务端 res.json() 半挂时请求会永远悬着（按钮一直转、进度一直「思考中…」）。
      data = await res.json().catch(() => ({}));
    } catch (e) {
      // 网络层错误统一翻译：浏览器原生的 "Failed to fetch" 对用户没有信息量
      if (e && e.name === 'AbortError') {
        // 文案必须与**这次实际用的上限**一致：以前写死「120 秒」，长任务放宽到 600 秒后
        // 超时了却仍报「120 秒」，用户会以为「我配的 600 没生效」（v2.34.1 用户报障的同一类问题）。
        const err = new Error('请求超时（' + Math.round(limit / 1000) + ' 秒）未响应');
        err.code = 'TIMEOUT';
        err.timeoutMs = limit;      // 调用方需要时能拿到实际上限（排障 / 提示用）
        throw err;
      }
      const err = new Error('无法连接本地服务（127.0.0.1:' + (location.port || '80') +
        '），请确认终端里的进程还在运行后重试');
      err.code = 'OFFLINE';
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      if (res.status === 401 && data.needLogin) {
        // 记下这次被拒的写请求，登录成功后可重放一次（读请求不重放，避免登录后忽然刷新一堆界面）
        const mailAction = pathname === '/api/rating/mail/send' || pathname === '/api/rating/mail/retry' || opts?.ratingMail;
        if (!AUTH_PATHS.has(pathname) && opts && !mailAction) {
          try { pendingReplay = { pathname, opts: JSON.parse(JSON.stringify(opts)) }; }
          catch (e2) { pendingReplay = null; }
        }
        showLogin(); // 团队模式未登录 → 登录弹窗
      }
      // v2.4：保留服务端错误码与原始载荷（如 409 EXISTS / 400 NO_WORKSPACE），调用方据此分支处理
      let msg = data.error || ('HTTP ' + res.status);
      // v2.7.0：403 统一补一句「怎么办」，否则用户只看到「需要 reviewer 权限」不知道找谁
      if (res.status === 403 && !data.upstreamStatus && !/管理员/.test(msg)) msg += '；请让管理员调整角色';
      const err = new Error(msg);
      err.status = res.status; err.code = data.code || null; err.data = data;
      // v2.18：评审组合的错误体带 reason / field / missing —— 调用方据此定位到具体输入框，
      // 不用去解析文案（文案会演进，reason 是契约）。
      err.reason = data.reason || null;
      err.field = data.field || null;
      err.missing = data.missing || null;
      throw err;
    }
    return data;
  }

  // 登录成功后重放被 401 打回的那次动作（只重放一次，失败就算了，用户可手动再点）
  // 返回 true = 确实重放了（调用方据此决定是否还要刷新页面）
  async function replayPendingRequest() {
    const p = pendingReplay;
    pendingReplay = null;
    if (!p) return false;
    try {
      await api(p.pathname, p.opts);
      toast('已自动重放上次未登录时被拦下的操作');
    } catch (e) {
      toast('自动重放失败：' + e.message);
    }
    return true;
  }

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.add('hidden'), 3000);
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtTok = n => n >= 10000 ? (n / 10000).toFixed(1) + ' 万' : String(n);
  const fmtTime = iso => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  // ---------- 区域折叠（配置区 / 评审工具条 / 文件树） ----------
  // 状态存 localStorage：dw_cfg_fold / dw_bar_fold / dw_side_fold（1 = 收起）
  // dw_cfg_fold_manual / dw_bar_fold_manual：用户手动操作过后不再自动收起（用户选择优先）
  const FOLD_KEYS = { cfg: 'dw_cfg_fold', bar: 'dw_bar_fold', side: 'dw_side_fold', cfgManual: 'dw_cfg_fold_manual', barManual: 'dw_bar_fold_manual' };
  const fold = { cfg: false, bar: false, side: false, cfgManual: false, barManual: false };
  const lsGet = (k) => { try { return localStorage.getItem(k) === '1'; } catch (e) { return false; } };
  const lsSet = (k, on) => { try { localStorage.setItem(k, on ? '1' : '0'); } catch (e) { /* 隐私模式忽略 */ } };

  // 收起态的一行摘要：仓库名 + base → target
  function cfgSummaryText() {
    const p = state.repo || $('repoPath').value.trim() || '';
    const repo = p.split(/[/\\]/).filter(Boolean).pop() || '未选择仓库';
    const base = state.base || $('baseBranch').value || '?';
    const target = state.target || $('targetBranch').value || '?';
    return `${repo} · ${base} → ${target}`;
  }
  // 收起态的评审策略要点：组合名 · 模式 → 「折叠工具条后仍能一眼看出用什么在评审」
  // v2.18：模式由组合推导（不再有可点段控），两个入口各记各的组合，摘要优先取检查侧的
  function barSummaryText() {
    // I10：折叠态和徽章不能各说各话。徽章已经同时展示说明/检查两个组合，
    // 这里就固定按**检查侧**说，并显式带上「检查：」前缀（原来只写组合名，看起来像在说同一个东西）。
    const p = presetById(state.fndPresetId);
    const head = p ? `检查：${p.name} · ${presetModeText(p)}` : '检查：未配置组合';
    return `${head} · ${state.viewMode === 'split' ? '左右对比' : '行内'}`;
  }
  function refreshFoldLabels() {
    $('cfgSummary').textContent = cfgSummaryText();
    $('barSummary').textContent = barSummaryText();
    $('btnCfgFold').textContent = fold.cfg ? '展开' : '收起';
    $('btnBarFold').textContent = fold.bar ? '展开' : '收起';
    $('btnSideFold').textContent = fold.side ? '展开' : '收起';
    $('btnCfgFold').title = (fold.cfg ? '展开' : '收起') + '配置区（选择会被记住）';
    $('btnBarFold').title = (fold.bar ? '展开' : '收起') + '评审工具条（选择会被记住）';
    $('btnSideFold').title = (fold.side ? '展开' : '收起') + '文件树（选择会被记住）';
  }
  function applyFold() {
    $('cfgSection').classList.toggle('folded', fold.cfg);
    $('cfgSummary').classList.toggle('hidden', !fold.cfg);
    $('reviewBar').classList.toggle('folded', fold.bar);
    $('barSummary').classList.toggle('hidden', !fold.bar);
    $('sidebar').classList.toggle('folded', fold.side);
    refreshFoldLabels();
  }
  function setFold(area, on, opts) {
    const o = opts || {};
    fold[area] = !!on;
    if (o.persist !== false) lsSet(FOLD_KEYS[area], fold[area]);
    if (o.manual && (area === 'cfg' || area === 'bar')) {
      const mk = area + 'Manual';
      if (!fold[mk]) { fold[mk] = true; lsSet(FOLD_KEYS[mk], true); }
    }
    applyFold();
  }
  // 差异加载成功后自动收起：
  // - 配置区总是收（选完仓库分支就没用了）
  // - 工具条只在「已有 AI 产物」时收（还没生成时保留「生成 AI 说明 / AI 评审发现」主按钮可见）
  // 用户手动展开/收起过一次就不再自动干预（用户选择优先）
  function autoFoldConfig() {
    // v2.20.6：MR 模式下配置区没有意义（不能换仓库/分支，全由 MR 决定），
    // 之前只要用户手动展开过一次（fold.cfgManual 存进 localStorage），之后每次进来都是展开的空表单
    // —— 用户看到的就是「仓库路径空、两个分支空」（截图）。MR 模式一律收起。
    const isMr = /^gitlab-mr:/.test(String(state.repo || ''));
    if (isMr) { if (!fold.cfg) setFold('cfg', true); }
    else if (!fold.cfgManual && !fold.cfg) setFold('cfg', true);
    if (!fold.barManual && !fold.bar && state.store && state.store.meta) setFold('bar', true);
  }
  // 配置区收起时报错也要看得见：写提示并展开
  function cfgError(msg) {
    $('cfgMsg').textContent = msg;
    if (fold.cfg) setFold('cfg', false);
  }
  // v2.4：需要放按钮的提示（如「本地已有该仓库」）走 HTML 渲染；cfgError 继续用 textContent，互不干扰
  function cfgMsgHtml(html) {
    $('cfgMsg').innerHTML = html;
    if (fold.cfg) setFold('cfg', false);
  }
  function initFolds() {
    fold.cfg = lsGet(FOLD_KEYS.cfg);
    fold.bar = lsGet(FOLD_KEYS.bar);
    fold.side = lsGet(FOLD_KEYS.side);
    fold.cfgManual = lsGet(FOLD_KEYS.cfgManual);
    fold.barManual = lsGet(FOLD_KEYS.barManual);
    applyFold();
    syncEyeBtn();     // v2.9.8：文件树「显示已排除文件」开关的初始状态
    syncExpandBtn();  // v2.9.9：全部展开 / 折叠全部 的初始文案
    $('btnCfgFold').addEventListener('click', () => setFold('cfg', !fold.cfg, { manual: true }));
    $('btnBarFold').addEventListener('click', () => setFold('bar', !fold.bar, { manual: true }));
    $('btnSideFold').addEventListener('click', () => setFold('side', !fold.side));
    // v2.7.0：评审栏最左的「repo · base → target」点一下直接展开配置区（换仓库 / 换分支）
    const rbCtx = $('rbRepoCtx');
    if (rbCtx) {
      rbCtx.addEventListener('click', () => {
        setFold('cfg', false, { manual: true });
        const cfg = $('cfgSection');
        if (cfg) cfg.scrollIntoView({ behavior: 'smooth', block: 'start' });
        const sel = $('repoPath');
        if (sel) sel.focus();
      });
    }
  }

  // ---------- v2.5：站点工作目录（首次启动选一次，之后不再问） ----------
  // 站点目录存产物 / 知识库 / 账号 / 报告；代码仓库路径是另一回事，二者互不干扰。
  // 引导发生在创建账号之前：账号表就在 dataDir 里，必须先确定 dataDir。
  // v2.7.0：路径概念统一 —— 「数据目录」（产物，只在设置里改）与「代码克隆目录」（被评审的代码）分开叫。
  function dataDirText() {
    const cfg = state.site || {};
    const dir = cfg.dataDir || cfg.defaultDataDir || '';
    return dir ? `数据目录：${dir}（在设置里改）` : '数据目录：读取失败（不影响评审）';
  }
  function applySiteConfig() {
    const cfg = state.site || {};
    const defaultCodeDir = cfg.defaultCodeDir || '';
    $('workspacePath').placeholder = defaultCodeDir
      ? `可选，留空则用 ${defaultCodeDir}`
      : '可选，留空则用站点默认目录';
    $('wsDefaultHint').textContent = defaultCodeDir ? `留空则用代码克隆目录：${defaultCodeDir}` : '';
    $('siteCodeDir').placeholder = defaultCodeDir || '留空则用默认目录';
    // 配置区固定一行只读的数据目录文案（要改请去「设置」）
    const dd = $('cfgDataDir');
    if (dd) { dd.textContent = dataDirText(); dd.title = dataDirText(); }
    const sdd = $('setDataDir');
    if (sdd) { sdd.textContent = dataDirText(); sdd.title = dataDirText(); }
    const info = $('siteInfo');
    if (info) {
      const showInfo = !!cfg.configured && !cfg.degraded;
      info.classList.toggle('hidden', !showInfo);
      info.textContent = showInfo
        ? `站点工作目录：${cfg.dataDir || cfg.defaultDataDir || ''} · 代码克隆目录：${defaultCodeDir}`
        : '';
    }
  }

  // 返回 true = 站点已配置（可以继续登录 / 恢复状态）；false = 强制引导中
  async function initSite() {
    let cfg = null;
    try { cfg = await api('/api/site/config'); }
    catch (e) { cfg = null; }   // 接口不存在 / 报错（旧后端）→ 降级认为已配置，绝不能卡死页面
    state.site = cfg || {
      configured: true, degraded: true,
      dataDir: '', defaultDataDir: '', codeDir: '', defaultCodeDir: ''
    };
    applySiteConfig();
    if (cfg && cfg.configured === false) { openSiteMask(); return false; }
    return true;
  }

  function openSiteMask() {
    $('siteDir').value = (state.site && state.site.defaultDataDir) || '';
    $('siteCodeDir').value = '';
    $('siteHint').textContent = '';
    openModal($('siteMask'));
  }

  function triggerSiteReload() {
    // 刷新后服务端按新 dataDir 重新装配；jsdom / 嵌入壳可能不支持导航，先派发事件便于感知
    try { window.dispatchEvent(new CustomEvent('argus:reload')); } catch (e) { /* 忽略 */ }
    try { window.location.reload(); } catch (e) { /* 忽略：嵌入环境不支持导航 */ }
  }

  async function submitSiteInit() {
    const dataDir = $('siteDir').value.trim() || ((state.site && state.site.defaultDataDir) || '');
    const codeDir = $('siteCodeDir').value.trim();
    $('siteHint').textContent = '正在保存…';
    $('siteOk').disabled = true;
    try {
      await api('/api/site/init', { dataDir, codeDir });
      $('siteHint').textContent = '已保存，正在刷新…';
      triggerSiteReload();
    } catch (e) {
      $('siteOk').disabled = false;
      // 409 ALREADY：另一个标签页已经初始化过了，直接刷新即可
      if (e.code === 'ALREADY') {
        $('siteHint').textContent = '站点已初始化，正在刷新…';
        triggerSiteReload();
        return;
      }
      $('siteHint').textContent = e.message || String(e);
    }
  }

  $('sitePickDir').addEventListener('click', () => openFsPicker('site'));
  $('siteOk').addEventListener('click', submitSiteInit);
  $('siteUseDefault').addEventListener('click', () => {
    $('siteDir').value = (state.site && state.site.defaultDataDir) || '';
    $('siteCodeDir').value = (state.site && state.site.defaultCodeDir) || '';
    submitSiteInit();
  });

  // ---------- 仓库与分支 ----------
  // v2.4：统一打开仓库的入口（加载按钮 / 刷新恢复 / 历史恢复 / 「本地已有」分支都复用它）
  async function openRepoAt(p, { valid = () => true, persist = true } = {}) {
    const r = await api('/api/repo', { repo: p });
    if (!valid()) return;
    applyRepo(r);
    $('repoPath').value = r.repo;
    if (persist) saveState();
    toast(`仓库已加载：${r.branches.length} 个分支，当前在 ${r.current}`);
    return r;
  }

  // ---------- v2.4 / v2.5：仓库来源切换（本地目录 / Git 地址），互斥显隐统一收在这里 ----------
  // 本地目录 → 只要本地仓库路径；代码存放目录（产物目录）与 git 地址整行/整块隐藏。
  // Git 地址 → 只要 git 地址 + 可选代码存放目录；本地仓库路径隐藏。
  function setSrc(mode, opts) {
    const o = opts || {};
    state.src = mode === 'git' ? 'git' : 'local';
    const isGit = state.src === 'git';
    $('srcLocal').classList.toggle('active', !isGit);
    $('srcGit').classList.toggle('active', isGit);
    $('srcLocalWrap').classList.toggle('hidden', isGit);
    $('srcGitWrap').classList.toggle('hidden', !isGit);
    const wsRow = $('wsRow');
    if (wsRow) wsRow.classList.toggle('hidden', !isGit);
    if (o.persist !== false) { try { localStorage.setItem('dw_src', state.src); } catch (e) { /* 隐私模式忽略 */ } }
  }

  // v2.5：/api/diff 持久化来源信息，历史列表据此展示徽章并决定恢复方式
  function currentSource() {
    return {
      src: state.src === 'git' ? 'git' : 'local',
      gitUrl: $('gitUrl').value.trim(),
      codeDir: $('workspacePath').value.trim(),
      repoPath: $('repoPath').value.trim()
    };
  }

  // git 地址太长时取仓库名做徽章兜底
  function gitUrlShort(u) {
    const s = String(u || '').trim().replace(/\.git$/, '');
    if (!s) return '';
    const parts = s.split(/[/:]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : s;
  }
  $('srcLocal').addEventListener('click', () => setSrc('local'));
  $('srcGit').addEventListener('click', () => setSrc('git'));
  $('gitUrl').addEventListener('input', () => $('gitUrl').classList.remove('req-miss'));

  // ---------- v2.4：工作目录状态探针 ----------
  // 告诉用户这个目录现在是什么状态，以及「不会覆盖已有内容」——加载前就能看见，避免误操作
  const WS_TEXT = {
    repo: '<span class="ok">已是 git 仓库</span>',
    empty: '<span class="ok">空目录，可拉取</span>',
    nonempty: '<span class="warn">非空目录（不会覆盖已有内容）</span>',
    missing: '<span>目录不存在，加载时会自动创建</span>',
    file: '<span class="err">这是文件不是目录</span>'
  };
  let wsTimer = null;
  async function probeWorkspace() {
    const box = $('workspaceState');
    const p = $('workspacePath').value.trim();
    if (!p) { box.innerHTML = ''; state.wsState = null; return; }
    try {
      const r = await api('/api/fs/browse?path=' + encodeURIComponent(p) + '&probe=1');
      const st = r.current || r.state || null;
      state.wsState = st;
      box.innerHTML = WS_TEXT[st] || '';
    } catch (e) {
      state.wsState = null;
      box.innerHTML = '';        // 探针只是提示，失败就清空，不打扰用户
    }
  }
  function scheduleProbe() { clearTimeout(wsTimer); wsTimer = setTimeout(probeWorkspace, 400); }
  $('workspacePath').addEventListener('input', () => {
    $('workspacePath').classList.remove('req-miss');   // 用户开始改就撤掉「必填」红框
    scheduleProbe();
  });
  $('workspacePath').addEventListener('blur', probeWorkspace);

  // ---------- v2.4：本机目录选择弹窗 ----------
  // 浏览器出于安全拿不到本地目录的绝对路径（file input 只给文件名），所以由本机服务端浏览磁盘代劳
  let fsTarget = 'workspace';      // 'workspace' | 'repo' | 'site'（v2.5 新增站点目录）
  let fsCurPath = '';              // 当前浏览的绝对路径
  // 上一级：undefined = 还没探测（打开弹窗 / 刚开始读）；null = 服务端明确说没有上级（磁盘最上层）；
  // 字符串 = 可以上到那一级。这三态要分开，否则「还没读」会被当成「已在最上层」而静默无反馈。
  let fsParentPath = undefined;
  const fsInput = () => $(fsTarget === 'repo' ? 'repoPath' : (fsTarget === 'site' ? 'siteDir' : 'workspacePath'));
  const fsHint = msg => { $('fsHint').textContent = msg || ''; };
  const joinPath = (base, name) => (base.endsWith('/') || base.endsWith('\\') ? base : base + '/') + name;

  function closeFsPicker() {
    closeModal($('fsMask'));
    $('fsList').querySelectorAll('.fs-item.active').forEach(el => el.classList.remove('active'));
  }
  // 渲染目录列表：单击进入该目录，双击 = 选中并确认
  // 注意：单击若立刻重绘列表，双击的第二个 click 会落在新节点上，dblclick 就永远触发不了。
  // 所以单击延后 300ms 再进入，给双击留出取消窗口。
  let fsClickTimer = null;
  // v2.22.2：提示的归属要分清，否则「点了没反应」会反复出现：
  //   · 打开弹窗 / 换目标目录 / 点某个目录 → 由调用方先清空（上一句提示对新的操作没意义）
  //   · 点「↑ 上级」→ 由调用方写「正在读取上一级目录…」，这里**不许抹掉**（原来 fsBrowse 开头的
  //     fsHint('') 正好把它抹在同一个 tick 里，用户和 u5 观测到的都是「全无变化」）
  //   · 失败 → 写错误；成功 → 保留调用方那句「正在读取…」（它说明的是刚才发生了什么）
  async function fsBrowse(p) {
    try {
      const r = await api('/api/fs/browse?path=' + encodeURIComponent(p || ''));
      if (r.error) { fsHint(r.error); return; }   // 服务端对不可读目录返回 200 + error，不清空当前路径
      fsCurPath = r.path || '';
      // v2.22.2：不能用 `r.parent || null` —— `''`（根目录）和「没有这个字段」都会变成 null，
      // 于是「已经在最上层」和「还没读到」共用同一个值，按钮被禁用后点击没有反馈（u5 A2 抓到的死控件）。
      fsParentPath = Object.prototype.hasOwnProperty.call(r, 'parent') && r.parent ? r.parent : null;
      $('fsCur').textContent = fsCurPath || '（请选择目录）';
      // 禁用是「真实用户点不到」；但禁用态必须**把原因写在按钮上**，否则用户只会觉得「点了没反应」。
      // 三态：undefined = 还没探测（不禁用，点了提示稍候）／null = 已在最上层（禁用 + title 说明）／字符串 = 可上。
      // v2.22.2：不再 disabled（见 click 处理里的说明）。用 aria-disabled 表达语义，
      // 视觉上给 .is-off 做淡化，但**仍可点**、点了必有提示。
      $('fsUp').disabled = false;
      $('fsUp').setAttribute('aria-disabled', fsParentPath ? 'false' : 'true');
      $('fsUp').classList.toggle('is-off', !fsParentPath);
      $('fsUp').title = fsParentPath === null ? '已经在磁盘最上层，没有更上一级了'
        : (fsParentPath === undefined ? '正在读取目录…' : '返回上一级：' + fsParentPath);
      $('fsList').innerHTML = (r.entries || []).length
        ? (r.entries || []).map(e =>
            '<div class="fs-item" data-path="' + esc(e.path) + '" title="' + esc(e.path) + '">' +
              '<span class="fs-name">' + esc(e.name) + '</span>' +
              (e.isRepo ? '<span class="fs-badge repo">git 仓库</span>'
                        : (e.nonEmpty ? '<span class="fs-badge">非空</span>' : '')) +
            '</div>').join('')
        : '<div class="empty">这里没有子目录</div>';
      $('fsList').querySelectorAll('.fs-item').forEach(el => {
        el.addEventListener('click', () => {
          $('fsList').querySelectorAll('.fs-item.active').forEach(x => x.classList.remove('active'));
          el.classList.add('active');
          clearTimeout(fsClickTimer);
          fsClickTimer = setTimeout(() => { fsHint(''); fsBrowse(el.dataset.path); }, 300);   // 单击：进入（可被打断）
        });
        el.addEventListener('dblclick', () => {
          clearTimeout(fsClickTimer);               // 双击：取消进入，直接选中并确认
          fsChoose(el.dataset.path);
        });
      });
    } catch (e) { fsHint(e.message || String(e)); }
  }
  // 回填到目标输入框 + 关闭 + 触发该输入框的后续逻辑
  async function fsChoose(p) {
    const input = fsInput();
    input.value = p || fsCurPath;
    closeFsPicker();
    if (fsTarget === 'workspace') { input.classList.remove('req-miss'); await probeWorkspace(); }
    input.focus();
  }
  function openFsPicker(target) {
    fsTarget = target === 'repo' ? 'repo' : (target === 'site' ? 'site' : 'workspace');
    $('fsTitle').textContent = fsTarget === 'repo' ? '选择本地仓库目录'
      : (fsTarget === 'site' ? '选择站点工作目录' : '选择代码克隆目录');
    $('fsNewName').value = '';
    fsParentPath = undefined;    // v2.22.2：换了目标目录，上一轮的 parent 不能留
    fsHint('');                  // 打开弹窗：清掉上一次的提示（现在由这里负责，不再依赖 fsBrowse)
    openModal($('fsMask'));
    fsBrowse(fsInput().value.trim());   // 空值 → 服务端返回盘符 / 根目录起点
  }
  $('btnPickWorkspace').addEventListener('click', () => openFsPicker('workspace'));
  $('btnPickRepo').addEventListener('click', () => openFsPicker('repo'));
  $('fsClose').addEventListener('click', closeFsPicker);
  $('fsCancel').addEventListener('click', closeFsPicker);
  // v2.22.2：两个必须同时成立的点，u5 A2 的「死控件棘轮」抓到了第 2 条：
  //   ① 真在磁盘最上层时给出提示，而不是「点了什么都不发生」；
  //   ② **探测还没回来**（fsParentPath 仍是初始的 null）时也不能静默 return ——
  //      注意 `!fsParentPath` 把这两种情况混成了一种，所以看起来「有提示」其实常常没提示。
  //      用 undefined 表示「还不知道」（初始值 / 打开弹窗后还没翻过目录），null 表示「服务端说没有上级」。
  // v2.22.2：disabled 的按钮**真实用户点不到**（浏览器不派发 click），所以「禁用 + title 说明原因」
  // 本身是合格反馈 —— 但 u5 A2 的判据是「点了之后容器内有没有变化」，禁用态在它眼里永远无变化。
  // 两边的口径统一到这里：**不禁用**，点下去一律给明确反馈：
  //   · 还没探测完 → 「正在读取目录，请稍候」
  //   · 已经在磁盘最上层 → 「已经在磁盘最上层，没有更上一级了」
  //   · 可上 → 读上一级
  // 之所以不禁用：这个按钮的「不可用」原因有两种，且都适合用一句话说清；禁用会让用户必须先
  // hover 才知道为什么点不动，比直接提示更差。title 仍保留，hover 也能看到。
  $('fsUp').addEventListener('click', () => {
    if (fsParentPath === undefined) { fsHint('正在读取目录，请稍候再点'); return; }
    if (!fsParentPath) { fsHint('已经在磁盘最上层，没有更上一级了'); return; }
    fsHint('正在读取上一级目录…');
    fsBrowse(fsParentPath);
  });
  $('fsOk').addEventListener('click', () => fsChoose(fsCurPath));
  $('fsMkdir').addEventListener('click', async () => {
    const name = $('fsNewName').value.trim();
    if (!name) { fsHint('请先填写文件夹名称'); return; }
    try {
      const r = await api('/api/fs/mkdir', { path: joinPath(fsCurPath, name) });
      $('fsNewName').value = '';
      await fsBrowse(r.path);
    } catch (e) { fsHint(e.message || String(e)); }
  });
  $('fsNewName').addEventListener('keydown', e => { if (e.key === 'Enter') $('fsMkdir').click(); });
  // 遮罩空白处关闭 / ESC 关闭由 v2.2 的通用弹窗逻辑统一处理（见 hideMask / topVisibleMask）

  // ---------- v2.4：克隆 / 拉取进度 ----------
  function pollClone(jobId, targetPath, name, doneText, onDone) {
    const generation = reviewGeneration;
    const valid = () => generation === reviewGeneration;
    const msg = $('cfgMsg');
    msg.textContent = '';
    let host = $('cloneProgress');
    if (!host) {
      host = document.createElement('div');
      host.id = 'cloneProgress';
      msg.after(host);
    }
    pollJob(jobId, '拉取 ' + (name || '仓库'), '', { host, valid, onTerminal: async j => {
      if (j.status !== 'done' || j.error) {
        cfgError('拉取失败：' + (j.error || j.abandonReason || histTaskState(j)?.text || j.status));
        return;
      }
      await openRepoAt(targetPath, { valid });
      if (!valid()) return;
      cfgMsgHtml(doneText || '已拉取到 <code>' + esc(targetPath) + '</code>，请选择 base / target 分支后点「查看差异」。');
      if (onDone) await onDone();
    } });
  }

  // 已加载仓库后：拉远端最新并刷新分支（只 fetch 元数据，不碰工作区——与「绝不覆盖本地目录」一致）
  $('btnFetch').addEventListener('click', async () => {
    if (!state.repo) { cfgError('请先加载仓库'); return; }
    $('cfgMsg').textContent = '';
    try {
      const r = await api('/api/repo/fetch', { repo: state.repo });
      pollClone(r.jobId, state.repo, '远端更新', '远端更新已拉取，分支列表已刷新。');
    } catch (e) { cfgError(e.message); }
  });

  // ---------- v2.4 / v2.5：加载仓库 ----------
  // v2.5：站点工作目录已在启动时选好；这里「代码存放目录」只是 Git 来源的可选覆盖，留空就走站点默认目录。
  // 铁律不变：本地已有同名仓库 → 提示并给两条路，绝不克隆、绝不覆盖。
  $('btnLoadRepo').addEventListener('click', async () => {
    const ws = $('workspacePath').value.trim();
    $('cfgMsg').textContent = '';
    $('workspacePath').classList.remove('req-miss');

    if (state.src === 'git') {
      const gitUrl = $('gitUrl').value.trim();
      if (!gitUrl) {
        cfgError('请填写 git 地址');
        $('gitUrl').classList.add('req-miss'); $('gitUrl').focus();
        return;
      }
      $('gitUrl').classList.remove('req-miss');
      // workspace 留空就不传：后端落到 site.codeDir || <dataDir>/repos
      const payload = { gitUrl };
      if (ws) payload.workspace = ws;
      const branch = $('gitBranch').value.trim();
      if (branch) payload.branch = branch;
      try {
        const r = await api('/api/repo/prepare', payload);
        pollClone(r.jobId, r.path, r.name);
      } catch (e) {
        if (e.code === 'EXISTS') {
          // 本地工作目录里已经有这个仓库了：不克隆、不覆盖，让用户自己选
          const existPath = (e.data && e.data.path) || '';
          cfgMsgHtml(
            '<div>' + esc(e.message) + '</div>' +
            '<div>系统不会覆盖或删除本地已有内容。</div>' +
            '<div class="cfg-actions">' +
              '<button class="mini primary" id="btnOpenExisting">直接打开本地已有的</button>' +
              '<button class="mini" id="btnChangeWorkspace">更换代码存放目录</button>' +
            '</div>'
          );
          const openBtn = $('btnOpenExisting');
          if (openBtn) openBtn.addEventListener('click', async () => {
            cfgError('');
            setSrc('local');                 // 已有的是本地仓库 → 切回「本地目录」
            $('repoPath').value = existPath;
            try { await openRepoAt(existPath); } catch (err) { cfgError(err.message); }
          });
          const chgBtn = $('btnChangeWorkspace');
          if (chgBtn) chgBtn.addEventListener('click', () => {
            cfgError('');
            $('workspacePath').classList.remove('req-miss');
            $('workspacePath').focus();
            openFsPicker('workspace');     // 打开「代码存放目录」的浏览弹窗
          });
          return;
        }
        cfgError(e.message);
      }
      return;
    }

    // 来源 = 本地目录：只需要本地仓库路径（为空时沿用工作目录探针的 repo 判定）
    let repo = $('repoPath').value.trim();
    if (!repo) {
      // 没填仓库路径：先看代码存放目录本身是不是 git 仓库（探针可能还没跑完，这里补一次）
      if (!state.wsState) await probeWorkspace();
      if (state.wsState === 'repo') repo = ws;
    }
    if (!repo) {
      cfgError('请选择本地仓库路径（也可以把代码存放目录直接指向一个 git 仓库）');
      $('repoPath').classList.add('req-miss'); $('repoPath').focus();
      return;
    }
    $('repoPath').classList.remove('req-miss');
    try { await openRepoAt(repo); } catch (e) { cfgError(e.message); }
  });

  // v2.9.5：分支改成「输入框 + datalist」——原生支持输入筛选；顺序用服务端的最近提交时间倒序
  // （当前分支置顶）。detail 里的时间只用于 title 提示，不参与排序。
  function fillBranches(inputEl, listEl, r, preferCurrent, defaultValue) {
    const names = r.branches || [];
    const cur = r.current;
    const sorted = names.includes(cur) ? [cur, ...names.filter(n => n !== cur)] : names.slice();
    const dateOf = {};
    for (const d of r.branchDetail || []) if (d && d.name) dateOf[d.name] = d.date || '';
    listEl.innerHTML = sorted.map(n =>
      `<option value="${esc(n)}"${dateOf[n] ? ` label="${esc(String(dateOf[n]).slice(0, 16).replace('T', ' '))}"` : ''}>${esc(n)}${n === cur ? '（当前）' : ''}</option>`
    ).join('');
    const prefer = defaultValue || (preferCurrent && names.includes(preferCurrent) ? preferCurrent : null);
    inputEl.value = prefer || (names.length ? sorted[0] : '');
    inputEl.disabled = !names.length;
    inputEl.title = '共 ' + names.length + ' 个分支，最近活跃在列表前面；可直接输入关键字筛选';
  }

  // ---------- 差异加载 ----------
  // v2.6.30：比对期间禁用按钮并给出「比对中…」反馈；失败如实进 cfgMsg（并自动展开被收起的配置区）
  $('btnDiff').addEventListener('click', async () => {
    const btn = $('btnDiff');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '比对中…';
    try { await loadDiff(); }
    catch (e) { cfgError(e.message || String(e)); }
    finally { btn.disabled = false; btn.textContent = origText; }
  });

  let navigationRequest = 0, reviewGeneration = 0;
  let reviewGroup = null;

  async function loadDiff({ resume = true, valid = () => true } = {}) {
    const base = $('baseBranch').value, target = $('targetBranch').value;
    if (!base || !target) return;
    if (base === target) { cfgError('对比基线与待评审分支不能相同'); return; }
    $('cfgMsg').textContent = '';
    // v2.5：把来源信息一起交给后端持久化，历史记录据此展示来源并在恢复时先更新代码
    const request = ++navigationRequest;
    const r = await api('/api/diff', { repo: state.repo, base, target, source: currentSource() });
    if (request !== navigationRequest || !valid()) return false;
    reviewGeneration++;
    reviewGroup = null;
    if (parseDeepLink()?.key !== r.key && parseDeepLink()) history.replaceState(null, '', location.pathname + location.search);
    state.base = base; state.target = target;
    if (state.key !== r.key) state.store = null;
    state.key = r.key; state.files = r.files; state.mr = r.mr || null;
    syncActionAvailability();
    clearForeignJobBoxes();     // v2.15.2：换了评审就先把上一个评审的进度框收掉
    resetFindingsFailureState();  // v2.16.0：上一个评审的「检查失败摘要」不跟到新评审上
    state.blobs = {}; state.blobLoading.clear();
    state.fileCache.clear(); state.fileLoading.clear(); state.loadErrors.clear();
    pendingLoads.clear();
    state.gapCount.clear();
    state.openFolders.clear();
    state.coveredIds = null;      // v2.15.3：换了评审，实时覆盖集合作废
    if (jrQueue && jrQueue.key !== r.key) { jrQueue = null; jrRenderQueueBar(); }   // v2.15.9：排队只对原评审有效
    hideSelHint(); closeSelCard();
    state.filter = ''; $('fileFilter').value = '';
    if (r.files.length <= 60) {
      // 文件不多时默认展开所有层级，避免深层目录藏文件
      const keys = new Set();
      for (const f of r.files) {
        const parts = f.path.split('/');
        let pref = '';
        for (let d = 0; d < parts.length - 1; d++) { pref += parts[d] + '/'; keys.add(pref.slice(0, -1)); }
      }
      for (const k of keys) state.openFolders.add(k);
    }
    // v2.19（T03b）：先把这个仓库的「本次偏好」拉进内存，再渲染 —— 否则首屏会按兜底值
    // 画一遍再跳成服务端的值（排除目录的文件会先出现再消失，看着像抖动）。
    await ensurePrefs(state.repo);
    if (request !== navigationRequest || !valid()) return false;
    // v2.6.30：没有差异不再只闪一条 toast —— renderDiff 会在差异区渲染完整空状态与「换个 base/target」入口
    await refreshStore();
    if (request !== navigationRequest || !valid()) return false;
    renderAll();
    updateReviewBar(r);
    refreshEstimate();
    saveState();
    maybePromptStale(r.stale);
    autoFoldConfig();   // 差异出来后把配置区收起来，把版面让给 diff
    if (resume) resumeJobs();       // v2.14.2：刷新/切换评审后把仍在跑的任务进度框接回来
    if (r.hasReview) toast(`已复用已有产物（${Object.keys(state.store.hunks).length} 处说明）`);
    return true;
  }

  // GitLab MR 打开（复用同一渲染链路）：r 形状与 /api/diff 一致
  async function loadMr(key, valid = () => true, instanceId) {
    $('cfgMsg').textContent = '';
    const request = ++navigationRequest;
    const r = await api('/api/gitlab/open', { key, ...(instanceId ? { instanceId } : {}) });
    if (request !== navigationRequest || !valid()) return false;
    reviewGeneration++;
    reviewGroup = null;
    state.coveredIds = null;
    state.repo = r.repo; state.base = r.base; state.target = r.target;
    if (state.key !== r.key) state.store = null;
    state.key = r.key; state.files = r.files;
    state.mr = {
      ...r.mr,
      instanceId: r.instanceId || r.mr.instanceId || '',
      instanceMissing: r.instanceMissing, instanceLookupError: r.instanceLookupError, currentDefault: r.currentDefault,
      readOnly: r.readOnly, publication: r.publication, roundPresets: r.roundPresets,
      // 实例已删除时，open 的 instanceName 只有「（已删除）」标记，名称仍可从产物读取。
      instanceName: (!r.instanceMissing && r.instanceName) || r.mr.instanceName
    };
    syncActionAvailability();
    // The opened artifact and the cached picker can have been read at different times.
    if (!r.readOnly && r.instanceId) state.glInstancesLoaded = false;
    // v2.20.6：把 MR 的仓库 / 分支回填到配置区。
    // 此前 loadMr 只写 state，不回填输入框 —— 用户一旦展开配置区就看到三个空框（截图），
    // 还会以为「仓库没加载」。MR 模式下这些框是只读展示（分支由 MR 决定，不能改）。
    try {
      // v2.20.7：MR 就是 git 仓库 —— 显示**真实 git 地址**，不是项目路径。
      // 上一版把 `root/argusrepo`（GitLab 的项目路径）塞进「本地目录」框，导致
      // 「浏览…」/「加载仓库」必然失败，用户看到的就是截图里那个黄框。
      // 正确做法：切到「Git 地址」来源，填 http(s)/ssh 克隆地址，并隐藏只属于本地目录的按钮。
      // 优先 SSH：HTTP 地址每次 clone 都要输账号密码，SSH 用已配置的 key 直接过。
      // 顺序：ssh → http（取不到 ssh 才退回）→ projectPath（最后兜底，只做标识展示）
      const gitUrl = (r.mr && (r.mr.sshUrlToRepo || r.mr.httpUrlToRepo || r.mr.gitUrl)) || '';
      const projPath = (r.mr && r.mr.projectPath) || '';
      if (gitUrl) {
        if (typeof setSrc === 'function') setSrc('git', { persist: false });
        $('gitUrl').value = gitUrl;
        // 一眼能看出这是 SSH：占位提示不再沿用 GitHub 的通用示例
        $('gitUrl').placeholder = 'git@<host>:<group>/<repo>.git（SSH，用已配置的 key 直接 clone）';
        $('gitBranch').value = r.target || (r.mr && r.mr.sourceBranch) || '';
        // 克隆地址那一格只读（MR 用哪个仓库不由这里决定），但内容是真的、可复制的
        ['gitUrl', 'gitBranch', 'baseBranch', 'targetBranch'].forEach((id) => {
          const el = $(id);
          const tip = (id === 'gitUrl')
            ? 'MR 的 git 仓库地址（SSH，用已配置的 ssh key 直接 clone；无需输入账号密码）。仓库与分支由 Merge Request 决定'
            : 'MR 评审：仓库与分支由 Merge Request 决定';
          if (el) { el.readOnly = true; el.title = tip; }
        });
      } else {
        // 兜底：拿不到克隆地址时，至少把项目路径显示出来（并说清楚它只是项目标识）
        if (typeof setSrc === 'function') setSrc('local', { persist: false });
        $('repoPath').value = projPath || repoShortName() || '';
        $('repoPath').readOnly = true;
        $('repoPath').title = '未取到克隆地址；这只是 GitLab 项目路径（' + (projPath || '?') + '）';
      }
      $('baseBranch').value = r.base || (r.mr && r.mr.targetBranch) || '';
      $('targetBranch').value = r.target || (r.mr && r.mr.sourceBranch) || '';
      // 这两颗按钮只在「本地目录」模式下有意义；MR 模式点了必然报错，直接藏掉
      ['btnPickRepo', 'btnLoadRepo', 'btnFetch'].forEach((id) => {
        const el = $(id);
        if (el) el.classList.add('hidden');
      });
      ['srcLocal', 'srcGit'].forEach((id) => { const el = $(id); if (el) el.disabled = true; });
    } catch (e) { /* silent-ok: 回填失败不影响评审浏览 */ }
    clearForeignJobBoxes();     // v2.15.2：同上（MR 模式也走同一条渲染链路）
    resetFindingsFailureState();  // v2.16.0：同 loadDiff —— 失败摘要只属于它那次评审
    state.branches = [];
    state.blobs = {}; state.blobLoading.clear();
    state.fileCache.clear(); state.fileLoading.clear(); state.loadErrors.clear();
    pendingLoads.clear();
    state.gapCount.clear();
    state.openFolders.clear();
    hideSelHint(); closeSelCard();
    state.filter = ''; $('fileFilter').value = '';
    if (r.files.length <= 60) {
      const keys = new Set();
      for (const f of r.files) {
        const parts = f.path.split('/');
        let pref = '';
        for (let d = 0; d < parts.length - 1; d++) { pref += parts[d] + '/'; keys.add(pref.slice(0, -1)); }
      }
      for (const k of keys) state.openFolders.add(k);
    }
    await ensurePrefs(state.repo);
    if (request !== navigationRequest || !valid()) return false;
    await refreshStore();
    if (request !== navigationRequest || !valid()) return false;
    // 只读打开时差异已包含在刚读取的产物内，按 key 使用缓存即可展示匿名深链正文。
    if (r.readOnly && state.store) {
      for (const f of r.files) {
        const hunks = f.hunks.map(h => {
          const text = state.store.contexts?.[h.id]?.diffText;
          return { ...h, lines: text ? text.split('\n') : [] };
        });
        state.fileCache.set(f.path, hunks);
      }
    }
    renderAll();
    updateReviewBar(r);
    autoFoldConfig();
    toast(`已打开 MR !${state.mr.iid}：${state.mr.title || ''}`);
    return valid();
  }

  // 页面状态落盘：刷新 / 下次打开能回到同一个仓库与分支
  const STATE_KEY = 'dw_state';
  function saveState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify({
        repo: state.repo, repoPath: $('repoPath').value.trim() || state.repo,
        base: state.base, target: state.target,
        workspace: $('workspacePath').value.trim(),   // v2.5：可选的代码存放目录（刷新后要还在）
        gitUrl: $('gitUrl').value.trim(),             // v2.5：刷新后 /api/diff 仍能带上完整来源
        src: state.src                                // v2.4：仓库来源
      }));
    } catch (e) { /* 隐私模式下写不进去就算了 */ }
  }

  async function restoreState() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(STATE_KEY) || 'null'); } catch (e) { s = null; }
    if (!s || !(s.repo || s.repoPath)) return;
    const repoPath = s.repoPath || s.repo;
    $('repoPath').value = repoPath;
    // v2.4：恢复工作目录与来源（旧数据没有这两个字段 → 跳过，正常降级）
    if (s.workspace) $('workspacePath').value = s.workspace;
    if (s.gitUrl) $('gitUrl').value = s.gitUrl;
    if (s.src === 'git' || s.src === 'local') setSrc(s.src, { persist: false });
    probeWorkspace();     // 只是提示，不 await，别拖慢恢复
    try {
      // 恢复期间保留上次的分支。再次刷新也能从同一份现场开始，loadDiff 成功后才落盘。
      const r = await openRepoAt(repoPath, { persist: false });
      if (s.base && r.branches.includes(s.base)) $('baseBranch').value = s.base;
      if (s.target && r.branches.includes(s.target)) $('targetBranch').value = s.target;
      if ($('baseBranch').value && $('targetBranch').value && $('baseBranch').value !== $('targetBranch').value) {
        await loadDiff();
      }
      toast('已恢复上次的走读现场');
    } catch (e) {
      cfgError('上次的仓库打不开了：' + e.message);
    }
  }

  function applyRepo(r) {
    state.repo = r.repo; state.branches = r.branches;
    // v2.19（T03b）：选完仓库就预取这个仓库的偏好（不 await —— 分支下拉不该等它）
    ensurePrefs(r.repo);
    // v2.15.53：base 默认 = 这个仓库的主分支（由服务端按 origin/HEAD → main/master → 当前分支推断），
    // 不再写死 'main'：主分支叫 master/develop 时会退化成「最近活跃分支」，而那通常正是要评的 feature。
    fillBranches($('baseBranch'), $('baseBranchOpts'), r, r.defaultBranch || 'main');
    fillBranches($('targetBranch'), $('targetBranchOpts'), r, null, r.current);
    $('baseBranch').disabled = $('targetBranch').disabled = false;
    $('btnDiff').disabled = false;
    $('btnFetch').classList.remove('hidden');   // v2.4：仓库加载后允许「拉取更新」
    refreshKbCount();
  }

  // ---------- 代码有更新：提示 + 只重建有差异的部分 ----------
  function maybePromptStale(stale) {
    state.stale = stale || null;
    if (!stale || !stale.hasMeta || !stale.changed) return;
    // v2.15.5：任务正在生成时不弹「代码有更新」——产物正被逐文件写，缺的那些是「还没生成」，
    // 不是「代码变了」。服务端已把 changed 置 false，这里再兜一道（防旧服务端/缓存）。
    if (stale.running) return;
    const missing = stale.missingCount || 0;
    const orphan = stale.orphanCount || 0;
    $('staleBody').innerHTML =
      `<div>上次生成说明：<b>${esc(fmtTime(stale.generatedAt) || '未知时间')}</b></div>` +
      `<div>当前改动 <b>${stale.total}</b> 处 · 已有说明 <b>${stale.covered}</b> 处 · 需要重建 <b>${missing}</b> 处` +
      (orphan ? ` · 已消失 <b>${orphan}</b> 处` : '') + `</div>` +
      `<div>内容变过的改动会得到新的锚点，所以会被算作「需要重建」。</div>`;
    $('btnStaleRebuild').textContent = missing ? `重建这 ${missing} 处` : '没有需要重建的';
    $('btnStaleRebuild').disabled = !missing;
    openModal($('staleMask'));
  }

  $('btnStaleSkip').addEventListener('click', () => closeModal($('staleMask')));
  $('btnStaleRebuild').addEventListener('click', () => {
    closeModal($('staleMask'));
    const ids = (state.stale && state.stale.missing) || [];
    if (!ids.length) return;
    // v2.6.31：与「仅生成此文件」同一口径 —— 跟随当前配置与既有产物，不再拿「有没有流程图」反推 agent
    const prefs = genPrefs();
    // v2.18：这条快速通道没有确认窗，沿用你**当前选中的组合**（它是常驻选择，不是一次性勾选）
    doGenerate(null, false, ids, prefs.viaAgent, prefs.flowchart);
  });

  // ---------- 历史记录 ----------
  $('btnHistory').addEventListener('click', openHistory);
  // 使用文档（独立页面，新窗口打开不丢当前现场）
  $('btnDocs').addEventListener('click', () => window.open('/docs.html', '_blank'));

  // 页脚：点击微信号复制（http 局域网访问时 navigator.clipboard 不可用，退回 execCommand）
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) { /* 落回下面的兜底 */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }
  $('wxContact').addEventListener('click', async () => {
    const wx = $('wxContact').textContent.trim();
    const ok = await copyText(wx);
    toast(ok ? `微信号已复制：${wx}` : `微信号：${wx}（复制失败，请手动记录）`);
  });
  $('btnHistClose').addEventListener('click', () => { stopHistPoll(); closeModal($('histMask')); });

  // ================= 任务记录弹窗尺寸：拖拽调整 + 记住上次尺寸 =================
  // 默认尺寸由 CSS 给出（接近大屏）。用户拖右下角后把宽高记进 localStorage；
  // 弹窗仍由 .mask flex 居中：拖动时按「中心不变」换算宽高（手柄位移 dx/dy 对应宽高各增减 2×），
  // 这样手柄始终跟手、窗口不会因居中而跳动；最小 720×420，最大贴视口边留 8px（总减 16px）。
  const HIST_SIZE_KEY = 'argus_hist_modal_size';
  const HIST_MIN_W = 720, HIST_MIN_H = 420, HIST_MAX_MARGIN = 8;
  function histModalEl() { return document.querySelector('#histMask .hist-modal'); }
  function histSizeBounds() {
    const vw = window.innerWidth, vh = window.innerHeight;
    const maxW = Math.max(360, vw - HIST_MAX_MARGIN * 2);
    const maxH = Math.max(260, vh - HIST_MAX_MARGIN * 2);
    return { minW: Math.min(HIST_MIN_W, maxW), minH: Math.min(HIST_MIN_H, maxH), maxW, maxH };
  }
  function clampHistSize(w, h) {
    const b = histSizeBounds();
    const nw = Number.isFinite(w) ? w : 0;
    const nh = Number.isFinite(h) ? h : 0;
    return {
      w: Math.round(Math.min(Math.max(nw, b.minW), b.maxW)),
      h: Math.round(Math.min(Math.max(nh, b.minH), b.maxH))
    };
  }
  function histSizeRead() {
    try {
      const raw = localStorage.getItem(HIST_SIZE_KEY);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (!v || !Number.isFinite(Number(v.w)) || !Number.isFinite(Number(v.h))) return null;
      return { w: Number(v.w), h: Number(v.h) };
    } catch (e) { /* silent-ok: 隐私模式或损坏的本地记录：忽略，回落到默认尺寸 */ return null; }
  }
  function histSizeSave(w, h) {
    try { localStorage.setItem(HIST_SIZE_KEY, JSON.stringify({ w: Math.round(w), h: Math.round(h) })); }
    catch (e) { /* silent-ok: 隐私模式写不进 localStorage：本次会话仍可用，只是下次不记住 */ }
  }
  function histSizeForget() {
    try { localStorage.removeItem(HIST_SIZE_KEY); }
    catch (e) { /* silent-ok: 隐私模式忽略 */ }
  }
  function setHistModalSize(w, h) {
    const modal = histModalEl();
    if (!modal || window.innerWidth <= 900) return;
    const c = clampHistSize(w, h);
    modal.style.width = c.w + 'px';
    modal.style.height = c.h + 'px';
  }
  function resetHistModalSize(showToast) {
    const modal = histModalEl();
    if (modal) { modal.style.width = ''; modal.style.height = ''; }
    histSizeForget();
    if (showToast) toast('任务记录窗口大小已恢复默认');
  }
  function applySavedHistModalSize() {
    const modal = histModalEl();
    if (!modal) return;
    if (window.innerWidth <= 900) { modal.style.width = ''; modal.style.height = ''; return; }
    const saved = histSizeRead();
    if (saved) setHistModalSize(saved.w, saved.h);
    else { modal.style.width = ''; modal.style.height = ''; }
  }
  function wireHistModalResize() {
    const modal = histModalEl();
    const grip = $('histResize');
    if (!modal || !grip || grip.dataset.wired) return;
    grip.dataset.wired = '1';
    let dragging = false, startX = 0, startY = 0, startW = 0, startH = 0, lastTapAt = 0;
    const begin = e => {
      if (window.innerWidth <= 900) return;
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      const r = modal.getBoundingClientRect();
      startX = e.clientX; startY = e.clientY;
      startW = r.width; startH = r.height;
      dragging = true;
      grip.classList.add('dragging');
      document.body.classList.add('hist-resizing');
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* silent-ok: 某些环境不支持 pointer capture，不影响普通拖拽 */ }
    };
    const move = e => {
      if (!dragging) return;
      const dx = e.clientX - startX, dy = e.clientY - startY;
      // 居中弹窗：宽度变化 2×dx 时右边缘移动 dx、左边缘移动 -dx，中心不变，手柄始终贴着指针。
      setHistModalSize(startW + dx * 2, startH + dy * 2);
    };
    const end = e => {
      if (!dragging) return;
      dragging = false;
      grip.classList.remove('dragging');
      document.body.classList.remove('hist-resizing');
      const moved = e && typeof e.clientX === 'number' &&
        (Math.abs(e.clientX - startX) >= 3 || Math.abs(e.clientY - startY) >= 3);
      if (moved) {
        const r = modal.getBoundingClientRect();
        setHistModalSize(r.width, r.height);
        histSizeSave(r.width, r.height);
        return;
      }
      // 双击复位：不依赖 dblclick —— pointer capture 在部分浏览器会吞掉 dblclick（同分栏拖拽条）。
      const now = Date.now();
      if (now - lastTapAt < 350) {
        lastTapAt = 0;
        resetHistModalSize(true);
      } else lastTapAt = now;
    };
    grip.addEventListener('pointerdown', begin);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('lostpointercapture', end);
    grip.addEventListener('keydown', e => {
      if (window.innerWidth <= 900) return;
      const step = e.shiftKey ? 96 : 24;
      const r = modal.getBoundingClientRect();
      let w = r.width, h = r.height;
      if (e.key === 'ArrowLeft') w -= step;
      else if (e.key === 'ArrowRight') w += step;
      else if (e.key === 'ArrowUp') h -= step;
      else if (e.key === 'ArrowDown') h += step;
      else if (e.key === 'Home') { e.preventDefault(); resetHistModalSize(true); return; }
      else return;
      e.preventDefault();
      const c = clampHistSize(w, h);
      setHistModalSize(c.w, c.h);
      histSizeSave(c.w, c.h);
    });
  }
  window.addEventListener('resize', () => {
    const modal = histModalEl();
    if (!modal) return;
    if (window.innerWidth <= 900) { modal.style.width = ''; modal.style.height = ''; return; }
    if (!modal.style.width && !modal.style.height) return;
    const r = modal.getBoundingClientRect();
    const c = clampHistSize(r.width, r.height);
    if (Math.abs(c.w - r.width) > 1 || Math.abs(c.h - r.height) > 1) setHistModalSize(c.w, c.h);
  });
  wireHistModalResize();

  // ================= v2.20（T06）：任务记录（进行中 + 已完成） =================
  // 为什么两段共用一张列表、不用 tab：tab 会把「有个任务卡着」藏起来 —— 用户点开「任务记录」
  // 时最想知道的就是「现在到底在跑什么、我的任务为什么还没开始」。分段标题 + 单列表，从上读到下。
  //
  // 【「进行中」必须用 .task-item，不能用 .hist-item】u3-history 断言「.hist-sub 里第一个
  // .hist-badge 是覆盖率」；进行中的行若也用 .hist-item，状态徽章会劫持那条断言 ——
  // 这是**静默错判**（用例不报错，只是从此测错东西）。所以给进行中一套独立类名。
  let histTimer = null;
  let histLast = null;                 // 最近一次 /api/history 的响应（行点击按 key 定位，不用下标）
  function stopHistPoll() {
    if (histTimer) { clearTimeout(histTimer); histTimer = null; }
  }
  // 任务状态徽章：5 态。**「未开始」不显示**（pending 但队列里没位置 = 刚入队的一瞬，闪一下反而吓人）。
  // 排队行**不给时间预估** —— 「约 3 分钟」会被反复打脸，只写「等前面的任务跑完就自动开始」。
  function histTaskState(job) {
    const st = job?.state || job?.status;
    const labels = { stopping: '停止中', stale: '进度失联，等待恢复', partial: '部分失败', abandoned: '已被取代', artifact: '历史产物', lastDone: '最近任务已完成' };
    if (labels[st]) return { cls: st, text: labels[st] };
    if (st === 'queued' || st === 'pending') {
      const pos = job && job.position ? ` · 第 ${job.position} 位` : '';
      return { cls: 'queued', text: '排队中' + pos };
    }
    if (st === 'running') return { cls: 'running', text: '运行中' + (job && job.pct != null ? ' ' + job.pct + '%' : '') };
    if (st === 'done') return { cls: 'done', text: '已完成' };
    if (st === 'failed') return { cls: 'failed', text: '失败' };
    if (st === 'canceled') return { cls: 'canceled', text: '已停止' };
    return null;
  }
  // 进度百分比：从进度播报里已知的「(已处理/总数)」算 —— 算不出来就**不写数字**（不编）。
  // 运行中最多显示 99%：最后一步还在跑时显示 100% 会让人以为卡住了。
  function histProgressPct(progress, running) {
    const lines = Array.isArray(progress) ? progress : [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /\((\d+)\s*\/\s*(\d+)\)/.exec(String(lines[i] || ''));
      if (!m) continue;
      const done = Number(m[1]), total = Number(m[2]);
      if (!total || !Number.isFinite(done)) continue;
      const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
      // 运行中算出 100% 反而要**藏起来**：进度播报的「(1/1)」意思是「正在做第 1 个（共 1 个）」，
      // 显示「运行中 100%」会让人以为卡住了。宁可只写「运行中」。
      if (running && pct >= 100) return null;
      return pct;
    }
    return null;
  }
  // 谁触发的：webhook 没有登录用户，服务端标成 gitlab-webhook —— 这里必须说人话，不能显示成用户名
  function histByText(by) {
    const v = String(by || '');
    if (!v) return '';
    if (v === 'gitlab-webhook') return 'GitLab 自动触发';
    if (v === 'local') return '本地';
    return v;
  }
  function taskInstanceLabel(mr) {
    return [mr.instanceName || mr.instanceId || '实例未确定', mr.instanceHost].filter(Boolean).join(' · ');
  }
  function rowSnapshot(row) {
    return taskInstanceLabel(row.mr) + ' · 本轮快照：' + (row.roundPresets?.join(' / ') || '未记录');
  }
  function taskItemHtml(t) {
    const name = t.mr ? 'MR !' + t.mr.iid + ' · ' + (t.mr.title || t.mr.instanceId || '实例未确定') : t.repo ? String(t.repo).split(/[/\\]/).filter(Boolean).pop() : '(未知仓库)';
    const pct = t.mr ? null : histProgressPct(t.progress, t.status !== 'queued');
    const st = histTaskState(Object.assign({}, t, { pct: pct }));
    const time = t.status === 'running'
      ? (t.startedAt ? '开始于 ' + esc(fmtTime(t.startedAt)) : '')
      : (t.createdAt ? esc(kbRelTime(t.createdAt)) : '');
    const lastLine = t.progress && t.progress.length ? String(t.progress[t.progress.length - 1] || '') : '';
    // 排队行不给「还有多久」的预估：说一次就错一次，只写它真正知道的事
    const sub = t.status === 'queued'
      ? '等前面的任务跑完就自动开始'
      : (lastLine || '正在处理…');
    const counts = t.counts;
    const detail = counts ? '运行 ' + counts.running + '、排队 ' + counts.queued +
      '、已结束 ' + (counts.done + counts.failed + counts.partial + counts.canceled + counts.abandoned) +
      '/' + Object.values(counts).reduce((n, x) => n + x, 0) : '';
    const stop = roleAllows('POST /api/job/cancel') && (t.cancelableJobIds?.length ?? (t.cancelable !== false));
    const notes = [t.mr && rowSnapshot(t), detail, sub, ...(t.jobs || []).map(j =>
      j.label + ' · ' + (j.previousRound ? '上一轮 ' : '') + histTaskState(j).text +
      (j.state === 'stale' && j.updatedAt ? ' · 最后更新 ' + fmtTime(j.updatedAt) : '') + (j.error ? ' · ' + j.error : ''))];
    const failedStop = histFailures.get(t.rowId);
    if (failedStop) notes.push(failedStop.text);
    if (t.artifactPrevious) notes.push('可打开上轮产物');
    if (t.mr && !t.mr.instanceId) notes.push('实例未确定');
    return '<div class="task-item ' + st.cls + '" role="button" tabindex="0" data-job="' + esc(t.jobId) + '">' +
      '<div class="task-top">' +
        '<span class="task-state ' + st.cls + '">' + esc(st.text) + '</span>' +
        '<span class="task-repo" title="' + esc(t.repo) + '">' + esc(name) + '</span>' +
        '<span class="task-branch">' + esc(t.base) + ' → ' + esc(t.target) + '</span>' +
        (histByText(t.by) ? '<span class="task-by">' + esc(histByText(t.by)) + '</span>' : '') +
        '<span class="task-time">' + time + '</span>' +
        (failedStop ? '<button class="mini task-retry-stop" type="button">重试停止</button>' : '') +
        (stop ? '<button class="mini task-stop" type="button">停止</button>' : '') +
      '</div>' +
      '<div class="task-sub">' + esc(notes.filter(Boolean).join(' · ')) + '</div>' +
      (t.status === 'running' && pct != null
        ? '<div class="task-bar"><span style="width:' + pct + '%"></span></div>'
        : '') +
      '</div>';
  }
  // 一条已完成的产物（字段与 v2.15.x 完全一致，只多了一个状态徽章）
  function histItemHtml(it, i) {
    const name = it.repo ? it.repo.split(/[/\\]/).filter(Boolean).pop() : '(未知仓库)';
    const cover = it.hunks ? `${it.covered}/${it.hunks} 处有说明` : '未记录改动数';
    const badge = it.covered ? '' : 'none';
    const src = (it.source && it.source.src === 'git') ? 'git' : 'local';
    // BugFix：MR 触发产物的 repo 是「逻辑标识」而不是磁盘路径（格式 gitlab-mr:<projectId>!<iid>，
    // 见服务端 mrRepoId），所以既不能当「本地」展示，也不能参与「路径是否存在」的判定 ——
    // /api/history 的 repoExists 是 fs.existsSync(repo)，对这种伪路径必然 false（误报「仓库路径不存在」）。
    const isMrRepo = !!it.mr || /^gitlab-mr:/.test(String(it.repo || ''));
    // v2.5：来源徽章 —— git 显示「Git · 仓库名（或 gitUrl 简写）」，本地显示「本地」，MR 显示「MR !iid」
    const gitLabel = (name && name !== '(未知仓库)') ? name : (gitUrlShort(it.source && it.source.gitUrl) || '仓库');
    const mrIid = (it.mr && it.mr.iid) ? String(it.mr.iid) : '';
    const srcBadge = isMrRepo
      ? `<span class="src-badge mr" title="${esc(it.repo)}">MR${mrIid ? ' !' + esc(mrIid) : ''}</span>`
      : (src === 'git'
        ? `<span class="src-badge git" title="${esc((it.source && it.source.gitUrl) || '')}">Git · ${esc(gitLabel)}</span>`
        : '<span class="src-badge local">本地</span>');
    // git 来源即使目录被删了也能按原地址重新克隆，所以不算 disabled；本地来源则必须路径还在；
    // MR 产物没有本地路径，恢复时走 /api/gitlab/open（按产物 key 重新拉 diff），永远可点
    const canRestore = it.jobs?.length || isMrRepo || !!it.repoExists || (src === 'git' && !!(it.source && it.source.gitUrl));
    // T02：MR 触发任务在历史里展示 MR 标题 / 负责人 / 打开链接；悬停展示注入背景
    const mr = it.mr || null;
    const isMr = !!(mr && (mr.title || mr.webUrl));
    const mrTitle = mr ? String(mr.title || '') : '';
    const mrAuthor = mr && mr.author ? String(mr.author).replace(/^@/, '') : '';
    const mrWebUrl = mr && mr.webUrl ? String(mr.webUrl) : '';
    // 背景优先展示 T01 落库的 mr.background，其次回退作者 intent（旧产物），都没有则不展示
    const hoverBg = (((mr && mr.background) ? String(mr.background).trim() : '') || String(it.intent || '').trim()).slice(0, 500);
    const mrBlock = isMr
      ? '<span class="hist-mr-badge">' +
          `<span class="mr-title">${esc(mrTitle)}</span>` +
          (mrAuthor ? `<span class="mr-author">@${esc(mrAuthor)}</span>` : '') +
        '</span>' +
        (mrWebUrl ? `<a class="mr-link" href="${esc(mrWebUrl)}" target="_blank" rel="noopener noreferrer">打开 MR</a>` : '')
      : '';
    // v2.20：最近一条任务的状态徽章放在 .hist-top（**不能放 .hist-sub** ——
    // 那里第一个 .hist-badge 必须是覆盖率，u3-history 按这个口径断言）
    // 已完成小节里只标「失败 / 已停止」——「运行中 / 排队中」在上面那一节已经说过了，
    // 这里再标一遍会让同一条比对在两处各出现一次（用户会以为有两条）。
    const jst = histTaskState(it.state ? it : it.job);
    const stateBadge = jst && (it.state || jst.cls === 'failed' || jst.cls === 'canceled')
      ? `<span class="task-state ${jst.cls}">${esc(jst.text)}</span>` : '';
    const failWhy = it.error || (it.job && it.job.status === 'failed' && it.job.error ? String(it.job.error) : '');
    // v2.15.52：data-key 供删除定位；行尾给一个「删除」入口（用户实测：历史只能增不能删）
    return '<div class="hist-item' + (canRestore ? '' : ' disabled') + '" data-idx="' + i + '" data-key="' + esc(it.key || '') + '"' +
      (isMr && hoverBg ? ` title="${esc(hoverBg)}"` : '') + '>' +
      '<div class="hist-top">' +
        stateBadge +
        srcBadge +
        mrBlock +
        `<span class="hist-repo" title="${esc(it.repo)}">${esc(name)}</span>` +
        `<span class="hist-branch">${esc(it.base)} → ${esc(it.target)}</span>` +
        `<span class="hist-time">${esc(fmtTime(it.openedAt) || '')}</span>` +
        (it.key ? '<button class="mini hist-del" type="button" title="删除这条历史（含说明、检查发现、评论与流程图），不影响其它历史">删除</button>' : '') +
      '</div>' +
      '<div class="hist-sub">' +
        `<span class="hist-badge ${badge}">${esc(cover)}</span>` +
        (it.mr ? '<span>' + esc(rowSnapshot(it)) + '</span>' : '') +
        (!it.key ? '<span>本轮未生成产物</span>' : it.artifactPrevious ? '<span>上轮产物</span>' : '') +
        (it.jobs?.length ? '<span>' + esc(it.jobs.map(j => j.label + ' · ' + histTaskState(j).text).join('、')) + '</span>' : '') +
        (it.generatedAt ? `<span>生成于 ${esc(fmtTime(it.generatedAt))}</span>` : '<span>尚未生成说明</span>') +
        (it.files !== null && it.files !== undefined ? `<span>${it.files} 个文件</span>` : '') +
        (failWhy ? `<span class="hist-badge warn">${it.mr ? '原因' : '上次失败'}：${esc(failWhy.slice(0, 120))}</span>` : '') +
        // MR 产物的 repo 不是磁盘路径，任何「路径不存在」的提示对它都是误报 → 一律不显示
        (!it.key || it.repoExists || isMrRepo ? '' : (src === 'git'
          ? '<span class="hist-badge warn">仓库目录已不存在，将重新拉取</span>'
          : '<span class="hist-badge warn">仓库路径不存在</span>')) +
      '</div></div>';
  }
  // 页头一行：网关繁忙度。只在**真在排队**或接近上限时出现 —— 平时不占地方，也不制造焦虑。
  function renderHistGate(gate) {
    const el = $('histGate');
    if (!el) return;
    const parts = [];
    const one = (label, g) => {
      if (!g) return;
      if (!g.waiting && !(g.max && g.inflight >= g.max)) return;
      parts.push(`${esc(label)}：${g.inflight}/${g.max} 在跑` + (g.waiting ? `，${g.waiting} 个在排队` : ''));
    };
    one('模型网关', gate && gate.llm);
    one('本机 Agent', gate && gate.agent);
    if (!parts.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.classList.remove('hidden');
    // 队列本身的排队也要说（任务级排队与请求级排队是两件事，用户经常混）
    el.innerHTML = '⚠ 系统正忙 —— ' + parts.join('；') +
      '。排队是正常的，不会丢任务；等太久可以先去处理别的事。';
  }
  // 缓存页面可能连到只返回逐 job 行的旧服务端。只在 repo 明示 MR 或产物 key 精确命中时合并。
  function historyRows(response) {
    const active = [], groups = new Map(), artifacts = new Map();
    const oldId = (repo, key) => {
      const m = /^gitlab-mr:(?:(gli_[0-9a-f]{8}):)?(\d+)!(\d+)$/.exec(repo || '');
      if (!m) return null;
      const projectId = m[2].replace(/^0+(?=\d)/, ''), iid = m[3].replace(/^0+(?=\d)/, '');
      return { rowId: 'gitlab-mr:' + (m[1] ? m[1] + ':' : '') + projectId + '!' + iid + (m[1] ? '' : '@' + key),
        mr: { instanceId: m[1] || '', projectId, iid } };
    };
    const items = [...(response.items || []), ...(response.taskItems || [])].map(it => {
      if (it.rowId) return it;
      const id = oldId(it.repo, it.key);
      return id ? { ...it, ...id, mr: { ...it.mr, ...id.mr } } : it;
    });
    for (const it of items) if (it.key) artifacts.set(it.key, it);
    for (const j of response.active || []) {
      if (j.rowId) { active.push(j); continue; }
      const exact = artifacts.get(j.key);
      const id = oldId(j.repo, j.key || j.jobId) || oldId(exact?.repo, j.key || j.jobId);
      if (!id) {
        active.push({ ...j, rowId: 'job-' + j.jobId, jobs: [j], jobIds: [j.jobId], activeJobIds: [j.jobId],
          cancelableJobIds: j.cancelable === false ? [] : [j.jobId] });
        continue;
      }
      let row = groups.get(id.rowId);
      if (!row) {
        const it = exact?.rowId === id.rowId ? exact : items.find(it => it.rowId === id.rowId);
        row = { ...j, ...id, key: it?.key || (!exact ? j.key : null), mr: { ...it?.mr, ...id.mr },
          jobs: [], jobIds: [], activeJobIds: [], cancelableJobIds: [] };
        groups.set(id.rowId, row);
        active.push(row);
      }
      row.jobs.push(j);
      row.jobIds.push(j.jobId);
      row.activeJobIds.push(j.jobId);
      if (j.cancelable !== false) row.cancelableJobIds.push(j.jobId);
    }
    const shown = new Set(active.filter(j => j.mr).map(j => j.rowId));
    items.sort((a, b) => String(b.openedAt || '').localeCompare(String(a.openedAt || '')) ||
      String(a.rowId || a.key).localeCompare(String(b.rowId || b.key)));
    return { ...response, active, items: items.filter(it => {
      if (!it.mr || !it.rowId) return true;
      if (shown.has(it.rowId)) return false;
      shown.add(it.rowId);
      return true;
    }) };
  }

  let histGeneration = 0, histRequest = 0;
  const histFailures = new Map();
  const histOpen = generation => generation === histGeneration && !$('histMask').classList.contains('hidden');
  const findRow = (r, id) => [...r.active, ...r.items].find(t => t.rowId === id);
  function endHistoryView() {
    histGeneration++;
    stopHistPoll();
    $('histList').querySelectorAll('.progress').forEach(box => {
      const previous = jobWatches.get(box.dataset.jobId)?.displaced;
      removeJobBox(box);
      if (previous && previous.generation === reviewGeneration && (!previous.options.valid || previous.options.valid())) {
        pollJob(box.dataset.jobId, previous.label, previous.key, previous.options);
      }
    });
  }
  function startRowJobs(row, host, valid, onFinished, ids = row.activeJobIds || []) {
    for (const id of new Set(ids)) {
      const job = row.jobs?.find(j => j.jobId === id) || row;
      pollJob(id, job.label || JOB_TYPE_LABEL[job.type] || '任务', host ? row.rowId : state.key,
        { host, valid, onFinished, job });
    }
  }
  function bindReviewGroup(row) {
    const generation = reviewGeneration;
    reviewGroup = row;
    const valid = () => generation === reviewGeneration && reviewGroup === row;
    const follow = async () => {
      const next = findRow(historyRows(await api('/api/history')), row.rowId);
      if (!valid() || !next) return;
      const ids = (next.activeJobIds || []).filter(id => !row.roundId || next.jobs.some(j => j.jobId === id && j.round === row.roundId));
      startRowJobs(next, null, valid, follow, ids);
    };
    startRowJobs(row, null, valid, follow);
    if (row.activeJobIds?.length) jobBarHost().scrollIntoView({ block: 'nearest' });
  }
  async function openTaskRow(row) {
    endHistoryView();
    const gen = histGeneration, valid = () => histOpen(gen);
    const list = $('histList');
    const showDetails = (reason, allowLogs) => {
      if (!valid()) return;
      list.innerHTML = '<div class="hist-detail"><strong></strong><p></p>' +
        '<button class="mini hist-retry">重试打开评审</button> <button class="mini hist-back">返回任务记录</button>' +
        '<div class="hist-jobs"></div></div>';
      list.querySelector('strong').textContent = row.mr ? 'MR !' + row.mr.iid + ' · ' + rowSnapshot(row) : row.label || '任务详情';
      list.querySelector('p').textContent = reason;
      list.querySelector('.hist-back').onclick = openHistory;
      list.querySelector('.hist-retry').onclick = async () => {
        try {
          const latest = findRow(historyRows(await api('/api/history')), row.rowId);
          if (valid()) await openTaskRow(latest || row);
        } catch (e) { if (valid()) list.querySelector('p').textContent = e.message + '，可重试连接'; }
      };
      if (!allowLogs) return;
      const host = list.querySelector('.hist-jobs');
      const follow = async () => {
        const next = findRow(historyRows(await api('/api/history')), row.rowId);
        if (!valid() || !next) return;
        startRowJobs(next, host, valid, follow, next.activeJobIds.filter(id =>
          !row.roundId || next.jobs.some(j => j.jobId === id && j.round === row.roundId)));
      };
      startRowJobs(row, host, valid, follow, row.jobIds || [row.jobId]);
    };
    if (!row.key) { showDetails('评审产物尚不可用', true); return; }
    try {
      if (row.mr) {
        if (!await loadMr(row.key, valid)) return;
      } else {
        const artifact = histLast?.items.find(it => it.key === row.key);
        if (!artifact?.repoExists) { showDetails('评审产物尚不可用', true); return; }
        await openRepoAt(artifact.repo, { valid });
        if (!valid()) return;
        if (!await finishRestoreFromHistory(artifact, { resume: false, valid })) return;
      }
      if (!valid()) return;
      closeModal($('histMask'));
      const qs = new URLSearchParams({ jobs: (row.activeJobIds || []).join(','), row: row.rowId });
      if (row.roundId) qs.set('round', row.roundId);
      history.replaceState(null, '', '#/review/' + row.key + '?' + qs);
      bindReviewGroup(row);
    } catch (e) {
      showDetails(e.status === 404 ? '评审产物尚不可用' : e.message, e.status !== 403);
    }
  }

  async function stopTaskRow(row, btn, retry) {
    const saved = retry && histFailures.get(row.rowId);
    const gen = histGeneration, attempted = new Set(), failures = new Map(), missing = new Set();
    const alreadyAttempted = id => attempted.has(id) || saved?.attempted.has(id);
    btn.disabled = true;
    stopHistPoll();
    histRequest++;
    const cancelable = row.cancelableJobIds || [row.jobId];
    const rounds = saved?.rounds || new Set((row.jobs || [])
      .filter(j => cancelable.includes(j.jobId) && j.round).map(j => j.round));
    let ids = saved ? cancelable.filter(id => saved.ids.has(id)) : cancelable;
    let refreshError = '';
    try {
      for (;;) {
        for (const id of new Set(ids)) {
          if (attempted.has(id)) continue;
          attempted.add(id);
          try { await api('/api/job/cancel', { id }); }
          catch (e) {
            if (e.status === 404) missing.add(id);
            else failures.set(id, e.message);
          }
        }
        const latest = historyRows(await api('/api/history'));
        const next = latest.active.find(j => j.rowId === row.rowId);
        for (const id of missing) {
          if (next?.cancelableJobIds?.includes(id)) failures.set(id, '任务仍在进行，停止未受理');
        }
        const jobs = new Map((next?.jobs || []).map(j => [j.jobId, j]));
        ids = (next?.cancelableJobIds || []).filter(id => {
          if (alreadyAttempted(id)) return false;
          const job = jobs.get(id);
          // 旧服务端只有轮次；新协议能区分真正的后继和同轮迟到的独立任务。
          return Array.isArray(job?.ancestorJobIds) ? job.ancestorJobIds.some(alreadyAttempted) : rounds.has(job?.round);
        });
        if (!ids.length) break;
      }
    } catch (e) { refreshError = e.message; }
    if (failures.size || refreshError) {
      const messages = [...failures].map(([id, why]) => id + ' · ' + why);
      if (refreshError) messages.push(refreshError);
      histFailures.set(row.rowId, { text: '未受理或未确认：' + messages.join('、'), rounds,
        attempted: new Set([...(saved?.attempted || []), ...attempted]), ids: new Set(failures.keys()) });
    } else histFailures.delete(row.rowId);
    toast(histFailures.get(row.rowId)?.text || '已请求停止');
    if (histOpen(gen)) await refreshHistory();
  }
  function renderHistoryModal(r) {
    histLast = r || null;
    const list = $('histList');
    const filter = $('histInstance'), selected = filter.value;
    const choices = new Map([...r.items, ...r.active].filter(it => it.mr?.instanceId)
      .map(it => [it.mr.instanceId, taskInstanceLabel(it.mr)]));
    filter.innerHTML = '<option value="">全部实例</option>' + [...choices].map(([id, name]) =>
      `<option value="${esc(id)}">${esc(name)}</option>`).join('');
    filter.value = choices.has(selected) ? selected : '';
    $('histInstanceFilter').classList.toggle('hidden', choices.size < 2 && !filter.value);
    filter.onchange = () => renderHistoryModal(r);
    const matches = it => !filter.value || it.mr?.instanceId === filter.value;
    const items = r.items.filter(matches), active = r.active.filter(matches);
    renderHistGate(r && r.gate);
    if (!items.length && !active.length) {
      list.innerHTML = '<div class="empty">还没有任务记录。加载仓库并查看差异后，这里会自动出现。</div>';
      return;
    }
    const html = [];
    if (active.length) {
      // 提示只在真有排队时才写：一个都没有却讲「位置会前进」，等于废话占地方
      const hasQueued = active.some(t => t.status === 'queued');
      html.push(`<div class="task-sec"><span class="task-sec-title">进行中 · ${active.length}</span>` +
        (hasQueued ? '<span class="task-sec-hint">排队中的位置会随前面的任务完成自动前进</span>' : '') + '</div>');
      active.forEach(t => html.push(taskItemHtml(t)));
    }
    if (items.length) {
      html.push(`<div class="task-sec"><span class="task-sec-title">已完成 · ${items.length}</span></div>`);
      html.push(items.map((it, i) => histItemHtml(it, i)).join(''));
    }
    list.innerHTML = html.join('');
    // 停止任务：走既有的 /api/job/cancel（运行中的会在文件间优雅停下，不留半截产物）
    list.querySelectorAll('.task-item').forEach((el, i) => {
      const row = active[i];
      el.onclick = () => openTaskRow(row);
      el.onkeydown = ev => {
        if (ev.target !== el || ev.key !== 'Enter') return;
        ev.preventDefault();
        openTaskRow(row);
      };
      const stop = el.querySelector('.task-stop');
      if (stop) stop.onclick = ev => { ev.stopPropagation(); stopTaskRow(row, stop); };
      const retry = el.querySelector('.task-retry-stop');
      if (retry) retry.onclick = ev => { ev.stopPropagation(); stopTaskRow(row, retry, true); };
    });
    // v2.15.52：删除一条历史 —— 先问一句（说清删什么），再调既有 /api/store/clear
    list.querySelectorAll('.hist-del').forEach(btn => {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();                     // 不要顺带触发整行的「恢复」
        const item = btn.closest('.hist-item');
        const it = item ? items[Number(item.getAttribute('data-idx'))] : null;
        if (!it) return;
        const name = it.repo ? it.repo.split(/[/\\]/).filter(Boolean).pop() : '(未知仓库)';
        const okDel = confirm('删除这条历史？\n\n' + name + '：' + (it.base || '?') + ' → ' + (it.target || '?') +
          '\n\n会删除这条记录里的 AI 说明、检查发现、评论与流程图，无法恢复。其它历史不受影响。');
        if (!okDel) return;
        btn.disabled = true;
        try {
          await api('/api/store/clear', { key: it.key });
          item.remove();
          toast('已删除这条历史');
          if (!list.querySelector('.hist-item') && !list.querySelector('.task-item')) {
            list.innerHTML = '<div class="empty">还没有任务记录。加载仓库并查看差异后，这里会自动出现。</div>';
          }
        } catch (e) {
          btn.disabled = false;
          toast('删除失败：' + (e.message || e));
        }
      });
    });
    // T02：点「打开 MR」只打开链接，不触发整行「恢复评审」
    list.querySelectorAll('.mr-link').forEach(a => {
      a.addEventListener('click', (ev) => ev.stopPropagation());
    });
    list.querySelectorAll('.hist-item').forEach(el => {
      el.addEventListener('click', () => {
        const it = items[+el.dataset.idx];
        if (it && (it.mr || (!it.key && it.jobs))) { openTaskRow(it.rowId ? it : { ...it, rowId: it.key }); return; }
        const src = (it && it.source && it.source.src === 'git') ? 'git' : 'local';
        // BugFix：MR 产物没有本地 repo 路径，不能只看 repoExists（恒 false 会让整行永远不可点）
        const isMrRepo = /^gitlab-mr:/.test(String((it && it.repo) || ''));
        const canRestore = it && (isMrRepo || it.repoExists || (src === 'git' && !!(it.source && it.source.gitUrl)));
        if (!canRestore) return;
        stopHistPoll();
        closeModal($('histMask'));
        restoreFromHistory(it);
      });
    });
  }
  async function refreshHistory() {
    const list = $('histList');
    const gen = histGeneration, request = ++histRequest;
    let r;
    try { r = historyRows(await api('/api/history')); }
    catch (e) {
      if (!histOpen(gen) || request !== histRequest) return;
      stopHistPoll();
      list.innerHTML = '<div class="empty">读取失败：' + esc(e.message) + ' <button class="mini">重新连接</button></div>';
      list.querySelector('button').onclick = refreshHistory;
      return;
    }
    if (!histOpen(gen) || request !== histRequest) return;
    renderHistoryModal(r);
    // 有任务在跑/排队时每 3 秒刷一次：进度与排队位置要能自己往前走（用户不该反复重开窗口）
    const busy = ((r && r.active) || []).length > 0;
    stopHistPoll();
    if (busy) histTimer = setTimeout(refreshHistory, 3000);
  }
  async function openHistory() {
    const list = $('histList');
    endHistoryView();
    list.innerHTML = '<div class="empty">读取中…</div>';
    applySavedHistModalSize();
    if ($('histMask').classList.contains('hidden')) openModal($('histMask'));
    await refreshHistory();
  }

  // 分支下拉回填 + 重新看差异（历史恢复的最后一步，git/local 共用）
  async function finishRestoreFromHistory(it, options) {
    const baseEl = $('baseBranch'), targetEl = $('targetBranch');
    // v2.9.5 起分支控件是 input + datalist（不再是 select）。原先这里用 sel.options 判断
    // 「分支是否存在」，对 input 来说 options 恒为 undefined → 条件永远不成立 → 分支停在
    // 仓库默认值（main → 当前分支），表现为「切了历史记录，分支和 diff 都不刷新」。
    // 现在直接回填历史里的分支，再按各自 datalist 里的分支名给出「已不在仓库里」的提醒。
    const listValues = listId => {
      const list = $(listId);
      return list ? [...list.querySelectorAll('option')].map(o => o.value) : [];
    };
    const baseList = listValues('baseBranchOpts'), targetList = listValues('targetBranchOpts');
    const missing = [];
    if (it.base) {
      baseEl.value = it.base;
      if (baseList.length && !baseList.includes(it.base)) missing.push(it.base);
    }
    if (it.target) {
      targetEl.value = it.target;
      if (targetList.length && !targetList.includes(it.target)) missing.push(it.target);
    }
    if (!baseEl.value || !targetEl.value) {
      cfgError('这条历史记录没有记录完整的分支信息，无法恢复差异');
      return;
    }
    if (baseEl.value === targetEl.value) {
      cfgError('这条历史记录的对比基线与待评审分支相同，没有可恢复的差异');
      return;
    }
    if (!await loadDiff(options)) return false;
    toast(missing.length
      ? `已恢复到 ${it.base} → ${it.target}（注意：${missing.join(' / ')} 已不在当前仓库分支里）`
      : `已恢复到 ${it.base} → ${it.target}`);
    return true;
  }

  // v2.5：从历史恢复 —— git 来源先更新代码（目录还在就 fetch，被删了就按原地址重新克隆），再看差异
  async function restoreFromHistory(it) {
    $('cfgMsg').textContent = '';
    const src = (it.source && it.source.src === 'git') ? 'git' : 'local';
    const source = it.source || {};
    const repo = it.repo || '';
    // BugFix：MR 产物的 repo 是逻辑标识（gitlab-mr:<projectId>!<iid>），不是磁盘路径 ——
    // 不能走下面的「仓库路径是否存在」校验，也不能把伪路径回填进 repoPath；
    // 它的恢复入口是 /api/gitlab/open（按产物 key 让服务端重新拉 MR diff），与打开 MR 面板同一条链路。
    const isMrRepo = /^gitlab-mr:/.test(String(repo));
    if (isMrRepo) {
      if (!it.key) { cfgError('这条 MR 历史记录缺少产物 key，无法恢复'); return; }
      // /api/gitlab/open 不返回 base/target，这里用历史里的分支名回填输入框，
      // 让状态行的「base → target」（refreshRepoCtx 的回退取值）显示真实分支而不是残留值
      if (it.base) $('baseBranch').value = it.base;
      if (it.target) $('targetBranch').value = it.target;
      try {
        await loadMr(it.key);
      } catch (e) { cfgError(e.message || String(e)); }
      return;
    }

    // 先把来源信息回填到配置区：后续 /api/diff 才能继续持久化完整 source
    setSrc(src, { persist: false });
    $('repoPath').value = repo;
    $('gitUrl').value = source.gitUrl || '';
    $('workspacePath').value = source.codeDir || '';
    state.wsState = null;

    if (src !== 'git') {
      if (!it.repoExists) { cfgError('仓库路径不存在：' + repo); return; }
      try {
        await openRepoAt(repo);
        await finishRestoreFromHistory(it);
      } catch (e) { cfgError(e.message); }
      return;
    }

    // git 来源：仓库目录还在 → 只刷新远端分支元数据，不改动工作区文件
    if (it.repoExists) {
      try {
        const r = await api('/api/repo/fetch', { repo });
        pollClone(r.jobId, repo, '远端更新', '远端更新已拉取，分支列表已刷新。',
          () => finishRestoreFromHistory(it));
      } catch (e) { cfgError(e.message); }
      return;
    }

    // git 来源：目录被删了 → 按历史里的 git 地址重新克隆到原代码目录
    const gitUrl = String(source.gitUrl || '').trim();
    if (!gitUrl) {
      cfgError('仓库目录已不存在，且历史里没有 git 地址，无法重新拉取：' + repo);
      return;
    }
    try {
      const payload = { gitUrl };
      if (source.codeDir) payload.workspace = source.codeDir;
      const r = await api('/api/repo/prepare', payload);
      pollClone(r.jobId, r.path, r.name,
        '已从 git 重新拉取到 <code>' + esc(r.path) + '</code>，正在恢复分支与差异…',
        () => finishRestoreFromHistory(it));
    } catch (e) {
      if (e.code === 'EXISTS' && e.data && e.data.path) {
        try {
          await openRepoAt(e.data.path);
          await finishRestoreFromHistory(it);
        } catch (err) { cfgError(err.message); }
      } else cfgError(e.message);
    }
  }

  async function refreshStore() {
    const generation = reviewGeneration;
    try {
      const store = await api('/api/store?key=' + state.key);
      if (generation !== reviewGeneration) return;
      state.store = store;
      state.storeError = null;             // 读取成功：清掉上次的失败标记
    } catch (e) {
      // v2.6.30：失败要留痕（reviewMeta 显示「产物读取失败，点击重试」），不能伪装成「没有产物」
      if (generation !== reviewGeneration) return;
      state.store = null;
      state.storeError = e;
    }
    state.threads = (state.store && state.store.threads) || {};
    loadSelThreads();
    // v2.16.0：刷新页面 / 回到这个评审后，把上次检查的失败账目从落盘 meta.findingsFailures 恢复出来
    hydrateFindingsFailureFromMeta();
    syncActionAvailability();
    // v2.14.0：产物刷新后同步刷新走读旅程（生成任务跑完 → pollJob → refreshStore，抽屉内容自动到位）
    jrOnStoreReady();
  }

  // 产物读取失败后的重试：重新拉取并全量刷新依赖产物的 UI
  async function retryStore() {
    if (!state.key) return;
    state.storeError = null;
    $('reviewMeta').textContent = '正在读取产物…';
    await refreshStore();
    updateCoverage(); renderFileList(); updateReviewBar({});
    renderFindingsPanelIfOpen();
  }

  function coveredHunkIds() {
    const fromStore = state.store && state.store.hunks ? Object.keys(state.store.hunks) : [];
    // v2.15.3：任务进行中，服务端已逐文件落盘但 state.store 还是旧的 —— 用轮询到的实时集合补上，
    // 否则「进度条说这个文件生成了，鼠标放上去却没有说明」。
    const live = state.coveredIds ? [...state.coveredIds] : [];
    return new Set([...fromStore, ...live]);
  }

  // v2.15.3：边跑边点亮 —— 只拉「哪些 id 有说明了」（几 KB），正文悬停时再按需取
  let liveCovAt = 0;
  async function syncLiveCoverage(force) {
    if (!state.key) return 0;
    const now = Date.now();
    // v2.27：节流必须**小于**任务轮询间隔（1200ms），否则每隔一次轮询才真的拉一次数据 ——
    // 并行度提升后（默认 3 路）多个文件几乎同时完成，可用窗口只有 1~2 秒，
    // 隔一次才采样就会稳定错过「部分落盘」的中间态（实测：一次都没点亮过）。
    // 这里取 800ms：比轮询密一点，能保证每次轮询都能拿到新数据，又不会把接口打爆。
    if (!force && now - liveCovAt < 800) return 0;
    liveCovAt = now;
    let r;
    const generation = reviewGeneration;
    try { r = await api('/api/store/covered?key=' + state.key); } catch (e) { return 0; }
    if (generation !== reviewGeneration) return 0;
    const ids = (r && r.ids) || [];
    const before = coveredHunkIds().size;
    state.coveredIds = new Set(ids);
    const after = coveredHunkIds().size;
    if (after !== before) scheduleLiveUi();
    return after - before;
  }

  // 合并刷新：每完成一个文件就全量重绘一次覆盖率，几千处的任务会把主线程拖住
  // （updateCoverage 会遍历所有块与行）。这里最多 1.2s 刷一次，够快也不卡。
  let liveUiTimer = null, liveUiAt = 0;
  function scheduleLiveUi() {
    if (liveUiTimer) return;
    const run = () => {
      liveUiTimer = null;
      liveUiAt = Date.now();
      updateCoverage();      // 行右缘/文件标题的「x/y 处已有说明」
      renderFileList();      // 左侧文件树的计数
      updateReviewBar({});   // 顶部「已覆盖 N 处」
    };
    // 距上次刷新够久就立刻刷（第一处完成要立刻可见），否则排到 1.2s 后再刷（合并高频变化）
    const wait = Math.max(0, 1200 - (Date.now() - liveUiAt));
    liveUiTimer = setTimeout(run, wait);
  }

  // 悬停时按需取单条说明（生成进行中还没整份刷新时用）
  async function ensureHunkPreview(id) {
    if (state.store && state.store.hunks && state.store.hunks[id]) return true;
    if (!state.store) {                        // 完全没产物：整份拉一次（之后就走单条）
      await refreshStore();
      if (state.store && state.store.hunks && state.store.hunks[id]) return true;
    }
    try {
      const r = await api('/api/store/hunk?key=' + state.key + '&id=' + id);
      if (!state.store.hunks) state.store.hunks = {};
      if (r.hunk) state.store.hunks[id] = r.hunk;
      if (r.context) { state.store.contexts = state.store.contexts || {}; state.store.contexts[id] = r.context; }
      if (r.flowchart) { state.store.flowcharts = state.store.flowcharts || {}; state.store.flowcharts[id] = r.flowchart; }
      return !!r.hunk;
    } catch (e) { return false; }
  }

  // ---------- 成本评估 ----------
  async function refreshEstimate(paths) {
    if (!state.key) { state.estimate = null; state.estimateError = null; return; }
    const mr = mrPayload();
    try {
      state.estimate = await api('/api/estimate', {
        repo: state.repo, base: state.base, target: state.target,
        paths: paths || null, useKb: state.useKb,
        // MR 态 repo 是逻辑标识（gitlab-mr:<pid>!<iid>），必须带 mr 才能估出成本
        ...(mr ? { mr } : {})
      });
      state.estimateError = null;
    } catch (e) {
      // v2.6.30：预估读取失败同样如实展示（genEstimate 位置给重试入口），不再静默当成无预估
      state.estimate = null;
      state.estimateError = e;
    }
    updateEstimateLabel();
  }

  function updateEstimateLabel() {
    const el = $('genEstimate');
    el.textContent = '';
    el.title = '';
    if (state.estimateError) {
      const chip = document.createElement('span');
      chip.className = 'retry-hint';
      chip.textContent = '预估读取失败，点击重试';
      chip.title = (state.estimateError && state.estimateError.message) || String(state.estimateError);
      chip.addEventListener('click', retryEstimate);
      el.appendChild(chip);
      return;
    }
    const e = state.estimate;
    if (!e || !e.fileCount) return;
    el.textContent = `≈输入 ${fmtTok(e.totalIn)} / 输出 ${fmtTok(e.totalOut)} token · 约 ¥${e.estCost}`;
    el.title = e.priceNote;
  }

  // 预估读取失败后的重试：重新拉一次全量预估
  async function retryEstimate() {
    if (!state.key) return;
    state.estimateError = null;
    await refreshEstimate();
  }

  // ---------- 文件树 ----------
  $('fileFilter').addEventListener('input', e => {
    state.filter = e.target.value.trim();
    renderFileList();
  });

  function buildTree(entries) {
    const root = { dirs: new Map(), files: [] };
    for (const ent of entries) {
      const parts = ent.path.split('/');
      let node = root;
      for (let d = 0; d < parts.length - 1; d++) {
        if (!node.dirs.has(parts[d])) node.dirs.set(parts[d], { dirs: new Map(), files: [] });
        node = node.dirs.get(parts[d]);
      }
      node.files.push(ent);
    }
    return root;
  }

  function aggCounts(node, covered) {
    let hit = 0, total = 0;
    for (const f of node.files) {
      hit += f.hunks.filter(h => covered.has(h.id)).length;
      total += f.hunks.length;
    }
    for (const c of node.dirs.values()) { const a = aggCounts(c, covered); hit += a.hit; total += a.total; }
    return { hit, total };
  }

  // v2.9.8：当前生效的排除清单 = 本仓库记住的清单（服务端 prefs，localStorage 兜底）
  // v2.14.3：条目既可以是目录（前缀匹配）也可以是单个文件（精确匹配，如仓库根下的 CLAUDE.md）。
  //          加一层按「原始字符串」索引的缓存 —— diff 渲染时每个文件都要判一次，几千文件下
  //          逐次读 localStorage + split 会明显拖慢首屏。
  // v2.19（T03b）：不再并上 settings.genSkipDirs（全局默认已废，口径改为「本次比对」）。
  let skipListCache = { sig: null, list: [] };
  function skipDirList() {
    const list0 = readSkipMem(state.repo);
    const sig = String(state.repo || '') + '\u0000' + list0.join(',');
    if (skipListCache.sig === sig) return skipListCache.list;
    const list = [...new Set(list0)];
    skipListCache = { sig, list };
    return list;
  }
  function isExcludedFile(p) {
    const s = String(p || '');
    if (!s) return false;
    return skipDirList().some(d => s === d || s.startsWith(d + '/'));
  }
  // v2.14.3：某文件当前是否应该出现在界面上 —— 左边文件树和右边 diff 必须同一个口径
  function fileVisible(p) { return !!state.showExcluded || !isExcludedFile(p); }
  function syncEyeBtn() {
    const b = $('btnEyeSkip');
    if (!b) return;
    b.classList.toggle('active', !!state.showExcluded);
    // v2.14.4：带上数量 —— 「有几个被排除」是这排按钮里最该一眼看到的信息，
    // 放在状态文案里会把那一行撑成两行，挂在按钮上既省地方又挨着动作。
    const n = (state.files || []).filter(f => isExcludedFile(f.path)).length;
    // v2.9.9：按钮上带文字，说明「点了会发生什么」——之前只有一个图标，谁也不知道是啥
    b.textContent = (state.showExcluded ? '🙈 隐藏已排除' : '👁 显示已排除') + (n ? ` (${n})` : '');
    b.title = (state.showExcluded
      ? '当前正在显示「已排除目录」里的文件（点击隐藏它们）'
      : '当前隐藏了「排除清单」里的文件（点击显示）')
      + (n ? `\n当前有 ${n} 个文件落在排除清单里` : '\n当前没有文件被排除')
      + '\n排除清单在生成/检查确认窗或设置里配置';
  }
  function syncExpandBtn() {
    const b = $('btnExpandAll');
    if (!b) return;
    b.classList.toggle('active', !!state.openAll);
    b.textContent = state.openAll ? '折叠全部' : '全部展开';
    b.title = state.openAll ? '折叠文件树里的所有目录' : '一键展开文件树里的所有目录';
  }
  $('btnExpandAll').addEventListener('click', () => {
    state.openAll = !state.openAll;
    try { localStorage.setItem('crv_open_all', state.openAll ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
    if (!state.openAll) state.openFolders.clear();
    syncExpandBtn();
    renderFileList();
  });
  // v2.14.3：排除清单变了 → 立刻让左右两侧回到同一口径（不必等下一次比对/刷新）
  function resyncSkipView() {
    if (!state.files.length) return;
    if (!state.showExcluded && state.activePath && isExcludedFile(state.activePath)) {
      state.activePath = '';                                  // 打开的文件被藏了，别把高亮留在不存在的行上
      if (card) card.classList.add('hidden');                 // 说明卡锚点随 DOM 一起被清掉
    }
    const sc = getScroller();
    const y = sc ? sc.scrollTop : 0;
    state.switching = true;
    renderFileList();
    renderDiff();
    if (sc) sc.scrollTop = y;
    setTimeout(() => { state.switching = false; }, 350);
  }

  // v2.14.3：👁 切换 = 左右联动切换。之前只重绘文件树，右侧 diff 照旧渲染 →
  // 「左边已经隐藏排除目录，右侧 diff 里还在」。现在两侧统一走 fileVisible()。
  function toggleExcluded(force) {
    state.showExcluded = (typeof force === 'boolean') ? force : !state.showExcluded;
    try { localStorage.setItem('crv_show_excluded', state.showExcluded ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
    syncEyeBtn();
    resyncSkipView();
  }
  $('btnEyeSkip').addEventListener('click', () => {
    toggleExcluded();
    toast(state.showExcluded ? '已显示排除目录里的文件（半透明标记）' : '已隐藏排除目录里的文件');
  });

  let treeRowSeq = 0;   // v2.13.0：每次重绘重置，给树行分配稳定的 DOM id（aria-activedescendant 用）
  function renderFileList() {
    const covered = coveredHunkIds();
    const listEl = $('fileTree');
    treeRowSeq = 0;
    // v2.7.0：重建前记住滚动位置，下一帧恢复 —— 否则点文件、筛文件、展开目录后文件树会跳回顶部
    const keepTop = listEl.scrollTop;
    listEl.innerHTML = '';
    const q = state.filter.toLowerCase();
    const matched = state.files
      .map((f, i) => ({ path: f.path, i, hunks: f.hunks }))
      .filter(e => !q || e.path.toLowerCase().includes(q));
    // v2.9.8：默认隐藏「已排除目录」里的文件；👁 打开时显示（半透明 + 「已排除」徽章）
    const excluded = matched.filter(e => isExcludedFile(e.path));
    const entries = state.showExcluded ? matched : matched.filter(e => !isExcludedFile(e.path));
    // v2.14.4：脚注改成左对齐单行 —— 原来借 .empty 的居中样式，在窄栏里被折成两行居中，很散
    const note = excluded.length && !state.showExcluded
      ? `<div class="ft-note" title="这些文件落在排除清单里，已从文件树与右侧 diff 隐藏；点上方「👁 显示已排除」可临时查看">已隐藏 ${excluded.length} 个文件 · 点上方 👁 显示</div>`
      : '';
    if (!entries.length) {
      // v2.6.30：区分两种「空」——筛选把文件筛没了 vs 本次比对本来就没有差异（后者 diff 区有完整空状态）
      listEl.innerHTML = note + '<div class="empty">' + (state.files.length ? '无匹配文件' : '本次比对没有差异') + '</div>';
      syncTreeFocus();
      return;
    }
    const tree = buildTree(entries);
    // v2.9.9：q（搜索）或「全部展开」都强制展开所有目录
    renderTreeNode(tree, 0, listEl, '', covered, !!q || !!state.openAll);
    if (note) listEl.insertAdjacentHTML('beforeend', note);
    syncTreeFocus();
    if (keepTop) requestAnimationFrame(() => { listEl.scrollTop = keepTop; });
  }

  const FST_LABEL = { A: '新增', M: '修改', D: '删除', R: '重命名' };
  // v2.2：文件状态徽章（git 的 A/M/D/R；R 带旧路径提示）
  function stBadgeHTML(f) {
    const st = f.status || '';
    if (!FST_LABEL[st]) return '';
    const tip = st === 'R' && f.oldPath ? `${FST_LABEL[st]}（原路径：${f.oldPath}）` : FST_LABEL[st];
    return `<span class="fst st-${st}" title="${esc(tip)}">${st}</span>`;
  }

  // v2.7.0：后端标记了 skipped 的文件（二进制改动 / 仅权限变更）没有可评审的文本差异。
  // 契约未就绪时 f.skipped 为空 → 不渲染任何东西（静默跳过）。
  const SKIP_LABEL = { binary: '二进制改动', 'mode-only': '仅权限变更' };
  function skipText(f) {
    if (!f || !f.skipped) return '';
    return SKIP_LABEL[f.skipped] || String(f.skipped);
  }
  function skipBadgeHTML(f) {
    const why = skipText(f);
    if (!why) return '';
    return `<span class="skip-badge" style="background:var(--bg);color:var(--muted);border:1px solid var(--border)"` +
      ` title="该文件没有可评审的文本差异（${esc(why)}），已跳过">已跳过（${esc(why)}）</span>`;
  }

  function renderTreeNode(node, depth, container, prefix, covered, forceOpen) {
    const dirs = [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [name, child] of dirs) {
      const key = prefix + name;
      const open = forceOpen || state.openFolders.has(key);
      const agg = aggCounts(child, covered);
      const row = document.createElement('div');
      row.className = 'titem dir';
      row.style.paddingLeft = (8 + depth * 14) + 'px';
      // v2.13.0：目录行也是可选中的树节点（键盘可展开/收起）
      row.dataset.tkey = 'dir:' + key;
      row.id = 'ftRow' + (treeRowSeq++);
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(depth + 1));
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
      row.innerHTML = `<span class="tw">${open ? '▾' : '▸'}</span><span class="dname">${esc(name)}/</span>` +
        `<span class="cnt ${agg.hit ? '' : 'none'}">${agg.hit}/${agg.total}</span>`;
      row.addEventListener('click', () => {
        state.treeFocusKey = row.dataset.tkey;
        if (state.openFolders.has(key)) state.openFolders.delete(key); else state.openFolders.add(key);
        renderFileList();
        focusTreeContainer();
      });
      container.appendChild(row);
      if (open) renderTreeNode(child, depth + 1, container, key + '/', covered, forceOpen);
    }
    for (const ent of node.files.sort((a, b) => a.path.localeCompare(b.path))) {
      const f = state.files[ent.i];
      const hit = f.hunks.filter(h => covered.has(h.id)).length;
      const row = document.createElement('div');
      row.className = 'titem file';
      row.style.paddingLeft = (8 + (depth + 1) * 14) + 'px';
      const ex = isExcludedFile(f.path);
      row.title = f.path + (ex ? '\n（已排除：命中跳过目录）' : '');
      row.dataset.path = f.path;
      row.dataset.i = String(ent.i);
      // v2.13.0：键盘焦点与「当前打开」分开——active 是打开的文件，kb 是键盘所在行
      row.dataset.tkey = 'file:' + f.path;
      row.id = 'ftRow' + (treeRowSeq++);
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(depth + 2));
      if (state.activePath === f.path) { row.classList.add('active'); row.setAttribute('aria-current', 'true'); }
      if (ex) row.classList.add('excluded');
      row.innerHTML = `<span class="fname">${esc(f.path.split('/').pop())}</span>` +
        stBadgeHTML(f) +
        skipBadgeHTML(f) +
        (ex ? '<span class="excl-badge">已排除</span>' : '') +
        `<span class="cnt ${hit ? '' : 'none'}">${hit}/${f.hunks.length}</span>`;
      row.addEventListener('click', () => {
        state.treeFocusKey = row.dataset.tkey;
        scrollToFile(ent.i, row);
        focusTreeContainer();
        syncTreeFocus();     // 点击即把键盘焦点行挪过来，接着按 j/k 从这里继续
      });
      container.appendChild(row);
    }
  }

  function scrollToFile(i, row) {
    document.querySelectorAll('#fileTree .titem').forEach(x => {
      x.classList.remove('active');
      x.removeAttribute('aria-current');
    });
    row.classList.add('active');
    row.setAttribute('aria-current', 'true');
    state.activePath = state.files[i].path;
    state.pendingScroll = state.files[i].path;   // 加载完成后重新对齐
    scheduleLoad(i);                 // 懒加载：点文件树即刻拉这块差异
    const block = document.getElementById('fb-' + i);
    if (block) block.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ---------- v2.13.0：文件树键盘导航（树内 j/k 选文件，树外 j/k 跳改动处） ----------
  // 设计：整棵树只有一个 Tab 停靠点（#fileTree tabindex=0），焦点在树上时用 roving 的 .kb 行
  // 表示当前行，并通过 aria-activedescendant 交给读屏。树行重绘频繁（点目录/筛选/生成完成），
  // 所以焦点不放在行上，而是按 treeFocusKey 在重绘后恢复。
  function treeRows() {
    const el = $('fileTree');
    return el ? [...el.querySelectorAll('.titem')] : [];
  }
  function kbdRow() {
    const el = $('fileTree');
    return el ? el.querySelector('.titem.kb') : null;
  }
  function focusTreeContainer() {
    const el = $('fileTree');
    if (!el) return;
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
  }
  // 重绘后按 treeFocusKey 找回焦点行；找不到就退到「当前打开的文件 → 第一个文件 → 第一行」
  function syncTreeFocus() {
    const el = $('fileTree');
    if (!el) return;
    const rows = treeRows();
    if (!rows.length) {
      state.treeFocusKey = null;
      el.removeAttribute('aria-activedescendant');
      return;
    }
    let row = state.treeFocusKey ? rows.find(r => r.dataset.tkey === state.treeFocusKey) : null;
    if (!row && state.activePath) row = rows.find(r => r.classList.contains('file') && r.dataset.path === state.activePath);
    if (!row) row = rows.find(r => r.classList.contains('file')) || rows[0];
    rows.forEach(r => r.classList.remove('kb'));
    row.classList.add('kb');
    state.treeFocusKey = row.dataset.tkey;
    el.setAttribute('aria-activedescendant', row.id);
  }
  // 把键盘焦点移到某一行（滚动到可视范围内，但不抢滚动容器的滚动位置）
  function focusTreeRow(row) {
    if (!row) return;
    const rows = treeRows();
    rows.forEach(r => r.classList.remove('kb'));
    row.classList.add('kb');
    state.treeFocusKey = row.dataset.tkey;
    const el = $('fileTree');
    if (el) el.setAttribute('aria-activedescendant', row.id);
    try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
  }
  function activateTreeRow(row) {
    if (!row) return;
    if (row.classList.contains('dir')) {
      const key = row.dataset.tkey.replace(/^dir:/, '');
      state.treeFocusKey = row.dataset.tkey;
      if (state.openFolders.has(key)) state.openFolders.delete(key); else state.openFolders.add(key);
      renderFileList();
      focusTreeContainer();
      return;
    }
    const i = Number(row.dataset.i);
    if (Number.isInteger(i) && state.files[i]) {
      scrollToFile(i, row);
      focusTreeContainer();
    }
  }
  (function initTreeKeyboard() {
    const el = $('fileTree');
    if (!el) return;
    el.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const rows = treeRows();
      if (!rows.length) return;
      const cur = kbdRow();
      const at = cur ? rows.indexOf(cur) : -1;
      const move = to => {
        const t = rows[Math.max(0, Math.min(rows.length - 1, to))];
        if (t && t !== cur) focusTreeRow(t);
        if (t) e.preventDefault();
      };
      switch (e.key) {
        case 'j': case 'J': case 'ArrowDown': move(at + 1); return;
        case 'k': case 'K': case 'ArrowUp': move(at - 1); return;
        case 'Home': move(0); return;
        case 'End': move(rows.length - 1); return;
        case 'ArrowRight': case 'ArrowLeft': {
          // 只对目录行有意义：右键展开、左键收起（文件行不吞键，交给浏览器）
          if (!cur || !cur.classList.contains('dir')) return;
          const key = cur.dataset.tkey.replace(/^dir:/, '');
          const open = cur.getAttribute('aria-expanded') === 'true';
          const want = e.key === 'ArrowRight';
          if (open === want) return;
          e.preventDefault();
          state.treeFocusKey = cur.dataset.tkey;
          if (want) state.openFolders.add(key); else state.openFolders.delete(key);
          renderFileList();
          return;
        }
        case 'Enter': case ' ': {
          if (!cur) return;
          e.preventDefault();
          activateTreeRow(cur);
          return;
        }
        default: return;
      }
    });
    // 树内打字（没有输入框的场景）不应误触发页面级快捷键：由上面的 handler 处理，这里只做兜底
    el.addEventListener('focus', () => { if (!kbdRow()) syncTreeFocus(); });
  })();

  function renderAll() {
    // 重渲染时保住已打开的说明卡片（生成完成、复用产物后不丢）
    const cardOpen = card && !card.classList.contains('hidden') && state.currentHunkId;
    state.switching = true;
    renderFileList();
    renderDiff();
    if (cardOpen) reanchorCard();
    setTimeout(() => { state.switching = false; }, 350);
  }

  // ---------- diff 渲染 ----------
  function parseHeader(h) {
    const m = /^@@\s*-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?/.exec(h);
    return m ? { os: +m[1], oc: m[2] !== undefined ? +m[2] : 1, ns: +m[3], nc: m[4] !== undefined ? +m[4] : 1 }
             : { os: 1, oc: 1, ns: 1, nc: 1 };
  }

  function setViewMode(mode) {
    if (mode === state.viewMode && state.files.length) {
      // 首次初始化时也要同步按钮态，但不重渲染
      $('vmUnified').classList.toggle('active', mode === 'unified');
      $('vmSplit').classList.toggle('active', mode === 'split');
      return;
    }
    state.viewMode = mode;
    localStorage.setItem('dw_view', mode);
    $('vmUnified').classList.toggle('active', mode === 'unified');
    $('vmSplit').classList.toggle('active', mode === 'split');
    if (!state.files.length) { renderDiff(); return; }

    // 无损切换：保住滚动位置、展开状态、当前文件高亮与已打开的说明卡片
    const sc = getScroller();          // 读写都用真实滚动容器（main），否则视图切换会莫名回到顶部
    const y = sc.scrollTop;
    const cardOpen = !card.classList.contains('hidden') && state.currentHunkId;
    state.switching = true;
    renderDiff();
    sc.scrollTop = y;
    if (cardOpen) reanchorCard();
    setTimeout(() => { state.switching = false; }, 350);
  }
  $('vmUnified').addEventListener('click', () => setViewMode('unified'));
  $('vmSplit').addEventListener('click', () => setViewMode('split'));

  // ---------- 懒加载：文件差异按需拉取（大 diff 首屏只渲染占位块） ----------
  const fileObserver = ('IntersectionObserver' in window)
    ? new IntersectionObserver(entries => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          fileObserver.unobserve(en.target);
          scheduleLoad(Number(en.target.dataset.fi));
        }
      }, { rootMargin: '800px 0px' })
    : null;
  let flushTimer = null;
  const pendingLoads = new Set();
  const LOAD_BATCH = 12;          // 一次请求最多带多少个文件
  const LOAD_CONCURRENCY = 3;     // 同时在飞的请求数
  let inflight = 0;

  function scheduleLoad(i) {
    const f = state.files[i];
    // v2.7.0：被跳过的文件（二进制 / 仅权限变更）没有文本差异可拉，别浪费一次请求
    if (!f || f.skipped || state.fileCache.has(f.path) || state.fileLoading.has(f.path)) return;
    pendingLoads.add(i);
    const ph = document.querySelector('#fb-' + i + ' .file-ph');
    if (ph) {
      ph.classList.add('loading');
      const hint = ph.querySelector('.ph-hint');
      if (hint) hint.textContent = '加载中…';
    }
    if (!flushTimer) flushTimer = setTimeout(flushLoads, 40);
  }

  async function flushLoads() {
    flushTimer = null;
    while (inflight < LOAD_CONCURRENCY && pendingLoads.size) {
      const idxs = [...pendingLoads].slice(0, LOAD_BATCH);
      idxs.forEach(i => pendingLoads.delete(i));
      const paths = [];
      const picked = [];
      for (const i of idxs) {
        const f = state.files[i];
        if (!f || state.fileCache.has(f.path) || state.fileLoading.has(f.path)) continue;
        state.fileLoading.add(f.path); paths.push(f.path); picked.push(i);
      }
      if (!paths.length) continue;
      inflight++;
      const generation = reviewGeneration;
      api('/api/files', { repo: state.repo, base: state.base, target: state.target, paths, ...(state.mr ? { key: state.key } : {}) })
        .then(r => {
          if (generation !== reviewGeneration) return;
          for (const [p, v] of Object.entries((r && r.files) || {})) state.fileCache.set(p, v.hunks);
        })
        .catch(e => {
          // v2.7.0：失败要落到占位块上（可点重试），不能只闪一条 toast 就让它永远停在「加载中…」
          if (generation !== reviewGeneration) return;
          toast('加载差异失败：' + e.message);
          for (const p of paths) state.loadErrors.add(p);
        })
        .finally(() => {
          inflight--;
          if (generation !== reviewGeneration) { if (pendingLoads.size) flushLoads(); return; }
          for (const p of paths) state.fileLoading.delete(p);
          for (const i of picked) {
            const f = state.files[i];
            if (!f) continue;
            if (state.fileCache.has(f.path)) { state.loadErrors.delete(f.path); refreshFileBlock(i); }
            else if (state.loadErrors.has(f.path)) markLoadFailed(i);
          }
          // 从文件树点过来的：加载完把目标文件对齐到顶部，避免上方块变高把它顶走
          if (state.pendingScroll && state.fileCache.has(state.pendingScroll)) {
            const idx = state.files.findIndex(f => f.path === state.pendingScroll);
            const b = idx >= 0 ? document.getElementById('fb-' + idx) : null;
            if (b) b.scrollIntoView({ block: 'start' });
            state.pendingScroll = null;
          }
          if (pendingLoads.size) flushLoads();
        });
    }
  }

  // v2.14.3：右侧 diff 顶部的一条提示 —— 让「看起来少了一堆文件」有解释，并能一键显示
  function excludedNote(n) {
    const box = document.createElement('div');
    box.className = 'diff-skip-note';
    const txt = document.createElement('span');
    txt.textContent = `已按「排除目录」隐藏 ${n} 个文件（左侧文件树也不再列出它们）`;
    const btn = document.createElement('button');
    btn.className = 'mini';
    btn.textContent = '显示它们';
    btn.title = '临时显示被排除的文件（不修改排除清单）';
    btn.addEventListener('click', () => toggleExcluded(true));
    box.appendChild(txt);
    box.appendChild(btn);
    return box;
  }

  function renderDiff() {
    const view = $('diffView'); view.innerHTML = '';
    hideSelHint();                    // 旧 DOM 被清掉，选区锚点失效
    // v2.6.30：空 diff 的空状态 —— 区分「本次比对没有差异」（这里）与「筛选无结果」（文件树）。
    // 后者在差异区给完整说明 + 换分支入口，不再只 toast 一条就留下一片空白。
    if (!state.files.length) {
      const box = document.createElement('div');
      box.className = 'diff-empty';
      // v2.34.2：MR 态下「没有差异」有三种完全不同的原因，不能都用「这两个分支一模一样」解释：
      //   ① 旧产物没记录实例 + 多实例 → 平台不敢猜归属，于是**连 diff 都拉不到**（用户看到的就是
      //      一片空白，且当时界面上没有任何地方能说出「它属于哪套 GitLab」）；
      //   ② 实例已删除 → 同样拉不到；
      //   ③ 真的没有差异。
      // ①必须在这里给出出口：评审条整条是隐藏的（updateReviewBar 在 files 为空时直接 hidden），
      // 所以「选择实例」按钮不能只放在评审条上 —— 那样恰好是最需要它的场景看不见。
      const mrCur = state.mr || null;
      const mrNoInst = !!mrCur && !String(mrCur.instanceId || '').trim();
      if (mrNoInst) {
        box.innerHTML =
          '<div class="de-icon">?</div>' +
          '<div class="de-title">这份 MR 评审还没记录所属的 GitLab 实例</div>' +
          '<div class="hint">它创建于旧版本，未记录实例归属。'
          + '平台无法安全地猜它属于哪一套，所以没有去拉取差异。<br>'
          + '有写权限的用户可预览原 MR URL 与候选 URL，确认归属；无法辨认时保持未归属。</div>' +
          (roleAllows('POST /api/gitlab/import') ? '<button class="ghost" id="btnEmptyPickInst">选择实例</button>' : '');
        box.querySelector('#btnEmptyPickInst')?.addEventListener('click', () => { pickMrInstance(); });
        view.appendChild(box);
        updateLoadStat();
        return;
      }
      box.innerHTML =
        '<div class="de-icon">✓</div>' +
        '<div class="de-title">这两个分支没有差异</div>' +
        '<div class="hint">base 与 target 的内容完全一致，没有可评审的改动。</div>' +
        '<button class="ghost" id="btnEmptySwitch">换个 base / target</button>';
      box.querySelector('#btnEmptySwitch').addEventListener('click', () => {
        // 展开配置区并聚焦 base 下拉，让用户直接换一对分支重新比对
        setFold('cfg', false);
        const sel = $('baseBranch');
        if (sel) sel.focus();
        const cfg = $('cfgSection');
        if (cfg) cfg.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      view.appendChild(box);
      updateLoadStat();
      return;
    }
    // v2.14.3：与左侧文件树同一口径 —— 排除清单里的文件默认不渲染。
    // 注意 i 始终是 state.files 的下标（fb-<i> / 懒加载 / 跳转都靠它），不能压缩成新数组。
    const shown = [];
    let hiddenN = 0;
    state.files.forEach((f, i) => { if (fileVisible(f.path)) shown.push(i); else hiddenN++; });
    if (!shown.length) {
      const box = document.createElement('div');
      box.className = 'diff-empty';
      box.innerHTML =
        '<div class="de-icon">🙈</div>' +
        '<div class="de-title">本次改动全部落在「排除目录」里</div>' +
        `<div class="hint">${state.files.length} 个文件按当前排除清单被隐藏，所以这里没有可看的改动。` +
        '（排除清单位于生成/检查确认窗或设置里）</div>' +
        '<button class="ghost" id="btnEmptyShowExcl">显示这些文件</button>';
      box.querySelector('#btnEmptyShowExcl').addEventListener('click', () => toggleExcluded(true));
      view.appendChild(box);
      updateLoadStat();
      return;
    }
    if (hiddenN) view.appendChild(excludedNote(hiddenN));
    for (const i of shown) view.appendChild(renderFileBlock(i));
    bindHover();
    updateLoadStat();
  }

  function renderFileBlock(i) {
    const f = state.files[i];
    const covered = coveredHunkIds();
    const hit = f.hunks.filter(h => covered.has(h.id)).length;
    const block = document.createElement('div');
    block.className = 'file-block'; block.id = 'fb-' + i;
    block.dataset.path = f.path;      // 划词分析用它反查文件路径
    block.dataset.fi = i;
    // v2.14.3：👁「显示已排除」时这些文件也会出现在 diff 里 —— 半透明 + 徽章，别和正常文件混淆
    const exFile = isExcludedFile(f.path);
    if (exFile) block.classList.add('is-excluded');
    const skipWhy = skipText(f);
    const title = document.createElement('div');
    title.className = 'file-title';
    title.innerHTML = `<span class="ft-path">${esc(f.path)}</span>` +
      stBadgeHTML(f) +
      skipBadgeHTML(f) +
      (exFile ? '<span class="excl-badge">已排除</span>' : '') +
      (skipWhy ? '<span class="covered">无可评审的文本差异</span>'
               : `<span class="covered">${hit ? `${hit}/${f.hunks.length} 处已有 AI 说明` : '暂无 AI 说明'}</span>`) +
      `<span class="spacer"></span>` +
      // v2.9.8：md / html 改动可预览（右上角），Markdown 里的 mermaid 会画成图
      (previewKind(f.path) && f.status !== 'D'
        ? `<button class="mini" data-preview="${esc(f.path)}" title="预览渲染效果（${previewKind(f.path) === 'md' ? 'Markdown，含 Mermaid' : 'HTML'}）">预览</button>`
        : '') +
      (skipWhy ? '' :
        // BugFix(MR 生成)：MR 态也能单文件生成（请求体带 mr，服务端拉源码后走同一链路）——
        // 这里曾按 state.mr 输出 disabled + 「需本地仓库」的错误解释，与说明卡上的 #btnGenFile
        // 口径分裂（同一功能两个入口，一个能点一个不能点），现已统一。
        `<button class="mini" data-gen-file="${esc(f.path)}" title="按当前模型/agent 配置重建这个文件的说明与流程图（覆盖旧产物，成本最小）">仅生成此文件</button>`);
    block.appendChild(title);

    // v2.7.0：被跳过的文件（二进制改动 / 仅权限变更）不能留一片空白 —— 明确说明为什么没有代码可看
    if (skipWhy) {
      const note = document.createElement('div');
      note.className = 'skipped-note';
      note.textContent = `已跳过（${skipWhy}）：git 没有提供可逐行对照的文本差异，因此这里没有可评审的改动。`;
      block.appendChild(note);
      return block;
    }

    const loaded = state.fileCache.get(f.path);
    if (!loaded) {
      // 占位块：不渲染任何代码行，滚动到附近或点按钮才拉取
      const failed = state.loadErrors.has(f.path);
      const ph = document.createElement('div');
      ph.className = 'file-ph' + (failed ? ' failed' : '');
      const stat = [
        f.hunks.length ? `${f.hunks.length} 处改动` : '无改动',
        f.added ? `+${f.added}` : '', f.removed ? `−${f.removed}` : ''
      ].filter(Boolean).join(' · ');
      // v2.7.0：失败不再只闪一条 toast 后停在这个「加载中…」上 —— 占位本身变成可点重试
      ph.innerHTML = `<span class="ph-stat">${stat}</span>` +
        `<span class="ph-hint">${failed ? '加载失败，点击重试' : '滚动到这里会自动加载'}</span>` +
        `<button class="mini" data-load-file="${i}">${failed ? '重试加载' : '加载差异'}</button>`;
      ph.querySelector('[data-load-file]').addEventListener('click', ev => {
        ev.stopPropagation();
        retryLoadFile(i);
      });
      if (failed) {
        ph.style.cursor = 'pointer';
        ph.addEventListener('click', () => retryLoadFile(i));
      }
      block.appendChild(ph);
      if (fileObserver) fileObserver.observe(block);
      else scheduleLoad(i);
      return block;
    }

    const wrap = document.createElement('div');
    wrap.className = 'diff-wrap';
    const table = document.createElement('table');
    table.className = 'diff ' + (state.viewMode === 'split' ? 'split' : 'unified');
    const view = { path: f.path, hunks: loaded, added: f.added, removed: f.removed };
    if (state.viewMode === 'split') renderFileSplit(i, view, covered, table);
    else renderFileUnified(i, view, covered, table);
    wrap.appendChild(table);
    block.appendChild(wrap);
    return block;
  }

  // 懒加载失败后的重试：清掉失败标记，重新排队拉取
  function retryLoadFile(i) {
    const f = state.files[i];
    if (!f) return;
    state.loadErrors.delete(f.path);
    if (fileObserver) {
      const block = document.getElementById('fb-' + i);
      if (block) fileObserver.unobserve(block);
    }
    const ph = document.querySelector('#fb-' + i + ' .file-ph');
    if (ph) {
      ph.classList.remove('failed');
      const hint = ph.querySelector('.ph-hint');
      if (hint) hint.textContent = '加载中…';
      const btn = ph.querySelector('[data-load-file]');
      if (btn) btn.textContent = '加载差异';
      ph.style.cursor = '';
    }
    scheduleLoad(i);
  }

  // 懒加载失败：就地改占位块（不重建整块 DOM，避免打断用户正在看的位置）
  function markLoadFailed(i) {
    const ph = document.querySelector('#fb-' + i + ' .file-ph');
    if (!ph) return;
    ph.classList.add('failed');
    ph.classList.remove('loading');
    ph.style.cursor = 'pointer';
    const hint = ph.querySelector('.ph-hint');
    if (hint) hint.textContent = '加载失败，点击重试';
    const btn = ph.querySelector('[data-load-file]');
    if (btn) btn.textContent = '重试加载';
    if (!ph.dataset.retryBound) {
      ph.dataset.retryBound = '1';
      ph.addEventListener('click', () => retryLoadFile(i));
    }
  }

  // 展开行/折叠行的公共动作
  async function ensureBlob(fi) {
    const f = state.files[fi];
    if (!f) return null;
    const cached = state.blobs[f.path];
    if (cached && !cached.error) return cached;                 // 已成功读过：直接复用
    if (state.blobLoading.has(f.path)) return cached || null;   // 正在读：别重复请求
    state.blobLoading.add(f.path);
    try {
      // MR 评审的 repo 是 gitlab-mr:<instance>:<pid>!<iid> 逻辑标识，需要带产物 key 才能定位
      // 当前评审对应的本地缓存 clone（后端按评审时的提交读取，不会串到 amend 后的新内容）。
      state.blobs[f.path] = await api('/api/blob?repo=' + encodeURIComponent(state.repo) +
        '&base=' + encodeURIComponent(state.base) +
        '&target=' + encodeURIComponent(state.target) +
        '&path=' + encodeURIComponent(f.path) +
        (state.key ? '&key=' + encodeURIComponent(state.key) : ''));
    } catch (e) {
      // v2.7.0：失败留痕（error:true），不再把 null 行当成「空代码」插进 diff；
      // 保留后端真实原因给 errorRow 展示，避免所有失败都被吞成同一句通用重试文案。
      state.blobs[f.path] = { baseLines: null, targetLines: null, error: true, errorMessage: String((e && e.message) || '').trim() };
    }
    state.blobLoading.delete(f.path);
    return state.blobs[f.path];
  }

  // ---------- v2.9.8：Markdown / HTML 预览（隔离沙箱渲染，Markdown 支持 Mermaid） ----------
  // 渲染逻辑在 public/preview.js（可单测）；这里只做取文件 + 装进 iframe
  const PVR = (typeof window !== 'undefined' && window.ArgusPreview) || {};
  const previewKind = PVR.previewKind || (() => '');
  const mdToHtml = PVR.mdToHtml || (() => '');
  const mdDoc = PVR.mdDoc || (() => '');
  async function openPreview(path) {
    if (!state.repo || state.mr) { toast('MR 模式暂不支持预览，请到 GitLab 查看'); return; }
    const fi = state.files.findIndex(f => f.path === path);
    if (fi < 0) return;
    $('pvPath').textContent = path;
    $('pvBody').innerHTML = '<div class="empty">读取文件内容…</div>';
    $('pvNote').textContent = '';
    openModal($('pvMask'));
    const blob = await ensureBlob(fi);
    if (!blob || blob.error || !blob.targetLines) {
      $('pvBody').innerHTML = '<div class="empty">读不到该文件内容（可能已删除、为二进制或读取失败）</div>';
      return;
    }
    const text = blob.targetLines.join('\n');
    const kind = previewKind(path);
    if (kind === 'html') {
      $('pvBody').innerHTML = '<iframe class="pv-frame" sandbox="allow-scripts allow-forms" srcdoc="' + esc(text) + '"></iframe>';
      $('pvNote').textContent = 'HTML 在隔离沙箱中渲染：脚本与样式可用，但相对路径的外部资源可能无法加载。';
    } else {
      $('pvBody').innerHTML = '<iframe class="pv-frame" sandbox="allow-scripts" srcdoc="' + esc(mdDoc(mdToHtml(text))) + '"></iframe>';
      $('pvNote').textContent = 'Markdown 已渲染；代码块里的 ```mermaid 会自动画成图（库已内置，离线可用）。';
    }
  }
  $('pvClose').addEventListener('click', () => closeModal($('pvMask')));

  // 上下文读取失败：只占一行，点一下就重试（绝不插入空行假装「文件是空的」）
  function errorRow(fi) {
    const colspan = state.viewMode === 'split' ? 4 : 2;
    const tr = document.createElement('tr');
    tr.className = 'expand-row err-row';
    const f = state.files[fi];
    const why = String((f && state.blobs[f.path] && state.blobs[f.path].errorMessage) || '').trim();
    const text = why ? '读取文件内容失败：' + why + '（点击重试）' : '读取文件内容失败，点击重试';
    tr.innerHTML = `<td colspan="${colspan}"><button class="expander" title="${esc(why || '重新读取该文件内容')}">${esc(text)}</button></td>`;
    tr.querySelector('.expander').addEventListener('click', async () => {
      if (!f) return;
      delete state.blobs[f.path];       // 清掉失败缓存 → ensureBlob 会重新请求
      state.blobLoading.delete(f.path);
      await ensureBlob(fi);
      refreshFileBlock(fi);
    });
    return tr;
  }

  function refreshFileBlock(fi) {
    const old = document.getElementById('fb-' + fi);
    if (!old) { renderDiff(); return; }
    if (fileObserver) fileObserver.unobserve(old);
    state.switching = true;
    const prevRect = old.getBoundingClientRect();
    const nu = renderFileBlock(fi);
    old.replaceWith(nu);
    // 占位块换成真实代码行后高度会暴涨：如果这块已经整体滚到视口上方，
    // 它变高会把正在看的内容整体往下推，必须补偿滚动量，否则页面会突然跳走
    // v2.6.30：补偿要作用在真实滚动容器（main）上，不是 window
    const delta = nu.getBoundingClientRect().height - prevRect.height;
    if (delta && prevRect.bottom <= 0) {
      const sc = getScroller();
      sc.scrollTop = sc.scrollTop + delta;
    }
    bindHover(nu);
    updateLoadStat();
    if (!card.classList.contains('hidden')) reanchorCard();
    setTimeout(() => { state.switching = false; }, 300);
  }

  // 生成/落库/发现更新后只刷新标记，不重建整棵 diff DOM（大 diff 下重建会卡）
  function updateCoverage() {
    const covered = coveredHunkIds();
    state.files.forEach((f, i) => {
      const block = document.getElementById('fb-' + i);
      if (!block) return;
      const hit = f.hunks.filter(h => covered.has(h.id)).length;
      const nf = f.hunks.reduce((s, h) => s + findingsOf(h.id).filter(x => x.status !== 'dismissed').length, 0);
      const span = block.querySelector('.file-title .covered');
      if (span) span.textContent = (hit ? `${hit}/${f.hunks.length} 处已有 AI 说明` : '暂无 AI 说明') +
        (nf ? ` · ${nf} 条待处置（草稿）` : '');
      // v2.7.0：hunk 头改由 dataset 驱动（主信息是「第 N 行附近 · 函数名」，锚点只在 title 里）
      block.querySelectorAll('tr.hunk-head').forEach(head => {
        const hunkId = head.dataset.hunkId;
        if (!hunkId) return;
        const span2 = head.querySelector('.hh-text');
        if (span2) {
          const pos = span2.dataset.pos || '';
          const isCov = covered.has(hunkId);
          const fs = findingsOf(hunkId).filter(x => x.status !== 'dismissed');
          span2.innerHTML = esc(pos) +
            (isCov ? ' · 悬停查看说明' : '（未生成说明）') +
            (fs.length ? ` · ${fs.length} 条发现` : '');
        }
        // v2.2：该处评论线程数（含 AI 草稿采纳的评论）
        const nCmt = commentsOf(hunkId).length;
        const cnt = head.querySelector('.hh-cmt-n');
        if (cnt) cnt.textContent = nCmt ? ` ${nCmt}` : '';
        const btn = head.querySelector('.hh-cmt');
        if (btn) btn.classList.toggle('has', !!nCmt);
      });
      block.querySelectorAll('tr.hunk-row').forEach(tr => {
        tr.classList.toggle('covered', covered.has(tr.dataset.hunkId));
        // v2：有未驳回发现的行，右缘按最高严重度着色（风险优先可见）
        tr.classList.remove('has-findings', 'sev-major', 'sev-minor', 'sev-info');
        const fs = findingsOf(tr.dataset.hunkId).filter(x => x.status !== 'dismissed');
        if (fs.length) {
          tr.classList.add('has-findings');
          const top = SEV_ORDER.find(s => fs.some(x => effectiveSev(x) === s)) || 'info';
          if (top !== 'blocker') tr.classList.add('sev-' + top); // blocker 用默认右缘色
        }
      });
    });
    renderRiskBadges();
  }

  function updateLoadStat() {
    const el = $('loadStat');
    if (!el) return;
    // v2.14.3：只统计当前真正渲染的文件 —— 隐藏的文件没必要再去拉差异
    const vis = state.files.filter(f => fileVisible(f.path));
    const total = vis.length;
    const loaded = vis.filter(f => state.fileCache.has(f.path)).length;
    const hiddenN = state.files.length - total;
    // v2.14.4：文案收短（窄侧栏里放得下），完整解释挪到 title —— 用户截图里这一行被撑成了竖排
    el.textContent = total
      ? `已加载 ${loaded}/${total} 个文件` + (hiddenN ? ` · 另有 ${hiddenN} 个已排除` : '')
      : '';
    el.title = hiddenN
      ? `共 ${state.files.length} 个文件，其中 ${hiddenN} 个落在排除清单里（未加载它们的差异）。` +
        '点「👁 显示已排除」可以临时查看。'
      : (total ? `共 ${total} 个文件，已加载 ${loaded} 个的差异` : '');
    const btn = $('btnLoadAll');
    if (btn) btn.disabled = !total || loaded >= total;
    syncEyeBtn();          // 排除数量挂在 👁 按钮上，状态一变就要跟着变
  }

  $('btnLoadAll').addEventListener('click', () => {
    const rest = state.files.filter(f => fileVisible(f.path) && !state.fileCache.has(f.path));
    if (!rest.length) { toast('已经全部加载'); return; }
    if (rest.length > 60 && !confirm(`还有 ${rest.length} 个文件未加载，全部加载会占用较多内存、可能卡顿，继续？`)) return;
    state.files.forEach((f, i) => { if (fileVisible(f.path) && !state.fileCache.has(f.path)) scheduleLoad(i); });
    toast(`开始加载剩余 ${rest.length} 个文件…`);
  });

  // 折叠行（点击展开；每次只展开 EXPAND_N 行，避免一次塞入上千行）
  function collapseRow(fi, gi, label) {
    const colspan = state.viewMode === 'split' ? 4 : 2;
    const tr = document.createElement('tr');
    tr.className = 'expand-row';
    tr.innerHTML = `<td colspan="${colspan}"><button class="expander">⤵ ${label}</button></td>`;
    tr.querySelector('.expander').addEventListener('click', async () => {
      await ensureBlob(fi);
      const k = fi + ':' + gi;
      state.gapCount.set(k, (state.gapCount.get(k) || 0) + EXPAND_N);
      refreshFileBlock(fi);
    });
    return tr;
  }

  // 画一段上下文：已展开多少画多少，剩余部分继续保留折叠行
  function drawGap(table, fi, gi, start, end, draw) {
    if (end < start) return;
    const key = fi + ':' + gi;
    const len = end - start + 1;
    const shown = Math.min(len, state.gapCount.get(key) || 0);
    if (shown > 0) draw(start, start + shown - 1);
    if (shown < len) {
      table.appendChild(collapseRow(fi, gi, shown > 0 ? `继续展开 ${len - shown} 行` : `展开 ${len} 行上下文`));
    }
  }

  // v2.7.0：hunk 头不再把内部锚点 ID 当主信息 —— 显示「第 N 行附近 · 函数名」，
  // 锚点 ID 降级到 title（需要时仍可看到 / 复制）。@@ 头第二段是 git 给的「所在函数」上下文。
  function hunkFuncContext(header) {
    const m = /^@@[^@]*@@\s*(.*)$/.exec(header || '');
    const s = m ? String(m[1]).trim() : '';
    return s.length > 60 ? s.slice(0, 60) + '…' : s;
  }
  function hunkPosText(h) {
    const r = parseHeader((h && h.header) || '');
    const fn = hunkFuncContext(h && h.header);
    return fn ? `第 ${r.ns} 行附近 · ${fn}` : `第 ${r.ns} 行附近`;
  }

  function renderFileUnified(fi, f, covered, table) {
    const blob = state.blobs[f.path];
    const blobErr = !!(blob && blob.error);
    const ranges = f.hunks.map(h => parseHeader(h.header));
    let prevEnd = 0; // 已渲染到的新文件行号

    const appendCtx = (from, to) => {
      for (let n = from; n <= to; n++) {
        const tr = document.createElement('tr'); tr.className = 'ctx expanded-ctx';
        const w = document.createElement('td'); w.className = 'lnum'; w.textContent = n;
        const c = document.createElement('td'); c.className = 'code';
        c.textContent = (blob && blob.targetLines) ? (blob.targetLines[n - 1] ?? '') : '';
        tr.appendChild(w); tr.appendChild(c);
        table.appendChild(tr);
      }
    };

    f.hunks.forEach((h, hi) => {
      const r = ranges[hi];
      const gapStart = hi === 0 ? 1 : ranges[hi - 1].ns + ranges[hi - 1].nc;
      const gapEnd = r.ns - 1;
      if (gapEnd >= gapStart) {
        if (blob && blob.targetLines) drawGap(table, fi, hi, gapStart, gapEnd, appendCtx);
        else if (blobErr) table.appendChild(errorRow(fi));
        else table.appendChild(collapseRow(fi, hi, `展开 ${gapEnd - gapStart + 1} 行上下文`));
      }
      // hunk 头（v2.2：结构化为 hh-text + 行内评论按钮，updateCoverage 只更新文本不重建按钮）
      const head = document.createElement('tr');
      head.className = 'hunk-head';
      head.dataset.hunkId = h.id;
      head.dataset.header = h.header;                 // 划词分析取上下文用（不再依赖文本切分）
      const posText = hunkPosText(h);
      const isCovered = covered.has(h.id);
      head.innerHTML = `<td colspan="2"><div class="hh-wrap">` +
        `<span class="hh-text" data-pos="${esc(posText)}" title="锚点 ${esc(h.id)}">${esc(posText)}</span>` +
        `<button class="mini hh-cmt" data-cmt-hunk="${h.id}" title="直接评论这处改动（自动锚定成评论线程，无需去评论区找）">💬 评论<span class="hh-cmt-n"></span></button></div></td>`;
      table.appendChild(head);
      // hunk 内容（单行号列：删除行显示旧行号，新增/上下文显示新行号）
      let oldNo = r.os, newNo = r.ns;
      for (const line of h.lines) {
        const tr = document.createElement('tr');
        const w = document.createElement('td'); w.className = 'lnum';
        const c = document.createElement('td'); c.className = 'code';
        if (line.startsWith('+')) {
          tr.className = 'add hunk-row'; tr.dataset.hunkId = h.id;
          if (isCovered) tr.classList.add('covered');
          w.textContent = newNo++;
        } else if (line.startsWith('-')) {
          tr.className = 'del hunk-row'; tr.dataset.hunkId = h.id;
          if (isCovered) tr.classList.add('covered');
          w.textContent = oldNo++;
        } else {
          tr.className = 'ctx';
          oldNo++; w.textContent = newNo++;
        }
        c.textContent = line.slice(1);
        tr.appendChild(w); tr.appendChild(c);
        table.appendChild(tr);
      }
      prevEnd = r.ns + r.nc - 1;
    });

    // 文件尾
    const gi = f.hunks.length;
    const total = blob && blob.targetLines ? blob.targetLines.length : null;
    if (total === null) {
      if (prevEnd > 0) {
        if (blobErr) table.appendChild(errorRow(fi));
        else table.appendChild(collapseRow(fi, gi, '展开文件后续内容'));
      }
    } else if (total > prevEnd) {
      drawGap(table, fi, gi, prevEnd + 1, total, appendCtx);
    }
  }

  function renderFileSplit(fi, f, covered, table) {
    const blob = state.blobs[f.path];
    const blobErr = !!(blob && blob.error);
    const ranges = f.hunks.map(h => parseHeader(h.header));

    // 表头：明确标注左右两侧分别是什么
    const sh = document.createElement('tr');
    sh.className = 'split-head';
    sh.innerHTML = '<td colspan="2">原版本（base）</td><td colspan="2">新版本（target）</td>';
    table.appendChild(sh);

    const appendCtxSplit = (from, to, baseStart) => {
      for (let n = from; n <= to; n++) {
        const tr = document.createElement('tr'); tr.className = 'ctx expanded-ctx';
        const o = document.createElement('td'); o.className = 'lnum';
        const oc = document.createElement('td'); oc.className = 'code old-side';
        const w = document.createElement('td'); w.className = 'lnum';
        const nc = document.createElement('td'); nc.className = 'code new-side';
        const text = blob && blob.targetLines ? (blob.targetLines[n - 1] ?? '') : '';
        o.textContent = baseStart !== null ? baseStart + (n - from) : '';
        w.textContent = n;
        oc.textContent = text; nc.textContent = text;
        tr.appendChild(o); tr.appendChild(oc); tr.appendChild(w); tr.appendChild(nc);
        table.appendChild(tr);
      }
    };

    f.hunks.forEach((h, hi) => {
      const r = ranges[hi];
      const gapStart = hi === 0 ? 1 : ranges[hi - 1].ns + ranges[hi - 1].nc;
      const gapEnd = r.ns - 1;
      if (gapEnd >= gapStart) {
        if (blob && blob.targetLines) drawGap(table, fi, hi, gapStart, gapEnd, (from, to) =>
          appendCtxSplit(from, to, hi === 0 ? (r.os > 0 ? r.os - (gapEnd - gapStart + 1) : null) : (ranges[hi - 1].os + ranges[hi - 1].oc)));
        else if (blobErr) table.appendChild(errorRow(fi));
        else table.appendChild(collapseRow(fi, hi, `展开 ${gapEnd - gapStart + 1} 行上下文`));
      }
      const head = document.createElement('tr');
      head.className = 'hunk-head';
      head.dataset.hunkId = h.id;
      head.dataset.header = h.header;
      const posText = hunkPosText(h);
      const isCovered = covered.has(h.id);
      head.innerHTML = `<td colspan="4"><div class="hh-wrap">` +
        `<span class="hh-text" data-pos="${esc(posText)}" title="锚点 ${esc(h.id)}">${esc(posText)}</span>` +
        `<button class="mini hh-cmt" data-cmt-hunk="${h.id}" title="直接评论这处改动（自动锚定成评论线程，无需去评论区找）">💬 评论<span class="hh-cmt-n"></span></button></div></td>`;
      table.appendChild(head);

      // 先算每行的行号描述符
      const rows = [];
      let oldNo = r.os, newNo = r.ns;
      for (const line of h.lines) {
        if (line.startsWith('+')) rows.push({ t: 'add', n: newNo++, text: line.slice(1) });
        else if (line.startsWith('-')) rows.push({ t: 'del', o: oldNo++, text: line.slice(1) });
        else rows.push({ t: 'ctx', o: oldNo++, n: newNo++, text: line.slice(1) });
      }
      // 成对渲染：连续 del/add 合并对齐
      let k = 0;
      while (k < rows.length) {
        const row = rows[k];
        if (row.t === 'ctx') { emitSplitRow(table, row.o, row.text, row.n, row.text, h.id, isCovered); k++; continue; }
        const dels = [], adds = [];
        while (k < rows.length && rows[k].t === 'del') dels.push(rows[k++]);
        while (k < rows.length && rows[k].t === 'add') adds.push(rows[k++]);
        const n = Math.max(dels.length, adds.length);
        for (let x = 0; x < n; x++) {
          const d = dels[x], a = adds[x];
          emitSplitRow(table,
            d ? d.o : null, d ? d.text : null,
            a ? a.n : null, a ? a.text : null,
            h.id, isCovered);
        }
      }
    });

    const gi = f.hunks.length;
    const prevEnd = ranges.length ? ranges[ranges.length - 1].ns + ranges[ranges.length - 1].nc - 1 : 0;
    const total = blob && blob.targetLines ? blob.targetLines.length : null;
    if (total === null) {
      if (prevEnd > 0) {
        if (blobErr) table.appendChild(errorRow(fi));
        else table.appendChild(collapseRow(fi, gi, '展开文件后续内容'));
      }
    } else if (total > prevEnd) {
      const lastRange = ranges[ranges.length - 1];
      drawGap(table, fi, gi, prevEnd + 1, total, (from, to) =>
        appendCtxSplit(from, to, lastRange && lastRange.os > 0
          ? lastRange.os + lastRange.oc + (from - (lastRange.ns + lastRange.nc)) : null));
    }
  }

  function emitSplitRow(table, oNo, oText, nNo, nText, hunkId, isCovered) {
    const tr = document.createElement('tr');
    const o = document.createElement('td'); o.className = 'lnum';
    const oc = document.createElement('td'); oc.className = 'code old-side';
    const w = document.createElement('td'); w.className = 'lnum';
    const nc = document.createElement('td'); nc.className = 'code new-side';
    o.textContent = oNo ?? ''; w.textContent = nNo ?? '';
    oc.textContent = oText ?? ''; nc.textContent = nText ?? '';
    if (oText != null && nText == null) { oc.classList.add('del'); tr.classList.add('hunk-row'); }
    if (nText != null && oText == null) { nc.classList.add('add'); tr.classList.add('hunk-row'); }
    if (oText != null && nText != null && oText !== nText) { oc.classList.add('del'); nc.classList.add('add'); tr.classList.add('hunk-row'); }
    if (hunkId) tr.dataset.hunkId = hunkId;
    if (isCovered) tr.classList.add('covered');
    tr.appendChild(o); tr.appendChild(oc); tr.appendChild(w); tr.appendChild(nc);
    table.appendChild(tr);
  }

  function bindHover(root) {
    const scope = root || document;
    scope.querySelectorAll('tr[data-hunk-id]').forEach(tr => {
      // v2.6.30：键盘 / 触屏可达 —— 改动行可聚焦（Tab 逐行浏览），focus 打开说明卡
      tr.setAttribute('tabindex', '0');
      tr.addEventListener('mouseenter', () => {
        if (state.selecting) return;      // 正在拖选：别让卡片盖住选区
        const id = tr.dataset.hunkId;
        // v2.7.0：钉住 = 我正在看这一处。此时 hover 别的行不能把内容换掉（换位置也不行，位置只在非钉住时算）
        if (state.pinned && state.currentHunkId !== id) return;
        const ctx = findHunk(id);
        if (ctx) showCard(ctx.file, ctx.hunk, id, tr);
      });
      tr.addEventListener('mouseleave', scheduleHide);
      // 焦点进出与鼠标移入移出同语义：无鼠标（键盘 / 读屏）用户也能看说明
      tr.addEventListener('focus', () => {
        if (state.selecting) return;
        const id = tr.dataset.hunkId;
        if (state.pinned && state.currentHunkId !== id) return;
        const ctx = findHunk(id);
        if (ctx) showCard(ctx.file, ctx.hunk, id, tr);
      });
      tr.addEventListener('blur', scheduleHide);
      // 点击 / 触屏 tap：同一处 = 切换钉住；另一处 = 打开并钉住（触屏没有 hover，tap 即钉住）
      tr.addEventListener('click', () => {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;   // 刚拖选过代码：不当作用户想钉卡片
        const id = tr.dataset.hunkId;
        const ctx = findHunk(id);
        if (!ctx) return;
        if (state.currentHunkId === id && !card.classList.contains('hidden')) {
          state.pinned = !state.pinned;        // 复用现有 pinned 机制：再点一次取消钉住
          if (state.pinned) { clearTimeout(hideTimer); }
          else { scheduleHide(); }
        } else {
          state.pinned = true;
          clearTimeout(hideTimer);
          showCard(ctx.file, ctx.hunk, id, tr);
          // v2.21.1（阶段八 §11.2）：点击改动行 = 我要专心读这张卡 → 收起旅程。
          // 这里是**用户动作驱动**的收起，不是定时器猜出来的。
          if (jr.open) { overlaySet('card-pinned'); jr.closeByUser = true; jrClose('card'); }
        }
      });
    });
    // 每文件生成按钮
    scope.querySelectorAll('button[data-gen-file]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        generateForPaths([btn.dataset.genFile]);
      });
    });
    // v2.9.8：md / html 预览
    scope.querySelectorAll('button[data-preview]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openPreview(btn.dataset.preview);
      });
    });
    // v2.2：hunk 头的行内评论按钮（免到评论面板手动找改动处）
    scope.querySelectorAll('button[data-cmt-hunk]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openInlineComment(btn.dataset.cmtHunk, btn);
      });
    });
  }

  // v2.9.4：浮层位置约束 —— 按元素**实际尺寸**把卡片收进视口。
  // 之前用固定余量（-300 / -60）估算，卡片比估算高时底部就伸出屏幕（被系统任务栏压住），
  // 而 position:fixed 的元素页面滚动也带不回来。visualViewport 兼容移动端动态工具栏。
  function clampFloatPos(el, left, top, margin) {
    const m = margin == null ? 8 : margin;
    const w = el.offsetWidth || 420;
    const h = el.offsetHeight || 300;
    const vw = window.innerWidth;
    const vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    return {
      left: Math.min(Math.max(m, vw - w - m), Math.max(m, left)),
      top: Math.min(Math.max(m, vh - h - m), Math.max(m, top))
    };
  }

  // 重渲染后把已打开的卡片重新锚定到对应改动行（保持内容与位置）
  function reanchorCard() {
    const id = state.currentHunkId;
    if (!id) return;
    const rows = [...document.querySelectorAll('tr[data-hunk-id]')].filter(tr => tr.dataset.hunkId === id);
    if (!rows.length) return;
    clearTimeout(hideTimer);
    // v2.15.25：这里不再无脑 remove('hidden')。三个调用点都已先确认卡片是开着的；
    // 而重渲染/预览回填是异步的，用户可能在等待期间点了 ✕ —— 原来这一行会把关掉的卡片
    // 又「自己弹回来」（u12 EXP-48 实测）。保持打开状态由调用点负责，这里只负责重新定位。
    if (state.pinned) return;
    if (card.classList.contains('expanded')) return;   // v2.15.25：放大态居中，别按锚点行挪它
    const rect = rows[0].getBoundingClientRect();
    const pos = clampFloatPos(card, rect.right + 16, rect.top - 8);
    card.style.left = pos.left + 'px';
    card.style.top = pos.top + 'px';
  }

  function findHunk(id) {
    for (const f of state.files) {
      const hunk = f.hunks.find(h => h.id === id);
      if (hunk) return { file: f.path, hunk };
    }
    return null;
  }

  // ---------- 悬浮卡片 ----------
  let card = $('card'), hideTimer = null;

  // ---------- v2.15.24：浮层放大（说明卡 / 划词卡共用一套壳） ----------
  // 为什么要做：420px 宽 + 追问记录只有 200px 高，第二轮问答就得翻历史；长回答（列表/代码块）
  // 在窄栏里频繁折行，读起来比看 diff 还累。放大后：左侧原文（行号 + 命中行高亮），
  // 右侧说明 + 完整追问流 + 输入框。定位交给 CSS（居中 + translate），
  // 所以展开时清掉内联 left/top（内联会压过 CSS），收回时再写回。
  function cardTarget(kind) {
    return kind === 'sel' ? document.getElementById('selCard') : card;
  }
  function hunkLineNumber() {
    // 位置文案形如「第 21 行附近」或「第 18–24 行」：取第一个数字；取不到退到第 1 行，不抛错
    const m = String(($('cardPos') && $('cardPos').textContent) || '').match(/(\d+)/);
    return m ? Number(m[1]) : 1;
  }
  // v2.39：从 hunk 的 @@ 头与原始 diff 行计算目标文件（新版本）真正改动到的行号。
  // 旧逻辑只把 hunk 起始行 newStart 当命中行：hunk 开头是上下文时会高亮错行，
  // 多行改动也只高亮一行。删除行属于基线文件，不占目标行号，单独返回用于纯删除提示。
  function hunkChangedLines(hunk) {
    const header = parseHeader((hunk && hunk.header) || '');
    const lines = (hunk && Array.isArray(hunk.lines)) ? hunk.lines : [];
    let oldNo = header.os, newNo = header.ns;
    const added = [], removed = [];
    for (const raw of lines) {
      const line = String(raw || '');
      if (line.startsWith('+')) added.push(newNo++);
      else if (line.startsWith('-')) removed.push(oldNo++);
      else { oldNo++; newNo++; }
    }
    return { start: header.ns, added, removed };
  }
  function lineRangeText(nums) {
    const arr = Array.isArray(nums) ? nums : [];
    if (!arr.length) return '';
    const spans = [];
    for (let i = 0; i < arr.length; i++) {
      let j = i;
      while (j + 1 < arr.length && arr[j + 1] === arr[j] + 1) j++;
      spans.push(arr[i] === arr[j] ? String(arr[i]) : arr[i] + '–' + arr[j]);
      i = j;
    }
    return spans.length <= 3
      ? '第 ' + spans.join('、') + ' 行'
      : '第 ' + arr[0] + '–' + arr[arr.length - 1] + ' 行，共 ' + arr.length + ' 行改动';
  }
  // 当前卡片的完整 hunk（带 lines）：优先取已加载的文件缓存；未加载时回退产物 contexts 的 diffText。
  function currentHunkData() {
    const file = state.currentFile || '';
    const loaded = state.fileCache.get(file);
    if (Array.isArray(loaded)) {
      const h = loaded.find(x => x && x.id === state.currentHunkId);
      if (h && Array.isArray(h.lines)) return h;
    }
    const ctx = findHunk(state.currentHunkId);
    if (ctx && ctx.hunk && Array.isArray(ctx.hunk.lines)) return ctx.hunk;
    const sc = state.store && state.store.contexts && state.store.contexts[state.currentHunkId];
    if (sc && sc.diffText) {
      return {
        header: sc.header || (ctx && ctx.hunk && ctx.hunk.header) || '',
        lines: String(sc.diffText).split('\n')
      };
    }
    return ctx ? ctx.hunk : null;
  }
  async function renderExpCode(kind, whole) {
    if (kind === 'sel') {
      const box = $('selExpCode');
      if (!box) return;
      const txt = selCtxFull || ($('selPreview') ? $('selPreview').textContent : '');
      box.textContent = txt || '（没有选中内容）';
      return;
    }
    const box = $('cardExpCode');
    if (!box) return;
    const file = state.currentFile || '';
    if (!file) { box.innerHTML = '<div class="fd-empty">没有可显示的原文（当前没有打开的改动）</div>'; return; }
    box.innerHTML = '<div class="fd-empty">正在读取原文…</div>';
    const hunk = currentHunkData();
    const changed = hunk ? hunkChangedLines(hunk) : { start: 1, added: [], removed: [] };
    let line = whole ? 1 : hunkLineNumber();
    let hitLines = [];
    let rangeLabel = '';
    if (!whole) {
      if (changed.added.length) {
        hitLines = changed.added.slice();
        line = changed.added[0];
        rangeLabel = lineRangeText(changed.added);
      } else if (changed.removed.length) {
        line = Math.max(1, changed.start || 1);
        rangeLabel = '删除基线' + lineRangeText(changed.removed);
      } else {
        hitLines = [line];
        rangeLabel = '第 ' + line + ' 行附近';
      }
    }
    const r = await fdCode(file, line, whole ? 400 : 80);
    if (!r || r.error) {
      box.innerHTML = '<div class="fd-empty">读不到原文：' + esc((r && r.error) || '文件不可读') + '</div>';
      return;
    }
    if ($('cardExpTitle')) {
      // 头部已经显示了文件名，这里不重复，只写「看的是哪一段」
      $('cardExpTitle').textContent = whole ? '整文件（从第 1 行起）' : '本处改动（' + rangeLabel + '）';
    }
    box.innerHTML = '<div class="card-exp-meta">' + esc(r.path || file) + ' · 第 ' + r.from + '–' + r.to +
      ' 行 / 共 ' + r.total + ' 行</div>' + fdCodeHtml(r.lines, whole ? [] : hitLines);
    // 代码段只有 34vh 高，改动块不一定在首屏：把它滚进可视区——整块放得下就居中，放不下就让首行靠上。
    // 纯删除 hunk 在目标文件里没有可高亮的行，退而滚动到删除点所在行，至少让用户看到位置。
    // 用 getBoundingClientRect 而不是 offsetTop，避免 offsetParent 不是滚动容器时算错位置。
    if (!whole) {
      const hits = [...box.querySelectorAll('.cd-row.cd-hit')];
      const targets = hits.length
        ? hits
        : [...box.querySelectorAll('.cd-row')].filter(r =>
          Number((r.querySelector('.cd-n') || {}).textContent) === line);
      if (targets.length) {
        const br = box.getBoundingClientRect();
        const first = targets[0].getBoundingClientRect();
        const last = targets[targets.length - 1].getBoundingClientRect();
        const blockH = last.bottom - first.top;
        box.scrollTop += Math.round(blockH <= box.clientHeight - 16
          ? (first.top - br.top) - (box.clientHeight - blockH) / 2
          : (first.top - br.top) - 8);
      }
    }
  }
  // v2.15.24：放大态把「材料」从右栏搬到左栏 —— 说明、审稿意见、检查发现都可能被选中追问，
  // 右栏只留对话流。搬的是真实 DOM（不是复制 HTML），所以后续 renderCardBody 仍写到同一处、字号/样式选择器也照旧命中。
  const expMoved = { on: false };
  function mountMaterials(on) {
    const body = $('cardBody'), critic = $('cardCritic');
    if (on) {
      const slot = $('cardExpBody'), cslot = $('cardExpCritic');
      if (body && slot && body.parentElement !== slot) slot.appendChild(body);
      if (critic && cslot && critic.parentElement !== cslot) cslot.appendChild(critic);
      expMoved.on = true;
    } else if (expMoved.on) {
      // v2.28：说明与追问已合并进 .card-scroll（唯一滚动区），搬回来时要挂到 **scroll** 里，
      // 不能还挂在 cardMain 上 —— 否则 cardBody/cardCritic 会跑到滚动容器外面，
      // 且 insertBefore 的参照节点（thread）已不在同一父节点 → 抛
      // "The node before which the new node is to be inserted is not a child of this node"。
      const main = $('cardMain');
      const host = main ? (main.querySelector('.card-scroll') || main) : null;
      const thread = $('cardThread');
      if (host) {
        const beforeNode = (thread && thread.parentElement === host) ? thread : null;
        if (critic) host.insertBefore(critic, beforeNode);
        if (body) host.insertBefore(body, beforeNode);
      }
      expMoved.on = false;
    }
  }
  // 检查发现：左栏独立一段（比说明里的紧凑列表更完整：带依据摘要与处置状态），事实陈述、不写评估
  function renderExpFind() {
    const box = $('cardExpFind');
    if (!box) return;
    const id = state.currentHunkId;
    // v2.15.46：带原始下标（filter 后的下标与 findingsOf 对不上，详情/引用都要按原下标定位）
    const all = findingsOf(id).map((f, li) => ({ f, li }))
      .filter(x => x.f.status !== 'dismissed' && !x.f.suppressed);
    const cnt = $('cardExpFindCount');
    if (cnt) cnt.textContent = all.length ? '（' + all.length + ' 条）' : '';
    if (!all.length) {
      box.innerHTML = '<div class="fd-empty">这处改动没有检查发现。</div>';
      return;
    }
    box.innerHTML = all.map(({ f, li }) => {
      const sev = effectiveSev(f) || 'info';
      const label = SEV_LABEL[sev] || sev;
      const st = f.status && f.status !== 'draft' ? '<span class="exp-find-st">' + esc(ST_LABEL[f.status] || f.status) + '</span>' : '';
      const cat = f.category ? esc(CAT_LABEL[f.category] || f.category) + ' · ' : '';
      const ev = f.evidence ? '<div class="exp-find-ev" title="' + esc(f.evidence) + '">' + esc(f.evidence) + '</div>'
        : (f.description ? '<div class="exp-find-ev">' + esc(f.description) + '</div>' : '');
      return '<div class="exp-find sev-' + esc(sev) + '" data-find-hid="' + esc(id) + '" data-find-li="' + li +
        '" role="button" tabindex="0" title="打开详情：完整描述、依据、复核记录">' +
        '<div class="exp-find-h"><span class="exp-find-sev" style="background:var(--sev-' + esc(sev) + '-soft);color:var(--sev-' + esc(sev) + ')">' +
        cat + esc(label) + '</span>' + esc(f.title || '') + st + '</div>' + ev +
        '<div class="cf-acts"><button type="button" class="mini cf-quote" data-quote-li="' + li +
        '" title="把这条问题的完整内容带进追问框">引用到追问</button><span class="cf-more">详情 ›</span></div>' +
        '</div>';
    }).join('');
    wireCardFindingDelegation();   // v2.15.49：委托绑定（幂等）
  }

  // v2.15.24：左右分栏可拖拽 —— 「追问想宽一点」是高频诉求，固定 46% 不可能每次都合适。
  // 拖动时改右栏内联宽度（320px ~ 容器-320px 之间），松手写入 localStorage；
  // 双击复位；方向键微调（键盘可达）。窄屏上下堆叠时拖拽条自己隐藏，宽度也清空回 auto。
  const SPLIT_MIN = 320;
  function splitMaxWidth() {
    const pane = $('cardExpPane');
    const box = pane ? pane.parentElement : null;
    const w = box ? box.getBoundingClientRect().width : 0;
    return Math.max(SPLIT_MIN, Math.round(w) - SPLIT_MIN);
  }
  function applySplitWidth() {
    const mainEl = $('cardMain');
    if (!mainEl) return;
    // 窄屏是上下堆叠，宽度交给 CSS（auto），内联宽度会让它半宽
    if (window.innerWidth <= 900) { mainEl.style.width = ''; return; }
    const saved = Number(cardLS('crv_card_split', ''));
    if (!saved || !isFinite(saved)) { mainEl.style.width = ''; return; }
    mainEl.style.width = Math.min(Math.max(SPLIT_MIN, saved), splitMaxWidth()) + 'px';
  }
  function setSplitWidth(px, persist) {
    const mainEl = $('cardMain');
    if (!mainEl) return;
    const w = Math.min(Math.max(SPLIT_MIN, Math.round(px)), splitMaxWidth());
    mainEl.style.width = w + 'px';
    if (persist) cardLSSet('crv_card_split', String(w));
    return w;
  }
  function wireSplitGrip() {
    const grip = $('cardSplitGrip');
    if (!grip || grip.dataset.wired) return;
    grip.dataset.wired = '1';
    const mainEl = $('cardMain');
    let startX = 0, startMain = 0, dragging = false;
    // 双击复位：不依赖原生 dblclick —— grip 上有 setPointerCapture，实测「拖完再双击」不会触发 dblclick。
    // 改成在 pointerup 里判「这一下几乎没移动 + 距上次点击 < 350ms」。
    let lastTapAt = 0;
    grip.addEventListener('pointerdown', e => {
      if (!card.classList.contains('expanded') || card.classList.contains('no-code')) return;
      if (window.innerWidth <= 900) return;
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startMain = mainEl.getBoundingClientRect().width;
      grip.classList.add('dragging');
      document.body.classList.add('split-dragging');
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* 某些环境不支持，忽略 */ }
    });
    grip.addEventListener('pointermove', e => {
      if (!dragging) return;
      // 往右拖 = 右栏变窄（左栏变宽），与用户直觉一致：拖的是那条分界线
      setSplitWidth(startMain - (e.clientX - startX), false);
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      grip.classList.remove('dragging');
      document.body.classList.remove('split-dragging');
      const movedFar = e && typeof e.clientX === 'number' && Math.abs(e.clientX - startX) >= 4;
      if (!movedFar) {
        const now = Date.now();
        if (now - lastTapAt < 350) {
          lastTapAt = 0;
          if (mainEl) mainEl.style.width = '';
          cardLSSet('crv_card_split', '');
          toast('分栏宽度已复位');
          return;
        }
        lastTapAt = now;
      }
      const w = Math.round(mainEl.getBoundingClientRect().width);
      if (w > 0) cardLSSet('crv_card_split', String(w));
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('lostpointercapture', end);
    // 键盘：左右方向键各 24px，Shift 加速
    grip.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const step = e.shiftKey ? 96 : 24;
      const cur = mainEl.getBoundingClientRect().width;
      setSplitWidth(cur + (e.key === 'ArrowLeft' ? step : -step), true);
    });
  }

  async function setExpanded(kind, on) {
    const el = cardTarget(kind);
    if (!el) return;
    if (on === el.classList.contains('expanded')) return;
    if (on) {
      // 兜底用 offsetLeft/offsetTop：某些路径下卡片可能还没有内联定位（首次显示就被放大），
      // 只存 style.left 会存到空串，收回时卡片会掉到左上角。
      el.dataset.prevLeft = el.style.left || (el.offsetLeft + 'px');
      el.dataset.prevTop = el.style.top || (el.offsetTop + 'px');
      el.style.left = '';
      el.style.top = '';
      el.classList.add('expanded');
      clearTimeout(hideTimer);
      if (kind === 'card') state.pinned = true;   // 放大期间别被「鼠标移开自动收起」打断
      if (kind === 'card') {
        mountMaterials(true);                     // 说明/审稿/发现都进左栏（右栏只留对话）
        renderExpFind();
        applySplitWidth();                        // 恢复上次拖的分栏宽度
        wireSplitGrip();
      }
      await renderExpCode(kind, false);
      if (kind === 'card') wireCodeRef();         // 左栏渲染完才挂得上「选中即引用」
    } else {
      if (kind === 'card') mountMaterials(false);  // 材料搬回右栏原位，常态布局不变
      el.classList.remove('expanded');
      const pl = el.dataset.prevLeft, pt = el.dataset.prevTop;
      if (pl) el.style.left = pl;
      if (pt) el.style.top = pt;
      delete el.dataset.prevLeft;
      delete el.dataset.prevTop;
      if (kind === 'card') clampCardToViewport();  // 收回时原位置可能已在新视口外
    }
  }
  function toggleExpanded(kind) {
    setExpanded(kind, !cardTarget(kind).classList.contains('expanded'));
  }

  // v2.15.25：隐藏说明卡统一走这里 —— 先把放大态收回再隐藏。
  // 线上事故链：放大态下卡片被某条路径（划词小按钮压住卡片 / 钉住被取消后鼠标移开）直接
  // classList.add('hidden')，expanded 却还留着；之后点另一处改动 showCard 把卡片叫回来时
  // pinned 已被清空 → 走了「按锚点行写内联 left/top」的分支。内联 left/top 压过 CSS 的居中，
  // 卡片先被挪到锚点坐标、再被 translate 拉走半个身位 → 整张卡跑到视口左上角外，
  // 标题栏（含 ✕ / 收回）看不见，而放大态按设计禁止拖动 → 用户出不来，只能靠 Esc。
  // 现在两条腿：① 隐藏前必须收回放大态（这里）；② 放大态位置由 CSS !important 独占（styles.css）。
  function hideCard() {
    if (card.classList.contains('expanded')) setExpanded('card', false);
    card.classList.add('hidden');
  }

  // ---------- v2.15.24：放大态的显示偏好（隐藏左栏 / 字号）----------
  // 两个偏好都记在 localStorage：隐藏原文是「我要专心对话」的长期选择，字号更是个人偏好，
  // 每次打开都重设一遍会很烦。读写失败（隐私模式）一律静默忽略，不影响功能。
  const CARD_FS_STEPS = [12, 14, 16, 18];
  // 注：文件上方已有布尔语义的 lsGet/lsSet（折叠记忆），这里是「读写字符串」的另一套，名字区分开
  function cardLS(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } }
  function cardLSSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式忽略 */ } }

  function applyCodeHidden(on) {
    card.classList.toggle('no-code', !!on);
    const b = $('cardHideCode');
    if (b) b.textContent = on ? '⇥ 显示原文' : '⇤ 隐藏原文';
  }
  function toggleCodeHidden() {
    const on = !card.classList.contains('no-code');
    applyCodeHidden(on);
    cardLSSet('crv_card_code_hidden', on ? '1' : '0');
  }
  function applyFontSize(px) {
    const n = CARD_FS_STEPS.includes(Number(px)) ? Number(px) : 14;
    card.style.setProperty('--card-fs', n + 'px');
    const b = $('cardFont');
    if (b) b.textContent = 'Aa ' + n;
  }
  function cycleFontSize() {
    const cur = parseInt(card.style.getPropertyValue('--card-fs'), 10) || 14;
    const i = CARD_FS_STEPS.indexOf(cur);
    const next = CARD_FS_STEPS[(i + 1) % CARD_FS_STEPS.length];
    applyFontSize(next);
    cardLSSet('crv_card_fs', String(next));
    toast('正文字号：' + next + 'px');
  }

  // ---------- v2.15.24：选中原文 → 自动引用到追问 ----------
  // 「引用」不是把代码再贴一遍给用户看，而是让追问能指代它：
  // 发送时把「文件 + 行段 + 代码」拼在问题前面（后端只认 question 字符串），
  // 界面上仍显示用户原问题，外加一条「引用 第 x–y 行」的折叠标记。
  let cardRef = null;
  function setCardRef(ref) {
    cardRef = ref;
    const bar = $('cardRefBar');
    if (!bar) return;
    const txt = $('cardRefText');
    if (!ref) { bar.classList.add('hidden'); txt.textContent = ''; txt.removeAttribute('title'); return; }
    bar.classList.remove('hidden');
    // v2.15.48：ref.label 是「给人看的一行摘要」，ref.text 才是发给模型的完整内容。
    // 引用一整条检查发现时摘要只留标题+位置，全文塞进 title（悬浮可看），
    // 否则引用条会变成一个内部滚动的小框，比原来的输入框更难看。
    const head = ref.kind === 'code' ? '第 ' + ref.lines + ' 行' : (REF_LABEL[ref.kind] || '原文');
    txt.textContent = ref.label
      ? String(ref.label).slice(0, 140)
      : head + ' · ' + ref.text.split('\n').filter(Boolean).slice(0, 2).join(' / ').slice(0, 120);
    if (ref.text && ref.label) txt.title = String(ref.text).slice(0, 2000);
    else txt.removeAttribute('title');
  }
  function clearCardRef() { setCardRef(null); }
  // 从选区推出引用：代码段给「行段 + 纯代码」，说明/发现段给「来源 + 选中文字」
  // （说明与检查意见里的文字同样值得追问，所以左栏整块都可以选）
  const REF_LABEL = { code: '原文', note: 'AI 说明', finding: '检查发现' };
  function refFromSelection(pane) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const text = String(sel).replace(/\s+$/, '');
    if (!text.trim()) return null;
    const range = sel.getRangeAt(0);
    if (!pane.contains(range.commonAncestorContainer)) return null;
    const node = range.commonAncestorContainer.nodeType === 3
      ? range.commonAncestorContainer.parentElement
      : range.commonAncestorContainer;
    const codeBox = pane.querySelector('#cardExpCode');
    const inCode = !!(codeBox && codeBox.contains(range.commonAncestorContainer));
    if (inCode) {
      const rows = [...codeBox.querySelectorAll('.cd-row')].filter(r => range.intersectsNode(r));
      if (!rows.length) return null;
      const nOf = r => Number((r.querySelector('.cd-n') || {}).textContent) || 0;
      const a = nOf(rows[0]), b = nOf(rows[rows.length - 1]);
      const lines = a && b ? (a === b ? String(a) : a + '–' + b) : '';
      // 只取代码文本（.cd-t），行号已经在 lines 里单独表达
      const code = rows.map(r => (r.querySelector('.cd-t') || {}).textContent || '').join('\n').replace(/\n+$/, '');
      return { kind: 'code', lines, text: (code || text).slice(0, 800) };
    }
    const sec = node && node.closest ? node.closest('[data-ref-kind]') : null;
    const kind = (sec && sec.dataset.refKind) || 'note';
    return { kind: kind === 'finding' ? 'finding' : 'note', lines: '', text: text.slice(0, 600) };
  }
  function wireCodeRef() {
    const pane = $('cardExpPane');
    if (!pane || pane.dataset.refWired) return;
    pane.dataset.refWired = '1';
    pane.addEventListener('mouseup', () => {
      // 等浏览器把选区落定（否则拿到的是上一次的）
      setTimeout(() => {
        const ref = refFromSelection(pane);
        if (ref) setCardRef(ref);
      }, 0);
    });
  }
  // 把「用户的问题 + 引用材料」拼成真正发给模型的问题。
  // 唯一实现，由 doAsk 调用（重试时用同一份逻辑，保证一致）。
  // v2.15.48：按类型分开拼 ——
  //   · 原来这套逻辑被内联写在 doAsk 里，且不论引用的是代码还是「AI 说明 / 检查发现」
  //     都套 ``` 围栏，说明与发现正文被当成代码块发给模型；
  //   · 另有一个同名意图的 withCardRef 早已没人调用（死代码），两处口径容易再走偏，故收敛成这一份。
  function buildAskQuestion(q, ref) {
    if (!ref) return q;
    // 检查发现：正文自带「位置 / 问题 / 依据 / 建议」，不必再补文件名与围栏
    if (ref.kind === 'finding') return '【引用检查发现】\n' + ref.text + '\n\n' + q;
    if (ref.kind === 'note') return '【引用 AI 说明】\n' + ref.text + '\n\n' + q;
    const file = state.currentFile || '（当前文件）';
    return '【引用代码】' + file + ' 第 ' + (ref.lines || '?') + ' 行：\n' +
      '```\n' + ref.text + '\n```\n\n' + q;
  }

  // v2.15.23：视口变了（缩窗 / 转屏 / 移动端工具栏收放）要把已打开的说明卡收回视口内。
  // 原来只在 showCard / reanchorCard 时算一次位置，且全库唯一的 resize 监听只管划词小按钮，
  // 于是 1440 打开的卡在缩到 768 后 left 仍是 1012 —— 整张卡在视口外，用户看不到内容、
  // 也点不到它的 ✕，只能靠 Esc 救（u11-layering-combos 的 D2 就是实测这个）。
  let cardClampTimer = 0;
  function clampCardToViewport() {
    if (!card || card.classList.contains('hidden')) return;
    if (card.classList.contains('expanded')) {
      // v2.15.25：放大态不参与位置夹取（居中由 CSS 独占），但要按新视口重算分栏宽度。
      // 顺手把内联 left/top 清干净 —— 哪怕有历史遗留或未来新路径写了，也不会在下次收起时被写回。
      card.style.left = ''; card.style.top = '';
      applySplitWidth();
      return;
    }
    if (!state.currentHunkId) return;
    const curL = parseFloat(card.style.left);
    const curT = parseFloat(card.style.top);
    const pos = clampFloatPos(card, isFinite(curL) ? curL : card.offsetLeft, isFinite(curT) ? curT : card.offsetTop);
    card.style.left = pos.left + 'px';
    card.style.top = pos.top + 'px';
  }
  window.addEventListener('resize', () => {
    clearTimeout(cardClampTimer);
    cardClampTimer = setTimeout(clampCardToViewport, 120);
  }, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      clearTimeout(cardClampTimer);
      cardClampTimer = setTimeout(clampCardToViewport, 120);
    }, { passive: true });
  }

  function scheduleHide() {
    if (state.pinned || state.switching) return;
    // 触发时再查一次：定时的 250ms 里用户可能已点按钮/输入把卡片钉住
    hideTimer = setTimeout(() => {
      if (!state.pinned && !state.switching) hideCard();
    }, 250);
  }
  // 鼠标在卡片上时别收起；离开卡片后再延时收起
  card.addEventListener('mouseenter', () => clearTimeout(hideTimer));
  card.addEventListener('mouseleave', scheduleHide);

  async function showCard(file, hunk, id, anchorRow) {
    if (state.selecting) return;
    clearTimeout(hideTimer);
    state.currentHunkId = id;
    state.currentFile = file;
    syncFindNavWith(id);
    $('cardFile').textContent = file;
    $('cardPos').textContent = hunkPosText(hunk);      // v2.7.0：位置优先，锚点 ID 不再挂在脸上
    $('cardPos').title = hunk.header || '';
    $('cardErr').textContent = '';
    // v2.15.3：生成进行中，覆盖集合里已有这条但正文还没拉过 → 先按需取回来再渲染
    if (!(state.store && state.store.hunks && state.store.hunks[id]) && state.coveredIds && state.coveredIds.has(id)) {
      renderCardBody(id);                 // 先出骨架，别让卡片空着
      const got = await ensureHunkPreview(id);
      if (got && state.currentHunkId === id) renderCardBody(id);
    } else {
      renderCardBody(id);
    }
    renderCritic(id);
    renderThread(id);
    updateKeepBtn();
    card.classList.remove('hidden');
    // 换到另一处改动时正文回到顶部（正文是独立滚动区，否则会停在上一处的阅读位置）
    const bodyEl = $('cardBody');
    if (bodyEl) bodyEl.scrollTop = 0;
    // v2.15.24：放大态下换到另一处改动，左栏三段（代码/说明/发现）都要跟着换
    // v2.15.25：放大态**绝不能**写内联 left/top —— 内联压过 CSS 居中，卡片会跑到视口外。
    // 即使 pinned 被某条路径清了（划词小按钮压住卡片、钉住被取消），这里也必须守住。
    if (!state.pinned && !card.classList.contains('expanded')) {
      const rect = anchorRow.getBoundingClientRect();
      const pos = clampFloatPos(card, rect.right + 16, rect.top - 8);
      card.style.left = pos.left + 'px';
      card.style.top = pos.top + 'px';
    }
    // v2.15.24：放大态下换到另一处改动，左栏三段（代码/说明/发现）都要跟着换
    if (card.classList.contains('expanded')) {
      renderExpCode('card', false);
      renderExpFind();
    }
  }

  // ---------- v2.15.31：说明的版本（编辑 / 历史只读 / 恢复） ----------
  let noteEditing = false, noteDraft = '';
  const VER_LABEL = { model: '模型', agent: 'agent', manual: '人工', restore: '恢复', legacy: '历史' };
  function noteVersionsOf(pre) {
    const list = (pre && Array.isArray(pre.versions) ? pre.versions : []).slice()
      .sort((a, b) => Number(a.v) - Number(b.v));
    return list;
  }
  function fmtVerTime(at) {
    if (!at) return '';
    const d = new Date(at);
    if (isNaN(d)) return '';
    const p = n => (n < 10 ? '0' + n : n);
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function noteViewOf(pre) {
    const vs = noteVersionsOf(pre);
    if (!vs.length) return { versions: [], cur: 0, body: '', latest: 0 };
    const latest = vs[vs.length - 1].v;
    const cur = vs.some(v => Number(v.v) === Number(pre && pre.bodyV)) ? Number(pre.bodyV) : latest;
    const hit = vs.find(v => Number(v.v) === cur) || vs[vs.length - 1];
    return { versions: vs, cur, body: String(hit.body || ''), latest, hit };
  }

  // 把接口返回的最新 hunk 写回本地 store，并重渲染（说明卡 + 放大态左栏）
  function applyNoteResult(r) {
    const id = state.currentHunkId;
    if (!id || !state.store || !state.store.hunks) return;
    const merged = Object.assign({}, state.store.hunks[id], r.hunk);
    // 服务端 noteView 返回 cur（当前查看的版本号），前端渲染读 bodyV —— 两个字段对齐，
    // 否则保存成功后正文还停在旧版本（实测过的坑）。
    if (r.hunk && r.hunk.bodyV == null && r.hunk.cur != null) merged.bodyV = r.hunk.cur;
    state.store.hunks[id] = merged;
    noteEditing = false;
    renderCardBody(id);
    if (card.classList.contains('expanded')) { renderExpCode('card', false); }
  }

  function renderCardBody(id) {
    const body = $('cardBody');
    const pre = state.store && state.store.hunks && state.store.hunks[id];
    // v2.15.19：产物里可能有「只有 file、没有 body」的占位条目（历史 v1 产物、或某些失败分支
    // 只记了归属文件），旧代码直接 pre.body.split 会抛 TypeError，整个说明卡白屏。
    // 没正文就按「暂无预生成说明」处理，把「实时解读」按钮露出来。
    const vw = noteViewOf(pre);
    // 版本下拉：只有存在说明才有意义
    const verBox = $('cardVerBox'), verSel = $('cardNoteVer');
    if (verBox && verSel) {
      const has = vw.versions.length > 0;
      verBox.classList.toggle('hidden', !has);
      if (has) {
        verSel.innerHTML = vw.versions.slice().reverse().map(v =>
          '<option value="' + v.v + '">v' + v.v + ' · ' + (VER_LABEL[v.via] || v.via || '模型') +
          (v.at ? ' · ' + fmtVerTime(v.at) : '') + '</option>').join('');
        verSel.value = String(vw.cur);
      } else {
        verSel.replaceChildren(new Option('暂无说明版本', ''));
      }
    }
    const verBar = $('cardVerBar');
    if (verBar) {
      const isHist = vw.versions.length > 1 && vw.cur !== vw.latest;
      verBar.classList.toggle('hidden', !isHist || noteEditing);
      if (isHist) {
        verBar.innerHTML = '正在查看 <b>v' + vw.cur + '（只读）</b>，最新是 v' + vw.latest +
          ' <a id="verBackLatest">回到最新</a> · <a id="verRestore">恢复此版本为新版本</a>';
        const back = $('verBackLatest'), rest = $('verRestore');
        if (back) back.addEventListener('click', () => switchNoteVersion(vw.latest));
        if (rest) rest.addEventListener('click', () => restoreNoteVersion(vw.cur));
      }
    }
    const preText = noteEditing ? noteDraft : vw.body;
    $('btnExplain').style.display = (preText && !noteEditing) ? 'none' : '';
    $('cardNoteEditBar').classList.toggle('hidden', !noteEditing);
    const editBtn = $('cardNoteEdit');
    if (editBtn) {
      editBtn.disabled = noteEditing || (vw.versions.length > 0 && vw.cur !== vw.latest);
      editBtn.title = noteEditing ? '正在编辑' : (vw.versions.length && vw.cur !== vw.latest ? '历史版本只读：先「回到最新」或「恢复」' : '编辑这份说明（保存为新版本）');
    }
    // v2.6：本处有流程图才显示查看按钮（流程图只随预生成说明产出）
    const hasFc = !!(state.store && state.store.flowcharts && state.store.flowcharts[id]);
    $('btnFlowchart').classList.toggle('hidden', !hasFc);
    let html;
    if (noteEditing) {
      html = '<textarea id="cardNoteTa" class="card-note-ta">' + esc(noteDraft) + '</textarea>';
    } else if (preText) {
      html = preText.split('\n').filter(Boolean).map(line => {
        const m = /^\*\*(.+?)\*\*[：:]\s*(.*)$/.exec(line);
        if (m) return `<div class="card-sec"><span class="t">${esc(m[1])}</span>${esc(m[2])}</div>`;
        return `<div class="card-sec">${esc(line)}</div>`;
      }).join('');
    } else {
      html = '<div class="loading">该处暂无预生成说明，可点击下方按钮实时解读。</div>';
    }
    // v2：本处 AI 发现（若有）
    // v2.15.46：条目改成**整条可点**（打开发现详情弹窗 #fdMask），另给一个「引用到追问」。
    // 起因（用户原话）：卡片里这版是截断的，画词选中信息不全，想去详情还得退回发现清单再点进去。
    // v2.15.49（验收点 E1）：常态卡与放大态左栏口径必须一致 —— 我驳回过的（dismissed）
    // 和自动复核过滤掉的（suppressed）都不再算「本处发现」。原来常态只过滤 suppressed、
    // 放大态过滤两者，于是同一处改动在两种形态下条数不一样（退回放大态才发现少了一条）。
    const fs = findingsOf(id).map((f, li) => ({ f, li }))
      .filter(x => x.f && x.f.status !== 'dismissed' && !x.f.suppressed);
    if (fs.length) {
      html += '<div class="card-findings"><div class="cf-title">本处 AI 发现（' + fs.length + ' 条 · 点条目看详情）</div>' +
        fs.map(({ f, li }) => {
          const es = effectiveSev(f);
          return `<div class="card-finding" data-find-hid="${esc(id)}" data-find-li="${li}" role="button" tabindex="0" title="打开详情：完整描述、依据、复核记录，可直接采纳/驳回">` +
          `<div class="card-sec"><span class="t"${sevOrigTip(f)} style="background:var(--sev-${es}-soft);color:var(--sev-${es})">${esc(SEV_LABEL[es] || es)} · ${esc(CAT_LABEL[f.category] || f.category)}</span>` +
          `${esc(f.title)}${f.status !== 'draft' ? '（' + esc(ST_LABEL[f.status] || f.status) + '）' : ''}</div>` +
          (f.description ? `<div class="card-sec" style="color:var(--muted)">${esc(f.description)}</div>` : '') +
          `<div class="cf-acts"><button type="button" class="mini cf-quote" data-quote-li="${li}" title="把这条问题的完整内容（含依据与建议）带进追问框">引用到追问</button>` +
          `<span class="cf-more">详情 ›</span></div>` +
          `</div>`;
        }).join('') + '</div>';
    }
    body.innerHTML = html;
    wireCardFindingDelegation();   // v2.15.49：委托绑定（幂等）
  }

  // v2.6.30：答案区三种态 —— pending（思考中）/ failed（超时或断网，给「点击重试」重发同一请求）/ 正常
  function answerHTML(h) {
    if (h.pending) return '<span class="loading">思考中…</span>';
    if (h.failed) return `${esc(h.a)}，<button class="mini retry-btn" title="重新发送同一条请求">点击重试</button>`;
    return esc(h.a);
  }
  // 失败条目的重试按钮：通用绑定（从 .m 的序号找回所属条目，渲染顺序与数组一一对应）
  function bindRetryButtons(container, getEntry) {
    container.querySelectorAll('.retry-btn').forEach(btn => {
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        const entry = getEntry(btn);
        if (entry && typeof entry.retry === 'function') entry.retry();
      });
    });
  }

  function renderThread(id) {
    const th = $('cardThread');
    const hist = state.threads[id] || [];
    if (!hist.length) { th.innerHTML = ''; return; }
    th.innerHTML = hist.map(h => {
      const via = h.via === 'agent' ? '<span class="tagx">本地 Agent</span>' : '';
      const refTag = h.ref
        ? `<div class="q-ref" title="这一问带上了你选中的材料（模型看到的是完整内容）">引用${esc(REF_LABEL[h.ref.kind] || '原文')}` +
          (h.ref.kind === 'code' ? '第 ' + esc(h.ref.lines || '?') + ' 行' : '') + '</div>'
        : '';
      return h.q
        ? `<div class="m">${refTag}<div class="q">问：${esc(h.q)}</div>${via}<div class="a">${answerHTML(h)}</div></div>`
        : `<div class="m"><span class="tagx">${h.via === 'agent' ? '本地 Agent 解读' : 'AI 实时解读'}</span><div class="a">${answerHTML(h)}</div></div>`;
    }).join('');
    bindRetryButtons(th, btn => {
      const m = btn.closest('.m');
      const idx = [...th.querySelectorAll('.m')].indexOf(m);
      return (state.threads[id] || [])[idx] || null;
    });
    th.scrollTop = th.scrollHeight;
  }

  function setPending(id, entry, pending) {
    entry.pending = pending;
    if (!pending) delete entry.pending;
    renderThread(id);
  }

  // ---------- v2.15.31：说明版本相关动作 ----------
  async function switchNoteVersion(v) {
    const id = state.currentHunkId;
    if (!id) return;
    try {
      const r = await api('/api/note/version', { key: state.key, hunkId: id, v: Number(v) });
      applyNoteResult(r);
    } catch (e) { toast(e.message); }
  }
  async function restoreNoteVersion(v) {
    const id = state.currentHunkId;
    if (!id) return;
    if (!confirm('把 v' + v + ' 的内容复制成一个新版本？历史不会被改写，之后仍可切回。')) return;
    try {
      const r = await api('/api/note/restore', { key: state.key, hunkId: id, v: Number(v) });
      applyNoteResult(r);
      toast('已恢复为新版本 v' + (r.hunk && r.hunk.cur));
    } catch (e) { toast(e.message); }
  }
  async function saveNoteVersion() {
    const id = state.currentHunkId;
    const ta = $('cardNoteTa');
    const text = (ta ? ta.value : '').trim();
    if (!id) return;
    if (!text) { toast('说明不能为空'); return; }
    try {
      const r = await api('/api/note/edit', { key: state.key, hunkId: id, body: text });
      applyNoteResult(r);
      toast('已保存为新版本 v' + (r.hunk && r.hunk.cur));
    } catch (e) { toast('保存失败：' + e.message); }
  }
  if ($('cardNoteVer')) {
    $('cardNoteVer').addEventListener('change', e => {
      if (noteEditing) { $('cardNoteVer').value = String(noteViewOf((state.store.hunks || {})[state.currentHunkId]).cur); toast('先保存或取消当前编辑'); return; }
      switchNoteVersion(e.target.value);
    });
  }
  if ($('cardNoteEdit')) {
    $('cardNoteEdit').addEventListener('click', () => {
      const pre = (state.store && state.store.hunks || {})[state.currentHunkId];
      const vw = noteViewOf(pre);
      if (!vw.versions.length) { toast('这处还没有说明，先「AI 实时解读」或生成'); return; }
      if (vw.cur !== vw.latest) { toast('历史版本只读，请先「回到最新」或「恢复此版本」'); return; }
      noteEditing = true;
      noteDraft = vw.body;
      renderCardBody(state.currentHunkId);
      const ta = $('cardNoteTa');
      if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    });
  }
  if ($('btnNoteSave')) $('btnNoteSave').addEventListener('click', () => saveNoteVersion());
  if ($('btnNoteCancel')) $('btnNoteCancel').addEventListener('click', () => {
    const ta = $('cardNoteTa');
    if (ta && ta.value.trim() !== String(noteDraft).trim()) {
      if (!confirm('放弃这次编辑？已输入的内容不会保存。')) return;
    }
    noteEditing = false;
    renderCardBody(state.currentHunkId);
  });

  $('cardClose').addEventListener('click', () => {
    state.pinned = false;
    hideCard();
    $('btnKeepHunk').classList.add('hidden');
    state.findNav = null; renderFindNav();   // 关卡片即退出「发现跳转」导航
    clearCardRef();                          // v2.15.24：换一处改动/关卡片，引用不该带到下一次
  });
  // v2.15.24：放大态的显示控制与引用清除
  $('cardHideCode').addEventListener('click', () => toggleCodeHidden());
  $('cardFont').addEventListener('click', () => cycleFontSize());
  $('cardRefClear').addEventListener('click', () => clearCardRef());
  // 偏好是长期选择：进页面就读回来（隐藏原文 / 字号），不每次重设
  applyCodeHidden(cardLS('crv_card_code_hidden', '0') === '1');
  applyFontSize(cardLS('crv_card_fs', '14'));
  $('askInput').addEventListener('focus', () => { state.pinned = true; });

  // 从评审发现跳转后的导航：上一条 / 下一条 / 回到列表
  $('btnFindPrev').addEventListener('click', () => gotoFindOffset(-1));
  $('btnFindNext').addEventListener('click', () => gotoFindOffset(1));
  $('btnFindBackList').addEventListener('click', () => {
    renderFindingsPanel();
    openModal($('findingsMask'));
  });

  // 卡片里也能直接「仅生成此文件」：不用滚回文件头去找按钮
  $('btnGenFile').addEventListener('click', () => {
    const file = state.currentFile;
    if (!file) return;
    state.pinned = false;
    hideCard();
    $('btnKeepHunk').classList.add('hidden');
    generateForPaths([file]);
  });

  // 方案 1：agent 实时解读后可一键「保存为该处说明」落库
  const keepBodies = {};
  function updateKeepBtn() {
    const id = state.currentHunkId;
    const pre = state.store && state.store.hunks && state.store.hunks[id];
    $('btnKeepHunk').classList.toggle('hidden', !(keepBodies[id] && !pre));
  }
  $('btnKeepHunk').addEventListener('click', async () => {
    const id = state.currentHunkId;
    if (!id || !keepBodies[id]) return;
    try {
      await api('/api/hunk/keep', { key: state.key, hunkId: id, body: keepBodies[id] });
      await refreshStore();
      renderCardBody(id);
      renderThread(id);
      updateCoverage(); renderFileList(); updateReviewBar({});
      refreshEstimate();
      $('btnKeepHunk').classList.add('hidden');
      toast('已保存为正式说明');
    } catch (e) { toast(e.message); }
  });

  // 拖拽
  (() => {
    const head = document.querySelector('.card-head');
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', e => {
      if (selCardEl.classList.contains('expanded')) return;   // v2.15.24：放大态居中，不许拖
      if (e.target.tagName === 'BUTTON') return;
      if (card.classList.contains('expanded')) return;   // v2.15.24：放大态居中，不许拖
      dragging = true; state.pinned = true; clearTimeout(hideTimer);
      sx = e.clientX; sy = e.clientY;
      ox = card.offsetLeft; oy = card.offsetTop;
      e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      const pos = clampFloatPos(card, ox + e.clientX - sx, oy + e.clientY - sy, 4);
      card.style.left = pos.left + 'px';
      card.style.top = pos.top + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  })();

  // ---------- AI 交互 ----------
  // v2.6：查看详细流程图（新窗口打开独立 HTML）
  $('btnFlowchart').addEventListener('click', () => {
    const id = state.currentHunkId;
    if (!id || !state.key) return;
    window.open('/api/flowchart?key=' + encodeURIComponent(state.key) + '&hunkId=' + encodeURIComponent(id), '_blank');
  });

  // 注意：click 事件会把 Event 当第一个参数传进来，必须包一层箭头函数
  $('btnExplain').addEventListener('click', () => runExplain());
  // v2.15.24：放大 / 收回（两张卡同一套逻辑）
  $('cardExpand').addEventListener('click', e => { e.stopPropagation(); toggleExpanded('card'); });
  $('selExpand').addEventListener('click', e => { e.stopPropagation(); toggleExpanded('sel'); });
  $('cardExpOpen').addEventListener('click', () => renderExpCode('card', true));
  // v2.6.30：实时解读抽成具名函数，便于「超时重试」用同一请求重发
  // presetId：重试时解读原来失败的那一处（不读当前卡片 —— 用户可能已经换到别处了）
  async function runExplain(presetId) {
    const id = arguments.length ? String(presetId) : state.currentHunkId;
    if (!id) { toast('先点一处改动打开说明卡，再用「实时解读」'); return; }
    state.pinned = true;
    $('cardErr').textContent = '';
    if (!state.threads[id]) state.threads[id] = [];
    const entry = { q: null, a: '', pending: true };
    state.threads[id].push(entry);
    // 失败后原地显示「点击重试」：重试 = 移除本条并针对同一处改动重发
    entry.retry = () => {
      state.threads[id] = (state.threads[id] || []).filter(x => x !== entry);   // v2.15.23：产物换过/被清空时 threads[id] 可能还不存在，裸 .filter 会把异常抛进 unhandledrejection（页面无提示、卡在「思考中…」）
      runExplain(id);
    };
    renderThread(id);
    try {
      // v2.34.1：同步等 agent / 模型出结果（后端 /api/explain 是同步返回的），用设置里的超时。
      const r = await api('/api/explain', { key: state.key, hunkId: id, useKb: state.useKb, repo: state.repo },
        longTaskTimeoutMs(1));
      entry.a = r.answer;
      entry.via = r.via;
      if (r.warning) toast(r.warning);
      setPending(id, entry, false);
      if (r.via === 'agent') {
        keepBodies[id] = r.answer;
        updateKeepBtn();
      }
    } catch (e) {
      if (e.code === 'TIMEOUT' || e.code === 'OFFLINE') {
        // 超时 / 断网：不整条删掉，原地标失败并给重试按钮（「思考中…」变为「请求超时，点击重试」）
        delete entry.pending;
        entry.failed = true;
        entry.a = e.code === 'TIMEOUT' ? '请求超时' : '无法连接本地服务';
        renderThread(id);
      } else {
        state.threads[id] = (state.threads[id] || []).filter(x => x !== entry);   // v2.15.23：产物换过/被清空时 threads[id] 可能还不存在，裸 .filter 会把异常抛进 unhandledrejection（页面无提示、卡在「思考中…」）
        renderThread(id);
        $('cardErr').textContent = e.message;
      }
    }
  }

  // presetQ：重试时用同一问题重发（不读输入框、不清空输入框）
  async function doAsk(presetQ, presetRef) {
    const id = state.currentHunkId;
    const q = arguments.length ? String(presetQ) : $('askInput').value.trim();
    if (!id) { toast('先点一处改动打开说明卡，再提问'); return; }
    if (!q) { toast('请先输入要问的问题'); return; }
    state.pinned = true;
    $('cardErr').textContent = '';
    if (!arguments.length) $('askInput').value = '';
    if (!state.threads[id]) state.threads[id] = [];
    // v2.15.24：引用快照 —— 界面显示原问题 + 「引用第 x 行」，发给模型的 question 带上代码片段。
    // 引用只在「这一次提问」里有效，发完就清，避免下一问莫名其妙带着上一段的代码。
    const refSnap = arguments.length ? (presetRef || null)
      : (cardRef ? { kind: cardRef.kind, lines: cardRef.lines, text: cardRef.text, findingIndex: cardRef.findingIndex } : null);
    // v2.15.48：拼装收敛到 buildAskQuestion（原来内联在这里，且把说明/发现正文套了代码围栏）
    const question = buildAskQuestion(q, refSnap);
    const entry = { q, a: '', pending: true, ref: refSnap ? { kind: refSnap.kind, lines: refSnap.lines } : null };
    state.threads[id].push(entry);
    renderThread(id);
    if (!arguments.length) clearCardRef();
    try {
      // v2.34.1：同步等 agent / 模型出结果（后端 /api/ask 是同步返回的），用设置里的超时。
      const r = await api('/api/ask', { key: state.key, hunkId: id, question, useKb: state.useKb, repo: state.repo,
        ...(refSnap?.kind === 'finding' ? { sourceKind: 'findings', findingIndex: refSnap.findingIndex } : {}) },
        longTaskTimeoutMs(1));
      entry.a = r.answer;
      entry.via = r.via;
      if (r.warning) toast(r.warning);
      setPending(id, entry, false);
    } catch (e) {
      if (e.code === 'TIMEOUT' || e.code === 'OFFLINE') {
        // 超时 / 断网：原地标失败 + 重试按钮（用同一问题重发）
        delete entry.pending;
        entry.failed = true;
        entry.a = e.code === 'TIMEOUT' ? '请求超时' : '无法连接本地服务';
        entry.retry = () => {
          state.threads[id] = (state.threads[id] || []).filter(x => x !== entry);   // v2.15.23：产物换过/被清空时 threads[id] 可能还不存在，裸 .filter 会把异常抛进 unhandledrejection（页面无提示、卡在「思考中…」）
          doAsk(q, refSnap);
        };
      } else {
        entry.a = '（提问失败：' + e.message + '）';
      }
      renderThread(id);
    }
  }
  // 注意：click 事件会把 Event 当第一个参数传进来，必须包一层箭头函数
  $('btnAsk').addEventListener('click', () => doAsk());
  $('askInput').addEventListener('keydown', e => { if (e.key === 'Enter') doAsk(); });

  // ---------- 划词分析：选中几行代码 → 右上角小按钮 → 对话卡 ----------
  const SEL_MIN_CHARS = 4, SEL_MAX_CHARS = 6000, SEL_MAX_ROWS = 80;
  const selThreads = {};        // selId -> [{q, a, pending}]
  let lastSel = null;           // 选区快照（含 Range，用于滚动时重算位置）
  let hintOn = false;           // 小按钮是否处于激活态
  let followTick = 0;
  let selBound = false;
  let selId = null;             // 当前打开的选区对话
  let selPinned = false;

  const selHintEl = $('selHint');
  const selCardEl = $('selCard');

  function fnv(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function isOurUi(node) {
    const el = node && node.nodeType === 3 ? node.parentElement : node;
    return !!(el && el.closest && el.closest('.card, #selHint, .mask, #toast'));
  }

  function selRowOf(node) {
    const el = node && node.nodeType === 3 ? node.parentElement : node;
    if (!el || !el.closest) return null;
    const tr = el.closest('tr');
    return tr && tr.closest('table.diff') ? tr : null;
  }

  // v2.7.0：从已加载的完整 hunks 里拼出某一处的上下文（划词分析用）
  // v2.15.30：原来固定「从 hunk 头取 120 行、再截到 1600 字符」——比服务端还紧，而且选区在 hunk
  // 后半段时几乎取不到相邻代码。现在围绕选区所在行取窗口，上限放宽到 200 行 / 6000 字符，
  // 并回报「该 hunk 共多少行、实际给了多少行」，让服务端能如实告诉模型「有没有被截断」。
  const HUNK_CTX_LINES = 200, HUNK_CTX_CHARS = 6000;
  function hunkContextOf(filePath, hunkId, anchorLine) {
    if (!hunkId) return { text: '', total: 0, shown: 0 };
    const full = state.fileCache.get(filePath);
    if (!Array.isArray(full)) return { text: '', total: 0, shown: 0 };
    const h = full.find(x => x && x.id === hunkId);
    if (!h || !Array.isArray(h.lines) || !h.lines.length) return { text: '', total: 0, shown: 0 };
    const lines = h.lines;
    const total = lines.length;
    // 定位选区：hunk 行里带有行号，用 anchorLine 找到最接近的一行；找不到就从头开始
    let start = 0;
    if (anchorLine) {
      const at = lines.findIndex(l => {
        const m = /^\s*(\d+)/.exec(String(l));
        return m && Number(m[1]) >= anchorLine;
      });
      if (at > 0) start = Math.max(0, at - Math.floor(HUNK_CTX_LINES / 3));
    }
    const picked = lines.slice(start, start + HUNK_CTX_LINES);
    const head = h.header ? h.header + '\n' : '';
    let text = (head + picked.join('\n'));
    if (text.length > HUNK_CTX_CHARS) text = text.slice(0, HUNK_CTX_CHARS);
    return { text, total, shown: picked.length, start };
  }

  function hunkHeadOf(tr) {
    let p = tr.previousElementSibling;
    while (p) {
      // v2.7.0：hunk 头文本已改成「第 N 行附近 · 函数名」，原始 @@ 头放 dataset 里，避免文本切分失准
      if (p.classList.contains('hunk-head')) {
        return p.dataset.header || (p.textContent || '').split(' · ')[0].trim();
      }
      p = p.previousElementSibling;
    }
    return '';
  }

  // 逐行还原成「行号 + 标记 + 代码」：左右对比视图下取选区真正跨到的半边
  function selRowInfo(tr, range) {
    const cells = [...tr.children];
    const codeCells = cells.filter(td => td.classList && td.classList.contains('code'));
    if (!codeCells.length) return null;
    let cell = codeCells[0];
    if (codeCells.length > 1) {
      cell = codeCells.find(c => { try { return range.intersectsNode(c); } catch (e) { return false; } })
        || codeCells[codeCells.length - 1];
    }
    const idx = cells.indexOf(cell);
    const lnCell = idx > 0 ? cells[idx - 1] : null;
    const lnText = lnCell ? (lnCell.textContent || '').trim() : '';
    const lineNo = /^\d+$/.test(lnText) ? Number(lnText) : null;
    const marker = cell.classList.contains('add') || tr.classList.contains('add') ? '+'
      : cell.classList.contains('del') || tr.classList.contains('del') ? '-'
      : ' ';
    return { marker, lineNo, text: (cell.textContent || '').replace(/\s+$/, '') };
  }

  function selectionPayload() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const raw = String(sel.toString() || '');
    if (raw.trim().length < SEL_MIN_CHARS) return null;
    if (raw.length > SEL_MAX_CHARS) {
      // v2.15.30：原来是静默 return null —— 用户选多了只会觉得「选了没反应」。
      toast('选区太大了（' + raw.length + ' 字符），请缩小到 ' + SEL_MAX_CHARS + ' 字符以内再问');
      return null;
    }

    const range = sel.getRangeAt(0);
    if (!range) return null;
    if (isOurUi(range.startContainer) || isOurUi(range.endContainer)) return null;

    const firstRow = selRowOf(range.startContainer);
    if (!firstRow) return null;
    const table = firstRow.closest('table.diff');
    const block = firstRow.closest('.file-block');
    const filePath = (block && block.dataset.path) || '(未知文件)';

    let rows = [...table.querySelectorAll('tr')].filter(tr => {
      if (tr.classList.contains('hunk-head') || tr.classList.contains('split-head') || tr.classList.contains('expand-row')) return false;
      if (!tr.querySelector('td.code')) return false;
      try { return range.intersectsNode(tr); } catch (e) { return tr === firstRow; }
    });
    if (!rows.length) rows = [firstRow];
    if (rows.length > SEL_MAX_ROWS) {
      toast('选区跨了 ' + rows.length + ' 行，最多支持 ' + SEL_MAX_ROWS + ' 行；已只取前 ' + SEL_MAX_ROWS + ' 行');
    }
    rows = rows.slice(0, SEL_MAX_ROWS);

    const picked = rows.map(tr => selRowInfo(tr, range)).filter(Boolean);
    if (!picked.length) return null;
    const code = picked.map(r => `${r.lineNo !== null ? String(r.lineNo).padStart(5) : '     '} ${r.marker}${r.text}`).join('\n');

    const nums = picked.map(r => r.lineNo).filter(n => n !== null);
    const lines = nums.length
      ? (nums[0] === nums[nums.length - 1] ? `第 ${nums[0]} 行` : `第 ${nums[0]}-${nums[nums.length - 1]} 行`)
      : '';

    const hunkId = rows.map(tr => tr.dataset.hunkId).filter(Boolean)[0] || '';
    // v2.7.0：state.files 是轻量视图（liteFile，不含 diffText），从它取上下文永远是空串。
    // 改从已加载的完整 hunks（state.fileCache）里拼出这一处的代码，服务端才拿得到上下文。
    const anchorLine = nums.length ? nums[0] : 0;
    const ctxPack = hunkContextOf(filePath, hunkId, anchorLine);
    const hunkContext = ctxPack.text;

    const rect = range.getBoundingClientRect();
    const sc = scrollerXY();          // 页面绝对坐标的换算要基于真实滚动容器（main），window.scrollX/Y 恒为 0
    return {
      id: 'sel:' + fnv([filePath, lines, code].join('|')),
      file: filePath,
      lines,
      hunkId, hunkHeader: hunkHeadOf(firstRow),
      code,
      hunkContext,
      // v2.15.30：把「该处改动共多少行 / 实际给了多少行」一并上报，服务端才能如实告诉模型有没有截断
      hunkTruncated: ctxPack.total,
      hunkShown: ctxPack.shown,
      rows: picked.length,
      raw: raw.slice(0, 2000),
      rect,
      range: range.cloneRange(),
      anchor: {
        left: rect.left + sc.x, right: rect.right + sc.x,
        top: rect.top + sc.y, bottom: rect.bottom + sc.y
      }
    };
  }

  // 选区此刻在视口里的位置：滚动、缩放、展开上下文后都能重新算
  function liveSelRect() {
    if (!lastSel) return null;
    const r = lastSel.range;
    if (r && r.startContainer && r.startContainer.isConnected) {
      try {
        const rect = r.getBoundingClientRect();
        if (rect && (rect.width || rect.height)) return rect;
      } catch (e) { /* 节点被重建：退回快照 */ }
    }
    const a = lastSel.anchor;
    if (!a) return lastSel.rect || null;
    const sc = scrollerXY();   // 绝对坐标 → 视口坐标：同样按真实滚动容器换算
    return {
      left: a.left - sc.x, right: a.right - sc.x,
      top: a.top - sc.y, bottom: a.bottom - sc.y
    };
  }

  // 锚在「选中代码的右上角」：右边缘对齐选区，整体压在选区上沿之外
  function positionSelHint(rect) {
    if (!rect) return;
    const w = selHintEl.offsetWidth || 132;
    const h = selHintEl.offsetHeight || 26;
    let left = rect.right - w;
    let top = rect.top - h - 6;
    if (top < 6) top = rect.bottom + 6;                 // 选区贴顶就翻到下方
    left = Math.min(Math.max(6, left), Math.max(6, window.innerWidth - w - 6));
    top = Math.min(Math.max(6, top), Math.max(6, window.innerHeight - h - 6));
    selHintEl.style.left = Math.round(left) + 'px';
    selHintEl.style.top = Math.round(top) + 'px';

    // 别和说明卡片叠在一起：重叠时把小按钮放前面（卡片的对话仍保留）
    if (!card.classList.contains('hidden')) {
      const r = card.getBoundingClientRect();
      if (r.width && left < r.right && left + w > r.left && top < r.bottom && top + h > r.top) {
        clearTimeout(hideTimer);
        hideCard();                 // v2.15.25：走统一入口，放大态先收回再隐藏（否则留下的 expanded 会害下次 showCard）
        state.pinned = false;
      }
    }
  }

  function followSelHint() {
    if (!hintOn) return;
    const rect = liveSelRect();
    if (!rect) { hideSelHint(); return; }
    const inView = rect.bottom > 2 && rect.top < window.innerHeight - 2 &&
                   rect.right > 2 && rect.left < window.innerWidth - 2;
    if (!inView) { selHintEl.classList.add('hidden'); return; }
    selHintEl.classList.remove('hidden');
    positionSelHint(rect);
  }

  function scheduleFollow() {
    if (!hintOn || followTick) return;
    followTick = requestAnimationFrame(() => { followTick = 0; followSelHint(); });
  }

  function hideSelHint() {
    hintOn = false;
    lastSel = null;
    selHintEl.classList.add('hidden');
  }

  function maybeShowSelHint() {
    if (!state.files.length) return;
    const ctx = selectionPayload();
    if (!ctx) { hideSelHint(); return; }
    lastSel = ctx;
    hintOn = true;
    if (selCardEl.classList.contains('hidden') && !state.pinned) {
      clearTimeout(hideTimer);
      hideCard();
    }
    followSelHint();
  }

  function positionSelCard(rect) {
    const w = selCardEl.offsetWidth || 480;
    const h = selCardEl.offsetHeight || 320;
    let left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - w - 16));
    let top = rect.bottom + 12;
    if (top + h > window.innerHeight - 12) top = rect.top - h - 12;
    top = Math.max(12, Math.min(top, Math.max(12, window.innerHeight - h - 12)));
    selCardEl.style.left = Math.round(left) + 'px';
    selCardEl.style.top = Math.round(top) + 'px';
  }

  function closeSelCard() {
    selCardEl.classList.add('hidden');
    selId = null;
    selPinned = false;
  }

  let selCtxFull = '';      // v2.15.24：放大态左栏用完整选中代码（预览区会截断到 1400 字符）
  function openSelCard(ctx) {
    selCtxFull = String(ctx.code || '');
    clearTimeout(hideTimer);
    hideCard();
    selId = ctx.id;
    selPinned = false;
    $('selFile').textContent = ctx.file;
    $('selPos').textContent = (ctx.lines || '未取到行号') + ` · ${ctx.rows} 行`;
    $('selErr').textContent = '';
    const pv = $('selPreview');
    pv.textContent = ctx.code.length > 1400 ? ctx.code.slice(0, 1400) + '\n…' : ctx.code;
    selCardEl.classList.remove('hidden');
    positionSelCard(ctx.rect);
    const autoLeft = selCardEl.style.left, autoTop = selCardEl.style.top;
    renderSelThread();
    requestAnimationFrame(() => {
      if (!selCardEl.classList.contains('hidden') && !selPinned &&
          selCardEl.style.left === autoLeft && selCardEl.style.top === autoTop) {
        positionSelCard(ctx.rect);
      }
    });

    const hist = selThreads[ctx.id] || [];
    if (!hist.length) runSelAnalysis(ctx);
  }

  function renderSelThread() {
    const th = $('selThread');
    const hist = (selId && selThreads[selId]) || [];
    if (!hist.length) { th.innerHTML = ''; th.classList.add('hidden'); return; }
    th.classList.remove('hidden');
    th.innerHTML = hist.map(h => h.q
      ? `<div class="m"><div class="q">问：${esc(h.q)}</div>${h.via === 'agent' ? '<span class="tagx">本地 Agent</span>' : ''}<div class="a">${answerHTML(h)}</div></div>`
      : `<div class="m"><span class="tagx">${h.via === 'agent' ? '本地 Agent · 选中代码' : 'AI 解读选中代码'}</span><div class="a">${answerHTML(h)}</div></div>`
    ).join('');
    bindRetryButtons(th, btn => {
      const m = btn.closest('.m');
      const idx = [...th.querySelectorAll('.m')].indexOf(m);
      return (selThreads[selId] || [])[idx] || null;
    });
    th.scrollTop = th.scrollHeight;
  }

  async function runSelAnalysis(ctx) {
    const entry = { q: null, a: '', pending: true };
    (selThreads[ctx.id] = selThreads[ctx.id] || []).push(entry);
    if (selId === ctx.id) renderSelThread();
    try {
      // v2.34.1：同步等 agent / 模型出结果（后端 /api/sel-explain 是同步返回的），用设置里的超时。
      const r = await api('/api/sel-explain', {
        key: state.key, selId: ctx.id, file: ctx.file, lines: ctx.lines,
        hunkId: ctx.hunkId, hunkHeader: ctx.hunkHeader, code: ctx.code, hunkContext: ctx.hunkContext,
        hunkTruncated: ctx.hunkTruncated || 0, hunkShown: ctx.hunkShown || 0,
        useKb: state.useKb, repo: state.repo
      }, longTaskTimeoutMs(1));
      entry.a = r.answer;
      entry.via = r.via;
      if (r.warning) toast(r.warning);
      delete entry.pending;
    } catch (e) {
      if (e.code === 'TIMEOUT' || e.code === 'OFFLINE') {
        // v2.6.30：超时 / 断网：原地标失败 + 重试（重发同一段选中代码），不静默删条目
        delete entry.pending;
        entry.failed = true;
        entry.a = e.code === 'TIMEOUT' ? '请求超时' : '无法连接本地服务';
        entry.retry = () => {
          selThreads[ctx.id] = (selThreads[ctx.id] || []).filter(x => x !== entry);
          runSelAnalysis(ctx);
        };
        if (selId === ctx.id) renderSelThread();
      } else {
        selThreads[ctx.id] = (selThreads[ctx.id] || []).filter(x => x !== entry);
        if (selId === ctx.id) $('selErr').textContent = e.message;
      }
    }
    if (selId === ctx.id) renderSelThread();
  }

  // presetQ：重试时用同一问题重发（不读输入框、不清空输入框）
  async function askSel(presetQ) {
    const q = arguments.length ? String(presetQ) : $('selAskInput').value.trim();
    if (!selId) { toast('先选中一段代码，再提问'); return; }
    if (!q) { toast('请先输入要问的问题'); return; }
    const id = selId;
    selPinned = true;
    $('selErr').textContent = '';
    if (!arguments.length) $('selAskInput').value = '';
    const entry = { q, a: '', pending: true };
    (selThreads[id] = selThreads[id] || []).push(entry);
    renderSelThread();
    try {
      // v2.34.1：同步等 agent / 模型出结果（后端 /api/sel-ask 是同步返回的），用设置里的超时。
      const r = await api('/api/sel-ask', {
        key: state.key, selId: id, question: q, useKb: state.useKb, repo: state.repo
      }, longTaskTimeoutMs(1));
      entry.a = r.answer;
      entry.via = r.via;
      if (r.warning) toast(r.warning);
      delete entry.pending;
    } catch (e) {
      if (e.code === 'TIMEOUT' || e.code === 'OFFLINE') {
        // v2.6.30：超时 / 断网：原地标失败 + 重试按钮（用同一问题重发）
        delete entry.pending;
        entry.failed = true;
        entry.a = e.code === 'TIMEOUT' ? '请求超时' : '无法连接本地服务';
        entry.retry = () => {
          selThreads[id] = (selThreads[id] || []).filter(x => x !== entry);
          askSel(q);
        };
      } else {
        entry.a = '（提问失败：' + e.message + '）';
      }
    }
    if (selId === id) renderSelThread();
  }

  // 注意：click 事件会把 Event 当第一个参数传进来，必须包一层箭头函数
  $('selAskBtn').addEventListener('click', () => askSel());
  $('selAskInput').addEventListener('input', () => { selPinned = true; });
  $('selAskInput').addEventListener('keydown', e => { if (e.key === 'Enter') askSel(); });
  $('selClose').addEventListener('click', () => { selPinned = false; closeSelCard(); });

  // 小按钮：按下时阻止默认，否则浏览器会先清掉选区
  selHintEl.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
  selHintEl.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const ctx = lastSel;
    if (!ctx) return;
    // 页面可能已经滚动过：按当前实时位置定位对话卡
    const rect = liveSelRect() || ctx.rect;
    hideSelHint();
    openSelCard(rect ? Object.assign({}, ctx, { rect }) : ctx);
  });

  // 选区对话卡拖拽
  (() => {
    const head = selCardEl.querySelector('.card-head');
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', e => {
      if (e.target.tagName === 'BUTTON') return;
      if (selCardEl.classList.contains('expanded')) return;   // v2.15.25：放大态居中，不许拖（与说明卡同口径）
      dragging = true; selPinned = true;
      sx = e.clientX; sy = e.clientY;
      ox = selCardEl.offsetLeft; oy = selCardEl.offsetTop;
      e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      const pos = clampFloatPos(selCardEl, ox + e.clientX - sx, oy + e.clientY - sy, 4);
      selCardEl.style.left = pos.left + 'px';
      selCardEl.style.top = pos.top + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  })();

  // 从产物里恢复选区对话（重开页面还能接着聊）
  function loadSelThreads() {
    const sels = (state.store && state.store.sels) || {};
    for (const [id, s] of Object.entries(sels)) {
      if (selThreads[id] && selThreads[id].length) continue;    // 页面内的更新优先
      if (!s || !Array.isArray(s.thread) || !s.thread.length) continue;
      selThreads[id] = s.thread.map(t => ({ q: t.q, a: t.a, via: t.via }));
    }
  }

  function bindSelection() {
    if (selBound) return;
    selBound = true;

    document.addEventListener('mousedown', e => {
      if (isOurUi(e.target)) return;
      hideSelHint();
      if (selRowOf(e.target)) {
        state.selecting = true;                 // 拖选期间不弹说明卡
        if (!state.pinned) { clearTimeout(hideTimer); hideCard(); }
      }
    }, true);

    document.addEventListener('mouseup', e => {
      const wasRow = state.selecting;
      state.selecting = false;
      if (isOurUi(e.target)) return;
      setTimeout(() => { if (wasRow || !window.getSelection().isCollapsed) maybeShowSelHint(); }, 10);
    }, true);

    // 键盘扩选（Shift+方向键 / Cmd+A）；Esc 由集中式快捷键 handler 统一处理
    document.addEventListener('keyup', e => {
      const extend = (e.shiftKey && /^Arrow/.test(e.key)) || (e.key === 'a' && (e.metaKey || e.ctrlKey));
      if (extend) setTimeout(maybeShowSelHint, 10);
    }, true);

    // 滚动 / 缩放：小按钮跟着选中代码走
    window.addEventListener('scroll', scheduleFollow, { capture: true, passive: true });
    window.addEventListener('resize', scheduleFollow);
  }

  // ---------- 产物管理 ----------
  function updateReviewBar(info) {
    const bar = $('reviewBar');
    if (!state.files.length && !state.mr) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    refreshRepoCtx();                 // v2.7.0：状态行首位是「repo 名 · base → target」，点一下展开配置区
    const metaEl = $('reviewMeta');
    const meta = state.store && state.store.meta;
    const n = coveredHunkIds().size;   // v2.15.3：生成进行中也如实计数
    const total = state.files.reduce((s, f) => s + f.hunks.length, 0);
    if (state.storeError) {
      // v2.6.30：产物读取失败不再伪装成「没有产物」，如实展示并给重试入口
      metaEl.textContent = '';
      const chip = document.createElement('span');
      chip.className = 'retry-hint';
      chip.textContent = '产物读取失败，点击重试';
      chip.title = (state.storeError && state.storeError.message) || String(state.storeError);
      chip.addEventListener('click', retryStore);
      metaEl.appendChild(chip);
    } else {
      metaEl.textContent = meta
        ? `产物：${meta.model || '未记录模型'} · ${meta.generatedAt ? String(meta.generatedAt).slice(0, 16).replace('T', ' ') : '时间未知'} · 已覆盖 ${n}/${total} 处` +
          (meta.kbUsed ? ` · 知识库命中 ${meta.kbUsed} 段` : '') +
          (meta.findingsModel ? ` · 发现模型 ${meta.findingsModel}` : '')
        : `尚未生成说明（共 ${total} 处改动可解读）`;
    }
    // v2.15.47：「复核证据不足」记住上次选择（默认开）
  (function wireAutoVerify() {
    const box = $('autoVerify');
    if (!box) return;
    try { const v = localStorage.getItem('argus_auto_verify'); if (v !== null) box.checked = v !== '0'; } catch (e) { /* 忽略 */ }
    box.addEventListener('change', () => { try { localStorage.setItem('argus_auto_verify', box.checked ? '1' : '0'); } catch (e) { /* 忽略 */ } });
  })();

  $('kbToggle').checked = state.useKb;
    updateKbCountLabel();
    updateCriticBadge();   // v2.9.5：审稿待改进数
    // MR 模式：显示 MR 徽章与「回写」按钮；知识库开关仍不可用（要本地 git 仓库，MR 产物没有）。
    // 注意：说明生成在 MR 态**是可用的**（请求体带 mr，服务端 resolveMrRepo 拉源码后走同一链路），
    // 别再把这条注释当成「主按钮该禁用」的依据。
    const mrB = $('mrBadge');
    if (mrB) {
      mrB.classList.toggle('hidden', !state.mr);
      if (state.mr) {
        mrB.textContent = `GitLab MR !${state.mr.iid} · ${state.mr.title || ''}`.slice(0, 80);
        // v2.20（回链）：有 webUrl 才做成可点（没有链接的 MR 记录不该装作可点）
        if (state.mr.webUrl) { mrB.dataset.link = '1'; mrB.title = '点击回到 GitLab 打开这个 MR：' + state.mr.webUrl; }
        else { delete mrB.dataset.link; mrB.title = '当前评审对象是 GitLab Merge Request'; }
      }
    }
    // v2.23（P1-2）：这个 MR 来自哪套 GitLab + 用的是哪个组合（点击直达该实例配置）
    renderMrInstanceChip();
    renderPublication();
    // 「更多」菜单里的「回写」小节只对 MR 评审显示（整段一起显隐，避免留下空标题）
    const pushWrap = $('moreMrWrap');
    if (pushWrap) pushWrap.classList.toggle('hidden', !state.mr);
    if (state.mr) {
      $('kbToggle').disabled = true;
    } else {
      $('kbToggle').disabled = !state.kbDocs;
    }
    // BugFix(MR 生成)：说明生成在 MR 模式下同样可用（请求体带 mr，服务端拉源码后走同一链路），
    // 这里不再按 state.mr 改写 title 成「需本地仓库」——那句话已经不成立，等于给用户错误解释。
    // 仍保留「别覆盖角色门控写下的 title」的既有约定。
    const genBtn = $('btnGenerate');
    if (genBtn && !genBtn.dataset.origTitle) {
      genBtn.title = '为差异生成 AI 改动说明（可先查看成本评估）';
    }
    // v2.7.0（5.7）：「全部重算」与说明卡上的「仅生成此文件」同口径（MR 态也可用）
    const regenBtn = $('btnRegen');
    if (regenBtn && !regenBtn.dataset.origTitle) {
      regenBtn.title = '忽略已有产物，全部重新生成（会先弹成本确认）';
    }
    const genFileBtn = $('btnGenFile');
    if (genFileBtn) {
      genFileBtn.disabled = false;
      genFileBtn.title = '只给这个文件生成说明（成本最小）';
    }
    // v2.7.0：动作按钮的可用性集中判断（有对象 + 角色够），避免「点了才吃 403」
    syncActionAvailability();
    renderRiskBadges();
    refreshCommentCount();
    refreshFindingsBadge();
  }

  // v2.7.0：评审栏最左「repo 名 · base → target」，点击展开配置区（路径信息回到它该在的位置）
  function repoShortName() {
    // v2.20.5：MR 模式下 repo 是逻辑标识 `gitlab-mr:<projectId>!<iid>`，
    // 按路径切分只会得到 `1!1`（用户截图里那个 `gitlab-mr:1!1` 就是这么来的）。
    // 该显示的是「MR 所属项目」——优先用 MR 元信息里的项目路径，退而求其次用 MR 编号。
    const mr = state.mr;
    if (/^gitlab-mr:/.test(String(state.repo || ''))) {
      if (mr && mr.projectPath) return mr.projectPath;
      // 老产物没有 projectPath：从 webUrl 里取（.../<namespace>/<project>/-/merge_requests/N）。
      // 这一步不能省 —— 只补后端字段的话，已经存在于磁盘上的产物依然显示 `1`（实测）。
      const u = (mr && mr.webUrl) || '';
      const mu = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/\d+/.exec(u);
      if (mu) return mu[1];
      const m = /^gitlab-mr:(\d+)!(\d+)$/.exec(String(state.repo || ''));
      if (mr && mr.iid != null) return `MR !${mr.iid}`;
      return m ? `MR !${m[2]}` : 'GitLab MR';
    }
    const p = state.repo || $('repoPath').value.trim() || '';
    return p.split(/[/\\]/).filter(Boolean).pop() || '未选择仓库';
  }
  function refreshRepoCtx() {
    const el = $('rbRepoCtx');
    if (!el) return;
    const base = state.base || $('baseBranch').value || '?';
    const target = state.target || $('targetBranch').value || '?';
    el.textContent = `${repoShortName()} · ${base} → ${target}`;
    el.title = `当前评审对象：${state.repo || '（未加载仓库）'}\n对比基线 ${base} → 待评审分支 ${target}\n点击展开配置区，换仓库 / 换分支`;
  }

  // v2.7.0：导航「发现清单」上的待处置徽章（0 条时不显示）
  function refreshFindingsBadge() {
    const el = $('findingsBadge');
    if (!el) return;
    const n = allFindings().filter(f => f.status === 'draft').length;
    el.textContent = n ? ` ${n}` : '';
    el.title = n ? `${n} 条待处置（草稿）` : '';
  }

  // v2.18：原「单模型 / 并行 / 本地 agent」可点段控已删除（策略由组合推导，保留会出现两个真相）。
  // 这里的职责交给工具条徽章 #presetBadge（文本含模式词），见 syncPresetBadge()。

  // v2：风险总览徽章（严重度四色，全站同义）
  function renderRiskBadges() {
    const el = $('riskBadges');
    if (!el) return;
    const all = allFindings();
    if (!all.length) { el.innerHTML = ''; return; }
    const open = all.filter(f => f.status === 'draft');
    const counts = { blocker: 0, major: 0, minor: 0, info: 0 };
    for (const f of open) { const s = effectiveSev(f); if (counts[s] !== undefined) counts[s]++; }
    el.innerHTML = SEV_ORDER.map(s => {
      const on = counts[s] > 0;
      const active = state.sevFilter === s;
      return `<span class="risk-chip sev-chip ${s === 'blocker' ? '' : 'sev-' + s}${active ? ' active' : ''}${on ? '' : ' off'}"` +
        ` data-sev="${s}" title="${on ? '点击只看「' + SEV_LABEL[s] + '」级发现（再点取消筛选）' : '当前没有该等级的待处置项'}">${SEV_LABEL[s]} <b>${counts[s]}</b></span>`;
    }).join('') + (open.length < all.length
      ? `<span class="risk-chip none">已处置 ${all.length - open.length}</span>` : '');
    el.querySelectorAll('.sev-chip:not(.off)').forEach(chip => {
      chip.addEventListener('click', () => openFindingsFiltered(chip.dataset.sev));
    });
  }

  // 点风险徽章 = 打开评审发现面板并按该严重度筛选；再点同等级 = 取消筛选
  function openFindingsFiltered(sev) {
    state.sevFilter = (state.sevFilter === sev) ? null : sev;
    renderRiskBadges();
    renderFindingsPanel();
    openModal($('findingsMask'));
  }

  function updateKbCountLabel() {
    // 工具条只放结论（空 / N 篇），完整说明放 title，避免一长串提示把工具条撑乱
    const el = $('kbCount');
    if (el) el.textContent = state.kbDocs ? `${state.kbDocs} 篇` : '空';
    const wrap = $('kbToggleWrap');
    if (wrap) {
      wrap.title = state.kbDocs
        ? `知识库已导入 ${state.kbDocs} 篇：生成说明与提问时自动检索相关片段注入上下文`
        : '知识库为空：点右上角「知识库」导入后，生成说明与提问会自动检索相关片段';
    }
    $('kbToggle').disabled = !state.kbDocs;
  }

  $('btnClear').addEventListener('click', async () => {
    if (!state.key) return;
    // v2.6.30：实际删除范围远不止「说明与问答」——评论、AI 发现、选区对话、流程图都会一起删。
    // 确认文案必须如实列出全部，并要求输入「删除」二字防误触（沿用原生确认对话框风格）
    const words =
      '将永久删除且不可恢复：\n' +
      '· 已生成的 AI 说明（全部改动处）\n' +
      '· 实时解读与追问的问答记录\n' +
      '· 划词分析的对话记录\n' +
      '· 行级评审评论与回复（含已采纳的 AI 发现落成的评论）\n' +
      '· AI 评审发现及其处置状态\n' +
      '· 已生成的代码流程图\n' +
      '（知识库文档与已归档报告不受影响）\n\n' +
      '确认请输入「删除」二字：';
    if (prompt(words) !== '删除') { toast('未输入「删除」，已取消清除'); return; }
    try {
      await api('/api/store/clear', { key: state.key });
    } catch (e) { cfgError('清除失败：' + (e.message || String(e))); return; }
    state.store = null; state.threads = {}; state.storeError = null;
    ratingDrawer = {};
    hideCard(); state.pinned = false;
    updateCoverage(); renderFileList(); updateReviewBar({});
    refreshEstimate();
    toast('已清除记录，下次可重新生成');
  });

  $('btnRegen').addEventListener('click', () => openCostModal('all'));

  // 「更多」/「报告」菜单：点任一项后自动收起；点面板外面也收起（原生 details 不会自己关）；
  // Esc 收起由集中式快捷键 handler 的 closeTopLayer() 统一处理
  (() => {
    const menus = [$('moreMenu'), $('reportMenu')].filter(Boolean);
    for (const menu of menus) {
      menu.querySelectorAll('.more-body button').forEach(b => {
        b.addEventListener('click', () => { menu.open = false; });
      });
    }
    document.addEventListener('click', (e) => {
      for (const menu of menus) {
        if (menu.open && !menu.contains(e.target)) menu.open = false;
      }
    });
  })();

  $('btnExport').addEventListener('click', () => {
    if (!state.key) return;
    // v2.7.0：导不出时给一句为什么（原来是无声无息什么都不发生）
    if (!(state.store && state.store.md)) { toast('还没有生成说明，导不出 AI_REVIEW.md'); return; }
    window.location.href = '/api/export?key=' + state.key;
  });

  // ---------- 生成流程（含成本确认） ----------
  $('btnGenerate').addEventListener('click', () => openCostModal('missing'));

  // v2.6.31：局部重建（仅生成此文件 / 重建这几处）必须跟随「当前配置 + 既有产物」——
  // 此前快速通道漏传 viaAgent/flowchart，导致用模型直连覆盖了 agent 写的说明、流程图留在旧版本。
  // 规则：设置里开了本地 agent 就默认 agent 深读；流程图默认跟上次勾选，本评审已有流程图产物时默认重建。
  function fcDefaultOn() {
    const hasFc = !!(state.store && state.store.flowcharts && Object.keys(state.store.flowcharts).length);
    // v2.19（T03b）：按仓库记（服务端 prefs，localStorage 兜底）。本评审已有流程图产物时默认重建。
    const saved = prefsLsGet(fcLsKey(prefsRepoNow())) !== null
      ? prefsLsGet(fcLsKey(prefsRepoNow())) : prefsLsGet(LEGACY_FC_KEY);
    if (saved !== null && !prefsLive()) return saved === '1';
    return prefsLive() ? !!prefsState.data.flowchart : hasFc;
  }
  function genPrefs() {
    const viaAgent = !!state.agentEnabled;
    return { viaAgent, flowchart: (state.genPresetId ? hasAgentPick() : viaAgent) && fcDefaultOn() };
  }

  async function generateForPaths(paths) {
    // v2.6.32：单文件重建始终先弹一次确认窗——方式（模型/agent）与流程图由你亲手确认，
    // 不再静默直跑（确认窗内会按所选文件实时估算成本，默认值跟随当前配置与既有产物）
    openCostModal('paths', paths, null, null, genPrefs().viaAgent);
  }

  // ==========================================================================
  // v2.34.2：MR 产物手动点「生成 AI 说明」与 webhook 触发对齐（只对齐 preset 与最终 intent）
  //
  // 口径（已拍板）：
  //   · 组合读「该 MR 所属实例当前的 autoReview.preset」，不冻结历史快照 —— webhook 下次
  //     触发也读实例当前配置，同源才一致；产物不新增 autoReviewSnapshot 字段。
  //   · 「默认」不是「强制」：只预选，用户改 genPresetSelect 下拉以用户为准；后端 preset
  //     解析一字不改（保留「不指定」的权利与互斥约束）。
  //   · 不对齐字段：via / headSha / runId / paths / hunkIds / confirmCost / autoCritic /
  //     flowchart / journey / skipDirs / skipNonCode / explain / onActions / mode —— 这些是
  //     「来源标记 / 本次开关 / 触发门槛」，本就该随触发方式不同，强行对齐会抹掉来源语义、
  //     剥夺用户本次的选择。
  // ==========================================================================

  // 不改 index.html（本轮前端只动 app.js）：按需在锚点后插一个可见 hint，重复开窗复用同一节点。
  function setMrParityHint(id, anchorId, text) {
    let el = $(id);
    if (!el) {
      const anchor = $(anchorId);
      if (!anchor || !anchor.parentNode) return;
      el = document.createElement('div');
      el.id = id;
      el.className = 'hint';
      el.style.cssText = 'margin-top:4px;color:#0a7d55;';
      anchor.parentNode.insertBefore(el, anchor.nextSibling);
    }
    if (text) { el.textContent = text; el.classList.remove('hidden'); }
    else { el.textContent = ''; el.classList.add('hidden'); }
  }

  // 单一真源：成本窗「本次改动背景」的默认值。故意不调用 IIFE 内其它 helper —— 整个函数
  // 只依赖 state / localStorage / 内置对象，可被单独抠出来就地求值做单测。
  // MR 态优先级：① state.mr.background（已提炼的项目背景，省一次 LLM）
  //   → ② state.mr.description（MR 描述原文；poolEmpty 产物在 api.js:2672 完整保留
  //      description，只是没有 background 与 runConfig，这里截断到 2000 字）
  //   → ③ 产物记下的 meta.intent → ④ 本机按仓库/分支记的草稿。
  // 非 MR 态只走 ③④，与原逻辑等价。① 与 ③ 在 webhook 轮是同一份提炼背景
  // （explainer.js:1863 把它写进 meta.intent），优先级链天然只取一次，不额外拼接。
  function resolveDefaultIntent() {
    const store = state.store || {};
    const storeMeta = store.meta || {};
    const flatMeta = state.meta || {};
    const metaIntent = String(storeMeta.intent || flatMeta.intent || '');
    let memIntent = '';
    try {
      const r = String(state.repo || '');
      const b = String(state.base || '').trim();
      const t = String(state.target || '').trim();
      memIntent = localStorage.getItem('crv_intent:' + r + '::' + b + '::' + t) || '';
    } catch (e) { memIntent = ''; }
    const fallback = String(metaIntent || memIntent || '');
    const m = state.mr;
    if (!m) return fallback;
    const bg = typeof m.background === 'string' ? m.background.trim() : '';
    if (bg) return bg;
    const desc = typeof m.description === 'string' ? m.description.trim() : '';
    if (desc) return desc.slice(0, 2000);
    return fallback;
  }

  // 组合预选的单一真源。主路径读该 MR 所属实例【当前】autoReview.preset（按 instanceId
  // 索引，绝不拿实例列表的第一项兜底，多实例才不会串台）；实例已删 / 没有有效 preset 时，
  // 尽力回落到产物 meta.runs[] 里 via === 'webhook' 且 at 最早一条的 runConfig.preset.id；
  // runs[] 里没有 webhook 条目 → 不指定，交回现有 pickPresetFallback() 的默认规则。
  // 绝不读 store.meta 里被每次入队覆盖的 runConfig（trigger.js:514，那是最后一次 run，
  // 不是 MR 创建那次）；meta.runs[]（:515-517，cap 20）才保留历史。
  // 校验口径：id 必须存在于 state.presets、scope === 'team'、issues 为空。
  function resolveMrPresetDefault() {
    const m = state.mr;
    if (!m) return null;
    const instId = String(m.instanceId || '').trim();
    if (!instId) return null;
    const list = state.presets || [];
    const validId = (raw) => {
      const id = String(raw || '').trim();
      if (!id) return '';
      const p = list.find(x => x && x.id === id);
      if (!p || p.scope !== 'team') return '';
      const issues = Array.isArray(p.issues) ? p.issues : (presetIssues(p) || []);
      return issues.length ? '' : id;
    };
    const one = glInstanceById(instId);
    const instName = (one && one.name) || m.instanceName || instId;
    const autoReview = (one && one.autoReview) || {};
    const fromInstance = validId(autoReview.preset);
    if (fromInstance) return { id: fromInstance, source: 'instance', instName, one: one || null };
    const runs = (state.store && state.store.meta && Array.isArray(state.store.meta.runs))
      ? state.store.meta.runs : [];
    const hooks = runs.filter(r => r && ((r.runConfig && r.runConfig.via) || r.via) === 'webhook')
      .slice().sort((a, b) => String((a && a.at) || '').localeCompare(String((b && b.at) || '')));
    for (const h of hooks) {
      const rc = (h && h.runConfig) || {};
      const pid = validId(rc.preset && rc.preset.id);
      if (pid) return { id: pid, source: 'runs', instName, one: one || null };
    }
    return { id: '', source: 'fallback', instName, one: one || null };
  }

  // 在 renderPresetPicker('explain') 之前把预选写进 state.genPresetId；下拉、/api/estimate、
  // /api/generate 三处读的是同一份变量。给 genPresetSelect 下拉旁一句可见说明（不静默）。
  function applyMrPresetDefault() {
    const d = resolveMrPresetDefault();
    if (!d) { setMrParityHint('genMrPresetHint', 'genPresetHint', ''); return; }
    if (d.id) state.genPresetId = d.id;
    const chosen = presetById(d.id);
    const chosenName = chosen ? chosen.name : (d.id || '沿用现有默认');
    let text = '';
    if (d.id) {
      text = '已按该 MR 所属实例「' + d.instName + '」预选组合「' + chosenName + '」，可修改';
      if (d.source === 'runs') text += '（实例未指定可用组合，沿用产物最早一次 webhook 运行的组合）';
    } else {
      text = '该 MR 所属实例「' + d.instName + '」未指定可用组合，已按默认规则选择，可修改';
    }
    if (!d.one) text += '；该实例已删除，按产物运行历史回落';
    setMrParityHint('genMrPresetHint', 'genPresetHint', text);
  }

  async function openCostModal(defaultScope, fixedPaths, fixedEst, fixedHunks, viaAgent) {
    if (!state.key) return;
    if (!fixedPaths && !fixedHunks) {
      const generation = reviewGeneration;
      await refreshStore();
      if (generation !== reviewGeneration) return;
    }
    const scopeAll = defaultScope === 'all';
    openModal($('costMask'));
    // v2.15.46：自动审稿的勾选**记住上次选择**（用户关过一次就别每次都帮他勾回来）。
    // 默认仍是开（用户要求「生成完就该是准的」），但选择权留在他手里。
    try {
      const prev = localStorage.getItem('argus_auto_critic');
      const box = $('chkAutoCritic');
      if (box && prev !== null) box.checked = prev !== '0';
    } catch (e) { /* 隐私模式读不到 localStorage：用默认值 */ }
    $('costMask').dataset.fixedPaths = fixedPaths ? JSON.stringify(fixedPaths) : '';
    $('costMask').dataset.fixedHunks = fixedHunks && fixedHunks.length ? JSON.stringify(fixedHunks) : '';
    // 固定了文件/改动（「仅生成此文件」「重建这几处」）时范围没得选，只保留生成方式
    const fixedOnly = !!($('costMask').dataset.fixedPaths || $('costMask').dataset.fixedHunks);
    $('scopeGroup').classList.toggle('hidden', fixedOnly);
    // v2.9.0：过滤对「用户已显式圈定文件」无意义，隐藏；否则预填设置默认值
    $('skipGroup').classList.toggle('hidden', fixedOnly);
    // v2.19（T03b）：这一次比对的过滤项按仓库记在服务端（prefs），localStorage 只做离线兜底。
    // 全局默认（settings.genSkipNonCode / genSkipDirs）已废 —— 它会让 A 项目该跳的目录在 B 项目静默生效。
    $('chkSkipNonCode').checked = fcPrefsBool('skipNonCode');
    $('txtSkipDirs').value = readSkipMem(state.repo).join(', ');
    syncSkipMemChip('skipMemChip');
    $('skipNote').textContent = '';
    // v2.10.0：预填上次填过的「本次改动背景」。
    // v2.34.2：MR 态改由单一函数 resolveDefaultIntent() 按
    //   state.mr.background → state.mr.description → state.store.meta.intent → 本机草稿
    // 取值（非 MR 态仍是原来的「产物 meta.intent / readIntentMem 草稿」两级，行为一字不变）。
    // 取不到字段时安全回退，不抛异常；可见说明别让用户以为这是自己上次的草稿。
    $('genIntent').value = resolveDefaultIntent();
    syncIntentCount('genIntent', 'genIntentCount');
    const mrIntentFromMr = !!(state.mr && (
      (typeof state.mr.background === 'string' && state.mr.background.trim()) ||
      (typeof state.mr.description === 'string' && state.mr.description.trim())
    ));
    setMrParityHint('genMrIntentHint', 'genIntentCount', mrIntentFromMr
      ? '这段来自 MR 描述，自动评审也会带上；可在后面补充本次改动说明'
      : '');
    if (!fixedOnly) {
      document.querySelector('input[name="genScope"][value="' + (scopeAll ? 'all' : 'missing') + '"]').checked = true;
    }
    // v2.18：评审组合（唯一入口）。默认值按优先级取：
    //   ① localStorage 记住的上次选择（勾了「记住这次选的组合」才写）→ ② 第一条无 issues 的组合。
    // 组合还没加载过时先 await 一次（避免空下拉闪一下再填满）。
    $('chkGenRemember').checked = true;
    $('genDefaultChip').classList.add('hidden');
    // v2.34.2：MR 态在 renderPresetPicker('explain') 之前把「该实例当前组合」写进
    // state.genPresetId（默认、可改）。只在这次开窗的首渲染应用一次：用户之后手改下拉
    // 以用户选中值为准，绝不被默认值盖回去。
    let mrPresetApplied = false;
    const renderGenPreset = () => {
      if ($('costMask').classList.contains('hidden')) return;   // 已经关窗，别改写下一次的状态
      if (!mrPresetApplied) {
        mrPresetApplied = true;
        try { applyMrPresetDefault(); } catch (e) { /* silent-ok: 预选失败不阻断确认窗 */ }
      }
      renderPresetPicker('explain');
      renderPresetSummary('explain');
      renderPresetWarn();
      const memId = presetMemRead('explain');
      const cur = presetById(state.genPresetId);
      $('genDefaultChip').classList.toggle('hidden', !(memId && cur && cur.id === memId));
      // 说明侧没有组合 / 组合失效 → 弹窗内也要有一句「去哪修」，不能只靠工具条徽章
      renderPresetHint('explain', presetBlockReason('explain'));
      syncFcRow();
      syncScopeNote();
      syncCostGoState();
      refreshCostEstimate();
    };
    // 组合表与实例表都要最新再渲染（参考 openGitlab :12056 的 await 做法）：既不让空下拉
    // 闪一下，也不让实例 autoReview.preset 还没到就先按 localStorage 旧值画一遍。
    // 非 MR 态只保留原来「组合没加载就先 await loadPresets」的口径，行为一字不变。
    const bootGenPreset = async () => {
      const jobs = [];
      if (!state.presetsLoaded) jobs.push(loadPresets());
      if (state.mr && String(state.mr.instanceId || '').trim()) jobs.push(loadInstances(true));
      if (jobs.length) {
        try { await Promise.all(jobs); } catch (e) { /* silent-ok: 各 loader 内部已兜底，失败照常渲染 */ }
      }
      renderGenPreset();
    };
    bootGenPreset();
    lastPriceNote = '';
    syncFcRow(); // v2.6：流程图只在勾了本地 Agent 时可用
    // v2.6.31：流程图勾选记忆上次选择；本评审已有流程图产物时默认重建（保持覆盖语义）
    // v2.19（T03b）：文档流程图是它的子选项，跟着这个仓库上次的选择走
    if ($('chkFcDocs')) $('chkFcDocs').checked = fcDocsMemRead();
    if (hasAgentPick()) { $('chkFlowchart').checked = fcDefaultOn(); updateFcNote(); }
    syncFcDocsRow();
    syncScopeNote();
    // v2.15.0：有 git 知识库来源时提示「会先同步到待评审分支」（异步补上，不阻塞确认窗打开）
    syncKbGitHint();
    if (fixedEst) paintCost(fixedEst);
  }

  // v2.9.0：本次生成的文件过滤（从确认窗控件收集；skipGroup 隐藏时不过滤）
  function costSkipParams() {
    if ($('skipGroup').classList.contains('hidden')) return { skipDirs: [], skipNonCode: false };
    return { skipDirs: $('txtSkipDirs').value.trim(), skipNonCode: $('chkSkipNonCode').checked };
  }
  // 「已记住本仓库上次的选择 · 存服务端」这句在离线时不能撒谎：服务端不可达就如实说只记在本机。
  function syncSkipMemChip(id) {
    const el = $(id);
    if (!el) return;
    el.textContent = prefsLive()
      ? '已记住本仓库上次的选择 · 存服务端'
      : '本机记住上次的选择（服务端暂不可达）';
  }
  $('chkSkipNonCode').addEventListener('change', () => {
    // v2.19（T03b）：按仓库记住（服务端 prefs）—— 「这个仓库跳过非代码文档」是这一次比对的口径
    if (prefsState.repo) postPrefs({ skipNonCode: !!$('chkSkipNonCode').checked });
    refreshCostEstimate(); updateFcNote();
  });
  $('txtSkipDirs').addEventListener('change', () => {
    // v2.9.7：手输也记住（下次同仓库自动带出）
    writeSkipMem(state.repo, parseDirText($('txtSkipDirs').value));
    resyncSkipView();                 // v2.14.3：排除清单改了，左右两侧立刻同步
    refreshCostEstimate(); updateFcNote();
  });

  // 估价区渲染（正常 / 组合失效 / 其它失败 三种形态各说各的话）
  let lastCostBrief = null;   // { calls, cost, mins }：确认窗最近一次估价摘要（按钮文案用）
  function paintCost(est, err) {
    if (err) {
      const d = (err && err.data) || {};
      const reason = d.reason || (err && err.reason) || '';
      const msg = (err && err.message) || '估算失败';
      const missIds = Array.isArray(d.missing) ? d.missing.map(x => x.id || x) : [];
      // v2.34.2：用户就是在这一句上撞墙的（「当前有多套 GitLab 接入，请先选择要操作哪一个实例」），
      // 而当时界面上根本没有「选择」的地方。所以红字旁边必须直接给出那个入口 ——
      // 只把错误说清楚却不说去哪修，等于把人锁在门外。
      const needInst = (err && err.code === 'INSTANCE_REQUIRED') || d.code === 'INSTANCE_REQUIRED';
      $('costBody').innerHTML =
        `<div class="msg" style="margin:0">${esc(msg)}</div>` +
        (missIds.length ? `<div>失效工具：<b>${missIds.map(x => esc(x)).join('、')}</b></div>` : '') +
        (needInst ? '<div style="margin-top:6px"><button id="costPickInst" class="mini primary">去选择这份产物的实例</button>'
          + '<span class="hint" style="margin-left:6px">这份评审创建于旧版本，需要你告诉平台它属于哪套 GitLab</span></div>' : '');
      if (needInst) {
        const pickBtn = $('costPickInst');
        if (pickBtn) pickBtn.addEventListener('click', () => { pickMrInstance(); });
      }
      lastPriceNote = '';
      $('costNote').textContent = needInst
        ? '先点上面的「去选择这份产物的实例」告诉平台它属于哪套 GitLab，选完这里会自动重新估价。'
        : (reason === 'PRESET_STALE'
          ? '组合引用的工具已不在池里了：先点上面的「修复组合」修好它，这里会自动重新估价。'
          : '估算没成功，可直接点「确认生成」——服务端会在入队前再判断一次。');
      $('skipNote').textContent = '';
      return;
    }
    const e = est;
    // v2.19（T05）：成本摊开成「调用次数 / 费用 / 时长（区间）」三行 ——
    // 用户真正能感知的是"跑多久、点几次、多少钱"，只说 token 他没法判断要不要继续。
    const calls = e && e.estCalls;
    const mins = e && e.estMinutes;
    const minsText = mins
      ? (mins.max >= 60 ? `${Math.floor(mins.min / 60)}~${Math.ceil(mins.max / 60)} 小时` : `${mins.min}~${mins.max} 分钟`)
      : '';
    lastCostBrief = calls ? { calls: calls.total, cost: e.estCost, mins: minsText } : null;
    $('costBody').innerHTML = e && e.fileCount ? (
      `<div>文件数：<b>${e.fileCount}</b> · 改动处：<b>${e.totalHunks}</b>`
        + (e.generatorCount ? ` · 生成器：<b>${e.generatorCount}</b> 个` : '') + '</div>' +
      `<div>预估输入：<b>${fmtTok(e.totalIn)}</b> token · 预估输出：<b>${fmtTok(e.totalOut)}</b> token</div>` +
      `<div>预估费用：<b>≈ ¥${e.estCost}</b>${state.useKb ? '（已含知识库检索片段）' : ''}</div>` +
      (calls ? `<div>请求次数：生成 <b>${calls.generate}</b> + 打分/核查 <b>${calls.score}</b> = <b>${calls.total}</b> 次</div>` : '') +
      (minsText ? `<div>预计时长：<b>${minsText}</b><span class="hint" style="margin-left:6px">（区间，不是承诺：单次 Agent 调用 5s~3min 都正常）</span></div>` : '')
    ) : '<div>暂无差异，无法估算。</div>';
    syncCostGoLabel();
    $('skipNote').textContent = (e && e.skipNote) || '';
    lastPriceNote = e ? e.priceNote : '';
    $('costNote').textContent = costNoteText();
  }

  // 按当前「范围 + 方式」拉一次估算（切换范围时也用它重算）
  let costEstSeq = 0;
  let explainMissingIds = null;
  function refreshCostEstimate() {
    const seq = ++costEstSeq;
    explainMissingIds = null;
    // 组合已经判定失效 / 没选组合时，不必再发一次注定 400 的估价请求：
    // 一是省一次往返，二是别让 console 里出现一条「用户看不懂、开发以为有 bug」的 400。
    // （判定口径与服务端同源：issues 来自 GET /api/presets 的 DTO）
    const blocked = presetBlockReason('explain');
    if (blocked) {
      const err = new Error(blocked);
      err.data = { reason: state.genPresetId ? 'PRESET_STALE' : 'PRESET_EMPTY' };
      syncCostGoState();
      paintCost(null, err);
      return;
    }
    const rawP = $('costMask').dataset.fixedPaths;
    const rawH = $('costMask').dataset.fixedHunks;
    const fixed = rawP && rawP !== 'undefined' && rawP !== '' ? JSON.parse(rawP) : null;
    const fixedHunks = rawH && rawH !== 'undefined' && rawH !== '' ? JSON.parse(rawH) : null;
    const scopeEl = document.querySelector('input[name="genScope"]:checked');
    const scope = scopeEl ? scopeEl.value : 'missing';
    const skip = costSkipParams();
    // v2.18：估算必须与实跑同源 —— 发组合（后端展开成同一批工具），否则确认窗的价与实跑不一致
    const presetP = state.genPresetId ? { preset: state.genPresetId } : {};
    // MR 模式：成本窗的估算同样要走 GitLab 侧的 diff（后端 /api/estimate 支持 mr），
    // 否则 MR 态的 repo 是逻辑标识，会吃 400「仓库无效」，确认窗永远显示「暂无差异，无法估算」。
    const mrP = mrPayload();
    const mrParm = mrP ? { mr: mrP } : {};
    // B1②：估算失败**不能**复用「暂无差异」这句话 —— 那会把「组合坏了」说成「没有改动」，
    // 用户会以为自己选错了范围。这里把错误码翻成人话，并按 reason 给下一步动作。
    const missingScope = !fixedHunks && !fixed && scope === 'missing';
    if (missingScope) explainMissingIds = missingHunkIds('explain', skip);
    lastCostBrief = null;
    syncCostGoLabel();
    syncCostGoState();
    const draw = (est, err) => {
      if (seq !== costEstSeq) return;
      if (missingScope && est && !est.totalHunks) {
        explainMissingIds = [];
        syncCostGoLabel();
        syncCostGoState();
        $('costBody').textContent = '当前范围没有需要补生成的说明。';
        $('costNote').textContent = '';
        $('skipNote').textContent = est.skipNote || '';
        return;
      }
      paintCost(est, err);
    };

    if (fixedHunks && fixedHunks.length) {
      api('/api/estimate', {
        repo: state.repo, base: state.base, target: state.target, useKb: state.useKb, kind: 'explain',
        paths: fixed && fixed.length ? fixed : null, hunkIds: fixedHunks, ...presetP, ...mrParm
      }).then(draw).catch(err => draw(null, err));
      return;
    }
    if (fixed && fixed.length) {
      api('/api/estimate', {
        repo: state.repo, base: state.base, target: state.target, useKb: state.useKb, kind: 'explain',
        paths: fixed, ...presetP, ...mrParm
      }).then(draw).catch(err => draw(null, err));
      return;
    }
    if (scope === 'all') {
      api('/api/estimate', { repo: state.repo, base: state.base, target: state.target, useKb: state.useKb, kind: 'explain', ...skip, ...presetP, ...mrParm })
        .then(draw).catch(err => draw(null, err));
      return;
    }
    if (!explainMissingIds.length) {
      $('costBody').textContent = missingScopeMessage('当前范围没有需要补生成的说明。');
      $('costNote').textContent = '';
      $('skipNote').textContent = '';
      return;
    }
    api('/api/estimate', {
      repo: state.repo, base: state.base, target: state.target, useKb: state.useKb, kind: 'explain',
      hunkIds: explainMissingIds, ...skip, ...presetP, ...mrParm
    }).then(draw).catch(err => draw(null, err));
  }

  function missingScopeMessage(emptyMessage) {
    return state.storeError && state.storeError.status !== 404
      ? '无法读取上次的生成结果，请刷新评审后重试。' : emptyMessage;
  }

  function missingHunkIds(kind, skip) {
    if (state.storeError && state.storeError.status !== 404) return [];
    const jobFailure = kind === 'findings' ? state.fndFail : null;
    return retryHunkIds(scopeFilesAfterSkip(skip), state.store, kind, hasAgentPick(), jobFailure);
  }

  $('btnCostCancel').addEventListener('click', () => closeModal($('costMask')));

  const SCOPE_NOTES = {
    'missing|model': '按改动补齐空正文、上次失败和生成来源不符的说明。组合含 Agent 时，模型直连的结果也会重试。',
    'all|model': '清空现有说明并全部重做，费用最高，适合大改后。',
    'missing|agent': '由本地 Agent 补齐空正文、上次失败和由模型直连完成的改动。费用按本地 CLI 计费。',
    'all|agent': '由本地 agent 逐文件深读仓库，把现有说明全部重做（覆盖旧说明）；慢（每文件约 30~60 秒），费用按本地 CLI 计费，上方估算仅供参考。',
    'fixed|model': '只处理所选范围，走模型直连。',
    'fixed|agent': '只处理所选范围，由本地 agent 深读仓库后撰写（慢，费用按本地 CLI 计费）。'
  };
  // v2.18：currentMode / hasAgentPick 由「所选组合」推导（见下方组合段），旧的两份实现已删除
  // 走本地 agent 时，模型单价那条说明会误导，换成 CLI 计费口径
  let lastPriceNote = '';
  function costNoteText() {
    if (currentMode() === 'agent') return '本地 agent 由你本机 CLI 计费；上面的 token / 费用只是同等量级走模型的参考值。';
    return lastPriceNote;
  }
  function syncScopeNote() {
    const el = document.querySelector('input[name="genScope"]:checked');
    const scope = $('scopeGroup').classList.contains('hidden') ? 'fixed' : (el ? el.value : 'missing');
    $('scopeNote').textContent = SCOPE_NOTES[scope + '|' + currentMode()] || '';
    $('costNote').textContent = costNoteText();
  }
  document.querySelectorAll('input[name="genScope"]').forEach(r => r.addEventListener('change', () => {
    syncScopeNote();
    refreshCostEstimate();
    updateFcNote(); // v2.6：范围变了，流程图预估跟着变
  }));

  // ---------- v2.6：流程图勾选项与额度预估 ----------
  // 与服务端 engine/flowchart.js 的过滤口径保持一致：测试/规格文件不生成；
  // 纯文档文件默认生成（v2.6.2，可按设置关闭）
  const FC_TEST_RE = /(^|\/)(__tests__|tests?|specs?|fixtures?|mocks?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(test|spec)_|_(test|spec)\.[a-z0-9]+$/i;
  const FC_DOC_RE = /\.(md|mdx|markdown|mkd|rst|adoc|asciidoc|txt)$/i;
  // v2.19（T03b）：**读当前控件值**，不再读 settings。
  // 关键：读 settings 的话，用户在这里勾掉「文档改动也生成流程图」之后成本估算不会变，
  // 他会看着一个不变的估算被实际账单打脸。下面的 change 监听负责触发重估。
  function fcDocsOn() { return !!($('chkFcDocs') && $('chkFcDocs').checked); }
  // prefs 的布尔项：当前仓库有服务端偏好就用它，否则回落旧 localStorage / 默认值
  function fcPrefsBool(key) {
    if (prefsLive()) return !!prefsState.data[key];
    return false;
  }
  // v2.15.40：不再是「整窗按 agent 模式」—— 只要勾选里有本地 Agent 就能生成流程图。
  // 一个都没有时置灰并说明原因（而不是把整块藏起来，用户会以为功能没了）。
  // I7：流程图为什么不可用，三种原因要分开说，而且必须**可见**（不只 title）。
  // v2.19（T05）：删掉「本地 Agent 不在前 3 顺位」这条 —— 说明侧不再截断，这个原因不存在了。
  // v2.22.8：第三种原因（组合没开深读）也删了 —— 流程图要的是「有本地 agent 逐处深读」，
  // 择优路径下 agent 同样在深读，不用整窗开关也能画。只剩两种会真的开不了。
  function fcDisabledReason() {
    const p = presetById(state.genPresetId);
    if (!p) return '还没有选评审组合';
    if (!presetAgents(p).length) return '所选组合里没有本地 Agent';
    return '';
  }
  function syncFcRow() {
    const why = fcDisabledReason();
    const on = !why;
    const box = $('chkFlowchart');
    box.disabled = !on;
    $('lblGenFc').classList.toggle('disabled', !on);
    $('lblGenFc').title = why || '';
    $('lblGenFc').setAttribute('aria-disabled', on ? 'false' : 'true');
    if (!on) box.checked = false;
    syncFcDocsRow();
    if (!on) {
      // 可见原因（放进 #fcNote，和额度预估同一块位置）
      $('fcNote').textContent = '本次不生成流程图：' + why + '。';
      return;
    }
    updateFcNote();
  }
  // 当前「范围」下会进入生成队列的非测试文件（与 refreshCostEstimate 同口径）
  function fcScopeFiles() {
    const rawP = $('costMask').dataset.fixedPaths;
    const rawH = $('costMask').dataset.fixedHunks;
    const fixed = rawP && rawP !== 'undefined' && rawP !== '' ? JSON.parse(rawP) : null;
    const fixedHunks = rawH && rawH !== 'undefined' && rawH !== '' ? JSON.parse(rawH) : null;
    const missing = !fixed && !fixedHunks && document.querySelector('input[name="genScope"]:checked')?.value === 'missing';
    const skip = costSkipParams();
    const ids = missing ? missingHunkIds('explain', skip) : fixedHunks;
    const want = ids && new Set(ids);
    return scopeFilesAfterSkip(skip).filter(f => (!fixed || fixed.includes(f.path)) &&
      !FC_TEST_RE.test(f.path) && (fcDocsOn() || !FC_DOC_RE.test(f.path)))
      .map(f => want ? { ...f, hunks: f.hunks.filter(h => want.has(h.id)) } : f)
      .filter(f => f.hunks.length);
  }

  function scopeFilesAfterSkip(skip) {
    const dirs = parseDirText(skip.skipDirs).filter(d => d !== '.' && d.length <= 200 && !d.split('/').includes('..'));
    const NC_RE = /\.(md|mdx|markdown|mkd|rst|adoc|asciidoc|txt|text|pdf|docx?|pptx?|xlsx?|csv|tsv|png|jpe?g|gif|svg|webp|ico|bmp|tiff?|mp[34]|mov|avi|mkv|webm|wav|flac|ogg|zip|tar|gz|tgz|rar|7z|bz2|xz|jar|war|apk|ipa|exe|dll|so|dylib|woff2?|ttf|otf|eot)$/i;
    return state.files.filter(f => !dirs.some(d => f.path === d || f.path.startsWith(d + '/')) &&
      !(skip.skipNonCode && NC_RE.test(f.path)));
  }
  function updateFcNote() {
    if (!hasAgentPick()) { $('fcNote').textContent = ''; return; }
    const files = fcScopeFiles();
    const hunks = files.reduce((s, f) => s + f.hunks.length, 0);
    const docTag = fcDocsOn() ? '' : '（文档文件按设置跳过）';
    $('fcNote').textContent = files.length
      ? `流程图额度预估：${files.length} 个非测试文件${docTag} / ${hunks} 处改动，约 ${files.length} 次 agent 深读调用，额外耗时约 ${files.length * 30}~${files.length * 60} 秒；按你本机 agent CLI 计费（额度取决于本地订阅，上方模型费用估算不含此项）。`
      : `当前范围内没有需要生成流程图的非测试改动。${docTag}`;
  }
  $('chkFlowchart').addEventListener('change', () => {
    // v2.19（T03b）：按仓库记住（服务端 prefs + localStorage 兜底），并同步子选项的可用性
    fcMemWrite($('chkFlowchart').checked);
    syncFcDocsRow();
    refreshCostEstimate();
    updateFcNote();
  });
  // 子选项：不生成流程图时「文档改动也生成」没有意义 → 置灰（但保留勾选值，用户再勾回来时还在）
  function syncFcDocsRow() {
    const on = !!($('chkFlowchart') && $('chkFlowchart').checked && !$('chkFlowchart').disabled);
    const box = $('chkFcDocs');
    const lbl = $('lblFcDocs');
    if (!box) return;
    box.disabled = !on;
    if (lbl) { lbl.classList.toggle('disabled', !on); lbl.title = on ? '' : '先勾上「同时生成流程图」——文档流程图是它的子选项'; }
  }
  // **关键接线**：用户勾掉「文档改动也生成流程图」→ 成本估算与额度预估必须当场变
  // （否则他看着不变的估算被实际账单打脸）。这也是原来这个开关在设置里做不到的事。
  $('chkFcDocs').addEventListener('change', () => {
    fcDocsMemWrite($('chkFcDocs').checked);
    refreshCostEstimate();
    updateFcNote();
  });

  // v2.12.1：没填「本次改动背景」时先确认一次 —— 说明不填的负面影响，
  // 「仍然不填写」继续生成；「回去填写」关掉本弹窗、回到上一个确认窗继续填。
  let intentWarnProceed = null;
  function confirmIntentOrRun(which, proceed) {
    const el = $(which === 'fnd' ? 'fndIntent' : 'genIntent');
    const txt = (el && el.value || '').trim();
    if (txt) { proceed(); return; }
    intentWarnProceed = proceed;
    $('intentWarnMask').dataset.source = which;   // 取消时据此把焦点放回对应输入框
    openModal($('intentWarnMask'));
    setTimeout(() => { try { $('btnIntentWarnBack').focus(); } catch (e) { /* 忽略 */ } }, 30);
  }
  $('btnIntentWarnGo').addEventListener('click', () => {
    const go = intentWarnProceed;
    intentWarnProceed = null;
    closeModal($('intentWarnMask'));
    if (typeof go === 'function') go();
  });
  $('btnIntentWarnBack').addEventListener('click', () => {
    intentWarnProceed = null;
    closeModal($('intentWarnMask'));   // 回到下面的确认窗（它一直没关）
    const el = $('intentWarnMask').dataset.source === 'fnd' ? $('fndIntent') : $('genIntent');
    if (el) { try { el.focus(); el.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ } }
  });

  // 记住「自动审稿」的选择（下次打开成本窗按它预填）
  (function wireAutoCriticMemory() {
    const box = $('chkAutoCritic');
    if (!box) return;
    box.addEventListener('change', () => {
      try { localStorage.setItem('argus_auto_critic', box.checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
    });
  })();

  $('btnCostGo').addEventListener('click', () => {
    // 先问背景；确认后再执行（原确认窗保持打开，取消可回来继续填）
    confirmIntentOrRun('gen', () => {
      const scope = document.querySelector('input[name="genScope"]:checked').value;
      // v2.15.40：勾选里有 agent 就走 agent 深读（流程图也以此为准）；tools.explain 才是权威清单
      const viaAgent = hasAgentPick();
      const wantFc = viaAgent && $('chkFlowchart').checked;
      const fixed = $('costMask').dataset.fixedPaths;
      const fixedHunks = $('costMask').dataset.fixedHunks;
      const skip = costSkipParams(); // v2.9.0：本次过滤（只影响本次，不回写设置）
      // v2.10.0：关窗前取走「本次改动背景」（关了就取不到了）
      const intent = ($('genIntent').value || '').trim();
      writeIntentMem(state.repo, state.base, state.target, intent);
      // v2.18：记住这次选的组合（说明侧与检查侧各自记忆；写失败不阻断生成）
      if ($('chkGenRemember').checked && state.genPresetId) presetMemWrite('explain', state.genPresetId);
      // v2.19（T03b）：本次行为（流程图 / 文档流程图）也按仓库记在服务端
      postPrefs({ flowchart: !!wantFc, flowchartForDocs: fcDocsOn() });
      closeModal($('costMask'));
      if (fixedHunks && fixedHunks !== 'undefined' && fixedHunks !== '') {
        doGenerate(fixed && fixed !== 'undefined' && fixed !== '' ? JSON.parse(fixed) : null,
          true, JSON.parse(fixedHunks), viaAgent, wantFc, null, intent);
        return;
      }
      if (fixed && fixed !== 'undefined' && fixed !== '') {
        doGenerate(JSON.parse(fixed), true, null, viaAgent, wantFc, null, intent);
        return;
      }
      if (scope === 'all') { doGenerate(null, true, null, viaAgent, wantFc, skip, intent); return; }
      if (!explainMissingIds?.length) { toast(missingScopeMessage('当前范围没有需要补生成的说明。')); return; }
      doGenerate(null, true, explainMissingIds, viaAgent, wantFc, skip, intent, true);
    });
  });

  // MR 模式：给「生成说明 / 运行 AI 检查 / 成本预估 / 走读旅程」统一附带的 mr 标识。
  // 服务端拿到 {projectId, iid, instanceId} 后会把源码拉到本地（resolveMrRepo），用 MR 的真实
  // 分支覆盖 repo/base/target 再走完整评审链路 —— 不再把 gitlab-mr:<pid>!<iid> 当本地仓库路径。
  // 非 MR 模式返回 null（调用方用 `...(mr ? { mr } : {})` 附带，本地请求体保持一字不变）。
  //
  // v2.34.2 修：**必须带上 instanceId**。服务端的实例解析是「绝不猜归属」：
  //   显式给了 id → 必须存在；没给 → 0 个启用实例 502 / 恰好 1 个用它 / ≥2 个 400 INSTANCE_REQUIRED。
  // 之前这里只传 projectId/iid，多实例部署下所有走 mr 的请求都被判成「没选实例」——
  // 界面工具条明明已经显示了「实例：poc.srcplatform.com/」（它用的是 state.mr.instanceId），
  // 点「生成 AI 说明」却弹「请先选择要操作哪一个实例」。单实例时靠「1 个 → 用它」的兜底
  // 才不会暴露，所以用例一直测不出来。
  //
  // 空值语义：instanceId 为空时**绝不**塞空字符串 —— 后端 `String(x || '').trim()` 之后
  // 二者等价，但「键存在」会被读代码的人当成「明确指定过」，留着只会误导。
  // 只在有值时补这个键，非 MR / 老产物（升级前的 store 没有 instanceId）的请求体保持原样。
  function mrPayload() {
    const m = state.mr;
    if (!m || m.projectId == null || m.iid == null) return null;
    const out = { projectId: m.projectId, iid: m.iid };
    const instId = String(m.instanceId == null ? '' : m.instanceId).trim();
    if (instId) out.instanceId = instId;
    return out;
  }

  // hunkIds：增量重建，只处理这批改动（内容变过 = 新锚点）
  // viaAgent：true = 用本地 agent 逐文件深读生成（方案 2 全量 agent）
  // flowchart：true = 同时生成流程图（有 agent 参与时生效，v2.6）
  // skip：v2.9.0 本次文件过滤 {skipDirs, skipNonCode}（缺省 = 服务端用设置默认）
  // intent：v2.10.0 本次改动背景（缺省 = 取上次存下的）
  // preset：v2.18 本次使用的评审组合（名字或 id）。传了即接管 tools / viaAgent / mode / arbitrator，
  //        因此请求体里**不再出现** tools / viaAgent / arbitrator（同时传会被服务端 400 拒绝）。
  async function doGenerate(paths, confirmCost, hunkIds, viaAgent, flowchart, skip, intent, missingOnly) {
    const generation = reviewGeneration;
    const intentText = (intent != null ? String(intent) : currentIntent()).trim();
    const mr = mrPayload();
    const body = {
      repo: state.repo, base: state.base, target: state.target, key: state.key,
      ...(missingOnly ? { missingOnly: true } : {}),
      force: true, paths, hunkIds: hunkIds || null, useKb: state.useKb, confirmCost,
      // MR 模式：必须带 mr（后端据此拉源码），repo 仍是 MR 逻辑标识（后端以 mr 解析结果为准），
      // key 是当前这份 MR 产物的 key —— 生成结果写回用户眼前这份产物，不再另起一份空产物。
      ...(mr ? { mr } : {}),
      // v2.18：有组合时 viaAgent 由组合决定，**必须不再发这个键**（同时传会被服务端 400 拒绝）；
      // 有组合时，流程图由勾选的第一条 Agent 生成。
      ...(state.genPresetId ? {} : { viaAgent: !!viaAgent }),
      flowchart: !!(flowchart && (state.genPresetId ? hasAgentPick() : viaAgent)),
      // v2.19（T03b）：文档改动要不要生成流程图，现在是**这一次**的选择（原来读 settings 全局值）。
      // 服务端当前版本仍读 settings.flowchartForDocs，多传这个键对它无害；T06 接线后即可逐次生效。
      flowchartForDocs: fcDocsOn(),
      intent: intentText,
      // v2.14.0：成本确认窗里的「同时生成代码走读旅程」（说明任务完成后服务端串行入队同 key 的 journey 任务）
      journey: !!(($('chkJourney') || {}).checked),
      // v2.15.46：完成后自动审稿并改写（服务端串行入队 critic → criticfix）
      autoCritic: !!(($('chkAutoCritic') || {}).checked),
      ...(skip ? { skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode } : {}),
      ...(state.genPresetId ? { preset: state.genPresetId } : {})
    };
    // v2.15.0：kbBranchPlan 只在「分支缺失」重发时附加 —— 同一次生成，不重弹成本确认、不重复 toast
    // v2.15.4：extra 用于 replaceActive（用户选择「停掉旧任务再生成」）
    const submit = async (kbBranchPlan, extra) => {
      try {
        const payload = Object.assign({}, body,
          kbBranchPlan ? { kbBranchPlan } : {}, extra || {});
        const r = await api('/api/generate', payload);
        if (generation !== reviewGeneration) return;
        if (r.noTask) { toast(r.message); return; }
        if (r.scopeChanged) {
          toast(r.message);
          openCostModal('missing');
          return;
        }
        // v2.15.4：这份评审已有任务在跑 → 让用户决定，别叠着跑
        if (r && r.activeJob) {
          openBusyModal(r.activeJob, { replace: () => submit(kbBranchPlan, Object.assign({}, extra, { replaceActive: true })) });
          return;
        }
        // needKbBranch 是 HTTP 200 的响应体，不是错误：让用户选完分支后原样重发这一次生成
        if (r && r.needKbBranch) { openKbBranchModal(r.needKbBranch, submit); return; }
        if (r.reused) { await loadDiff(); toast('已有产物可直接复用'); return; }
        if (r.needConfirm) { openCostModal(paths ? 'missing' : 'all', paths, r.estimate, hunkIds, viaAgent); return; }
        pollJob(r.jobId);
      } catch (e) { toast(e.message); }
    };
    await submit(null);
  }

  // v2.6.30：进度框宿主 —— 评审工具条下方的独立容器（#jobBar）。
  // 原来把 #progressBox 插进 #diffView，而 renderDiff 会 innerHTML='' 清空 diffView，
  // 切「行内/左右对比」视图时进行中的任务面板和「停止」按钮会被整个删掉；挂在工具条下方则与 diff 渲染解耦。
  function jobBarHost() {
    let bar = $('jobBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'jobBar';
      bar.className = 'job-bar';
      const rb = $('reviewBar');
      rb.parentNode.insertBefore(bar, rb.nextSibling);
    }
    return bar;
  }

  // v2.7.0：进度框按 jobId 各建各的（progressBox-<jobId>）。原来所有任务共用一个 #progressBox，
  // 后启动的任务会把前一个的进度条与「停止」按钮整块覆盖掉（生成 + 检查同时跑时必现）。
  function jobBoxId(jobId) {
    return 'progressBox-' + String(jobId).replace(/[^\w-]/g, '');
  }

  // 轮询断网 / 超时：进度框头部换成「连接中断」+「重新连接」，不再一声不响地把进度条删掉
  function renderJobDisconnected(box, what, jobId, err, reconnect) {
    const head = box.querySelector('.progress-head');
    if (!head) return;
    head.innerHTML = '<span class="ph-what">' + esc(err?.status === 403 ? err.message : '连接中断，任务可能仍在服务端运行') + '</span>' +
      '<button class="mini" type="button" title="重新开始轮询这个任务">重新连接</button>';
    const btn = head.querySelector('button');
    if (btn) btn.addEventListener('click', reconnect);
    if (err && err.message) box.title = err.message;
  }

  // ===== v2.16.0：进度行的视觉分级（失败 / 警告 / 成功）=====
  // 服务端自己把进度文案拼好（「✗ 未检查成功（2/2 评审器失败）：…」「⚠ 部分评审器失败：…」），
  // 前端**只按行首那一个字符**决定颜色：不改写、不替换、不推断任何字符串 ——
  // 后端的措辞还会继续演进（补原因码、多评审器并列…），这里跟着改文案就等于给自己挖坑。
  const PROGRESS_LINE_CLASS = {
    '\u2717': 'pl-fail',   // ✗ 失败
    '\u26A0': 'pl-warn',   // ⚠ 警告
    '\u2713': 'pl-ok'      // ✓ 成功
  };
  function progressLineClass(line) {
    const s = String(line == null ? '' : line).replace(/^\s+/, '');
    if (!s) return '';
    return PROGRESS_LINE_CLASS[s.charAt(0)] || '';
  }
  function progressLineHTML(line) {
    const cls = progressLineClass(line);
    return `<div${cls ? ' class="' + cls + '"' : ''}>${esc(line)}</div>`;
  }

  // ===== v2.16.0：检查失败摘要 =====
  // 用户投诉的核心：32 个文件全都没检查成功，界面却写「✓ 未发现问题」——
  // 「没检查成功」被显示成了「没问题」。账目一律以服务端的 job.failureSummary / job.failedPaths 为准：
  //   failureSummary = { total, failed, reasons: [{ code, text, count }] }（reasons 已按 count 降序）
  //   failedPaths    = ['a.js', 'b.js']
  // 服务端没给这两个字段（旧实例）时，前端不猜、不粉饰，保持原样。
  function resetFindingsFailureState() {
    state.fndFail = null;
    state.fndLast = null;
    const el = $('fndFailPanel');       // 只收面板，不为了收它而把 #jobBar 建出来
    if (el) el.remove();
  }

  // 收下这次任务的失败账目；返回 true 表示这次任务确实是「检查类」任务（带了 failureSummary）
  function handleJobFailureSummary(j) {
    const fs = j && j.failureSummary;
    if (!fs || typeof fs !== 'object') return false;   // 旧服务端：不推断，也不清掉别人的状态
    const total = Math.max(0, Number(fs.total) || 0);
    const failed = Math.max(0, Number(fs.failed) || 0);
    // 用户点了「停止」：没跑到的文件既不算失败也不算通过 —— 这个事实必须一路带到文案里，
    // 否则「2 个文件里 1 个没失败」会被念成「没有发现问题」（同一类假象，只是由取消触发）
    const canceled = !!(j.canceled || j.status === 'canceled');
    const reasons = Array.isArray(fs.reasons) ? fs.reasons.filter(r => r && (r.text || r.code)) : [];
    const paths = Array.isArray(j.failedPaths) ? j.failedPaths.filter(p => typeof p === 'string' && p) : [];
    // unchecked = 本次「压根没跑到」的文件数（服务端精确值：files.length - i；非取消路径恒为 0）。
    // 有了它，当场（不刷新）也能说准「还有 N 个没检查到」；老实例没有这个键 → 0 → 退成
    // 「其余文件可能还没检查到」（不编数字）。注意别拿 total - failed 顶替：那会把已成功的文件也算进去。
    const unchecked = Math.max(0, Number(fs.unchecked) || 0);
    state.fndLast = { failed, total, canceled, unchecked, at: j.updatedAt };
    state.fndFail = failed > 0 ? { failed, total, reasons, paths, canceled, unchecked, at: j.updatedAt, hunkIds: fs.hunkIds } : null;
    renderFindingsFailurePanel();
    return true;
  }

  // 失败文件清单放进 title（悬停可见），太多时截断，别让提示条铺满屏幕
  function fndFailedPathsTip(f) {
    const n = f.paths.length;
    if (!n) return '';
    const head = f.paths.slice(0, 8).join('\n');
    return n > 8 ? head + `\n…（共 ${n} 个文件）` : head;
  }

  // 页面刷新 / 过一会儿回到这个评审：失败账目从落盘的 meta.findingsFailures 恢复。
  // 服务端每轮检查都会写它（成功时 failed:0），形状与 job.failureSummary 对齐，另带每文件原因：
  //   meta.findingsFailures = { at, total, failed, reasons:[{code,text,count,runners}], files:[{path, reasons:[text]}] }
  // 没有它的话，刷新之后面板和空态又退回「还没有 AI 检查」，用户会以为上次没事 —— 正是这次投诉的翻版。
  // 比较任务与持久化摘要的时间，跨标签页重试后使用最近的一轮。
  function hydrateFindingsFailureFromMeta() {
    const m = (state.store && state.store.meta && state.store.meta.findingsFailures) || null;
    if (!m || typeof m !== 'object') return false;
    if (state.fndLast && !(new Date(m.at).getTime() > new Date(state.fndLast.at).getTime())) return false;
    const total = Math.max(0, Number(m.total) || 0);
    if (!total) return false;
    const failed = Math.max(0, Number(m.failed) || 0);
    const reasons = Array.isArray(m.reasons) ? m.reasons.filter(r => r && (r.text || r.code)) : [];
    const paths = Array.isArray(m.files)
      ? m.files.map(f => (f && typeof f.path === 'string' ? f.path : '')).filter(Boolean)
      : [];
    // 取消语义：后端在 meta.findingsFailures 里落 canceled / unchecked（未跑到的文件数，精确值）。
    // 老实例/历史记录没有这两个字段 → undefined → 按「非取消」处理（行为与之前一致，不猜）。
    const canceled = !!(m.canceled || m.stopped);
    const unchecked = Math.max(0, Number(m.unchecked) || 0);
    state.fndLast = { failed, total, canceled, unchecked, at: m.at };
    state.fndFail = failed > 0 ? { failed, total, reasons, paths, canceled, unchecked, at: m.at, hunkIds: m.hunkIds } : null;
    if (state.fndFail) renderFindingsFailurePanel();
    else { const el = $('fndFailPanel'); if (el) el.remove(); }
    return true;
  }

  // 失败摘要块：挂在 #jobBar（进度框的宿主）里，任务结束、进度框自动收走后它还在 ——
  // 用户随时能回来重试，也不会被「5 秒后自动消失」的进度框带走。
  function renderFindingsFailurePanel() {
    const bar = jobBarHost();
    if (!bar) return;
    let el = $('fndFailPanel');
    const f = state.fndFail;
    if (!f || !(f.failed > 0)) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'fndFailPanel';
      el.className = 'fnd-fail';
      el.setAttribute('role', 'alert');   // 读屏也要知道「这次没查成功」
      bar.appendChild(el);
    }
    const reasons = (f.reasons || []).length
      ? f.reasons
      : [{ code: 'other', text: '未给出原因', count: f.failed }];
    // 每条原因都列（后端已按数量降序）；runners 是可选字段，服务端给了就带上「是哪个评审器」
    const reasonHTML = reasons.map(r => {
      const who = Array.isArray(r.runners) && r.runners.length ? `（${r.runners.join('、')}）` : '';
      const text = String(r.text || r.code || '');
      const count = Math.max(0, Number(r.count) || 0);
      return `<div class="ff-reason"${r.code ? ` data-code="${esc(r.code)}"` : ''}>` +
        `<b>${esc(text)}</b> <span class="ff-count">×${count}</span>${who ? `<span class="ff-who">${esc(who)}</span>` : ''}</div>`;
    }).join('');
    // 重试范围 = 我们手里有完整路径的那些文件。当场（job.failedPaths）永远是全量；
    // 刷新后走落盘的 meta.findingsFailures.files（后端有 300 上限），极端情况下拿不全 ——
    // 这时文案降级成「重试前 N 个文件」，绝不能让用户以为「全部都重试了」。
    const listed = f.paths.length;
    const shortList = listed < f.failed;
    const retry = listed
      ? `<button type="button" class="mini danger" id="ffRetry" title="只重跑这次没检查成功的文件（本次可重跑 ${listed} 个${shortList ? `，另有 ${f.failed - listed} 个未列入清单` : ''}）">` +
        `${shortList ? '重试前' : '重试这'} ${listed} 个文件</button>`
      : '';
    // 被「停止」打断时补一句：没跑到的文件既不算失败也不算通过，重试按钮只覆盖真失败的，
    // 剩下的要走「运行 AI 检查」整轮重跑 —— 不说清楚，用户会以为重试完就齐了。
    // 刷新后能拿到 unchecked（精确的「没跑到」数），就把它说明白；当场只有 job 字段，只能说「其余」。
    const cancelHint = f.canceled
      ? '<div class="ff-hint">本次检查被中途停止：' +
        (Math.max(0, Number(f.unchecked) || 0) > 0
          ? `还有 ${Math.max(0, Number(f.unchecked) || 0)} 个文件没检查到，`
          : '没跑到的文件既没通过也没失败，') +
        '「重试」只补上面这些没成功的文件，其余请用「运行 AI 检查」继续（已完成的发现会保留）。</div>'
      : '';
    el.innerHTML =
      `<div class="ff-title"${listed ? ` title="${esc(fndFailedPathsTip(f))}"` : ''}>` +
        `⛔ ${f.failed}/${f.total} 个文件未检查成功</div>` +
      '<div class="ff-reasons"><span class="ff-rlabel">原因：</span>' +
        `<span class="ff-rlist">${reasonHTML}</span></div>` +
      cancelHint +
      `<div class="ff-acts">${retry}` +
        '<button type="button" class="mini" id="ffSettings" title="打开设置并滚到模型连通性测试">去设置里测试模型</button>' +
      '</div>';
    const rb = el.querySelector('#ffRetry');
    if (rb) rb.addEventListener('click', () => retryFailedFindings());
    const sb = el.querySelector('#ffSettings');
    if (sb) sb.addEventListener('click', () => gotoModelTest());
  }

  // 「重试这 N 个文件」= 同一条检查链路，只是把 paths 限定为这次失败的文件（后端 /api/findings/generate 支持 paths）
  async function retryFailedFindings() {
    const f = state.fndFail;
    if (!f || !f.paths.length) { toast('没有可重试的文件清单'); return; }
    if (!state.key) { toast('请先加载一次差异'); return; }
    const paths = f.paths.slice();
    state.fndFail = null;              // 先收掉面板，避免连点重复提交；fndLast 保留，空态仍如实说「上次未成功」
    renderFindingsFailurePanel();
    toast(`重新检查这 ${paths.length} 个文件…`);
    await submitFindingsRun(findingsRunBody({ paths }), currentFindingsMode());
  }

  // 「去设置里检测模型」= 打开设置窗（它会拉设置并把工具池填好）→ 滚到工具池并高亮「全部检测」。
  // v2.19（T03b）：原来指向设置里的「测试模型」按钮，那个按钮随「模型」区一起删了；
  // 现在检测入口是工具池每行的状态芯片 + 顶部「⚡ 全部检测」，所以高亮后者。
  function gotoModelTest() {
    const mask = $('settingsMask');
    if (!mask) return;
    if (mask.classList.contains('hidden')) $('btnSettings').click();
    let tries = 0;
    const focusTest = () => {
      const btn = $('btnProbeAll');
      const box = $('toolsList') || btn;
      if (box && box.scrollIntoView) box.scrollIntoView({ block: 'center' });
      if (btn) {
        btn.style.outline = '2px solid var(--primary)';
        setTimeout(() => { btn.style.outline = ''; }, 2400);
        try { btn.focus(); } catch (e) { /* silent-ok: 键盘焦点在个别浏览器会被拒绝，高亮已经足够提示 */ }
      }
    };
    const tick = () => {
      if (!mask.classList.contains('hidden') || tries >= 25) { focusTest(); return; }
      tries++;
      setTimeout(tick, 120);   // 打开设置要等 /api/settings 回来，别在空窗上滚
    };
    tick();
  }

  // scopeKey：这个进度框属于哪一次评审（= state.key）。切换仓库/分支后要按它收掉别人的框。
  const jobWatches = new Map();

  function removeJobBox(box) {
    const watch = jobWatches.get(box.dataset.jobId);
    if (watch?.box === box) {
      clearInterval(watch.timer);
      jobWatches.delete(box.dataset.jobId);
    }
    box.remove();
  }

  function pollJob(jobId, label, scopeKey, options = {}) {
    if (!jobId) return;
    jobId = String(jobId);
    const host = options.host || jobBarHost();
    const key = String(scopeKey || state.key || '');
    const generation = reviewGeneration;
    const previous = jobWatches.get(jobId);
    if (previous && previous.box.parentNode === host && previous.generation === generation && previous.valid()) {
      // 人工入口的已有框可以被历史组接管，后继查询随新的可见范围走。
      if (options.onFinished) previous.options = options;
      return;
    }
    const displaced = previous?.valid() && options.host && $('histList').contains(options.host) &&
      !$('histList').contains(previous.box) ? previous : null;
    if (previous) removeJobBox(previous.box);
    const old = document.getElementById(jobBoxId(jobId));
    if (old) removeJobBox(old);
    if (!options.host) host.querySelectorAll('.progress[data-finished="1"]').forEach(removeJobBox);
    const box = document.createElement('div');
    box.id = jobBoxId(jobId);
    box.className = 'progress';
    box.dataset.jobId = jobId;
    box.dataset.key = key;
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    host.appendChild(box);
    const what = label || '生成';
    box.innerHTML = '<div class="progress-head"><span class="ph-what"></span><button class="mini danger">停止</button></div>' +
      '<div class="progress-lines"></div>';
    const head = box.querySelector('.ph-what'), stop = box.querySelector('button'), lines = box.querySelector('.progress-lines');
    head.textContent = what + (options.job ? ' · ' + (histTaskState(options.job)?.text || '读取进度中') : '中…');
    lines.innerHTML = (options.job?.progress || []).map(progressLineHTML).join('');
    const watch = { box, options, generation, key, label, displaced, timer: null, busy: false, valid: () => box.isConnected &&
      jobWatches.get(jobId) === watch && (watch.options.host || (generation === reviewGeneration && state.key === key)) &&
      (!watch.options.valid || watch.options.valid()) };
    jobWatches.set(jobId, watch);
    if (!roleAllows('POST /api/job/cancel') || options.job?.cancelable === false) stop.hidden = true;
    stop.onclick = async () => {
      stop.disabled = true;
      try { await api('/api/job/cancel', { id: jobId }); if (watch.valid()) stop.textContent = '停止中…'; }
      catch (e) {
        if (!watch.valid()) return;
        if (e.status !== 404) { stop.disabled = false; toast(e.message); }
      }
    };
    const children = new Set();
    const tick = async () => {
      if (!watch.valid()) { removeJobBox(box); return; }
      if (watch.busy) return;
      watch.busy = true;
      try {
        const j = await api('/api/job?id=' + encodeURIComponent(jobId));
        if (!watch.valid()) return;
        lines.innerHTML = (j.progress || []).map(progressLineHTML).join('');
        box.scrollTop = box.scrollHeight;
        for (const child of j.followUps || []) {
          if (children.has(child.id)) continue;
          children.add(child.id);
          pollJob(child.id, child.label || JOB_TYPE_LABEL[child.type], key, { ...watch.options, job: null });
        }
        const done = j.done || ['abandoned', 'done', 'canceled', 'failed'].includes(j.status);
        const jobState = done ? (j.status === 'done' && j.error ? 'failed' : j.status === 'done' && j.partial?.failed ? 'partial' : j.status)
          : j.canceled ? 'stopping' : j.stale ? 'stale' : j.status;
        head.textContent = what + ' · ' + (histTaskState({ status: jobState })?.text || jobState) +
          (j.stale && j.updatedAt ? ' · 最后更新 ' + fmtTime(j.updatedAt) : '') +
          (j.error || j.abandonReason ? ' · ' + (j.error || j.abandonReason) : '');
        if (j.canceled) { stop.disabled = true; stop.textContent = '停止中…'; }
        if (!done) {
          if (!watch.options.host && !j.stale) syncLiveCoverage();
          return;
        }
        clearInterval(watch.timer);
        box.dataset.finished = '1';
        stop.hidden = true;
        if (!watch.options.host) {
          handleJobFailureSummary(j);
          if (j.error) renderFindingsPanelIfOpen();
          else {
            await refreshStore();
            if (!watch.valid()) return;
            // 刷新成功后以产物里的覆盖、发现与审稿结果为准。
            clearLiveReviewProgress();
          }
          toast(head.textContent);
        }
        const follow = watch.options.onFinished;
        if (watch.options.onTerminal) {
          await watch.options.onTerminal(j);
          removeJobBox(box);
        } else if (follow) await follow();
        else if (!watch.options.host) await pickUpFollowUpJobs();
        if (!watch.options.host) setTimeout(() => removeJobBox(box), j.canceled ? 1500 : 5000);
      } catch (e) {
        if (!watch.valid()) return;
        clearInterval(watch.timer);
        renderJobDisconnected(box, what, jobId, e, () => {
          if (!watch.valid()) return;
          const saved = watch.options;
          removeJobBox(box);
          pollJob(jobId, what, key, saved);
        });
      } finally { watch.busy = false; }
    };
    watch.timer = setInterval(tick, 1200);
    tick();
  }

  function clearLiveReviewProgress() {
    state.coveredIds = null; state.stale = null;
    updateCoverage(); renderFileList(); updateReviewBar({});
    renderFindingsPanelIfOpen();
    if (state.currentHunkId) renderCritic(state.currentHunkId);
    refreshEstimate();
  }

  // v2.15.2：进度框只属于「它所属的那次评审」。
  // 用户报的场景：复制一个标签页 → 换成另一个仓库 → 加载并查看差异，结果新仓库页面上还挂着
  // 上一个仓库的进度（「(6/64) 解读 be/src/storage/...」），看着像这次仓库在跑。这里在切换评审时收掉。
  function clearForeignJobBoxes() {
    const bar = jobBarHost();
    if (!bar) return 0;
    const cur = String(state.key || '');
    let n = 0;
    [...bar.querySelectorAll('.progress')].forEach(box => {
      if (box.dataset.key === cur && jobWatches.get(box.dataset.jobId)?.valid()) return;
      removeJobBox(box);
      n++;
    });
    if (n) toast('已切换到另一个评审：上一个任务的进度框已收起（任务仍在后台跑，切回去还能看到）');
    return n;
  }

  // v2.14.2：刷新页面后把「还在跑」的任务接回来。
  // 进度框原本只由 pollJob 在提交时创建、只活在内存里，刷新即丢 —— 用户既看不到进度，
  // 也没有「停止 / 重跑」的入口，只能重启服务。现在按 key 拉一次 pending/running 的任务重建。
  const JOB_TYPE_LABEL = { generate: 'AI 说明', findings: 'AI 检查', journey: '走读旅程', critic: '审稿' };
  async function resumeJobs(opts) {
    if (!state.key || reviewGroup) return 0;
    const key = state.key, generation = reviewGeneration;
    let r;
    try { r = await api('/api/jobs?key=' + encodeURIComponent(key) + '&active=1'); }
    catch (e) { return 0; }        // 旧版服务端没有该接口 → 静默跳过，不影响主流程
    if (generation !== reviewGeneration || reviewGroup) return 0;
    const jobs = ((r && r.jobs) || []).filter(j => j.progressReadable !== false);
    // 已经在轮询的别重复建框（同一个 jobId 会复用同一个 DOM）
    jobs.forEach(j => pollJob(j.id, JOB_TYPE_LABEL[j.type] || j.label || '任务', key, { job: j }));
    if (jobs.length && !(opts && opts.silent)) toast(`已恢复 ${jobs.length} 个进行中的任务（可继续看进度或停止）`);
    return jobs.length;
  }

  // v2.15.9：排队状态（必须可见、可取消 —— 误点一下不能就此没救）
  // { key, jobType }：key 用来保证切了评审之后不会跑到别人身上
  let jrQueue = null;
  function jrRenderQueueBar() {
    const bar = $('jrQueueBar');
    if (!bar) return;
    const on = !!(jrQueue && jrQueue.key === state.key);
    bar.classList.toggle('hidden', !on);
    if (on) $('jrQueueText').textContent =
      `已排队：等「${JOB_TYPE_LABEL[jrQueue.jobType] || '当前任务'}」跑完后，自动生成走读旅程`;
    const tab = $('jrTab');
    if (tab) tab.title = on ? '走读旅程（排队中：等当前任务跑完）' : '展开/收起走读旅程';
  }
  function jrSetQueue(jobType, stage) {
    jrQueue = { key: state.key, stage, jobType: jobType || '' };
    jrRenderQueueBar();
  }
  function jrClearQueue(reason) {
    if (!jrQueue) { toast('当前没有排队的任务'); return; }
    jrQueue = null;
    jrRenderQueueBar();
    if (reason) toast(reason);
  }
  const jrQueueCancelBtn = $('jrQueueCancel');
  if (jrQueueCancelBtn) jrQueueCancelBtn.addEventListener('click', () => jrClearQueue('已取消排队：这次不会自动生成走读旅程'));

  // v2.15.7：一个任务结束后，同一评审里可能还有**自动串联**的后继任务（勾了「同时生成旅程」时，
  // 说明任务收尾会自动入队 journey）。这类任务不是前端发起的，没人轮询它 —— 于是它跑完了
  // 页面也不知道：抽屉一直显示「还没有旅程」，用户以为没生成（刷新后才出现）。
  // 这里在任务收尾时接一把：有后继任务就交给它的进度框收尾；没有就刷一次产物兜底（防它跑得太快）。
  async function pickUpFollowUpJobs() {
    const generation = reviewGeneration;
    const n = await resumeJobs({ silent: true });
    if (n > 0 || generation !== reviewGeneration || reviewGroup) return n;
    await new Promise(r => setTimeout(r, 800));
    if (generation !== reviewGeneration || reviewGroup) return 0;
    const again = await resumeJobs({ silent: true });
    if (again > 0 || generation !== reviewGeneration || reviewGroup) return again;
    try {
      state.coveredIds = null;
      await refreshStore();
      if (generation !== reviewGeneration || reviewGroup) return 0;
      updateCoverage(); renderFileList(); updateReviewBar({});
    } catch (e) { /* 忽略：下一轮交互还会再刷 */ }
    // v2.15.9：整条链空闲了 → 兑现「排队生成旅程」的承诺（只触发一次；已取消则不动）
    if (jrQueue && jrQueue.key === state.key) {
      const q = jrQueue;
      jrQueue = null;
      jrRenderQueueBar();
      try { jrGenerate({ force: true, stage: q.stage }); } catch (e) { toast('自动生成旅程失败：' + e.message); }
    }
    return 0;
  }

  // ---------- 知识库 ----------
  $('btnKb').addEventListener('click', async () => {
    await renderKbList();
    openModal($('kbMask'));
  });
  $('btnKbClose').addEventListener('click', () => closeModal($('kbMask')));

  async function refreshKbCount() {
    if (!state.repo) return;
    try {
      const r = await api('/api/kb/list?repo=' + encodeURIComponent(state.repo));
      state.kbDocs = r.docs.length;
    } catch (e) { state.kbDocs = 0; }
    updateKbCountLabel();
  }

  async function renderKbList() {
    if (!state.repo) {
      $('kbList').innerHTML = '<div class="empty">请先加载仓库</div>';
      renderKbGitList([]);
      return;
    }
    const r = await api('/api/kb/list?repo=' + encodeURIComponent(state.repo));
    state.kbDocs = r.docs.length;
    // v2.15.0：同一次请求顺带把 sources 缓存下来（确认窗提示直接复用，不再单独拉一次）
    state.kbSources = r.sources || [];
    state.kbSourcesRepo = state.repo;
    updateKbCountLabel();
    renderKbGitList(state.kbSources);
    const list = $('kbList');
    // v2.15.0：git 来源的文档可能上百篇，全铺在「手工文档」列表里会把它淹掉 ——
    // 这里只列手工文档，git 的数量单独一行说明（明细看上面的来源列表）
    const manual = r.docs.filter(d => !d.sourceId);
    const gitN = r.docs.length - manual.length;
    if (!manual.length && !gitN) { list.innerHTML = '<div class="empty">还没有文档。导入设计文档后，AI 解读会自动引用它们。</div>'; return; }
    const gitNote = gitN
      ? `<div class="hint kb-git-note">另有 ${gitN} 篇来自上面的 git 来源（按本次评审分支自动同步，不用手工维护）</div>`
      : '';
    if (!manual.length) { list.innerHTML = gitNote; return; }
    list.innerHTML = gitNote + manual.map(d =>
      `<div class="kb-doc"><span class="kb-name">${esc(d.name)}</span>` +
      `<span class="kb-meta">${d.chars} 字 · ${d.addedAt.slice(0, 10)}</span>` +
      `<button class="mini danger" data-kb-del="${d.id}">删除</button></div>`
    ).join('');
    list.querySelectorAll('button[data-kb-del]').forEach(btn => {
      btn.addEventListener('click', async () => {
        await api('/api/kb/delete', { repo: state.repo, id: btn.dataset.kbDel });
        await renderKbList();
        refreshEstimate();
      });
    });
  }

  // ---------- v2.15.0：知识库 Git 来源 ----------
  // 分支/目录/URL 都可能含奇怪字符，凡插入 DOM 的文案一律走 esc()。
  const KB_TRUNC_TIP = '单分支上限 200 篇 / 2MB / 单篇 512KB，超出部分已按路径深度优先丢弃';

  // 仓库名：git@host:org/kb.git、https://host/org/kb、/local/path/kb → kb
  function kbRepoName(url) {
    const s = String(url || '').replace(/[/\s]+$/, '').replace(/\.git$/i, '');
    const tail = s.split(/[/:\\]/).filter(Boolean).pop();
    return tail || String(url || '');
  }

  // 字符数 → 易读体积（单分支上限 2MB，用户看一眼就知道离上限多远）
  function kbSizeText(chars) {
    const n = Number(chars) || 0;
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB';
    return Math.max(1, Math.round(n / 1024)) + 'KB';
  }

  // 相对时间：列表里「同步于 3 分钟前」比绝对时间好扫；超过一个月退回日期，别让人自己算
  function kbRelTime(iso) {
    if (!iso) return '未知';
    const t = new Date(iso).getTime();
    if (isNaN(t)) return String(iso);
    const diff = Date.now() - t;
    if (diff < 60000) return '刚刚';
    const min = Math.floor(diff / 60000);
    if (min < 60) return min + ' 分钟前';
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + ' 小时前';
    const day = Math.floor(hr / 24);
    if (day < 30) return day + ' 天前';
    return fmtTime(iso);
  }

  // 一个来源一行：仓库名 <subdir> · 分支 <> @<commit7> · N 文件/xxKB · 同步于 <> [同步][删除]
  function kbGitRowHTML(src) {
    const branch = src.activeBranch || '';
    const snap = (src.branches && src.branches[branch]) || null;
    const commit = snap && snap.commit ? String(snap.commit).slice(0, 7) : '—';
    const files = snap ? (Number(snap.files) || 0) : 0;
    const chars = snap ? (Number(snap.chars) || 0) : 0;
    const syncedAt = snap ? snap.syncedAt : src.addedAt;
    // 任一分支被截断都要标出来：否则用户会以为整份文档都喂给模型了
    const truncated = Object.values(src.branches || {}).some(b => b && b.truncated);
    return `<div class="kb-git-row" data-src-id="${esc(src.id)}">` +
      `<span class="kb-git-name" title="${esc(src.url || '')}">${esc(kbRepoName(src.url))}</span>` +
      `<span class="kb-git-meta">${esc(src.subdir || '')} · 分支 ${esc(branch || '—')} @${esc(commit)} · ${files} 文件/${kbSizeText(chars)} · 同步于 ${esc(kbRelTime(syncedAt))}</span>` +
      (truncated ? `<span class="badge kb-git-badge" title="${esc(KB_TRUNC_TIP)}">已截断</span>` : '') +
      `<button class="mini" type="button" data-kbgit-sync="${esc(src.id)}">同步</button>` +
      `<button class="mini danger" type="button" data-kbgit-del="${esc(src.id)}">删除</button>` +
      `</div>`;
  }

  function renderKbGitList(sources) {
    const box = $('kbGitList');
    if (!box) return;
    const list = sources || [];
    if (!list.length) {
      box.innerHTML = '<div class="hint">还没有 git 来源。填一个仓库地址 + 目录，点「添加」——私有仓库需要运行服务的机器已配好 SSH key。</div>';
      return;
    }
    box.innerHTML = list.map(kbGitRowHTML).join('');
    box.querySelectorAll('button[data-kbgit-sync]').forEach(btn => {
      btn.addEventListener('click', () => kbGitSync(btn.dataset.kbgitSync, btn));
    });
    box.querySelectorAll('button[data-kbgit-del]').forEach(btn => {
      btn.addEventListener('click', () => kbGitDelete(btn.dataset.kbgitDel, btn));
    });
    // 只读访客点了必然 403：直接禁用并说明原因，别让他白点
    if (!roleAllows('POST /api/kb/source/sync')) {
      box.querySelectorAll('button[data-kbgit-sync], button[data-kbgit-del]').forEach(b => {
        b.disabled = true;
        b.title = roleDenyTitle('POST /api/kb/source/sync');
      });
    }
  }

  // sources 缓存：同仓库只拉一次；增删同步后由 renderKbList 顺带刷新
  async function loadKbSources() {
    if (!state.repo) return [];
    if (state.kbSources && state.kbSourcesRepo === state.repo) return state.kbSources;
    const r = await api('/api/kb/list?repo=' + encodeURIComponent(state.repo));
    state.kbSources = r.sources || [];
    state.kbSourcesRepo = state.repo;
    return state.kbSources;
  }

  async function kbGitAdd() {
    const url = $('kbGitUrl').value.trim();
    const subdir = $('kbGitSubdir').value.trim();
    // 目录是必填项：不指定就只能整仓库扫，噪音太大（契约 §1.6）
    if (!url) { $('kbMsg').textContent = '请先填写 git 仓库地址'; return; }
    if (!subdir) { $('kbMsg').textContent = '请填写仓库里的目录（如 docs），目录必填'; return; }
    if (!state.repo) { $('kbMsg').textContent = '请先加载仓库'; return; }
    const btn = $('btnKbGitAdd');
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '添加中…';   // 浅克隆可能要几秒，必须给反馈
    $('kbMsg').textContent = '';
    try {
      const r = await api('/api/kb/source/add', { repo: state.repo, url, subdir });
      $('kbGitUrl').value = '';
      $('kbGitSubdir').value = '';
      state.kbSources = null;                 // 缓存失效，列表重拉
      await renderKbList();
      refreshEstimate();
      const st = (r && r.stats) || {};
      toast('已添加 git 来源' + (st.branch ? '（默认分支 ' + st.branch + '）' : ''));
    } catch (e) {
      // 服务端文案已经写清了原因（不合法 / 无权限 / 没有这个目录），原样展示
      $('kbMsg').textContent = e.message;
    } finally {
      btn.textContent = old;
      // 角色不够时保持禁用（syncActionAvailability 会把只读访客的按钮锁上，别在这里又给解开）
      if (roleAllows('POST /api/kb/source/add')) btn.disabled = false;
    }
  }

  async function kbGitSync(id, btn) {
    const src = (state.kbSources || []).find(s => s && s.id === id) || null;
    // 同步必须指定分支：优先沿用「上次成功同步的分支」，没有就跟随本次评审的待评审分支
    const branch = (src && src.activeBranch) || state.target || '';
    if (!branch) { $('kbMsg').textContent = '请先选择待评审分支，再同步该来源'; return; }
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '同步中…';
    $('kbMsg').textContent = '';
    try {
      const r = await api('/api/kb/source/sync', { repo: state.repo, id, branch });
      state.kbSources = null;
      await renderKbList();
      refreshEstimate();
      const st = (r && r.stats) || {};
      toast('已同步 ' + kbRepoName(src && src.url) + ' @' + branch +
        (st.files != null ? '（' + st.files + ' 个文件）' : ''));
    } catch (e) {
      $('kbMsg').textContent = e.message;
      // renderKbList 会重建列表（旧按钮已不在 DOM 里），所以只在按钮还在时兜底恢复
      if (document.contains(btn)) { btn.disabled = false; btn.textContent = old; }
    }
  }

  async function kbGitDelete(id, btn) {
    const src = (state.kbSources || []).find(s => s && s.id === id) || null;
    const name = kbRepoName(src && src.url) || id;
    // 删来源会连它同步进来的文档一起删，属于不可逆操作，先问一句
    if (!confirm(`删除 git 来源「${name}」？它同步进来的文档会一并删除。`)) return;
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '删除中…';
    $('kbMsg').textContent = '';
    try {
      await api('/api/kb/source/delete', { repo: state.repo, id });
      state.kbSources = null;
      await renderKbList();
      refreshEstimate();
      toast('已删除 git 来源「' + name + '」');
    } catch (e) {
      $('kbMsg').textContent = e.message;
      if (document.contains(btn)) { btn.disabled = false; btn.textContent = old; }
    }
  }

  $('btnKbGitAdd').addEventListener('click', kbGitAdd);
  // 回车 = 点「添加」，避免填完还得去找按钮
  ['kbGitUrl', 'kbGitSubdir'].forEach(id => {
    $(id).addEventListener('keydown', e => { if (e.key === 'Enter') kbGitAdd(); });
  });

  // v2.15.0：生成确认窗的 git 提示 —— 只有当前仓库真有来源时才出现
  async function syncKbGitHint() {
    const el = $('kbGitHint');
    if (!el) return;
    el.classList.add('hidden');
    el.textContent = '';
    if (!state.repo) return;
    let srcs = state.kbSources;
    try {
      if (!srcs || state.kbSourcesRepo !== state.repo) srcs = await loadKbSources();
    } catch (e) {
      return;   // 拉不到就静默不提示，别因为一句提示挡住生成
    }
    if (!srcs || !srcs.length) return;
    el.textContent = '本次会先把 git 知识库同步到 ' + (state.target || '目标') + ' 分支；若该分支不存在会让你选。';
    el.classList.remove('hidden');
  }

  // ---------- v2.15.4：同一份评审已有任务在跑 ----------
  // 服务端不再让两次生成叠着跑（成本翻倍、两个进度框、并发写产物），这里负责「问用户」。
  // opts: { replace: 停掉它再生成, queue: 排到它后面（可选）, queueLabel: 按钮文案 }
  let busyPending = null;
  function openBusyModal(job, opts) {
    const o = opts && typeof opts === 'object' ? opts : { replace: opts };
    if (!job || !job.id) { if (typeof o.replace === 'function') o.replace(); return; }
    busyPending = { job, replace: o.replace, queue: o.queue };
    const kind = JOB_TYPE_LABEL[job.type] || job.label || '任务';
    // v2.15.9：跑的是**别的**任务时，别把「停掉它」摆在主按钮上 —— 那等于为了生成旅程停掉正在跑的说明
    $('busyWhat').textContent = o.queue
      ? `${kind}还在跑（${job.label || ''}）。它跑完后会自动接着生成走读旅程；也可以立刻停掉它。`
      : `${kind}还在跑（${job.label || ''}）。你可以等它跑完，或者停掉它按当前的设置重新生成。`;
    const qBtn = $('btnBusyQueue');
    qBtn.classList.toggle('hidden', !o.queue);
    if (o.queue) {
      qBtn.textContent = o.queueLabel || '等它跑完，再自动生成';
      $('btnBusyReplace').classList.remove('primary');
      $('btnBusyReplace').classList.add('ghost');
    } else {
      $('btnBusyReplace').classList.add('primary');
      $('btnBusyReplace').classList.remove('ghost');
    }
    const lines = (job.progress || []).map(x => `<div>${esc(x)}</div>`).join('');
    $('busyLines').innerHTML = lines || '<div>（还没有进度输出）</div>';
    openModal($('busyMask'));
  }
  $('btnBusyWait').addEventListener('click', () => {
    busyPending = null;
    closeModal($('busyMask'));
    toast('已保持原样：那个任务会继续跑完');
  });
  $('btnBusyQueue').addEventListener('click', () => {
    const p = busyPending;
    busyPending = null;
    closeModal($('busyMask'));
    if (p && typeof p.queue === 'function') p.queue();
  });
  $('btnBusyReplace').addEventListener('click', () => {
    const p = busyPending;
    busyPending = null;
    closeModal($('busyMask'));
    if (p && typeof p.replace === 'function') p.replace();
  });

  // ---------- v2.15.0：生成前的分支缺失握手（契约 §5.1 / §6.2） ----------
  // 待评审分支在知识库仓库里不存在时，服务端返回的是 200 + needKbBranch（不是错误，别走 catch）。
  // 用户在这里决定「换哪个分支」或「本次不用 git 知识库」，然后带着 kbBranchPlan 重发同一次生成。
  let kbBrPending = null;   // { need: [{id,url,subdir,wanted,branches}], resend(plan), sent }

  function openKbBranchModal(need, resend) {
    const items = (need || []).filter(x => x && x.id);
    if (!items.length) {
      // 兜底：没有可选项就当作「全部不使用」，别把用户卡在死路上
      if (typeof resend === 'function') resend({});
      return;
    }
    kbBrPending = { need: items, resend, sent: false };
    $('kbBrTarget').textContent = items[0].wanted || state.target || '待评审分支';
    $('kbBrList').innerHTML = items.map(it => {
      const branches = it.branches || [];
      // 每条来源一组：没有分支可选的只说明情况，不给下拉（点了也没有意义）
      const picker = branches.length
        ? `<select class="kb-br-sel" data-br-id="${esc(it.id)}">` +
          branches.map((b, i) => `<option value="${esc(b)}"${i === 0 ? ' selected' : ''}>${esc(b)}</option>`).join('') +
          `</select>`
        : '<span class="hint">该仓库没有任何分支</span>';
      return `<div class="kb-br-sec">` +
        `<div class="kb-br-lead">知识库 <b>${esc(kbRepoName(it.url))}</b>（${esc(it.subdir || '')}）里没有 <code>${esc(it.wanted || '')}</code> 分支</div>` +
        picker +
        `</div>`;
    }).join('');
    // 一条能选的分支都没有时，「使用所选分支」必然是空 plan，直接禁用免得用户白点
    $('btnKbBrUse').disabled = !items.some(it => (it.branches || []).length);
    $('btnKbBrSkip').disabled = false;
    openModal($('kbBrMask'));
  }

  // 带着用户的选择重发同一次生成。sent 保证同一次生成只重发一次（防双击 / 连点）
  function kbBranchSend(plan) {
    const p = kbBrPending;
    if (!p || p.sent) return;
    p.sent = true;
    kbBrPending = null;
    closeModal($('kbBrMask'));
    if (typeof p.resend === 'function') p.resend(plan || {});
  }

  // 关掉弹窗（ESC / ✕ / 点遮罩）= 取消本次生成：不重发请求、不入队
  function kbBranchCancel() {
    if (!kbBrPending) return;
    kbBrPending = null;
    toast('已取消生成');
  }

  $('btnKbBrSkip').addEventListener('click', () => {
    if (!kbBrPending || kbBrPending.sent) { toast('当前没有待确认的知识库分支，无需跳过'); return; }
    const need = (kbBrPending && kbBrPending.need) || [];
    const plan = {};
    need.forEach(it => { plan[it.id] = null; });   // null = 本次该源完全不参与检索
    kbBranchSend(plan);
  });
  $('btnKbBrUse').addEventListener('click', () => {
    // v2.15.23：与「本次不使用 git 知识」同口径 —— 没有待确认的分支就明说，不要静默 return
    if (!kbBrPending || kbBrPending.sent) { toast('当前没有待确认的知识库分支，无需选择'); return; }
    const plan = {};
    $('kbBrList').querySelectorAll('select[data-br-id]').forEach(sel => {
      plan[sel.dataset.brId] = sel.value || null;
    });
    kbBranchSend(plan);
  });

  $('kbFile').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      $('kbText').value = reader.result;
      if (!$('kbName').value) $('kbName').value = file.name.replace(/\.(md|markdown|txt)$/i, '');
    };
    reader.readAsText(file);
  });

  $('btnKbAdd').addEventListener('click', async () => {
    const content = $('kbText').value.trim();
    if (!content) { $('kbMsg').textContent = '请先选择文件或粘贴内容'; return; }
    try {
      await api('/api/kb/add', { repo: state.repo, name: $('kbName').value.trim() || '未命名文档', content });
      $('kbText').value = ''; $('kbName').value = ''; $('kbFile').value = '';
      $('kbMsg').textContent = '';
      await renderKbList();
      refreshEstimate();
      toast('已加入知识库');
    } catch (e) { $('kbMsg').textContent = e.message; }
  });

  $('kbToggle').addEventListener('change', e => {
    state.useKb = e.target.checked;
    localStorage.setItem('dw_usekb', state.useKb ? '1' : '0');
    refreshEstimate();
  });

  // ---------- v2.9.5 起：目录树选择（排除目录，免手输）；v2.9.7 增强 ----------
  // ① 默认只列「本次比对里有变更的目录」（不再一次性铺全仓库）；
  // ② 选择结果记到 localStorage（按仓库），下次重跑自动带出；
  // ③ 弹窗层级由 openModal 按打开顺序递增，不再被底下的确认窗盖住。
  // v2.14.3：④ 树上多一层「文件叶子」—— 只排除一个文件（尤其仓库根下的 CLAUDE.md 这类）
  //            以前根本选不到（列表只有目录），现在可以直接勾。
  const TREE = { dirs: [], files: [], allDirs: null, sel: new Set(), open: new Set(), target: null, q: '', repo: '' };

  function parseDirText(v) {
    return String(v || '').split(/[,;\s\n]+/).map(x => x.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  }
  // ---------- v2.19（T03b）：按仓库的「本次偏好」----------
  //
  // 口径变更：跳过目录 / 跳过非代码文档 / 是否生成流程图（含文档） / 上次选的组合，
  // 原来一半在设置里当**全局默认**、一半在 localStorage 里按仓库记。问题有两个：
  //   ① 全局默认会「隐形少做事」（A 项目该跳 docs，B 项目 docs 正是重点）；
  //   ② localStorage 换浏览器 / 换机器 / 清缓存就没了，用户反复重配。
  // 现在统一落到服务端 data/projects/<repoHash>.json（/api/project-defaults 的 prefs 段），
  // localStorage 只当**离线兜底**：服务端不可达时界面照常能改、不报警。
  //
  // 关键取舍（不做 async 化）：readSkipMem / writeSkipMem 保持**同步签名** —— 它们有十几处
  // 同步调用点（渲染过滤、文件树、确认窗预填），改成 Promise 会牵动一大片。所以这里做「预取」：
  // 切仓库时 ensurePrefs(repo) 先把 prefs 拉进内存，读的时候就是同步的。
  const PREFS_KEYS = ['skipDirs', 'skipNonCode', 'flowchart', 'flowchartForDocs', 'presetExplain', 'presetCheck'];
  // 当前仓库的服务端偏好（null = 还没取到 / 取失败 → 读 localStorage 兜底）
  const prefsState = { repo: '', data: null, ready: null, reached: false, postTimer: null };
  // 「本次行为」的两项按仓库记：服务端 prefs 是权威，localStorage 按仓库 key 做离线兜底。
  // 旧的全局 key（dw_fc / dw_fc_docs）只在迁移时读一次 —— 留着全局 key 会让 A 项目的选择
  // 在 B 项目静默生效（和「跳过目录」当年的问题一模一样）。
  const LEGACY_FC_KEY = 'dw_fc';                       // 旧：是否生成流程图（不分仓库，仅迁移用）
  const LEGACY_FC_DOCS_KEY = 'dw_fc_docs';             // 旧：是否给文档也生成流程图（不分仓库，仅迁移用）
  function fcLsKey(repo) { return 'dw_fc:' + String(repo || ''); }
  function fcDocsLsKey(repo) { return 'dw_fc_docs:' + String(repo || ''); }

  function prefsRepoNow() { return String(state.repo || ''); }
  // 只有在「内存里的 prefs 确实属于当前仓库」时才用它 —— 否则切仓库的瞬间会读到上一个仓库的值
  function prefsLive() { return !!(prefsState.data && prefsState.repo === prefsRepoNow()); }
  function skipMemKey(repo) { return 'crv_skipdirs:' + String(repo || ''); }
  // 注意：文件顶部（231 行）已有一对 lsGet/lsSet，但那是**布尔**语义（'1' / '0'）。
  // prefs 里要存字符串（组合 id / 跳过目录），所以这里另起一对，避免改写老调用点的语义。
  function prefsLsGet(k) { try { return localStorage.getItem(k); } catch (e) { /* silent-ok: 隐私模式读不到 localStorage，按「没记过」处理 */ return null; } }
  function prefsLsSet(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) { /* silent-ok: 隐私模式写不进去只是记忆失效，不影响主流程 */ } }
  // 旧 localStorage 里的按仓库偏好（迁移来源 + 离线兜底）。绝不删除这些 key：
  // 迁移是幂等的「补一次」，用户回滚到旧版本时配置还在。
  function legacyPrefs(repo) {
    const r = String(repo || '');
    // 先读按仓库的 key（新），再退回旧的全局 key（迁移来源）
    const fcMine = prefsLsGet(fcLsKey(r));
    const fcRaw = fcMine !== null ? fcMine : prefsLsGet(LEGACY_FC_KEY);
    const fcDocsMine = prefsLsGet(fcDocsLsKey(r));
    const fcDocRaw = fcDocsMine !== null ? fcDocsMine : prefsLsGet(LEGACY_FC_DOCS_KEY);
    let sk = '';
    try { sk = localStorage.getItem(skipMemKey(r)) || ''; } catch (e) { /* silent-ok: 同上 */ }
    return {
      skipDirs: sk,
      skipNonCode: false,
      flowchart: fcRaw === '1',
      flowchartForDocs: fcDocRaw === null ? true : fcDocRaw === '1',
      presetExplain: prefsLsGet(PRESET_LS.explain) || '',
      presetCheck: prefsLsGet(PRESET_LS.check) || ''
    };
  }
  // 服务端回来的 prefs 只认白名单里的键，且做一次类型归一（别把 'false' 当 true）
  function normalizePrefs(p, fallback) {
    const base = Object.assign(legacyPrefs(prefsRepoNow()), fallback || {});
    if (!p || typeof p !== 'object') return base;
    const out = Object.assign({}, base);
    if (p.skipDirs !== undefined) out.skipDirs = String(p.skipDirs || '');
    if (p.skipNonCode !== undefined) out.skipNonCode = !!p.skipNonCode;
    if (p.flowchart !== undefined) out.flowchart = !!p.flowchart;
    if (p.flowchartForDocs !== undefined) out.flowchartForDocs = !!p.flowchartForDocs;
    if (p.presetExplain !== undefined) out.presetExplain = String(p.presetExplain || '');
    if (p.presetCheck !== undefined) out.presetCheck = String(p.presetCheck || '');
    return out;
  }
  // 预取（不改任何读函数的签名）：切仓库时调一次，之后 readSkipMem / presetMemRead 都是同步的。
  // GET 回来 prefs === null → 说明这个仓库还没存过：用旧 localStorage 的值 POST 上去补一次
  // （幂等；不删 localStorage，所以回滚旧版本配置还在）。服务端不可达 → 只回落 localStorage，不报警。
  function ensurePrefs(repo) {
    const r = String(repo || '');
    if (!r) return Promise.resolve(null);
    if (prefsState.repo === r && prefsState.ready) return prefsState.ready;
    prefsState.repo = r;
    prefsState.data = null;
    state.prefs = null;             // 换了仓库 → 上一个仓库的记忆立刻作废（避免串味）
    prefsState.reached = false;
    prefsState.ready = (async () => {
      let prefs = null;
      try {
        const got = await api('/api/project-defaults?repo=' + encodeURIComponent(r));
        prefsState.reached = true;
        prefs = (got && got.prefs) || null;
      } catch (e) {
        // silent-ok: 服务端不可达（离线 / 未登录 / MR 逻辑标识）→ 回落 localStorage，界面不报警：
        // 用户此刻要的是「改过滤项然后跑评审」，不是一条红色横幅。
        prefsState.reached = false;
      }
      if (prefsState.repo !== r) return prefsState.data;   // 期间又切了仓库 → 这次结果作废
      if (prefs) {
        prefsState.data = normalizePrefs(prefs);
        state.prefs = prefsState.data;
        mirrorSkipToLs(r, prefsState.data);
        return prefsState.data;
      }
      const legacy = legacyPrefs(r);
      prefsState.data = legacy;
      state.prefs = legacy;
      mirrorSkipToLs(r, legacy);
      // 迁移：只把「确实记过东西」的仓库补到服务端，避免给每个打开过的仓库建空文件
      const hasSomething = !!(legacy.skipDirs || legacy.flowchart || legacy.presetExplain
        || legacy.presetCheck || legacy.flowchartForDocs === false);
      if (prefsState.reached && hasSomething && !state.mr?.readOnly) postPrefs(legacy);
      return legacy;
    })();
    return prefsState.ready;
  }
  // 写：先更新内存（界面立刻一致），再异步落服务端。节流 400ms —— 用户连点几个勾选不应发 4 个请求。
  function postPrefs(patch) {
    const r = prefsState.repo || prefsRepoNow();
    if (!r) return;
    const cur = prefsState.data || legacyPrefs(r);
    prefsState.data = Object.assign({}, cur, patch || {});
    state.prefs = prefsState.data;   // 与 state 里的登记保持同一份（便于排查「当前仓库记了什么」）
    if (prefsState.postTimer) clearTimeout(prefsState.postTimer);
    prefsState.postTimer = setTimeout(() => {
      prefsState.postTimer = null;
      const body = { repo: r, prefs: {} };
      PREFS_KEYS.forEach((k) => { body.prefs[k] = prefsState.data[k]; });
      api('/api/project-defaults', body).catch(() => {
        // silent-ok: 落盘失败不回滚内存、也不报警 —— 这一次评审仍按界面上的选择跑，
        // 只是下次打开会回到上次成功保存的值（比弹一个「保存偏好失败」打断评审好）。
      });
    }, 400);
  }
  // 把服务端记的跳过目录镜像进 localStorage。
  // 为什么两个都留：localStorage 是同步读的（diff 渲染时每个文件都要判一次，不能等 Promise），
  // 服务端是权威落点（换浏览器 / 换机器 / 重启都还在）。每次 ensurePrefs 都以服务端为准刷新这份缓存。
  function mirrorSkipToLs(repo, prefs) {
    const r = String(repo || '');
    const text = String((prefs && prefs.skipDirs) || '');
    try {
      if (text) localStorage.setItem(skipMemKey(r), text);
      else localStorage.removeItem(skipMemKey(r));
    } catch (e) { /* silent-ok: 隐私模式写不进去，服务端仍然记得 */ }
  }
  // 目录记忆：同一仓库上次排除了哪些目录（换任务重跑也能沿用）。
  // 读顺序：localStorage（最新缓存，同步）→ 内存里的服务端 prefs（缓存还没写上时）。
  function readSkipMem(repo) {
    const r = String(repo || '');
    let raw = '';
    try { raw = localStorage.getItem(skipMemKey(r)) || ''; } catch (e) { /* silent-ok: 隐私模式读不到，回落到内存里的服务端值 */ }
    if (raw) return parseDirText(raw);
    if (prefsState.data && prefsState.repo === r) return parseDirText(prefsState.data.skipDirs || '');
    return [];
  }
  function writeSkipMem(repo, list) {
    const r = String(repo || '');
    const text = (list && list.length) ? list.join(', ') : '';
    // localStorage 仍写：它是离线兜底（服务端不可达时下次打开还能带出上次的选择）
    try {
      if (text) localStorage.setItem(skipMemKey(r), text);
      else localStorage.removeItem(skipMemKey(r));
    } catch (e) { /* silent-ok: 隐私模式忽略，服务端才是权威落点 */ }
    if (prefsState.repo !== r) return;   // 不是当前仓库（极少见）：只记本地，别写错仓库的服务端文件
    postPrefs({ skipDirs: text });
  }
  // 「上次选的组合」也搬进 prefs（localStorage 继续写，供离线回落）
  function presetMemRead(which) {
    const k = which === 'check' ? 'check' : 'explain';
    const key = which === 'check' ? 'presetCheck' : 'presetExplain';
    if (prefsLive()) {
      const v = String(prefsState.data[key] || '');
      if (v) return v;
    }
    return lsReadStr(PRESET_LS[k]);
  }
  function presetMemWrite(which, id) {
    const k = which === 'check' ? 'check' : 'explain';
    lsWriteStr(PRESET_LS[k], id);
    if (prefsState.repo) postPrefs({ [k === 'check' ? 'presetCheck' : 'presetExplain']: String(id || '') });
  }
  // 本次流程图 / 文档流程图：读 prefs（没有则回落旧 localStorage 与「本评审已有产物」）
  function fcMemRead() {
    if (prefsLive() && prefsState.data.flowchart !== undefined) return !!prefsState.data.flowchart;
    const mine = prefsLsGet(fcLsKey(prefsRepoNow()));
    if (mine !== null) return mine === '1';
    return prefsLsGet(LEGACY_FC_KEY) === '1';   // 还没迁移过的老用户
  }
  function fcMemWrite(on) {
    prefsLsSet(fcLsKey(prefsRepoNow()), on ? '1' : '0');
    if (prefsState.repo) postPrefs({ flowchart: !!on });
  }
  function fcDocsMemRead() {
    if (prefsLive() && prefsState.data.flowchartForDocs !== undefined) return prefsState.data.flowchartForDocs !== false;
    const mine = prefsLsGet(fcDocsLsKey(prefsRepoNow()));
    if (mine !== null) return mine === '1';
    const raw = prefsLsGet(LEGACY_FC_DOCS_KEY);
    if (raw !== null) return raw === '1';
    return !settingsCache || settingsCache.flowchartForDocs !== false;
  }
  function fcDocsMemWrite(on) {
    prefsLsSet(fcDocsLsKey(prefsRepoNow()), on ? '1' : '0');
    if (prefsState.repo) postPrefs({ flowchartForDocs: !!on });
  }
  // v2.10.0：本次改动背景（意图）——记住草稿；生成后还会存进产物 meta 长期保留
  //
  // v2.15.51（用户实测）：草稿原来只按**仓库**存（crv_intent:<repo>），切了分支照样读出来 →
  // 把上一个分支的「本次改动背景」带进模型上下文，拿 A 分支的目标去评 B 分支的改动，必然误报。
  // 现在按 (repo, base, target) 隔离：换了比较就等于换了题目，草稿必须分开。
  // 老 key 不再读取 —— 它分不清属于哪个分支，宁可空着让用户重填（留一份脏数据比重填更贵）。
  function intentMemKey(repo, base, target) {
    const r = String(repo || '');
    const b = String(base || (state && state.base) || '').trim();
    const t = String(target || (state && state.target) || '').trim();
    return 'crv_intent:' + r + '::' + b + '::' + t;
  }
  function readIntentMem(repo, base, target) {
    try { return localStorage.getItem(intentMemKey(repo, base, target)) || ''; } catch (e) { return ''; }
  }
  function writeIntentMem(repo, base, target, text) {
    try {
      const k = intentMemKey(repo, base, target);
      if (text) localStorage.setItem(k, text); else localStorage.removeItem(k);
      // 顺手清掉旧版「只按仓库」的老键（分不清所属分支，留着只会在下次被误读）
      if (repo) localStorage.removeItem('crv_intent:' + String(repo));
    } catch (e) { /* 隐私模式忽略 */ }
  }
  // v2.11.0：字数提示 —— 超过 2000 会由服务端提炼成要点（原文落盘，不会丢）
  const INTENT_LIMIT = 2000;
  function syncIntentCount(inputId, countId) {
    const inp = $(inputId), el = $(countId);
    if (!inp || !el) return;
    const n = inp.value.length;
    el.textContent = n
      ? `${n} 字` + (n > INTENT_LIMIT ? `（超过 ${INTENT_LIMIT}，将自动提炼成要点并保存原文，不会丢内容）` : '')
      : '';
    el.classList.toggle('warn', n > INTENT_LIMIT);
  }
  $('genIntent').addEventListener('input', () => syncIntentCount('genIntent', 'genIntentCount'));
  $('fndIntent').addEventListener('input', () => syncIntentCount('fndIntent', 'fndIntentCount'));

  // 当前生效的「改动背景」：确认窗打开时取输入框，否则取上次存下的
  function currentIntent() {
    const el = $('genIntent');
    if (el && !$('costMask').classList.contains('hidden')) return el.value.trim();
    return String((state.store && state.store.meta && state.store.meta.intent)
      || readIntentMem(state.repo, state.base, state.target) || '').trim();
  }
  // 本次变更文件 → 它们所在的目录（含各级父目录）
  function dirsOfFiles(files) {
    const set = new Set();
    for (const f of files || []) {
      const parts = String(f.path || '').split('/').filter(Boolean);
      for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join('/'));
    }
    return [...set];
  }

  async function loadAllDirs() {
    if (TREE.allDirs) return TREE.allDirs;
    const ref = state.target || state.base || 'HEAD';
    const r = await api('/api/tree?repo=' + encodeURIComponent(state.repo) + '&ref=' + encodeURIComponent(ref));
    TREE.allDirs = r.dirs || [];
    TREE.allTruncated = r.truncated ? { total: r.total } : null;
    return TREE.allDirs;
  }

  async function openTreePicker(targetId) {
    if (!state.repo) { toast('先加载仓库并查看差异，再来挑目录'); return; }
    TREE.target = targetId;
    TREE.repo = state.repo;
    // 输入框为空时用「上次这个仓库的选择」预填（重跑任务不用重选）
    if (!$(targetId).value.trim()) {
      const mem = readSkipMem(state.repo);
      if (mem.length) $(targetId).value = mem.join(', ');
    }
    TREE.sel = new Set(parseDirText($(targetId).value));
    TREE.open = new Set();
    TREE.q = '';
    $('treeSearch').value = '';
    $('treeMsg').textContent = '';
    $('treeCount').textContent = '';
    // 默认：只看本次有变更的目录
    const diffDirs = dirsOfFiles(state.files);
    // v2.14.3：本次有变更的「文件」也进树（可单独排除某个文件，含仓库根下的文件）
    TREE.files = (state.files || []).map(f => ({ path: f.path, name: String(f.path).split('/').pop() }));
    // 只要当前有比对结果就默认「只看变更目录」（哪怕改动都在仓库根、没有任何子目录）
    const canDiff = !!(state.files && state.files.length);
    $('chkTreeAll').checked = !canDiff;
    $('chkTreeAll').disabled = !canDiff;
    $('treeList').innerHTML = canDiff ? '' : '<div class="empty">读取目录…</div>';
    openModal($('treeMask'));
    try {
      TREE.dirs = canDiff ? diffDirs : await loadAllDirs();
      TREE.open = new Set(TREE.dirs.filter(d => !d.includes('/')));
      updateTreeScopeNote();
      renderTree();
    } catch (e) { $('treeList').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  }

  function updateTreeScopeNote() {
    const all = $('chkTreeAll').checked;
    const n = TREE.dirs.length;
    $('treeMsg').textContent = all
      ? `仓库全部目录：${n} 个${TREE.allTruncated ? `（共 ${TREE.allTruncated.total}，仅显示前 ${n}）` : ''} · 本次变更文件：${TREE.files.length} 个`
      : `只看本次比对有变更的目录与文件：${n} 个目录 / ${TREE.files.length} 个文件（勾选会跳过它以及它下面所有改动）`;
  }

  $('chkTreeAll').addEventListener('change', async () => {
    $('treeList').innerHTML = '<div class="empty">读取目录…</div>';
    try {
      TREE.dirs = $('chkTreeAll').checked ? await loadAllDirs() : dirsOfFiles(state.files);
      TREE.open = new Set(TREE.dirs.filter(d => !d.includes('/')));
      updateTreeScopeNote();
      renderTree();
    } catch (e) { $('treeList').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  });

  // v2.14.3：目录 + 文件合成一棵树。根下的文件（如 CLAUDE.md）挂在 root 上，
  // 否则「本次改动都在根目录」时树是空的，一个文件也勾不到。
  function buildSkipTree(dirs, files) {
    const root = { name: '', path: '', kids: new Map(), files: [] };
    for (const d of dirs) {
      const parts = String(d).split('/').filter(Boolean);
      let n = root;
      for (let i = 0; i < parts.length; i++) {
        const p = parts.slice(0, i + 1).join('/');
        if (!n.kids.has(parts[i])) n.kids.set(parts[i], { name: parts[i], path: p, kids: new Map(), files: [] });
        n = n.kids.get(parts[i]);
      }
    }
    for (const f of files || []) {
      const parts = String(f.path || '').split('/').filter(Boolean);
      if (!parts.length) continue;
      const leaf = { path: f.path, name: parts[parts.length - 1] };
      if (parts.length === 1) { root.files.push(leaf); continue; }
      let n = root;
      for (let i = 0; i < parts.length - 1; i++) {
        // 文件所在目录不一定在 dirs 里（例如「全部目录」模式被截断），缺了就补出来
        if (!n.kids.has(parts[i])) n.kids.set(parts[i], { name: parts[i], path: parts.slice(0, i + 1).join('/'), kids: new Map(), files: [] });
        n = n.kids.get(parts[i]);
      }
      n.files.push(leaf);
    }
    return root;
  }
  function treeMatches(node, q) {
    if (!q) return true;
    if (node.path && node.path.toLowerCase().includes(q)) return true;
    for (const k of node.kids.values()) if (treeMatches(k, q)) return true;
    for (const f of (node.files || [])) if (String(f.path).toLowerCase().includes(q)) return true;
    return false;
  }
  function hasSelUnder(p) {
    for (const s of TREE.sel) if (s.startsWith(p + '/')) return true;
    return false;
  }
  // 勾了上级目录 = 整个子树连带排除；所以被祖先覆盖的项渲染成禁用（而不是允许勾选后
  // 悄悄把祖先替换掉——那样会把同级目录又放出来，属于意外副作用）
  function coveredByAncestor(p) {
    for (const s of TREE.sel) if (s !== p && String(p).startsWith(s + '/')) return s;
    return '';
  }
  // 勾选/取消一项；勾父级时清掉它下面已单列的子孙（保持排除清单最小）
  function togglePath(path, on) {
    if (on) {
      TREE.sel.add(path);
      for (const s of [...TREE.sel]) if (s !== path && s.startsWith(path + '/')) TREE.sel.delete(s);
    } else {
      TREE.sel.delete(path);
    }
  }

  function renderTree() {
    const q = TREE.q.trim().toLowerCase();
    const root = buildSkipTree(TREE.dirs, TREE.files);
    const rows = [];
    const fileRow = (f, depth) => {
      const sel = TREE.sel.has(f.path);
      const cover = coveredByAncestor(f.path);
      rows.push(`<div class="tree-row is-file${sel ? ' is-sel' : ''}" style="padding-left:${depth * 16 + 20}px">` +
        `<span class="tw is-leaf">·</span>` +
        `<input type="checkbox" data-ckf="${esc(f.path)}"${sel ? ' checked' : ''}${cover ? ' disabled' : ''} title="${esc(f.path)}">` +
        `<span class="tn">${esc(f.name)}</span>` +
        (cover ? `<span class="tc">已被上级目录排除</span>` : '') +
        (depth ? '' : '<span class="tc">仓库根</span>') + '</div>');
    };
    const walk = (node, depth) => {
      const kids = [...node.kids.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const kid of kids) {
        if (!treeMatches(kid, q)) continue;
        const hasKids = kid.kids.size > 0 || (kid.files || []).length > 0;
        const open = q ? true : TREE.open.has(kid.path);
        const sel = TREE.sel.has(kid.path);
        const partial = !sel && hasSelUnder(kid.path);
        rows.push(`<div class="tree-row${sel ? ' is-sel' : ''}" style="padding-left:${depth * 16 + 4}px">` +
          `<span class="tw${hasKids ? '' : ' is-leaf'}" data-tw="${esc(kid.path)}">${hasKids ? (open ? '▾' : '▸') : '·'}</span>` +
          `<input type="checkbox" data-ck="${esc(kid.path)}"${sel ? ' checked' : ''}${partial ? ' data-partial="1"' : ''}>` +
          `<span class="tn">${esc(kid.name)}</span>` +
          (partial ? '<span class="tc">含已排除子目录</span>' : '') + '</div>');
        if (hasKids && open) walk(kid, depth + 1);
      }
      // 文件叶子：本次比对里真的有改动的文件才能被单独排除
      const parentHit = !q || (!!node.path && node.path.toLowerCase().includes(q));
      for (const f of (node.files || [])) {
        if (q && !parentHit && !String(f.path).toLowerCase().includes(q)) continue;
        fileRow(f, depth);
      }
    };
    walk(root, 0);
    const list = $('treeList');
    list.innerHTML = rows.join('') || (q
      ? '<div class="empty">没有匹配的目录或文件</div>'
      : (!$('chkTreeAll').checked
        ? '<div class="empty">本次比对没有可排除的目录或文件</div>'
        : '<div class="empty">仓库里没有子目录</div>'));
    list.querySelectorAll('input[data-partial]').forEach(cb => { cb.indeterminate = true; });
    list.querySelectorAll('[data-ck]').forEach(cb => cb.addEventListener('change', () => {
      togglePath(cb.dataset.ck, cb.checked); renderTree();
    }));
    list.querySelectorAll('[data-ckf]').forEach(cb => cb.addEventListener('change', () => {
      togglePath(cb.dataset.ckf, cb.checked); renderTree();
    }));
    list.querySelectorAll('[data-tw]').forEach(tw => tw.addEventListener('click', () => {
      const p = tw.dataset.tw;
      if (TREE.open.has(p)) TREE.open.delete(p); else TREE.open.add(p);
      renderTree();
    }));
    const fileSet = new Set((TREE.files || []).map(f => f.path));
    const fileN = [...TREE.sel].filter(p => fileSet.has(p)).length;
    const dirN = TREE.sel.size - fileN;
    $('treeCount').textContent = TREE.sel.size
      ? `已选 ${TREE.sel.size} 项（目录 ${dirN} / 文件 ${fileN}）`
      : '未选择（= 不排除任何目录或文件）';
  }

  $('treeSearch').addEventListener('input', () => { TREE.q = $('treeSearch').value; renderTree(); });
  $('btnTreeCancel').addEventListener('click', () => closeModal($('treeMask')));
  $('btnTreeClear').addEventListener('click', () => {
    if (!TREE.sel || TREE.sel.size === 0) { toast('排除清单已经是空的，没有可清空的内容'); return; }
    TREE.sel.clear(); renderTree();
  });
  $('btnTreeOk').addEventListener('click', () => {
    const list = [...TREE.sel].sort();
    const el = $(TREE.target);
    if (!el) { toast('找不到目标输入框，请重开确认窗再试'); closeModal($('treeMask')); return; }
    el.value = list.join(', ');
    // 记忆：同一仓库下次（含重跑任务）自动带出
    writeSkipMem(TREE.repo || state.repo, list);
    // 触发 change：成本估算/检查估算立即按新过滤重算
    try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* 老浏览器 */ }
    // v2.14.3：确认选择后直接刷新左右两侧，别让用户以为「勾了没反应」
    resyncSkipView();
    closeModal($('treeMask'));
    toast(list.length ? `已排除 ${list.length} 项（已记住，下次自动带出）` : '已清空排除清单');
  });
  $('btnCostTree').addEventListener('click', () => openTreePicker('txtSkipDirs'));
  $('btnFndTree').addEventListener('click', () => openTreePicker('txtFndSkipDirs'));
  // v2.10.0：确认窗里的「导入知识库」——直接打开知识库弹窗（已按 z-index 叠在上层）
  $('genKbLink').addEventListener('click', () => $('btnKb').click());
  $('fndKbLink').addEventListener('click', () => $('btnKb').click());

  // ---------- 设置（模型 + 本地 agent） ----------
  let settingsCache = null;
  const journeyDefaultTitle = $('btnJourney').title;
  function cacheToolSettings(settings) {
    settingsCache = settings;
    syncJourneyTitle();
  }

  const AGENT_PRESET_FALLBACK = [
    { name: 'deepseek-anthropic', label: 'DeepSeek（Anthropic 兼容端点）' },
    { name: 'anthropic', label: 'Anthropic 官方' },
    { name: 'glm-anthropic', label: '智谱 GLM（Anthropic 兼容端点）' },
    { name: 'kimi-anthropic', label: '月之暗面 Kimi（Anthropic 兼容端点）' },
    { name: 'openai-compatible', label: 'OpenAI 兼容端点' },
    { name: 'deepseek-api', label: 'DeepSeek 官方 API（dsh）' },
    { name: 'none', label: '不带预设（只用自定义环境变量）' }
  ];

  // ---------- 按 agent 渲染环境变量输入框（v2.15.47） ----------
  // 背景：不同 CLI 的凭证形态完全不同 —— claude/csc 要 ANTHROPIC_* 整套，dsh 只认 DEEPSEEK_API_KEY。
  // 以前只有一个空 textarea、占位符写死 ANTHROPIC_*：选 dsh 的人照着填，必然是 MISSING_CREDENTIAL，
  // 「填了却没用」是最难查的一类错。现在按选中的 agent 渲染它真正需要的字段。
  //
  // 设计要点：**textarea 仍是唯一真源**。这些输入框只是它的结构化编辑器 ——
  // 改动即时写回 textarea 里对应的 KEY=VALUE 行，提交/回显/校验全走原逻辑，
  // 不会出现「两套状态不同步」。规格来自 /agent-env-specs.json（桥接读同一份，不写第二份）。
  let AGENT_ENV_SPECS = null;      // null = 还没读过
  let AGENT_ENV_SPECS_LOADING = null;

  function loadAgentEnvSpecs() {
    if (AGENT_ENV_SPECS) return Promise.resolve(AGENT_ENV_SPECS);
    if (AGENT_ENV_SPECS_LOADING) return AGENT_ENV_SPECS_LOADING;
    AGENT_ENV_SPECS_LOADING = fetch('/agent-env-specs.json', { cache: 'no-store' })
      .then(r => (r && r.ok ? r.json() : {}))
      .catch(() => ({}))
      .then(o => { AGENT_ENV_SPECS = o || {}; AGENT_ENV_SPECS_LOADING = null; return AGENT_ENV_SPECS; });
    return AGENT_ENV_SPECS_LOADING;
  }

  // KEY=VALUE 文本 ⇄ 对象（只认最朴素的一行一条，与桥接 parseEnvText 的宽松度对齐）
  function envTextToMap(text) {
    const out = {};
    String(text || '').split(/[\n;]+/).forEach((line) => {
      const t = line.trim().replace(/^export\s+/, '');
      if (!t || t.startsWith('#')) return;
      const i = t.indexOf('=');
      if (i <= 0) return;
      out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    });
    return out;
  }
  // 把一条 KEY=VALUE 写回文本（存在则原地替换，不存在则追加到末尾），其余行原样保留
  function envTextSet(text, key, value) {
    const lines = String(text || '').split('\n');
    let hit = -1;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim().replace(/^export\s+/, '');
      const j = t.indexOf('=');
      if (j > 0 && t.slice(0, j).trim() === key) { hit = i; break; }
    }
    const v = String(value == null ? '' : value).trim();
    if (hit >= 0) {
      if (v) lines[hit] = key + '=' + v;
      else lines.splice(hit, 1);        // 清空 = 删除该行（而不是留一个空 KEY=）
    } else if (v) {
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      lines.push(key + '=' + v);
    }
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // 模型名输入框的提示按 agent 变：claude 侧是 Anthropic 兼容写法（可带 [1m]），
  // dsh 走原生模型名（deepseek-flash / deepseek-v4-pro），照抄 [1m] 会被 API 拒。
  function syncAgentModelHint(inputId, agentName) {
    const inp = $(inputId);
    if (!inp) return;
    const spec = AGENT_ENV_SPECS && AGENT_ENV_SPECS[agentName];
    const ph = (spec && spec.modelPlaceholder) || '留空用默认值';
    inp.placeholder = /^auto$/.test(agentName) ? '留空用预设默认值' : ph;
  }

  // boxId：容器；taId：真源 textarea；agentName：当前选中的 agent
  function renderAgentEnvFields(boxId, taId, agentName) {
    const box = $(boxId), ta = $(taId);
    if (!box || !ta) return;
    const specs = AGENT_ENV_SPECS;
    const spec = specs && specs[agentName];
    const fields = (spec && spec.fields) || [];
    if (!fields.length) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    const cur = envTextToMap(ta.value);
    const curKeys = new Set(fields.map(f => f.key));
    // 当前 agent 用不到、但别的 agent 会用的变量：提示，但不删（用户可能来回切）
    const allKnown = new Set();
    Object.keys(specs).forEach(k => (specs[k].fields || []).forEach(f => allKnown.add(f.key)));
    const extra = Object.keys(cur).filter(k => allKnown.has(k) && !curKeys.has(k));

    const rows = fields.map((f) => {
      const val = cur[f.key] || '';
      const ph = f.placeholder || '';
      const req = f.required ? '<span class="aef-req">*</span>' : '';
      return `<div class="aef-row">
        <label title="${esc(f.key)}">${esc(f.label || f.key)}${req}</label>
        <input type="${f.secret ? 'password' : 'text'}" data-aef="${esc(f.key)}"
          placeholder="${esc(ph)}" value="${esc(val)}" autocomplete="off" spellcheck="false">
      </div>`;
    }).join('');
    const follows = fields.filter(f => f.followKey);
    const fillBtn = follows.length
      ? `<div class="aef-actions"><button type="button" class="mini" data-aef-fill="1">按模型名补齐留空项</button></div>`
      : '';
    const extraHtml = extra.length
      ? `<div class="aef-extra">这些变量当前 agent 用不到（留着不影响，但不会生效）：<code>${esc(extra.join(', '))}</code></div>`
      : '';
    // 说明里的 `xxx` 渲染成 <code>（先 esc 再替换，反引号内容和变量名一样是可信文本）
    const noteHtml = esc(spec.note || '').replace(/`([^`]+)`/g, '<code>$1</code>');
    box.innerHTML = `<div class="aef-note">${noteHtml}</div>${rows}${fillBtn}${extraHtml}`;

    // 输入 → 写回 textarea（textarea 才是真源；不动其它行）
    box.querySelectorAll('input[data-aef]').forEach((inp) => {
      inp.addEventListener('input', () => {
        ta.value = envTextSet(ta.value, inp.getAttribute('data-aef'), inp.value);
      });
      // 失焦时若被清空，同步删掉对应行（input 事件里已处理，这里兜住粘贴/清空按钮）
      inp.addEventListener('change', () => {
        ta.value = envTextSet(ta.value, inp.getAttribute('data-aef'), inp.value);
      });
    });
    const fill = box.querySelector('[data-aef-fill]');
    if (fill) fill.addEventListener('click', () => {
      fields.forEach((f) => {
        if (!f.followKey) return;
        const inp = box.querySelector(`input[data-aef="${f.key}"]`);
        if (!inp || inp.value.trim()) return;          // 用户已填的不覆盖
        const src = cur[f.followKey] || (box.querySelector(`input[data-aef="${f.followKey}"]`) || {}).value || '';
        if (!src) return;
        inp.value = src;
        ta.value = envTextSet(ta.value, f.key, src);
      });
      renderAgentEnvFields(boxId, taId, agentName);     // 重画：把「用不到的变量」提示刷新掉
    });
  }

  // v2.15.40：添加副 Agent 的「预设」下拉 —— 与主 Agent 共用同一份预设清单
  // （桥接探测到更多预设时一起刷新，避免两处显示的预设不一致）
  function fillToolAgentPresets(presets) {
    const sel = $('toolAgentPreset');
    if (!sel) return;
    const keep = sel.value;
    const list = presets && presets.length ? presets : AGENT_PRESET_FALLBACK;
    sel.innerHTML = '<option value="">跟随桥接配置文件</option>' +
      list.map(p => `<option value="${esc(p.name)}">${esc(p.label || p.name)}${p.model ? '（默认 ' + esc(p.model) + '）' : ''}</option>`).join('');
    if (keep && !Array.from(sel.options).some(o => o.value === keep)) sel.add(new Option(keep, keep));
    sel.value = keep || '';
  }

  // v2.19（T03b）：原「主 Agent」区的 syncAgentBox / 环境变量字段 / agentFormOptions 全删了。
  // 那套字段现在就是工具池里某一条 Agent 的配置（编辑卡与「添加 Agent」共用同一张表单），
  // 保留两份就会出现「设置里填的 A、工具池里填的 B」两个真相。
  // ③ 高级里只剩「桥接地址 / 脚本路径」——它们是一个进程供多个 CLI 用的东西，不属于任何单条 Agent。

  function renderAgentStatus(st) {
    const el = $('agentStatus');
    if (!st || !st.ok) {
      el.innerHTML = `<div class="bad">连接失败：${esc((st && st.error) || '未知错误')}</div>`;
      return;
    }
    const agents = st.agents || {};
    const chips = Object.keys(agents).map(n =>
      `<span class="chip ${agents[n].available ? 'ok' : 'no'}">${esc(n)} ${agents[n].available ? '已安装' : '未安装'}</span>`).join('');
    const envKeys = (st.envKeys || []).join(', ') || '（未设置额外环境变量）';
    const res = st.resolved ? `${st.resolved.repo || '未找到仓库'}（${st.resolved.how || ''}）` : '';
    el.innerHTML =
      `<div class="kv ok">✓ 桥接已连通 · v${esc(st.version || '?')}${st.autoStarted ? '（本次已自动启动）' : ''}</div>` +
      `<div class="kv">生效 agent：<b>${esc(st.agent || '')}</b>` +
        (st.model ? ` · 模型 ${esc(st.model)}` : '') + (st.preset && st.preset !== 'none' ? ` · 预设 ${esc(st.preset)}` : '') + '</div>' +
      `<div class="kv">环境变量：${esc(envKeys)}</div>` +
      `<div class="kv">本轮请求的仓库：${esc(res)}</div>` +
      `<div class="kv">${chips}</div>`;
  }

  $('btnAgentTest').addEventListener('click', async () => {
    $('agentMsg').textContent = '检测中…';
    $('agentStatus').innerHTML = '';
    try {
      const st = await api('/api/agent/status', {
        repo: state.repo || '',
        bridgeUrl: $('setAgentUrl').value.trim() || DEFAULT_BRIDGE,
        // 只探桥接本身（/status 会一并回每个 CLI 装没装）；具体某条 Agent 的可用性
        // 在上面的清单里点那一行的状态芯片测 —— 那里会用该条自己的 CLI / 预设 / 环境变量。
        agentOptions: { agent: 'auto', preset: '', model: '', envText: '' }
      });
      renderAgentStatus(st);
      // 桥接探测到更多预设时同步刷新编辑卡里的预设下拉（两处显示的预设必须一致）
      if (st.presets) fillToolAgentPresets(st.presets);
      $('agentMsg').textContent = st.ok ? '' : '未连通，按提示启动桥接服务';
    } catch (e) {
      $('agentMsg').textContent = e.message;
    }
  });

  let originalMailSettings = null;
  function showMailSettings(view) {
    originalMailSettings = view || null;
    $('ratingMailSettings').classList.toggle('hidden', !view);
    $('smtpEnabled').checked = !!view?.enabled;
    $('smtpSecure').checked = !!view?.secure;
    $('smtpHost').value = view?.host || '';
    $('smtpPort').value = view?.port ?? 587;
    $('smtpUser').value = view?.user || '';
    $('smtpFrom').value = view?.from || '';
    $('smtpPass').value = '';
  }
  function mailSettingsPatch() {
    const old = originalMailSettings;
    if (!old) return null;
    const fields = { enabled: $('smtpEnabled').checked, secure: $('smtpSecure').checked,
      host: $('smtpHost').value.trim(), port: Number($('smtpPort').value),
      from: $('smtpFrom').value.trim(), user: $('smtpUser').value.trim() };
    const patch = Object.fromEntries(Object.entries(fields).filter(([k,v]) => old[k] !== v));
    if ($('smtpPass').value) patch.pass = $('smtpPass').value;
    if (!Object.keys(patch).length) return null;
    if (!fields.enabled && Object.keys(patch).length === 1 && 'enabled' in patch) return patch;
    if (!fields.host || /[\s/@]/.test(fields.host)) throw new Error('请填写有效的 SMTP 主机');
    if (!Number.isInteger(fields.port) || fields.port < 1 || fields.port > 65535) throw new Error('端口须为 1–65535');
    if (!/^(?:[^<>\r\n]+\s*<[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/.test(fields.from)) throw new Error('请填写有效的发件人邮箱');
    if (fields.user && !patch.pass && !old.hasPass) throw new Error('请配置认证密码或 ARGUS_SMTP_PASS');
    if (!fields.user && patch.pass) throw new Error('使用认证密码时请填写账号');
    // YAML 可能省略端口，即使输入框显示了 587，启用时仍需保存实际端口。
    return { port: fields.port, ...patch };
  }

  $('btnSettings').addEventListener('click', async () => {
    // v2.7.0：读取失败必须有反馈（原来是裸 await，抛出去谁也看不见，按钮像是点了没反应），
    // 且按钮要保持可用，让用户能再点一次。
    const btn = $('btnSettings');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '读取中…';
    let s = null;
    try {
      s = await api('/api/settings');
    } catch (e) {
      toast('打开设置失败：' + (e.message || String(e)));
      return;
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
    cacheToolSettings(s);
    showMailSettings(roleAllows('POST /api/settings') ? s.ratingMail : null);
    // ---- ③ 高级：桥接 / 默认超时 / 并发度 ----
    $('setLlmTimeout').value = Math.round((Number(s.llmTimeoutMs) || TIMEOUT_DEFAULT_MS.llmTimeoutMs) / 1000); // v2.9.1：模型超时（秒）
    $('setAgentTimeout').value = Math.round((Number(s.agentTimeoutMs) || TIMEOUT_DEFAULT_MS.agentTimeoutMs) / 1000); // v2.9.1：agent 超时（秒）
    // 空 = 跟随默认回环地址（不再把默认值写进输入框 —— 用户会以为「已经配过了」）
    $('setAgentUrl').value = s.agentBridgeUrl || '';
    $('setAgentScript').value = s.agentScript || '';   // v2.15.27：桥接脚本绝对路径（留空自动探测）
    const conc = s.concurrency || {};
    // v2.26：不再夹到 10/4/10 —— 后续可能分布式部署，单机上限是错的约束。只保下限 1。
    const posInt = (v, dv) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 1 ? n : dv; };
    $('setConcModel').value = posInt(conc.model, 3);
    $('setConcAgent').value = posInt(conc.agent, 2);
    $('setConcScore').value = posInt(conc.score, 4);
    // v2.26（T4）：任务内并行度（同时处理几个文件）。老设置文件没有 intra → 用默认 3/2/4。
    const intra = (conc.intra && typeof conc.intra === 'object') ? conc.intra : {};
    $('setConcIntraModel').value = posInt(intra.model, 3);
    $('setConcIntraAgent').value = posInt(intra.agent, 2);
    $('setConcIntraScore').value = posInt(intra.score, 4);
    // v2.15.47：规格是静态 JSON（不触发桥接），拿到后按当前 agent 渲染专属字段
    loadAgentEnvSpecs().then(() => {
      if (!document.body.contains($('toolAgentEnvFields'))) return;
      refreshToolAgentEnvFields();
    });
    fillToolAgentPresets();
    // v2.20：检测结论**只在本次打开期间有效** —— 关掉设置再打开一律回到「未测」。
    // 可用性是会变的（VPN / 网关 / 本机 CLI），重开还挂着上次的绿勾 = 拿过期结论误导人。
    // 代价只是多点一次「全部检测」，比让人相信一个假的绿勾便宜得多。
    state.probe = {};
    probeFlow.total = 0;
    probeFlow.done = 0;
    probeLastAt = '';
    const formProbeMsg = $('toolProbeMsg');
    if (formProbeMsg) { formProbeMsg.textContent = ''; formProbeMsg.className = 'hint'; }
    if ($('toolProbeDiag')) { $('toolProbeDiag').classList.add('hidden'); $('toolProbeDiag').innerHTML = ''; }
    // ① 工具池：整池视图（含默认那条），每一条都是完整独立配置
    const verifier = (s.verify && s.verify.verifier) || {};
    draftVerifier = verifier.type === 'agent' ? 'agent:' + (verifier.agent || '') : 'model';
    draftDefaultAgentId = s.defaultAgentId || '';
    loadToolDrafts(s.poolModels || [], s.poolAgents || []);
    $('setBenchOn').checked = !!s.benchEnabled; // v2.8.0：评测台开关（仅 owner 可见该行）
    // v2.15.28：后台运行日志（仅 owner）—— 默认关闭；保留天数默认 1 天
    $('setLogOn').checked = !!s.logEnabled;
    $('setLogDays').value = Math.min(30, Math.max(1, Math.round(Number(s.logRetentionDays) || 1)));
    state.agentEnabled = !!s.agentEnabled;
    state.benchEnabled = !!s.benchEnabled;
    syncBenchEntry();
    $('agentStatus').innerHTML = '';
    $('agentMsg').textContent = '';
    $('setMsg').textContent = '';
    // ② 评审组合：与工具池同构的一行一条（异步拉列表，先开窗别让用户等）
    renderSetPresetList();
    if (!state.presetsLoaded) loadPresets().then(() => renderSetPresetList());
    const profilesPanel = $('ratingProfilesPanel');
    profilesPanel.open = false;
    profilesPanel.classList.toggle('hidden', !roleAllows('POST /api/rating/profiles/draft'));
    $('ratingProfilesManager').replaceChildren();
    openModal($('settingsMask'));
  });
  $('btnSettingsCancel').addEventListener('click', () => closeModal($('settingsMask')));
  // 「同时跑几个」恢复默认（3 / 2 / 4）—— 与后端 DEFAULT_CONCURRENCY 同值，这里只改输入框，
  // 仍要点「保存」才落盘（避免「点一下就已经改了」的错觉）。
  $('btnConcReset').addEventListener('click', () => {
    $('setConcModel').value = 3;
    $('setConcAgent').value = 2;
    $('setConcScore').value = 4;
    // v2.26（T4）：任务内并行度一起恢复默认（否则「恢复默认」只恢复了一半，用户会以为没生效）
    $('setConcIntraModel').value = 3;
    $('setConcIntraAgent').value = 2;
    $('setConcIntraScore').value = 4;
    // 已经是默认值时三个框看不出任何变化 —— 必须给一句反馈，否则用户以为按钮坏了
    toast('已恢复默认（同时 3 / 2 / 4；任务内也是 3 / 2 / 4），点「保存」后生效');
  });

  // ---------- ② 评审组合列表（与工具池同构：类型 | 名称 | 摘要 | 状态 | 编辑/删除） ----------
  let setPresetDelArmed = '';
  function renderSetPresetList() {
    const box = $('setPresetList');
    if (!box) return;
    const list = state.presets || [];
    const cnt = $('setPresetCount');
    if (cnt) cnt.textContent = list.length ? `${list.length} 个组合` : '还没有';
    if (!list.length) {
      box.innerHTML = '<p class="hint pool-empty">还没有评审组合。配好工具后点右上「管理评审组合」新建一个 —— 生成说明与运行检查都只选组合。</p>';
      return;
    }
    box.innerHTML = list.map((p) => {
      const issues = presetIssues(p);
      const isTeam = p.scope === 'team';
      const armed = setPresetDelArmed === p.id;
      const acts = p.canEdit
        ? '<span class="tool-acts">' +
            `<button class="mini" type="button" data-setpreset-edit="${esc(p.id)}" title="打开组合编辑页">编辑</button>` +
            (armed
              ? `<button class="mini danger" type="button" data-setpreset-del="${esc(p.id)}">确认删除</button>` +
                '<button class="mini" type="button" data-setpreset-undel="1">取消</button>'
              : `<button class="mini danger" type="button" data-setpreset-del="${esc(p.id)}" title="删除这个组合">删除</button>`) +
          '</span>'
        : '<span class="tool-acts"><span class="tool-en" title="团队组合仅管理员可修改">只读</span></span>';
      // 状态列：组合没有「连接」可测，健康度就是「引用的工具还在不在」（服务端 preset.issues 已算好）
      const st = issues.length
        ? `<span class="tool-en bad" title="缺失：${esc(issues.map(i => presetToolLabel(i.id)).join('、'))}">缺失 ${issues.length} 个</span>`
        : '<span class="tool-en ok">可用</span>';
      return '<div class="rm-item tool-row' + (issues.length ? ' bad' : '') + '" data-setpreset-row="' + esc(p.id) + '">' +
        '<span class="tool-kind preset">组合</span>' +
        '<span class="tool-name"><b>' + esc(p.name) + '</b>' +
          (isTeam ? '<span class="tool-main" title="团队组合：全员可用，仅管理员可修改">团队</span>' : '') + '</span>' +
        '<span class="hint tool-sub">' + esc(presetSumText(p)) + '</span>' +
        st + acts +
        '</div>';
    }).join('');
  }
  $('setPresetList').addEventListener('click', async (e) => {
    const edit = e.target.closest('[data-setpreset-edit]');
    if (edit) { openPresetManager({ view: 'edit', focusId: edit.dataset.setpresetEdit }); return; }
    if (e.target.closest('[data-setpreset-undel]')) { setPresetDelArmed = ''; renderSetPresetList(); return; }
    const del = e.target.closest('[data-setpreset-del]');
    if (!del) return;
    const id = del.dataset.setpresetDel;
    if (setPresetDelArmed === id) {
      setPresetDelArmed = '';
      await deletePreset(id);          // 删除后组合列表会重拉（loadPresets(true) 里已经 refreshPresetPickers）
      renderSetPresetList();
      return;
    }
    // 第一次点击 = 进入二次确认态（不弹第三层弹窗，与工具池的删除按钮同一手感）
    setPresetDelArmed = id;
    renderSetPresetList();
  });

  $('btnSettingsSave').addEventListener('click', async () => {
    if (toolEdit?.defaultClient) {
      $('btnToolAdd').click();
      if (toolEdit) return; // 编辑卡已显示校验错误，本次不提交草稿
    }
    // v2.15.40：保存前先在本地查一遍重复（后端仍会 400 兜底，它的 error 下面原样显示）。
    // 前端查重为了「当场告诉你是哪两行」，不用等服务端往返；指纹算法与后端一致（含密钥摘要）。
    toolDupKeys = new Set();
    const dup = findToolDuplicates();
    if (dup.groups.length) {
      toolDupKeys = dup.keys;
      renderToolsList();
      $('toolsDupMsg').textContent = dupMessageText(dup.groups);
      const firstDup = $('toolsList').querySelector('.tool-row.dup');
      if (firstDup) { try { firstDup.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ } }
      $('setMsg').textContent = '';
      return;
    }
    $('toolsDupMsg').textContent = '';
    // v2.19（T03b）：这里**不再提交**顶层 provider / apiKey / model / baseUrl / agent* ——
    // 它们的权威落点已经是池里那一条（服务端 applyDerivedSettings 会反向镜像到顶层）。
    // 仍然提交 llmTimeoutMs / agentTimeoutMs 和默认 Agent 指针，
    // 服务端会把它们翻译到 main-model / main-agent 那一条上。⚠ 只在池里确实有那条时才提交 ——
    // 否则服务端会顺手种出一条空配置的 main-model / main-agent。
    const hasMainModel = reviewModelsDraft.some(m => m && String(m.id || '') === 'main-model');
    const hasMainAgent = reviewAgentsDraft.some(a => a && String(a.id || '') === 'main-agent');
    const body = {
      reviewModels: collectReviewModels(),
      reviewAgents: collectReviewAgents(),
      verify: { verifier: draftVerifier === 'model' ? { type: 'model', agent: '' }
        : { type: 'agent', agent: draftVerifier.slice(6) } },
      concurrency: (() => {
        // v2.26：去掉了 10/4/10 的硬夹取（分布式部署时单机上限是错的约束），只保下限 1
        const pos = (id, dv) => { const n = Math.round(Number($(id).value)); return Number.isFinite(n) && n >= 1 ? n : dv; };
        return {
          model: pos('setConcModel', 3), agent: pos('setConcAgent', 2), score: pos('setConcScore', 4),
          // v2.26（T4）：任务内并行度（同时处理几个文件）。实际生效 = min(这里, 上面)。
          intra: { model: pos('setConcIntraModel', 3), agent: pos('setConcIntraAgent', 2), score: pos('setConcIntraScore', 4) }
        };
      })(),
      benchEnabled: $('setBenchOn').checked, // v2.8.0：评测台开关
      // v2.15.28：后台运行日志开关与保留天数（后端另有 owner 专属 /api/logs/config 兜底校验）
      logEnabled: $('setLogOn').checked,
      logRetentionDays: Math.min(30, Math.max(1, Math.round(Number($('setLogDays').value) || 1))),
      // 桥接脚本路径不是「某条 Agent 的属性」，直接存到 settings 顶层（后端不拦也不翻译）
      agentScript: $('setAgentScript').value.trim()
    };
    if (hasMainModel) {
      body.defaultModelId = 'main-model';
      body.llmTimeoutMs = Math.min(600, Math.max(5, Number($('setLlmTimeout').value) || Math.round(TIMEOUT_DEFAULT_MS.llmTimeoutMs / 1000))) * 1000;
    }
    if (hasMainAgent) {
      // ⚠ 桥接地址 / 默认开启 / 默认超时都是 LEGACY_AGENT_FIELDS：服务端会把它们翻译到
      // main-agent 那一条上。池里**没有** main-agent 时绝不能提交 —— 否则会顺手种出一条
      // 空配置的「本地 Agent」（用户在工具池里会莫名其妙多一行）。
      body.agentBridgeUrl = $('setAgentUrl').value.trim() || 'http://127.0.0.1:8790';
      body.defaultAgentId = draftDefaultAgentId;
      body.agentTimeoutMs = Math.min(3600, Math.max(30, Number($('setAgentTimeout').value) || Math.round(TIMEOUT_DEFAULT_MS.agentTimeoutMs / 1000))) * 1000;
    }
    try {
      const mail = mailSettingsPatch();
      if (mail) body.ratingMail = mail;
      await api('/api/settings', body);
      if (settingsCache) {
        settingsCache.llmTimeoutMs = body.llmTimeoutMs || settingsCache.llmTimeoutMs;
        settingsCache.agentTimeoutMs = body.agentTimeoutMs || settingsCache.agentTimeoutMs;
        if (body.agentBridgeUrl) settingsCache.agentBridgeUrl = body.agentBridgeUrl;
        settingsCache.concurrency = Object.assign({}, body.concurrency);
        settingsCache.benchEnabled = body.benchEnabled;
        settingsCache.logEnabled = body.logEnabled;
        settingsCache.logRetentionDays = body.logRetentionDays;
      }
      state.benchEnabled = $('setBenchOn').checked;
      // v2.18：工具清单变了（增删 / 换 key）→ 组合里的引用可能失效；重拉一次，让「组合失效」立刻可见
      loadPresets(true).then(() => { refreshPresetPickers(); renderSetPresetList(); });
      syncBenchEntry();
      resyncSkipView();                 // v2.14.3：排除清单变了，左右两侧立刻同步
      closeModal($('settingsMask'));
      // 术语统一后不再有「解读交给本地 agent」这种全局说法：谁来评审由组合决定
      toast('设置已保存');
      fdLoadCapability(true);
      refreshAgentBadge();
      refreshModelCount();
      refreshEstimate();
    } catch (e) {
      $('setMsg').textContent = e.message;
      // v2.15.40：服务端 400「工具重复」时它已经点名了是哪两条 —— 按名字把行也标红，
      // 否则用户只看到一句提示，还得自己在长清单里找。
      const names = (e && e.data && e.data.conflicts && e.data.conflicts[0] && e.data.conflicts[0].tools) || [];
      const rows = toolFingerprintRows();
      const keys = rows.filter(r => names.some(n => n === toolDupLabel(r) || n === r.name || n === r.id)).map(r => r.key);
      if (names.length && keys.length) {
        $('toolsDupMsg').textContent = e.message;
        renderToolsList(keys);
      }
    }
  });

  // v2.6.18：模型连通性测试 —— 用当前表单值（未保存）实测一次；
  // 失败给完整诊断包（请求 URL/脱敏头/请求体 + 响应状态/正文片段），可一键复制反馈
  function llmTestDiagText(r) {
    const lines = [];
    lines.push('[模型连通性测试] ' + (r.ok ? '成功' : '失败'));
    lines.push('阶段: ' + (r.stage || '-'));
    if (r.error) lines.push('错误: ' + r.error);
    if (r.ms != null) lines.push('耗时: ' + r.ms + 'ms');
    if (r.request) {
      lines.push('', '== 请求 ==', r.request.method + ' ' + r.request.url);
      Object.entries(r.request.headers || {}).forEach(([k, v]) => lines.push(k + ': ' + v));
      lines.push('', JSON.stringify(r.request.body, null, 2));
    }
    if (r.response) {
      lines.push('', '== 响应 ==',
        'HTTP ' + r.response.status + ' ' + r.response.statusText + '（' + (r.response.contentType || '未知类型') + '）',
        r.response.bodySnippet || '（空）');
    }
    return lines.join('\n');
  }
  function renderLlmTestDiag(r) {
    let html = '<div class="diag-body">';
    if (r.request) {
      html += '<div class="diag-sec"><b>请求</b><pre>' + esc(r.request.method + ' ' + r.request.url + '\n' +
        Object.entries(r.request.headers || {}).map(([k, v]) => k + ': ' + v).join('\n') + '\n\n' +
        JSON.stringify(r.request.body, null, 2)) + '</pre></div>';
    }
    if (r.response) {
      html += '<div class="diag-sec"><b>响应</b><pre>' + esc('HTTP ' + r.response.status + ' ' + r.response.statusText +
        '（' + (r.response.contentType || '未知类型') + '）\n' + (r.response.bodySnippet || '（空）')) + '</pre></div>';
    }
    html += '<div class="diag-actions"><button id="btnCopyDiag" type="button" class="ghost">复制诊断信息</button>' +
      '<span class="hint">复制后直接粘贴给我即可，API Key 已脱敏</span></div></div>';
    return html;
  }
  // v2.19（T03b）：原「测试模型」按钮随「模型」区一起删除 —— 检测入口统一到工具池每行的
  // 状态芯片（点它 = 单独检测）与「⚡ 全部检测」。同一件事不摆两个按钮。
  // 诊断包的渲染（renderLlmTestDiag / llmTestDiagText）继续被「检测连接」复用。

  // ---------- v2.15.40：工具（模型 / Agent）集中清单 ----------
  // 一份清单同时供三处使用：设置弹窗（增删改）、生成确认窗（勾「生成器」）、检查确认窗（勾「评审器」）。
  // 工具 id 由后端分配（主模型 main-model、主 Agent main-agent、副本 m_xxxxxxxx / a_xxxxxxxx），
  // 前端不自造 id；只有后端还没回传 id 的老数据才用 m_local_i 这类临时 key（联调后自然消失）。
  // 超时区间与默认值（毫秒）。文档 AUTH-04 写的就是这里的上下限，改一处必须同步改文档。
  const TIMEOUT_DEFAULT_MS = {
    llmTimeoutMs: Math.min(600, Math.max(5, 120)) * 1000,
    agentTimeoutMs: Math.min(3600, Math.max(30, 240)) * 1000
  };

  // ---------- v2.34.1：长任务的客户端超时（与「设置」对齐，不在前端另写死数字）----------
  // 背景（用户报障）：「设置里明明是 600 / 3600 秒，复核却还是 120 秒就超时」。
  // 根因是后端同步等 agent 取证时前端固定 120s 先掐断 —— 后端读设置这件事本身是对的。
  //
  // 口径（与后端**同一套**来源，前端只做换算，不引入新的默认值）：
  //   · 「Agent 执行超时」= settings.agentTimeoutMs（后端 loadSettings 由池里 main-agent
  //     那条的 timeoutMs 派生，见 engine/llm.js 的 applyDerivedSettings；真正起作用的读点是
  //     engine/agent.js 的 resolveAgentTimeoutMs = cfg.options.timeoutMs）。
  //     aiAnswer() 走的是 agentConfig()（主 Agent），复核 / 解读 / 追问 / 重写全都落在这条上。
  //   · 「模型请求超时」= settings.llmTimeoutMs（engine/llm.js 的 resolveTimeoutMs）。
  // 为什么取「两者之和」而不是只取 agent：一次同步请求可能先走 agent（最长 agentTimeoutMs），
  // agent 失败后 aiAnswer 内部会**退回模型直连**（最长 llmTimeoutMs），两段是串行的。
  // 只按 agent 算，配了「agent 60s + 模型 600s」的用户会继续看到假超时。
  //
  // 为什么还要 units：复核接口对多条发现是**逐条串行**的（每条第 1 段 + 第 2 段都要等满），
  // 所以上限随条数线性放大；上限 20 与后端 findings/verify 的 maxPerRun clamp 同值。
  const LONG_TASK_MARGIN_MS = 30000;    // 余量：网络往返 + 产物序列化落盘（不是另一种超时语义）
  const LONG_TASK_UNITS_MAX = 20;       // 与后端 findings/verify 的 maxPerRun 上限一致

  // 读设置里的一个超时值（毫秒）。取不到（settingsCache 还没加载 / 用户没填 / 填了非法值）
  // 就用 TIMEOUT_DEFAULT_MS 里那份**与后端默认值同源**的常量，不另造数字。
  function settingTimeoutMs(key) {
    const n = Number(settingsCache && settingsCache[key]);
    if (Number.isFinite(n) && n > 0) return n;
    const d = Number(TIMEOUT_DEFAULT_MS[key]);
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  // 一次「同步等模型 / agent 出结果」的请求该给多久。units = 这次请求要串行处理几项（默认 1）。
  function longTaskTimeoutMs(units) {
    const n = Math.max(1, Math.min(LONG_TASK_UNITS_MAX, Math.round(Number(units) || 1)));
    const perUnit = settingTimeoutMs('agentTimeoutMs') + settingTimeoutMs('llmTimeoutMs');
    return perUnit * n + LONG_TASK_MARGIN_MS;
  }

  const PROVIDER_BASE = { glm: 'https://open.bigmodel.cn/api/paas/v4', deepseek: 'https://api.deepseek.com', custom: '' };
  const PROVIDER_MODEL = { glm: 'glm-4.6', deepseek: 'deepseek-chat', custom: '' };
  const DEFAULT_BRIDGE = 'http://127.0.0.1:8790';
  // 全局桥接地址（③ 高级里那个输入框；没填就用默认回环地址）。
  // 条目的 bridgeUrl 为空 = 跟随它 —— 与 engine/agent.js 的回退口径一致。
  function globalBridgeUrl() {
    const el = $('setAgentUrl');
    const v = el ? String(el.value || '').trim() : '';
    if (v) return v;
    return String((settingsCache && settingsCache.agentBridgeUrl) || '').trim() || DEFAULT_BRIDGE;
  }
  // 一次最多勾几个：生成器（成本敏感性高，压到 3）/ 评审器（再多就慢到没意义）
  // v2.19（T05）：取消「说明 3 / 检查 6」的能力限制，只留一道**防呆**上限 20
  // （与后端 engine/tools.js 的 SAFETY_MAX_TOOLS 同值）。
  // 说明侧不再截断 —— 勾了几个就真跑几个，所以「前 3 / 仅检查 / 顺位」这套概念全部删除。
  const TOOL_PICK_MAX = { explain: 20, check: 20 };
  // 超过这个数开始「软提示」（琥珀色 + 调用量/时长预演 + 就地确认）。后端不认识 4：
  // 4 只在前端提示，后端只认 20（MCP/外部触发不该被 UI 的提示挡住）。
  const BULK_SOFT = 4;
  const TOOL_KIND_LABEL = { model: '模型', agent: 'Agent' };

  // SHA-1（十六进制）。唯一用途：把密钥摘要成 8 位参与「重复工具」指纹比较。
  // 不能用「简单 hash」顶替 —— 指纹必须与后端一致，否则「同模型换 key 重试」会被误判成重复而拦下。
  function sha1Hex(input) {
    const text = String(input == null ? '' : input);
    const bytes = [];
    if (typeof TextEncoder === 'function') {
      const enc = new TextEncoder().encode(text);
      for (let i = 0; i < enc.length; i++) bytes.push(enc[i]);
    } else {
      const raw = unescape(encodeURIComponent(text));
      for (let i = 0; i < raw.length; i++) bytes.push(raw.charCodeAt(i) & 0xff);
    }
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const hi = Math.floor(bitLen / 4294967296);
    const lo = bitLen >>> 0;
    [hi, lo].forEach(v => bytes.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255));
    let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
    const w = new Array(80);
    for (let off = 0; off < bytes.length; off += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) |
          (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
      }
      for (let i = 16; i < 80; i++) {
        const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
        w[i] = (x << 1) | (x >>> 31);
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | ((~b) & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        const t = ((((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0);
        e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }
    const hex = v => (v >>> 0).toString(16).padStart(8, '0');
    return (hex(h0) + hex(h1) + hex(h2) + hex(h3) + hex(h4)).slice(0, 40);
  }
  // Base URL 归一：与 engine/tools.js 的 normalizeBaseUrl 一字不差地同口径 ——
  // 协议 / 主机小写、去默认端口、去尾斜杠（pathname 保留大小写，服务端就是这样比的）。
  // 前端比后端**宽松或严格**都会出问题：宽松了要等服务端 400，严格了会把合法配置拦下来。
  function normBaseUrl(u) {
    const raw = String(u == null ? '' : u).trim();
    if (!raw) return '';
    let parsed = null;
    try { parsed = new URL(raw); } catch (e) { parsed = null; }
    if (!parsed) return raw.replace(/\/+$/, '').toLowerCase();
    const proto = String(parsed.protocol || '').toLowerCase();
    let host = String(parsed.hostname || '').toLowerCase();
    const port = String(parsed.port || '');
    const defaultPort = ((proto === 'http:' && port === '80') || (proto === 'https:' && port === '443')) ? '' : port;
    if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';   // IPv6 已自带方括号
    const pathname = String(parsed.pathname || '').replace(/\/+$/, '');
    return proto + '//' + host + (defaultPort ? ':' + defaultPort : '') + pathname;
  }
  function keyDigest(k) { return sha1Hex(String(k || '').trim()).slice(0, 8); }
  // model 指纹：model|provider|normalizeBaseUrl(baseUrl 或预设默认)|model|sha1(apiKey).slice(0,8)
  function modelFingerprint(m) {
    const provider = String((m && m.provider) || 'custom');
    const base = normBaseUrl((m && m.baseUrl) || PROVIDER_BASE[provider] || '');
    const model = String((m && m.model) || PROVIDER_MODEL[provider] || '');
    return ['model', provider, base, model, keyDigest(m && m.apiKey)].join('|');
  }
  // agent 指纹：agent|bridgeUrl|agent|preset|model|sha1(env||token).slice(0,8)
  // 密钥摘要优先取 env（很多人把 API Key 配在环境变量里），没有 env 才取桥接 token。
  function agentFingerprint(a) {
    const bridge = normBaseUrl((a && a.bridgeUrl) || DEFAULT_BRIDGE);
    const secret = String((a && a.env) || '').trim() || String((a && a.token) || '');
    return ['agent', bridge, String((a && a.agent) || 'auto'), String((a && a.preset) || ''),
      String((a && a.model) || ''), keyDigest(secret)].join('|');
  }
  // 密钥只显示前 6 位（后端回传的本来就是掩码，已是掩码就原样显示）
  function maskKeyText(k) {
    const v = String(k || '').trim();
    if (!v) return '未填 Key';
    if (/\*{3,}/.test(v)) return v;
    return v.slice(0, 6) + '***';
  }

  // v2.19（T03b）：池里一条的归一信息。**没有主副之分** —— 默认那条只是带 main 标记
  // （后端 GET /api/settings 的 poolModels / poolAgents 里 id === 'main-model' / 'main-agent' 时 main=true）。
  //
  // 为什么统一一个形状：行渲染、检测、查重、组合勾选四处都要读同一条配置。以前分成
  // 「主模型单独从顶层字段拼 / 副模型从数组拼」两套，改一处忘另一处就会「界面显示 A、后端跑 B」。
  function poolModelInfo(m, i) {
    const it = m || {};
    const id = String(it.id || ('m_local_' + i));
    return {
      id, kind: 'model', main: !!it.main || id === 'main-model',
      probeKey: String(it.__probeKey || id),
      enabled: it.enabled !== false,
      name: it.name || it.model || '模型',
      provider: it.provider || 'custom', model: it.model || '',
      baseUrl: it.baseUrl || '', apiKey: it.apiKey || '',
      timeoutMs: Number(it.timeoutMs) || 0,
      env: '', token: ''
    };
  }
  function poolAgentInfo(a, i, defaultId = draftDefaultAgentId) {
    const it = a || {};
    const id = String(it.id || ('a_local_' + i));
    return {
      id, kind: 'agent', main: !!it.main || id === 'main-agent',
      probeKey: String(it.__probeKey || id),
      enabled: it.enabled !== false && (id !== 'main-agent' || defaultId === id),
      name: it.name || it.agent || 'Agent',
      // 空 bridgeUrl = 跟随「③ 高级」里的全局桥接（数据上仍支持每条自己的地址）
      bridgeUrl: it.bridgeUrl || '',
      agent: it.agent || 'auto',
      preset: it.preset || '', model: it.model || '',
      timeoutMs: Number(it.timeoutMs) || 0,
      env: it.env || '', token: it.token || ''
    };
  }
  // 一行灰色副标题（形态照样张 §2）：模型到「Key 状态 + 超时」，Agent 到「桥接 + 环境变量数 + 超时」
  function toolSubLine(t) {
    // 副标题要「一行读完」：列宽固定，写成长句会被截断，反而看不到最关键的 Key 状态 / 超时。
    const to = t.timeoutMs > 0 ? Math.round(t.timeoutMs / 1000) + 's' : '超时默认';
    if (t.kind === 'model') {
      return [t.provider || 'custom', t.model || (PROVIDER_MODEL[t.provider] || '默认模型'),
        'Key ' + maskKeyText(t.apiKey), to].join(' · ');
    }
    const envN = Object.keys(envTextToMap(t.env || '')).length;
    // 空 bridgeUrl = 跟随「高级」里的全局桥接（一个进程供多个 CLI 用，99% 的用户只有一处）
    const bridge = t.bridgeUrl ? t.bridgeUrl.replace(/^https?:\/\//, '') : '桥接全局';
    return [t.agent || 'auto', bridge, envN ? ('环境变量 ' + envN) : '无额外变量', to].join(' · ');
  }
  function toolFingerprint(t) { return t.kind === 'model' ? modelFingerprint(t) : agentFingerprint(t); }

  // 「这一项后端真的能跑吗」—— 与 engine 的 modelToolEntries / agentToolEntries 同口径：
  //   模型：启用了 + 有 baseUrl（含服务商预设）+ 有 apiKey（掩码也算有，真值在服务端）；
  //   Agent：只看「启用了没有」（桥接连不通用运行时才知道）。
  function toolUsable(t) {
    if (!t) return false;
    if (!t.enabled) return false;
    if (t.kind === 'model') {
      const base = normBaseUrl(t.baseUrl || PROVIDER_BASE[t.provider] || '');
      return !!base && !!String(t.apiKey || '').trim();
    }
    return true;
  }
  // 已保存设置里的工具清单（勾选窗 / 组合编辑用）—— 直接用整池视图，天然含默认那条。
  // 兼容：老后端没有 poolModels / poolAgents 时退回 reviewModels / reviewAgents（不含默认项，
  // 那就补一份从顶层字段拼出来的默认项，避免「升级到一半时工具清单为空」）。
  function toolCatalog() {
    const s = settingsCache || {};
    const hasPool = Array.isArray(s.poolModels) || Array.isArray(s.poolAgents);
    let models = [];
    let agents = [];
    if (hasPool) {
      models = (s.poolModels || []).map((m, i) => poolModelInfo(m, i));
      agents = (s.poolAgents || []).map((a, i) => poolAgentInfo(a, i, s.defaultAgentId));
    } else {
      // silent-ok: 老响应体的降级路径；只要 GET 成功就一定会带 poolModels / poolAgents
      models = [{ id: 'main-model', main: true, enabled: true, name: s.model || '模型', provider: s.provider || 'custom', model: s.model || '', baseUrl: s.baseUrl || '', apiKey: s.apiKey || '', timeoutMs: Number(s.llmTimeoutMs) || 0 }]
        .map((m, i) => poolModelInfo(m, i))
        .concat((s.reviewModels || []).map((m, i) => poolModelInfo(m, i)));
      agents = [{ id: 'main-agent', main: true, enabled: !!s.agentEnabled, name: s.agentName || 'Agent', bridgeUrl: s.agentBridgeUrl || '', agent: s.agentName || 'auto', preset: s.agentPreset || '', model: s.agentModel || '', env: s.agentEnv || '', token: s.agentToken || '', timeoutMs: Number(s.agentTimeoutMs) || 0 }]
        .map((a, i) => poolAgentInfo(a, i, s.agentEnabled ? 'main-agent' : ''));
    }
    // 后端 modelToolEntries() 把「默认模型」在候选清单里恒定叫 main-model（组合按这个 id 引用）。
    // 池里还没有那条单例时（全新安装：用户加的第一个模型是 m_xxx），默认就是池里第一条启用项 ——
    // 它对外同样只能用 main-model 被引用。这里按同一口径补一个对外 id，否则新用户建的组合
    // 一保存就被服务端判 PRESET_STALE（「引用的工具已失效」），而界面上明明看得到这个模型。
    if (!models.some(t => t.id === 'main-model')) {
      const def = models.find(t => t.enabled);
      if (def) { def.poolId = def.id; def.id = 'main-model'; def.main = true; }
    }
    const list = models.concat(agents);
    list.forEach((t) => { t.usable = toolUsable(t); });
    return list;
  }
  // 渲染/删除判定用的「默认那一项」：后端口径 —— 池里有 main-model 就是它，
  // 没有则是第一条启用的模型（与 toolCatalog 的 alias 同一口径）。
  function isDefaultDraft(kind, idx) {
    const list = kind === 'agent' ? reviewAgentsDraft : reviewModelsDraft;
    const it = list[idx] || {};
    const mainId = kind === 'agent' ? 'main-agent' : 'main-model';
    if (String(it.id || '') === mainId) return true;
    if (kind === 'model' && !list.some(x => String((x || {}).id || '') === 'main-model')) {
      return idx === list.findIndex(x => x && x.enabled !== false);
    }
    return false;
  }
  // 能勾的清单：启用了 + 真的能用（与后端候选集同源，避免「勾了必 400」）
  function usableTools() { return toolCatalog().filter(t => t.usable); }
  function toolById(id) {
    const hit = toolCatalog().find(t => t.id === id);
    if (hit) return hit;
    // 默认项在池里但 id 被服务端重算过（历史设置文件）：按 main 兜底，别让老组合显示成「工具已删」
    if (id === 'main-model') return toolCatalog().find(t => t.kind === 'model' && t.main) || null;
    if (id === 'main-agent') return toolCatalog().find(t => t.kind === 'agent' && t.main) || null;
    return null;
  }

  // ---------- 设置弹窗里的清单（增删改 + 保存前查重） ----------
  let reviewModelsDraft = [];
  let reviewAgentsDraft = [];
  let draftDefaultAgentId = '';
  let draftVerifier = 'model';
  $('setVerifier').addEventListener('change', e => { draftVerifier = e.target.value; });

  function renderVerifierOptions() {
    const select = $('setVerifier');
    const options = [new Option('模型直连', 'model'), new Option('第一条可用 Agent', 'agent:')];
    for (const a of reviewAgentsDraft) {
      if (!a.id || a.enabled === false || (a.id === 'main-agent' && draftDefaultAgentId !== a.id)) continue;
      options.push(new Option(a.name || a.agent || a.id, 'agent:' + a.id));
    }
    if (!options.some(o => o.value === draftVerifier)) {
      options.push(new Option('已失效 · ' + draftVerifier.slice(6), draftVerifier));
    }
    select.replaceChildren(...options);
    select.value = draftVerifier;
  }

  let toolFormKind = 'model';        // 编辑卡当前展示哪一类字段（模型 / Agent）
  let toolEdit = null;               // { kind, idx } —— idx 为 null 表示「添加」，否则是草稿下标
  let toolDupKeys = new Set();

  // 参与查重的条目：只算「启用了」的（把重复项关掉再保存是合理的绕法，不该拦住用户；
  // 后端仍会 400 兜底）。v2.19：默认项就在草稿里，不再单独拼一份 —— 否则「停用默认模型」
  // 之后还会被拿去查重，用户明明关了却仍然存不下去。
  function toolFingerprintRows() {
    const rows = [];
    reviewModelsDraft.forEach((m, i) => {
      const t = poolModelInfo(m, i);
      if (t.enabled) rows.push(Object.assign({ key: 'model:' + i }, t));
    });
    reviewAgentsDraft.forEach((a, i) => {
      const t = poolAgentInfo(a, i);
      if (t.enabled) rows.push(Object.assign({ key: 'agent:' + i }, t));
    });
    return rows;
  }
  function findToolDuplicates() {
    const buckets = new Map();
    for (const t of toolFingerprintRows()) {
      const groupKey = t.kind + '\u0000' + toolFingerprint(t);
      if (!buckets.has(groupKey)) buckets.set(groupKey, []);
      buckets.get(groupKey).push(t);
    }
    const groups = [...buckets.values()].filter(g => g.length > 1);
    const keys = new Set();
    groups.forEach(g => g.forEach(t => keys.add(t.key)));
    return { groups, keys };
  }
  // 指认重复项时的叫法，与 engine/tools.js 的 label 同口径（主模型 / 主 agent 要能一眼认出来）
  function toolDupLabel(t) {
    if (t.main) return t.kind === 'model' ? ('默认模型（' + (t.name || t.model || '') + '）') : '默认 Agent';
    return t.name || t.id;
  }
  function dupMessageText(groups) {
    const g = groups[0];
    const what = g[0].kind === 'model' ? 'provider/模型/密钥' : 'bridgeUrl/agent/预设/模型/密钥';
    const more = groups.length > 1 ? `（共 ${groups.length} 组重复）` : '';
    return `工具重复：${toolDupLabel(g[0])} 与 ${toolDupLabel(g[1])} 的 ${what} 完全一致，请删掉一条或换一个密钥${more}`;
  }
  // ================= v2.20：工具池检测（probe / 一键全部检测） =================
  // 用户要求：① 一键检测所有模型 / agent，一眼看出哪些不可用；② 添加时也能当场检测。
  //
  // 这**不是**从零做检测：单行检测早就有了，后端也一直接受「还没保存的条目」——
  //   · POST /api/llm/test    显式传 provider/baseUrl/model/apiKey 就能测任意条目（只有缺字段才回落已保存值）
  //   · POST /api/agent/status 本来就是「按传入的 agentOptions 探一次」
  // 所以这一轮只做三件事：① 结果从「瞬时文字」变成**常驻状态**；② 加并发限流；③ 检测入口进添加表单。
  //
  // 状态只放内存（state.probe），**不落盘**：可用性随 VPN / 网关 / 本机 CLI 变化，
  // 过期的绿色勾比没有勾更危险。顶部显示「刚检测于 10:42」，新旧由用户自己判断。

  // 「全部检测」一轮的进度（单行检测不计入）
  const probeFlow = { total: 0, done: 0 };
  let probeLastAt = '';          // 最近一次检测完成时间（ISO）
  let probeLocalSeq = 0;         // 未保存草案的稳定检测 key 序号

  // 并发限流（口径拍死，别自由发挥）：
  //   模型 3 路 —— /api/llm/test 是 20 秒硬超时的 HTTP，3 路够快，也不会把网关打爆；
  //   Agent 2 路 —— 桥接是**单进程**，engine/agent.js 的 ensureBridge 有 bridgeStarting 单飞锁
  //                （压太狠只会互相排队等锁），2 路足够；
  //   同时在跑 ≤ 4 —— 两档叠加后的总闸，避免「3 模型 + 2 Agent」一起把机器与网关打满。
  // 注：T06 的全局闸门（gate.llm / gate.agent）在后端，这一层是**前端**限流：
  //     作用是少发无谓的排队请求，两层不冲突。
  const PROBE_CAP = { model: 3, agent: 2, total: 4 };
  // 添加表单的检测结果挂在两个固定 key 上（不是工具 id），添加成功后挪到新行
  const PROBE_FORM_KEY = { model: '@form-model', agent: '@form-agent' };

  // 极简双配额限流器：按 kind 各自限路数 + 一个总闸。排队顺序 = 提交顺序（先到先跑）。
  function createProbeLimiter() {
    const queue = [];
    const live = { model: 0, agent: 0, total: 0 };
    function pump() {
      for (let i = 0; i < queue.length;) {
        const job = queue[i];
        const cap = PROBE_CAP[job.kind] || PROBE_CAP.model;
        if (live[job.kind] >= cap || live.total >= PROBE_CAP.total) { i += 1; continue; }
        queue.splice(i, 1);
        live[job.kind] += 1;
        live.total += 1;
        // 三个 then 各管一段：执行 → 交付结果 → 释放配额并拉起下一路。
        // 释放配额放在最后一段，保证 job.resolve 里抛错也不会把配额漏掉（漏一次就永远少一路）。
        Promise.resolve().then(job.run).then(job.resolve, job.reject)
          .then(() => { live[job.kind] -= 1; live.total -= 1; pump(); });
      }
    }
    return function submit(kind, run) {
      return new Promise((resolve, reject) => { queue.push({ kind, run, resolve, reject }); pump(); });
    };
  }
  const probeSubmit = createProbeLimiter();

  // 检测状态的稳定 key（见 poolModelInfo / poolAgentInfo 的 probeKey）
  function probeKeyOf(t) {
    if (!t) return '';
    return String(t.probeKey || t.id || '');
  }
  function probeOf(key) {
    const rec = state.probe[String(key || '')];
    return rec || { status: 'idle' };
  }
  function probeNowIso() { return new Date().toISOString(); }
  // ISO → 「10:42」（时分；本机时区，用户看的就是自己表上的时间）
  function probeStamp(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (!d || isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  // 后端 /api/llm/test 的 stage 有五种：config / network / http / parse / shape（回的不是可用响应）。
  // 任务口径是四阶段，shape 归到 parse（原始 stage 仍留在 error/title 里，不丢信息）。
  function normProbeStage(stage) {
    const s = String(stage || '').toLowerCase();
    if (s === 'config') return 'config';
    if (s === 'network') return 'network';
    if (s === 'http') return 'http';
    if (s === 'parse' || s === 'shape') return 'parse';
    return 'network';        // 没有 stage 的失败（多为 Agent 侧）一律按网络/可达性处理
  }
  // 从错误文案里抠 HTTP 码：芯片上「✗ 401」比「✗ 连接失败」有用得多
  function probeHttpCode(err) {
    const m = /HTTP\s+(\d{3})/.exec(String(err || ''));
    return m ? m[1] : '';
  }
  // 状态 → 芯片外观。四态：idle / running / ok / fail；
  // 失败再分两级（与 toolUsable() 同口径）：config = 未配置完整（黄），其余 = 连接失败（红）。
  // 缺 Key 和连不上是两类问题，混成一种红会把排查方向带偏。
  function probeView(rec) {
    const st = (rec && rec.status) || 'idle';
    if (st === 'running') {
      return { cls: 'busy', text: '⋯ 检测中', detail: '', title: '正在检测这一行…' };
    }
    if (st === 'ok') {
      const ms = rec.ms != null ? Number(rec.ms) : null;
      return {
        cls: 'ok', text: '✓ 可用', detail: ms != null ? ms + 'ms' : '',
        title: (rec.note ? rec.note + ' · ' : '') + '检测于 ' + (probeStamp(rec.at) || '刚才') + ' · 点一下重新检测'
      };
    }
    if (st === 'fail') {
      const cfg = rec.stage === 'config';
      const code = probeHttpCode(rec.error);
      return {
        cls: cfg ? 'warn' : 'bad',
        text: cfg ? '△ 未配置' : (code ? '✗ ' + code : '✗ 连接失败'),
        detail: (!cfg && rec.ms != null) ? rec.ms + 'ms' : '',
        title: (cfg ? '未配置完整：' : '连接失败：') + (rec.error || '未知错误') +
          (rec.at ? ' · 检测于 ' + probeStamp(rec.at) : '') + ' · 点一下重新检测'
      };
    }
    return { cls: 'idle', text: '· 未测', detail: '', title: '还没检测过 · 点一下检测这一行' };
  }
  // 芯片本身就是「结论 + 入口」：点它 = 单独检测这一行（不用记按钮叫什么）
  function probeChipHtml(t, rowKey) {
    const v = probeView(probeOf(probeKeyOf(t)));
    const dis = v.cls === 'busy' ? ' disabled' : '';
    return `<button class="tool-probe ${v.cls}" type="button" data-tool-probe="${rowKey}"` +
      ` title="${esc(v.title)}"${dis}>${esc(v.text)}` +
      (v.detail ? `<span class="tool-probe-ms">${esc(v.detail)}</span>` : '') + '</button>';
  }

  // 当前清单里的所有行（渲染与统计共用同一份，避免「界面显示 4 行、统计按 5 行算」）。
  // v2.19（T03b）：默认那条就在草稿里，不再额外拼两行 —— 拼的话「删除默认模型」时
  // 统计会把一条已经不存在的配置算进去。
  function currentToolRows() {
    const rows = [];
    reviewModelsDraft.forEach((m, i) => rows.push({ t: poolModelInfo(m, i), idx: i, kind: 'model' }));
    reviewAgentsDraft.forEach((a, i) => rows.push({ t: poolAgentInfo(a, i), idx: i, kind: 'agent' }));
    return rows;
  }
  function toolRowKeyOf(row) { return row.kind + ':' + row.idx; }

  // 只改芯片的 class / 文案 / title，**不重画整行** —— 重画会丢焦点、把用户正在滚的位置弹回去，
  // 一轮检测里要刷新十几次，全量重画会把界面晃得没法用。
  function refreshProbeChips() {
    const el = $('toolsList');
    if (!el) return;
    currentToolRows().forEach(row => {
      const node = el.querySelector(`[data-tool-probe="${toolRowKeyOf(row)}"]`);
      if (!node) return;
      const v = probeView(probeOf(probeKeyOf(row.t)));
      node.className = 'tool-probe ' + v.cls;
      node.disabled = v.cls === 'busy';
      node.title = v.title;
      node.textContent = v.text;
      if (v.detail) {
        const ms = document.createElement('span');
        ms.className = 'tool-probe-ms';
        ms.textContent = v.detail;
        node.appendChild(ms);
      }
    });
  }
  // 顶部一句统计：可用 / 不可用 / 未配置 / 检测中 / 未测 + 刚检测于 HH:MM
  function renderProbeStats(rows) {
    const bar = $('toolsProbeStats');
    const btn = $('btnProbeAll');
    if (!bar || !btn) return;
    const list = rows || currentToolRows();
    const n = { ok: 0, fail: 0, cfg: 0, running: 0, idle: 0 };
    list.forEach(row => {
      const rec = probeOf(probeKeyOf(row.t));
      if (rec.status === 'ok') n.ok += 1;
      else if (rec.status === 'running') n.running += 1;
      else if (rec.status === 'fail') { if (rec.stage === 'config') n.cfg += 1; else n.fail += 1; }
      else n.idle += 1;
    });
    const busy = probeFlow.total > 0 && probeFlow.done < probeFlow.total;
    btn.disabled = busy;
    btn.textContent = busy ? `⚡ 检测中…（${probeFlow.done}/${probeFlow.total}）` : '⚡ 全部检测';
    const bits = [];
    if (n.ok) bits.push(`<b>${n.ok} 可用</b>`);
    if (n.fail) bits.push(`<span class="n-bad">${n.fail} 不可用</span>`);
    if (n.cfg) bits.push(`<span class="n-warn">${n.cfg} 未配置完整</span>`);
    if (n.running) bits.push(`<span class="n-idle">${n.running} 检测中</span>`);
    if (n.idle) bits.push(`<span class="n-idle">${n.idle} 未测</span>`);
    if (probeLastAt && !busy) bits.push('刚检测于 ' + probeStamp(probeLastAt));
    bar.innerHTML = bits.length
      ? bits.join(' · ')
      : '点「全部检测」并发跑一遍，或点每行右边的状态芯片单独检测';
  }

  // 真发一次检测（不含限流、不含状态写入）。返回 state.probe 里要存的那条记录。
  async function probeRun(t) {
    const started = Date.now();
    const at = probeNowIso();
    if (t.kind === 'model') {
      // 显式把四个字段全带上：后端只在「缺字段」时才用已保存值兜底，
      // 于是**还没保存的条目**（含添加表单里的当前值）也能测。
      const payload = { provider: t.provider, baseUrl: t.baseUrl, model: t.model, apiKey: t.apiKey };
      // 主模型（id=main-model）：不带 testTarget，后端按顶层字段测；
      // 其它条目：带 testTarget 让它去已保存清单里取「真实 Key」（界面回显的是掩码）。
      // 草案的 id 在服务端查不到 → 取到 {}，但上面四个字段已显式给全，照样能测。
      if (!t.main && t.id !== PROBE_FORM_KEY.model) {
        payload.testTarget = 'reviewModel';
        payload.reviewModelId = t.id;
      }
      try {
        const r = await api('/api/llm/test', payload);
        if (r && r.ok) {
          return {
            status: 'ok', ms: Number(r.ms) || (Date.now() - started), at,
            note: r.reply ? ('回复：' + String(r.reply).slice(0, 40)) : ''
          };
        }
        return {
          status: 'fail', stage: normProbeStage(r && r.stage),
          error: (r && r.error) || '未知错误',
          ms: Number(r && r.ms) || (Date.now() - started), at, diag: r || null
        };
      } catch (e) {
        // 注意：config 阶段后端回的是 **HTTP 400**（不是 200+ok:false），所以这里是常走路径
        const d = (e && e.data) || {};
        return {
          status: 'fail',
          stage: normProbeStage(d.stage || ((e && e.status === 400) ? 'config' : '')),
          error: d.error || (e && e.message) || '请求失败',
          ms: Date.now() - started, at,
          diag: (d && (d.request || d.response)) ? d : null
        };
      }
    }

    // ---- Agent ----
    // v2.19（T03b）：条目的 bridgeUrl 允许为空 = 「跟随全局」（③ 高级里的桥接地址）。
    // 空值不是配置错误 —— 绝大多数用户只有一个桥接，逼每条都抄一遍地址才是错的设计。
    const bridgeUrl = String(t.bridgeUrl || globalBridgeUrl() || DEFAULT_BRIDGE).trim();
    // 已知缺口（**安全设计，不是 bug**）：/api/agent/status 一律忽略 body.token，只用服务端已保存的
    // 那把 token —— 否则「指定一个攻击者控制的 bridgeUrl + 让服务端带上真 token」就把凭据外送了
    // （api.js 里 /api/agent/status 的注释写得很清楚）。影响：一条**自带 token、还没保存**的 Agent，
    // 检测用的是全局已保存的 token；token 对不对只能保存后再验。
    try {
      const st = await api('/api/agent/status', {
        repo: state.repo || '', bridgeUrl,
        agentOptions: { agent: t.agent, preset: t.preset, model: t.model, envText: t.env }
      });
      const ms = Date.now() - started;
      if (st && st.ok) {
        const who = st.agent || t.agent || 'auto';
        // 桥接连通 ≠ 这个 CLI 装了：/status 会回每个 agent 的 available，装没装一眼就知道
        const info = (st.agents && who && st.agents[who]) || null;
        if (info && info.available === false) {
          return {
            status: 'fail', stage: 'config',
            error: `桥接连通了，但 ${who} 找不到可执行文件（${info.install || '先安装这个 CLI，或在桥接配置里填它的路径'}）`,
            ms, at
          };
        }
        return {
          status: 'ok', ms, at,
          note: '桥接连通 · ' + who + (st.model ? (' · ' + st.model) : '') +
            (st.autoStarted ? ' · 桥接是刚自动拉起的' : '')
        };
      }
      const err = (st && st.error) || '桥接未连通';
      return {
        status: 'fail',
        stage: normProbeStage(/^HTTP\s+\d+/.test(err) ? 'http' : 'network'),
        error: err, ms, at
      };
    } catch (e) {
      const d = (e && e.data) || {};
      return {
        status: 'fail',
        // 400 基本只有一种：桥接地址不是本机回环（后端的安全限制）→ 属于配置问题
        stage: (e && e.status === 400) ? 'config' : 'network',
        error: d.error || (e && e.message) || '请求失败',
        ms: Date.now() - started, at
      };
    }
  }

  // 测一个工具：写状态 → 交给限流器排队 → 落结果 → 刷新芯片与统计。
  // opts.batch = 属于「全部检测」这一轮（计入顶部进度）
  async function probeOne(t, opts) {
    const key = probeKeyOf(t);
    if (!key) return { status: 'idle' };
    const prev = state.probe[key];
    if (prev && prev.status === 'running') return prev;  // 同一行已有一路在跑，别重复打端点
    state.probe[key] = { status: 'running', at: probeNowIso() };
    refreshProbeChips();
    renderProbeStats();
    let rec = null;
    try {
      rec = await probeSubmit(t.kind, () => probeRun(t));
    } catch (e) {
      // 限流器内部/执行期抛错（理论上 probeRun 自己全 catch 了，这里是最后一道防线）
      rec = { status: 'fail', stage: 'network', error: (e && e.message) || '检测失败', at: probeNowIso() };
    }
    if (!rec || !rec.status) rec = { status: 'fail', stage: 'network', error: '检测无结果', at: probeNowIso() };
    state.probe[key] = rec;
    probeLastAt = rec.at || probeNowIso();
    if (opts && opts.batch && probeFlow.total > 0) probeFlow.done += 1;
    refreshProbeChips();
    renderProbeStats();
    return rec;
  }

  // 一键检测：清单里的每一行都测（含主模型 / 主 Agent / 所有副项）。
  // 不跳过「看着不可用」的行 —— 用户要的正是「哪些不可用」这份清单。
  async function probeAll() {
    if (probeFlow.total > 0 && probeFlow.done < probeFlow.total) return;   // 这一轮还没跑完
    const rows = currentToolRows();
    // 空池：**必须有反馈**（原来直接 return，用户点了一下什么都没发生，像是按钮坏了）
    if (!rows.length) { toast('还没有可检测的模型或 Agent —— 先用上面的「添加」配一个'); return; }
    probeFlow.total = rows.length;
    probeFlow.done = 0;
    renderProbeStats(rows);
    if (!rows.length) { probeFlow.total = 0; probeFlow.done = 0; renderProbeStats(rows); return; }
    await Promise.all(rows.map(row => probeOne(row.t, { batch: true })));
    const okN = rows.filter(row => probeOf(probeKeyOf(row.t)).status === 'ok').length;
    probeFlow.total = 0;
    probeFlow.done = 0;
    renderProbeStats();
    toast(`检测完成：${okN}/${rows.length} 可用（结论只在本页有效，不落盘）`);
  }

  // ---------- 添加 / 编辑表单里的「检测连接」（用表单当前值，未保存也能测） ----------
  function probeLocalKey(kind) {
    probeLocalSeq += 1;
    return (kind === 'model' ? 'm_new_' : 'a_new_') + probeLocalSeq;
  }
  // 表单当前值 → 一个「假装是工具」的对象，好让 probeRun 走同一套逻辑（不重写两套）。
  // v2.19（T03b）：编辑既有条目时把真实 id 一起带上 —— 表单里回显的是掩码 Key，
  // 只有让后端按 id 取回真值才能真的测通（不带 id 只会得到一次 401）。
  function formEditTargetId(kind) {
    if (!toolEdit || toolEdit.idx == null) return '';
    const list = kind === 'model' ? reviewModelsDraft : reviewAgentsDraft;
    const it = list[toolEdit.idx];
    return String((it && it.id) || '');
  }
  function formModelInfo() {
    const provider = $('toolProvider').value;
    const model = $('toolModel').value.trim();
    const toSec = Number($('toolModelTimeout').value);
    return {
      id: formEditTargetId('model') || PROBE_FORM_KEY.model, kind: 'model', main: false, enabled: true,
      probeKey: PROBE_FORM_KEY.model, form: true,
      name: $('toolName').value.trim() || model || '（未命名）',
      provider, model,
      baseUrl: $('toolBaseUrl').value.trim(),
      apiKey: $('toolApiKey').value.trim(),
      timeoutMs: Number.isFinite(toSec) && toSec > 0 ? Math.round(toSec * 1000) : 0,
      env: '', token: ''
    };
  }
  function formAgentInfo() {
    const agent = $('toolAgent').value;
    const customBridge = $('toolBridgeMode').value === 'custom';
    return {
      id: formEditTargetId('agent') || PROBE_FORM_KEY.agent, kind: 'agent', main: false, enabled: true,
      probeKey: PROBE_FORM_KEY.agent, form: true,
      name: $('toolAgentName').value.trim() || agent,
      // 跟随全局时留空：probeRun 会退回 DEFAULT_BRIDGE（与真正跑评审时的回退同口径）
      bridgeUrl: customBridge ? $('toolBridgeUrl').value.trim() : '',
      agent,
      preset: $('toolAgentPreset').value,
      model: $('toolAgentModel').value.trim(),
      env: $('toolAgentEnv').value.trim(), token: ''
    };
  }
  // hint 的基类必须一直带着：.pool-probe-msg 负责 flex 布局，丢了它结论就会把按钮挤歪
  const PROBE_MSG_CLASS = 'hint pool-probe-msg';
  function renderFormProbeMsg(rec, msg, diag) {
    if (!msg) return;
    if (rec && rec.status === 'ok') {
      msg.className = PROBE_MSG_CLASS + ' probe-msg-ok';
      msg.textContent = '✓ 连通' + (rec.ms != null ? '（' + rec.ms + 'ms）' : '') + (rec.note ? ' · ' + rec.note : '');
      return;
    }
    const cfg = !!(rec && rec.stage === 'config');
    msg.className = PROBE_MSG_CLASS + ' ' + (cfg ? 'probe-msg-warn' : 'probe-msg-bad');
    // 两级标记：缺配置（黄）说清缺什么；连不上（红）给诊断包。
    // **不通过也允许保存** —— 内网网关常常只在 VPN 里通，硬拦会让「先配好、联网后再验」变成不可能。
    msg.textContent = (cfg ? '△ 未配置完整：' : '✗ 连接失败：') + ((rec && rec.error) || '未知错误') +
      (cfg ? '（仍可「添加」保存，配齐后再检测）' : '（仍可「添加」保存 —— 内网网关常常只在 VPN 里通）');
    if (!cfg && diag && rec && rec.diag && (rec.diag.request || rec.diag.response)) {
      diag.innerHTML = renderLlmTestDiag(rec.diag);
      diag.classList.remove('hidden');
      const cp = diag.querySelector('#btnCopyDiag');
      if (cp) {
        cp.addEventListener('click', async () => {
          const okc = await copyText(llmTestDiagText(rec.diag));
          toast(okc ? '诊断信息已复制，可直接粘贴反馈' : '复制失败，请手动选择复制');
        });
      }
    }
  }
  async function probeFormTool() {
    const btn = $('btnToolProbe');
    const msg = $('toolProbeMsg');
    const diag = $('toolProbeDiag');
    if (!btn || !msg) return;
    const kind = toolFormKind;
    if (probeOf(PROBE_FORM_KEY[kind]).status === 'running') return;
    const t = kind === 'model' ? formModelInfo() : formAgentInfo();
    // 成本诚实：模型检测真发一次最小请求（几十 token，会计费）；Agent 只探本机 /status（不花钱）
    msg.className = PROBE_MSG_CLASS;
    msg.textContent = kind === 'model'
      ? '检测中…（模型端点 20 秒超时）'
      : '检测中…（只探本机桥接 /status，不调用 CLI）';
    if (diag) { diag.classList.add('hidden'); diag.innerHTML = ''; }
    btn.disabled = true;
    try {
      // 占位：probeOne 会把状态写到 '@form-model' / '@form-agent' 上（不污染任何真实工具行）
      const rec = await probeOne(t);
      renderFormProbeMsg(rec, msg, diag);
    } finally {
      btn.disabled = false;
    }
  }
  // 添加成功后，把表单里那次检测的结论挪到新行上 —— 用户刚测完不该看到「未测」
  function adoptFormProbe(kind, localKey) {
    const rec = state.probe[PROBE_FORM_KEY[kind]];
    if (!rec || rec.status === 'running' || rec.status === 'idle') return;
    state.probe[localKey] = rec;
  }
  // 表单里的检测结论一旦改了输入就作废（改了 Key 还挂着上次的绿勾 = 撒谎）
  function invalidateFormProbe(kind) {
    const key = PROBE_FORM_KEY[kind];
    if (state.probe[key]) delete state.probe[key];
    const msg = $('toolProbeMsg');
    const diag = $('toolProbeDiag');
    if (msg) { msg.className = PROBE_MSG_CLASS; msg.textContent = ''; }
    if (diag) { diag.classList.add('hidden'); diag.innerHTML = ''; }
  }

  // ================= v2.19（T03b）：工具池列表 + 就地编辑卡 =================
  // 形态对照样张 §2：类型 | 名称 | 副标题 | 检测状态 | 动作（启用/编辑/删除）。
  // 关键变化（相对四块时代）：
  //   · 没有「主」徽章与「始终参与」只读开关 —— 默认那条只是带一个「默认」小标，**能编辑**，只是不能删；
  //   · 每行都能就地改（原来副项只能删了重加）；
  //   · 新增/编辑共用一张卡（同一套控件 = 只有一处要维护，也避免「添加表单」和「主模型表单」两个真相）。

  function toolRowHtml(t, idx, kind) {
    const rowKey = kind + ':' + idx;
    const dup = toolDupKeys.has(rowKey);
    const editing = !!(toolEdit && toolEdit.idx === idx && toolEdit.kind === kind);
    const isDef = isDefaultDraft(kind, idx);
    // 启用开关对**每一行**都成立（包括默认那条）。
    // v2.19（P2 修正）：默认项停用后**不会**回落到池里第一条 —— 那是静默改绑（id 还叫 main-model，
    // 实际跑的是别人）。现在停用默认项 = 引用它的组合判「已失效」，必须启用它或改组合。
    const en = `<label class="kb-toggle" title="停用后不再进候选；引用了它的评审组合会提示「已失效」，需要重新启用或改组合（不会自动换成别的模型）">` +
      `<input type="checkbox" data-tool-en="${rowKey}" ${t.enabled ? 'checked' : ''}><span>启用</span></label>`;
    // 动作区固定三件：启用 → 编辑 → 删除（删除是唯一危险动作，主项不给删除按钮）。
    const acts = '<span class="tool-acts">' + en +
      `<button class="mini" type="button" data-tool-edit="${rowKey}" title="就地编辑这一行的完整配置">编辑</button>` +
      (isDef ? '' : `<button class="mini danger" type="button" data-tool-del="${rowKey}" title="从清单里删掉这一行">删除</button>`) +
      '</span>';
    return `<div class="rm-item tool-row${dup ? ' dup' : ''}${t.enabled ? '' : ' off'}${editing ? ' editing' : ''}" data-tool-key="${rowKey}">` +
      `<span class="tool-kind${kind === 'agent' ? ' agent' : ''}">${TOOL_KIND_LABEL[kind]}</span>` +
      `<span class="tool-name"><b>${esc(t.name)}</b>` +
        (isDef ? '<span class="tool-main" title="默认那一项：可以编辑 / 停用，但不能删除（评审组合按 id 引用它）">默认</span>' : '') +
      '</span>' +
      `<span class="hint tool-sub">${esc(toolSubLine(t))}</span>` +
      probeChipHtml(t, rowKey) +
      acts +
      '</div>';
  }

  // 空池引导（样张 §1）：新用户以前看到「主模型的 4 个空格 + 一个主 Agent 开关 + 空清单」，
  // 完全不知道从哪下手。这里直接给两条路，并把「加完会自动建默认组合」写出来。
  function poolEmptyHtml() {
    return '<div class="pool-empty">' +
      '<div class="pe-icon">◇</div>' +
      '<div class="pe-title">还没有任何模型或 Agent</div>' +
      '<div class="hint">评审至少要有一个「谁来看代码」。两条路，任选一条就能开始：</div>' +
      '<div class="pool-acts" style="justify-content:center;margin-top:10px">' +
        '<button class="primary" type="button" data-empty-add="model">+ 添加模型（有 API Key，1 分钟）</button>' +
        '<button class="ghost" type="button" data-empty-add="agent">+ 添加 Agent（本机已装 CLI，不用买 Key）</button>' +
      '</div>' +
      '<p class="hint" style="margin-top:8px">配好任一项后，会自动帮你建一个「默认组合」，不用再手工去组合页折腾。</p>' +
      '</div>';
  }

  function renderToolsList(extraDupKeys) {
    renderVerifierOptions();
    const el = $('toolsList');
    if (!el) return;
    const dup = findToolDuplicates();
    // 服务端兜底拦下的那两行（前端因密钥已打码而看不出来时走这条）也要标红
    toolDupKeys = new Set([...dup.keys, ...((extraDupKeys && [...extraDupKeys]) || [])]);
    // 渲染与统计用同一份行清单（currentToolRows），避免两处各算一遍导致数字对不上
    const rows = currentToolRows().map(row => toolRowHtml(row.t, row.idx, row.kind));
    el.innerHTML = rows.length ? rows.join('') : poolEmptyHtml();
    // 清空错误提示（行已经重画，旧的标红不再成立）
    if (dup.groups.length) $('toolsDupMsg').textContent = dupMessageText(dup.groups);
    else if ($('toolsDupMsg')) $('toolsDupMsg').textContent = '';
    renderProbeStats();
    renderPoolCount();
  }
  // 区块标题的计数（① 的「3 个模型 · 2 个 Agent」）
  function renderPoolCount() {
    const el = $('poolCount');
    if (!el) return;
    const m = reviewModelsDraft.length;
    const a = reviewAgentsDraft.length;
    el.textContent = (m || a) ? `${m} 个模型 · ${a} 个 Agent` : '空';
  }

  // 设置弹窗打开时载入两份草稿（之后所有编辑都改草稿，保存才落盘）。
  // v2.19：入参是**整池视图** poolModels / poolAgents（含默认那条），不再单独拼主模型。
  function loadToolDrafts(poolModels, poolAgents) {
    reviewModelsDraft = (poolModels || []).map(m => Object.assign({}, m));
    reviewAgentsDraft = (poolAgents || []).map(a => Object.assign({}, a));
    toolEdit = null;
    closeToolForm();
    renderToolsList();
  }
  // 提交给后端的形状：把前端自用的字段（main / probeKey / __probeKey）剥掉。
  // 不剥 __probeKey 会怎样：它是 non-enumerable，JSON.stringify 本来就看不到；
  // 但 main 是 enumerable —— 写进 settings.json 就成了永远不更新的死数据（后端不认这个字段）。
  function collectReviewModels() {
    return reviewModelsDraft.map((m) => {
      const o = Object.assign({}, m);
      delete o.main;
      delete o.probeKey;
      return o;
    });
  }
  function collectReviewAgents() {
    return reviewAgentsDraft.map((a) => {
      const o = Object.assign({}, a);
      delete o.main;
      delete o.probeKey;
      return o;
    });
  }

  // ---------- 编辑卡：添加 / 编辑共用 ----------
  function closeToolForm() {
    const card = $('toolEditCard');
    if (card) card.classList.add('hidden');
    toolEdit = null;
    if ($('btnToolCancelEdit')) $('btnToolCancelEdit').classList.add('hidden');
    invalidateFormProbe('model');
    invalidateFormProbe('agent');
  }
  // 切换卡片里的类型（模型字段 / Agent 字段二选一）
  function setToolFormKind(kind) {
    toolFormKind = kind === 'agent' ? 'agent' : 'model';
    const isModel = toolFormKind === 'model';
    $('toolFormModel').classList.toggle('hidden', !isModel);
    $('toolFormAgent').classList.toggle('hidden', isModel);
    $('toolAgentEnvDetails').classList.toggle('hidden', isModel);
    // v2.15.47：切到 Agent 时按选中的 agent 渲染专属字段（模型侧没有这个区）
    if (isModel) $('toolAgentEnvFields').classList.add('hidden');
    else refreshToolAgentEnvFields();
    if (!isModel) $('toolAgentEnvDetails').setAttribute('open', '');
    // 切换类型时把「填法说明」一起换掉：只把输入框藏起来，用户不知道这一段现在要填什么
    $('toolAddHint').textContent = isModel
      ? '模型：服务商 + 模型名 + Key；Base URL 留空就用服务商默认地址；超时按这一行单独设（留空用「高级」里的默认值）。'
      : '选择已安装的 CLI 即可试跑。端点预设留空跟随桥接配置文件；需要覆盖客户端配置时再填端点、模型或环境变量。';
    // v2.20：检测按钮是**同一个**按钮、两种口径 —— 成本必须先说清楚（用户最恨「点一下悄悄扣钱」）
    $('btnToolProbe').textContent = isModel ? '检测连接' : '检测桥接';
    $('btnToolProbe').title = isModel
      ? '用上面填的当前值测一次（未保存也能测）。⚠ 会向模型端点发一次最小请求（几十 token，会计费）；失败不影响保存'
      : '用上面选的 agent 探一次本机桥接。只请求 /status，不调用 CLI —— 不花钱、不消耗额度；失败不影响保存';
    $('toolEditTitle').textContent = (toolEdit && toolEdit.idx != null ? '编辑' : '添加') + (isModel ? '模型' : ' Agent');
    // 上一次的结论属于上一份配置，切换类型就作废（改完输入还挂着旧绿勾 = 撒谎）
    invalidateFormProbe('model');
    invalidateFormProbe('agent');
  }
  function refreshBridgeUrlState() {
    const custom = $('toolBridgeMode').value === 'custom';
    const inp = $('toolBridgeUrl');
    inp.disabled = !custom;
    inp.placeholder = custom ? '例 http://127.0.0.1:8791' : '跟随「高级」里的桥接地址';
    $('toolBridgeUrlLabel').textContent = custom ? '桥接地址' : '桥接地址（跟随全局）';
  }
  // 打开卡片。idx 为 null → 添加；否则编辑草稿里的那一行（值全部回填，含掩码 Key / 环境变量）。
  function openToolForm(kind, idx, defaultClient = false) {
    const list = kind === 'agent' ? reviewAgentsDraft : reviewModelsDraft;
    const it = (idx == null ? null : list[idx]) || null;
    toolEdit = { kind, idx, defaultClient };
    toolFormKind = kind;
    $('toolEditCard').classList.remove('hidden');
    // 默认值：模型超时 / Agent 超时取「高级」里的默认值（这样用户看到的就是将要存下的数）
    const llmSec = Math.round((Number(settingsCache && settingsCache.llmTimeoutMs) || TIMEOUT_DEFAULT_MS.llmTimeoutMs) / 1000) || 120;
    const agSec = Math.round((Number(settingsCache && settingsCache.agentTimeoutMs) || TIMEOUT_DEFAULT_MS.agentTimeoutMs) / 1000) || 240;
    if (kind === 'model') {
      $('toolName').value = it ? String(it.name || '') : '';
      $('toolProvider').value = (it && it.provider) || 'glm';
      $('toolModel').value = it ? String(it.model || '') : '';
      $('toolBaseUrl').value = it ? String(it.baseUrl || '') : '';
      $('toolApiKey').value = it ? String(it.apiKey || '') : '';
      $('toolModelTimeout').value = (it && Number(it.timeoutMs) > 0) ? Math.round(Number(it.timeoutMs) / 1000) : llmSec;
    } else {
      $('toolAgentName').value = it ? String(it.name || '') : '';
      $('toolAgent').value = (it && it.agent) || 'auto';
      const preset = (it && it.preset) || '';
      if (preset && !Array.from($('toolAgentPreset').options).some(o => o.value === preset)) {
        $('toolAgentPreset').add(new Option(preset, preset));
      }
      $('toolAgentPreset').value = preset;
      $('toolAgentModel').value = it ? String(it.model || '') : '';
      $('toolAgentTimeout').value = (it && Number(it.timeoutMs) > 0) ? Math.round(Number(it.timeoutMs) / 1000) : agSec;
      // 默认 Agent 的桥接地址**只从「③ 高级」改**（服务端把它翻译成那一条的 bridgeUrl）；
      // 这里若也允许改，保存时会被高级里的值覆盖 —— 两个入口改同一字段，界面必须只有一个能动手。
      const isMainAgent = defaultClient || !!(it && String(it.id || '') === 'main-agent');
      $('toolBridgeMode').disabled = false;   // 上一次可能编辑的是默认 Agent（被禁用过）→ 先复位
      const customBridge = !isMainAgent && !!(it && String(it.bridgeUrl || '').trim());
      $('toolBridgeMode').value = customBridge ? 'custom' : '';
      $('toolBridgeMode').disabled = isMainAgent;
      $('toolBridgeMode').title = isMainAgent
        ? '默认 Agent 的桥接地址在「③ 高级 · 本地 Agent 桥接」里改（一个进程供多个 CLI 用）'
        : '桥接是「一个服务供多个 CLI 用」，默认跟随全局；只有真的要用第二个桥接时才选自定义';
      $('toolBridgeUrl').value = customBridge ? String(it.bridgeUrl || '') : '';
      $('toolAgentEnv').value = it ? String(it.env || '') : '';
      refreshBridgeUrlState();
    }
    $('toolEditNote').textContent = it
      ? 'id ' + (it.id || '（保存后由服务端分配）') + ' · 保存后这一行变回摘要'
      : '保存后这一行才会出现在上面的清单里';
    if (defaultClient || (it && it.id === 'main-agent')) $('toolEditNote').textContent = it
      ? '修改会影响所有引用 main-agent 的组合。' + (defaultClient ? '保存后启用默认客户端。' : '')
      : '选择 CLI 后添加并保存，即可启用默认客户端。';
    $('btnToolAdd').textContent = defaultClient ? '使用此客户端' : (it ? '保存修改' : '添加');
    $('btnToolCancelEdit').classList.toggle('hidden', !it && !defaultClient);
    $('setMsg').textContent = '';
    setToolFormKind(kind);
    if (defaultClient) $('toolEditTitle').textContent = '配置默认客户端';
    renderToolsList();   // 让被编辑的那一行显示 .editing 高亮
    try { $('toolEditCard').scrollIntoView({ block: 'nearest' }); } catch (e) { /* silent-ok: 老浏览器不支持 scrollIntoView 参数，不影响编辑 */ }
  }
  // 「+ 添加模型 / + 添加 Agent」与空态里的两个按钮都走这里
  function startAddTool(kind) { openToolForm(kind === 'agent' ? 'agent' : 'model', null); }

  // v2.15.47：Agent 的环境变量按选中的 agent 渲染
  function refreshToolAgentEnvFields() {
    const name = $('toolAgent').value;
    renderAgentEnvFields('toolAgentEnvFields', 'toolAgentEnv', name);
    syncAgentModelHint('toolAgentModel', name);
  }
  $('toolAgent').addEventListener('change', refreshToolAgentEnvFields);
  $('toolAgentEnv').addEventListener('input', () => {
    if (!document.activeElement || document.activeElement.id !== 'toolAgentEnv') return;
    refreshToolAgentEnvFields();
  });
  $('toolBridgeMode').addEventListener('change', refreshBridgeUrlState);
  $('btnAddModel').addEventListener('click', () => startAddTool('model'));
  $('btnDefaultClient').addEventListener('click', () => {
    const idx = reviewAgentsDraft.findIndex(a => a.id === 'main-agent');
    openToolForm('agent', idx < 0 ? null : idx, true);
  });
  $('btnAddAgent').addEventListener('click', () => startAddTool('agent'));
  $('btnToolCancelEdit').addEventListener('click', () => {
    closeToolForm();
    renderToolsList();
  });
  // 空态卡里的两个按钮（委托：空态由 JS 渲染，重画不用重新绑定）
  $('toolsList').addEventListener('click', (e) => {
    const add = e.target.closest('[data-empty-add]');
    if (add) startAddTool(add.dataset.emptyAdd);
  });

  // v2.20：一键检测（模型 3 路 / Agent 2 路 / 同时 ≤ 4，见 PROBE_CAP）
  $('btnProbeAll').addEventListener('click', () => { probeAll(); });
  // 表单里的「检测连接」：用表单**当前值**测，未保存也能测；不通过也允许保存
  $('btnToolProbe').addEventListener('click', () => { probeFormTool(); });
  // 改任何与连通性有关的输入 → 旧的检测结论作废（否则「改了 Key 还显示 ✓ 可用」就是骗人）
  ['toolProvider', 'toolModel', 'toolBaseUrl', 'toolApiKey'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => invalidateFormProbe('model'));
    el.addEventListener('change', () => invalidateFormProbe('model'));
  });
  ['toolAgent', 'toolAgentPreset', 'toolAgentModel', 'toolAgentEnv', 'toolBridgeMode', 'toolBridgeUrl'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', () => invalidateFormProbe('agent'));
    el.addEventListener('change', () => invalidateFormProbe('agent'));
  });

  // 单行检测：把「这一行」的当前配置交给 probe 引擎跑一次。
  // 结果是**常驻状态**（state.probe），不是点完就消失的一小段文字 ——
  // 5 行跑完还能一眼看出哪行是坏的，这也是「一键全部检测」的地基。
  function testToolRow(kind, idx) {
    const list = kind === 'model' ? reviewModelsDraft : reviewAgentsDraft;
    const it = list[Number(idx)];
    if (!it) { toast('这一行已经不在清单里了，重开设置再试'); return null; }
    const t = kind === 'model' ? poolModelInfo(it, Number(idx)) : poolAgentInfo(it, Number(idx));
    return probeOne(t);
  }
  // 状态芯片就是入口：点它 = 单独检测这一行（data-tool-probe="kind:idx"）
  $('toolsList').addEventListener('click', e => {
    const chip = e.target.closest('button[data-tool-probe]');
    if (chip) {
      const raw = chip.dataset.toolProbe || '';
      const i = raw.indexOf(':');
      if (i < 0) return;
      testToolRow(raw.slice(0, i), raw.slice(i + 1));
      return;
    }
    const edit = e.target.closest('button[data-tool-edit]');
    if (edit) {
      const raw = edit.dataset.toolEdit || '';
      const i = raw.indexOf(':');
      const kind = raw.slice(0, i), idx = Number(raw.slice(i + 1));
      const list = kind === 'model' ? reviewModelsDraft : reviewAgentsDraft;
      if (!list[idx]) { toast('这一行已经不在清单里了，重开设置再试'); return; }
      openToolForm(kind, idx);
      return;
    }
    const del = e.target.closest('button[data-tool-del]');
    if (del) {
      const raw = del.dataset.toolDel || '';
      const i = raw.indexOf(':');
      const kind = raw.slice(0, i), idx = Number(raw.slice(i + 1));
      // 默认那一项不给删除按钮；万一点到（旧节点）也说清为什么
      const list = kind === 'model' ? reviewModelsDraft : reviewAgentsDraft;
      const it = list[idx];
      if (!it) { toast('这一行已经不在清单里了，重开设置再试'); return; }
      if (isDefaultDraft(kind, idx)) {
        toast('默认那一项不能删除（老评审组合按 id 引用它）；要停用就关掉「启用」');
        return;
      }
      list.splice(idx, 1);
      // 草稿下标变了 → 编辑目标与检测结论都要重定位，否则会「删一行、结论串到别人身上」
      if (toolEdit && toolEdit.kind === kind) {
        if (toolEdit.idx === idx) closeToolForm();
        else if (toolEdit.idx > idx) toolEdit.idx -= 1;
      }
      $('setMsg').textContent = '';
      renderToolsList();
    }
  });
  $('toolsList').addEventListener('change', e => {
    const chk = e.target.closest('input[data-tool-en]');
    if (!chk) return;
    const raw = chk.dataset.toolEn || '';
    const i = raw.indexOf(':');
    const kind = raw.slice(0, i), idx = Number(raw.slice(i + 1));
    const list = kind === 'model' ? reviewModelsDraft : reviewAgentsDraft;
    if (!list[idx]) return;
    list[idx].enabled = chk.checked;
    if (kind === 'agent' && list[idx].id === 'main-agent') draftDefaultAgentId = chk.checked ? 'main-agent' : '';
    renderToolsList();
  });
  // 添加 / 保存修改：两件事共用一套校验（同一份数据不该有两套规则）
  $('btnToolAdd').addEventListener('click', () => {
    const editing = !!(toolEdit && toolEdit.idx != null);
    const kind = toolFormKind;
    if (kind === 'model') {
      const name = $('toolName').value.trim();
      const model = $('toolModel').value.trim();
      if (!name && !model) { $('setMsg').textContent = '先填模型标签或模型名，再「' + (editing ? '保存修改' : '添加') + '」'; return; }
      const toSec = Number($('toolModelTimeout').value);
      if (!Number.isFinite(toSec) || toSec < 5 || toSec > 600) {
        $('setMsg').textContent = '超时请填 5~600 秒（留空用默认 ' + Math.round((Number(settingsCache && settingsCache.llmTimeoutMs) || TIMEOUT_DEFAULT_MS.llmTimeoutMs) / 1000) + ' 秒）';
        return;
      }
      const row = {
        name: name || model,
        provider: $('toolProvider').value, model,
        baseUrl: $('toolBaseUrl').value.trim(),
        apiKey: $('toolApiKey').value.trim(),
        timeoutMs: Math.round(toSec * 1000),
        enabled: true
      };
      if (editing) {
        const old = reviewModelsDraft[toolEdit.idx] || {};
        // id 必须保住（组合按 id 引用；丢了 id 服务端会按新指纹重算 → 旧组合立刻失效）
        const next = Object.assign({}, old, row, { id: old.id || '', main: !!old.main });
        if (old.enabled === false) next.enabled = false;   // 编辑不该偷偷把停用项启用
        reviewModelsDraft[toolEdit.idx] = next;
        adoptFormProbe('model', next.__probeKey || String(next.id || ''));
      } else {
        row.id = '';
        Object.defineProperty(row, '__probeKey', { value: probeLocalKey('model'), enumerable: false });
        reviewModelsDraft.push(row);
        adoptFormProbe('model', row.__probeKey);
      }
    } else {
      const name = $('toolAgentName').value.trim();
      const agent = $('toolAgent').value;
      if (!name && agent === 'auto') { $('setMsg').textContent = '先填 Agent 标签或选一个具体 agent，再「' + (editing ? '保存修改' : '添加') + '」'; return; }
      // 这一行的单次执行超时（秒，留空跟随「高级」里的默认 240）
      const toRaw = String($('toolAgentTimeout').value || '').trim();
      let timeoutMs = 0;
      if (toRaw) {
        const sec = Number(toRaw);
        if (!Number.isFinite(sec) || sec < 30 || sec > 3600) {
          $('setMsg').textContent = '超时请填 30~3600 秒（留空用默认 240 秒）';
          return;
        }
        timeoutMs = Math.round(sec * 1000);
      }
      const customBridge = $('toolBridgeMode').value === 'custom';
      const bridgeUrl = customBridge ? $('toolBridgeUrl').value.trim() : '';
      if (customBridge && !bridgeUrl) { $('setMsg').textContent = '桥接选了「自定义地址」就要填地址；只想用全局那个就选「跟随全局」'; return; }
      const row = {
        name: name || agent, agent,
        preset: $('toolAgentPreset').value,
        model: $('toolAgentModel').value.trim(),
        env: $('toolAgentEnv').value.trim(),
        bridgeUrl,
        timeoutMs,
        enabled: true
      };
      if (editing) {
        const old = reviewAgentsDraft[toolEdit.idx] || {};
        const next = Object.assign({}, old, row, { id: old.id || '', main: !!old.main });
        if (old.enabled === false && !toolEdit.defaultClient) next.enabled = false;
        // token 掩码原样带回去（服务端按 *** 还原旧值；漏掉这个字段就等于把 token 清空）
        if (old.token !== undefined && next.token === undefined) next.token = old.token;
        reviewAgentsDraft[toolEdit.idx] = next;
        adoptFormProbe('agent', next.__probeKey || String(next.id || ''));
      } else {
        row.id = toolEdit.defaultClient ? 'main-agent' : 'a_' + keyDigest(agentFingerprint(row));
        Object.defineProperty(row, '__probeKey', { value: probeLocalKey('agent'), enumerable: false });
        reviewAgentsDraft.push(row);
        adoptFormProbe('agent', row.__probeKey);
      }
      if (toolEdit.defaultClient) draftDefaultAgentId = 'main-agent';
    }
    invalidateFormProbe(kind);
    $('setMsg').textContent = '';
    $('toolsDupMsg').textContent = '';
    closeToolForm();
    renderToolsList();
  });

  // ---------- 勾选窗（生成器 / 评审器）共用的多选渲染 ----------
  // kind: 'explain'（生成器）| 'check'（评审器）—— v2.19（T05）起两侧同一个防呆上限 20，不再按 kind 分别限
  // 勾满后其余项置灰并在 title 里说原因 —— 不下掉选项，否则用户以为工具丢了
  function pickTitle(t, on, full, max) {
    if (!t) return '这个工具不在清单里了（设置可能刚改过，重开一次本窗）';
    if (!t.usable) {
      if (t.kind === 'model') {
        if (!t.enabled) return '这个模型在设置里停用了（勾「启用」后可勾选）';
        if (t.main) return '默认模型还没配好（设置里填 API Key 后即可使用）';
        return '这个模型还没配好（缺 Base URL 或 API Key），先在设置里补齐';
      }
      return '这个 Agent 在设置里停用了（勾「启用」后可勾选）';
    }
    if (full) return `本次最多选 ${max} 个，先取消一个再勾它`;
    return on ? '点击取消这一项'
      : (t.kind === 'agent' ? '本地 Agent：深读仓库找问题 / 写说明，按本机 CLI 计费' : '模型直连：快，按 token 计费');
  }
  // v2.18：原 toolPickHtml / renderToolPicks 已删除 —— 组合编辑页用 renderPresetPicksOrdered（两段渲染）
  // =========================================================================
  // v2.18：评审组合（Review Preset）—— 前端唯一入口
  // =========================================================================
  // 组合 = 「谁来评审」的具名打包。生成说明与运行检查都只选组合，不再逐个勾模型 / agent
  // （原「生成器 / 评审器」勾选胶囊与工具条三档段控已删除 —— 保留它们会出现两个真相）。
  //
  // 两个入口各自记忆组合（U14：允许「说明用轻组合、检查用严组合」），工具条徽章必须同时展示两者。
  const PRESET_LS = { explain: 'argus_preset_explain', check: 'argus_preset_check', seeded: 'argus_preset_seeded' };
  const lsReadStr = (k) => { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } };
  const lsWriteStr = (k, v) => { try { localStorage.setItem(k, String(v)); } catch (e) { /* 隐私模式忽略：记忆失效不影响主流程 */ } };

  function presetById(id) { return (state.presets || []).find(p => p.id === id) || null; }
  function presetModels(p) { return (p && p.models) || []; }
  function presetAgents(p) { return (p && p.agents) || []; }
  function presetAllIds(p) { return presetModels(p).concat(presetAgents(p)); }
  // v2.19（T05）：说明侧 = **全部**（后端 presetToolIds 也不截断了）。
  // 这两个函数名保留（多处调用），语义变成「说明侧参与者」「被落下的人（永远为空）」。
  function presetExplainIds(p) { return presetAllIds(p); }
  function presetDroppedIds(p) { return []; }
  // 三种模式统一为「单模型 / 并行 ×N / 本地 agent ×N」—— 列表行、下拉、徽章都必须带 N
  function presetModeText(p) {
    const m = presetModels(p).length;
    const a = presetAgents(p).length;
    if (!m && !a) return '单模型';
    if (!m) return `本地 agent ×${a}`;
    if (m + a <= 1) return '单模型';
    return `并行 ×${m + a}`;
  }
  function presetToolLabel(id) {
    const t = toolById(id);
    if (t) return (t.kind === 'agent' ? 'agent:' : '') + (t.name || id);
    return String(id);   // 工具已被删：退回 id，别显示空白
  }
  // 摘要一行（列表行第 2 行 / 下拉 title / 徽章 title 共用同一份口径）
  function presetSumText(p) {
    const m = presetModels(p).length;
    const a = presetAgents(p).length;
    const parts = [`${m} 模型`];
    if (a) parts.push(`${a} agent`);
    parts.push(presetModeText(p));
    if (p && p.arbitrator) parts.push('仲裁');
    return parts.join(' · ');
  }
  function presetIssues(p) { return (p && Array.isArray(p.issues)) ? p.issues : []; }

  // ---------- 读取 / 自动种默认组合 ----------
  async function loadPresets(force) {
    if (!force && state.presetsLoaded) return state.presets;
    try {
      const r = await api('/api/presets');
      state.presets = (r && Array.isArray(r.presets)) ? r.presets : [];
      state.presetsError = null;
    } catch (e) {
      state.presets = [];
      state.presetsError = (e && e.message) || String(e);
    }
    state.presetsLoaded = true;
    syncActionAvailability();
    return state.presets;
  }

  // 首次自动种一个「默认组合」（U5）：让用户立刻能开始，而不是先去猜「组合是什么」。
  // 幂等三道闸：① 会话标记；② localStorage 持久标记（用户删了/改名后**不再种**，否则会「删了又回来」）；
  //            ③ 重名 400 视为「已存在」→ 写标记并静默跳过。
  // 必须等 settingsCache 就绪再种：拿不到主模型 id 会种出一个只有名字没有工具的空组合。
  async function seedDefaultPreset() {
    if (state.presetSeedDone) return false;
    state.presetSeedDone = true;
    if (lsReadStr(PRESET_LS.seeded)) return false;
    // 这个账号已经有组合了（换浏览器 / 换设备 / 多标签页）→ 不替他再建一个：
    // 一是「已经能用了就别动」，二是避免明知会 400 还发一次（浏览器的 console 会把 400 记成错误，
    // 而「无前端脚本错误」是一批用例的硬断言，不该被一次注定失败的请求污染）。
    if (!state.presetsLoaded) await loadPresets();
    if ((state.presets || []).length) { lsWriteStr(PRESET_LS.seeded, '1'); return false; }
    if (!settingsCache) {
      try { cacheToolSettings(await api('/api/settings')); } catch (e) { return false; }
    }
    // 工具池为空 → 不是「种」，是「去配」：种出来也会被服务端 PRESET_NO_TOOL 拒掉
    if (!toolCatalog().some(t => t.usable)) return false;
    const s = settingsCache || {};
    // I8：种子必须**带上用户已有的全部可用工具**。否则「升级前并行 ×4 的检查」在装好组合
    // 之后会静默变成单模型 —— 评审质量悄悄下降，用户完全不知情。
    // v2.19（T03b）：直接从整池视图取（默认那条也在里面），不再单独拼 main-*。
    //
    // 说明方式（viaAgent）：全局开关已删 —— 默认按「池里有没有可用 Agent」决定，
    // 有就用 Agent 深读（用户配了 agent 显然是想用），没有就模型直连。
    const cat = toolCatalog().filter(t => t.usable && t.id);
    const agents = cat.filter(t => t.kind === 'agent').map(t => t.id)
      .slice(0, Math.max(1, TOOL_PICK_MAX.check - 1));
    const models = cat.filter(t => t.kind === 'model').map(t => t.id)
      .slice(0, Math.max(1, TOOL_PICK_MAX.check - agents.length));
    if (!models.length && !agents.length) return false;
    try {
      const r = await api('/api/presets/save', {
        name: '默认组合', scope: 'personal', models, agents,
        viaAgent: agents.length > 0, arbitrator: models.length + agents.length >= 2
      });
      lsWriteStr(PRESET_LS.seeded, '1');
      await loadPresets(true);
      // I11：种出来要说一声（否则用户会疑惑「谁给我加了个组合」）
      const saved = (r && r.preset) || null;
      state.presetSeedId = saved ? saved.id : '';
      state.presetSeedNote = saved
        ? `已按你当前的设置自动建好「默认组合」（${presetAllIds(saved).length} 个工具），可改名或另建。`
        : '已按你当前的设置自动建好「默认组合」，可改名或另建。';
      return true;
    } catch (e) {
      if (e && e.data && e.data.reason === 'PRESET_NAME_TAKEN') { lsWriteStr(PRESET_LS.seeded, '1'); return false; }
      // 网络/服务端失败：不写标记、不重试、不打扰（下次打开还有机会种），落空态兜底
      return false;
    }
  }

  // ---------- 选中项（含三级回落） ----------
  function presetIdOf(kind) { return kind === 'explain' ? state.genPresetId : state.fndPresetId; }
  function setPresetId(kind, id) {
    if (kind === 'explain') state.genPresetId = id || '';
    else state.fndPresetId = id || '';
  }
  // 选中组合消失后的回落（评估建议 10）：① 原 id 仍在 → 不动；② 读 localStorage 记住的；
  // ③ 第一条无 issues 的；④ 一个都没有 → 空态（不自动再种，避免「删了又回来」）。
  function pickPresetFallback(list, curId, memId) {
    if (curId && list.some(p => p.id === curId)) return curId;
    if (memId && list.some(p => p.id === memId)) return memId;
    const clean = list.find(p => !presetIssues(p).length);
    if (clean) return clean.id;
    return list.length ? list[0].id : '';
  }

  // ---------- 下拉（原生 select + optgroup，禁止自绘） ----------
  function presetOptionTitle(p) {
    const issues = presetIssues(p);
    const base = presetSumText(p) + (p.scope === 'team' ? ' · 团队组合' : '');
    if (!issues.length) return base;
    return base + ' · 缺失：' + issues.map(i => presetToolLabel(i.id)).join('、');
  }
  function renderPresetPicker(kind) {
    const sel = $(kind === 'explain' ? 'genPresetSelect' : 'fndPresetSelect');
    const btn = $(kind === 'explain' ? 'btnGenPresetManage' : 'btnFndPresetManage');
    if (!sel) return;
    const list = state.presets || [];
    const curId = presetIdOf(kind);
    const next = pickPresetFallback(list, curId, presetMemRead(kind));
    if (next !== curId) {
      const gone = curId && !presetById(curId);
      setPresetId(kind, next);
      // 切换原因用中性行内提示（不叠第二条 toast —— 项目 toast 是单槽，后一条会覆盖前一条）
      if (gone) {
        const to = presetById(next);
        state.presetNote = `原组合已删除，已切到「${to ? to.name : '（无）'}」。`;
      }
    }
    if (!list.length) {
      sel.innerHTML = '<option value="">还没有评审组合</option>';
      sel.disabled = true;
      if (btn) btn.classList.add('hidden');   // 空态不出现第二个「新建」
      return;
    }
    sel.disabled = false;
    if (btn) btn.classList.remove('hidden');
    // 排序：团队在前、我的在后；组内按 updatedAt 倒序（服务端已排好，这里只分组）
    const groups = [['团队组合', list.filter(p => p.scope === 'team')], ['我的组合', list.filter(p => p.scope !== 'team')]];
    sel.innerHTML = groups.map(([label, arr]) => {
      if (!arr.length) return '';
      const opts = arr.map(p => {
        const bad = presetIssues(p).length;
        // option 文案：[scope] 名称 · 形态（360px 宽，绝不塞括号明细；失效只给「引用失效 N」这句可辨识的文本）
        const tail = bad ? ` · 引用失效 ${bad}` : ' · ' + presetModeText(p);
        return `<option value="${esc(p.id)}" title="${esc(presetOptionTitle(p))}">[${p.scope === 'team' ? '团队' : '个人'}] ${esc(p.name)}${esc(tail)}</option>`;
      }).join('');
      return `<optgroup label="${esc(label)}">${opts}</optgroup>`;
    }).join('');
    sel.value = presetIdOf(kind) || '';
  }

  // ---------- 只读摘要区（回答「当前到底谁在评审」） ----------
  function renderPresetSummary(kind) {
    const box = $(kind === 'explain' ? 'genPresetSummary' : 'fndPresetSummary');
    if (!box) return;
    const p = presetById(presetIdOf(kind));
    if (!p) { box.className = 'preset-sum'; box.innerHTML = ''; return; }
    const issues = presetIssues(p);
    const badIds = new Set(issues.map(i => i.id));
    const chips = presetAllIds(p).map(id => badIds.has(id)
      ? `<span class="tool-kind bad">${esc(presetToolLabel(id))}</span>`
      : `<span class="tool-kind">${esc(presetToolLabel(id))}</span>`);
    // 「本次使用：」是刻意的措辞：原稿「评审器：」是废弃旧词，会与「评审组合」在同屏打架
    const lead = '<span class="ps-lead">本次使用：</span>';
    const modeChip = `<span class="tool-main">${esc(presetModeText(p))}</span>`;
    const arbChip = (kind === 'check' && p.arbitrator) ? '<span class="tool-chip">仲裁</span>' : '';
    const missChip = issues.length ? `<span class="tool-chip">缺失 ${issues.length} 项</span>` : '';
    box.className = 'preset-sum' + (issues.length ? ' bad' : '');
    box.innerHTML = lead + chips.join('') + modeChip + arbChip + missChip;
  }

  // ---------- 数量软提示（v2.19 T05 重写） ----------
  // 口径变化：以前 >3 个就警示「说明只用前 3 个」（因为真的会截断）；现在不截断了，
  // 所以只剩**成本提醒**这一种意义：>4 个工具时琥珀色地说清「这次会跑多少、大概多久」。
  // 非阻断：用户点「生成」照样能跑（他不在这里被拦住，确认窗会再报一次准确数字）。
  function presetBulkShape() {
    const p = presetById(state.genPresetId);
    const models = p ? presetModels(p).length : 0;
    const agents = p ? presetAgents(p).length : 0;
    // 改动处数/文件数取当前评审现场（没打开评审就退化成「每 10 处 8 个文件」，只作量级参考）
    const ctx = (state.store && state.store.contexts) || null;
    const hunks = ctx ? Object.keys(ctx).length : 0;
    const files = (() => {
      if (!ctx) return 0;
      const set = new Set();
      for (const k of Object.keys(ctx)) { const c = ctx[k] || {}; if (c.file) set.add(String(c.file)); }
      return set.size;
    })();
    return { models, agents, total: models + agents, hunks, files };
  }
  // 调用量/时长口径与后端 trigger.js 的 estimateCalls / estimateMinutes 同源（改一处必须改两处）
  function presetBulkPreview() {
    const b = presetBulkShape();
    if (!b.total) return null;
    const hunks = b.hunks || 10;      // 没有现场数据时按「10 处 / 8 个文件」的量级做参考
    const files = b.files || 8;
    const perFileHunks = hunks / Math.max(1, files);
    const generate = b.agents * hunks + b.models * files;
    const score = b.total * hunks;
    const sec = (Math.ceil(b.agents / 2) * perFileHunks * 45
      + Math.ceil(b.models / 3) * 3
      + Math.ceil(b.total / 4) * perFileHunks * 2) * files;
    const min = Math.max(1, Math.round(sec / 60 * 0.7));
    const max = Math.max(min, Math.round(sec / 60 * 1.8));
    return { ...b, calls: generate + score, generate, score, min, max, live: !!(b.hunks && b.files) };
  }
  function bulkBarText(pv) {
    if (!pv) return '';
    const mins = pv.max >= 60 ? `${Math.floor(pv.min / 60)}~${Math.ceil(pv.max / 60)} 小时` : `${pv.min}~${pv.max} 分钟`;
    // 没有现场数据时明确说「量级参考」，不把估算说成承诺
    return `${pv.total} 个工具 · 约 ${pv.calls} 次调用（生成 ${pv.generate} + 打分 ${pv.score}） · ${mins}` + (pv.live ? '' : '（按 10 处改动粗估）');
  }
  function renderPresetWarn() {
    const box = $('genPresetWarn');
    if (!box) return;
    const pv = presetBulkPreview();
    if (!pv || pv.total <= BULK_SOFT) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = '<span class="ico">⚠</span><div class="wbody">' +
      `<b>${pv.total} 个工具参与本次生成</b>：工具越多，费用与时长按倍数放大（不是线性省事）。` +
      `<div class="why">${esc(bulkBarText(pv))}</div>` +
      '<details><summary>为什么变慢这么多</summary>' +
      '<div class="why">本地 Agent 是「每处改动一次调用」（深读仓库，单次几十秒），' +
      '模型直连是「每个文件一次调用」；打分/核查还要逐处再跑一遍。</div>' +
      '<div class="why">想省钱：把组合收窄到 2~3 个工具即可（质量与成本自己权衡，平台不替你砍）。</div>' +
      '</details></div>';
  }

  // ---------- 工具条徽章 E1（四态；异常态是「按钮外唯一可见的原因」） ----------
  function presetBadgeText() {
    const g = presetById(state.genPresetId);
    const f = presetById(state.fndPresetId);
    const badG = !!(g && presetIssues(g).length);
    const badF = !!(f && presetIssues(f).length);
    if (badG || badF) {
      const broken = badG ? g : f;
      const miss = presetIssues(broken).map(i => presetToolLabel(i.id)).join('、');
      return {
        bad: true, text: '组合失效 · 点此修复',
        title: `组合「${broken.name}」引用的 ${miss} 已失效（可能已在设置里删除或停用）—— 点此直接修复`,
        fixId: broken.id
      };
    }
    if (!g && !f) {
      return { bad: true, text: '未配置组合 · 点此新建', title: '评审组合决定「谁来评审」—— 点此新建一个', fixId: '' };
    }
    if (g && f && g.id === f.id) {
      return {
        bad: false,
        text: `组合：<span class="nm">${esc(g.name)}</span> · ${esc(presetModeText(g))}`,
        title: `${g.name}　${presetSumText(g)}`,
        fixId: g.id
      };
    }
    // 两侧不同（U14 允许各自记忆）：两个名字各成一枚胶囊，**不能只显示其中一个**
    const one = (label, p) => `${label}：<span class="pname">${esc(p ? p.name : '未选')}</span>`;
    return {
      bad: false,
      text: one('说明', g) + '<span class="sep">｜</span>' + one('检查', f),
      title: `${g ? `说明：${g.name}（${presetSumText(g)}）` : '说明：未选'}　${f ? `检查：${f.name}（${presetSumText(f)}）` : '检查：未选'}`,
      fixId: (f || g) ? (f || g).id : ''
    };
  }
  function syncPresetBadge() {
    const el = $('presetBadge');
    if (!el) return;
    const t = presetBadgeText();
    el.innerHTML = t.text;
    el.classList.toggle('bad', !!t.bad);
    el.classList.remove('hidden');
    el.title = t.title || '';
    el.dataset.fixId = t.fixId || '';
    el.dataset.bad = t.bad ? '1' : '';
  }
  // 确认窗里的详述 + 直达动作：E1 徽章是主出口（按钮旁边），这里是「打开后补充细节」。
  // 空态时它是**弹窗内唯一那颗带完整文案的动作**（下拉已禁用、右侧「管理」已隐藏，不留第二个「新建」）。
  function renderPresetHint(kind, why) {
    const box = $(kind === 'explain' ? 'genPresetHint' : 'fndPresetHint');
    if (!box) return;
    if (!why) { box.className = 'hint'; box.textContent = ''; return; }
    const p = presetById(presetIdOf(kind));
    const noPreset = !(state.presets || []).length;
    const label = noPreset ? '新建组合' : (p && presetIssues(p).length ? '修复组合' : '管理组合');
    box.className = 'msg';
    box.textContent = why + ' ';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mini';
    b.textContent = label;
    b.dataset.presetOpen = kind === 'explain' ? 'explain' : 'check';
    // 是「失效 → 修复」这条路时，直达该组合的编辑视图（少一次点击，且第一眼就能看到哪里坏了）
    if (label === '修复组合' && p) b.dataset.presetEdit = p.id;
    box.appendChild(b);
  }

  // B1：**弹窗内**那颗「确认生成 / 开始检查」也要跟着组合状态走。
  // 只在弹窗外灰掉主按钮是不够的：用户在窗内把下拉切到失效组合时，这个按钮就在他眼前，
  // 不灰掉就会「点了才发现 400」。
  function syncCostGoState() {
    const el = $('btnCostGo');
    if (!el) return;
    const why = presetBlockReason('explain');
    if (why) {
      if (el.dataset.presetOrigTitle === undefined) el.dataset.presetOrigTitle = el.title || '';
      el.disabled = true;
      el.title = why;
    } else if (el.dataset.presetOrigTitle !== undefined) {
      el.title = el.dataset.presetOrigTitle;
      delete el.dataset.presetOrigTitle;
    }
    el.disabled = !!why || explainMissingIds?.length === 0;
  }

  // v2.19（T05）：确认按钮上直接写「多少钱 · 多少次请求」—— 用户点之前就能看到代价，
  // 不必回头读上面那块。估价还没回来（或失败）时保持原文案「确认生成」。
  // （lastCostBrief 的声明在 paintCost 上方，避免 TDZ）
  function syncCostGoLabel() {
    const el = $('btnCostGo');
    if (!el) return;
    const label = explainMissingIds ? '生成缺失部分（' + explainMissingIds.length + ' 处）' : '确认生成';
    if (!lastCostBrief) { el.textContent = label; return; }
    const bits = [`≈ ¥${lastCostBrief.cost}`];
    if (lastCostBrief.calls) bits.push(`${lastCostBrief.calls} 次请求`);
    el.textContent = `${label}（${bits.join(' · ')}）`;
  }

  // 主按钮的可用性：没有可用组合 / 选中的组合失效 → 置灰（原因写在徽章上，见 syncActionAvailability）
  function presetBlockReason(kind) {
    const p = presetById(presetIdOf(kind));
    if (!p) return (state.presets || []).length ? `请先选择一个评审组合（${kind === 'explain' ? '说明' : '检查'}）` : '还没有评审组合 —— 先到「评审组合」建一个';
    if (presetIssues(p).length) return `组合「${p.name}」引用的工具已失效 —— 点工具条上的「组合失效 · 点此修复」`;
    return '';
  }

  // ---------- 管理页：列表 / 编辑两个视图 ----------
  function openPresetManager(opts) {
    const o = opts || {};
    state.presetFocusId = o.focusId || '';
    state.presetOrigin = o.origin || '';
    state.presetNote = '';
    if (!state.presetsLoaded) {
      // 先 await 再渲染：避免「空下拉 / 空列表」闪一下
      loadPresets().then(() => openPresetManagerView(o));
      return;
    }
    openPresetManagerView(o);
  }
  function openPresetManagerView(o) {
    const opts = o || {};
    openModal($('presetMask'));
    if (opts.view === 'edit' && opts.focusId) {
      const p = presetById(opts.focusId);
      if (p) { renderPresetForm(p); return; }
    }
    if (opts.create) { renderPresetForm(null, opts.team ? 'team' : 'personal'); return; }
    renderPresetList();
  }
  function renderPresetList() {
    $('presetTitle').textContent = '评审组合';
    $('presetListView').classList.remove('hidden');
    $('presetEditView').classList.add('hidden');
    const box = $('presetList');
    const list = state.presets || [];
    // 空态：只有一颗 primary（顶部「新建组合」隐藏）—— 一屏不能有两个「新建」
    if (!list.length) {
      $('btnPresetNew').classList.add('hidden');
      const noTool = !toolCatalog().some(t => t.usable);
      box.innerHTML = '<div class="empty">还没有评审组合</div>' +
        '<p class="hint" style="text-align:center">' + (noTool
          ? '还没有可用的模型 —— 评审组合要引用模型 / agent，先去「设置 → 模型与 Agent」加一个。'
          : '评审组合决定「谁来评审」。建一个之后才能生成说明 / 检查。') + '</p>' +
        '<div class="modal-actions" style="justify-content:center">' + (noTool
          ? '<button id="btnPresetGotoSettings" class="mini" type="button">打开设置</button>'
          : '<button id="btnPresetEmptyCreate" class="primary" type="button">按当前配置创建组合</button>') + '</div>';
      const go = $('btnPresetGotoSettings');
      if (go) go.addEventListener('click', () => $('btnSettings').click());
      const mk = $('btnPresetEmptyCreate');
      if (mk) mk.addEventListener('click', () => renderPresetForm(null));
      return;
    }
    $('btnPresetNew').classList.remove('hidden');
    const rows = [];
    const pending = state.presetDelArmed;
    if (state.presetSeedNote) rows.push(`<p class="hint">${esc(state.presetSeedNote)}</p>`);
    const rowOf = (p) => {
      const issues = presetIssues(p);
      const isTeam = p.scope === 'team';
      const acts = p.canEdit
        ? (pending === p.id
          ? `<span class="acts"><span class="hint" style="margin:0">${isTeam ? '确认删除? 团队组合，全员受影响' : '确认删除?'}</span>` +
            `<button class="mini danger" type="button" data-preset-del="${esc(p.id)}">是</button>` +
            '<button class="mini" type="button" data-preset-undel="1">否</button></span>'
          : `<span class="acts"><button class="mini" type="button" data-preset-edit="${esc(p.id)}">编辑</button>` +
            `<button class="mini danger" type="button" data-preset-del="${esc(p.id)}">删除</button></span>`)
        : '<span class="acts"><span class="tool-kind" title="团队组合仅管理员可修改">只读</span></span>';
      return `<div class="preset-row${issues.length ? ' bad' : ''}${p.id === state.presetFocusId ? ' sel' : ''}" data-preset-row="${esc(p.id)}">` +
        `<div class="hd"><span class="nm" title="${esc(p.name)}">${esc(p.name)}</span>` +
        `<span class="${isTeam ? 'tool-main' : 'tool-kind'}">${isTeam ? '团队' : '个人'}</span>` +
        (p.id === state.presetSeedId ? '<span class="tool-kind" title="首次打开时按你的现有设置自动创建，可改名或删掉">首次自动创建</span>' : '') +
        (issues.length ? `<span class="tool-kind bad">引用失效 ${issues.length}</span>` : '') +
        acts + '</div>' +
        `<div class="sum">${esc(presetSumText(p))}</div>` +
        (issues.length
          ? `<div class="sum"><b>缺失：</b>${issues.map(i => `${esc(presetToolLabel(i.id))}（${i.kind === 'agent' ? '本地 agent' : '模型'} · 已删除）`).join('、')}</div>`
          : '') +
        `<div class="pid" title="组合 ID（重名时用它指认）">${esc(p.id)}</div>` +
        '</div>';
    };
    const teams = list.filter(p => p.scope === 'team');
    const mine = list.filter(p => p.scope !== 'team');
    if (state.presetNote) rows.push(`<p class="hint">${esc(state.presetNote)}</p>`);
    // 团队组合为 0 时不渲染空标题，只留一行占位 —— 让非管理员知道「这个分类存在、只是还没有」，
    // 而不是以为产品只有个人组合（评估建议 23）
    if (teams.length) {
      rows.push('<div class="sec-title">团队组合（' + teams.length + '）</div>');
      teams.forEach(p => rows.push(rowOf(p)));
    } else {
      rows.push('<p class="hint">还没有团队组合。团队组合对所有人可用，仅管理员可修改。</p>');
    }
    rows.push('<div class="sec-title">我的组合（' + mine.length + '）</div>');
    if (!mine.length) rows.push('<p class="hint">还没有个人组合。个人组合只有你自己可见。</p>');
    else mine.forEach(p => rows.push(rowOf(p)));
    box.innerHTML = rows.join('');
    if (state.presetFocusId) {
      const el = box.querySelector(`[data-preset-row="${state.presetFocusId}"]`);
      if (el) { el.classList.add('sel'); setTimeout(() => el.classList.remove('sel'), 2000); }
      state.presetFocusId = '';
    }
    // v2.19（T03b）：设置页的 ② 是同一份数据的第二个视图 —— 组合管理页里增删改后，
    // 底下那张表必须立刻跟着变（否则用户关掉管理页会看到一份过期的组合列表）。
    if ($('settingsMask') && !$('settingsMask').classList.contains('hidden')) renderSetPresetList();
  }

  // 编辑视图的草稿 → 打开时留一份快照用于 dirty 判定
  function renderPresetForm(p, scope = 'personal') {
    $('presetTitle').textContent = p ? '编辑组合' : '新建组合';
    $('presetListView').classList.add('hidden');
    $('presetEditView').classList.remove('hidden');
    state.presetForm = {
      id: p ? p.id : '',
      name: p ? p.name : '',
      scope: p ? p.scope : scope,
      models: p ? presetModels(p).slice() : [],
      agents: p ? presetAgents(p) : [].slice(),
      viaAgent: p ? !!p.viaAgent : !!(settingsCache && settingsCache.viaAgent),
      arbitrator: p ? !!p.arbitrator : false,
      canEdit: p ? !!p.canEdit : true
    };
    state.presetFormOrig = JSON.stringify(state.presetForm);
    $('presetName').value = state.presetForm.name;
    $('presetName').classList.remove('bad');
    $('presetNameMsg').textContent = '';
    $('presetToolsMsg').textContent = '';
    $('presetFormMsg').textContent = '';
    $('presetFormMsg').className = 'hint';
    // 非 admin 时「团队」不可选（禁用即拦住，不需要额外校验）
    const isAdmin = ['admin', 'owner'].includes(String((state.user && state.user.role) || (state.authEnabled ? '' : 'owner')));
    const teamOpt = $('presetScope').querySelector('option[value="team"]');
    if (teamOpt) {
      teamOpt.disabled = !isAdmin;
      teamOpt.title = isAdmin ? '' : '需要管理员权限';
    }
    $('presetScope').value = state.presetForm.scope === 'team' && !isAdmin ? 'personal' : state.presetForm.scope;
    state.presetForm.scope = $('presetScope').value;
    $('presetTeamChip').classList.toggle('hidden', state.presetForm.scope !== 'team');
    $('chkViaAgent').checked = state.presetForm.viaAgent;
    $('chkArbitrator').checked = state.presetForm.arbitrator;
    // 「删除组合」只在编辑一个已存在、且我有权改的组合时出现（动态创建，带原生确认）
    const acts = $('presetEditView').querySelector('.preset-actions');
    const oldDel = $('btnPresetDelete');
    if (oldDel) oldDel.remove();
    if (p && state.presetForm.canEdit) {
      const del = document.createElement('button');
      del.id = 'btnPresetDelete';
      del.type = 'button';
      del.className = 'ghost danger';
      del.textContent = '删除组合';
      del.addEventListener('click', onPresetDeleteClick);
      acts.appendChild(del);
    }
    renderPresetPicksOrdered();
    syncPresetFormBits();
  }

  // 勾选区两段渲染（B3）：已选段按 ids 顺序带 ①②③…（**顺序 = 执行顺序**，一眼可见），未选段按 catalog 顺序。
  // v2.19（T05）：不再有「第 4 颗起仅检查」「第 3/4 分隔线」—— 说明侧不再只取前 3，勾上就是全跑。
  const PRESET_SEQ = ['①', '②', '③', '④', '⑤', '⑥'];
  function presetPickChip(t, on, opts) {
    const o = opts || {};
    const seq = o.seq ? `<span class="preset-seq">${PRESET_SEQ[o.seq - 1] || String(o.seq)}</span>` : '';
    // v2.19（T05）：「仅检查」这一档已不存在（说明侧不再截断），只剩失效标记
    const onlyCheck = o.bad ? '<span class="tool-kind bad">已失效</span>' : '';
    return `<label class="kb-toggle tool-pick${on ? ' on' : ''}${o.off ? ' off' : ''}${o.bad ? ' bad' : ''}" title="${esc(o.title || '')}">` +
      `<input type="checkbox" data-preset-pick="${esc(t.id)}" ${on ? 'checked' : ''} ${o.off ? 'disabled' : ''}>` +
      `${seq}<span>${esc(t.name)}</span><span class="tool-kind">${TOOL_KIND_LABEL[t.kind]}</span>${onlyCheck}</label>`;
  }
  function renderPresetPicksOrdered() {
    const f = state.presetForm;
    if (!f) return;
    const cat = toolCatalog();
    const byId = new Map(cat.map(t => [t.id, t]));
    const selIds = f.models.concat(f.agents);          // 顺序即「前 3」的判据（与后端同源）
    const total = selIds.length;
    const full = total >= TOOL_PICK_MAX.check;
    const max = TOOL_PICK_MAX.check;
    // B2：**归属看 f.models / f.agents，不看工具池**。失效的 id 不在池里，
    // 原来用 `byId.get(id) || {kind}` 兜底会把它错放进 agent 组、序号也跟着重复。
    const selModel = new Set(f.models);
    const selAgent = new Set(f.agents);
    const isLive = (id) => { const t = byId.get(id); return !!t && !!t.usable; };
    const missing = selIds.filter(id => !isLive(id));
    // 序号按 all 顺序统一编号（模型在前、agent 在后），不分组重复
    const seqOf = new Map(selIds.map((id, i) => [id, i + 1]));
    let splitUsed = false;
    const renderGroup = (kind) => {
      const selSet = kind === 'model' ? selModel : selAgent;
      const selKind = selIds.filter(id => selSet.has(id));
      const unsel = cat.filter(t => t.kind === kind && !selSet.has(t.id));
      const rows = [];
      selKind.forEach(id => {
        const known = byId.get(id);
        const usable = isLive(id);
        const seq = seqOf.get(id) || 0;
        if (!usable) {
          // 失效项：标红、写清「已失效」，别让它长得跟正常项一样
          rows.push(presetPickChip({ id, name: (known && known.name) || id, kind }, true, {
            seq, bad: true, off: false,
            title: `第 ${seq} 顺位：这个工具已失效（可能已在「设置 → 模型与 Agent」里删除或停用）—— 去掉它或换成可用工具后才能保存`
          }));
          return;
        }
        rows.push(presetPickChip(known, true, {
          seq,
          // v2.19（T05）：每个勾上的工具都同时参与「说明」与「检查」，不再有「仅检查」这一档
          title: `第 ${seq} 位：AI 说明与 AI 检查都会用它`
        }));
      });
      if (unsel.length) {
        rows.push('<div class="preset-split"><span class="hint" style="margin:0">未选</span></div>');
        unsel.forEach(t => rows.push(presetPickChip(t, false, {
          off: !t.usable || full,
          title: pickTitle(t, false, full, max)
        })));
      }
      return rows.join('') || '<span class="hint">设置里没有可用的' + TOOL_KIND_LABEL[kind] + '</span>';
    };
    $('presetModelPicks').innerHTML = renderGroup('model');
    $('presetAgentPicks').innerHTML = renderGroup('agent');
    // 分组标题右侧「已选 N / 6」：分母恒为总上限，不按组拆
    const nModel = f.models.length;
    const nAgent = f.agents.length;
    const cnt = (el, n) => {
      const box = $(el);
      if (!box) return;
      // 分子是**本组**数，分母是**总上限** —— 写明「本组」避免读成 n/6 是同组上限
      box.textContent = `　本组 ${n} · 总计 ${total} / ${max}${total >= max ? '（已达上限）' : ''}`;
      box.classList.toggle('full', total >= max);
    };
    cnt('presetModelCount', nModel);
    cnt('presetAgentCount', nAgent);
    // P1：有失效项时「保存」必须灰掉 —— 否则点了必然 400，而页面顶部还写着「才能保存」，自相矛盾
    const saveBtn = $('btnPresetSave');
    if (saveBtn) {
      saveBtn.disabled = missing.length > 0;
      saveBtn.title = missing.length ? `有 ${missing.length} 项引用已失效，去掉后才能保存` : '';
    }
    if (missing.length) {
      $('presetToolsMsg').textContent = `有 ${missing.length} 项引用已失效，去掉它们或换成可用工具后才能保存。`;
    } else if (/引用已失效/.test($('presetToolsMsg').textContent || '')) {
      $('presetToolsMsg').textContent = '';
    }
    // 顶部失效提示条（B2）：编辑页第一眼就能看出「哪里坏了、为什么现在存不了」
    const banner = $('presetStaleBanner');
    if (banner) {
      if (missing.length) {
        banner.classList.remove('hidden');
        const labels = missing.map(id => (byId.get(id) || {}).name || id);
        banner.textContent = `引用的 ${labels.join('、')} 已失效（可能已在「设置 → 模型与 Agent」里删除或停用）—— `
          + '去掉它们或换成可用工具后才能保存。';
      } else {
        banner.classList.add('hidden');
        banner.textContent = '';
      }
    }
    // 只此一条常驻说明：上限（防呆 20）/ 当前数量 / 顺序规则 / >4 的成本提醒
    // v2.19（T05）：不再写「前 3 个用于说明，其余仅检查」—— 勾了几个就全跑。
    const bulk = total > BULK_SOFT
      ? `超过 ${BULK_SOFT} 个后费用与时长会明显放大（保存时会让你确认一次）；`
      : '';
    const head = `一个组合最多 ${max} 个工具${total ? `（现在 ${total} 个）` : ''}；`
      + bulk
      + '顺序 = 模型在前、Agent 在后（想调整就取消再勾，勾上的会排到队尾）；这些工具都会同时参与 AI 说明与 AI 检查。';
    $('presetToolsHint').textContent = head;
    syncPresetFormBits();
  }
  // 开关区与提示（仲裁只在 >=2 模型时出现；<2 时自动收起并清位）
  function syncPresetFormBits() {
    const f = state.presetForm;
    if (!f) return;
    const nModel = f.models.length;
    const arbAllowed = nModel >= 2;
    if (!arbAllowed && f.arbitrator) { f.arbitrator = false; $('chkArbitrator').checked = false; }
    $('lblChkArbitrator').classList.toggle('hidden', !arbAllowed);
    $('presetArbHint').textContent = arbAllowed
      ? (f.arbitrator ? '并行多模型时，近似重复的发现会由组合里指定的工具终审合并。' : '')
      : '勾选 2 个及以上模型后可启用仲裁。';
    $('presetViaAgentHint').textContent = f.agents.length
      ? '选中的 Agent 参与撰写说明。勾选流程图时，由选中的第一条 Agent 生成。'
      : '要生成流程图，请给组合添加一个本地 Agent。';
    $('presetTeamChip').classList.toggle('hidden', f.scope !== 'team');
  }

  // dirty 判定：任一字段与打开时快照不同；**空表单不算 dirty**（新建后什么都没填就 Esc 应当直接关）
  function isPresetFormDirty() {
    const f = state.presetForm;
    if (!f || !state.presetFormOrig) return false;
    if (!f.name && !f.models.length && !f.agents.length && !f.viaAgent && !f.arbitrator && f.scope === 'personal') return false;
    return JSON.stringify(f) !== state.presetFormOrig;
  }

  // 保存：前后端字段口径一致；错误按 #presetNameMsg / #presetScope / #presetToolsMsg 定位
  async function savePresetForm() {
    const f = state.presetForm;
    if (!f) return;
    const name = String($('presetName').value || '').trim();
    $('presetName').classList.remove('bad');
    $('presetNameMsg').textContent = '';
    $('presetToolsMsg').textContent = '';
    $('presetFormMsg').textContent = '';
    $('presetFormMsg').className = 'hint';
    if (!name) {
      $('presetName').classList.add('bad');
      $('presetNameMsg').textContent = '组合名称必填（1~40 字）';
      try { $('presetName').focus(); } catch (e) { /* 忽略 */ }
      return;
    }
    if (!f.models.length && !f.agents.length) {
      $('presetToolsMsg').textContent = '至少选一个模型或本地 agent';
      return;
    }
    // P1 兜底：有失效引用时不提交（按钮已置灰，这里防程序化触发）
    const live = new Set(toolCatalog().filter(t => t.usable).map(t => t.id));
    const staleIds = f.models.concat(f.agents).filter(id => !live.has(id));
    if (staleIds.length) {
      $('presetToolsMsg').textContent = `有 ${staleIds.length} 项引用已失效，去掉它们或换成可用工具后才能保存。`;
      return;
    }
    // v2.19（T05）：>4 个工具的**就地确认**（不弹新窗、不打断编辑）
    //   第一次点「保存」只把确认条写出来并改按钮文案；再点一次才真保存。
    const totalNow = f.models.length + f.agents.length;
    if (totalNow > BULK_SOFT && !state.bulkConfirmed) {
      state.bulkConfirmed = true;
      const pv = presetBulkPreview();
      $('presetToolsMsg').className = 'msg';
      $('presetToolsMsg').textContent = '';
      const bar = $('presetBulkConfirm');
      if (bar) {
        bar.classList.remove('hidden');
        bar.innerHTML = '<span class="ico">⚠</span><span>' + esc(bulkBarText(pv) || `${totalNow} 个工具`) +
          ' —— 再点一次「确认保存」就生效。</span>';
      }
      const btn0 = $('btnPresetSave');
      if (btn0) btn0.textContent = `确认保存（${totalNow} 个）`;
      return;
    }
    const body = {
      name, scope: f.scope, models: f.models.slice(), agents: f.agents.slice(),
      viaAgent: !!f.viaAgent, arbitrator: !!f.arbitrator
    };
    if (f.id) body.id = f.id;
    const btn = $('btnPresetSave');
    btn.disabled = true;
    const wasNew = !f.id;
    const origin = state.presetOrigin;
    try {
      const r = await api('/api/presets/save', body);
      await loadPresets(true);
      const saved = (r && r.preset) || presetById(f.id) || null;
      if (r && r.normalized && r.normalized.arbitrator === false) {
        // 服务端改写要说出来（不静默改写）
        f.arbitrator = false;
      }
      // 保存成功后回列表视图并把这一行高亮 2s（toast 单槽：只发一条）
      state.presetForm = null;
      state.presetFormOrig = null;
      state.presetDiscardArmed = false;
      state.presetFocusId = saved ? saved.id : '';
      renderPresetList();
      if (saved) toast(saved.scope === 'team' ? '已保存，团队全员生效' : `已保存「${saved.name}」`);
      else toast('已保存');
      // 新记的组合自动选中到「打开管理页的那个入口」（用户刚建完就想用它）
      if (saved && wasNew && origin) setPresetId(origin, saved.id);
      refreshPresetPickers();
    } catch (e) {
      const d = (e && e.data) || {};
      const msg = (e && e.message) || '保存失败';
      if (d.field === 'name') { $('presetName').classList.add('bad'); $('presetNameMsg').textContent = msg; try { $('presetName').focus(); } catch (e2) { /* 忽略 */ } }
      else if (d.field === 'models' || d.field === 'agents') { $('presetToolsMsg').textContent = msg; }
      else if (d.field === 'scope') { $('presetFormMsg').className = 'msg'; $('presetFormMsg').textContent = msg; }
      else { $('presetFormMsg').className = 'msg'; $('presetFormMsg').textContent = msg; }
    } finally {
      btn.disabled = false;
      // 无论成功失败都复位「批量确认」态：下一次保存重新走一遍提示
      state.bulkConfirmed = false;
      btn.textContent = '保存';
      const bar = $('presetBulkConfirm');
      if (bar) { bar.classList.add('hidden'); bar.innerHTML = ''; }
    }
  }

  // 删除：行内二次态（3 秒回退），按 scope 分支文案；删除后选中项走三级回落
  async function deletePreset(id) {
    const p = presetById(id);
    if (!p) return;
    try {
      await api('/api/presets/delete', { id });
    } catch (e) {
      toast((e && e.message) || '删除失败');
      state.presetDelArmed = '';
      renderPresetList();
      return;
    }
    state.presetDelArmed = '';
    const wasTeam = p.scope === 'team';
    await loadPresets(true);
    if (state.genPresetId === id) setPresetId('explain', '');
    if (state.fndPresetId === id) setPresetId('check', '');
    state.presetFocusId = '';
    renderPresetList();
    refreshPresetPickers();
    toast(wasTeam ? '已删除，团队全员不再看到它' : '已删除');
  }

  // 两个入口（生成 / 检查确认窗）一起重画：下拉 + 摘要 + 警示 + 徽章 + 估算
  function refreshPresetPickers() {
    renderPresetPicker('explain');
    renderPresetPicker('check');
    renderPresetSummary('explain');
    renderPresetSummary('check');
    renderPresetWarn();
    syncActionAvailability();
    refreshFoldLabels();
    if ($('costMask') && !$('costMask').classList.contains('hidden')) { syncFcRow(); syncCostGoState(); refreshCostEstimate(); }
    if ($('fndGoMask') && !$('fndGoMask').classList.contains('hidden')) refreshFndEstimate();
  }

  // 说明侧到底会不会有 agent 深读（流程图前置）。
  // v2.19（T05）：顺位概念消失 —— 说明侧不再只取前 3，所以只要「组合里有 agent」就成立。
  // v2.22.8：不再要求 viaAgent。viaAgent 只决定走不走整窗深读；组合里同时有模型时会走
  // 「逐处择优」，agent 照样逐处深读 —— 旧判据把这种最常见组合判成「不能画流程图」，
  // 而引擎那边又因为 viaAgent 为假不画，两头一致地静默失败。现在统一为「有 agent 即可」。
  function presetHasAgentDeepRead(p) {
    return !!(p && presetAgents(p).length);
  }
  function hasAgentPick() { return presetHasAgentDeepRead(presetById(state.genPresetId)); }
  function currentMode() {
    const p = presetById(state.genPresetId);
    const m = p ? presetModels(p).length : 0;
    return (m === 0 && p && presetAgents(p).length) ? 'agent' : 'model';
  }
  function syncFndGoEnabled() {
    const p = presetById(state.fndPresetId);
    const blocked = !p || presetIssues(p).length > 0;
    $('btnFndGo').disabled = blocked || state.fndHasFiles === false;
  }
  async function refreshModelCount() {
    try {
      const s = await api('/api/settings');
      cacheToolSettings(s);
      // v2.19（T03b）：整池视图（含默认那条），不再「1 + 副模型数」
      state.reviewModelCount = (s.poolModels || []).filter(m => m.enabled !== false).length;
      state.reviewAgentCount = (s.poolAgents || []).filter(a => a.enabled !== false).length;
    } catch (e) { state.reviewModelCount = 0; state.reviewAgentCount = 0; }
    if (state.presetsLoaded) syncPresetBadge();
  }

  // 顶栏提示：当前是否走本地 agent
  async function refreshAgentBadge() {
    try {
      const s = await api('/api/settings');
      cacheToolSettings(s);
      state.agentEnabled = !!s.agentEnabled;
      state.benchEnabled = !!s.benchEnabled; // v2.8.0：评测台入口跟随开关
    } catch (e) { state.agentEnabled = false; }
    const b = $('agentBadge');
    if (b) b.classList.toggle('hidden', !state.agentEnabled);
    syncBenchEntry();
  }

  // ================= v2 新增：主题 / 评审发现 / 一键报告 =================

  // ---------- 明暗双主题（跟随系统 + 手动切换 + 记忆） ----------
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('crv_theme', t); } catch (e) { /* 忽略 */ }
    const b = $('btnTheme');
    if (b) b.textContent = t === 'dark' ? '浅色' : '深色';
  }
  (function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('crv_theme'); } catch (e) { /* 忽略 */ }
    const prefersDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    applyTheme(saved || (prefersDark ? 'dark' : 'light'));
    $('btnTheme').addEventListener('click', () => {
      applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
  })();

  // ---------- AI 评审发现：生成 ----------
  $('btnFindings').addEventListener('click', doFindings);

  // v2.9.0：检查确认窗（估算 + 本次文件过滤，预填设置默认，只影响本次）
  function fndSkipParams() {
    return { skipDirs: $('txtFndSkipDirs').value.trim(), skipNonCode: $('chkFndSkipNonCode').checked };
  }
  // v2.18：检查形态由所选组合推导（后端 deriveMode 与 detector 的 effectiveMode 同源），
  // 前端只做展示口径；不再有「段控三档」这个第二真相。
  function currentFindingsMode() {
    const p = presetById(state.fndPresetId);
    if (!p) return 'single';
    const m = presetModels(p).length;
    const a = presetAgents(p).length;
    if (!m) return 'agent';
    return (m + a > 1) ? 'parallel' : 'single';
  }
  function fndPresetParam() {
    return state.fndPresetId ? { preset: state.fndPresetId } : {};
  }
  // 多选是连点的：每次勾选都会重估算，早发的请求可能后到 —— 用序号丢弃过期结果，
  // 否则取消勾选后数字可能被上一次（勾着时）的响应又盖回去。
  let fndEstSeq = 0;
  let fndMissingIds = null;
  async function refreshFndEstimate() {
    const seq = ++fndEstSeq;
    const skip = fndSkipParams();
    const missingHint = $('fndMissingHint');
    const bodyEl = $('fndGoBody');
    if (missingHint) missingHint.textContent = '';
    if (bodyEl) bodyEl.classList.remove('hidden');
    fndMissingIds = $('fndMissing').checked ? missingHunkIds('findings', skip) : null;
    const mode = currentFindingsMode();
    const mrParam = mrPayload();
    // 组合失效 / 没选组合时不发估算（服务端会 400 PRESET_STALE；这里先给出同一句原因）
    const why = presetBlockReason('check');
    if (why) {
      $('fndGoBody').innerHTML = `<div>${esc(why)}</div>`;
      renderPresetHint('check', why);
      state.fndHasFiles = null;
      syncFndGoEnabled();
      return;
    }
    if (fndMissingIds?.length === 0) {
      if (bodyEl) { bodyEl.textContent = ''; bodyEl.classList.add('hidden'); }
      if (missingHint) missingHint.textContent = missingScopeMessage('当前范围有 0 处需要补检查。');
      $('fndSkipNote').textContent = '';
      state.fndHasFiles = false;
      syncFndGoEnabled();
      return;
    }
    state.fndHasFiles = false;
    syncFndGoEnabled();
    try {
      const est = await api('/api/estimate', {
        repo: state.repo, base: state.base, target: state.target,
        useKb: state.useKb, kind: 'findings', mr: mrParam, ...skip, ...fndPresetParam(),
        ...(fndMissingIds ? { hunkIds: fndMissingIds } : {})
      });
      if (seq !== fndEstSeq) return;
      const who = mode === 'agent'
        ? ` · 本地 agent ×${est.agentCount || 1}（本机 CLI 计费）`
        : mode === 'parallel'
          ? ` · ${est.modelCount || state.reviewModelCount} 个模型并行${est.agentCount ? ` + 本地 agent ×${est.agentCount}（按本机 CLI 计费）` : ''}`
          : '';
      $('fndGoBody').innerHTML = est.fileCount ? (
        `<div>文件数：<b>${est.fileCount}</b> · 改动处：<b>${est.totalHunks}</b>${who}</div>` +
        `<div>预估输入：<b>${fmtTok(est.totalIn)}</b> token · 预估输出：<b>${fmtTok(est.totalOut)}</b> token</div>` +
        `<div>预估费用：<b>≈ ¥${est.estCost}</b>${mode === 'agent' ? '（agent 按本机 CLI 计费，此处仅模型等价参考）' : ''}</div>`
      ) : '<div>过滤后没有可检查的文件。</div>';
      $('fndSkipNote').textContent = est.skipNote || '';
      state.fndHasFiles = !!est.fileCount;
    } catch (e) {
      if (seq !== fndEstSeq) return;
      $('fndGoBody').innerHTML = `<div>${esc(e.message)}</div>`;
      state.fndHasFiles = false;
    }
    syncFndGoEnabled();
  }
  $('fndMissing').addEventListener('change', refreshFndEstimate);
  $('chkFndSkipNonCode').addEventListener('change', () => {
    if (prefsState.repo) postPrefs({ skipNonCode: !!$('chkFndSkipNonCode').checked });
    refreshFndEstimate();
  });
  $('txtFndSkipDirs').addEventListener('change', () => {
    writeSkipMem(state.repo, parseDirText($('txtFndSkipDirs').value));
    resyncSkipView();                   // v2.14.3：排除清单改了，左右两侧立刻同步
    refreshFndEstimate();
  });
  $('btnFndCancel').addEventListener('click', () => closeModal($('fndGoMask')));

  // v2.18：评审器快捷动作（全选 / 仅模型 / 仅 Agent / 恢复项目默认）随勾选胶囊一起删除 ——
  // 「谁来评审」现在只在「评审组合」管理页里编辑（唯一勾选工具的地方）。

  // v2.16.0：把「组一次检查请求体」与「提交并处理分支握手/占用」抽出来，
  // 让确认窗与失败面板的「重试这 N 个文件」走**同一条**链路（只是多带一个 paths）。
  // extra 里目前用到：intent（本次改动背景）、paths（只检查这些文件）。
  function findingsRunBody(extra) {
    const mrParam = mrPayload();
    const skip = fndSkipParams();
    // v2.18：传组合 = 接管 tools / mode / arbitrator；请求体里不再出现这三个键
    return Object.assign({
      repo: state.repo, base: state.base, target: state.target, key: state.key,
      useKb: state.useKb, confirmCost: true, mr: mrParam,
      skipDirs: skip.skipDirs, skipNonCode: skip.skipNonCode,
      // v2.15.47：检查完自动复核「证据不足」的发现（评审栏开关，默认开）
      autoVerify: !!(($('autoVerify') || {}).checked)
    }, fndPresetParam(), extra || {});
  }
  // body 里已经带 confirmCost（成本已在确认窗或用户点重试时确认过）；
  // 分支缺失（needKbBranch）与已有任务占用（activeJob）都由这里统一接住。
  async function submitFindingsRun(body, mode) {
    const generation = reviewGeneration;
    const submit = async (kbBranchPlan, extra) => {
      try {
        const payload = Object.assign({}, body,
          kbBranchPlan ? { kbBranchPlan } : {}, extra || {});
        const r = await api('/api/findings/generate', payload);
        if (generation !== reviewGeneration) return;
        if (r.noTask) { toast(r.message); return; }
        if (r.scopeChanged) {
          toast(r.message);
          await doFindings(true);
          return;
        }
        // v2.15.4：这份评审已有任务在跑 → 让用户决定
        if (r && r.activeJob) {
          openBusyModal(r.activeJob, { replace: () => submit(kbBranchPlan, Object.assign({}, extra, { replaceActive: true })) });
          return;
        }
        if (r && r.needKbBranch) { openKbBranchModal(r.needKbBranch, submit); return; }
        if (r.needConfirm) { toast('成本确认未通过，请重试'); return; }
        if (!r || !r.jobId) { toast('提交失败：服务端没有返回任务号'); return; }
        // 新一轮检查已真正开始 → 上一轮的失败摘要面板收起（账目等这一轮结束时再更新）
        state.fndFail = null;
        renderFindingsFailurePanel();
        pollJob(r.jobId, mode === 'agent' ? '本地 agent 检查' : '评审发现检查');
      } catch (e) { toast(e.message); }
    };
    await submit(null);
  }

  $('btnFndGo').addEventListener('click', () => {
    // v2.18：没有可用组合 / 组合失效时不提交（按钮本来也禁用了，这里再兜一道并给可见原因）
    const why = presetBlockReason('check');
    if (why) { renderPresetHint('check', why); return; }
    // v2.12.1：同样先确认「没填背景」；取消可回到本确认窗继续填
    confirmIntentOrRun('fnd', async () => {
      const intent = ($('fndIntent').value || '').trim();   // v2.10.0：关窗前取走
      writeIntentMem(state.repo, state.base, state.target, intent);
      const mode = currentFindingsMode();
      // v2.18：记住这次选的组合（检查侧独立记忆；写失败不阻断检查）
      if ($('chkFndRemember').checked && state.fndPresetId) presetMemWrite('check', state.fndPresetId);
      closeModal($('fndGoMask'));
      if (fndMissingIds?.length === 0) { toast(missingScopeMessage('当前范围有 0 处需要补检查。')); return; }
      await submitFindingsRun(findingsRunBody({ intent, ...(fndMissingIds ? {
        hunkIds: fndMissingIds, missingOnly: true,
        ...(state.fndFail ? { failedPaths: state.fndFail.paths, failureAt: state.fndFail.at, failedHunkIds: state.fndFail.hunkIds } : {})
      } : {}) }), mode);
    });
  });

  async function doFindings(missing) {
    if (!state.key) return;
    const generation = reviewGeneration;
    await refreshStore();
    if (generation !== reviewGeneration) return;
    $('fndMissing').checked = missing === true;
    // 预填设置默认，再拉估算开确认窗（过滤控件变更会实时重估）
    // v2.19（T03b）：与生成侧同一份「本仓库偏好」（服务端 prefs）
    $('chkFndSkipNonCode').checked = fcPrefsBool('skipNonCode');
    $('txtFndSkipDirs').value = readSkipMem(state.repo).join(', ');
    syncSkipMemChip('fndSkipMemChip');
    // v2.10.0：预填上次填过的「本次改动背景」
    $('fndIntent').value = String((state.store && state.store.meta && state.store.meta.intent)
      || readIntentMem(state.repo, state.base, state.target) || '');
    syncIntentCount('fndIntent', 'fndIntentCount');
    $('fndSkipNote').textContent = '';
    $('fndGoBody').innerHTML = '<div>估算中…</div>';
    $('fndDefaultChip').classList.add('hidden');
    $('chkFndRemember').checked = true;
    state.fndHasFiles = null;
    // v2.18：与生成侧同构 —— 先 await 一次组合列表（避免空下拉闪一下），再渲染下拉 + 摘要
    if (!state.presetsLoaded) await loadPresets();
    openModal($('fndGoMask'));
    renderPresetPicker('check');
    renderPresetSummary('check');
    const memId = presetMemRead('check');
    $('fndDefaultChip').classList.toggle('hidden', !(memId && state.fndPresetId === memId));
    renderPresetHint('check', presetBlockReason('check'));
    syncFndGoEnabled();
    await refreshFndEstimate();
  }

  // ---------- AI 评审发现：面板 ----------
  $('btnFindingsPanel').addEventListener('click', () => {
    renderFindingsPanel();
    openModal($('findingsMask'));
  });
  $('btnFindingsClose').addEventListener('click', () => closeModal($('findingsMask')));

  // ---------- v2.15.22：发现详情面板的按钮绑定 ----------
  // 复核/采纳/驳回都走「对人负责」的现有接口；复核是同步慢操作，按钮期间禁用防重复点。
  $('fdClose').addEventListener('click', () => closeModal($('fdMask')));
  $('fdDone').addEventListener('click', () => closeModal($('fdMask')));
  $('fdVerify').addEventListener('click', fdVerifyOne);
  // v2.28：复核能力预检 —— 让「这次能取证还是只有逻辑推断」在点复核之前就说清楚。
  // 打开详情时自动探测一次（结果缓存 60 秒，不给服务端添麻烦），也可手动点「测试能力」重测。
  let fdCapAt = 0;
  let fdCapRequest = 0;
  let fdCapRepo = null;
  const FD_CAP_TEXT = {
    connected: '桥接已连通',
    degraded: '将降级·无法取证',
    logic_only: '仅逻辑审阅',
    unknown: '未探测'
  };
  async function fdLoadCapability(force) {
    const badge = $('fdCapBadge');
    if (!badge) return;
    const repo = state.repo || '';
    if (!force && fdCapRepo === repo && Date.now() - fdCapAt < 60000) return;   // 60 秒内不重复探
    fdCapRepo = repo;
    const request = ++fdCapRequest;
    fdCapAt = Date.now();
    badge.dataset.cap = 'unknown';
    badge.textContent = '探测中…';
    badge.title = '正在检查当前复核方是否可用';
    let r = null;
    try {
      r = await api('/api/findings/verify/capability?repo=' + encodeURIComponent(repo));
    } catch (e) {
      if (request !== fdCapRequest) return;
      badge.dataset.cap = 'unknown';
      badge.textContent = '探测失败';
      badge.title = '探测请求失败：' + String((e && e.message) || e);
      return;
    }
    if (request !== fdCapRequest) return;
    const cap = (r && r.capability) || 'unknown';
    badge.dataset.cap = cap;
    badge.textContent = FD_CAP_TEXT[cap] || '未知';
    // 悬停看完整口径（为什么不取证 / 卡在哪）
    const who = r?.verifier;
    badge.title = (who ? who.label + '（' + who.id + '）\n' : '') + ((r && r.title) || '') + '\n' + ((r && r.detail) || '') +
      (r && r.probeError ? '\n探测错误：' + r.probeError : '');
    // 「将降级」要在面板里说出来，不能只靠悬停 —— 这是最容易让人误判的一种
    const warning = '⚠ 本地 agent 不可用，复核会降级为模型直连（只给逻辑审阅，不读仓库）';
    if (cap === 'degraded') {
      const msg = $('fdMsg');
      if (msg && !msg.textContent) msg.textContent = warning;
    } else if ($('fdMsg')?.textContent === warning) {
      $('fdMsg').textContent = '';
    }
  }
  const fdProbeBtn = $('fdVerifyProbe');
  if (fdProbeBtn) {
    fdProbeBtn.addEventListener('click', async () => {
      // v2.28：点下去必须**立刻**有可见反馈。
      // 踩坑：探测很快（或结果与上次相同）时，徽标文案不变，用户会觉得「这按钮没反应」；
      // u5-controls 正是在守这个（它 600ms 内看遮罩/toast/文本/禁用/URL 有没有变化）。
      // 所以：① 先改按钮自己的文字（立刻可见），② 完成后在 fdMsg 说一句带时间的结论。
      const old = fdProbeBtn.textContent;
      fdProbeBtn.disabled = true;
      fdProbeBtn.textContent = '探测中…';
      if ($('fdMsg')) $('fdMsg').textContent = '正在检查复核方是否可用…';
      try { await fdLoadCapability(true); } finally {
        fdProbeBtn.disabled = false;
        fdProbeBtn.textContent = old;
        const badge = $('fdCapBadge');
        const cap = badge && badge.dataset.cap;
        const done = { connected: '桥接已连通，取证以执行记录为准', degraded: '⚠ 会降级为模型直连（无法取证）', logic_only: '仅逻辑审阅（不取证）', unknown: '未探测到结果' };
        if ($('fdMsg')) {
          $('fdMsg').textContent = '能力检查完成（' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '）：' +
            (done[cap] || '结果未知');
        }
      }
    });
  }
  // 面板里四个动作都需要「当前有一条发现」；缺了就明说，不要静默 return
  function fdNeedFinding() {
    const f = fdVerCur && allFindings({ includeSuppressed: true }).find(item =>
      item._hid === fdVerCur._hid && item._li === fdVerCur._li);
    if (!f) $('fdMsg').textContent = '先从「发现清单」点一条发现打开详情，再操作这条按钮';
    return f || null;
  }
  $('fdAdopt').addEventListener('click', async () => {
    const f = fdNeedFinding(); if (!f) return;
    await actFinding(f._hid, f._li, 'adopt');
    renderFindingsPanelIfOpen(); renderRiskBadges();
    closeModal($('fdMask'));
  });
  $('fdDismiss').addEventListener('click', async () => {
    const f = fdNeedFinding(); if (!f) return;
    await actFinding(f._hid, f._li, 'dismiss');
    renderFindingsPanelIfOpen(); renderRiskBadges();
    closeModal($('fdMask'));
  });
  $('fdReopen').addEventListener('click', async () => {
    const f = fdNeedFinding(); if (!f) return;
    await actFinding(f._hid, f._li, 'reopen');
    renderFindingsPanelIfOpen(); renderRiskBadges();
    closeModal($('fdMask'));
  });

  // ---------- v2.9.5：审稿（Critic）—— 判断 AI 说明是否「人能看懂、不偷懒」 ----------
  const CRITIC_KIND = { mechanical: '机械复述', vague: '空话套话', ambiguous: '有歧义', missing: '信息缺失', unsupported: '缺乏依据', other: '其他' };
  function criticOf(id) {
    return (state.store && state.store.critic && state.store.critic[id]) || null;
  }
  function updateCriticBadge() {
    const el = $('criticBadge');
    if (!el) return;
    const all = Object.values((state.store && state.store.critic) || {});
    const weak = all.filter(c => c && c.verdict === 'weak').length;
    el.textContent = weak ? ` ${weak}` : '';
    el.title = weak ? `${weak} 处说明建议改进` : '';
    const fix = $('btnCriticFix');
    if (fix) {
      fix.classList.toggle('hidden', !weak);
      fix.textContent = weak ? `修正待改进 ${weak}` : '修正待改进';
    }
  }

  // v2.9.6：批量修正 —— 选改法与轮数后，让 agent/模型按审稿意见重写，并自动复审
  $('btnCriticFix').addEventListener('click', () => {
    if (!state.key) return;
    const all = Object.values((state.store && state.store.critic) || {});
    const weak = all.filter(c => c && c.verdict === 'weak').length;
    if (!weak) { toast('没有「建议改进」的说明，先点「审稿」'); return; }
    $('fixSummary').textContent = `共 ${weak} 处说明被审稿判为「建议改进」，将按意见逐条重写。`;
    const agentRadio = document.querySelector('input[name="fixBy"][value="agent"]');
    agentRadio.disabled = !state.agentEnabled;
    agentRadio.closest('label').classList.toggle('disabled', !state.agentEnabled);
    document.querySelector('input[name="fixBy"][value="' + (state.agentEnabled ? 'agent' : 'model') + '"]').checked = true;
    openModal($('fixMask'));
  });
  $('btnFixCancel').addEventListener('click', () => closeModal($('fixMask')));
  $('btnFixGo').addEventListener('click', async () => {
    const generation = reviewGeneration;
    const el = document.querySelector('input[name="fixBy"]:checked');
    const judgeType = el ? el.value : 'model';
    const rounds = Number($('fixRounds').value) || 1;
    closeModal($('fixMask'));
    try {
      const r = await api('/api/critic/fix', { key: state.key, judgeType, rounds });
      if (generation !== reviewGeneration) return;
      toast(`开始修正 ${r.count} 处（${r.by === 'agent' ? '本地 agent' : '模型'}）`);
      pollJob(r.jobId, '修正说明');
    } catch (e) { toast(e.message); }
  });
  $('btnCritic').addEventListener('click', async () => {
    const generation = reviewGeneration;
    if (!state.key) return;
    if (!state.store || !Object.keys(state.store.hunks || {}).length) { toast('先「生成 AI 说明」，再来审稿'); return; }
    try {
      const r = await api('/api/critic/run', { key: state.key });
      if (generation !== reviewGeneration) return;
      toast('已开始审稿：逐处检查是否机械复述、空话、歧义或漏关键信息');
      pollJob(r.jobId, '审稿');
    } catch (e) { toast(e.message); }
  });

  // v2.22.3（用户要求）：审稿意见**一律折叠**成一个按钮「查看审查意见（N 分）」。
  // 起因：一轮自动审稿后，每处说明下面都摊着一大块意见（5 分通过也摊着，还带「按意见重写」），
  // 把正文挤没了。用户明确要求：所有内容都进折叠面板，按钮显示分数，**没审过就不出现按钮**。
  // 展开状态按 hunk id 记（换到别的改动不会把上一处的展开态带过去）；点开只看当前这一处的。
  const criticOpen = new Set();
  function renderCritic(id) {
    const el = $('cardCritic');
    if (!el) return;
    const c = criticOf(id);
    // 未审稿：整块不出现（也不留按钮）—— 「未审查不要展示这个按钮」
    if (!c) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.classList.remove('hidden');

    const score = Number(c.score) || 0;
    const bad = c.verdict === 'weak';
    // 有没有「可改的东西」：5 分且零意见时，重写按钮没有意义，收起来
    const hasIssues = !!(c.issues && c.issues.length);
    const canRewrite = hasIssues || !!String(c.rewriteHint || '').trim();
    const open = criticOpen.has(id);
    const verdictText = bad ? '建议改进' : '通过';

    const body =
      `<div class="critic-panel" id="criticPanel">` +
        `<div class="critic-head"><span class="critic-title">审稿意见</span>` +
          `<span class="critic-badge${bad ? '' : ' ok'}">${score} 分 · ${verdictText}</span>` +
          `<span class="hint" style="margin-left:auto">${esc(c.by || '')}</span>` +
        `</div>` +
        (hasIssues
          ? `<ul class="critic-list">${c.issues.map(x => `<li><b>${esc(CRITIC_KIND[x.kind] || x.kind)}</b>：${esc(x.detail)}</li>`).join('')}</ul>`
          : '') +
        (c.questions && c.questions.length
          ? '<div class="hint">读者会追问（点一下填进下方提问框）：</div>' +
            c.questions.map(q => `<button type="button" class="critic-q" data-cq="${esc(q)}">${esc(q)}</button>`).join('')
          : '') +
        (c.rewriteHint ? `<div class="hint" style="margin-top:4px">改写方向：${esc(c.rewriteHint)}</div>` : '') +
        // 「按意见重写」只在展开后出现；没什么可改（5 分且零意见）时不出现
        (canRewrite
          ? `<div class="card-actions"><button type="button" class="mini" id="btnCriticRewrite">按意见重写</button></div>`
          : '') +
      `</div>`;

    el.innerHTML =
      `<button type="button" class="critic-toggle${bad ? '' : ' ok'}" id="btnCriticToggle"
         aria-expanded="${open ? 'true' : 'false'}"
         title="${open ? '收起审查意见' : '展开查看审查意见：' + verdictText + '，' + score + ' 分'}">
         <span class="critic-toggle-t">查看审查意见</span><span class="critic-toggle-s">（${score} 分）</span>
         <span class="critic-toggle-c">${open ? '收起' : '展开'}</span>
       </button>` + body;

    el.classList.toggle('open', open);
    el.querySelectorAll('[data-cq]').forEach(b => b.addEventListener('click', () => {
      $('askInput').value = b.dataset.cq;
      $('askInput').focus();
    }));
    const rw = el.querySelector('#btnCriticRewrite');
    if (rw) rw.addEventListener('click', () => rewriteByCritic(id));
    const tg = el.querySelector('#btnCriticToggle');
    if (tg) tg.addEventListener('click', () => {
      if (criticOpen.has(id)) criticOpen.delete(id); else criticOpen.add(id);
      renderCritic(id);
    });
  }

  // 按审稿意见生成「建议稿」→ 用户确认后写回（不自动覆盖原文）
  async function rewriteByCritic(id) {
    const el = $('cardCritic');
    if (!el) return;
    let msg = el.querySelector('#criticRwMsg');
    if (!msg) { msg = document.createElement('div'); msg.id = 'criticRwMsg'; msg.className = 'hint'; el.appendChild(msg); }
    msg.textContent = '正在按审稿意见重写…';
    try {
      // v2.34.1：judgeType=agent 时后端会同步让本地 agent 深读仓库后重写，属长任务。
      const r = await api('/api/explain/rewrite', { key: state.key, hunkId: id }, longTaskTimeoutMs(1));
      msg.remove();
      const who = document.createElement('div');
      who.className = 'hint';
      who.textContent = `建议稿（由 ${r.by || '模型'} 按审稿意见重写，采用后才会覆盖原说明）`;
      const box = document.createElement('div');
      box.className = 'critic-sug';
      box.textContent = r.body;
      const act = document.createElement('div');
      act.className = 'card-actions';
      const use = document.createElement('button');
      use.type = 'button'; use.className = 'mini primary'; use.textContent = '采用此稿';
      use.addEventListener('click', async () => {
        try {
          await api('/api/explain/apply', { key: state.key, hunkId: id, body: r.body });
          await refreshStore();
          renderCardBody(id); renderCritic(id); updateCriticBadge();
          toast('已采用重写稿');
        } catch (e) { toast(e.message); }
      });
      const cancel = document.createElement('button');
      cancel.type = 'button'; cancel.className = 'mini'; cancel.textContent = '放弃';
      cancel.addEventListener('click', () => { box.remove(); act.remove(); who.remove(); });
      act.appendChild(use); act.appendChild(cancel);
      el.appendChild(who); el.appendChild(box); el.appendChild(act);
    } catch (e) { msg.textContent = '重写失败：' + e.message; }
  }

  // ================= v2.15.22：发现详情（全屏面板，不用抽屉 —— 证据多） =================
  // 设计要点：① 代码用 HTML 渲染（行号 + 命中高亮），但**必须 esc()**，否则评审一个含 <script> 的文件就是 XSS；
  //          ② 所有 文件:行号 都可点，走 /api/code 取窗口（它自带同名兜底与 ambiguous 提示）；
  //          ③ 复核（对抗验证）在这里触发单条，慢也没关系，用户能看到结果。
  let fdCur = -1;
  const FD_ST = { confirmed: '已核实', refuted: '非问题', need_confirm: '待确认', unverified: '证据不足' };
  function fdSevText(f) {
    const v = f.verification || {};
    const o = v.originalSeverity || f.severity, n = v.finalSeverity || f.severity;
    const left = `<span class="fd-sev">${esc(SEV_LABEL[o] || o)}</span>`;
    return o !== n ? left + ' → <span class="fd-down">' + esc(SEV_LABEL[n] || n) + '</span>' : left;
  }
  function fdBadge(f) {
    const v = f.verification;
    if (!v || !v.status) return '<span class="fd-badge">未复核</span>';
    return `<span class="fd-badge">${esc(FD_ST[v.status] || v.status)}</span>`;
  }
  function fdCodeHtml(lines, hit) {
    const hits = new Set(hit || []);
    return (lines || []).map(x =>
      `<div class="cd-row${hits.has(x.n) ? ' cd-hit' : ''}"><span class="cd-n">${x.n}</span>` +
      `<span class="cd-t">${esc(x.text)}</span></div>`).join('');
  }
  // 从「位置文案」（如「第 21 行」）里取行号；取不到就退到第 1 行，不抛错
  function fdAnchorLine(f) {
    const t = String(findingPosText(f && f._hid) || '');
    const m = t.match(/(\d+)/);
    return m ? Number(m[1]) : 1;
  }
  async function fdCode(file, line, span) {
    if (!file) return null;
    const n = span || 40;
    const start = Math.max(1, Number(line) || 1);
    try {
      const r = await api('/api/code?key=' + encodeURIComponent(state.key || '') +
        '&path=' + encodeURIComponent(file) + '&mode=full&start=' + start);
      return r && r.lines ? r : null;
    } catch (e) { return { error: e.message || String(e) }; }
  }
  // v2.27：③④ 从「证据数组渲染器」改成「状态 + 证据渲染器」。
  // 用户原话：只写个「(无)」，不知道是报错还是啥。
  // 现在六态各自有明确措辞，并且「查过没找到」会把它搜过什么一并摊开。
  const FD_SEARCH_TEXT = {
    searched_none: ['已搜索，未找到', '搜过了，这次没有找到能支持/推翻这条结论的证据'],
    not_attempted: ['未执行', '本次复核没有做这一步（不代表查过没找到）'],
    not_applicable: ['不适用', '这条结论不需要这一类证据'],
    tool_error: ['搜索失败', '尝试过，但执行出错了'],
    blocked: ['无法执行', '受平台能力边界限制，做不到这一步'],
    found: ['已找到证据', '']
  };
  function fdSearchStateHtml(search) {
    if (!search || !search.state) {
      return '<div class="fd-empty">（这一节没有留下状态记录 —— 可能是旧版本产物）</div>';
    }
    const meta = FD_SEARCH_TEXT[search.state] || ['未知状态', ''];
    const bad = search.state === 'tool_error' || search.state === 'blocked';
    const color = bad ? ' style="color:var(--sev-minor)"' : '';
    let html = `<div class="fd-ev"><div class="fd-ev-t"${color}><b>${esc(meta[0])}</b>` +
      (search.why ? '：' + esc(search.why) : (meta[1] ? '：' + esc(meta[1]) : '')) + '</div>';
    if (search.state === 'searched_none' && search.queries && search.queries.length) {
      html += '<div class="fd-ev-src">查过的范围：' +
        search.queries.map(q => esc(q.pattern || '') + (q.scope ? ' @ ' + esc(q.scope) : '')).join('；') + '</div>';
    }
    return html + '</div>';
  }
  function fdEvHtml(evs, kind, search) {
    const list = Array.isArray(evs) ? evs : [];
    // 有证据就正常渲染证据；状态说明放在最前面（让「找到了几条」与「怎么找的」同时可见）
    const head = search ? fdSearchStateHtml(search) : '';
    if (!list.length) {
      return head || '<div class="fd-empty">（这一节没有留下记录）</div>';
    }
    return head + list.map(x => {
      const src = x.source ? `<div class="fd-ev-src">${esc(x.source)}</div>` : '';
      // v2.27：命令必须标来源。origin='model' 的是模型自述，平台没执行过，不能冒充「实际执行」。
      const isReal = x.origin === 'agent';
      const cmd = x.cmd ? `<div class="fd-cmd" style="margin-bottom:4px">$ ${esc(x.cmd)}` +
        (isReal ? '' : '<span style="color:var(--sev-minor)"> （模型自述，平台未执行）</span>') + '</div>' : '';
      const out = x.output ? `<div class="fd-cmd">${esc(x.output)}</div>` : '';
      return `<div class="fd-ev"><div class="fd-ev-t">${esc(x.text || '')}</div>${src}${cmd}${out}` +
        (x.source ? `<div style="margin-top:6px"><button class="mini" data-fd-open="${esc(JSON.stringify({ path: x.source.split(':')[0], line: Number((x.source.split(':')[1] || '').replace(/\\D/g, '')) || 1 }))}">打开原文</button></div>` : '') +
        '</div>';
    }).join('');
  }

  // v2.27：⑧ 审查时间线 —— 只追加、按时间，每步「做了什么 / 输出什么 / 结论是什么」，
  // 报错也照实显示（用户要能看出是「查了没问题」还是「根本没查」还是「报错」）。
  const FD_PHASE_LABEL = {
    rule: ['⚙', '平台规则判定'], challenge: ['🤖', '询问复核方'], arbitrate: ['⚖', '仲裁复核'],
    normalize: ['🔧', '结果归一'], fallback: ['⚠', '降级'], error: ['❌', '出错']
  };
  // v2.28：时间线的每一行不只要结论，还要能看到「问的原文 / 答的原文 / agent 内部动作」。
  // 用户原话：要很详细才能做到无可辩驳 —— 只有结论做不到。
  // 用 <details> 折叠：默认收起（不淹没阅读），点开即见全文。
  function fdTimelineHtml(tl) {
    if (!Array.isArray(tl) || !tl.length) {
      return '<div class="fd-empty">本次复核没有留下过程记录（旧版本产物或未复核）</div>';
    }
    let seq = 0;
    return tl.map(s => {
      const meta = FD_PHASE_LABEL[s.phase] || ['·', s.phase || '步骤'];
      const failed = s.ok === false || !!s.error;
      const t = String(s.at || '');
      const hm = t.length >= 19 ? t.slice(11, 19) : t;
      const dur = s.ms ? (s.ms >= 1000 ? (s.ms / 1000).toFixed(1) + 's' : s.ms + 'ms') : '';
      const actor = s.actor && s.actor !== 'platform' ? `（${esc(s.actor)}）` : '';
      seq++;
      // 折叠区：提示词 / 返回原文 / agent 内部动作，有哪样显示哪样
      let detail = '';
      if (s.prompt) {
        detail += `<details style="margin-top:4px"><summary class="fd-ev-src" style="cursor:pointer">查看发给复核方的提示词原文（${String(s.prompt).length} 字）</summary>` +
          `<pre class="fd-cmd" style="white-space:pre-wrap;max-height:280px;overflow:auto">${esc(s.prompt)}</pre></details>`;
      }
      if (s.answer) {
        detail += `<details style="margin-top:4px"><summary class="fd-ev-src" style="cursor:pointer">查看复核方返回原文（${String(s.answer).length} 字）</summary>` +
          `<pre class="fd-cmd" style="white-space:pre-wrap;max-height:280px;overflow:auto">${esc(s.answer)}</pre></details>`;
      }
      if (Array.isArray(s.trace) && s.trace.length) {
        detail += `<details style="margin-top:4px" open><summary class="fd-ev-src" style="cursor:pointer">agent 内部动作（${s.trace.length} 步）</summary>` +
          `<div class="fd-cmd" style="max-height:280px;overflow:auto">` +
          s.trace.map((x, i) => `<div>${i + 1}. ${esc(x)}</div>`).join('') + '</div></details>';
      }
      // v2.28 第三档：工具的**完整入参与返回**。摘要回答「做了什么」，这里回答「看到了什么」——
      // 没有这一层，「搜过了没找到」这句话没法复核（搜到空 vs 搜到 3 个文件没细看，差别很大）。
      if (Array.isArray(s.toolTrace) && s.toolTrace.length) {
        const okCnt = s.toolTrace.filter(t => t.status !== 'error').length;
        detail += `<details style="margin-top:4px"><summary class="fd-ev-src" style="cursor:pointer">工具完整调用记录（${s.toolTrace.length} 次，成功 ${okCnt}）</summary>` +
          `<div style="max-height:340px;overflow:auto">` +
          s.toolTrace.map((t, i) => {
            const bad = t.status === 'error';
            return `<div class="fd-cmd" style="margin-bottom:6px"${bad ? ' data-err="1"' : ''}>` +
              `<div style="color:${bad ? 'var(--sev-minor)' : 'inherit'}"><b>${i + 1}. ${esc(t.name || 'tool')}</b>${bad ? '（失败）' : ''}</div>` +
              (t.input ? `<div><span class="fd-ev-src">入参：</span>${esc(t.input)}</div>` : '') +
              (t.result ? `<div><span class="fd-ev-src">返回：</span>${esc(t.result)}</div>` : '<div class="fd-ev-src">（无返回内容）</div>') +
              '</div>';
          }).join('') + '</div></details>';
      }
      if (s.trimNote) {
        detail += `<div class="fd-ev-src" style="color:var(--sev-minor)">${esc(s.trimNote)}</div>`;
      }
      return `<div class="fd-ev"${failed ? ' style="border-left:3px solid var(--sev-minor);padding-left:8px"' : ''}>` +
        `<div class="fd-ev-t"><b>${esc(hm)}</b> ${meta[0]} ${esc(meta[1])}${actor}` +
        (dur ? `<span class="fd-ev-src" style="display:inline;margin-left:8px">${esc(dur)}</span>` : '') + '</div>' +
        (s.action && s.action !== meta[1] ? `<div class="fd-ev-src">${esc(s.action)}</div>` : '') +
        (s.output ? `<div class="fd-ev-src">→ ${esc(s.output)}</div>` : '') +
        (failed && s.error ? `<div class="fd-ev-src" style="color:var(--sev-blocker)">错误：${esc(s.error)}</div>` : '') +
        detail +
        '</div>';
    }).join('') +
      `<div class="fd-ev-src" style="margin-top:6px">共 ${seq} 步 · 只追加不改写 · 提示词与返回原文按上限截断（提示词 4000 字 / 返回 4000 字 / 动作 200 条）</div>`;
  }
  // ---------- v2.15.31：发现的版本（只追加 · 默认最新 · 历史只读） ----------
  let fdVerCur = null;        // 当前面板对应的发现对象
  function fVersionsOf(f) {
    return ((f && Array.isArray(f.versions)) ? f.versions : []).slice()
      .sort((a, b) => Number(a.v) - Number(b.v));
  }
  function renderFindingVersionBar(f) {
    fdVerCur = f;
    const bar = $('fdVerBar'), sel = $('fdVerSel'), hint = $('fdVerHint');
    const vs = fVersionsOf(f);
    bar.classList.toggle('hidden', !vs.length);
    if (!vs.length) {
      sel.replaceChildren(new Option('暂无发现版本', ''));
      return;
    }
    const latest = vs[vs.length - 1].v;
    const cur = vs.some(x => Number(x.v) === Number(f.fv)) ? Number(f.fv) : latest;
    sel.innerHTML = vs.slice().reverse().map(v =>
      '<option value="' + v.v + '">v' + v.v + ' · ' + (VER_LABEL[v.via] || '模型') +
      (v.at ? ' · ' + fmtVerTime(v.at) : '') + '</option>').join('');
    sel.value = String(cur);
    sel.classList.toggle('hist', cur !== latest);
    const isHist = cur !== latest;
    $('fdRestoreBtn').classList.toggle('hidden', !isHist);
    $('fdEditBtn').disabled = isHist;
    hint.textContent = isHist ? '历史版本只读（最新 v' + latest + '）' : '当前为最新版本';
  }
  async function fdApi(path, payload) {
    return api('/api/' + path, Object.assign({ key: state.key }, payload));
  }
  function applyFindingResult(f) {
    // 服务端返回的是整条 finding（含 versions/fv），写回 store 对应位置后重渲染
    const hid = f._hid, li = f._li;
    const list = ((state.store || {}).findings || {})[hid];
    if (!Array.isArray(list) || !(li >= 0 && li < list.length)) return;
    list[li] = Object.assign({}, list[li], { versions: f.versions, fv: f.fv,
      title: f.title, description: f.description, evidence: f.evidence, suggestion: f.suggestion });
    if (state.findNav) { /* 保持导航状态 */ }
    openFindingDetail(fdCur);
  }
  if ($('fdVerSel')) {
    $('fdVerSel').addEventListener('change', async e => {
      if (!fdVerCur) return;
      try {
        const r = await fdApi('finding/version', { hunkId: fdVerCur._hid, index: fdVerCur._li, v: Number(e.target.value) });
        applyFindingResult(r.finding);
      } catch (err) { toast(err.message); }
    });
  }
  if ($('fdRestoreBtn')) {
    $('fdRestoreBtn').addEventListener('click', async () => {
      if (!fdVerCur) return;
      if (!confirm('把当前这一版复制成新版本？（历史不会被改写）')) return;
      try {
        const r = await fdApi('finding/restore', { hunkId: fdVerCur._hid, index: fdVerCur._li, v: Number(fdVerCur.fv) });
        applyFindingResult(r.finding);
        toast('已恢复为新版本 v' + r.finding.fv);
      } catch (err) { toast(err.message); }
    });
  }
  if ($('fdEditBtn')) {
    $('fdEditBtn').addEventListener('click', () => {
      if (!fdVerCur) return;
      const f = fdVerCur;
      let box = $('fdEditor');
      if (!box) {
        box = document.createElement('div');
        box.id = 'fdEditor';
        box.className = 'fd-editor';
        const body = document.querySelector('#fdMask .fd-body') || document.querySelector('#fdMask .modal');
        body.parentNode.insertBefore(box, body);
      }
      box.classList.remove('hidden');
      box.innerHTML =
        '<label>标题</label><input id="fdEdTitle" type="text" value="' + esc(f.title || '') + '">' +
        '<label>说明（现状/影响/建议）</label><textarea id="fdEdDesc">' + esc(f.description || '') + '</textarea>' +
        '<label>依据（文件:行 + 关键代码事实）</label><textarea id="fdEdEv">' + esc(f.evidence || '') + '</textarea>' +
        '<div class="card-actions"><button class="primary mini" id="fdEdSave">保存为新版本</button>' +
        '<button class="ghost mini" id="fdEdCancel">取消</button>' +
        '<span class="hint">保存后生成新版本，历史保留；严重度/分类属于模型结论，这里不改</span></div>';
      $('fdEdCancel').addEventListener('click', () => box.classList.add('hidden'));
      $('fdEdSave').addEventListener('click', async () => {
        const title = $('fdEdTitle').value.trim();
        const description = $('fdEdDesc').value.trim();
        const evidence = $('fdEdEv').value.trim();
        if (!title) { toast('标题不能为空'); return; }
        if (!description) { toast('说明不能为空'); return; }
        try {
          const r = await fdApi('finding/edit', { hunkId: f._hid, index: f._li, title, description, evidence });
          box.classList.add('hidden');
          applyFindingResult(r.finding);
          toast('已保存为新版本 v' + r.finding.fv);
        } catch (err) { toast('保存失败：' + err.message); }
      });
    });
  }

  // v2.15.46：从说明卡里点一条发现 → 直接开详情弹窗。
  // allFindings() 的索引会随排序变化，所以用 (hunkId, 该 hunk 内的下标) 定位，比按 id 稳
  // （findings 存储在 store.findings[hunkId] 数组里，同一个 id 未必全局唯一）。
  async function openFindingAt(hid, li, message = '') {
    const idx = allFindings({ includeSuppressed: true }).findIndex(x => x._hid === hid && x._li === Number(li));
    if (idx < 0) { toast('这条发现已不存在，请刷新'); return; }
    return openFindingDetail(idx, { includeSuppressed: true, message });
  }

  // 把一条发现的**完整**内容拼进追问框（解决画词/截断导致的信息缺失：
  // 只拿半截依据去问，模型很容易判错）。拼的是库里存的原文，不是卡片上截断的显示文本。
  function quoteFinding(hid, li) {
    const f = (findingsOf(hid) || [])[Number(li)];
    if (!f) { toast('这条发现已不存在，请刷新'); return; }
    const ctx = (state.store && state.store.contexts) || {};
    const file = (ctx[hid] && ctx[hid].file) || f.file || '';
    const eff = effectiveSev(f);
    const lines = [];
    lines.push('【' + (SEV_LABEL[eff] || eff) + ' · ' + (CAT_LABEL[f.category] || f.category) + '】' + (f.title || '') +
      (eff !== f.severity ? '（复核降级，原判 ' + (SEV_LABEL[f.severity] || f.severity) + '）' : ''));
    if (file) lines.push('位置：' + file + (findingPosText(hid) ? ' · ' + findingPosText(hid) : ''));
    if (f.description) lines.push('问题：' + f.description);
    if (f.evidence) lines.push('依据：' + f.evidence);
    if (f.suggestion) lines.push('建议：' + f.suggestion);
    if (f.status && f.status !== 'draft') lines.push('当前状态：' + (ST_LABEL[f.status] || f.status));
    lines.push('请判断这条发现是否成立；若不成立请说明依据（不要只凭印象，指出具体代码位置）。');
    // v2.15.48（用户实测）：原来把上面这一整段直接 input.value = ... 塞进输入框，
    // 用户还要自己补问题，前面先有一大坨，写着难受；而且会冲掉他已经打的字。
    // 改成挂到引用条上（只显示「【严重度·类别】标题 · 文件」一行），输入框留给用户自己写，
    // 发送时由 buildAskQuestion 把完整内容带给模型 —— 模型看到的一样全，人看到的却干净。
    const sevTxt = (SEV_LABEL[eff] || eff);
    const catTxt = (CAT_LABEL[f.category] || f.category);
    setCardRef({
      kind: 'finding', lines: '', findingIndex: Number(li),
      text: lines.join('\n'),
      label: '【' + sevTxt + ' · ' + catTxt + '】' + (f.title || '') + (file ? ' · ' + file : '')
    });
    const input = $('askInput');
    if (input && !input.value.trim()) { try { input.focus(); } catch (e) { /* 忽略 */ } }
    toast('已引用这条发现（写在引用条上；你只需写自己的问题）');
  }

  // 说明卡里的发现条目：整条点击开详情、Enter/Space 同样（键盘可达）；「引用」按钮单独处理。
  //
  // v2.15.49（复盘 v2.15.48 的两个线上问题）：改成**事件委托**，在 #card 上只绑一次。
  // 病根：同一语义有两份渲染 —— 常态卡片的 .card-finding 与放大态左栏的 .exp-find，
  // 原来每个 render 函数末尾各自「按自己的 class 重新绑定」：
  //   · v2.15.46 加「详情 + 引用」时只改了常态那份，放大态漏绑 → 点「详情 ›」静默无反应；
  //   · 而 u8 只覆盖常态卡片那条路径，于是测试也拦不住。
  // 现在按**属性**（data-find-hid + data-find-li）找条目、在 #card 上委托一次：
  // 任何新增形态只要带这两个属性、且在卡片内就自动可用，不再依赖「某个 render 记得调用绑定」。
  // 幂等：重复调用不会重复绑定。
  function wireCardFindingDelegation() {
    const root = $('card');
    if (!root || root.dataset.findWired) return;
    root.dataset.findWired = '1';
    const itemOf = (t) => (t && t.closest ? t.closest('[data-find-hid][data-find-li]') : null);
    const openOf = (el) => openFindingAt(el.getAttribute('data-find-hid'), el.getAttribute('data-find-li'));
    root.addEventListener('click', (ev) => {
      const quote = ev.target && ev.target.closest ? ev.target.closest('.cf-quote') : null;
      if (quote && root.contains(quote)) {
        ev.stopPropagation();                    // 别顺带把详情弹窗也打开
        const it = itemOf(quote);
        if (it) quoteFinding(it.getAttribute('data-find-hid'), it.getAttribute('data-find-li'));
        return;
      }
      const it = itemOf(ev.target);
      if (it) openOf(it);
    });
    root.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const it = itemOf(ev.target);
      if (!it) return;
      ev.preventDefault();
      openOf(it);
    });
  }

  async function openFindingDetail(idx, opts) {
    const all = allFindings(opts);
    const f = all[idx];
    if (!f) { toast('这条发现已不存在，请刷新'); return; }
    fdCur = idx;
    const ctx = (state.store && state.store.contexts) || {};
    const file = (ctx[f._hid] && ctx[f._hid].file) || f.file || '';
    $('fdTitle').textContent = f.title || '发现详情';
    $('fdMeta').innerHTML = fdSevText(f) + ' · ' + esc(CAT_LABEL[f.category] || f.category) +
      ' · 置信 ' + esc(f.confidence) + ' · ' + fdBadge(f) +
      (f.verification && f.verification.verifier ? ' · 复核 ' + esc(f.verification.verifier.name || f.verification.verifier.type) : '') +
      (f.verification && f.verification.judgedBy ? ' · 仲裁 ' + esc(f.verification.judgedBy.name || f.verification.judgedBy.type) : '') +
      (file ? '<br>' + esc(file) + ' · ' + esc(findingPosText(f._hid)) : '');
    renderFindingVersionBar(f);
    const v = f.verification || null;
    const navItems = [
      ['concl', '① 结论'], ['facts', '② 原始依据'], ['counter', '③ 反例搜索'], ['support', '④ 复现证据'],
      ['premise', '⑤ 前提清单'], ['judge', '⑥ 判定理由'], ['code', '⑦ 相关代码'],
      ['timeline', '⑧ 审查时间线']
    ];
    $('fdNav').innerHTML = navItems.map(([k, t], i) => `<button data-fd-go="${k}" class="${i === 0 ? 'on' : ''}">${t}</button>`).join('');
    $('fdNav').querySelectorAll('button').forEach(b => {
      b.addEventListener('click', () => {
        $('fdNav').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
        const el = $('fdMain').querySelector('#fd-' + b.dataset.fdGo);
        if (el) el.scrollIntoView({ block: 'start' });
      });
    });
    const main = $('fdMain');
    // v2.27：降级横幅 —— 让用户一眼看出「这次的证据强度有限」
    const degradeBanner = (v && v.degraded)
      ? '<div class="fd-ev" style="border-left:3px solid var(--sev-minor);padding-left:8px;margin-bottom:10px">' +
        '<div class="fd-ev-t" style="color:var(--sev-minor)"><b>⚠ 本次复核未执行仓库取证</b></div>' +
        '<div class="fd-ev-src">' + esc(v.degraded.from || 'agent') + ' 不可用，已降级为' + esc(v.degraded.to || 'model') +
        '直连。以下为**逻辑审阅意见**，证据强度有限' +
        (v.degraded.why ? '（' + esc(v.degraded.why) + '）' : '') + '。</div></div>'
      : '';
    main.innerHTML =
      degradeBanner +
      `<section class="fd-sec" id="fd-concl"><h4>① 结论</h4>` +
        `<div class="fd-ev"><div class="fd-ev-t">${esc(f.description || '（无说明）')}</div>` +
        (v && v.note ? `<div class="fd-ev-src">复核结论：${esc(v.note)}</div>` : '') + `</div></section>` +
      `<section class="fd-sec" id="fd-facts"><h4>② 原始依据 <span class="fd-badge">原判断给的</span></h4>` +
        (f.evidence ? `<div class="fd-ev" title="${esc(f.evidence)}"><div class="fd-ev-t">${esc(f.evidence)}</div>` +
          (/…$/.test(f.evidence) ? '<div class="fd-ev-note">依据超长，已截断（悬停可看全部）</div>' : '') + '</div>' : '<div class="fd-empty">（没有写依据 —— 这本身值得警惕）</div>') +
        (f.suggestion ? `<div class="fd-ev"><div class="fd-ev-t"><b>建议：</b>${esc(f.suggestion)}</div></div>` : '') + `</section>` +
      `<section class="fd-sec" id="fd-counter"><h4>③ 反例搜索 <span class="fd-badge">能推翻它的证据</span></h4>` +
        fdEvHtml(v && v.counter, 'counter', v && v.counterSearch) + `</section>` +
      `<section class="fd-sec" id="fd-support"><h4>④ 复现证据 <span class="fd-badge">能证实它的证据</span></h4>` +
        fdEvHtml(v && v.support, 'support', v && v.supportSearch) + `</section>` +
      `<section class="fd-sec" id="fd-premise"><h4>⑤ 前提清单 <span class="fd-badge">结论依赖的文件之外的事实</span></h4>` +
        ((v && v.premises && v.premises.length) ? v.premises.map(p =>
          `<div class="fd-ev"><div class="fd-ev-t">${p.verified ? '✓' : '✗'} ${esc(p.text)}</div>` +
          (p.how ? `<div class="fd-ev-src">${esc(p.how)}</div>` : '') +
          (p.verified ? '' : '<div class="fd-ev-src" style="color:var(--sev-minor)">未验证 → 因此最高只给 major</div>') + '</div>').join('')
          // v2.27：区分「复核了、但没有前提」与「压根没复核」—— 原来是同一句话，分不清是哪种
          : (v
              ? '<div class="fd-empty">已复核：这条结论不依赖文件之外的事实（没有需要列出的前提）</div>'
              : '<div class="fd-empty">未复核：这条发现还没有经过复核，所以没有前提清单</div>')) + `</section>` +
      `<section class="fd-sec" id="fd-judge"><h4>⑥ 判定理由 <span class="fd-badge">为什么是这个等级</span></h4>` +
        (() => {
          // v2.27：定级依据 —— 原始等级 → 最终等级、命中规则、效果。
          // 用 severityDecision 的结构化记录；老产物没有就退回原来的一句话。
          const sd = v && v.severityDecision;
          const ot = v ? esc(v.originalSeverity || '—') : '—';
          const ft = v ? esc(v.finalSeverity || '—') : '—';
          const effectText = { keep: '维持原等级', cap_at_major: '最高封顶 major', downgrade_one: '降一档', downgraded: '重新定级', non_issue: '判为非问题', capped: '已封顶' };
          let h = '';
          if (v) {
            h += `<div class="fd-ev"><div class="fd-ev-t"><b>${ot} → ${ft}</b>` +
              (v.rule ? `　<span class="fd-ev-src" style="display:inline">规则 ${esc(v.rule)}</span>` : '') +
              (v.ms ? `　<span class="fd-ev-src" style="display:inline">${v.ms}ms</span>` : '') + '</div>';
            if (sd && Array.isArray(sd.reasons) && sd.reasons.length) {
              h += sd.reasons.map(r =>
                `<div class="fd-ev-src">· ${esc(r.detail || r.rule || '')}` +
                (r.effect ? `（${esc(effectText[r.effect] || r.effect)}）` : '') + '</div>').join('');
            }
            h += '</div>';
          } else {
            h += '<div class="fd-ev"><div class="fd-ev-t">未复核</div></div>';
          }
          if (v && v.error) h += `<div class="fd-ev-src" style="color:var(--sev-blocker)">${esc(v.error)}</div>`;
          // 命令必须标来源：只有 origin='agent' 才是平台经 agent 真实执行的
          const realCmds = (v && Array.isArray(v.commands)) ? v.commands.filter(c => c.origin === 'agent') : [];
          const modelCmds = (v && Array.isArray(v.commands)) ? v.commands.filter(c => c.origin !== 'agent') : [];
          if (realCmds.length) {
            h += `<div class="fd-ev-src">复核方实际执行的只读命令：${realCmds.map(c => esc(c.cmd)).join(' ； ')}</div>`;
          } else {
            h += '<div class="fd-ev-src">本次复核未执行命令（能力边界：平台只读、不编译、不执行）</div>';
          }
          if (modelCmds.length) {
            h += `<div class="fd-ev-src" style="color:var(--sev-minor)">模型自述的命令（平台未执行，请自行核实）：` +
              modelCmds.map(c => esc(c.cmd)).join(' ； ') + '</div>';
          }
          return h;
        })() + `</section>` +
      `<section class="fd-sec" id="fd-code"><h4>⑦ 相关代码 <span class="fd-badge">只读</span></h4><div id="fd-code-box" class="fd-empty">加载中…</div></section>` +
      `<section class="fd-sec" id="fd-timeline"><h4>⑧ 审查时间线 <span class="fd-badge">只追加 · 按时间</span></h4>` +
        fdTimelineHtml(v && v.timeline) + `</section>`;
    // 先把面板打开，再异步补代码。反过来（await 完再 openModal）一旦取代码抛错，
    // 面板就永远不显示，用户只看到「点了没反应」——正是要避免的那类体验问题。
    openModal($('fdMask'));
    // v2.28：面板一打开就探测复核能力（异步，不挡面板显示）。
    // 放在 openModal 之后：探测慢或失败都不影响用户先看到内容。
    fdLoadCapability(false);
    // 操作按钮状态（同步设置，保证面板一打开就是对的）
    $('fdAdopt').style.display = f.status === 'draft' ? '' : 'none';
    $('fdDismiss').style.display = f.status === 'draft' ? '' : 'none';
    $('fdReopen').style.display = f.status === 'draft' ? 'none' : '';
    $('fdMsg').textContent = opts?.message || '';
    // 相关代码：按该发现的锚点取窗口（失败只影响这一块，不影响其余证据）
    const box = main.querySelector('#fd-code-box');
    const line = fdAnchorLine(f);
    let r = null;
    try { r = await fdCode(file, line, 40); }
    catch (e) { r = { error: (e && e.message) || String(e) }; }
    if (!box.isConnected) return;
    if (!r) box.innerHTML = '<div class="fd-empty">取不到该文件（可能已不在当前分支）</div>';
    else if (r.error) box.innerHTML = `<div class="fd-empty">取代码失败：${esc(r.error)}</div>`;
    else {
      box.className = '';
      box.innerHTML = `<div class="fd-code-head">${esc(r.path || file)}（第 ${r.from}–${r.to} 行 / 共 ${r.total} 行）` +
        `<button class="mini" data-fd-open="${esc(JSON.stringify({ path: r.path || file, line: 1 }))}">打开原文</button>` +
        `<button class="mini" data-fd-copy="${esc(r.path || file)}">复制路径</button></div>` +
        `<div class="fd-code code-view">${fdCodeHtml(r.lines, [line])}</div>`;
    }
    // 代码块里的「打开原文 / 复制路径」
    main.querySelectorAll('[data-fd-open]').forEach(btn => {
      btn.addEventListener('click', async () => {
        let o = {}; try { o = JSON.parse(btn.dataset.fdOpen); } catch (e) { o = {}; }
        const rr = await fdCode(o.path, o.line || 1, 200);
        if (!rr || rr.error) { toast('打开失败：' + ((rr && rr.error) || '文件不可读')); return; }
        $('fdMain').querySelector('#fd-code-box').innerHTML =
          `<div class="fd-code-head">${esc(rr.path)}（第 ${rr.from}–${rr.to} 行 / 共 ${rr.total} 行，从第 1 行起）` +
          `<button class="mini" data-fd-copy="${esc(rr.path)}">复制路径</button></div>` +
          `<div class="fd-code code-view">${fdCodeHtml(rr.lines, [o.line || 1])}</div>`;
        $('fdMain').querySelector('#fd-code-box').scrollIntoView({ block: 'start' });
        $('fdMain').querySelectorAll('[data-fd-copy]').forEach(b2 => b2.addEventListener('click', () => fdCopy(b2.dataset.fdCopy)));
      });
    });
    main.querySelectorAll('[data-fd-copy]').forEach(btn => btn.addEventListener('click', () => fdCopy(btn.dataset.fdCopy)));
  }
  function fdCopy(p) {
    const done = () => toast('已复制：' + p);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(p).then(done, () => toast('复制失败，请手动选中：' + p)); return; }
    } catch (e) { /* 退回下面的兜底 */ }
    toast('路径：' + p);
  }
  // 复核单条：调 /api/findings/verify，慢也没关系（用户能在面板里看到结果）
  async function fdVerifyOne() {
    const f = fdNeedFinding();
    if (!f) return;
    const btn = $('fdVerify');
    const label = btn.textContent;
    const msg = $('fdMsg');
    const key = state.key;
    const viewingFinding = () => state.key === key && !$('fdMask').classList.contains('hidden') &&
      fdVerCur?._hid === f._hid && fdVerCur._li === f._li;
    btn.disabled = true;
    btn.textContent = '复核中…';
    msg.textContent = '正在等待复核结果…';
    try {
      // v2.34.1：这条必须显式放宽超时。后端 /api/findings/verify 是**同步等结果**的
      // （内部调本地 agent 去仓库 Grep/Read 取证，再让仲裁模型判一次），天然会超过默认 120 秒；
      // 上限按设置里的「Agent 执行超时 + 模型请求超时」算，条数按本次提交的条数放大。
      const verifyIds = [f._hid + '#' + f._li];
      const r = await api('/api/findings/verify', { key, findingIds: verifyIds, scope: 'all' },
        longTaskTimeoutMs(verifyIds.length));
      const it = r.items?.[0];
      const warnings = (r.warnings || []).join('；');
      let summary = r.note || '';
      if (it) {
        if (it.error) summary = '未能完成复核：' + it.error;
        else if (it.status === 'refuted') {
          summary = '复核完成：' + (it.dismissed ? '已判为非问题（已驳回）' : '已判为非问题') +
            (it.from !== it.to ? '（' + it.from + ' → ' + it.to + '）' : '') + (it.rule ? ' · ' + it.rule : '');
        } else {
          summary = '复核完成：' + (FD_ST[it.status] || it.status) +
            (it.from !== it.to ? '（' + it.from + ' → ' + it.to + '）' : '（维持原级别）') + (it.rule ? ' · ' + it.rule : '');
        }
      }
      const message = [summary, warnings].filter(Boolean).join('；') || '未取得复核结果，请刷新发现清单后重试';
      if (viewingFinding()) msg.textContent = message;
      if (state.key !== key) return;
      await refreshStore();
      if (state.key !== key) return;
      // 复核可能降级有效严重度：徽章、发现清单、diff 行着色、说明卡里的发现标签都要立刻同步，
      // 只刷面板和徽章会让行着色与说明卡仍显示原等级（看起来像没生效）。
      updateCoverage();
      if (state.currentHunkId && state.currentHunkId === f._hid) renderCardBody(f._hid);
      renderFindingsPanelIfOpen(); renderRiskBadges();
      if (viewingFinding()) await openFindingAt(f._hid, f._li, message);
    } catch (e) {
      if (viewingFinding()) msg.textContent = '复核失败：' + (e.message || e);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  function renderFindingsPanelIfOpen() {
    if (!$('findingsMask').classList.contains('hidden')) renderFindingsPanel();
  }

  // v2.7.0：清单条目第二行不再暴露内部锚点 ID —— 显示「第 N 行附近」，裸锚点降到 title（排查时仍可见）
  function findingPosText(hunkId) {
    const ctx = findHunk(hunkId);
    if (!ctx) return '位置未知（代码可能已变化）';
    const r = parseHeader(ctx.hunk.header || '');
    return `第 ${r.ns} 行附近`;
  }

  // v2.16.0：发现面板的空态必须分清四种情况（这次投诉的核心）：
  //   ⓪ 用户点了「停止」→ 有文件压根没跑到，它们既没通过也没失败 → 绝不能说成「没问题」
  //   ① 全部文件都没检查成功 → 「本次检查未成功（原因见进度框），不代表没有问题」——绝不能说成「没问题」
  //   ② 检查确实跑完了、没有发现 → 「本次没有发现问题（共 N 个文件）」
  //   ③ 还没检查过 → 引导去点「运行 AI 检查」
  // ②③ 的区分只依据服务端 job.failureSummary（failed===0 **且没被取消**才算跑完），没有该字段就退回 ③，不推断。
  //
  // 措辞上的一个纪律：**「没有发现问题」这句绝不允许带绝对量词**（不能说「N 个文件都检查过了」）。
  // 因为刷新后走的是落盘的 meta.findingsFailures —— 它只有 total/failed/reasons/files，**没有 canceled**，
  // 也就是说「取消语义在刷新后就丢了」。宁可保守：「本次没有发现问题（共 N 个文件）」既真实，
  // 也不会在「其实还有文件没查」时变成假绿。
  function findingsEmptyHTML() {
    const last = state.fndLast;
    // ⓪ 必须排在最前面：取消时 failed 可能等于 0（前几个文件都查成功了才停的），
    //    那种情况若落到 ② 就会写「本次没有发现问题…」—— 直接说谎
    if (last && last.total > 0 && last.canceled) {
      // unchecked：后端落盘的「压根没跑到」的文件数（精确值）。当场（job 路径）没有这个数，
      // 就只能保守地说「其余文件可能还没检查到」；刷新后走 meta 才有精确数，可以说清「还有 N 个」。
      const unchecked = Math.max(0, Number(last.unchecked) || 0);
      let scope;
      if (unchecked > 0 && unchecked >= last.total) scope = `全部 ${last.total} 个文件都还没检查到`;
      else if (unchecked > 0) scope = `还有 ${unchecked} 个文件没检查到`;
      else scope = '其余文件可能还没检查到';
      const failedPart = last.failed > 0
        ? `（${last.failed}/${last.total} 个文件未检查成功，原因见进度框）`
        : '';
      return '<div class="empty err">本次检查被中途停止：' + scope + failedPart +
        ' —— 结果不代表没有问题。点「运行 AI 检查」可继续（已完成的发现会保留）。</div>';
    }
    if (last && last.total > 0 && last.failed >= last.total) {
      // v2.27：**取消也要说「中途停止」**。
      // 并行执行下（poolMap 默认 2 路），用户点停止时多个文件正在飞、一起抛错，
      // 于是走到这里时 failed 已经等于 total ——「全部未成功」把「被用户停止」这件事吞掉了，
      // 用户看到的是「本次检查未成功」，误以为模型/agent 坏了。
      // 另外这里原来把 `N` 写成了字面量，界面会直接显示「重试这 N 个文件」（占位符没替换）。
      const stopped = last.canceled === true;
      const head = stopped
        ? '本次检查被中途停止（原因见进度框）'
        : '本次检查未成功（原因见进度框）';
      return '<div class="empty err">' + head + '，不代表没有问题。' +
        (stopped ? '点「运行 AI 检查」可继续（已完成的发现会保留）。' : '') +
        '修好模型/agent 后点进度框下方的「重试这 ' + last.total + ' 个文件」只重跑没成功的文件。</div>';
    }
    // 部分失败：别把「其余文件没发现问题」说成「整次检查没问题」
    if (last && last.total > 0 && last.failed > 0) {
      return `<div class="empty err">${last.failed}/${last.total} 个文件未检查成功（原因见进度框）；` +
        '已检查过的文件里没有发现问题。点进度框下方的重试按钮可以只补这些文件。</div>';
    }
    if (Object.keys(state.store?.stale || {}).length) {
      return '<div class="empty">过时的改动尚无本轮检查结论。</div>';
    }
    // ② 全跑完且零发现。注意这里**不说**「都检查过了」：刷新后取消了也分不出来（见上面的注释）
    if (last && last.total > 0 && last.failed === 0) {
      return `<div class="empty">本次没有发现问题（共 ${last.total} 个文件）。点评审栏的「运行 AI 检查」可以再查一次。</div>`;
    }
    return '<div class="empty">还没有 AI 评审发现。点评审栏的「运行 AI 检查」开始检查（按严重度/类别/置信度输出结构化问题）。</div>';
  }

  function renderFindingsPanel() {
    const all = allFindings();
    const head = $('findingsHead');
    const list = $('findingsList');
    const states = state.store?.findingStates || {};
    const staleIds = Object.keys(state.store?.stale || {});
    const failed = staleIds.filter(id => states[id] === 'failed').length;
    const pending = staleIds.length - failed;
    const pendingLabel = state.fndLast?.canceled ? '尚未重新验证' : '重新检查中';
    const staleBadges = (pending ? `<span class="risk-chip none" title="旧结论尚未重新验证">${pendingLabel} <b>${pending}</b> 处</span>` : '') +
      (failed ? `<span class="risk-chip none" title="旧发现已保留，旧结论仍然过时">检查失败 <b>${failed}</b> 处</span>` : '');
    if (!all.length) {
      head.innerHTML = staleBadges;
      list.innerHTML = findingsEmptyHTML();
      return;
    }
    const open = all.filter(f => f.status === 'draft');
    const counts = { blocker: 0, major: 0, minor: 0, info: 0 };
    for (const f of open) { const s = effectiveSev(f); if (counts[s] !== undefined) counts[s]++; }
    // 头部徽章与评审栏风险徽章同义：点击即筛选，当前筛选中的等级高亮
    head.innerHTML = SEV_ORDER.map(s => {
      const on = counts[s] > 0;
      const active = state.sevFilter === s;
      return `<span class="risk-chip sev-chip ${s === 'blocker' ? '' : 'sev-' + s}${active ? ' active' : ''}${on ? '' : ' off'}" data-sev="${s}" title="${on ? '点击只看该等级' : '当前没有该等级的待处置项'}">${SEV_LABEL[s]} <b>${counts[s]}</b></span>`;
    }).join('') +
      (state.sevFilter
        ? `<span class="risk-chip none sev-clear" title="清除筛选，显示全部等级">✕ 只看「${SEV_LABEL[state.sevFilter]}」· 清除筛选</span>`
        : '') +
      (open.length < all.length ? `<span class="risk-chip none">已处置 ${all.length - open.length}</span>` : '') +
      staleBadges;
    head.querySelectorAll('.sev-chip:not(.off)').forEach(chip => {
      chip.addEventListener('click', () => {
        state.sevFilter = (state.sevFilter === chip.dataset.sev) ? null : chip.dataset.sev;
        renderFindingsPanel(); renderRiskBadges();
      });
    });
    const clr = head.querySelector('.sev-clear');
    if (clr) clr.addEventListener('click', () => { state.sevFilter = null; renderFindingsPanel(); renderRiskBadges(); });

    // 按当前严重度筛选列表（data-fi 仍指向 all 的下标，保证采纳/驳回/跳转不受影响）
    const shown = all.map((f, i) => ({ f, i })).filter(x => !state.sevFilter || effectiveSev(x.f) === state.sevFilter);
    // 注意：shown 的元素是 {f, i}（i 才是 all 的下标）。v2.15.22 之前这里解构的是 idx，
    // 结果 data-fi / 现在的 data-detail 全是 "undefined" —— 点标题跳转和详情都拿不到下标。
    list.innerHTML = shown.length ? shown.map(({ f, i: idx }) => {
      const ctx = (state.store && state.store.contexts) || {};
      const file = (ctx[f._hid] && ctx[f._hid].file) || '';
      const es = effectiveSev(f);
      return `<div class="fitem ${es} ${f.status === 'dismissed' ? 'dismissed' : ''}" data-fi="${idx}">` +
        '<div class="fi-head">' +
          `<span class="sev-tag"${sevOrigTip(f)}>${esc(SEV_LABEL[es] || es)}</span>` +
          `<span class="cat-tag">${esc(CAT_LABEL[f.category] || f.category)}</span>` +
          `<span class="conf-tag">置信 ${esc(f.confidence)}</span>` +
          // v2.26（§1.4）：结论来源（本次重新检查 / 内容未变复用 / 尚未重新验证）
          (() => {
            const fst = states[f._hid];
            if (!fst || fst === 'fresh' || !FSTATE_LABEL[fst]) return '';
            return `<span class="st-tag ${fst.startsWith('reused-') ? 'adopted' : 'draft'}" title="${esc(FSTATE_TIP[fst] || '')}">${esc(FSTATE_LABEL[fst])}</span>`;
          })() +
          `<span class="st-tag ${f.status}">${esc(ST_LABEL[f.status] || f.status)}</span>` +
        '</div>' +
        `<div class="fi-title">${esc(f.title)}</div>` +
        `<div class="fi-file" title="锚点 ${esc(f._hid)}">${esc(file)} · ${esc(findingPosText(f._hid))}${f.detectedBy ? ' · ' + esc(f.detectedBy) : ''}</div>` +
        (f.description ? `<div class="fi-desc">${esc(f.description)}</div>` : '') +
        // v2.7.0（5.3）：「依据」（evidence）与描述/建议同级展示，只读
        (f.evidence ? `<div class="fi-desc" title="${esc(f.evidence)}"><b>依据：</b>${esc(f.evidence)}</div>` : '') +
        (f.suggestion ? `<div class="fi-sug"><b>建议：</b>${esc(f.suggestion)}</div>` : '') +
        '<div class="fi-acts">' +
          (f.status === 'draft'
            ? `<button class="mini" data-act="adopt" data-hunk="${f._hid}" data-li="${f._li}">采纳（落为评审笔记）</button>` +
              `<button class="mini danger" data-act="dismiss" data-hunk="${f._hid}" data-li="${f._li}">驳回（误报）</button>`
            : `<button class="mini" data-act="reopen" data-hunk="${f._hid}" data-li="${f._li}">重新打开</button>`) +
          `<button class="mini" data-jump="${f._hid}">跳到代码</button>` +
          `<button class="mini" data-detail="${idx}" title="查看这条发现的完整证据链（依据 / 反例 / 前提 / 代码）">详情</button>` +
        '</div></div>';
    }).join('') : `<div class="empty">「${esc(SEV_LABEL[state.sevFilter] || state.sevFilter)}」等级下没有发现。点上方「清除筛选」查看全部。</div>`;

    // v2.15.47：被自动复核过滤掉的条目 —— 必须**可查**。
    // 用户口径是「上下文缺失的不作为问题呈现」，但静默消失会让人以为模型漏报，所以留一个折叠区：
    // 每条给出原因（有反证 / 搜不到证据）、复核结论原文，还能点开看完整证据链。
    const sup = suppressedFindings();
    if (sup.length) {
      const why = (f) => (f.suppressed && f.suppressed.reason === 'refuted') ? '搜到反证' : '搜不到证据支撑';
      list.innerHTML += `<details class="fnd-suppressed"><summary>已自动复核过滤 ${sup.length} 条（不作为问题呈现 · 点开看原因）</summary>` +
        sup.map(f => {
          const c = (state.store && state.store.contexts) || {};
          const file = (c[f._hid] && c[f._hid].file) || f.file || '';
          return `<div class="fitem suppressed">
            <div class="fi-head">
              <span class="sev-tag"${sevOrigTip(f)}>${esc(SEV_LABEL[effectiveSev(f)] || effectiveSev(f))}</span>
              <span class="cat-tag">${esc(CAT_LABEL[f.category] || f.category)}</span>
              <span class="st-tag">已过滤 · ${esc(why(f))}${f.suppressed && f.suppressed.rule ? ' · ' + esc(f.suppressed.rule) : ''}</span>
            </div>
            <div class="fi-title">${esc(f.title)}</div>
            <div class="fi-file">${esc(file)}${f.detectedBy ? ' · ' + esc(f.detectedBy) : ''}</div>
            ${f.suppressed && f.suppressed.note ? `<div class="fi-desc">复核结论：${esc(f.suppressed.note)}</div>` : ''}
            <div class="fi-acts"><button class="mini" data-sup-detail="1" data-hid="${esc(f._hid)}" data-li="${f._li}">看完整证据链</button></div>
          </div>`;
        }).join('') + '</details>';
      list.querySelectorAll('button[data-sup-detail]').forEach(btn => {
        btn.addEventListener('click', () => openFindingAt(btn.dataset.hid, btn.dataset.li));
      });
    }

    list.querySelectorAll('button[data-act]').forEach(btn => {
      btn.addEventListener('click', () => {
        actFinding(btn.dataset.hunk, Number(btn.dataset.li), btn.dataset.act);
      });
    });
    // 跳转序列 = 当前筛选后的顺序（去重），跳过去后卡片上能「上一条/下一条」
    const navIds = [...new Set(shown.map(x => x.f._hid).filter(Boolean))];
    const jumpFrom = (hunkId) => {
      const i = navIds.indexOf(hunkId);
      setFindNav(navIds, i < 0 ? 0 : i);
      closeModal($('findingsMask'));
      jumpToHunk(hunkId);
    };
    list.querySelectorAll('button[data-jump]').forEach(btn => {
      btn.addEventListener('click', () => jumpFrom(btn.dataset.jump));
    });
    // v2.15.22：详情按钮 —— 打开全屏证据面板（不关发现清单，关掉后还能回来）
    list.querySelectorAll('button[data-detail]').forEach(btn => {
      btn.addEventListener('click', () => openFindingDetail(Number(btn.dataset.detail)));
    });
    list.querySelectorAll('.fi-title').forEach(el => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', () => {
        const item = el.closest('.fitem');
        if (!item) return;
        const f = all[Number(item.dataset.fi)];
        if (f) jumpFrom(f._hid);
      });
    });
  }

  async function actFinding(hunkId, index, action) {
    try {
      const key = state.key, mr = state.mr;
      const r = await api('/api/findings/act', { key, hunkId, index, action });
      if (state.key !== key || state.mr !== mr) return;
      if (mr && r.noteSync?.publication) { mr.publication = r.noteSync; renderPublication(); }
      const list = ((state.store && state.store.findings) || {})[hunkId] || [];
      if (list[index]) list[index] = r.finding;
      updateCoverage(); renderFindingsPanel(); updateReviewBar({});
      if (state.currentHunkId === hunkId) renderCardBody(hunkId);
      toast(action === 'adopt' ? '已采纳并落成评论线程' : (action === 'dismiss' ? '已驳回（标记为误报）' : '已重新打开为待处置（草稿）'));
    } catch (e) { toast(e.message); }
  }

  // 跳转后短暂高亮这一处，避免「滚过去了但不知道是哪块」
  function flashHunk(rows) {
    rows.forEach(tr => { tr.classList.remove('hunk-flash'); void tr.offsetWidth; tr.classList.add('hunk-flash'); });
    setTimeout(() => rows.forEach(tr => tr.classList.remove('hunk-flash')), 2400);
  }

  function jumpToHunk(hunkId, opts) {
    const o = opts || {};
    const ctx = findHunk(hunkId);
    if (!ctx) { toast('该处改动不在当前差异里（代码可能已变化）'); return; }
    const idx = state.files.findIndex(f => f.path === ctx.file);
    if (idx < 0) { toast('该处所在文件不在当前文件列表里'); return; }
    // v2.14.3：目标文件可能正被「排除目录」藏着 —— 先切到「显示已排除」，
    // 否则跳过去只有一片空白（旅程节点 / 说明卡跳转都会撞上）
    if (!fileVisible(ctx.file)) { toggleExcluded(true); toast('该处所在文件在排除目录里，已临时显示'); }
    scheduleLoad(idx);
    const tryScroll = (n) => {
      const rows = [...document.querySelectorAll(`tr[data-hunk-id="${hunkId}"]`)];
      if (rows.length) {
        rows[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        flashHunk(rows);
        // 自动钉住说明卡片：鼠标一移开也不会消失，问题说明始终可见
        if (o.openCard !== false) {
          state.pinned = true;
          setTimeout(() => showCard(ctx.file, ctx.hunk, hunkId, rows[0]), 80);
        }
      } else if (n > 0) {
        setTimeout(() => tryScroll(n - 1), 300);
      } else {
        // v2.7.0：跳不过去不许静默 —— 说清是文件加载超时，并把这个文件在树里高亮出来让人自己点
        toast('该处所在文件加载超时，请从文件树手动打开');
        highlightFileInTree(ctx.file);
      }
    };
    setTimeout(() => tryScroll(12), 150);
  }

  // 在文件树里高亮某个文件（跳转失败的兜底指引）：必要时展开文件树并滚到它
  function highlightFileInTree(path) {
    if (!path) return;
    if (fold.side) setFold('side', false);
    const row = [...document.querySelectorAll('#fileTree .titem.file')].find(el => el.dataset.path === path);
    if (!row) {
      toast('文件树里找不到该文件（可能被筛选隐藏）：' + path);
      return;
    }
    row.scrollIntoView({ block: 'nearest' });
    row.style.outline = '2px solid var(--primary)';
    setTimeout(() => { row.style.outline = ''; }, 2400);
  }

  // 卡片跟随交互同步导航：看的是序列内的块 → 更新「第 n/N 条」；
  // 看的是序列外的块 → 退出导航，卡片显示该块自身状态（否则导航会一直停在跳转时那条）
  function syncFindNavWith(hunkId) {
    const n = state.findNav;
    if (!n) return;
    const i = n.ids.indexOf(hunkId);
    if (i >= 0) { if (n.i !== i) { n.i = i; renderFindNav(); } }
    else { state.findNav = null; renderFindNav(); }
  }

  // ---------- 从评审发现跳转后的「上一条 / 下一条 / 回到列表」 ----------
  function setFindNav(ids, i) {
    state.findNav = { ids: ids || [], i: i || 0 };
    renderFindNav();
  }
  function renderFindNav() {
    const nav = $('cardFindNav');
    if (!nav) return;
    const n = state.findNav;
    if (!n || !n.ids.length) { nav.classList.add('hidden'); return; }
    nav.classList.remove('hidden');
    $('findNavPos').textContent = `第 ${n.i + 1}/${n.ids.length} 条` + (state.sevFilter ? `（${SEV_LABEL[state.sevFilter]}）` : '');
    $('btnFindPrev').disabled = n.i <= 0;
    $('btnFindNext').disabled = n.i >= n.ids.length - 1;
  }
  function gotoFindOffset(d) {
    const n = state.findNav;
    // v2.15.23：以前这几处直接 return，用户点了「上一条/下一条」毫无反应。
    // 现在给一句可执行的下一步（提示本身就是需要审查的"反馈"）。
    if (!n) { toast('先从「发现清单」点一条发现，或用「跳到代码」进入逐条走查'); return; }
    const i = n.i + d;
    if (i < 0) { toast('已经是第一条了'); return; }
    if (i >= n.ids.length) { toast('已经是最后一条了'); return; }
    n.i = i; renderFindNav();
    jumpToHunk(n.ids[i]);
  }

  // ---------- 一键评审报告（HTML 自包含，可打印成 PDF） ----------
  $('btnReport').addEventListener('click', () => {
    if (!state.key) return;
    window.location.href = '/api/report?key=' + state.key + '&format=html';
    toast('评审报告已下载：浏览器打开后可「打印 → 另存为 PDF」');
  });

  // ================= v2.1 新增：认证 / 用户管理 / 在线评论 / 规则库 / 报告中心 / GitLab =================

  // ---------- v2.7.0：角色门控（前端只做「别让你点了才吃 403」，真正的授权仍在服务端） ----------
  // 权限映射与服务端 app/src/core/auth.js 的 ROUTE_PERMS 同源（该文件只读参考，前端不改它）。
  const ROLE_RANK = { viewer: 0, developer: 1, reviewer: 2, admin: 3, owner: 4 };
  const ROUTE_PERMS = {
    'GET /api/rating/profiles': 'viewer', 'GET /api/rating/audit': 'admin',
    'POST /api/rating/profiles/draft': 'admin', 'POST /api/rating/profiles/publish': 'admin',
    'POST /api/rating/profiles/bind': 'admin', 'POST /api/rating/profiles/unbind': 'admin',
    'POST /api/comments/confirm': 'reviewer', 'POST /api/comments/unconfirm': 'reviewer',
    'GET /api/rating': 'viewer', 'GET /api/rating/standard': 'viewer',
    'POST /api/rating/generate': 'developer', 'POST /api/rating/mail/preview': 'developer',
    'POST /api/rating/mail/send': 'developer', 'POST /api/rating/mail/retry': 'developer', 'GET /api/rating/mail/log': 'developer',
    'POST /api/diff': 'developer',
    'POST /api/generate': 'developer',
    'POST /api/critic/run': 'developer',
    // v2.14.0：走读旅程三个写接口，权限与 /api/generate 同级（服务于 src/core/auth.js 的 ROUTE_PERMS）
    'POST /api/journey/generate': 'developer', 'POST /api/journey/order': 'developer',
    'POST /api/journey/order-restore': 'developer',
    'POST /api/journey/progress': 'developer',
    'POST /api/ask': 'developer', 'POST /api/explain': 'developer',
    'POST /api/sel-explain': 'developer', 'POST /api/sel-ask': 'developer',
    'POST /api/comments/add': 'developer',
    'POST /api/gitlab/import': 'developer', 'POST /api/gitlab/open': 'viewer',
    // v2.23：GitLab 实例管理（与服务端 core/auth.js 的 ROUTE_PERMS 同源 —— 两边必须一起改）
    // v2.34 安全修复：这几个写接口提到 owner（能改 baseUrl / 触发带凭据的出网请求 = 能让平台
    // 把实例令牌发到别人的服务器）。只读列表与 Webhook 地址仍对 viewer 开放。
    'POST /api/gitlab/instances/save': 'owner', 'POST /api/gitlab/instances/delete': 'owner',
    'POST /api/gitlab/instances/test': 'owner', 'POST /api/gitlab/instances/regenerate-secret': 'owner',
    'POST /api/gitlab/instances/reveal-secret': 'owner', 'POST /api/gitlab/instances/test-git': 'owner',
    'GET /api/gitlab/instances/audit': 'owner',
    'POST /api/job/cancel': 'developer', 'POST /api/llm/test': 'developer',
    'POST /api/agent/status': 'developer',
    'POST /api/findings/generate': 'reviewer', 'POST /api/findings/act': 'reviewer',
    'POST /api/comments/act': 'reviewer', 'POST /api/hunk/keep': 'reviewer',
    'POST /api/store/clear': 'reviewer', 'POST /api/report/archive': 'reviewer',
    'POST /api/kb/add': 'reviewer', 'POST /api/kb/delete': 'reviewer',
    // v2.15.0：git 来源增删同步（与服务端 core/auth.js 的 ROUTE_PERMS 同级：reviewer）
    'POST /api/kb/source/add': 'reviewer', 'POST /api/kb/source/sync': 'reviewer',
    'POST /api/kb/source/delete': 'reviewer',
    'POST /api/gitlab/push': 'reviewer',
    'POST /api/settings': 'admin', 'POST /api/rules/save': 'admin', 'POST /api/rules/delete': 'admin',
    'POST /api/reports/delete': 'admin',
    'POST /api/users/create': 'admin', 'POST /api/users/update': 'admin',
    'POST /api/users/delete': 'owner',
    // v2.8.0 评测台：owner 专属（与服务端 ROUTE_PERMS 对齐）
    'POST /api/bench/run': 'owner', 'POST /api/bench/judge': 'owner', 'POST /api/bench/delete': 'owner', 'POST /api/bench/copy': 'owner'
  };
  const needRoleFor = route => ROUTE_PERMS[route] || 'viewer';
  // 个人模式（auth.enabled=false）= 本机单用户，服务端按 owner 处理，这里保持一致
  function currentRole() {
    if (state.authEnabled === false) return 'owner';
    return (state.user && state.user.role) || 'viewer';
  }
  function roleAllows(route) {
    return (ROLE_RANK[currentRole()] || 0) >= (ROLE_RANK[needRoleFor(route)] || 0);
  }
  function roleDenyTitle(route) {
    const need = needRoleFor(route);
    const cur = currentRole();
    return `需要${ROLE_LABELS[need] || need}权限（你当前是${ROLE_LABELS[cur] || cur}）`;
  }

  // 一个动作按钮的可用性 = 「现在有可操作对象」且「角色够」；角色不足永远赢（点下去只会吃 403）
  function setActionAvail(id, allow, route, unavailableTitle) {
    const el = $(id);
    if (!el) return;
    const okRole = route ? roleAllows(route) : true;
    el.disabled = !allow || !okRole;
    if (!okRole) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
    const reason = !okRole ? roleDenyTitle(route) : !allow && unavailableTitle;
    if (reason) {
      if (el.dataset.origTitle === undefined) el.dataset.origTitle = el.title || '';
      el.title = reason;
    } else if (el.dataset.origTitle !== undefined) {
      el.title = el.dataset.origTitle;
      delete el.dataset.origTitle;
    }
  }

  // 组合导致的置灰：只「禁用 + 换 title」，从不反过来启用（可用性由 setActionAvail 负责）
  function setPresetBlock(id, why) {
    const el = $(id);
    if (!el) return;
    if (why) {
      if (el.dataset.presetOrigTitle === undefined) el.dataset.presetOrigTitle = el.title || '';
      el.disabled = true;
      el.title = why;
    } else if (el.dataset.presetOrigTitle !== undefined) {
      el.title = el.dataset.presetOrigTitle;
      delete el.dataset.presetOrigTitle;
    }
  }

  // 汇总所有写操作按钮的可用性（幂等，可随处调用：登录后 / 打开弹窗时 / 刷新评审栏时）
  function syncActionAvailability() {
    const hasKey = !!state.key;
    const hasMd = !!(state.store && state.store.md);
    // BugFix(MR 生成)：MR 模式同样可以生成说明 —— 请求体带 mr，服务端 resolveMrRepo 拉源码后
    // 走与本地仓库完全一致的链路（此前 `&& !state.mr` 是 MR 还不支持生成时的旧限制，
    // 结果是 MR 态按钮永远禁用且不说原因，用户以为「API 没触发」）
    setActionAvail('btnGenerate', hasKey, 'POST /api/generate');
    setActionAvail('btnFindings', hasKey, 'POST /api/findings/generate');
    setActionAvail('btnCritic', hasMd, 'POST /api/critic/run', '先生成 AI 说明，再来审稿');
    setActionAvail('btnRegen', hasKey, 'POST /api/generate');
    setActionAvail('btnClear', hasKey, 'POST /api/store/clear');
    setActionAvail('btnArchive', hasKey, 'POST /api/report/archive');
    setActionAvail('btnReport', hasKey, null);
    setActionAvail('btnExport', hasMd, null);
    setActionAvail('btnKeepHunk', true, 'POST /api/hunk/keep');
    setActionAvail('btnGitlabPush', !!state.mr, 'POST /api/gitlab/push');
    setActionAvail('btnKbAdd', true, 'POST /api/kb/add');
    setActionAvail('btnKbGitAdd', true, 'POST /api/kb/source/add');
    const panel = $('ratingProfilesPanel');
    const canManageProfiles = roleAllows('POST /api/rating/profiles/draft');
    panel.classList.toggle('hidden', !canManageProfiles);
    if (!canManageProfiles && panel.open) { panel.open = false; $('ratingProfilesManager').replaceChildren(); }
    if (!canManageProfiles) showMailSettings(null);
    if (!roleAllows('POST /api/rating/mail/send')) {
      setActionAvail('ratingSend', false, 'POST /api/rating/mail/send');
      setActionAvail('ratingRetry', false, 'POST /api/rating/mail/retry');
    }
    setActionAvail('btnSettingsSave', true, 'POST /api/settings');
    setActionAvail('btnRulesSave', true, 'POST /api/rules/save');
    setActionAvail('btnRuleAdd', true, 'POST /api/rules/save');
    setActionAvail('btnAgentTest', true, 'POST /api/agent/status');
    setActionAvail('btnUserCreate', true, 'POST /api/users/create');
    // v2.18：主按钮还受「评审组合」约束 —— 没组合 / 组合失效一律置灰，
    // 而**原因写在工具条徽章 #presetBadge 上**（disabled 按钮不触发 click、title 在触屏不可见）。
    // presetsLoaded 之前不判（避免首屏把按钮误灰掉）。
    if (state.presetsLoaded) {
      setPresetBlock('btnGenerate', presetBlockReason('explain'));
      setPresetBlock('btnFindings', presetBlockReason('check'));
      // 徽章必须与按钮同步：它是「按钮旁边的那个原因」
      syncPresetBadge();
    }
    jrSyncAvailability();   // v2.14.0：走读旅程入口（只生成旅程 / 重新生成 / 空态里的生成）
  }

  // ---------- 认证（本地/团队模式通用：v2.3 起默认登录） ----------
  const ROLE_LABELS = { viewer: '只读访客', developer: '开发者', reviewer: '评审员', admin: '管理员', owner: '所有者' };

  // 登录模式：'login' | 'register'
  let loginMode = 'login';
  function setLoginMode(mode) {
    loginMode = mode === 'register' ? 'register' : 'login';
    const isReg = loginMode === 'register';
    $('loginTitle').textContent = isReg ? (state.needSetup ? '创建所有者账号' : '注册新账号') : '登录 · 智鉴 Argus';
    $('loginHint').textContent = isReg
      ? (state.needSetup ? '这是本实例的第一个账号：创建后即为所有者，可管理成员与权限。' : '注册后即可发表署名评论并 @ 其他成员。')
      : '登录后评论才会署名，也才能 @ 到具体成员。';
    $('loginSetupTip').classList.toggle('hidden', !state.needSetup);
    $('loginRegFields').classList.toggle('hidden', !isReg);
    $('btnLoginGo').classList.toggle('hidden', isReg);
    $('btnRegGo').classList.toggle('hidden', !isReg);
    $('btnLoginSwitch').textContent = isReg ? '已有账号，去登录' : '注册新账号';
    // 未初始化时（还没有任何账号）没有可登录的账号：只给「创建所有者账号」入口；
    // 邀请制（allowSignup: false）时不展示注册入口
    $('btnLoginSwitch').classList.toggle('hidden', (state.needSetup && isReg) || (!state.needSetup && !state.allowSignup && !isReg));
    $('loginPass').setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
    $('loginMsg').textContent = '';
  }
  function showLogin() {
    // v2.7.0：判 «明确关掉了登录» 而不是 «还没探测完» —— state.authEnabled 初始值是 false，
    // 用它做前置判断会把「探测完成前收到的 401」直接吞掉，用户看不到登录窗、也看不出为什么被拒。
    if (state.authEnabled === false) return;
    $('loginMsg').textContent = '';
    setLoginMode(state.needSetup ? 'register' : loginMode);
    openModal($('loginMask'));
    $('loginUser').focus();
  }
  $('btnLoginSwitch').addEventListener('click', () => setLoginMode(loginMode === 'register' ? 'login' : 'register'));
  $('btnLoginGo').addEventListener('click', doLogin);
  $('btnRegGo').addEventListener('click', doRegister);
  $('loginPass').addEventListener('keydown', e => { if (e.key === 'Enter') (loginMode === 'register' ? doRegister : doLogin)(); });
  $('loginDisplayName').addEventListener('keydown', e => { if (e.key === 'Enter') doRegister(); });

  async function doLogin() {
    const username = $('loginUser').value.trim();
    const password = $('loginPass').value;
    if (!username || !password) { $('loginMsg').textContent = '请输入用户名和密码'; return; }
    try {
      const r = await api('/api/auth/login', { username, password });
      closeModal($('loginMask'));
      if (!r.enabled || !r.user || r.user.username === 'local') { applyAuthState(null); return; }
      // v2.22.0 修复：登录接口就告诉了我们登录是开着的，必须同步这个事实。
      // 不同步的后果：state.authEnabled 停在初始值 false（页面加载时没人重新调 /api/auth/me），
      // 于是 applyAuthState 按「免登录模式」给顶栏下发状态 —— 用户明明登录了，
      // 「用户管理」「退出」却一直藏着，只有再刷新一次才出现（tests/ui/u6-signup.js 抓到的）。
      state.authEnabled = true;
      state.userReady = true;
      applyAuthState(r.user);
      // v2.7.0：登录成功后把因未登录被拦下的那次动作自动重放一次（否则用户要自己回忆刚才点了什么）。
      // 重放过就留在当前页（页面状态刚恢复，刷新反而会打断），没重放才走原来的刷新。
      const replayed = await replayPendingRequest();
      if (!replayed) location.reload();
    } catch (e) { $('loginMsg').textContent = e.message; }
  }
  async function doRegister() {
    const username = $('loginUser').value.trim();
    const password = $('loginPass').value;
    const displayName = $('loginDisplayName').value.trim();
    if (!username || !password) { $('loginMsg').textContent = '请输入用户名和密码'; return; }
    if (password.length < 6) { $('loginMsg').textContent = '密码至少 6 位'; return; }
    try {
      const r = await api('/api/auth/register', { username, password, displayName });
      closeModal($('loginMask'));
      state.needSetup = false;
      if (r.enabled !== false) state.authEnabled = true;   // 同上：注册成功即说明登录是开着的
      applyAuthState(r.user || null);
      const replayed = await replayPendingRequest();
      if (!replayed) location.reload();
    } catch (e) {
      if (e.code === 'USERNAME_TAKEN') {
        // 撞名 = 这个实例（或它指向的站点工作目录）里已经有这个账号：
        // 直接切到登录并保留已填用户名，别让用户对着注册框反复试
        state.needSetup = false;
        setLoginMode('login');
        $('loginMsg').textContent = `「${username}」已存在，请输入密码直接登录（忘记密码：管理员可在「用户管理」重置，owner 见文档「常见问题」）`;
      } else {
        $('loginMsg').textContent = e.message;
      }
    }
  }
  $('btnLogout').addEventListener('click', async () => {
    try { await api('/api/auth/logout', {}); } catch (e) { /* 忽略 */ }
    location.reload();
  });

  // =========================================================================
  // v2.20.4：只读访客（从 GitLab 深链点进来的未登录用户）
  // 用户原话：「只能看当前项目的，不能更改，必须要登陆后才可以重新触发一些说明啥的」
  // 实现要点：不是靠「藏按钮」敷衍 —— 服务端该拒的照样 401（见 authGate）；
  //   这里负责让他**看得清、动不了、知道去哪登录**。
  // =========================================================================
  const READONLY_BAR_ID = 'readonlyBar';

  function isReadonlyGuest() {
    // v2.22.0：必须是「明确的登录模式 + 确实没有用户」。
    // 老写法 `!!state.authEnabled && !state.user` 在探测期（authEnabled 已置 true、user 还没回来）
    // 会把**正在登录的人**判成只读访客，于是把 READONLY_HIDDEN 里的按钮全部揭开 ——
    // 刚登录的 viewer 一进来就看到「用户管理 / 评测台」，而且之后再没人收回（u6 的 7 条红）。
    // 探测期 state.userReady 还是 false，一律不判只读。
    return state.userReady === true && state.authEnabled === true && !state.user;
  }

  function ensureReadonlyBar() {
    let bar = document.getElementById(READONLY_BAR_ID);
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = READONLY_BAR_ID;
    bar.className = 'readonly-bar hidden';
    bar.innerHTML = '<span class="ro-icon">🔒</span>' +
      '<span class="ro-text">只读预览：你可以查看这次评审的全部内容，但不能修改或重新生成。</span>' +
      '<button id="btnReadonlyLogin" class="mini primary">登录后操作</button>';
    const header = document.querySelector('header');
    if (header && header.parentNode) header.parentNode.insertBefore(bar, header.nextSibling);
    else document.body.insertBefore(bar, document.body.firstChild);
    const btn = bar.querySelector('#btnReadonlyLogin');
    if (btn) btn.addEventListener('click', () => showLogin());
    return bar;
  }

  // 只读时要藏起来的「会改东西」的入口（含配置区、GitLab 导入、历史、设置等）
  const READONLY_HIDDEN = [
    'cfgSection', 'btnGitlab', 'btnHistory', 'btnDocs', 'btnSettings', 'btnUsers',
    'btnKb', 'btnRules', 'btnLogout', 'btnBench', 'btnFindingsPanel', 'btnComments',
    'btnReports', 'btnRatingStandard', 'btnRating', 'btnArchive', 'btnReport', 'btnExport', 'reportMenu'
  ];

  function applyReadonlyGuest() {
    const ro = isReadonlyGuest();
    // v2.22.0：只读态只负责「多藏一层」，不能替别人做决定。
    // 原实现是 for(READONLY_HIDDEN) el.classList.toggle('hidden', ro) —— 非只读时它会把
    // btnUsers / btnLogout / btnBench 一律**去掉** hidden，而 applyAuthState 刚按身份把它们藏好，
    // 于是刚登录的 viewer 一路看到「用户管理」「退出」「评测台」（u6 的 7 条红就是这么来的）。
    // 口径：只读 → 强制藏；非只读 → 只**揭开自己藏过的**那些，身份相关的交给 applyAuthState。

    document.body.classList.toggle('readonly-guest', ro);
    const bar = ensureReadonlyBar();
    bar.classList.toggle('hidden', !ro);
    for (const id of READONLY_HIDDEN) {
      const el = $(id);
      if (!el) continue;
      if (ro) { el.classList.add('hidden'); continue; }
      // 非只读：只揭开「上一轮由只读态藏起来」的那些（用 data 打标，不猜别人为何藏）
      if (el.dataset.roHidden === '1') { el.classList.remove('hidden'); delete el.dataset.roHidden; }
    }
    if (ro) for (const id of READONLY_HIDDEN) { const el = $(id); if (el) el.dataset.roHidden = '1'; }

    // 评审工具条上的所有操作按钮/开关一并禁用（但保留滚动与查看）
    if (ro) {
      document.querySelectorAll('#reviewBar button, #reviewBar input, #reviewBar select')
        .forEach((el) => {
          if (el.id === 'btnBarFold' || el.id === 'vmUnified' || el.id === 'vmSplit' || el.id === 'rbRepoCtx') return; // 只影响视图，不改数据
          el.disabled = true;
          el.title = '只读预览：登录后才能操作';
        });
    }
  }

  function applyAuthState(user) {
    state.user = user;
    state.userReady = true;
     // 调用到这里说明「身份已经确定」（登录 / 未登录 / 个人模式）
    const chip = $('userChip');
    // v2.22.0 修复：探测 /api/auth/me 期间 state.authEnabled 还是初始值 false，
    // 「用户管理」与「退出」会被这一步误判成「免登录模式」而藏起来，之后没有任何代码再把它揭开 ——
    // 实测（auth 开启）页面顶栏明明显示「张明宝 · 所有者」，却少了「用户管理」和「退出」两个入口，
    // 用户只能重新登录一次才出现。所以这两颗按钮的显隐统一按**使用者身份**推导，不依赖 authEnabled。
    const canAdmin = !!(user && ['admin', 'owner'].includes(user.role));
    // 「退出」只在**确实是登录用户**时出现；免登录个人模式（auth.enabled=false）没有退出这回事
    const canLogout = !!(user && user.username !== 'local') && state.authEnabled !== false;
    // 顶栏身份胶囊与上面两颗按钮同源推导：登录模式显示「张三 · 所有者」，个人模式显示「本地模式」
    if (user && user.username !== 'local') {
      chip.textContent = `${user.displayName || user.username} · ${ROLE_LABELS[user.role] || user.role}`;
      chip.classList.remove('hidden');
    } else if (!state.authEnabled) {
      // 免登录个人模式：顶栏仍标明「本地模式」，作者记为 local
      chip.textContent = '本地模式';
      chip.classList.remove('hidden');
    } else {
      chip.classList.add('hidden');
    }
    // v2.22.0：登录状态下「用户管理」「退出」按身份下发显隐；未登录时一律隐藏。
    // （探索日志见 tests/acceptance/journey-overview.md 的「附带修复」一节：
    //   探测期 state.user 为空 / authEnabled 是初始值，且按钮在后续 await 之后会被重新揭开 ——
    //   这里不做「未知就保持现状」的推测，直接按当前已知身份下定论。）
    $('btnLogout').classList.toggle('hidden', !canLogout);
    $('btnUsers').classList.toggle('hidden', !canAdmin);

    // v2.22.0 修复（评测台入口一直显示）：syncBenchEntry 的判据必须是「已确认是 owner」——
    // 探测期 state.authEnabled 还是 false，currentRole() 会把「还不知道是谁」当成 owner，
    // 于是开机那一瞬就把入口露出来了；之后再没有任何代码把它收回去（u6 抓到的 7 条红）。
    syncBenchEntry();
    // v2.7.0：角色一变，所有写操作按钮的可用性都要跟着变（生成/检查/归档/知识库/设置…）
    syncActionAvailability();
    // v2.20.4：未登录访客 → 只读（藏起配置区与所有写入口，顶部给一条说明）
    applyReadonlyGuest();
  }

  // 成员列表（评论 @ 提示用）：已登录即可读（viewer 起）
  async function loadMembers(force) {
    if (!state.authEnabled || !state.user) { state.members = []; return state.members; }
    if (state.members.length && !force) return state.members;
    try {
      const r = await api('/api/users/list');
      state.members = (r.users || []).map(u => ({
        id: u.id, username: u.username, displayName: u.displayName || u.username, role: u.role
      }));
    } catch (e) { state.members = state.members || []; }
    return state.members;
  }
  function memberOf(username) {
    return (state.members || []).find(m => m.username === username) || null;
  }
  // 作者显示名：有成员记录用显示名，否则回落到用户名（AI 草稿 / local 原样显示）
  function authorLabel(author) {
    const m = memberOf(author);
    return m ? (m.displayName || m.username) : author;
  }
  // 在光标处插入文本（@用户名）
  function insertAtCursor(el, text) {
    const start = el.selectionStart === null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd === null ? el.value.length : el.selectionEnd;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    const pos = start + text.length;
    try { el.setSelectionRange(pos, pos); } catch (e) { /* 忽略不支持的浏览器 */ }
    el.focus();
  }
  // 头像色块：按用户名稳定取色（同一人始终是同一个颜色）
  const AVATAR_COLORS = ['#3B5BDB', '#C92A2A', '#2F9E44', '#D97706', '#7048E8', '#0C8599', '#E8590C'];
  function avatarColor(name) {
    let h = 0;
    for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) % 100000;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }
  async function renderMentionBar(barId, textareaId) {
    const bar = $(barId);
    if (!bar) return;
    if (!state.authEnabled || !state.user) { bar.innerHTML = ''; bar.classList.add('hidden'); return; }
    const members = await loadMembers();
    if (!members.length) { bar.innerHTML = ''; bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    bar.innerHTML = '<span class="mention-label">@ 提及</span>' +
      members.filter(m => m.username !== (state.user && state.user.username)).map(m =>
        `<span class="mention-chip" data-muser="${esc(m.username)}" title="@${esc(m.username)} · ${ROLE_LABELS[m.role] || m.role}">` +
          `<i class="avatar-dot" style="background:${avatarColor(m.username)}"></i>${esc(m.displayName || m.username)}` +
        '</span>').join('');
    bar.querySelectorAll('span[data-muser]').forEach(chip => {
      chip.addEventListener('click', () => {
        const ta = $(textareaId);
        if (ta) insertAtCursor(ta, '@' + chip.dataset.muser + ' ');
      });
    });
  }

  async function initAuth() {
    try {
      const r = await api('/api/auth/me');
      state.authEnabled = !!r.enabled;
      state.needSetup = !!r.needSetup;
      state.allowSignup = r.allowSignup !== false;
      if (!state.authEnabled) {
        applyAuthState(null);
        return true; // 免登录个人模式：直接可用
      }
      applyAuthState(r.user || null);
      if (!r.user) { showLogin(); return false; }
      await loadMembers();
      return true;
    } catch (e) { return true; /* 接口异常按个人模式继续 */ }
  }

  // ---------- 用户管理（admin/owner） ----------
  $('btnUsers').addEventListener('click', openUsers);
  $('btnUsersClose').addEventListener('click', () => closeModal($('usersMask')));
  async function openUsers() {
    $('usersMsg').textContent = '';
    await renderUsers();
    openModal($('usersMask'));
  }
  async function renderUsers() {
    let r;
    try { r = await api('/api/users/list'); }
    catch (e) { $('usersList').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    const el = $('usersList');
    el.innerHTML = r.users.map(u =>
      `<div class="user-item">` +
        `<b>${esc(u.displayName || u.username)}</b>` +
        `<span class="hint">@${esc(u.username)} · ${ROLE_LABELS[u.role] || u.role} · ${fmtTime(u.createdAt)}</span>` +
        `<span class="spacer"></span>` +
        (u.disabled ? '<span class="risk-chip none">已停用</span>' : '') +
        `<select data-urole="${u.id}">` +
          ['viewer', 'developer', 'reviewer', 'admin', 'owner'].map(ro =>
            `<option value="${ro}" ${ro === u.role ? 'selected' : ''}>${ROLE_LABELS[ro]}</option>`).join('') +
        `</select>` +
        `<button class="mini" data-ureset="${u.id}" title="重置密码">重置密码</button>` +
        `<button class="mini" data-udis="${u.id}">${u.disabled ? '启用' : '停用'}</button>` +
        `<button class="mini danger" data-udel="${u.id}">删除</button>` +
      '</div>').join('');
    el.querySelectorAll('select[data-urole]').forEach(sel => {
      sel.addEventListener('change', async () => {
        try {
          await api('/api/users/update', { id: sel.dataset.urole, role: sel.value });
          toast('角色已更新'); renderUsers();
        } catch (e) { $('usersMsg').textContent = e.message; renderUsers(); }
      });
    });
    el.querySelectorAll('button[data-ureset]').forEach(btn => {
      btn.addEventListener('click', async () => {
        // v2.7.0（5.6）：重置密码改为前端生成随机密码，不再让管理员手输明文
        const u = r.users.find(x => x.id === btn.dataset.ureset);
        if (!confirm(`将为「${u ? (u.displayName || u.username) : ''}」生成随机新密码，旧密码立即失效。继续？`)) return;
        const pw = genRandomPassword();
        try {
          await api('/api/users/update', { id: btn.dataset.ureset, password: pw });
          // 只显示这一次：复制后线下告知用户
          prompt('密码已重置，请复制新密码并线下告知用户（只显示这一次）：', pw);
        } catch (e) { $('usersMsg').textContent = e.message; }
      });
    });
    el.querySelectorAll('button[data-udis]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          const u = r.users.find(x => x.id === btn.dataset.udis);
          await api('/api/users/update', { id: btn.dataset.udis, disabled: !(u && u.disabled) });
          renderUsers();
        } catch (e) { $('usersMsg').textContent = e.message; }
      });
    });
    el.querySelectorAll('button[data-udel]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('确定删除该用户？')) return;
        try {
          await api('/api/users/delete', { id: btn.dataset.udel });
          renderUsers();
        } catch (e) { $('usersMsg').textContent = e.message; }
      });
    });
  }
  // 重置密码用：加密安全随机口令（剔除易混淆字符，12 位）
  function genRandomPassword() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    const buf = new Uint32Array(12);
    crypto.getRandomValues(buf);
    return Array.from(buf, n => chars[n % chars.length]).join('');
  }
  $('btnUserCreate').addEventListener('click', async () => {
    try {
      await api('/api/users/create', {
        username: $('newUserName').value.trim(),
        displayName: $('newUserDisplayName').value.trim(),
        password: $('newUserPass').value,
        role: $('newUserRole').value
      });
      $('newUserName').value = ''; $('newUserDisplayName').value = ''; $('newUserPass').value = '';
      $('usersMsg').textContent = '';
      toast('用户已创建');
      renderUsers();
    } catch (e) { $('usersMsg').textContent = e.message; }
  });

  // ---------- v2.2：行内评论浮层（diff 改动行直接评论，自动锚定 hunk） ----------
  const icBox = $('icBox');
  let icHunkId = null;
  // anchorRect：调用方已经量好的矩形（先量再隐藏的场景，如悬浮卡的「评论此改动」）
  function openInlineComment(hunkId, anchorEl, anchorRect) {
    if (!state.key) { toast('先加载仓库差异或 MR'); return; }
    const ctx = findHunk(hunkId);
    if (!ctx) { toast('找不到该处改动'); return; }
    icHunkId = hunkId;
    $('icFile').textContent = ctx.file;
    $('icPos').textContent = hunkPosText(ctx.hunk);
    $('icPos').title = ctx.hunk.header || '';
    $('icBody').value = '';
    $('icType').value = 'note';
    renderIcThread(hunkId);
    renderMentionBar('icMentionBar', 'icBody');   // 成员 @ 提示
    icBox.classList.remove('hidden');
    const r = anchorRect || (anchorEl ? anchorEl.getBoundingClientRect() : null);
    if (r && (r.width || r.height)) {
      const w = icBox.offsetWidth || 380;
      let left = Math.min(Math.max(8, r.right - w), Math.max(8, window.innerWidth - w - 16));
      let top = r.bottom + 8;
      if (top + 260 > window.innerHeight - 12) top = Math.max(12, Math.min(r.top - 270, window.innerHeight - 272));
      icBox.style.left = Math.round(left) + 'px';
      icBox.style.top = Math.round(top) + 'px';
    } else {
      // 兜底：量不到锚点就贴右上角居中，至少不会跑到屏幕外
      icBox.style.left = Math.round(Math.max(8, (window.innerWidth - (icBox.offsetWidth || 380)) / 2)) + 'px';
      icBox.style.top = '80px';
    }
    setTimeout(() => $('icBody').focus(), 50);
  }
  function closeInlineComment() { icBox.classList.add('hidden'); icHunkId = null; }
  function renderIcThread(hunkId) {
    const el = $('icThread');
    const list = commentsOf(hunkId);
    if (!list.length) { el.innerHTML = '<div class="hint">该处还没有评论，你将是第一条。</div>'; return; }
    el.innerHTML = list.map(commentHtml).join('');
  }
  $('icClose').addEventListener('click', closeInlineComment);
  $('icCancel').addEventListener('click', closeInlineComment);
  $('icBody').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('icSend').click();
  });
  $('icSend').addEventListener('click', async () => {
    // v2.15.23：以前这里静默 return，用户点「发布评论」毫无反应、也不知道缺什么
    if (!state.key) { toast('还没加载评审产物，先加载仓库并查看一次差异'); return; }
    if (!icHunkId) { toast('先在代码行上打开行内评论框（点行尾的评论图标），再发布'); return; }
    const text = $('icBody').value.trim();
    if (!text) { toast('评论内容为空'); return; }
    try {
      if (!await postReviewComment(icHunkId, text, $('icType').value)) return;
      $('icBody').value = '';
      renderIcThread(icHunkId);
      updateCoverage();
      refreshCommentCount();
      if (!$('commentsMask').classList.contains('hidden')) renderComments();
      toast('评论已发布（锚定该处改动）');
    } catch (e) { toast(e.message); }
  });
  // 悬浮卡上「评论此改动」
  $('btnCardComment').addEventListener('click', () => {
    const id = state.currentHunkId;
    if (!id) return;
    // v2.7.0：先量位置再隐藏 —— 隐藏后 getBoundingClientRect() 全是 0，浮层会弹到左上角。
    // 卡片量不到（还没布局 / 已被隐藏）就退回当前 hunk 的改动行做锚点。
    let r = null;
    const cr = card.getBoundingClientRect();
    if (cr && (cr.width || cr.height)) r = cr;
    if (!r) {
      const row = document.querySelector(`tr[data-hunk-id="${id}"]`);
      if (row) r = row.getBoundingClientRect();
    }
    state.pinned = false;
    hideCard();
    openInlineComment(id, null, r);
  });
  // 行内评论浮层拖拽（与说明卡一致的体验）
  (() => {
    const head = icBox.querySelector('.card-head');
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', e => {
      if (e.target.tagName === 'BUTTON') return;
      dragging = true;
      sx = e.clientX; sy = e.clientY;
      ox = icBox.offsetLeft; oy = icBox.offsetTop;
      e.preventDefault();
    });
    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      icBox.style.left = Math.max(4, Math.min(window.innerWidth - 120, ox + e.clientX - sx)) + 'px';
      icBox.style.top = Math.max(4, Math.min(window.innerHeight - 80, oy + e.clientY - sy)) + 'px';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  })();

  // ---------- v2.2 / v2.5：弹窗交互（免滚到底才能关） ----------
  // 每个弹窗右上角注入 ✕；点遮罩空白处关闭；ESC 关闭最上层。
  // 例外：登录弹窗（团队模式必须登录）与站点工作目录引导（只能选完 / 用默认目录，不许 ESC、点遮罩、✕ 关掉）。
  function topVisibleMask() {
    const masks = [...document.querySelectorAll('.mask')].filter(m => !m.classList.contains('hidden'));
    return masks.length ? masks[masks.length - 1] : null;
  }
  function hideMask(m) {
    if (!m) return;
    if (m.id === 'loginMask' || m.id === 'siteMask') return;
    // v2.18：评审组合编辑视图有未保存修改时，Esc / ✕ / 点遮罩**都不关闭**，改给行内提示；
    // 第二次 Esc 才放弃（不弹第三层确认框 —— 弹窗层级已满，且这是低级确认）。
    if (m.id === 'presetMask') {
      const editing = !$('presetEditView').classList.contains('hidden');
      if (editing && isPresetFormDirty() && !state.presetDiscardArmed) {
        state.presetDiscardArmed = true;
        $('presetFormMsg').className = 'msg';
        $('presetFormMsg').textContent = '有未保存的修改：点「保存」，或再按一次 Esc /「← 返回列表」放弃。';
        return;
      }
      closePresetManager();
      return;
    }
    // v2.15.0：分支选择窗被 ✕ / 点遮罩 / ESC 关掉 = 取消本次生成（不重发请求，只给一句提示）
    if (m.id === 'kbBrMask') kbBranchCancel();
    closeModal(m);
  }

  // ---------- v2.7.0：弹窗焦点管理（openModal / closeModal） ----------
  // 问题：原来只要有新弹窗，焦点就留在触发它的按钮上（甚至被 body 吃掉），键盘用户开完弹窗要 Tab 十几次
  // 才能进到弹窗里；关掉后又不知道焦点跑哪去了。这里统一：记住原焦点 → 打开后聚焦首个可交互元素 →
  // Tab 在最上层弹窗内循环 → 关闭后还原焦点。
  const modalStack = [];    // [{ mask, prevFocus }]
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';

  function focusablesIn(root) {
    return [...root.querySelectorAll(FOCUSABLE)].filter(el => {
      if (el.disabled) return false;
      let p = el;
      while (p && p !== root) {
        if (p.classList && p.classList.contains('hidden')) return false;
        p = p.parentElement;
      }
      return true;
    });
  }

  function openModal(mask) {
    if (!mask) return;
    const already = modalStack.find(x => x.mask === mask);
    const modal = mask.querySelector('.modal') || mask;
    // 语义化：读屏把整块当成一个模态对话框
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    if (!modal.getAttribute('aria-label')) {
      const h = modal.querySelector('h3');
      if (h) modal.setAttribute('aria-label', (h.textContent || '').trim());
    }
    mask.classList.remove('hidden');
    // v2.9.7：后打开的一定在上层 —— 所有 .mask 原本都是 z-index:2000，
    // 从成本确认窗里再开目录树时，树在 DOM 里更靠前就会被盖住。
    if (already) {
      mask.style.zIndex = String(2000 + modalStack.findIndex(x => x.mask === mask) * 10);
      return;
    }
    modalStack.push({ mask, prevFocus: document.activeElement });
    mask.style.zIndex = String(2000 + (modalStack.length - 1) * 10);
    // 聚焦首个可交互元素：优先主操作按钮（= 用户最可能做的事），否则第一个输入框 / 链接
    const list = focusablesIn(modal);
    const target = list.find(el => el.classList.contains('primary')) || list[0] || modal;
    // B3：**不要**把弹窗滚到底。确认窗的 primary 在底部，focus() 默认会把长弹窗整体滚下去，
    // 结果第一屏直接从「附加产物」开始，标题、成本、评审组合全在屏幕外。preventScroll 保位置，
    // 老浏览器不支持该选项时退回 focus() 再把滚动位置复位。
    try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) { /* 忽略 */ } }
    try { modal.scrollTop = 0; } catch (e) { /* 忽略 */ }
  }

  function closeModal(mask) {
    const m = mask || (modalStack.length ? modalStack[modalStack.length - 1].mask : null);
    if (!m) return;
    if (m.id === 'settingsMask') $('smtpPass').value = '';
    if (m.id === 'histMask') endHistoryView();
    if (m.id === 'ratingMask') resetRatingCard();
    if (m.id === 'ratingMail') {
      mailDialog = null;
      $('ratingTo').value = '';
      $('ratingMailLog').replaceChildren();
      $('ratingMailResult').textContent = '';
      $('ratingSend').disabled = $('ratingRetry').disabled = true;
      $('ratingSend').title = '请先打开邮件预览';
      $('ratingSubject').textContent = $('ratingMessage').textContent = '';
      $('ratingCopy').disabled = true;
      $('ratingCopy').title = '请先打开评级的邮件预览';
    }
    if (m.id === 'ratingStandardMask') ratingStandardRequest++;
    m.classList.add('hidden');
    const idx = modalStack.findIndex(x => x.mask === m);
    const prevFocus = idx >= 0 ? modalStack[idx].prevFocus : null;
    if (idx >= 0) modalStack.splice(idx, 1);
    if (prevFocus && prevFocus !== document.body && document.contains(prevFocus) &&
        typeof prevFocus.focus === 'function') {
      try { prevFocus.focus(); return; } catch (e) { /* 忽略 */ }
    }
    // 原焦点已随 DOM 重建消失：退到上一个还开着的弹窗里，否则交回文档（别把焦点留在已隐藏的弹窗里）
    const top = modalStack[modalStack.length - 1];
    if (top) {
      const l = focusablesIn(top.mask.querySelector('.modal') || top.mask);
      if (l[0]) { try { l[0].focus(); } catch (e) { /* 忽略 */ } }
    }
  }

  // Tab 循环限定在最上层弹窗内（不开弹窗时不拦截，页面里照常 Tab）
  document.addEventListener('keydown', e => {
    if (e.key !== 'Tab') return;
    const top = modalStack[modalStack.length - 1];
    if (!top) return;
    const modal = top.mask.querySelector('.modal') || top.mask;
    const list = focusablesIn(modal);
    if (!list.length) return;
    const first = list[0], last = list[list.length - 1];
    const active = document.activeElement;
    if (!modal.contains(active)) { e.preventDefault(); first.focus(); return; }
    if (e.shiftKey && (active === first || active === modal)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  });

  document.querySelectorAll('.mask').forEach(mask => {
    if (mask.id !== 'siteMask' && !mask.querySelector('.mask-x')) {
      // v2.4：目录选择弹窗在 HTML 里已有 #fsClose，别再注入一个重复的 ✕
      const x = document.createElement('button');
      x.className = 'mask-x mask-x-sticky'; // v2.9.2：自动注入的 ✕ 吸顶，长弹窗滚到底也能直接关
      x.textContent = '✕';
      x.title = '关闭（ESC）';
      x.addEventListener('click', e => { e.stopPropagation(); hideMask(mask); });
      mask.querySelector('.modal').prepend(x); // 放到内容最前，配合 position:sticky 吸顶
    }
    mask.addEventListener('mousedown', e => {
      if (e.target === mask) hideMask(mask);   // 只有点在遮罩空白处才关（modal 内部点击不误关）
    });
  });

  // ---------- v2.7.0：浮层关闭顺序（Esc 用；也用于「一次只留一层」） ----------
  function closeTopLayer() {
    if (!icBox.classList.contains('hidden')) { closeInlineComment(); return true; }
    if (!selCardEl.classList.contains('hidden')) {
      // v2.15.24：放大态先收回原位，再按一次才关闭（Esc 一次只退一层）
      if (selCardEl.classList.contains('expanded')) { setExpanded('sel', false); return true; }
      closeSelCard();
      return true;
    }
    if (hintOn) { hideSelHint(); return true; }
    // v2.15.46 修：弹窗（.mask）盖在说明卡之上（openModal 会把它的 z-index 提到卡片上层），
    // Esc 必须先关最上面那层。原来先判 card 再判 mask —— 从说明卡的发现条目打开详情弹窗后按 Esc，
    // 关掉的是**背后的说明卡**，上面的弹窗还在（2026-11-26 实测，u8 断言抓到）。
    const m = topVisibleMask();
    if (m && m.id !== 'siteMask') { hideMask(m); return true; }
    if (!card.classList.contains('hidden')) {
      if (card.classList.contains('expanded')) { setExpanded('card', false); return true; }
      state.pinned = false;
      card.classList.add('hidden');
      $('btnKeepHunk').classList.add('hidden');
      state.findNav = null; renderFindNav();
      return true;
    }
    const mm = $('moreMenu'), rm = $('reportMenu');
    if (mm && mm.open) { mm.open = false; return true; }
    if (rm && rm.open) { rm.open = false; return true; }
    return false;
  }

  // ---------- v2.7.0：键盘快捷键（集中到一个 handler，避免多处 keydown 互相打架） ----------
  // j / k：下一处 / 上一处改动（与 vim 一致）；n / p：下一条 / 上一条发现；/：聚焦文件搜索；Esc：关最上层浮层
  function isTypingTarget(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!el.isContentEditable;
  }
  function visibleHunkIds() {
    const out = [];
    const seen = new Set();
    document.querySelectorAll('#diffView tr[data-hunk-id]').forEach(tr => {
      const id = tr.dataset.hunkId;
      if (!id || seen.has(id)) return;
      seen.add(id); out.push(id);
    });
    return out;
  }
  function gotoAdjacentHunk(delta) {
    const ids = visibleHunkIds();
    if (!ids.length) { toast('当前没有可跳转的改动'); return; }
    let i = ids.indexOf(state.currentHunkId);
    if (i < 0) i = delta > 0 ? -1 : ids.length;
    const next = ids[Math.min(ids.length - 1, Math.max(0, i + delta))];
    if (!next || next === state.currentHunkId) { toast(delta > 0 ? '已经是最后一处改动' : '已经是第一处改动'); return; }
    jumpToHunk(next);
  }
  function gotoAdjacentFinding(delta) {
    const list = allFindings().filter(f => !state.sevFilter || effectiveSev(f) === state.sevFilter);
    const ids = [...new Set(list.map(f => f._hid).filter(Boolean))];
    if (!ids.length) { toast('还没有可跳转的发现'); return; }
    let i = ids.indexOf(state.currentHunkId);
    if (i < 0) i = delta > 0 ? -1 : ids.length;
    const idx = Math.min(ids.length - 1, Math.max(0, i + delta));
    const next = ids[idx];
    if (!next) return;
    setFindNav(ids, idx);
    jumpToHunk(next);
  }
  document.addEventListener('keydown', e => {
    // Esc 优先：任何场景下都要能关掉最上层浮层（输入框里也一样，但不吞掉用户的输入内容）
    if (e.key === 'Escape') {
      if (closeTopLayer()) e.preventDefault();
      return;
    }
    if (isTypingTarget(e.target)) return;     // 正在打字：快捷键一律让路
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!e.key) return;
    const k = e.key;
    // v2.13.0：焦点在文件树里时 j/k 归树用（选文件），不再跳改动处；n/p 仍可跳发现
    const inTree = !!(e.target && e.target.closest && e.target.closest('#fileTree'));
    if (!inTree) {
      if (k === 'j' || k === 'J') { e.preventDefault(); gotoAdjacentHunk(1); return; }
      if (k === 'k' || k === 'K') { e.preventDefault(); gotoAdjacentHunk(-1); return; }
    }
    if (k === 'n' || k === 'N') { e.preventDefault(); gotoAdjacentFinding(1); return; }
    if (k === 'p' || k === 'P') { e.preventDefault(); gotoAdjacentFinding(-1); return; }
    if (k === '/') {
      e.preventDefault();
      if (fold.side) setFold('side', false);
      const f = $('fileFilter');
      if (f) { f.focus(); f.select(); }
    }
  });

  // ---------- 在线评论（M2a） ----------
  const CM_TYPE_LABEL = { blocking: '阻塞意见', suggestion: '建议', question: '提问', note: '笔记' };
  function commentsOf(hunkId) {
    return ((state.store && state.store.comments) || {})[hunkId] || [];
  }
  function allCommentThreads() {
    const out = [];
    const comments = (state.store && state.store.comments) || {};
    for (const [hid, list] of Object.entries(comments)) {
      const ctx = (state.store.contexts || {})[hid];
      const file = (ctx && ctx.file) || '';
      const roots = [];
      const byId = new Map();
      for (const c of list || []) {
        byId.set(c.id, c);
        if (!c.parentId || !byId.has(c.parentId)) roots.push({ root: c, replies: [] });
        else {
          const p = byId.get(c.parentId);
          const t = roots.find(r => r.root === p || r.root.id === c.parentId);
          if (t) t.replies.push(c); else roots.push({ root: c, replies: [] });
        }
      }
      for (const t of roots) {
        t.resolved = t.root.status === 'resolved' || t.replies.some(r => r.status === 'resolved');
        out.push({ hid, file, header: ctx ? ctx.header : '', ...t });
      }
    }
    return out;
  }
  function refreshCommentCount() {
    const el = $('commentCount');
    if (!el) return;
    const threads = allCommentThreads();
    el.textContent = threads.length ? ` ${threads.length}` : '';
  }
  $('btnComments').addEventListener('click', openComments);
  $('btnCommentsClose').addEventListener('click', () => closeModal($('commentsMask')));

  async function openComments() {
    if (!state.key) { toast('先加载仓库差异或 MR'); return; }
    await refreshStore();
    renderComments();
    openModal($('commentsMask'));
  }

  function renderComments() {
    const list = $('commentsList');
    const threads = allCommentThreads();
    const canAdd = roleAllows('POST /api/comments/add'), canAct = roleAllows('POST /api/comments/act');
    $('commentsMask').querySelector('.comment-add').classList.toggle('hidden', !canAdd);
    const open = threads.filter(t => !t.resolved).length;
    $('commentsStat').textContent = threads.length ? `（${threads.length} 个线程 · 讨论中 ${open}）` : '';
    if (!threads.length) {
      list.innerHTML = '<div class="empty">还没有评论。在上方选择一处改动发布第一条评审意见；采纳的 AI 发现也会出现在这里。</div>';
    } else {
      list.innerHTML = threads.map((t, i) =>
        `<div class="cm-thread ${t.resolved ? 'resolved' : ''}" data-i="${i}">` +
          `<div class="cmt-file" data-jump="${t.hid}">${esc(t.file || t.hid)} <span class="hint">${esc((t.header || '').slice(0, 40))}</span></div>` +
          commentHtml(t.root, t) +
          t.replies.map(r => commentHtml(r, t)).join('') +
          `<div class="cmt-acts">` +
            (!canAct ? '' : t.resolved
              ? `<button class="mini" data-cact="reopen" data-hid="${t.hid}" data-cid="${t.root.id}">重新打开</button>`
              : `<button class="mini" data-cact="resolve" data-hid="${t.hid}" data-cid="${t.root.id}">✓ 解决（resolve）</button>`) +
            (canAdd ? `<button class="mini" data-creply="${t.hid}" data-cid="${t.root.id}">回复</button>` : '') +
          `</div>` +
          `<div class="cmt-reply hidden" data-replybox="${t.hid}-${t.root.id}">` +
            `<textarea rows="2" placeholder="回复…支持 @用户名"></textarea>` +
            `<button class="mini primary" data-rsend="${t.hid}" data-cid="${t.root.id}">发送</button>` +
          `</div>` +
        '</div>').join('');
      list.querySelectorAll('[data-confirm-action]').forEach(btn => {
        btn.onclick = async () => {
          const box = btn.closest('[data-comment-confirm]'), remove = btn.dataset.confirmAction === 'unconfirm';
          const payload = { key: state.key, hunkId: box.dataset.hid, commentId: box.dataset.commentConfirm };
          if (!remove) {
            payload.severity = box.querySelector('select').value;
            payload.reason = box.querySelector('textarea').value.trim();
            if (!payload.reason) { toast('请填写人工验证理由'); return; }
          }
          btn.disabled = true;
          try {
            await api(remove ? '/api/comments/unconfirm' : '/api/comments/confirm', payload);
            await refreshStore();
            renderComments();
            toast(remove ? '已撤销确认' : '已确认为正式问题');
          } catch (e) { toast(e.data?.error || e.message); }
          finally { btn.disabled = false; }
        };
      });
      list.querySelectorAll('button[data-cact]').forEach(btn => {
        btn.addEventListener('click', () => actComment(btn.dataset.hid, btn.dataset.cid, btn.dataset.cact));
      });
      list.querySelectorAll('button[data-creply]').forEach(btn => {
        btn.addEventListener('click', () => {
          const box = list.querySelector(`[data-replybox="${btn.dataset.creply}-${btn.dataset.cid}"]`);
          if (box) { box.classList.toggle('hidden'); if (!box.classList.contains('hidden')) box.querySelector('textarea').focus(); }
        });
      });
      list.querySelectorAll('button[data-rsend]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const box = list.querySelector(`[data-replybox="${btn.dataset.rsend}-${btn.dataset.cid}"]`);
          if (!box) return;
          const text = box.querySelector('textarea').value.trim();
          if (!text) return;
          await addComment(text, 'note', { hid: btn.dataset.rsend, parentId: btn.dataset.cid });
          renderComments();
        });
      });
      list.querySelectorAll('.cmt-file[data-jump]').forEach(el => {
        el.style.cursor = 'pointer';
        el.addEventListener('click', () => { closeModal($('commentsMask')); jumpToHunk(el.dataset.jump); });
      });
    }
    // 新增评论的改动处选择器
    const sel = $('cmHunk');
    sel.innerHTML = '<option value="">选择要评论的改动处…</option>' +
      state.files.map(f => f.hunks.map(h =>
        `<option value="${h.id}">${esc(f.path)} · ${esc(h.header.slice(0, 30))}</option>`).join('')).join('');
    if (state.currentHunkId) sel.value = state.currentHunkId;
    renderMentionBar('cmMentionBar', 'cmBody');   // 成员 @ 提示（异步填充，不阻塞渲染）
  }

  function commentConfirmationHtml(c, thread) {
    const active = c.confirmation?.status === 'confirmed' && c.confirmation.authorized;
    const note = active ? `<p>已确认｜来源：人工直接验证｜确认人 ${esc(c.confirmation.by)} · ${esc(c.confirmation.at)} · ${esc(c.confirmation.severity)}</p>` : '';
    const route = 'POST /api/comments/confirm';
    if (!roleAllows(route)) return note + `<small class="hint">${esc(roleDenyTitle(route))}</small>`;
    if (!active && (thread.resolved || c.status !== 'published')) return note;
    const controls = active ? '<button type="button" class="mini" data-confirm-action="unconfirm">撤销确认</button>' :
      `<details><summary>确认为正式问题</summary>
        <label>严重度 <select>${['minor','major','blocker','info'].map(v => '<option>' + v + '</option>').join('')}</select></label>
        <label>人工验证理由 <textarea rows="2" placeholder="记录违反的契约、触发条件与实际影响"></textarea></label>
        <button type="button" class="mini" data-confirm-action="confirm">确认问题</button></details>`;
    return `<div class="rating-confirm" data-comment-confirm="${esc(c.id)}" data-hid="${esc(thread.hid)}">${note}${controls}</div>`;
  }
  function commentHtml(c, thread) {
    const ai = String(c.author || '').startsWith('ai:') || c.via === 'ai';
    const who = authorLabel(c.author);
    return `<div class="cm-msg${ai ? ' cm-ai' : ''}">` +
      `<b>${esc(who)}</b>${ai ? ' <span class="ai-tag">' + ST_LABEL.draft + '</span>' : ''}` +
      `<span class="cm-meta">${CM_TYPE_LABEL[c.type] || c.type} · ${fmtTime(c.createdAt)}${c.mentions && c.mentions.length ? ' · @' + esc(c.mentions.join(' @')) : ''}</span>` +
      `<div class="cm-body">${esc(c.body)}</div>${commentConfirmationHtml(c, thread)}</div>`;
  }

  async function postReviewComment(hunkId, body, type, parentId = null) {
    const generation = reviewGeneration;
    const { comment } = await api('/api/comments/add', { key: state.key, hunkId, body, type, parentId });
    if (generation !== reviewGeneration) return null;
    const store = state.store ||= {};
    const comments = store.comments ||= {};
    const rows = comments[hunkId] ||= [];
    if (!rows.some(row => row.id === comment.id)) rows.push(comment);
    syncRatingButton();
    return comment;
  }

  async function addComment(body, type, target) {
    const hunkId = target && target.hid || $('cmHunk').value;
    if (!hunkId) { toast('请先选择要评论的改动处'); return false; }
    try {
      const comment = await postReviewComment(hunkId, body, type || $('cmType').value, target?.parentId);
      if (!comment) return false;
      if (!target?.parentId) $('cmBody').value = '';
      toast('评论已发布');
      return comment;
    } catch (e) { toast(e.message); return false; }
  }
  $('btnCommentAdd').addEventListener('click', async () => {
    const text = $('cmBody').value.trim();
    if (!text) { toast('评论内容为空'); return; }
    const c = await addComment(text);
    if (c) { renderComments(); refreshCommentCount(); }
  });

  async function actComment(hunkId, commentId, action) {
    try {
      await api('/api/comments/act', { key: state.key, hunkId, commentId, action });
      toast(action === 'resolve' ? '线程已标记解决' : '线程已重新打开');
      await refreshStore();
      renderComments(); refreshCommentCount();
      updateCoverage();
    } catch (e) { toast(e.message); }
  }

  // ---------- 评审规则库（M4） ----------
  let rulesDraft = null;
  $('btnRules').addEventListener('click', openRules);
  $('btnRulesClose').addEventListener('click', () => closeModal($('rulesMask')));
  const RULE_CAT_LABEL = {
    bug: '缺陷（逻辑/边界/空值）', security: '安全（注入/越权/密钥）', concurrency: '并发（竞态/锁）',
    performance: '性能（N+1/重活/内存）', design: '设计（职责/抽象）',
    'test-missing': '缺测试覆盖', style: '风格（默认停用，防吹毛求疵）'
  };
  async function openRules() {
    try { rulesDraft = await api('/api/rules'); }
    catch (e) { toast(e.message); return; }
    renderRules();
    $('rulesMsg').textContent = '';
    openModal($('rulesMask'));
  }
  function renderRules() {
    $('rulesCats').innerHTML = rulesDraft.categories.map((c, i) =>
      `<label class="kb-toggle"><input type="checkbox" data-rc="${c.id}" ${c.enabled ? 'checked' : ''}> ${RULE_CAT_LABEL[c.id] || c.id}</label>`
    ).join('');
    $('rulesCats').querySelectorAll('input[data-rc]').forEach(chk => {
      chk.addEventListener('change', () => {
        const c = rulesDraft.categories.find(x => x.id === chk.dataset.rc);
        if (c) c.enabled = chk.checked;
      });
    });
    const rc = $('rulesCustom');
    rc.innerHTML = rulesDraft.custom.length
      ? rulesDraft.custom.map((r, i) =>
        `<div class="rm-item">` +
          `<label class="kb-toggle"><input type="checkbox" data-rr="${i}" ${r.enabled !== false ? 'checked' : ''}> 启用</label>` +
          `<b>${esc(r.name)}</b>` +
          `<span class="hint">${esc(String(r.content).slice(0, 80))}</span>` +
          `<button class="mini danger" data-rdel="${r.id}">删除</button>` +
        '</div>').join('')
      : '<p class="hint">还没有自定义规则。</p>';
    rc.querySelectorAll('input[data-rr]').forEach(chk => {
      chk.addEventListener('change', () => {
        const r = rulesDraft.custom[Number(chk.dataset.rr)];
        if (r) r.enabled = chk.checked;
      });
    });
    rc.querySelectorAll('button[data-rdel]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          rulesDraft = (await api('/api/rules/delete', { id: btn.dataset.rdel })).rules;
          renderRules();
        } catch (e) { toast(e.message); }
      });
    });
  }
  $('btnRuleAdd').addEventListener('click', () => {
    const name = $('ruleName').value.trim();
    const content = $('ruleContent').value.trim();
    if (!name || !content) { $('rulesMsg').textContent = '规则名称和内容都要填'; return; }
    rulesDraft.custom.push({ id: 'r' + Date.now().toString(36), name, content, enabled: true });
    $('ruleName').value = ''; $('ruleContent').value = '';
    $('rulesMsg').textContent = '';
    renderRules();
  });
  $('btnRulesSave').addEventListener('click', async () => {
    try {
      const r = await api('/api/rules/save', { categories: rulesDraft.categories, custom: rulesDraft.custom });
      rulesDraft = r.rules;
      toast('规则库已保存，下次「AI 评审发现」即生效');
      closeModal($('rulesMask'));
    } catch (e) { $('rulesMsg').textContent = e.message; }
  });

  // ---------- 代码走读评级（只投影服务端冻结的判定） ----------
  const RATING_GENERATE = 'POST /api/rating/generate';
  const RATING_PREVIEW = 'POST /api/rating/mail/preview';
  const ratingConfidence = { high: '高', medium: '中', low: '低', unrated: '不可评级' };
  const ratingOutcomes = { met: '满足（pass）', violated: '不满足（fail）', unknown: '未知（unknown）', notApplicable: '不适用（na）' };
  const ratingScopes = { overall: '总体', code: '代码实现', testing: '测试充分度', designDoc: '设计文档',
    'overall+ownedCore': '总体及唯一归属的核心维度', process: '合并流程' };
  let ratingDrawer = {};
  let ratingCard = null;
  let mailDialog = null;
  let ratingStandardRequest = 0;

  function ratingTable(headers, rows) {
    const cells = rows.map(row => '<tr>' + row.map(value => `<td>${esc(value ?? '—')}</td>`).join('') + '</tr>');
    return `<div class="rating-scroll"><table><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${cells.join('')}</tbody></table></div>`;
  }

  function ratingList(values) {
    return values.length ? `<ul>${values.map(v => `<li>${esc(v)}</li>`).join('')}</ul>` : '<p class="hint">无</p>';
  }

  function ratingLocations(refs) {
    return [...new Set(refs.map(ref => {
      const place = ref.path ? ref.path + (ref.line ? ':' + ref.line : '') : ref.artifactId || ref.hunkId || ref.field;
      return [ref.side === 'base' && '基线', ref.revision, place, ref.documentId, ref.version, ref.section, ref.state].filter(Boolean).join(' · ');
    }).filter(Boolean))].join('\n');
  }

  function gradeName(grade, profile) {
    return grade == null ? '不可评级' : [grade, profile.gradeLabels[grade]].filter(Boolean).join(' ');
  }

  function renderRatingStandard(s, rating) {
    const resultColumn = rating ? ['本次判定'] : [];
    const criteria = s.dimensions.flatMap(d => {
      const results = rating?.dimensions.find(dim => d.id === dim.id)?.criteriaResults || [];
      return d.criteria.map(c => {
        const outcomes = results.filter(r => r.criterionId === c.id).map(r => ratingOutcomes[r.outcome] || r.outcome);
        return [d.name, c.level, c.id, c.description, c.applicability, c.evidenceRequired,
          ...(rating ? [[...new Set(outcomes)].join('、') || '—'] : [])];
      });
    });
    const gates = s.gates.map(g => [g.id, g.condition, ratingScopes[g.scope] || g.scope, g.cap ?? '无', g.evidenceRequired, g.disposition,
      ...(rating ? [rating.gatesHit.some(hit => hit.gateId === g.id) ? '命中' : '未命中'] : [])]);
    const confidence = s.confidenceRules.map(c => [c.priority, c.condition, c.status, ratingConfidence[c.level] || '—']);
    return `<div class="rating-panel rating-standard-version"><strong>标准 ${esc(s.version)}</strong>
      <span class="rating-tag">${rating ? '本次使用' : '已发布'}</span> · ${esc(s.name || s.id)}
      ${s.description ? '<p>' + esc(s.description) + '</p>' : ''}
      <p>生效时间 ${esc(s.effectiveAt)} · 条款版本 ${esc(s.rubricVersion)} · 算法版本 ${esc(s.algorithmVersion)}</p></div>
      <h4>维度与条款</h4>${ratingTable(['维度','档位','条款','判定标准','适用条件','所需证据', ...resultColumn], criteria)}
      <h4>聚合算法</h4><p>${esc(s.gradeOrder.map(g => gradeName(g, s)).join(' ＜ '))}</p><p>${esc(s.algorithm)}</p>
      <h4>正式问题谓词</h4><p>${esc(s.formalIssueRule)}</p>
      <h4>闸门与合并处置</h4>${ratingTable(['闸门','触发条件','作用域','上限','触发证据','处置', ...resultColumn], gates)}
      <p>处置优先级　${esc(s.dispositionPriority.join(' → '))}</p>
      <h4>可信度判定</h4><p>有效说明阈值 ${esc(s.explanationThreshold)}%。${esc(s.denominators.zero)}</p>
      ${ratingTable(['优先级','判定条件','状态','可信度'], confidence)}
      <h4>修改记录</h4>${ratingTable(['版本','生效时间','修改摘要'], [[s.version, s.effectiveAt, s.changeSummary]])}`;
  }

  function profileLabel(p) { return p.name + ' · ' + p.profileId + ' @ ' + p.version; }
  const bindingLabels = { project: '项目绑定', instance: '实例默认', builtin: '内置兜底' };
  async function openRatingStandard(card) {
    const request = ++ratingStandardRequest;
    const mask = $('ratingStandardMask'), body = $('ratingStandardBody');
    body.textContent = '读取标准中…';
    openModal(mask);
    if (card) {
      const frozen = card.rating.profileSnapshot;
      body.innerHTML = frozen ? renderRatingStandard(frozen, card.rating) : '历史标准未记录';
      if (frozen?.bindingSource) body.insertAdjacentHTML('afterbegin', '<p>本次绑定来源 · ' + esc(bindingLabels[frozen.bindingSource]) + '</p>');
      return;
    }
    try {
      const [{ profiles }, effective] = await Promise.all([api('/api/rating/profiles'),
        api(ratingStandardUrl({ key: state.key }))]);
      if (request !== ratingStandardRequest) return;
      const p = effective.effective;
      const source = bindingLabels[effective.bindingSource] + (effective.projectKey ? ' · ' + effective.projectKey : '');
      body.innerHTML = `<p>当前生效 · ${esc(p.profileId)} @ ${esc(p.version)}｜${esc(source)}</p>
        <div data-version-picker></div><div data-version-body></div>`;
      const content = body.querySelector('[data-version-body]');
      content.innerHTML = renderRatingStandard(effective.standard);
      // 只有内置版时保持 P0 的纯只读标准页。
      if (profiles.length < 2) return;
      const picker = body.querySelector('[data-version-picker]');
      picker.innerHTML = '<label>浏览已发布版本 <select>' + profiles.map((v,i) =>
        `<option value="${i}">${esc(profileLabel(v))}</option>`).join('') + '</select></label>';
      const select = picker.querySelector('select');
      select.value = profiles.findIndex(v => v.profileId === p.profileId && v.version === p.version);
      let shown = select.value, serial = 0;
      select.onchange = async () => {
        const seq = ++serial, idx = select.value, v = profiles[idx];
        try {
          const { standard } = await api(ratingStandardUrl(v));
          if (request !== ratingStandardRequest || seq !== serial) return;
          content.innerHTML = renderRatingStandard(standard);
          shown = idx;
        } catch (e) {
          /* silent-ok: 已切换或关闭标准页时丢弃过期请求的反馈。 */
          if (seq === serial && request === ratingStandardRequest) { select.value = shown; toast(e.data?.error || e.message); }
        }
      };
    } catch (e) {
      if (request !== ratingStandardRequest) return;
      closeModal(mask);
      toast(e.data?.error || e.message);
    }
  }

  const dimensionNames = { code: '代码实现', testing: '测试充分度', designDoc: '设计文档', security: '安全性',
    performance: '性能', compatibility: '兼容性', observability: '可观测性' };
  const clauseLevels = { min: '最低', plus: '增强', best: '优秀' };
  function editableProfile(profile) {
    const builtin = !profile.profileId;
    return { profileId: builtin ? '' : profile.profileId, name: builtin ? '' : profile.name,
      description: profile.description || '', changeSummary: builtin ? '' : profile.changeSummary,
      dimensions: profile.dimensions.map(d => ({ id: d.id, name: d.name, clauses: d.clauses || d.criteria.map(c => ({
        id: c.id, level: Object.keys(clauseLevels).find(k => clauseLevels[k] === c.level), description: c.description,
        appliesWhen: d.core ? c.applicability : 'referencedDesignDoc', evidenceRequired: c.evidenceRequired
      })) })), gates: profile.gates.map(g => ({ id: g.id, condition: g.condition,
        ...(g.id === 'G07' && { threshold: profile.explanationThreshold }) })) };
  }
  function clauseInputs(c, isCore) {
    const condition = typeof c.appliesWhen === 'string' ? c.appliesWhen : JSON.stringify(c.appliesWhen);
    return `<div data-clause class="rating-clause"><label>条款 ID <input name="clauseId" value="${esc(c.id)}"></label>
      <label>档位 <select name="level">${Object.entries(clauseLevels).map(([k,v]) =>
        `<option value="${k}" ${k === c.level ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>条款描述 <textarea name="clauseText" rows="2">${esc(c.description)}</textarea></label>
      <label>适用条件 <input name="appliesWhen" value="${esc(condition)}" ${isCore ? 'readonly' : ''}></label>
      <label>所需证据 <input name="evidenceRequired" value="${esc(c.evidenceRequired)}"></label>
      <button type="button" class="mini" data-delete-clause>移除此条款</button></div>`;
  }
  function renderProfileEditor(root, draft) {
    const dims = Object.entries(dimensionNames).map(([id,name]) => {
      const def = draft.dimensions.find(d => d.id === id), isCore = ['code','testing'].includes(id);
      const clauses = def?.clauses || [{ id: id + '-1', level: 'min', description: '', appliesWhen: '*', evidenceRequired: '' }];
      return `<fieldset data-edit-dimension="${id}"><legend><label><input type="checkbox" ${def || isCore ? 'checked' : ''} ${isCore ? 'disabled' : ''}> ${esc(def?.name || name)}</label></legend>
        <details ${def ? '' : 'hidden'}><summary>编辑条款</summary><div data-clauses>${clauses.map(c => clauseInputs(c, isCore)).join('')}</div>
        <button type="button" class="mini" data-add-clause>添加条款</button></details></fieldset>`;
    });
    root.innerHTML = `<h4>编辑草稿</h4>
      <label>模板 ID <input name="profileId" placeholder="如 payments" value="${esc(draft.profileId)}"></label>
      <label>名称 <input name="name" value="${esc(draft.name)}"></label>
      <label>描述 <textarea name="description">${esc(draft.description)}</textarea></label>
      <label>修改摘要 <input name="changeSummary" value="${esc(draft.changeSummary)}"></label>
      <p class="hint">领域条款可用 *（所有改动）、文件 glob、关键词，或组合条件，如 {"categories":["security"],"fileGlobs":["src/**"]}。</p>
      ${dims.join('')}
      <details><summary>闸门说明与阈值</summary>${draft.gates.map(g =>
        `<div data-gate="${esc(g.id)}"><label>${esc(g.id)} 说明 <input name="condition" value="${esc(g.condition)}"></label>
        ${g.id === 'G07' ? '<label>有效说明覆盖阈值（%） <input type="number" min="0" max="100" step="1" name="threshold" value="' + esc(g.threshold ?? 100) + '"></label>' : ''}</div>`).join('')}</details>
      <label>操作原因 <input name="reason" placeholder="发布时必填"></label>
      <button type="button" class="mini" data-action="preview">预览草稿</button>
      <button type="button" class="mini" data-action="save">保存草稿</button>
      <button type="button" class="mini primary" data-action="publish">发布新版本</button>
      <div data-draft-preview></div>`;
    root.onchange = e => {
      if (e.target.type === 'checkbox') e.target.closest('fieldset').querySelector('details').hidden = !e.target.checked;
    };
    root.onclick = e => {
      if (e.target.hasAttribute('data-delete-clause')) e.target.closest('[data-clause]').remove();
      if (e.target.hasAttribute('data-add-clause')) {
        const dim = e.target.closest('fieldset'), id = dim.dataset.editDimension;
        dim.querySelector('[data-clauses]').insertAdjacentHTML('beforeend', clauseInputs({
          id: '', level: 'plus', description: '', appliesWhen: '*', evidenceRequired: ''
        }, ['code','testing'].includes(id)));
      }
    };
  }
  function readProfileEditor(root) {
    const val = (el, name) => el.querySelector('[name="' + name + '"]').value.trim();
    const dimensions = [...root.querySelectorAll('[data-edit-dimension]')].filter(el => el.querySelector('input').checked).map(el => {
      const id = el.dataset.editDimension;
      const clauses = [...el.querySelectorAll('[data-clause]')].map(row => {
        const input = val(row,'appliesWhen');
        let appliesWhen = input;
        if (input.startsWith('{')) {
          try { appliesWhen = JSON.parse(input); }
          catch (e) { throw new Error(val(row,'clauseId') + ' 适用条件 JSON 无效：' + e.message); }
        }
        return { id: val(row,'clauseId'), level: val(row,'level'), description: val(row,'clauseText'), appliesWhen,
          evidenceRequired: val(row,'evidenceRequired') };
      });
      return { id, name: el.querySelector('legend').textContent.trim(), clauses };
    });
    const gates = [...root.querySelectorAll('[data-gate]')].map(el => ({ id: el.dataset.gate, condition: val(el,'condition'),
      ...(el.dataset.gate === 'G07' && { threshold: val(el,'threshold') === '' ? null : Number(val(el,'threshold')) }) }));
    return { profileId: val(root,'profileId'), name: val(root,'name'), description: val(root,'description'),
      changeSummary: val(root,'changeSummary'), dimensions, gates, reason: val(root,'reason') };
  }
  let managerRequest = 0;
  async function loadProfileManager(selectedId, selectedVersion) {
    const panel = $('ratingProfilesPanel'), root = $('ratingProfilesManager'), seq = ++managerRequest;
    if (!panel.open || !roleAllows('POST /api/rating/profiles/draft')) return;
    root.textContent = '读取评级模板…';
    try {
      const [catalog, { standard }] = await Promise.all([api('/api/rating/profiles'),
        api(ratingStandardUrl({ profileId: 'code-walkthrough-v1', version: 'v1' }))]);
      if (seq !== managerRequest || !panel.open) return;
      const { profiles, drafts, bindings } = catalog;
      const targets = Object.entries(bindings.projects);
      if (bindings.instance) targets.unshift(['实例默认', bindings.instance]);
      const match = (v,p) => v?.profileId === p.profileId && v.version === p.version;
      const rows = profiles.map(p => [p.name,p.profileId,p.version,p.effectiveAt,
        targets.filter(([,b]) => match(b,p)).map(([scope]) => scope).join('、') || (p.profileId === standard.id ? '内置兜底' : '未绑定')]);
      const options = profiles.map((p,i) => `<option value="${i}">${esc(profileLabel(p))}</option>`).join('');
      root.innerHTML = ratingTable(['名称','模板 ID','版本','生效时间','绑定范围'], rows) +
        `<label>从草稿或已发布版本编辑 <select data-edit-source><option value="">新模板（以内置版为起点）</option>
          <optgroup label="草稿">${drafts.map((d,i) => `<option value="d${i}">${esc(d.name)} · ${esc(d.profileId)}</option>`).join('')}</optgroup>
          <optgroup label="发布版本">${profiles.map((p,i) => `<option value="p${i}">${esc(profileLabel(p))}</option>`).join('')}</optgroup></select></label>
        <div data-editor></div>
        <h4>绑定已发布版本</h4><label>发布版本 <select data-bind-version>${options}</select></label>
        <label>绑定范围 <select data-bind-scope><option value="instance">实例默认</option><option value="project">项目</option></select></label>
        <label hidden data-project-label>项目键 <input data-project-key placeholder="实例 ID:项目 ID 或 repo:仓库路径"></label>
        <label>绑定变更原因 <input data-bind-reason></label>
        <button type="button" class="mini" data-action="bind">绑定此版本</button>
        <button type="button" class="mini" data-action="unbind">解绑此范围</button>
        <button type="button" class="mini" data-action="audit">查看审计</button><div data-audit></div>`;
      const editor = root.querySelector('[data-editor]'), source = root.querySelector('[data-edit-source]');
      const version = root.querySelector('[data-bind-version]'), scope = root.querySelector('[data-bind-scope]');
      const found = drafts.findIndex(d => d.profileId === selectedId);
      if (found >= 0) source.value = 'd' + found;
      const publishedIndex = profiles.findIndex(p => p.profileId === selectedId && p.version === selectedVersion);
      if (publishedIndex >= 0) version.value = publishedIndex;
      let baseline;
      function edit(draft) {
        // 允许从只覆盖部分闸门的 API 草稿继续编辑，所有固定门始终可见。
        const defaults = editableProfile(standard);
        const complete = { ...draft, gates: defaults.gates.map(g => ({ ...g, ...draft.gates.find(v => v.id === g.id) })) };
        renderProfileEditor(editor, complete);
        baseline = readProfileEditor(editor);
      }
      edit(found >= 0 ? drafts[found] : editableProfile(standard));
      source.onchange = async () => {
        const value = source.value, idx = Number(value.slice(1));
        if (!value || value.startsWith('d')) { edit(value ? drafts[idx] : editableProfile(standard)); return; }
        const p = profiles[idx];
        try {
          const { standard: selected } = await api(ratingStandardUrl(p));
          if (seq === managerRequest && value === source.value) edit(editableProfile(selected));
        } catch (e) { toast(e.data?.error || e.message); }
      };
      scope.onchange = () => { root.querySelector('[data-project-label]').hidden = scope.value !== 'project'; };
      root.onclick = async e => {
        const btn = e.target.closest('button[data-action]');
        if (!btn || btn.disabled) return;
        const action = btn.dataset.action;
        btn.disabled = true;
        try {
          if (action === 'audit') {
            const { audit } = await api('/api/rating/audit');
            root.querySelector('[data-audit]').innerHTML = audit.length ? ratingTable(['时间','操作者','操作','对象','原因','字段差异'],
              audit.map(a => [a.at,a.actor,a.action,a.target,a.reason,JSON.stringify(a.diff,null,2)])) : '<p>暂无模板操作记录</p>';
          } else if (action === 'bind' || action === 'unbind') {
            const p = profiles[Number(version.value)];
            const body = { scope: scope.value, projectKey: root.querySelector('[data-project-key]').value.trim(),
              reason: root.querySelector('[data-bind-reason]').value.trim() };
            if (action === 'bind') await api('/api/rating/profiles/bind', { ...body, profileId: p.profileId, version: p.version });
            else await api('/api/rating/profiles/unbind', body);
            toast(action === 'bind' ? '绑定已更新' : '已解绑');
            await loadProfileManager(p.profileId, p.version);
          } else {
            const draft = readProfileEditor(editor);
            if (action === 'preview') {
              const latest = profiles.filter(p => p.profileId === draft.profileId).sort((a,b) => b.version - a.version)[0];
              const before = latest ? editableProfile((await api(ratingStandardUrl(latest))).standard) : baseline;
              if (seq !== managerRequest || !editor.isConnected) return;
              const changes = Object.keys(draft).filter(k => k !== 'reason' && JSON.stringify(before[k]) !== JSON.stringify(draft[k]));
              const differences = changes.map(k => [k, JSON.stringify(before[k],null,2), JSON.stringify(draft[k],null,2)]);
              editor.querySelector('[data-draft-preview]').innerHTML = '<h5>草稿预览 · ' + esc(draft.name) + '</h5>' +
                '<p>对照' + (latest ? '发布版 v' + esc(latest.version) : '编辑起点') + ' · ' + esc(changes.join('、') || '无修改') + '</p>' +
                (changes.length ? '<details><summary>展开字段差异</summary>' + ratingTable(['字段','修改前','修改后'], differences) + '</details>' : '') +
                ratingTable(['维度','档位','条款','描述','适用条件','证据'], draft.dimensions.flatMap(d => d.clauses.map(c =>
                  [d.name,clauseLevels[c.level],c.id,c.description,typeof c.appliesWhen === 'string' ? c.appliesWhen : JSON.stringify(c.appliesWhen),c.evidenceRequired]))) +
                ratingTable(['闸门','说明','阈值'], draft.gates.map(g => [g.id,g.condition,g.threshold]));
              return;
            }
            if (action === 'publish' && !draft.reason) throw new Error('请填写发布原因');
            const { draftHash } = await api('/api/rating/profiles/draft', draft);
            let published;
            if (action === 'publish') ({ profile: published } = await api('/api/rating/profiles/publish', {
              profileId: draft.profileId, reason: draft.reason, draftHash }));
            toast(published ? '已发布 v' + published.version : '草稿已保存');
            await loadProfileManager(draft.profileId, published?.version);
          }
        } catch (e) { toast(e.data?.error || e.message); }
        finally { btn.disabled = false; }
      };
    } catch (e) {
      /* silent-ok: 设置已关闭或另一次读取已接管时，不再覆盖新面板。 */
      if (seq === managerRequest) root.textContent = e.data?.error || e.message;
    }
  }
  $('ratingProfilesPanel').addEventListener('toggle', () => {
    if ($('ratingProfilesPanel').open) loadProfileManager();
    else managerRequest++;
  });

  function ratingGateTable(r, hits) {
    if (!hits.length) return '<p class="hint">无命中闸门</p>';
    const facts = new Map(r.formalIssues.map((f, i) => [f.factId, `问题 ${i + 1} · ${f.severity} · ${f.title}`]));
    const rows = hits.map(g => {
      const rule = r.profileSnapshot.gates.find(item => item.id === g.gateId);
      let value = g.evaluatedValue;
      if (Array.isArray(value)) {
        value = value.map(id => facts.get(id) || id).join('\n');
      } else if (g.gateId === 'G06') {
        value = ['至少 ' + value.atLeast + ' 个关键文件', ...value.paths].join('\n');
      } else if (g.gateId === 'G07') {
        value = value.success + '/' + value.total + '（阈值 ' + g.threshold + '%）';
      }
      const decision = [g.gradeDecisive && '决定等级', g.flowDecisive && '决定处置'].filter(Boolean).join('、');
      const change = g.scope === 'process' ? '仅流程' : (g.before ?? '不可评级') + ' → ' + (g.after ?? '不可评级');
      return [[g.gateId, rule?.condition].filter(Boolean).join(' · '), ratingScopes[g.scope] || g.scope, value,
        g.cap ?? '无', change, [g.disposition, decision].filter(Boolean).join('\n'), ratingLocations(g.evidenceRefs) || '—'];
    });
    return ratingTable(['命中闸门','作用域','触发依据','上限','前 → 后','处置','证据'], rows);
  }

  function ratingDimension(r, d) {
    const def = r.profileSnapshot.dimensions.find(item => item.id === d.id);
    const applicable = d.applicability !== 'notApplicable';
    const grade = applicable ? gradeName(d.finalGrade, r.profileSnapshot) : '不适用';
    const criteria = d.criteriaResults.map(c => {
      const rule = def.criteria.find(item => item.id === c.criterionId);
      return [[c.criterionId, rule?.description].filter(Boolean).join(' · '), c.behavior || '—', ratingOutcomes[c.outcome] || c.outcome,
        [c.reason, c.confirmedBy, c.documentVersion, c.section].filter(Boolean).join(' · '), ratingLocations(c.evidenceRefs) || '—'];
    });
    const hits = r.gatesHit.filter(g => g.scope === d.id || (d.id === 'designDoc' && g.gateId === 'G10'));
    const caps = hits.filter(g => g.gradeDecisive).map(g => {
      const rule = r.profileSnapshot.gates.find(item => item.id === g.gateId);
      return g.gateId + ' ' + (rule?.condition || '') + '，封顶 ' + g.cap;
    });
    return `<details class="rating-panel rating-dimension" data-dimension="${esc(d.id)}">
      <summary><strong>${esc(def.name)}</strong> · ${esc(grade)}${d.reason ? ' · ' + esc(d.reason) : ''}
      <span class="hint">${def.core ? '总体可信度' + esc(ratingConfidence[r.confidence.level]) : '独立维度 · ' + (applicable ? '适用' : '不适用')}</span></summary>
      ${applicable ? `<p>条款等级 ${esc(d.baseGrade ?? '不可评级')} → ${caps.length ? esc(caps.join('、')) + ' → ' : ''}维度最终等级 ${esc(d.finalGrade ?? '不可评级')}</p>` : ''}
      <h5>优点</h5>${ratingList(d.strengths)}<h5>不足</h5>${ratingList(d.gaps)}
      <h5>条款判定与证据</h5>${ratingTable(['条款','适用行为','判定','理由与确认','证据'], criteria)}
      <h5>命中闸门</h5>${ratingGateTable(r, hits)}</details>`;
  }

  function ratingIssues(r) {
    const formal = r.formalIssues.map((f, i) => `<li><strong>问题 ${esc(i + 1)} · ${esc(f.title)}</strong>
      <p>${esc(f.severity)} · ${f.origin === 'human_comment' ? '人工直接验证' : 'AI 经人工确认'}</p>
      <p>确认人 ${esc(f.confirmedBy)} · ${esc(f.confirmedAt)}<br>${esc(f.reason)}</p>
      <p>负责人 ${esc(f.owner || '待登记')} · ${esc(f.disposition || '待处置')}</p>
      <div class="rating-location">${esc(ratingLocations(f.evidenceRefs))}</div></li>`);
    // 候选本身没有严重度。只取同一来源修订的记录，保持与该快照一致。
    const sourceKey = s => JSON.stringify([s.kind, s.id, s.hunkId, s.revision]);
    const sources = new Map(r.inputSnapshot.confirmations.map(s => [sourceKey(s), s]));
    const pending = r.pendingCandidates.map(c => `<li><strong>${esc(c.title || c.id)}</strong>
      <p>${c.kind === 'finding' ? '评审发现' : '评论'} · 候选严重度 ${esc(sources.get(sourceKey(c))?.severity || '未标注')}</p>
      <p>${esc(c.reason)}</p><div class="rating-location">${esc(ratingLocations(c.evidenceRefs))}</div></li>`);
    const column = (title, items) => `<section class="rating-panel"><h4>${esc(title)}（${esc(items.length)}）</h4>
      ${items.length ? '<ul>' + items.join('') + '</ul>' : '<p class="hint">无</p>'}</section>`;
    return `<div class="rating-issues">${column('正式问题', formal)}${column('未确认候选', pending)}</div>`;
  }

  function renderRatingBody(r) {
    const c = r.completeness;
    const count = m => m.total ? (m.success ?? '未知') + '/' + m.total : 'N/A（0/0）';
    const missing = [...c.missingFiles.map(path => '检查失败或漏检 · ' + path), ...c.missingHunks.map(id => '待补说明 · ' + id)];
    return `<section class="rating-panel rating-summary" data-grade="${esc(r.overall ?? '')}">
      <div class="hint">${esc(r.overallScope)}总体评级</div><strong class="rating-grade">${esc(gradeName(r.overall, r.profileSnapshot))}</strong>
      <dl><div><dt>可信度</dt><dd>${esc(ratingConfidence[r.confidence.level])}</dd></div>
      <div><dt>合并处置</dt><dd>${esc(r.mergeDisposition)}</dd></div>
      <div><dt>生成时间</dt><dd>${esc(r.generatedAt)}</dd></div></dl>
      <p>${r.overall == null ? '不可评级原因（overall=null）' : '可信度依据'}　${esc(r.confidence.reasons.join('、'))}</p>
      <p>应检文件 ${esc(count(c.files))} · 关键文件 ${esc(count(c.keyFiles))} · 有效说明 ${esc(count(c.hunks))}</p>
      ${missing.length ? '<details><summary>查看完整性缺口</summary>' + ratingList(missing) + '</details>' : ''}
      </section><h4>维度评级</h4>
      <p class="rating-basis">代码 ${esc(r.code ?? '不可评级')} 与测试 ${esc(r.testing ?? '不可评级')} 取低 → 基础等级 ${esc(r.baseGrade ?? '不可评级')} → 总体 ${esc(r.overall ?? '不可评级')}</p>
      ${r.dimensions.map(d => ratingDimension(r, d)).join('')}
      <h4>${r.overall == null ? '保留的风险与命中闸门' : '命中闸门与处置依据'}</h4>${ratingGateTable(r, r.gatesHit)}
      ${ratingIssues(r)}`;
  }

  function renderRatingHistory(r, history) {
    const snapshots = history.some(h => h.ratingId === r.ratingId) ? history : [...history, r];
    const latestId = snapshots[snapshots.length - 1].ratingId;
    const select = $('ratingHistory');
    select.innerHTML = snapshots.slice().reverse().map(h => {
      const latest = h.ratingId === latestId ? '最新 · ' : '';
      return `<option value="${esc(h.ratingId)}">${latest}${esc(h.generatedAt)} · ${esc(h.overall ?? '不可评级')} · ${esc(h.profileVersion)}</option>`;
    }).join('');
    select.value = r.ratingId;
    select.disabled = snapshots.length < 2;
    select.title = select.disabled ? '当前只有这份评级快照' : '选择评级快照';
    $('ratingSnapshotNote').textContent = '历史快照，按当时标准 ' + r.profileVersion + ' 展示';
    $('ratingSnapshotNote').classList.toggle('hidden', r.ratingId === latestId);
  }

  function resetRatingCard() {
    ratingCard = null;
    if (!$('ratingMail').classList.contains('hidden')) closeModal($('ratingMail'));
    $('ratingHistory').replaceChildren(new Option('暂无评级', ''));
    $('ratingHistory').disabled = true;
    $('ratingHistory').title = '请先生成评级';
    $('ratingPreview').disabled = true;
    $('ratingPreview').title = '请先生成评级';
    $('ratingPreview').textContent = '邮件预览';
    $('ratingVersion').textContent = '评级标准';
    $('ratingVersion').disabled = false;
    $('ratingSnapshotNote').classList.add('hidden');
    $('ratingBody').replaceChildren();
  }

  function showRating(r, history) {
    if (!$('ratingMail').classList.contains('hidden')) closeModal($('ratingMail'));
    ratingCard = { key: state.key, rating: r };
    renderRatingHistory(r, history);
    $('ratingVersion').textContent = '评级标准 ' + r.profileVersion;
    $('ratingVersion').disabled = false;
    const canPreview = roleAllows(RATING_PREVIEW);
    $('ratingPreview').classList.toggle('hidden', !canPreview);
    $('ratingPreview').disabled = !canPreview;
    $('ratingPreview').textContent = '邮件预览';
    $('ratingPreview').title = canPreview ? '预览当前快照的邮件' : roleDenyTitle(RATING_PREVIEW);
    $('ratingBody').innerHTML = renderRatingBody(r);
    openModal($('ratingMask'));
    $('ratingMask').querySelector('.modal').scrollTop = 0;
  }

  function ratingUrl(key, id) {
    return '/api/rating?key=' + encodeURIComponent(key) + (id ? '&ratingId=' + encodeURIComponent(id) : '');
  }

  function ratingError(e, write) {
    toast(write && e.status === 403 ? '需要开发者权限。' + e.message : e.message);
  }

  function hasRatingEvidence(store) {
    if (!store) return false;
    if (store.md || store.rating || store.ratingHistory?.length) return true;
    return [store.findings, store.comments].some(byHunk =>
      Object.values(byHunk || {}).some(rows => Array.isArray(rows) && rows.length > 0));
  }

  function syncRatingButton() {
    const allowed = state.userReady && !isReadonlyGuest();
    $('btnRatingStandard').disabled = !allowed;
    if (ratingDrawer.generation !== reviewGeneration || ratingDrawer.key !== state.key || ratingDrawer.user !== state.user) {
      if (ratingCard) {
        if (!$('ratingStandardMask').classList.contains('hidden')) closeModal($('ratingStandardMask'));
        closeModal($('ratingMask'));
      }
      ratingDrawer = { generation: reviewGeneration, key: state.key, user: state.user, status: 'unchecked' };
    }
    const ctx = ratingDrawer;
    if (allowed && ctx.key && jr.open && ctx.status === 'unchecked') {
      loadDrawerRating(ctx);
      return;
    }
    const btn = $('btnRating');
    const denied = ctx.status === 'empty' && !roleAllows(RATING_GENERATE);
    const needsEvidence = ctx.status === 'empty' && !hasRatingEvidence(state.store);
    const labels = { ready: '查看评级', retry: '重试读取评级', reading: '读取评级中…', generating: '正在生成评级…' };
    btn.textContent = labels[ctx.status] || '生成评级';
    btn.disabled = !allowed || !ctx.key || ['unchecked', 'reading', 'generating'].includes(ctx.status) || denied || needsEvidence;
    btn.title = !ctx.key ? '请先加载比对' : denied ? roleDenyTitle(RATING_GENERATE)
      : needsEvidence ? '先生成 AI 说明或运行 AI 检查，再生成评级' : btn.textContent;
  }

  function ratingContextCurrent(ctx) {
    return ctx === ratingDrawer && ctx.generation === reviewGeneration && ctx.key === state.key;
  }

  async function loadDrawerRating(ctx, open = false) {
    ctx.showWhenReady = open;
    ctx.status = 'reading';
    syncRatingButton();
    try {
      const { rating, history } = await api(ratingUrl(ctx.key));
      if (!ratingContextCurrent(ctx)) return;
      ctx.status = rating ? 'ready' : 'empty';
      if (ctx.showWhenReady && rating && jrIsOpen() && !topVisibleMask()) showRating(rating, history);
    } catch (e) {
      if (!ratingContextCurrent(ctx)) return;
      ctx.status = e.status === 404 ? 'empty' : 'retry';
      if (ctx.status === 'retry') ratingError(e);
    } finally {
      if (ratingContextCurrent(ctx)) syncRatingButton();
    }
  }

  $('btnRating').addEventListener('click', async () => {
    const ctx = ratingDrawer;
    if (!ctx.key || !ratingContextCurrent(ctx)) return;
    if (ctx.status === 'retry' || ctx.status === 'ready') return loadDrawerRating(ctx, true);
    if (ctx.status !== 'empty') return;
    if (!roleAllows(RATING_GENERATE)) return toast(roleDenyTitle(RATING_GENERATE));
    if (!hasRatingEvidence(state.store)) return;
    ctx.showWhenReady = true;
    ctx.status = 'generating';
    syncRatingButton();
    try {
      const { rating } = await api('/api/rating/generate', { key: ctx.key });
      if (!ratingContextCurrent(ctx)) return;
      ctx.status = 'ready';
      syncRatingButton();
      if (!ctx.showWhenReady || !jrIsOpen() || topVisibleMask()) return;
      showRating(rating, [rating]);
      const card = ratingCard;
      try {
        const { history } = await api(ratingUrl(ctx.key, rating.ratingId));
        if (ratingCard === card) renderRatingHistory(rating, history);
      } catch (e) {
        if (ratingCard === card) toast('历史评级读取失败：' + e.message);
      }
    } catch (e) {
      if (ratingContextCurrent(ctx)) {
        // 网络中断可能发生在落盘之后，重试时先读回结果。
        ctx.status = e.status ? 'empty' : 'retry';
        ratingError(e, true);
      }
    } finally {
      if (ratingContextCurrent(ctx)) syncRatingButton();
    }
  });

  $('ratingHistory').addEventListener('change', async e => {
    const select = e.target, card = ratingCard;
    if (!card) return;
    const id = select.value;
    select.value = card.rating.ratingId;
    select.disabled = true;
    $('ratingVersion').disabled = true;
    $('ratingPreview').disabled = true;
    try {
      const data = await api(ratingUrl(card.key, id));
      if (ratingCard === card) showRating(data.rating, data.history);
    } catch (err) {
      if (ratingCard === card) {
        select.disabled = false;
        $('ratingVersion').disabled = false;
        $('ratingPreview').disabled = !roleAllows(RATING_PREVIEW);
        ratingError(err);
      }
    }
  });

  $('btnRatingStandard').addEventListener('click', () => openRatingStandard(null));
  $('ratingVersion').addEventListener('click', () => openRatingStandard(ratingCard));
  $('ratingPreview').addEventListener('click', async () => {
    const card = ratingCard;
    if (!card || !roleAllows(RATING_PREVIEW)) return;
    const preview = $('ratingPreview'), history = $('ratingHistory');
    preview.disabled = true;
    preview.textContent = '读取邮件预览…';
    history.disabled = true;
    try {
      const mail = await api('/api/rating/mail/preview', { key: card.key, ratingId: card.rating.ratingId });
      if (ratingCard !== card || topVisibleMask() !== $('ratingMask')) return;
      $('ratingSubject').textContent = mail.subject;
      $('ratingMessage').textContent = mail.body;
      $('ratingCopy').disabled = false;
      $('ratingCopy').title = '复制当前快照的邮件主题与正文';
      const dialog = { key: card.key, ratingId: card.rating.ratingId, version: card.rating.profileVersion, failed: [], busy: false, logRequest: 0 };
      mailDialog = dialog;
      updateMailButtons(dialog);
      openModal($('ratingMail'));
      await refreshMailLog(dialog);
    } catch (e) { if (ratingCard === card) ratingError(e, true); }
    finally {
      if (ratingCard === card) {
        preview.textContent = '邮件预览';
        preview.disabled = false;
        history.disabled = history.options.length < 2;
      }
    }
  });
  function updateMailButtons(dialog) {
    const canSend = roleAllows('POST /api/rating/mail/send');
    const send = $('ratingSend'), retry = $('ratingRetry');
    setActionAvail('ratingSend', !dialog.busy, 'POST /api/rating/mail/send');
    send.textContent = dialog.busy ? '发送中…' : '发送';
    send.title = !canSend ? roleDenyTitle('POST /api/rating/mail/send') : dialog.busy ? '正在等待 SMTP 回执' : '确认收件人与版本后发送';
    setActionAvail('ratingRetry', !dialog.busy && dialog.failed.length > 0, 'POST /api/rating/mail/retry');
    retry.title = !canSend || dialog.busy ? send.title : dialog.failed.length ? '仅重试尚未成功的收件人' : '暂无可重试的失败项';
    $('ratingTo').readOnly = dialog.busy;
  }
  async function refreshMailLog(dialog) {
    const request = ++dialog.logRequest;
    try {
      const result = await api('/api/rating/mail/log?key=' + encodeURIComponent(dialog.key) + '&ratingId=' + encodeURIComponent(dialog.ratingId));
      if (mailDialog !== dialog || request !== dialog.logRequest) return;
      const labels = { pending: '待回执', unknown: '回执未知', sent: '已接收', partial: '部分失败', failed: '失败' };
      const held = new Set(result.log.flatMap(r => [...r.accepted, ...(r.result === 'pending' ? r.to : r.uncertain || [])]));
      dialog.failed = [...new Set(result.log.flatMap(r => r.rejected))].filter(t => !held.has(t));
      $('ratingMailLog').innerHTML = result.log.length ? ratingTable(['时间','操作者','收件人数','结果','失败项 / 阶段'], result.log.map(r =>
        [fmtTime(r.at), r.actor, r.to.length, labels[r.result], [...r.rejected, ...(r.uncertain || []), r.error].filter(Boolean).join(' · ')])) : '暂无发送记录';
    } catch (e) {
      if (mailDialog !== dialog || request !== dialog.logRequest) return;
      dialog.failed = [];
      $('ratingMailLog').textContent = '读取发送记录失败：' + e.message;
    }
    if (mailDialog === dialog) updateMailButtons(dialog);
  }
  async function submitRatingMail(retry) {
    const dialog = mailDialog;
    if (!dialog || dialog.busy || !roleAllows('POST /api/rating/mail/send')) return;
    const input = retry ? dialog.failed.slice(0, 20) : $('ratingTo').value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
    const to = [...new Set(input)];
    if (!to.length || input.length > 20 || to.some(t => !/^[^\s<>@,]+@[^\s<>@,]+$/.test(t))) {
      $('ratingMailResult').textContent = '请填写 1–20 个合法邮箱地址';
      return;
    }
    if (!confirm('确认发送评级快照 ' + dialog.ratingId + '（标准 ' + dialog.version + '）？\n\n' + to.join('\n'))) return;
    dialog.busy = true;
    updateMailButtons(dialog);
    let receipt, message;
    try {
      const payload = { key: dialog.key, ratingId: dialog.ratingId, to };
      receipt = retry ? await api('/api/rating/mail/retry', payload) : await api('/api/rating/mail/send', payload);
      message = receipt.ok ? receipt.accepted.length ? '评级邮件已由服务器接收' : '没有需要重发的收件人' : '评级邮件部分发送失败';
    } catch (e) {
      receipt = e.data;
      message = '评级邮件发送失败：' + e.message;
    }
    if (mailDialog !== dialog) return;
    const parts = [message];
    for (const [field, label] of [['accepted','已接收'], ['rejected','失败'], ['uncertain','回执未知']]) {
      if (receipt?.[field]?.length) parts.push(label + '：' + receipt[field].join('、'));
    }
    $('ratingMailResult').textContent = parts.join(' · ');
    toast(message);
    await refreshMailLog(dialog);
    dialog.busy = false;
    if (mailDialog === dialog) updateMailButtons(dialog);
  }
  $('ratingSend').addEventListener('click', () => submitRatingMail(false));
  $('ratingRetry').addEventListener('click', () => submitRatingMail(true));
  $('ratingCopy').addEventListener('click', async () => {
    const ok = await copyText($('ratingSubject').textContent + '\n\n' + $('ratingMessage').textContent);
    toast(ok ? '已复制邮件主题与正文' : '复制失败，请手动选中主题与正文');
  });

  // ---------- 报告中心（M5b） ----------
  $('btnReports').addEventListener('click', openReports);
  $('btnReportsClose').addEventListener('click', () => closeModal($('reportsMask')));
  async function openReports() {
    const el = $('reportsList');
    el.innerHTML = '<div class="empty">读取中…</div>';
    openModal($('reportsMask'));
    let r;
    try { r = await api('/api/reports'); }
    catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    if (!r.items.length) { el.innerHTML = '<div class="empty">还没有归档报告。评审完成后点评审栏「归档报告」生成快照。</div>'; return; }
    el.innerHTML = r.items.map(it => {
      const sev = it.findings && it.findings.bySeverity || {};
      return `<div class="report-item">` +
        `<div class="rep-top"><b>${esc(it.repoName)}${it.mr ? ' · MR !' + esc(String(it.mr.iid)) : ''}</b>` +
          `<span class="rep-verdict ${it.verdict === '建议修复后合并' ? 'bad' : (it.verdict === '可视情况合并' ? 'ok' : '')}">${esc(it.verdict)}</span>` +
          (it.ratingId ? '<span class="rating-tag">含评级</span>' : '') +
          `<span class="hint">${esc(fmtTime(it.createdAt))}</span></div>` +
        `<div class="rep-sub">` +
          `<span>${esc(it.base)} → ${esc(it.target)}</span>` +
          `<span>阻塞 ${esc(sev.blocker || 0)} · 严重 ${esc(sev.major || 0)} · 一般 ${esc(sev.minor || 0)} · 提示 ${esc(sev.info || 0)}</span>` +
          (it.findingsModel ? `<span>模型 ${esc(it.findingsModel)}</span>` : '') +
          (it.createdBy && it.createdBy !== 'local' ? `<span>归档人 ${esc(it.createdBy)}</span>` : '') +
        `</div>` +
        `<div class="rep-acts"><button class="mini primary" data-rep-open="${esc(it.id)}">查看</button>` +
          `<button class="mini danger" data-rep-del="${esc(it.id)}">删除</button></div>` +
      '</div>';
    }).join('');
    el.querySelectorAll('button[data-rep-open]').forEach(btn => {
      btn.addEventListener('click', () => window.open('/api/report/file?id=' + btn.dataset.repOpen, '_blank'));
    });
    el.querySelectorAll('button[data-rep-del]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('确定删除该归档报告？')) return;
        await api('/api/reports/delete', { id: btn.dataset.repDel });
        openReports();
      });
    });
  }

  // 归档当前评审
  $('btnArchive').addEventListener('click', async () => {
    if (!state.key) return;
    try {
      const r = await api('/api/report/archive', { key: state.key });
      toast(`已归档报告（${r.report.verdict}）→ 报告中心可查看`);
    } catch (e) { toast(e.message); }
  });

  // ---------- 评测台（v2.8.1 · owner 专属运营设施 · 比较器） ----------
  const BENCH_DIMS = [['factual', '事实准确'], ['insight', '业务洞察'], ['completeness', '完整性'],
    ['actionable', '可操作性'], ['clarity', '表达质量'], ['grounding', '锚定质量']];
  const BENCH_STATUS = { pending: '排队中', running: '生成中', judging: '评分中', done: '已完成', error: '失败', canceled: '已取消' };
  let benchOpts = null, benchPoll = null, benchReviews = [];

  function syncBenchEntry() {
    // v2.22.0：判据必须是「已确认身份」——
    //   · 免登录个人模式（authEnabled 明确为 false）：本地用户就是所有者；
    //   · 登录模式：必须**拿到用户**并且角色是 owner（探测期 user 为空 → 一律隐藏）。
    // 用 currentRole() 会踩坑：它把「authEnabled 还是初始值 false」的探测期当成 owner，
    // 开机第一帧就把评测台入口露出来，之后没人收回 —— 非 owner 也一直看得到（u6 抓到的）。
    const isOwnerKnown = state.authEnabled === false || !!(state.user && state.user.role === 'owner');

    const row = $('benchSetRow');
    if (row) row.style.display = isOwnerKnown ? '' : 'none';
    const btn = $('btnBench');
    if (btn) btn.classList.toggle('hidden', !(isOwnerKnown && state.benchEnabled));
    // v2.15.28：后台运行日志同样只给所有者看（日志里有 prompt 与响应正文）
    const lrow = $('logSetRow');
    if (lrow) lrow.style.display = isOwnerKnown ? '' : 'none';
  }
  function stopBenchPoll() { if (benchPoll) { clearInterval(benchPoll); benchPoll = null; } }

  $('btnBench').addEventListener('click', openBench);
  $('btnBenchClose').addEventListener('click', () => { closeModal($('benchMask')); stopBenchPoll(); });

  async function openBench() {
    $('benchMsg').textContent = '';
    openModal($('benchMask'));
    $('benchReviews').innerHTML = '<div class="empty">读取报告清单…</div>';
    try {
      const qs = state.repo ? `?repo=${encodeURIComponent(state.repo)}&base=${encodeURIComponent(state.base || '')}&target=${encodeURIComponent(state.target || '')}` : '';
      const [opts, rv] = await Promise.all([api('/api/bench/options'), api('/api/bench/reviews' + qs)]);
      benchOpts = opts;
      benchReviews = rv.reviews || [];
    } catch (e) { $('benchMsg').textContent = e.message; return; }
    if (!$('benchLabel').value && state.base && state.target) $('benchLabel').value = `${state.base}...${state.target} 组合对比`;
    // 评委候选：模型一组、本地 agent 一组（value 编码类型）
    const jsel = $('benchJudge');
    const mopts = (benchOpts.models || []).map(n =>
      `<option value="model:${esc(n)}" ${benchOpts.judgeTypeDefault !== 'agent' && n === benchOpts.judgeDefault ? 'selected' : ''}>${esc(n)}</option>`).join('');
    const aopts = (benchOpts.agents || []).map(a =>
      `<option value="agent:${esc(a.name)}" ${benchOpts.judgeTypeDefault === 'agent' ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
    jsel.innerHTML =
      (mopts ? `<optgroup label="模型">${mopts}</optgroup>` : '') +
      (aopts ? `<optgroup label="本地 agent">${aopts}</optgroup>` : '') ||
      '<option value="">（设置里还没有可用模型 / agent）</option>';
    renderBenchWeights(benchOpts.weights || {});
    // 存为副本：仅在当前有评审现场时可用（服务端会再校验有没有说明产物）
    const hasCur = !!(state.repo && state.base && state.target);
    $('btnBenchCopy').disabled = !hasCur;
    $('benchCopyHint').textContent = hasCur
      ? `当前比对：${state.base} → ${state.target}（每换一种组合生成后存一份）`
      : '先在主页加载一个比对并生成说明';
    renderBenchReviews();
    await loadBenchList();
    stopBenchPoll();
    benchPoll = setInterval(async () => {
      const running = await loadBenchList();
      if (!running) stopBenchPoll();
    }, 3000);
  }

  // 把当前评审现场冻结为一份报告副本（同一比对的产物只有一份、重跑会覆盖，副本是保留多组合的唯一途径）
  $('btnBenchCopy').addEventListener('click', async () => {
    if (!(state.repo && state.base && state.target)) {
      // 双通道：toast 立刻可见（面板里 benchMsg 在这些位置上很靠下，容易被忽略）
      toast('还没有可比对的评审：先回主界面加载仓库、看一眼差异，再回来存副本');
      $('benchMsg').textContent = '还没有可比对的评审：先回主界面加载仓库、看一眼差异，再回来存副本';
      return;
    }
    try {
      const r = await api('/api/bench/copy', { repo: state.repo, base: state.base, target: state.target });
      toast(`已存为报告副本：${r.label}（可在上方列表改名）`);
      const qs = `?repo=${encodeURIComponent(state.repo)}&base=${encodeURIComponent(state.base || '')}&target=${encodeURIComponent(state.target || '')}`;
      const rv = await api('/api/bench/reviews' + qs);
      benchReviews = rv.reviews || [];
      renderBenchReviews();
    } catch (e) {
      // v2.15.23：以前只写 benchMsg，文案可能和面板头部的静态提示（评测台未开启）一模一样，
      // 用户看不出「这次点击失败了」。加前缀 + toast 双通道。
      const m = '存副本失败：' + (e.message || String(e));
      toast(m);
      $('benchMsg').textContent = m;
    }
  });

  // 报告勾选：同名可内联修改（失焦保存）；勾选第一份后，不同仓库/比对的报告置灰
  function renderBenchReviews() {
    const el = $('benchReviews');
    if (!benchReviews.length) {
      el.innerHTML = '<div class="empty">还没有可对比的报告。先在正常评审里用一种组合跑「生成 AI 说明」（可顺带「运行 AI 检查」），回到这里点「把当前评审存为副本」冻结一份；再切换组合重跑、再存一份，凑齐 2~4 份后勾选对比。</div>';
      return;
    }
    el.innerHTML = benchReviews.map((r, i) => {
      const fnd = r.findings || {};
      return `<div class="report-item" data-triple="${esc(r.repo)}|${esc(r.base)}|${esc(r.target)}">` +
        `<div class="rep-top">` +
          `<input type="checkbox" data-br="${i}" style="margin-right:6px">` +
          (r.sameAsCurrent ? '<span class="cnt-chip" style="background:var(--primary-soft);color:var(--primary)">当前比对</span>' : '') +
          `<input type="text" data-bname="${i}" value="${esc(r.label)}" title="点我改名（失焦保存；清空恢复自动名）" style="flex:1;min-width:200px;font-weight:600;border:1px solid transparent;background:transparent;padding:2px 6px;border-radius:6px" onfocus="this.style.borderColor='var(--border-2)';this.style.background='var(--panel)'" onblur="this.style.borderColor='transparent';this.style.background='transparent'">` +
          `<span class="hint">${esc(String(r.generatedAt || '').replace('T', ' ').slice(5, 16))}</span></div>` +
        `<div class="rep-sub">` +
          `<span>${esc((r.repo || '').split(/[\\/]/).pop())} · ${esc(r.base)} → ${esc(r.target)}</span>` +
          `<span>说明 ${esc(r.explainModel || '—')}</span>` +
          `<span>检查 ${esc((r.findingsModels || []).join(' + ') || '—')}${r.arbitrator ? '（仲裁）' : ''}</span>` +
          `<span>覆盖 ${r.explained}/${r.totalHunks}</span>` +
          `<span>发现 ${fnd.total || 0}</span>` +
        `</div></div>`;
    }).join('');
    el.querySelectorAll('input[data-br]').forEach(cb => cb.addEventListener('change', syncBenchPick));
    el.querySelectorAll('input[data-bname]').forEach(inp => inp.addEventListener('blur', async () => {
      const i = Number(inp.dataset.bname);
      const v = inp.value.trim();
      if (v === benchReviews[i].label) return;
      try {
        await api('/api/bench/label', { key: benchReviews[i].key, label: v });
        benchReviews[i].label = v || benchReviews[i].label; // 空串=恢复自动名（下次刷新显示）
        toast(v ? '报告已改名' : '已恢复自动命名');
      } catch (e) { $('benchMsg').textContent = e.message; inp.value = benchReviews[i].label; }
    }));
  }
  function syncBenchPick() {
    const boxes = [...$('benchReviews').querySelectorAll('input[data-br]')];
    const first = boxes.find(b => b.checked);
    boxes.forEach(b => {
      const same = !first || b.closest('.report-item').dataset.triple === first.closest('.report-item').dataset.triple;
      b.disabled = !same && !b.checked;
      b.closest('.report-item').style.opacity = same ? '' : '.45';
      b.closest('.report-item').title = same ? '' : '只能对比同一仓库、同一 base...target 的报告';
    });
  }
  function benchPickedKeys() {
    return [...$('benchReviews').querySelectorAll('input[data-br]:checked')].map(b => benchReviews[Number(b.dataset.br)].key);
  }
  function benchJudgeSel() {
    const v = $('benchJudge').value || '';
    const m = v.match(/^(model|agent):(.*)$/);
    return m ? { type: m[1], name: m[2] } : { type: 'model', name: '' };
  }

  function renderBenchWeights(w) {
    $('benchWeights').innerHTML = BENCH_DIMS.map(([k, label]) =>
      `<label style="display:grid;gap:2px;font-size:11px;color:var(--muted)">${label}` +
      `<input type="number" min="0" max="100" step="5" data-bw="${k}" value="${Number(w[k]) || 0}" style="width:64px"></label>`
    ).join('');
    $('benchWeights').querySelectorAll('input[data-bw]').forEach(inp => {
      inp.addEventListener('input', () => {
        const sum = [...$('benchWeights').querySelectorAll('input[data-bw]')].reduce((a, x) => a + (Number(x.value) || 0), 0);
        $('benchWSum').textContent = `合计 ${sum}${sum === 100 ? '（已归一）' : '（服务端会按比例归一到 100）'}`;
      });
    });
  }
  function collectBenchWeights() {
    const w = {};
    $('benchWeights').querySelectorAll('input[data-bw]').forEach(x => { w[x.dataset.bw] = Number(x.value) || 0; });
    return w;
  }

  $('btnBenchWSave').addEventListener('click', async () => {
    const j = benchJudgeSel();
    try {
      await api('/api/settings', { benchWeights: collectBenchWeights(), benchJudgeName: j.name, benchJudgeType: j.type });
      toast('已存为评测台默认值');
    } catch (e) { $('benchMsg').textContent = e.message; }
  });

  $('btnBenchRun').addEventListener('click', async () => {
    const keys = benchPickedKeys();
    const j = benchJudgeSel();
    const payload = { keys, label: $('benchLabel').value.trim(), judgeType: j.type, judgeName: j.name, weights: collectBenchWeights() };
    if (keys.length < 2) { $('benchMsg').textContent = '至少勾选 2 份报告'; return; }
    if (keys.length > 4) { $('benchMsg').textContent = '至多勾选 4 份报告'; return; }
    try {
      await api('/api/bench/run', payload);
      toast('已发起对比评分（进度见页面上方任务条）');
      $('benchMsg').textContent = '';
      await loadBenchList();
      if (!benchPoll) benchPoll = setInterval(async () => { if (!await loadBenchList()) stopBenchPoll(); }, 3000);
    } catch (e) { $('benchMsg').textContent = e.message; }
  });

  async function loadBenchList() {
    const el = $('benchList');
    let r;
    try { r = await api('/api/bench/list'); }
    catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return false; }
    if (!r.runs.length) {
      el.innerHTML = '<div class="empty">还没有评测记录。上方勾选 2~4 份报告、选好评委，点「发起对比」。</div>';
      return false;
    }
    let anyRunning = false;
    el.innerHTML = r.runs.map(it => {
      if (it.status === 'running' || it.status === 'judging' || it.status === 'pending') anyRunning = true;
      const vchips = (it.versions || []).map(v =>
        `<span class="cnt-chip" title="${esc(v.label)}：${esc(BENCH_STATUS[v.status] || v.status)}" style="${v.status === 'done' ? '' : 'opacity:.5'}">${esc(v.id)}</span>`).join(' ');
      return `<div class="report-item">` +
        `<div class="rep-top"><b>${esc(it.label)}</b>` +
          `<span class="rep-verdict ${it.status === 'done' ? 'ok' : (it.status === 'error' ? 'bad' : '')}">${esc(BENCH_STATUS[it.status] || it.status)}</span>` +
          vchips +
          `<span class="hint">${fmtTime(it.createdAt)}</span></div>` +
        `<div class="rep-sub"><span>${esc((it.repo || '').split(/[\\/]/).pop())} · ${esc(it.base)} → ${esc(it.target)}</span>` +
          (it.judgeName ? `<span>评委 ${esc(it.judgeName)}</span>` : '') +
          (it.createdBy ? `<span>发起 ${esc(it.createdBy)}</span>` : '') + `</div>` +
        `<div class="rep-acts">` +
          `<button class="mini primary" data-bench-open="${it.id}">打开报告</button>` +
          `<button class="mini" data-bench-dl="${it.id}">下载</button>` +
          `<button class="mini" data-bench-rejudge="${it.id}" title="用当前表单里的评委模型与权重重新评分（不重跑生成）">重新评分</button>` +
          `<button class="mini danger" data-bench-del="${it.id}">删除</button>` +
        `</div></div>`;
    }).join('');
    el.querySelectorAll('button[data-bench-open]').forEach(b =>
      b.addEventListener('click', () => window.open('/api/bench/report?id=' + b.dataset.benchOpen, '_blank')));
    el.querySelectorAll('button[data-bench-dl]').forEach(b =>
      b.addEventListener('click', () => window.open('/api/bench/report?id=' + b.dataset.benchDl + '&download=1', '_blank')));
    el.querySelectorAll('button[data-bench-rejudge]').forEach(b =>
      b.addEventListener('click', async () => {
        const j = benchJudgeSel();
        try {
          await api('/api/bench/judge', { id: b.dataset.benchRejudge, judgeType: j.type, judgeName: j.name, weights: collectBenchWeights() });
          toast('已发起重新评分');
          await loadBenchList();
          if (!benchPoll) benchPoll = setInterval(async () => { if (!await loadBenchList()) stopBenchPoll(); }, 3000);
        } catch (e) { $('benchMsg').textContent = e.message; }
      }));
    el.querySelectorAll('button[data-bench-del]').forEach(b =>
      b.addEventListener('click', async () => {
        if (!confirm('删除该评测运行？其快照与评分记录一并清除（不影响源报告与正常评审数据）。')) return;
        try { await api('/api/bench/delete', { id: b.dataset.benchDel }); await loadBenchList(); }
        catch (e) { $('benchMsg').textContent = e.message; }
      }));
    return anyRunning;
  }

  // ---------- GitLab MR（M2b） ----------
  let glConfigured = false;
  let glStatus = null;
  async function initGitlab() {
    try {
      const r = await api('/api/gitlab/status');
      glConfigured = !!r.configured;
      glStatus = r;                       // v2.20：回链是否可用 / 自动评审配置（面板里只读展示）
    } catch (e) { glConfigured = false; }
    // v2.23：入口**常显**。原来按「config.yaml 里有没有配置」决定显隐 ——
    // 多实例时代配置改到面板里做了，再按它隐藏就等于「没配过的人永远进不去面板」（死锁）。
    // 只读访客仍然看不到（applyReadonlyGuest 的 READONLY_HIDDEN 负责），这里不替身份做决定。
    if (!isReadonlyGuest()) $('btnGitlab').classList.remove('hidden');
  }

  // =========================================================================
  // v2.20（回链）：GitLab → 平台的入口
  // =========================================================================
  // 用户在 GitLab 上看到「已开始/已完成 AI 评审」的评论后点进来，地址形如
  //   http://<你的地址>:8799/#/review/<key>
  // 这里负责把它还原成「打开这份 MR 评审」。用 hash 而不是 path，是因为平台是纯静态页 +
  // 一个 server.js，hash 不需要后端专门路由，刷新不会 404（直接贴进 GitLab 的链接更可靠）。
  const DEEPLINK_RE = /^#\/review\/([0-9a-f]{16})(?:\?(.*))?$/;

  // v2.28：深链定位到某一处改动。锚点是 tr.hunk-head[data-hunk-id]（渲染时就带这个属性）。
  // 找不到时不静默：给一句人话，用户知道是「这处改动已被删/换了版本」，而不是功能坏了。
  function focusHunkFromDeepLink(hid) {
    const id = String(hid || '');
    if (!id) return;
    // v2.28：**大 diff 是懒加载的**（首屏只渲染占位块，靠 IntersectionObserver 按需拉取）。
    // 所以直接找 tr.hunk-head 大概率找不到 —— 目标文件根本还没渲染。
    // 正确顺序：① 按 hunkId 找到它属于哪个文件 → ② 主动触发那个文件加载 → ③ 再滚动定位。
    const fileOf = () => {
      const hs = (state.store && state.store.hunks) || {};
      const h = hs[id];
      return h && h.file ? String(h.file) : '';
    };
    const tryScroll = (row) => {
      try { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { /* 忽略 */ }
      row.classList.add('hunk-flash');
      setTimeout(() => row.classList.remove('hunk-flash'), 2400);
    };
    let tries = 0;
    let loadKicked = false;
    const tick = () => {
      const safe = id.replace(/"/g, '');
      const row = document.querySelector('tr.hunk-head[data-hunk-id="' + safe + '"]');
      if (row) { tryScroll(row); return; }
      // 首次没找到：按文件触发懒加载（只做一次，避免反复请求）
      if (!loadKicked) {
        loadKicked = true;
        const fpath = fileOf();
        const fi = fpath ? (state.files || []).findIndex(f => f && String(f.path) === fpath) : -1;
        // v2.28：**目标文件可能被「排除目录」隐藏了**（fileVisible 为假 → 根本不渲染）。
        // 总览页能点它，主界面却看不到 —— 用户会以为跳转失败。
        // 所以这里自动打开「显示已排除」，把目标真正露出来。
        // （不静默改用户的偏好：只在这一跳里打开，用户随时可以再点「🙈 隐藏已排除」收回。）
        if (fpath && typeof isExcludedFile === 'function' && isExcludedFile(fpath) && !state.showExcluded) {
          try { toggleExcluded(true); } catch (e) { /* 忽略 */ }
        }
        if (fi >= 0 && typeof scheduleLoad === 'function') {
          scheduleLoad(fi);
          // 把该文件的占位块滚进视野，这样 IntersectionObserver 也会自然触发
          const box = document.querySelector('#fb-' + fi);
          if (box) { try { box.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (e) { /* 忽略 */ } }
        }
      }
      if (++tries < 40) setTimeout(tick, 250);   // 最多等 ~10s（懒加载要发请求）
      else toast('没找到这处改动（可能已被删除或版本已变）：' + id);
    };
    tick();
  }

  function parseDeepLink() {
    const m = DEEPLINK_RE.exec(String(location.hash || ''));
    if (!m) return null;
    const qs = new URLSearchParams(m[2] || '');
    // v2.28：新增 hunk 参数 —— 总览页「点击定位到 Diff」靠它把用户带到具体那一处改动
    return { key: m[1], jobs: qs.get('jobs') || '', row: qs.get('row'), round: qs.get('round'), hunk: qs.get('hunk') || '' };
  }

  async function openDeepLink(link) {
    if (!link || !link.key) return false;
    try {
      // v2.28 **修复**：深链原来只会走 loadMr（/api/gitlab/open），而**本地仓库产物**没有 MR，
      // 于是打不开 —— 页面停在空白（实测 bodyLen 436，连 diff 都没渲染）。
      // 总览页「走读步骤」跳回来正好踩到这个坑（starrocks 是本地仓库）。
      // 现在：先判断产物类型；MR 走 loadMr，本地仓库回到「填仓库+分支 → 加载差异」的既有路径。
      let opened = false;
      try {
        opened = await loadMr(link.key);
      } catch (e1) {
        // 不是 MR（或 MR 已不可用）：尝试按本地仓库恢复
        const st = await api('/api/store?key=' + encodeURIComponent(link.key)).catch(() => null);
        // /api/store 直接返回产物本体（顶层就有 repo/base/target），meta 里也有一份
        const m1 = (st && st.meta) || {};
        const repo = (st && st.repo) || m1.repo;
        const base = (st && st.base) || m1.base;
        const target = (st && st.target) || m1.target;
        if (!repo || !base || !target || /^gitlab-mr:/.test(String(repo))) throw e1;
        // 回填输入框再走既有加载路径（不另写一份 diff 加载逻辑，避免两条路径行为不一致）
        if ($('repoPath')) $('repoPath').value = repo;
        if ($('baseBranch')) $('baseBranch').value = base;
        if ($('targetBranch')) $('targetBranch').value = target;
        state.repo = repo;
        try { if (typeof setSrc === 'function') setSrc('local', { persist: false }); } catch (e) { /* 忽略 */ }
        opened = await loadDiff({ resume: !link.row });
      }
      if (!opened) return false;
      // 任务进度框按 key 自己会接回来（resumeJobs）；这里只负责把「那次任务」滚到可见处
      if (link.row && (state.user || state.authEnabled === false)) {
        const generation = reviewGeneration;
        const row = findRow(historyRows(await api('/api/history')), link.row);
        if (generation !== reviewGeneration) return false;
        if (row && row.key === state.key && (!link.round || link.round === row.roundId)) bindReviewGroup(row);
      } else if (link.jobs) resumeJobs();
      // v2.28：带 hunk 就滚到那一处并短暂高亮 —— 总览页的「走读步骤」靠这个落地。
      // 放在 diff 渲染之后：那时候才有可定位的 DOM。
      if (link.hunk) focusHunkFromDeepLink(link.hunk);
      return true;
    } catch (e) {
      // 产物被删 / 换了数据目录：给一句人话 + 回首页，而不是白屏
      const bar = $('cfgMsg');
      if (bar) {
        bar.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = '这份 MR 评审已不存在（可能已被删除或换了数据目录）：' + (e.message || '');
        const btn = document.createElement('button');
        btn.className = 'mini';
        btn.textContent = '回到首页';
        btn.addEventListener('click', () => { location.hash = ''; location.reload(); });
        bar.appendChild(span); bar.appendChild(btn);
      }
      toast('打不开这份 MR 评审：' + (e.message || '产物不存在'));
      return false;
    }
  }

  // 评审条上的「GitLab MR !N」徽章：点它回到 GitLab 那个 MR（反向回链）。
  // 徽章是静态 DOM，绑一次就够；点的时候再看 state.mr.webUrl（有没有链接是加载后才知道的）。
  (function bindMrBadgeLink() {
    const b = $('mrBadge');
    if (!b) return;
    b.addEventListener('click', () => {
      const url = state.mr && state.mr.webUrl;
      if (url) window.open(url, '_blank', 'noopener');
    });
  })();

  // 「GitLab 集成」面板里的回链配置说明（把该填什么摆出来，别让用户去猜）
  async function renderBacklinkPanel() {
    const box = $('glBacklinkBody');
    if (!box) return;
    let t = null;
    const epoch = glBrowseEpoch;
    const instId = state.glActiveInstanceId || ((state.glInstances || []).find(x => x.enabled) || {}).id || '';
    try { t = await api('/api/gitlab/badge-template' + (instId ? '?instanceId=' + encodeURIComponent(instId) : '')); }
    catch (e) { if (epoch === glBrowseEpoch) box.textContent = '读取回链配置失败：' + e.message; return; }
    if (epoch !== glBrowseEpoch) return;
    const rows = (t.fields || []).map(f =>
      `<div class="bl-row"><span class="bl-k">${esc(f.label)}</span>` +
      `<code class="bl-v">${esc(f.value || '（未配置）')}</code>` +
      (f.value ? `<button class="mini" data-bl-copy="${esc(f.value)}">复制</button>` : '') +
      '</div>').join('');
    const ar = t.autoReview || {};
    // 文档里提到「智鉴 Argus 评审」与「同事浏览器能打开的地址」——界面必须真出现这两个词，
    // 所以文案在前端写死（不靠后端下发，docs_check 的界面词校验只扫前端文件）。
    box.innerHTML =
      `<p class="hint">徽章名称填「智鉴 Argus 评审」；下面是可直接复制的字段。</p>` +
      `<p class="hint">${esc(t.hint || '')}</p>` +
      `<p class="hint">回链基址（<code>gitlab.publicBaseUrl</code>）要填一个同事浏览器能打开的地址：本机 127.0.0.1 别人点不开。</p>` +
      `<div class="bl-list">${rows}</div>` +
      `<p class="hint">自动评审：` +
        `AI 说明 ${ar.explain ? '开' : '关'} · 触发动作 ${esc((ar.onActions || []).join(' / ') || 'open / reopen')}` +
        `${ar.preset ? ' · 组合 ' + esc(ar.preset) : '（未指定组合，按 ' + esc(ar.mode || 'single') + ' 跑）'}` +
      `</p>` +
      `<p class="hint">每次自动评审会在 MR 讨论区留一条评论；跑完会更新为结论，并带上「在智鉴 Argus 中查看本次评审」的深链。</p>` +
      webhookGenHtml(t);
    bindWebhookGen(box);
    copyButtons(box);
  }

  // ---------- v2.22.1：Webhook 地址生成器（v2.23 起是**唯一**的地址出口） ----------
  // 为什么放在这里：跳过目录 / 跳过文档 / 自动审稿都是「这个仓库该怎么评」，
  // 平台不给全局开关（全局会让 A 项目的规则串到 B 项目）。一条 GitLab 项目一条 Webhook URL，
  // 参数跟着 URL 走，天然按仓库隔离。
  //
  // v2.23：**实例选择也收到这里**。以前实例卡片上有一个「复制地址」、这里又有一个生成器，
  // 同一个地址两处生成、参数还能配得不全 —— 用户很容易复制到那个「只有 gl、没有跳过目录」的版本。
  // 现在：实例卡片上的按钮改成「跳到生成器并选中该实例」，地址只有一个出口。
  function webhookInstPickerHtml() {
    const list = (state.glInstances || []).filter(x => x.enabled);
    if (list.length < 2) return '';   // 只有一个实例时不用选，省一行
    const cur = state.glActiveInstanceId || (list[0] && list[0].id) || '';
    return `<div class="wh-grid">
        <label for="whInst">哪一套 GitLab</label>
        <select id="whInst">${list.map(x =>
          `<option value="${esc(x.id)}"${x.id === cur ? ' selected' : ''}>${esc(x.name || '（未命名）')} · ${esc(x.baseUrl || '')}</option>`
        ).join('')}</select>
      </div>`;
  }

  function webhookGenHtml(t) {
    // v2.23：地址基址来自**该实例**（后端 badge-template 已按 instanceId 给出）；
    // `gl`（实例标识）是只读的第一参数 —— 它决定这条事件属于哪套 GitLab，删了整条地址就失效。
    const gl = String((t && t.gl) || '');
    const baseNoQ = String((t && t.webhookUrl) || '').trim() || (location.origin + '/api/webhook/gitlab');
    const base = gl ? baseNoQ + '?gl=' + encodeURIComponent(gl) : baseNoQ;
    return `<div class="wh-box" id="whBox" data-base="${esc(base)}" data-gl="${esc(gl)}">
      <h5>Webhook 地址生成器（按仓库配置，不影响别的项目）</h5>
      <div class="hint">复制地址到 GitLab 项目 → 设置 → Webhook。回到本实例卡片点 Secret 的「显示」，填入 GitLab 的 Secret Token，勾选 Merge request events。发送一次测试投递，在 Recent events 查看状态与响应。</div>
      ${webhookInstPickerHtml()}
      ${gl ? `<div class="wh-gl"><span class="lab">实例标识（只读，不可删）</span>` +
        `<code>gl=${esc(gl)}</code><span class="wh-note">实例标识，请勿删除 —— 删掉后事件不知道该归哪套 GitLab。</span></div>` : ''}
      <div class="wh-grid">
        <label for="whProject">项目 ID（可选）</label>
        <input id="whProject" type="text" placeholder="如 12；填了就只接受这个项目的 MR 事件">
        <label for="whSkipDirs">跳过目录</label>
        <input id="whSkipDirs" type="text" placeholder="如 docs, vendor, assets（可写单个文件 CLAUDE.md）">
        <label>跳过非代码文档</label>
        <label class="wh-chk"><input type="checkbox" id="whSkipNonCode"> .md/.txt/图片/压缩包等不送审</label>
        <label>自动审稿</label>
        <label class="wh-chk"><input type="checkbox" id="whAutoCritic"> 说明跑完自动审稿，判「建议改进」的按意见重写</label>
        <label>生成流程图</label>
        <label class="wh-chk"><input type="checkbox" id="whFlowchart"> 需要评审组合里有本地 agent（本机 agent 可用），否则不生成</label>
        <label>走读旅程</label>
        <label class="wh-chk"><input type="checkbox" id="whJourney"> 说明跑完自动接「代码走读旅程」</label>
      </div>
      <div class="wh-url" id="whUrl"></div>
      <div class="wh-box-acts row">
        <button class="mini primary" type="button" id="whCopy">复制地址</button>
        <span class="wh-note" id="whNote"></span>
      </div>
      <div class="wh-warn">此 URL 用 gl 选择实例，认证使用 Secret Token 请求头。旧版 URL token 仅在没有请求头时使用，建议移除并改填 Secret Token。</div>
    </div>`;
  }

  function copyButtons(root) {
    root.querySelectorAll('[data-bl-copy]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(btn.dataset.blCopy); toast('已复制'); }
        catch (e) { toast('复制失败，请手动选中复制'); }
      });
    });
  }

  function bindWebhookGen(root) {
    const box = root.querySelector('#whBox');
    if (!box) return;
    const base = box.dataset.base || (location.origin + '/api/webhook/gitlab');
    const val = id => { const el = box.querySelector('#' + id); return el ? el.value.trim() : ''; };
    const chk = id => !!((box.querySelector('#' + id) || {}).checked);
    function build() {
      const q = [];
      const pid = val('whProject');
      if (pid) q.push('project=' + encodeURIComponent(pid));
      const dirs = val('whSkipDirs');
      if (dirs) q.push('skipDirs=' + encodeURIComponent(dirs.replace(/\s*,\s*/g, ',')));
      if (chk('whSkipNonCode')) q.push('skipNonCode=1');
      if (chk('whAutoCritic')) q.push('autoCritic=1');
      if (chk('whFlowchart')) q.push('flowchart=1');
      if (chk('whJourney')) q.push('journey=1');
      const url = q.length ? base + (base.indexOf('?') >= 0 ? '&' : '?') + q.join('&') : base;
      const el = box.querySelector('#whUrl');
      if (el) el.textContent = url;
      const note = box.querySelector('#whNote');
      if (note) {
        note.textContent = q.length
          ? '计划：' + [
            dirs ? '跳过目录 ' + dirs.split(',').filter(Boolean).length + ' 项' : '',
            chk('whSkipNonCode') ? '跳过非代码文档' : '',
            chk('whAutoCritic') ? '自动审稿' : '',
            chk('whFlowchart') ? '生成流程图' : '',
            chk('whJourney') ? '走读旅程' : ''
          ].filter(Boolean).join(' · ')
          : '不填参数 = 与现在完全一样（全部文件都送审，不审稿、不画流程图、不出旅程）';
      }
    }
    box.querySelectorAll('input').forEach(el => {
      el.addEventListener('input', build);
      el.addEventListener('change', build);
    });
    // v2.23：切实例 = 换整块地址（`gl` 与「哪套 GitLab」的自动评审配置都跟着变），
    // 不能只改 base —— 必须重新取该实例的 badge-template。
    const instSel = box.querySelector('#whInst');
    if (instSel) {
      instSel.addEventListener('change', async () => {
        selectGitlabInstance(instSel.value);
        searchProjects($('glSearch').value.trim());
        await renderBacklinkPanel();
      });
    }
    const cp = box.querySelector('#whCopy');
    if (cp) cp.addEventListener('click', async () => {
      const url = (box.querySelector('#whUrl') || {}).textContent || base;
      try { await navigator.clipboard.writeText(url); toast('已复制 Webhook 地址'); }
      catch (e) { toast('复制失败，请手动选中复制'); }
    });
    build();
  }

  // =========================================================================
  // v2.23：多 GitLab 实例面板（P0-1/2/3/4/5/7/11、P1-1/3/4/5/6）
  //
  // 为什么面板单独一段而不是塞进 renderBacklinkPanel：
  //   回链配置是「配一次就不动」的说明文字，实例是「日常会改」的配置对象。
  //   两者的刷新时机、错误处理、只读态完全不同，混在一起必然互相拖累
  //   （实测过的坑：回链接口一失败，整块内容都被替换成一句红色错误）。
  //
  // 三条硬约束（都在下面的代码里落成具体写法）：
  //   ① 明文 token / secret **绝不**进 DOM：列表里只有后端给的掩码；secret 只在用户显式点「显示」
  //      后进 state.glSecret 活 30 秒（不写 localStorage、不进 URL、不打日志）。
  //   ② token 输入框的 value 恒为空、placeholder 写「留空表示不修改」：留空就是不改，
  //      服务端也按「空串 = 不修改」处理 —— 两边口径必须一致，否则一次改名就把令牌清空。
  //   ③ 只读（viewer）不靠「点了才 403」：所有输入与按钮 disabled + title 写明原因。
  // =========================================================================
  const GL_INST_RO_TITLE = '只有所有者（owner）可以修改 GitLab 实例配置';
  const GL_SECRET_MS = 30000;          // 与后端 secrets.SECRET_REVEAL_MS 同值（两处必须一致）

  function glCanWrite() { return roleAllows('POST /api/gitlab/instances/save'); }

  function glDotClass(one) {
    const st = (one && one.status && one.status.state) || 'untested';
    return st === 'ok' ? 'ok' : (st === 'token_invalid' ? 'bad' : (st === 'unreachable' ? 'warn' : 'none'));
  }
  function glStatusText(one) {
    const st = (one && one.status) || {};
    const ver = (st.identity && st.identity.version) ? ' · GitLab ' + st.identity.version : '';
    const who = (st.identity && st.identity.username) ? '认到 ' + st.identity.username + ver : '';
    if (st.state === 'ok') return [who || '正常', st.message].filter(Boolean).join(' · ');
    if (st.state === 'token_invalid') return st.message || '访问令牌无效或已过期，请更新 PAT';
    if (st.state === 'unreachable') return st.message || '请检查 GitLab 地址与网络';
    return '未测试';
  }
  // ---------- v2.34：拉代码凭据的展示口径 ----------
  // 一条铁律：界面**只显示「已配置」**，永不显示密码内容（连掩码都不给 —— 密码长度也是信息）。
  const GL_GIT_AUTH_LABEL = { apiToken: '复用访问令牌', password: '账号密码', none: '不使用凭据' };
  function glGitAuthMode(one) {
    const m = String(((one || {}).gitAuth || {}).mode || 'apiToken');
    return Object.prototype.hasOwnProperty.call(GL_GIT_AUTH_LABEL, m) ? m : 'none';
  }
  function glGitAuthHasSecret(one) { return !!((one || {}).gitAuth || {}).secretConfigured; }
  function glGitAuthText(one) {
    const mode = glGitAuthMode(one);
    if (mode === 'apiToken') return '复用访问令牌（' + (one.tokenConfigured ? '令牌已配置' : '还没有令牌') + '）';
    if (mode === 'password') {
      const u = String(((one || {}).gitAuth || {}).username || '');
      return '账号密码（' + (u ? u + ' · ' : '') + (glGitAuthHasSecret(one) ? '已配置' : '未配置') + '）';
    }
    return '不使用凭据（也不会借用宿主机的凭据）';
  }
  function glGitAuthModeOptions(one) {
    const cur = glGitAuthMode(one);
    return ['apiToken', 'password', 'none'].map(v =>
      `<option value="${v}"${v === cur ? ' selected' : ''}>${GL_GIT_AUTH_LABEL[v]}${v === 'apiToken' ? '（推荐）' : ''}</option>`
    ).join('');
  }
  let glBrowseEpoch = 0, glProjectRequest = 0, glMrRequest = 0, glInstanceRequest = 0;
  function glInstanceById(id) { return (state.glInstances || []).find(x => x.id === id) || null; }
  function glTeamPresets() { return (state.presets || []).filter(p => p.scope === 'team'); }
  function glMyPersonalPresets() { return (state.presets || []).filter(p => p.scope !== 'team'); }

  // ---------- 读取 ----------
  // 失败**绝不**静默成空列表：面板顶部一条红条 + 空态里说明，否则用户会以为「实例被删了」。
  async function retryGitlabInstances() {
    await loadInstances(true);
    renderInstancePanel();
    renderMrInstanceChip();
  }
  async function loadInstances(force) {
    if (!force && state.glInstancesLoaded) return state.glInstances;
    const request = ++glInstanceRequest;
    try {
      const r = await api('/api/gitlab/instances');
      if (request !== glInstanceRequest) return state.glInstances;
      if (!Array.isArray(r?.instances)) throw new Error('实例列表响应不完整');
      state.glInstances = r.instances;
      state.glInstancesError = null;
      state.glLegacyAllowed = !!(r && r.legacyAddressAllowed);
    } catch (e) {
      if (request !== glInstanceRequest) return state.glInstances;
      state.glInstancesError = (e && e.message) || String(e);
    }
    state.glInstancesLoaded = true;
    const selected = glInstanceById(state.glActiveInstanceId);
    if (state.glActiveInstanceId && (!selected?.enabled || state.glBrowseBaseUrl !== selected.baseUrl)) {
      selectGitlabInstance(selected?.enabled ? selected.id : (state.glInstances.find(x => x.enabled)?.id || ''));
    }
    return state.glInstances;
  }

  // ---------- 组合下拉（实例专用：**只列团队组合**）----------
  // 为什么不复用 renderPresetPicker：它绑死了 genPresetSelect/fndPresetSelect 与
  // state.genPresetId/fndPresetId，实例卡片用了会互相踩（设计 §7.3）。
  // 而「生成确认窗」里的 personal 组合仍然合法、**一个字都不改**（team-only 只作用于实例）。
  function presetTeamOptionsHtml(list, selectedId, one) {
    const team = (Array.isArray(list) ? list : []).filter(p => p.scope === 'team');
    const curId = String(selectedId || '');
    const curMissing = curId && !team.some(p => p.id === curId);
    const head = [];
    if (!team.length) {
      head.push('<option value="">（不指定：按模式跑）</option>');
    } else {
      head.push('<option value="">（不指定：按模式跑）</option>');
      for (const p of team) {
        const issues = Array.isArray(p.issues) ? p.issues.length : 0;
        const tail = issues ? ` · 引用失效 ${issues}` : '';
        head.push(`<option value="${esc(p.id)}"${p.id === curId ? ' selected' : ''}>[团队] ${esc(p.name)}${esc(tail)}</option>`);
      }
    }
    // 存量值不是团队组合（历史遗留 personal / 已删除）→ 单独一条「当前值」，让用户看见问题而不是被静默改掉
    if (curId && curMissing) {
      const why = (one && one.presetInvalid === 'personal') ? '个人组合，团队模式下不可用' : '组合已失效';
      head.push(`<option value="${esc(curId)}" selected>[当前] ${esc(curId)}（${esc(why)}）</option>`);
    }
    return head.join('');
  }

  // 组合下拉为空时，把「为什么空」说清楚 —— 用户手上唯一一个组合常常是 personal，
  // 只给一个空下拉等于让他在面板里卡住（这是本轮最容易被忽略的体验缺口）。
  function glPresetEmptyHintHtml(readonly) {
    if (glTeamPresets().length) return '';
    const ro = readonly ? ` disabled title="${esc(GL_INST_RO_TITLE)}"` : '';
    const mine = glMyPersonalPresets();
    const actions = mine.length ? mine.map(p =>
      `<button class="mini" type="button" data-gl-inst-gopreset="${esc(p.id)}"${ro}>编辑「${esc(p.name)}」</button>`).join(' ')
      : `<button class="mini" type="button" data-gl-inst-gopreset="new"${ro}>新建团队组合</button>`;
    return `<div class="gl-inst-hintbad">当前没有团队组合。留空即可按模式跑；要固定评审工具，请新建团队评审组合或把自己的个人组合改为团队可见。 ${actions}</div>`;
  }

  // ---------- 失效 / 状态红条（写在卡片上，不弹 toast）----------
  function presetInvalidBanner(one, readonly) {
    const status = one.presetStatus || {};
    const bad = one.presetInvalid || (status.ok === false && status.state);
    if (!bad) return '';
    const ro = readonly ? ' disabled' : '';
    const fix = status.state === 'stale' && one.autoReview?.preset
      ? `<button class="mini" type="button" data-gl-inst-gopreset="${esc(one.autoReview.preset)}"${ro}>修复组合引用</button>` : '';
    return `<div class="gl-inst-banner bad">${esc(status.error || (bad === 'personal' ? '个人组合无法用于自动评审' : '评审组合不可用'))}。可改选团队组合，或清空后按模式跑。
      ${fix}<button class="mini" type="button" data-gl-inst-replace="${esc(one.id)}"${ro}>选择替换组合</button></div>`;
  }

  // ---------- 卡片 ----------
  function instanceCardHtml(one, opts) {
    const o = opts || {};
    const readonly = !!o.readonly;
    const expanded = !!o.expanded;
    const dis = readonly ? ' disabled' : '';
    const roTitle = readonly ? ` title="${esc(GL_INST_RO_TITLE)}"` : '';
    const idq = esc(one.id);
    if (one._draft) return `<div class="gl-inst" data-gl-inst-card="${idq}"><b>新增 GitLab</b>${instanceExpandedHtml(one, readonly)}</div>`;
    const secretNow = (state.glSecret && state.glSecret.id === one.id && Date.now() < state.glSecret.until)
      ? String(state.glSecret.value || '') : '';
    const secretCell = secretNow
      ? `<code class="gl-inst-secret">${esc(secretNow)}</code>
         <span class="hint" data-gl-secret-left="${esc(one.id)}">${Math.max(0, Math.round((state.glSecret.until - Date.now()) / 1000))} 秒后自动隐藏</span>
         <button class="mini" type="button" data-gl-inst-hidesecret="1"${roTitle}>立即隐藏</button>`
      : (one.secretConfigured
        ? `<code class="gl-inst-mask">${esc(one.secretMasked || '***')}</code>
           <button class="mini" type="button" data-gl-inst-reveal="${idq}"${dis}${roTitle}>显示</button>
           <button class="mini" type="button" data-gl-inst-regen="${idq}"${dis}${roTitle}>重新生成</button>`
        : `<span class="bad-text">未配置</span>
           <button class="mini" type="button" data-gl-inst-regen="${idq}"${dis}${roTitle}>重新生成</button>`);
    const presetSel = presetTeamOptionsHtml(glTeamPresets(), (one.autoReview || {}).preset, one);
    return `<div class="gl-inst${one.enabled ? '' : ' off'}${presetInvalidBanner(one, readonly) ? ' invalid' : ''}" data-gl-inst-card="${idq}">
  <div class="gl-inst-row">
    <span class="gl-inst-dot ${glDotClass(one)}" title="${esc(glStatusText(one))}"></span>
    <b class="gl-inst-name">${esc(one.name || '（未命名）')}</b>
    <label class="gl-inst-switch" title="关掉后这个 GitLab 的 MR 事件会被安静忽略（其它实例照常）">
      <input type="checkbox" data-gl-inst-enabled="${idq}"${one.enabled ? ' checked' : ''}${dis}${roTitle}> 自动评审
    </label>
    <span class="gl-inst-state">${esc(glStatusText(one))}</span>
  </div>
  <div class="gl-inst-field"><span class="k">地址</span><code class="gl-inst-addr">${esc(one.baseUrl || '')}</code></div>
  <div class="gl-inst-field"><span class="k">令牌</span>
    <span>${one.tokenUnreadable
      ? '无法解密（主密钥已更换）：请重新填写令牌'
      : (one.tokenConfigured ? '已配置（' + esc(one.tokenMasked || '') + '）' : '未配置')}</span>
    ${one.tokenUpdatedAt ? `<span class="hint">更新于 ${esc(String(one.tokenUpdatedAt).slice(0, 16).replace('T', ' '))}</span>` : ''}
  </div>
  <div class="gl-inst-field"><span class="k">拉代码</span>
    <span class="gl-inst-gitauth">${esc(glGitAuthText(one))}</span>
    ${glGitAuthHasSecret(one) ? `<span class="hint">${glGitAuthMode(one) === 'password' ? '密码已配置' : '已保存密码（当前模式未使用）'}${(one.gitAuth || {}).secretUpdatedAt ? '（更新于 ' + esc(String(one.gitAuth.secretUpdatedAt).slice(0, 16).replace('T', ' ')) + '）' : ''}</span>` : ''}
  </div>
  <div class="gl-inst-field"><span class="k">Secret</span>${secretCell}</div>
  <div class="gl-inst-field"><span class="k">组合</span>
    <select data-gl-inst-preset="${idq}" title="只列团队组合：GitLab 自动触发时没有「你」这个人，个人组合用不了"${dis}${roTitle}>${presetSel}</select>
  </div>
  <div class="gl-inst-field"><span class="k">Webhook</span>
    <code class="gl-inst-url">${esc(one.webhookUrl || '')}</code>
    <button class="mini" type="button" data-gl-inst-copy="${idq}" title="跳到下面的「Webhook 地址生成器」，并按这个实例生成（可再勾选跳过目录、自动审稿等参数）"${dis}${roTitle}>去生成 →</button>
  </div>
  ${glPresetEmptyHintHtml(readonly)}
  ${presetInvalidBanner(one, readonly)}
  ${expanded ? instanceExpandedHtml(one, readonly) : ''}
  <div class="gl-inst-acts">
    ${expanded && !readonly ? '' : `<button class="mini" type="button" data-gl-inst-test="${idq}"${dis}${roTitle}>测试连接</button>
    <button class="mini" type="button" data-gl-inst-testgit="${idq}" title="拿一个项目的源码地址，用该实例的凭据跑一次 git ls-remote（只读，不改任何东西）"${dis}${roTitle}>测试拉代码</button>`}
    <button class="mini" type="button" data-gl-inst-copy="${idq}" title="跳到下面的「Webhook 地址生成器」，并按这个实例生成"${dis}${roTitle}>生成 Webhook 地址 ↓</button>
    <button class="mini" type="button" data-gl-inst-expand="${idq}"${dis}${roTitle}>${expanded ? '收起' : '展开编辑'}</button>
    <button class="mini danger" type="button" data-gl-inst-delete="${idq}"${dis}${roTitle}>删除</button>
  </div>
</div>`;
  }

  // 展开态（编辑表单）。令牌框 value 恒为空 —— 「留空表示不修改」不是提示语，是硬口径。
  function instanceExpandedHtml(one, readonly) {
    const dis = readonly ? ' disabled' : '';
    const roTitle = readonly ? ` title="${esc(GL_INST_RO_TITLE)}"` : '';
    const idq = esc(one.id);
    return `<div class="gl-inst-edit">
  <div class="gl-inst-edit-grid">
    <label>名称</label>
    <input type="text" data-gl-f="name" value="${esc(one.name || '')}" maxlength="40"${dis}${roTitle}>
    <label>GitLab 地址</label>
    <input type="text" data-gl-f="baseUrl" value="${esc(one.baseUrl || '')}" placeholder="http://gitlab.example.com:8929"${dis}${roTitle}>
    <label>访问令牌</label>
    <input type="text" data-gl-f="token" value="" placeholder="留空表示不修改" autocomplete="off"${dis}${roTitle}>
    <label>拉代码凭据</label>
    <select data-gl-f="gitAuthMode" title="后台拉代码时用什么身份"${dis}${roTitle}>${glGitAuthModeOptions(one)}</select>
    <label>GitLab 账号</label>
    <input type="text" data-gl-f="gitAuthUsername" value="${esc((one.gitAuth || {}).username || '')}" placeholder="例如 root（选「账号密码」时必填）" autocomplete="off"${dis}${roTitle}>
    <label>GitLab 密码</label>
    <input type="password" data-gl-f="gitAuthSecret" value="" placeholder="${(one.gitAuth || {}).secretUnreadable ? '原密码无法解密（主密钥已更换），请重填' : '留空表示不修改'}" autocomplete="new-password"${dis}${roTitle}>
    <label>回链基址</label>
    <input type="text" data-gl-f="publicBaseUrl" value="${esc(one.publicBaseUrl || '')}" placeholder="留空则用请求地址（同事浏览器能打开的地址）"${dis}${roTitle}>
  </div>
  <div class="gl-inst-field"><span class="k">自动评审</span>
    <label class="gl-inst-switch"><input type="checkbox" data-gl-f="autoVerify" aria-describedby="gl-verify-hint-${idq}"${one.autoReview?.autoVerify !== false ? ' checked' : ''}${dis}${roTitle}> 复核证据不足（自动补证）</label>
  </div>
  <div class="hint" id="gl-verify-hint-${idq}">开启后，Webhook 自动检查完成时，复核方会到仓库复核全部模型发现，以及证据不足的发现；Agent 自己发现且证据充分的不重复复核。没有可用复核方时会跳过补证，并在任务进度中写明原因。</div>
  <div class="hint">令牌只写不读：界面只显示掩码，留空保存不会改动已有令牌。</div>
  <div class="hint">拉代码凭据默认复用访问令牌。实例要求使用账号密码拉取仓库时，选择「账号密码」。
    密码只写不读（保存后只显示「已配置」），留空保存不会改动已有密码。</div>
  <div class="gl-inst-edit-acts">
    <button class="mini primary" type="button" data-gl-inst-savetest="${idq}"${dis}${roTitle}>保存并测试</button>
    <button class="mini" type="button" data-gl-inst-save="${idq}"${dis}${roTitle}>保存</button>
    ${glGitAuthHasSecret(one) ? `<button class="mini danger" type="button" data-gl-inst-clearcred="${idq}" title="删除已保存的拉代码密码（不可恢复）"${dis}${roTitle}>清除拉代码密码</button>` : ''}
    <button class="mini" type="button" data-gl-inst-cancel="${idq}"${dis}${roTitle}>取消</button>
    <span class="msg" data-gl-inst-msg="${idq}"></span>
  </div>
</div>`;
  }

  // ---------- 渲染 ----------
  function renderInstancePanel() {
    const panel = $('glInstPanel');
    if (!panel) return;
    const list = state.glInstances || [];
    const readonly = !glCanWrite();
    const err = $('glInstErr');
    if (err) {
      err.classList.toggle('hidden', !state.glInstancesError);
      err.innerHTML = state.glInstancesError ? '读取 GitLab 实例失败：' + esc(state.glInstancesError) + ' <button type="button" class="mini">重试读取</button>' : '';
      const retry = err.querySelector('button');
      if (retry) retry.onclick = retryGitlabInstances;
    }
    if ($('glInstCount')) {
      const en = list.filter(x => x.enabled).length;
      $('glInstCount').textContent = list.length ? `${list.length} 个（启用 ${en} 个）` : '';
    }
    if ($('glInstRoNote')) $('glInstRoNote').classList.toggle('hidden', !readonly);
    const addBtn = $('btnGlInstAdd');
    if (addBtn) {
      addBtn.disabled = readonly;
      addBtn.title = readonly ? GL_INST_RO_TITLE : '新增一套 GitLab 接入（地址 + 访问令牌）';
    }
    // 多实例提示：老地址（不带 gl）会被拒 —— 让用户知道「为什么以前那条地址不灵了」
    const legacy = $('glInstLegacyNote');
    if (legacy) {
      const show = list.length > 1 && state.glLegacyAllowed === false;
      legacy.classList.toggle('hidden', !show);
      legacy.textContent = show
        ? `已接入 ${list.length} 个 GitLab：Webhook 地址必须带实例标识（?gl=…），老的不带标识的地址会被拒绝。`
        : '';
    }
    const box = $('glInstList');
    if (box) {
      const editing = state.glInstanceEditing;
      const selector = editing && `[data-gl-inst-card="${editing}"] .gl-inst-edit`;
      const form = !readonly && selector && box.querySelector(selector);
      const draft = editing === '__draft__' ? [{ id: editing, _draft: true }] : [];
      box.innerHTML = draft.concat(list).map(one => instanceCardHtml(one, {
        // 只读（viewer）时**默认展开**：按钮虽然禁用，字段值仍要能看（否则他连地址都核对不了）
        readonly, expanded: readonly || state.glInstanceEditing === one.id
      })).join('');
      if (form) box.querySelector(selector)?.replaceWith(form);
    }
    // 空态三件套：标题 + 主按钮 + 「没有 GitLab 也能用个人模式评审」
    const empty = $('glInstEmpty');
    if (empty) {
      const show = !list.length && !state.glInstancesError && state.glInstanceEditing !== '__draft__';
      empty.classList.toggle('hidden', !show);
      if (show) {
        empty.innerHTML = `<div class="gl-inst-empty-t">还没有接入 GitLab</div>
          <div class="hint">接入后，GitLab 上的 Merge Request 会自动评审，结论回写到 MR 讨论区与描述顶部。</div>
          <div class="gl-inst-empty-acts">
            <button class="mini primary" type="button" data-gl-inst-add="1"${readonly ? ` disabled title="${esc(GL_INST_RO_TITLE)}"` : ''}>新增 GitLab</button>
            <span class="hint">没有 GitLab 也能用个人模式评审：直接用本地目录 / Git 地址建立比对。</span>
          </div>`;
      }
    }
    bindInstancePanel();
    tickSecretCountdown();
  }

  // secret 显示的倒计时标签（每秒只改文字，不重渲染整块，避免输入框被打断）
  let glSecretTimer = null;
  function tickSecretCountdown() {
    if (glSecretTimer) { clearInterval(glSecretTimer); glSecretTimer = null; }
    if (!state.glSecret) return;
    glSecretTimer = setInterval(() => {
      const s = state.glSecret;
      if (!s) { clearInterval(glSecretTimer); glSecretTimer = null; return; }
      const left = Math.round((s.until - Date.now()) / 1000);
      if (left <= 0) { clearSecret(); return; }
      const el = document.querySelector(`[data-gl-secret-left="${s.id}"]`);
      if (el) el.textContent = left + ' 秒后自动隐藏';
    }, 1000);
  }
  function clearSecret() {
    if (glSecretTimer) { clearInterval(glSecretTimer); glSecretTimer = null; }
    if (!state.glSecret) return;
    state.glSecret = null;
    renderInstancePanel();     // 立刻回到掩码（不留任何明文残影）
  }

  // ---------- 事件委托 ----------
  function bindInstancePanel() {
    const box = $('glInstList');
    const empty = $('glInstEmpty');
    if (empty && empty.dataset.bound !== '1') {
      empty.dataset.bound = '1';
      empty.addEventListener('click', (ev) => {
        const t = ev.target.closest('[data-gl-inst-add]');
        if (t) startAddInstance();
      });
    }
    if (!box || box.dataset.bound === '1') return;
    box.dataset.bound = '1';

    box.addEventListener('click', async (ev) => {
      const t = ev.target.closest('button, [data-gl-inst-gopreset]');
      if (!t) return;
      const d = t.dataset || {};
      if (d.glInstGopreset) {
        openPresetManager(d.glInstGopreset === 'new' ? { create: true, team: true } : { view: 'edit', focusId: d.glInstGopreset });
        return;
      }
      if (d.glInstReplace) { t.closest('[data-gl-inst-card]').querySelector('[data-gl-inst-preset]').focus(); return; }
      if (d.glInstSavetest) return saveInstance(d.glInstSavetest, true);
      if (d.glInstExpand) {
        const id = d.glInstExpand;
        state.glInstanceEditing = (state.glInstanceEditing === id) ? '' : id;
        renderInstancePanel();
        return;
      }
      if (d.glInstSave) return saveInstance(d.glInstSave);
      if (d.glInstCancel) { state.glInstanceEditing = ''; renderInstancePanel(); return; }
      if (d.glInstDelete) return deleteInstance(d.glInstDelete);
      if (d.glInstTest) return testInstance(d.glInstTest);
      if (d.glInstTestgit) return testInstanceGit(d.glInstTestgit);
      if (d.glInstClearcred) return clearInstanceCredential(d.glInstClearcred);
      if (d.glInstRegen) return confirmRegenerate(d.glInstRegen);
      if (d.glInstReveal) return revealSecretOnce(d.glInstReveal);
      if (d.glInstHidesecret) { clearSecret(); return; }
      if (d.glInstCopy) return copyInstanceWebhook(d.glInstCopy);
      if (d.glInstAdd) return startAddInstance();
    });

    box.addEventListener('change', async (ev) => {
      const el = ev.target;
      if (!el || !el.dataset) return;
      if (el.dataset.glInstEnabled) return toggleInstanceEnabled(el.dataset.glInstEnabled, el.checked);
      if (el.dataset.glInstPreset) return changeInstancePreset(el.dataset.glInstPreset, el.value);
    });
  }

  // ---------- 写操作 ----------
  async function startAddInstance() {
    if (!glCanWrite()) { toast(GL_INST_RO_TITLE); return; }
    state.glInstanceEditing = '__draft__';
    renderInstancePanel();
    document.querySelector('[data-gl-inst-card="__draft__"] [data-gl-f="name"]')?.focus();
  }

  async function saveInstance(id, testAfterSave) {
    const card = document.querySelector(`[data-gl-inst-card="${id}"]`);
    if (!card || card.dataset.saving) return;
    const val = (f) => {
      const el = card.querySelector(`[data-gl-f="${f}"]`);
      return el ? String(el.value || '').trim() : '';
    };
    const msg = card.querySelector('[data-gl-inst-msg]');
    const body = { name: val('name'), baseUrl: val('baseUrl') };
    // ★ 令牌：留空 = 不放进 body（服务端也按「空串 = 不修改」处理）。
    //   写错这一行，用户改个名字就会把令牌清空 —— 这是 PRD 6.1 的硬要求。
    const tk = val('token');
    if (tk) body.token = tk;
    // ★ 拉代码凭据（v2.34）：密码**留空 = 不放进 body**（服务端也按「空串 = 不修改」处理）。
    //   与令牌同一口径 —— 写错这一行，用户改个模式就会把密码清空。
    //   trim 只用于账号；密码必须原样提交（首尾空格也是密码的一部分）。
    const modeEl = card.querySelector('[data-gl-f="gitAuthMode"]');
    if (modeEl) {
      const ga = { mode: String(modeEl.value || 'apiToken') };
      const gu = val('gitAuthUsername');
      if (gu) ga.username = gu;
      const secretEl = card.querySelector('[data-gl-f="gitAuthSecret"]');
      const gs = secretEl ? String(secretEl.value || '') : '';
      if (gs) ga.secret = gs;
      body.gitAuth = ga;
    }
    // 回链基址：空串 = 清空（与令牌相反，这是刻意的两套语义）
    body.publicBaseUrl = (() => {
      const el = card.querySelector('[data-gl-f="publicBaseUrl"]');
      return el ? String(el.value || '').trim() : '';
    })();
    const draft = String(id) === '__draft__';
    if (!draft) {
      body.id = id;
      const old = glInstanceById(id);
      if (old && body.baseUrl.replace(/\/+$/, '') !== old.baseUrl.replace(/\/+$/, '')) {
        const answer = prompt('GitLab 地址变化：\n原地址：' + old.baseUrl + '\n新地址：' + body.baseUrl
          + '\n\n请输入：迁址（同一服务，保留历史身份并轮换 secret）或 新服务（创建新身份）', '');
        if (answer === '迁址') body.addressChange = { kind: 'same-service', previousBaseUrl: old.baseUrl };
        else if (answer === '新服务') delete body.id;
        else return;
      }
    }
    const autoVerify = card.querySelector('[data-gl-f="autoVerify"]');
    if (autoVerify && (!body.id || autoVerify.checked !== autoVerify.defaultChecked)) {
      body.autoReview = { autoVerify: autoVerify.checked };
    }
    card.dataset.saving = '1';
    card.querySelectorAll('[data-gl-f].bad').forEach(el => el.classList.remove('bad'));
    if (msg) msg.textContent = '保存中…';
    try {
      const r = await api('/api/gitlab/instances/save', body);
      const inst = (r && r.instance) || null;
      state.glInstanceEditing = '';
      if (inst?.id) state.glInstances = (state.glInstances || []).filter(x => x.id !== inst.id).concat(inst);
      await loadInstances(true);
      renderInstancePanel();
      toast('已保存');
      const warns = (r && r.warnings) || [];
      if (warns.length) {
        const el = document.querySelector('#gitlabMsg');
        if (el) el.textContent = warns.join('；');
      }
      if (testAfterSave && inst?.id) await testInstance(inst.id);
    } catch (e) {
      // 按 code 定位到字段（前端不预先弹错，直接显示接口文案 + 高亮对应输入框）
      if (msg) msg.textContent = '';
      const code = (e && (e.code || (e.data && e.data.code))) || '';
      // v2.34：错误码 → 该高亮哪个输入框（新增了三个凭据相关的码）。
      // 用查找表而不是嵌套三元：以后加字段只加一行，也不会数错括号。
      const CODE_FIELD = {
        INSTANCE_BASEURL_INVALID: 'baseUrl',
        INSTANCE_TOKEN_REQUIRED: 'token',
        INSTANCE_CREDENTIAL_REBIND_REQUIRED: 'token',
        INSTANCE_NAME_REQUIRED: 'name',
        INSTANCE_GIT_USERNAME_REQUIRED: 'gitAuthUsername',
        INSTANCE_GIT_SECRET_REQUIRED: 'gitAuthSecret',
        INSTANCE_GIT_SECRET_MODE: 'gitAuthSecret',
        INSTANCE_BAD_GIT_AUTH_MODE: 'gitAuthMode',
        INSTANCE_PRESET_NOT_TEAM: 'preset',
        INSTANCE_PRESET_NOT_FOUND: 'preset'
      };
      const target = e.data?.field === 'publicBaseUrl' ? 'publicBaseUrl' : CODE_FIELD[code] || '';
      if (msg) msg.textContent = (e && e.message) || '保存失败';
      if (target === 'preset') {
        const sel = card.querySelector('[data-gl-inst-preset]');
        if (sel) { sel.classList.add('bad'); sel.focus(); }
      } else if (target) {
        const el = card.querySelector(`[data-gl-f="${target}"]`);
        if (el) { el.classList.add('bad'); el.focus(); }
      }
      // v2.23：草稿保存失败**绝不能销毁草稿**。以前这里会立刻 loadInstances + 重渲染，
      // 结果用户填了一半的名称/地址/令牌全丢，刚写入的错误提示也随卡片一起消失 ——
      // 用户只看到卡片凭空没了，完全不知道自己填错了什么（实测：空填保存后页面无任何提示）。
      // 失败时保留草稿、保留已填内容、保留错误文案；下次点保存能直接改完再试。
      // 令牌框仍留空即可（服务端按「空 = 不修改」处理，草稿本来也没提交成功）。
      if (msg) msg.classList.add('bad');
      toast('保存失败：' + ((e && e.message) || '请检查填写内容'));
    } finally { delete card.dataset.saving; }
  }

  async function toggleInstanceEnabled(id, on) {
    try {
      await api('/api/gitlab/instances/save', { id, enabled: !!on });
      await loadInstances(true);
      renderInstancePanel();
      toast(on ? '已开启自动评审' : '已关闭自动评审（这个 GitLab 的 MR 事件会被安静忽略）');
    } catch (e) {
      toast('保存失败：' + (e.message || ''));
      await loadInstances(true);
      renderInstancePanel();
    }
  }

  // 换组合：面板与 MR 页走**同一份数据**（实例级默认），所以必须二次确认并说明影响范围。
  async function changeInstancePreset(id, presetId) {
    const one = glInstanceById(id);
    const nextName = (glTeamPresets().find(p => p.id === presetId) || {}).name || '（不指定）';
    if (!confirm(`这会改变这个 GitLab 上所有 MR 的自动评审组合。\n\n改用「${nextName}」？`)) {
      renderInstancePanel();       // 取消 → 下拉回到原值
      return;
    }
    try {
      await api('/api/gitlab/instances/save', { id, autoReview: { preset: String(presetId || '') } });
      await loadInstances(true);
      renderInstancePanel();
      renderMrInstanceChip();
      toast('已切换组合：' + nextName);
    } catch (e) {
      // 后端拒绝时**直接显示接口文案**（例如「只能用团队组合…」），前端不自己编
      toast(e.message || '切换组合失败');
      await loadInstances(true);
      renderInstancePanel();
    }
  }

  async function testInstance(id) {
    const card = document.querySelector(`[data-gl-inst-card="${id}"]`);
    const stateEl = card ? card.querySelector('.gl-inst-state') : null;
    if (stateEl) stateEl.textContent = '测试中…';
    try {
      const r = await api('/api/gitlab/instances/test', { id });
      const idt = (r && r.identity) || {};
      await loadInstances(true);
      renderInstancePanel();
      if (r.message) toast(r.message);
      else if (idt.username) toast(`连得上：认到 ${idt.username}${idt.version ? ' · GitLab ' + idt.version : ''}`);
      else toast('连得上');
    } catch (e) {
      await loadInstances(true);
      renderInstancePanel();
      toast(e.message || '测试失败');
    }
  }

  // v2.34：测试「拉代码」（与自动评审复用同一套凭据与目标校验）。
  // 为什么不让用户填地址：那会把这个按钮变成「带凭据的任意 URL 请求器」。
  // 这里只让他填**项目 ID**，地址由服务端按实例解析出来。
  async function testInstanceGit(id) {
    if (!glCanWrite()) { toast(GL_INST_RO_TITLE); return; }
    const raw = window.prompt('要测试哪个项目？请输入 GitLab 项目 ID（项目首页或设置页里的数字 ID）。');
    const pid = String(raw == null ? '' : raw).trim();
    if (!pid) return;
    try {
      const r = await api('/api/gitlab/instances/test-git', { instanceId: id, projectId: pid });
      toast(String((r && r.message) || '拉代码正常'));
    } catch (e) {
      const g = (e && e.data && e.data.git) || {};
      const apiSide = (e && e.data && e.data.api) || {};
      // 分别说清「API 通不通」与「git 能不能拉」：用户报障的实例常常是前者通、后者不通
      const head = apiSide.ok === false ? 'API 侧就没通：' : '拉代码失败：';
      toast(head + String(apiSide.ok === false ? (apiSide.message || e.message) : (g.message || e.message)));
    }
  }

  // v2.34：清除拉代码密码（显式操作，不可恢复）
  async function clearInstanceCredential(id) {
    if (!glCanWrite()) { toast(GL_INST_RO_TITLE); return; }
    const ok = confirm(
      '清除这个实例的拉代码密码？\n\n' +
      '① 已保存的密码立即删除，不可恢复；\n' +
      '② 凭据方式同时改为「不使用凭据」—— 不会自动改用 API 令牌（那是另一种、更高权限的凭据）；\n' +
      '③ 之后若后台拉代码需要密码，会失败并提示你补凭据。'
    );
    if (!ok) return;
    try {
      await api('/api/gitlab/instances/save', { id, clearGitCredential: true });
      await loadInstances(true);
      renderInstancePanel();
      toast('已清除拉代码密码');
    } catch (e) { toast('清除失败：' + String((e && e.message) || '')); }
  }

  // 重新生成 secret：三段确认（旧 Secret Token 立即失效 / 更新所有项目的 Secret Token / 核对投递）
  async function confirmRegenerate(id) {
    const ok = confirm('重新生成这个实例的 webhook secret？旧 Secret Token 立即失效。请更新该实例所有项目 Webhook 的 Secret Token，更新前的投递会返回 401。仅带 gl 的 URL 保持有效；使用旧 URL token 的项目请移除 token 并改用请求头。');
    if (!ok) return;
    try {
      await api('/api/gitlab/instances/regenerate-secret', { id });
      if (state.glSecret?.id === id) clearSecret();
      await loadInstances(true);
      renderInstancePanel();
      toast('已轮换。请显示本实例的新 secret，更新该实例所有项目的 Secret Token，并查看一次测试投递。');
    } catch (e) { toast('重新生成失败：' + (e.message || '')); }
  }

  // 「显示」secret：唯一允许把明文放进 DOM 的入口，30 秒后自动复原，可随时立即隐藏
  async function revealSecretOnce(id) {
    try {
      const r = await api('/api/gitlab/instances/reveal-secret', { id });
      const sec = String((r && r.secret) || '');
      const ttl = Number((r && r.expiresIn) || 30) * 1000;
      state.glSecret = { id, value: sec, until: Date.now() + ttl };
      renderInstancePanel();
      clearTimeout(revealSecretOnce._t);
      revealSecretOnce._t = setTimeout(() => clearSecret(), ttl);
    } catch (e) { toast('显示失败：' + (e.message || '')); }
  }

  // v2.23：实例卡片上的按钮不再自己拼地址，而是**跳到唯一的地址出口**（下方生成器），
  // 并把它切到该实例。理由：以前两处各生成一份，卡片上那份只有 `?gl=`，
  // 不带跳过目录/自动审稿等参数，用户复制走之后会以为「参数全都配了」。
  async function copyInstanceWebhook(id) {
    const one = glInstanceById(id);
    if (!one) { toast('找不到这个实例'); return; }
    selectGitlabInstance(id);
    searchProjects($('glSearch').value.trim());
    // 生成器所在的回链区默认是折叠的 —— 先展开，再滚过去
    const det = $('glBacklink');
    if (det && det.tagName === 'DETAILS') det.open = true;
    await renderBacklinkPanel();
    const box = $('whBox');
    if (box && box.scrollIntoView) box.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (!state.glInstances || state.glInstances.length < 2) {
      // 只有一个实例时没有下拉，直接把完整地址复制给他（也就是他唯一能用那条）
      const url = $('whUrl') ? String($('whUrl').textContent || '').trim() : '';
      if (url) { try { await navigator.clipboard.writeText(url); toast('已复制该实例的 Webhook 地址'); } catch (e) { toast('复制失败，请手动选中复制'); } }
      return;
    }
    toast('已切到「' + (one.name || '该实例') + '」，可在下方勾选参数后复制');
  }

  // 删除：三段确认（自动评审停止 / 地址立即失效 / 历史与评论保留可查看）
  async function deleteInstance(id) {
    const one = glInstanceById(id) || {};
    const ok = confirm(
      `删除实例「${one.name || ''}」？\n\n` +
      '① 这个 GitLab 上的自动评审会停止；\n' +
      '② 该实例的 Webhook 地址立即失效；\n' +
      '③ 历史评审记录与 MR 上已有的评论会保留、可继续查看，但不再更新。'
    );
    if (!ok) return;
    try {
      await api('/api/gitlab/instances/delete', { id });
      state.glInstanceEditing = '';
      if (state.glSecret && state.glSecret.id === id) state.glSecret = null;
      await loadInstances(true);
      renderInstancePanel();
      renderMrInstanceChip();
      toast('已删除（历史评审仍可查看）');
    } catch (e) { toast('删除失败：' + (e.message || '')); }
  }

  // ---------- MR 工具条：这个 MR 来自哪套 GitLab + 用的是哪个组合（P1-2）----------
  // 未归属旧产物：即使只有一个实例，也必须由有写权限的人预览并确认。
  function syncMrInstancePick(mr) {
    const btn = $('mrInstancePick');
    if (!btn) return;
    const empty = !!mr && !String(mr.instanceId || '').trim();
    const enabledN = (state.glInstances || []).filter(x => x.enabled).length;
    btn.classList.toggle('hidden', !(empty && enabledN >= 1 && roleAllows('POST /api/gitlab/import')));
  }

  function renderMrInstanceChip() {
    const chip = $('mrInstanceChip');
    if (!chip) return;
    const mr = state.mr || null;
    if (!mr) { chip.classList.add('hidden'); chip.textContent = ''; syncMrInstancePick(null); return; }
    const instId = String(mr.instanceId || '');
    const snapshot = ' · 本轮快照：' + (mr.roundPresets?.join(' / ') || '未记录');
    if (mr.readOnly) {
      chip.textContent = '实例：' + (mr.instanceName || (instId ? (mr.instanceMissing ? '已删除' : instId) : '旧产物（未记录）'));
      if (instId && mr.instanceMissing && mr.instanceName) chip.textContent += '（已删除）';
      chip.textContent += snapshot + ' · 当前默认：' + (mr.instanceLookupError ? '读取失败（点击重试）' : mr.currentDefault || '未读取');
      chip.title = '正在阅读已保存的 MR 产物';
      delete chip.dataset.instId;
      chip.classList.remove('hidden');
      syncMrInstancePick(null);
      return;
    }
    // 深链直接进评审时面板还没打开过 → 先给一句占位，再拉一次实例表把名称/组合补上
    if (instId && !mr.instanceMissing && !state.glInstancesLoaded) {
      chip.textContent = '实例：读取中…';
      chip.classList.remove('hidden');
      syncMrInstancePick(mr);
      loadInstances().then(() => renderMrInstanceChip()).catch(() => { /* silent-ok: 读不到就停在「读取中…」，不阻断评审浏览 */ });
      return;
    }
    // v2.34.2：旧产物（没有实例段）也必须知道「现在启用了几套」，否则无法判断该不该给「选择实例」
    // 这个唯一出口。这里补一次实例表；`glInstancesLoaded` 置位后走正常分支，不会来回打转
    // （loadInstances 失败时同样会置位并留下 glInstancesError）。
    if (!instId && !state.glInstancesLoaded) {
      chip.textContent = '实例：旧产物（未记录）';
      chip.title = '这份评审创建于旧版本，未记录所属 GitLab 实例';
      chip.classList.remove('hidden');
      syncMrInstancePick(mr);
      loadInstances().then(() => renderMrInstanceChip()).catch(() => { /* silent-ok: 读不到实例表就退回「没有实例」的判断，不阻断评审浏览 */ });
      return;
    }
    const one = instId ? glInstanceById(instId) : null;
    const instName = instId ? ((one && one.name) || mr.instanceName || '未知实例') : '';
    let presetName = '';
    if (one) {
      const pid = String((one.autoReview || {}).preset || '');
      if (pid) presetName = ((one.presetStatus || {}).name) || pid;
      else presetName = '按模式跑（未指定组合）';
    }
    if (!instId) {
      // 旧产物（升级前建的、且当时有多实例）—— 如实说，不猜；旁边给「选择实例」
      chip.textContent = '实例：旧产物（未记录）';
      chip.title = '这份评审创建于旧版本，未记录所属 GitLab 实例';
      // 上一次渲染可能留过 instId：不清掉的话，点徽章会打开「另一个实例」的配置
      delete chip.dataset.instId;
    } else if (state.glInstancesError) {
      delete chip.dataset.instId;
      chip.textContent = `实例：${instName} · 当前默认：读取失败（点击重试）`;
      chip.title = state.glInstancesError;
    } else if (mr.instanceMissing || !one) {
      delete chip.dataset.instId;
      chip.textContent = `实例：${instName}（已删除）`;
      chip.title = '这个 GitLab 实例已被删除：评审仍可查看，但不会再用它回写评论';
    } else {
      chip.textContent = `实例：${gitlabRowLabel(instId)} · 当前默认：${presetName}`;
      chip.title = '点击打开这个实例的配置（地址、令牌、组合、自动评审开关）';
      chip.dataset.instId = instId;
    }
    chip.textContent += snapshot;
    chip.classList.remove('hidden');
    syncMrInstancePick(mr);
  }

  // 先展示归属证据，再确认；没有 URL 证据就保持未归属。
  async function pickMrInstance() {
    const mr = state.mr || null;
    if (!mr) { toast('当前没有打开的 MR 评审'); return; }
    if (!roleAllows('POST /api/gitlab/import')) { toast('只读身份不能认领实例'); return; }
    const key = state.key;
    if (!state.glInstancesLoaded) await loadInstances();
    if (state.key !== key) return;
    const list = (state.glInstances || []).filter(x => x.enabled);
    if (!list.length) {
      toast((state.glInstancesError ? ('读不到实例表：' + state.glInstancesError) : '还没有启用任何 GitLab 实例')
        + '：请先到「GitLab 集成」面板新增或打开一个');
      return;
    }
    const cur = String(mr.instanceId || '');
    const lines = list.map((x, i) => `${i + 1}. ${x.name || x.id}（${x.baseUrl || ''}）${x.id === cur ? '  ← 当前' : ''}`).join('\n');
    const ans = prompt('请选择候选实例；无法辨认请取消，产物将保持未归属。\n原 MR URL：'
      + (mr.webUrl || '未记录') + '\n\n' + lines + '\n\n请输入序号：', '');
    if (ans === null || !String(ans).trim()) return;
    const idx = Number(String(ans).trim()) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) { toast('请选择有效序号'); return; }
    const target = list[idx];
    const payload = { key, instanceId: target.id };
    try {
      const r = await api('/api/gitlab/instances/adopt', { ...payload, preview: true });
      const p = r.preview;
      const message = '实例：' + (target.name || target.id) + ' · ' + target.baseUrl
        + '\n原 MR URL：' + (p.originalUrl || '未记录') + '\n候选 URL：' + (p.candidateUrl || '未记录')
        + (r.warnings?.length ? '\n' + r.warnings.join('\n') : '');
      if (!p.canAdopt) { alert(message + '\n\n无法证明归属，保持未归属。请在明确的实例下重新导入。'); return; }
      if (state.key !== key || !confirm(message + '\n\n确认属于同一 MR 并认领？')) return;
      await api('/api/gitlab/instances/adopt', { ...payload, confirmation: p.confirmation });
      if (state.key === key) await loadMr(key);
      toast('已确认实例归属');
    } catch (e) { toast('认领失败：' + ((e && e.message) || e)); }
  }

  (function bindMrInstanceChip() {
    const chip = $('mrInstanceChip');
    if (!chip) return;
    chip.addEventListener('click', () => {
      if (state.mr?.readOnly && state.mr.instanceLookupError) {
        loadMr(state.key).catch(e => toast(e.message)); return;
      }
      if (state.glInstancesError && !state.mr?.readOnly) { retryGitlabInstances(); return; }
      const id = chip.dataset.instId || '';
      if (!id) { toast('这份评审没有记录所属实例（旧产物或实例已删除）'); return; }
      openGitlab(id);
    });
  })();

  (function bindMrInstancePick() {
    const btn = $('mrInstancePick');
    if (!btn) return;
    // 包一层：不要把 PointerEvent 当参数传给 pickMrInstance
    btn.addEventListener('click', () => { pickMrInstance(); });
  })();

  $('btnGlInstAdd').addEventListener('click', () => startAddInstance());

  // 注意：不能直接写 addEventListener('click', openGitlab) —— 那样 openGitlab(event) 的第一个参数
  // 会是 PointerEvent，被当成 focusInstanceId 拼进 ?instanceId=[object PointerEvent]（实测踩到：
  // 项目搜索与回链模板都变成 404）。必须包一层。
  $('btnGitlab').addEventListener('click', () => openGitlab());
  $('btnGitlabClose').addEventListener('click', () => closeModal($('gitlabMask')));
  async function openGitlab(focusInstanceId) {
    // v2.23：面板独立于「有没有配置」—— 没接入任何实例时也要能打开（空态里新增）
    $('gitlabStatus').textContent = '';
    selectGitlabInstance('');
    const epoch = glBrowseEpoch;
    $('gitlabMsg').textContent = '';
    openModal($('gitlabMask'));
    if (focusInstanceId) state.glInstanceEditing = String(focusInstanceId);
    // 先出面板（用户打开面板的第一诉求是「我接的是哪几套 GitLab」），再去搜项目
    await loadInstances(true);
    // 组合表要最新：下拉里「哪些是团队组合」直接决定用户能不能配组合
    try { await loadPresets(); } catch (e) { /* silent-ok: 组合读不到时下拉落空态，面板其余部分照常可用 */ }
    if (epoch !== glBrowseEpoch) return;
    selectGitlabInstance(String(focusInstanceId || '')
      || ((state.glInstances || []).find(x => x.enabled) || {}).id || '');
    renderInstancePanel();
    renderMrInstanceChip();
    if (focusInstanceId) {
      const card = document.querySelector(`#glInstList [data-gl-inst-card="${focusInstanceId}"]`);
      if (card && card.scrollIntoView) { try { card.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ } }
    }
    // 有启用实例才去搜项目：一个都没有时调 /api/gitlab/projects 只会拿到 NO_INSTANCE 的红字
    if ((state.glInstances || []).some(x => x.enabled)) await searchProjects('');
    renderBacklinkPanel();   // 回链说明（不依赖是否配置了 token，用户可能先想看怎么配）
  }
  // 行绑定实例与地址快照；序号同时隔离 A→B→A 和同实例重复搜索的迟到响应。
  function selectGitlabInstance(id) {
    const one = glInstanceById(id);
    state.glActiveInstanceId = one?.enabled ? id : '';
    state.glBrowseBaseUrl = one?.enabled ? one.baseUrl : '';
    glBrowseEpoch++; glProjectRequest++; glMrRequest++;
    if ($('glBacklinkBody')) $('glBacklinkBody').textContent = '实例已切换，请重新读取回链配置';
    $('glProjects').innerHTML = '';
    $('glMrs').innerHTML = '';
    $('glMrsWrap').classList.add('hidden');
  }
  function gitlabRowCurrent(id, baseUrl, epoch) {
    const one = glInstanceById(id);
    return epoch === glBrowseEpoch && state.glActiveInstanceId === id && one?.enabled && one.baseUrl === baseUrl;
  }
  function gitlabRowLabel(id) {
    const one = glInstanceById(id);
    if (!one) return id;
    const url = new URL(one.baseUrl);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return (one.name || id) + ' · ' + url.hostname + ':' + port;
  }
  async function searchProjects(text, manual = false) {
    const instId = state.glActiveInstanceId;
    const baseUrl = glInstanceById(instId)?.baseUrl;
    const epoch = glBrowseEpoch, request = ++glProjectRequest;
    glMrRequest++;
    const el = $('glProjects');
    $('glMrs').innerHTML = '';
    $('glMrsWrap').classList.add('hidden');
    if (!gitlabRowCurrent(instId, baseUrl, epoch)) {
      el.innerHTML = '';
      if (manual) toast('请先选择已启用的 GitLab 实例');
      return;
    }
    if (manual && !text) toast('未输入项目名，正在列出该实例的项目');
    el.innerHTML = '<div class="empty">读取中…</div>';
    const current = () => request === glProjectRequest && gitlabRowCurrent(instId, baseUrl, epoch);
    try {
      const r = await api('/api/gitlab/projects?search=' + encodeURIComponent(text) + '&instanceId=' + encodeURIComponent(instId));
      if (!current() || r.instanceId !== instId) return;
      el.innerHTML = (r.projects || []).slice(0, 20).map(p =>
        `<div class="gl-item" data-instance-id="${esc(instId)}"><b>${esc(p.name_with_namespace || p.name)}</b>` +
        `<span class="hint">${esc(gitlabRowLabel(instId))} · ${esc(p.web_url || '')}</span>` +
        `<button class="mini primary" data-gl-proj="${p.id}" data-instance-id="${esc(instId)}">查看 MR</button></div>`).join('') || '<div class="empty">没有找到项目</div>';
      el.querySelectorAll('button[data-gl-proj]').forEach(btn => {
        btn.addEventListener('click', () => { if (current()) return listMRs(btn.dataset.glProj, btn.dataset.instanceId, baseUrl, epoch); });
      });
    } catch (e) { if (current()) el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  }
  const submitProjectSearch = () => searchProjects($('glSearch').value.trim(), true);
  $('btnGlSearch').addEventListener('click', submitProjectSearch);
  $('glSearch').addEventListener('keydown', e => { if (e.key === 'Enter') submitProjectSearch(); });

  async function listMRs(projectId, instId, baseUrl, epoch) {
    if (!gitlabRowCurrent(instId, baseUrl, epoch)) return;
    const request = ++glMrRequest;
    const current = () => request === glMrRequest && gitlabRowCurrent(instId, baseUrl, epoch);
    const el = $('glMrs');
    el.innerHTML = '<div class="empty">读取中…</div>';
    $('glMrsWrap').classList.remove('hidden');
    try {
      const r = await api('/api/gitlab/mrs?projectId=' + encodeURIComponent(projectId) + '&instanceId=' + encodeURIComponent(instId));
      if (!current() || r.instanceId !== instId) return;
      $('glMrsTitle').textContent = gitlabRowLabel(instId) + ` · 打开的 Merge Request（${(r.mrs || []).length}）`;
      el.innerHTML = (r.mrs || []).map(m =>
        `<div class="gl-item" data-instance-id="${esc(instId)}"><div><b>!${m.iid} ${esc(m.title)}</b>` +
        `<span class="hint" title="对比基线 → 待评审分支">${esc(gitlabRowLabel(instId))} · ${esc(m.target_branch)} → ${esc(m.source_branch)}</span></div>` +
        `<button class="mini primary" data-gl-import="${projectId}" data-iid="${m.iid}" data-instance-id="${esc(instId)}">导入评审</button></div>`).join('') || '<div class="empty">该分支没有打开的 MR</div>';
      el.querySelectorAll('button[data-gl-import]').forEach(btn => {
        btn.addEventListener('click', async () => {
          if (!current()) return;
          const rowId = btn.dataset.instanceId;
          if (!confirm('导入实例：' + gitlabRowLabel(rowId) + '\n地址：' + baseUrl + '\nMR：' + projectId + '!' + btn.dataset.iid + '\n后续差异与回写使用此实例。')) return;
          btn.disabled = true;
          try {
            const imported = await api('/api/gitlab/import', { projectId: btn.dataset.glImport, iid: btn.dataset.iid,
              instanceId: rowId, instanceBaseUrl: baseUrl });
            if (!current()) return;
            closeModal($('gitlabMask'));
            await loadMr(imported.key, current, rowId);
          } catch (e) { if (current()) { $('gitlabMsg').textContent = e.message; btn.disabled = false; } }
        });
      });
    } catch (e) { if (current()) el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  }

  // 回写 MR 评论
  function publicationText(r) {
    if (r.unavailable) return '回写状态读取失败，请刷新后重试';
    if (r.skipped) return r.reason;
    const part = p => !p ? '未记录' : p.ok ? (p.reused ? '上次已成功' : '已同步') : '失败（' + (p.error || p.reason || '请重试') + '）';
    return '讨论区：' + part(r.comment) + ' · 描述：' + part(r.desc);
  }
  function renderPublication() {
    const r = state.mr?.publication;
    $('mrPublicationState').textContent = r ? publicationText(r) : '';
    $('btnGitlabRetry').classList.toggle('hidden', !(r?.publication === 'pending' && roleAllows('POST /api/gitlab/push')));
  }
  async function pushReview(retry) {
    if (!state.mr || !state.key) return;
    const pushKey = state.key, pushMr = { ...state.mr };
    const body = { key: pushKey, instanceId: pushMr.instanceId };
    const target = '回写实例：' + gitlabRowLabel(pushMr.instanceId) + '\nMR：' + (pushMr.webUrl || pushMr.iid);
    if (retry) {
      if (!pushMr.publication?.digest || !confirm(target + '\n只重试上次失败的回写？')) return;
      body.retryPublication = pushMr.publication.digest;
    } else {
      const scope = prompt(target + '\n回写范围：\n1 = 只回写已采纳的发现\n2 = 回写全部待处置（草稿）发现\n3 = 回写全部发现', '1');
      if (!scope) return;
      body.scope = scope === '2' ? 'open' : scope === '3' ? 'all' : 'adopted';
    }
    let result;
    try { result = await api('/api/gitlab/push', body); }
    catch (e) {
      if (!e.data?.publication) { toast(e.data?.reason || e.message); return; }
      result = e.data;
    }
    if (state.key === pushKey && state.mr?.instanceId === pushMr.instanceId && result.publication) {
      state.mr.publication = result;
      renderPublication();
    }
    toast(publicationText(result) + (Number.isInteger(result.commentCount) ? ' · 本次写入 ' + result.commentCount + ' 条评论' : ''));
  }
  $('btnGitlabPush').addEventListener('click', () => pushReview(false));
  $('btnGitlabRetry').addEventListener('click', () => pushReview(true));

  // =========================================================================
  // v2.18：评审组合 —— 三处入口与事件线
  // =========================================================================
  // E1 工具条徽章：正常态进管理页列表；异常态**直达修复 / 新建**（置灰按钮的原因就在这颗徽章上）
  function onPresetBadge() {
    const t = presetBadgeText();
    if (t.bad && t.fixId) { openPresetManager({ view: 'edit', focusId: t.fixId }); return; }   // 失效 → 直达修复
    if (t.bad) { openPresetManager({ view: 'list', create: (state.presets || []).length === 0 && toolCatalog().some(t => t.usable) }); }   // 未配置 → 直达新建
    else openPresetManager({ view: 'list' });
  }
  $('presetBadge').addEventListener('click', onPresetBadge);
  $('presetBadge').addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPresetBadge(); }
  });
  // E2 两个确认窗里的「管理」；E3 设置页「管理评审组合」
  $('btnGenPresetManage').addEventListener('click', () => openPresetManager({ view: 'list', origin: 'explain' }));
  $('btnFndPresetManage').addEventListener('click', () => openPresetManager({ view: 'list', origin: 'check' }));
  $('btnPresetManageFromSettings').addEventListener('click', () => openPresetManager({ view: 'list' }));
  // 确认窗 hint 里的「新建组合 / 修复组合」（动态生成，用委托）
  ['costMask', 'fndGoMask'].forEach(id => {
    const mask = $(id);
    if (!mask) return;
    mask.addEventListener('click', (e) => {
      const b = e.target.closest('[data-preset-open]');
      if (!b) return;
      if (b.dataset.presetEdit) openPresetManager({ view: 'edit', focusId: b.dataset.presetEdit, origin: b.dataset.presetOpen });
      else openPresetManager({ view: 'list', origin: b.dataset.presetOpen });
    });
  });

  // 下拉 change → 摘要 / 警示 / 估算 / 徽章一起更新
  // 估算**必须**重发（带 preset，不带 tools）：否则确认窗的价与实际执行不一致（v2.17 已踩过一次）
  function onPresetPickChange(kind) {
    const sel = $(kind === 'explain' ? 'genPresetSelect' : 'fndPresetSelect');
    if (!sel) return;
    setPresetId(kind, sel.value);
    state.presetNote = '';
    const why = presetBlockReason(kind);
    if (kind === 'explain') {
      renderPresetSummary('explain');
      renderPresetWarn();
      renderPresetHint('explain', why);
      if ($('chkGenRemember').checked && state.genPresetId) { presetMemWrite('explain', state.genPresetId); $('genDefaultChip').classList.remove('hidden'); }
      syncFcRow();
      syncScopeNote();
      syncCostGoState();     // B1：窗内切到失效组合时，这颗按钮必须立刻灰掉
      refreshCostEstimate();
    } else {
      renderPresetSummary('check');
      renderPresetHint('check', why);
      if ($('chkFndRemember').checked && state.fndPresetId) { presetMemWrite('check', state.fndPresetId); $('fndDefaultChip').classList.remove('hidden'); }
      syncFndGoEnabled();
      refreshFndEstimate();
    }
    syncActionAvailability();
    refreshFoldLabels();
  }
  $('genPresetSelect').addEventListener('change', () => onPresetPickChange('explain'));
  $('fndPresetSelect').addEventListener('change', () => onPresetPickChange('check'));

  // ---- 管理页：视图切换与表单 ----
  function closePresetManager() {
    // 「首次自动创建」说明只讲一次：用户看过管理页就把标记收掉（行内标签保留到下次刷新）
    state.presetSeedNote = '';
    state.presetForm = null;
    state.presetFormOrig = null;
    state.presetDiscardArmed = false;
    state.presetDelArmed = '';
    closeModal($('presetMask'));
  }
  // 「← 返回列表 / 取消」：dirty 时第一次点击只给行内提示，第二次才放弃（不弹第三层确认框）
  function backToPresetList() {
    if (isPresetFormDirty() && !state.presetDiscardArmed) {
      state.presetDiscardArmed = true;
      $('presetFormMsg').className = 'msg';
      $('presetFormMsg').textContent = '有未保存的修改：点「保存」，或再点一次「← 返回列表」放弃。';
      return false;
    }
    state.presetDiscardArmed = false;
    state.presetForm = null;
    state.presetFormOrig = null;
    renderPresetList();
    return true;
  }
  $('btnPresetNew').addEventListener('click', () => renderPresetForm(null));
  $('btnPresetClose').addEventListener('click', closePresetManager);
  $('btnPresetBack').addEventListener('click', backToPresetList);
  $('btnPresetCancel').addEventListener('click', backToPresetList);
  $('btnPresetSave').addEventListener('click', savePresetForm);
  // 编辑视图的「删除组合」：危险动作必须先确认（原生 confirm，不新增第三层弹窗）
  async function onPresetDeleteClick() {
    const f = state.presetForm;
    if (!f || !f.id) return;
    const p = presetById(f.id);
    if (!p) return;
    const msg = p.scope === 'team'
      ? `确认删除团队组合「${p.name}」？删除后全员受影响，且不能撤销。`
      : `确认删除组合「${p.name}」？删除后不能撤销。`;
    if (!window.confirm(msg)) return;
    await deletePreset(p.id);
    state.presetForm = null;
    state.presetFormOrig = null;
    renderPresetList();
  }

  // 列表行内动作（委托：列表重画不用重新绑定）
  $('presetList').addEventListener('click', async (e) => {
    const edit = e.target.closest('[data-preset-edit]');
    if (edit) {
      const p = presetById(edit.dataset.presetEdit);
      if (p) renderPresetForm(p);
      return;
    }
    if (e.target.closest('[data-preset-undel]')) { state.presetDelArmed = ''; renderPresetList(); return; }
    const del = e.target.closest('[data-preset-del]');
    if (!del) return;
    const id = del.dataset.presetDel;
    if (state.presetDelArmed === id) { await deletePreset(id); return; }
    // 第一次点击 = 进入二次态（3 秒无操作回退），不弹第三个弹窗
    state.presetDelArmed = id;
    renderPresetList();
    clearTimeout(state.presetDelTimer);
    state.presetDelTimer = setTimeout(() => {
      if (state.presetDelArmed) { state.presetDelArmed = ''; if ($('presetListView') && !$('presetListView').classList.contains('hidden')) renderPresetList(); }
    }, 3000);
  });

  // 勾选变更（委托到编辑视图容器）：取消 → 移除；重新勾 → 追加到队尾（这个副作用是真实的，必须可见）
  $('presetEditView').addEventListener('change', (e) => {
    const chk = e.target.closest('input[data-preset-pick]');
    if (chk) {
      const f = state.presetForm;
      if (!f) return;
      const id = chk.dataset.presetPick;
      const t = toolById(id);
      const kind = t ? t.kind : 'model';
      const total = f.models.length + f.agents.length;
      let list = (kind === 'agent' ? f.agents : f.models).slice();
      if (chk.checked) {
        if (total >= TOOL_PICK_MAX.check) {
          chk.checked = false;
          $('presetToolsMsg').textContent = `一个组合最多 ${TOOL_PICK_MAX.check} 个工具`;
          return;
        }
        if (!list.includes(id)) list = list.concat([id]);
      } else {
        list = list.filter(x => x !== id);
      }
      if (kind === 'agent') f.agents = list; else f.models = list;
      $('presetToolsMsg').textContent = '';
      renderPresetPicksOrdered();
      return;
    }
    if (e.target.id === 'presetScope') {
      if (!state.presetForm) return;
      state.presetForm.scope = $('presetScope').value;
      syncPresetFormBits();
      return;
    }
    if (e.target.id === 'chkViaAgent' && state.presetForm) { state.presetForm.viaAgent = $('chkViaAgent').checked; syncPresetFormBits(); return; }
    if (e.target.id === 'chkArbitrator' && state.presetForm) { state.presetForm.arbitrator = $('chkArbitrator').checked; syncPresetFormBits(); return; }
  });

  // 名称：输入即清错；失焦即校验（不只等保存）
  $('presetName').addEventListener('input', () => {
    if (state.presetForm) state.presetForm.name = $('presetName').value;   // dirty 判定要看到这一步
    $('presetName').classList.remove('bad');
    $('presetNameMsg').textContent = '';
  });
  $('presetName').addEventListener('blur', () => {
    const v = String($('presetName').value || '').trim();
    if (!v) return;   // 空着时不在失焦阶段打扰（点保存时才报）
    if (v.length > 40) {
      $('presetName').classList.add('bad');
      $('presetNameMsg').textContent = `组合名称最多 40 个字（当前 ${v.length} 个）`;
    }
  });

  // ---------- 版本可见性（v2.6.10） ----------
  // 目的：一眼看出「浏览器里跑的前端」和「服务端」是不是同一版。
  // 排查「页面缺功能/像是旧版」时，先看顶栏徽标，再看是不是需要强刷。
  function ownBuildVer() {
    const s = document.querySelector('script[src*="app.js"]');
    const m = s && /[?&]v=([0-9.]+)/.exec(s.getAttribute('src') || '');
    return m ? m[1] : '';
  }
  async function initVersionBadge() {
    const el = $('verBadge');
    const fe = ownBuildVer();
    let srv = null;
    try { srv = await api('/api/version'); } catch (e) { srv = null; } // 旧服务端没有该接口
    const srvVer = (srv && srv.version) || '';
    if (el) {
      el.textContent = 'v' + (srvVer || fe || '?');
      el.title = `前端资源 ${fe || '?'} / 服务端 ${srvVer || '未知'}${srv && srv.node ? '（Node ' + srv.node + '）' : ''}`;
      el.classList.toggle('warn', !!(fe && srvVer && fe !== srvVer));
    }
    if (srvVer) document.title = `智鉴 Argus v${srvVer} · AI 代码评审平台`;
    if (!srv && fe) {
      console.warn('[Argus] 服务端没有 /api/version：可能跑的是旧版本，或前后端不是同一份代码');
    } else if (srvVer && fe && fe !== srvVer) {
      toast(`前端资源 v${fe} 与服务端 v${srvVer} 不一致，请强制刷新（Ctrl/Cmd+Shift+R）`);
    }
  }

  // ==================================================================================
  // ---------- v2.14.0：代码走读旅程 ----------
  // 契约：docs/走读旅程-契约.md（§2 store 结构 / §6 HTTP 接口 / §7 前端交互契约）
  // 视觉与行为依据：walkthrough-demo.html（已与产品逐条确认，实现与原型保持同构）
  //
  // 三条铁律：
  //   1. 只往 #jrRail 里画东西，**绝不**往 #diffView 插任何元素（看板零新增）；
  //   2. 全量渲染：筛选只改视图不改数据、缩放只改密度不改数据，永不截断 / 分页；
  //   3. 未生成（journey === null）时绝不打 /api/journey/progress|order 写请求。
  //
  // 四个接口的调用点（便于后续排查）：
  //   GET  /api/journey            → jrLoad()
  //   POST /api/journey/generate   → jrGenerate()（含 needConfirm / needOverwriteConfirm 两段确认）
  //   POST /api/journey/order      → jrFlushOrder()（拖动排序后立即写）
  //   POST /api/journey/progress   → jrFlushProgress()（本地乐观更新，400ms 去抖，失败回滚）
  // ==================================================================================

  // 缩放四档：只改呈现密度，不改数据（100% → 80% → 55% → 概览点阵）
  const JR_TIERS = [
    { s: 1, name: '标准' },     // 完整卡
    { s: 0.8, name: '紧凑' },   // 隐藏位置行
    { s: 0.55, name: '精简' },  // 单行标题 + 序号
    { s: 0, name: '概览' }      // 点阵：每 hunk 一点
  ];
  // 节点类型六色（服务端按路径/内容确定性判定，见契约 §3）；stroke 同时用于概览点阵的描边
  const JR_KINDS = {
    biz: { label: '业务代码', cls: 'jr-k-biz', stroke: '#A5D8FF' },
    test: { label: '测试代码', cls: 'jr-k-test', stroke: '#96E6C6' },
    doc: { label: '文档', cls: 'jr-k-doc', stroke: '#DEE2E6' },
    comment: { label: '注释', cls: 'jr-k-comment', stroke: '#F0D98C' },
    config: { label: '配置', cls: 'jr-k-config', stroke: '#C3CCE6' },
    style: { label: '样式', cls: 'jr-k-style', stroke: '#D8CCF7' }
  };
  const JR_KIND_ORDER = ['all', 'biz', 'test', 'doc', 'comment', 'config', 'style'];
  // 知识点等级三色（概念 / 组件 / 协议）
  const JR_LV_CLS = { '概念': 'lv-c', '组件': 'lv-a', '协议': 'lv-p' };
  // 产出者来源文案（与 src/engine/journey.js 的 modes 表同义）：rule = 没有任何模型参与，来源必须如实说
  const JR_MODE_TEXT = { agent: '本地 agent 深读', model: '模型直连', rule: '本地规则（无模型）' };
  // v2.15.11：mode 与 degraded 是两件事，来源文案必须按 degraded 细分 ——
  // 「配了模型但模型调用失败」不是「无模型」，一律写「本地规则（无模型）」就是来源在说谎。
  // 规则：rule + no-llm = 真没模型；rule + 其它降级 = 有配置但没有任何模型产出（local rule fallback）；
  //      model/agent + degraded = 模型参与了但失败（顺序按代码）。
  const JR_MODE_TEXT_DEGRADED = {
    rule: '本地规则（降级）',
    model: '模型直连（降级，顺序按代码）',
    agent: '本地 agent 深读（降级，顺序按代码）'
  };
  // 降级文案（stats.degraded）：说清「为什么这次不是逻辑顺序 / 为什么没有模型」，并给出可行动的一步
  const JR_DEGRADED_TEXT = {
    'no-llm': '本次未配置模型（也没开本地 agent），已按代码顺序生成；配置模型后点「重新生成」即可补上逻辑顺序、知识点与逐节点说明。',
    'order-by-path': '逻辑顺序生成失败，本次按代码顺序排列（节点标题已回退为改动摘要）；稍后点「重新生成」可再试一次。',
    // v2.15.8：模型/agent 输出里没有一个能对上的改动 id → 顺序只能靠补齐，必须如实说
    'skeleton-invalid': '顺序生成失败（模型/本地 agent 的输出里没有一个能对上的改动 id），本次按代码顺序排列、节点标题取自改动摘要，没有知识点与模块划分；点「重新生成」可再试一次。',
    // v2.15.8：顺序拿到了，但每个节点的导语都没拿到 → 悬停自然没有内容，要说明原因
    'nodes-missing': '阅读顺序已生成，逐处导语全部缺失。点「仅生成缺失部分」可补写导语。',
    // v2.15.11：骨架分批时「部分批失败」—— 失败的批按代码顺序，成功的批仍是逻辑顺序，
    // 不能说成整份「按代码顺序」（会让人以为逻辑顺序完全没生效）
    'partial-order': '部分批次排列失败，这些改动按代码顺序（其余仍是逻辑顺序）；点「重新生成」只会重排失败的批次，不会整份重来。'
  };
  // v2.28：降级提示的**常驻短句**（一行内说完）。完整解释在 JR_DEGRADED_TEXT，收进折叠区。
  // 抽屉很窄（右侧面板），长句会被折成 4~5 行，把下面的折叠按钮挤成三行残字（截图实测）。
  const JR_DEGRADED_SHORT = {
    'no-llm': '未配置模型，已按代码顺序生成',
    'order-by-path': '逻辑顺序失败，已按代码顺序排列',
    'skeleton-invalid': '模型输出里没有可用的改动 id，已按代码顺序排列',
    'nodes-missing': '阅读顺序已生成，逐处导语全部缺失',
    'partial-order': '部分批次失败，这些改动按代码顺序'
  };

  // 仅本地自测：?journeyFixture=1 时用夹具渲染（test/fixtures/journey-demo.json），生产路径完全不受影响
  const JR_FIXTURE = location.search.indexOf('journeyFixture=1') >= 0;

  const jr = {
    loaded: false,          // 是否已成功读到过一次（含 journey:null）
    loading: false,
    error: null,            // 读取失败（给可读文案 + 重试）
    journey: null,          // store.journey（null = 未生成）
    progress: { visited: [], confirmed: [] },
    acked: { visited: [], confirmed: [] },  // 服务端已确认过的进度（写失败时回滚到这）
    order: [],              // 生效顺序（有 manual.order 时优先）
    manual: false,          // 是否用过人工顺序
    cur: null,              // 当前步骤（hunkId）
    tier: 0,                // 缩放档位
    kind: 'all',            // 筛选（只改视图）
    open: false,
    scrollTop: 0,
    reopenOnCardHide: false, // 因「打开说明卡」而收起 → 关卡片后自动回来
    autoTried: false,        // 自动展开只做一次（避免每次刷新都抢版面）
    restoringUntil: 0        // 正在恢复滚动位置的时间窗（期间不把 reflow 的中间值写回记忆）
  };
  let jrSeq = 0;             // 请求版本号：并发返回乱序时丢弃旧结果
  let jrProgSeq = 0;
  let jrOrderSeq = 0;
  let jrProgTimer = null;
  let jrCardTimer = null;
  let jrSaveTimer = null;
  let jrDragId = null;
  let jrOverflowBody = null; // 覆盖确认时暂存的请求体（needOverwriteConfirm → 重发）
  let jrCostBody = null;     // 成本确认时暂存的请求体（needConfirm → 重发）
  let jrKbPlan = null;       // v2.15.0：分支缺失时选定的 kbBranchPlan（覆盖/成本确认重发时继续带上）
  // v2.15.11：连续降级计数（只在内存里，不持久化）—— 同一份评审连续两次生成都降级，
  // 说明「再点一次重新生成」大概率还是失败，得先让用户去查配置，而不是让他一直点。
  // 用法：j → {stats.degraded, at}；at 是这次生成的落盘时间，用来区分「新的一次生成」与「同一份产物又读了一遍」。
  const JR_DEG_STREAK_MAX = 2;
  let jrDegStreak = { key: '', at: '', n: 0 };

  // ---------- 位置记忆（键含 storeKey，换一次比对就是另一份记忆） ----------
  function jrStoreKey() {
    return 'crv_jr_' + (state.key || 'nokey');
  }
  function jrReadPos() {
    try {
      const o = JSON.parse(localStorage.getItem(jrStoreKey()) || 'null');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }
  function jrSavePos() {
    const body = $('jrBody');
    const restoring = Date.now() < jr.restoringUntil;
    // 只在展开时读实时滚动位置（收起时读会拿到 0），恢复窗口内保留记忆里的值
    if (jr.open && body && !restoring) jr.scrollTop = body.scrollTop;
    try {
      localStorage.setItem(jrStoreKey(), JSON.stringify({
        open: jr.open,
        cur: jr.cur,
        tier: jr.tier,
        kind: jr.kind,
        scrollTop: jr.scrollTop || 0,
        sections: {
          des: !!($('jrDesignSect') && $('jrDesignSect').open),
          know: !!($('jrKnowSect') && $('jrKnowSect').open),
          mod: !!($('jrModSect') && $('jrModSect').open),
          flow: !!($('jrFlowSect') && $('jrFlowSect').open)
        }
      }));
    } catch (e) { /* 隐私模式下写不进去就算了 */ }
  }
  function jrSavePosSoon() {
    clearTimeout(jrSaveTimer);
    jrSaveTimer = setTimeout(jrSavePos, 300);
  }
  function jrApplyPos() {
    const saved = jrReadPos();
    if (typeof saved.tier === 'number' && saved.tier >= 0 && saved.tier < JR_TIERS.length) jr.tier = saved.tier;
    if (JR_KIND_ORDER.indexOf(saved.kind) >= 0) jr.kind = saved.kind;
    const sec = saved.sections || {};
    if ($('jrDesignSect') && typeof sec.des === 'boolean') $('jrDesignSect').open = sec.des;
    if ($('jrKnowSect') && typeof sec.know === 'boolean') $('jrKnowSect').open = sec.know;
    if ($('jrModSect') && typeof sec.mod === 'boolean') $('jrModSect').open = sec.mod;
    if ($('jrFlowSect') && typeof sec.flow === 'boolean') $('jrFlowSect').open = sec.flow;
    jr.scrollTop = Number(saved.scrollTop) || 0;
    return saved;
  }
  function jrRestoreScroll() {
    const body = $('jrBody');
    if (!body) return;
    const y = jr.scrollTop || 0;
    jr.restoringUntil = Date.now() + 460;      // 恢复窗口：期间不把中间值写回记忆
    const apply = () => { const b = $('jrBody'); if (b) b.scrollTop = y; };
    apply();
    requestAnimationFrame(() => { apply(); requestAnimationFrame(apply); });
    // 轨道宽度有 0.18s 过渡，宽度变化会让卡片重排、把刚恢复的位置顶掉：过渡结束后再对齐两次
    setTimeout(apply, 220);
    setTimeout(() => { apply(); }, 380);
  }

  // ---------- 节点元信息：文件:行 来自当前差异里的 hunk（header 解析），评论数来自 products ----------
  function jrMeta(id) {
    const ctx = findHunk(id);
    let file = '';
    let line = '';
    if (ctx) {
      file = ctx.file || '';
      const r = parseHeader((ctx.hunk && ctx.hunk.header) || '');
      line = r && r.ns ? String(r.ns) : '';
    }
    const node = (jr.journey && jr.journey.nodes && jr.journey.nodes[id]) || {};
    if (!file && node.f) file = String(node.f);       // 夹具自测：节点可自带 f / at
    if (!line && node.at != null && node.at !== '') line = String(node.at);
    const comments = commentsOf(id).length || (typeof node.c === 'number' ? node.c : 0);
    const k = JR_KINDS[node.k] ? node.k : 'biz';
    return {
      t: node.t || (ctx && ctx.hunk && ctx.hunk.header) || '（未归类改动）',
      why: typeof node.why === 'string' ? node.why.trim() : '',
      m: node.m || '未归类',
      k,
      file,
      line,
      comments
    };
  }
  // 只读角色（viewer）不能写进度 / 顺序 / 生成：按钮置灰、拖拽关掉，别让人点了才吃 403
  // （GET /api/journey 是 viewer 可读，所以抽屉本身照常能看）
  function jrWritable() {
    return roleAllows('POST /api/journey/progress');
  }

  function jrStateOf(id) {
    if (jr.progress.confirmed.indexOf(id) >= 0) return 'confirmed';
    if (jr.progress.visited.indexOf(id) >= 0) return 'visited';
    return '';
  }
  function jrPosOf(id) {
    return jr.order.indexOf(id);
  }
  function jrEdges() {
    return (jr.journey && jr.journey.edges) || {};
  }
  function jrModules() {
    return (jr.journey && Array.isArray(jr.journey.modules)) ? jr.journey.modules : [];
  }
  function jrKnowledge() {
    return (jr.journey && Array.isArray(jr.journey.knowledge)) ? jr.journey.knowledge : [];
  }

  // 是否有「可比对对象」：夹具自测模式没有 storeKey 也要能渲染（写请求仍被 !JR_FIXTURE 挡住）
  function jrHasKey() {
    return !!state.key || JR_FIXTURE;
  }

  // ---------- 读取（GET /api/journey?key=） ----------
  async function jrLoad(opts) {
    const o = opts || {};
    if (!jrHasKey()) {
      jr.journey = null;
      jr.order = [];
      jr.cur = null;
      jr.loaded = true;
      jrRenderAll();
      return;
    }
    const seq = ++jrSeq;
    jr.loading = true;
    jr.error = null;
    if (!o.quiet) jrRenderAll();
    try {
      const data = JR_FIXTURE ? await jrLoadFixture() : await api('/api/journey?key=' + encodeURIComponent(state.key));
      if (seq !== jrSeq) return;                 // 已有更新的请求，丢掉这次的结果
      jrApply(data);
      jr.loaded = true;
    } catch (e) {
      if (seq !== jrSeq) return;
      jr.error = e;
      jr.journey = null;
      jr.order = [];
      jr.loaded = true;
    } finally {
      if (seq === jrSeq) {
        jr.loading = false;
        jrRenderAll();
        jrMaybeAutoOpen();
      }
    }
  }

  function jrApply(data) {
    const j = (data && data.journey) || null;
    jr.journey = j;
    // v2.15.11：每次拿到新产物就记一次「这轮是不是又降级了」（渲染函数会被反复调用，不能在那里计数）
    jrTrackDegraded(j);
    const p = (data && data.progress) || {};
    const visited = Array.isArray(p.visited) ? p.visited.slice() : [];
    const confirmed = Array.isArray(p.confirmed) ? p.confirmed.slice() : [];
    jr.progress = { visited, confirmed };
    jr.acked = { visited: visited.slice(), confirmed: confirmed.slice() };
    const prevCur = jr.cur;
    if (!j) { jr.order = []; jr.manual = false; jr.cur = null; return; }
    const baseOrder = Array.isArray(j.order) ? j.order.map(String) : [];
    const baseIds = new Set(baseOrder);
    const manualOrder = Array.isArray(j.manual?.order) ? j.manual.order.map(String) : [];
    jr.manual = manualOrder.length > 0 && manualOrder.length === baseOrder.length &&
      new Set(manualOrder).size === baseOrder.length && manualOrder.every(id => baseIds.has(id));
    jr.order = jr.manual ? manualOrder : baseOrder;
    const ids = new Set(jr.order);
    const saved = jrReadPos();
    if (prevCur && ids.has(prevCur)) jr.cur = prevCur;
    else if (saved.cur && ids.has(saved.cur)) jr.cur = saved.cur;
    else jr.cur = jr.order[0] || null;
  }

  // 仅本地自测（?journeyFixture=1）：app/test/fixtures/journey-demo.json
  // 静态目录只有 public/ 对外，自测时把夹具复制成 public/journey-demo.json；两个地址都试一下。
  async function jrLoadFixture() {
    const candidates = ['/journey-demo.json', '/test/fixtures/journey-demo.json'];
    let lastErr = null;
    for (const url of candidates) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) { lastErr = new Error('HTTP ' + res.status + ' ' + url); continue; }
        const data = await res.json();
        if (data && data.journey !== undefined) return data;
        return { journey: data, progress: { visited: [], confirmed: [] } };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('夹具读取失败');
  }

  // ---------- 渲染：总入口 ----------
  function jrRenderAll() {
    if (!$('jrDrawer')) return;
    jrRenderHeader();
    const hasJourney = !!(jr.journey && jr.order.length);
    ['jrDesignSect', 'jrKnowSect', 'jrModSect', 'jrFlowSect'].forEach(id => {
      const el = $(id);
      if (el) el.classList.toggle('hidden', !hasJourney);
    });
    if (!hasJourney) {
      $('jrKnows').innerHTML = '';
      $('jrModules').innerHTML = '';
      $('jrKindChips').innerHTML = '';
      $('jrFlow').innerHTML = '';
      $('jrZoomStat').textContent = '';
      $('jrKnowCount').textContent = '';
      $('jrModCount').textContent = '';
      $('jrStepCount').textContent = '';
      $('jrDesign').innerHTML = '';
      $('jrDesignCount').textContent = '';
      jrRenderEmpty();
    } else {
      jrRenderEmpty();
      jrRenderDesign();
      jrRenderKnows();
      jrRenderModules();
      jrRenderChips();
      jrRenderFlow();
    }
    jrRenderFooter();
    jrRenderTab();
    jrSyncAvailability();
  }

  function jrRenderTab() {
    const tab = $('jrTab');
    const dot = $('jrTabDot');
    if (!tab || !dot) return;
    const hasJourney = !!(jr.journey && jr.order.length);
    const noKey = !jrHasKey();
    // 入口可用性：连差异都没加载 → 置灰并说明；有差异但还没生成 → 可点（点开是空态 + 生成按钮）
    tab.disabled = noKey;
    tab.title = noKey
      ? '先加载差异并生成旅程'
      : hasJourney
        ? '展开代码走读旅程（回到上次的步数与滚动位置）'
        : '还没有走读旅程 · 点开可以生成，或先加载差异';
    // 小黄点 = 有未读（还有没确认的节点），且抽屉是收起状态
    const unread = hasJourney && jr.progress.confirmed.length < jr.order.length && !jr.open;
    dot.classList.toggle('hidden', !unread);
  }

  // 来源如实展示：agent（带 agent 名）/ model（带模型名）/ rule（无模型，绝不谎称模型生成）
  // v2.15.11：必须结合 stats.degraded 一起看 —— 「配了模型但模型调用失败」和「压根没有模型」
  // 是两种完全不同的来源，副标题一律写「本地规则（无模型）」会让用户误以为配置丢了。
  function jrModeText(j) {
    if (!j || !j.mode) return '';
    const st = (j && j.stats) || {};
    const code = st.degraded ? String(st.degraded) : '';
    const mode = JR_MODE_TEXT[j.mode] ? j.mode : 'rule';
    if (code && JR_MODE_TEXT_DEGRADED[mode]) return JR_MODE_TEXT_DEGRADED[mode];
    if (mode === 'rule') return JR_MODE_TEXT.rule;
    const name = String(j.model || '').trim();
    return name ? `${JR_MODE_TEXT[mode]}（${name}）` : JR_MODE_TEXT[mode];
  }

  // v2.25：MR 评审没有本地工作区 —— 旅程由 agent 读「该 MR 源码版本的临时检出」生成。
  // 来源标注不能沿用「本地 agent 深读本地仓库」那套话术（用户会以为读的是自己机器上的代码），
  // 所以 MR 态额外给一句实话；非 MR 返回空串，副标题一字不变。
  function jrMrSourceNote() {
    return state.mr ? '读的是该 MR 源码版本的临时检出，不是本地工作区' : '';
  }

  // 后端给的人话原因（stats.note，≤200 字，可能为空）：只做去空白 + 兜底截断，不改写内容
  function jrNoteText(st) {
    const s = st && st.note != null ? String(st.note).trim() : '';
    if (!s) return '';
    return s.length > 200 ? s.slice(0, 200) + '…' : s;
  }

  // 连续降级计数：同一份评审（state.key）每「新生成一次且仍降级」+1；不降级 / 换了评审就归零。
  // 同一份产物被反复读取（点开抽屉、轮询刷新）不算新的一次 —— 靠 journey.at 区分生成批次。
  function jrTrackDegraded(j) {
    const key = String(state.key || '');
    const code = (j && j.stats && j.stats.degraded) ? String(j.stats.degraded) : '';
    const at = j ? String(j.at || '') : '';
    if (!code) { jrDegStreak = { key, at, n: 0 }; return; }
    const sameReview = jrDegStreak.key === key;
    const isNewRun = !sameReview || jrDegStreak.at !== at;
    jrDegStreak = { key, at, n: isNewRun ? (sameReview ? jrDegStreak.n + 1 : 1) : Math.max(1, jrDegStreak.n) };
  }
  function jrDegStreakHit() {
    return jrDegStreak.key === String(state.key || '') && jrDegStreak.n >= JR_DEG_STREAK_MAX;
  }

  function jrRenderHeader() {
    const st = (jr.journey && jr.journey.stats) || {};
    const total = jr.order.length;
    const declared = Number(st.hunks) || total;
    const coversAll = st.coversAll !== false;
    const chip = $('jrCoverChip');
    if (chip) {
      chip.textContent = total ? (coversAll ? `${total}/${total} 全覆盖` : `${total}/${declared} 未全覆盖`) : '—';
      chip.className = 'jr-chip ' + (total && coversAll ? 'ok' : 'dim');
      chip.title = total
        ? `过滤后 ${declared} 处改动，旅程覆盖 ${total} 处（严格 1:1，缺的补、多的丢）`
        : '还没有旅程数据';
    }
    // 补齐节点：模型漏给的 id 由服务端按文件与行号补成「未归类」节点，必须如实告诉用户
    const patchChip = $('jrPatchChip');
    if (patchChip) {
      const patched = Number(st.patched) || 0;
      patchChip.classList.toggle('hidden', !(total && patched > 0));
      if (!(total && patched > 0)) patchChip.textContent = '';   // 隐藏时别留上次的文案
      if (total && patched > 0) {
        const all = patched === total;
        patchChip.textContent = all ? `全部 ${patched} 处为补齐` : `已补齐 ${patched} 处`;
        patchChip.title = all
          ? `模型这次没有产出任何可用的节点文案，${patched} 个节点全部由服务端按改动摘要补齐（标为未归类、悬停无说明）`
          : `模型输出漏了 ${patched} 个节点，服务端按文件与行号补齐并标为未归类`;
      }
    }
    const manualChip = $('jrManualChip');
    if (manualChip) manualChip.classList.toggle('hidden', !jr.manual);
    // v2.24（§8.4）：恢复入口的显隐
    //   · 「恢复 AI 顺序」只在「当前有人工顺序」且「确实存在可恢复的 AI 顺序」时出现
    //   · 「恢复上一次人工顺序」只在 manualHistory 有货时出现（被覆盖过才有）
    {
      const j = (jr && jr.journey) || {};
      const hasManual = !!jr.manual;
      const hasAi = Array.isArray(j.aiOrder) && j.aiOrder.length > 0;
      const hist = Array.isArray(j.manualHistory) ? j.manualHistory : [];
      const canWrite = jrWritable();
      // v2.24：用 **hidden 控制显隐**，disabled 只用于「可见但不可用」。
      // 之前两者一起用，导致隐藏的按钮同时被 disabled 且 title 为空 ——
      // u5 的 A2 硬规则（任何禁用按钮必须说明为什么不能点）当场判红。
      // 现在：能恢复 → 显示可点；不能恢复 → 直接不显示（不显示就不需要解释）；
      //       有内容但没权限 → 显示但禁用，并给出「需要开发者权限」的原因。
      const applyBtn = (btn, hasWhat, okTitle, needPermTitle) => {
        if (!btn) return;
        if (!hasWhat) {
          btn.classList.add('hidden');
          btn.disabled = false;              // 隐藏 ≠ 禁用（别让无障碍树里出现空原因的禁用按钮）
          btn.removeAttribute('title');
          btn.removeAttribute('aria-label');
          return;
        }
        btn.classList.remove('hidden');
        btn.disabled = !canWrite;
        const tip = canWrite ? okTitle : needPermTitle;
        btn.title = tip;
        btn.setAttribute('aria-label', btn.textContent.trim() + (btn.disabled ? '（' + tip + '）' : ''));
      };
      applyBtn($('jrRestoreAi'),
        hasManual && hasAi,
        '丢掉人工顺序，回到 AI 生成的顺序（不影响任何节点说明）',
        '需要开发者及以上权限才能调整走读顺序');
      applyBtn($('jrRestorePrev'),
        hasManual && hist.length > 0,
        `回到上一次手动调整前的顺序（共 ${hist.length} 份历史，可反复来回）`,
        '需要开发者及以上权限才能调整走读顺序');
    }
    const sub = $('jrSub');
    if (sub) {
      if (jr.error) sub.textContent = '读取失败，可重试';
      else if (!total) sub.textContent = '还没有生成走读旅程';
      else {
        const parts = [`过滤后 ${total} 处改动 = ${total} 个节点，全量渲染，按逻辑顺序串起来`];
        const src = jrModeText(jr.journey);
        if (src) parts.push(src);
        const mrNote = jrMrSourceNote();
        if (mrNote) parts.push(mrNote);
        sub.textContent = parts.join(' · ');
      }
    }
    // 降级提示条：来源（mode）与降级（degraded）是两件事，各占一行，绝不合并成一句
    const deg = $('jrDegraded');
    if (deg) {
      const code = total && st.degraded ? String(st.degraded) : '';
      // v2.24（设计 §5.3）：六类细分降级。只有一句「部分降级」用户无从判断「哪一步退化了、
      // 还能不能单独救」——所以按类列出，每类后面直接给「只重试这一步」的按钮。
      const kinds = (total && Array.isArray(st.degradedKinds)) ? st.degradedKinds : [];
      // v2.28：退化块已移进正文，外面多了一层「旅程生成质量评估」标题容器，
      // 显隐要挂在**外层**上，否则会留下一行空标题。
      const wrap = $('jrDegradedWrap');
      const hideIt = !code && !kinds.length;
      deg.classList.toggle('hidden', hideIt);
      if (wrap) wrap.classList.toggle('hidden', hideIt);
      if (code || kinds.length) {
        let html = '';
        if (code) {
          // v2.28（用户口径）：**原因默认折叠**。原先把「原因：<整段报错>」直接铺开，
          // 一条 ECONNREFUSED 的报错就占 5 行，把头部撑得很高、正文只剩一点。
          // 用户要的是「一行看关键信息，有需要再打开」。所以：
          //   常驻一行：降级 + 一句结论（哪些步骤没做到最好，见下方折叠项）
          //   折叠部分：完整原因（含后端 stats.note 原文）+ 连续降级的建议
          const note = jrNoteText(st);
          const streak = jrDegStreakHit();
          html += '<b>降级</b><span>' +
            // v2.28：常驻只留**一句短语**。原来整句「逻辑顺序生成失败，本次按代码顺序排列（节点标题已回退为
            // 改动摘要）；稍后点「重新生成」可再试一次。」在窄抽屉里折成 5 行，把折叠按钮挤成三行残字。
            // 详情全部移到折叠区 —— 用户要的是「一行看关键信息」。
            esc(JR_DEGRADED_SHORT[code] || '本次为降级生成');
          const full = JR_DEGRADED_TEXT[code] || `本次为降级生成（${code}）`;
          // 常驻只露短句，完整解释一律可展开（哪怕没有 note 也要能看到 full）
          {
            // 同样要随状态变：展开后不能还写「查看原因」
            html += `<details class="jr-deg-why"><summary><span class="jr-deg-when-closed">查看降级原因</span>` +
              `<span class="jr-deg-when-open">收起降级原因</span></summary>`;
            html += '<div>' + esc(full) + '</div>';
            if (note) html += '<div>原因：' + esc(note) + '</div>';
            // 连续两次都降级：再点一次大概还是失败，直接给出可行动的一步（先验配置，别原地重试）
            if (streak) {
              html += `<div>已经连续 ${jrDegStreak.n} 次降级，重试大概率还是失败：` +
                '建议先在设置里「测试模型」确认可用，或改用本地 agent</div>';
            }
            html += '</details>';
          }
          html += '</span>';
        }
        if (kinds.length) {
          html += jrDegradedKindsHtml(kinds);
        }
        deg.innerHTML = html;
        const model = String((jr.journey && jr.journey.model) || '').trim();
        deg.title = 'stats.degraded = ' + (code || '—')
          + (kinds.length ? ' · degradedKinds = ' + kinds.join(', ') : '')
          + (model ? ' · model = ' + model : '');
      } else {
        deg.innerHTML = '';
        deg.title = '';
      }
    }
  }

  // ===== v2.24（设计 §5.3 + §5.2）：六类降级逐条展示 + 对应的「只重试这一步」 =====
  const JR_KIND_META = {
    'file-order-fallback': { label: '文件级顺序', retry: 'file-order', why: '模型没给出可用顺序，本次按代码顺序排列' },
    'module-fallback': { label: '模块划分', retry: 'module', why: '模型没给出可用模块，本次按目录归属划分' },
    'batch-order-fallback': { label: '部分批次', retry: 'batch', why: '部分批次排列失败，这些改动按代码顺序（其余仍是逻辑顺序）' },
    'node-text-fallback': { label: '节点说明', retry: 'node-text', why: '有节点缺少逐处导语，可补写缺失部分' },
    'knowledge-fallback': { label: '背景知识', retry: 'module', why: '本次没有生成基础知识，走读时缺少背景' },
    'coverage-fallback': { label: '节点覆盖', retry: 'node-text', why: '较多节点由服务端按摘要补齐，说明质量偏弱' }
  };
  function jrDegradedKindsHtml(kinds, o) {
    const opts = o || {};
    const list = kinds.filter(k => JR_KIND_META[k]);
    if (!list.length) return '';
    const canRetry = jrWritable();
    const rows = list.map(k => {
      const m = JR_KIND_META[k];
      const btn = canRetry
        ? `<button class="mini" type="button" data-jr-retry="${esc(m.retry)}" title="只重跑这一步，不重排其余结果、不动人工顺序">只重试这一步</button>`
        : '';
      return `<div class="jr-deg-row"><b>${esc(m.label)}</b><span>${esc(m.why)}</span>${btn}</div>`;
    }).join('');
    // v2.28（用户口径，两次修正后）：
    //   ①「默认折叠成一行，一行显示点关键信息就行，用户有需要打开看，太占位置了」
    //   ②「摘要只显示退化几步即可，若有影响比例可以显示出来」
    // 所以折叠态**只留两个数字**：退化几步 +（有数据时）影响比例。
    // 类别名不再放摘要里 —— 它在窄抽屉里会被省略号截成「文件级顺序 · 模块…」，
    // 既占位置又看不全，反而不如点开看。
    const labels = list.map(k => JR_KIND_META[k].label);
    // 影响比例：只有拿到可信分母才显示（宁可不说，也不编一个看起来精确的百分比）。
    // 口径说明：patched = 服务端按摘要兜底补齐的节点数，hunks = 本次改动总数。
    // 两者都存在且 patched>0 才算「有影响」，否则不显示比例。
    const st = (jr.journey && jr.journey.stats) || {};
    const totalH = Number(st.hunks) || 0;
    const patched = Number(st.patched) || 0;
    let ratioTxt = '';
    if (totalH > 0 && patched > 0) {
      const pct = Math.min(100, Math.round((patched / totalH) * 100));
      ratioTxt = ` · 影响 ${patched}/${totalH} 处（${pct}%）`;
    }
    // v2.28（用户最终口径）：**不再另起一行摘要** —— 折叠就靠「旅程生成质量评估」这一行，
    // 与下面「旅程是怎么设计的 / 基础知识点」完全同形态（details + 左侧小三角）。
    // 这一块只负责把「退化 N 步（· 影响 x/y 处）」填进那一行的数字位，不再自带 summary。
    if ($('jrDegCount')) $('jrDegCount').textContent = `退化 ${list.length} 步` + ratioTxt;
    return `<div class="jr-deg-body-only">` +
      `<div class="hint">下面这 ${list.length} 步没做到最好，可以只修其中一步（不会重排其余结果，也不动你的人工顺序）。类别：${esc(labels.join('、'))}</div>` +
      rows + `</div>`;
  }

  function jrRenderEmpty() {
    jrRenderQueueBar();
    const el = $('jrEmpty');
    if (!el) return;
    const hasJourney = !!(jr.journey && jr.order.length);
    if (!jrHasKey()) {
      el.className = 'jr-empty';
      el.innerHTML = '<h4>还没有可比对的差异</h4>' +
        '<div>先在上面选择仓库与分支、点「查看差异」，再生成走读旅程。</div>';
      el.classList.remove('hidden');
      return;
    }
    if (jr.error) {
      el.className = 'jr-empty err';
      el.innerHTML = '<h4>走读旅程读取失败</h4>' +
        `<div>${esc(jr.error.message || String(jr.error))}</div>` +
        '<div class="jr-empty-acts"><button id="jrRetry" class="mini" type="button">重试</button></div>';
      el.classList.remove('hidden');
      const btn = $('jrRetry');
      if (btn) btn.addEventListener('click', () => jrLoad());
      return;
    }
    if (hasJourney) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    el.className = 'jr-empty';
    el.innerHTML = jr.loading
      ? '<h4>正在读取走读旅程…</h4><div>若刚提交生成任务，任务跑完会自动出现在这里。</div>'
      : '<h4>还没有走读旅程</h4>' +
        '<div>生成 AI 说明时勾选「同时生成代码走读旅程」，或直接点下面的「只生成旅程」' +
        '（不生成逐处说明，只产知识点 + 改动简介 + 全量走读顺序）。</div>' +
        '<div class="jr-empty-acts">' +
        '<button id="jrEmptyGen" class="primary" type="button">只生成旅程</button>' +
        '<button id="jrEmptyReload" class="ghost" type="button">刷新</button></div>';
    el.classList.remove('hidden');
    const genBtn = $('jrEmptyGen');
    if (genBtn) genBtn.addEventListener('click', () => jrGenerate({}));
    const reBtn = $('jrEmptyReload');
    if (reBtn) reBtn.addEventListener('click', () => jrLoad());
  }

  // ---------- 旅程是怎么设计的（给判据 + 本次事实，不替用户下结论） ----------
  // 用户反馈：「现在代码旅程是一条线，人没法评估旅程是否合理」。
  // 所以这一块的核心不是再写一段解释，而是把「这次到底按什么排的、开头结尾各是什么、哪里跳了」
  // 这些**可核对的事实**摆出来，让他自己判断对不对。数字一律实时算，不写死。
  const JR_DESIGN_CHAIN = '6 段链路顺序';
  const JR_DESIGN_PRINCIPLE =
    '按「入口 → 数据层 → 领域逻辑 → 输出/UI → 配置、文档、测试」排；同一调用链的改动相邻。' +
    '这个顺序来自模型对代码的判断，不是编译器级结论。';
  const JR_KIND_CN = { biz: '业务代码', test: '测试代码', doc: '文档', comment: '注释', config: '配置', style: '样式' };

  function jrKindLabel(k) { return JR_KIND_CN[k] || JR_KIND_CN.biz; }

  // 一步的人话描述：标题（文件:行 · 类型）
  function jrStepLine(id) {
    const meta = jrMeta(id);
    const where = meta.file ? (meta.file + (meta.line ? ':' + meta.line : '')) : '位置未知';
    return (meta.t || '（未归类改动）') + '（' + where + ' · ' + jrKindLabel(meta.k) + '）';
  }

  // 有序列表（前 3 步 / 后 3 步）：每条可点，点了就走到那一步（复用 jrGo）
  function jrDesignSteps(ids, from, which) {
    if (!ids.length) return '';
    return `<ol class="jr-design-list jr-design-${which || 'head'}" start="${Number(from) + 1}">` + ids.map((id, i) => {
      const pos = Number(from) + i + 1;
      return `<li><button class="jr-design-go" type="button" data-jr-design-go="${esc(id)}" ` +
        `title="走到第 ${pos} 步">${esc(jrStepLine(id))}</button></li>`;
    }).join('') + '</ol>';
  }

  function jrRenderDesign() {
    const countEl = $('jrDesignCount');
    const box = $('jrDesign');
    if (!box) return;
    const j = jr.journey;
    const list = jr.order.slice();
    if (!j || !list.length) {
      box.innerHTML = '';
      if (countEl) countEl.textContent = '';
      return;
    }
    const st = j.stats || {};
    const mods = jrModules();
    const edges = jrEdges();
    // 只统计「顺序里真实存在」的跳转，避免脏 edges 把数字吹大
    const edgeIds = Object.keys(edges).filter(id => jrPosOf(id) > 0);
    const knowN = jrKnowledge().length;
    const n = list.length;

    // ---- summary 一行（数字实时算） ----
    if (countEl) {
      countEl.textContent = ` · ${JR_DESIGN_CHAIN} · ${mods.length} 个模块 · ${edgeIds.length} 处跳转`;
    }

    // ---- ② 前 3 / 后 3 ----
    const headIds = list.slice(0, Math.min(3, n));
    const tailIds = n > 3 ? list.slice(-3) : [];

    // ---- ③ 三条自检的「本次事实」 ----
    const firstMeta = jrMeta(list[0]);
    const tailThree = list.slice(-3);
    const tailNonBiz = tailThree.filter(id => jrMeta(id).k !== 'biz').length;
    // 跨文件跳转按**节点真实文件**算：模型写的 edges 文案里不一定出现「跨文件」三个字，不能拿它当判据
    let crossFile = 0;
    edgeIds.forEach(id => {
      const pos = jrPosOf(id);
      if (pos <= 0) return;
      const prev = jrMeta(list[pos - 1]);
      const cur = jrMeta(id);
      if (prev.file && cur.file && prev.file !== cur.file) crossFile++;
    });

    // ---- ② 来源与批次 ----
    const src = jrModeText(j) || '来源未知';
    const b = (st.batches && typeof st.batches === 'object') ? st.batches : null;
    const bTotal = b ? (Number(b.total) || 0) : 0;
    const bFailed = b ? (Number(b.failed) || 0) : 0;
    const batchHtml = bTotal > 0
      ? ' · <span class="jr-design-batch' + (bFailed > 0 ? ' warn' : '') + '">骨架 ' + bTotal +
        ' 次调用，失败 ' + bFailed + '</span>'
      : '';

    let html = '';
    // ① 排序原则（静态）
    html += '<div class="jr-design-h">① 排序原则</div>';
    html += `<p class="jr-design-p">${esc(JR_DESIGN_PRINCIPLE)}</p>`;

    // ② 本次实际怎么排的（全部来自本次产物）
    html += '<div class="jr-design-h">② 本次实际是怎么排的</div>';
    html += `<div class="jr-design-sub">前 3 步（共 ${n} 步）</div>` + jrDesignSteps(headIds, 0, 'head');
    if (tailIds.length) {
      html += '<div class="jr-design-sub">后 3 步</div>' + jrDesignSteps(tailIds, n - tailIds.length, 'tail');
    } else {
      html += `<p class="jr-design-p">本次共 ${n} 步，前后是同一批节点。</p>`;
    }
    html += '<div class="jr-design-sub">模块划分</div>';
    if (mods.length) {
      const names = mods.slice(0, 3).map(m => esc(String((m && m.n) || '（未命名模块）'))).join('、');
      html += `<p class="jr-design-p">${mods.length} 个模块：${names}${mods.length > 3 ? ' 等' : ''}</p>`;
    } else {
      html += '<p class="jr-design-p">本次没有模块划分（模型没给）。</p>';
    }
    html += '<div class="jr-design-sub">跳转（跳过逻辑）</div>';
    if (edgeIds.length) {
      html += `<p class="jr-design-p">${edgeIds.length} 处跳过说明；点条目前往该节点。</p>`;
      html += '<ul class="jr-design-list">' + edgeIds.slice(0, 3).map(id => {
        const pos = jrPosOf(id) + 1;                       // 1-based：本节点
        return `<li><button class="jr-design-jump" type="button" data-jr-design-go="${esc(id)}" ` +
          `title="走到第 ${pos} 步">第 ${pos - 1} 步 → 第 ${pos} 步</button>：` +
          `${esc(String(edges[id] || '').slice(0, 140))}</li>`;
      }).join('') + '</ul>';
      if (edgeIds.length > 3) html += `<p class="jr-design-p">还有 ${edgeIds.length - 3} 处未列出。</p>`;
    } else {
      html += '<p class="jr-design-p">相邻改动都在同一文件连续行，没有跳过。</p>';
    }
    html += '<div class="jr-design-sub">来源与批次</div>';
    html += `<p class="jr-design-p">${esc(src)}${batchHtml}</p>`;
    // v2.25：MR 态补一句「读的是哪份代码」，别让用户以为 agent 读了本地工作区
    const mrSrcNote = jrMrSourceNote();
    if (mrSrcNote) html += `<p class="jr-design-p">${esc(mrSrcNote)}</p>`;
    html += '<div class="jr-design-sub">知识点</div>';
    html += `<p class="jr-design-p">${knowN} 条${knowN ? '' : '（为什么是 0 条见下方「基础知识点」）'}</p>`;

    // ③ 怎么判断合不合理：给判据 + 本次事实，不下结论
    html += '<div class="jr-design-h">③ 怎么判断这条线合不合理</div>';
    html += '<table class="jr-design-tbl"><tbody>' +
      '<tr><th>自检</th><th>本次情况</th></tr>' +
      '<tr><td>入口（路由 / 命令 / 消费）是否在读实现之前？</td>' +
      `<td>第 1 步是 <b>${esc(firstMeta.t || '（未归类改动）')}</b>（类型：${esc(jrKindLabel(firstMeta.k))}）</td></tr>` +
      '<tr><td>数据层是否在读「用它的逻辑」之前？</td>' +
      `<td>跨文件跳转 <b>${crossFile}</b> 处${crossFile ? '' : '（本次都在单文件内推进）'}</td></tr>` +
      '<tr><td>测试 / 文档 / 配置是否在末尾？</td>' +
      `<td>末尾 ${tailThree.length} 步里有 <b>${tailNonBiz}</b> 处非业务代码</td></tr>` +
      '</tbody></table>';
    html += '<p class="jr-design-act">不合意直接拖 ⋮⋮ 改顺序（松手即保存）；或点「重新生成」让模型重排。</p>';

    box.innerHTML = html;
  }

  // ---------- 基础知识点 ----------
  // v2.15.17：空态不再武断说「没有必须补的组件 / 协议背景」（用户无法验证这种结论），
  // 改为按 stats.knowledgeWhyEmpty 说原因。取值与后端 knowledgeWhyEmptyOf() 一一对应：
  //   ''（有知识，不显示）/ 'no-llm'（压根没配模型）/ 'degraded'（降级路径）/ 'model-none'（模型给了但没内容）。
  // 一个措辞边界：nodes-missing（骨架成功、只是逐处导语全缺）也算 'degraded'，
  // 但那时**顺序并不是降级的**，说「顺序降级生成」会误导 —— 所以这里再看一眼 stats.degraded 细分。
  function jrKnowledgeEmptyText(st) {
    const why = (st && st.knowledgeWhyEmpty != null) ? String(st.knowledgeWhyEmpty) : '';
    const code = (st && st.degraded) ? String(st.degraded) : '';
    if (why === 'no-llm') return '本次没有配置模型 / 本地 agent，所以没有基础知识点；配置后重新生成即可。';
    if (why === 'degraded') {
      if (code === 'nodes-missing') {
        return '本次逐处导语全部缺失（顺序来自模型），也没产出基础知识点；点「重新生成」可再试一次。';
      }
      return '本次走读顺序降级生成（见顶部降级条），没有产出基础知识点；原因同上。';
    }
    if (why === 'model-none') return '模型这次没有给出基础知识（可能只排了顺序）；点「重新生成」可再试一次。';
    // 老数据没记原因：可以如实说「不知道」，但不能武断说「没有必须补的」
    return '本次没有基础知识（旧数据未记录原因）。';
  }

  function jrRenderKnows() {
    const list = jrKnowledge();
    const st = (jr.journey && jr.journey.stats) || {};
    const knowPatched = Number(st.knowledgePatched) || 0;
    const countEl = $('jrKnowCount');
    if (countEl) {
      countEl.textContent = (list.length ? `${list.length} 条` : '0 条') +
        (knowPatched > 0 ? `（其中 ${knowPatched} 条为补生成）` : '');
    }
    const box = $('jrKnows');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="jr-sect-empty">' + esc(jrKnowledgeEmptyText(st)) + '</div>';
      return;
    }
    box.innerHTML = list.map((k, i) => {
      const lv = k && k.lv ? k.lv : '概念';
      const where = String((k && k.where) || '');
      return `<div class="jr-kcard">` +
        `<div class="jr-kcard-t"><span class="jr-lv ${JR_LV_CLS[lv] || 'lv-c'}">${esc(lv)}</span>` +
        `<span>${esc((k && k.t) || '')}</span></div>` +
        `<p class="jr-short" title="${esc((k && k.short) || '')}">${esc((k && k.short) || '')}</p>` +
        `<div class="jr-kfoot"><span class="jr-where" title="${esc(where)}">${esc(where)}</span>` +
        `<button class="mini" type="button" data-jr-know="${i}" title="查看这条知识点的完整说明">查看更多</button></div>` +
        `</div>`;
    }).join('');
  }

  function jrOpenKnowledge(i) {
    const k = jrKnowledge()[i];
    if (!k) return;
    const lv = k.lv || '概念';
    const tag = $('jrKnowTag');
    if (tag) { tag.textContent = lv; tag.className = 'jr-lv ' + (JR_LV_CLS[lv] || 'lv-c'); }
    if ($('jrKnowTitle')) $('jrKnowTitle').textContent = k.t || '';
    const secs = (Array.isArray(k.full) ? k.full : []).map(pair => {
      const h = Array.isArray(pair) ? pair[0] : '';
      const p = Array.isArray(pair) ? pair[1] : '';
      return `<div class="jr-isec"><h4>${esc(h)}</h4><p>${esc(p)}</p></div>`;
    }).join('');
    // arch 只对组件类有：分层条（FE / BE / 存储…），最多 4 层
    const arch = (Array.isArray(k.arch) && k.arch.length)
      ? `<div class="jr-isec"><h4>大致架构</h4>` +
        k.arch.slice(0, 4).map((a, j) => `<span class="jr-lay">${j + 1}. ${esc(a)}</span>`).join('') + '</div>'
      : '';
    const why = k.why ? `<div class="jr-isec"><h4>这次为什么需要它</h4><p>${esc(k.why)}</p></div>` : '';
    const where = k.where ? `<div class="jr-isec"><h4>在代码里</h4><p><code>${esc(k.where)}</code></p></div>` : '';
    const link = k.link ? `<div class="jr-isec"><h4>深入了解</h4><p>${esc(k.link)}</p></div>` : '';
    const body = $('jrKnowBody');
    if (body) { body.innerHTML = secs + arch + why + where + link; body.scrollTop = 0; }
    openModal($('jrKnowMask'));
  }

  // ---------- 改动简介 ----------
  function jrModuleCounts() {
    const map = new Map();
    jr.order.forEach(id => {
      const m = jrMeta(id).m;
      map.set(m, (map.get(m) || 0) + 1);
    });
    return map;
  }
  function jrModuleSummary(name) {
    const hit = jrModules().find(x => x && x.n === name);
    return (hit && hit.summary) || '（这次没有为这个模块产出简介）';
  }
  function jrRenderModules() {
    const counts = jrModuleCounts();
    const countEl = $('jrModCount');
    if (countEl) countEl.textContent = counts.size ? `${counts.size} 个模块` : '0 个模块';
    const box = $('jrModules');
    if (!box) return;
    if (!counts.size) {
      box.innerHTML = '<div class="jr-sect-empty">还没有模块简介（重新生成走读旅程后会出现）。</div>';
      return;
    }
    // v2.15.8：只有一个「未归类」且是降级/全量补齐时，别让用户以为模块就叫「未归类」
    {
      const st = (jr.journey && jr.journey.stats) || {};
      const onlyUnknown = counts.size === 1 && counts.has('未归类');
      if (onlyUnknown && (st.degraded === 'skeleton-invalid' || Number(st.patched) === Number(st.hunks))) {
        box.innerHTML = '<div class="jr-sect-empty">本次没有模块划分（顺序与节点都由服务端补齐），重新生成后会有。</div>';
        if (countEl) countEl.textContent = '没有模块划分';
        return;
      }
    }
    const parts = [];
    for (const [name, c] of counts.entries()) {
      const summary = jrModuleSummary(name);
      parts.push(`<div class="jr-mrow" data-jr-mod="${esc(name)}">` +
        `<div class="jr-mtop"><span class="jr-cnt">${c}</span><span class="jr-nm">${esc(name)}</span>` +
        `<button class="mini" type="button" data-jr-modbtn="${esc(name)}" title="看这个模块的每一处改动，点一条可直接跳过去">查看更多</button></div>` +
        `<div class="jr-dc" title="${esc(summary)}">${esc(summary)}</div></div>`);
    }
    box.innerHTML = parts.join('');
  }

  function jrOpenModule(name) {
    const items = [];
    jr.order.forEach((id, pos) => {
      const meta = jrMeta(id);
      if (meta.m === name) items.push({ id, pos, meta });
    });
    if ($('jrModTitle')) $('jrModTitle').textContent = name;
    const head = `<div class="jr-isec"><h4>这个模块改了什么</h4><p>${esc(jrModuleSummary(name))}</p></div>`;
    const list = `<div class="jr-isec"><h4>这个模块包含 ${items.length} 处改动（点一条直接跳过去）</h4>` +
      items.map(it => `<button class="jr-ipoint" type="button" data-jr-jump="${esc(it.id)}">` +
        `<b>${it.pos + 1}. ${esc(it.meta.t)}</b>` +
        `<span>${esc(it.meta.file)}${it.meta.line ? ':' + esc(it.meta.line) : ''}</span></button>`).join('') +
      `</div>`;
    const body = $('jrModBody');
    if (body) { body.innerHTML = head + list; body.scrollTop = 0; }
    openModal($('jrModMask'));
  }

  // ---------- 筛选条（计数来自数据，为 0 的类目不出按钮） ----------
  function jrKindCounts() {
    const c = {};
    jr.order.forEach(id => {
      const k = jrMeta(id).k;
      c[k] = (c[k] || 0) + 1;
    });
    return c;
  }
  function jrRenderChips() {
    const box = $('jrKindChips');
    if (!box) return;
    const counts = jrKindCounts();
    const html = JR_KIND_ORDER.filter(k => k === 'all' || counts[k]).map(k => {
      const label = k === 'all' ? '全部' : JR_KINDS[k].label;
      const n = k === 'all' ? jr.order.length : counts[k];
      const on = jr.kind === k ? ' on' : '';
      return `<button type="button" class="${on.trim()}" data-jr-kind="${k}" aria-pressed="${jr.kind === k ? 'true' : 'false'}" title="只看${label}（只改视图，不改数据）">${label} ${n}</button>`;
    }).join('');
    box.innerHTML = html;
  }

  // ---------- 走读顺序（全量渲染） ----------
  function jrRenderFlow() {
    const flow = $('jrFlow');
    if (!flow) return;
    const total = jr.order.length;
    const shown = [];
    for (let i = 0; i < total; i++) {
      const id = jr.order[i];
      const meta = jrMeta(id);
      if (jr.kind !== 'all' && meta.k !== jr.kind) continue;
      shown.push({ id, pos: i, meta });
    }
    // v2.15.8：提示行别撒谎 —— 一个导语都没有时（降级/全量补齐），
    // 还在写「悬停节点看为什么现在读这里」会让用户以为悬停坏了
    const hasWhy = jr.order.some(id => jrMeta(id).why);
    const tipEl = $('jrFlowTip');
    if (tipEl) {
      const kb = ' <span class="jr-kb">键盘：↑ ↓ 换步 · Enter 打开当前这一处（焦点在抽屉里时生效）· Esc 收起</span>';
      tipEl.innerHTML = (hasWhy
        ? '悬停节点看「为什么现在读这里」· 拖 ⋮⋮ 调整顺序 · 点上方标签只看某一类'
        : `本次没有逐处导语（悬停只会说明原因）· 拖 ⋮⋮ 调整顺序 · 点上方标签只看某一类`) + kb;
    }
    // 档位类：t1 = 80%（隐藏位置行）、t2 = 55%（单行标题）、jr-dots = 概览
    flow.className = 'jr-flow' + (jr.tier === 1 ? ' t1' : jr.tier === 2 ? ' t2' : jr.tier === 3 ? ' jr-dots' : '');
    // 无障碍：列表档是 tree（子项 treeitem），点阵档是一组按钮（group）
    flow.setAttribute('role', jr.tier === 3 ? 'group' : 'tree');
    flow.setAttribute('aria-label', jr.tier === 3
      ? `走读顺序概览（${total} 个点，每个点一处改动）`
      : `走读顺序（全量 ${total} 步）`);
    const lab = $('jrZoomLab');
    if (lab) {
      lab.textContent = jr.tier === 3
        ? '概览（点阵）'
        : `${Math.round(JR_TIERS[jr.tier].s * 100)}% ${JR_TIERS[jr.tier].name}`;
    }
    const stat = $('jrZoomStat');
    if (stat) {
      stat.textContent = jr.kind === 'all'
        ? `全量渲染 ${total} 个节点 · 无截断`
        : `视图：${JR_KINDS[jr.kind].label} ${shown.length}/${total} · 数据仍全量`;
    }
    flow.innerHTML = jr.tier === 3 ? jrDotsHTML(shown) : shown.map(jrNodeHTML).join('');
  }

  function jrNodeHTML(item) {
    const { id, pos, meta } = item;
    const st = jrStateOf(id);
    const k = JR_KINDS[meta.k];
    const edges = jrEdges();
    const gapText = edges[id];
    let gap = '';
    if (pos > 0 && gapText) {
      gap = `<div class="jr-link skip" role="note"><div class="jr-skipnote"><span aria-hidden="true">⤳</span>` +
        `<span><b>跳过：</b>${esc(gapText)}` +
        (jr.manual ? '<span class="jr-stale">顺序已改，说明可能过期</span>' : '') +
        `</span></div></div>`;
    } else if (pos > 0) {
      gap = '<div class="jr-link" aria-hidden="true"></div>';
    }
    const loc = meta.file
      ? `${esc(meta.file)}${meta.line ? ':' + esc(meta.line) : ''}`
      : '（不在当前差异里）';
    const on = id === jr.cur;
    const canWrite = jrWritable();   // 只读角色：不许拖、不许点 ✓（写了也是 403）
    return gap +
      `<div class="jr-node ${st}${on ? ' on' : ''}" data-jr-id="${esc(id)}" draggable="${canWrite ? 'true' : 'false'}"` +
      ` role="treeitem" aria-level="1" aria-selected="${on ? 'true' : 'false'}" title="${esc(meta.t)}">` +
      `<span class="jr-grip${canWrite ? '' : ' locked'}" title="${canWrite ? '拖拽调整走读顺序' : '只读：调整顺序需要开发者权限'}" aria-hidden="true">⋮⋮</span>` +
      `<span class="jr-idx">${pos + 1}</span>` +
      `<div class="jr-node-body">` +
      `<div class="jr-ttl">${esc(meta.t)}</div>` +
      `<div class="jr-loc"><span class="jr-k ${k.cls}">${k.label}</span><span class="jr-path">${loc}</span></div>` +
      `</div>` +
      `<div class="jr-tail">` +
      (meta.comments ? `<span class="jr-cbadge" title="关联评论 ${meta.comments} 条">💬 ${meta.comments}</span>` : '') +
      `<button class="jr-ok" type="button"${canWrite ? '' : ' disabled aria-disabled="true"'}` +
      ` title="${canWrite ? (st === 'confirmed' ? '取消确认' : '标记已确认') : '只读：标记确认需要开发者权限'}"` +
      ` aria-label="${st === 'confirmed' ? '取消确认' : '标记已确认'}">✓</button>` +
      `</div></div>`;
  }

  function jrDotsHTML(shown) {
    const parts = [];
    let lastMod = null;
    for (const it of shown) {
      const m = it.meta.m;
      if (m !== lastMod) {
        if (lastMod !== null) parts.push('</div></div>');
        parts.push(`<div class="jr-dgroup"><span class="jr-gname">${esc(m)}</span><div class="jr-dgrid">`);
        lastMod = m;
      }
      const st = jrStateOf(it.id);
      const k = JR_KINDS[it.meta.k];
      const where = it.meta.file ? `${it.meta.file}${it.meta.line ? ':' + it.meta.line : ''}` : '（不在当前差异里）';
      parts.push(`<button type="button" class="jr-hdot ${st}${it.id === jr.cur ? ' on' : ''}"` +
        ` data-jr-id="${esc(it.id)}" style="border-color:${k.stroke}"` +
        ` title="${it.pos + 1}. ${esc(it.meta.t)} · ${esc(where)}"` +
        ` aria-label="第 ${it.pos + 1} 步：${esc(it.meta.t)}"></button>`);
    }
    if (lastMod !== null) parts.push('</div></div>');
    return parts.join('');
  }

  function jrRenderFooter() {
    const total = jr.order.length;
    const pos = jr.cur ? jrPosOf(jr.cur) : -1;
    if ($('jrCurNo')) $('jrCurNo').textContent = String(pos >= 0 ? pos + 1 : 0);
    if ($('jrTotalNo')) $('jrTotalNo').textContent = String(total);
    const done = jr.order.filter(id => jr.progress.confirmed.indexOf(id) >= 0).length;
    const doneChip = $('jrDoneChip');
    if (doneChip) {
      doneChip.textContent = `已确认 ${done}/${total}`;
      doneChip.className = 'jr-chip ' + (total && done === total ? 'ok' : 'dim');
    }
    if ($('jrStepCount')) $('jrStepCount').textContent = total ? `${total} 步` : '';
    const prev = $('jrPrev');
    if (prev) prev.disabled = pos <= 0;
    const next = $('jrNext');
    if (next) next.disabled = pos < 0 || pos >= total - 1;
  }

  // ---------- 打开 / 收起 ----------
  // v2.33.1：抽屉是否「真的」在用户眼前 —— 应用状态与 DOM 必须同时成立。
  // 这两者是可以不一致的（别的层把 #jrDrawer 藏起来却没走 jrClose），只信 `jr.open` 会让
  // 「打开旅程」变成点了没反应：状态说已打开 → 跳过打开分支 → 抽屉还藏着。
  // tests/ui/u5-controls.js 里记过这个坑（那里的注释写的是「走的是关闭分支」，现象一致）。
  function jrIsOpen() {
    const rail = $('jrRail');
    const drawer = $('jrDrawer');
    return !!(jr.open && rail && drawer
      && rail.classList.contains('open')
      && !drawer.classList.contains('hidden'));
  }

  // v2.33.1：**唯一**的「打开旅程」入口动作（幂等、不抛异常、以最终状态为判据）。
  //
  // 为什么要单独立一个函数：抽屉打开后 `styles.css` 里 `.jr-rail.open .jr-tab { display: none }`
  // 会把入口按钮自己藏起来 —— 这时去点它拿不到任何反馈，用户看到的就是「点了没反应」。
  // 而自动恢复上次的「抽屉打开」状态（jrMaybeAutoOpen，由 jrLoad 完成后异步触发）恰好会把
  // 按钮从用户鼠标底下抽走：用户要点的动作和按钮的可见性在争同一个时间窗。
  // 所以「打开旅程」不能是一个需要可见元素的动作，必须是这个函数：
  //   · 已经打开   → 静默成功（不重画、不闪、不动滚动位置），返回 { ok, already: true }
  //   · 状态说开着但界面藏着 → 自愈成「打开且可见」
  //   · 没打开     → 正常打开（含位置恢复）
  // 任何新的入口（快捷键、其他页面跳转、UI 测试）都走这里，不要直接点 #jrTab。
  function jrRequestOpen(opts) {
    const o = opts || {};
    if (o.by === 'user') jrUserOpened();   // 用户的明确意图：之后说明卡出现/消失都不再收掉抽屉
    if (jrIsOpen()) {
      // 幂等：不重复打开、不重画（重画会重建正文，属于「会闪」的动作，还会顶掉滚动位置）
      if (o.refresh === true) jrRenderAll();
      return { ok: true, open: true, already: true, changed: false, reason: '' };
    }
    jr.open = false;                       // 状态归位：下面按「从关到开」走完整流程，界面对不上也一起修好
    jrOpen(o.silent === true ? { silent: true } : {});
    const visible = jrIsOpen();
    return {
      ok: visible, open: visible, already: false, changed: visible,
      reason: visible ? '' : 'drawer-unavailable'
    };
  }

  function jrOpen(opts) {
    const o = opts || {};
    if (!$('jrRail') || !$('jrDrawer')) return;
    if (!jr.open) {
      if (!['reading', 'generating'].includes(ratingDrawer.status)) ratingDrawer.status = 'unchecked';
      const saved = jrApplyPos();
      jr.open = true;
      $('jrRail').classList.add('open');
      $('jrDrawer').classList.remove('hidden');
      jrRenderAll();
      // 恢复上次的滚动位置（不再对当前节点做 scrollIntoView：那会把刚恢复的位置顶掉）
      jrRestoreScroll();
      jrSavePos();
    } else if (o.silent !== true) {
      jrRenderAll();
    }
    if (!jr.loaded && !jr.loading) jrLoad({ quiet: true });
  }

  function jrClose(reason) {
    if (!jr.open) return;
    ratingDrawer.showWhenReady = false;   // 用户收起后，旧请求仍可完成，结果只更新入口。
    const body = $('jrBody');
    if (body) jr.scrollTop = body.scrollTop;
    jr.open = false;
    if ($('jrRail')) $('jrRail').classList.remove('open');
    if ($('jrDrawer')) $('jrDrawer').classList.add('hidden');
    jrHideTip();
    jrSavePos();
    jrRenderTab();
    if (reason === 'outside') {
      const pos = jr.cur ? jrPosOf(jr.cur) : -1;
      toast(pos >= 0
        ? `旅程已收起 · 点右侧「走读旅程」回到第 ${pos + 1} 步`
        : '旅程已收起 · 点右侧「走读旅程」再展开');
    }
  }

  function jrMaybeAutoOpen() {
    if (jr.autoTried || !jr.loaded) return;
    jr.autoTried = true;
    const saved = jrReadPos();
    if (saved.open === true && jrHasKey()) jrOpen({ silent: true });
  }

  function jrHighlightCur() {
    const flow = $('jrFlow');
    if (!flow || !jr.cur) return;
    const els = flow.querySelectorAll('[data-jr-id]');
    for (const el of els) {
      if (el.dataset.jrId === jr.cur) {
        try { el.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 老浏览器忽略 */ }
        return;
      }
    }
  }

  // ---------- 走到某一步：跳 diff（不弹说明卡）+ 记 visited ----------
  function jrGo(id, opts) {
    const o = opts || {};
    if (!id) return;
    jr.cur = id;
    if (jrWritable() && jr.progress.visited.indexOf(id) < 0) jr.progress.visited.push(id);
    jrRenderHeader();
    jrRenderFlow();
    jrRenderFooter();
    jrRenderTab();
    jrSavePos();
    jrHighlightCur();
    if (!o.silent && !JR_FIXTURE) {
      // openCard:false —— 说明卡一开抽屉就得让位，从旅程跳转不该把抽屉顶掉
      jumpToHunk(id, { openCard: false });
    }
    jrSyncProgress();
  }

  function jrStep(delta) {
    if (!jr.order.length) return;
    const i = jrPosOf(jr.cur);
    const from = i < 0 ? (delta > 0 ? -1 : jr.order.length) : i;
    const idx = Math.min(jr.order.length - 1, Math.max(0, from + delta));
    const next = jr.order[idx];
    if (!next) return;
    if (next === jr.cur) {
      toast(delta > 0 ? '已经是最后一处改动' : '已经是第一处改动');
      return;
    }
    jrGo(next);
  }

  // ---------- 三态：本地先改，再同步（写 /api/journey/progress） ----------
  function jrSyncProgress() {
    if (!jr.journey || !state.key || JR_FIXTURE) return;   // 未生成 / 自测模式：不发写请求
    if (!jrWritable()) return;                              // 只读角色：不写进度
    clearTimeout(jrProgTimer);
    jrProgTimer = setTimeout(jrFlushProgress, 400);
  }
  async function jrFlushProgress() {
    if (!jr.journey || !state.key || JR_FIXTURE) return;
    const visited = jr.progress.visited.slice();
    const confirmed = jr.progress.confirmed.slice();
    const seq = ++jrProgSeq;
    try {
      await api('/api/journey/progress', { key: state.key, visited, confirmed });
      if (seq === jrProgSeq) jr.acked = { visited, confirmed };
    } catch (e) {
      if (seq !== jrProgSeq) return;                       // 已有更新的请求在飞，这次的失败不重要
      jr.progress = { visited: jr.acked.visited.slice(), confirmed: jr.acked.confirmed.slice() };
      jrRenderAll();
      toast('走读进度同步失败，已回滚：' + e.message);
    }
  }

  function jrToggleConfirm(id) {
    if (!jr.journey) return;
    if (!jrWritable()) { toast('需要开发者权限才能标记确认'); return; }
    const i = jr.progress.confirmed.indexOf(id);
    if (i >= 0) jr.progress.confirmed.splice(i, 1);
    else {
      jr.progress.confirmed.push(id);
      if (jr.progress.visited.indexOf(id) < 0) jr.progress.visited.push(id);
    }
    jrRenderFlow();
    jrRenderFooter();
    jrRenderTab();
    jrSavePos();
    jrSyncProgress();
  }

  // ---------- 拖拽排序（写 /api/journey/order，拖动后立即提交） ----------
  function jrMoveNode(fromId, toId) {
    if (!jrWritable()) { toast('需要开发者权限才能调整走读顺序'); return false; }
    const from = jrPosOf(fromId);
    const to = jrPosOf(toId);
    if (from < 0 || to < 0 || from === to) return false;
    const prevOrder = jr.order.slice();
    const prevManual = jr.manual;
    jr.order.splice(from, 1);
    jr.order.splice(jrPosOf(toId), 0, fromId);   // 摘掉之后重新定位目标下标（与原型一致）
    jr.manual = true;
    jrRenderAll();
    jrFlushOrder(prevOrder, prevManual);
    toast('顺序已手动调整 · 之后再重新生成会先问是否覆盖');
    return true;
  }

  // ---------- v2.24（§8.4）：恢复 AI 顺序 / 恢复上一次人工顺序 ----------
  // 与拖拽共用同一条保存链路（/api/journey/order-restore），失败回滚到操作前的状态。
  async function jrRestore(to) {
    if (!jrWritable()) { toast('需要开发者权限才能调整走读顺序'); return; }
    if (!state.key || !jr.journey) return;
    const prevOrder = jr.order.slice();
    const prevManual = jr.manual;
    try {
      const r = await api('/api/journey/order-restore', { key: state.key, to });
      // 用服务端返回的顺序重排本地视图
      const byId = {};
      for (const id of prevOrder) byId[id] = true;
      const next = (r && Array.isArray(r.order)) ? r.order.filter(id => byId[id]) : null;
      if (to === 'ai') {
        if (next && next.length) {
          const rest = prevOrder.filter(id => next.indexOf(id) < 0);
          jr.order = next.concat(rest);
        }
        jr.manual = false;
        toast('已恢复 AI 顺序（节点说明未改动）');
      } else {
        const mo = (r && r.manual && Array.isArray(r.manual.order)) ? r.manual.order : [];
        if (mo.length) {
          const rest = prevOrder.filter(id => mo.indexOf(id) < 0);
          jr.order = mo.concat(rest);
        }
        jr.manual = true;
        toast('已恢复到上一次人工顺序');
      }
      // 重新拉一次产物（history / aiOrder 可能有变化，chip 的显隐要跟着变）
      try { await jrLoad(); } catch (e) { /* 拉不到就先用本地状态渲染 */ }
      jrRenderAll();
    } catch (e) {
      jr.order = prevOrder;
      jr.manual = prevManual;
      jrRenderAll();
      toast((e && e.message) || '恢复失败');
    }
  }
  (function bindJrRestore() {
    const a = $('jrRestoreAi');
    if (a) a.addEventListener('click', () => jrRestore('ai'));
    const p = $('jrRestorePrev');
    if (p) p.addEventListener('click', () => jrRestore('prev-manual'));
    // v2.24（§5.2）：降级区是动态渲染的，用事件委托接「只重试这一步」
    const deg = $('jrDegraded');
    if (deg && !deg.dataset.boundRetry) {
      deg.dataset.boundRetry = '1';
      deg.addEventListener('click', (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('[data-jr-retry]') : null;
        if (!btn || btn.disabled) return;
        const stage = btn.getAttribute('data-jr-retry');
        if (!stage) return;
        // 局部重试**不覆盖人工顺序**（局部重试本身就不重排顺序，但保险起见显式声明）
        jrGenerate({ stage, overwriteManual: false, force: true });
      });
    }
  })();

  async function jrFlushOrder(prevOrder, prevManual) {
    if (!jr.journey || !state.key || JR_FIXTURE) return;
    const order = jr.order.slice();
    const seq = ++jrOrderSeq;
    try {
      await api('/api/journey/order', { key: state.key, order });
    } catch (e) {
      if (seq !== jrOrderSeq) return;
      jr.order = prevOrder || jr.order.slice();
      jr.manual = !!prevManual;
      jrRenderAll();
      toast('走读顺序保存失败，已回滚：' + e.message);
    }
  }

  // ---------- 生成（POST /api/journey/generate） ----------
  async function jrGenerate(opts) {
    const generation = reviewGeneration;
    const o = opts || {};
    if (!state.key) { toast('先加载差异，再生成走读旅程'); return; }
    if (!roleAllows('POST /api/journey/generate')) { toast('需要开发者权限才能生成走读旅程'); return; }
    const mr = mrPayload();
    const body = {
      repo: state.repo, base: state.base, target: state.target, key: state.key,
      confirmCost: !!o.confirmCost,
      // MR 模式：必须带 mr（服务端据此把该 MR 的源码拉到本地检出再生成），repo 仍是 MR 逻辑标识。
      // 不带的后果：服务端只能拿 gitlab-mr:<pid>!<iid> 当仓库路径校验 → 400「仓库无效」。
      ...(mr ? { mr } : {}),
      // force：用户点「只生成旅程 / 重新生成」就是要重做一遍。服务端只在「force 且已存在人工顺序」时
      // 返回 needOverwriteConfirm（契约 §6），所以这里必须如实带上 force，覆盖保护才有机会触发。
      force: o.force !== false
    };
    if (o.overwriteManual) body.overwriteManual = true;
    if (o.replaceActive) body.replaceActive = true;   // v2.15.4：用户选择「停掉旧任务再生成」
    // v2.24（设计 §5.2）：按阶段重试 —— 只重跑坏掉的那一段，不整份重来。
    // 空 = 完整生成（与旧行为完全一致）。
    if (o.stage) body.stage = String(o.stage);
    // v2.15.0：分支缺失时用户已选好的方案。旅程是「两次确认」流程（覆盖 → 成本），
    // 后续那次重发必须把方案一起带上，否则会再问一遍分支。
    if (jrKbPlan) body.kbBranchPlan = jrKbPlan;
    try {
      const r = await api('/api/journey/generate', body);
      if (generation !== reviewGeneration) return;
      // v2.15.4：这份评审已有任务在跑 → 让用户决定
      // v2.15.9：跑的是**别的**任务（比如正在生成说明）时，默认「排队等它跑完再生成旅程」——
      // 用户点的是「重新生成旅程」，不该因此把正在跑的说明停掉；真想立刻换，第二按钮仍可停掉。
      if (r && r.activeJob) {
        const other = r.activeJob.type !== 'journey';
        openBusyModal(r.activeJob, {
          replace: () => jrGenerate(Object.assign({}, opts, { replaceActive: true })),
          queue: other ? () => {
            jrSetQueue(r.activeJob.type, o.stage);
            toast('已排队：' + (JOB_TYPE_LABEL[r.activeJob.type] || '当前任务') + '跑完后会自动生成走读旅程（可在抽屉里取消）');
          } : null,
          queueLabel: '等它跑完，再自动生成旅程'
        });
        return;
      }
      // v2.15.0：知识库缺本次待评审分支 → 让用户选，选完带着 kbBranchPlan 重走一遍本函数
      if (r && r.needKbBranch) {
        jrKbPlan = null;                      // 旧方案作废，交给用户重选
        openKbBranchModal(r.needKbBranch, plan => { jrKbPlan = plan; jrGenerate(opts); });
        return;
      }
      // 已有人工顺序：先问「覆盖 / 不覆盖」，覆盖时带 overwriteManual:true 重发
      if (r && r.needOverwriteConfirm) {
        jrOverflowBody = Object.assign({}, body);
        openModal($('jrOverMask'));
        return;
      }
      // 首次生成需要成本确认（由服务端返回 needConfirm，前端给出确认窗）
      if (r && r.needConfirm) {
        jrCostBody = Object.assign({}, body);
        const box = $('jrCostBody');
        if (box) {
          const e = r.estimate || {};
          box.innerHTML = e.fileCount
            ? `<div>改动处：<b>${e.fileCount}</b> 个文件 / <b>${e.totalHunks}</b> 处</div>` +
              `<div>预估输入 <b>${fmtTok(e.totalIn || 0)}</b> token · 预估输出 <b>${fmtTok(e.totalOut || 0)}</b> token</div>` +
              (e.priceNote ? `<div class="hint">${esc(e.priceNote)}</div>` : '')
            : '<div>按改动处数估算：骨架固定 2k 输入 + 每处约 200 输出。</div>';
        }
        openModal($('jrCostMask'));
        return;
      }
      if (r?.noTask) { jrKbPlan = null; toast(r.message); return; }
      if (r && r.jobId) {
        jrKbPlan = null;                      // v2.15.0：已入队，分支方案不再沿用
        toast('已提交：正在生成走读旅程（产物在右侧抽屉里看）');
        if (!jr.open) jrOpen({ silent: true });
        pollJob(r.jobId, '走读旅程');
        return;
      }
      toast('走读旅程任务已提交');
    } catch (e) {
      // v2.15.0：请求失败就丢掉已选分支方案 —— 下次重新点生成应当重新问一遍，而不是沿用旧选择
      jrKbPlan = null;
      toast('生成走读旅程失败：' + e.message);
    }
  }

  // ---------- v2.21.1（阶段八）：说明卡 × 旅程 的统一浮层状态机 ----------
  //
  // 改之前是哪三个定时器在互相触发（设计文档 §11.1 指的就是这段）：
  //   ① 卡出现 350ms 后 → 自动收起旅程（jrCardTimer）
  //   ② 卡离开 250ms 后 → 自动隐藏卡（hideTimer，在 scheduleHide 里）
  //   ③ 卡隐藏 120ms 后 → 自动恢复旅程
  // 结果是：悬停一行 → 卡出现 → 350ms 收旅程 → 卡隐藏 → 120ms 开旅程 → 卡又出现…
  // 用户看到的就是「卡和抽屉一起抖」。
  //
  // 现在的规则（对应设计文档 §11.2）：**只由用户动作驱动，定时器不再互相猜**。
  //   · 悬停改动行      → 只显示卡（card-preview），旅程**不动**
  //   · 点击改动行      → 钉住卡（card-pinned）+ 收起旅程（这是用户的明确意图）
  //   · 关闭钉住的卡    → 旅程**不自动恢复**（避免循环）
  //   · 旅程节点跳转    → 保持卡关闭
  //   · 重新打开旅程    → 只能由用户点「走读旅程」按钮
  const OVERLAY = { state: 'none' };   // none | card-preview | card-pinned | journey-open

  function overlaySet(next) {
    const prev = OVERLAY.state;
    if (prev === next) return;
    OVERLAY.state = next;
  }

  // 卡出现时调用：**不再**安排「350ms 后收旅程」
  function jrOnCardShown() {
    // 只有「用户明确钉住了卡」才收起旅程；悬停预览一律不动旅程
    if (state.pinned && jr.open) {
      overlaySet('card-pinned');
      jr.reopenOnCardHide = false;    // 钉住语义下，卡关掉也不恢复旅程
      jrClose('card');
      return;
    }
    overlaySet('card-preview');
  }

  // 卡隐藏时调用：**不再**自动恢复旅程
  function jrOnCardHidden() {
    clearTimeout(jrCardTimer);
    // 这里刻意什么都不做（旧行为是 120ms 后 jrOpen）。
    // 用户关掉卡之后想要的通常是「继续看代码」，不是「抽屉自己跳回来」。
    jr.reopenOnCardHide = false;
    overlaySet(jr.open ? 'journey-open' : 'none');
  }

  // 用户点开旅程时调用（取代「由卡状态推导」）
  function jrUserOpened() {
    overlaySet('journey-open');
    jr.reopenOnCardHide = false;
  }

  function jrWatchCard() {
    const cardEl = $('card');
    if (!cardEl || typeof MutationObserver !== 'function') return;
    let wasHidden = cardEl.classList.contains('hidden');
    const obs = new MutationObserver(() => {
      const hidden = cardEl.classList.contains('hidden');
      if (hidden === wasHidden) return;
      wasHidden = hidden;
      if (hidden) jrOnCardHidden();
      else jrOnCardShown();
    });
    obs.observe(cardEl, { attributes: true, attributeFilter: ['class'] });
  }

  // ---------- 悬停浮层：为什么现在读这里（fixed 定位，不进 diff） ----------
  function jrTipEl() {
    let tip = $('jrTip');
    if (!tip) {
      tip = document.createElement('div');
      tip.id = 'jrTip';
      tip.className = 'hidden';
      tip.setAttribute('role', 'tooltip');
      document.body.appendChild(tip);
    }
    return tip;
  }
  // 「这一处为什么没有导语」—— 必须按 stats.degraded 分流，归因不能错：
  // order-by-path / partial-order 时根本不存在「模型漏给了它」，整套节点都是服务端按代码顺序生成的，
  // 说成「模型漏给了它」等于让用户去怪模型漏节点，而真正的失败原因是模型输出没解析成顺序。
  function jrWhyMissing(st) {
    const code = st && st.degraded ? String(st.degraded) : '';
    const note = jrNoteText(st);
    if (code === 'order-by-path' || code === 'partial-order') {
      const head = code === 'partial-order'
        ? '这一处的顺序是按代码顺序降级生成的（部分批次排列失败），没有逐处导语'
        : '这一处是按代码顺序降级生成的，没有逐处导语';
      return head + (note ? `；原因：${note}` : '') +
        '；点抽屉右上角「重新生成」重试；若反复失败，多半是模型输出被截断，' +
        '可在设置里换个输出更长的模型或开本地 agent';
    }
    if (code === 'skeleton-invalid') {
      return '本次模型/agent 没有产出逐处导语（顺序也是补齐的：模型给的顺序里没有一个能对上的改动 id）' +
        (note ? `；原因：${note}` : '');
    }
    if (code === 'nodes-missing') return '本次模型/agent 没有产出逐处导语';
    if (code === 'no-llm') return '本次没有配置模型（也没开本地 agent），节点按代码顺序生成，没有逐处导语';
    return '这个节点是服务端补齐的（模型漏给了它）';
  }

  function jrShowTip(el) {
    const id = el && el.dataset ? el.dataset.jrId : '';
    if (!id) return;
    const meta = jrMeta(id);
    const tip = jrTipEl();
    if (!String(meta.why || '').trim()) {
      // v2.15.8：不编造理由，但也不能静默 —— 明确告诉用户「这一处没有导语 + 为什么 + 怎么补」
      const st = (jr.journey && jr.journey.stats) || {};
      const whyNot = jrWhyMissing(st);
      // 归因文案里已经带行动建议的（按代码顺序降级那支），不要再叠一句「重新生成」造成重复
      const tail = whyNot.indexOf('重新生成') >= 0 ? '。' : '；点抽屉右上角「重新生成」可再试一次。';
      tip.innerHTML = `<b>这一处没有「为什么现在读这里」</b>${esc(whyNot)}${esc(tail)}`;
    } else {
      tip.innerHTML = `<b>为什么现在读这里 · ${esc(meta.m)}</b>${esc(meta.why)}`;
    }
    tip.classList.remove('hidden');
    const r = el.getBoundingClientRect();
    const w = tip.offsetWidth || 280;
    const h = tip.offsetHeight || 60;
    let left = r.left - w - 10;                       // 抽屉在右侧：浮层出现在节点左边
    if (left < 8) left = Math.min(window.innerWidth - w - 8, r.left + 8);
    let top = r.top + r.height / 2 - h / 2;
    top = Math.max(8, Math.min(window.innerHeight - h - 8, top));
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }
  function jrHideTip() {
    const tip = $('jrTip');
    if (tip) tip.classList.add('hidden');
  }

  // ---------- 入口可用性（走既有 syncActionAvailability：viewer 不可点） ----------
  function syncJourneyTitle() {
    const route = 'POST /api/journey/generate';
    const title = roleAllows(route) ? journeyDefaultTitle : roleDenyTitle(route);
    $('btnJourney').title = settingsCache && !usableTools().length
      ? title + '\n未配置模型/agent，将按本地规则生成（无逐处说明/知识点质量受限）' : title;
  }

  function jrSyncAvailability() {
    const hasKey = !!state.key;
    syncRatingButton();
    // v2.25：MR 评审也能生成走读旅程了 —— /api/journey/generate 新增 mr 分支：
    // 服务端把该 MR 的源码拉到本地检出再走原有旅程流程，key 仍用这份 MR 产物的 key。
    // 之前三个入口统一 !state.mr 是「服务端没有 mr 分支、点了必吃 400」的临时禁用，现已不成立。
    setActionAvail('btnJourney', hasKey, 'POST /api/journey/generate');
    syncJourneyTitle();
    setActionAvail('jrMissing', hasKey, 'POST /api/journey/generate');
    setActionAvail('jrRegen', hasKey, 'POST /api/journey/generate');
    const emptyGen = $('jrEmptyGen');
    if (emptyGen) setActionAvail('jrEmptyGen', hasKey, 'POST /api/journey/generate');
    const prev = $('jrPrev');
    const next = $('jrNext');
    if (prev) prev.disabled = jrPosOf(jr.cur) <= 0 || !jr.order.length;
    if (next) next.disabled = !jr.order.length || jrPosOf(jr.cur) >= jr.order.length - 1;
  }

  // ---------- 事件绑定 ----------
  function jrBind() {
    if (!$('jrDrawer')) return;

    // 入口标签 / 收起 / 上一步下一步 / 缩放
    // v2.21.1：用户点开旅程是**明确的用户意图** —— 进入 journey-open，
    // 之后卡的出现/消失都不再影响它（旧逻辑会 350ms 后把它收掉）。
    // v2.33.1：入口统一走 jrRequestOpen（幂等 + 自愈）。用户点了就是明确的用户意图，
    // 所以带 by:'user'；已打开时它会静默成功，不会把抽屉重新打开一遍（不闪）。
    $('jrTab').addEventListener('click', () => { jrRequestOpen({ by: 'user' }); });
    // v2.21.2：打开独立总览页（设计 §7.5.1 —— 大画布承载完整讲解，抽屉只做导航）
    const fullBtn = $('jrOpenFull');
    if (fullBtn) fullBtn.addEventListener('click', () => {
      if (!state.key) { toast('先打开一份评审'); return; }
      window.open('/journey-overview.html?key=' + encodeURIComponent(state.key), '_blank');
    });
    $('jrClose').addEventListener('click', () => jrClose());
    $('jrPrev').addEventListener('click', () => jrStep(-1));
    $('jrNext').addEventListener('click', () => jrStep(1));
    $('jrZoomIn').addEventListener('click', () => { jr.tier = Math.max(0, jr.tier - 1); jrRenderFlow(); jrSavePos(); });
    $('jrZoomOut').addEventListener('click', () => { jr.tier = Math.min(3, jr.tier + 1); jrRenderFlow(); jrSavePos(); });
    $('jrZoomFit').addEventListener('click', () => {
      jr.tier = 3;
      jrRenderFlow();
      jrSavePos();
      toast('已切到概览：每个点 = 一处改动，点一下跳过去');
    });
    $('jrMissing').addEventListener('click', () => jrGenerate({ stage: 'missing' }));
    $('jrRegen').addEventListener('click', () => jrGenerate({}));
    $('jrBody').addEventListener('scroll', () => {
      if (Date.now() < jr.restoringUntil) return;   // 恢复位置的中间帧不记
      const body = $('jrBody');
      if (body) jr.scrollTop = body.scrollTop;
      jrSavePosSoon();
    }, { passive: true });
    ['jrDesignSect', 'jrKnowSect', 'jrModSect', 'jrFlowSect'].forEach(id => {
      const el = $(id);
      if (el) el.addEventListener('toggle', jrSavePosSoon);
    });

    // 抽屉内统一委托：节点 / 点阵 / 确认 / 知识点 / 模块 / 筛选
    $('jrDrawer').addEventListener('click', e => {
      const t = e.target;
      if (!t || !t.closest) return;
      const okBtn = t.closest('.jr-ok');
      if (okBtn) {
        e.stopPropagation();
        const node = okBtn.closest('.jr-node');
        if (node) jrToggleConfirm(node.dataset.jrId);
        return;
      }
      const know = t.closest('[data-jr-know]');
      if (know) { jrOpenKnowledge(Number(know.dataset.jrKnow)); return; }
      // 设计区块里的「前 3 步 / 后 3 步 / 跳转条目」：点了就走到那一步（与点节点同一套逻辑）
      const desGo = t.closest('[data-jr-design-go]');
      if (desGo) { jrGo(desGo.dataset.jrDesignGo); return; }
      const modBtn = t.closest('[data-jr-modbtn]');
      if (modBtn) { jrOpenModule(modBtn.dataset.jrModbtn); return; }
      const modRow = t.closest('[data-jr-mod]');
      if (modRow) { jrOpenModule(modRow.dataset.jrMod); return; }
      const chip = t.closest('#jrKindChips button');
      if (chip) {
        jr.kind = chip.dataset.jrKind || 'all';
        jrRenderChips();
        jrRenderFlow();
        jrSavePos();
        return;
      }
      const dot = t.closest('.jr-hdot');
      if (dot) { jrGo(dot.dataset.jrId); return; }
      const node = t.closest('.jr-node');
      if (node) { jrGo(node.dataset.jrId); return; }
    });

    // 悬停浮层（只在走读顺序区里）
    const flow = $('jrFlow');
    flow.addEventListener('mouseover', e => {
      const el = e.target.closest ? (e.target.closest('.jr-node') || e.target.closest('.jr-hdot')) : null;
      if (el) jrShowTip(el);
    });
    flow.addEventListener('mouseout', e => {
      const el = e.target.closest ? (e.target.closest('.jr-node') || e.target.closest('.jr-hdot')) : null;
      if (el) jrHideTip();
    });
    flow.addEventListener('focusin', e => {
      const el = e.target.closest ? (e.target.closest('.jr-node') || e.target.closest('.jr-hdot')) : null;
      if (el) jrShowTip(el);
    });
    flow.addEventListener('focusout', jrHideTip);

    // 拖拽排序（HTML5 draggable，440px 宽下也够用）
    flow.addEventListener('dragstart', e => {
      const node = e.target.closest ? e.target.closest('.jr-node') : null;
      if (!node) return;
      if (!jrWritable()) { e.preventDefault(); return; }   // 只读角色不发起拖拽
      jrDragId = node.dataset.jrId || null;
      node.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', jrDragId || ''); } catch (err) { /* 某些浏览器限制，忽略 */ }
      }
    });
    flow.addEventListener('dragend', () => {
      jrDragId = null;
      flow.querySelectorAll('.jr-node').forEach(n => n.classList.remove('dragging', 'dropt'));
    });
    flow.addEventListener('dragover', e => {
      const node = e.target.closest ? e.target.closest('.jr-node') : null;
      if (!node || !jrDragId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      flow.querySelectorAll('.jr-node').forEach(n => {
        n.classList.toggle('dropt', n === node && n.dataset.jrId !== jrDragId);
      });
    });
    flow.addEventListener('dragleave', e => {
      const node = e.target.closest ? e.target.closest('.jr-node') : null;
      if (node) node.classList.remove('dropt');
    });
    flow.addEventListener('drop', e => {
      const node = e.target.closest ? e.target.closest('.jr-node') : null;
      if (!node || !jrDragId) return;
      e.preventDefault();
      const fromId = jrDragId;
      const toId = node.dataset.jrId;
      flow.querySelectorAll('.jr-node').forEach(n => n.classList.remove('dropt'));
      jrDragId = null;
      if (fromId && toId && fromId !== toId) jrMoveNode(fromId, toId);
    });

    // 两个内容弹窗的关闭与跳转
    $('jrKnowClose').addEventListener('click', () => closeModal($('jrKnowMask')));
    $('jrModClose').addEventListener('click', () => closeModal($('jrModMask')));
    $('jrModBody').addEventListener('click', e => {
      const point = e.target.closest ? e.target.closest('[data-jr-jump]') : null;
      if (!point) return;
      const id = point.dataset.jrJump;
      closeModal($('jrModMask'));
      jrGo(id);
    });

    // 覆盖确认 / 成本确认
    $('jrOverYes').addEventListener('click', () => {
      closeModal($('jrOverMask'));
      const body = jrOverflowBody || {};
      jrOverflowBody = null;
      jrGenerate({ ...body, overwriteManual: true, force: true });
    });
    $('jrOverNo').addEventListener('click', () => {
      closeModal($('jrOverMask'));
      jrOverflowBody = null;
      jrKbPlan = null;   // v2.15.0：本次不生成，已选的分支方案一并作废
      toast('已取消：不覆盖则本次不生成');
    });
    $('jrCostYes').addEventListener('click', () => {
      closeModal($('jrCostMask'));
      const body = jrCostBody || {};
      jrCostBody = null;
      jrGenerate({ ...body, confirmCost: true, force: true });
    });
    $('jrCostNo').addEventListener('click', () => {
      closeModal($('jrCostMask'));
      jrCostBody = null;
      jrKbPlan = null;   // v2.15.0：取消生成，别把这次的分支选择带到下一次
    });

    // 评审栏「只生成旅程」
    $('btnJourney').addEventListener('click', () => jrGenerate({}));

    // 点 diff 空白处收起抽屉（改动行 / 按钮 / 链接上的点击不算空白，它们有自己的语义）
    document.addEventListener('click', e => {
      if (!jr.open) return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#jrRail')) return;
      if (t.closest('#diffView')) {
        // 改动行 / 按钮 / 链接 / 文件标题都有各自的语义，不算「空白」；其余（块的留白、块间距、区域边距）都收起
        if (t.closest('tr[data-hunk-id], tr.expand-row, button, a, input, textarea, select, summary, .file-title')) return;
        jrClose('outside');
      }
    });

    // 键盘：Esc 收起抽屉；↑/↓ 换步；Enter 打开当前节点。
    // 用 capture 抢在既有「Esc 关最上层浮层」之前判断上层是否还有弹窗 / 说明卡，避免一次 Esc 连关两层。
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (!jr.open) return;
        if (jrLayerAbove()) return;      // 先关上层
        jrClose('esc');
        return;
      }
      if (!jr.open) return;
      if (modalStack.length) return;     // 有弹窗时方向键留给弹窗
      if (isTypingTarget(e.target)) return;
      // 焦点在文件树里时方向键归树用（选行 / 展开目录），抽屉不抢（与 v2.13.0 的 j/k 让路同一个道理）
      if (e.target && e.target.closest && e.target.closest('#fileTree')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
      if (e.key === 'Enter') {
        const ae = document.activeElement;
        const inDrawer = !!(ae && ae.closest && ae.closest('#jrDrawer'));
        if (!inDrawer || ae.closest('.jr-head-acts') || ae.closest('.jr-head-row button')) return; // 工具条与标题旁的按钮保留原生回车操作
        if (!jr.cur) return;
        e.preventDefault();
        jrGo(jr.cur);
        return;
      }
      e.preventDefault();                // 注意：不用 j/k（已被 diff 与文件树占用）
      jrStep(e.key === 'ArrowDown' ? 1 : -1);
    }, true);

    jrWatchCard();
    jrRenderTab();
  }

  // 上层是否还有该先关的东西（弹窗 / 说明卡 / 划词卡 / 行内评论）
  function jrLayerAbove() {
    if (document.querySelector('.mask:not(.hidden)')) return true;
    const cardEl = $('card');
    if (cardEl && !cardEl.classList.contains('hidden')) return true;
    const ic = $('icBox');
    if (ic && !ic.classList.contains('hidden')) return true;
    const sel = $('selCard');
    if (sel && !sel.classList.contains('hidden')) return true;
    return false;
  }

  // 产物刷新后重新读一次旅程：生成任务跑完（pollJob → refreshStore）抽屉内容自动更新
  function jrOnStoreReady() {
    if (!jrHasKey()) {
      jr.journey = null;
      jr.order = [];
      jr.cur = null;
      jrRenderAll();
      return;
    }
    jrLoad({ quiet: true });
  }

  // v2.33.1：稳定的程序化入口 —— 不依赖任何「可见」元素。
  // `#jrTab` 在抽屉打开时是 display:none（styles.css:1677），所以「打开旅程」不能靠点它。
  // 页面内其他入口、快捷键与 UI 测试统一用这个 API，就不会再出现
  // 「先查 hidden 再点按钮」这种会撞上自动恢复（jrMaybeAutoOpen）的写法。
  function jrExposeEntry() {
    const api = {
      // 幂等：已打开 → 静默成功；状态/界面不一致 → 自愈；未打开 → 打开
      open(opts) { return jrRequestOpen(opts); },
      close(reason) { jrClose(reason || 'api'); return { ok: !jrIsOpen(), open: false }; },
      toggle(opts) {
        if (jrIsOpen()) { jrClose('api'); return { ok: true, open: false, already: false, changed: true, reason: '' }; }
        return jrRequestOpen(opts);
      },
      // 判断以「界面真的打开」为准，不看应用内部状态
      isOpen() { return jrIsOpen(); }
    };
    try { window.ArgusJourney = api; } catch (e) { /* 极端环境忽略 */ }
  }
  jrExposeEntry();

  jrBind();
  // 首屏先恢复一次位置记忆（刷新后抽屉如果上次是展开的，会在数据到位后自动展开）
  jrApplyPos();
  jrRenderAll();
  if (JR_FIXTURE) jrLoad({ quiet: true });

  // ---------- 启动 ----------
  // v2.5：最前面先问 /api/site/config —— 站点工作目录没定时强制引导，且必须发生在登录（账号表在 dataDir 里）之前。
  // 接口报错 / 旧后端 → initSite 降级为「已配置」，绝不会卡死页面。
  (async function bootstrap() {
    const siteReady = await initSite();
    // 折叠最先接线：它只依赖静态 DOM，放在最前面可避免后续初始化异常导致按钮失效
    initFolds();
    initVersionBadge();                       // 顶栏版本徽标 + 前后端版本一致性检查（不阻塞启动）
    setSrc(state.src, { persist: false });   // v2.4：恢复上次选择的仓库来源（本地目录 / Git 地址）
    // 初始化视图模式
    setViewMode(state.viewMode);
    if (state.useKb) $('kbToggle').checked = true;
    bindSelection();          // 划词分析：只绑一次
    refreshAgentBadge();
    initGitlab();             // GitLab 已配置时显示「GitLab MR」入口
    refreshModelCount();      // 多模型并行可用性
    if (!siteReady) return;   // 引导未完成：不要触发登录 / 恢复状态，选完会 reload
    initAuth().then(async (loggedIn) => {
      const link = parseDeepLink();
      // v2.20.4：未登录 + 从 GitLab 深链进来 → **照样把这一份评审打开**（只读）。
      // 用户原话：「通过 gitlab 深链点进平台的，只能看当前项目的」。
      // 这里不 return：让他先看到内容，再决定要不要登录操作。
      if (loggedIn === false) {
        if (link) {
          await openDeepLink(link);
          applyReadonlyGuest();      // 只读：藏起写入口 + 顶部说明
        }
        return;
      }
      // v2.18：组合要等登录态与设置就绪 —— 可见集合按账号算，种子要读主模型 id。
      // 顺序：加载 → （首次）自动种一个默认组合 → 重画两个入口与工具条徽章。
      await loadPresets();
      await seedDefaultPreset();
      refreshPresetPickers();
      // 深链优先于「上次打开的」（它更明确）；没有深链才恢复上次状态
      if (link) await openDeepLink(link); else restoreState();
      if (loggedIn !== false && state.user && state.user.username !== 'local') {
        // 已登录：深链打开的那份评审同样可以操作，不做只读限制
        document.body.classList.remove('readonly-guest');
      }
    });
  })();
})();
