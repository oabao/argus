#!/usr/bin/env node
// server.js —— 本地 Code Agent 桥接服务（零依赖，仅监听 127.0.0.1）
//
// 作用：GitLab 页面里的扩展把「文件 + hunk + MR 标题」发过来，
// 本服务在**本地仓库目录**里启动 code agent（claude / costrict / codex / opencode / 自定义），
// agent 自己 ripgrep 找调用方、读函数定义、看 git log，再产出业务级说明，流式回传。
//
// 启动：node server.js            （默认 127.0.0.1:8790）
// 配置：~/.gde-agent/config.json  （见 config.example.json）
//
// 一个 agent 要用第三方模型（比如 claude 接 DeepSeek），就是给它配一组环境变量：
//   ~/.gde-agent/config.json → agents.claude.env = { ANTHROPIC_BASE_URL: "...", ... }
// 或者在扩展设置页选「服务商预设 + API Key」，由请求体带过来。

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sessionArgs, isCscStyle } = require('./lib/session-args');

const PORT = Number(process.env.GDE_PORT || 8790);
const HOST = '127.0.0.1';
const CONFIG_PATH = process.env.GDE_CONFIG || path.join(os.homedir(), '.gde-agent', 'config.json');
const VERSION = '0.5.0';   // v0.5.0：新增 tool 事件（工具完整入参 + 返回），供审查时间线复核「搜到了什么」

// 保证 node 子进程能找到 homebrew / 系统里的 CLI
process.env.PATH = [
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  process.env.PATH || ''
].join(':');

// ---------- 只读工具白名单（claude / costrict 共用） ----------
// 用**逗号**拼成单值，配合 `--allowedTools=<值>` 等号形式传（v0.3.7）：
//   · claude / csc 的 `--allowedTools` 在部分 build 里是**可变长（variadic）选项**，
//     会把紧跟其后的 token 全部吃掉 —— 提示词排在它后面就会被当成又一个工具名，
//     CLI 于是认为没收到 prompt：Input must be provided either through stdin or ...
//   · 等号形式是单值绑定，不会向后吞参数；实测 `--allowedTools=Read,Grep "say hi"` 正常。
//   · 单值里不能再含空格（空格是 variadic 的分隔符），所以这里全部用逗号连接。
// v2.31.2：**放行整个 Bash，改用「显式禁用写命令」把住安全边界**。
//
// 原来是一串单条前缀白名单（Bash(git show:*) / Bash(rg:*) …）。问题是 claude 实际需要
// **复合命令**才能把事实查清 —— 它最常见的写法是这样的：
//     for c in cc0a6c6769b 4fe5546dceb …; do echo "== $c =="; git show --stat $c; done
// 开头是 `for`（或带管道 `| head`），**不匹配任何单条前缀** → 整条被拒。
// 被拒之后的连锁反应很糟（实测同一任务）：
//   单条前缀白名单：27 轮、3 次被拒、78 秒，且**分析不完整**（查不到 commit 内容只能猜）
//   放行整个 Bash：  3 轮、0 次被拒、19 秒，结论准确
// 所以这里改成整体放行，同时用 DISALLOWED_TOOLS 明确禁掉一切写操作 ——
// 平台定位是「只读评审」，agent 不该改任何东西；禁写比逐个放行只读命令更可靠
// （枚举白名单永远会漏，漏掉的代价是「静默降质」；黑名单漏了还有 prompt 兜底）。
const ALLOWED_TOOLS = ['Read', 'Grep', 'Glob', 'Bash'].join(',');
// 显式禁止：删改文件、改工作区、推远端、改权限、跑安装、发网络请求。
// 注意这些是**前缀匹配**，覆盖不到「藏在复合命令里」的用法 —— prompt 里另有一道约束。
const DISALLOWED_TOOLS = [
  'Bash(rm:*)', 'Bash(rmdir:*)', 'Bash(mv:*)', 'Bash(cp:*)', 'Bash(touch:*)', 'Bash(mkdir:*)',
  'Bash(chmod:*)', 'Bash(chown:*)', 'Bash(ln:*)', 'Bash(truncate:*)', 'Bash(dd:*)',
  'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git checkout:*)', 'Bash(git switch:*)',
  'Bash(git reset:*)', 'Bash(git restore:*)', 'Bash(git clean:*)', 'Bash(git push:*)',
  'Bash(git merge:*)', 'Bash(git rebase:*)', 'Bash(git stash:*)', 'Bash(git apply:*)',
  'Bash(npm:*)', 'Bash(yarn:*)', 'Bash(pnpm:*)', 'Bash(pip:*)', 'Bash(brew:*)',
  'Bash(curl:*)', 'Bash(wget:*)', 'Bash(ssh:*)', 'Bash(scp:*)', 'Bash(nc:*)',
  'Bash(sudo:*)', 'Bash(kill:*)', 'Bash(pkill:*)', 'Bash(eval:*)', 'Bash(sh:*)', 'Bash(bash:*)'
].join(',');
// 统一走等号形式，避免可变长选项吞掉后面的位置参数
const allowedToolsFlag = () => `--allowedTools=${ALLOWED_TOOLS}`;
const disallowedToolsFlag = () => `--disallowedTools=${DISALLOWED_TOOLS}`;

// ---------- 服务商预设：把「哪家模型 + 用哪个 key + 走哪个端点」打包成一组 env ----------
// 只写 env，不碰业务逻辑。apiKey 为空时用占位符，CLI 会自行报未授权（提示词里也说了）。
const PRESETS = {
  'deepseek-anthropic': {
    label: 'DeepSeek（Anthropic 兼容端点）',
    forAgents: ['claude', 'costrict'],
    model: 'deepseek-flash[1m]',
    env(apiKey, model) {
      const m = model || this.model;
      return {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: apiKey || '',
        ANTHROPIC_MODEL: m,
        ANTHROPIC_DEFAULT_OPUS_MODEL: m,
        ANTHROPIC_DEFAULT_SONNET_MODEL: m,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: m.replace(/\[[^\]]*\]$/, ''),
        CLAUDE_CODE_SUBAGENT_MODEL: m.replace(/\[[^\]]*\]$/, ''),
        CLAUDE_CODE_EFFORT_LEVEL: 'max',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432'
      };
    }
  },
  // CoStrict（cs，opencode 内核）走 opencode 原生 deepseek provider：只需 DEEPSEEK_API_KEY
  deepseek: {
    label: 'DeepSeek（cs / opencode 原生 provider）',
    forAgents: ['costrict', 'opencode'],
    model: 'deepseek/deepseek-chat',
    env(apiKey) {
      const e = {};
      if (apiKey) e.DEEPSEEK_API_KEY = apiKey;
      return e;
    }
  },
  anthropic: {
    label: 'Anthropic 官方',
    forAgents: ['claude', 'costrict'],
    model: '',
    env(apiKey) {
      const e = {};
      if (apiKey) e.ANTHROPIC_API_KEY = apiKey;
      e.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
      return e;
    }
  },
  'glm-anthropic': {
    label: '智谱 GLM（Anthropic 兼容端点）',
    forAgents: ['claude', 'costrict'],
    model: 'glm-4.6',
    env(apiKey, model) {
      const m = model || this.model;
      return {
        ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
        ANTHROPIC_AUTH_TOKEN: apiKey || '',
        ANTHROPIC_MODEL: m,
        ANTHROPIC_DEFAULT_SONNET_MODEL: m,
        ANTHROPIC_DEFAULT_OPUS_MODEL: m,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: m
      };
    }
  },
  'kimi-anthropic': {
    label: '月之暗面 Kimi（Anthropic 兼容端点）',
    forAgents: ['claude', 'costrict'],
    model: 'kimi-k2-turbo-preview',
    env(apiKey, model) {
      const m = model || this.model;
      return {
        ANTHROPIC_BASE_URL: 'https://api.moonshot.cn/anthropic',
        ANTHROPIC_AUTH_TOKEN: apiKey || '',
        ANTHROPIC_MODEL: m,
        ANTHROPIC_DEFAULT_SONNET_MODEL: m,
        ANTHROPIC_DEFAULT_OPUS_MODEL: m,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: m
      };
    }
  },
  'openai-compatible': {
    label: 'OpenAI 兼容端点（codex / opencode）',
    forAgents: ['codex', 'opencode'],
    model: '',
    env(apiKey) {
      const e = {};
      if (apiKey) e.OPENAI_API_KEY = apiKey;
      return e;
    }
  },
  // dsh（DeepSeek Harness）自己就是 DeepSeek 官方 harness：只认 DEEPSEEK_API_KEY，
  // 端点可用 DEEPSEEK_BASE_URL 覆盖。模型不走命令行参数（headless 没有 --model），
  // 由 dsh profile 里的默认模型决定 —— 所以这里只给 Key，不假装能改模型。
  'deepseek-api': {
    label: 'DeepSeek 官方 API（dsh）',
    forAgents: ['dsh'],
    model: '',
    env(apiKey) {
      const e = {};
      if (apiKey) e.DEEPSEEK_API_KEY = apiKey;
      return e;
    }
  },
  none: { label: '不套预设（用 CLI 自己的登录态/配置）', forAgents: [], env: () => ({}) }
};

function presetEnv(name, apiKey, model) {
  const p = PRESETS[name];
  if (!p || typeof p.env !== 'function') return {};
  const env = p.env(apiKey || '', model || '');
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '' && v != null));
}

// ---------- dsh 的模型覆盖（--patch） ----------
// dsh headless 没有 --model，模型来自 profile 的 agent-default-model。--patch 可叠加一层覆盖，
// 实测生效（填错模型名时它会明确报「supported API model names are ...」）。
// YAML 的标量**一律加双引号**：模型名常带 `[1m]` 这种标记，裸写会被 YAML 当成流式序列解析。
function dshModelPatch(cfg) {
  const model = String((cfg && cfg.model) || '').trim();
  if (!model) return '';                       // 没填 → 用 profile 默认模型，不写文件
  const provider = String((cfg && cfg.dshProvider) || 'deepseek-official').trim() || 'deepseek-official';
  const q = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const body = '# 由智鉴桥接生成：把 dsh profile 的默认模型覆盖为下面这个（改设置里的「模型名」即可）\n'
    + '- id: agent-default-model\n'
    + '  config:\n'
    + '    provider: ' + q(provider) + '\n'
    + '    model: ' + q(model) + '\n';
  const safe = model.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'model';
  const tag = crypto.createHash('sha1').update(provider + '\n' + model).digest('hex').slice(0, 8);
  const file = path.join(os.tmpdir(), 'argus-dsh-model-' + safe + '-' + tag + '.yml');
  try {
    let same = false;
    try { same = fs.readFileSync(file, 'utf8') === body; } catch (_) { same = false; }
    if (!same) fs.writeFileSync(file, body, 'utf8');
    return file;
  } catch (e) {
    return '';   // 写不了就退化用 profile 默认模型，不让整次解读失败
  }
}

