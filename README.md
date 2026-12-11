# 智鉴 Argus · AI 代码评审平台

> 零外部依赖的团队级 AI 代码评审平台。接到 GitLab MR 上，自动生成 AI 说明、AI 检查、
> 改动流程图与代码走读旅程，并把结论回写成 MR 评论 / 描述顶部。
> 一条命令即是完整可用的个人版；改配置即可升级为团队模式（登录 + RBAC）与企业形态。

**当前版本**：见 [`VERSION`](VERSION) ｜ **完整使用手册**：[`app/README.md`](app/README.md)

---

## 它解决什么问题

代码评审里最耗时的不是「看出哪里改了」，而是「搞清为什么这么改、会不会影响别处」。
Argus 把这件事拆成机器能做的部分：

| 能力 | 产出 |
|---|---|
| **AI 说明** | 逐处改动讲清「改了什么 + 为什么」，支持多生成器择优 |
| **AI 检查** | 主动找缺陷与风险，每条都要求可复核的证据链 |
| **改动流程图** | 把 diff 转成可读的执行路径图 |
| **代码走读旅程** | 按「先看什么、后看什么」排好顺序的阅读路线 |
| **报告中心** | 一键导出 HTML / Markdown 评审报告 |

平台定位是**评审辅助**，不编译、不执行、不跑测试——只做源码层面的必要条件判断，
产出永远标注为「关注点」而不是「已确认的缺陷」。

---

## 快速开始（个人模式，零依赖）

只需要 Node.js ≥ 18。

```bash
git clone git@github.com:oabao/argus.git
cd argus/app
node server.js          # 默认 http://127.0.0.1:8788
```

打开浏览器，首次访问会要求创建所有者账号（第一个注册的就是 owner）。

**换端口 / 对外提供服务**：

```bash
node server.js 8799                       # 位置参数指定端口
CRV_HOST=0.0.0.0 node server.js 8799      # 允许局域网访问
CRV_CONFIG=/path/to/config.yaml node server.js 8799   # 指定配置文件
```

模型配置在页面「设置」里填（GLM / DeepSeek / 任意 OpenAI 兼容端点），不需要改代码。

---

## 目录结构

```
argus/
├── app/                     应用本体（部署时只需要这个目录）
│   ├── server.js            HTTP 服务入口
│   ├── config.yaml          配置模板（含 GitLab、模型、评审组合）
│   ├── src/                 后端源码
│   │   ├── core/            鉴权、工作区、仓库索引等基础设施
│   │   ├── engine/          说明 / 检查 / 旅程 / 背景提炼等引擎
│   │   ├── gitlab/          GitLab 客户端、多实例网关、MR 回写
│   │   ├── storage/         产物与实例存储
│   │   ├── trigger/         生成任务的触发与编排
│   │   ├── http/            API 路由层
│   │   ├── report/          报告生成
│   │   ├── queue/           任务队列
│   │   └── mcp/             MCP 协议服务（外部工具触发）
│   ├── public/              前端静态资源（原生 JS，无构建步骤）
│   │   ├── app.js           主界面（单文件 IIFE）
│   │   ├── index.html
│   │   └── docs/            内置帮助文档（顶栏「文档」按钮打开）
│   └── test/                应用层测试
│
├── tests/                   回归测试体系
│   ├── checks/              功能用例（按模块 c1…c65 编号）
│   ├── acceptance/          验收点清单（先写验收，再写实现）
│   ├── ui/                  真实浏览器 UI 用例
│   ├── guards/              静态守卫（发版闸门、静默失败检查等）
│   ├── matrix/              权限 / 形态矩阵
│   ├── lib/                 测试骨架（隔离实例、断言运行器）
│   ├── coverage.json        覆盖清单（P0 缺口会让回归判不通过）
│   └── run-all.js           全量回归入口
│
├── docs/                    设计与历史材料
│   ├── design/              设计文档、规范、任务分解
│   ├── diagrams/            架构图 / 时序图（mermaid、svg）
│   ├── assets/              截图、示例报告、基准数据
│   └── archive/             已归档的审计与历史待办
│
├── scripts/                 打包与工具脚本
├── manager/                 多实例运维管理端
├── local-agent/             本地 agent 桥接（供 claude / codex 等 CLI 接入）
└── VERSION                  版本号（打包、报告、前端缓存串都以它为准）
```

---

## 开发与测试

```bash
# 全量回归（约 20 分钟，181 组用例 + 覆盖清单校验）
node tests/run-all.js

# 跑单条用例
node tests/checks/c65-http-error-guard.js
node tests/ui/u19-base-default.js

# 内置文档完整性检查
node app/test/docs_check.js

# 覆盖清单重生成
node tests/coverage-report.js
```

**测试约定**（详见 [`tests/README.md`](tests/README.md) 与 `docs/design/AI协作契约.md`）：

- 断言写**用户期望**，不写实现产物
- 新增功能必须补齐**验收四处**：验收清单 → 用例 → `tests/coverage.json` → 内置文档 + 关键词
- 每个修复都要**反向验证**：把实现改回旧行为，对应用例必须变红

---

## 发版流程

发版有四步硬性顺序，缺一步闸门会拦住：

```bash
node tests/run-all.js                      # 1. 全量回归，必须 verdict=pass
node tests/guards/g4-release-gate.js       # 2. 发版闸门，必须全绿
bash scripts/pack-all.sh                   # 3. 打 linux / windows 两个包
git add -A && git commit -m "chore(release): vX.Y.Z"   # 4. 提交
```

- 报告中 `dirty=true` 不算数，工作区必须干净
- 同一个版本号**不能重复打包**（闸门会逐字节比对包内 `app/` 与工作区）
- `VERSION` 与 `app/public/index.html` 里所有 `?v=` 必须同步

---

## 部署形态

| 形态 | 说明 |
|---|---|
| **个人** | 零外部组件，一个进程 + 本地目录 |
| **团队** | 开启登录与 RBAC（`auth.enabled: true`），用户表落 `data/users.json` |
| **企业** | 可选接入 S3/MinIO、SQLite/PostgreSQL、Redis（详见 `app/README.md`） |
| **双副本 AA** | 两个应用共享 PostgreSQL、S3 与 Redis，容器配置和本机验收见[双副本部署](docs/deploy-active-active.md) |
| **GitLab 集成** | 支持多实例接入，每个实例独立的地址 / 令牌 / 评审组合 |

发布包内附 `start.sh` / `start.bat`，启动前会自检 Node 版本、git、端口占用与目录可写性。

---

## 许可

见 [`LICENSE`](LICENSE)。
