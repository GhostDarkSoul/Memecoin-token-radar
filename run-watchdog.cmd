@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
node watchdog.js >> logs\scheduler.log 2>&1
