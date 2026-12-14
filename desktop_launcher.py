"""LayerCraft Studio 单窗口原生桌面软件启动器（编译为免 Python 环境的 LayerCraftStudio.exe）。

特性：
1. 免安装 Python、免配虚拟环境、免联网 pip，双击 LayerCraftStudio.exe 仅弹出 1 个独立桌面软件大窗（彻底取消旧版额外小控制窗）；
2. 基于 Windows 原生 Edge WebView2 内核（pywebview），支持持久化用户数据与文件下载，关闭窗口即彻底退出后台服务，零残留；
3. 每次启动始终默认进入 PS 风格主页 (#home)，完整持久化读取 user_settings.json 偏好设置；
4. 自动检测 GitHub 新版本并直接在软件顶部横幅提醒「发现新版本 · 应用内下载安装」（保留 outputs/ 与 user_settings.json 热更新）。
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


def _find_free_port(start: int = 39590, end: int = 39630) -> int:
    for p in range(start, end + 1):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    return start


def _find_chromium_app_browser() -> str | None:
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


def _launch_fallback_browser_and_wait(url: str, httpd) -> None:
    """仅当极老系统缺少 WebView2 时降级使用 Edge --app 独立窗口并等待其关闭。"""
    browser_exe = _find_chromium_app_browser()
    if browser_exe:
        profile_dir = _app_dir() / ".webview_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        proc = subprocess.Popen(
            [
                browser_exe,
                f"--app={url}",
                "--window-size=1480,920",
                f"--user-data-dir={profile_dir}",
            ],
            close_fds=True,
        )
        proc.wait()
        try:
            httpd.shutdown()
        except Exception:
            pass
        return
    webbrowser.open(url)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        httpd.shutdown()


def _run_native_single_window(port: int, httpd) -> None:
    url = f"http://127.0.0.1:{port}/#home"
    try:
        import webview

        profile_dir = _app_dir() / ".webview_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        try:
            webview.settings["ALLOW_DOWNLOADS"] = True
        except Exception:
            pass

        win = webview.create_window(
            f"LayerCraft Studio v{api_v1.APP_VERSION}",
            url=url,
            width=1480,
            height=920,
            min_size=(1024, 680),
            background_color="#171a1f",
            text_select=True,
        )

        def _on_closed():
            try:
                httpd.shutdown()
            except Exception:
                pass

        win.events.closed += _on_closed
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=str(profile_dir),
            debug=False,
        )
    except Exception:
        (_app_dir() / "launcher_webview_fallback.log").write_text(traceback.format_exc(), encoding="utf-8")
        _launch_fallback_browser_and_wait(url, httpd)
    finally:
        try:
            httpd.shutdown()
        except Exception:
            pass


def main() -> None:
    ap = argparse.ArgumentParser(description="LayerCraft Studio Standalone Desktop App")
    ap.add_argument("--port", type=int, default=39590)
    ap.add_argument("--no-ui", action="store_true", help="无窗口服务模式（用于自动化验收）")
    args = ap.parse_args()

    port = _find_free_port(args.port, args.port + 40)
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
        try:
            while srv_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            httpd.shutdown()
        return

    _run_native_single_window(port, httpd)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        (_app_dir() / "launcher_error.log").write_text(traceback.format_exc(), encoding="utf-8")
        raise
