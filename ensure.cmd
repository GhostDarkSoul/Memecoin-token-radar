@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
node tools\watchctl.js start-if-down >> logs\scheduler.log 2>&1
