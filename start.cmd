@echo off
setlocal
title Start Codex Usage Desk
set "deskBrowser=-OpenBrowser"
set "deskPause=1"
:options
if "%~1"=="" goto launch
if /I "%~1"=="--no-browser" set "deskBrowser="
if /I "%~1"=="--no-pause" set "deskPause=0"
shift
goto options
:launch
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %deskBrowser%
set "deskExitCode=%ERRORLEVEL%"
echo.
if not "%deskExitCode%"=="0" echo Start failed. Please read the error above.
if "%deskPause%"=="1" pause
exit /b %deskExitCode%
