@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================================
echo   LayerCraft Studio · 独立运行启动器 (无需任何外部 AI 客户端)
echo ============================================================

set "PY_EXE="
if exist ".venv\Scripts\python.exe" set "PY_EXE=.venv\Scripts\python.exe"
if not defined PY_EXE if exist "..\see-through-fast\.venv\Scripts\python.exe" set "PY_EXE=..\see-through-fast\.venv\Scripts\python.exe"

if not defined PY_EXE (
    where python >nul 2>nul
    if errorlevel 1 (
        echo [错误] 未检测到 Python 3.10+，请先安装 Python 并勾选 Add to PATH。
        pause
        exit /b 1
    )
    echo [1/3] 首次运行：正在创建独立虚拟环境 .venv ...
    python -m venv .venv
    set "PY_EXE=.venv\Scripts\python.exe"
)

echo [2/3] 检查运行依赖...
"%PY_EXE%" -c "import flask, PIL, numpy, cv2, psd_tools" >nul 2>nul
if errorlevel 1 (
    echo 正在安装依赖包 (requirements.txt)...
    "%PY_EXE%" -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
    if errorlevel 1 (
        "%PY_EXE%" -m pip install -r requirements.txt
    )
)

set "PORT=39590"
echo [3/3] 正在启动 LayerCraft Studio (http://127.0.0.1:%PORT%/) ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:%PORT%/"
"%PY_EXE%" server.py --host 127.0.0.1 --port %PORT%
pause
