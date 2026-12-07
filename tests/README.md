# tests/ —— 验收测试体系（给 agent 执行）

这个目录不是"更多单测"，而是**发版前的验收闸门**：跑一遍，产出一份报告，报告不过就不许打包。
`app/test/` 是历史单测（按模块写），`tests/` 按**发版要保证什么**来组织。

## 一分钟上手

```bash
node tests/run-all.js            # 全量（含浏览器 UI），约 8~12 分钟
node tests/run-all.js --fast     # 跳过浏览器，约 2 分钟
node tests/run-all.js --only=guards    # 只跑守卫：guards|matrix|ui|legacy
```

产物：
- `tests/reports/v<版本>-<时间戳>.md` / `.json`
- `tests/reports/latest.md` / `latest.json`（发版闸门读它）
- `tests/COVERAGE.md`（功能覆盖清单，人读）

退出码：`0` = 可以发布；`1` = 不许发布（有失败组，或存在 P0 覆盖缺口）。

## 改动前先写验收点（v2.15.50 起）

`tests/acceptance/` 是**改动的第一步**，不是文档区：先按 `tests/acceptance/README.md` 的模板把
「用户期望」列成清单（含形态矩阵：常态 / 放大态 / 窄屏 / 空态），再照清单写用例，最后写实现。

两条硬规矩（来自两次真实翻车）：

1. **断言写用户期望，不写实现产物**。写成「输入框里应该有完整内容」就是把 bug 固化成正确行为。
2. **同一语义渲染几处就要几条**。说明卡里同一个发现列表在常态与放大态各渲染一份，只测一份就会漏。

实现改完还要**反向验证**：故意把实现改回旧行为，对应用例必须红；不红说明这条断言抓不住问题。

## 四组测试是什么

| 组 | 目录 | 作用 | 典型耗时 |
| --- | --- | --- | --- |
| `guards` | `tests/guards/` | **静态/契约守卫**：越界引用、三态契约、静默失败、发版闸门 | 秒级 |
| `matrix` | `tests/matrix/` | **形态矩阵与属性测试**：开关组合 × 数据形态（含随机路径） | 10~30 秒 |
| `legacy` | 复用 `app/test/*.js` | 既有单测（模块级回归） | 1~2 分钟 |
| `ui` | `app/test/ui_*.js` + `tests/ui/` | 浏览器级：功能链路、布局几何、数字准确性 | 5~8 分钟 |

### 四个守卫（对应四次真实事故）

| 守卫 | 挡什么 | 事故 |
| --- | --- | --- |
| `g1-scope.js` | 函数里引用了作用域外的 `payload` / `job` | v2.15.16 勾知识库就 32/32 全失败 |
| `g2-three-state.js` | 把「没检查」说成「没问题」 | v2.15.12/13 全失败打绿勾、停止被当通过 |
| `g3-silent-catch.js` | 新增空 catch 吞掉失败 | 旅程重试永远没用、只报「评审器失败」不说原因 |
| `g4-release-gate.js` | 脏工作区打包、同名版本重打、报告过期 | 2.15.13 打了两次内容不同、抓到过中间态 |

`g3` 用**基线棘轮**：`tests/guards/baseline-silent-catch.json` 里是历史存量（当前 93 条），
只允许减少不允许新增。清理掉一条就从基线删一条；误报就在那行写 `/* silent-ok: 原因 */`。

## 发版流程（必须按顺序）

```bash
# 1) 改完代码，工作区先干净（要提交的提交掉）
git status --short          # 必须为空

# 2) 升版本号（VERSION + app/public/index.html 的 ?v=）
#    已经出过包的版本号不能再用（闸门会拿包内代码跟工作区比，不一致就拦）

# 3) 跑验收，产出报告
node tests/run-all.js

# 4) 跑闸门（会校验：干净、VERSION 已提交、报告对应 HEAD 且通过、包内代码 == 工作区）
node tests/guards/g4-release-gate.js

# 5) 打包（pack-all.sh 内部会再跑一次闸门，并校验包内文件 md5）
bash scripts/pack-all.sh
```

闸门不过的常见原因与处理：

| 报错 | 处理 |
| --- | --- |
| 工作区干净 ❌ | 还有未提交改动；先提交或 stash |
| 报告对应的是当前 HEAD ❌ | 改过代码但没重跑 `run-all`；重跑 |
| 报告版本与当前版本一致 ❌ | 升了 VERSION 但报告是旧的；重跑 |
| 包内 app/ 与工作区一致 ❌ | 这个版本号已经出过包，且内容/文件清单变了（同名重打会让用户不知道用哪份）；升一个小版本号再发 |
| 包内 xxx 与工作区一致 ❌（首次打包时） | 打包那一刻文件正在变（有时是别人同时在改）；重打并复核 |
| P0 覆盖缺口 | 见 `tests/COVERAGE.md` 里 ❌ 的条目，补用例或降级说明 |

