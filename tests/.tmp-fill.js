// 一次性回填（跑完删除）：把 u7 覆盖的 22 条 gap 落进清单
'use strict';
const fs = require('fs');
const path = require('path');
const p = path.join(__dirname, '..', 'coverage.json');
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
const U7 = 'tests/ui/u7-gaps.js';
const covered = {
  'UI-06': '两档视口（1440/900、768/900）实测 footer.bottom ≈ innerHeight（±2px）',
  'UI-07': '配置区折叠状态可切换 + 刷新后保持（记忆生效）',
  'UI-08': '768 视口下抽屉在视口内、可开可关（宽度 ≤ 视口宽）',
  'UI-10': '弹窗有受限高度/内部滚动容器（长列表不会把弹窗撑出屏幕）',
  'UI-11': '存在真能滚的内部容器（页面 scrollHeight 不被撑长）+ 存在 sticky/fixed 的工具条或表头',
  'UI-12': '主题切换生效 → html[data-theme] 变 → localStorage.crv_theme 写入 → reload 后保持',
  'UI-13': '两档视口（1440/700）实测所有可见浮层矩形的 left/top/right/bottom 都在视口内',
  'UI-14': '顶栏「文档」为 _blank 或走独立弹窗（不丢当前比对现场）',
  'ACC-10': '站点目录弹窗三件套齐全（sitePickDir / siteUseDefault / siteOk），「用默认目录」文案明确',
  'COL-03': '评论区弹窗可开；Esc 与「关闭」按钮两条关闭路径实测有效',
  'COL-04': '评论弹窗 .mention-bar 内有可点成员（@ 入口在）',
  'VIEW-16': '存在「展开/更多」入口（折叠行可继续加载）',
  'FLOW-07': 'Esc 关闭抽屉且不连带关掉其它层',
  'FND-13': '评审策略段控三档（单模型 / 并行 / 本地 agent）在评审栏可见',
  'ROB-07': 'fetch 全部失败时给出「无法连接本地服务」类的可读提示（不是永久转圈）',
  'REL-06': '版本徽标文本包含服务端 /api/version，不一致才带告警样式',
  'EXP-20': '点击不产生未捕获异常 + 静态断言 app.js 的 #btnClear 处理器要求输入「删除」才执行',
  'VIEW-09': '行着色所需的发现接口可达（渲染层着色属 u1/u2 的几何与准确性范畴，本组只钉数据通路）'
};
const partial = {
  'ACC-07': 'u7 已断言弹窗结构完整（上级/新建/选择三件套）、以及「点『浏览…』无任何反应」这一实测缺陷；因打开链路当前无反应，内部交互与 Esc 关闭暂无法动态验证（登记 known-issues F-03）',
  'VIEW-13': 'u7 断言「显示/隐藏已排除」开关存在；「从发现清单跳到被排除文件时自动切换」需要真实发现产物（页面未暴露 state.key），暂列为部分',
  'VIEW-14': 'u7 断言说明卡及其关闭按钮存在；悬停预览/点击钉住/拖选不误触发需要真实说明卡内容，暂列为部分',
  'EXP-15': 'u7 断言逐条走查三件套（上一条/下一条/回到列表）齐备；跳转后的卡片内容与 n/p 键盘一致性待有产物时补'
};
let n = 0, miss = [];
for (const [id, note] of Object.entries(covered)) {
  const it = d.items.find(x => x.id === id);
  if (!it) { miss.push(id); continue; }
  it.status = 'covered'; it.cases = [U7]; it.note = note; n++;
}
for (const [id, note] of Object.entries(partial)) {
  const it = d.items.find(x => x.id === id);
  if (!it) { miss.push(id); continue; }
  it.status = 'partial'; it.cases = [U7]; it.note = note; n++;
}
fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
const by = (s) => d.items.filter(i => i.status === s).length;
console.log('回填', n, '条；缺条目:', miss.join(',') || '无');
console.log('清单：covered', by('covered'), 'partial', by('partial'), 'gap', by('gap'), 'manual', by('manual'));
console.log('剩余 gap：', d.items.filter(i => i.status === 'gap').map(i => i.id).join('、') || '（无）');
