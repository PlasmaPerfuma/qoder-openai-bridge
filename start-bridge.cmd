@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "ELECTRON_RUN_AS_NODE="
if "%QODER_BRIDGE_PORT%"=="" set "QODER_BRIDGE_PORT=8788"
where node >nul 2>nul
if %errorlevel%==0 (
  node "%~dp0bridge.cjs"
) else (
  set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  "%NODE_EXE%" "%~dp0bridge.cjs"
)
echo.
echo [bridge exited]
pause
