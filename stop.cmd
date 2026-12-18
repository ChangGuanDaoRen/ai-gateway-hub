@echo off
cd /d "%~dp0"
node scripts\stop-gateway.mjs %*
