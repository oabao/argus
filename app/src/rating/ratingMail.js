'use strict';
const { randomUUID } = require('node:crypto');
const smtp = require('./smtp');
const { mailPreview } = require('../report/ratingReport');

const editable = ['enabled', 'host', 'port', 'secure', 'user', 'from', 'pass'];
function publicSettings(config, saved) {
  const { pass, ...view } = smtp.mailConfig(config, saved);
  return { ...view, port: Number.isFinite(view.port) ? view.port : 587, hasPass: Boolean(pass) };
}
function updateSettings(config, saved, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.keys(patch).some(k => !editable.includes(k) && !['hasPass','rejectUnauthorized'].includes(k))) {
    throw Object.assign(new Error('评级邮件设置字段无效'), { status: 400 });
  }
  // 兼容把 GET 视图整体回传的客户端：只合并可编辑字段，空密码保留。
  const fields = Object.fromEntries(Object.entries(patch).filter(([k,v]) => editable.includes(k) && !(k === 'pass' && v === '')));
  const current = publicSettings(config, saved);
  if (Object.entries(fields).every(([k,v]) => v === current[k])) return saved;
  const next = { ...saved, ...fields };
  if (fields.user === '') next.pass = '';
  const effective = smtp.mailConfig(config, next);
  const problem = smtp.configProblem(effective);
  if (problem && (effective.enabled !== false || Object.keys(fields).some(k => k !== 'enabled'))) {
    throw Object.assign(new Error(problem), { status: 400 });
  }
  return next;
}

async function mailLog(meta, key, ratingId) {
  try {
    return (await meta.list('ratingMailLog', { strict: true })).filter(r => r.key === key && r.ratingId === ratingId)
      .sort((a, b) => b.attempt - a.attempt);
  } catch { throw new Error('评级邮件审计读取失败，请核对存储状态'); }
}
async function deliver({ meta, config, key, rating, actor, to, retry }) {
  const requested = smtp.recipients(to);
  if (!retry) smtp.requireConfig(config);
  const rows = await mailLog(meta, key, rating.ratingId);
  const known = new Set(rows.flatMap(r => r.to));
  if (retry) {
    if (!requested.some(t => known.has(t))) throw Object.assign(new Error('没有对应的发送记录'), { status: 404 });
    smtp.requireConfig(config);
  }
  const successful = new Set(rows.flatMap(r => r.accepted));
  const uncertain = new Set(rows.flatMap(r => r.result === 'pending' ? r.to : r.uncertain || []));
  const targets = requested.filter(t => !successful.has(t) && (!retry || known.has(t)));
  const deliverable = targets.filter(t => !uncertain.has(t));
  if (deliverable.length < targets.length && (!retry || !deliverable.length)) {
    throw Object.assign(new Error('有发送记录正在处理或回执未知，请核对邮件服务器记录'), { status: 409 });
  }
  if (!deliverable.length) return { ok: true, accepted: [], rejected: [] };

  const preview = mailPreview(rating, key);
  const row = { id: randomUUID(), key, ratingId: rating.ratingId, actor, at: new Date().toISOString(),
    to: deliverable, accepted: [], rejected: [], uncertain: [], error: null, result: 'pending', attempt: (rows[0]?.attempt || 0) + 1 };
  // 先落盘占用尝试号，避免多个实例在同一批收件人上同时投递。进程中断会保留 pending。
  await meta.reserveRatingMail(row);
  let receipt;
  try {
    receipt = await smtp.sendMail(config, deliverable, preview);
  } catch (e) {
    const uncertain = e.uncertain || [];
    const rejected = deliverable.filter(t => !uncertain.includes(t));
    await meta.put('ratingMailLog', { ...row, rejected, uncertain, result: uncertain.length ? 'unknown' : 'failed', error: e.stage });
    throw Object.assign(e, { delivery: { ok: false, accepted: [], rejected, uncertain } });
  }
  await meta.put('ratingMailLog', { ...row, accepted: receipt.accepted, rejected: receipt.rejected,
    result: receipt.ok ? 'sent' : 'partial', error: receipt.ok ? null : 'RCPT' });
  return receipt;
}
module.exports = { publicSettings, updateSettings, mailLog, deliver };
