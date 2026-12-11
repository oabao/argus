// 只有持 PG 租约的 handler 设置此上下文。排队中的模型调用、网络重试及迟到的回调都继承同一世代。
'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
let executions;

function withJobLease(lease, handler) {
  executions ||= new AsyncLocalStorage();
  return executions.run(lease, handler);
}

function currentJobLease() { return executions?.getStore(); }

function checkJobLease(startingCall = false) {
  currentJobLease()?.check(startingCall);
}

module.exports = { withJobLease, currentJobLease, checkJobLease };
