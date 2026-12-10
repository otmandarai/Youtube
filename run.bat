@echo off
title AutoSocial Studio — Unified Platform
echo =====================================================================
echo           Starting AutoSocial Studio (Unified Application)
echo =====================================================================
echo.

cd /d "%~dp0"

echo [1/3] Checking environment configuration...
if not exist ".env" (
    echo [.env] not found. Creating from .env.example...
    copy ".env.example" ".env" >nul
)

echo [2/3] Checking dependencies...
if not exist "node_modules" (
    echo Installing npm dependencies...
    call npm.cmd install
)

echo [3/3] Launching AutoSocial Studio Server...
echo AutoSocial will not open a browser automatically.
echo Open http://127.0.0.1:3000 manually in your Google Chrome after the server starts.
node src/dashboard-server.js

pause
