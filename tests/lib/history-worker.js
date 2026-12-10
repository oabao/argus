// 仅由 u22 通过 NODE_OPTIONS 装入隔离子进程。用 IPC 控制真实队列 handler 的检查点。
'use strict';
if (process.send) {
  const { createRequire } = require('module');
  const appRequire = createRequire(require('path').join(process.cwd(), 'server.js'));
  const { InProcessQueue, enqueueFollowUp } = appRequire('./src/queue/inqueue');
  const resume = InProcessQueue.prototype.resume;
  InProcessQueue.prototype.resume = async function () {
    const gates = new Map();
    for (const type of ['generate', 'findings', 'journey', 'criticfix', 'clone']) {
      this.on(type, (job, ctx) => {
        ctx.report(job.label + ' 初始进度');
        return new Promise(resolve => gates.set(job.id, resolve));
      });
    }
    process.on('message', async cmd => {
      try {
        let value;
        const job = cmd.id && await this.get(cmd.id);
        switch (cmd.action) {
          case 'enqueue': value = this.enqueue(cmd.type, cmd.payload, cmd.label).id; break;
          case 'report': this.report(job, cmd.line); break;
          case 'finish':
            if (cmd.child) value = enqueueFollowUp(this, job, cmd.child, { key: job.payload.key }, cmd.child)?.id;
            if (cmd.error) job.error = cmd.error;
            gates.get(job.id)();
            gates.delete(job.id);
            await new Promise(resolve => setImmediate(resolve));
            break;
          case 'abandon': this.abandon(job.id, '由新版本接手'); break;
          case 'concurrency': this.concurrency = cmd.limit; this._pump(); break;
          default: throw Error('未知的控制命令');
        }
        process.send({ seq: cmd.seq, value });
      } catch (e) { process.send({ seq: cmd.seq, error: e.message }); }
    });
    return resume.call(this);
  };
}
