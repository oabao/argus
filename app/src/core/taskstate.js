// core/taskstate.js —— 「任务状态管理规范」的确定性实现（docs/任务状态管理规范.md）
//
// 定位：本模块是**纯逻辑**（零 IO、零依赖、无副作用），只做三件事：
//   ① 调度决策：新提交到达时，旧任务该不该停、停哪些、等多久、超时怎么兜底（规范第一章）；
//   ② 范围判定：本轮到底该处理哪些改动，过滤后为空算哪种状态（规范第二章）；
//   ③ 状态与结论：说明侧 / 检查侧 / 合并状态的推导，以及 MR 评论该写哪一句（规范第三章）。
// 路由层（http/api.js）、触发层（trigger/trigger.js）与测试只调用这里的函数，
// 不各自写一遍判断 —— 规范里「代码与本文件不一致即为缺陷」，前提是只有一份实现。
//
// 为什么单独成模块而不是塞进 api.js：
//   · api.js 已 4500 行，状态判定埋在 webhook 分支里就无法单测（用户痛点：这类缺陷
//     「只在推新提交这条路」上出现，最难发现）；
//   · 调度与状态是同一份规范的两半：抢占（第一章）决定「谁是当前 run」，
//     完成判定（第三章）决定「当前版本能不能算完成」，两者必须共享「当前目标版本」这个概念。
//
// 铁律（对应规范第七章，逐条落在下面的函数上）：
//   1 抢占而非排队 ……………………………… preemptDecision
//   2/3 已落盘内容重新归类（不因刚生成过免检）…… sideFacts（rebuildIds 一票否决）
//   4 等待退出 + 超时标 abandoned ……………… preemptDecision / queue.abandon
//   5 同一评审同一时刻只有一个有效 run ………… runIsCurrent
//   6 先过滤，用过滤后的集合判定 ………………… scopeVerdict + sideFacts(keptIds)
//   7 过滤后为空不建任务、写「无需评审」 ……… scopeVerdict
//   8 说明与检查的重建范围分别计算 …………… judge 里两侧各自 sideFacts
//   9 产物携带来源版本 ………………………… runSnapshot / sideFacts 的 sourceHeadSha
//   10 旧 run 不得覆盖新 run …………………… runIsCurrent（写入隔离）
//   11 「已完成」由产物适用于当前版本证明 ……… judge 的 8 个充分条件
//   12/13 执行与发布分离、不确定不写已完成 ……… judge 的 execution/publication
'use strict';

// ---------------------------------------------------------------------------
// 一、状态词表（规范 3.1）
// ---------------------------------------------------------------------------
const STATE = Object.freeze({
  IDLE: 'idle',
  QUEUED: 'queued',
  RUNNING: 'running',
  PREEMPTING: 'preempting',
  COMPLETED: 'completed',
  COMPLETED_WITH_SKIPS: 'completed_with_skips',
  COMPLETED_NO_CHANGES: 'completed_no_changes',
  PARTIALLY_FAILED: 'partially_failed',
  CANCELED: 'canceled',
  ABANDONED: 'abandoned',
  BLOCKED: 'blocked'
});

const ALL_STATES = Object.freeze([
  STATE.IDLE, STATE.QUEUED, STATE.RUNNING, STATE.PREEMPTING,
  STATE.COMPLETED, STATE.COMPLETED_WITH_SKIPS, STATE.COMPLETED_NO_CHANGES,
  STATE.PARTIALLY_FAILED, STATE.CANCELED, STATE.ABANDONED, STATE.BLOCKED
]);

// 未终结的状态：只要存在其中之一，当前版本就不算完成（规范 3.3 第 4 条）
const ACTIVE_STATES = Object.freeze([STATE.QUEUED, STATE.RUNNING, STATE.PREEMPTING]);
// 「没有可评审内容」的两个终态：都不建任务（规范 2.3）
const NO_TASK_STATES = Object.freeze([STATE.COMPLETED_WITH_SKIPS, STATE.COMPLETED_NO_CHANGES]);
// 「执行」与「发布」是两个维度（规范 5.3），不得合并成一个字段
const EXECUTION_STATES = Object.freeze(['completed', 'failed', 'canceled', 'abandoned']);
const PUBLICATION_STATES = Object.freeze(['done', 'pending', 'failed']);

// 状态含义（3.1 表）—— 与结论文案（3.4 表）分开：前者说明「是什么」，后者是「写给用户看的那句话」
const STATE_TEXT = Object.freeze({
  idle: '无目标版本，无任务',
  queued: '有目标版本，尚未开始',
  running: '有任务正在处理当前目标版本',
  preempting: '已发起停止旧任务，等待其退出',
  completed: '当前目标版本全部完成，无失败无遗漏',
  completed_with_skips: '当前目标版本已完成，存在明确的跳过项',
  completed_no_changes: '没有可评审的代码改动',
  partially_failed: '部分完成，部分失败',
  canceled: '被用户明确取消且未重启',
  abandoned: '停止超时未退出，被新任务取代',
  blocked: '权限 / 仓库 / 配置原因无法继续'
});

