@echo off
setlocal DisableDelayedExpansion
set "recorderSourceFolder=%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$target = Join-Path $env:recorderSourceFolder 'Choose AI.cmd';" ^
  "$path = Join-Path $env:recorderSourceFolder 'Lesson Recorder.lnk';" ^
  "if (!(Test-Path -LiteralPath $target -PathType Leaf)) { throw 'Extract the whole project before creating its shortcut.' };" ^
  "$shell = New-Object -ComObject WScript.Shell;" ^
  "$lnk = $shell.CreateShortcut($path);" ^
  "$description = 'Open AI Tab Recorder and choose your website';" ^
  "if ((Test-Path -LiteralPath $path) -and $lnk.Description -ne $description) { throw 'A different Lesson Recorder shortcut already exists in this folder. Rename it first.' };" ^
  "$lnk.TargetPath = $target; $lnk.WorkingDirectory = $env:recorderSourceFolder; $lnk.Description = $description; $lnk.Arguments = ''; $lnk.Save();" ^
  "Write-Host 'Created Lesson Recorder.lnk in the recorder folder. You can copy it to your desktop.'"
if not errorlevel 1 exit /b 0
pause
exit /b 1
