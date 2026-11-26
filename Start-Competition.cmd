@echo off
setlocal
cd /d "%~dp0"

set "BASE_PY="
where py >nul 2>&1
if not errorlevel 1 set "BASE_PY=py -3"
if defined BASE_PY (
    %BASE_PY% -c "import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
    if errorlevel 1 set "BASE_PY="
)
if not defined BASE_PY (
    where python >nul 2>&1
    if errorlevel 1 (
        echo Python 3.11 or newer was not found. Install Python, then run this file again.
        pause
        exit /b 1
    )
    set "BASE_PY=python"
    python -c "import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
    if errorlevel 1 (
        echo Python 3.11 or newer is required.
        pause
        exit /b 1
    )
)

if not exist ".venv\Scripts\python.exe" (
    echo Creating the project virtual environment...
    %BASE_PY% -m venv .venv
    if errorlevel 1 (
        echo Could not create .venv. Check that Python includes the venv module.
        pause
        exit /b 1
    )
)

if not exist ".venv\Scripts\python.exe" (
    echo The project virtual environment is incomplete. Remove .venv and run this file again.
    pause
    exit /b 1
)

set "NEED_INSTALL=0"
if not exist ".venv\requirements-installed.txt" set "NEED_INSTALL=1"
if "%NEED_INSTALL%"=="0" (
    fc /b "requirements.txt" ".venv\requirements-installed.txt" >nul
    if errorlevel 1 set "NEED_INSTALL=1"
)
if "%NEED_INSTALL%"=="1" goto install_dependencies
goto launch_app

:install_dependencies
echo Installing or updating project dependencies...
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
    echo Dependency installation failed. Check your internet connection and try again.
    pause
    exit /b 1
)
copy /y "requirements.txt" ".venv\requirements-installed.txt" >nul

:launch_app
set "APP_ENV=development"
".venv\Scripts\python.exe" start_local.py %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" pause
exit /b %RESULT%
