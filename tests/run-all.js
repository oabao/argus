// tests/run-all.js —— 验收总入口（每次发版前必须跑，产出测试报告）
//
//   node tests/run-all.js                   全量（含浏览器 UI）
//   node tests/run-all.js --fast            跳过浏览器（约 1 分钟）
//   node tests/run-all.js --only=guards     只跑某组：guards|matrix|ui|legacy
//   node tests/run-all.js --no-report       不写报告（调试用）
//
// 报告写到 tests/reports/v<版本>-<时间戳>.md / .json，并更新 latest.*；
// 发版闸门 tests/guards/g4-release-gate.js 会校验 latest 的 HEAD 与结论。
//
// 分组说明：
//   guards = 四个守卫（作用域 / 三态 / 静默失败 / 发版闸门，最后一个自检时跳过避免自我依赖）
//   matrix = 形态矩阵与属性测试（开关组合、数据形态、路径模糊）
//   legacy = app/test/ 下的既有单测（零依赖 Node）
//   ui     = 浏览器级用例（app/test/ui_*.js + tests/ui/*.js）
'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT, APP, NODE, run, version, head, dirty } = require('./lib/harness');
const report = require('./lib/report');

const args = process.argv.slice(2);
const FAST = args.includes('--fast');
const NO_REPORT = args.includes('--no-report');
const ONLY = (args.find(a => a.startsWith('--only=')) || '').split('=')[1] || '';
const want = (g) => !ONLY || ONLY.split(',').includes(g);