> 关于"同名重打"的判据演进：最初是数「同一版本号的历史报告里有几个 HEAD」，但一个版本发布前修 bug、重跑测试是正常的（报告自然对应多个 HEAD），会误报。现在直接比包内 `app/` 与工作区：**已经发出去的包，和现在要发的代码不一样 → 必须升版本号**，这才是真正要防的事。

## 覆盖清单（COVERAGE）

- 数据：`tests/coverage.json`（机器读），渲染：`tests/COVERAGE.md`（人读）
- `node tests/coverage-report.js` 重新生成 COVERAGE.md
- 状态四档：`covered`（✅）/ `partial`（⚠️）/ `gap`（❌）/ `manual`（🔧，只能人工验，`note` 要写怎么验）
- 每条 = 一个**对用户的承诺**（功能 / UI 布局 / 准确性 / 健壮性 / 安全 / 发布 / 兼容）
- `cases` 必须指向真实存在的用例文件，`run-all` 会校验；对不上就是 `"cases": []` + `status: gap`
- **`cases` 里至少一条必须是「发版时真会跑」的文件**（`run-all` 编排内的，或 `pack-all.sh` 强制的 g4）。
  一条都不在 → 只算部分覆盖，P0 还会阻断发版。这条是 v2.15.20 补的，起因是
  「角色权限矩阵 / 历史记录」的唯一用例挂在 `MANUAL` 上，报告一直是绿的但从来没跑过。
- **P0 缺口会让 run-all 判不通过**——这是故意的：承诺了却没测，等于没承诺
- 新增功能时必须同时加条目与用例；只加功能不加条目，等于这次功能没被纳入验收

## 写一个用例（约定）

```js
'use strict';
const { createRunner, startInstance, makeRepo } = require('../lib/harness');
const R = createRunner('我的用例');

(async () => {
  R.begin();
  const repo = makeRepo({ 'src/a.js': 'x=1\n' }, { change: { files: { 'src/a.js': 'x=2\n' } } });
  const inst = await startInstance({ config: 'auth:\n  enabled: false' });
  try {
    const d = await inst.api('POST', '/api/diff', { repo: repo.dir, base: 'main', target: 'feature' });
    R.check('取到差异', d.status === 200 && d.json.files.length === 1);
    await R.checkAsync('异步断言必须用 checkAsync', Promise.resolve(true));   // 见下方「假绿」
  } finally {
    inst.stop(); repo.rm();
  }
  process.exit(R.done() ? 1 : 0);
})();
```

硬约定：
1. 每个文件能单跑：`node tests/xxx/yyy.js`；
2. 结尾输出 `结果：N 通过，M 失败`，退出码 = 失败数 > 0 的 1；
3. **async 用例必须 `await R.checkAsync(...)`**。用同步 `R.check(promise)` 会把失败记成通过——本仓库真踩过，报告写着 22/22 全绿，其实什么都没验；
4. 需要浏览器时用 `NODE_PATH=/Users/zmb/.workbuddy/binaries/node/workspace/node_modules`；
5. 起服务一律用 `startInstance()`（临时目录 + 干净 data + 随机端口），**不要碰 8799**，也不要在宿主的 `app/data` 里写东西。

## 已知需要人工/外部环境的用例

`app/test/` 里有几个用例要「已经在跑的实例」或外网，`run-all` 默认不跑，发布时人工确认：

| 用例 | 需要什么 |
| --- | --- |
| `e2e_smoke.js` | 一个隔离实例（`node test/e2e_smoke.js http://127.0.0.1:<port>`） |
| `e2e_team.js` | 自建隔离实例，但在受限沙箱里会被拦文件读取；发布时单独跑 `NODE_PATH=… node app/test/e2e_team.js`（15 项 RBAC） |
| `ui_auth.js` | 一个「无账号 + 登录开启」的干净实例（`BASE=... node test/ui_auth.js`） |
| `ui_tree_kbd.js` / `ui_intent_warn.js` | 一个免登录实例 + 仓库路径（`BASE=... REPO=...`） |
| `ui_history.js` | 一个实例 + 两个仓库路径（`REPO_A` / `REPO_B`） |
| `bridge_compat.js` | 本机装了 `local-agent/server.js`（或 `BRIDGE_PATH`） |

## 长耗时用例（已知问题，待优化）

