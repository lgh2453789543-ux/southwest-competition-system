@echo off
cd /d "%~dp0"
where python >nul 2>&1
if errorlevel 1 (
    echo Python was not found. Install the project requirements before starting.
    pause
    exit /b 1
)
python "%~dp0start_local.py" %*
if errorlevel 1 pause