// 队列/任务状态 → 状态机状态。队列只有 pending/running/done/failed/canceled，
// 状态机多了 preempting/abandoned，映射集中在这里（别在调用点各写一份）。
function stateFromTask(job) {
  if (!job) return STATE.IDLE;
  const st = String(job.status || '');
  if (job.abandoned) return STATE.ABANDONED;
  if (st === 'pending') return STATE.QUEUED;
  if (st === 'running') return job.canceled ? STATE.CANCELED : STATE.RUNNING;
  if (st === 'canceled') return STATE.CANCELED;
  if (st === 'abandoned') return STATE.ABANDONED;
  if (st === 'failed') return STATE.PARTIALLY_FAILED;
  return STATE.COMPLETED;   // done
}

// ---------------------------------------------------------------------------
// 二、结论文案（规范 3.4）
// ---------------------------------------------------------------------------
/** 数字兜底：文案里的计数只接受非负整数，避免出现「NaN 处失败」。 */
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 状态 → MR 评论里的结论句（严格照抄规范 3.4 表，不做润色）。
 * @param {string} state 状态机状态
 * @param {object} [opts]
 *   opts.skippedCount 按规则未处理的文件数（completed_with_skips）
 *   opts.failedCount  失败处数（partially_failed）
 *   opts.reason       blocked 的原因
 * @returns {string} 一句结论（不含链接/进度等装饰，装饰留给 backlink.noteBody）
 */
function conclusionText(state, opts) {
  const o = opts || {};
  switch (String(state || '')) {
    case STATE.RUNNING: return '正在评审（当前版本）';
    case STATE.PREEMPTING: return '检测到新提交，正在切换到最新版本';
    case STATE.COMPLETED: return '已完成';
    case STATE.COMPLETED_WITH_SKIPS: return `已完成（另有 ${num(o.skippedCount)} 个文件按规则未处理）`;
    case STATE.COMPLETED_NO_CHANGES: return '本次没有可评审的代码改动';
    case STATE.PARTIALLY_FAILED: return `部分完成，${num(o.failedCount)} 处失败`;
    case STATE.CANCELED: return '已取消，当前版本未完成';
    case STATE.ABANDONED: return '上一轮未能正常退出，已由新一轮取代';
    case STATE.BLOCKED: return `无法完成：${String(o.reason || '原因未知').slice(0, 200)}`;
    case STATE.QUEUED: return '正在评审（当前版本）';   // 3.4 未单列 queued：按「不确定 → 正在处理」处理
    case STATE.IDLE: return '状态未知（当前还没有目标版本）';   // 3.4 末句：不确定时不得写「已完成」
    default: return '状态未知';
  }
}

/** 状态是否属于「已完成」族（评论可以显示 ✅；其余一律不得显示已完成 —— 铁律 13）。 */
function isCompletedState(state) {
  return [STATE.COMPLETED, STATE.COMPLETED_WITH_SKIPS, STATE.COMPLETED_NO_CHANGES].includes(String(state || ''));
}

// ---------------------------------------------------------------------------
// 三、说明 / 检查 / 合并状态（规范 3.2）
// ---------------------------------------------------------------------------
/**
 * 合并两侧状态。
 * 优先级（与规范 3.2 文字一一对应）：
 *   blocked > preempting > running > queued > partially_failed >
 *   （两侧均终态）completed 族（有任一侧 completed_with_skips 则合并为 completed_with_skips）
 * 任一侧为 canceled / abandoned 而另一侧已完成 → 仍然是「未完成」：canceled/abandoned 原样透出，
 * 不得因为另一半完成就说整体完成（铁律 13：不确定不写已完成）。
 * @param {string} left  说明侧状态
 * @param {string} right 检查侧状态
 * @returns {string} overallState
 */
function mergeOverall(left, right) {
  const sides = [String(left || ''), String(right || '')];
  if (sides.includes(STATE.BLOCKED)) return STATE.BLOCKED;
  if (sides.includes(STATE.PREEMPTING)) return STATE.PREEMPTING;
  if (sides.includes(STATE.RUNNING)) return STATE.RUNNING;
  if (sides.includes(STATE.QUEUED)) return STATE.QUEUED;
  if (sides.includes(STATE.PARTIALLY_FAILED)) return STATE.PARTIALLY_FAILED;
  const has = (s) => sides.includes(s);
  if (has(STATE.ABANDONED)) return STATE.ABANDONED;
  if (has(STATE.CANCELED)) return STATE.CANCELED;
  if (has(STATE.IDLE)) return has(STATE.COMPLETED_WITH_SKIPS) ? STATE.COMPLETED_WITH_SKIPS : STATE.COMPLETED;
  if (has(STATE.COMPLETED_NO_CHANGES)) {
    // 一侧「没有改动」另一侧「完成了」在语义上矛盾（同一份 diff 不可能一半有改动一半没有）；
    // 出现时按更保守的那一项：有跳过 → with_skips，否则 no_changes
    return has(STATE.COMPLETED) ? STATE.COMPLETED : STATE.COMPLETED_NO_CHANGES;
  }
  if (has(STATE.COMPLETED_WITH_SKIPS)) return STATE.COMPLETED_WITH_SKIPS;
  return STATE.COMPLETED;
}

