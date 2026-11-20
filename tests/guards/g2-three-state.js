// tests/guards/g2-three-state.js —— 守卫 2：区分「查过没有」与「没查成」
// 起因（两次真实事故）：
//   ① 32/32 文件全失败，界面每行仍打勾「✓ 未发现问题」（把「零结果」当「零发现」）；
//   ② 用户中途点「停止」，剩下没跑到的文件被算成「查过且没问题」。
// 这条守卫不去猜代码，而是**断言三态契约仍然存在**：谁负责区分、字段叫什么、文案分支有几档。
// 谁把 `allRunnersFailed` / `canceled` / `degraded` 这些判据删掉或改名为「未发现问题」，
// 守卫立刻红——因为那正是假绿的入口。
//
// 用法：node tests/guards/g2-three-state.js
'use strict';
const fs = require('fs');
const path = require('path');
const { APP, ROOT } = require('../lib/harness');
const { createRunner } = require('../lib/harness');
const R = createRunner('守卫 2：三态契约');

const detectorSrc = fs.readFileSync(path.join(APP, 'src/engine/detector.js'), 'utf8');
const journeySrc = fs.readFileSync(path.join(APP, 'src/engine/journey.js'), 'utf8');
const appJs = fs.readFileSync(path.join(APP, 'public/app.js'), 'utf8');

(function main() {
  R.begin();

  // ---------- 检查类（findings）：文件级失败必须与「零发现」分开 ----------
  R.check('detector 有文件级失败判据 allRunnersFailed', /allRunnersFailed/.test(detectorSrc));
  R.check('detector 把失败原因写进 job.failureSummary', /job\.failureSummary\s*=/.test(detectorSrc));
  R.check('detector 区分「没跑到」的文件数 unchecked', /unchecked/.test(detectorSrc));
  R.check('detector 把异常归类成人话（classifyError）', /function classifyError/.test(detectorSrc));
  R.check('detector 的失败原因会脱敏（redactErr）', /function redactErr/.test(detectorSrc));

  // 「✓ 未发现问题」必须受守卫条件约束：只在**代码行**里找（注释里提到这四个字不算）
  const isComment = (l) => /^\s*(\/\/|\*|\/\*)/.test(l);
  const dLines = detectorSrc.split('\n');
  const codeHits = [];
  dLines.forEach((l, i) => { if (/未发现问题/.test(l) && !isComment(l)) codeHits.push(i); });
  let guarded = codeHits.length > 0;
  for (const i of codeHits) {
    const around = dLines.slice(Math.max(0, i - 12), i + 3).join('\n');
    if (!/fileFailed|allRunnersFailed|allBatchesFailed|!failCount|failed\s*===\s*0/.test(around)) { guarded = false; break; }
  }
  R.check('「✓ 未发现问题」的每一处代码输出都在「确认成功」的分支里', guarded,
    codeHits.map(i => (i + 1) + ': ' + dLines[i].trim()).join(' | ').slice(0, 240));

  // ---------- 旅程：降级态必须显式 ----------
  R.check('journey 有降级计数 degraded', /degraded/.test(journeySrc));
  R.check('journey 区分「部分批失败」partial-order', /partial-order/.test(journeySrc));
  R.check('journey 记录知识点为空的原因 knowledgeWhyEmpty', /knowledgeWhyEmpty/.test(journeySrc));

  // ---------- 界面：空态必须能表达「未成功 / 被停止」 ----------
  R.check('界面空态提到「未成功」', /本次检查未成功/.test(appJs));
  R.check('界面空态区分「被中途停止」', /本次检查被中途停止/.test(appJs));
  R.check('界面不再出现「N 个文件都检查过了」这种绝对说法（只查代码行）',
    !appJs.split('\n').some(l => /个文件都检查过了/.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)),
    '注释里的措辞纪律说明不算');
  R.check('界面渲染失败摘要块', /fndFailPanel/.test(appJs));

  // ---------- 运行期：归类函数行为对得上 ----------
  const { classifyError } = require(path.join(APP, 'src/engine/detector.js'));
  const cases = [
    ['connect ECONNREFUSED 127.0.0.1:11434', 'net'],
    ['HTTP 401 Unauthorized', 'auth'],
    ['HTTP 404 model not found', 'notfound'],
    ['HTTP 429 too many requests', 'ratelimit'],
    ['HTTP 503 Service Unavailable', 'server'],
    ['请求超时（240s）', 'timeout'],
    ['bridge not running', 'agent'],
    ['输出不是合法 JSON', 'contract']
  ];
  let okAll = true;
  for (const [msg, want] of cases) {
    const got = classifyError(msg);
    const code = got && got.code;
    if (code !== want) { okAll = false; R.check(`classifyError 应把「${msg}」判为 ${want}`, false, '实际 ' + code); }
  }
  if (okAll) R.check('classifyError 八类归类全部正确', true);

  process.exit(R.done() ? 1 : 0);
})();
