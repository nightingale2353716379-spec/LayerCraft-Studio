@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo ============================================================
echo   LayerCraft Studio - 独立运行启动器 (Python 3.10+ 全版本兼容)
echo ============================================================

set "PY_EXE="
if exist ".venv\Scripts\python.exe" set "PY_EXE=.venv\Scripts\python.exe"
if not defined PY_EXE if exist "..\see-through-fast\.venv\Scripts\python.exe" set "PY_EXE=..\see-through-fast\.venv\Scripts\python.exe"

if not defined PY_EXE (
    set "SYS_PY="
    python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
    if not errorlevel 1 set "SYS_PY=python"

    if not defined SYS_PY (
        py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
        if not errorlevel 1 set "SYS_PY=py -3"
    )

    if not defined SYS_PY (
        for %%V in (313 312 311 310) do (
            if not defined SYS_PY if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe" (
                set "SYS_PY=%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe"
            )
            if not defined SYS_PY if exist "C:\Python%%V\python.exe" (
                set "SYS_PY=C:\Python%%V\python.exe"
            )
        )
    )

    if not defined SYS_PY (
        echo.
        echo [错误] 未检测到可用的 Python 3.10+ 环境（已跳过微软商店占位符）。
        echo 请前往 https://www.python.org/downloads/ 下载安装 Python 3.10~3.13，
        echo 安装界面务必勾选 "Add python.exe to PATH"，装好后重新双击本脚本即可！
        echo.
        pause
        exit /b 1
    )

    echo [1/3] 首次运行：正在创建独立虚拟环境 .venv ...
    !SYS_PY! -m venv .venv
    if errorlevel 1 (
        echo [错误] 创建虚拟环境 .venv 失败，请确认 Python 安装完整。
        pause
        exit /b 1
    )
    set "PY_EXE=.venv\Scripts\python.exe"
)

echo [2/3] 检查运行依赖...
"%PY_EXE%" -c "import flask, PIL, numpy, cv2, psd_tools" >nul 2>nul
if errorlevel 1 (
    echo 正在安装依赖包 (requirements.txt)...
    "%PY_EXE%" -m pip install --upgrade pip >nul 2>nul
    "%PY_EXE%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
    if errorlevel 1 (
        "%PY_EXE%" -m pip install -r requirements.txt
    )
    "%PY_EXE%" -c "import flask, PIL, numpy, cv2, psd_tools" >nul 2>nul
    if errorlevel 1 (
        echo [错误] 依赖安装失败，请检查网络连接后重试。
        pause
        exit /b 1
    )
)

if not defined PORT set "PORT=39590"
if not "%~1"=="" set "PORT=%~1"
echo [3/3] 正在启动 LayerCraft Studio (http://127.0.0.1:%PORT%/) ...
if not defined LC_NO_BROWSER (
    start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:%PORT%/"
)
"%PY_EXE%" server.py --host 127.0.0.1 --port %PORT%
pause
