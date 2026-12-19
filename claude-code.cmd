@echo off
REM Claude Code through the local gateway.  Usage: claude-code.cmd [claude args]
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0claude-code.ps1" %*
