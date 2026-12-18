@echo off
setlocal
title AI Gateway Hub - close this window to stop
cd /d "%~dp0"
node server.mjs %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo AI Gateway Hub exited with code %RC%.
  pause
)
exit /b %RC%
