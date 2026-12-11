'use strict';

const { isValidInstanceId } = require('../gitlab/identity');
function sensitiveKey(key) {
  const name = String(key).replace(/[-_\s]/g, '').toLowerCase();
  return ['pass','argussmtppass','ratingmail','confirmation'].includes(name) ||
    /token|secret|password|passwd|apikey|authorization|credential|privatekey|accesskey|cookie/.test(name);
}
const sensitivePaths = new Set([
  '/api/gitlab/instances/save', '/api/gitlab/instances/reveal-secret', '/api/gitlab/instances/regenerate-secret',
  '/api/gitlab/instances/test', '/api/gitlab/instances/test-git',
  '/api/auth/login', '/api/auth/logout', '/api/auth/register', '/api/auth/config', '/api/auth/me',
  '/api/users/list', '/api/users/create', '/api/users/update', '/api/users/delete', '/api/users/password',
  '/api/rating/mail/preview', '/api/rating/mail/send', '/api/rating/mail/retry', '/api/rating/mail/log',
  '/api/settings', '/api/llm/test', '/api/agent/status'
]);
const sensitivePath = pathname => sensitivePaths.has(pathname) || /^\/api\/.*(?:credential|password|secret|token)/i.test(pathname);

// 敏感请求从固定字段构造日志；任意正文、错误、用户名和查询串都不能进入这条记录。
function apiLogEntry(req, res, pathname, ms) {
  const entry = {
    kind: 'api', level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
    method: req.method, path: pathname, status: res.statusCode, ms
  };
  if (sensitivePath(pathname)) {
    entry.path = sensitivePaths.has(pathname) ? pathname : '(sensitive)';
    entry.action = entry.path.split('/').pop();
    entry.instanceId = isValidInstanceId(req._runlogInstance) ? req._runlogInstance : '';
    entry.result = res.statusCode < 400 ? 'ok' : 'failed';
  } else {
    entry.actor = req._runlogUser || '';
    entry.req = req._runlogBody;
    entry.res = res._runlogRes?.body;
  }
  return entry;
}

module.exports = { sensitiveKey, sensitivePath, apiLogEntry };