// ---- 既有单测（零依赖、自我收尾） ----
const LEGACY = [
  'run_tests.js', 'consistency_test.js', 'diffparse_test.js', 'security_test.js',
  'hardening_test.js', 'timeout_test.js', 'critic_test.js', 'findings_mode_test.js',
  'findings_fail_test.js', 'explainer_parse_test.js', 'preview_test.js', 'worktree_test.js',
  'filter_test.js', 'intent_test.js', 'flowchart_test.js', 'stale_test.js', 'agentctx_test.js',
  'bench_test.js', 'concurrency_test.js', 'session_test.js', 'multi_instance_auth_test.js',
  'job_background_test.js', 'journey_test.js', 'kbsource_test.js', 'mrbackground_test.js', 'docs_check.js',
  // v2.15.27：桥接脚本解析（设置 / 环境变量 / config / 自动探测）与自动拉起
  'agent_bridge_test.js',
  // v2.15.28：JSON 抽取（工具轨迹里的花括号）+ 后台运行日志
  'extractjson_test.js', 'runlog_test.js',
  // BugFix(MR)：MR 产物定位（core/mrstores.js）—— 含「S3 的 listReviews 是 async」回归守卫
  'mrstores_test.js',
  // 评审组合（T01）：纯逻辑 + 存储层 —— 同步/异步 meta 双跑，钉住「list* 必须 await」与并发写不互丢
  'preset_store_test.js',
  // 评审组合（T03）：触发链路 —— 展开 / 互斥 / 失效硬失败 / 超限只警示 / 仲裁兼容矩阵 / 老 payload 形状不变
  'preset_trigger_test.js',
  // 设置重构（T01）：统一工具池 —— 迁移幂等 / 老组合 id 不变 / 工具指纹不含 timeoutMs / 并发度 clamp
  't01-pool-migration.js',
  // v2.20（回链）：配置解析（行内数组）与开关布尔口径 —— explain:false / onActions 曾静默失效
  'config_parse_test.js',
  // v2.20.2：说明正文清洗 —— agent 的 DSML 工具轨迹曾被当成说明渲染给用户
  'explain_clean_trace_test.js',
  // v2.20.3：MR 增量提交的前提 —— 本地分支必须跟上远端（否则新 hunkId 永远「不存在」）
  'ensure_branch_test.js',
  // v2.21.2：旅程优化 P0 —— 确定性分层 / 7 级解析恢复 / 模块覆盖率
  'journey_pipeline_test.js',
  // v2.22.1：Webhook 按仓库配置 —— URL 参数解析（白名单 / 上限 / 非法当没填）
  'webhook_params_test.js',
  // v2.22.2：队列取消标记不许串到下一次运行（重启续跑曾把任务直接判成「已取消」）
  'queue_cancel_resume_test.js',
  // v2.22.2：本地 agent 的端点预设与仓库绝对路径（否则 claude 回 Not logged in）
  'agent_preset_default_test.js',
  // v2.22.0：独立总览页的视图推导（四段叙事 / 主链路三问 / 角色分组 / 质量状态）
  'journey_view_test.js',
  // v2.23 多 GitLab 实例（T01–T03）：身份串唯一真源 / 实例存储（字段语义两套相反 + 播种幂等）/
  // Webhook 路由与验签矩阵（gl 不进 hasAny、secret 恒定时间比较）
  'gitlab_identity_test.js', 'gitlab_instance_store_test.js', 'gitlab_webhook_route_test.js',
  'gitlab_p0_safety_test.js', 'gitlab_p0_ui_test.js',
  'gitlab_p1_test.js', 'gitlab_p1_ui_test.js',
  // v2.24 旅程失败恢复（设计文档 §5.1/§5.2/§5.3 与 §8.4）：
  // 阶段状态模型 / 六类细分降级（不误报）/ 局部重试不动其余部分 / 恢复 AI 顺序与上一次人工顺序
  'journey_recovery_test.js',
  // v2.25（AI 协作契约 §3.4）：说明择优硬门槛 —— 被推翻的候选不得当选、
  // 全部不合格时如实标 gatePassed=false；并锁定 PICK_SYSTEM 不得声称能读仓库（防编造命令输出）
  'explainpick_gate_test.js',
  // v2.26：并行度不设业务上限（分布式部署要能调上去）+ 空串回落默认
  // （yaml 里 `model:` 留空曾变成并发 1，整份评审慢到没法用且看不出原因）
  'concurrency_no_cap_test.js',
  // v2.25：MR 评审的走读旅程 —— agent 读的必须是「该 MR 的源码版本」（临时检出），不动用户工作区
  'journey_mr_test.js',
  // v2.26：增量重生成（确定性影响集：指纹迁移 + 符号/引用扫描；说明与检查边界不同；
  // 过时标记与四态；检查侧增量不许连带删别处的发现）
  'incremental_regen_test.js',
  // v2.26：任务内并行度（全局是天花板 / 不设业务上限 / 只有一处配置 / 并发下不串、不拖垮、能取消）
  'intra_concurrency_test.js',
  // v2.27（说明与检查角色分工规范 §2.2/§2.3 + 契约第二章）：说明侧五段式 + 结构化证据块，
  // certainty 只降不升；模型直连永远不可能 confirmed
  'explain_certainty_test.js',
  // v2.27（规范第六章第②关 + 契约第四章）：平台确定性校验 —— 路径/行号/能力越界/伪证据
  'evidence_check_test.js',
  // v2.27（规范 §3.5 + 第四章）：检查侧结论来源四态，不许退化成「检查过 / 没检查过」
  'finding_states_test.js',
  // v2.27 任务状态管理规范（docs/任务状态管理规范.md）：抢占式调度 / 完成判定 / 过滤顺序 /
  // 三态分离与写入隔离 —— A1–A8、B1–B12、C1–C5 全场景（验收清单 tests/acceptance/task-state.md）
  'task_state_test.js',
  // v2.27 增量影响判定（docs/增量影响判定规范.md）：
  //   ① 判定单位 = 函数（1.4 四级定位降级 / 同函数多处改动合并 / 「改了个数字」也算行为变化）
  //   ② 聚类中心（5 种算法 / 确定性 / clusterMax 与饱和策略 / 阈值方向 / B-4 相似度口径）
  //   ③ 四种策略 + 规模闸门 E + 九条安全阀 + 仓库级配置 + 判定记录（验收清单 tests/acceptance/impact-judgment.md）
  //   ④ 仓库复合标识（同名仓库不许串台 / 本地路径归一化 / 两级配置逐字段合并）
  'impact_function_test.js', 'impact_cluster_test.js', 'impact_strategy_test.js', 'repo_key_test.js',
  // v2.27 增量影响判定的端到端证明：真实 git 仓库走完整链路（改一个数字 → 定位函数 →
  // 引用方进检查集、无关文件不进；判定记录与文案一致）
  'impact_e2e_test.js',
  // v2.27：流程图结构化载荷必须随产物落盘（增量聚类的信号来源；丢了命中率恒为 0）
  'impact_fc_structure_test.js',
  // v2.27：临时检出的释放必须有超时兜底（裸 await 会把任务终态拖成永久 running）
  'ws_release_timeout_test.js',
  // v2.28：复核结果不可伪装（六态 / 命令来源 / 审查时间线）
  'verify_state_test.js',
  'finding_panel_render_test.js',
  // v2.28：复核能力预检（点复核前就能知道能不能取证）
  'verify_capability_test.js',
  // v2.28：走读旅程抽屉头部不许把正文挤没（用户报「只能看一行」）
  'jr_head_layout_test.js',
  // v2.28：工具轨迹形状契约（claude 的 tool_result 在 user 消息的 content 里）
  'tool_trace_shape_test.js',
  // v2.28：模块必须带 hunks，否则覆盖率恒为 0
  'journey_modules_hunks_test.js',
  // v2.28：僵尸任务的租约判定（规范 §5.4）
  'job_lease_test.js',
  // v2.28：说明卡只有一个滚动区（追问不再挤掉底部按钮）
  'card_scroll_test.js',
  // v2.29：模块关注度三维评估（docs/模块关注度评估标准.md）
  //   ① 行过滤：只数正式代码（空行/注释不计）
  //   ② 影响面：全局默认值三路信号（名字 / @ConfField 注解 / 注册调用）、接口契约、重点链路
  //   ③ 合成：9 行改配置项必须判高；纯测试多行必须判低（与行数脱钩）
  //   ④ 反例边界：lockTimeout 等字段名不得误报并发
  'module_attention_test.js',
  // v2.30：总览页点走读步骤 → 原地弹窗。弹窗「改动」页签默认展示改动所在的完整函数，
  // 函数边界在前端识别（hdFuncRange），这个用例钉住它的判据：
  // 模板声明不能吞成整份文件、带函数体的要给全、找不到时给有限窗口。
  'journey_func_range_test.js',
  // v2.34：后台拉代码凭据（gitAuth）+ 凭据落盘加密。D1–D18 全是安全断言：
  //   凭据不进 argv / 不进 .git/config / 不进 onLog、跨源在 spawn 前拒绝、重定向被拒、
  //   宿主与仓库级 credential.helper 一次都不被调用、并发实例不串凭据、超时能退出、
  //   换地址必须重填凭据、AAD 绑定实例+地址、明文老数据自动迁移。
  // 此前漏登记（本清单是显式数组，不是扫目录），等于发版闸门没在守「凭据会不会漏」。
  'git_auth_test.js',
  // 顺手补登记的三个同样漏跑的（各自 24/16/9 条，均自测全绿、耗时 < 1s、不产垃圾文件）：
  //   journey_view_manual_test —— 名字里的 manual 指「人工顺序」，不是「手动跑」；
  //   t02-preset-exec —— 组合执行；journey_align —— 旅程对齐
  'journey_view_manual_test.js', 't02-preset-exec.js', 'journey_align_test.js',
  // v2.34.1（用户报障「设置里配了 3600 秒，复核仍 120 秒就断」）：前端 api() 的超时可覆盖 ——
  // 两参调用仍是 120s / 第三参生效 / 非法值回落 / 超时文案用实际上限 / 长任务上限按设置算；
  // 并锁住 6 个「同步等 agent」的调用点（复核 / 解读 / 追问 / 划词 / 重写），防止再写回裸调用。
  'api_timeout_test.js',
  // v2.37：MR 评审 diff 展开上下文（/api/blob）—— 逻辑 repo + key 按产物锚定提交读 MR 缓存 clone；
  // 缺 key/串 MR/缓存不可用时明确拒绝，本地真实仓库原行为不变。
  'mr_blob_test.js'
];
// 需要「外部已在跑的实例」的用例，默认不跑（在覆盖清单里标 manual）
const MANUAL = ['e2e_smoke.js', 'bridge_compat.js', 'ui_auth.js', 'ui_history.js', 'ui_tree_kbd.js', 'ui_intent_warn.js',
  // e2e_team 会自建隔离实例，但它在部分沙箱环境里会被拦文件读取；发布时单独跑一次（见 tests/README.md）
  'e2e_team.js'];

