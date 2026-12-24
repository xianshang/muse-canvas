@echo off
chcp 65001 >nul
setlocal
cd /d %~dp0

set PORT=17371
set MUSE_PY_PORT=18765
set DATA_DIR=%CD%\data
set PY_DATA_DIR=%DATA_DIR%\muse-py

where node >nul 2>nul || (echo [ERROR] Node.js not found, install Node 22+ first & pause & exit /b 1)
where pnpm >nul 2>nul || (echo [ERROR] pnpm not found, run: npm i -g pnpm & pause & exit /b 1)
where python >nul 2>nul || (echo [ERROR] Python not found, install Python 3.10+ with Add to PATH & pause & exit /b 1)

python -c "import PIL" >nul 2>nul || (echo [INFO] Installing Pillow... & python -m pip install --quiet pillow)
where ffmpeg >nul 2>nul || echo [INFO] ffmpeg not found, compositing disabled, other features OK

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
if not exist "%PY_DATA_DIR%" mkdir "%PY_DATA_DIR%"

if not exist "canvas-studio\node_modules" (
  echo [1/3] Installing frontend deps (first run is slow)...
  pushd canvas-studio
  call pnpm install --no-frozen-lockfile || (popd & pause & exit /b 1)
  popd
)

if not exist "canvas-studio\apps\cli\dist\index.js" (
  echo [2/3] Building workstation...
  pushd canvas-studio
  call pnpm run build:cli || (popd & pause & exit /b 1)
  popd
)

echo [3/3] Starting Python bridge (127.0.0.1:%MUSE_PY_PORT%) and workstation (http://127.0.0.1:%PORT%) ...
start "muse-canvas-python-bridge" /min python unified_bridge.py --host 127.0.0.1 --port %MUSE_PY_PORT% --data-dir "%PY_DATA_DIR%"
timeout /t 2 >nul
start "" http://127.0.0.1:%PORT%/
node canvas-studio\apps\cli\dist\index.js serve --host 0.0.0.0 --port %PORT% --data-dir "%DATA_DIR%"
endlocal
