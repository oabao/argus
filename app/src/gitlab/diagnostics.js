// Only fixed hints and known target identifiers leave the adapter. Upstream bodies may contain credentials.
'use strict';

function diagnosis(error, { stage = 'API', projectId, iid, write = false } = {}) {
  const status = Number(error?.upstreamStatus || /\bHTTP (\d{3})\b/.exec(error?.message || '')?.[1]) || null;
  const code = String(error?.cause?.code || error?.code || '');
  let reason = 'network', hint = '请检查 Argus 到 GitLab 地址、端口和代理的网络连通性。';
  if (error?.name === 'AbortError' || /TIMEOUT|TIMEDOUT/.test(code)) {
    reason = 'timeout'; hint = 'GitLab 请求超时，请检查代理、网络延迟及 GitLab 服务负载。';
  } else if (/ENOTFOUND|EAI_AGAIN/.test(code)) {
    reason = 'dns'; hint = 'DNS 解析失败，请在 Argus 服务所在环境检查实例主机名与 DNS 配置。';
  } else if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/i.test(code)) {
    reason = 'tls'; hint = 'TLS 证书验证失败。请核对主机名、证书有效期和完整证书链，为 Argus 服务配置受信 CA（自建 CA 可通过 NODE_EXTRA_CA_CERTS 加载）。';
  } else if (code === 'ERR_INVALID_URL') {
    reason = 'address'; hint = '请填写完整的 HTTP(S) GitLab 根地址及实际端口。';
  } else if (status === 401) {
    reason = 'token_invalid'; hint = '访问令牌无效或已过期，请在实例配置中更新 PAT。';
  } else if (status === 403) {
    reason = 'permission'; hint = write ? '写入权限不足。请核对 PAT 的 api 写权限和该账号在目标项目的角色。' : '访问被拒，请核对 PAT 的读取范围和账号对目标资源的权限。';
  } else if (status === 404 && projectId) {
    reason = iid ? 'mr_not_found' : 'project_invisible';
    hint = iid ? '请核对项目对该令牌可见，并在项目的合并请求列表核对 IID。' : '请核对项目 ID，并确认该令牌所属账号能查看此项目。';
  } else if (status === 404 || (status >= 300 && status < 400) || error instanceof SyntaxError || code === 'INVALID_API_RESPONSE') {
    reason = 'path'; hint = '请核对 GitLab 根路径（含反代子路径），确认 /api/v4 返回 GitLab JSON。';
  } else if (status) {
    reason = 'http'; hint = status === 429 ? '请求受限，请按 GitLab 限流策略稍后重试。' : '请查看 GitLab 和反向代理日志，核对该端点的响应。';
  }
  const target = [stage, projectId && ('项目 ' + projectId), iid && ('MR !' + iid)].filter(Boolean).join(' · ');
  return { reason, stage, upstreamStatus: status, projectId, iid,
    message: target + (status ? ' · GitLab HTTP ' + status : '') + '：' + hint };
}

module.exports = { diagnosis };
