@echo off
cd /d %~dp0
set "KEY="
if exist "gateway-engine\.env.local" (
  for /f "usebackq tokens=1,* delims==" %%A in ("gateway-engine\.env.local") do if "%%A"=="MUSE2API_GATEWAY_KEY" set "KEY=%%B"
)
if not defined KEY (
  echo [ERROR] MUSE2API_GATEWAY_KEY not found in gateway-engine\.env.local
  pause
  exit /b 1
)
start "" "http://127.0.0.1:18610/admin?key=%KEY%"
