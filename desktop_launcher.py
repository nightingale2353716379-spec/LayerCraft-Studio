"""LayerCraft Studio 单窗口原生桌面软件启动器（编译为免 Python 环境的 LayerCraftStudio.exe）。

特性：
1. 免安装 Python、免配虚拟环境、免联网 pip，双击 LayerCraftStudio.exe 仅弹出 1 个独立桌面软件大窗（彻底取消旧版额外小控制窗）；
2. 基于 Windows 原生 Edge WebView2 内核（pywebview），支持持久化用户数据与文件下载，关闭窗口即彻底退出后台服务，零残留；
3. 每次启动始终默认进入 PS 风格主页 (#home)，完整持久化读取 user_settings.json 偏好设置；
4. 自动检测 GitHub 新版本并直接在软件顶部横幅提醒「发现新版本 · 应用内下载安装」（保留 outputs/ 与 user_settings.json 热更新）。
"""
from __future__ import annotations

import argparse
import base64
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


def _read_app_version_fast() -> str:
    """免重型依赖极速读取版本号，避免窗口创建前卡黑屏。"""
    try:
        import api_v1
        return str(getattr(api_v1, "APP_VERSION", "0.2.0-beta"))
    except Exception:
        return "0.2.0-beta"


def _load_logo_data_uri() -> str:
    candidates = [
        _app_dir() / "static" / "img" / "logo.png",
        _app_dir() / "_internal" / "static" / "img" / "logo.png",
    ]
    for p in candidates:
        if p.exists():
            try:
                b64 = base64.b64encode(p.read_bytes()).decode("ascii")
                return f"data:image/png;base64,{b64}"
            except Exception:
                pass
    return ""


