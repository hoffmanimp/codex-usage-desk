@echo off
setlocal
title Stop Codex Usage Desk
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1"
set "deskExitCode=%ERRORLEVEL%"
echo.
if not "%deskExitCode%"=="0" echo Stop failed. Please read the error above.
if /I not "%~1"=="--no-pause" pause
exit /b %deskExitCode%
