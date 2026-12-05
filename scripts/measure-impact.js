#!/usr/bin/env node
// scripts/measure-impact.js —— 增量影响判定的「阈值校准」量具（零依赖 / 确定性 / 不写任何文件）
//
// 规范 6.7 要求「默认值是初值，不是结论，按历史 MR 回放调整」。这个脚本就是**不用真实 MR** 的
// 快速量具：造一个结构可控的合成仓库（N 个模块 × 文件 × 函数，模块间有真实 require 引用），
// 让 engine/impact 在四轮典型增量上各跑一遍，输出：
//   · 聚类命中率    —— 改动的函数有多大比例命中了某个簇（命中就要整族重建）
//   · 复用率        —— 候选产物里被判「无影响」的比例
//   · 重建比例      —— 检查重建数 / 当前 diff 全部改动数（越小越省）
//   · 饱和轮次      —— 触达 clusterMax 的轮次（触达说明该仓库的改动族数远超预期，见 6.7）
//
// 两种描述来源分别度量，因为它们的量级差很多：
//   static —— 只有静态扫描能产出的描述（函数名 + 模块）。**这是流程图/agent 产物没接通时线上真实的样子**
//   rich   —— 带 callers/callees/契约/业务标签的描述（流程图或 agent 现场分析的产物）
//
// 用法：
//   node scripts/measure-impact.js                 # 默认规模（8 模块 × 5 文件 × 3 函数 = 120 个产物）
//   node scripts/measure-impact.js --modules=12 --files=8 --funcs=4
//
// ⚠ 合成数据的结论只用于看**量级与灵敏度**，不能当「真实仓库一定省多少」的结论：
//   真实描述的族结构更乱，命中率通常低于本脚本的 rich 场景。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const APP = path.join(__dirname, '..', 'app');
const impact = require(path.join(APP, 'src/engine/impact'));

function argOf(name, def) {
  const hit = process.argv.slice(2).find(a => a.startsWith('--' + name + '='));
  const n = hit ? Number(hit.split('=')[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : def;
}

const MODULE_COUNT = argOf('modules', 8);
const FILES_PER_MODULE = argOf('files', 5);
const FUNCS_PER_FILE = argOf('funcs', 3);
const MODULES = Array.from({ length: MODULE_COUNT }, (_, i) => 'mod' + String(i + 1).padStart(2, '0'));

// ===========================================================================
// ① 合成仓库（跨模块 require 形成真实调用链）
// ===========================================================================
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-measure-'));
const allFiles = [];
const funcs = [];
for (const m of MODULES) {
  const prev = MODULES[(MODULES.indexOf(m) + MODULES.length - 1) % MODULES.length];
  // 引用的是**真实存在的函数名**（上一模块 f0 的第 0 个函数），否则合成出来的「引用图」是假的，
  // 度量就变成「谁都不引用谁」，结论无意义。
  const prevEntry = `${prev}F0_0`;
  for (let i = 0; i < FILES_PER_MODULE; i++) {
    const rel = `src/${m}/f${i}.js`;
    const names = [];
    const lines = [`const { ${prevEntry} } = require("../${prev}/f0");`];
    for (let k = 0; k < FUNCS_PER_FILE; k++) {
      const fn = `${m}F${i}_${k}`;
      names.push(fn);
      funcs.push({ name: fn, file: rel, module: m });
      lines.push(`function ${fn}(v) {`, `  if (v < ${k + 2}) { return ${prevEntry}(v); }`, `  return v * ${k + 1};`, '}');
    }
    lines.push(`module.exports = { ${names.join(', ')} };`);
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), lines.join('\n') + '\n');
    allFiles.push(rel);
  }
}

const textOf = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');
const lineOf = (rel, needle) => textOf(rel).split('\n').findIndex(l => l.includes(needle));
const defLine = (f) => (lineOf(f.file, 'function ' + f.name) || 0) + 1;

// ===========================================================================
// ② 两种结构化描述
// ===========================================================================
function staticDesc(f) {
  return {
    schemaVersion: 1, hunkId: 'h' + f.name, file: f.file, function: f.name,
    symbols: [f.name], modules: [f.module], callers: [], callees: [], bizChain: [], contracts: [],
    behaviorChanged: true, evidence: [{ kind: 'code', path: f.file, line: defLine(f) }],
    source: 'static', confidence: 0.85
  };
}

