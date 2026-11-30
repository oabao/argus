// mcp/server.js —— MCP（Model Context Protocol）HTTP/SSE 服务（零依赖 JSON-RPC 2.0）
//
// 本期只做 HTTP/SSE 形态（复用 server.js 的 authGate + Bearer 鉴权），不引入 @modelcontextprotocol/sdk。
// 协议面（最小集）：initialize / notifications/initialized / tools/list / tools/call / ping。
// 每个 tool 映射到 trigger 服务的同一函数，与 REST 一一对应（见 tools.js）。
//
// 角色门禁与 REST 对齐：每个 tool 声明 minRole（generate=developer、check=reviewer、查询=viewer），
// 由 server.js 把 authGate 解出的 user 传进来，这里只做 atLeast 判断。
'use strict';

const { atLeast } = require('../core/auth');

function createMcpServer({ trigger, appVersion }) {
  const { createTools } = require('./tools');
  const tools = createTools(trigger);
  const serverInfo = { name: 'argus', version: appVersion || '2.15.53' };

  function rpcError(id, code, message) {
    return { jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } };
  }
  function rpcResult(id, result) {
    return { jsonrpc: '2.0', id: id == null ? null : id, result };
  }

  // tools/call 的结果按 MCP 约定包成 content 列表（text 内容）
  function toolResult(result) {
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  }
  function toolError(message) {
    return { isError: true, content: [{ type: 'text', text: message }] };
  }

  // 处理单条 JSON-RPC 请求（返回响应对象，或 null 表示「通知，不应响应」）
  async function dispatch(req, ctx) {
    const id = req && req.id;
    const method = req && req.method;
    const params = (req && req.params) || {};
    if (!req || req.jsonrpc !== '2.0') return rpcError(id, -32600, 'Invalid Request：不是 JSON-RPC 2.0');
    if (method === 'notifications/initialized') return null;   // 通知：无响应
    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo
      });
    }
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list') return rpcResult(id, { tools: tools.list() });
    if (method === 'tools/call') {
      const name = String(params.name || '');
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const def = tools.find(name);
      if (!def) return rpcResult(id, toolError('工具不存在：' + name));
      if (!atLeast((ctx && ctx.user && ctx.user.role) || 'viewer', def.minRole)) {
        return rpcResult(id, toolError(`权限不足：工具 ${name} 至少需要「${def.minRole}」角色`));
      }
      try {
        const out = await def.run(args, ctx);
        return rpcResult(id, toolResult(out));
      } catch (e) {
        return rpcResult(id, toolError(String((e && e.message) || e)));
      }
    }
    return rpcError(id, -32601, 'Method not found：' + method);
  }

  // 处理一个 HTTP POST body（可能是单条请求或批量数组）
  async function handle(body, ctx) {
    if (Array.isArray(body)) {
      const out = [];
      for (const req of body) {
        const r = await dispatch(req, ctx);
        if (r) out.push(r);
      }
      return out;
    }
    return dispatch(body, ctx);
  }

  return { handle, tools };
}

module.exports = { createMcpServer };
