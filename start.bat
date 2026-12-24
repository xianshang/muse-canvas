@echo off
chcp 65001 >nul
setlocal
cd /d %~dp0

set PORT=17371
set MUSE_PY_PORT=18765
set DATA_DIR=%CD%\data
set PY_DATA_DIR=%DATA_DIR%\muse-py

where node >nul 2>nul || (echo [错误] 未检测到 Node.js，请安装 Node 22+ 后重试 & pause & exit /b 1)
where pnpm >nul 2>nul || (echo [错误] 未检测到 pnpm，请先运行 npm i -g pnpm & pause & exit /b 1)
where python >nul 2>nul || (echo [错误] 未检测到 Python，请安装 Python 3.10+ 并勾选 Add to PATH & pause & exit /b 1)

python -c "import PIL" >nul 2>nul || (echo [提示] 安装 Pillow（封面生成依赖）... & python -m pip install --quiet pillow)
where ffmpeg >nul 2>nul || echo [提示] 未检测到 ffmpeg，合片功能不可用，其余功能正常

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
if not exist "%PY_DATA_DIR%" mkdir "%PY_DATA_DIR%"

if not exist "canvas-studio\node_modules" (
  echo [1/3] 安装前端依赖（首次较慢）...
  pushd canvas-studio
  call pnpm install --no-frozen-lockfile || (popd & pause & exit /b 1)
  popd
)

if not exist "canvas-studio\apps\cli\dist\index.js" (
  echo [2/3] 构建工作台...
  pushd canvas-studio
  call pnpm run build:cli || (popd & pause & exit /b 1)
  popd
)

echo [3/3] 启动 Python 桥接 (127.0.0.1:%MUSE_PY_PORT%) 与工作台 (http://127.0.0.1:%PORT%) ...
start "muse-canvas-python-bridge" /min python unified_bridge.py --host 127.0.0.1 --port %MUSE_PY_PORT% --data-dir "%PY_DATA_DIR%"
timeout /t 2 >nul
start "" http://127.0.0.1:%PORT%/
node canvas-studio\apps\cli\dist\index.js serve --host 0.0.0.0 --port %PORT% --data-dir "%DATA_DIR%"
endlocal
