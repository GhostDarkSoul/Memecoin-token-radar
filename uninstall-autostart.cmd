@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\uninstall-autostart.ps1"
echo.
echo Current watchdog process is still running; use stop.cmd to stop it now.
pause
