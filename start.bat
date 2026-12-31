@echo off
cd /d "%~dp0"
call npm install || goto :fail
echo.
echo Open http://localhost:3100 - your API key is in the file api-key.txt
set RETRY_SECONDS=5
set BREAKER_SECONDS=20
call npm start
:fail
pause