const AGENTS = {
  claude: {
    label: 'Claude Code',
    bins: ['claude'],
    install: 'npm i -g @anthropic-ai/claude-code',
    build(prompt, repo, cfg) {
      const a = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
      // --tools / --allowedTools / --disallowedTools 都用等号形式：它们是单值绑定，不会吞掉后面的提示词
      if (cfg.noTools) {
        // 纯文本任务（写文案/补知识点/结构化抽取）：一个工具都不给。
        // 这类任务的提示词本来就写着「不要读文件、不要 Grep」，给工具只会让模型白跑十几轮。
        a.push('--tools=');
      } else {
        a.push('--tools=Read,Grep,Glob,Bash', allowedToolsFlag(), disallowedToolsFlag());
      }
      if (cfg.maxBudgetUsd) a.push('--max-budget-usd', String(cfg.maxBudgetUsd));
      if (cfg.model) a.push('--model', cfg.model);
      a.push(...sessionArgs('claude', cfg));
      a.push(prompt);
      return a;
    },
    // 不同版本/分支支持的 flag 不一致时逐级降级
    buildLadder(prompt, repo, cfg) {
      const full = this.build(prompt, repo, cfg);
      const mid = cfg.noTools
        ? ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools=', prompt]
        : ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          allowedToolsFlag(), disallowedToolsFlag(), prompt];
      if (cfg.model) mid.splice(4, 0, '--model', cfg.model);
      return [full, mid, ['-p', prompt]];
    }
  },

  costrict: {
    label: 'CoStrict CLI（cs / csc）',
    bins: ['cs', 'csc', 'costrict', 'costrict-cli'],
    install: 'cs：curl -fsSL https://costrict.ai/install.sh | bash；csc（CSC）：见 docs.costrict.ai/csc/quickstart',
    build(prompt, repo, cfg) {
      if (isCscStyle(cfg)) {
        // CSC（Claude Code 兼容）：-p 非交互 + stream-json 事件流，只放行只读工具。
        // --allowedTools 在 csc 4.2.50 上是**隐藏的可变长选项**（--help 里都没有），空格形式会把
        // 紧跟其后的提示词当成又一个工具名 → CLI 报 "Input must be provided either through
        // stdin or as a prompt argument"。改用等号形式（单值绑定）后提示词可以安全地放最后。
        // v0.5.x：noTools（纯文本任务）时给**空**白名单 —— 语义与 claude 分支的 `--tools=` 相同，
        // 一个工具都不放行。csc 是 Claude Code 同源 CLI，没有 --tools，但 --allowedTools 就是那套
        // 白名单，所以这里同样用等号形式（空值 = 空列表）。
        const a = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          cfg.noTools ? '--allowedTools=' : allowedToolsFlag()];
        if (cfg.model) a.push('--model', cfg.model);
        a.push(...sessionArgs('costrict', cfg));
        a.push(prompt);
        return a;
      }
      // cs（opencode 内核）：run --format json，输出 {type:'text',part:{text}} 事件流
      // v0.5.x：**noTools 对 cs 不生效** —— opencode 内核把工具开关放在配置文件/权限档里，
      // `run` 子命令没有「不放行任何工具」的命令行参数，我没有找到可靠参数，就不瞎猜（猜错会
      // 直接让 CLI 报未知选项、整次调用失败，比多给工具更糟）。纯文本任务请优先选 claude / csc。
      const a = ['run', '--dir', repo, '--format', 'json'];
      if (cfg.model) a.push('--model', cfg.model);
      a.push(...sessionArgs('costrict', cfg));
      a.push(prompt);
      return a;
    },
    buildLadder(prompt, repo, cfg) {
      if (isCscStyle(cfg)) {
        const full = this.build(prompt, repo, cfg);
        // 第 2 级：换更简单的输出格式，提示词仍用等号绑定的 --allowedTools + 位置参数
        // noTools 时同样给空白名单（否则降级这一步会悄悄把工具还回去）
        const mid = ['-p', '--output-format', 'json', cfg.noTools ? '--allowedTools=' : allowedToolsFlag(),
          ...(cfg.model ? ['--model', cfg.model] : []), prompt];
        // 第 3 级：不带任何工具白名单，提示词用 `--` 收尾（最保守的 argv 形态）
        // 注意：这一级与第 4 级**没有**白名单参数，noTools 在它们身上不生效 —— 只有在
        // 前两级都被 CLI 拒绝时才会走到这里（那种 build 连白名单都不认，等于没法限工具）。
        const bare = ['-p', ...(cfg.model ? ['--model', cfg.model] : []), '--', prompt];
        // 第 4 级：连位置参数都不要，提示词改走 stdin（CLI 报错原文里给的另一条路）
        const viaStdin = ['-p', ...(cfg.model ? ['--model', cfg.model] : [])];
        // bare 开关（配置项 bare / 界面 agentOptions.bare）：跳过前几级试探，直接用最保守的形态。
        // 之前 effectiveConfig 里算了 costrictBare 却没人读，是个死开关（v0.3.7 接上）。
        return cfg.costrictBare ? [bare, viaStdin] : [full, mid, bare, viaStdin];
      }
      const full = this.build(prompt, repo, cfg);
      const mid = ['run', '--dir', repo, ...(cfg.model ? ['--model', cfg.model] : []), prompt];
      // 旧版/定制版 cs 不认 --dir：spawn 的 cwd 已是仓库目录，直接省略 --dir 也能跑
      const bare = ['run', ...(cfg.model ? ['--model', cfg.model] : []), prompt];
      return cfg.costrictBare ? [bare] : [full, mid, bare];
    }
  },

  opencode: {
    label: 'OpenCode',
    bins: ['opencode'],
    install: 'npm i -g opencode-ai  （或 brew install sst/tap/opencode）',
    build(prompt, repo, cfg) {
      // v0.5.x：**noTools 对 opencode 不生效** —— `run` 子命令没有命令行级别的「关掉所有工具」
      // 参数（工具/权限在 opencode 的配置文件里，改它等于改用户自己的环境，不做）。没有可靠参数
      // 就不瞎猜：猜错会报未知选项、整次调用直接失败，比多给工具更糟。
      const a = ['run', '--dir', repo, '--format', 'json'];
      if (cfg.model) a.push('--model', cfg.model); // 形如 deepseek/deepseek-chat
      if (cfg.opencodeVariant) a.push('--variant', cfg.opencodeVariant);
      a.push(...sessionArgs('opencode', cfg));
      a.push(prompt);
      return a;
    },
    buildLadder(prompt, repo, cfg) {
      const full = this.build(prompt, repo, cfg);
      const mid = ['run', '--dir', repo, ...(cfg.model ? ['--model', cfg.model] : []), prompt];
      // 同理：不认 --dir 的 opencode 版本靠 cwd 定位仓库
      const bare = ['run', ...(cfg.model ? ['--model', cfg.model] : []), prompt];
      return [full, mid, bare];
    }
  },

  codex: {
    label: 'Codex CLI',
    bins: ['codex'],
    install: 'npm i -g @openai/codex',
    build(prompt, repo, cfg) {
      // v0.5.x：codex 没有「一个工具都不给」的命令行开关（工具由 sandbox 档位与 config 决定）。
      // noTools 时能确定做对的一件事是**把沙箱压到 read-only**：即便模型去调工具，也读不到写权限、
      // 更动不了用户仓库。所以 noTools 对 codex 只是「降权」，不是真正停用工具 —— 需要严格
      // 纯文本作答时请选 claude / csc（这两个能真的不放行任何工具）。
      const sandbox = cfg.noTools ? 'read-only' : (cfg.codexSandbox || 'workspace-write');
      const a = [
        'exec', '-C', repo,
        '-s', sandbox,
        '--skip-git-repo-check', '--ephemeral', '--json',
        '-c', `model_reasoning_effort="${cfg.codexReasoningEffort || 'low'}"`
      ];
      if (cfg.model) a.push('-m', cfg.model);
      a.push(prompt);
      return a;
    },
    buildLadder(prompt, repo, cfg) {
      const full = this.build(prompt, repo, cfg);
      const min = ['exec', '-C', repo, '--skip-git-repo-check', prompt];
      return [full, min];
    }
  },

  // dsh（DeepSeek Harness，DeepSeek 官方开源 agent harness）—— v0.4.2
  //
  // headless 是「答一个任务就退出」的 profile，`--json` 把运行过程投影成 NDJSON 事件：
  //   {type:'session',sessionId,cwd} / {type:'status',phase:turn_start|step_start|step_end|turn_end}
  //   {type:'thinking',text} / {type:'text',text} / {type:'tool_call',callId,tool,input}
  //   {type:'tool_result',callId,status,result} / {type:'final',sessionId,reason,text}
  // 两个坑（实测 + 读 dsh-headless 源码确认）：
  //   1) 失败也 exit 0 —— 错因只在 status/final 的 reason.kind='error' 里，必须靠 ctx.fail 判死，
  //      否则会变成 chars:0 的假成功（和 cs 401 一个套路）。
  //   2) 正文只在 assistant/message 落库后才发 text 事件，final.text 是「最后一条 assistant 文本」，
  //      已经随 text 事件流过了 —— 所以 final 只在没流式过时兜底，避免正文出现两遍。
  //
  // 权限：headless 默认 workspace-write + approval 'ask'，在非交互场景会卡住等人批。
  // 解读场景要的是「只读、不等人」，所以显式压到 read-only + never（写操作直接被拒，不是被挂起）。
  dsh: {
    label: 'dsh（DeepSeek Harness）',
    bins: ['dsh'],
    install: 'npm i -g @deepseek-ai/dsh（首次运行需 DEEPSEEK_API_KEY，或用 dsh web 登录一次）',
    build(prompt, repo, cfg) {
      // 参数顺序有讲究：dsh 是 `dsh [launcher 参数] <profile> [app 参数...]`，
      // launcher 一遇到第一个 app 参数就不再解析自己的选项 —— 实测把 --patch 放在 --json
      // 后面会被当成 headless 的未知选项：unknown option '--patch'。
      // 所以 --profile / --patch 必须全部排在 --json 之前。
      const a = ['--profile', 'headless'];
      // 模型：headless 没有 --model，用 --patch 覆盖 profile 的 agent-default-model
      const patchFile = dshModelPatch(cfg);
      if (patchFile) a.push('--patch', patchFile);
      a.push('--json');
      // v0.5.x：noTools 对 dsh 也只是「降权」—— headless profile 没有关闭工具的参数，
      // 但权限档可以把一切写操作直接拒掉（read-only），所以这里强制压到 read-only。
      // 要严格「一个工具都不给」，请选 claude 或 csc（这两条能真的不放行工具）。
      a.push('--permission-mode', cfg.noTools ? 'read-only' : (cfg.dshPermissionMode || 'read-only'));
      a.push('--approval-policy', cfg.dshApprovalPolicy || 'never');
      a.push(...sessionArgs('dsh', cfg));
      a.push(prompt);
      return a;
    },
    buildLadder(prompt, repo, cfg) {
      const full = this.build(prompt, repo, cfg);
      // 模型覆盖文件在每一级都带上：否则降级后模型悄悄变回 profile 默认值
      const pf = dshModelPatch(cfg);
      const withPatch = pf ? ['--patch', pf] : [];
      // 第 2 级：老版本不认权限参数 → 用 profile 自己的默认权限（可能 workspace-write + ask）
      // 注意：这一级与下面两级都不带权限档，noTools 在它们身上不生效（只有第 1 级生效）。
      // 注意 --patch 仍要在 --json 之前（launcher 参数不能被 app 参数夹在中间）
      const mid = ['--profile', 'headless', ...withPatch, '--json', ...sessionArgs('dsh', cfg), prompt];
      // 第 3 级：连 --json 都不认（很早的版本）→ 纯文本 stdout，正文靠兜底解析接住
      const bare = ['--profile', 'headless', ...withPatch, ...sessionArgs('dsh', cfg), prompt];
      // 第 4 级（positional）刻意不带 --patch：那种写法下 launcher 未必认 --patch，
      // 宁可退回 profile 默认模型，也不要再撞一次 unknown option。
      // 第 4 级：不带 --profile，直接把 headless 当位置参数（`dsh headless "task"` 的写法）
      const positional = ['headless', ...(cfg.sessionId ? ['--session-id', cfg.sessionId] : []), prompt];
      return [full, mid, bare, positional];
    }
  },

  custom: {
    label: '自定义命令（stdout 原样回传）',
    bins: [],
    install: '在 config.json 里写 customCmd，支持 {{prompt}} {{repo}}',
    build(prompt, repo, cfg) {
      const cmd = (cfg.customCmd || '')
        .replace(/\{\{repo\}\}/g, repo)
        .replace(/\{\{prompt\}\}/g, prompt.replace(/"/g, '\\"'));
      return ['-lc', cmd];
    },
    buildLadder(prompt, repo, cfg) { return [this.build(prompt, repo, cfg)]; },
    shell: true
  }
};

const AGENT_ORDER = ['claude', 'costrict', 'opencode', 'codex', 'dsh'];

// ---------- 每个 agent 需要哪些环境变量（v0.5.0） ----------
// 不同 CLI 的凭证形态差得很远：claude/csc 要 ANTHROPIC_* 整套，dsh 只认 DEEPSEEK_API_KEY。
// 界面以前只给一个空 textarea（占位符写死 ANTHROPIC_*），选 dsh 的人照着填 ANTHROPIC_AUTH_TOKEN
// → 必然是 MISSING_CREDENTIAL，「填了却没用」是最难查的一类错。
// 规格只放一份：app/public/agent-env-specs.json。界面 fetch 它渲染输入框，桥接读它透出到 /status，
// 两边不可能漂移。桥接被单独拷走读不到时返回 {}（只影响界面提示，不影响任何调用逻辑）。
const ENV_SPECS_FILE = path.join(__dirname, '..', 'app', 'public', 'agent-env-specs.json');
let envSpecsCache = null;
function agentEnvSpecs() {
  if (envSpecsCache) return envSpecsCache;
  try {
    const raw = JSON.parse(fs.readFileSync(ENV_SPECS_FILE, 'utf8')) || {};
    const out = {};
    Object.keys(raw).forEach((k) => {
      // 跳过 _说明 / _字段定义 这类文档键
      if (k.slice(0, 1) !== '_' && raw[k] && Array.isArray(raw[k].fields)) out[k] = raw[k];
    });
    envSpecsCache = out;
  } catch (_) {
    envSpecsCache = {};
  }
  return envSpecsCache;
}

// 内网环境默认值：Claude Code 系 CLI（claude / csc）启动时会做联网预检
//（WebFetch 域名安全校验、遥测上报、自动更新检查）。机器没有外网时会在 stderr 打
// "WebFetch has been disabled because the network connectivity check failed"，
// 并可能直接退出 → 表现为「agent 退出码 1」且一个字都没输出。
// 这里默认关掉这些非必要联网；用户显式配置的同名变量（cfg.env）优先级更高。
// 内网把 claude.ai 拦掉时，Claude Code 系的「WebFetch 域名安全预检」会失败，
// 某些版本（csc 尤甚）直接退出码 1 且零输出。官方开关是用户级 settings 文件里的
// skipWebFetchPreflight: true —— 注意命令行 --settings 优先级最低、会被文件覆盖，
// 所以只能改文件。这里做「合并写入 + 备份」，不动其它键，只加一个 true。
const SETTINGS_DIRS = {
  csc: path.join(os.homedir(), '.costrict'),
  claude: path.join(os.homedir(), '.claude')
};
function ensureSkipPreflight(kind) {
  const dir = SETTINGS_DIRS[kind] || SETTINGS_DIRS.claude;
  const file = path.join(dir, 'settings.json');
  let obj = {};
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { obj = {}; }
  if (obj.skipWebFetchPreflight === true) return { changed: false, file };
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-' + Date.now()); } catch (_) {}
  obj.skipWebFetchPreflight = true;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    return { changed: true, file };
  } catch (e) {
    return { changed: false, file, error: e.message };
  }
}