// ---------------------------------------------------------------------------
// 四、范围判定（规范 2.3 / 铁律 6、7）
// ---------------------------------------------------------------------------
// 「这个文件本来就不需要评审吗」—— 只为了区分「按规则跳过」与「规则配错了把代码也吞了」。
// 用 pathfilter 的同一份判据（不许在这里另写一套后缀表：两处一旦漂移，评论就开始说假话）。
const { isNonCodePath } = require('./pathfilter');

/** 过滤规则的可读描述（写进评论，让用户知道是哪条规则跳过的）。 */
function skipRuleText(opts) {
  const o = opts || {};
  const dirs = Array.isArray(o.skipDirs) ? o.skipDirs.filter(Boolean) : [];
  const parts = [];
  if (dirs.length) parts.push(`跳过目录：${dirs.join('、')}`);
  if (o.skipNonCode) parts.push('跳过文档类文件');
  return parts.join('；') || '未配置过滤规则';
}

/**
 * 本轮「该不该建任务」（规范 2.3 的四种情形，判定顺序固定：先解析 → 再过滤 → 用过滤后集合判定）。
 * @param {object} input
 *   input.rawFiles      原始 diff 解析出的文件（**过滤前**，含被跳过的）
 *   input.keptFiles     应用跳过规则后剩下的文件
 *   input.skipped       filterFiles 返回的 skipped 明细 [{path, reason, dir}]
 *   input.skipDirs      生效的跳过目录（用于评论点名规则）
 *   input.skipNonCode   是否跳过文档类
 * @returns {{kind:string, state:string, conclusion:string, skippedCount:number, configSuspicion:boolean}}
 *   kind ∈ 'kept' | 'no_changes' | 'all_skipped'
 *   configSuspicion=true 表示「过滤规则命中了全部**本可评审的**文件」，评论必须点名配置
 *   （规范 2.3 第四行的硬要求；此时状态按第六章取 completed_with_skips —— 见下方注释）
 */
function scopeVerdict(input) {
  const i = input || {};
  const rawFiles = Array.isArray(i.rawFiles) ? i.rawFiles : [];
  const keptFiles = Array.isArray(i.keptFiles) ? i.keptFiles : [];
  const skipped = Array.isArray(i.skipped) ? i.skipped : [];

  // ① 原始 diff 本身为空 → 没有可评审的代码改动
  if (!rawFiles.length) {
    return {
      kind: 'no_changes', state: STATE.COMPLETED_NO_CHANGES, skippedCount: 0, configSuspicion: false,
      conclusion: conclusionText(STATE.COMPLETED_NO_CHANGES)
    };
  }
  // ② 过滤后仍有东西 → 正常评审（部分跳过在评论里如实列出，见 skippedNote）
  if (keptFiles.length) {
    return { kind: 'kept', state: STATE.QUEUED, skippedCount: skipped.length, configSuspicion: false, conclusion: '' };
  }
  // ③ 过滤后为空、原始 diff 非空 → 全部落在跳过范围
  // 判「疑似配置错误」：有文件被「跳过目录」命中，且**这些文件里没有一个是文档类**。
  // 为什么这么判：docs/*.md 被跳过是正常规则（本来就不评审文档）；但如果被跳过的是 .go/.js
  // 这类代码文件，那多半是 skipDirs 填宽了 —— 这时候必须点名，否则一个配错的规则会静默地
  // 把所有改动都吞掉，用户只看到「无需评审」，永远等不到结论（规范 2.3 第四行要的就是这个）。
  const dirSkipped = skipped.filter(s => s && s.reason === 'dir');
  const nonCodeSkipped = skipped.filter(s => s && s.reason === 'noncode');
  const dirOnlyCode = dirSkipped.filter(s => !isNonCodePath(s && s.path));
  const configSuspicion = dirOnlyCode.length > 0 && nonCodeSkipped.length === 0;
  const rule = skipRuleText({ skipDirs: i.skipDirs, skipNonCode: i.skipNonCode });
  // 状态取值：第六章「if 过滤后为空: return completed_with_skips」是完成判定的唯一流程，
  // 2.3 第四行写的「同上状态」与该流程冲突（原始 diff 非空 ≠ 没有改动），此处以第六章为准，
  // 但评论必须点名配置原因 —— 那才是 2.3 第四行真正要的东西。
  // 2.3 第一行与第四行并不互斥：「全部落在跳过范围」是事实，「疑似配置错误」是它对用户的含义。
  // 所以疑似配置错误时**两句都写** —— 少写「无需评审」会让用户以为评审失败了；
  // 少写「请检查跳过目录配置」会让一个配错的规则静默地把所有改动都吞掉（最危险的那种静默）。
  const base = `本次改动共 ${rawFiles.length} 个文件，全部位于跳过范围（规则：${rule}），无需评审`;
  const conclusion = configSuspicion
    ? `${base}。评审范围为空，原因：过滤规则命中了全部文件，请检查跳过目录配置`
    : base;
  return {
    kind: 'all_skipped', state: STATE.COMPLETED_WITH_SKIPS,
    skippedCount: skipped.length, configSuspicion, conclusion
  };
}

