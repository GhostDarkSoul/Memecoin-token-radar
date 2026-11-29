$dir = Split-Path -Parent $PSScriptRoot
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$shortcut = Join-Path $startup 'Token Radar Watchdog.lnk'
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($shortcut)
$sc.TargetPath = Join-Path $env:SystemRoot 'System32\cmd.exe'
$sc.Arguments = '/c cd /d "' + $dir + '" && if not exist logs mkdir logs && node watchdog.js >> logs\scheduler.log 2>&1'
$sc.WorkingDirectory = $dir
$sc.WindowStyle = 7
$sc.Save()
Write-Host "Autostart installed: $shortcut"
