@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

REM ============================================================
REM  start.bat —— 智鉴 Argus 启动脚本（Windows）
REM
REM  用法：双击 start.bat；或命令行 start.bat 8799 指定端口
REM  启动前自检：Node.js 是否存在 / 版本 >= 18 / 内置 fetch / git / 程序文件 / 端口 / 数据目录
REM  自检不通过则不启动，直接打印安装与代理配置指引（含 winget / scoop / 离线包）。
REM ============================================================

set "PORT=%~1"
if "%PORT%"=="" if not "%CRV_PORT%"=="" set "PORT=%CRV_PORT%"
if "%PORT%"=="" set "PORT=8788"
if "%CRV_HOST%"=="" (set "HOST=127.0.0.1") else (set "HOST=%CRV_HOST%")

set "FAILN=0"
set "NEED_NODE=0"
set "NEED_GIT=0"

echo ==============================================
echo  智鉴 Argus · AI 代码评审平台
set "VER=unknown"
if exist "%~dp0VERSION" set /p VER=<"%~dp0VERSION"
echo  版本   : !VER!
echo  系统   : Windows %PROCESSOR_ARCHITECTURE%
echo ==============================================
echo.

REM ---------- 1. Node.js 是否存在 ----------
set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"

if not defined NODE_EXE (
  echo  [X] Node.js  未找到 node.exe
  set /a FAILN+=1
  set "NEED_NODE=1"
) else (
  set "NODE_V="
  for /f "delims=" %%v in ('"!NODE_EXE!" -v 2^>nul') do set "NODE_V=%%v"
  if "!NODE_V!"=="" (
    echo  [X] Node.js  node 存在但无法执行
    set /a FAILN+=1
    set "NEED_NODE=1"
  ) else (
    set "NUM=!NODE_V:v=!"
    set "MAJ="
    for /f "tokens=1 delims=." %%a in ("!NUM!") do set "MAJ=%%a"
    if "!MAJ!"=="" set "MAJ=0"
    if !MAJ! LSS 18 (
      echo  [X] Node.js  !NODE_V! —— 版本过低，需要 18 及以上
      set /a FAILN+=1
      set "NEED_NODE=1"
    ) else (
      echo  [OK] Node.js  !NODE_V!
      "!NODE_EXE!" -e "process.exit(typeof fetch==='function'?0:1)" >nul 2>nul
      if errorlevel 1 (
        echo  [X] 内置 fetch  当前 Node 缺少全局 fetch，调用模型会失败
        set /a FAILN+=1
      )
    )
  )
)

REM ---------- 2. git（缺失只提醒，不阻断） ----------
where git >nul 2>nul
if errorlevel 1 (
  echo  [!] git      未找到 —— 仓库走读 / Git 地址克隆 / MR 集成会不可用
  set "NEED_GIT=1"
) else (
  for /f "tokens=3" %%g in ('git --version') do echo  [OK] git      %%g
)

REM ---------- 3. 程序文件 ----------
if exist "%~dp0server.js" (
  echo  [OK] 程序文件  完整
) else (
  echo  [X] 程序文件  缺少 server.js（请重新解压发布包）
  set /a FAILN+=1
)

REM ---------- 4. 端口 ----------
set "PORT_USED=0"
netstat -ano | findstr /C:":%PORT%" | findstr /C:"LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo  [X] 端口      %HOST%:%PORT% 已被占用
  set /a FAILN+=1
  set "PORT_USED=1"
) else (
  echo  [OK] 端口      %HOST%:%PORT% 可用
)

REM ---------- 5. 数据目录 ----------
if not exist "%~dp0data" mkdir "%~dp0data" >nul 2>nul
echo test> "%~dp0data\.write_test" 2>nul
if exist "%~dp0data\.write_test" (
  del /q "%~dp0data\.write_test" >nul 2>nul
  echo  [OK] 数据目录  data 可写
) else (
  echo  [X] 数据目录  data 不可写（账号 / 产物 / 报告都写这里）
  set /a FAILN+=1
)

echo ----------------------------------------------

REM ---------- 失败指引 ----------
if !FAILN! GTR 0 (
  echo.
  echo  启动中止：环境自检未通过（!FAILN! 项）
  echo.
)

if "!NEED_NODE!"=="1" (
  echo 【安装 Node.js 18+】
  echo   winget install OpenJS.NodeJS.LTS
  echo   scoop  install nodejs-lts
  echo   或下载 .msi 安装包：https://nodejs.org/zh-cn/download  ^(勾选 Add to PATH^)
  echo   离线安装：下载 node-v20.18.0-win-x64.zip，解压后把目录加入「系统变量 PATH」
  echo   装完请【重开一个命令行窗口】再运行本脚本
  echo.
  echo   网络与代理 ^(LLM API / GitLab 访问需要^)：
  echo     set HTTPS_PROXY=http://proxy.公司域名:8080
  echo     set HTTP_PROXY=http://proxy.公司域名:8080
  echo     set NO_PROXY=127.0.0.1,localhost,.公司域名
  echo   npm 换国内镜像 ^(本项目零依赖，通常用不到^)：
  echo     npm config set registry https://registry.npmmirror.com
  echo.
)

if "!NEED_GIT!"=="1" (
  echo 【安装 git】
  echo   winget install Git.Git
  echo   或下载：https://git-scm.com/download/win
  echo.
)

if "!PORT_USED!"=="1" (
  echo 【端口 %PORT% 被占用怎么办】
  echo   1^) 换端口：start.bat 8799
  echo   2^) 查占用：netstat -ano ^| findstr :%PORT%   然后   taskkill /PID ^<PID^> /F
  echo.
)

if !FAILN! GTR 0 (
  echo  处理完重新双击 start.bat 即可。
  echo.
  pause
  exit /b 2
)

echo.
echo  端口   : %PORT%
echo  监听   : %HOST%
echo  访问   : http://127.0.0.1:%PORT%   （首次打开会引导创建所有者账号）
echo  文档   : http://127.0.0.1:%PORT%/docs.html
echo  停止   : Ctrl+C
echo ----------------------------------------------
echo.

REM 2 秒后自动打开浏览器（不阻塞服务启动）
start "" cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:%PORT%"
REM 关键：把 HOST 交给 server.js（它读环境变量 CRV_HOST）；不设的话改本脚本默认地址不生效
set "CRV_HOST=%HOST%"
"!NODE_EXE!" server.js %PORT%

echo.
echo [Argus] 已停止。
pause