/** 部分跳过时追加在结论后的一句（规范 2.3 第二行「另有 N 个文件因…未处理」）。 */
function skippedNote(skipped, opts) {
  const list = Array.isArray(skipped) ? skipped : [];
  if (!list.length) return '';
  const dirN = list.filter(s => s && s.reason === 'dir').length;
  const ncN = list.length - dirN;
  const why = [];
  if (dirN) why.push('跳过目录');
  if (ncN) why.push('跳过文档');
  return `另有 ${list.length} 个文件因「${why.join('」「')}」未处理（规则：${skipRuleText(opts)}）`;
}

// ---------------------------------------------------------------------------
// 五、单侧产物事实（铁律 2、3、7、8、9、11）
// ---------------------------------------------------------------------------
/**
 * 把「某一份结论侧」的产物事实算成可判定的三组：已覆盖 / 缺失 / 来源可证。
 *
 * 三个反直觉但必须守住的口径：
 *  ① **有产物 ≠ 已覆盖**：本次归类判为「需重建」（影响集命中）的锚点，即使产物还在，
 *     也一律算缺失 —— 「上一轮生成过」只说明它曾经成立（铁律 2、3、11）。
 *  ② **没有来源标识 = 来源不明**：`sourceHeadSha` 缺失的产物不得用来证明当前版本已完成（规范 5.1）。
 *     唯一例外是内容指纹可迁移（`migratable`）—— 那种情况产物内容与新版本同一份。
 *  ③ **检查侧「零发现」是合法结果**：判「这处检查过」不能看 findings 数组长度，要看
 *     `findingStates[id]==='fresh'`（detector 每条真正跑完的锚点都会写这个标记）；
 *     处于 `pending` 或 `store.stale` 里的锚点一律算未验证。
 *
 * @param {object} input
 *   input.kind        'explain' | 'check'
 *   input.hunkIds     过滤后应处理的锚点（**必须已过滤** —— 铁律 6）
 *   input.store       评审产物
 *   input.currentHeadSha 当前目标版本（来源比对基准）
 *   input.rebuildIds  本次归类判为需重建的锚点（第二章 ③ / ⑥）
 *   input.migratable  可迁移锚点集合（内容指纹一致，来源可证）
 * @returns {{kind:string, total:number, covered:string[], missing:string[],
 *            sourceOk:string[], sourceUnknown:string[], pending:string[], rebuilt:string[]}}
 */
function sideFacts(input) {
  const i = input || {};
  const kind = i.kind === 'check' ? 'check' : 'explain';
  const ids = Array.isArray(i.hunkIds) ? i.hunkIds.map(String) : [];
  const store = i.store || {};
  const head = String(i.currentHeadSha || '');
  const rebuild = new Set((i.rebuildIds || []).map(String));
  const migratable = new Set((i.migratable || []).map(String));
  const findingStates = store.findingStates || {};
  const stale = store.stale || {};

  const covered = [], missing = [], pending = [], rebuilt = [];
  const srcOf = new Map();          // id -> 产物自带的来源版本（可能是空串）

  for (const id of ids) {
    // ① 本次归类要求重建 → 一定算缺失（哪怕产物还在）
    if (rebuild.has(id)) { rebuilt.push(id); missing.push(id); continue; }
    let has = false;
    let src = '';
    if (kind === 'explain') {
      const h = (store.hunks || {})[id];
      has = !!(h && String(h.body || '').trim());
      src = String((h && h.sourceHeadSha) || '');
    } else {
      const st = String(findingStates[id] || '');
      const marked = st === 'fresh' || st === 'reused-unchanged' || st === 'reused-no-dependency';
      const arr = (store.findings || {})[id];
      // 判据优先看「标记」：零发现也是合法结果（detector 不写空数组，光看数组长度会把
      // 「检查过且干净」误判成「没检查」）。老产物没有该标记时才退回看数组。
      const legacy = !findingStates[id] && Array.isArray(arr) && arr.length > 0;
      has = marked || legacy;
      const first = Array.isArray(arr) && arr.length ? arr[0] : null;
      src = String((first && first.sourceHeadSha) || '');
      // 过时 / 尚未重新验证 → 不算已处理的产物
      if (st === 'pending' || stale[id]) has = false;
    }
    if (!has) { pending.push(id); missing.push(id); continue; }
    covered.push(id);
    srcOf.set(id, src);
  }

  // ② 来源可证：显式同版本（产物自带 sourceHeadSha）或内容指纹可迁移。
  //    整侧都自带来源时逐条比；一条都没有（老产物）时才退回「本轮 run 记在 meta 上的版本」——
  //    只用 meta 兜底是危险的（后一次运行会把 meta 刷成新版本，旧产物就"凭空"对上了），
  //    所以只要有任何一条自带来源，就一律按逐条比，缺来源的那些记为来源不明（规范 5.1）。
  const metaSrc = String((kind === 'explain' ? store.meta && store.meta.headSha : store.meta && store.meta.findingsHeadSha)
    || (store.meta && store.meta.headSha) || '');
  const anyExplicit = covered.some(id => !!srcOf.get(id));
  const sourceOk = [], sourceUnknown = [];
  for (const id of covered) {
    const src = srcOf.get(id) || (anyExplicit ? '' : metaSrc);
    if (head && src && src === head) sourceOk.push(id);
    else if (migratable.has(id)) sourceOk.push(id);
    else sourceUnknown.push(id);
  }
  return { kind, total: ids.length, covered, missing, sourceOk, sourceUnknown, pending, rebuilt };
}

