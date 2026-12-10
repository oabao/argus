// engine/verifyPreflight.js —— 「这次复核能拿到多强的结果」预检
//
// 为什么要有它：
// 平台有两条复核路径，能力差别极大 ——
//   ① 本地 agent：能 Grep / Read 仓库，拿到的是**真实证据**；
//   ② 模型直连：只看得到变化片段，只能给**逻辑推断**。
// 而此前这两条路在界面上**几乎不可区分**。典型事故链：
//   agent 桥接没配好 → 静默降级为模型直连 → 模型照样说「我检查了相关文件，没发现别处有校验」
//   → 用户以为有取证 → 据此驳回了本来正确的发现。
//
// 降级信息虽然会写进审查时间线，但要**点开详情、展开时间线**才能看到。
// 本模块把「这次会走哪条路、能不能取证」提前到**点击复核之前**说清楚。
//
// 注意本模块的边界（契约第一章）：它只做**能力探测与口径说明**，
// 不产出任何关于代码的结论，也不声称能证明什么。
'use strict';

// 结论档位：给 UI 直接用的四种显示态
const CAP = {
  CONNECTED: 'connected',      // 桥接连通；实际认证及取证由执行记录确认
  DEGRADED: 'degraded',        // 会降级：配置要 agent，但 agent 不可用
  LOGIC_ONLY: 'logic_only',    // 仅逻辑审阅：配置就是模型
  UNKNOWN: 'unknown'           // 未探测 / 探测失败
};

/**
 * 把「配置意图」与「agent 实际可用性」合成一份可直接显示的口径。
 *
 * @param {object} input
 *   input.configuredType   配置里的复核方类型：'agent' | 'model'
 *   input.probe            agent 探测结果：{ ok:boolean, error?:string, agent?:string, model?:string } | null
 *                          null = 还没探测（不要当成"不可用"，那是另一种误导）
 * @returns {{capability, title, detail, canCollectEvidence, probeError}}
 */
function describeCapability(input) {
  const i = input || {};
  const configured = String(i.configuredType || 'model') === 'agent' ? 'agent' : 'model';
  const probe = i.probe || null;
  const probeOk = !!(probe && probe.ok);
  const probeErr = probe && probe.error ? String(probe.error).slice(0, 300) : '';

  if (configured === 'agent' && probeOk && probe.cliAvailable === false) {
    return { capability: CAP.DEGRADED, canCollectEvidence: false, probeError: '', title: '未找到复核客户端',
      detail: '桥接已连通，但未找到 ' + (probe.agent || '所选 CLI') + '。请检查客户端安装或可执行文件路径。' };
  }
  if (configured === 'agent' && probeOk) {
    const who = probe.agent || 'Agent';
    const cli = probe.cliAvailable ? '已找到 CLI' : 'CLI 状态未知';
    return {
      capability: CAP.CONNECTED, canCollectEvidence: false, probeError: '',
      title: '桥接已连通',
      detail: who + ' · ' + cli + ' · ' + (probe.repoResolved ? '仓库路径已解析' : '仓库路径未确认') +
        '。登录状态及本次取证结果以复核执行记录为准。'
    };
  }

  // 配置要 agent 但探测失败 → 会降级（这是最需要提前告知的一种）
  if (configured === 'agent' && probe && !probeOk) {
    return {
      capability: CAP.DEGRADED,
      canCollectEvidence: false,
      probeError: probeErr,
      title: '复核将降级为模型直连（无法取证）',
      detail: '配置里选了本地 agent，但它当前不可用' + (probeErr ? '：' + probeErr : '') +
        '。点「复核」仍会给结论，但**只是逻辑审阅**，不会读取仓库；' +
        '详情里的反例/复现证据会标注为「未执行」或「无法执行」。'
    };
  }

  // 配置要 agent 但还没探测 → 不知道，不能假装知道
  if (configured === 'agent' && !probe) {
    return {
      capability: CAP.UNKNOWN,
      canCollectEvidence: false,
      probeError: '',
      title: '复核能力未探测',
      detail: '配置里选了本地 agent，但还没有探测它是否可用。点「测试」可以现在检查一次。'
    };
  }

  // 配置就是 model
  return {
    capability: CAP.LOGIC_ONLY,
    canCollectEvidence: false,
    probeError: '',
    title: '仅逻辑审阅（不取证）',
    detail: '当前复核方是模型直连：它只看得到这段改动，读不到仓库其它文件，' +
      '也不会执行任何命令。结论属于逻辑推断，证据强度有限。'
  };
}

module.exports = { describeCapability, CAP };
