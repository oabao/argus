# RSI 基准集：怎么把「参考标准」给出来

这套东西要能判断「改得更好还是更差」，先得有一份**固定的考卷 + 答案**。这个目录就是让你填那份答案的，填完由 `scripts/rsi-dataset-import.js` 转成平台要的 JSON。

配套设计文档：`docs/RSI设计.md` 第 3.3 节（指标口径）、第 8.1 节（基准集组织）。

## 四步走

1. 建 `data/rsi/datasets/_src/repos.csv`，填**哪些仓库当考卷**（dev / holdout）；
2. `node scripts/rsi-dataset-import.js --scan <alias> --emit` —— 从提交历史里自动捞 20~30 个「一次评审规模」的 diff，写成 gold.csv 骨架；
3. `node scripts/rsi-dataset-import.js --list-hunks` —— 照着清单补**标准答案**（复制 `@@` 头，写清问题）；
4. `node scripts/rsi-dataset-import.js --check`，按报错改；干净了去掉 `--check` 写盘。

## 题目从哪来：不要让一个 release diff 当一条

这一步最容易做错。实测：把 starrocks 两个版本间的**整包 diff** 当成一个基准条目，是 **352 文件 / 755 hunk**，而一次典型评审是 1~10 文件 / 1~10 hunk —— 差了 60 倍。评估成本、单条结论的方差都会失控。

所以基准集的题目要从**提交历史**里筛：

```
node scripts/rsi-dataset-import.js --scan starrocks --limit 40 --max-files 10
```

输出每个候选的「文件数 / hunk 数 / +− 行数 / 涉及目录 / 提交说明」，按 hunk 数升序。挑的标准是**跨模块、规模均匀、含少量文档与测试改动**（文档类 diff 也要有，旅程质量的文档形态靠它测）。

确认清单后加 `--emit` 写成 `_src/gold.csv` 骨架（kind 全留空）。**已有金标时 `--emit` 会拒绝执行**——覆盖等于把考卷答案冲掉。

## 挑金标：`--list-hunks` 替你翻 diff

```
node scripts/rsi-dataset-import.js --list-hunks
```

按条目列出每一处改动：文件 → `@@` 头 → 变更行数 → 首条变更行。看到哪处是「本应提出来的问题」，就把那行的 `@@` 头整段复制进 gold.csv 的 `hunkHeader` 列。不用自己去 `git diff | less` 里找。

## 最重要的一件事：你不用抄 hash

金标要锚到具体的 hunk，锚点是一个 8 位 id。这个 id 是**内容派生**的：

```
hunkId = sha256(文件路径 + 规范化 @@ 头 + 变更行) 前 8 位      // app/src/core/anchor.js
```

人既抄不出来，抄了也没法核对。所以分工是：**你写看得见的东西**（文件名 + `@@ -120,7 +120,9 @@`），**机器算 id**。脚本直接调平台那份算法，不存在「两边算不一样」的可能。

`@@` 头从哪看？`git diff main..feature` 的输出里，每个 hunk 第一行就是。你也可以留空——**该文件只有一个 hunk 时脚本会自动匹配**。

## 两个表怎么填

### repos.csv —— 考卷清单

| 列 | 说明 |
|---|---|
| `alias` | 仓库简称，会写进产物路径与报表，定了别改 |
| `path` | 本地绝对路径（M0 阶段从本机取 diff） |
| `split` | `dev`＝调参时可反复看；`holdout`＝提案器看不到，只在结论后跑一次 |
| `note` | 给自己看的备注 |

**一个仓库只能在一个 split 里。** 跨两边等于考前做过真题，脚本会按 alias 拦。建议 `dev:holdout ≈ 7:3`，holdout 至少留 1 个仓库。

### gold.csv —— 标准答案