function listFiles(dir, re) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => re.test(f)).map(f => path.join(dir, f)).sort();
}

// 有些既有用例（job_background / multi_instance_auth / ui_*）依赖 playwright-core，
// 它装在 WorkBuddy 托管的 node_modules 里。这里统一注入 NODE_PATH，避免「同一条命令在 CI 上缺依赖」。
const PW_MODULES = process.env.TEST_NODE_PATH
  || (fs.existsSync('/Users/zmb/.workbuddy/binaries/node/workspace/node_modules')
    ? '/Users/zmb/.workbuddy/binaries/node/workspace/node_modules' : '');
const CHILD_ENV = Object.assign({}, process.env, PW_MODULES ? { NODE_PATH: PW_MODULES } : {});

function runOne(file, cwd) {
  const rel = path.relative(ROOT, file);
  const t0 = Date.now();
  const r = run(NODE, [file], { cwd: cwd || ROOT, env: CHILD_ENV });
  const out = r.out || '';
  const m = /结果：(\d+) 通过，(\d+) 失败(?:，(\d+) 跳过)?/.exec(out);
  const pass = m ? Number(m[1]) : 0;
  const fail = m ? Number(m[2]) : (r.code ? 1 : 0);
  const skip = m && m[3] ? Number(m[3]) : 0;
  const failures = out.split('\n').filter(l => /^\s+✗/.test(l)).map(l => l.trim()).slice(0, 20);
  return {
    name: rel, kind: '', ok: r.code === 0 && fail === 0, pass, fail, skip, failures,
    ms: Date.now() - t0, out: r.code === 0 && fail === 0 ? '' : out
  };
}

