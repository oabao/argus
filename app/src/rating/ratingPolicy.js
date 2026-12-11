// P0 发布标准。历史版本继续留在版本表中，读取报告时以归档正文为准。
'use strict';
const { createHash } = require('node:crypto');

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function dimension(id, name, prefix, rows) {
  const criteria = rows.map(([description, applicability, evidenceRequired], i) => ({
    id: prefix + '-' + (i + 1), level: ['最低', '增强', '优秀'][i], description, applicability, evidenceRequired
  }));
  return { id, name, core: id !== 'designDoc', criteria };
}

const policy = {
  id: 'code-walkthrough-v1', version: 'v1', rubricVersion: 'v1', algorithmVersion: 'core-min-v1',
  effectiveAt: '2026-12-11T00:00:00.000Z', changeSummary: '首次发布代码走读评级 P0 标准',
  gradeOrder: ['C', 'B', 'B+', 'A'], gradeLabels: { C: '不合格', B: '基本达标', 'B+': '充分达标', A: '优秀' },
  algorithm: '最低条款证实违反取 C，有未知或全不适用则不可评。最低全部满足得 B，增强、优秀逐级要求适用集合非空且全部满足。维度取条款与本维上限的最低值，基础取两个核心维度最终等级的最低值，总体再取基础与总体上限的最低值。',
  formalIssueRule: '已采纳、授权人对本项目本事实修订的有效确认、定位证据、适用目标修订、未解决，且有效复核未推翻或要求补证。按违反契约、触发条件和影响位置归并。',
  dimensions: [
    dimension('code', '代码实现', 'CODE', [
      ['主路径输出和约定副作用与需求一致', '每项可执行行为变更（含重构）', '目标实现位置与主路径契约及可复查的实际行为'],
      ['所有适用的边界与异常都有明确分支及状态', '边界、非法输入、重试、接口、鉴权、迁移', '分支位置、异常路径和状态证据'],
      ['独立集成或恢复路径均有直接实证', '另一调用方、跨版本、跨权限域或中断恢复', '独立验证记录和最终状态']
    ]),
    dimension('testing', '测试充分度', 'TEST', [
      ['主路径有可复核的断言及目标修订的运行结果', '每项可执行行为变更', '测试文件与断言行、运行修订、运行产物及实际结果'],
      ['适用边界、异常和风险场景均有可执行断言及结果', '每个适用风险场景', '对应场景的断言和运行记录'],
      ['独立集成或中断恢复核对最终状态', '每个适用的独立验证场景', '独立用例、最终状态断言和运行记录']
    ]),
    dimension('designDoc', '设计文档', 'DOC', [
      ['现行目标、决策及对应实现可定位，基本契约一致', '已读取并引用有效规范设计或架构文档', '版本匹配的章节和对应实现位置'],
      ['约束、失败行为与取舍有章节和实现对照', '每项适用设计约束', '引用章节与实现分支'],
      ['决策后果与验证方案可追溯到独立验证结果', '适用的独立验证方案', '引用章节与独立验证产物']
    ])
  ],
  gates: [
    ['G01', 'overall', '已确认 blocker', 'C', '阻断合并，变更负责人修复并复审', '正式事实、触发条件和阻塞影响'],
    ['G02', 'overall', '已证实严重安全影响', 'C', '阻断合并，修复并复审安全边界', '正式事实与受影响权限域'],
    ['G03', 'overall', '已证实持久数据不可恢复', 'C', '阻断合并，修复并验证恢复', '正式事实与恢复链核对'],
    ['G04', 'overall', '现行消费者被破坏且缺少兼容迁移', 'C', '阻断合并，补兼容或迁移并复审', '正式事实、消费者与迁移路径核对'],
    ['G05', 'overall+ownedCore', '已确认 major', 'B', '评审人登记负责人及处置决定', '正式事实、影响及确认的违反契约归属'],
    ['G06', 'overall', '关键文件检查失败或漏检', 'B', '待补验，执行人补查关键文件', '关键文件清单与成功产物'],
    ['G07', 'overall', '有效说明覆盖低于阈值', 'B', '待补验，说明负责人补齐', '应说明 hunk 与有效说明修订'],
    ['G08', 'testing', '已核实关键场景缺测试', 'B', '测试负责人补测，必验项待补验', '已核对的测试清单及调用路径'],
    ['G09', 'code', '已列出的关键实现前提缺验证', 'B', '实现负责人补证，必验项待补验', '实现位置、前提与验证清单'],
    ['G10', 'process', '强制 ADR 缺失、无效或核对未完成', null, '待补验，评审人核对 ADR', '适用触发条件及 ADR 版本与核对记录']
  ].map(([id, scope, condition, cap, disposition, evidenceRequired]) =>
    ({ id, scope, condition, cap, disposition, evidenceRequired })),
  designTriggers: ['authorizationBoundary', 'persistenceMigration', 'incompatiblePublicContract'],
  explanationThreshold: 100,
  denominators: { files: '冻结范围内去重的应检文件，分子为目标修订上完整检查成功的文件',
    keyFiles: '已登记的关键文件子集，分子为其中成功检查的文件',
    hunks: '去重的应说明 hunk，分子为目标改动可读且非错误占位的当前说明版本',
    zero: '零分母为 N/A；无有效检查则不可评级，无应说明 hunk 跳过 G07' },
  confidenceRules: [
    ['reject', null, '任务运行中、输入指纹失配或绑定版本无效'],
    ['unrated', 'unrated', '无可评核心改动、无成功检查或任一核心最低档无法判定'],
    ['incomplete', 'low', '应检失败或漏检、关键上下文缺失或说明低于阈值'],
    ['complete', 'medium', '未处置候选、开放关键提问、次要证据未知或说明达标但未满'],
    ['complete', 'high', '适用核心证据齐全，检查成功，说明全覆盖或 N/A，候选已处置']
  ].map(([status, level, condition], priority) => ({ priority, status, level, condition })),
  dispositionPriority: ['阻断合并', '待补验', '责任人处置 major', '交评审人决定']
};
policy.contentHash = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
const STANDARD = freeze(policy);
const versions = new Map([[STANDARD.version, STANDARD]]);

function standardFor(version) {
  return versions.get(version || STANDARD.version) || null;
}

module.exports = { STANDARD, standardFor };
