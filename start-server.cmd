@echo off
REM Start opencode-server in this window (Ctrl+C to stop). For background use: start-hidden.vbs
REM Usage: start-server.cmd [port] [--proxy <url>]
REM Examples:
REM   start-server.cmd
REM   start-server.cmd 3000 --proxy http://1.2.3.4:8080
REM   start-server.cmd --proxy user:pass@1.2.3.4:8080
REM
REM Node runs the gateway and its built-in Bun-compatible TLS transport (no bun.exe needed)
REM for OpenCode's free-model gate.
cd /d "%~dp0"
node server.mjs %*
