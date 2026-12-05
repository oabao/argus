// test/impact_fc_structure_test.js —— 流程图结构化载荷必须随产物落盘
//
// 为什么要有这条：
// 增量影响判定的聚类需要 callers/callees/bizChain/impacts 这些**结构化信号**。
// 此前 explainer 把它们只用于渲染 HTML，渲染完就丢 → 判定侧 flowcharts 入参恒为 null
// → 聚类命中率恒为 0 →「增量」实际退化成「符号引用闭包 + 同文件」。
// 这组用例钉住这条链路（产出 → 落盘 → 回读），防止哪天又被"顺手丢掉"。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const APP = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(APP, 'src/engine/explainer.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (n, fn) => { try { fn(); pass++; console.log('  ✓ ' + n); } catch (e) { fail++; console.log('  ✗ ' + n + ' — ' + e.message); } };

ok('S1 流程图产物登记里带 structure（callers/callees/bizChain/impacts）', () => {
  assert.ok(/structure:\s*\{/.test(src), '未找到 structure 字段');
  assert.ok(/callers:.*codeFlow.*callers/.test(src), 'structure 未包含 callers');
  assert.ok(/callees:.*codeFlow.*callees/.test(src), 'structure 未包含 callees');
  assert.ok(/bizChain:/.test(src) && /impacts:/.test(src), 'structure 未包含 bizChain/impacts');
});
ok('S2 落盘时把 structure 一并写入 flowcharts[id]', () => {
  assert.ok(/item\.structure \? \{ structure: item\.structure \}/.test(src), '未把 structure 写入产物');
});
ok('S3 trigger 侧能从已有产物读回 structure', () => {
  const t = fs.readFileSync(path.join(APP, 'src/trigger/trigger.js'), 'utf8');
  assert.ok(/st\.flowcharts/.test(t), 'trigger 未读取 store.flowcharts');
  assert.ok(/v\.structure/.test(t), 'trigger 未取 structure');
});
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
