// tests/checks/c6-wiring.js —— 接线审计：界面上的每个控件、前端调的每个接口，是否真的接上了
//
// 起因：`tests/lib/inventory.js` 第一次清点就抓到「设置」里两个勾选框
// （多模型并行评审 / 多本地 Agent 并行评审）在 app.js 里一次都没被引用，
// 后端也没有对应字段 —— 用户勾掉它什么都不会发生。这类「死控件」靠人工点不出来：
// 点下去有按下的动画，看起来像是生效了。
//
// 这里做的是**静态可达性**断言（快、稳定、不依赖浏览器）：
//   1. id 唯一（重复 id 会让 $() 取到错的那个元素）
//   2. 每个控件都被 app.js 引用（否则就是死控件）；radio 组按 name 判
//   3. 每个遮罩/抽屉都被 app.js 引用
//   4. 前端 fetch 的每个 /api 路径，后端都得有对应路由（改名忘了改对面必炸）
//   5. 权限表里写的每条路由都真实存在（写了不存在的路由 = 误以为有保护）
//   6. 每个写操作（POST）都有显式权限条目（缺省 viewer 对写操作是危险默认值）
//
// 已知缺陷进基线（wiring-baseline.json，只减不增）：新出现的死控件必须当场修。
'use strict';
const fs = require('fs');
const path = require('path');
const { createRunner, ROOT } = require('../lib/harness');
const inv = require('../lib/inventory');

const R = createRunner('接线审计（控件 / 路由 / 权限表）');
const BASELINE = path.join(__dirname, 'wiring-baseline.json');

function loadBaseline() {
  try { return JSON.parse(fs.readFileSync(BASELINE, 'utf8')); } catch (e) { return {}; }
}

R.begin();
const controls = inv.controls();
const masks = inv.masks();
const routes = inv.routes();
const perms = inv.permissions();
const calls = inv.frontendCalls();
const base = loadBaseline();
const known = new Set(Object.keys(base));

// ---------- 1. id 唯一 ----------
// 注意：radio 组三个控件共用一个 name、各自没有 id，那是正常分组，不是重复 id。
const seen = new Map();
const dup = [];
for (const c of controls) {
  const k = c.id;
  if (!k) continue;
  if (seen.has(k)) dup.push(k); else seen.set(k, 1);
}
for (const m of masks) { if (seen.has(m.id)) dup.push(m.id); else seen.set(m.id, 1); }
R.check('界面元素 id 无重复', dup.length === 0, dup.slice(0, 8).join('、'));

// ---------- 2. 控件必须被 app.js 引用 ----------
const dead = controls.filter(c => (c.id || c.name) && c.refs === 0);
const deadNew = dead.filter(c => !known.has(c.id || c.ref));
const deadKnown = dead.filter(c => known.has(c.id || c.ref));
R.check(`无新增死控件（${controls.length} 个控件全部在 app.js 里被引用）`, deadNew.length === 0,
  deadNew.map(c => c.kind + '#' + (c.id || c.ref) + '「' + c.label + '」').slice(0, 8).join('；'));
if (Object.keys(base).length) {
  // 棘轮：基线只减不增。修好了就必须从基线里删掉，否则基线会变成垃圾桶。
  const stale = Object.keys(base).filter(id => !dead.some(c => (c.id || c.ref) === id));
  R.check('基线里没有已修复的条目（修好就要删）', stale.length === 0, stale.join('、'));
  if (deadKnown.length) R.check(`已知死控件仍在基线内（${deadKnown.length} 个）`, true, deadKnown.map(c => c.id || c.ref).join('、'));
}

// ---------- 3. 每个遮罩 / 抽屉被 app.js 引用 ----------
const deadMask = masks.filter(m => m.refs === 0);
R.check(`每个遮罩/抽屉都被 app.js 引用（共 ${masks.length} 个）`, deadMask.length === 0,
  deadMask.map(m => m.id).join('、'));

// ---------- 4. 前端调用 ⊆ 后端路由 ----------
const allPaths = new Set(routes.exact.map(r => r.path));
const isKnownPath = (p) => allPaths.has(p) || routes.dynamicPrefixes.some(pre => p.startsWith(pre));
const ghost = calls.filter(p => !isKnownPath(p));
R.check(`前端调用的 ${calls.length} 个接口后端都存在`, ghost.length === 0, ghost.slice(0, 8).join('、'));

