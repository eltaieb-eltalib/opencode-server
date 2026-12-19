# Launches Claude Code against this local gateway (no opencode, no agent config needed).
# Usage:  .\claude-code.cmd [usual claude arguments]
#         .\claude-code.cmd -p "Reply with exactly: PONG" --model claude-sonnet-4-5
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

$port = 28910
$runtime = Join-Path $root 'runtime.json'
if (Test-Path $runtime) {
    try { $port = (Get-Content $runtime -Raw | ConvertFrom-Json).port } catch { }
}

try {
    Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 5 | Out-Null
} catch {
    Write-Host "opencode-server is not answering on port $port." -ForegroundColor Yellow
    Write-Host "Start it first:  wscript `"$root\start-hidden.vbs`"" -ForegroundColor Yellow
    exit 1
}

$env:ANTHROPIC_BASE_URL   = "http://127.0.0.1:$port"
$env:ANTHROPIC_AUTH_TOKEN = 'local'
if (-not $env:ANTHROPIC_MODEL) { $env:ANTHROPIC_MODEL = 'deepseek-v4.1-flash' }

& claude @args
exit $LASTEXITCODE
