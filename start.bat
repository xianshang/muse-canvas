@echo off
chcp 65001 >nul
setlocal
cd /d %~dp0

set PORT=17371
set MUSE_PY_PORT=18765
set GATEWAY_PORT=18610
set DATA_DIR=%CD%\data
set PY_DATA_DIR=%DATA_DIR%\muse-py
rem 本地网关共享密钥：优先读被忽略的 gateway-engine\.env.local，避免明文进仓库
set "MUSE2API_GATEWAY_KEY="
if exist "%CD%\gateway-engine\.env.local" (
  for /f "usebackq tokens=1,* delims==" %%A in ("%CD%\gateway-engine\.env.local") do if "%%A"=="MUSE2API_GATEWAY_KEY" set "MUSE2API_GATEWAY_KEY=%%B"
)
if not defined MUSE2API_GATEWAY_KEY set "MUSE2API_GATEWAY_KEY=m2a_local_gateway_change_me"

rem 网关需要 uvicorn；PATH 首位可能是 WorkBuddy 自带 Python（未装 uvicorn），挑一个能用的解释器
set "GATEWAY_PY=python"
python -c "import uvicorn" >nul 2>nul || set "GATEWAY_PY=%LOCALAPPDATA%\Programs\Python\Python314\python.exe"
if not "%GATEWAY_PY%"=="python" if not exist "%GATEWAY_PY%" set "GATEWAY_PY=python"
"%GATEWAY_PY%" -c "import uvicorn" >nul 2>nul || (echo [ERROR] No Python with uvicorn found, run: python -m pip install uvicorn fastapi & pause & exit /b 1)

where node >nul 2>nul || (echo [ERROR] Node.js not found, install Node 22+ first & pause & exit /b 1)
where pnpm >nul 2>nul || (echo [ERROR] pnpm not found, run: npm i -g pnpm & pause & exit /b 1)
where python >nul 2>nul || (echo [ERROR] Python not found, install Python 3.10+ with Add to PATH & pause & exit /b 1)

python -c "import PIL" >nul 2>nul || (echo [INFO] Installing Pillow... & python -m pip install --quiet pillow)
where ffmpeg >nul 2>nul || echo [INFO] ffmpeg not found, compositing disabled, other features OK

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
if not exist "%PY_DATA_DIR%" mkdir "%PY_DATA_DIR%"

if not exist "canvas-studio\node_modules" (
  echo [1/4] Installing frontend deps (first run is slow)...
  pushd canvas-studio
  call pnpm install --no-frozen-lockfile || (popd & pause & exit /b 1)
  popd
)

echo [2/4] Building workstation...
pushd canvas-studio
call pnpm run build:cli || (popd & pause & exit /b 1)
popd

echo [3/4] Checking network exit for muse.ai ...
python gateway-engine\check_proxy.py

echo [3/4] Starting multi-account gateway muse2api (127.0.0.1:%GATEWAY_PORT%) if not running ...
netstat -ano | findstr ":%GATEWAY_PORT% .*LISTENING" >nul 2>nul || (
  pushd gateway-engine
  start "muse-canvas-gateway" /min "%GATEWAY_PY%" -m uvicorn app:app --host 127.0.0.1 --port %GATEWAY_PORT%
  popd
)

echo [4/4] Starting Python bridge (127.0.0.1:%MUSE_PY_PORT%) and workstation (http://127.0.0.1:%PORT%) ...
start "muse-canvas-python-bridge" /min python unified_bridge.py --host 127.0.0.1 --port %MUSE_PY_PORT% --data-dir "%PY_DATA_DIR%"
timeout /t 2 >nul
start "" http://127.0.0.1:%PORT%/
node canvas-studio\apps\cli\dist\index.js serve --host 0.0.0.0 --port %PORT% --data-dir "%DATA_DIR%"
endlocal