// ---------- 5. 权限表 ⊆ 后端路由 ----------
const permGhost = Object.keys(perms).filter(k => {
  const p = k.split(' ')[1];
  return !isKnownPath(p);
});
R.check(`权限表里的 ${Object.keys(perms).length} 条路由都真实存在`, permGhost.length === 0, permGhost.slice(0, 8).join('、'));

// ---------- 6. 写操作必须有显式权限条目 ----------
// 缺省 viewer 只适合只读接口；POST 走缺省等于「任何登录用户都能写」。
// 白名单里的几个 POST 不走角色权限，但**各有别的门槛**——那个门槛必须有别的用例在盯，
// 否则这里就是给自己开后门（每条都注明谁在盯）。
const POST_EXEMPT = {
  'POST /api/auth/login': '登录必须匿名可访问；真正的门槛是密码校验 + 5 次锁定（e2e_team / c3-authz）',
  'POST /api/auth/register': '注册必须匿名可访问；真正的门槛是 allowSignup 开关 + 已有账号拒绝（c3-authz）',
  'POST /api/auth/logout': '登出必须匿名可访问且幂等（c3-authz）',
  'POST /api/webhook/gitlab': 'GitLab 服务器直接调用，无用户会话；真正的门槛是 verifyWebhook 令牌校验（hardening_test GL-06）',
  'POST /api/webhook/gitlab/review-done': 'v2.20 回链：评审收尾内部回调，由本机 server.js 的收尾钩子调用，无用户会话；真正的门槛是「只处理自己落过 webhookSeen(noteId) 记录的评审」（c33 A3 覆盖：非 webhook 触发的评审会被 skipped）',
  'POST /api/repo': '只读（列分支），用 POST 只为带 body；门槛是 validateRepo + repoWhitelisted（security_test AUTH-03）',
  'POST /api/files': '只读（取文件内容）；门槛是 validateRepo + repoWhitelisted + isSafeRef（security_test）'
};
const postNoPerm = routes.exact
  .filter(r => r.method !== 'GET')
  .filter(r => !perms[r.method + ' ' + r.path])
  .map(r => r.method + ' ' + r.path)
  .filter(k => !POST_EXEMPT[k]);
R.check(`每个写操作都有显式权限条目（缺省 viewer 只能用于只读；${Object.keys(POST_EXEMPT).length} 条公开接口已注明别的门槛）`,
  postNoPerm.length === 0, postNoPerm.slice(0, 8).join('、'));

// ---------- 7. 每个控件有人话文案（看得懂点的是什么） ----------
const noLabel = controls.filter(c => c.kind === 'button' && !c.label && !c.title);
R.check('每个按钮都有文案或 title', noLabel.length === 0, noLabel.map(c => c.id).slice(0, 8).join('、'));

// ---------- 统计落盘（给覆盖清单与报告用） ----------
const stat = {
  controls: controls.length,
  byKind: controls.reduce((a, c) => (a[c.kind] = (a[c.kind] || 0) + 1, a), {}),
  masks: masks.length,
  routes: routes.exact.length,
  dynamicPrefixes: routes.dynamicPrefixes.length,
  permissions: Object.keys(perms).length,
  frontendCalls: calls.length,
  deadNew: deadNew.map(c => c.id || c.ref),
  deadKnown: deadKnown.map(c => c.id || c.ref)
};
try {
  fs.writeFileSync(path.join(ROOT, 'tests', 'reports', 'inventory.json'), JSON.stringify(stat, null, 2));
} catch (e) { /* silent-ok: 报告目录不存在时不影响断言结论 */ }
console.log('\n  清点：控件 ' + stat.controls + '（' + JSON.stringify(stat.byKind) + '）· 遮罩 ' + stat.masks +
  ' · 路由 ' + stat.routes + ' · 权限 ' + stat.permissions + ' · 前端调用 ' + stat.frontendCalls);

const fail = R.done();
process.exit(fail ? 1 : 0);
