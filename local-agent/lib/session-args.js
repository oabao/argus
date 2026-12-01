'use strict';
// local-agent/lib/session-args.js —— 会话复用参数的纯函数（从 server.js 抽出，便于离线单测）
//
// 只做「把调用方给的 sessionId 映射成各 CLI 的会话复用参数」这一件事，不碰进程/网络/文件。
// 供 server.js require 使用，测试直接 require 本文件即可（零副作用）。

// CoStrict 有两个形态完全不同的 CLI，靠可执行文件名区分：
//   cs  —— opencode 内核：cs run [message..] --format json，输出 {type:'text',part:{text}}
//   csc —— CoStrict CSC，Claude Code 兼容：csc -p "prompt" --output-format stream-json
//          （文档：docs.costrict.ai/en/csc/reference/cli-reference；它没有 run 子命令，
//            把 run 当子命令传会报 "too many arguments. Expected 1 argument but got 2."）
const CSC_STYLE = /(^|\/)(csc|costrict|costrict-cli)(\.\w+)?$/;
const isCscStyle = (cfg) => CSC_STYLE.test(String((cfg && cfg.bin) || ''));

// 会话复用参数 —— 只有调用方给了 sessionId 才加；各 CLI 形态不同。
// claude / csc（Claude Code 同源）用 --resume；cs / opencode（opencode 内核）用 --session。
// codex 的 exec --ephemeral 天生不保留会话，custom 无法通用 —— 这两者不加（退化为无状态）。
// dsh：--session-id 采纳指定 Session（未知 id 直接报错，由 runAgent 的「全新会话」兜底级接住）。
function sessionArgs(agentName, cfg) {
  const id = cfg.sessionId;
  if (!id) return [];
  if (agentName === 'claude') return ['--resume', id];
  if (agentName === 'costrict') return isCscStyle(cfg) ? ['--resume', id] : ['--session', id];
  if (agentName === 'opencode') return ['--session', id];
  if (agentName === 'dsh') return ['--session-id', id];
  return [];
}

module.exports = { sessionArgs, isCscStyle, CSC_STYLE };
