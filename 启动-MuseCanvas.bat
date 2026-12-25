@echo off
chcp 65001 >nul
setlocal
cd /d %~dp0

rem 优先使用系统已安装的 Node/Python；若未安装，则使用本机 WorkBuddy 自带运行时
set "WB_NODE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2-6"
set "WB_PY=C:\Users\Administrator\.workbuddy\binaries\python\versions\3.13.12"
if exist "%WB_NODE%\node.exe" set "PATH=%WB_NODE%;%PATH%"
if exist "%WB_PY%\python.exe" set "PATH=%WB_PY%;%PATH%"
if exist "%~dp0bin" set "PATH=%~dp0bin;%PATH%"

call "%~dp0start.bat" %*
endlocal
