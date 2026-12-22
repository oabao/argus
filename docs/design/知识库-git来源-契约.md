# 知识库 Git 来源 —— 实现契约（v2.15.0）

> 前后端唯一对齐依据。改实现前先改这里。

## 1. 不变量

1. **分支必须与本次评审的 target 分支一致**：每次生成前，git 来源一律先 synced 到「本次要用的分支」，不允许拿别的分支的文档。
2. **branch 缺失时必须由用户决定**，服务端绝不猜：要么用户选一个分支，要么用户选择「本次不使用 git 知识库」（只用手工上传的文档）。
3. **同步失败不阻断生成**：拉取失败 → 用该分支上次成功同步的快照 + 在进度里明确告警；该分支没有任何快照 → 该源本次不贡献文档 + 告警。
4. **凭证只用运行机器的 SSH / git 凭证**（不存 token、不在 URL 里传 token）。错误信息必须原样告诉用户「要配 deploy key」，且不得回显任何凭证。
5. 文档按 `(sourceId, branch)` 存快照，**整分支替换**：同一分支重复同步不会产生重复文档。
6. 一个来源必须指定 `subdir`（仓库根下的相对目录），只取该目录内的文档。
7. 不限制 host / 内网地址（与个人模式一致）。仅拒绝 `ext::` 协议与 `-` 开头的参数（前者等于任意命令执行，后者是 git 选项注入）。
8. **kb json 的写操作必须按仓库串行**（`withRepoLock`）：队列 concurrency=2，同一仓库的不同分支会同时同步，
   「loadKb → git fetch(await) → saveKb」这种读-改-写不串行就会丢更新（后保存的覆盖先保存的分支快照）。
   已被 `test/concurrency_test.js` 场景二钉住。

## 2. 数据模型（`data/kb/<repoHash>.json`）

```jsonc
{
  "docs": [
    { "id": "...", "name": "...", "content": "...", "addedAt": "ISO",
      // git 来源的文档才有以下三个字段；手工上传的保持原样（无 sourceId）
      "sourceId": "a1b2c3", "branch": "feature/x", "relPath": "arch/db.md" }
  ],
  "sources": [
    { "id": "a1b2c3",
      "url": "git@gitlab.corp:arch/kb.git",
      "subdir": "docs",
      "addedAt": "ISO",
      "activeBranch": "feature/x",        // 最近一次成功同步的分支（仅展示用）
      "branches": {                        // 按分支的快照元信息（文档体在 docs 里）
        "feature/x": { "commit": "abc1234", "files": 12, "chars": 34000, "syncedAt": "ISO", "truncated": false }
      }
    }
  ]
}
```

- git 文档的 `id` 规则：`src:<sourceId>:<sha1(branch + ':' + relPath) 前 10 位>`（分支名可能含 `/`，不能直接拼进 id）。
- git 文档的 `name`（也是注入提示词时给模型看的名字）：`<仓库名>/<relPath>`，例如 `kb/arch/db.md`。
- 每个来源最多保留 5 个分支的快照，超了按 `syncedAt` 淘汰最旧（被淘汰分支的文档一并删除）。

## 3. 取材规则

- 后缀白名单：`.md .mdx .markdown .txt .rst .adoc .asciidoc`
- 单篇 ≤ 512KB、单分支合计 ≤ 2MB、单分支最多 200 篇
- 超限：按「路径深度浅 → 字典序」优先保留，超出部分丢弃并置 `truncated: true`（UI 必须显示「已截断」）
- 跳过：`.git`、`node_modules`、任何符号链接（防指向仓库外）、二进制（按后缀白名单已排除）

## 4. 接口

所有接口都要 `repo`（当前被评审的代码仓库路径，用于按仓库隔离）。

### `GET /api/kb/list?repo=` （viewer）
```jsonc
{ "docs": [{ "id","name","chars","addedAt","sourceId","branch" }],
  "sources": [{ "id","url","subdir","addedAt","activeBranch",
                "branches": { "<branch>": { "commit","files","chars","syncedAt","truncated" } } }] }
```

