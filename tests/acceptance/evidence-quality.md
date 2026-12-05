# 说明质量分层：证据块 + 平台确定性校验（v2.27）

依据 `docs/说明与检查角色分工规范.md`（§2.2 / §2.3 / §2.4 / 第六章）与 `docs/AI协作契约.md`（第一、二、四章）。

## 一、为什么要有这一层

说明原来是**四段散文**，平台只能看到「一段话」，看不到「这段话有没有依据」。后果有两个：

1. **择优只能比字数**。契约 §3.4 已废弃 `support - counter` 直接比分数（奖励话多、惩罚具体），
   但硬门槛里的「① 格式合规」「③ certainty 与证据状态一致」原本**没有代码实现** —— 门槛是空的。
2. **伪证据拦不住**。真实事故（契约附录 B1）：纯模型批判方输出
   `{"cmd":"go test ./...","output":"field_guard.go:6: undefined: Type\nFAIL"}`，
   该命令**从未被执行**（平台不编译不执行）。结论碰巧对，证据是编的。
   同类事故（B2）：agent 写「不影响下游模块编译」—— 平台不编译，这句话无法证实。

所以补齐两件东西：**说明必须带结构化证据**（§2.3），**平台必须能确定性判死证据链**（第六章第②关）。

## 二、交付内容

