// tests/checks/c80-title-copy.js —— 页面标题/字段文案统一守卫
//
// 用户确认的标题文案优化（口语化长句改简洁专业标题、统一链路字段命名、生成确认窗标签统一）。
// 锁住新标题已落地、旧的口语化/冗长标题不再回潮。
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('../lib/harness');
const { ROOT, createRunner } = H;

const R = createRunner('页面标题与字段文案统一');
R.begin();

const ov = fs.readFileSync(path.join(ROOT, 'app/public/journey-overview.html'), 'utf8');
const idx = fs.readFileSync(path.join(ROOT, 'app/public/index.html'), 'utf8');
const docs13 = fs.readFileSync(path.join(ROOT, 'app/public/docs/13-走读旅程.md'), 'utf8');

R.check('总览页四段叙事标题与回顾改为专业短标题',
  ov.includes('>改动背景与目标</div>') && ov.includes('>解决方案</div>') &&
  ov.includes('>关联改动说明</div>') && ov.includes('>行为变化对比</div>') &&
  ov.includes('>一句话回顾</div>') &&
  !/这次改动解决什么问题|这次改动采用什么办法|为什么还改了其他地方|最终系统行为怎么变化|读完这段，你应该能复述/.test(ov),
  '总览叙事标题未全部更新');

R.check('主链路/阅读顺序/影响面标题与字段命名统一',
  ov.includes('<h3>全局主链路</h3>') &&
  ov.includes('<span class="cl-k">改动内容</span>') &&
  ov.includes('<span class="cl-k">上游衔接</span>') &&
  ov.includes('<span class="cl-k">下游影响</span>') &&
  ov.includes('<h3>推荐阅读顺序</h3>') &&
  ov.includes('影响面与评审重点（${V.impacts.length} 项）') &&
  ov.includes('配套与验证模块（不参与主流程，但影响完整性）') &&
  ov.includes('不代表编译器级调用图') &&
  !/做了什麼|做了什么<\/span>|解决前一步|给出下一步|按顺序读这些模块 ·|主要影响面（\$\{V\.impacts\.length\}）·/.test(ov),
  '主链路/阅读顺序/影响面标题未全部更新');

R.check('模块详情与弹窗提示改为专业表述',
  ov.includes('<h3>模块职责与改动</h3>') &&
  ov.includes('<h3>走读步骤（点击查看对应改动）</h3>') &&
  ov.includes('本步目的：') && ov.includes('阅读提示：') &&
  ov.includes("'模型生成' : '规则补全'") &&
  ov.includes("'按目录聚合' : '规则归类'") &&
  !/这个模块在做什么|走读步骤（点击定位到 Diff）|为什么这一步：|为什么现在看：|模型说明|规则补齐/.test(ov),
  '模块详情/来源标签仍有旧文案');

R.check('主应用生成确认窗与设置标题/标签统一',
  idx.includes('<label class="hint">生成方式</label>') &&
  idx.includes('仅补全缺失说明') &&
  idx.includes('全部重新生成（覆盖现有说明）') &&
  idx.includes('<label class="hint">生成选项</label>') &&
  idx.includes('<label class="hint">文件过滤</label>') &&
  idx.includes('<label class="hint">附加输出</label>') &&
  idx.includes('高级设置 <span class="tag">一般无需修改</span>') &&
  idx.includes('<h5 class="adv-h">并发任务数</h5>') &&
  idx.includes('任务内并行度（单次评审并发文件数）') &&
  idx.includes('评测台 <span class="hint" style="font-weight:400">选择报告，由 AI 评委逐项评分</span>') &&
  idx.includes('改动背景（可选，补充后评审更准确）') &&
  !/生成范围|仅生成缺失部分<\/label>|全部重新生成（现有说明也会被覆盖）|本次行为<\/label>|本次文件过滤<\/label>|附加产物<\/label>|一般不用动|同时跑几个|一次评审同时处理几个文件|勾选已有报告 × AI 评委逐处打分|填了更准/.test(idx),
  '主应用表单标题/标签未全部更新');

R.check('走读旅程文档与界面新标题一致',
  docs13.includes('改动背景与目标') && docs13.includes('解决方案') &&
  docs13.includes('关联改动说明') && docs13.includes('行为变化对比') &&
  docs13.includes('改动内容、上游衔接、下游影响') &&
  !/这次改动解决什么问题|采用什么办法|为什么还改了其他地方|最终系统行为怎么变化|解决前一步|给出下一步/.test(docs13),
  '走读旅程文档未同步新标题');

process.exit(R.done() ? 1 : 0);