/**
 * 单侧状态（说明侧 / 检查侧各自算，绝不共用一份集合 —— 铁律 8）。
 * @param {object} input
 *   input.facts        sideFacts 的结果
 *   input.taskStates   该侧任务的当前状态（'queued'|'running'|'preempting'|'canceled'|'failed'|'abandoned'）
 *   input.skippedCount 该侧因规则跳过、不做处理的锚点数
 *   input.blockedReason 非空 = 该侧因权限/仓库/配置无法继续
 *   input.forceRunning true = 调用方明确知道该侧任务正在跑（webhook 抢先时用）
 */
function sideState(input) {
  const i = input || {};
  const facts = i.facts || { total: 0, covered: [], missing: [], sourceOk: [], sourceUnknown: [] };
  const tasks = (i.taskStates || []).map(String);
  if (i.blockedReason) return STATE.BLOCKED;
  if (tasks.includes(STATE.PREEMPTING)) return STATE.PREEMPTING;
  if (tasks.includes(STATE.RUNNING)) return STATE.RUNNING;
  if (tasks.includes(STATE.QUEUED)) return STATE.QUEUED;
  if (tasks.includes(STATE.PARTIALLY_FAILED)) return STATE.PARTIALLY_FAILED;
  const skippedN = num(i.skippedCount);
  // 最后一次执行是「被取消 / 被放弃」，而这一侧仍有没做完的活 → 如实说未完成。
  // 不能落到 queued：queued 会让人以为「等一会儿就好了」，而实际上没人会再去跑它（3.1 / 3.4）。
  if (facts.missing.length || facts.sourceUnknown.length) {
    if (tasks.includes(STATE.ABANDONED)) return STATE.ABANDONED;
    if (tasks.includes(STATE.CANCELED)) return STATE.CANCELED;
  }
  // 该侧本轮没有要处理的锚点（全部被跳过 / 没改动）
  if (!facts.total) return skippedN ? STATE.COMPLETED_WITH_SKIPS : STATE.COMPLETED_NO_CHANGES;
  if (facts.missing.length) return STATE.QUEUED;                 // 还有该处理的锚点没产物
  if (facts.sourceUnknown.length) return STATE.QUEUED;           // 有产物但来源不明/不匹配 → 仍需重建
  return skippedN ? STATE.COMPLETED_WITH_SKIPS : STATE.COMPLETED;
}

// ---------------------------------------------------------------------------
// 六、完成判定（规范 3.3 的 8 个充分条件 + 第六章流程，铁律 10、11、12、13）
// ---------------------------------------------------------------------------
/**
 * 判定「当前目标版本」的状态。
 *
 * 八条充分条件逐条落成 conditions（全部为真才算完成）：
 *   1 目标版本已确定                 targetHeadSha 非空
 *   2 已按当前配置完成跳过过滤        scope 已给（keptIds/skipped 可空）
 *   3 过滤后每处都有适用产物         两侧 missing 皆空
 *   4 无 queued/running/preempting    activeStates 为空
 *   5 无失败任务                     failedCount===0
 *   6 无尚未纳入的更新目标版本         targetAdvanced===false
 *   7 每处产物来源可证对应当前版本    两侧 sourceUnknown 皆空
 *   8 评论已写入或已记录待重试         commentOk || publicationRetryRecorded
 *
 * 返回值把「执行结果」与「发布结果」分开（规范 5.3）：
 *   执行成功但评论没发出去 → execution='completed' + publication='pending'，
 *   **不能**因此把整份评审重跑一遍（重试发布不重跑 agent）。
 *
 * @param {object} input
 *   input.targetHeadSha, input.targetAdvanced
 *   input.rawHunkCount      原始 diff 的改动处数（未过滤）
 *   input.keptHunkIds       过滤后应处理的锚点
 *   input.skippedCount      被规则跳过的文件数
 *   input.explanation / input.inspection  { facts, taskStates, blockedReason }
 *   input.failedCount       失败处数（来自任务汇总，未给则由两侧 missing 推不出来——必须显式传）
 *   input.commentOk         评论是否写入成功
 *   input.publicationRetryRecorded 是否已记录「待重试发布」
 * @returns {{state:string, explanationState:string, inspectionState:string,
 *            overallState:string, execution:string, publication:string,
 *            conditions:Array<{id:number,name:string,ok:boolean,why:string}>, reasons:string[]}}
 */