### `POST /api/kb/source/add` （reviewer）
```jsonc
// 请求
{ "repo": "/path/to/code", "url": "git@host:org/kb.git", "subdir": "docs" }
// 200
{ "ok": true, "source": { ...同 list 里的 source 元素... },
  "stats": { "branch": "main", "commit": "abc1234", "files": 12, "chars": 34000, "truncated": false, "skipped": 3 } }
// 400 常见错误（给用户看的中文原句）
//  - "git 地址不合法（支持 https / http / ssh / git@ / file:// 与本地路径）"
//  - "仓库里没有这个目录：docs（可选目录：src, test, README.md）"
//  - "克隆失败（可能是没有权限）：<git 的最后一行输出>。私有仓库请给运行服务的机器配 deploy key 或 SSH key。"
```
- 服务端行为：`git clone --depth 1 --single-branch`（不指定分支 → 远端默认分支）→ 校验 `subdir` 存在 → 扫描 → 落 docs（branch = 默认分支）。超时 90s。

### `POST /api/kb/source/sync` （reviewer）
```jsonc
{ "repo": "/path/to/code", "id": "a1b2c3", "branch": "feature/x" }
// 200 { "ok": true, "stats": { "branch","commit","files","chars","truncated","skipped" } }
// 400 "这个分支在知识库仓库里不存在：feature/x"
```
- 服务端行为：`git fetch --depth 1 origin <branch>` → `git checkout -f FETCH_HEAD`（detached）→ 重扫 → **替换该 (sourceId, branch) 的文档**。

### `POST /api/kb/source/delete` （reviewer）
```jsonc
{ "repo": "/path/to/code", "id": "a1b2c3" }   // 200 { ok: true }
```
- 删除克隆目录 + 该来源的全部文档。

## 5. 生成流程的握手（**最关键**）

三个生成入口都要接入：`POST /api/generate`、`POST /api/findings/generate`、`POST /api/journey/generate`。

### 5.1 预检（HTTP 层，快）
对每个 git 来源用 `git ls-remote --heads <url> <target>` 判断「知识库仓库里有没有这个分支」。**没有任何 git 来源时不做任何额外操作**（零开销）。

- 全部都有 → 正常入队，请求体里附 `kbBranchPlan = { <sourceId>: "<target>" }`（服务端自己算，前端不用管）
- 有缺失且请求里**没有** `kbBranchPlan` → 直接返回（不入队）：
```jsonc
{ "needKbBranch": [
    { "id": "a1b2c3", "url": "git@host:org/kb.git", "subdir": "docs",
      "wanted": "feature/x", "branches": ["main","release/1.0","dev"] }
] }
```
- 有缺失且请求里**带了** `kbBranchPlan` → 按 plan 入队：
  - `plan[id] = "release/1.0"` → 该源本次切到 `release/1.0`
  - `plan[id] = null` → **本次完全跳过该源**（只用手工上传的文档）
  - `plan[id]` 缺省（前端没给这个 id）→ 视为 null（偏安全：不确定就别用）

### 5.2 任务内执行（慢，带进度）
任务开始、真正生成之前，逐源同步并 `ctx.report`：
```
✓ 知识库 kb（docs @ feature/x）：12 个文件 / 34KB
⚠ 知识库 kb（docs @ feature/x）拉取失败：<原因>；已用上次同步的快照（commit abc1234，2026-11-19 10:20）
⚠ 知识库 kb 本次按你的选择不使用（只用手工上传的文档）
```
同步后的 `(sourceId → 实际分支)` 映射写入 `payload.kbBranchMap`，后续检索只用这些分支的文档。

