@echo off
setlocal
chcp 65001 >nul
title AI Gateway Hub
cd /d "%~dp0"
node server.mjs %*
set "code=%errorlevel%"
echo.
if not "%code%"=="0" (
  echo Gateway exited with code %code%. Press any key to close this window.
  pause >nul
)
exit /b %code%
