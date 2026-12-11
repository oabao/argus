#!/usr/bin/env node
'use strict';
const { setTimeout: delay } = require('node:timers/promises');
const { S3Client } = require('../app/src/storage/s3store');

async function ensureBucket(client) {
  try { await client.checkBucket(); return; }
  catch (e) {
    if (e.upstreamStatus !== 404 || e.s3Code !== 'NoSuchBucket') throw e;
    /* silent-ok: 服务确认桶不存在，进入 CreateBucket。 */
  }

  // 已有桶永远不重发 CreateBucket（包括 us-east-1），以免影响既有 ACL。
  if (!/^[a-z0-9-]+$/.test(client.region)) throw new Error('S3 region 不合法');
  const body = client.region === 'us-east-1' ? '' :
    `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${client.region}</LocationConstraint></CreateBucketConfiguration>`;
  try { await client.put('', body); }
  catch (e) {
    if (e.upstreamStatus !== 409 || e.s3Code !== 'BucketAlreadyOwnedByYou') throw e;
    /* silent-ok: 同一身份刚完成并发建桶，下面仍会检查桶可读。 */
  }
  await client.checkBucket();
}

async function main() {
  const env = process.env;
  const client = new S3Client({ endpoint: env.ARGUS_S3_ENDPOINT, region: env.ARGUS_S3_REGION || 'us-east-1',
    bucket: env.ARGUS_S3_BUCKET, accessKey: env.ARGUS_S3_ACCESS_KEY, secretKey: env.ARGUS_S3_SECRET_KEY });
  const until = Date.now() + (process.argv.includes('--wait') ? 90000 : 0);
  for (;;) {
    try { await ensureBucket(client); break; }
    catch (e) {
      const transient = ['ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT'].includes(e.code) ||
        e.upstreamStatus >= 500 || e.upstreamStatus === 429 || e.s3Code === 'OperationAborted';
      if (!transient || Date.now() >= until) throw e;
      console.error('[s3-init] 等待 S3 就绪：' + e.message);
      await delay(2000);
    }
  }
  console.log('[s3-init] 桶已就绪：' + client.bucket);
}

if (require.main === module) main().catch(e => { console.error('[s3-init] ' + e.message); process.exitCode = 1; });