function groupOf(kind, files, label) {
  const rows = [];
  for (const f of files) {
    const r = runOne(f, kind === 'ui' || kind === 'legacy' ? APP : ROOT);
    r.kind = label;
    rows.push(r);
    const icon = r.ok ? '✓' : '✗';
    console.log(`  ${icon} ${r.name}  ${r.pass}/${r.pass + r.fail}${r.skip ? '（跳过 ' + r.skip + '）' : ''}  ${(r.ms / 1000).toFixed(1)}s`);
  }
  return rows;
}

// ---- 覆盖清单校验 ----
// 判据（v2.15.20 收紧）：光「cases 指向的文件存在」不算覆盖 —— 那正是「角色矩阵/历史记录」
// 长期假绿的根因（用例挂在 MANUAL 上，发版从来不跑）。现在要求 cases 里**至少一条**是本轮
// 真正会执行的文件；一条都不在 → 记为 unrunnable，P0 的 unrunnable 直接阻断发版。
function runnableSet() {
  const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
  const set = new Set();
  for (const f of LEGACY) if (fs.existsSync(path.join(APP, 'test', f))) set.add(rel(path.join(APP, 'test', f)));
  for (const f of listFiles(path.join(ROOT, 'tests', 'guards'), /^g[1-3].*\.js$/)) set.add(rel(f));
  for (const f of listFiles(path.join(ROOT, 'tests', 'matrix'), /\.js$/)) set.add(rel(f));
  for (const f of listFiles(path.join(ROOT, 'tests', 'checks'), /\.js$/)) set.add(rel(f));
  for (const f of listFiles(path.join(APP, 'test'), /^ui_.*\.js$/)) if (!MANUAL.includes(path.basename(f))) set.add(rel(f));
  for (const f of listFiles(path.join(ROOT, 'tests', 'ui'), /^u\d.*\.js$/)) set.add(rel(f));
  // g4 不归 run-all 编排（它自己读报告，会自我依赖），但 scripts/pack-all.sh 第 24 行强制调用它，
  // 不通过就不许打包 —— 所以它确实「发版时会跑」，不是 MANUAL。
  set.add('tests/guards/g4-release-gate.js');
  return set;
}

function checkCoverage() {
  const p = path.join(ROOT, 'tests', 'coverage.json');
  if (!fs.existsSync(p)) return { total: 0, covered: 0, partial: 0, gap: 0, gaps: [], p0: [] };
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const items = data.items || [];
  const runnable = runnableSet();
  let covered = 0, partial = 0, gap = 0;
  const gaps = [];
  const p0 = [];
  const unrunnable = [];
  const missingFiles = [];
  for (const it of items) {
    const cases = it.cases || [];
    const exists = cases.every(c => {
      const f = path.join(ROOT, c.split('#')[0]);
      const ok = fs.existsSync(f);
      if (!ok) missingFiles.push(it.id + ' → ' + c);
      return ok;
    });
    // # 后面是「小节名」，只按文件判可跑性
    const hit = cases.some(c => runnable.has(c.split('#')[0].split(path.sep).join('/')));
    if (!cases.length || !exists) {
      gap++; gaps.push(it); if (it.priority === 'P0') p0.push(it);
    } else if (!hit) {
      gap++; gaps.push(it); unrunnable.push(it);
      if (it.priority === 'P0') p0.push(it);
    } else if (it.status === 'partial') { partial++; gaps.push(it); }
    else covered++;
  }
  return { total: items.length, covered, partial, gap, gaps, p0, unrunnable, missingFiles };
}