有几个 UI 用例要**真实调用模型生成旅程/检查**，单跑就要 40~70 秒。全量回归时机器负载高，
它们会慢到 120~165 秒，原先的固定等待窗口（30s / 40s / 90s / 120s）不够，于是**偶发假红**。

| 用例 | 单跑 | 全量里（负载高时） | 现在的等待上限 |
| --- | --- | --- | --- |
| `app/test/ui_findings_fail.js` | 43s | 165s | 1500 次 × 120ms ≈ 180s |
| `app/test/ui_journey_degrade.js` | 68s | 122s | 180s |
| `app/test/ui_journey_design.js` | 42s | 82s | 180s（节点）/ 60s（取产物） |
| `tests/ui/u5-controls.js`（单按钮） | 0.6s | 偶发 >600ms | 1.8s（慢 IO 5s） |

**v2.29.1 ~ v2.29.4 的处理**：把等待改成「按条件等 + 足够大的上限」，**断言内容一条没动**。
这是为了消除假红，不是把问题掩盖掉 —— 真正的耗时问题记在这里，后续单独优化。

**「点了有没有反馈」这类断言的采样陷阱**（u5 踩过）：
采样点是按墙钟排的，但每次 `snap()` 自身也要跑 evaluate。负载高时一次 snap 吃掉几百毫秒，
「60ms 那一次」实际发生在点击后 1s 多 —— toast 早闪完，于是判成死控件。
**放宽等待即可，但不要用 MutationObserver 兜底「这段时间页面动过」**：
页面有多处 `setInterval` 定时刷新，会把真死控件也放过（实测把 `btnCritic` 处理器清空后，
容器里仍有 15 次无关变化）。判「有没有反馈」只能靠**点击前后的状态对比**。

**耗时要查的地方**（还没做，留给后续）：

1. `genJourney` 里的真实模型调用是串行分批的（骨架分批 + 补料），
   一次旅程要 3 次以上模型往返 —— 能不能并行？
2. 用例里 `loadRepo` 每次都 `page.goto` 重开页面并重新载入仓库与 diff，
   同一个用例里重复 2~4 次。能不能复用页面 / 缓存 diff 结果？
3. `waitJobDone` 是 120ms 轮询 `/api/job`，能不能改成事件推送（SSE）少空转？
4. 全量回归总时长 ~25 分钟，其中 UI 组占大头。能不能把互不依赖的 UI 用例并行跑
   （注意：它们各自 `startInstance` 起独立端口，理论可以，但要确认端口不冲突）。

**排查提醒**：跑全量前先清遗留实例 —— `lsof -iTCP -sTCP:LISTEN -P | grep node`，
把 87xx/88xx 的 harness 残留 kill 掉（8790 是桥接，别杀）。残留实例会让上述问题放大。

## 失败怎么处理（给 agent 的操作手册）

1. 先看报告里的「失败明细」，每条都带文件:行或断言原文；
2. `guards` 红 = **代码里有结构性风险**，优先修（g1 越界、g3 新增空 catch）；
3. `matrix` 红 = 某个开关组合坏了，按用例名里的组合去复现；
4. `legacy` 红 = 模块级回归，看具体断言；
5. `ui` 红 = 先判断是产品 bug 还是用例脆弱（时序/端口/样式），**不许直接把断言放宽**；用例本身有问题要说清楚再改；
   - **例外（仅限等待时间）**：如果确认是「等得不够久」导致的假红（单跑全过、全量里慢 3~4 倍），
     可以放宽**等待上限**，但断言内容一条都不许动，并必须在上面的「长耗时用例」表里登记。
6. 修完重跑 `node tests/run-all.js`，报告会刷新；**不要复用旧报告**。

## 目录速查

```
tests/
  README.md            本文件：agent 执行契约
  run-all.js           唯一入口（编排 + 覆盖校验 + 写报告）
  coverage.json        覆盖清单数据（机器读）
  COVERAGE.md          覆盖清单（人读，脚本生成）
  coverage-report.js   生成 COVERAGE.md
  lib/harness.js       公共骨架（实例/仓库/断言/结果）
  lib/report.js        报告渲染
  guards/g1..g4        四个守卫
  matrix/m1,m2         形态矩阵 / 路径属性
  ui/u1,u2             布局几何 / 数字准确性
  ui/u14-tools-picker.js  需手工/独立跑（不进 run-all，约 6 分钟）：模型·Agent 集中配置 + 本次勾选 + 禁止重复 + 按项目默认
                         跑法见文件头；并行用 U12_APP_PORT/U12_FAKE_PORT/U12_AUTH_PORT 挪端口
  reports/             每次发版的报告（latest.* 供闸门读）
```
