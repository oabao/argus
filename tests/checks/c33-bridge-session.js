// tests/checks/c33-bridge-session.js —— 桥接会话复用参数（EXP-14：sessionId → CLI 参数）
//
// 背景：EXP-14 之前被标 partial，理由是「--resume 落进 CLI 要真实 agent CLI 才能验」。
// 其实 sessionArgs(agentName, cfg) 是桥接里的**纯函数**——只吃 agentName 和 cfg.sessionId
// 两个输入，返回 CLI 参数数组；「sessionId 是否正确落成 --resume/--session/--session-id」
// 这条契约完全可以离线单测。真正要端到端的是「参数传给 CLI 后能否恢复会话」，那不属于单测。
//
// 本文件把这条契约钉成可执行断言（从 server.js 抽出的 local-agent/lib/session-args.js）：
//   claude        → ['--resume', id]      （Claude Code 同源，续会话用 --resume）
//   costrict+csc  → ['--resume', id]      （CoStrict CSC，Claude Code 兼容）
//   costrict+cs   → ['--session', id]     （opencode 内核，用 --session）
//   opencode      → ['--session', id]
//   dsh           → ['--session-id', id]  （DeepSeek Harness 采纳指定 Session）
//   codex/custom/未知 → []                 （codex --ephemeral 不保留会话；custom 无法通用）
//   sessionId 为空（空串/undefined/缺失）→ []  （不强行续会话，退化为全新会话）
//
// 三条硬口径（与 c30/c31/c32 一致）：
//   ① 断言写「用户期望」，不写实现产物；
//   ② 纯函数离线直测，不拉真实 agent / 真 LLM；
//   ③ async 断言一律 await R.checkAsync(...)（本组全同步，故用 R.check）。
//
// 零依赖：只用 node 内置模块 + tests/lib。
'use strict';
const path = require('path');
const H = require('../lib/harness');
const { ROOT } = H;

const { sessionArgs, isCscStyle } = require(path.join(ROOT, 'local-agent', 'lib', 'session-args'));

const R = H.createRunner('桥接会话复用参数（sessionId → CLI 参数，EXP-14）');
R.begin();

// 数组按「内容」比较（JS 数组 === 比较的是引用，必须展开比较）
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- claude ----------
R.check('claude + sessionId → 应得 --resume 参数（用户期望能续上上一轮会话）',
  eq(sessionArgs('claude', { sessionId: 'sess-123' }), ['--resume', 'sess-123']),
  JSON.stringify(sessionArgs('claude', { sessionId: 'sess-123' })));
R.check('claude + 空串 sessionId → 应不加任何参数（退化为全新会话）',
  eq(sessionArgs('claude', { sessionId: '' }), []));
R.check('claude + 缺失 sessionId → 应不加任何参数',
  eq(sessionArgs('claude', {}), []));

// ---------- costrict（csc / cs 两种形态） ----------
R.check('costrict + csc 形态（bin=csc）→ 应得 --resume（Claude Code 兼容续会话）',
  eq(sessionArgs('costrict', { sessionId: 'sess-123', bin: 'csc' }), ['--resume', 'sess-123']));
R.check('costrict + csc 形态（bin=costrict）→ 应得 --resume',
  eq(sessionArgs('costrict', { sessionId: 'sess-123', bin: 'costrict' }), ['--resume', 'sess-123']));
R.check('costrict + csc 形态（bin=costrict-cli）→ 应得 --resume',
  eq(sessionArgs('costrict', { sessionId: 'sess-123', bin: 'costrict-cli' }), ['--resume', 'sess-123']));
R.check('costrict + 带路径的 csc（/usr/local/bin/csc）→ 应得 --resume',
  eq(sessionArgs('costrict', { sessionId: 'sess-123', bin: '/usr/local/bin/csc' }), ['--resume', 'sess-123']));
R.check('costrict + cs 形态（opencode 内核，bin=cs）→ 应得 --session 而非 --resume',
  eq(sessionArgs('costrict', { sessionId: 'sess-123', bin: 'cs' }), ['--session', 'sess-123']));
R.check('costrict + 带路径的 cs（/opt/bin/cs）→ 应得 --session',
  eq(sessionArgs('costrict', { sessionId: 'sess-123', bin: '/opt/bin/cs' }), ['--session', 'sess-123']));
R.check('costrict + 未写 bin（默认按 cs/opencode 内核处理）→ 应得 --session',
  eq(sessionArgs('costrict', { sessionId: 'sess-123' }), ['--session', 'sess-123']));
R.check('costrict + 空 sessionId → 应不加任何参数',
  eq(sessionArgs('costrict', { sessionId: '', bin: 'csc' }), []));

// ---------- opencode ----------
R.check('opencode + sessionId → 应得 --session 参数',
  eq(sessionArgs('opencode', { sessionId: 'sess-123' }), ['--session', 'sess-123']));
R.check('opencode + 空 sessionId → 应不加任何参数',
  eq(sessionArgs('opencode', { sessionId: '' }), []));

// ---------- dsh ----------
R.check('dsh + sessionId → 应得 --session-id 参数（DeepSeek Harness 采纳指定 Session）',
  eq(sessionArgs('dsh', { sessionId: 'sess-123' }), ['--session-id', 'sess-123']));
R.check('dsh + 空 sessionId → 应不加任何参数',
  eq(sessionArgs('dsh', { sessionId: '' }), []));

// ---------- 不加参数的形态 ----------
R.check('codex + sessionId → 应不加任何参数（--ephemeral 天生不保留会话）',
  eq(sessionArgs('codex', { sessionId: 'sess-123' }), []));
R.check('custom + sessionId → 应不加任何参数（无法通用，退化为无状态）',
  eq(sessionArgs('custom', { sessionId: 'sess-123' }), []));
R.check('未知 agent + sessionId → 应不加任何参数',
  eq(sessionArgs('unknown-agent', { sessionId: 'sess-123' }), []));

// ---------- 边界：sessionId 取值 ----------
R.check('sessionId 为 undefined → 应不加任何参数',
  eq(sessionArgs('claude', { sessionId: undefined }), []));
R.check('sessionId 为 null → 应不加任何参数',
  eq(sessionArgs('claude', { sessionId: null }), []));

// ---------- isCscStyle：csc/cs 形态判别 ----------
R.check('isCscStyle(bin=csc) 应判为 csc 形态（用 --resume）', isCscStyle({ bin: 'csc' }) === true);
R.check('isCscStyle(bin=costrict) 应判为 csc 形态', isCscStyle({ bin: 'costrict' }) === true);
R.check('isCscStyle(bin=costrict-cli) 应判为 csc 形态', isCscStyle({ bin: 'costrict-cli' }) === true);
R.check('isCscStyle(带路径的 csc) 应判为 csc 形态', isCscStyle({ bin: '/usr/local/bin/csc' }) === true);
R.check('isCscStyle(bin=cs) 应判为非 csc 形态（opencode 内核）', isCscStyle({ bin: 'cs' }) === false);
R.check('isCscStyle(bin 为空串) 应判为非 csc 形态', isCscStyle({ bin: '' }) === false);
R.check('isCscStyle(cfg 缺失 bin) 应判为非 csc 形态且不抛异常', isCscStyle({}) === false);
R.check('isCscStyle(cfg 为 undefined) 应判为非 csc 形态且不抛异常', isCscStyle(undefined) === false);

process.exit(R.done() ? 1 : 0);
