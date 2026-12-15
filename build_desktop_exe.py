"""构建 Windows 免环境、免安装绿色桌面版（LayerCraftStudio.exe）：
- 内置完整 Python 运行时与全部依赖（Flask / Pillow / NumPy / OpenCV / psd-tools）；
- 解压后双击 LayerCraftStudio.exe 即可直接以独立桌面窗口打开，彻底无需安装 Python 或联网 pip；
- 同步打入官方内置 16 层 4K「模板工程」与图标 logo.ico；
- 最终输出可直接分发至 QQ 群 / GitHub Releases 的单份绿色压缩包。
"""
from __future__ import annotations

import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DIST_DIR = BASE_DIR / "dist_desktop"
BUILD_WORK = BASE_DIR / "_pyinstaller_build"


def build_desktop_portable() -> Path:
    import api_v1

    ver = api_v1.APP_VERSION
    if BUILD_WORK.exists():
        shutil.rmtree(BUILD_WORK, ignore_errors=True)
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    stage_dist = BUILD_WORK / "dist"
    stage_dist.mkdir(parents=True, exist_ok=True)

    ico = BASE_DIR / "static" / "img" / "logo.ico"
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onedir",
        "--windowed",
        "--name",
        "LayerCraftStudio",
        "--distpath",
        str(stage_dist),
        "--workpath",
        str(BUILD_WORK),
        "--specpath",
        str(BUILD_WORK),
        "--hidden-import",
        "api_v1",
        "--hidden-import",
        "auto_sort",
        "--hidden-import",
        "qc_scanner",
        "--hidden-import",
        "server",
        "--hidden-import",
        "mcp_server",
        "--hidden-import",
        "spine42_exporter",
        "--hidden-import",
        "fx_alpha_studio",
        "--hidden-import",
        "psd_tools",
        "--hidden-import",
        "psd_tools.api.layers",
        "--hidden-import",
        "psd_tools.constants",
        "--hidden-import",
        "cv2",
        "--hidden-import",
        "webview",
        "--hidden-import",
        "webview.platforms.edgechromium",
        "--hidden-import",
        "webview.platforms.winforms",
        "--collect-all",
        "webview",
        "--collect-all",
        "clr_loader",
        "--collect-all",
        "pythonnet",
        "--collect-submodules",
        "psd_tools",
        # 剔除与本工作台无关的重型开发/科学计算库，保持绿色包极速小巧
        "--exclude-module",
        "torch",
        "--exclude-module",
        "torchvision",
        "--exclude-module",
        "torchaudio",
        "--exclude-module",
        "scipy",
        "--exclude-module",
        "matplotlib",
        "--exclude-module",
        "pandas",
        "--exclude-module",
        "sklearn",
        "--exclude-module",
        "IPython",
        "--exclude-module",
        "pytest",
        "--exclude-module",
        "playwright",
        "--exclude-module",
        "PyQt5",
        "--exclude-module",
        "PyQt6",
        "--exclude-module",
        "PySide6",
        "--exclude-module",
        "cv2.data",
    ]
    if ico.exists():
        cmd += ["--icon", str(ico)]
    cmd.append(str(BASE_DIR / "desktop_launcher.py"))

    print("[1/4] 正在调用 PyInstaller 编译 LayerCraftStudio.exe ...")
    subprocess.run(cmd, cwd=str(BASE_DIR), check=True)

    app_out = stage_dist / "LayerCraftStudio"
    if not (app_out / "LayerCraftStudio.exe").exists():
        raise RuntimeError("PyInstaller 未生成 LayerCraftStudio.exe")

    print("[2/4] 复制前端资源、官方模板工程与使用说明 ...")
    shutil.copytree(BASE_DIR / "static", app_out / "static")
    shutil.copytree(BASE_DIR / "templates", app_out / "templates")
    tpl_root = BASE_DIR / "template_projects"
    if tpl_root.exists():
        shutil.copytree(tpl_root, app_out / "template_projects")
    (app_out / "outputs").mkdir(exist_ok=True)
    if (BASE_DIR / "README.md").exists():
        shutil.copy2(BASE_DIR / "README.md", app_out / "README.md")
    (app_out / "双击说明.txt").write_text(
        f"LayerCraft Studio v{ver}（Windows 免环境绿色独立版）\r\n"
        "==================================================\r\n"
        "1. 无需安装 Python，无需联网配置环境；\r\n"
        "2. 直接双击 LayerCraftStudio.exe 即可自动打开独立工作台窗口；\r\n"
        "3. 首次打开自动自带 16 层 4K「模板工程」，离线可直接体验 3D 展开/独显/精修/导出 PSD；\r\n"
        "4. 如需使用 AI 自动规划与拆层，点右上角「设置 -> 开放 API」填入自己的 API Key（仅加密存于本机）；\r\n"
        "5. 软件启动时会自动检测 GitHub 新版本，一键更新时会自动保留你的 outputs 工程和全部设置。\r\n",
        encoding="utf-8",
    )

    # 打包成单份 Portable ZIP
    zip_name = f"LayerCraft_Studio_v{ver}_Win64_Portable.zip"
    zip_path = DIST_DIR / zip_name
    print(f"[3/4] 正在打包绿色压缩包：{zip_name} ...")
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for p in app_out.rglob("*"):
            if p.is_file():
                zf.write(p, p.relative_to(stage_dist))

    size_mb = zip_path.stat().st_size / (1024 * 1024)
    print(f"[4/4] 完成！免环境绿色独立版：{zip_path} ({size_mb:.2f} MB)")
    shutil.rmtree(BUILD_WORK, ignore_errors=True)
    return zip_path


if __name__ == "__main__":
    build_desktop_portable()
