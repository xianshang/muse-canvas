@echo off
chcp 65001 >nul
setlocal
cd /d %~dp0
rem 密钥统一由同目录 .env 提供（与渠道 G 的 MUSE2API_GATEWAY_KEY 保持一致）
set MUSE2API_HOST=127.0.0.1
set MUSE2API_PORT=18610
set MUSE2API_CDP_PORT=19210
set PYTHONIOENCODING=utf-8
set PYTHONUTF8=1

if "%~1"=="stop" goto stop
if "%~1"=="status" goto status

netstat -ano | findstr ":18610 .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo [网关] 已在运行 127.0.0.1:18610
  goto end
)
echo [出口] 检查 muse.ai 出口 ...
python check_proxy.py
echo [网关] 启动中 127.0.0.1:18610 ...
start "muse-canvas-gateway" /min python -m uvicorn app:app --host 127.0.0.1 --port 18610
goto end

:stop
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":18610 .*LISTENING"') do taskkill /PID %%p /F >nul 2>nul
echo [网关] 已停止
goto end

:status
curl -s http://127.0.0.1:18610/healthz
echo.
goto end

:end
endlocal
