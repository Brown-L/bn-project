@echo off
rem NEON FAUNA: serve this folder on http://localhost:8000 (needed for the camera: file:// cannot load the hand model).
rem Needs Python. Close this window to stop the server.
cd /d "%~dp0"
echo NEON FAUNA local server: http://localhost:8000/index.html  (close this window to stop)
start "" http://localhost:8000/index.html
where py >nul 2>nul && (py -m http.server 8000) || (python -m http.server 8000)
