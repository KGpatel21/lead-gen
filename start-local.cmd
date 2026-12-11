@echo off
rem Start the Outbound.AI backend on this PC (see docs\LOCAL_AND_VERCEL.md)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start-local.ps1" %*
