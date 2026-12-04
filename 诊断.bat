@echo off
rem VoidChart Planner - diagnostic launcher (v0.2.1)
rem Why: double-clicking the exe shows no reaction / blank window. This .bat starts the
rem app with Chromium logging enabled and writes both logs next to this file.
rem Note: ASCII-only on purpose - Chinese literals inside a .bat break under GBK/UTF-8
rem console codepages, so the exe and log files are located with wildcards instead.
setlocal
cd /d "%~dp0"

set "EXE="
for %%F in ("%~dp0*.exe") do if not defined EXE set "EXE=%%~fF"
if not defined EXE for %%F in ("%~dp0VoidChartPlanner-win32-x64\*.exe") do if not defined EXE set "EXE=%%~fF"
if not defined EXE (
  echo [ERROR] exe not found.
  echo         Put this diagnostic .bat next to the exe (inside VoidChartPlanner-win32-x64) and retry.
  echo.
  pause
  exit /b 1
)

echo ============================================================
echo VoidChart Planner - diagnostics
echo exe : "%EXE%"
echo time: %date% %time%
echo ============================================================
echo.
echo Starting the app (a window should appear; wait 10-20s, then close it)...
echo Chromium stderr goes to electron-stderr.log
echo.

"%EXE%" --enable-logging=stderr --v=1 > "%~dp0electron-stderr.log" 2>&1
set "CODE=%ERRORLEVEL%"
echo exit=%CODE%
echo exit=%CODE%>> "%~dp0electron-stderr.log"

echo.
echo ============================================================
echo Diagnostic files - please send BOTH to the developer:
echo   startup log : %~dp0startup-log.txt
echo   chromium    : %~dp0electron-stderr.log
rem The startup log is named with Chinese characters; list it with: dir /b "%~dp0*.txt"
dir /b "%~dp0*.txt" 2>nul
echo   If no .txt here, check: %%LOCALAPPDATA%%\VoidChartPlanner\
echo ============================================================
echo.
echo If the window opened but is blank, take a screenshot and describe the red banner text.
pause
endlocal
