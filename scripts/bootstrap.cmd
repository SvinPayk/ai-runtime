@echo off
setlocal
rem Windows launcher for bootstrap.ps1. Works from cmd.exe and PowerShell.
rem Usage: scripts\bootstrap.cmd -Check
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0bootstrap.ps1" %*
exit /b %ERRORLEVEL%
