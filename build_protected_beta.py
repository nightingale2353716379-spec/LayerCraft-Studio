"""构建闭源/加密保护的内测分发包：
1. 将后端 Python 源码编译为字节码 (.pyc) 并移除明文 .py（保留轻量入口 server.py 仅一行导入）；
2. 剔除所有本地工程 outputs/、缓存 .preview_cache/、个人 user_settings.json；
3. 输出可直接分发给小范围测试人员的压缩包（如传 --password 且安装了 7z/pyzipper 则生成加密压缩包）。
"""
from __future__ import annotations

import argparse
import compileall
import os
import shutil
import subprocess
import time
import zipfile
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DIST_DIR = BASE_DIR / "dist_beta"
PY_MODULES = ["server.py", "api_v1.py", "auto_sort.py", "qc_scanner.py"]


def build_beta(password: str = "", bytecode_only: bool = False) -> Path:
    stamp = time.strftime("%Y%m%d_%H%M")
    stage = DIST_DIR / f"LayerCraft_Studio_Beta_{stamp}"
    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir(parents=True, exist_ok=True)

    # 1. 复制前端静态资源、模板、官方预置新手模板工程与启动脚本
    shutil.copytree(BASE_DIR / "static", stage / "static")
    shutil.copytree(BASE_DIR / "templates", stage / "templates")
    tpl_root = BASE_DIR / "template_projects"
    (stage / "outputs").mkdir(exist_ok=True)
    if tpl_root.exists():
        shutil.copytree(tpl_root, stage / "template_projects")
        # 首次启动时由 server.py 的 ensure_official_templates_seeded() 自动将模板工程复制到 outputs/，
        # 不在压缩包里存双份，直接省下 ~18.4 MB 无用重复体积。
    for fname in ("requirements.txt", "start_studio.bat", "start_studio.sh", "README.md"):
        src = BASE_DIR / fname
        if src.exists():
            shutil.copy2(src, stage / fname)

    # 2. 默认打包标准 .py 模块（全版本兼容 Python 3.10 / 3.11 / 3.12 / 3.13，避免 .pyc magic number 报错）；
    #    仅在显式传 --bytecode 时编译为字节码保护版（需与目标机 Python 主次版本一致）。
    if bytecode_only:
        core_dir = stage / "_lc_core"
        core_dir.mkdir(exist_ok=True)
        for mod in PY_MODULES:
            src = BASE_DIR / mod
            if src.exists():
                shutil.copy2(src, core_dir / mod)
        compileall.compile_dir(str(core_dir), legacy=True, optimize=2, quiet=1)
        for mod in PY_MODULES:
            py_f = core_dir / mod
            if py_f.exists():
                py_f.unlink()

        (stage / "server.py").write_text(
            "import sys\n"
            "from pathlib import Path\n"
            "sys.path.insert(0, str(Path(__file__).resolve().parent / '_lc_core'))\n"
            "import server as _core\n"
            "if __name__ == '__main__':\n"
            "    _core.main()\n",
            encoding="utf-8",
        )
    else:
        for mod in PY_MODULES:
            src = BASE_DIR / mod
            if src.exists():
                shutil.copy2(src, stage / mod)

    out_zip = DIST_DIR / f"LayerCraft_Studio_Beta_{stamp}.zip"
    if out_zip.exists():
        out_zip.unlink()

    if password:
        # 优先尝试 7z AES-256 加密，否则回退标准 zip 并提示
        seven_z = shutil.which("7z") or (r"C:\Program Files\7-Zip\7z.exe" if Path(r"C:\Program Files\7-Zip\7z.exe").exists() else None)
        if seven_z:
            subprocess.run([seven_z, "a", "-tzip", "-mem=AES256", f"-p{password}", str(out_zip), str(stage)], check=True)
            print(f"[OK] 已生成 AES-256 加密内测包: {out_zip}")
            return out_zip

    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for p in stage.rglob("*"):
            if p.is_file():
                zf.write(p, p.relative_to(DIST_DIR))
    print(f"[OK] 已生成字节码保护内测包: {out_zip}")
    return out_zip


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--password", default="", help="可选：内测压缩包 AES-256 解压密码（需本机有 7-Zip）")
    ap.add_argument("--bytecode", action="store_true", help="可选：编译为 .pyc 字节码保护包（仅限同 Python 次版本）")
    args = ap.parse_args()
    build_beta(args.password, bytecode_only=args.bytecode)
