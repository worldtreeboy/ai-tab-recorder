@echo off
setlocal DisableDelayedExpansion
call "%~dp0Setup.cmd" --if-needed
if errorlevel 1 exit /b 1
for %%N in (node.exe) do set "nodeExe=%%~$PATH:N"
"%nodeExe%" "%~dp0launch.cjs"
if not errorlevel 1 exit /b 0
pause
exit /b 1
