@echo off
chcp 936 >nul 2>&1
setlocal EnableDelayedExpansion

rem ============================================================
rem  VoiceStudio - Windows Launcher
rem  Double-click to start: check deps -> start backend -> open browser
rem ============================================================

cd /d "%~dp0"

set "APP_TITLE=VoiceStudio"
set "BACKEND_PORT=5023"
set "EXTERNAL_HOST=100.93.80.112"
set "BACKEND_URL=http://127.0.0.1:%BACKEND_PORT%"
set "OMNIVOICE_PORT=%BACKEND_PORT%"
set "OMNIVOICE_BIND_HOST=0.0.0.0"
set "OMNIVOICE_EXTERNAL_HOST=%EXTERNAL_HOST%"
set "LOG_DIR=%LOCALAPPDATA%\VoiceStudio"
set "LOG_FILE=%LOG_DIR%\run.log"

if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"

rem --- Clear previous logs on every start (launcher log + backend runtime log) ---
if exist "%LOG_FILE%" del /f /q "%LOG_FILE%" >nul 2>&1
if exist "%LOG_FILE%.err" del /f /q "%LOG_FILE%.err" >nul 2>&1
set "BACKEND_DATA_DIR=%OMNIVOICE_DATA_DIR%"
if not defined BACKEND_DATA_DIR if defined APPDATA set "BACKEND_DATA_DIR=%APPDATA%\OmniVoice"
if defined BACKEND_DATA_DIR (
    for %%F in (
        "%BACKEND_DATA_DIR%\omnivoice.log"
        "%BACKEND_DATA_DIR%\omnivoice.log.1"
        "%BACKEND_DATA_DIR%\omnivoice.log.2"
        "%BACKEND_DATA_DIR%\omnivoice.log.3"
        "%BACKEND_DATA_DIR%\crash_log.txt"
    ) do (
        if exist "%%~F" del /f /q "%%~F" >nul 2>&1
    )
)

echo.
echo ============================================
echo   Starting %APP_TITLE%...
echo ============================================
echo.

rem --- Reuse an already-running (or still booting) VoiceStudio backend ---
rem     /startup/progress answers 200 from the moment the socket binds, even
rem     while the deferred startup phases run. /system/info is gated behind
rem     that startup (503), so probing it made a healthy boot look like an
rem     outage in the backend access log.
powershell -NoProfile -Command "try { $j = (Invoke-WebRequest -Uri '%BACKEND_URL%/startup/progress' -UseBasicParsing -TimeoutSec 3).Content | ConvertFrom-Json; if ($j.status -eq 'ready' -and $j.app_version) { exit 0 }; if ($j.status -eq 'starting') { exit 3 } } catch { }; exit 1" >nul 2>&1
if errorlevel 3 goto wait_backend_ready
if not errorlevel 1 (
    echo [INFO] Backend already running on port %BACKEND_PORT%.
    start "" "%BACKEND_URL%"
    echo.
    echo ============================================
    echo   %APP_TITLE% is running!
    echo   对外提供服务 socket: %EXTERNAL_HOST%:%BACKEND_PORT%
    echo   Frontend URL: %BACKEND_URL%
    echo   Backend log:  %LOG_FILE%
    echo   This window stays open; close it to hide this info.
    echo ============================================
    echo.
    goto keep_alive
)

rem --- Fail fast if another program owns the port ---
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %BACKEND_PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>&1
if not errorlevel 1 (
    echo [ERROR] Port %BACKEND_PORT% is already used by another program.
    echo         Close it, or change ports.backend in config\app.json and BACKEND_PORT here.
    echo.
    pause
    exit /b 1
)

rem --- Check uv ---
where uv >nul 2>nul
if errorlevel 1 (
    echo [ERROR] uv not found. Please install uv first:
    echo         https://docs.astral.sh/uv/getting-started/installation/
    echo.
    pause
    exit /b 1
)

rem --- Check node (for building web UI) ---
where node >nul 2>nul
if errorlevel 1 (
    echo [WARN] node.js not found, skipping web UI build check.
    echo        If the UI does not load, install Node.js and re-run.
    echo.
)