function agentEnvDefaults(agentName, cfg) {
  const isClaudeFamily = agentName === 'claude' || (agentName === 'costrict' && isCscStyle(cfg));
  if (!isClaudeFamily) return {};
  return {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_WEB_FETCH: '1',   // 本场景用不到 WebFetch，直接关掉省掉预检
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1'              // 内网升级必然失败，别让它卡住启动
  };
}

// ---------- 配置 ----------
const DEFAULT_CONFIG = {
  // 本地仓库根目录：会在这里寻找与 GitLab 项目同名的目录
  reposRoot: path.join(os.homedir(), 'WorkBuddy'),
  // 精确映射（优先于 reposRoot 搜索）：{"group/project": "/abs/path/to/repo"}
  projects: {},
  // 兜底仓库（找不到映射时使用；留空则不兜底）
  defaultRepo: '',
  // 用哪个 agent：auto（按 AGENT_ORDER 找第一个装了的）| claude | costrict | opencode | codex | dsh | custom
  agent: 'auto',
  // 全局 env：对所有 agent 生效（代理等）
  env: {},
  // 每个 agent 的独立配置：binPath / model / env / provider 预设名
  agents: {
    claude: { binPath: '', model: '', provider: 'none', env: {} },
    costrict: { binPath: '', model: '', provider: 'none', env: {}, bare: false },
    opencode: { binPath: '', model: '', provider: 'none', env: {}, variant: '' },
    codex: { binPath: '', model: '', provider: 'none', env: {} },
    // dsh：模型不在这里配（headless 没有 --model），由 dsh profile 的默认模型决定；
    // permissionMode 默认 read-only（解读只读），approvalPolicy=never（不等交互批准）
    dsh: { binPath: '', model: '', provider: 'none', env: {}, permissionMode: 'read-only', approvalPolicy: 'never' }
  },
  // claude 单次解读预算上限（美元）
  maxBudgetUsd: 0.35,
  // 超时（毫秒）
  timeoutMs: 180000,
  // custom agent 的命令模板
  customCmd: '',
  // codex 专用
  codexSandbox: 'workspace-write',
  codexReasoningEffort: 'low',
  // 可选：接口鉴权 token
  token: ''
};

const deepMerge = (a, b) => {
  const out = { ...a };
  Object.keys(b || {}).forEach((k) => {
    const v = b[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object') out[k] = { ...a[k], ...v };
    else out[k] = v;
  });
  return out;
};

function loadConfig() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (_) {}
  const cfg = deepMerge(DEFAULT_CONFIG, raw);
  cfg.projects = raw.projects || {};
  cfg.agents = deepMerge(DEFAULT_CONFIG.agents, raw.agents || {});
  Object.keys(cfg.agents).forEach((k) => { if (!cfg.agents[k].env) cfg.agents[k].env = {}; });

  // 兼容 v0.2 的顶层写法：model / binPath / env 直接落到当前 agent 上
  const legacyAgent = raw.agent && raw.agent !== 'auto' ? raw.agent : 'claude';
  if (raw.model && !cfg.agents[legacyAgent].model) cfg.agents[legacyAgent].model = raw.model;
  if (raw.binPath && !cfg.agents[legacyAgent].binPath) cfg.agents[legacyAgent].binPath = raw.binPath;
  if (raw.binPath && raw.agent === 'custom') cfg.customBin = raw.binPath;
  if (raw.env && typeof raw.env === 'object') cfg.env = { ...raw.env, ...(cfg.env || {}) };
  return cfg;
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const safeReaddir = (p) => { try { return fs.readdirSync(p); } catch (_) { return []; } };

function hasBin(bin) {
  if (!bin) return false;
  if (bin.includes('/')) { try { fs.accessSync(bin, fs.constants.X_OK); return true; } catch (_) { return false; } }
  return (process.env.PATH || '').split(':').some((dir) => {
    try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; } catch (_) { return false; }
  });
}

// 找到 agent 实际可执行的命令（binPath 优先，其次按候选名在 PATH 里找）
function resolveBin(name, agentCfg) {
  if (agentCfg && agentCfg.binPath) return hasBin(agentCfg.binPath) ? agentCfg.binPath : null;
  const def = AGENTS[name];
  if (!def) return null;
  for (const b of def.bins) if (hasBin(b)) return b;
  return null;
}

function agentAvailable(name, cfg) {
  if (name === 'custom') return !!cfg.customCmd;
  return !!resolveBin(name, (cfg.agents || {})[name]);
}

