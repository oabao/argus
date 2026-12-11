// 同一站点的所有副本使用同一个 siteId、PG schema 和凭据主密钥。
'use strict';

function validateDeployment(config, env = process.env) {
  if (config.deployment != null && (typeof config.deployment !== 'object' || Array.isArray(config.deployment))) {
    throw new Error('deployment 必须是包含 mode 的配置段');
  }
  const mode = config.deployment?.mode ?? 'standalone';
  if (mode === 'standalone') return { mode };
  if (mode !== 'active-active') throw new Error('deployment.mode 必须为 standalone 或 active-active');
  const siteId = config.deployment.siteId;
  if (typeof siteId !== 'string' || !siteId.trim()) throw new Error('active-active 需要非空 deployment.siteId');
  if (config.storage?.metadata !== 'postgres') throw new Error('active-active 需要 storage.metadata: postgres');
  if (config.queue?.driver !== 'pg') throw new Error('active-active 需要 queue.driver: pg');
  if (config.storage?.artifacts !== 's3') throw new Error('active-active 需要 storage.artifacts: s3');
  if (!env.ARGUS_SECRET_KEY?.trim()) throw new Error('active-active 需要部署方注入共享 ARGUS_SECRET_KEY');
  return { mode, siteId: siteId.trim() };
}

module.exports = { validateDeployment };