(async () => {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  console.log(`\n== 验收测试 v${version()} @ ${head()} ${dirty() ? '（工作区有改动）' : ''} ==\n`);

  const groups = [];
  if (want('guards')) {
    console.log('-- 守卫 --');
    const files = listFiles(path.join(ROOT, 'tests', 'guards'), /^g[1-3].*\.js$/)   // g4 由发版时单独跑（自检会依赖报告）
      .filter(f => !/g4-/.test(f));
    const rows = groupOf('guards', files, 'guards');
    groups.push(...rows);
  }
  if (want('matrix')) {
    const files = listFiles(path.join(ROOT, 'tests', 'matrix'), /\.js$/);
    if (files.length) {
      console.log('\n-- 形态/属性矩阵 --');
      groups.push(...groupOf('matrix', files, 'matrix'));
    }
  }
  if (want('checks')) {
    const files = listFiles(path.join(ROOT, 'tests', 'checks'), /\.js$/);
    if (files.length) {
      console.log('\n-- 专项检查（凭据/计数/一致性）--');
      groups.push(...groupOf('checks', files, 'checks'));
    }
  }
  if (want('legacy')) {
    console.log('\n-- 既有单测 --');
    const files = LEGACY.map(f => path.join(APP, 'test', f)).filter(f => fs.existsSync(f));
    groups.push(...groupOf('legacy', files, 'legacy'));
  }
  if (want('ui') && !FAST) {
    console.log('\n-- 浏览器 UI --');
    const files = [
      ...listFiles(path.join(APP, 'test'), /^ui_.*\.js$/).filter(f => !MANUAL.includes(path.basename(f))),
      ...listFiles(path.join(ROOT, 'tests', 'ui'), /^u\d.*\.js$/)
    ];
    groups.push(...groupOf('ui', files, 'ui'));
  }

  const cov = checkCoverage();
  const failedGroups = groups.filter(g => !g.ok);
  const verdict = (failedGroups.length === 0 && cov.p0.length === 0) ? 'pass' : 'fail';

  const result = {
    version: version(), head: head(), dirty: !!dirty(), startedAt,
    durationMs: Date.now() - t0,
    groups, coverage: {
      total: cov.total, covered: cov.covered, partial: cov.partial, gap: cov.gap,
      unrunnable: (cov.unrunnable || []).map(x => ({ id: x.id, title: x.title, cases: x.cases || [] })),
      gaps: cov.gaps.map(g => ({ id: g.id, title: g.title, type: g.type, priority: g.priority, note: g.note || '' }))
    },
    p0Gaps: cov.p0.map(x => x.id + ' ' + x.title),
    verdict
  };
  if (cov.missingFiles && cov.missingFiles.length) {
    console.log('\n覆盖清单引用了不存在的用例文件：');
    cov.missingFiles.slice(0, 20).forEach(x => console.log('  - ' + x));
  }
  if (cov.unrunnable && cov.unrunnable.length) {
    console.log('\n覆盖清单挂了「发版时不会跑」的用例（MANUAL / 不存在于编排里），只算部分覆盖：');
    cov.unrunnable.slice(0, 20).forEach(x => console.log('  - ' + x.id + ' ' + x.title + ' → ' + (x.cases || []).join('、')));
  }

  if (!NO_REPORT) {
    const { mdPath } = report.write(result);
    console.log('\n报告：' + path.relative(ROOT, mdPath));
  }

  console.log(`\n== 结论：${verdict === 'pass' ? '通过' : '不通过'} ==`);
  console.log(`   组 ${groups.length} 个，失败 ${failedGroups.length} 个；覆盖 ${cov.covered}/${cov.total}（部分 ${cov.partial}，缺口 ${cov.gap}）`);
  if (cov.p0.length) console.log('   P0 缺口：' + cov.p0.map(x => x.id).join('、'));
  process.exit(verdict === 'pass' ? 0 : 1);
})().catch(e => { console.error('编排失败：', e); process.exit(1); });