function judge(input) {
  const i = input || {};
  const conditions = [];
  const reasons = [];
  const add = (id, name, ok, why) => { conditions.push({ id, name, ok: !!ok, why: why || '' }); };

  const expFacts = (i.explanation && i.explanation.facts) || { total: 0, missing: [], sourceUnknown: [] };
  const insFacts = (i.inspection && i.inspection.facts) || { total: 0, missing: [], sourceUnknown: [] };
  const expState = sideState({
    facts: expFacts,
    taskStates: (i.explanation && i.explanation.taskStates) || [],
    skippedCount: i.skippedCount,
    blockedReason: (i.explanation && i.explanation.blockedReason) || ''
  });
  const insState = sideState({
    facts: insFacts,
    taskStates: (i.inspection && i.inspection.taskStates) || [],
    skippedCount: i.skippedCount,
    blockedReason: (i.inspection && i.inspection.blockedReason) || ''
  });
  const overall = mergeOverall(expState, insState);
  const activeStates = (i.activeStates || []).map(String).filter(s => ACTIVE_STATES.includes(s));
  const failedCount = num(i.failedCount);

  add(1, '目标版本已确定', !!i.targetHeadSha, i.targetHeadSha ? '' : '当前没有目标版本');
  add(2, '已按当前配置完成跳过过滤', i.scopeEvaluated !== false, '尚未应用跳过规则');
  add(3, '过滤后每一处都有适用产物',
    !expFacts.missing.length && !insFacts.missing.length,
    `说明缺 ${expFacts.missing.length} 处 / 检查缺 ${insFacts.missing.length} 处`);
  add(4, '不存在排队/运行/抢占中的任务', activeStates.length === 0, activeStates.join('、'));
  add(5, '不存在失败任务', failedCount === 0, failedCount ? `${failedCount} 处失败` : '');
  add(6, '不存在尚未纳入的更新目标版本', !i.targetAdvanced, i.targetAdvanced ? '有新提交尚未处理' : '');
  add(7, '每处产物来源可证对应当前版本',
    !expFacts.sourceUnknown.length && !insFacts.sourceUnknown.length,
    `说明来源不明 ${expFacts.sourceUnknown.length} 处 / 检查来源不明 ${insFacts.sourceUnknown.length} 处`);
  add(8, '评论已写入或已记录待重试', i.commentOk === true || i.publicationRetryRecorded === true,
    (i.commentOk === true || i.publicationRetryRecorded === true) ? '' : '结论尚未写入 MR 评论');

  // ---- 第六章流程（顺序不可调换） ----
  let state;
  const rawHunkCount = Number.isFinite(Number(i.rawHunkCount)) ? Number(i.rawHunkCount) : -1;
  const kept = Array.isArray(i.keptHunkIds) ? i.keptHunkIds : [];
  if (rawHunkCount === 0) {
    state = STATE.COMPLETED_NO_CHANGES;
    reasons.push('原始 diff 为空');
  } else if (rawHunkCount > 0 && kept.length === 0) {
    state = STATE.COMPLETED_WITH_SKIPS;
    reasons.push('过滤后为空（全部在跳过范围）');
  } else if (activeStates.includes(STATE.PREEMPTING)) {
    state = STATE.PREEMPTING;
  } else if (activeStates.includes(STATE.RUNNING)) {
    state = STATE.RUNNING;
  } else if (activeStates.includes(STATE.QUEUED)) {
    state = STATE.QUEUED;
  } else if (overall === STATE.BLOCKED) {
    state = STATE.BLOCKED;
    reasons.push('任一结论侧 blocked');
  } else if (failedCount > 0) {
    state = STATE.PARTIALLY_FAILED;
    reasons.push(`${failedCount} 处失败`);
  } else if (expState === STATE.ABANDONED || insState === STATE.ABANDONED) {
    state = STATE.ABANDONED;
  } else if (expState === STATE.CANCELED || insState === STATE.CANCELED) {
    state = STATE.CANCELED;
  } else if (expFacts.missing.length || insFacts.missing.length) {
    state = STATE.QUEUED;
    reasons.push('仍有应处理的改动缺产物');
  } else if (expFacts.sourceUnknown.length || insFacts.sourceUnknown.length) {
    state = STATE.QUEUED;
    reasons.push('产物来源无法证明对应当前版本');
  } else if (!conditions[7].ok) {
    // 条件 8 不满足（评论没写、也没记待重试）：**执行**已完成，但整份不能算完成
    state = STATE.QUEUED;
    reasons.push('结论尚未发布');
  } else {
    state = (expState === STATE.COMPLETED_WITH_SKIPS || insState === STATE.COMPLETED_WITH_SKIPS || num(i.skippedCount))
      ? STATE.COMPLETED_WITH_SKIPS
      : STATE.COMPLETED;
  }

  // ---- 八条充分条件的收口（铁律 11 / 3.3）----
  // 上面的流程已经覆盖了条件 3/4/5/7/8；1/2/6 这三点不影响「产物齐不齐」，
  // 但同样是否决项：没有目标版本、范围没按当前配置算过、还有更新的提交没纳入 ——
  // 这几种情况都**不许**显示「已完成」，各自映射到最诚实的那个状态。
  if (isCompletedState(state)) {
    if (!conditions[0].ok) { state = STATE.IDLE; reasons.push('当前没有目标版本'); }
    else if (!conditions[1].ok) { state = STATE.QUEUED; reasons.push('尚未按当前配置完成跳过过滤'); }
    else if (!conditions[5].ok) { state = STATE.PREEMPTING; reasons.push('存在尚未纳入的更新目标版本'); }
  }

  // ---- 执行 / 发布分离（5.3） ----
  let execution = 'completed';
  if (state === STATE.CANCELED) execution = 'canceled';
  else if (state === STATE.ABANDONED) execution = 'abandoned';
  else if (state === STATE.PARTIALLY_FAILED) execution = 'failed';
  else if (ACTIVE_STATES.includes(state)) execution = 'running';
  let publication = 'pending';
  if (i.commentOk === true) publication = 'done';
  else if (i.publicationFailed === true) publication = 'failed';

  return {
    state, overallState: overall,
    explanationState: expState, inspectionState: insState,
    execution, publication, conditions, reasons
  };
}

