@echo off
setlocal EnableExtensions
chcp 65001 >nul
title 在线考试系统 · 停止服务

cd /d "%~dp0..\.."

docker info >nul 2>&1
if errorlevel 1 (
  echo [错误] Docker Desktop 未运行，无需停止容器。
  pause
  exit /b 1
)

echo 正在停止考试系统容器...
docker compose -f docker-compose.lite.yml down
if errorlevel 1 (
  echo [错误] 停止失败，请查看上方输出。
  pause
  exit /b 1
)

echo.
echo 已停止。数据库、Redis 与试卷文件仍保留在 Docker 命名卷中。
echo 下次运行 start.bat 可直接恢复；请勿执行 docker compose down -v。
echo.
pause
