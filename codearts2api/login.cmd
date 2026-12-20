@echo off
cd /d "%~dp0"
"%~dp0bin\codearts2api-login.exe" --auth-dir "%~dp0auths" %*
