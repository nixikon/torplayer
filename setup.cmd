@echo off
setlocal
cd /d "%~dp0"

echo.
echo TorPlayer setup
echo ===============
echo This downloads portable Node.js 24 and ffmpeg/ffprobe into the runtime
echo folder and installs dependencies for helper, desktop and the root tools.
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1" %*
set "RESULT=%ERRORLEVEL%"
echo.
if not "%RESULT%"=="0" (
  echo Setup failed with code %RESULT%.
) else (
  echo Setup finished.
)
pause
exit /b %RESULT%
