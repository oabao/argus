// mcp/tools.js —— MCP 工具注册表（与 REST 一一对应，映射到触发服务）
//
// 每个 tool 的 inputSchema 与 docs/API-MCP外部触发设计.md §3.3 同源，保证 REST/MCP 契约一致。
// 这里的 run 只做「参数直传 + 触发服务调用 + 结果直出」，不做二次校验/估算/入队（那些只在 trigger.js 一份）。
'use strict';

const { reviewForRatingAccess } = require('../core/contract');

const EXPLAIN_SCHEMA = {
  type: 'object',
  properties: {
    repo: { type: 'string', description: '本地 git 工作树路径（mr 模式可省略）' },
    base: { type: 'string', description: 'base 分支/ref（必填；mr 模式为 MR source 分支名）' },
    target: { type: 'string', description: 'target 分支/ref（必填；mr 模式为 MR target 分支名）' },
    key: { type: 'string', description: '16 位 hex，传了必须与 storeKey(repo,base,target) 一致' },
    force: { type: 'boolean' },
    paths: { type: 'array', items: { type: 'string' } },
    hunkIds: { type: 'array', items: { type: 'string' } },
    useKb: { type: 'boolean' },
    confirmCost: { type: 'boolean' },
    viaAgent: { type: 'boolean' },
    flowchart: { type: 'boolean' },
    journey: { type: 'boolean' },
    autoCritic: { type: 'boolean' },
    intent: { type: 'string' },
    intentFile: { type: 'string', description: '服务器本地文件路径（dataDir/codeDir 内）' },
    tools: { type: 'object', properties: { explain: { type: 'array', items: { type: 'string' } } } },
    // v2.18：评审组合（名字或 ID）。传了即接管 tools / viaAgent / mode / arbitrator；
    // 同时传其它选择参数会被 400 拒绝（PRESET_CONFLICT），不会静默忽略。
    preset: { type: 'string', description: '评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询' },
    skipDirs: { type: 'array', items: { type: 'string' } },
    skipNonCode: { type: 'boolean' },
    kbBranchPlan: { type: 'object' },
    mr: { type: 'object', properties: { projectId: { type: 'string' }, iid: { type: 'number' } } },
    replaceActive: { type: 'boolean' },
    idem: { type: 'string', description: '幂等键（≤128 字符）' }
  },
  required: ['base', 'target']
};

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    repo: { type: 'string' },
    base: { type: 'string' },
    target: { type: 'string' },
    key: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' } },
    useKb: { type: 'boolean' },
    confirmCost: { type: 'boolean' },
    mode: { type: 'string', enum: ['single', 'parallel', 'agent'] },
    autoVerify: { type: 'boolean' },
    intent: { type: 'string' },
    intentFile: { type: 'string' },
    tools: { type: 'object', properties: { check: { type: 'array', items: { type: 'string' } } } },
    // v2.18：评审组合（名字或 ID）。传了即接管 tools / viaAgent / mode / arbitrator。
    preset: { type: 'string', description: '评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询' },
    skipDirs: { type: 'array', items: { type: 'string' } },
    skipNonCode: { type: 'boolean' },
    kbBranchPlan: { type: 'object' },
    mr: { type: 'object', properties: { projectId: { type: 'string' }, iid: { type: 'number' } } },
    replaceActive: { type: 'boolean' },
    idem: { type: 'string' }
  },
  required: ['base', 'target']
};