| 列 | 说明 |
|---|---|
| `alias` | 留空＝沿用上一行 |
| `diffId` | 条目 id，同时是文件名（`d-0001.json`）。**定了别改**，改了等于换考卷 |
| `base` / `target` | 两个分支；留空＝沿用同一 `diffId` 已填的值 |
| `kind` | `gold`＝应有发现（召回率分母）；`key`＝关键改动（关键覆盖度分母）；**留空**＝只登记这个 diff，不标答案 |
| `file` | 相对仓库根的路径，必须和 diff 里完全一致 |
| `hunkHeader` | `@@` 头，可留空（单 hunk 文件） |
| `category` | `bug` / `security` / `perf` / `correctness` / `compat` / `readability` / `test` / `doc` |
| `severity` | `blocker` / `major` / `minor` / `info` —— 加权误报率按它加权（3/2/1/1） |
| `note` | 这处问题到底是什么（`key` 行写「为什么关键」） |
| `source` | 出处，例：`MR!314 评审评论`。将来复核金标只认它 |

### 建议的填法（省力路径）

先别追求完整。**第一遍只跑 `--scan --emit`**——20~30 个典型 diff 半小时就能攒进考卷（这步是纯命令，不用手写）。跑一次 `--check`，确认 diff 都能取到、条数够。然后 `--list-hunks`，逐仓补 `gold` / `key`。

金标从哪挖：翻历史 MR 评论，挑「当时有人指出、事后确认成立」的。这些东西本来就存在，只是没被整理成数据。**不要凭印象编**——`source` 填不出来的，说明它不是真的金标。

## 门槛：差多少会被警告

跑完会打印 `⚠ 门槛提醒`。这些不阻断写盘，但决定了**你能得出什么级别的结论**：

| 条件 | 不满足的后果 |
|---|---|
| `dev` < 20 个 diff | 可用 hunk 很可能 < 30，按 3.3.5 第 5 条**只能写「方向性观察」，禁止出现百分比涨跌** |
| 某仓金标 < 30 条 | 召回率分母太小，一条变化就能带偏 3pt 以上 |
| 某仓关键改动 < 10 处 | 关键覆盖度会来回跳 |
| 某仓 < 10 个 diff | 这个仓库上的结论基本是抽样噪声 |
| 没有 holdout | 没有任何「提升」能通过留存集复现，结论最高到「方向性观察」 |
| 没给 `--owner` | `approvedBy` 写成「未签署」，按 4.3 B 档属于未生效，不能当迭代基线 |

## 金标会腐烂，这是设计缺口

代码一往前走，`@@` 头就变了、变更行也变了 → **hunkId 算出来是另一个值**，金标就锚空。表现是：召回率无缘无故下滑，你以为模型退化了，其实是考卷烂了。

现在的护栏只有一半：

- `manifest.lock.hash` 覆盖了条目内容（含 `diffHash`），**基准集换了会让旧结论自动标 `stale`**——这条挡住了「整份 diff 被换」；
- 但挡不住「仓库继续往前走、金标文件没动、锚点已经指偏」。

所以每次重新导入前后，请按这个顺序自查：

1. 同一批次里如果 `diffHash` 变了（看 git 的 diff 就知道），**先重跑一遍基线**，不要拿新 hash 去比旧结论；
2. 载入阶段应当校验每条 `goldFindings[].hunkId` 能否在当前 diff 里解析到，解析不到的降级为「待复核」，**不许静默当成「未命中」**（这条已在设计文档 8.1 补记，校验器随 M0 一起做）；
3. 每次改金标都要 `POST /api/rsi/frozen/refresh` 并填 `reason`——金标属于 C 档，只能人工改、必须留痕。

## 产物长什么样

写到 `data/rsi/datasets/`：

```
data/rsi/datasets/
  manifest.json                 # counts / split / lock.hash / warnings
  dev/d-0001.json               # 条目：语料 + 金标（hunkId 已算好）
  holdout/d-0031.json
```

条目结构与设计文档 8.1 一致，额外多了两个字段便于排查腐烂：`goldFindings[].hunkHeader`（原始 `@@` 头）和 `keyChanges[].hunkHeader`。

**版本控制**：`dev/`、`holdout/`、`manifest.json` 是派生产物，已在 `.gitignore` 里排除（可由 `_src/*.csv` 随时重建，且含内部仓库绝对路径与评审评论）。**`_src/` 是你的源，建议入库**——金标的唯一真相在那里，任何改动都该留痕（对应 4.3 C 档）。