// 在 root 下有限深度地找同名目录（跳过隐藏目录/.git/node_modules）
function findRepoDir(root, base, maxDepth = 3, budget = { n: 4000 }) {
  const queue = [{ dir: root, depth: 0 }];
  const skip = new Set(['node_modules', '.git', 'Library', 'Applications', 'System', '.Trash', 'Pictures', 'Movies', 'Music']);
  while (queue.length && budget.n > 0) {
    const { dir, depth } = queue.shift();
    for (const name of safeReaddir(dir)) {
      if (budget.n-- <= 0) break;
      if (name.startsWith('.') || skip.has(name)) continue;
      const full = path.join(dir, name);
      if (name === base && isDir(full)) return full;
      if (depth + 1 < maxDepth && isDir(full)) queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return null;
}

// 把 GitLab 项目路径解析成本地目录
function resolveRepo(projectPath, cfg) {
  const raw = String(projectPath || '').trim();
  // 其它调用方（如本地走读网站）可以直接给绝对路径，省掉名称搜索
  if (raw && path.isAbsolute(raw) && isDir(raw)) return { repo: raw, how: '绝对路径' };
  if (projectPath && cfg.projects[projectPath] && isDir(cfg.projects[projectPath])) {
    return { repo: cfg.projects[projectPath], how: 'projects 精确映射' };
  }
  const base = (projectPath || '').split('/').filter(Boolean).pop();
  const roots = [cfg.reposRoot, process.cwd()].filter((p) => p && isDir(p));
  if (base) {
    for (const root of roots) {
      const found = findRepoDir(root, base);
      if (found) return { repo: found, how: `${root} 下搜索 ${base}` };
    }
  }
  if (cfg.defaultRepo && isDir(cfg.defaultRepo)) return { repo: cfg.defaultRepo, how: 'defaultRepo 兜底' };
  return { repo: null, how: '未找到本地仓库' };
}

// ---------- env 安全校验 ----------
const ENV_KEY_OK = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENV_KEY_DENY = /^(PATH|NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|ENV|SHELLOPTS|PS4|IFS|PYTHONPATH|PYTHONSTARTUP|GIT_EXTERNAL_DIFF|GIT_SSH_COMMAND)$/;

function parseEnvText(text) {
  const out = {};
  String(text || '').split(/[\n;]+/).forEach((line) => {
    const s = line.trim();
    if (!s || s.startsWith('#')) return;
    const m = s.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) return;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  });
  return out;
}

function sanitizeEnv(obj) {
  const out = {};
  const rejected = [];
  Object.entries(obj || {}).forEach(([k, v]) => {
    if (!ENV_KEY_OK.test(k) || ENV_KEY_DENY.test(k)) { rejected.push(k); return; }
    if (v == null) return;
    out[k] = String(v);
  });
  return { env: out, rejected };
}

const mask = (v) => {
  const s = String(v || '');
  if (!s) return '';
  if (s.length <= 8) return '***';
  return s.slice(0, 4) + '***' + s.slice(-4);
};

// 合并最终生效的配置（配置文件的 agent 配置 + 扩展界面覆盖）
function effectiveConfig(cfg, override) {
  const o = override && typeof override === 'object' ? override : {};

  let agentName = o.agent || cfg.agent;
  if (agentName === 'auto' || !AGENTS[agentName]) {
    agentName = AGENT_ORDER.find((n) => agentAvailable(n, cfg)) || 'claude';
  }

  const aCfg = Object.assign({}, (cfg.agents || {})[agentName] || {});
  if (o.model) aCfg.model = o.model;
  if (o.binPath) aCfg.binPath = o.binPath;

  // 预设：界面显式指定的优先，否则用配置文件里该 agent 的 provider
  const presetExplicit = !!(o.preset && PRESETS[o.preset]);
  const preset = presetExplicit ? o.preset : (aCfg.provider && aCfg.provider !== 'none' ? aCfg.provider : 'none');
  const fromPreset = preset !== 'none' ? presetEnv(preset, o.apiKey, o.model || aCfg.model) : {};

  const overrideEnv = sanitizeEnv(Object.assign(
    {},
    o.env && typeof o.env === 'object' ? o.env : parseEnvText(o.envText)
  ));

  // 界面显式选了预设 → 以界面为准，配置文件里该 agent 的 env 不再叠加（避免两家的 key/端点混在一起）
  const fileAgentEnv = presetExplicit ? {} : (aCfg.env || {});
  const env = {
    ...fromPreset,
    ...(cfg.env || {}),
    ...fileAgentEnv,
    ...overrideEnv.env
  };
  // Anthropic 兼容端点用 AUTH_TOKEN 时，清掉可能从 shell 继承来的 API_KEY，避免 SDK 取错凭据
  if (env.ANTHROPIC_AUTH_TOKEN && !fromPreset.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY;

  const eff = {
    ...cfg,
    agent: agentName,
    requestedAgent: o.agent || cfg.agent,
    preset,
    presetFrom: presetExplicit ? 'ui' : (preset === 'none' ? 'none' : 'config'),
    model: aCfg.model || '',
    binPath: aCfg.binPath || '',
    env,
    rejectedEnvKeys: overrideEnv.rejected,
    customCmd: o.customCmd || cfg.customCmd,
    timeoutMs: Number(o.timeoutMs || cfg.timeoutMs || 180000),
    // v2.31.3：**这个任务要不要给 agent 工具**。
    // 用户实测：填肉这类「照着片段写文案」的任务，提示词里写着「不要用任何工具」，
    // 但桥接一律给全套工具 → 模型看到能用就去用，反复读文件/查 git：
    //   给全套工具：13~31 轮、50~200 秒、有时直接超时
    //   不给工具：  1 轮、5 秒
    // 所以必须按任务类型传：noTools=true 时不加 --tools（纯文本作答）。
    noTools: o.noTools === true || o.noTools === 'true',
    maxBudgetUsd: o.maxBudgetUsd != null && o.maxBudgetUsd !== '' ? Number(o.maxBudgetUsd) : cfg.maxBudgetUsd,
    costrictBare: o.bare != null ? !!o.bare : !!(aCfg.bare || cfg.costrictBare),
    opencodeVariant: o.variant || aCfg.variant || cfg.opencodeVariant || '',
    codexSandbox: aCfg.sandbox || cfg.codexSandbox || 'workspace-write',
    codexReasoningEffort: aCfg.reasoningEffort || cfg.codexReasoningEffort || 'low',
    // dsh：只读 + 不等批准是解读场景的默认；要让它改代码时在 config 里显式放开
    dshPermissionMode: aCfg.permissionMode || cfg.dshPermissionMode || 'read-only',
    dshApprovalPolicy: aCfg.approvalPolicy || cfg.dshApprovalPolicy || 'never',
    // dsh 模型覆盖文件里写的 provider（默认 DeepSeek 官方路由）
    dshProvider: aCfg.providerName || cfg.dshProvider || 'deepseek-official',
    // v0.4.0：会话复用（调用方传上次的 sessionId；空 = 新会话）
    sessionId: String(o.sessionId || '').trim().slice(0, 200)
  };
  eff.bin = resolveBin(agentName, eff);
  return eff;
}

// v2.33：把平台预先勘察好的「文件链路」渲染成一个明确的小节。
// 语义（codex 评审的硬要求）：这是**线索**，不是**事实**。
// 前版这里写的是「已由平台预先勘察，可直接采信，不必重复查证」—— 那句话等于允许把一次勘察的
// 结论无证据地传播到 N 份说明里，必须删掉。现在明说「可能有误，须自行核实」，并写清核实的硬要求。
// 体积由调用方（explainer.packFileContext）先收敛，这里只排版；但**删减标记必须渲染出来**：
// 材料被裁过却不说，模型会把残缺清单当全量用（codex 缺陷 2）。
function renderFileContext(fc) {
  if (!fc || typeof fc !== 'object') return '';
  const arr = (v) => (Array.isArray(v) ? v : []);
  const clean = (v) => String(v == null ? '' : v).trim();
  const idsOf = (x) => arr(x && x.hunkIds).map(clean).filter(Boolean);
  const lines = [];
  const role = clean(fc.fileRole);
  if (role) lines.push(`文件角色：${role}`);
  const kf = arr(fc.keyFunctions).map((x) => {
    const name = clean(x && x.name);
    if (!name) return '';
    const range = clean(x && x.range);
    const r = clean(x && x.role);
    return `${name}${range ? `(${range})` : ''}${r ? `，${r}` : ''}`;
  }).filter(Boolean);
  if (kf.length) lines.push(`关键函数：${kf.join('；')}`);
  // v2.33（codex 缺陷 3）：调用关系必须能表达「谁调用了哪个被改函数」，
  // 并带上 hunkIds —— 让下游模型看得出这条关系跟哪几处改动有关。
  const relOf = (x) => {
    const from = clean(x && x.from);
    const to = clean(x && x.to);
    const where = clean(x && x.where);
    const ids = idsOf(x);
    if (!from && !to && !where) return '';
    const arrow = `${from || '（未命名）'} → ${to || '（未命名）'}`;
    return `${arrow}${where ? ` @ ${where}` : ''}${ids.length ? ` [${ids.join('、')}]` : ''}`;
  };
  const callers = arr(fc.callers).map(relOf).filter(Boolean);
  if (callers.length) lines.push(`调用方：${callers.join('；')}`);
  const callees = arr(fc.callees).map(relOf).filter(Boolean);
  if (callees.length) lines.push(`被调用方：${callees.join('；')}`);
  const commits = arr(fc.recentCommits).map((x) => {
    const sha = clean(x && x.sha);
    const subject = clean(x && x.subject);
    if (!sha && !subject) return '';
    const rel = clean(x && x.relevance);
    return `${sha ? `${sha} ` : ''}${subject}${rel ? `（${rel}）` : ''}`.trim();
  }).filter(Boolean);
  if (commits.length) lines.push(`近期提交：${commits.join('；')}`);
  const notes = clean(fc.notes);
  if (notes) lines.push(`注意：${notes}`);
  // 删减痕迹：不允许静默。裁了什么、少了多少条，都写在材料里面，
  // 让模型自己决定「要不要再查一遍」，而不是拿着残缺清单当全量用。
  const CUT_LABEL = {
    fileRole: '文件角色', keyFunctions: '关键函数', callers: '调用方',
    callees: '被调用方', recentCommits: '近期提交', notes: '注意事项'
  };
  const dropped = (fc.droppedCount && typeof fc.droppedCount === 'object') ? fc.droppedCount : {};
  const cuts = arr(fc.truncated).map(clean).filter(Boolean).map((k) => {
    const n = Number(dropped[k]) || 0;
    return `${CUT_LABEL[k] || k}${n > 0 ? `（少了 ${n} 条）` : '（内容被缩短）'}`;
  });
  if (cuts.length) {
    lines.push(`⚠ 因长度限制，以下部分已被截断：${cuts.join('、')}。你看到的可能不完整，必要时自己再查。`);
  }
  if (!lines.length) return '';
  return `【该文件的检索线索（平台预先勘察，可能有误，须自行核实）】
以下是线索，不是结论。你写进说明的调用关系、影响范围、改动动机，必须有证据支撑：
- 引用了片段之外的代码，必须给 \`文件:行号\`
- 线索里的行号与调用关系你应当抽查核实，尤其是你要在正文里引用的那些
- 线索不足或与你的观察矛盾时，继续自己查（不限次数）
${lines.join('\n')}`;
}

// v2.33：勘察输入的「改动清单」渲染。
// 为什么不把完整 diffText 直接塞进去：一处完整 hunk 动辄 1~3KB，14 处就超预算，只能截断，
// 一截断就只能说「前 N 处」；而勘察恰恰最需要「这个文件到底有哪几处」才判得准关系。
// 摘要（HUNK_ID + 位置 + 前几行变更）体积可控，14 处也能全塞进来，每处都带 HUNK_ID 供绑定关系。
// 真塞不下时必须**明说少给了哪几处**（codex 缺陷 4：不许把「前 N 处」说成「全部改动」）。
function surveyHunkList(p) {
  const list = Array.isArray(p.hunks) ? p.hunks : [];
  const declared = Number(p.hunkTotal) || 0;
  const total = Math.max(list.length, declared);
  // 16000 字 ≈ 14 处 × 1.1KB（真实最多的文件 percentile_cont.h 正好 14 处）—— 按实测分布定的，
  // 正常情况一处都不会漏；只有极端文件（几十处）才需要说「前 N 处」。
  const BUDGET = 16000;
  const rows = [];
  let used = 0;
  for (const h of list) {
    const id = String((h && h.id) || '').trim() || '（无 hunkId）';
    const header = String((h && h.header) || '').trim();
    const range = String((h && h.range) || '').trim();
    const sample = String((h && h.sample) || '');
    const row = `- [HUNK_ID] ${id}${header ? ` ${header}` : ''}${range ? `（${range}）` : ''}${sample ? `\n${sample}` : ''}`;
    if (rows.length && used + row.length > BUDGET) break;
    rows.push(row);
    used += row.length + 1;
  }
  return { rows, shown: rows.length, total: Math.max(total, rows.length) };
}

// v2.33：文件级「链路勘察」提示词。输出严格 JSON，供该文件每一处改动的说明生成**当线索**用。
// 明确**不设轮次上限**：用户口径是「不要限制轮次，准确最重要」——勘察一次读透，
// 比每处都重读一遍既省也准（加 max-turns 换速度这条路已被明确否决）。
function buildSurveyPrompt(p) {
  const intent = String(p.explanation || '').trim();
  const list = surveyHunkList(p);
  let bodyHead = '';
  let bodyText = '';
  if (list.rows.length) {
    const all = list.shown >= list.total;
    bodyHead = all
      ? `【该文件本次的改动：共 ${list.total} 处，下面全部 ${list.shown} 处都在这里】\n` +
        '每处只给 HUNK_ID、位置与「前几行变更」（完整内容请到仓库文件里读，不要只看这几行就下结论）。'
      : `【该文件本次的改动：共 ${list.total} 处，只给你前面 ${list.shown} 处】\n` +
        `其余 ${list.total - list.shown} 处没有给你（体积限制）。没给你的那些不要猜，也不要编造它们的关系。`;
    bodyText = list.rows.join('\n');
  } else {
    // 没有结构化清单（老调用方）：退回 diffText，但**必须**说清有没有截断
    const raw = String(p.diffText || '');
    const cap = 24000;
    const cut = raw.length > cap;
    bodyHead = cut
      ? `【该文件本次的改动（已截断）】\n下面是全文的前 ${cap} 字（全文 ${raw.length} 字），后面的改动没有给你，` +
        '不要在输出里假装看到了它们。'
      : '【该文件本次的全部改动】';
    bodyText = cut ? raw.slice(0, cap) : raw;
  }
  return `你是这个仓库的资深维护者。现在要为一次 GitLab MR 里的**一整个文件**做一次「链路勘察」：
把「这个文件承担什么」「改到的函数/类是谁、被谁调用、又调用了谁」「为什么最近改过」查清楚，输出成结构化线索。
这些线索会交给下游模型（为这个文件的**每一处**改动分别写业务说明）当参考，读者是模型不是人 —— 请精确、不要客套话。
【仓库】${p.repoPath}
【MR 标题】${p.mrTitle || '（未获取）'}
【文件】${p.filePath || 'unknown'}
${intent ? `\n【作者填的改动意图（重要线索；与代码不符时以代码为准，不要据此编造）】\n${intent}\n` : ''}
${bodyHead}
${bodyText}

工作方式（重要）：
1. 允许充分探索，**不设工具调用次数上限、不设时长上限**，以真正读透为准（准确性优先于速度）。
2. 至少要看清楚这些（用只读工具：Read / Grep / rg / git log / git show）：
   - 这个文件在系统里承担什么角色；
   - 本次改动涉及的每个函数/类/配置项的完整范围（起止行）和职责；
   - 这些符号**被谁调用**、**它又调用了谁**，以及**这条关系对应上面哪一个 HUNK_ID**；
   - 用 git log -5 -- 该文件 看最近提交，判断这次改动的需求背景；
   - 作者给的改动意图里提到的东西，要在代码里找到对应位置（找不到就说明找不到，不要硬凑）。
3. 只读，禁止修改/新建任何文件。所有 where 必须是仓库里真实存在的 \`文件:行\`；
   **查不到的条目直接不写（留空数组），绝对不要编造**。写错的 \`文件:行\` 会让下游说明全部失真。
4. hunkIds 必须从上面给出的 [HUNK_ID] 里原样抄，不许自己编；一条关系涉及多处就都写上。
   判断不出属于哪处就留空数组 —— 留空会被下游当作「该处未被覆盖」（那一处自己查），不会出错；
   瞎填反而会让下游以为有背景、少查一遍。
5. 体积必须受控（下面有硬上限，超出请只保留最关键的几条）。

输出格式（**只输出一个 JSON 对象**，不要代码块围栏、不要任何解释文字、不要 Markdown 标题）：
{
  "fileRole": "这个文件在系统里的角色（一句话，≤80 字）",
  "keyFunctions": [{"name": "函数/类/配置项名", "range": "起-止行", "role": "它在链路里做什么"}],
  "callers": [{"from": "调用方符号名", "to": "被改的函数名", "where": "文件:行", "hunkIds": ["abc12345"]}],
  "callees": [{"from": "被改的函数名", "to": "它调用的符号", "where": "文件:行", "hunkIds": ["abc12345"]}],
  "recentCommits": [{"sha": "短sha", "subject": "提交信息", "relevance": "与本次改动的关系"}],
  "notes": "读这个文件容易踩的坑 / 关键不变量（可为空字符串）"
}

硬上限：keyFunctions 最多 8 条；callers 最多 10 条；callees 最多 10 条；recentCommits 最多 5 条；notes 最多 200 字。
下游会**逐处核对**这条线索是否与该处改动相关，所以宁可少写、不要凑数。`;
}

// ---------- 提示词：逼出业务逻辑，而不是复述 diff ----------
function buildPrompt(p) {
  // v2.33：kind=survey 走独立的勘察提示词（输出 JSON，不是说明正文）
  if (p && p.kind === 'survey') return buildSurveyPrompt(p);
  // 平台的 question 自带逐处 diff 或候选清单。也兼容通过 diffText 单独给材料的调用方。
  if (p.kind === 'findings' || p.kind === 'arbitrate') {
    const detecting = p.kind === 'findings';
    const role = detecting ? '代码评审员' : '代码评审仲裁员';
    const question = String(p.question || '');
    const embedded = question.includes(detecting ? '\n【评审材料】\n' : '\n候选发现（已按 hunkId 归组）：\n') ||
      question.includes(p.diffText);
    return [
      `你是${role}。只用只读工具核对仓库，禁止修改文件、编译、运行测试或启动服务。`,
      '工作目录：' + p.repoPath, p.filePath && '文件：' + p.filePath,
      '按任务给出的字段只输出一个 JSON 对象。', question, !embedded && p.diffText
    ].filter(Boolean).join('\n\n');
  }
  // 这些任务自带结构化输出契约；普通追问的「2-5 句」会与 JSON 契约冲突。
  if (['verify', 'flowchart', 'journey'].includes(p.kind) && p.question) {
    return [
      '工作目录：' + p.repoPath, p.filePath && '文件：' + p.filePath, p.header && '位置：' + p.header,
      '只读工作区。按以下任务要求返回 JSON。', p.question, p.diffText
    ].filter(Boolean).join('\n\n');
  }
  const diff = String(p.diffText || '').slice(0, p.multi ? 24000 : 6000);
  const picked = String(p.selectionText || '').slice(0, 1500);
  const isSel = p.kind === 'selection';

  const head = isSel
    ? `你是这个仓库的资深维护者。用户在 GitLab MR 的 diff 里**选中了一段代码**，想搞清楚它到底是什么、为什么长这样。
【仓库】${p.repoPath}
【MR 标题】${p.mrTitle || '（未获取）'}
【文件】${p.filePath || 'unknown'}
【行号】${p.header || '（未取到行号）'}

【选中的代码（+ 新增行 / - 删除行 / 空格 上下文）】
${diff}${picked && picked !== diff ? `\n\n【逐字选区（可能只是其中一部分）】\n${picked}` : ''}`
    : `你是这个仓库的资深维护者，现在要为一个 GitLab MR 的一处改动写业务说明。
【仓库】${p.repoPath}
【MR 标题】${p.mrTitle || '（未获取）'}
【文件】${p.filePath || 'unknown'}
【位置】${p.header || '（未识别 hunk 头）'}

【本次改动（只含改动行）】
${diff}`;

  // v2.33：只有「本题这一处被勘察覆盖到」调用方才会带 fileContext（explainer 逐处判定，
  // 见 hunkCoverage）。带了才换提示词；没带就还是下面原来那套「至少做三件事」——
  // 不能因为同文件别的 hunk 有背景，就让这一处少探索（codex 缺陷 1 的硬要求）。
  const fcBlock = isSel ? '' : renderFileContext(p.fileContext);
  // v2.33.2（真实事故复盘）：v2.33 我把这里从「N 次工具调用 / 60 秒内」的硬限制改成了「不设轮次上限，
  // 也不需要用满」，本意是「别用假上限劝退模型」，实际效果是**主动解除了收敛**：
  // 模型据此把「至少做三件事」执行成穷尽式调用链考古，单次调用动辄 29~48 个工具调用，
  // 直接把单次调用的 token 成本推到 --max-budget-usd 之上 → CLI 回
  // `is_error:true / subtype:error_max_budget_usd / 无 result` → 平台只看到「agent 返回错误」。
  // 现在改成**以「够用」为判据**：既不给数字上限（用户口径：不要限制轮次），
  // 也不再暗示「可以无限挖」——明确列出「够用」的三个标志，并明确说「不需要穷尽」。
  const STOP_RULE = `2. 证据够了就收尾 —— 判断标准是**你要写进说明的每一条结论都有证据**，
   不是用了多少次工具，也不是读得多全。
   够用就可以停的标志（满足这三条就别再查了）：
   · 已经看清改动落在哪个函数/类里，知道它原来做什么、现在改成什么；
   · 已经知道主要调用方是谁（够说明影响面就行，不必列全）；
   · 已经知道最近一次相关提交为什么改。
   **不需要**穷尽所有调用链、**不需要**读完整个文件、**不需要**追溯全部历史提交 ——
   为了「更全面」继续翻只会让结论更散。缺什么补什么，补齐就收尾。`;
  const howto = isSel
    ? `工作方式（重要）：
1. 先用只读工具自己查仓库。至少做三件事（**每件事都只要做到「够用」**，不必穷尽）：
   - 打开该文件，定位到这些行，看清它处在哪个函数/类/流程里（不必读完整个文件）；
   - 用 rg 搜这段代码里的关键符号（函数名、变量名、常量、表名），找出**主要**调用方是谁
     （够说明影响面即可，不必列全所有调用点）；
   - 需要时用 git log -5 -- 该文件 看最近的提交，判断这段代码为什么是现在这样
     （看最近一次相关提交即可，不必追溯全部历史）。
${STOP_RULE}
3. 讲清楚：这段代码在业务上解决什么问题、输入是什么、产出什么、在整条链路里的位置、边界条件与失败表现。
4. 禁止逐行翻译语法（不要「定义了一个变量」「做了个 if 判断」这类话，除非它直接解释业务后果）。
5. 只读，禁止修改/新建任何文件；禁止编造仓库里不存在的东西，查不到就写「代码中未体现，需确认」。`
    : fcBlock
      ? `工作方式（重要）：
1. 上面【该文件的检索线索】是平台**预先勘察**的，可能有误 —— 它是线索，不是结论。
   你写进说明的调用关系、影响范围、改动动机都必须有证据支撑：
   - 引用了片段之外的代码，必须给 文件:行号；
   - 线索里的行号与调用关系，**你应当抽查核实**，尤其是你要在正文里引用的那些；
   - 线索不足、或与你的观察矛盾时，继续自己查（**次数不限**）。
2. 你只需要为**这一处**改动补充确认：它具体落在哪个函数/类的哪一段、改了哪个行为、边界条件与失败表现是什么 ——
   确认到能写清这三件事就够，不必再往下挖。
3. 结论必须落在业务语义上：这个改动让**谁的什么业务动作**变了、数据流向哪里、哪些边界条件被守住、失败会怎样。
4. 禁止逐行复述 diff 语法（不要出现「把 A 改成 B」「新增了 if 判断」这类话，除非它直接解释业务后果）。
5. 只读，禁止修改/新建任何文件；禁止编造仓库里不存在的东西，查不到就写「代码中未体现，需确认」。`
      : `工作方式（重要）：
1. 先用只读工具自己查仓库。至少做三件事（**每件事都只要做到「够用」**，不必穷尽）：
   - 打开该文件，看清改动所在的函数/类与上下文（不必读完整个文件）；
   - 用 rg 搜这个函数/类/配置项的调用方与被调用方，理清**主要**链路
     （够说明影响面即可，不必列全所有调用点）；
   - 用 git log -5 -- 该文件 看最近的提交信息，判断这次改动的需求背景
     （看最近一次相关提交即可，不必追溯全部历史）。
${STOP_RULE}
3. 结论必须落在业务语义上：这个改动让**谁的什么业务动作**变了、数据流向哪里、哪些边界条件被守住、失败会怎样。
4. 禁止逐行复述 diff 语法（不要出现「把 A 改成 B」「新增了 if 判断」这类话，除非它直接解释业务后果）。
5. 只读，禁止修改/新建任何文件；禁止编造仓库里不存在的东西，查不到就写「代码中未体现，需确认」。`;

  // 追问不套四段模板：用户要的是答案，不是又一份说明书
  const multi = !!p.multi;   // 平台生成的逐处说明带锚点和证据块
  const firstId = multi && diff.match(/^\[HUNK_ID\] ([0-9a-f]{8})$/im)?.[1];
  const tail = p.question
    ? `用户在读过上面的内容后追问：${p.question}
请结合仓库里的真实代码直接回答，2-5 句，不要套固定段落，必要时指到 文件:行。`
    : isSel
      ? `请解释用户选中的这段代码。

输出格式（严格四行起头，不要加 Markdown 标题、不要加代码块围栏，每段 2-4 句）：
**这段在做什么**：业务语义，不是语法复述
**在链路中的位置**：谁调用它、它影响谁，写到 文件:行
**边界与异常**：空值/超限/并发/失败时会怎样
**需要留意**：读这段代码容易踩的坑或潜在缺陷`
      : multi
        ? (fcBlock
          ? '请为已标出的这一处产出业务说明（不必把整个文件重新勘一遍）。'
          : '请用只读工具核对文件与关联调用方，为每一处标出的改动分别产出业务说明。') +
          `

只读取证，不编译、不运行测试、不启动服务。每处以三级标题起头，照录该处的八位 HUNK_ID、文件路径和 HUNK_HEADER。首处标题示例：
### [${firstId || 'HUNK_ID'}] ${p.filePath || '文件路径'} ${diff.match(/^\[HUNK_HEADER\] (.+)$/m)?.[1] || p.header || '@@ 头'}
标题后按顺序写五段正文，每段一行：
**一句话结论**：用不超过 40 字说明业务变化与含义
**改动逻辑**：这处改动在业务上做了什么
**为什么这样改**：改动动机，不确定就写无法确定
**影响面**：调用链与上下游影响，引用时写到 文件:行
**风险点**：边界、异常与待验证事项

每节最后单列一个 JSON 证据块。以下为格式示例，路径、行号和引文必须换成实际读到的内容：
\`\`\`json
{"certainty":"confirmed","source":"agent","evidence":[{"kind":"code","path":"src/file.js","line":42,"quote":"真实代码原文"}]}
\`\`\`
只有读过文件且有可定位的代码证据才用 confirmed。仅凭 diff 推断用 inferred，无法判断用 unknown。没有证据时 evidence 写 []，仍须输出证据块。`
        : `请产出这处改动的**业务说明**（不是代码复述）。

输出格式（严格四行起头，不要加 Markdown 标题、不要加代码块围栏，每段 2-4 句）：
**改动逻辑**：这处改动在业务上做了什么
**为什么这样改**：需求/缺陷背景（结合 git log 与调用方判断）
**影响面**：调用链与上下游影响，写到 文件:行
**风险点**：空值/并发/兼容/权限/时区/回滚，给可执行的验证建议`;

  return `${head}
${p.explanation ? `\n【已有的浅层说明（可直接纠错补充）】\n${p.explanation}\n` : ''}
${fcBlock ? `\n${fcBlock}\n` : ''}
${howto}

${tail}`;
}

// ---------- 流式输出解析（各 CLI 的 JSON 形态不同，用一套宽松解析兜住） ----------
// v0.5.0：把工具入参/返回压成「可展示、可控体积」的字符串。
// 对象转成紧凑 JSON（用户要看的是真实调用参数，不是 "object Object"）；
// 超过上限就截断并**明确标注**截断长度 —— 不许让人以为看到的是全文。
function clip(v, max) {
  let s;
  if (v == null) return '';
  if (typeof v === 'string') s = v;
  else { try { s = JSON.stringify(v); } catch (_) { s = String(v); } }
  if (s.length <= max) return s;
  return s.slice(0, max) + `…（已截断，原文 ${s.length} 字）`;
}

function describeTool(b) {
  const input = b.input || b.parameters || {};
  const name = b.name || b.tool || b.toolName || 'tool';
  const detail = input.pattern || input.query || input.file_path || input.filePath || input.path || input.command || '';
  return detail ? `${name}：${String(detail).slice(0, 80)}` : name;
}

// v0.4.1：把 CLI 的原始报错翻成「能照着做」的话。
// 背景：cs 未登录时只回 {"type":"error","error":{"data":{"message":"CoStrict credentials not found",
// "statusCode":401}}}，以前被吞成「agent 退出码 1：agent 返回错误」，用户完全无从下手。
function cliAuthError(event) {
  const err = event.error || {};
  const data = err.data || {};
  return [event, err, data].some(e =>
    [e.status, e.statusCode, e.api_error_status].some(status => Number(status) === 401) ||
    [e.code, e.type, e.error, e.name].some(code =>
      ['authentication_failed', 'authentication_error', 'invalid_api_key', 'missing_credential', 'unauthorized'].includes(String(code || '').toLowerCase())));
}

function humanizeAgentError(msg) {
  const m = String(msg == null ? '' : msg).trim() || 'agent 报错';
  if (/timed? ?out|ETIMEDOUT|timeout/i.test(m)) {
    return m + ' —— 可能模型或网络超时：可在设置里调大 agent 超时，或先用较小的文件范围重试';
  }
  if (/ENOENT|command not found|不是内部或外部命令/i.test(m)) {
    return m + ' —— 没找到 CLI：确认它已安装且在 PATH 里（agent 页面有安装命令），或改用别的 agent';
  }
  if (/rate limit|429|quota/i.test(m)) {
    return m + ' —— 触发限流或额度用尽：稍后重试或换模型';
  }
  // v0.6.0（实测根因）：claude CLI 的 --max-budget-usd 打满时，result 事件是
  // is_error=true、subtype=error_max_budget_usd、errors=["Reached maximum budget ($0.35)"]，
  // **没有 result 字段** —— 于是平台侧只看到「agent 返回错误」。这句话必须翻成能照着做的动作，
  // 否则用户永远只会看到「agent 返回错误」并把原因归到「平台坏了 / 这次改动引入的 bug」。
  if (/max(imum)? budget|budget_exhausted|error_max_budget/i.test(m)) {
    return m + ' —— 单次调用把预算用完了（--max-budget-usd）：这不是登录/网络问题。'
      + '把 ~/.gde-agent/config.json 的 maxBudgetUsd 调大，或缩小单次改动范围（少勾几处/换更便宜的模型）后重试';
  }
  return m;
}

// v0.6.0：`result` 事件的 is_error 分支**必须把除正文外的关键字段带出来**。
//
// 真实事故（v2.33.1，starrocks 说明任务）：同一个文件 15 次 agent 调用全部失败，
// 界面上只有一句「agent 返回错误」，日志里一行都没有，根因至今只能靠猜。原因就是这里：
// 原来写的是 `ctx.fail(o.result || 'agent 返回错误')`，而 CLI 报错时 `o.result` 常常是空串，
// 于是整条错误退化成四个字。而这条 result 事件里真正能定位问题的字段 ——
//   subtype（success / error_max_turns / error_during_execution …）
//   api_error_status（上游 HTTP 状态：429 / 400 / 500 …）
//   num_turns（走完了多少轮，判断是不是撞轮次上限）
//   stop_reason、permission_denials（被工具权限拦下）
// —— 全被丢掉了。现在把它们拼进错误消息，平台侧就能一并记进 runlog。
function describeResultError(o) {
  const bits = [];
  if (o.subtype) bits.push('subtype=' + o.subtype);
  if (o.api_error_status) bits.push('api_error_status=' + o.api_error_status);
  if (o.num_turns != null) bits.push('turns=' + o.num_turns);
  if (o.stop_reason) bits.push('stop=' + o.stop_reason);
  if (o.terminal_reason && o.terminal_reason !== 'end_turn') bits.push('reason=' + o.terminal_reason);
  if (Array.isArray(o.permission_denials) && o.permission_denials.length) {
    bits.push('denials=' + o.permission_denials.length);
  }
  // errors[] 才是**人能看懂的那句**（实测：预算耗尽时 errors=["Reached maximum budget ($0.35)"]，
  // 而 result 字段整个不存在）。它比 subtype 更直接，必须带出来。
  if (Array.isArray(o.errors) && o.errors.length && o.errors[0]) {
    bits.push(String(o.errors[0]).slice(0, 200));
  }
  // 正文有就带上（截断到 400：错误正文可能很长，但通常前几句就点明了原因）
  const head = o.result ? String(o.result).slice(0, 400) : 'agent 返回错误';
  return head + (bits.length ? '（' + bits.join('、') + '）' : '');
}

function parseLine(line, ctx) {
  if (!line) return;
  if (!line.startsWith('{')) {
    // 非 JSON 行：当作纯文本增量（custom / opencode default 格式 / CLI 日志）
    if (!/^\s*(\[|WARN|WARNI|INFO|DEBUG)/.test(line)) ctx.delta(line + '\n');
    return;
  }
  let o;
  try { o = JSON.parse(line); } catch (_) { return; }

  // v0.4.0：抓会话 ID（claude 的 system/init、opencode 的 session 事件等都会带）——
  // 抓到就缓存，请求结束时回传给调用方，下次可用 --resume 复用上下文。
  if (!ctx.sessionId) {
    const sid = o.session_id || o.sessionId || (o.session && o.session.id) || (o.message && o.message.session_id);
    if (sid) { ctx.sessionId = String(sid); if (ctx.onSession) ctx.onSession(ctx.sessionId); }
  }

  // 1) claude / costrict（Claude Code 系）：stream_event + content_block_delta
  if (o.type === 'stream_event' && o.event) {
    const ev = o.event;
    if (ev.type === 'error') { ctx.fail((ev.error && (ev.error.message || ev.error.type)) || 'CLI 报错', ev); return; }
    if (ev.type === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'text_delta' && ev.delta.text) { ctx.streamed = true; ctx.delta(ev.delta.text); }
      else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking && ctx.thinking) ctx.thinking(ev.delta.thinking);
    } else if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'tool_use') {
      ctx.step(describeTool(ev.content_block));
      // v0.5.0：完整入参单独发一条 tool 事件（摘要仍走 step，界面不必改就能用）。
      // 实测坑：content_block_start 时 input 往往还是空对象 —— 参数要等后续
      // content_block_delta(input_json_delta) 才拼完，完整入参在后面的 assistant 消息里。
      // 所以这里**只有 input 真的非空才发**，否则会出现「同一次工具调用两条记录：一条带参数、一条为空」。
      const blockInput = ev.content_block.input || ev.content_block.parameters || {};
      if (ctx.tool && Object.keys(blockInput).length) {
        ctx.tool({ name: ev.content_block.name || ev.content_block.tool || 'tool', input: blockInput });
      }
    }
    return;
  }
  if (o.type === 'assistant' && cliAuthError(o)) {
    ctx.fail('CLI 认证失败', o);
    return;
  }
  if (o.type === 'assistant' && o.message) {
    (o.message.content || []).forEach((b) => {
      if (b.type === 'tool_use') {
        ctx.step(describeTool(b));
        if (ctx.tool) ctx.tool({ name: b.name || b.tool || 'tool', input: b.input || b.parameters || {} });
      } else if (b.type === 'text' && b.text && !ctx.streamed) ctx.delta(b.text);
    });
    return;
  }
  if (o.type === 'result') {
    // v0.6.0：is_error 时把关键字段一起带出来（见 describeResultError 的事故说明），
    // 不再只留一句「agent 返回错误」。
    if (o.is_error) ctx.fail(describeResultError(o), o);
    else if (o.result && !ctx.streamed) ctx.delta(o.result);
    return;
  }
  if (o.type === 'system' && o.subtype === 'api_retry') { ctx.step('接口重试中…'); return; }

  // 1.5) dsh（DeepSeek Harness）--json 投影。必须排在最前面的兜底（{text} 原样当正文）之前：
  //      thinking 事件也带 text 字段，落到兜底会把思考过程当答案吐出去。
  if (o.type === 'session') return;                    // sessionId 已在上面统一抓取
  if (o.type === 'status') {
    const ph = o.phase;
    if (ph === 'turn_start') ctx.step(`第 ${o.turn || 1} 轮开始`);
    else if (ph === 'step_start') ctx.step(`第 ${o.step || 1} 步`);
    else if (ph === 'step_end' && o.usage && o.usage.totalTokens) ctx.step(`已用 ${o.usage.totalTokens} tokens`);
    else if (ph === 'turn_end' && o.reason && o.reason.kind === 'error') {
      // dsh 失败也 exit 0：错因只在这里（和 final.reason 同源，取到一次即可）
      const err = o.reason.error || {};
      ctx.fail(err.message || err.code || 'dsh 运行失败', err);
    }
    return;
  }
  if (o.type === 'thinking') { if (o.text && ctx.thinking) ctx.thinking(o.text); return; }
  // 只认「顶层就是正文」的形态；opencode 的 {type:'text',part:{text}} 走下面第 3 段，别在这儿吞掉
  if (o.type === 'text' && typeof o.text === 'string') {
    if (o.text) { ctx.streamed = true; ctx.delta(o.text); }
    return;
  }
  if (o.type === 'tool_call') {
    ctx.step(describeTool({ name: o.tool, input: o.input || {} }));
    return;
  }
  if (o.type === 'tool_result') {
    if (o.status === 'error') {
      const msg = (o.error && (o.error.message || o.error.code)) || String(o.result || '').slice(0, 120);
      if (msg) ctx.step('工具失败：' + String(msg).slice(0, 100));
      if (ctx.tool) ctx.tool({ result: String(msg || ''), status: 'error' });
    } else if (ctx.tool) {
      ctx.tool({ result: o.result == null ? '' : o.result, status: 'ok' });
    }
    return;
  }
  // v0.5.1 **关键修复**：claude CLI 的工具返回**不走顶层的 type:'tool_result'**，
  // 而是包在一条 user 消息里：
  //   {"type":"user","message":{"role":"user","content":[
  //      {"tool_use_id":"call_xx","type":"tool_result","content":"array.go\nbuffer.go..."}]}}
  // 返回正文在 `content` 字段（不是 `result`）。原来的顶层分支对 claude 永远不命中，
  // 所以界面上每次工具调用的「返回」都是空的 —— 用户无法复核「到底搜到了什么」。
  // 这里把两种形态都收：顶层 result 与 user 消息里的 content。
  if (o.type === 'user' && o.message && Array.isArray(o.message.content)) {
    o.message.content.forEach((b) => {
      if (!b || b.type !== 'tool_result') return;
      let txt = b.content;
      // content 可能是字符串，也可能是 [{type:'text',text:'...'}, ...] 的分块数组
      if (Array.isArray(txt)) txt = txt.map((x) => (x && (x.text || x.content)) || '').join('\n');
      const body = String(txt == null ? '' : txt);
      const isErr = b.is_error === true;
      if (isErr) ctx.step('工具失败：' + body.slice(0, 100));
      if (ctx.tool) ctx.tool({ result: body, status: isErr ? 'error' : 'ok' });
    });
    return;
  }
  if (o.type === 'final') {
    if (o.reason && o.reason.kind === 'error') {
      const err = o.reason.error || {};
      ctx.fail(err.message || err.code || 'dsh 运行失败', err);
      return;
    }
    // final.text 就是最后一条 assistant 文本，正常已随 text 事件流过 —— 只在没流式过时兜底
    if (o.text && !ctx.streamed) ctx.delta(o.text);
    return;
  }

  // 2) codex：item.started / item.completed
  if (o.item && (o.type === 'item.started' || o.type === 'item.completed' || o.type === 'item.updated')) {
    const it = o.item;
    if (it.type === 'command_execution') {
      if (o.type === 'item.started') ctx.step('执行：' + String(it.command || '').slice(0, 80));
      return;
    }
    if (it.type === 'reasoning' && o.type === 'item.completed') return;
    if (it.type === 'error' && it.message) { ctx.fail(it.message, it); return; }
    if (it.type === 'agent_message' && o.type === 'item.completed') {
      const t = it.text || (Array.isArray(it.content) ? it.content.map((c) => c.text || '').join('') : '');
      if (t) ctx.delta(t);
    }
    return;
  }
  // cs 把 HTTP 状态放在 error.data，codex 的 turn.failed 与其他 CLI 的 error 都表示整次失败。
  if (o.type === 'turn.failed' || o.type === 'error') {
    const err = o.error || {};
    const d = err.data || {};
    ctx.fail(d.message || err.message || o.message || o.part?.message || o.part?.text || (typeof err === 'string' && err) || err.name || 'CLI 报错', o.part || o);
    return;
  }

  // 3) opencode：{type:'text'|'tool_use', part:{...}}
  if (o.part && typeof o.part === 'object') {
    const p = o.part;
    if ((o.type === 'text' || p.type === 'text') && p.text) { ctx.streamed = true; ctx.delta(p.text); return; }
    if (o.type === 'tool_use' || p.type === 'tool' || p.type === 'tool_use') {
      const st = p.state || {};
      const nm = p.tool || p.toolName || p.name || 'tool';
      const det = (st.input && (st.input.pattern || st.input.filePath || st.input.path || st.input.command)) || '';
      ctx.step(det ? `${nm}：${String(det).slice(0, 80)}` : String(nm));
      return;
    }
    if (o.type === 'step_start') { ctx.step('思考中…'); return; }
    if (o.type === 'error' || p.type === 'error') { ctx.fail(p.message || p.text || 'agent 报错', p); return; }
  }

  // 4) gemini / costrict-cli 系：{type:'message', role:'assistant', content, delta?}
  if (o.type === 'message' && (o.role === 'assistant' || o.role === 'model')) {
    const t = typeof o.content === 'string' ? o.content : (Array.isArray(o.content) ? o.content.map((c) => c.text || '').join('') : '');
    if (!t) return;
    if (o.delta) { ctx.streamed = true; ctx.delta(t); }
    else if (!ctx.streamed) { ctx.streamed = true; ctx.delta(t); }
    return;
  }
  if (o.type === 'tool_call' || (o.type === 'tool_use' && o.name)) { ctx.step(describeTool(o)); return; }

  // 5) 兜底：有些 CLI 直接给 {text: "..."}
  if (typeof o.text === 'string' && o.text && o.type !== 'delta') { ctx.delta(o.text); return; }
  if (o.type === 'delta' && typeof o.text === 'string') { ctx.streamed = true; ctx.delta(o.text); }
}

