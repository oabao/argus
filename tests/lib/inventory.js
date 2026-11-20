// tests/lib/inventory.js —— 从「界面 + 源码」正推的资产清单（所有覆盖断言的共同真源）
//
// 为什么需要它：人工枚举「135 个按钮、88 个接口、26 个弹窗、14 篇文档」不可持续，
// 而且代码一变清单就失真（这正是上一轮 coverage.json 只覆盖 66% 的根因之一：
// 清单是从文档反推的，不是从代码正推的）。这里每次运行时重新解析源码，
// 让「有没有漏」「有没有死按钮」「前端调的接口后端存不存在」变成可断言的。
//
// 只读：不修改任何源码。输出结构稳定，供 tests/checks、tests/ui、tests/matrix 复用。
'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./harness');

function read(rel) {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return ''; }
}
function stripTags(s) {
  return String(s).replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}
// 某个 id 在 app.js 里被引用了几次（`$('x')` / `'#x'` / `"x"` 三种写法都算）
function refCount(js, id) {
  if (!id) return 0;
  let n = 0;
  for (const p of [`'${id}'`, `"${id}"`, `#${id}`]) {
    let i = -1;
    while ((i = js.indexOf(p, i + 1)) !== -1) n++;
  }
  return n;
}

// ---------- 1. 界面控件 ----------
// 返回每一条：kind / id / 文案或占位 / 是否默认 disabled / 在 app.js 里被引用次数
function controls() {
  const html = read('app/public/index.html');
  const js = read('app/public/app.js');
  const out = [];
  let m;

  const btnRe = /<button([^>]*)>([\s\S]*?)<\/button>/g;
  while ((m = btnRe.exec(html))) {
    const attrs = m[1];
    const id = (/\bid="([^"]+)"/.exec(attrs) || [])[1] || '';
    out.push({
      kind: 'button', id,
      cls: (/\bclass="([^"]*)"/.exec(attrs) || [])[1] || '',
      label: stripTags(m[2]).slice(0, 48),
      disabledAttr: /\bdisabled\b/.test(attrs),
      title: (/\btitle="([^"]*)"/.exec(attrs) || [])[1] || '',
      refs: refCount(js, id), file: 'app/public/index.html'
    });
  }
  for (const [kind, re] of [['input', /<input([^>]*)>/g], ['textarea', /<textarea([^>]*)>/g], ['select', /<select([^>]*)>/g]]) {
    const r = new RegExp(re.source, 'g');
    while ((m = r.exec(html))) {
      const attrs = m[1];
      const id = (/\bid="([^"]+)"/.exec(attrs) || [])[1] || '';
      const name = (/\bname="([^"]+)"/.exec(attrs) || [])[1] || '';
      // 单选组（fixBy / genScope / genMode）没有 id，靠 name 分组读取，用 name 当标识
      const ref = id || (name ? 'name:' + name : '');
      out.push({
        kind, id, name,
        type: (/\btype="([^"]+)"/.exec(attrs) || [])[1] || '',
        placeholder: (/\bplaceholder="([^"]*)"/.exec(attrs) || [])[1] || '',
        label: stripTags((/<label[^>]*>([\s\S]*?)<\/label>/.exec(html.slice(Math.max(0, m.index - 200), m.index + 400)) || [])[1] || '').slice(0, 48),
        disabledAttr: /\bdisabled\b/.test(attrs),
        refs: id ? refCount(js, id) : refCount(js, name),
        ref, file: 'app/public/index.html'
      });
    }
  }
  return out;
}

// ---------- 2. 遮罩 / 弹窗 / 抽屉 ----------
function masks() {
  const html = read('app/public/index.html');
  const js = read('app/public/app.js');
  const out = [];
  const re = /<(div|aside|section)([^>]*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[2];
    const id = (/\bid="([^"]+)"/.exec(attrs) || [])[1] || '';
    if (!id) continue;
    const cls = (/\bclass="([^"]*)"/.exec(attrs) || [])[1] || '';
    if (!(/mask|overlay|drawer/i.test(cls) || /Mask$/.test(id) || /Drawer$/.test(id))) continue;
    out.push({
      id, cls, tag: m[1],
      kind: /drawer/i.test(cls) || /Drawer$/.test(id) ? 'drawer' : 'mask',
      refs: refCount(js, id)
    });
  }
  return out;
}