function richDesc(f) {
  const d = staticDesc(f);
  const called = (textOf(f.file).match(/return (\w+)\(/g) || []).map(s => s.replace(/return |\(/g, ''));
  d.source = 'agent';
  d.callers = [{ name: `${f.module}Controller.handle`, loc: `${f.file}:1`, depth: 1 }];
  d.callees = called.slice(0, 3).map(n => ({ name: n, loc: `${f.file}:${(lineOf(f.file, 'function ' + n) || 0) + 1}`, depth: 1 }));
  d.bizChain = [{ step: `${f.module} 业务流程` }];
  d.contracts = [{ kind: 'api', value: `/api/${f.module}` }];
  return d;
}

// ===========================================================================
// ③ 四轮典型增量（改动 = 一行上下文；候选 = 内容未变）
// ===========================================================================
function ctxHunk(f) {
  const ln = defLine(f) + 1;
  const body = textOf(f.file).split('\n');
  return { id: 'h' + f.name, file: f.file, header: `@@ -${ln},2 +${ln},2 @@`, diffText: ` ${(body[ln - 1] || '').trim()}` };
}
function changedHunk(f) {
  const ln = defLine(f) + 1;
  return { id: 'h' + f.name, file: f.file, header: `@@ -${ln},2 +${ln},2 @@`, diffText: '-  if (v < 3) { return 1; }\n+  if (v < 5) { return 1; }' };
}
// 每个模块的第 0 个函数就是被**下一个模块** require 的入口（合成仓库里唯一的跨模块引用点），
// 所以「改入口函数」= 有真实引用方要重跑；「改模块内部函数」= 没有引用方。两种都要覆盖。
const entryOf = (m) => funcs.find(f => f.module === m);
const ROUNDS = [
  { name: 'R1 改一个被下一模块引用的入口函数', changed: [entryOf(MODULES[0]).name] },
  { name: 'R2 同模块内连续 3 处（含入口）', changed: funcs.filter(f => f.module === MODULES[1]).slice(0, 3).map(f => f.name) },
  { name: 'R3 跨 4 个模块各改入口', changed: MODULES.slice(0, Math.min(4, MODULES.length)).map(m => entryOf(m).name) },
  { name: 'R4 大改 12 处（4 个模块 × 入口 + 2 个内部函数）', changed: MODULES.slice(0, Math.min(4, MODULES.length)).flatMap(m => funcs.filter(f => f.module === m).slice(0, 3).map(f => f.name)) }
];

function runRound(round, descFor, config) {
  const changedFns = round.changed.map(n => funcs.find(f => f.name === n)).filter(Boolean);
  const candidates = funcs.filter(f => !round.changed.includes(f.name));
  const hunks = changedFns.map(changedHunk).concat(candidates.map(ctxHunk));
  const descriptions = {};
  for (const f of funcs) descriptions['h' + f.name] = descFor(f);
  const res = impact.analyzeImpact({
    hunks, changedIds: changedFns.map(f => 'h' + f.name), repoPath: repo,
    descriptions, repoFileCount: allFiles.length, config
  });
  const changedIds = new Set(changedFns.map(f => 'h' + f.name));
  return {
    changed: changedFns.length,
    candidates: candidates.length,
    affected: res.check.filter(id => !changedIds.has(id)).length,
    explain: res.explain.length,
    check: res.check.length,
    clusters: res.clusters ? res.clusters.clusters.length : 0,
    hits: (res.notes || []).filter(n => /命中聚类/.test(n)).length,
    saturated: !!(res.clusters && res.clusters.saturated),
    valves: res.safeValves.slice()
  };
}

function summarize(label, descFor, config) {
  const rows = ROUNDS.map(r => runRound(r, descFor, config));
  const cand = rows.reduce((s, r) => s + r.candidates, 0);
  const changed = rows.reduce((s, r) => s + r.changed, 0);
  const affected = rows.reduce((s, r) => s + r.affected, 0);
  const check = rows.reduce((s, r) => s + r.check, 0);
  const hits = rows.reduce((s, r) => s + r.hits, 0);
  const saturated = rows.filter(r => r.saturated).length;
  return {
    label,
    detail: rows.map((r, i) => `${ROUNDS[i].name}: 变化 ${r.changed} / 受影响 ${r.affected} / 说明 ${r.explain} / 检查 ${r.check} / 簇 ${r.clusters} / 阀 ${r.valves.join(',') || '无'}`),
    hitRate: changed ? hits / changed : 0,
    reuse: cand ? 1 - affected / cand : 0,
    rebuild: cand + changed ? check / (cand + changed) : 0,
    saturated
  };
}

function pct(x) { return (x * 100).toFixed(1) + '%'; }

console.log(`合成仓库：${allFiles.length} 个文件 / ${funcs.length} 个函数 / ${MODULES.length} 个模块`);
console.log('说明：合成数据只用于看量级与灵敏度；真实仓库的描述族结构更乱，rich 场景的命中率通常低于此值。\n');

for (const [label, descFor] of [['静态描述（流程图/agent 未接通时的线上现状）', staticDesc], ['丰富描述（流程图 / agent 现场分析已接通）', richDesc]]) {
  const s = summarize(label, descFor, null);
  console.log(`=== ${label} ===`);
  for (const line of s.detail) console.log('  ' + line);
  console.log(`  聚类命中率 ${pct(s.hitRate)}｜复用率 ${pct(s.reuse)}｜重建比例 ${pct(s.rebuild)}｜饱和轮次 ${s.saturated}`);
  console.log('');
}

console.log('=== 灵敏度：clusterHitThreshold × clusterAlgorithm（丰富描述，四轮合计）===');
for (const algorithm of ['kmeans++', 'graph-community', 'hierarchical']) {
  for (const thr of [0.3, 0.45, 0.6, 0.75, 0.9]) {
    const s = summarize('', richDesc, { global: { clusterHitThreshold: thr, clusterAlgorithm: algorithm } });
    console.log(`  ${algorithm.padEnd(16)} thr=${String(thr).padEnd(5)} 命中率=${pct(s.hitRate).padStart(6)} 复用率=${pct(s.reuse).padStart(6)} 重建比例=${pct(s.rebuild).padStart(6)} 饱和轮次=${s.saturated}`);
  }
}

console.log('\n读法（规范 6.7）：');
console.log('  · 重建比例长期接近 100% → 阈值过松或结构化描述质量不足；');
console.log('  · 长期出现「饱和轮次」 → 该仓库改动族数远超 clusterMax，调大上限或换 graph-community；');
console.log('  · 命中率长期为 0 → clusterHitThreshold 过高，或描述里没有强信号（契约/符号/调用链）。');

fs.rmSync(repo, { recursive: true, force: true });