// ---------------------------------------------------------------------------
// 七、抢占式调度（规范 1.1–1.4，铁律 1、4、5）
// ---------------------------------------------------------------------------
/**
 * 同一份评审在当前目标版本下，某一类的任务该怎么处理。
 *
 * 关键取舍（规范 1.1 / 1.3，禁止妥协）：
 *   · 「已有任务在跑」**不是**跳过新任务的借口，而是抢占的信号；
 *   · 只有「同一目标版本（sourceHeadSha 相同）」才允许并行/沿用 —— 那种情况下再建任务
 *     等于对同一份 diff 花两遍钱（A8：人工与 webhook 同时到达只建一个）；
 *   · 来源版本不明的在跑任务（老任务没有 sourceHeadSha）按**过期**处理：宁可停一次，
 *     也不让一份基于未知 diff 的任务继续占着当前版本（铁律 2、9）。
 *
 * @param {object} input
 *   input.activeJobs  同一评审的活跃任务 [{id,type,status,headSha,canceled}]
 *   input.type        本次要建的任务类型 'generate' | 'findings'
 *   input.targetHeadSha 新提交的版本标识
 * @returns {{action:'start'|'preempt'|'join', stop:Array<{id:string,type:string,why:string}>, why:string}}
 *   start  = 直接建新任务（没有被抢占的对象）
 *   preempt= 先停 stop 里的任务，等其退出后再建新任务
 *   join   = 已有同版本同类型的任务在跑，不重复建（只推进目标版本）
 */
function preemptDecision(input) {
  const i = input || {};
  const type = String(i.type || '');
  const head = String(i.targetHeadSha || '');
  const jobs = (Array.isArray(i.activeJobs) ? i.activeJobs : [])
    .filter(j => j && j.id && !j.canceled && ['pending', 'running'].includes(String(j.status || '')));
  if (!jobs.length) return { action: 'start', stop: [], why: '没有在跑的任务' };

  const sameVersion = (j) => !!(head && String(j.headSha || '') === head);
  const sameType = jobs.filter(j => String(j.type || '') === type);
  // v2.27：**目标版本为空时不能以「版本变了」为由抢占**。
  // 本地仓库（非 MR）的手动触发没有 commit sha，head 恒为 ''。此时旧任务的 headSha 也是 ''
  // —— 按字面比较「'' === ''」竟然为 false（因为外层 `!!head` 短路成 false），
  // 旧任务就被判成「来源版本不明」而遭停止，用户点一次生成就多出一个新任务、
  // 原来那次被标 abandoned（实测：ui_busy_guard 断言「切回来还是原来那次任务」变红）。
  // 正确语义：**版本无从比较时，同类型任务视为同一目标**（它就是当前这份 diff 的任务），
  // 直接 join，不抢占。跨版本抢占只在「双方都有 sha 且不相等」时成立。
  const noVersion = !head;
  const sameTypeSameVersion = sameType.filter(j => noVersion || sameVersion(j));
  if (sameTypeSameVersion.length) {
    return { action: 'join', stop: [], why: `同版本同类型任务已在跑（${sameTypeSameVersion[0].id}），不重复建` };
  }
  // 只停「成果对新版本无效」的任务，两类都必须停：
  //   ① 同类型但跑的是旧 diff / 来源不明 → 它的产出会覆盖当前版本（铁律 1、10）；
  //   ② 另一类型但跑的是旧 diff → 它的产出对新版本同样无效（它写的是同一份产物的另一半）。
  // **不能停**的是「另一类型、但跑的是同一版本」：说明与检查本来就允许并存（规范 3.2 两侧独立），
  // 停掉它等于把刚建好的另一半任务杀了 —— 实测事故：webhook 同一请求里先建说明任务、
  // 再为检查做抢占判定，把说明任务当成「旧任务」取消并最终标成 abandoned，
  // 于是每份 MR 评审都只剩检查、说明永远跑不完。
  // v2.27：版本无从比较（本地仓库、无 commit sha）时**一律不抢占** ——
  // 「来源版本不明」不等于「跑的是旧版本」。把它们全停掉，用户每点一次生成就会
  // 把另一半任务杀掉并标 abandoned（实测事故：MR 上只剩检查、说明永远跑不完）。
  // 只有明确知道目标版本时，才能判定某个任务「基于旧版本」。
  if (noVersion) {
    return { action: 'start', stop: [], why: '目标版本未知（无 commit sha），不抢占，与在跑的任务并存' };
  }
  const stop = jobs.filter(j => !sameVersion(j)).map(j => ({
    id: String(j.id),
    type: String(j.type || ''),
    why: head && j.headSha ? `基于旧版本 ${String(j.headSha).slice(0, 8)}` : '来源版本不明'
  }));
  if (!stop.length) {
    return { action: 'start', stop: [], why: '另一类型的同版本任务在跑（说明与检查可并存，不抢占）' };
  }
  return { action: 'preempt', stop, why: `检测到新提交 ${head ? String(head).slice(0, 8) : '（无 sha）'}，停止旧任务` };
}

