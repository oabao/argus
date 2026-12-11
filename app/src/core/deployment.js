// 同一站点的所有副本使用同一个 siteId、PG schema 和凭据主密钥。
'use strict';

function redisUrlValid(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'redis:' && !!url.hostname && /^\/?\d*$/.test(url.pathname);
  } catch (e) { return false; /* silent-ok: 由配置校验统一报告具体缺项。 */ }
}

// 只替换 AA 配置中完整的 ${NAME} 标量。YAML 已解析，密钥里的 #、冒号等保持原值。
function resolveDeploymentEnv(config, env = process.env) {
  if (config.deployment?.mode !== 'active-active') return config;
  function expand(obj) {
    for (const [key, value] of Object.entries(obj)) {
      if (value && typeof value === 'object') expand(value);
      else if (typeof value === 'string') {
        const match = /^\$\{([A-Z_][A-Z_0-9]*)\}$/.exec(value);
        if (!match) continue;
        if (!env[match[1]]) throw new Error('AA 配置缺少环境变量 ' + match[1]);
        obj[key] = env[match[1]];
      }
    }
  }
  expand(config);
  return config;
}

function validateDeployment(config, env = process.env) {
  if (config.deployment != null && (typeof config.deployment !== 'object' || Array.isArray(config.deployment))) {
    throw new Error('deployment 必须是包含 mode 的配置段');
  }
  const mode = config.deployment?.mode ?? 'standalone';
  if (mode === 'standalone') return { mode };
  if (mode !== 'active-active') throw new Error('deployment.mode 必须为 standalone 或 active-active');
  const siteId = config.deployment.siteId;
  const missing = [];
  if (typeof siteId !== 'string' || !siteId.trim()) missing.push('非空 deployment.siteId');
  if (config.storage?.metadata !== 'postgres') missing.push('storage.metadata: postgres');
  if (config.queue?.driver !== 'pg') missing.push('queue.driver: pg');
  if (config.storage?.artifacts !== 's3') missing.push('storage.artifacts: s3');
  if (!require('../gitlab/secretCrypto').toKeyBuffer(env.ARGUS_SECRET_KEY)) missing.push('共享 ARGUS_SECRET_KEY（32 字节密钥）');
  if (!redisUrlValid(config.queue?.redis?.url)) {
    missing.push('queue.redis.url（redis:// 主机地址，可指定数据库编号）');
  }
  if (missing.length) throw new Error('active-active 需要：' + missing.join('、'));
  return { mode, siteId: siteId.trim() };
}

module.exports = { validateDeployment, resolveDeploymentEnv };