def _build_splash_html(version: str) -> str:
    logo_uri = _load_logo_data_uri()
    logo_tag = (
        f'<img src="{logo_uri}" alt="LayerCraft Studio" '
        'style="width:68px;height:68px;border-radius:16px;box-shadow:0 10px 30px rgba(62,163,125,0.28);border:1px solid rgba(255,255,255,0.12);" />'
        if logo_uri
        else '<div style="width:68px;height:68px;border-radius:16px;background:linear-gradient(135deg,#3ea37d,#1e7e57);display:grid;place-items:center;font-size:28px;font-weight:800;color:#fff;box-shadow:0 10px 30px rgba(62,163,125,0.3);">L</div>'
    )
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  html, body {{
    width: 100%; height: 100%; overflow: hidden;
    background: #12151b;
    background-image: radial-gradient(ellipse 65% 55% at 50% 40%, rgba(62,163,125,0.14), transparent 65%);
    color: #eef1f6;
    font-family: "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    user-select: none; -webkit-font-smoothing: antialiased;
  }}
  .card {{
    display: flex; flex-direction: column; align-items: center; gap: 14px;
    padding: 28px 36px; text-align: center;
  }}
  .title-row {{
    display: flex; align-items: center; gap: 8px;
  }}
  .title {{
    font-size: 22px; font-weight: 800; letter-spacing: -0.02em; color: #f8fafc;
  }}
  .ver {{
    font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px;
    background: rgba(62,163,125,0.18); color: #6ee7b7; border: 1px solid rgba(62,163,125,0.38);
  }}
  .sub {{
    font-size: 12.5px; color: #8c96a8; margin-top: -6px;
  }}
  .bar-track {{
    width: 248px; height: 4px; border-radius: 999px; margin-top: 8px;
    background: rgba(255,255,255,0.08); overflow: hidden; position: relative;
  }}
  .bar-fill {{
    height: 100%; width: 18%; border-radius: 999px;
    background: linear-gradient(90deg, #2d8a68, #34d399, #6ee7b7);
    transition: width 0.35s cubic-bezier(0.22, 1, 0.36, 1);
  }}
  .stage {{
    font-size: 12px; color: #9aa5b8; min-height: 18px; letter-spacing: 0.01em;
  }}
  .foot {{
    position: fixed; bottom: 22px; left: 0; right: 0; text-align: center;
    font-size: 11px; color: #596273;
  }}
</style>
</head>
<body>
  <div class="card">
    {logo_tag}
    <div class="title-row">
      <span class="title">LayerCraft Studio</span>
      <span class="ver">v{version}</span>
    </div>
    <div class="sub">4K / 5K 二次元商业级拆图、精修与特效工坊</div>
    <div class="bar-track"><div id="spBar" class="bar-fill"></div></div>
    <div id="spStage" class="stage">正在初始化桌面图形窗口...</div>
  </div>
  <div class="foot">作者：夜莺Night · 交流群 1126290785</div>
  <script>
    window.__setSplash = function(pct, msg) {{
      var b = document.getElementById('spBar');
      var s = document.getElementById('spStage');
      if (b) b.style.width = Math.max(8, Math.min(100, pct)) + '%';
      if (s && msg) s.textContent = msg;
    }};
  </script>
</body>
</html>"""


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


def _start_backend_server(port: int, progress_cb=None):
    """按阶段延迟加载图像处理与 Flask 服务，并在启动界面实时汇报进度。"""
    if progress_cb:
        progress_cb(42, "正在载入本地 5K 图像处理引擎...")
    from werkzeug.serving import make_server
    import server

    if progress_cb:
        progress_cb(72, "正在校验官方模板工程与本地服务...")
    server.ensure_official_templates_seeded()
    httpd = make_server("127.0.0.1", port, server.app, threaded=True)

    def _serve():
        try:
            httpd.serve_forever()
        except Exception:
            (_app_dir() / "launcher_error.log").write_text(traceback.format_exc(), encoding="utf-8")

    srv_thread = threading.Thread(target=_serve, daemon=True, name="lc-http-server")
    srv_thread.start()

    # 等待本地端口就绪
    health_url = f"http://127.0.0.1:{port}/api/v1/health"
    for _ in range(40):
        try:
            with urllib.request.urlopen(health_url, timeout=0.4) as resp:
                if resp.status == 200:
                    break
        except Exception:
            time.sleep(0.08)

    if progress_cb:
        progress_cb(90, "本地服务已就绪，正在进入工作台...")
    return httpd, srv_thread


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


def _run_native_single_window(port: int) -> None:
    url = f"http://127.0.0.1:{port}/#home"
    version = _read_app_version_fast()
    httpd_holder = {"httpd": None}

    try:
        import webview

        profile_dir = _app_dir() / ".webview_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        try:
            webview.settings["ALLOW_DOWNLOADS"] = True
        except Exception:
            pass

        win = webview.create_window(
            f"LayerCraft Studio v{version}",
            html=_build_splash_html(version),
            width=1480,
            height=920,
            min_size=(1024, 680),
            background_color="#12151b",
            text_select=True,
        )

        def _on_closed():
            h = httpd_holder.get("httpd")
            if h is not None:
                try:
                    h.shutdown()
                except Exception:
                    pass

        win.events.closed += _on_closed

        def _boot_in_background(window):
            def _update_splash(pct: int, msg: str):
                try:
                    window.evaluate_js(f"window.__setSplash && window.__setSplash({int(pct)}, {json.dumps(msg)})")
                except Exception:
                    pass

            try:
                _update_splash(26, "正在初始化图形加速与运行环境...")
                httpd, _ = _start_backend_server(port, progress_cb=_update_splash)
                httpd_holder["httpd"] = httpd
                time.sleep(0.12)
                window.load_url(url)
            except Exception:
                (_app_dir() / "launcher_error.log").write_text(traceback.format_exc(), encoding="utf-8")
                _update_splash(100, "启动遇到异常，请查看 launcher_error.log")

        webview.start(
            func=_boot_in_background,
            args=(win,),
            gui="edgechromium",
            private_mode=False,
            storage_path=str(profile_dir),
            debug=False,
        )
    except Exception:
        (_app_dir() / "launcher_webview_fallback.log").write_text(traceback.format_exc(), encoding="utf-8")
        if httpd_holder.get("httpd") is None:
            httpd, _ = _start_backend_server(port)
            httpd_holder["httpd"] = httpd
        _launch_fallback_browser_and_wait(url, httpd_holder["httpd"])
    finally:
        h = httpd_holder.get("httpd")
        if h is not None:
            try:
                h.shutdown()
            except Exception:
                pass


def main() -> None:
    ap = argparse.ArgumentParser(description="LayerCraft Studio Standalone Desktop App")
    ap.add_argument("--port", type=int, default=39590)
    ap.add_argument("--no-ui", action="store_true", help="无窗口服务模式（用于自动化验收）")
    args = ap.parse_args()

    port = _find_free_port(args.port, args.port + 40)

    if args.no_ui:
        httpd, srv_thread = _start_backend_server(port)
        try:
            while srv_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            httpd.shutdown()
        return

    _run_native_single_window(port)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        (_app_dir() / "launcher_error.log").write_text(traceback.format_exc(), encoding="utf-8")
        raise