rem --- Check bun (JavaScript package runner) ---
where bun >nul 2>nul
if errorlevel 1 (
    echo [WARN] bun not found, skipping web UI build check.
    echo        If the UI does not load, install bun: https://bun.sh
    echo.
)

rem --- Check Python virtual environment ---
if not exist ".venv\Scripts\python.exe" (
    echo [INFO] Virtual environment not found, installing Python deps...
    uv sync --locked
    if errorlevel 1 (
        echo [ERROR] Failed to install Python dependencies. Check your network.
        echo        You can run manually: uv sync --locked
        echo.
        pause
        exit /b 1
    )
)

rem --- Build web UI if missing ---
where node >nul 2>nul
if errorlevel 1 goto skip_build
where bun >nul 2>nul
if errorlevel 1 goto skip_build
if exist "frontend\dist\index.html" goto skip_build
echo [INFO] Building web UI (first run may take a few minutes)...
if not exist "node_modules" (
    call bun install --frozen-lockfile
)
call bun run --cwd electron build:web >> "%LOG_FILE%" 2>&1
if exist "frontend\dist\index.html" (
    echo [INFO] Web UI build complete.
) else (
    echo [WARN] Web UI build failed.
)
:skip_build

rem --- Start backend ---
echo [INFO] Starting backend on port %BACKEND_PORT%...
echo        Log file: %LOG_FILE%
echo.

rem --- Backend runs in its own VISIBLE console so logs/errors are readable;
rem     Tee-Object keeps the same log file the launcher reports below. ---
rem     Launching .venv\Scripts\python.exe directly instead of "uv run
rem     --no-sync" skips uv's project discovery/resolution on every start
rem     (the venv is guaranteed to exist by the check above). The window
rem     inherits chcp 936, so [Console]::OutputEncoding=UTF8 keeps every
rem     non-ASCII log line readable here and in %LOG_FILE%.
start "%APP_TITLE% Backend" powershell -NoExit -NoProfile -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; .\.venv\Scripts\python.exe -m uvicorn main:app --app-dir backend --host 0.0.0.0 --port %BACKEND_PORT% 2>&1 | Tee-Object -FilePath '%LOG_FILE%'"

rem --- Wait for backend to be ready ---
rem     ONE PowerShell process polls /startup/progress every 300 ms instead of
rem     spawning a fresh interpreter for every 2 s cycle: each spawn cost ~1 s
rem     on top of the sleep, so a healthy boot sat seconds past readiness
rem     before the browser opened. Exit codes unchanged (0 ready / 1 timeout /
rem     2 failed) and the budget stays 120 s.
:wait_backend_ready
echo [INFO] Waiting for backend...
powershell -NoProfile -Command "$u='%BACKEND_URL%/startup/progress'; $dl=(Get-Date).AddSeconds(120); while($true){ try { $r=Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 2; $j=$r.Content|ConvertFrom-Json; if($j.status -eq 'ready' -and $j.app_version){ exit 0 }; if($j.status -eq 'failed'){ Write-Host ('[ERROR] Backend startup failed at step: ' + $j.step); Write-Host ('        ' + $j.error.message); exit 2 } } catch {}; if((Get-Date) -gt $dl){ exit 1 }; Start-Sleep -Milliseconds 300 }"
if errorlevel 2 (
    echo.
    echo [ERROR] Backend startup failed. See the message above or %LOG_FILE%.
    echo.
    pause
    exit /b 1
)
if errorlevel 1 (
    echo.
    echo [ERROR] Backend did not start within 120 seconds.
    echo        Check log: %LOG_FILE%
    echo.
    pause
    exit /b 1
)

echo [INFO] Backend is ready.
echo.

rem --- Open browser ---
echo [INFO] Opening browser: %BACKEND_URL%
start "" "%BACKEND_URL%"

echo.
echo ============================================
echo   %APP_TITLE% is running!
echo   对外提供服务 socket: %EXTERNAL_HOST%:%BACKEND_PORT%
echo   Frontend URL: %BACKEND_URL%
echo   Backend logs: "%APP_TITLE% Backend" window (also in %LOG_FILE%)
echo   This window stays open; close the "%APP_TITLE% Backend" window or press Ctrl+C there to stop.
echo ============================================
echo.

rem --- Keep alive until user closes ---
:keep_alive
timeout /t 5 /nobreak >nul
goto keep_alive
