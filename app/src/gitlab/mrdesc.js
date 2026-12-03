// gitlab/mrdesc.js —— 把评审结论写进 MR 描述顶部的固定区块
//
// 为什么需要（2026-12-03 用户实测纠正）：
//   用户要「平台那条结论显示在最上方，不被提交记录刷走」。
//   我先试了「评论删旧建新」，但 GitLab MR 页面的讨论区是**时间正序**（旧在上、新在下），
//   所以新发的评论反而在最下面 —— 方向反了。
//   GitLab CE 19.6.2 也没有评论置顶能力（sticky 参数被忽略）。
//   唯一真正「不会被刷走」的位置是 **MR 描述区**（页面最上方）。
//
// 设计约束（都是用户会直接感知到的）：
//   ① 用户手写的正文**一个字都不能动** —— 只改我们自己那两个标记之间的内容
//   ② 幂等：反复同步只有一个区块，不会越堆越多
//   ③ 用户把区块删掉 → 下次同步重新追加（不能「删了就再也不出现」）
//   ④ 用户把区块挪到中间 → 原位替换，不强行搬家
'use strict';

const BEGIN = '<!-- argus:begin -->';
const END = '<!-- argus:end -->';

/** 区块是否存在于描述里 */
function hasBlock(desc) {
  const s = String(desc || '');
  return s.includes(BEGIN) && s.includes(END) && s.indexOf(END) > s.indexOf(BEGIN);
}

/** 取出区块内容（不含标记）；没有则返回 '' */
function readBlock(desc) {
  const s = String(desc || '');
  const i = s.indexOf(BEGIN);
  const j = s.indexOf(END);
  if (i < 0 || j < 0 || j < i) return '';
  return s.slice(i + BEGIN.length, j).trim();
}

/**
 * 把 body 写进描述（只动区块，不动正文）。
 * @param {string} desc 现有描述
 * @param {string} body 要放进区块的内容（Markdown）
 * @returns {string} 新描述
 */
function applyBlock(desc, body) {
  const s = String(desc == null ? '' : desc);
  const inner = String(body == null ? '' : body).trim();
  const block = `${BEGIN}\n${inner}\n${END}`;

  if (hasBlock(s)) {
    // 原位替换：保留区块前后的一切（用户可能把它挪到了中间，或前后有别的内容）
    const i = s.indexOf(BEGIN);
    const j = s.indexOf(END) + END.length;
    return s.slice(0, i) + block + s.slice(j);
  }
  // 没有区块 → 追加到末尾；描述原本为空时不要留多余空行
  const head = s.replace(/\s+$/, '');
  return head ? `${head}\n\n${block}\n` : `${block}\n`;
}

/** 去掉区块（用于「平台解绑 / 清理」之类场景，本期只做能力预留） */
function stripBlock(desc) {
  const s = String(desc == null ? '' : desc);
  if (!hasBlock(s)) return s;
  const i = s.indexOf(BEGIN);
  const j = s.indexOf(END) + END.length;
  return (s.slice(0, i) + s.slice(j)).replace(/\n{3,}/g, '\n\n').trim() + (s.trim() ? '\n' : '');
}

module.exports = { BEGIN, END, hasBlock, readBlock, applyBlock, stripBlock };