// ---------- 3. 后端路由（精确 + 动态前缀） ----------
function routes() {
  const src = read('app/src/http/api.js');
  const exact = [];
  const re = /req\.method === '([A-Z]+)'\s*&&\s*pathname === '([^']+)'/g;
  let m;
  while ((m = re.exec(src))) exact.push({ method: m[1], path: m[2] });
  const seen = new Set();
  const uniq = exact.filter(r => {
    const k = r.method + ' ' + r.path;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
  const dyn = [];
  const re2 = /pathname\.startsWith\('([^']+)'\)/g;
  while ((m = re2.exec(src))) dyn.push(m[1]);
  return { exact: uniq, dynamicPrefixes: [...new Set(dyn)] };
}

// ---------- 4. 角色权限表（auth.js 的 ROUTE_PERMS；缺省 viewer） ----------
function permissions() {
  const src = read('app/src/core/auth.js');
  const out = {};
  const re = /'([A-Z]+ \/api\/[^']+)'\s*:\s*'([a-z]+)'/g;
  let m;
  while ((m = re.exec(src))) out[m[1]] = m[2];
  return out;
}
const ROLES = ['viewer', 'developer', 'reviewer', 'admin', 'owner'];

// ---------- 5. 前端实际调用的接口 ----------
// 用途：断言「前端 fetch 的每个 /api 路径，后端都有对应路由」——能立刻揪出改接口忘了改前端/反之
function frontendCalls() {
  const js = read('app/public/app.js');
  const out = new Set();
  const re = /['"`](\/api\/[a-zA-Z0-9_\/-]+)/g;
  let m;
  while ((m = re.exec(js))) out.add(m[1]);
  return [...out].sort();
}

// ---------- 6. 文档 ----------
function docs() {
  const idx = read('app/public/docs/index.json');
  let manifest = null;
  try { manifest = JSON.parse(idx); } catch (e) { return []; }
  const out = [];
  for (const g of (manifest.groups || [])) {
    for (const d of (g.docs || [])) {
      const text = read(path.join('app/public/docs', d.file));
      out.push({ group: g.title || g.name || '', file: d.file, title: d.title || '', text, len: text.length });
    }
  }
  return out;
}

// ---------- 7. 配置项（config.yaml 顶层/二级键） ----------
function configKeys() {
  const yaml = read('app/config.yaml');
  const out = [];
  const stack = [];
  for (const raw of yaml.split('\n')) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const m = /^(\s*)([A-Za-z0-9_]+)\s*:/.exec(raw);
    if (!m) continue;
    const depth = Math.floor(m[1].length / 2);
    stack[depth] = m[2];
    stack.length = depth + 1;
    out.push(stack.join('.'));
  }
  return out;
}

module.exports = {
  ROOT, controls, masks, routes, permissions, ROLES, frontendCalls, docs, configKeys, read, refCount
};

// 直接运行时：打印清点结果，便于人工核对（不参与断言）
if (require.main === module) {
  const c = controls(), k = masks(), r = routes(), p = permissions(), f = frontendCalls();
  const byKind = c.reduce((a, x) => (a[x.kind] = (a[x.kind] || 0) + 1, a), {});
  console.log('控件：', JSON.stringify(byKind), '合计', c.length);
  const dead = c.filter(x => x.refs === 0);
  console.log('未被 app.js 引用的控件：', dead.length, dead.slice(0, 10).map(x => x.kind + '#' + x.id).join(', '));
  console.log('遮罩/抽屉：', k.length, '其中 drawer', k.filter(x => x.kind === 'drawer').length);
  console.log('后端路由：精确', r.exact.length, '动态前缀', r.dynamicPrefixes.length);
  console.log('权限表条目：', Object.keys(p).length);
  const paths = new Set(r.exact.map(x => x.path));
  const missing = f.filter(x => !paths.has(x));
  console.log('前端调用但后端没有的路由：', missing.length, missing.slice(0, 10).join(', '));
  console.log('文档：', docs().length, '篇；配置项：', configKeys().length, '个');
}
