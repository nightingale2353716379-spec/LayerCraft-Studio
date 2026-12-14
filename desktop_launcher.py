"""LayerCraft Studio 独立桌面软件启动器（编译为免 Python 环境的 LayerCraftStudio.exe）。

特性：
1. 免安装 Python、免配虚拟环境、免联网 pip，双击 LayerCraftStudio.exe 2 秒即启动；
2. 优先拉起 Edge / Chrome 的 --app 独立桌面软件窗口（无浏览器杂乱标签页，同时保留完整 GPU 加速与 PSD/ZIP 原生下载）；
3. 附带极简深色原生控制小窗（打开窗口 / 浏览器打开 / 检查更新 / 安全退出），关闭即释放端口，零残留进程；
4. 启动后静默检测 GitHub Releases 新版本，弹窗提示「检测到新版本，是否更新？」，支持保留用户 outputs/ 与 user_settings.json 一键热更新。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import webbrowser
from pathlib import Path


# PyInstaller --windowed 模式下 sys.stdout / sys.stderr 为 None，
# 必须先重定向到安全流，否则 Flask / Werkzeug 日志写 stderr 会导致服务线程静默崩溃！
class _SafeLogStream:
    def __init__(self, log_file: Path | None = None):
        self._log_file = log_file

    def write(self, s: str) -> int:
        if not s:
            return 0
        if self._log_file is not None:
            try:
                with open(self._log_file, "a", encoding="utf-8", errors="ignore") as fp:
                    fp.write(s)
            except Exception:
                pass
        return len(s)

    def flush(self) -> None:
        pass

    def isatty(self) -> bool:
        return False


def _app_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


if sys.stdout is None:
    sys.stdout = _SafeLogStream()
if sys.stderr is None:
    sys.stderr = _SafeLogStream(_app_dir() / "launcher_runtime.log")

from werkzeug.serving import make_server

import api_v1
import server


def _is_layercraft_running(port: int) -> bool:
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/projects", method="GET")
        with urllib.request.urlopen(req, timeout=0.8) as r:
            if r.status == 200:
                data = json.loads(r.read().decode("utf-8", errors="ignore"))
                return isinstance(data, dict) and "projects" in data
    except Exception:
        pass
    return False


def _find_free_port(start: int = 39590, end: int = 39620) -> int:
    for p in range(start, end + 1):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    return start


def _find_chromium_app_browser() -> str | None:
    """查找 Windows 系统自带 Edge 或已安装的 Chrome，用于以独立软件窗口模式 (--app) 启动工作台。"""
    candidates = [
        shutil.which("msedge"),
        shutil.which("chrome"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        str(Path(os.environ.get("LOCALAPPDATA", "")) / r"Google\Chrome\Application\chrome.exe"),
    ]
    for c in candidates:
        if c and Path(c).exists():
            return str(c)
    return None


def _open_standalone_window(url: str) -> bool:
    browser_exe = _find_chromium_app_browser()
    if browser_exe:
        try:
            subprocess.Popen(
                [browser_exe, f"--app={url}", "--window-size=1480,920"],
                creationflags=getattr(subprocess, "DETACHED_PROCESS", 0),
                close_fds=True,
            )
            return True
        except Exception:
            pass
    webbrowser.open(url)
    return False


def _run_gui_controller(port: int, httpd, auto_open: bool = True) -> None:
    import tkinter as tk
    from tkinter import messagebox, ttk

    url = f"http://127.0.0.1:{port}/"
    root = tk.Tk()
    root.title(f"LayerCraft Studio v{api_v1.APP_VERSION}")
    root.geometry("420x285")
    root.resizable(False, False)
    root.configure(bg="#171a1f")

    ico_path = server.RESOURCE_DIR / "static" / "img" / "logo.ico"
    if ico_path.exists():
        try:
            root.iconbitmap(default=str(ico_path))
        except Exception:
            pass

    # 居中显示小窗（不挡住主软件窗口）
    root.update_idletasks()
    sw, sh = root.winfo_screenwidth(), root.winfo_screenheight()
    root.geometry(f"+{max(20, sw - 455)}+{max(20, sh - 350)}")

    title_lbl = tk.Label(
        root,
        text="LayerCraft Studio",
        font=("Microsoft YaHei UI", 15, "bold"),
        fg="#f1f5f9",
        bg="#171a1f",
    )
    title_lbl.pack(pady=(16, 2))

    ver_lbl = tk.Label(
        root,
        text=f"v{api_v1.APP_VERSION} · 免环境独立版  |  ● 运行中 ({url})",
        font=("Microsoft YaHei UI", 9),
        fg="#34d399",
        bg="#171a1f",
    )
    ver_lbl.pack(pady=(0, 10))

    status_var = tk.StringVar(value="就绪：可随时最小化本窗口，关闭本窗口将安全退出后台服务。")
    status_lbl = tk.Label(
        root,
        textvariable=status_var,
        font=("Microsoft YaHei UI", 9),
        fg="#94a3b8",
        bg="#171a1f",
        wraplength=380,
        justify="center",
    )
    status_lbl.pack(pady=(0, 8))

    pb = ttk.Progressbar(root, length=360, mode="determinate", maximum=100)

    def _trigger_update(info: dict) -> None:
        dl_url = info.get("download_url") or ""
        ver = info.get("latest_version") or ""
        if not dl_url:
            webbrowser.open(info.get("html_url") or f"https://github.com/{api_v1.GITHUB_REPO}/releases")
            return
        pb.pack(pady=(0, 8))
        status_var.set(f"正在下载新版本 v{ver}，下载完毕会自动替换并重启...")

        def _req_apply():
            try:
                body = json.dumps({"download_url": dl_url, "version": ver}).encode("utf-8")
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/v1/update/apply",
                    data=body,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                urllib.request.urlopen(req, timeout=10).read()
            except Exception as exc:
                root.after(0, lambda: status_var.set(f"启动更新失败：{exc}"))
                return

            while True:
                time.sleep(0.5)
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/update/status", timeout=3) as r:
                        st = json.loads(r.read().decode("utf-8", errors="ignore"))
                    pct = int(st.get("progress") or 0)
                    msg = str(st.get("message") or "正在更新...")
                    root.after(0, lambda p=pct, m=msg: (pb.configure(value=p), status_var.set(m)))
                    if st.get("status") == "error":
                        break
                    if pct >= 100:
                        break
                except Exception:
                    break

        threading.Thread(target=_req_apply, daemon=True).start()

    def _check_update(manual: bool = False) -> None:
        if manual:
            status_var.set("正在连接 GitHub 检查新版本...")

        def _job():
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/update/check", timeout=8) as r:
                    info = json.loads(r.read().decode("utf-8", errors="ignore"))
            except Exception as exc:
                if manual:
                    root.after(0, lambda: (status_var.set("检查更新失败，请检查网络。"), messagebox.showwarning("检查更新", f"连接 GitHub 失败：{exc}")))
                return

            if not info.get("ok"):
                if manual:
                    err = info.get("error") or "未知网络错误"
                    root.after(0, lambda: (status_var.set("检查更新失败。"), messagebox.showwarning("检查更新", err)))
                return

            if info.get("has_update"):
                ver = info.get("latest_version")
                sz = info.get("asset_size_mb") or 0
                notes = (info.get("changelog") or "").strip()
                preview_notes = notes[:380] + ("..." if len(notes) > 380 else "")
                prompt = (
                    f"检测到新版本：v{ver}（当前 v{info.get('current_version')}）\n"
                    f"安装包体积：约 {sz} MB\n\n"
                    f"更新说明：\n{preview_notes}\n\n"
                    "是否立即自动下载并更新？\n（更新会自动保留您的全部工程 outputs 与 API 配置）"
                )

                def _ask():
                    status_var.set(f"🎉 发现新版本 v{ver}！")
                    if messagebox.askyesno("LayerCraft Studio · 检测到新版本", prompt):
                        _trigger_update(info)

                root.after(0, _ask)
            elif manual:
                root.after(0, lambda: (status_var.set(f"当前已是最新版本 v{info.get('current_version')}。"), messagebox.showinfo("检查更新", f"当前已是最新版本 (v{info.get('current_version')})！")))

        threading.Thread(target=_job, daemon=True).start()

    btn_frame = tk.Frame(root, bg="#171a1f")
    btn_frame.pack(pady=6)

    def _mk_btn(parent, text, cmd, bg="#262c36", fg="#f1f5f9", w=18):
        return tk.Button(
            parent,
            text=text,
            command=cmd,
            bg=bg,
            fg=fg,
            activebackground="#2d8a68",
            activeforeground="#ffffff",
            relief="flat",
            font=("Microsoft YaHei UI", 10, "bold"),
            width=w,
            height=2,
            cursor="hand2",
        )

    _mk_btn(btn_frame, "打开独立软件窗口", lambda: _open_standalone_window(url), bg="#2d8a68").grid(row=0, column=0, padx=6, pady=5)
    _mk_btn(btn_frame, "在默认浏览器打开", lambda: webbrowser.open(url)).grid(row=0, column=1, padx=6, pady=5)
    _mk_btn(btn_frame, "检查新版本", lambda: _check_update(manual=True)).grid(row=1, column=0, padx=6, pady=5)

    def _quit():
        status_var.set("正在安全关闭服务...")
        try:
            httpd.shutdown()
        except Exception:
            pass
        root.destroy()

    _mk_btn(btn_frame, "关闭并退出软件", _quit, bg="#7f1d1d").grid(row=1, column=1, padx=6, pady=5)

    root.protocol("WM_DELETE_WINDOW", _quit)
    if auto_open:
        root.after(350, lambda: _open_standalone_window(url))
    root.after(3200, lambda: _check_update(manual=False))
    root.mainloop()


def main() -> None:
    ap = argparse.ArgumentParser(description="LayerCraft Studio Standalone Desktop Launcher")
    ap.add_argument("--port", type=int, default=39590)
    ap.add_argument("--no-ui", action="store_true", help="无 GUI 控制台模式（用于自动化验收）")
    ap.add_argument("--no-browser", action="store_true", help="启动时不自动弹出浏览器窗口")
    args = ap.parse_args()

    # 若默认端口已有 LayerCraft Studio 实例运行，非 headless 模式下直接拉起窗口避免重复开服
    if not args.no_ui and _is_layercraft_running(args.port):
        if not args.no_browser:
            _open_standalone_window(f"http://127.0.0.1:{args.port}/")
        return

    port = _find_free_port(args.port, args.port + 30)
    server.ensure_official_templates_seeded()
    httpd = make_server("127.0.0.1", port, server.app, threaded=True)

    def _serve():
        try:
            httpd.serve_forever()
        except Exception:
            (_app_dir() / "launcher_error.log").write_text(traceback.format_exc(), encoding="utf-8")

    srv_thread = threading.Thread(target=_serve, daemon=True, name="lc-http-server")
    srv_thread.start()

    if args.no_ui:
        print(f"[LayerCraft Studio Desktop] Running on http://127.0.0.1:{port}/ (v{api_v1.APP_VERSION})", flush=True)
        try:
            while srv_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            httpd.shutdown()
        return

    _run_gui_controller(port, httpd, auto_open=not args.no_browser)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        err_log = _app_dir() / "launcher_error.log"
        err_log.write_text(traceback.format_exc(), encoding="utf-8")
        raise