// ---------- 启动 agent ----------
function runAgent({ agentName, prompt, repo, cfg, onEvent, onDone }) {
  const def = AGENTS[agentName] || AGENTS.claude;
  let child = null;
  let timedOut = false;
  let finished = false;
  let stderrTail = '';
  let fatal = '';   // 收到 CLI 的 error 事件（如 cs 未登录 401）→ 明确失败，别当成功
  let textLen = 0;
  let errorCode = '';
  let attempt = 0;
  let preflightFixed = false;
  const ladder = (def.buildLadder || ((p) => [def.build(p, repo, cfg)])).call(def, prompt, repo, cfg);
  let sessionId = '';
  // v0.4.0：带 sessionId 时补一级「全新会话」兜底 —— resume 失败（会话过期/被占用）也不会拖死请求
  if (cfg.sessionId) {
    try {
      const fresh = def.build(prompt, repo, Object.assign({}, cfg, { sessionId: '' }));
      const same = ladder.some(a => Array.isArray(a) && Array.isArray(fresh) &&
        a.length === fresh.length && a.every((x, i) => x === fresh[i]));
      if (!same) ladder.push(fresh);
    } catch (_) { /* 忽略 */ }
  }

  const finish = (err) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    // v0.6.0：stderrTail 一起回传 —— 平台侧会把它记进 runlog（**不显示给最终用户**）。
    // CLI 的 stderr 往往才是真正的原因（参数不兼容、凭证失效、上游 4xx 原文），
    // 只回一句「agent 返回错误」等于把唯一的证据丢掉。
    onDone({ error: err || null, code: errorCode, textLen, timedOut, attempt, sessionId, stderrTail });
  };

  const timer = setTimeout(() => {
    timedOut = true;
    try { child && child.kill('SIGTERM'); } catch (_) {}
    setTimeout(() => { try { child && child.kill('SIGKILL'); } catch (_) {} }, 3000);
  }, cfg.timeoutMs || 180000);

  const launch = () => {
    const args = ladder[Math.min(attempt, ladder.length - 1)];
    const env = { ...process.env, ...agentEnvDefaults(agentName, cfg), ...cfg.env };
    const bin = cfg.bin || (agentName === 'custom' ? null : def.bins[0]);

    // stdin 默认 ignore：pipe 会一直被父进程持有，cs/opencode 这类 CLI 会等 stdin EOF 而挂起。
    // 例外：csc（Claude Code 兼容）的兜底级把提示词改走 stdin（argv 里不出现提示词时才算），
    // 写完立刻 end()，不会让进程等 EOF。
    const stdinPrompt = !def.shell && agentName === 'costrict' && isCscStyle(cfg)
      && prompt && !args.includes(prompt);
    child = def.shell
      ? spawn('/bin/sh', args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(bin, args, { cwd: repo, env, stdio: [stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (stdinPrompt) {
      try {
        child.stdin.on('error', () => { /* CLI 不读 stdin 时可能 EPIPE，忽略 */ });
        child.stdin.write(prompt);
        child.stdin.end();
      } catch (_) { /* 忽略 */ }
    }

    const ctx = {
      streamed: false,
      delta: (t) => { textLen += t.length; onEvent({ kind: 'delta', text: t }); },
      step: (t) => onEvent({ kind: 'step', text: t }),
      // v0.5.0：**工具级轨迹**（完整入参 + 返回）。
      // 此前所有工具事件都被 describeTool 压成一行摘要（「Grep：checkRole」），
      // 完整的 input 与 result 全丢 —— 用户只能看到「它搜了」，看不到「搜到了什么」，
      // 无法复核「没找到」这个结论是否可信。第三档要求把这两样都留给上层。
      // 体积：单条工具调用可能几十 KB（Read 整个文件），因此**在这里就截断**，
      // 并由调用方再按总预算裁剪（见 engine/agent.js 的 trace 收集）。
      tool: (t) => onEvent({
        kind: 'tool',
        // v0.5.1：**name 缺省时必须是空串，不能兜成 'tool'**。
        // 上层靠「无 name、只有 result」识别这是 tool_result 那条，从而并回上一条工具调用。
        // 兜成 'tool' 会让合并判定失效，界面上就变成「参数一条、返回另一条」，返回看起来永远空。
        name: t.name ? String(t.name).slice(0, 40) : '',
        input: clip(t.input, 2000),
        result: clip(t.result, 3000),
        status: t.status || 'ok'
      }),
      thinking: () => {},
      // 收到 error 事件就记成致命错误：cs 这类 CLI 即使 401 也用 **exit 0** 退出，
      // 只看退出码会把「未登录」当成「没产出」，最终变成 chars:0 的假成功。
      fail: (message, event) => {
        if (event && cliAuthError(event)) errorCode = 'authentication_error';
        if (!fatal) fatal = humanizeAgentError(message);
        stderrTail = (stderrTail + message + '\n').slice(-3000);
      },
      // 会话 ID 一抓到就向上报（调用方据此存档，下次复用）
      onSession: (id) => { sessionId = id; onEvent({ kind: 'session', id }); }
    };

    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) parseLine(line, ctx);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-3000); });

    child.on('error', (e) => finish('无法启动 ' + (bin || 'custom') + '：' + e.message + (e.code === 'ENOENT' ? '（' + def.install + '）' : '')));

    child.on('close', (code) => {
      if (buf.trim()) parseLine(buf.trim(), ctx);
      if (timedOut) return finish('agent 超时（' + Math.round((cfg.timeoutMs || 180000) / 1000) + 's）');
      // 结构化错误使整次调用失败，即使已经流出了部分正文。
      if (fatal) return finish(fatal);

      // flag 不兼容（不同版本/分支）→ 换更保守的参数重试一次
      // 注意要覆盖「参数个数」类报错：某些 CLI 的 --format 是布尔开关，
      // 传 --format json 会让 json 掉进位置参数，commander 报
      // "too many arguments. Expected 1 argument but got 2."——这类同样属于参数不兼容
      const flagIssue = /unknown option|unrecognized|invalid option|unexpected argument|no such option|unknown flag|too many arguments|expected \d+ argument|invalid argument|argument(s)? (missing|required)|input must be provided|must be provided either|no prompt/i.test(stderrTail);
      if (code !== 0 && textLen === 0 && flagIssue && attempt < ladder.length - 1) {
        attempt += 1;
        stderrTail = '';
        onEvent({ kind: 'step', text: `参数不被该 CLI 支持，按兼容模式重试（第 ${attempt + 1}/${ladder.length} 级）` });
        return launch();
      }
      // auto 模式下当前 agent 明显不可用（未登录 / 模型不可用）→ 换下一个装了且没试过的 agent
      if (agentName && code !== 0 && textLen === 0 && cfg.requestedAgent === 'auto') {
        return finish('__next__');
      }
      // 内网无外网：Claude Code 系的联网预检失败 → 合并写入 settings 里的跳检开关后重试一次
      if (code !== 0 && textLen === 0 && !preflightFixed &&
          /WebFetch|network connectivity|connectivity check/i.test(stderrTail)) {
        preflightFixed = true;
        const kind = agentName === 'claude' ? 'claude' : (isCscStyle(cfg) ? 'csc' : null);
        if (kind) {
          const fx = ensureSkipPreflight(kind);
          if (fx.changed) {
            stderrTail = '';
            onEvent({ kind: 'step', text: `内网预检失败，已写入 ${fx.file}（skipWebFetchPreflight=true）并重试` });
            return launch();
          }
          onEvent({ kind: 'step', text: `${fx.file} 已有 skipWebFetchPreflight=true${fx.error ? '（写入失败：' + fx.error + '）' : ''}，仍失败 → 检查模型端点连通性/代理` });
        }
      }
      if (code !== 0) {
        let msg = 'agent 退出码 ' + code + (stderrTail ? '：' + stderrTail.trim().slice(-500) : '');
        // 梯子爬到头仍是参数不识别 → 该 CLI 版本与桥接预期差距太大，提示升级
        if (flagIssue) msg += `（已尝试 ${ladder.length} 级参数兼容仍不被识别，请升级 ${bin || agentName} 到最新版本后再试）`;
        // 内网无外网：Claude Code 系 CLI 的联网预检失败
        if (/WebFetch|network connectivity|connectivity check/i.test(stderrTail)) {
          msg += '（内网无外网：桥接已自动关闭 WebFetch/遥测/自动更新；若仍失败，请在 ~/.claude/settings.json 或 ~/.costrict/settings.json 里加 {"skipWebFetchPreflight": true}，并确认模型端点可直连）';
        }
        return finish(msg);
      }
      // 没有任何正文也没有报错：多半是未登录/模型不可用/被安全策略拦下，不能算成功
      if (textLen === 0) return finish('agent 没有产出任何内容（可能未登录或模型不可用），请先在 agent 页面点『测试』确认可用后重试');
      finish(null);
    });
  };

  launch();
}

