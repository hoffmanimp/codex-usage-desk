@echo off
setlocal
title Start Codex Usage Desk
set "deskMode=-Desktop"
set "deskPause=1"
:options
if "%~1"=="" goto launch
if /I "%~1"=="--no-browser" set "deskMode="
if /I "%~1"=="--server" set "deskMode="
if /I "%~1"=="--browser" set "deskMode=-OpenBrowser"
if /I "%~1"=="--no-pause" set "deskPause=0"
shift
goto options
:launch
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %deskMode%
set "deskExitCode=%ERRORLEVEL%"
if "%deskExitCode%"=="0" exit /b 0
echo Start failed. Please read the error above.
if "%deskPause%"=="1" pause
exit /b %deskExitCode%
