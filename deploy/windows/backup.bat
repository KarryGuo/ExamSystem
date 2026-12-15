@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title 在线考试系统 · 数据备份

cd /d "%~dp0..\.."

docker info >nul 2>&1
if errorlevel 1 (
  echo [错误] Docker Desktop 未运行，请先启动 Docker Desktop。
  goto :fail_pause
)

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%i"
if not defined STAMP set "STAMP=manual"
set "BACKUP_DIR=%CD%\backup\%STAMP%"

echo.
echo 备份目录：%BACKUP_DIR%
mkdir "%BACKUP_DIR%" >nul 2>&1
if not exist "%BACKUP_DIR%" (
  echo [错误] 无法创建备份目录，请检查磁盘空间与权限。
  goto :fail_pause
)

echo [1/3] 导出 PostgreSQL...
docker compose -f docker-compose.lite.yml exec -T db pg_dump -U exam -d exam -Fc -f /tmp/exam-%STAMP%.dump
if errorlevel 1 (
  echo [错误] pg_dump 失败，请确认数据库容器正在运行。
  goto :fail_pause
)
docker compose -f docker-compose.lite.yml cp db:/tmp/exam-%STAMP%.dump "%BACKUP_DIR%\exam-%STAMP%.dump"
if errorlevel 1 (
  echo [错误] 从容器复制数据库备份失败。
  goto :fail_pause
)
docker compose -f docker-compose.lite.yml exec -T db rm -f /tmp/exam-%STAMP%.dump >nul 2>&1

echo [2/3] 打包试卷与导出文件...
docker compose -f docker-compose.lite.yml run --rm --no-deps --mount "type=bind,source=%BACKUP_DIR%,target=/backup" api tar czf /backup/storage-%STAMP%.tar.gz -C /data/storage .
if errorlevel 1 (
  echo [错误] 存储目录打包失败。若提示镜像不存在，请先运行 start.bat。
  goto :fail_pause
)

echo [3/3] 复制部署配置...
if exist ".env" (
  copy /Y ".env" "%BACKUP_DIR%\env.backup" >nul
  echo       已保存 env.backup（含数据库密码，请妥善保管）
) else (
  echo       [警告] 未找到 .env，跳过配置备份。
)

echo.
echo ============================================
echo   备份完成
echo   目录：%BACKUP_DIR%
echo ============================================
dir /b "%BACKUP_DIR%"
echo.
echo 恢复方法见 docs\Windows单机部署与考试日检查清单.md 的“备份与恢复”章节。
echo.
pause
goto :eof

:fail_pause
echo.
pause
exit /b 1