### 5.3 检索侧过滤
`kb.buildBlock(repo, query, maxChunks, { branchMap })`：
- `branchMap[sourceId]` 存在 → 只取 `d.branch === branchMap[sourceId]` 的该源文档
- `branchMap[sourceId] === null` 或不存在但该源有 git 文档 → 该源的 git 文档**全部不取**
- 无 `sourceId` 的手工文档永远参与
- agent 模式同理（`materializeAgentCtx` 只落这些文档，且 git 文档保留目录结构 `kb/<仓库名>/<relPath>`）

## 6. 前端

### 6.1 知识库弹窗新增「Git 来源」区（`#kbGitSec`）
- 输入：`#kbGitUrl`（placeholder `git@host:org/kb.git 或 https://…`）、`#kbGitSubdir`（placeholder `docs`，必填）、`#btnKbGitAdd`
- 列表 `#kbGitList`：每行一个来源
  `[仓库名] <subdir> · 分支 <activeBranch> @<commit7> · 12 文件/34KB · 同步于 <相对时间>  [同步][删除]`
  - 若任一分支 `truncated: true` → 行内加「已截断」徽章（title 说明上限）
- 空态：`还没有 git 来源。填一个仓库地址 + 目录，点「添加」——私有仓库需要运行服务的机器已配好 SSH key。`
- `#kbMsg` 复用现有消息区显示错误原句（**不要**改写服务端文案，它已经写清了原因）

### 6.2 分支缺失弹窗（`#kbBrMask`）
生成时收到 `needKbBranch` → 弹出，逐条列出：
```
知识库 kb 里没有 feature/x 分支
本次评审用的是 feature/x。请选择本次用哪个分支的知识库，或本次不使用它。
[下拉：远端可用分支（默认第一项）]  （每条来源一组）
[本次不使用 git 知识库]  [使用所选分支并继续]
```
- 「本次不使用 git 知识库」→ 所有缺失项 `plan[id] = null`，重新发起同一次生成
- 「使用所选分支并继续」→ `plan[id] = 选中的分支`，重新发起
- 关闭/Esc → 取消本次生成（不入队），toast「已取消生成」

### 6.3 生成确认窗
若当前仓库有 git 来源，在确认窗里加一行提示：
`本次会先把 git 知识库同步到 <target 分支>；若该分支不存在会让你选。`

## 7. 文件归属

| 文件 | 内容 |
| --- | --- |
| `app/src/engine/kbsource.js`（新） | URL 校验、clone/fetch/checkout、扫描、add/sync/delete、分支预检、docsFor |
| `app/src/engine/kb.js` | `retrieve/buildBlock` 支持 `{ branchMap }` + 文档级预筛 |
| `app/src/engine/agentctx.js` | git 文档保留目录结构 |
| `app/src/http/api.js` | 4 个 kb 路由 + 3 个生成入口的预检与 `kbBranchPlan` 透传 |
| `app/src/core/auth.js` | 权限矩阵 |
| `app/public/index.html` | KB 弹窗 Git 区 + 分支弹窗 |
| `app/public/app.js` | 来源增删同步、`needKbBranch` 握手、重新发起生成 |
| `app/test/kbsource_test.js`（新） | 单测 + 路由断言（用本地 file:// 裸仓库造知识库） |

## 8. 验收

1. 添加一个 `file://` 本地裸仓库为来源，指定 subdir → 列表显示 commit/文件数/字数；文档按分支落盘。
2. 同一来源重复同步 3 次 → 文档数不变（不重复累积）。
3. 待评审分支不存在 → 生成接口返回 `needKbBranch` 且**未入队**；带 `kbBranchPlan` 重发 → 入队并按所选分支同步。
4. `kbBranchPlan[id] = null` → 本次只有手工文档参与检索（断言注入块里没有该源的内容）。
5. 拉取失败（把 URL 改成不可达）→ 生成照常完成，进度里出现「已用上次同步的快照」告警。
6. 分支切换来回 3 次 → 两个分支的文档各自独立存在，检索只取当前分支。
7. 超限（>200 篇 / >2MB）→ `truncated: true` 且 UI 显示「已截断」。