| # | 位置 | 做了什么 |
|---|---|---|
| T1 | `app/src/engine/explainer.js` `SYSTEM_PROMPT` | 五段式 + 五段之后输出一个 ```json 证据块；明确「只能看 diff 的一方不许 confirmed」；明确禁止命令/编译/测试结论 |
| T1 | `app/src/engine/explainer.js` `parseHunkSectionsFull` | 逐处解析同时产出正文与证据块；证据块从正文里剥掉（说明卡不出现裸 JSON） |
| T2 | `app/src/engine/evidenceCheck.js`（新建） | 平台确定性校验：5 条必测规则 + 4 条附加规则；纯 Node 零依赖 |
| T2 | `app/src/engine/explainer.js` 落盘前 | 每一处说明在写产物前过一遍校验（择优 / agent / 模型 / 单点补，四条路径都覆盖） |
| T3 | `app/src/engine/explainer.js` | 四段 → 五段，新增 `**一句话结论**`（headline）在最前；`fallbackBody` 同时认五段与老四段 |
| T3 | `app/src/engine/explainpick.js` | `PICK_SYSTEM` 说明对象改为五段；`gateOf` 新增平台校验硬门槛；`rankCandidates` 用 certainty 做次要比较 |
| T4 | （已实现，本次补守卫） | 检查侧四态：`app/public/app.js` `FSTATE_LABEL`、`app/src/http/api.js`、`app/src/engine/detector.js` |
| T5 | `app/test/evidence_check_test.js`、`app/test/explain_certainty_test.js`、`app/test/finding_states_test.js`、`app/test/explainer_parse_test.js` | 用例 + 反向验证 |

## 三、certainty 语义（唯一口径）

```json
{
  "certainty": "confirmed | inferred | unknown",
  "source": "agent | model",
  "evidence": [{"kind": "code", "path": "src/a.js", "line": 42, "quote": "…"}]
}
```

| 值 | 只能由谁产出 | 成立条件 | 平台怎么判 |
|---|---|---|---|
| `confirmed` | **只有 agent**（有工具、真读了文件） | ≥1 条 `kind=code` 且 `path` 文件存在、`line` 在行数内 | 不满足 → `E_CONFIRMED_NO_CODE`，降级为 `inferred` |
| `inferred` | 模型 / agent 都可以 | 从 diff 推断，没打开过文件 | 保持 |
| `unknown` | 模型 / agent 都可以 | 连 diff 也不足以判断 | 保持 |

**模型直连永远不可能 `confirmed`** —— 它没有工具，看不到任何文件。
它这么写只有两种解释：不懂字段含义，或在编证据。两种都由平台降级（`E_MODEL_CONFIRMED`）。

### 判定表（完整，含降级方向）

| 输入 | 平台判定 | 最终 certainty | ok | 违规码 |
|---|---|---|---|---|
| agent + confirmed + `path` 存在 + `line` 合法 | 通过 | `confirmed` | ✓ | — |
| agent + confirmed + 证据只有 `kind=diff` | 无代码证据 | `inferred` | ✗ | `E_CONFIRMED_NO_CODE` |
| agent + confirmed + `evidence: []` | 无代码证据 | `inferred` | ✗ | `E_CONFIRMED_NO_CODE` |
| agent + confirmed + `path` 不存在 | 引用造假 | `inferred` | ✗ | `E_PATH_MISSING`（+`E_CONFIRMED_NO_CODE`） |
| agent + confirmed + `line` 超出文件行数 | 无法定位 | `inferred` | ✗ | `E_LINE_RANGE` |
| agent + confirmed + 证据 quote 含 `go test` | **伪证据** | `unknown` | ✗ | `E_FAKE_EVIDENCE` |
| agent + confirmed + 正文「测试全部通过」 | 越界结论 | `inferred` | ✗ | `E_CAPABILITY_CLAIM` |
| agent + confirmed + 正文「需编译验证」 | 合规条件句 | `confirmed` | ✓ | `W_CAPABILITY_HEDGED` |
| model + confirmed（哪怕证据合规） | 越权 | `inferred` | ✗ | `E_MODEL_CONFIRMED` |
| model + inferred | 正常 | `inferred` | ✓ | — |
| 任一方 + unknown | 正常 | `unknown` | ✓ | — |
| 老产物（无证据块） | 兼容 | `inferred` | ✓ | `W_NO_EVIDENCE_BLOCK` |
| 自述 `source:agent`，平台记录 `model` | 来源造假 | `inferred` | ✗ | `E_SOURCE_LIE` |
| 证据 `revision` ≠ 目标版本 | 旧版本证据 | 按声明值 | ✗ | `E_REVISION_MISMATCH` |

**只降不升**：`inferred` / `unknown` 永远不会因为「证据条数多」被抬高为 `confirmed`
（代码里只有一个 `weaker()` 入口，是结构性约束，不靠调用方自觉）。

## 四、平台确定性校验的规则清单

实现：`app/src/engine/evidenceCheck.js`（`RULES` 表对 `RULE_BY_CODE` 可查，用例按表逐条核对）。

| 规则 | 码 | 强度 | 判据 |
|---|---|---|---|
| 1 证据文件必须存在 | `E_PATH_MISSING` | 退回 | `fs.existsSync(root/path)` 且可读 |
| 1b 路径不许越出仓库根 | `E_PATH_ESCAPE` | 退回 | `path.relative(root, abs)` 以 `..` 开头 |
| 2 行号必须在文件内 | `E_LINE_RANGE` | 退回 | `1 ≤ line ≤ 实际行数`；`startLine ≤ endLine` |
| 2b 代码证据必须带行号 | `E_LINE_MISSING` | 提示 | 没有行号 → 不计入「可定位证据」 |
| 3 confirmed 必须有代码证据 | `E_CONFIRMED_NO_CODE` | 退回 | `confirmed` 且「带 path:line 的 code 证据」为 0 |
| 4 伪证据（命令执行痕迹） | `E_FAKE_EVIDENCE` | 退回 | 见下“命令痕迹正则” |
| 5 模型不许 confirmed | `E_MODEL_CONFIRMED` | 退回 | `source=model` 且 `certainty=confirmed` |
| 6 越界结论 | `E_CAPABILITY_CLAIM` | 退回 | 见下“结论性措辞正则”，且同句无 hedge |
| 7 来源不许自填 | `E_SOURCE_LIE` | 退回 | 自述 `source` ≠ 平台记录 |
| 8 版本一致 | `E_REVISION_MISMATCH` | 退回 | `evidence.revision ≠ 目标 revision` |
| 9 格式合规 | `E_EVIDENCE_FORMAT` | 退回 | 条目不是对象 / `kind` 不在白名单 / 缺 `path` |
| 10 certainty 合法 | `E_CERTAINTY_MISSING` | 提示 | 缺失或不在三值内（大小写归一，`CONFIRMED` 仍受规则 5 约束） |
| 11 无证据块 | `W_NO_EVIDENCE_BLOCK` | 提示 | 老产物兼容，按 `inferred` |
| 12 quote 对不上 | `W_QUOTE_NOT_FOUND` | 提示 | 归一空白后在文件里找不到（缩进差异会误杀，所以不判死） |
| 13 条件句 | `W_CAPABILITY_HEDGED` | 提示 | 涉及编译/运行但写成「需编译验证」这类条件句（契约 §1.2 铁律 3 的推荐写法） |

### 命令痕迹正则（规则 4 的核心）

```
\bgo\s+(test|build|vet|run|generate|install)\b
\bnpm\s+(run\s+)?(test|build|install|ci|start)\b
\byarn( run)?\s+(test|build|install)\b      \bpnpm\s+(run\s+)?(test|build|install)\b
\bnpx\s+[\w@./-]+                          \bcargo\s+(test|build|check|run)\b
\b(pytest|py\.test|tox|nox)\b              \bmake\s+(-\w|[\w.-]+\s*$)
\b(make|cmake|gradle|mvn|maven|ant|bazel|buck)\b
\b(mocha|jest|vitest|karma|jasmine|ava|rspec|phpunit)\b
\b(tsc|javac|gcc|g\+\+|clang|dotnet\s+(build|test|run)|msbuild)\b
\b(bundle\s+exec|node\s+--test|swift\s+build|flutter\s+(test|build))\b
\b(exitCode|exit_code|exit\s+code|returncode|return_code)\s*[:=]
(^|[\s"`])[$#>]\s+(npm|yarn|pnpm|go|make|cargo|python|pytest|node|git|java|mvn)\b
```

命中 → **判伪证据**，`certainty` 强制 `unknown`（编过一次，后面的话不能信），并写一行结构化日志
`[argus][evidence-fake] E_FAKE_EVIDENCE {...}`（部署方可直接接告警）。

只匹配工具名，不匹配裸 `test` / `make` 单词 —— 英文散文里遍地都是，误杀比漏杀更伤可用性。

### 结论性措辞正则（规则 6）

```
编译(通过|成功|失败|不通过|不过)
(能|可以|不能|无法|不会|不影响)[^。；;\n]{0,14}(编译|构建)
(测试|单测|用例|UT|CI|流水线)(全部)?(通过|失败|挂了|失败率|绿灯|红了)
运行时(正常|异常|报错|不会|会|崩溃)
(跑|执行)(了|过)(测试|单测|用例)
```

同句若含 hedge（`需|需要|待|尚未|未` + `编译|运行|执行|验证`、`按源码看|源码维度`、`无法验证`、`若要` …）
→ 判为「合规的条件句」，只提示（`W_CAPABILITY_HEDGED`）。
这条例外的依据是契约 §1.2 铁律 3：涉及编译/运行的表达**必须**写成条件句，
正确写法「按源码看缺少 import，会导致编译失败，**需编译验证**」不能被判死。

## 五、与择优的关系（规范 §2.4）

```
第一步 过滤（任一不过即淘汰）
  ① 格式合规（平台校验）      ← evidenceCheck.check().ok
  ② 没有 blocking 级证据不足  ← explainpick.gateOf（v2.25）
  ③ certainty 与证据状态一致  ← evidenceCheck 降级后回写
  ④ 不含违反能力边界的结论    ← E_CAPABILITY_CLAIM / E_FAKE_EVIDENCE
第二步 比较（仅通过的候选之间）
  证据覆盖率 > certainty 更强 > 被推翻少 > 生成器顺序
第三步 定夺
  唯一通过 → 采用；全部不合格 → 如实标 gatePassed=false，不选次优凑数
```

`gateOf` 新增的 `evGate` 是**可选**字段：老装配/单测没有它时行为与 v2.25 逐字相同。
平台校验在**择优时**与**落盘前**共用同一份判定（`checkCand`），
避免「择优时认为合规、落盘时又被降级」的自相矛盾。

## 六、验收点

| # | 用户期望（不看代码能判断对错） | 验收方式 | 用例 |
|---|---|---|---|
| EV1 | 说明里出现的证据，指向的文件必须真的存在 | 不存在的 path → `ok=false` + `E_PATH_MISSING` | `evidence_check_test.js` R1 |
| EV1b | 证据不许指到仓库外面去 | `../../etc/passwd` → `E_PATH_ESCAPE` | R1 |
| EV2 | 证据行号必须在文件里 | `line=9999`（文件 10 行）→ `E_LINE_RANGE` 且原因写明真实行数 | R2 |
| EV2b | 代码证据没行号就不算可定位证据 | `E_LINE_MISSING` + `stats.code=0` + confirmed 降级 | R2 |
| EV3 | 说「已确认」就必须给得出文件行号 | confirmed + 只有 `kind=diff` → `E_CONFIRMED_NO_CODE` + `inferred` | R3 |
| EV4 | 声称跑过命令的一律当编的 | quote/正文含 `go test` → `E_FAKE_EVIDENCE` + `unknown` + 记日志 | R4 |
| EV4b | 命令类证据（`kind=command` / 带 `cmd`/`exitCode`）不许进产物 | 被剔除且 `stats.fake≥1` | R4 |
| EV5 | 模型不许说自己「已确认」 | `source=model` + `confirmed` → `E_MODEL_CONFIRMED` + `inferred` | R5 / `explain_certainty_test.js` C2 |
| EV6 | 「编译通过/测试通过」这类话不能出现（除非写成条件句） | 非条件句 → `E_CAPABILITY_CLAIM`；条件句 → 仅 `W_CAPABILITY_HEDGED` | R4 |
| EV7 | 老说明不能因为升级集体变红 | 无证据块 → `ok=true` + `inferred` + `W_NO_EVIDENCE_BLOCK` | R-兼容 / `explain_certainty_test.js` C5 |
| EV8 | 证据块不许渲染进说明正文 | `parseHunkSections` 结果里没有 `certainty` 字样 | `explainer_parse_test.js` |
| EV9 | 五段齐全且顺序是「结论 → 逻辑 → 原因 → 影响 → 风险」 | 顺序断言 | `explainer_parse_test.js` |
| EV10 | 老四段产物照旧能解析（向后兼容） | 老格式解析结果与 v2.26 一致，`hasEvidenceBlock=false` | `explainer_parse_test.js` |
| EV11 | 坏 JSON 不能吞掉整节说明 | 截断的证据块 → 正文保留、`hasEvidenceBlock=false`、不抛异常 | `explainer_parse_test.js` |
| EV12 | 兜底路径（单处无标题）也不能丢证据 | `fallbackSection` 带 `certainty/evidence` | `explain_certainty_test.js` F3 |
| EV13 | certainty 只降不升 | inferred/unknown 永不因证据多被抬高 | `explain_certainty_test.js` C4 |
| EV14 | 检查侧复用旧结论必须标「复用」，不许说成「本轮没问题」 | 四态文案与写入条件 | `finding_states_test.js` |

## 七、形态矩阵

| 形态 | 场景 | 必须成立 |
|---|---|---|
| agent 真读过 | agent + confirmed + 真实 `path:line` | 保持 `confirmed`，`ok=true` |
| agent 只给 diff | agent + confirmed + `kind=diff` | 降 `inferred`，`ok=false`，说明里未见违规就只在 meta 记录 |
| 模型越权 | model + confirmed | 降 `inferred`，`E_MODEL_CONFIRMED` |
| 伪证据 | 任一来源 + 命令痕迹 | `unknown`，`E_FAKE_EVIDENCE`，结构化日志各一行 |
| 越界结论 | 正文「测试全部通过」 | `inferred`，`E_CAPABILITY_CLAIM` |
| 合规条件句 | 正文「需编译验证」 | 保持原 certainty，仅 `W_CAPABILITY_HEDGED` |
| 路径造假 | 不存在的 path / 越出根 | `ok=false`，不进有效证据 |
| 版本过期 | `revision` 与目标不符 | `ok=false`，`E_REVISION_MISMATCH` |
| 老产物 | 无证据块 | `ok=true`，`inferred`，`W_NO_EVIDENCE_BLOCK` |
| 空态 | `null` / `{}` / 空正文 | 不抛异常，`certainty=inferred`，返回结构完整 |
| 坏 JSON | 证据块被截断 | 正文保留，`hasEvidenceBlock=false`，不抛异常 |
| 单候选 | 只有一个生成器 | 同样过平台校验（不因只有一个就免检） |
| 全部不合格 | 两份候选都不过平台校验 | `gatePassed=false`，进度里明确告警，不冒充合格 |

## 八、明确不做

- **不做编译/测试验证**：平台不编译不执行（契约 §1.1）。这一层的目标**不是**判断代码能不能编译，
  而是拦下「声称编译/测试通过」的伪证据 —— 两者方向相反，别搞混。
- **不判语义真假**：`evidenceCheck` 只判格式/路径/行号/能力越界。事实真假仍由 agent 复核
  （检查侧 `agent.ask({mode:'verify'})`），不由平台判。
- **不从证据条数抬 certainty**：条数多不等于确定性高（契约 §3.4 同一个教训）。
- **不因「解析兼容麻烦」就不加证据块**：老产物只走 `W_NO_EVIDENCE_BLOCK` 提示，不阻塞；
  新产物没有证据块则只能停在 `inferred`，永远不会被当成「已确认」。
- **不自动改写正文**：降级只体现在 `certainty` / `evidenceCheck` 上，正文一个字都不动
  （自动改写会掩盖问题，且与「只改意见对应的字段」的重试边界冲突）。

## 九、已知边界

1. **前端尚未渲染 certainty**：`buildMarkdown` / 说明卡还没把 `certainty` 与违规码显示出来，
   目前只能从产物 JSON（`store.hunks[hunkId].certainty` / `.evidenceCheck`）与进度日志看到。
   下一步需要在前端补一个角标（「已确认 / 推断 / 无法确定」+ 违规提示）。
2. **quote 校验是提示级**：归一空白后比对，缩进/换行差异会失配，所以不判死。
3. **命令痕迹可能误伤**：正文引用了 `package.json` 里的 `"test": "npm test"` 也会命中，
   结果是 certainty 降级 + 告警（不删正文）。宁可降级也不放过伪证据，这是有意的取舍。
