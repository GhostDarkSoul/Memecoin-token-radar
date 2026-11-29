$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$shortcut = Join-Path $startup 'Token Radar Watchdog.lnk'
if (Test-Path $shortcut) { Remove-Item $shortcut -Force; Write-Host "Autostart removed: $shortcut" }
else { Write-Host "Autostart shortcut not found: $shortcut" }
