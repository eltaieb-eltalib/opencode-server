@echo off
REM Restart opencode-server cleanly on its preferred port.
REM Stops every running server.mjs (node or bun), then starts the hidden background copy
REM and prints the URL from runtime.json.
REM
REM Usage: restart.cmd [port] [--proxy <url>]
setlocal
cd /d "%~dp0"

echo Stopping running opencode-server instances...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'node.exe' -or $_.Name -eq 'bun.exe') -and $_.CommandLine -match 'server\.mjs' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Host ('  stopped ' + $_.Name + ' (pid ' + $_.ProcessId + ')') } catch {} }"

timeout /t 1 >nul
wscript "%~dp0start-hidden.vbs" %*

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$r = Join-Path '%~dp0' 'runtime.json'; $deadline = (Get-Date).AddSeconds(15); do { Start-Sleep -Milliseconds 400; if ((Test-Path $r) -and ((Get-Date) - (Get-Item $r).LastWriteTime).TotalSeconds -lt 20) { $j = Get-Content $r -Raw | ConvertFrom-Json; Write-Host ('opencode-server listening on ' + $j.url + ' (pid ' + $j.pid + ')'); exit 0 } } while ((Get-Date) -lt $deadline); Write-Host 'server did not come up - see server.err.log'"

endlocal
