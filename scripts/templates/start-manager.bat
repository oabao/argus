@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

REM ============================================================
REM  start-manager.bat —— 智鉴 Argus 平台管理服务（Windows）
REM
REM  用法：双击 start-manager.bat；或命令行 start-manager.bat 9000 换管理端口
REM  它管的是站点进程：启动 / 停止 / 重启 / 切版本 / 看日志 / TDD 开发。
REM  站点起不来或端口被占时，用它照样能进（不依赖站点任何模块）。
REM
REM  访问控制（v2.15.34 起）：只允许站点里的**所有者账号**登录；
REM  默认只监听 127.0.0.1，要对局域网开放需在 manager\config.json 里加 "allowRemote": true
REM  并自己加反向代理鉴权（它能启停站点、能合并代码）。
REM ============================================================

set "PORT=%~1"
if "%PORT%"=="" set "PORT=8795"

set "VER=unknown"
if exist "%~dp0VERSION" set /p VER=<"%~dp0VERSION"

echo ==============================================
echo  智鉴 Argus · 平台管理服务  v!VER!
echo ==============================================

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node。本平台零运行时依赖，但需要 Node.js 18 以上。
  echo        安装：winget install OpenJS.NodeJS.LTS   或到 https://nodejs.org/zh-cn/download 下 .msi
  echo        装完请重开一个命令行窗口，执行 node -v 确认。
  pause
  exit /b 2
)

if not exist "%~dp0manager\manager.js" (
  echo [错误] 缺少 manager\manager.js —— 发布包不完整，请重新解压。
  pause
  exit /b 5
)

echo  站点程序 : %~dp0app
echo  管理配置 : %~dp0manager\config.json（首次启动自动生成）
echo  打开页面 : http://127.0.0.1:!PORT!   ← 用站点所有者账号登录
echo  停止     : Ctrl+C
echo ----------------------------------------------

node "%~dp0manager\manager.js" %*
if errorlevel 1 pause
