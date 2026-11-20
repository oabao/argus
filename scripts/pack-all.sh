#!/usr/bin/env bash
# scripts/pack-all.sh —— 一次把 Linux 与 Windows 两个包都打出来，并做「包内代码 == 工作区代码」校验
#
# 存在的理由：漏打包已经发生过两次（v2.13/2.14 只升版本没打包；v2.14.3 只出了 Linux 包，
# Windows 那份还停在 11-03 的手工目录）。所以把「出包」收敛成一条命令，
# 并且在最后用 sha256 逐字节比对 app/public/app.js —— 打错代码是唯一无法用「打包成功」发现的错误。
#
# 用法：bash scripts/pack-all.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(cat "$ROOT/VERSION" 2>/dev/null || echo dev)"
DIST="$ROOT/dist"
TGZ="$DIST/argus-v${VERSION}-linux.tar.gz"
ZIP="$DIST/argus-v${VERSION}-windows.zip"

cd "$ROOT"

# ---- 发版闸门（v2.15.19）：没有「对应当前 HEAD 且通过」的测试报告，不许打包 ----
# 校验：工作区干净 / VERSION 已提交 / tests/reports/latest 的 head==当前 HEAD 且 verdict=pass /
#      同一版本号没有对应多个 HEAD（禁止同名重打）。
if [ "${SKIP_RELEASE_GATE:-0}" != "1" ]; then
  echo "== 发版闸门 =="
  if ! "${NODE_BIN:-node}" tests/guards/g4-release-gate.js; then
    echo
    echo "闸门未通过：先跑 'node tests/run-all.js' 出报告，再重试打包。"
    echo "（确实要跳过，用 SKIP_RELEASE_GATE=1，但不建议：跳过意味着这份包没有验收证据）"
    exit 1
  fi
  echo
fi

# 把这次发版的验收报告随包附上（用户/审计可以看到这份包是什么状态下打出来的）
if [ -f "$ROOT/tests/reports/latest.md" ]; then
  cp "$ROOT/tests/reports/latest.md" "$DIST/argus-v${VERSION}-测试报告.md"
  echo "已附测试报告：dist/argus-v${VERSION}-测试报告.md"
fi

bash scripts/pack-linux.sh
bash scripts/pack-windows.sh

echo
echo "== 校验：包内 app.js 必须与工作区逐字节一致 =="
SRC_SHA="$(shasum -a256 app/public/app.js | awk '{print $1}')"
LINUX_SHA="$(tar xzOf "$TGZ" "argus-v${VERSION}-linux/app/public/app.js" | shasum -a256 | awk '{print $1}')"
WIN_SHA="$(unzip -p "$ZIP" "argus-v${VERSION}-windows/app/public/app.js" | shasum -a256 | awk '{print $1}')"
printf '  工作区   %s\n  linux 包 %s\n  windows 包 %s\n' "$SRC_SHA" "$LINUX_SHA" "$WIN_SHA"
if [ "$SRC_SHA" != "$LINUX_SHA" ] || [ "$SRC_SHA" != "$WIN_SHA" ]; then
  echo "[中止] 包内 app.js 与工作区不一致 —— 打包的时候代码不是同一份，别交付"
  exit 1
fi
echo "  ✓ 三方一致"

# 版本号也要一致：包里的 VERSION 与仓库根一致，且 index.html 引用的 ?v= 是当前版本
for f in "tar:$TGZ:argus-v${VERSION}-linux/VERSION" "zip:$ZIP:argus-v${VERSION}-windows/VERSION"; do
  kind="${f%%:*}"; rest="${f#*:}"; path="${rest%%:*}"; inner="${rest#*:}"
  if [ "$kind" = "tar" ]; then got="$(tar xzOf "$path" "$inner" | tr -d '\n')"; else got="$(unzip -p "$path" "$inner" | tr -d '\n')"; fi
  [ "$got" = "$VERSION" ] || { echo "[中止] $kind 包内 VERSION=$got，仓库是 $VERSION"; exit 1; }
done
grep -q "app.js?v=${VERSION}" app/public/index.html || { echo "[中止] index.html 的 ?v= 不是 ${VERSION}"; exit 1; }
echo "  ✓ 版本号一致（VERSION + index.html ?v=）"

echo
echo "== 产物 =="
ls -lh "$TGZ" "$ZIP" | awk '{print "  " $5, $9}'