// 依次尝试：auto 模式下按顺序找能跑通的 agent
function runWithFallback({ cfg, prompt, repo, onEvent, onDone }) {
  const tried = [];
  // v0.6.0：保留**最后一次尝试**的 stderr 尾部。多级 fallback 时中间那些的 stderr 意义不大，
  // 但最后一跳（真正导致整体失败的那一次）的 stderr 是关键证据。
  let lastStderr = '';
  let lastCode = '';
  const order = cfg.requestedAgent === 'auto'
    ? [...AGENT_ORDER.filter((n) => agentAvailable(n, cfg)), 'custom'].filter((n) => AGENTS[n] && agentAvailable(n, cfg))
    : [cfg.agent];

  const step = (i, lastErr) => {
    if (i >= order.length) {
      const hint = order.length
        ? `试过 ${[...new Set(tried)].join(' / ')}，都失败了：${lastErr || '未知原因'}`
        : `没有可用的 agent。请安装 claude / csc / opencode / codex / dsh，或在 config.json 里配置 customCmd`;
      // stderrTail 只进日志、不进 UI（可能含路径/仓库内容），由平台侧脱敏后落 runlog
      return onDone({ error: hint, code: lastCode, stderrTail: lastStderr });
    }
    const name = order[i];
    tried.push(name);
    const c = { ...cfg, agent: name, bin: resolveBin(name, cfg.agents && cfg.agents[name]) };
    if (i > 0) onEvent({ kind: 'step', text: `改用 ${AGENTS[name].label}` });
    runAgent({
      agentName: name,
      prompt,
      repo,
      cfg: c,
      onEvent: (e) => { if (e.kind === 'step') e.text = `[${AGENTS[name].label}] ${e.text}`; onEvent(e); },
      onDone: (r) => {
        lastCode = r.code || '';
        if (r.stderrTail) lastStderr = r.stderrTail;
        // 已向请求方发过正文时不能再换客户端，否则失败尝试的文字会拼入下一份答案。
        if (r.error && r.textLen) return onDone(r);
        if (r.error === '__next__') return step(i + 1, null);
        if (r.error) return step(i + 1, r.error);
        onDone({ ...r, agent: name });
      }
    });
  };
  step(0, null);
}