function createTools(trigger) {
  const defs = [
    {
      name: 'review_trigger_explain',
      description: '触发「生成 AI 说明」（等价 POST /api/generate）',
      minRole: 'developer',
      inputSchema: EXPLAIN_SCHEMA,
      run: (args, ctx) => trigger.triggerExplain(args, ctx)
    },
    {
      name: 'review_trigger_check',
      description: '触发「运行 AI 检查」（等价 POST /api/findings/generate）',
      minRole: 'reviewer',
      inputSchema: CHECK_SCHEMA,
      run: (args, ctx) => trigger.triggerFindings(args, ctx)
    },
    {
      name: 'review_job_status',
      description: '按 repo+base+target（或 key）查任务状态（等价 GET /api/external/status）',
      minRole: 'viewer',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string' }, base: { type: 'string' }, target: { type: 'string' },
          key: { type: 'string' }
        }
      },
      run: (args, ctx) => trigger.jobStatus(args)
    },
    {
      name: 'review_findings',
      description: '查检查结果与阻塞性问题（等价 GET /api/external/findings）',
      minRole: 'viewer',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string' }, base: { type: 'string' }, target: { type: 'string' },
          key: { type: 'string' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'info'] },
          status: { type: 'string', enum: ['draft', 'adopted', 'dismissed'] },
          limit: { type: 'number' }
        }
      },
      run: (args, ctx) => trigger.findingsQuery(args)
    },
    {
      name: 'review_history',
      description: '查历史 + 当时配置快照（等价 GET /api/external/history）',
      minRole: 'viewer',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string' }, base: { type: 'string' }, target: { type: 'string' },
          key: { type: 'string' }
        }
      },
      run: (args, ctx) => trigger.historyQuery(args)
    },
    {
      name: 'review_estimate',
      description: '触发前成本预评估（等价 POST /api/external/estimate）',
      minRole: 'developer',
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string' }, base: { type: 'string' }, target: { type: 'string' },
          kind: { type: 'string', enum: ['explain', 'findings'] },
          paths: { type: 'array', items: { type: 'string' } },
          useKb: { type: 'boolean' }, mode: { type: 'string' },
          hunkIds: { type: 'array', items: { type: 'string' } },
          tools: { type: 'object' },
          // v2.18：评审组合（名字或 ID）；与 tools/mode 互斥
          preset: { type: 'string', description: '评审组合名或 ID（ps_xxxxxxxx）；可用 list_presets 查询' },
          skipDirs: { type: 'array', items: { type: 'string' } },
          skipNonCode: { type: 'boolean' }
        },
        required: ['repo', 'base', 'target']
      },
      run: async (args, ctx) => {
        // v2.18：组合需要用户上下文才能解析可见性，因此把 ctx 一起传下去
        const r = await trigger.estimate(args, ctx);
        if (!r.ok) {
          const out = { error: r.error };
          if (r.reason) out.reason = r.reason;
          if (r.missing) out.missing = r.missing;
          if (r.preset) out.preset = r.preset;
          return out;
        }
        const est = r.estimate;
        if (r.warnings && r.warnings.length) est.warnings = r.warnings;
        return est;
      }
    },
    {
      // v2.18：列出「我能用的评审组合」—— 外部调用方先拿到名字/ID，再在触发时传 preset
      name: 'list_presets',
      description: '列出当前账号可见的评审组合（含 mode / issues / canEdit）；等价 GET /api/presets',
      minRole: 'viewer',
      inputSchema: { type: 'object', properties: {} },
      run: (args, ctx) => trigger.listPresets(ctx)
    },
    {
      name: 'review_version',
      description: '取历史某版本产物（等价 GET /api/external/review-version）',
      minRole: 'viewer',
      inputSchema: {
        type: 'object',
        properties: { key: { type: 'string' }, version: { type: 'string' } },
        required: ['key', 'version']
      },
      run: async (args, ctx) => {
        const r = await trigger.reviewVersion(args);
        if (!r.ok) return { error: r.error };
        const allowed = r.store.mr || (ctx?.allowRepo && ctx.allowRepo(r.store.repo));
        return reviewForRatingAccess(r.store, allowed);
      }
    }
  ];

  return {
    list: () => defs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    find: (name) => defs.find(d => d.name === name),
    call: (name, args, ctx) => {
      const d = defs.find(x => x.name === name);
      if (!d) {
        const e = new Error('工具不存在：' + name);
        e.code = -32602;
        throw e;
      }
      return d.run(args || {}, ctx);
    }
  };
}

module.exports = { createTools, EXPLAIN_SCHEMA, CHECK_SCHEMA };
