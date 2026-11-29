@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
for %%N in (node.exe) do set "nodeExe=%%~$PATH:N"
for %%N in (npm.cmd) do set "npmExe=%%~$PATH:N"
if not defined nodeExe goto needNode
"%nodeExe%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 goto needNode
if /i "%~1"=="--if-needed" (
  "%nodeExe%" "%~dp0setup.cjs" --check
  if not errorlevel 1 goto done
  echo Preparing the local recorder for first use...
)
if not defined npmExe goto needNode
call "%npmExe%" ci --ignore-scripts --no-fund
if errorlevel 1 goto failed
"%nodeExe%" "%~dp0setup.cjs"
if errorlevel 1 goto failed
:done
popd
exit /b 0

:needNode
echo Install Node.js 22 or newer with npm from https://nodejs.org/en/download and reopen this window.
:failed
echo Setup could not finish. Review the message above and run Setup.cmd again.
pause
popd
exit /b 1