// ---------- HTTP ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 4e6) reject(new Error('请求体过大')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('请求体不是合法 JSON')); } });
    req.on('error', reject);
  });
}

function statusPayload(cfg, override) {
  const eff = effectiveConfig(cfg, override);
  const agents = {};
  Object.keys(AGENTS).forEach((n) => {
    const bin = n === 'custom' ? (cfg.customCmd ? 'customCmd' : null) : resolveBin(n, (cfg.agents || {})[n]);
    agents[n] = { label: AGENTS[n].label, bin, available: !!bin, install: AGENTS[n].install };
  });
  return {
    ok: true,
    version: VERSION,
    agent: eff.agent,
    requestedAgent: eff.requestedAgent,
    configuredAgent: cfg.agent,
    overridden: !!(override && Object.keys(override).length),
    model: eff.model,
    preset: eff.preset,
    presetFrom: eff.presetFrom,
    envKeys: Object.keys(eff.env || {}).sort(),          // 只回键名，不回明文
    envPreview: Object.fromEntries(Object.entries(eff.env || {}).map(([k, v]) => [k, k.includes('KEY') || k.includes('TOKEN') ? mask(v) : v])),
    rejectedEnvKeys: eff.rejectedEnvKeys || [],
    agents,
    reposRoot: cfg.reposRoot,
    configPath: CONFIG_PATH,
    customCmd: cfg.customCmd ? '已配置' : '未配置',
    timeoutMs: eff.timeoutMs,
    presets: Object.entries(PRESETS).map(([k, v]) => ({ name: k, label: v.label, forAgents: v.forAgents, model: v.model || '' })),
    // v0.5.0：每个 agent 需要哪些环境变量（界面据此渲染不同输入框；别再在前端写第二份）
    envSpecs: agentEnvSpecs(),
    // 哪些 agent 的模型是经 --patch 传的（dsh），界面据此说明「模型名真的生效」
    modelVia: Object.fromEntries(Object.entries(agentEnvSpecs()).map(([k, v]) => [k, v.modelVia || 'argv']))
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,x-gde-token'
    });
    return res.end();
  }

  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const cfg = loadConfig();

  // 状态 / 连通性：GET 只看配置文件；POST 可带界面覆盖项做「预检」
  if (url.pathname === '/' || url.pathname === '/status') {
    if (req.method === 'POST') {
      let body = {};
      try { body = await readBody(req); } catch (_) {}
      if (cfg.token && req.headers['x-gde-token'] !== cfg.token) return json(res, 401, { ok: false, error: 'token 不匹配' });
      const { repo, how } = resolveRepo(body.project || url.searchParams.get('project') || '', cfg);
      return json(res, 200, { ...statusPayload(cfg, body.agentOptions), resolved: { repo, how } });
    }
    const { repo, how } = resolveRepo(url.searchParams.get('project') || '', cfg);
    return json(res, 200, { ...statusPayload(cfg, null), resolved: { repo, how } });
  }

  if (req.method === 'POST' && url.pathname === '/explain') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }

    if (cfg.token && req.headers['x-gde-token'] !== cfg.token) return json(res, 401, { ok: false, error: 'token 不匹配' });

    const eff = effectiveConfig(cfg, body.agentOptions);
    // 每次都重新加载配置，界面改了立刻生效（不用重启桥接）
    const { repo, how } = resolveRepo(body.projectPath, cfg);
    if (body.kind === 'verify' && how !== '绝对路径' && how !== 'projects 精确映射') {
      return json(res, 400, { ok: false, error: '复核需要目标检出目录，请确认桥接可以读取传入的仓库路径' });
    }
    if (!repo) {
      return json(res, 400, {
        ok: false,
        error: `找不到本地仓库：项目「${body.projectPath || '未知'}」。请在 ${CONFIG_PATH} 里配置 projects 或 reposRoot。`
      });
    }
    if (!body.diffText) return json(res, 400, { ok: false, error: '缺少 diffText' });

    if (eff.agent !== 'custom' && !eff.bin) {
      const def = AGENTS[eff.agent];
      return json(res, 400, {
        ok: false,
        error: `本机找不到 ${def.bins.join(' / ')}，请先安装（${def.install}），或在设置里指定可执行文件路径`
      });
    }

    const prompt = buildPrompt({ ...body, repoPath: repo });
    const started = Date.now();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no'
    });
    const send = (event, data) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
    };
    send('meta', {
      ok: true, repo, how, agent: eff.agent, model: eff.model, preset: eff.preset,
      bin: eff.bin, envKeys: Object.keys(eff.env || {})
    });

    const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 15000);
    let closed = false;
    res.on('close', () => { closed = true; });

    runWithFallback({
      cfg: eff,
      prompt,
      repo,
      onEvent: (e) => {
        if (closed) return;
        if (e.kind === 'delta') send('delta', { text: e.text });
        else if (e.kind === 'step') send('step', { text: e.text });
        // v0.5.0：工具级轨迹（完整入参 + 返回）单独走一条事件，不与摘要混用
        else if (e.kind === 'tool') send('tool', { name: e.name, input: e.input, result: e.result, status: e.status });
        // v0.4.0：会话 ID —— 调用方存档后可在下次请求里用 sessionId 复用上下文
        else if (e.kind === 'session') send('session', { sessionId: e.id });
      },
      onDone: ({ error, code, textLen, agent, sessionId, stderrTail }) => {
        clearInterval(heartbeat);
        if (closed) return;
        // v0.6.0：error 事件一并带上 stderr 尾部（最后 1000 字）。平台侧只把它记进 runlog，
        // 不写进进度文案 —— 里面可能有本机路径/仓库片段，直接给用户看既看不懂也不安全。
        if (error) {
          const message = code === 'authentication_error' ? error + '。请检查 CLI 登录状态或端点 API Key' : error;
          send('error', { message, ...(code ? { code } : {}), stderrTail: String(stderrTail || '').slice(-1000) });
        } else send('done', { ms: Date.now() - started, chars: textLen, agent: agent || eff.agent, sessionId: sessionId || '' });
        try { res.end(); } catch (_) {}
      }
    });
    return;
  }

  json(res, 404, { ok: false, error: 'not found' });
});

module.exports = server;

if (require.main === module) server.listen(PORT, HOST, () => {
  const cfg = loadConfig();
  const eff = effectiveConfig(cfg, null);
  const avail = Object.keys(AGENTS)
    .map((n) => `${n}:${agentAvailable(n, cfg) ? 'yes' : 'no'}`)
    .join(' ');
  console.log(`GDE local agent bridge v${VERSION}  →  http://${HOST}:${PORT}`);
  console.log(`config: ${CONFIG_PATH}`);
  console.log(`agent : ${eff.agent}（配置 ${cfg.agent}，预设 ${eff.preset}）  [${avail}]`);
  console.log(`repos : ${cfg.reposRoot}`);
  if (Object.keys(eff.env).length) console.log(`env   : ${Object.keys(eff.env).sort().join(', ')}`);
  console.log('提示：本服务只监听本机回环地址，只放行只读工具（Read/Grep/Glob/git log 等）。');
});
