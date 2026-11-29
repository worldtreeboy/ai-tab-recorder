@echo off
setlocal DisableDelayedExpansion
call "%~dp0Setup.cmd" --if-needed
if errorlevel 1 exit /b 1
set "recorderPy=%LOCALAPPDATA%\AI Tab Recorder\venv\Scripts\python.exe"
"%recorderPy%" "%~dp0lesson_server.py"
if not errorlevel 1 exit /b 0
pause
exit /b 1
