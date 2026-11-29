@echo off
cd /d "%~dp0"
for %%F in (server.js watchdog.js trading.js tools\watchctl.js tools\backup.js tools\digest.js) do (
  node --check "%%F" || goto :fail
)
echo BUILD OK
exit /b 0
:fail
echo BUILD FAILED
exit /b 1
