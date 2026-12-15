@echo off
setlocal EnableExtensions
chcp 65001 >nul
title 在线考试系统 · 放行防火墙 80 端口

rem 需要管理员权限；双击运行时自动请求提权
net session >nul 2>&1
if errorlevel 1 (
  echo 正在请求管理员权限...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

set "RULE_NAME=在线考试系统 HTTP 80"

echo.
echo 正在为 TCP 80 端口添加入站规则...
netsh advfirewall firewall delete rule name="%RULE_NAME%" >nul 2>&1
netsh advfirewall firewall add rule name="%RULE_NAME%" dir=in action=allow protocol=TCP localport=80 profile=domain,private,public description="允许局域网学生访问在线考试系统"
if errorlevel 1 (
  echo [错误] 防火墙规则添加失败，请确认当前窗口具有管理员权限。
  pause
  exit /b 1
)

echo.
echo 已放行 TCP 80（域 / 专用 / 公用网络）。
echo 如仍无法访问，请检查：
echo   1. 学生与服务器是否在同一网段，能否 ping 通本机；
echo   2. 无线 AP 是否开启“客户端隔离 / AP 隔离”；
echo   3. 本机是否处于“公用网络”且被其它安全软件拦截；
echo   4. Docker Desktop 是否正常运行、80 端口是否被占用。
echo.
pause
