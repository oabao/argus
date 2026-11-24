# 平台管理服务（manager）

一个**独立于站点**的小服务：只负责「拉起站点 / 切版本 / 看日志 / 跑开发流程」。
站点代码被改坏、起不来、端口冲突时，它照样能打开——因为它不 require 站点的任何模块，
只通过 HTTP（健康检查）和文件（版本目录、data 目录、日志）与站点打交道。

## 启动

```bash
node manager/manager.js            # 默认 http://127.0.0.1:8795
node manager/manager.js 9000       # 换管理端口
```

首次启动会生成 `manager/config.json`；页面里改参数也会写回它。

## 三个页签

### 1) 启动

| 能力 | 说明 |
|---|---|
| 选版本 | `源码工作区`（仓库里的 `app/`，改完立即生效）或 `manager/versions/<名字>/`（从 dist 包导入的历史版本） |
| 监听 IP / 端口 | 写进子进程环境（`CRV_HOST` / `argv[2]`）；`0.0.0.0` 才对局域网开放 |
| 数据目录 | 站点用同一份数据（账号 / 产物 / 知识库 / 日志）；切版本时会把 `data/site.json` 指针写到目标版本目录，**不会因为换版本丢数据** |
| 启动 / 停止 / 重启 | 重启会等旧进程释放端口（最多 6 秒），不会误报「端口被占」 |
| 崩溃自动重启 | 可选；只在非 0 退出时拉起 |
| 导入发布包 | 把 `dist/argus-v*.tar.gz` 解压到 `manager/versions/<名字>/`，随后就能在版本下拉里选它 |

**接管**：管理服务自己重启后，会读 `manager/app.pid` 接管仍在运行的站点（此前 stdout 会丢，
接管之后的新输出继续记）。这样「管理页崩了/重启」不会变成「站点没人管」。

### 2) 日志

- **站点进程输出**：子进程 stdout/stderr（启动横幅、崩溃堆栈、未捕获异常），1.5 秒增量拉取；
  同时按天落盘到 `manager/logs/app-YYYY-MM-DD.log`。
- **站点后台运行日志**：直接读 `<数据目录>/logs/run-*.jsonl`（v2.15.28 的功能），
  **站点挂了也能看**；支持类型 / 级别 / 关键字筛选。

### 3) 开发

P0 口径：**agent 只出「计划 + 补丁」**，管理服务在隔离工作区里应用并跑测试，人看完 diff 再合并。

```
需求 → 新建隔离工作区（git worktree + dev/<id> 分支）
     → 生成变更计划（agent，只读仓库）
     → 生成补丁（agent 输出 unified diff）
     → 应用补丁并提交（git apply --check → apply → commit，只在隔离分支）
     → 跑测试（默认 tests/run-all.js --fast，可在 config.json 改 testCmd）
     → 查看 diff
     → 提升到主线（git merge --no-ff，要求主线干净）/ 丢弃并清理（删 worktree + 分支）
```

为什么不让 agent 直接写文件：本地 agent 桥接的白名单是只读的（`Read/Grep/Glob` + 只读 bash）。
走「补丁 + git apply」既不需要放开写权限，也让每一步都可检查、可丢弃。

## 与站点发布流程的关系

管理页**不替代**发版纪律：合并到主线后，仍然应该走
`node tests/run-all.js` → `node tests/guards/g4-release-gate.js` → `bash scripts/pack-all.sh`。
管理页的「跑测试」只是开发期的快速反馈（默认 `--fast`）。

## 目录与产物

```
manager/
  manager.js       # 本服务（单文件，零依赖）
  ui.html          # 管理页面（单文件）
  config.json      # 配置（端口 / 版本 / 数据目录 / 桥接地址 / 测试命令）
  app.pid          # 站点进程 pid（用于接管）
  versions/        # 导入的历史版本（每个版本一个 app/）
  logs/            # 站点进程输出，按天
  data-demo/       # 演示用数据目录（可删）
```

以上除 `manager.js` / `ui.html` 外都在 `.gitignore` 里。

## 已知边界

- 只支持 tar.gz 导入（Windows 的 zip 需要手工解压后把目录放进 `manager/versions/`）。
- 管理页本身没有登录：默认只监听 `127.0.0.1`。要对局域网开放，请自己加一层反向代理鉴权
  （它有权启动/停止站点，不能裸奔在公网）。
- 「开发」页签的补丁质量取决于本地 agent 读仓库的能力；改坏了用「丢弃并清理」，主线不受影响。
