@echo off
rem NEON FAUNA: open index.html straight from the folder (file://) in a separate Chrome profile that is allowed to read the
rem hand-model files. Use start-server.bat instead if you can: it needs no special browser flags.
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" (echo Chrome not found. Edit this file and set CHROME to chrome.exe & pause & exit /b 1)
start "" "%CHROME%" --allow-file-access-from-files --user-data-dir="%TEMP%\neon-fauna-chrome" "file:///%~dp0index.html?camfile=1"
