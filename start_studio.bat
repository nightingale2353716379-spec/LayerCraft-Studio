@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ============================================================
echo   LayerCraft Studio - Independent Launcher (Python 3.10+)
echo ============================================================

set "PY_EXE="
if exist ".venv\Scripts\python.exe" set "PY_EXE=.venv\Scripts\python.exe"
if not defined PY_EXE if exist "..\see-through-fast\.venv\Scripts\python.exe" set "PY_EXE=..\see-through-fast\.venv\Scripts\python.exe"
if defined PY_EXE goto :check_deps

set "SYS_PY="
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
if not errorlevel 1 set "SYS_PY=python"
if defined SYS_PY goto :create_venv

py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
if not errorlevel 1 set "SYS_PY=py -3"
if defined SYS_PY goto :create_venv

for %%V in (313 312 311 310) do (
    if not defined SYS_PY if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe" set "SYS_PY=%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe"
    if not defined SYS_PY if exist "C:\Python%%V\python.exe" set "SYS_PY=C:\Python%%V\python.exe"
)
if not defined SYS_PY goto :err_no_python

:create_venv
echo [1/3] Creating local .venv ...
!SYS_PY! -m venv .venv
if errorlevel 1 goto :err_venv
set "PY_EXE=.venv\Scripts\python.exe"

:check_deps
echo [2/3] Checking Python packages ...
"%PY_EXE%" -c "import flask, PIL, numpy, cv2, psd_tools" >nul 2>nul
if not errorlevel 1 goto :launch

echo Installing packages from requirements.txt ...
"%PY_EXE%" -m pip install --upgrade pip >nul 2>nul
"%PY_EXE%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
if errorlevel 1 "%PY_EXE%" -m pip install -r requirements.txt
"%PY_EXE%" -c "import flask, PIL, numpy, cv2, psd_tools" >nul 2>nul
if errorlevel 1 goto :err_pip

:launch
if not defined PORT set "PORT=39590"
if not "%~1"=="" set "PORT=%~1"
echo [3/3] Starting LayerCraft Studio at http://127.0.0.1:%PORT%/ ...
if not defined LC_NO_BROWSER start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:%PORT%/"
"%PY_EXE%" server.py --host 127.0.0.1 --port %PORT%
pause
exit /b 0

:err_no_python
echo.
echo [ERROR] Python 3.10+ not found on this PC (Windows Store stub skipped).
echo Tip: Download the zero-install LayerCraftStudio.exe Portable edition from GitHub Releases,
echo      OR install Python 3.10-3.13 from https://www.python.org/downloads/ (check "Add to PATH").
echo.
pause
exit /b 1

:err_venv
echo.
echo [ERROR] Failed to create .venv. Please check your Python installation.
echo.
pause
exit /b 1

:err_pip
echo.
echo [ERROR] Failed to install dependencies. Please check your network and retry.
echo.
pause
exit /b 1
