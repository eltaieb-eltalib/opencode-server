@echo off
REM Reload providers.json + .env without restarting the server (port read from runtime.json).
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = 28910; $r = Join-Path '%~dp0' 'runtime.json'; if (Test-Path $r) { $p = (Get-Content $r -Raw | ConvertFrom-Json).port }; try { Invoke-RestMethod -Method Post -Uri ('http://127.0.0.1:' + $p + '/admin/reload') | ConvertTo-Json -Depth 4 } catch { Write-Host ('reload failed on port ' + $p + ': ' + $_.Exception.Message) }"
pause
