@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title 在线考试系统 · Windows 单机启动

rem 本文件位于 deploy\windows，先切换到仓库根目录
cd /d "%~dp0..\.."

echo.
echo ============================================
echo   在线考试系统 · Windows 单机版
echo ============================================
echo.

where docker >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 docker 命令。
  echo 请先安装 Docker Desktop for Windows，并启用 WSL2 后端。
  echo 安装步骤见 docs\Windows单机部署与考试日检查清单.md
  goto :fail_pause
)

docker info >nul 2>&1
if errorlevel 1 (
  echo [错误] Docker Desktop 未运行或尚未就绪。
  echo 请启动 Docker Desktop，等待状态变为 Running 后重新运行本脚本。
  goto :fail_pause
)

netstat -ano | findstr /C:":80 " | findstr /I "LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [提示] 本机 80 端口已有程序监听，若启动失败请先释放该端口。
  echo        常见占用：IIS、其它 Web 服务、旧版考试系统容器。
)

echo [1/4] 检查并生成 .env ...
set "LAN_IP=localhost"
set "FIRST_RUN=0"
set "ENV_STATE="
for /f "usebackq tokens=1,2 delims==" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -File "deploy\windows\init-env.ps1"`) do (
  if /i "%%A"=="LAN_IP" set "LAN_IP=%%B"
  if /i "%%A"=="FIRST_RUN" set "FIRST_RUN=%%B"
  if /i "%%A"=="ENV_STATE" set "ENV_STATE=%%B"
)

if /i "%ENV_STATE%"=="MISSING_BUT_DATA" (
  echo [错误] .env 不存在，但检测到已有数据卷。
  echo 直接生成新密码会导致原数据库无法打开。
  echo 请从备份目录把 env.backup 复制为仓库根目录的 .env 后重试。
  echo 备份与恢复步骤见 docs\Windows单机部署与考试日检查清单.md
  goto :fail_pause
)
if not defined ENV_STATE (
  echo [错误] 初始化 .env 失败，请确认 PowerShell 可用。
  goto :fail_pause
)

echo       学生访问地址：http://%LAN_IP%
echo       首次启动：%FIRST_RUN%

echo [2/4] 构建并启动容器（首次构建约 5-15 分钟）...
docker compose -f docker-compose.lite.yml up -d --build
if errorlevel 1 (
  echo.
  echo [错误] 容器启动失败，最近日志：
  docker compose -f docker-compose.lite.yml logs --tail 60
  goto :fail_pause
)

if "%FIRST_RUN%"=="1" (
  echo [3/4] 首次启动：写入演示数据（全部虚构）...
  docker compose -f docker-compose.lite.yml --profile seed run --rm seed
  if errorlevel 1 (
    echo [警告] 演示数据写入失败，服务仍会启动，但可能没有教师/管理员账号。
    echo        可稍后重试：docker compose -f docker-compose.lite.yml --profile seed run --rm seed
  )
) else (
  echo [3/4] 已存在数据卷，跳过演示数据。
)

echo [4/4] 等待服务就绪（最多 120 秒）...
set /a WAIT_COUNT=0
:wait_loop
set /a WAIT_COUNT+=1
set "HTTP_CODE="
where curl >nul 2>nul
if not errorlevel 1 (
  for /f %%C in ('curl -s -o nul -w "%%{http_code}" http://127.0.0.1/api/v1/health/ready') do set "HTTP_CODE=%%C"
) else (
  for /f %%C in ('powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1/api/v1/health/ready).StatusCode } catch { 0 }"') do set "HTTP_CODE=%%C"
)
if "%HTTP_CODE%"=="200" goto :ready
if %WAIT_COUNT% GEQ 60 goto :not_ready
timeout /t 2 /nobreak >nul
goto :wait_loop

:not_ready
echo.
echo [错误] 服务在 120 秒内未就绪。
echo 请查看日志：docker compose -f docker-compose.lite.yml logs --tail 100 api db
goto :fail_pause

:ready
echo.
echo ============================================
echo   启动完成
echo   本机访问：http://localhost
echo   学生访问：http://%LAN_IP%
echo   教师端：http://%LAN_IP%/teacher/exams
echo   管理端：http://%LAN_IP%/admin
echo   演示账号：teacher01 / Exam@2026
echo             admin     / Exam@2026
echo   首次登录会要求修改密码。
echo ============================================
echo.
echo 提示：学生电脑需与本机在同一局域网。
echo       若学生无法访问，请以管理员身份运行 open-firewall.bat。
echo.
start "" "http://localhost"
goto :eof

:fail_pause
echo.
pause
exit /b 1