/** 停止等待的默认上限（毫秒）——规范 1.4「默认 6 秒，可配」。 */
const DEFAULT_PREEMPT_WAIT_MS = 6000;

/**
 * 目标版本推进（规范 5.5 事件顺序）。
 * 事件可能乱序到达：**旧事件不得使目标版本回退**。
 * seq 是调用方按到达顺序给的单调序号（webhook 与人工触发共用同一个计数器即可）。
 * @returns {{target:{headSha:string,seq:number}, advanced:boolean, ignored:boolean, why:string}}
 */
function resolveTarget(current, incoming) {
  const inc = incoming || {};
  const head = String(inc.headSha || '');
  const seq = Number.isFinite(Number(inc.seq)) ? Number(inc.seq) : 0;
  if (!head) return { target: current || null, advanced: false, ignored: true, why: '事件没有提交标识' };
  if (!current || !current.headSha) {
    return { target: { headSha: head, seq }, advanced: true, ignored: false, why: '首个目标版本' };
  }
  if (seq && current.seq && seq < current.seq) {
    return { target: current, advanced: false, ignored: true, why: '旧事件（序号更早），不推进' };
  }
  if (String(current.headSha) === head) {
    return { target: { headSha: head, seq: Math.max(seq, Number(current.seq) || 0) }, advanced: false, ignored: false, why: '同一版本' };
  }
  return { target: { headSha: head, seq: Math.max(seq, Number(current.seq) || 0) }, advanced: true, ignored: false, why: '推进到最新提交' };
}

// ---------------------------------------------------------------------------
// 八、版本标识与写入隔离（规范 5.1、5.2，铁律 9、10）
// ---------------------------------------------------------------------------
let runSeq = 0;

/**
 * 生成一次运行的 runId。要求「同一份评审内唯一且单调」——
 * 后半段用序号保证同一进程内绝不相同（毫秒相同也不会撞），前半段带时间便于事后排查。
 */
function makeRunId(prefix) {
  runSeq += 1;
  const t = Date.now().toString(36);
  const s = String(runSeq).padStart(4, '0');
  return `${String(prefix || 'run')}-${t}-${s}`;
}

/**
 * 任务不可变快照（规范 5.1）：`runId` / `inputHeadSha` / `inputHunkIds` / `triggerSource`。
 * 缺任一必填项时抛错 —— 快照不全的任务事后无法判定「它的产物适不适用于当前版本」，
 * 而那种缺陷只在抢占之后才暴露（最难查）。这里硬失败，不允许悄悄降级。
 */
function runSnapshot(input) {
  const i = input || {};
  const runId = String(i.runId || '').trim();
  const inputHeadSha = String(i.inputHeadSha || '').trim();
  const triggerSource = String(i.triggerSource || '').trim();
  if (!runId) throw new Error('任务快照缺 runId');
  if (!triggerSource) throw new Error('任务快照缺 triggerSource');
  return {
    runId,
    inputHeadSha,
    inputHunkIds: Array.isArray(i.inputHunkIds) ? i.inputHunkIds.map(String) : [],
    triggerSource,
    at: new Date().toISOString()
  };
}

/**
 * 写入隔离判据（规范 5.2 / 铁律 10）：本次写入是否仍然有效。
 *
 * 「当前有效 run」按**结论侧**分别记录（`meta.currentRuns.generate` / `.findings`）：
 * 说明与检查是两件独立的事，同一份评审下它们本来就允许并存（规范 3.2「两侧可独立触发」）。
 * 若只记一个全局 runId，webhook 同时入队说明与检查时后者会立刻作废前者的写入 ——
 * 那不是隔离，是把并发写坏的另一种方式。
 *
 * 没有 currentRuns（老产物）或缺 runId（老任务）时一律放行 —— 老路径行为逐字不变。
 * 兼容：老调用只传两个参数时退化成全局 `meta.currentRunId`。
 */
function runIsCurrent(meta, runId, kind) {
  const runs = (meta && meta.currentRuns) || null;
  const cur = String(kind && runs && runs[kind] ? runs[kind] : ((meta && meta.currentRunId) || ''));
  const mine = String(runId || '');
  if (!cur || !mine) return true;
  return cur === mine;
}

/** 抢占用：把「旧 run 的迟到写入」记录成一句可排查的话（不参与判定）。 */
function staleWrite(meta, runId) {
  const cur = String((meta && meta.currentRunId) || '');
  return `run ${String(runId || '(无)')} 的写入已丢弃：当前有效 run 是 ${cur || '(无)'}`;
}

module.exports = {
  STATE, ALL_STATES, ACTIVE_STATES, NO_TASK_STATES, EXECUTION_STATES, PUBLICATION_STATES,
  STATE_TEXT, stateFromTask, conclusionText, isCompletedState, mergeOverall,
  skipRuleText, scopeVerdict, skippedNote,
  sideFacts, sideState, judge,
  DEFAULT_PREEMPT_WAIT_MS, preemptDecision, resolveTarget,
  makeRunId, runSnapshot, runIsCurrent, staleWrite
};
