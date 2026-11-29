@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\install-autostart.ps1"
echo.
echo Autostart is installed. OpenCode health check (every 10 min) will restore watchdog if needed.
pause
