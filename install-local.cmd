@echo off
setlocal DisableDelayedExpansion
pwsh.exe -NoProfile -File "%~dp0scripts\install-local.ps1" %*
set "rc=%errorlevel%"
if "%~1"=="" pause
exit /b %rc%
