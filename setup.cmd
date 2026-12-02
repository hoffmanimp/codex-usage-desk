@echo off
setlocal
title Codex Usage Desk - Setup
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
set "deskExitCode=%ERRORLEVEL%"
echo.
pause
exit /b %deskExitCode%
