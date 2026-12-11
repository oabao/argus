// A1~A4。进程内对接随包桥接的 HTTP handler；由它真正启动临时 CLI 并解析流。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createRunner, makeRepo } = require('../../tests/lib/harness');
const { createAgent } = require('../src/engine/agent');
const { createDetector } = require('../src/engine/detector');
const { createLlm } = require('../src/engine/llm');

(async () => {
  const R = createRunner('客户端选择、端点预设与桥接认证');
  R.begin();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-cli-'));
  const repo = makeRepo({ 'file.js': 'const value = 1;\n' });
  const savedFetch = global.fetch, savedConfig = process.env.GDE_CONFIG;
  const configPath = path.join(dir, 'bridge.json');
  process.env.GDE_CONFIG = configPath;
  const bridge = require('../../local-agent/server');
  const requests = [], errors = [];
  const request = (url, options) => new Promise(resolve => {
    const req = Object.assign(new EventEmitter(), {
      url: new URL(url).pathname, method: options.method || 'GET', headers: options.headers || {}
    });
    const chunks = [];
    const res = Object.assign(new EventEmitter(), {
      writeHead(status) { this.status = status; }, write(chunk) { chunks.push(chunk); },
      end(chunk) {
        if (chunk) chunks.push(chunk);
        for (const frame of chunks) {
          if (frame.startsWith('event: error\ndata: ')) errors.push(JSON.parse(frame.split('\ndata: ')[1]));
        }
        resolve(new Response(chunks.join(''), { status: this.status }));
      }
    });
    if (req.url === '/explain') requests.push(JSON.parse(options.body));
    bridge.emit('request', req, res);
    if (options.body) req.emit('data', options.body);
    req.emit('end');
  });
  const llm = createLlm(dir);
  const cfg = llm.loadSettings();
  cfg.defaultAgentId = 'main-agent';
  cfg.reviewAgents.push({ id: 'main-agent', agent: 'claude', enabled: true });
  llm.saveSettings(cfg);
  const agent = createAgent({ llm, dataDir: dir });
  const main = cfg.reviewAgents[0];
  const bin = path.join(dir, 'modified-claude');
  const fixture = path.join(dir, 'output');
  const invoke = async content => {
    fs.writeFileSync(fixture, content);
    return agent.agentExplain({ kind: 'hunk', repoPath: repo.dir, filePath: 'file.js', diffText: '+const value=1;' });
  };
  const diagnostic = 'Not logged in · Please run /login';
  const message = async fn => { try { await fn(); return ''; } catch (e) { return e.message; } };
  try {
    const bridgeConfig = { agents: { claude: { binPath: bin, env: { ANTHROPIC_BASE_URL: 'https://fixture.invalid/v1' } } } };
    fs.writeFileSync(configPath, JSON.stringify(bridgeConfig));
    fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
      'const fs = require("fs");\n' +
      'fs.appendFileSync(' + JSON.stringify(path.join(dir, 'calls')) + ', JSON.stringify({prompt:process.argv.at(-1),cwd:process.cwd(),endpoint:process.env.ANTHROPIC_BASE_URL})+"\\n");\n' +
      'fs.writeSync(1, fs.readFileSync(' + JSON.stringify(fixture) + '));\n', { mode: 0o700 });
    global.fetch = request;
    for (const client of ['claude', 'costrict', 'opencode']) {
      main.agent = client; llm.saveSettings(cfg);
      R.check('A1 ' + client + ' 空预设跟随桥接', agent.agentConfig().options.preset === '');
    }
    main.agent = 'claude';
    for (const preset of ['cs-deepseek', 'none']) {
      main.preset = preset; llm.saveSettings(cfg);
      R.check('A2 显式预设 ' + preset, agent.agentConfig().options.preset === preset);
    }
    main.preset = ''; llm.saveSettings(cfg);
    const own = await invoke('来自改造版客户端的说明\n');
    const seen = JSON.parse(fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim());
    R.check('A3 只选客户端，用桥接文件中的独立端点和可执行文件成功作答',
      own.answer.includes('来自改造版客户端') && own.agent === 'claude' && seen.endpoint === 'https://fixture.invalid/v1');
    const realRepoDir = fs.realpathSync(repo.dir);
    R.check('A4 CLI 的真实 cwd、/explain 的两个路径均为选中的仓库',
      fs.realpathSync(seen.cwd) === realRepoDir &&
      fs.realpathSync(requests[0].repoPath) === realRepoDir &&
      fs.realpathSync(requests[0].projectPath) === realRepoDir);
    const detector = createDetector({ queue: { on() {} }, agent, llm });
    const runner = { kind: 'agent', label: 'fixture', cfg: agent.agentConfig() };
    const id = 'cafedada';
    const file = { path: 'file.js', agentRepo: repo.dir,
      hunks: [{ id, header: '@@ -1 +1 @@', diffText: '+const uniqueChange = 1;' }] };
    const raw = { hunkId: id, severity: 'minor', category: 'bug', title: '候选甲', detectedBy: 'fixture' };
    const resultFrame = list => fs.writeFileSync(fixture, JSON.stringify({ type: 'result', result: JSON.stringify({ findings: list }) }));
    const cliCalls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    for (const findings of [[], [raw]]) {
      resultFrame(findings);
      const before = cliCalls().length;
      const out = await detector.detectWithAgent(file, repo.dir, false, runner, repo.dir);
      const calls = cliCalls().slice(before);
      const prompt = calls[0]?.prompt || '';
      R.check('Q1 CLI 检查与首轮解析，发现 ' + findings.length + ' 条',
        calls.length === 1 && out.ok && out.findings.length === findings.length && out.checkedIds.includes(id) &&
        prompt.includes('Detector') && prompt.includes('只读') && prompt.includes('{"findings":[]}') &&
        prompt.includes('evidence') && !prompt.includes('2-5 句') && prompt.split('uniqueChange').length === 2);
    }
    resultFrame([{ ...raw, verification: { status: 'confirmed' }, suppressed: {}, status: 'adopted' }]);
    const arb = await detector.arbitrate([raw, { ...raw, title: '候选乙', detectedBy: 'fixture2' }], file, new Set([id]), runner);
    const arbPrompt = cliCalls().at(-1).prompt;
    R.check('Q1 仲裁 CLI 只收一份候选和仲裁协议', arb.used && arbPrompt.includes('Arbitrator') &&
      arbPrompt.includes('严格 JSON') && arbPrompt.includes('只读') && !arbPrompt.includes('2-5 句') &&
      ['候选甲', '候选乙'].every(title => arbPrompt.split(title).length === 2));
    R.check('Q4 仲裁也不能写入平台处置字段', arb.findings[0].status === 'draft' &&
      !arb.findings[0].verification && !arb.findings[0].suppressed);
    for (const kind of ['findings', 'arbitrate']) {
      await agent.agentExplain({ kind, repoPath: repo.dir, filePath: 'file.js', question: '输出 JSON',
        diffText: '单独提供的材料' });
      const prompt = cliCalls().at(-1).prompt;
      R.check('Q1 分开提供任务与材料 ' + kind, prompt.includes('输出 JSON') && prompt.split('单独提供的材料').length === 2);
    }
    fs.writeFileSync(fixture, '普通回答');
    await agent.agentExplain({ kind: 'hunk', repoPath: repo.dir, filePath: 'file.js', diffText: '+x', question: '谁调用它？' });
    const ask = cliCalls().at(-1).prompt;
    R.check('Q1 普通追问保留简答要求', ask.includes('谁调用它？') && ask.includes('2-5 句'));
    main.preset = 'deepseek-anthropic'; llm.saveSettings(cfg);
    const success = await invoke('客户端已配置认证，无需平台密钥');
    R.check('A3 显式预设、平台没有 env/key 也允许试跑', success.answer.includes('无需平台密钥'));
    const before = requests.length;
    const err = await message(() => invoke(diagnostic));
    R.check('A3 试跑后，整条登录诊断作为可行动的错误返回', requests.length === before + 1 && /登录状态|API Key/.test(err));
    const partial = await message(() => invoke('部分正文\n' + JSON.stringify({
      type: 'result', is_error: true, subtype: 'error_during_execution', api_error_status: 401
    })));
    R.check('A3 部分正文后结构化认证失败，丢弃整次回答', errors.at(-1)?.code === 'authentication_error' && /认证失败/.test(partial) && !partial.includes('部分正文'));
    const nested = await message(() => invoke(JSON.stringify({
      type: 'error', error: { data: { statusCode: 401, message: '请求被拒绝' } }
    })));
    R.check('A3 嵌套 401 的诊断不依赖错误文案', errors.at(-1)?.code === 'authentication_error' && /CLI 登录状态/.test(nested));
    const other = await message(() => invoke(JSON.stringify({
      type: 'error', error: { code: 'invalid_request', message: 'API Key 表单格式不正确' }
    })));
    R.check('A3 其它错误保留原因', !errors.at(-1)?.code && other.includes('表单格式不正确') && !other.includes('检查 CLI 登录状态'));
    const quote = diagnostic + ' 是这个界面需要处理的诊断。';
    R.check('A3 正常回答引用登录文案可完整保存', (await invoke(quote)).answer === quote);
    bridgeConfig.token = 'fixture-bridge'; fs.writeFileSync(configPath, JSON.stringify(bridgeConfig));
    const token = await message(() => invoke('无需执行'));
    R.check('A3 HTTP 401 明确检查桥接口令', /401.*桥接口令/.test(token) && !/登录/.test(token));
    for (const client of ['claude', 'costrict']) {
      cfg.schemaVersion = 2; main.agent = client; main.preset = ''; cfg.defaultAgentId = '';
      cfg.reviewAgents[1] = { id: 'a_old', agent: client, enabled: true };
      llm.saveSettings(cfg);
      const upgraded = llm.loadSettings();
      R.check('升级只固化原主条目的隐式端点，保留关闭的默认指针和普通 ID · ' + client,
        upgraded.reviewAgents[0].preset === 'deepseek-anthropic' && !upgraded.defaultAgentId &&
        !upgraded.reviewAgents[1].preset && upgraded.reviewAgents[1].id === 'a_old');
      upgraded.reviewAgents[0].preset = ''; llm.saveSettings(upgraded);
      R.check('升级后允许改回跟随桥接 · ' + client, llm.loadSettings().reviewAgents[0].preset === '');
    }
  } catch (e) { R.check('执行用例', false, e.stack); }
  finally {
    global.fetch = savedFetch;
    if (savedConfig === undefined) delete process.env.GDE_CONFIG; else process.env.GDE_CONFIG = savedConfig;
    repo.rm(); fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exitCode = R.done() ? 1 : 0;
})();
