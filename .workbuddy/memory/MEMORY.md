# 智鉴 Argus 项目长期约定（节选，与用户级 MEMORY.md 互补）

## 本地 codex CLI 调用（2026-12-05 踩坑，必须按此写）

**codex 是通的** —— 之前误判为"用不了"是错的，根因是环境变量里的代理端口坏了。

```bash
# 环境里的 HTTPS_PROXY=http://127.0.0.1:59167 是坏的（502）
# 必须显式换成 7890：
HTTPS_PROXY=http://127.0.0.1:7890 HTTP_PROXY=http://127.0.0.1:7890 \
  timeout 900 codex exec --skip-git-repo-check \
  -C /Users/zmb/WorkBuddy/2026-11-02-11-49-57/diff-review-v2 \
  --dangerously-bypass-approvals-and-sandbox "<问题>"
```

- **必须加 `--dangerously-bypass-approvals-and-sandbox`**：codex 默认用 macOS `sandbox-exec`
  再套一层沙箱，而调用方已在沙箱内 → 报 `sandbox_apply: Operation not permitted`，
  表现为「codex 能聊天但读不了任何文件」。这是 2026-12-05 第二次踩到的坑。

- 验证：`curl -s -o /dev/null -w "%{http_code}" -x http://127.0.0.1:7890 https://chatgpt.com/backend-api/` → 期望 `404`
- 直连不通（去掉 proxy 会超时），必须走代理
- 无视这些噪音：`failed to refresh available models` / `disable_response_storage is ignored` / `websocket ... 502`
- 咨询类任务：要求 codex「只读不改 + 结论带 文件:行号 证据」

## 发版纪律（沿用）
- 四步：run-all 出报告 → g4 闸门 → pack-all.sh → 提交；打过包的版本号不许重打
- VERSION 与 `app/public/index.html` 的**三处** `?v=`（styles.css / preview.js / app.js）必须同步 —— 漏改 styles 会导致浏览器用旧缓存，布局修复看不见（2026-12-05 踩过）
- 跑全量前停掉手起的 8799/8790 服务
- 反向验证：先提交，改坏后用 `cp` 恢复，**不要用 `git checkout --`**
- 反向验证不要接 `| head`（SIGPIPE 会让进程被杀，看起来"没变红"）
