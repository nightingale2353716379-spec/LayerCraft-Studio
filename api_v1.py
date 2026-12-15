"""LayerCraft Studio 开源标准 REST API v1 + SSE 实时事件总线 + 离线 OpenAPI 文档。

设计目标：
- 为外部脚本、ComfyUI 节点、Live2D 管线、AI Agent 提供稳定的版本化 HTTP 接口 (/api/v1/*)
- 通过 SSE (/api/v1/events) 推送增量事件（layer_updated / progress_updated / review_changed / tree_changed），
  彻底替代前端 2 秒全量轮询导致的画布重排与闪烁
- 内置零外网依赖的 OpenAPI 3.1 JSON 规范 (/api/v1/openapi.json) 与交互式文档页 (/api/v1/docs)
- 支持网页/API 直接上传原图创建新工程、直接上传或更新单层透明 PNG、持久化软件偏好设置与自定义快捷键
"""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import sys
import threading
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from flask import Blueprint, Response, jsonify, request, send_file, stream_with_context
from PIL import Image

v1_bp = Blueprint("api_v1", __name__, url_prefix="/api/v1")

# --- 全局线程安全 SSE 事件总线 ---
_SUBSCRIBERS: set[queue.Queue] = set()
_SUB_LOCK = threading.Lock()
_SETTINGS_LOCK = threading.RLock()

if getattr(sys, "frozen", False):
    _API_BASE_DIR = Path(sys.executable).resolve().parent
else:
    _API_THIS_DIR = Path(__file__).resolve().parent
    _API_BASE_DIR = _API_THIS_DIR.parent if _API_THIS_DIR.name == "_lc_core" else _API_THIS_DIR
SETTINGS_PATH = _API_BASE_DIR / "user_settings.json"

DEFAULT_USER_SETTINGS: dict[str, Any] = {
    "theme": "dark",                # light (柔白 Studio) | dark (专业暗灰) | sai (经典 SAI2)
    "uiLayout": "ps",               # ps (Photoshop 布局) | sai (SAI2 布局)
    "uiFontScale": "md",            # sm | md | lg | xl
    "quality": "2k",                # 1440 | 2k | 3072 | 3840 | full | custom
    "customPreviewPx": 2200,        # 自定义画布预览长边像素 (512..8192)
    "maxImportPixels": 3840,        # 2560 (2K) | 3840 (4K推荐) | 5440 (5K) | 0 (不限制) | 自定义像素
    "onboardingDone": False,
    "checkerSize": 16,              # 8 | 16 | 24
    "pixelated": False,
    "wheelZoomToCursor": True,
    "invertWheelZoom": False,
    "spaceAction": "pan",            # pan (PS/SAI默认临时抓手) | peek_orig
    "nudgeStep": 1,
    "nudgeFastStep": 10,
    "showTransformHud": True,
    "reducedMotion": False,
    "preDeliveryGate": True,
    "autoCheckUpdate": True,
    "updateMirror": "auto",          # auto (直连优先失败切国内镜像) | direct | ghfast | ghproxy | custom
    "updateMirrorCustom": "",
    "storage": {
        "outputsDir": "",            # 留空默认使用软件目录下 outputs/
        "scratchDir": "",            # 暂存盘（预览缓存与临时文件目录），留空默认 .preview_cache/
    },
    "apiProfiles": [],               # 多套 API 方案预设 [{id, name, provider, model, planModel, apiKey, endpoint, webhookUrl}]
    "activeApiProfileId": "",
    "workspaceMode": "work",         # split (拆层) | work (修检合一主战场) | fx (特效)
    "workspaceTabs": ["split", "work", "fx"],
    "wsLayouts": {},                 # 各工作区记忆的面板折叠与导航器状态
    "workspaceModules": {            # PS 式模块化工作区面板显隐、停靠与宽度
        "toolDock": True,
        "viewStrip": True,
        "sidePane": True,
        "navigator": True,
        "statusBar": True,
        "dockSide": "ps",            # ps (右停靠) | sai (左停靠)
        "sidePaneWidth": 276,
        "sideTab": "layers",         # layers | inspector
    },
    "workspacePresets": [],          # 用户自定义工作区布局预设 [{id, name, modules}]
    "activeWorkspacePreset": "ps_default",
    "mcp": {                         # 内置 MCP Server 给 Agent 调用配置
        "enabled": True,
        "requireToken": False,
        "token": "",
    },
    "wallpaper": {                   # 自定义背景壁纸与毛玻璃装扮
        "enabled": False,
        "filename": "",
        "scope": "global",           # global (主页+工作台毛玻璃) | home (仅主页)
        "backdropMode": "wallpaper", # wallpaper (透底自定义壁纸) | workspace (透底当前工程画布)
        "textTone": "auto",          # auto (按背景亮度自动变色) | light_text (暗玻璃白字) | dark_text (亮玻璃黑字)
        "blur": 14,                  # 0..36 px
        "dim": 50,                   # 15..88 %
        "panelOpacity": 74,          # 42..95 %
        "scale": 108,                # 100..240 %
        "posX": 50,                  # 0..100 %
        "posY": 50,                  # 0..100 %
        "parallax": 22,              # 0..56 px 鼠标视差强度（0=关闭）
    },
    "brushStabilizer": 0,            # SAI 风格手抖修正 0..7
    "showNavigator": True,           # SAI 风格实时导航器小窗
    "keymapPreset": "sai2",         # sai2 | photoshop | csp | custom
    "keybindings": {
        "tool_hand": "KeyH",
        "tool_move": "KeyV",
        "tool_pen": "KeyP",
        "tool_wand": "KeyW",
        "tool_paint": "KeyB",
        "tool_eraser": "KeyE",
        "tool_restore": "KeyR",
        "tool_clone": "KeyS",
        "tool_blur": "KeyU",
        "tool_eyedropper": "KeyI",
        "tool_color": "KeyC",
        "tool_annotate": "KeyA",
        "alpha_lock": "Slash",
        "flip_x": "KeyF",
        "zoom_fit": "Digit0",
        "zoom_100": "Equal",
        "undo": "Ctrl+KeyZ",
        "redo": "Ctrl+KeyY",
        "toggle_original": "Backquote",
        "view_onion": "Digit1",
        "view_wipe": "Digit2",
        "view_black": "Digit3",
        "view_white": "Digit4",
        "view_green": "Digit5",
        "view_checker": "Digit6",
        "approve_layer": "Ctrl+Enter",
        "open_settings": "Ctrl+Comma",
        "reset_offset": "Escape",
    },
    "api": {
        "provider": "custom_agent",
        "endpoint": "",
        "apiKey": "",
        "model": "gemini-2.5-flash-image-preview",
        "webhookUrl": "",
        "autoWatchRework": True,
    },
}


def publish_event(event_type: str, payload: dict[str, Any]) -> None:
    """向所有已连接的前端/外部 SSE 客户端推送增量事件。"""
    msg = {
        "type": event_type,
        "ts": time.time(),
        **payload,
    }
    raw = f"event: {event_type}\ndata: {json.dumps(msg, ensure_ascii=False)}\n\n"
    dead: list[queue.Queue] = []
    with _SUB_LOCK:
        for q in list(_SUBSCRIBERS):
            try:
                q.put_nowait(raw)
            except queue.Full:
                dead.append(q)
        for q in dead:
            _SUBSCRIBERS.discard(q)


def _deep_merge(base: dict, patch: dict) -> dict:
    out = dict(base)
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _machine_secret_bytes() -> bytes:
    import hashlib
    import platform
    seed = f"LayerCraftStudio::{platform.node()}::{os.path.expanduser('~')}::v1"
    return hashlib.sha256(seed.encode("utf-8")).digest()


def _encrypt_secret(plain: str) -> str:
    """将用户 API Key 以本机派生密钥加密落盘，避免 user_settings.json 明文泄露。"""
    import base64
    if not plain or plain.startswith("enc:v1:"):
        return plain
    key = _machine_secret_bytes()
    raw = plain.encode("utf-8")
    xored = bytes(b ^ key[i % len(key)] for i, b in enumerate(raw))
    return "enc:v1:" + base64.urlsafe_b64encode(xored).decode("ascii")


def _decrypt_secret(val: str) -> str:
    import base64
    if not val or not val.startswith("enc:v1:"):
        return val
    try:
        key = _machine_secret_bytes()
        enc = base64.urlsafe_b64decode(val[7:].encode("ascii"))
        raw = bytes(b ^ key[i % len(key)] for i, b in enumerate(enc))
        return raw.decode("utf-8")
    except Exception:
        return ""


def _read_settings_unlocked() -> dict[str, Any]:
    if not SETTINGS_PATH.exists():
        return json.loads(json.dumps(DEFAULT_USER_SETTINGS))
    try:
        saved = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
        merged = _deep_merge(DEFAULT_USER_SETTINGS, saved if isinstance(saved, dict) else {})
        if isinstance(merged.get("api"), dict) and merged["api"].get("apiKey"):
            merged["api"]["apiKey"] = _decrypt_secret(str(merged["api"]["apiKey"]))
        if isinstance(merged.get("apiProfiles"), list):
            for prof in merged["apiProfiles"]:
                if isinstance(prof, dict) and prof.get("apiKey"):
                    prof["apiKey"] = _decrypt_secret(str(prof["apiKey"]))
        return merged
    except Exception:
        return json.loads(json.dumps(DEFAULT_USER_SETTINGS))


def load_user_settings() -> dict[str, Any]:
    with _SETTINGS_LOCK:
        return _read_settings_unlocked()


def save_user_settings(patch: dict[str, Any]) -> dict[str, Any]:
    with _SETTINGS_LOCK:
        cur = _read_settings_unlocked()
        merged = _deep_merge(cur, patch)
        to_write = json.loads(json.dumps(merged))
        if isinstance(to_write.get("api"), dict) and to_write["api"].get("apiKey"):
            to_write["api"]["apiKey"] = _encrypt_secret(str(to_write["api"]["apiKey"]))
        if isinstance(to_write.get("apiProfiles"), list):
            for prof in to_write["apiProfiles"]:
                if isinstance(prof, dict) and prof.get("apiKey"):
                    prof["apiKey"] = _encrypt_secret(str(prof["apiKey"]))
        tmp_path = SETTINGS_PATH.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(to_write, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_path, SETTINGS_PATH)
        return merged


def _srv():
    """延迟导入主模块，避免循环依赖。"""
    import server
    return server


@v1_bp.route("/health")
def v1_health():
    srv = _srv()
    return jsonify({
        "ok": True,
        "service": "LayerCraft Studio",
        "version": "2.0.0",
        "api_version": "v1",
        "projects_count": len(srv.discover_projects()),
        "sse_clients": len(_SUBSCRIBERS),
        "timestamp": time.time(),
    })


@v1_bp.route("/settings", methods=["GET", "PUT", "PATCH"])
def v1_settings():
    if request.method == "GET":
        resp = jsonify({"ok": True, "settings": load_user_settings()})
        resp.headers["Cache-Control"] = "no-store, max-age=0"
        return resp
    payload = request.get_json(force=True) or {}
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "Invalid JSON object"}), 400
    if payload.get("_reset"):
        with _SETTINGS_LOCK:
            tmp_path = SETTINGS_PATH.with_suffix(".json.tmp")
            tmp_path.write_text(json.dumps(DEFAULT_USER_SETTINGS, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp_path, SETTINGS_PATH)
        merged = load_user_settings()
    else:
        merged = save_user_settings(payload)
    publish_event("settings_updated", {"settings": merged})
    resp = jsonify({"ok": True, "settings": merged})
    resp.headers["Cache-Control"] = "no-store, max-age=0"
    return resp


@v1_bp.route("/events")
def v1_events():
    """Server-Sent Events 增量事件流（含 15s 心跳保活）。"""
    q: queue.Queue = queue.Queue(maxsize=64)
    with _SUB_LOCK:
        _SUBSCRIBERS.add(q)

    def gen():
        try:
            yield f"event: connected\ndata: {json.dumps({'ok': True, 'ts': time.time()})}\n\n"
            while True:
                try:
                    chunk = q.get(timeout=15.0)
                    yield chunk
                except queue.Empty:
                    yield f": heartbeat {int(time.time())}\n\n"
        finally:
            with _SUB_LOCK:
                _SUBSCRIBERS.discard(q)

    resp = Response(stream_with_context(gen()), mimetype="text/event-stream")
    resp.headers["Cache-Control"] = "no-cache"
    resp.headers["X-Accel-Buffering"] = "no"
    return resp


@v1_bp.route("/projects", methods=["GET", "POST"])
def v1_projects():
    srv = _srv()
    if request.method == "GET":
        return jsonify({"ok": True, "projects": srv.discover_projects()})

    # POST: 支持 multipart/form-data 上传原图创建新拆图工程！
    title = (request.form.get("title") or "").strip()
    raw_id = (request.form.get("project_id") or "").strip()
    file = request.files.get("image")
    if file is None:
        return jsonify({"ok": False, "error": "Missing 'image' file field in multipart form"}), 400

    slug = re.sub(r"[^a-zA-Z0-9_\-]+", "_", raw_id or Path(file.filename or "project").stem).strip("_").lower()
    if not slug:
        slug = f"project_{int(time.time())}"
    proj_dir = srv.OUTPUTS_DIR / slug
    if proj_dir.exists():
        slug = f"{slug}_{int(time.time()) % 10000}"
        proj_dir = srv.OUTPUTS_DIR / slug

    layers_dir = proj_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)
    orig_path = proj_dir / "original.png"

    im = Image.open(file.stream).convert("RGBA")
    orig_w, orig_h = im.size
    saved_max = int(load_user_settings().get("maxImportPixels") or 0)
    raw_max = request.form.get("max_import_pixels")
    max_px = int(raw_max) if (raw_max is not None and str(raw_max).strip().isdigit()) else saved_max

    long_side = max(orig_w, orig_h)
    if max_px > 0 and long_side > max_px:
        scale = max_px / float(long_side)
        cw = max(1, int(round(orig_w * scale)))
        ch = max(1, int(round(orig_h * scale)))
        im = im.resize((cw, ch), Image.LANCZOS)
        resolution_notice = {
            "action": "downscaled",
            "original_size": [orig_w, orig_h],
            "final_size": [cw, ch],
            "target_max_px": max_px,
            "message": f"原图 {orig_w}×{orig_h} 超出设定上限 {max_px}px，已高质量等比缩放至 {cw}×{ch}",
        }
    elif max_px > 0 and long_side < max_px:
        cw, ch = orig_w, orig_h
        resolution_notice = {
            "action": "below_target",
            "original_size": [orig_w, orig_h],
            "final_size": [cw, ch],
            "target_max_px": max_px,
            "message": f"提示：当前图片像素 {orig_w}×{orig_h} 低于你设定的目标上限 ({max_px}px)，已严格保留原像素未强行放大（建议换更高清原图）",
        }
    else:
        cw, ch = orig_w, orig_h
        resolution_notice = {
            "action": "native",
            "original_size": [orig_w, orig_h],
            "final_size": [cw, ch],
            "target_max_px": max_px,
            "message": "",
        }
    im.save(orig_path)

    now_t = time.strftime("%H:%M:%S")
    contract = {
        "project_id": slug,
        "title": title or f"新拆图工程 · {slug}",
        "original_image": str(orig_path),
        "layers_dir": str(layers_dir),
        "canvas_width": cw,
        "canvas_height": ch,
        "canvas_size": [cw, ch],
        "updated_at": int(time.time()),
        "tree": [
            {
                "id": "L00",
                "kind": "layer",
                "name": "L00_原画顶层参考",
                "filename": None,
                "type": "原画参考",
                "blend_mode": "normal",
                "opacity": 100,
                "default_hidden": False,
                "is_original": True,
                "status": "approved",
                "motion": "顶层原画透视核对（零位移对照）",
                "whitelist": "完整原画",
                "blacklist": "严禁修改",
                "progress": {"state": "idle", "percent": 100, "stage": "已就绪", "updated_at": now_t},
                "review": {"note": "", "shift": None, "updated_at": ""},
            },
            {
                "id": "F_FG",
                "kind": "folder",
                "name": "前景与特效组",
                "collapsed": False,
                "opacity": 100,
                "blend_mode": "normal",
                "children": [],
            },
            {
                "id": "F_CHAR",
                "kind": "folder",
                "name": "主体人物组（由前到后）",
                "collapsed": False,
                "opacity": 100,
                "blend_mode": "normal",
                "children": [],
            },
            {
                "id": "F_BG",
                "kind": "folder",
                "name": "背景组",
                "collapsed": False,
                "opacity": 100,
                "blend_mode": "normal",
                "children": [],
            },
        ],
    }
    (proj_dir / "contract.json").write_text(json.dumps(contract, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("project_created", {"project_id": slug, "title": contract["title"]})
    return jsonify({
        "ok": True,
        "project_id": slug,
        "canvas_width": cw,
        "canvas_height": ch,
        "resolution_notice": resolution_notice,
        "contract": contract,
    }), 201


@v1_bp.route("/projects/import-psd", methods=["POST"])
def v1_import_psd():
    """导入已有 PSD 文件（完整还原嵌套文件夹组、混合模式、不透明度、显隐与逐层像素坐标）以继续精修或细拆。"""
    from psd_tools import PSDImage
    from psd_tools.constants import BlendMode

    srv = _srv()
    file = request.files.get("psd") or request.files.get("file")
    if file is None:
        return jsonify({"ok": False, "error": "请选择要导入的 .psd 文件"}), 400

    title = (request.form.get("title") or "").strip()
    raw_stem = Path(file.filename or "imported_psd").stem
    slug = re.sub(r"[^a-zA-Z0-9_\-]+", "_", raw_stem).strip("_").lower()
    if not slug:
        slug = f"psd_{int(time.time())}"
    proj_dir = srv.OUTPUTS_DIR / slug
    if proj_dir.exists():
        slug = f"{slug}_{int(time.time()) % 10000}"
        proj_dir = srv.OUTPUTS_DIR / slug

    layers_dir = proj_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)
    raw_psd_path = proj_dir / "source_imported.psd"
    file.save(str(raw_psd_path))

    try:
        psd = PSDImage.open(str(raw_psd_path))
    except Exception as exc:
        return jsonify({"ok": False, "error": f"PSD 解析失败：{exc}"}), 400

    cw, ch = psd.size
    orig_path = proj_dir / "original.png"
    try:
        comp_im = psd.composite()
        if comp_im is None:
            comp_im = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        else:
            comp_im = comp_im.convert("RGBA")
        if comp_im.size != (cw, ch):
            comp_im = comp_im.resize((cw, ch), Image.LANCZOS)
        comp_im.save(orig_path)
    except Exception:
        Image.new("RGBA", (cw, ch), (0, 0, 0, 0)).save(orig_path)

    psd_to_bm = {
        BlendMode.NORMAL: "normal",
        BlendMode.SCREEN: "screen",
        BlendMode.LINEAR_DODGE: "lighter",
        BlendMode.MULTIPLY: "multiply",
        BlendMode.OVERLAY: "overlay",
    }

    from psd_tools.constants import Tag as PsdTag, SheetColorType as PsdSheetColor
    psd_color_to_tag = {
        int(PsdSheetColor.RED): "red",
        int(PsdSheetColor.ORANGE): "orange",
        int(PsdSheetColor.YELLOW): "yellow",
        int(PsdSheetColor.GREEN): "green",
        int(PsdSheetColor.BLUE): "blue",
        int(PsdSheetColor.VIOLET): "purple",
        int(PsdSheetColor.GRAY): "gray",
    }

    def _read_psd_color_tag(psd_item) -> str:
        try:
            tb = getattr(psd_item, "tagged_blocks", None)
            if tb is not None:
                val = tb.get_data(PsdTag.SHEET_COLOR_SETTING)
                if val is not None:
                    return psd_color_to_tag.get(int(val), "")
        except Exception:
            pass
        return ""

    counter = {"layer": 0, "folder": 0}
    now_t = time.strftime("%H:%M:%S")

    def walk_psd(parent_container) -> list[dict]:
        nodes = []
        # psd-tools 顺序为自底向上；工作台树 tree[0] 为最顶层，因此逆序导入！
        for item in reversed(list(parent_container)):
            lname = (getattr(item, "name", "") or "未命名图层").strip()
            op_pct = int(round(max(0, min(255, int(getattr(item, "opacity", 255)))) * 100 / 255))
            bm = psd_to_bm.get(getattr(item, "blend_mode", BlendMode.NORMAL), "normal")
            vis = bool(getattr(item, "visible", True))
            ctag = _read_psd_color_tag(item)

            if item.is_group():
                counter["folder"] += 1
                fid = f"F_PSD_{counter['folder']:02d}"
                children = walk_psd(item)
                f_node = {
                    "id": fid,
                    "kind": "folder",
                    "name": lname,
                    "collapsed": not bool(getattr(item, "is_open", True)),
                    "opacity": op_pct,
                    "blend_mode": bm,
                    "children": children,
                }
                if ctag:
                    f_node["color_tag"] = ctag
                nodes.append(f_node)
            else:
                counter["layer"] += 1
                lid = f"L{counter['layer']:02d}"
                safe_n = re.sub(r'[\\/:*?"<>|\s]+', "_", lname)[:36] or lid
                fname = f"{lid}_{safe_n}.png"
                full_im = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
                try:
                    sub = item.composite()
                    if sub is None and hasattr(item, "topil"):
                        sub = item.topil()
                    if sub is not None:
                        sub_rgba = sub.convert("RGBA")
                        left = int(getattr(item, "left", 0))
                        top = int(getattr(item, "top", 0))
                        sw, sh = sub_rgba.size
                        # 兼容 PS/SAI 图层超出画布边界的负坐标（直接 alpha_composite 传负数会抛 ValueError）
                        src_x0 = max(0, -left)
                        src_y0 = max(0, -top)
                        dst_x0 = max(0, left)
                        dst_y0 = max(0, top)
                        vis_w = min(sw - src_x0, cw - dst_x0)
                        vis_h = min(sh - src_y0, ch - dst_y0)
                        if vis_w > 0 and vis_h > 0:
                            cropped = sub_rgba.crop((src_x0, src_y0, src_x0 + vis_w, src_y0 + vis_h))
                            full_im.alpha_composite(cropped, (dst_x0, dst_y0))
                except Exception:
                    pass
                full_im.save(layers_dir / fname)
                l_node = {
                    "id": lid,
                    "kind": "layer",
                    "name": lname,
                    "filename": fname,
                    "type": "PSD导入层",
                    "blend_mode": bm,
                    "opacity": op_pct,
                    "default_hidden": not vis,
                    "status": "pending_review",
                    "motion": "来自外部 PSD 导入，可在工作台继续细拆、抗锯齿或重绘",
                    "whitelist": f"原 PSD 图层「{lname}」内容",
                    "blacklist": "严禁引入外部杂边或误删主体",
                    "progress": {"state": "done", "percent": 100, "stage": "已从 PSD 导入", "updated_at": now_t},
                    "review": {"note": "", "shift": None, "updated_at": ""},
                }
                if ctag:
                    l_node["color_tag"] = ctag
                nodes.append(l_node)
        return nodes

    imported_tree = walk_psd(psd)
    tree = [
        {
            "id": "L00",
            "kind": "layer",
            "name": "L00_PSD合并原画参考",
            "filename": None,
            "type": "原画参考",
            "blend_mode": "normal",
            "opacity": 100,
            "default_hidden": True,
            "is_original": True,
            "status": "approved",
            "motion": "PSD 导入时的合成参考底图",
            "whitelist": "完整合并原画",
            "blacklist": "严禁修改",
            "progress": {"state": "idle", "percent": 100, "stage": "已就绪", "updated_at": now_t},
            "review": {"note": "", "shift": None, "updated_at": ""},
        },
        *imported_tree,
    ]

    contract = {
        "project_id": slug,
        "title": title or f"{raw_stem}（PSD 导入）",
        "source_type": "psd",
        "source_psd": str(raw_psd_path),
        "original_image": str(orig_path),
        "layers_dir": str(layers_dir),
        "canvas_width": cw,
        "canvas_height": ch,
        "canvas_size": [cw, ch],
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "tree": tree,
    }
    (proj_dir / "contract.json").write_text(json.dumps(contract, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("project_created", {"project_id": slug, "title": contract["title"], "source_type": "psd"})
    return jsonify({
        "ok": True,
        "project_id": slug,
        "title": contract["title"],
        "canvas_width": cw,
        "canvas_height": ch,
        "layers_imported": counter["layer"],
        "folders_imported": counter["folder"],
    }), 201


@v1_bp.route("/projects/<project_id>", methods=["GET", "DELETE"])
def v1_project_detail(project_id: str):
    import shutil
    srv = _srv()
    if request.method == "DELETE":
        with srv._LOCK:
            try:
                data, cfg_path = srv.load_project(project_id)
            except FileNotFoundError:
                return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404
            proj_dir = cfg_path.parent.resolve()
            outputs_root = srv.OUTPUTS_DIR.resolve()
            # 严格路径防越界校验：绝不允许删除 OUTPUTS_DIR 之外的目录
            if outputs_root not in proj_dir.parents:
                return jsonify({"ok": False, "error": "安全拦截：禁止删除工程目录之外的路径"}), 403
            shutil.rmtree(proj_dir, ignore_errors=False)
        publish_event("project_deleted", {"project_id": project_id})
        return jsonify({"ok": True, "deleted_project_id": project_id})

    try:
        data, _ = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404
    return jsonify({"ok": True, **srv.compute_project_fingerprint(data)})


@v1_bp.route("/projects/<project_id>/layers/<layer_id>/upload", methods=["POST"])
def v1_upload_layer(project_id: str, layer_id: str):
    """允许外部算法/脚本/ComfyUI 直接通过 HTTP 上传或更新任意透明图层 PNG。"""
    srv = _srv()
    file = request.files.get("file") or request.files.get("image")
    if file is None:
        return jsonify({"ok": False, "error": "Missing 'file' PNG field"}), 400

    with srv._LOCK:
        try:
            data, cfg_path = srv.load_project(project_id)
        except FileNotFoundError:
            return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404

        layers_dir = Path(data["layers_dir"])
        layers_dir.mkdir(parents=True, exist_ok=True)
        tree = srv.ensure_tree(data)
        node = srv.find_node_in_tree(tree, layer_id)

        fname = (node.get("filename") if node else None) or f"{layer_id}.png"
        fpath = layers_dir / fname
        if fpath.exists() and hasattr(srv, "_snapshot_layer"):
            try:
                srv._snapshot_layer(layers_dir, layer_id, fpath, tag="before_upload", note="手动上传替换前备份")
            except Exception:
                pass
        im = Image.open(file.stream).convert("RGBA")
        cw, ch = int(data.get("canvas_width", im.width)), int(data.get("canvas_height", im.height))
        if im.size != (cw, ch):
            im = im.resize((cw, ch), Image.LANCZOS)
        tmp = fpath.with_suffix(".upload.tmp.png")
        im.save(tmp)
        tmp.replace(fpath)

        now_t = time.strftime("%H:%M:%S")
        if node is None:
            node = {
                "id": layer_id,
                "kind": "layer",
                "name": request.form.get("name") or layer_id,
                "filename": fname,
                "type": request.form.get("type") or "实心物体层",
                "blend_mode": request.form.get("blend_mode") or "normal",
                "opacity": int(request.form.get("opacity", 100)),
                "default_hidden": False,
                "is_original": False,
                "status": "pending_review",
                "motion": request.form.get("motion") or "",
                "whitelist": request.form.get("whitelist") or "",
                "blacklist": request.form.get("blacklist") or "",
                "progress": {"state": "done", "percent": 100, "stage": "API 上传完成 · 等待验收", "updated_at": now_t},
                "review": {"note": request.form.get("note") or "", "shift": None, "updated_at": time.strftime("%Y-%m-%d %H:%M:%S")},
            }
            folder_id = request.form.get("folder_id")
            target_folder = srv.find_node_in_tree(tree, folder_id) if folder_id else None
            if target_folder and target_folder.get("kind") == "folder":
                target_folder.setdefault("children", []).append(node)
            else:
                tree.append(node)
        else:
            if node.get("status") != "approved":
                node["status"] = "pending_review"
            node["progress"] = {"state": "done", "percent": 100, "stage": "API 图层更新完成 · 等待验收", "updated_at": now_t}
            if request.form.get("note"):
                node.setdefault("review", {})["note"] = request.form.get("note")
                node["review"]["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")

        data["updated_at"] = int(time.time())
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "name": node.get("name", layer_id)})
    return jsonify({"ok": True, "layer": node})


@v1_bp.route("/projects/<project_id>/auto-sort", methods=["POST"])
def v1_auto_sort(project_id: str):
    srv = _srv()
    res = srv.api_auto_sort(project_id)
    publish_event("tree_changed", {"project_id": project_id, "reason": "auto_sort"})
    return res


@v1_bp.route("/projects/<project_id>/export/psd", methods=["GET"])
def v1_export_psd(project_id: str):
    return _srv().api_export_psd(project_id)


@v1_bp.route("/projects/<project_id>/export/zip", methods=["GET"])
def v1_export_zip(project_id: str):
    return _srv().api_export_zip(project_id)


# ============================================================================
# 新手开箱即用闭环：拆层契约模板 / AI 视觉自动规划 / 图层 CRUD / 一键导出提示词
# ============================================================================
def _make_todo_layer(lid: str, name: str, motion: str, white: str, black: str, blend: str = "normal", ltype: str = "实心物体层") -> dict[str, Any]:
    return {
        "id": lid,
        "kind": "layer",
        "name": name,
        "filename": f"{lid}_{re.sub(r'[\\\\/:*?\"<>|\\s]+', '_', name)[:28]}.png",
        "type": ltype,
        "blend_mode": blend,
        "opacity": 100,
        "default_hidden": False,
        "is_original": False,
        "status": "todo",
        "motion": motion,
        "whitelist": white,
        "blacklist": black,
        "progress": {"state": "idle", "percent": 0, "stage": "待拆（可上传 PNG 或用钢笔/AI 拆出）", "updated_at": ""},
        "review": {"note": "", "shift": None, "updated_at": ""},
    }


LAYER_PLAN_TEMPLATES: dict[str, dict[str, Any]] = {
    "anime_character_16": {
        "id": "anime_character_16",
        "name": "二次元人物精拆标准模板（16 层 · 推荐）",
        "desc": "遵循「由前到后真剥洋葱」标准：前景特效 → 发饰与前发三缕 → 眉眼与干净光头 → 双手道具 → 服装躯干裙腿 → 飘逸后发 → 投影与空背景。",
        "count": 16,
        "build": lambda: [
            {
                "id": "F_FG", "kind": "folder", "name": "前景特效与光晕组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L01", "L01_前景光效粒子", "漂浮光斑/花瓣/烟花前景层", "仅前景悬浮粒子、光晕与飞散花瓣", "严禁带入大片不透明背景雾底或人物", "screen", "半透明特效层"),
                ],
            },
            {
                "id": "F_HAIR_FRONT", "kind": "folder", "name": "前发细拆组（发饰 / 刘海 / 左右垂发）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L02", "L02_发饰与头饰", "随头部轻微晃动", "仅发夹、丝带、兽耳饰品等前景头饰", "严禁粘连发丝或背景"),
                    _make_todo_layer("L03A", "L03A_前发中分刘海", "额前碎刘海随风微颤", "仅额前刘海与发冠（需先去眉）", "严禁粘连眼睫毛、蓝瞳孔或眉毛"),
                    _make_todo_layer("L03B", "L03B_左侧颊边垂发", "左侧长鬓发独立摇曳", "仅面部左侧垂落前发缕", "严禁粘连脸颊、衣服或背景溢色"),
                    _make_todo_layer("L03C", "L03C_右侧颊边垂发", "右侧长鬓发独立摇曳", "仅面部右侧垂落前发缕", "严禁粘连耳朵、手部或背景溢色"),
                ],
            },
            {
                "id": "F_HEAD", "kind": "folder", "name": "头部与五官组（双眉 / 双眼 / 干净光头）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L04A", "L04A_独立双眉", "情绪与眨眼联动", "仅纯色素双眉（零白皮光晕）", "严禁带白额头皮肤边或刘海"),
                    _make_todo_layer("L04B", "L04B_双眼与睫毛", "独立眨眼与眼神追踪", "仅完整实心双瞳与上下睫毛", "严禁瞳孔破洞或眼皮白边"),
                    _make_todo_layer("L04C", "L04C_干净光头与脸部", "头部整体微倾与呼吸点头", "仅剥净前发与五官后的光滑光头、脸部、耳与鼻嘴", "严禁残留刘海黑缝或眼睫"),
                ],
            },
            {
                "id": "F_CHAR", "kind": "folder", "name": "主体服装、手臂与道具组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L05", "L05_前景手持道具", "独立微动或摆动", "仅人物怀抱或手持的前景道具/乐器/玩偶", "严禁沾染手指或衣服纹理"),
                    _make_todo_layer("L06L", "L06L_左臂与左手", "手臂呼吸摆动", "仅完整左臂、袖子与左手", "严禁粘连躯干或背景"),
                    _make_todo_layer("L06R", "L06R_右臂与右手", "手臂呼吸摆动", "仅完整右臂、袖子与右手", "严禁粘连躯干或背景"),
                    _make_todo_layer("L07", "L07_上衣躯干与领饰", "胸腔呼吸起伏", "仅剥离手臂、前发与道具后的干净无臂躯干上衣", "严禁粘连前发、手臂或硬直角切口"),
                    _make_todo_layer("L08", "L08_下装裙裤与双腿", "下身稳定支撑与微动", "仅完整裙腰/裤装与光滑自然双腿", "严禁残留上衣边角或畸形补全"),
                ],
            },
            {
                "id": "F_BACK", "kind": "folder", "name": "长后发、投影与纯净背景组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L09", "L09_飘逸长后发", "大波浪整体飘动", "仅剥离身体与头后的完整纯净后发", "严禁残留服装/道具黑线剪影"),
                    _make_todo_layer("L10", "L10_独立人物投影", "随人物呼吸微动", "仅人物投射在地面或墙面的实心完整阴影", "严禁中空破洞或带入人物脚边", "multiply", "半透明特效层"),
                    _make_todo_layer("L11", "L11_纯净空场景背景", "底层静态或视差背景", "彻底清除人物与投影后的 100% 纯净空场景", "严禁残留人物白洞、碎发或矩形贴片"),
                ],
            },
        ],
    },
    "pro_wallpaper_28": {
        "id": "pro_wallpaper_28",
        "name": "商业级动态壁纸精拆模板（28 层 · 透发眉眼 + 眼皮分级 + 发影 Multiply）",
        "desc": "提炼自 314 个真实 4K 动态壁纸 PSD 工程：含实心前发 + 顶置透发半透明眉眼层、眼白/眼球/高光/上下眼皮独立眨眼、多簇垂发细发后发、头发阴影 Multiply 与衣袖内外夹心。",
        "count": 28,
        "build": lambda: [
            {
                "id": "F_FG", "kind": "folder", "name": "最前景花瓣、枝叶与发光特效组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L01", "L01_最前景花瓣与虚化枝叶", "大视差飘落与前景微晃", "仅最前景悬浮花瓣、轻羽或虚化树叶边框", "严禁带入后方人物或背景底色"),
                    _make_todo_layer("L02", "L02_高光粒子与流光特效", "闪烁呼吸发光", "仅纯净高亮星光、萤火或流光（纯黑底 1:1 精抠）", "严禁暗紫余雾漂入纯白人脸", "screen", "半透明特效层"),
                ],
            },
            {
                "id": "F_EYETHROUGH", "kind": "folder", "name": "透发半透明眉眼层（叠于实心前发之上）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    {**_make_todo_layer("L03A", "L03A_眉毛半透明", "与底眉同步微动", "底眉拷贝，压于实心刘海上透出日系眉形", "严禁带皮肤底色"), "opacity": 25},
                    {**_make_todo_layer("L03B", "L03B_眼睛半透明", "与底眼同步眨眼", "底眼拷贝，压于实心刘海上透出星瞳质感（刘海本身保持 100% 实心锐利）", "严禁直接把刘海挖洞或降透明"), "opacity": 42},
                ],
            },
            {
                "id": "F_HAIR_FRONT", "kind": "folder", "name": "头饰与前发/垂发分簇组（100% 实心锐利）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L04", "L04_发饰与呆毛", "随头轻晃与弹性颤动", "仅发箍、蝴蝶结、耳饰与头顶呆毛", "严禁粘连主发"),
                    _make_todo_layer("L05A", "L05A_主刘海与发冠", "额前微风轻拂（100% 实心）", "仅实心主刘海、碎刘海与发冠底壳", "严禁发梢灰洞或青绿溢边"),
                    _make_todo_layer("L05B", "L05B_左垂发与左细发", "左侧多缕错相摇曳", "仅面部左侧垂发与耳旁飘发", "严禁半空断头或粘连衣服"),
                    _make_todo_layer("L05C", "L05C_右垂发与右细发", "右侧多缕错相摇曳", "仅面部右侧垂发与耳旁飘发", "严禁与主刘海双影重叠"),
                ],
            },
            {
                "id": "F_FACE", "kind": "folder", "name": "可动五官与光滑头脸组（眼白/眼球/高光/上下眼皮）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    {**_make_todo_layer("L06S", "L06S_头发阴影", "随前发同步微晃", "仅投射在额头与脸颊上的前发正片叠底阴影", "严禁带实色发丝", "multiply", "阴影层"), "opacity": 60},
                    _make_todo_layer("L06A", "L06A_独立双眉", "情绪微挑联动", "仅纯色锐利双眉", "严禁带额头白皮边"),
                    _make_todo_layer("L06B", "L06B_上下眼皮与睫毛", "驱动丝滑眨眼（左上/右上/左下/右下眼皮）", "仅上下眼皮轮廓与锐利睫毛", "严禁粘连眼珠或刘海白条"),
                    _make_todo_layer("L06C", "L06C_左右高光", "眼神微闪", "仅瞳孔纯白星光高光点", "严禁带底色"),
                    _make_todo_layer("L06D", "L06D_左右眼球瞳孔", "支持光标眼神追踪", "仅完整实心虹膜与瞳孔", "严禁瞳孔破洞或被刘海切裂"),
                    _make_todo_layer("L06E", "L06E_左右眼白", "眼球移动底托", "仅洁白实心眼白区域", "严禁带睫毛黑渣"),
                    _make_todo_layer("L06F", "L06F_嘴巴", "微张呼吸/说话口型", "仅唇线与口腔内部", "严禁带脸颊肤色块"),
                    _make_todo_layer("L06G", "L06G_光滑光头与脸颊耳朵", "头部微倾点头", "真剥洋葱后 100% 绝对光滑无眼无发头脸与耳朵（避让发梢投影防回染）", "严禁残留刘海锯齿或下眼睑灰线"),
                    _make_todo_layer("L06H", "L06H_独立脖子", "头身衔接球关节", "仅脖颈与项圈", "严禁与下巴或衣领死粘"),
                ],
            },
            {
                "id": "F_BODY", "kind": "folder", "name": "四肢夹心、服饰躯干与裙腿组（物理 Z 序）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L07A", "L07A_前袖外侧与手持道具", "手臂摆动与袖口 3D 纵深", "仅遮挡手臂的袖口外层或最前景手持道具", "严禁粘连躯干"),
                    _make_todo_layer("L07B", "L07B_左臂与左手", "左臂呼吸微抬", "仅完整左臂与手掌手指", "严禁硬直角截断"),
                    _make_todo_layer("L07C", "L07C_右臂与右手", "右臂呼吸微抬", "仅完整右臂与手掌手指", "严禁粘连挂饰或蓝蝶碎角"),
                    _make_todo_layer("L07D", "L07D_衣袖内侧", "与手臂形成立体夹心", "仅位于手臂后方的袖口内侧暗面", "严禁带背景色"),
                    _make_todo_layer("L08A", "L08A_胸前蝴蝶结与束腰", "随胸腔起伏微晃", "仅领口蝴蝶结、沙漏吊坠或腰封", "严禁残留手指或黑斑"),
                    _make_todo_layer("L08B", "L08B_上半身躯干与礼服", "胸腔呼吸起伏（100% 实心严禁啃洞）", "仅完整无臂躯干与上衣", "严禁破洞或残发"),
                    _make_todo_layer("L08C", "L08C_前裙摆与双腿", "高腰裙摆波浪起伏（物理压上身腰线）", "仅前层裙摆与左右腿", "严禁畸形补全"),
                    _make_todo_layer("L08D", "L08D_后裙摆与飘带", "后摆大振幅随风飘扬", "仅人物背后长飘带与后裙底", "严禁粘连背景光雾"),
                ],
            },
            {
                "id": "F_HAIR_BACK", "kind": "folder", "name": "多层飘逸后发组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L09", "L09_后发主体与长飘发浪", "大波浪层次摆动", "仅人物身后完整后发（含完整天空镂空）", "严禁残留人物轮廓线或天空黑膜"),
                ],
            },
            {
                "id": "F_BG", "kind": "folder", "name": "多景深纯净背景组（零人物残影）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L10", "L10_中景光束与枝叶建筑", "中景视差与圣光流淌", "仅丁达尔光束、中景树丛或建筑（视情况用 screen 或 normal）", "严禁残留人物白胸/黑发剪影", "screen", "半透明特效层"),
                    _make_todo_layer("L11", "L11_纯净最远天空与空背景", "底层静态天幕", "100% 彻底清除人物与前景后的纯净背景底图", "严禁任何人物残影或外圈光环"),
                ],
            },
        ],
    },
    "wallpaper_scene_20": {
        "id": "wallpaper_scene_20",
        "name": "动态壁纸复杂场景 + 角色（20 层）",
        "desc": "适合烟花/夜空/庭院/多景深壁纸：含前景遮挡框、发光特效、细拆人物、中景建筑道具与远景天空云层。",
        "count": 20,
        "build": lambda: [
            {
                "id": "F_FG", "kind": "folder", "name": "前景景深与发光特效组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L01", "L01_最前景虚化边框/枝叶", "大幅视差微移", "仅画面四角最前景虚化植物/栏杆/光斑", "严禁带入后方人物或主景"),
                    _make_todo_layer("L02", "L02_高光粒子与星光特效", "闪烁与飘落动效", "仅纯净高亮星尘/火星/飘雪", "严禁带大片灰雾底色", "screen", "半透明特效层"),
                    _make_todo_layer("L03", "L03_前景主特效（烟花/法术/流光）", "独立缩放与呼吸发光", "仅核心前景发光主体", "严禁把背后夜空打包抠入", "screen", "半透明特效层"),
                ],
            },
            {
                "id": "F_CHAR", "kind": "folder", "name": "核心人物精拆组（由前到后）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L04", "L04_发饰与耳饰", "轻微垂坠摇晃", "仅头部发饰、流苏、耳环", "严禁粘连发丝"),
                    _make_todo_layer("L05A", "L05A_前发碎刘海", "额前微风轻拂", "仅额前刘海与顶发", "严禁粘连眼睛或眉毛"),
                    _make_todo_layer("L05B", "L05B_左右长垂发", "侧发自然飘动", "仅颊边与胸前垂落发丝", "严禁沾染服装或背景色"),
                    _make_todo_layer("L06A", "L06A_双眉与双眼五官", "独立眨眼", "仅实心双眼与纯色双眉", "严禁瞳孔破洞或白皮晕"),
                    _make_todo_layer("L06B", "L06B_干净光头与脸部", "头部微倾", "仅无发无眼的光滑脸部与头颅", "严禁留刘海黑缝"),
                    _make_todo_layer("L07", "L07_手持道具与配饰", "独立微动", "仅怀抱/手持物体", "严禁粘连手掌衣服"),
                    _make_todo_layer("L08", "L08_前手臂与手掌", "抬手微呼吸", "仅最前景手臂与手指", "严禁切出硬直角"),
                    _make_todo_layer("L09", "L09_主服装与飘带", "衣褶与袖摆微动", "仅完整无臂服装躯干与飘带", "严禁残留前发与手臂"),
                    _make_todo_layer("L10", "L10_下身裙腿", "坐姿/站姿支撑", "仅完整自然裙裤与双腿", "严禁畸形补全"),
                    _make_todo_layer("L11", "L11_飘逸长后发", "大波浪摆动", "仅人物身后完整后发", "严禁残留身体黑线轮廓"),
                ],
            },
            {
                "id": "F_BG", "kind": "folder", "name": "多景深场景背景组（近/中/远）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L12", "L12_近景栏杆与地面道具", "近景视差移动", "仅人物脚边或身旁独立近景物体", "严禁带人物残影"),
                    _make_todo_layer("L13", "L13_大气薄雾与光束", "缓慢横向流动", "仅中景半透明氛围雾与丁达尔光束", "严禁含实心建筑", "screen", "半透明特效层"),
                    _make_todo_layer("L14", "L14_中景建筑与树木", "中景视差", "仅中景亭台、建筑、树冠剪影", "严禁带天空底色"),
                    _make_todo_layer("L15", "L15_远景山峦与地平线", "远景微动", "仅远景山影或城市天际线", "严禁带前景物体"),
                    _make_todo_layer("L16", "L16_流动云层与烟花远景", "云卷云舒慢移", "仅中远景云团或背景绽放烟花", "严禁带入天空渐变底"),
                    _make_todo_layer("L17", "L17_太阳/月亮/光源本体", "柔和光晕呼吸", "仅主天体光源", "严禁带硬矩形框"),
                    _make_todo_layer("L18", "L18_纯净最远天空底色", "最底层静态天幕", "100% 纯净无前景的天空/背景底色", "严禁残留任何人物或中景痕迹"),
                ],
            },
        ],
    },
    "quick_8": {
        "id": "quick_8",
        "name": "轻量快速拆层模板（8 层 · 快速出片）",
        "desc": "适合快速做 2.5D 动态壁纸或手动钢笔精抠：只拆最核心的 8 个大层，5 分钟走完全流程。",
        "count": 8,
        "build": lambda: [
            {
                "id": "F_FG", "kind": "folder", "name": "前景组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L01", "L01_前景特效与饰品", "轻度漂浮", "仅前景悬浮特效或最前道具", "严禁带入人物主体", "screen", "半透明特效层"),
                ],
            },
            {
                "id": "F_CHAR", "kind": "folder", "name": "人物核心组（6 层）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L02", "L02_前发与刘海", "微风摆动", "仅额前刘海与两侧前垂发", "严禁粘连眼睫或脸部"),
                    _make_todo_layer("L03", "L03_五官与眼睛", "独立眨眼", "仅双眼与双眉", "严禁瞳孔破洞"),
                    _make_todo_layer("L04", "L04_头部与脸颊", "轻微歪头呼吸", "仅完整光头脸部与耳朵", "严禁残留前发"),
                    _make_todo_layer("L05", "L05_前景手臂与道具", "呼吸轻抬", "仅前手臂与手持物", "严禁带躯干"),
                    _make_todo_layer("L06", "L06_服装躯干与下身", "胸腔起伏", "仅完整衣服与下身", "严禁残留前发与手臂"),
                    _make_todo_layer("L07", "L07_长后发", "大幅飘逸", "仅完整后发", "严禁留身体轮廓"),
                ],
            },
            {
                "id": "F_BG", "kind": "folder", "name": "背景组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
                "children": [
                    _make_todo_layer("L08", "L08_纯净完整背景", "底层背景", "清除人物后的完整空场景", "严禁残留人物边缘或白洞"),
                ],
            },
        ],
    },
}


def _next_layer_id(tree: list[dict]) -> str:
    srv = _srv()
    used = {n.get("id", "") for n in srv.flatten_layers(tree)}
    for i in range(1, 200):
        cand = f"L{i:02d}"
        if cand not in used:
            return cand
    return f"L{int(time.time()) % 10000}"


def _build_contract_prompt(data: dict) -> str:
    srv = _srv()
    tree = srv.ensure_tree(data)
    layers = [l for l in srv.flatten_layers(tree) if not l.get("is_original") and not l.get("default_hidden")]
    cw, ch = data.get("canvas_width", 0), data.get("canvas_height", 0)
    lines = [
        f"【LayerCraft Studio 标准真剥洋葱拆图契约 · {data.get('title', '')}】",
        f"- 原图路径：{data.get('original_image', '')}",
        f"- 画布分辨率：{cw}×{ch}（所有输出透明 PNG 必须严格 100% 保持同尺寸与 (0,0) 像素对齐）",
        f"- 拆图铁律：严禁整件重绘！遵循「由前到后真剥洋葱」链条，每剥一层先原像素锁死补全遮挡缺口再剥下一层；每层必过黑/白/亮绿三底盲审（0 白边、0 绿溢色、0 直角硬切、0 下层残影）。",
        "",
        f"共规划 {len(layers)} 个独立可动图层（由最前景排至最底层背景）：",
    ]
    for idx, l in enumerate(layers, 1):
        st = "已出图" if (Path(data["layers_dir"]) / (l.get("filename") or "")).exists() else "待拆"
        lines.append(
            f"{idx}. [{l.get('id')}] {l.get('name')}（{st} · {l.get('blend_mode', 'normal')}）\n"
            f"   - 动态用途：{l.get('motion') or '未指定'}\n"
            f"   - 白名单（我要什么）：{l.get('whitelist') or '仅本部件主体'}\n"
            f"   - 黑名单（绝对不要）：{l.get('blacklist') or '严禁带入背景或相邻部件'}"
        )
    return "\n".join(lines)


def _call_ai_vision_planner(orig_path: Path, settings: dict) -> list[dict[str, Any]]:
    """调用用户自配的 OpenAI Compatible 或 Google Gemini 视觉模型，根据原画自动生成分层契约树。"""
    import base64
    import io
    import urllib.request

    api_cfg = (settings or {}).get("api") or {}
    provider = (api_cfg.get("provider") or "custom_agent").strip()
    api_key = (api_cfg.get("apiKey") or "").strip()
    # 优先使用「看图规划/对话模型」(planModel)，避免把纯生图模型拿去做 JSON 规划导致超时
    model = (api_cfg.get("planModel") or api_cfg.get("model") or "").strip()
    endpoint = (api_cfg.get("endpoint") or "").strip().rstrip("/")

    if not api_key:
        raise ValueError("尚未配置 API Key，请先在「设置 → 开放 API 与模型」中填入你自己的 Gemini 或 OpenAI 兼容 API Key（或改用一键套用内置预设模板）。")

    # 压缩预览图到 1024px 以加快视觉理解速度并节省 Token
    im = Image.open(orig_path).convert("RGB")
    im.thumbnail((1024, 1024), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=85)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    sys_prompt = (
        "你是资深 Live2D / Spine / 动态壁纸原画拆层总监。请分析这张插画，严格按「由前到后真剥洋葱」逻辑规划 10~18 个互不重叠的独立可动图层。"
        "关键铁律：1. 同一物体或特效（如速度线/冲击波/烟尘）只能归属 1 个图层，严禁拆成 2~3 个重叠重复层；"
        "2. 角色面部必须包含完整肤色/白脸与五官（或明确拆出脸底+五官），严禁漏掉脸底；"
        "3. 最底层必须保留 1 个完整背景底板层。"
        "仅输出合法 JSON（不要 markdown 代码块），格式为："
        '{"folders":[{"name":"组名","layers":[{"id":"L01","name":"L01_中文层名","motion":"动态用途","whitelist":"白名单","blacklist":"黑名单","blend_mode":"normal"}]}]}'
    )

    if provider == "gemini" or (provider not in ("gemini", "openai") and api_key.startswith("AIza")):
        m_name = model or "gemini-2.5-flash"
        base = _normalize_gemini_base(endpoint)
        url = f"{base}/models/{m_name}:generateContent?key={api_key}"
        body = {
            "contents": [{
                "parts": [
                    {"text": sys_prompt},
                    {"inline_data": {"mime_type": "image/jpeg", "data": b64}},
                ]
            }]
        }
        headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
        if _is_custom_relay_endpoint(endpoint):
            headers["Authorization"] = f"Bearer {api_key}"
        req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
        try:
            raw = _urlopen_json(req, timeout=60)
            text = raw["candidates"][0]["content"]["parts"][0]["text"]
        except Exception as gem_exc:
            # 若自定义中转站未开 Gemini 原生文本路径，自动尝试同站 OpenAI /v1/chat/completions 兜底
            if _is_custom_relay_endpoint(endpoint) and ("404" in str(gem_exc) or "405" in str(gem_exc) or _is_fatal_api_config_error(str(gem_exc))):
                oa_url = f"{_normalize_openai_base(endpoint)}/chat/completions"
                oa_body = {
                    "model": m_name,
                    "messages": [{
                        "role": "user",
                        "content": [
                            {"type": "text", "text": sys_prompt},
                            {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                        ],
                    }],
                    "temperature": 0.3,
                }
                oa_req = urllib.request.Request(
                    oa_url,
                    data=json.dumps(oa_body).encode("utf-8"),
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
                    method="POST",
                )
                try:
                    oa_raw = _urlopen_json(oa_req, timeout=60)
                    text = oa_raw["choices"][0]["message"]["content"]
                except Exception:
                    raise gem_exc
            else:
                raise
    else:
        m_name = model or "gpt-4o-mini"
        base = _normalize_openai_base(endpoint)
        url = f"{base}/chat/completions"
        body = {
            "model": m_name,
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": sys_prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                ],
            }],
            "temperature": 0.3,
        }
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
            method="POST",
        )
        raw = _urlopen_json(req, timeout=60)
        text = raw["choices"][0]["message"]["content"]

    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", str(text or "").strip(), flags=re.IGNORECASE)
    # 容错：有些模型会在 JSON 前后附带一句中文说明，精准截取最外层 {...} 或 [...]
    m_obj = re.search(r"(\{[\s\S]*\}|\[[\s\S]*\])", cleaned)
    if m_obj:
        cleaned = m_obj.group(1)
    parsed = json.loads(cleaned)
    raw_folders = []
    if isinstance(parsed, dict) and isinstance(parsed.get("folders"), list):
        raw_folders = parsed["folders"]
    elif isinstance(parsed, list):
        # 兼容扁平数组输出：按 group 字段自动归组
        grouped: dict[str, list] = {}
        for item in parsed:
            if isinstance(item, dict):
                gname = str(item.get("group") or item.get("folder") or "AI 规划图层组")
                grouped.setdefault(gname, []).append(item)
        raw_folders = [{"name": k, "layers": v} for k, v in grouped.items()]

    folders_out = []
    for fi, f in enumerate(raw_folders, 1):
        kids = []
        for l in f.get("layers") or []:
            lid = re.sub(r"[^A-Za-z0-9_\-]", "", str(l.get("id") or f"L{fi:02d}")) or f"L{fi:02d}"
            kids.append(_make_todo_layer(
                lid,
                str(l.get("name") or lid),
                str(l.get("motion") or ""),
                str(l.get("whitelist") or ""),
                str(l.get("blacklist") or ""),
                str(l.get("blend_mode") or "normal"),
            ))
        if kids:
            folders_out.append({
                "id": f"F_AI_{fi}",
                "kind": "folder",
                "name": str(f.get("name") or f"分组 {fi}"),
                "collapsed": False,
                "opacity": 100,
                "blend_mode": "normal",
                "children": kids,
            })
    if not folders_out:
        raise ValueError("视觉模型返回的契约表为空，请检查模型名称或重试。")
    return folders_out


@v1_bp.route("/presets/templates", methods=["GET"])
def v1_plan_templates():
    out = [{k: v for k, v in tpl.items() if k != "build"} for tpl in LAYER_PLAN_TEMPLATES.values()]
    return jsonify({"ok": True, "templates": out})


@v1_bp.route("/projects/<project_id>/plan-layers", methods=["POST"])
def v1_plan_layers(project_id: str):
    """一键规划当前工程的《分层契约表》：支持内置预设模板（0门槛）或用户自配视觉模型自动看图规划。"""
    srv = _srv()
    payload = request.get_json(force=True) or {}
    mode = (payload.get("mode") or "preset").strip()  # preset | ai_vision
    template_id = (payload.get("template_id") or "anime_character_16").strip()
    replace_empty = bool(payload.get("replace_empty", True))

    with srv._LOCK:
        try:
            data, cfg_path = srv.load_project(project_id)
        except FileNotFoundError:
            return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404

        if mode == "ai_vision":
            try:
                new_folders = _call_ai_vision_planner(Path(data["original_image"]), load_user_settings())
            except Exception as exc:
                return jsonify({"ok": False, "error": f"AI 看图规划失败：{exc}"}), 400
        else:
            tpl = LAYER_PLAN_TEMPLATES.get(template_id)
            if not tpl:
                return jsonify({"ok": False, "error": f"未知模板：{template_id}"}), 400
            new_folders = tpl["build"]()

        tree = srv.ensure_tree(data)
        orig_nodes = [n for n in tree if n.get("kind") != "folder" and n.get("is_original")]
        non_orig = [n for n in tree if not (n.get("kind") != "folder" and n.get("is_original"))]
        existing_real_layers = [l for l in srv.flatten_layers(non_orig) if not l.get("is_original")]

        if replace_empty and len(existing_real_layers) == 0:
            data["tree"] = orig_nodes + new_folders
        else:
            # 保留已有已出图/自定义层，把新规划的文件夹追加进来并避免 ID 冲突
            used_ids = {l.get("id") for l in srv.flatten_layers(tree)}
            used_fids = {n.get("id") for n in tree if n.get("kind") == "folder"}
            for f in new_folders:
                if f["id"] in used_fids:
                    f["id"] = f"{f['id']}_{int(time.time()) % 1000}"
                for c in f.get("children") or []:
                    if c["id"] in used_ids:
                        c["id"] = f"{c['id']}_{len(used_ids) + 1}"
                    used_ids.add(c["id"])
            data["tree"] = tree + new_folders

        data["updated_at"] = int(time.time())
        data["tree"] = srv.strip_runtime_fields(data["tree"])
        data.pop("layers", None)
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    added_count = sum(len(f.get("children") or []) for f in new_folders)
    publish_event("tree_changed", {"project_id": project_id, "reason": "plan_layers", "added": added_count})
    return jsonify({"ok": True, "added_count": added_count, "mode": mode, "prompt": _build_contract_prompt(data)})


@v1_bp.route("/projects/<project_id>/layers", methods=["POST"])
def v1_create_layer(project_id: str):
    """在工程指定文件夹内新建单个待拆图层（含白名单/黑名单/动态用途契约）。"""
    srv = _srv()
    payload = request.get_json(force=True) or {}
    name = (payload.get("name") or "").strip()
    if not name:
        return jsonify({"ok": False, "error": "请输入图层名称"}), 400

    with srv._LOCK:
        try:
            data, cfg_path = srv.load_project(project_id)
        except FileNotFoundError:
            return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404

        tree = srv.ensure_tree(data)
        lid = re.sub(r"[^A-Za-z0-9_\-]", "", (payload.get("id") or "").strip()) or _next_layer_id(tree)
        if srv.find_node_in_tree(tree, lid) is not None:
            lid = _next_layer_id(tree)
        node = _make_todo_layer(
            lid=lid,
            name=name,
            motion=(payload.get("motion") or "").strip(),
            white=(payload.get("whitelist") or "").strip(),
            black=(payload.get("blacklist") or "").strip(),
            blend=(payload.get("blend_mode") or "normal").strip(),
            ltype=(payload.get("type") or "实心物体层").strip(),
        )
        folder_id = (payload.get("folder_id") or "").strip()
        target_folder = srv.find_node_in_tree(tree, folder_id) if folder_id else None
        if target_folder and target_folder.get("kind") == "folder":
            target_folder.setdefault("children", []).append(node)
            target_folder["collapsed"] = False
        else:
            tree.append(node)

        data["tree"] = srv.strip_runtime_fields(tree)
        data.pop("layers", None)
        data["updated_at"] = int(time.time())
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("tree_changed", {"project_id": project_id, "reason": "layer_created", "layer_id": lid})
    return jsonify({"ok": True, "layer": node}), 201


@v1_bp.route("/projects/<project_id>/layers/<layer_id>", methods=["PATCH", "DELETE"])
def v1_modify_or_delete_layer(project_id: str, layer_id: str):
    """编辑图层契约信息（名称/白名单/黑名单/动态用途）或安全删除图层/文件夹（严禁删除 L00）。"""
    srv = _srv()
    with srv._LOCK:
        try:
            data, cfg_path = srv.load_project(project_id)
        except FileNotFoundError:
            return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404

        tree = srv.ensure_tree(data)
        node = srv.find_node_in_tree(tree, layer_id)
        if node is None:
            return jsonify({"ok": False, "error": f"找不到节点 {layer_id}"}), 404
        if node.get("is_original"):
            return jsonify({"ok": False, "error": "原画顶层参考 L00 不允许修改或删除"}), 400

        if request.method == "DELETE":
            loc = srv._find_parent_and_index(tree, layer_id)
            if loc is None:
                return jsonify({"ok": False, "error": "删除定位失败"}), 404
            # 删除前自动落盘工程还原点（关软件重开也能一键找回误删图层！）
            try:
                srv._save_project_checkpoint(
                    cfg_path,
                    data,
                    tag="before_delete",
                    label=f"删除「{node.get('name', layer_id)}」前自动保护",
                )
            except Exception:
                pass
            parent_list, idx, _ = loc
            parent_list.pop(idx)
            data["tree"] = srv.strip_runtime_fields(tree)
            data.pop("layers", None)
            data["updated_at"] = int(time.time())
            cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            publish_event("tree_changed", {"project_id": project_id, "reason": "node_deleted", "node_id": layer_id})
            return jsonify({"ok": True, "deleted": layer_id})

        payload = request.get_json(force=True) or {}
        for field in ("name", "motion", "whitelist", "blacklist", "type", "blend_mode"):
            if field in payload and payload[field] is not None:
                node[field] = str(payload[field]).strip()
        data["tree"] = srv.strip_runtime_fields(tree)
        data.pop("layers", None)
        data["updated_at"] = int(time.time())
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("tree_changed", {"project_id": project_id, "reason": "layer_updated_meta", "layer_id": layer_id})
    return jsonify({"ok": True, "layer": node})


@v1_bp.route("/projects/<project_id>/export-prompt", methods=["GET", "POST"])
def v1_export_prompt(project_id: str):
    """生成当前工程完整可复制的《分层契约 + 真剥洋葱》标准 AI 拆图指令。"""
    srv = _srv()
    try:
        data, _ = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404
    return jsonify({"ok": True, "prompt": _build_contract_prompt(data)})


@v1_bp.route("/openapi.json")
def v1_openapi():
    spec = {
        "openapi": "3.1.0",
        "info": {
            "title": "LayerCraft Studio Open API",
            "version": "2.0.0",
            "description": "开源 AI 拆图工作台标准 REST + SSE 接口：支持外部脚本、ComfyUI、Live2D 管线与多模型 Agent 接入。",
        },
        "servers": [{"url": "/"}],
        "paths": {
            "/api/v1/health": {"get": {"summary": "服务健康检查与连接数"}},
            "/api/v1/settings": {
                "get": {"summary": "获取工作台偏好设置与自定义快捷键"},
                "put": {"summary": "更新并持久化偏好设置与快捷键"},
            },
            "/api/v1/events": {"get": {"summary": "SSE 实时增量事件流（layer_updated / progress_updated / review_changed / tree_changed）"}},
            "/api/v1/projects": {
                "get": {"summary": "列出全部拆图工程"},
                "post": {"summary": "上传原图创建新拆图工程 (multipart/form-data: image, title?, project_id?)"},
            },
            "/api/v1/projects/{project_id}": {"get": {"summary": "读取工程完整分层树、状态与指纹"}},
            "/api/v1/projects/{project_id}/layers/{layer_id}/upload": {
                "post": {"summary": "上传或更新单层 RGBA PNG（multipart: file, name?, folder_id?, blend_mode?, note?）"}
            },
            "/api/project/{project_id}/layer/{layer_id}/review": {
                "post": {"summary": "提交图层验收状态（approved / rework / pending_review）与意见"}
            },
            "/api/project/{project_id}/layer/{layer_id}/progress": {
                "post": {"summary": "推送图层拆补实时进度（0-100%）"}
            },
            "/api/project/{project_id}/layer/{layer_id}/style": {
                "post": {"summary": "更新图层或文件夹混合模式与不透明度"}
            },
            "/api/project/{project_id}/layer/{layer_id}/offset": {
                "post": {"summary": "无损固化图层 (dx, dy) 像素位移写回 PNG"}
            },
            "/api/v1/projects/{project_id}/auto-sort": {"post": {"summary": "像素遮挡真值 + 动画深度语义自动排序"}},
            "/api/v1/projects/{project_id}/export/psd": {"get": {"summary": "导出标准嵌套文件夹 + PackBits RLE 压缩 PSD"}},
            "/api/v1/projects/{project_id}/export/zip": {"get": {"summary": "导出分层 PNG + contract.json 归档包"}},
        },
    }
    return jsonify(spec)


@v1_bp.route("/docs")
def v1_docs():
    """零外部 CDN 依赖的离线交互式 API 文档与在线试调页。"""
    html = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>LayerCraft Studio · Open API v1 文档</title>
<style>
  body{margin:0;background:#f6f5f2;color:#1d2129;font-family:"HarmonyOS Sans SC","Microsoft YaHei UI",sans-serif;line-height:1.6}
  .wrap{max-width:980px;margin:0 auto;padding:36px 24px 72px}
  header{display:flex;justify-content:space-between;align-items:center;margin-bottom:28px;padding-bottom:18px;border-bottom:1px solid #e5e3dc}
  h1{margin:0;font-size:24px;font-weight:700;letter-spacing:-0.01em}
  .sub{color:#5c6470;font-size:14px;margin-top:4px}
  .btn{display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:10px;border:1px solid #d7d4cb;background:#fff;color:#1d2129;text-decoration:none;font-size:13px;font-weight:600;cursor:pointer}
  .btn.primary{background:#2d8a68;border-color:#2d8a68;color:#fff}
  .card{background:#fff;border:1px solid #e7e5de;border-radius:14px;padding:18px 20px;margin-bottom:14px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
  .ep{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  .m{font-family:monospace;font-size:12px;font-weight:700;padding:3px 9px;border-radius:6px;min-width:52px;text-align:center}
  .GET{background:#e7f5ef;color:#1d6b4f}.POST{background:#e8f1fc;color:#1d4ed8}.PUT{background:#fef3c7;color:#92400e}
  .path{font-family:monospace;font-size:14px;font-weight:600;color:#111827}
  .desc{color:#5c6470;font-size:13px;margin-top:6px}
  pre{background:#181a1f;color:#e5e7eb;padding:14px;border-radius:10px;overflow:auto;font-size:12.5px;margin-top:12px}
  .try-out{margin-left:auto}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>LayerCraft Studio · Open API v1</h1>
      <div class="sub">开源 AI 拆图工作台标准 REST + SSE 接口规范（支持 Python / ComfyUI / Agent 直接集成）</div>
    </div>
    <div style="display:flex;gap:10px">
      <a class="btn" href="/api/v1/openapi.json" target="_blank">下载 OpenAPI JSON</a>
      <a class="btn primary" href="/">返回工作台</a>
    </div>
  </header>
  <div id="list"></div>
  <div class="card">
    <strong>Python 快速接入示例（上传一层透明 PNG 并推送实时刷新）</strong>
    <pre>import requests

base = "http://127.0.0.1:39590"
# 1. 创建新拆图工程
r = requests.post(f"{base}/api/v1/projects", data={"title": "我的立绘"}, files={"image": open("orig.png", "rb")})
pid = r.json()["project_id"]

# 2. 上传单层 RGBA PNG（工作台通过 SSE 零闪烁秒级热更新）
requests.post(
    f"{base}/api/v1/projects/{pid}/layers/L05/upload",
    data={"name": "L05_前发碎刘海", "folder_id": "F_CHAR", "blend_mode": "normal"},
    files={"file": open("L05.png", "rb")},
)

# 3. 导出标准嵌套文件夹 PSD
psd = requests.get(f"{base}/api/v1/projects/{pid}/export/psd").content
open(f"{pid}.psd", "wb").write(psd)</pre>
  </div>
  <pre id="out" style="display:none"></pre>
</div>
<script>
fetch('/api/v1/openapi.json').then(r=>r.json()).then(spec=>{
  const root = document.getElementById('list');
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const [method, info] of Object.entries(ops)) {
      const M = method.toUpperCase();
      const card = document.createElement('div');
      card.className = 'card';
      const canTry = M === 'GET' && !path.includes('{') && !path.endsWith('/events');
      card.innerHTML = `<div class="ep"><span class="m ${M}">${M}</span><span class="path">${path}</span>${canTry ? `<button class="btn try-out" data-p="${path}">在线测试</button>` : ''}</div><div class="desc">${info.summary || ''}</div>`;
      root.appendChild(card);
    }
  }
  root.onclick = async (e) => {
    const btn = e.target.closest('button[data-p]');
    if (!btn) return;
    const out = document.getElementById('out');
    out.style.display = 'block';
    out.textContent = '请求中...';
    const r = await fetch(btn.dataset.p);
    out.textContent = JSON.stringify(await r.json(), null, 2);
    out.scrollIntoView({ behavior: 'smooth' });
  };
});
</script>
</body>
</html>"""
    return Response(html, mimetype="text/html; charset=utf-8")


# =============================================================================
# 4.5. AI 自动拆层执行引擎（Gemini / OpenAI Image API 直出 + 已知底色 Alpha 反解去毛边 + 外部 Agent 批量派单）
# =============================================================================

_SPLIT_JOBS_LOCK = threading.RLock()
_SPLIT_JOBS: dict[str, dict[str, Any]] = {}


def _choose_key_color(layer: dict) -> str:
    """根据部件材质/语义自动选择抠图底色策略：
    - 最底层纯背景/底板/天幕/空场景 -> opaque_bg（100% 不透明满幅去前景补全，绝不蓝幕抠蓝天！）
    - screen/lighter 发光特效/冲击波/速度线/烟尘 -> pure_black（纯黑底提取发光/半透明白烟，零发灰！）
    - 浅白/皮肤/面部/角色身体/四肢/衣物/云雪 -> royal_blue（纯宝蓝底，绝不把白脸/白身抠透明！）
    - 其余深色/高饱和部件 -> pure_white
    """
    name_l = str(layer.get("name", "")).lower()
    wl_l = str(layer.get("whitelist", "")).lower()
    text = f"{name_l} {wl_l}"
    bm = str(layer.get("blend_mode", "normal")).lower()

    bg_keywords = ("背景", "底板", "天幕", "空场景", "远空", "天空底", "背景底", "backdrop", "background", "sky_bg")
    if any(k in name_l for k in bg_keywords):
        return "opaque_bg"

    fx_keywords = ("冲击波", "速度线", "光效", "星光", "粒子", "火焰", "烟尘", "光晕", "光束", "流光", "特效", "glow", "spark", "smoke")
    if bm in ("screen", "lighter") or any(k in name_l for k in fx_keywords):
        return "pure_black"

    blue_keywords = (
        "白", "面", "脸", "头", "肤", "光头", "躯干", "身", "衣", "裙", "角色", "肢", "爪", "足", "腿", "手", "臂",
        "耳", "尾", "兔", "猫", "犬", "口罩", "绷带", "衬衫", "水手服", "云", "雪", "眼白", "月", "光", "雾",
        "white", "face", "head", "skin", "body", "mask", "hand", "arm", "leg",
    )
    if any(k in text for k in blue_keywords):
        return "royal_blue"
    return "pure_white"


def _unmix_isolated_part(gen_pil: Image.Image, orig_rgb: np.ndarray, key_mode: str) -> np.ndarray:
    """支持 opaque_bg（满幅不透明背景）/ pure_black（纯黑发光特效）/ royal_blue / pure_white 四种模式。"""
    import cv2

    H, W = orig_rgb.shape[:2]
    sq_size = max(H, W)
    pad_l = (sq_size - W) // 2
    pad_t = (sq_size - H) // 2

    gen_sq = np.asarray(gen_pil.convert("RGB").resize((sq_size, sq_size), Image.LANCZOS), dtype=np.float32)
    rgb = gen_sq[pad_t : pad_t + H, pad_l : pad_l + W]

    if key_mode == "opaque_bg":
        # 底层纯净背景：绝不做抠图去底！未遮挡匹配区域温和锁死原画质感，全画幅 100% 不透明 (alpha=255)
        sim = np.linalg.norm(rgb - orig_rgb, axis=-1) < 38.0
        lock_w = cv2.GaussianBlur(sim.astype(np.float32), (0, 0), 1.5)[..., None]
        out_rgb = rgb * (1.0 - lock_w) + orig_rgb * lock_w
        rgba_u8 = np.zeros((H, W, 4), dtype=np.uint8)
        rgba_u8[..., :3] = np.clip(np.round(out_rgb), 0, 255).astype(np.uint8)
        rgba_u8[..., 3] = 255
        return rgba_u8

    if key_mode == "pure_black":
        # 纯黑底发光/白色冲击波/烟尘特效：按最大通道亮度平滑反解 Alpha，零灰底、零硬锯齿
        mx = rgb.max(axis=-1)
        alpha = np.clip((mx - 14.0) / 225.0, 0.0, 1.0) * 255.0
        alpha = cv2.GaussianBlur(alpha.astype(np.float32), (0, 0), 0.45)
        alpha[alpha < 8.0] = 0.0
        a_n = np.maximum(alpha / 255.0, 0.08)[..., None]
        # 反解去黑底变暗：C_fg = C_obs / alpha
        out_rgb = np.clip(rgb / a_n, 0.0, 255.0)
        rgba_u8 = np.zeros((H, W, 4), dtype=np.uint8)
        rgba_u8[..., :3] = np.where(alpha[..., None] > 0.0, np.round(out_rgb), 0).astype(np.uint8)
        rgba_u8[..., 3] = np.clip(np.round(alpha), 0, 255).astype(np.uint8)
        return rgba_u8

    if key_mode == "royal_blue":
        b_col = np.median(rgb[10:80, 10:80].reshape(-1, 3), axis=0).astype(np.float32)
        bg = np.broadcast_to(b_col[None, None, :], rgb.shape).copy()
        r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
        b_ex = b - np.maximum(r, g)
        dist_b = np.linalg.norm(rgb - bg, axis=-1)
        is_bg = ((b_ex > 55.0) & (r < 95.0) & (g < 135.0) & (dist_b < 145.0)) | ((b > 130.0) & (b_ex > 72.0) & (r < 85.0))
        core = (~is_bg).astype(np.uint8)
        core = cv2.morphologyEx(core, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
        core[is_bg] = 0
    else:
        bg = np.full_like(rgb, 255.0)
        dist_w = np.linalg.norm(rgb - bg, axis=-1)
        core = (dist_w > 26.0).astype(np.uint8)
        core = cv2.morphologyEx(core, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))

    # 清除极小孤立噪点
    num, lbl, st, _ = cv2.connectedComponentsWithStats(core, connectivity=8)
    clean_core = np.zeros_like(core)
    for i in range(1, num):
        if int(st[i, cv2.CC_STAT_AREA]) >= 80:
            clean_core[lbl == i] = 1
    if not clean_core.any():
        return np.zeros((H, W, 4), dtype=np.uint8)

    # 已知背景色 Alpha 反解 + 严格去溢色
    inner = cv2.erode(clean_core, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    if not inner.any():
        inner = clean_core
    f_clean = rgb.copy()
    valid = inner > 0
    for _ in range(6):
        vf = valid.astype(np.float32)
        vs = cv2.boxFilter(vf, -1, (3, 3), normalize=False)
        rs = cv2.boxFilter(f_clean * vf[..., None], -1, (3, 3), normalize=False)
        fill_m = (~valid) & (vs > 0.5)
        if not fill_m.any():
            break
        f_clean[fill_m] = rs[fill_m] / np.maximum(vs[fill_m, None], 1e-4)
        valid[fill_m] = True

    outer = cv2.dilate(clean_core, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    band = (outer > 0) & (inner == 0)
    v_fb = f_clean - bg
    v_ib = rgb - bg
    denom = (v_fb * v_fb).sum(axis=-1)
    dot = (v_ib * v_fb).sum(axis=-1)
    proj_a = np.clip(dot / np.maximum(denom, 180.0), 0.0, 1.0)
    alpha = np.zeros((H, W), dtype=np.float32)
    alpha[inner > 0] = 255.0
    alpha[band] = np.clip(proj_a[band] * 255.0, 0.0, 255.0)
    alpha = np.where(inner > 0, 255.0, np.where(outer > 0, cv2.GaussianBlur(alpha, (0, 0), 0.45), 0.0))
    alpha[alpha < 8.0] = 0.0

    defringe_w = np.clip((250.0 - alpha) / 95.0, 0.0, 1.0)[..., None]
    out_rgb = rgb * (1.0 - defringe_w) + f_clean * defringe_w
    if key_mode == "royal_blue":
        ex_b = out_rgb[..., 2] - np.maximum(out_rgb[..., 0], out_rgb[..., 1])
        sp = (alpha > 0.0) & ((ex_b > 24.0) | ((alpha < 252.0) & (ex_b > 12.0)))
        if sp.any():
            out_rgb[..., 2] = np.where(sp, np.maximum(out_rgb[..., 0], out_rgb[..., 1]) + 8.0, out_rgb[..., 2])

    rgba = np.zeros((H, W, 4), dtype=np.float32)
    rgba[..., :3] = np.where(alpha[..., None] > 0.0, np.clip(out_rgb, 0.0, 255.0), 0.0)
    rgba[..., 3] = alpha

    # 亚像素边缘对齐到原画 + 未遮挡内部无损锁死原画色彩
    fg_er = cv2.erode((alpha > 180.0).astype(np.float32), np.ones((5, 5), np.uint8))
    if fg_er.sum() > 400:
        g1 = cv2.cvtColor(np.clip(orig_rgb, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32)
        g2 = cv2.cvtColor(np.clip(rgba[..., :3], 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32)
        e1 = np.sqrt(cv2.Sobel(g1, cv2.CV_32F, 1, 0, ksize=3) ** 2 + cv2.Sobel(g1, cv2.CV_32F, 0, 1, ksize=3) ** 2 + 1.0)
        e2 = np.sqrt(cv2.Sobel(g2, cv2.CV_32F, 1, 0, ksize=3) ** 2 + cv2.Sobel(g2, cv2.CV_32F, 0, 1, ksize=3) ** 2 + 1.0) * fg_er
        (dx, dy), resp = cv2.phaseCorrelate(e2, e1)
        if resp > 0.04 and abs(dx) <= 20.0 and abs(dy) <= 20.0:
            a_n = np.clip(rgba[..., 3:4] / 255.0, 0.0, 1.0)
            pm = np.concatenate([rgba[..., :3] * a_n, rgba[..., 3:4]], axis=-1)
            pm_w = cv2.warpAffine(pm, np.float32([[1, 0, dx], [0, 1, dy]]), (W, H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
            aw = np.clip(pm_w[..., 3:4] / 255.0, 0.0, 1.0)
            rgba[..., :3] = np.where(aw > 1e-4, np.clip(pm_w[..., :3] / np.maximum(aw, 1e-4), 0.0, 255.0), 0.0)
            rgba[..., 3:4] = np.clip(pm_w[..., 3:4], 0.0, 255.0)

    solid_in = cv2.erode((rgba[..., 3] > 235.0).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    sim = np.linalg.norm(rgba[..., :3] - orig_rgb, axis=-1) < 52.0
    lock_w = cv2.GaussianBlur((solid_in & sim).astype(np.float32), (0, 0), 1.2)[..., None]
    rgba[..., :3] = rgba[..., :3] * (1.0 - lock_w) + orig_rgb * lock_w
    u8 = np.clip(np.round(rgba), 0, 255).astype(np.uint8)
    u8[u8[..., 3] == 0, :3] = 0
    return u8


def _normalize_gemini_base(endpoint: str) -> str:
    """将各种中转站 Base URL 稳健归一化为 Gemini 原生 /v1beta 基址，避免用户误填 /v1 或 /chat/completions 导致 404/503。"""
    ep = (endpoint or "").strip().rstrip("/")
    if not ep:
        return "https://generativelanguage.googleapis.com/v1beta"
    # 剔除用户从 OpenAI 文档复制过来的冗余尾部路径
    for suffix in ("/chat/completions", "/images/edits", "/images/generations", "/models"):
        if ep.lower().endswith(suffix):
            ep = ep[: -len(suffix)].rstrip("/")
    if ep.lower().endswith("/v1beta") or ep.lower().endswith("/v1alpha"):
        return ep
    # 大多数 OneAPI / NewAPI 中转站 Gemini 原生路由在 /v1beta 而非 /v1，自动纠正误填的 /v1
    if ep.lower().endswith("/v1"):
        ep = ep[:-3].rstrip("/")
    return f"{ep}/v1beta"


def _normalize_openai_base(endpoint: str) -> str:
    """将各种中转站 Base URL 稳健归一化为 OpenAI 兼容 /v1 基址。"""
    ep = (endpoint or "").strip().rstrip("/")
    if not ep:
        return "https://api.openai.com/v1"
    for suffix in ("/chat/completions", "/images/edits", "/images/generations", "/models"):
        if ep.lower().endswith(suffix):
            ep = ep[: -len(suffix)].rstrip("/")
    if ep.lower().endswith("/v1beta") or ep.lower().endswith("/v1alpha"):
        ep = ep.rsplit("/", 1)[0].rstrip("/")
    if ep.lower().endswith("/v1"):
        return ep
    return f"{ep}/v1"


def _is_fatal_api_config_error(msg: str) -> bool:
    """判断是否为必死配置/鉴权/渠道缺失错误（遇此类错误绝不盲目重试，且队列首层立即熔断）。"""
    low = (msg or "").lower()
    fatal_tokens = (
        "model_not_found",
        "no available channel",
        "does not exist",
        "invalid_api_key",
        "incorrect api key",
        "api key not valid",
        "permission_denied",
        "insufficient_quota",
        "quota exceeded",
        "余额不足",
        "令牌无效",
        "无可用渠道",
        "未找到模型",
        "http 401",
        "http 403",
    )
    return any(t in low for t in fatal_tokens)


def _is_custom_relay_endpoint(endpoint: str) -> bool:
    ep = (endpoint or "").strip().lower()
    if not ep:
        return False
    return not any(h in ep for h in ("generativelanguage.googleapis.com", "api.openai.com"))


def _classify_relay_models(models: list[str]) -> tuple[list[str], list[str], list[str]]:
    """将中转站返回的原始模型列表去重并智能分拣为：全部 / 生图拆层候选 / 看图规划候选。"""
    seen: set[str] = set()
    all_models: list[str] = []
    for raw_m in models:
        m = str(raw_m or "").strip()
        if m.startswith("models/"):
            m = m[7:]
        if not m or m in seen:
            continue
        seen.add(m)
        all_models.append(m)

    img_keys = (
        "banana", "flash-image", "pro-image", "image-preview", "image-gen", "imagen",
        "gpt-image", "dall-e", "dalle", "flux", "seedream", "kontext", "ideogram",
        "recraft", "midjourney", "mj-", "cogview", "kolors", "qwen-image", "image",
    )
    img_exclude = ("embedding", "moderation", "tts", "whisper", "audio", "realtime", "transcribe", "rerank", "video", "veo", "sora")
    vision_keys = ("flash", "pro", "gpt-4o", "gpt-4.1", "gpt-5", "claude", "gemini", "qwen", "vl", "vision")

    image_models: list[str] = []
    vision_models: list[str] = []
    for m in all_models:
        ml = m.lower()
        if any(ex in ml for ex in img_exclude):
            continue
        if any(k in ml for k in img_keys):
            image_models.append(m)
        elif any(k in ml for k in vision_keys):
            vision_models.append(m)

    # 生图候选按最适合二次元拆图的优先级排序（banana / gemini image / gpt-image 靠前）
    def _img_rank(name: str) -> tuple[int, str]:
        nl = name.lower()
        if "banana" in nl:
            return (0, nl)
        if "gemini" in nl and "image" in nl:
            return (1, nl)
        if "gpt-image" in nl:
            return (2, nl)
        if "seedream" in nl or "kontext" in nl or "flux" in nl:
            return (3, nl)
        return (4, nl)

    image_models.sort(key=_img_rank)
    return all_models, image_models, vision_models


def _fetch_models_by_protocol(protocol: str, endpoint: str, api_key: str, timeout: int = 18) -> list[str]:
    """按指定协议拉取中转站 / 官方的可用模型 ID 列表（兼容多种 JSON 字段形态）。"""
    import urllib.request

    if protocol == "gemini":
        base = _normalize_gemini_base(endpoint)
        url = f"{base}/models?key={api_key}"
        headers = {"x-goog-api-key": api_key}
        if _is_custom_relay_endpoint(endpoint):
            headers["Authorization"] = f"Bearer {api_key}"
        req = urllib.request.Request(url, headers=headers, method="GET")
        raw = _urlopen_json(req, timeout=timeout, max_retries=0)
        items = raw.get("models") or raw.get("data") or []
        out = []
        for m in items:
            if isinstance(m, dict):
                out.append(str(m.get("name") or m.get("id") or "").replace("models/", ""))
            elif isinstance(m, str):
                out.append(m.replace("models/", ""))
        return [x for x in out if x]

    base = _normalize_openai_base(endpoint)
    url = f"{base}/models"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {api_key}"}, method="GET")
    raw = _urlopen_json(req, timeout=timeout, max_retries=0)
    items = raw.get("data") or raw.get("models") or []
    out = []
    for m in items:
        if isinstance(m, dict):
            out.append(str(m.get("id") or m.get("name") or "").replace("models/", ""))
        elif isinstance(m, str):
            out.append(m.replace("models/", ""))
    return [x for x in out if x]


def _urlopen_json(req, timeout: int = 120, max_retries: int = 3) -> dict:
    import http.client
    import urllib.error
    import urllib.request
    # 注入标准客户端请求头，防止 Cloudflare WAF (1010) 拦截 Python 默认 urllib User-Agent！
    if not req.has_header("User-agent"):
        req.add_header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LayerCraftStudio/5.9")
    if not req.has_header("Accept"):
        req.add_header("Accept", "application/json, text/plain, */*")

    backoff_delays = (3.0, 7.0, 14.0)
    last_err: Exception | None = None
    for attempt in range(max_retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read().decode("utf-8", errors="ignore")[:380]
            except Exception:
                pass
            full_msg = f"HTTP {e.code} {e.reason}: {body or '请检查 API Key、模型名与中转地址'}"
            # 重要：很多 OneAPI / NewAPI 中转站给 model_not_found / 无可用渠道 返回 HTTP 503！遇到此类必死配置错误绝不白等重试！
            if _is_fatal_api_config_error(full_msg):
                raise RuntimeError(full_msg) from e
            # 对真正临时性的 429 限流 / 502 / 503 / 504 过载自动退避重试
            if e.code in (429, 502, 503, 504) and attempt < max_retries:
                time.sleep(backoff_delays[min(attempt, len(backoff_delays) - 1)])
                last_err = RuntimeError(f"HTTP {e.code} {e.reason}: {body or '服务繁忙/限流'}")
                continue
            raise RuntimeError(full_msg) from e
        except (urllib.error.URLError, http.client.IncompleteRead, http.client.RemoteDisconnected, TimeoutError, ConnectionResetError, OSError) as e:
            if attempt < max_retries:
                time.sleep(backoff_delays[min(attempt, len(backoff_delays) - 1)])
                last_err = e
                continue
            raise RuntimeError(f"网络请求失败：{e}") from e
    raise RuntimeError(str(last_err or "API 请求多次重试后仍失败"))


def _extract_image_from_chat_completion(raw: dict) -> Image.Image | None:
    """兼容 OneAPI / NewAPI / OpenRouter 中转 /v1/chat/completions 返回图像（markdown base64 / images 数组 / URL）。"""
    import base64
    import io
    import urllib.request

    choices = raw.get("choices") or []
    if not choices:
        return None
    msg = choices[0].get("message") or {}
    # 1. OpenRouter / 新中转 images 字段
    for img_item in msg.get("images") or []:
        url_str = (img_item.get("image_url") or {}).get("url") or img_item.get("url") or ""
        if url_str.startswith("data:image/") and "," in url_str:
            return Image.open(io.BytesIO(base64.b64decode(url_str.split(",", 1)[1]))).convert("RGB")
        if url_str.startswith("http"):
            with urllib.request.urlopen(url_str, timeout=60) as ir:
                return Image.open(io.BytesIO(ir.read())).convert("RGB")
    # 2. content 里嵌 data:image/...;base64,... 或 ![...](https://...)
    content = msg.get("content")
    if isinstance(content, list):
        parts_txt = []
        for p in content:
            if isinstance(p, dict):
                if p.get("type") == "image_url":
                    u = (p.get("image_url") or {}).get("url") or ""
                    if u.startswith("data:image/") and "," in u:
                        return Image.open(io.BytesIO(base64.b64decode(u.split(",", 1)[1]))).convert("RGB")
                    if u.startswith("http"):
                        with urllib.request.urlopen(u, timeout=60) as ir:
                            return Image.open(io.BytesIO(ir.read())).convert("RGB")
                if p.get("text"):
                    parts_txt.append(str(p["text"]))
        content = "\n".join(parts_txt)
    if isinstance(content, str):
        m_b64 = re.search(r"data:image/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)", content)
        if m_b64:
            return Image.open(io.BytesIO(base64.b64decode(re.sub(r"\s+", "", m_b64.group(1))))).convert("RGB")
        m_url = re.search(r"https?://[^\s\)\"'>]+(?:\.png|\.jpg|\.jpeg|\.webp)[^\s\)\"'>]*", content, re.I)
        if m_url:
            with urllib.request.urlopen(m_url.group(0), timeout=60) as ir:
                return Image.open(io.BytesIO(ir.read())).convert("RGB")
    return None


def _call_ai_split_single_layer(orig_path: Path, layer: dict, api_cfg: dict) -> tuple[Image.Image, str]:
    """调用用户自配的 Gemini Image 或 OpenAI Compatible（含 OneAPI/NewAPI/OpenRouter 中转）图像 API，按 1:1 纯白/纯宝蓝单件法拆出指定层。"""
    import base64
    import io
    import urllib.request

    provider = (api_cfg.get("provider") or "gemini").strip().lower()
    api_key = (api_cfg.get("apiKey") or "").strip()
    model = (api_cfg.get("model") or "").strip()
    endpoint = (api_cfg.get("endpoint") or "").strip().rstrip("/")
    if not api_key:
        raise ValueError("尚未填入 API Key")

    # 将原画 1:1 居中纯白衬底送给模型，确保输出长宽比和坐标 100% 锁死
    orig_im = Image.open(orig_path).convert("RGB")
    ow, oh = orig_im.size
    sq = max(ow, oh)
    sq_im = Image.new("RGB", (sq, sq), (255, 255, 255))
    sq_im.paste(orig_im, ((sq - ow) // 2, (sq - oh) // 2))
    if sq > 1536:
        sq_im = sq_im.resize((1536, 1536), Image.LANCZOS)
    buf = io.BytesIO()
    sq_im.save(buf, format="PNG")
    png_bytes = buf.getvalue()
    b64 = base64.b64encode(png_bytes).decode("ascii")

    key_mode = _choose_key_color(layer)
    rev_note = str(((layer.get("review") or {}).get("note")) or "").strip()
    rev_clause = f"\n- USER REVISION / FIX INSTRUCTION (HIGHEST PRIORITY): {rev_note}\n" if rev_note else ""

    if key_mode == "opaque_bg":
        prompt = (
            f"Exact 1:1 pixel-aligned clean background restoration task for [{layer.get('name', layer.get('id'))}].\n"
            f"- MUST KEEP & COMPLETE (Whitelist): {layer.get('whitelist') or layer.get('name')}.\n"
            f"- STRICTLY REMOVE (Blacklist): ALL foreground characters, weapons, speed lines, shockwaves, floating rocks, smoke overlays, and {layer.get('blacklist') or 'any foreground subjects'}.\n"
            f"- Output a 100% FULL-BLEED OPAQUE clean background filling the entire original artwork frame (keep the white letterbox bars outside the original frame unchanged, fill the entire original artwork area edge-to-edge with seamless sky/clouds/ground — NO green/blue/black cutout holes, NO blurry character ghosts!).\n"
            f"- Preserve the exact original camera framing, horizon line, colors, and anime brushwork.{rev_clause}"
        )
    elif key_mode == "pure_black":
        prompt = (
            f"Exact 1:1 pixel-aligned Live2D glowing/white FX isolation task for [{layer.get('name', layer.get('id'))}].\n"
            f"- MUST KEEP (Whitelist): {layer.get('whitelist') or layer.get('name')}.\n"
            f"- STRICTLY REMOVE (Blacklist): {layer.get('blacklist') or 'all characters, sky, ground, and unrelated elements'}.\n"
            f"- Place ONLY the requested bright/white FX cleanly on a 100% flat pitch-black (#000000) background, zero grey fog, zero dark sky residue.\n"
            f"- Keep exact original position, scale, and shape (NO redrawing, NO drift).{rev_clause}"
        )
    else:
        bg_desc = "100% flat solid royal blue (#0033CC)" if key_mode == "royal_blue" else "100% flat solid pure white (#FFFFFF)"
        prompt = (
            f"Exact 1:1 pixel-aligned Live2D layer isolation task. "
            f"From the input anime illustration, isolate ONLY this single part: [{layer.get('name', layer.get('id'))}].\n"
            f"- MUST KEEP (Whitelist): {layer.get('whitelist') or layer.get('name')}.\n"
            f"- STRICTLY REMOVE (Blacklist): {layer.get('blacklist') or 'everything else in the image'}.\n"
            f"- Replace ALL removed regions with a completely uniform {bg_desc} background, zero shadows, zero gradients, zero halo.\n"
            f"- Keep the exact original position, scale, anime lineart, brushwork, and colors unchanged (NO redrawing, NO style drift). "
            f"Only naturally complete hidden roots/edges cleanly where overlapped by upper parts.{rev_clause}"
        )

    def _try_openai_chat_image(target_model: str) -> Image.Image | None:
        oa_url = f"{_normalize_openai_base(endpoint)}/chat/completions"
        oa_body = {
            "model": target_model,
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                ],
            }],
            "modalities": ["image", "text"],
        }
        oa_req = urllib.request.Request(
            oa_url,
            data=json.dumps(oa_body).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
            method="POST",
        )
        oa_raw = _urlopen_json(oa_req, timeout=120)
        return _extract_image_from_chat_completion(oa_raw)

    if provider == "gemini":
        m_name = model or "gemini-2.5-flash-image-preview"
        base = _normalize_gemini_base(endpoint)
        url = f"{base}/models/{m_name}:generateContent?key={api_key}"
        body = {
            "contents": [{
                "parts": [
                    {"text": prompt},
                    {"inline_data": {"mime_type": "image/png", "data": b64}},
                ]
            }],
            "generationConfig": {"responseModalities": ["IMAGE", "TEXT"]},
        }
        headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
        if _is_custom_relay_endpoint(endpoint):
            headers["Authorization"] = f"Bearer {api_key}"
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            raw = _urlopen_json(req, timeout=120)
        except Exception as gem_exc:
            # 许多 OneAPI / NewAPI 中转站只把 Gemini/Banana 生图模型挂在 OpenAI /v1/chat/completions 通道下：自动静默尝试一次兜底！
            err_s = str(gem_exc)
            if _is_custom_relay_endpoint(endpoint) and ("404" in err_s or "405" in err_s or "not supported" in err_s.lower() or "model_not_found" in err_s.lower() or "no available channel" in err_s.lower()):
                try:
                    fb_img = _try_openai_chat_image(m_name)
                    if fb_img is not None:
                        return fb_img, key_mode
                except Exception:
                    pass
            raise
        for cand in raw.get("candidates") or []:
            for part in (cand.get("content") or {}).get("parts") or []:
                inl = part.get("inlineData") or part.get("inline_data")
                if inl and inl.get("data"):
                    img_bytes = base64.b64decode(inl["data"])
                    return Image.open(io.BytesIO(img_bytes)).convert("RGB"), key_mode
        # 部分中转站走 Gemini 路径却返回 OpenAI choices 结构，顺手兼容解析
        alt_img = _extract_image_from_chat_completion(raw)
        if alt_img is not None:
            return alt_img, key_mode
        raise RuntimeError(f"Gemini 模型未返回图像内容（请确认模型 {m_name} 支持图像输出）")

    # OpenAI 兼容模式：自动判断 /images/edits 还是中转站 /chat/completions（如用 OpenAI 协议调 Gemini/NanoBanana/Seedream！）
    m_name = model or "gpt-image-1"
    base = _normalize_openai_base(endpoint)
    is_chat_image_model = any(k in m_name.lower() for k in ("gemini", "banana", "flash-image", "pro-image", "image-preview", "seedream", "gpt-4o", "imagen"))

    if is_chat_image_model:
        img = _try_openai_chat_image(m_name)
        if img is not None:
            return img, key_mode
        raise RuntimeError(f"OpenAI 中转模型 {m_name} 未返回有效图像（请确认中转支持图像生成或切为 Gemini 原生模式）")

    # 标准 OpenAI /v1/images/edits（兼容 gpt-image-1 官方不接受 response_format 参数的细节！）
    url = f"{base}/images/edits"
    boundary = f"----LayerCraft{int(time.time() * 1000)}"
    fields = [("model", m_name), ("prompt", prompt), ("size", "1024x1024")]
    if "gpt-image" not in m_name.lower():
        fields.append(("response_format", "b64_json"))
    parts_b = []
    for k, v in fields:
        parts_b.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode("utf-8"))
    parts_b.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"orig.png\"\r\nContent-Type: image/png\r\n\r\n".encode("utf-8")
        + png_bytes + b"\r\n"
    )
    parts_b.append(f"--{boundary}--\r\n".encode("utf-8"))
    req = urllib.request.Request(
        url,
        data=b"".join(parts_b),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Authorization": f"Bearer {api_key}"},
        method="POST",
    )
    raw = _urlopen_json(req, timeout=120)
    item = (raw.get("data") or [{}])[0]
    if item.get("b64_json"):
        return Image.open(io.BytesIO(base64.b64decode(item["b64_json"]))).convert("RGB"), key_mode
    if item.get("url"):
        with urllib.request.urlopen(item["url"], timeout=60) as ir:
            return Image.open(io.BytesIO(ir.read())).convert("RGB"), key_mode
    raise RuntimeError("OpenAI 兼容接口未返回图像数据")


@v1_bp.route("/settings/test-api", methods=["POST"])
def v1_test_api():
    """多中转站自适应连通测试：拉取真实模型列表、智能推荐生图/规划模型、双协议自动探测并杜绝假绿灯！"""
    payload = request.get_json(force=True) or {}
    saved_api = (load_user_settings().get("api") or {})
    provider = (payload.get("provider") or saved_api.get("provider") or "gemini").strip().lower()
    if provider not in ("gemini", "openai"):
        provider = "gemini"
    api_key = (payload.get("apiKey") or saved_api.get("apiKey") or "").strip()
    endpoint = (payload.get("endpoint") or saved_api.get("endpoint") or "").strip()
    model = (payload.get("model") or saved_api.get("model") or "").strip()

    if not api_key:
        return jsonify({"ok": False, "error": "请先填入 API Key 再测试连接"}), 400

    t0 = time.perf_counter()
    primary_err: Exception | None = None
    models_raw: list[str] = []
    suggested_provider = ""
    alt_models_raw: list[str] = []

    try:
        models_raw = _fetch_models_by_protocol(provider, endpoint, api_key, timeout=18)
    except Exception as exc:
        primary_err = exc

    # 若使用自定义中转站：主协议失败、或主协议里找不到所填模型/生图模型时，自动跨协议静默探测一次另一协议！
    is_relay = _is_custom_relay_endpoint(endpoint)
    alt_proto = "openai" if provider == "gemini" else "gemini"
    all_primary, img_primary, vis_primary = _classify_relay_models(models_raw)
    primary_has_model = bool((not model) or any(m.lower() == model.lower() for m in all_primary))

    if is_relay and (primary_err is not None or (not primary_has_model) or (not img_primary)):
        try:
            alt_models_raw = _fetch_models_by_protocol(alt_proto, endpoint, api_key, timeout=14)
        except Exception:
            alt_models_raw = []

    all_alt, img_alt, vis_alt = _classify_relay_models(alt_models_raw)
    ms = int((time.perf_counter() - t0) * 1000)

    if primary_err is not None and not all_alt:
        return jsonify({"ok": False, "provider": provider, "latency_ms": ms, "error": str(primary_err)}), 502

    # 合并展示策略：主协议通了就优先展示主协议模型，同时合并另一协议独有的模型并标注是否建议切换协议
    if primary_err is not None and all_alt:
        suggested_provider = alt_proto
        all_models, image_models, vision_models = all_alt, img_alt, vis_alt
        model_found = bool((not model) or any(m.lower() == model.lower() for m in all_models))
    else:
        # 若所填模型在主协议没有、但在另一协议存在，提示切换协议
        if model and (not primary_has_model) and any(m.lower() == model.lower() for m in all_alt):
            suggested_provider = alt_proto
        elif (not img_primary) and img_alt:
            suggested_provider = alt_proto
        # 合并去重供用户一眼看到该站全部可用模型
        merged_raw = list(all_primary) + [m for m in all_alt if m not in set(all_primary)]
        all_models, image_models, vision_models = _classify_relay_models(merged_raw)
        model_found = bool((not model) or any(m.lower() == model.lower() for m in all_primary))

    rec_img = image_models[0] if image_models else ""
    rec_plan = vision_models[0] if vision_models else (all_models[0] if all_models else "")
    proto_label = "Gemini 原生协议" if provider == "gemini" else "OpenAI 兼容协议"
    alt_label = "OpenAI 兼容协议" if alt_proto == "openai" else "Gemini 原生协议"

    warning = ""
    if primary_err is not None and all_alt:
        warning = f"当前 {proto_label} 未连通，但自动探测到该中转站的「{alt_label}」可用（共 {len(all_models)} 个模型），请一键切换协议！"
        message = warning
    elif model and not model_found:
        if suggested_provider:
            warning = f"接口已通 ({ms}ms)，但当前 {proto_label} 中不存在「{model}」；已在「{alt_label}」检测到可用模型，建议切换协议或在下方一键点选！"
        elif image_models:
            warning = f"接口已通 ({ms}ms，共 {len(all_models)} 个模型)，但该站不存在「{model}」！请在下方点选该站真实生图模型（推荐：{rec_img}）。"
        else:
            warning = f"接口已通 ({ms}ms，共 {len(all_models)} 个模型)，但该分组不存在「{model}」且未检测到明显生图模型（请检查中转站令牌分组是否包含画图/Banana/Image 渠道）。"
        message = warning
    else:
        if not image_models and not model:
            warning = f"{proto_label} 已通 ({ms}ms，共 {len(all_models)} 个模型)，但未识别到明显生图模型，请确认分组是否包含画图渠道。"
            message = warning
        else:
            message = f"{proto_label} 连通成功 ({ms}ms，共 {len(all_models)} 个可用模型" + (f"，其中 {len(image_models)} 个生图模型" if image_models else "") + ")"

    return jsonify({
        "ok": True,
        "provider": provider,
        "latency_ms": ms,
        "model_count": len(all_models),
        "model_found": model_found,
        "models": all_models[:120],
        "image_models": image_models[:40],
        "vision_models": vision_models[:30],
        "recommended_image_model": rec_img,
        "recommended_plan_model": rec_plan,
        "suggested_provider": suggested_provider,
        "warning": warning,
        "message": message,
    })


# ============================================================================
# 内置多模态 AI 拆图对话助手（严格白名单沙箱：只操作当前拆图工程，绝无修改工作台代码/系统权限！）
# ============================================================================
_SAFE_CHAT_ACTIONS = {
    "run_qc_scan",
    "start_ai_split",
    "antialias_layer",
    "switch_view_mode",
    "select_layer",
    "open_planner",
    "toggle_fx_anim",
}


def _encode_image_to_b64_jpeg(img_path: Path, max_side: int = 1024) -> tuple[str, str] | None:
    import base64
    import io
    if not img_path.exists():
        return None
    try:
        im = Image.open(img_path)
        if im.mode == "RGBA":
            # 叠放在深灰网格/深色底上方便视觉模型看清透明边界与白边
            bg = Image.new("RGB", im.size, (28, 32, 38))
            bg.paste(im, mask=im.split()[3])
            im = bg
        else:
            im = im.convert("RGB")
        w, h = im.size
        if max(w, h) > max_side:
            sc = max_side / float(max(w, h))
            im = im.resize((max(1, int(round(w * sc))), max(1, int(round(h * sc)))), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=88)
        return "image/jpeg", base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception:
        return None


def _extract_safe_actions_from_reply(text: str) -> tuple[str, list[dict]]:
    """严格白名单解析 AI 建议的工作台工程动作，屏蔽任何未授权/系统/代码修改指令。"""
    actions: list[dict] = []

    def _repl(m):
        raw_json = m.group(1).strip()
        try:
            obj = json.loads(raw_json)
            if isinstance(obj, dict) and obj.get("action") in _SAFE_CHAT_ACTIONS:
                clean = {
                    "action": str(obj["action"]),
                    "label": str(obj.get("label") or obj["action"])[:40],
                    "layer_id": str(obj.get("layer_id") or "")[:40],
                    "mode": str(obj.get("mode") or "")[:24],
                }
                actions.append(clean)
        except Exception:
            pass
        return ""

    cleaned_text = re.sub(r"\[\[LC_ACTION:(\{.*?\})\]\]", _repl, text, flags=re.S).strip()
    return cleaned_text, actions[:4]


@v1_bp.route("/projects/<project_id>/ai-chat", methods=["POST"])
def v1_project_ai_chat(project_id: str):
    """内置多模态 AI 拆图对话助手：用户可发文字+参考图+当前画布/图层截图与自配模型沟通拆图与修图需求。
    安全红线：后端纯只读上下文 + 严格 7 项工程动作白名单，用户与模型绝对无法修改工作台源码、配置或执行系统命令。
    """
    import urllib.request

    srv = _srv()
    payload = request.get_json(force=True) or {}
    user_msg = (payload.get("message") or "").strip()
    if not user_msg and not payload.get("images"):
        return jsonify({"ok": False, "error": "请输入消息或附带一张图片"}), 400

    saved_api = load_user_settings().get("api") or {}
    provider = (payload.get("api_provider") or saved_api.get("provider") or "gemini").strip().lower()
    api_key = (payload.get("api_key") or saved_api.get("apiKey") or "").strip()
    endpoint = (payload.get("api_endpoint") or saved_api.get("endpoint") or "").strip()
    model = (payload.get("api_model") or saved_api.get("planModel") or saved_api.get("model") or "").strip()
    if not api_key:
        return jsonify({
            "ok": False,
            "error": "尚未配置 API Key。请点击右上角「API设置」填入你自己的 Gemini 或 OpenAI/中转站 Key 后即可对话。",
        }), 400
    # 智能识别：Google 官方 Key (AIza...) 即使没改服务商下拉也自动走 Gemini 原生协议
    if provider not in ("gemini", "openai") and api_key.startswith("AIza"):
        provider = "gemini"

    # 读取当前工程只读上下文
    proj_summary = "当前未打开具体工程。"
    attached_imgs: list[tuple[str, str]] = []
    selected_id = (payload.get("selected_layer_id") or "").strip()
    try:
        data, _ = srv.load_project(project_id)
        flat = srv.flatten_layers(srv.ensure_tree(data))
        layer_lines = []
        for l in flat[:35]:
            st = l.get("status", "todo")
            layer_lines.append(f"- [{l.get('id')}] {l.get('name')} ({st}, blend={l.get('blend_mode','normal')})")
        sel_node = srv.find_node_in_tree(srv.ensure_tree(data), selected_id) if selected_id else None
        sel_desc = ""
        if sel_node and sel_node.get("kind") != "folder":
            sel_desc = (
                f"\n当前选中图层：[{sel_node.get('id')}] {sel_node.get('name')}\n"
                f"白名单：{sel_node.get('whitelist') or '未填'} | 黑名单：{sel_node.get('blacklist') or '未填'}\n"
                f"审图备注：{((sel_node.get('review') or {}).get('note') or '无')}"
            )
        proj_summary = (
            f"当前工程：{data.get('title')} ({data.get('canvas_width')}×{data.get('canvas_height')})\n"
            f"图层清单（共 {len(flat)} 层）：\n" + "\n".join(layer_lines) + sel_desc
        )
        # 按需自动附带当前选中层 & 原画截图（缩小至 <=1024px 省 token）
        if payload.get("include_original") and data.get("original_image"):
            enc = _encode_image_to_b64_jpeg(Path(data["original_image"]), 1024)
            if enc:
                attached_imgs.append(enc)
        if payload.get("include_current_layer") and sel_node and not sel_node.get("is_original") and sel_node.get("filename"):
            enc = _encode_image_to_b64_jpeg(Path(data["layers_dir"]) / sel_node["filename"], 1024)
            if enc:
                attached_imgs.append(enc)
    except Exception:
        pass

    # 追加用户手动上传/粘贴的图片（限制最多 3 张防超大）
    for raw_url in (payload.get("images") or [])[:3]:
        if isinstance(raw_url, str) and raw_url.startswith("data:image/") and "," in raw_url:
            head, b64_part = raw_url.split(",", 1)
            mime = head.split(";")[0].replace("data:", "") or "image/png"
            attached_imgs.append((mime, b64_part))

    system_prompt = (
        "你是内置于 LayerCraft Studio 的「AI 拆图与精修顾问」。请全程使用自然、直接的简体中文回答。\n"
        "【严格安全红线】你只能围绕当前二次元插画/动态壁纸/Live2D 拆层工程提供拆图规划、质检诊断、修图/重绘建议、特效参数建议；"
        "你没有任何修改 LayerCraft Studio 软件代码、界面、插件、服务器或执行本机命令的权限，如果用户要求修改工作台本身或执行系统操作，请礼貌告知「工作台更新与源码修改仅限开发者维护，本助手仅协助当前拆图工程」。\n"
        "【可选快捷工程动作】如确有必要建议用户一键触发工程动作，可在回复末尾附带最多 2 个合法标签（仅限以下 7 种白名单 action）：\n"
        "- [[LC_ACTION:{\"action\":\"run_qc_scan\",\"label\":\"运行像素级自动找茬\"}]]\n"
        "- [[LC_ACTION:{\"action\":\"open_planner\",\"label\":\"打开拆层契约规划向导\"}]]\n"
        "- [[LC_ACTION:{\"action\":\"start_ai_split\",\"label\":\"打开 AI 自动拆层执行台\"}]]\n"
        "- [[LC_ACTION:{\"action\":\"antialias_layer\",\"label\":\"对当前层执行边缘抗锯齿\"}]]\n"
        "- [[LC_ACTION:{\"action\":\"switch_view_mode\",\"mode\":\"black\",\"label\":\"切纯黑底查白边\"}]]\n"
        "- [[LC_ACTION:{\"action\":\"toggle_fx_anim\",\"label\":\"打开特效动画预览工坊\"}]]\n"
        "- [[LC_ACTION:{\"action\":\"select_layer\",\"layer_id\":\"L08A\",\"label\":\"定位到指定图层\"}]]\n\n"
        f"【当前工程实时上下文】\n{proj_summary}"
    )

    history = (payload.get("history") or [])[-8:]
    t0 = time.perf_counter()
    try:
        if provider == "gemini":
            # 聊天对话优先用文本+视觉模型（若用户填了纯生图模型则平滑沿用其模型名）
            m_name = model or "gemini-2.5-flash"
            base = _normalize_gemini_base(endpoint)
            url = f"{base}/models/{m_name}:generateContent?key={api_key}"
            contents = []
            for h in history:
                role = "model" if h.get("role") == "assistant" else "user"
                txt = str(h.get("text") or "").strip()
                if txt:
                    contents.append({"role": role, "parts": [{"text": txt}]})
            cur_parts = []
            if user_msg:
                cur_parts.append({"text": user_msg})
            for mime, b64_s in attached_imgs:
                cur_parts.append({"inline_data": {"mime_type": mime, "data": b64_s}})
            contents.append({"role": "user", "parts": cur_parts})
            body = {
                "systemInstruction": {"parts": [{"text": system_prompt}]},
                "contents": contents,
            }
            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
                method="POST",
            )
            raw = _urlopen_json(req, timeout=90)
            parts_out = []
            for cand in raw.get("candidates") or []:
                for pt in (cand.get("content") or {}).get("parts") or []:
                    if pt.get("text"):
                        parts_out.append(str(pt["text"]))
            reply_raw = "\n".join(parts_out).strip() or "（模型未返回文字内容）"
        else:
            m_name = model or "gpt-4o-mini"
            base = _normalize_openai_base(endpoint)
            url = f"{base}/chat/completions"
            messages = [{"role": "system", "content": system_prompt}]
            for h in history:
                role = "assistant" if h.get("role") == "assistant" else "user"
                txt = str(h.get("text") or "").strip()
                if txt:
                    messages.append({"role": role, "content": txt})
            user_content: list[dict] = []
            if user_msg:
                user_content.append({"type": "text", "text": user_msg})
            for mime, b64_s in attached_imgs:
                user_content.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64_s}"}})
            messages.append({"role": "user", "content": user_content})
            body = {"model": m_name, "messages": messages}
            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
                method="POST",
            )
            raw = _urlopen_json(req, timeout=90)
            choice_msg = ((raw.get("choices") or [{}])[0].get("message") or {})
            content_v = choice_msg.get("content")
            if isinstance(content_v, list):
                reply_raw = "\n".join(str(p.get("text") or "") for p in content_v if isinstance(p, dict)).strip()
            else:
                reply_raw = str(content_v or "").strip() or "（模型未返回文字内容）"

        clean_reply, safe_actions = _extract_safe_actions_from_reply(reply_raw)
        ms = int((time.perf_counter() - t0) * 1000)
        return jsonify({
            "ok": True,
            "reply": clean_reply,
            "safe_actions": safe_actions,
            "attached_images_count": len(attached_imgs),
            "model": m_name,
            "latency_ms": ms,
        })
    except Exception as exc:
        err_s = str(exc)
        hint = ""
        if provider != "gemini" and not endpoint and ("401" in err_s or "invalid_api_key" in err_s or "Incorrect API key" in err_s):
            hint = (
                "💡 常见原因排查：你当前「自定义 API Endpoint (Base URL)」是空的，所以系统把你的 sk-... Key 发给了 OpenAI 官方 (api.openai.com) 导致 401！\n"
                "👉 如果你用的是中转站 / OneAPI / NewAPI / DeepSeek / OpenRouter，请在「API设置」里填上该平台的 Base URL（例如 https://你的中转站域名/v1）并点「保存 API 配置」；\n"
                "👉 如果你用的是 Google 官方 Key (AIza...)，请把后端服务商切为「Google Gemini」。\n\n"
            )
        return jsonify({"ok": False, "error": f"{hint}AI 对话调用失败：{err_s}"}), 502


@v1_bp.route("/projects/create-demo", methods=["POST"])
def create_demo_project():
    """零工程/重置模板专用：优先复制官方预置「模板工程（16 层完整真 API 拆图成品）」；无母版时兜底生成内置示例。"""
    srv = _srv()
    payload = request.get_json(silent=True) or {}
    force = bool(payload.get("force", False))

    tpl_src = srv.BASE_DIR / "template_projects" / "template_doro_vs_cheshire"
    if tpl_src.exists() and (tpl_src / "contract.json").exists():
        pid = "template_doro_vs_cheshire"
        dst = srv.OUTPUTS_DIR / pid
        if dst.exists() and (dst / "contract.json").exists() and not force:
            return jsonify({"ok": True, "project_id": pid, "reused": True, "template": True})
        if dst.exists():
            shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(tpl_src, dst)
        publish_event("project_created", {"project_id": pid})
        return jsonify({"ok": True, "project_id": pid, "reused": False, "template": True, "layer_count": 16})

    project_id = "demo_sandbox"
    proj_dir = srv.OUTPUTS_DIR / project_id
    cfg_path = proj_dir / "contract.json"

    if cfg_path.exists() and not force:
        return jsonify({"ok": True, "project_id": project_id, "reused": True})

    from PIL import ImageDraw, ImageFilter
    import math

    W, H = 1280, 720
    layers_dir = proj_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)

    # 1. L06 纯净星夜渐变天幕（100% 完整底层，无前景残影）
    yy = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
    xx = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]
    r = np.clip(14 + 38 * (yy ** 1.3) + 28 * np.exp(-((xx - 0.5) ** 2 + (yy - 0.38) ** 2) * 8.0), 0, 255)
    g = np.clip(18 + 34 * (yy ** 1.2) + 52 * np.exp(-((xx - 0.5) ** 2 + (yy - 0.38) ** 2) * 8.0), 0, 255)
    b = np.clip(38 + 62 * (yy ** 1.0) + 96 * np.exp(-((xx - 0.5) ** 2 + (yy - 0.38) ** 2) * 6.0), 0, 255)
    a = np.full((H, W), 255, dtype=np.float32)
    l06 = Image.fromarray(np.stack([r, g, b, a], axis=-1).astype(np.uint8), "RGBA")
    d6 = ImageDraw.Draw(l06, "RGBA")
    # 月环与远景星点
    d6.ellipse([480, 95, 800, 415], fill=(175, 245, 225, 36))
    d6.ellipse([545, 160, 735, 350], fill=(228, 252, 245, 175))
    rng = np.random.default_rng(42)
    for _ in range(95):
        sx, sy = int(rng.integers(20, W - 20)), int(rng.integers(15, H - 180))
        sr = int(rng.integers(1, 3))
        d6.ellipse([sx - sr, sy - sr, sx + sr, sy + sr], fill=(220, 245, 255, int(rng.integers(110, 245))))
    # 远山剪影
    d6.polygon([(0, H), (0, 565), (210, 505), (420, 550), (650, 495), (900, 540), (1120, 488), (W, 535), (W, H)], fill=(12, 20, 42, 255))

    # 2. L05 礼服躯干与飘带（无遮挡完整躯干层）
    l05 = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d5 = ImageDraw.Draw(l05, "RGBA")
    # 飘带
    d5.polygon([(535, 435), (420, 535), (340, 625), (392, 650), (495, 555), (565, 465)], fill=(58, 196, 164, 245))
    d5.polygon([(745, 435), (860, 535), (945, 620), (890, 648), (785, 555), (715, 465)], fill=(58, 196, 164, 245))
    # 礼服裙身与上衣
    d5.polygon([(575, 415), (705, 415), (765, 560), (835, 720), (445, 720), (515, 560)], fill=(34, 48, 86, 255), outline=(120, 224, 195, 255), width=3)
    d5.polygon([(585, 415), (695, 415), (722, 520), (558, 520)], fill=(236, 242, 252, 255))
    # 胸口蝴蝶结
    d5.polygon([(640, 455), (595, 432), (602, 482)], fill=(45, 212, 168, 255))
    d5.polygon([(640, 455), (685, 432), (678, 482)], fill=(45, 212, 168, 255))
    d5.ellipse([628, 444, 652, 468], fill=(22, 148, 120, 255))
    # 颈部
    d5.rectangle([618, 365, 662, 425], fill=(252, 226, 212, 255))

    # 3. L04 角色脸部与星眸五官（后脑与脸颊完整无刘海残留）
    l04 = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d4 = ImageDraw.Draw(l04, "RGBA")
    # 后发轮廓底衬
    d4.ellipse([515, 195, 765, 445], fill=(46, 56, 98, 255))
    # 脸颊轮廓
    d4.ellipse([555, 225, 725, 395], fill=(255, 232, 218, 255), outline=(218, 174, 162, 255), width=2)
    # 腮红
    d4.ellipse([572, 326, 608, 344], fill=(248, 152, 166, 130))
    d4.ellipse([672, 326, 708, 344], fill=(248, 152, 166, 130))
    # 星眸双眼（左/右）
    for cx in (604, 676):
        d4.ellipse([cx - 21, 294, cx + 21, 332], fill=(255, 255, 255, 255))
        d4.ellipse([cx - 15, 299, cx + 15, 330], fill=(38, 138, 162, 255))
        d4.ellipse([cx - 8, 306, cx + 8, 324], fill=(18, 36, 68, 255))
        d4.ellipse([cx - 9, 301, cx - 1, 309], fill=(255, 255, 255, 255))
        d4.ellipse([cx + 4, 317, cx + 9, 322], fill=(190, 252, 240, 255))
        d4.arc([cx - 23, 290, cx + 23, 326], start=195, end=345, fill=(28, 34, 58, 255), width=4)
    # 微笑嘴
    d4.arc([629, 348, 651, 364], start=15, end=165, fill=(195, 112, 118, 255), width=3)

    # 4. L03 前发碎刘海与发饰（独立叠在脸前，专供测试剥洋葱/钢笔细拆/3D 景深）
    l03 = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d3 = ImageDraw.Draw(l03, "RGBA")
    # 顶发与中分碎刘海
    bangs_polys = [
        [(548, 260), (576, 198), (640, 185), (706, 198), (732, 262), (702, 255), (682, 296), (662, 248), (640, 302), (618, 248), (595, 298), (576, 252)],
        [(544, 245), (566, 265), (558, 398), (532, 412), (526, 315)],
        [(736, 245), (714, 265), (722, 398), (748, 412), (754, 315)],
    ]
    for poly in bangs_polys:
        d3.polygon(poly, fill=(68, 84, 142, 255), outline=(146, 226, 212, 220), width=2)
    # 左侧荧光发饰蝴蝶结
    d3.polygon([(565, 222), (525, 196), (532, 244)], fill=(62, 232, 186, 255))
    d3.polygon([(565, 222), (596, 198), (590, 240)], fill=(62, 232, 186, 255))
    d3.ellipse([557, 214, 573, 230], fill=(242, 255, 250, 255))

    # 5. L02 飘逸幻影蝴蝶特效（专供测试阶段三蝴蝶 60fps 动效 + 透明序列帧导出！）
    l02 = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d2 = ImageDraw.Draw(l02, "RGBA")
    butterflies = [
        (250, 210, 34, -0.35, (118, 242, 216, 235), (78, 152, 255, 225)),
        (365, 345, 26, 0.28, (164, 148, 255, 235), (104, 232, 242, 225)),
        (930, 195, 38, 0.42, (112, 246, 212, 240), (146, 128, 255, 225)),
        (1040, 340, 28, -0.25, (186, 152, 255, 235), (92, 236, 206, 225)),
        (865, 455, 24, 0.18, (124, 236, 255, 230), (132, 118, 250, 220)),
        (395, 515, 22, -0.45, (148, 245, 210, 230), (106, 168, 255, 220)),
    ]
    for bx, by, sc, ang, c1, c2 in butterflies:
        ca, sa = math.cos(ang), math.sin(ang)
        def _rot(px, py):
            return (bx + px * ca - py * sa, by + px * sa + py * ca)
        lw = [_rot(0, 0), _rot(-sc * 1.1, -sc * 0.9), _rot(-sc * 1.35, -sc * 0.05), _rot(-sc * 0.55, sc * 0.25)]
        rw = [_rot(0, 0), _rot(sc * 1.1, -sc * 0.9), _rot(sc * 1.35, -sc * 0.05), _rot(sc * 0.55, sc * 0.25)]
        lb = [_rot(0, 2), _rot(-sc * 0.85, sc * 0.25), _rot(-sc * 0.65, sc * 0.95), _rot(-sc * 0.15, sc * 0.55)]
        rb = [_rot(0, 2), _rot(sc * 0.85, sc * 0.25), _rot(sc * 0.65, sc * 0.95), _rot(sc * 0.15, sc * 0.55)]
        d2.polygon(lw, fill=c1)
        d2.polygon(rw, fill=c1)
        d2.polygon(lb, fill=c2)
        d2.polygon(rb, fill=c2)
        d2.line([_rot(0, -sc * 0.35), _rot(0, sc * 0.45)], fill=(245, 255, 255, 255), width=2)

    # 6. L01 前景晶光与星尘粒子（screen 混合模式）
    l01 = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d1 = ImageDraw.Draw(l01, "RGBA")
    for ox, oy, rad, col in [
        (210, 155, 22, (110, 255, 220, 120)),
        (1080, 165, 26, (150, 190, 255, 115)),
        (175, 520, 18, (130, 235, 255, 110)),
        (1110, 535, 24, (175, 160, 255, 115)),
        (640, 480, 32, (110, 255, 215, 130)),
    ]:
        d1.ellipse([ox - rad, oy - rad, ox + rad, oy + rad], fill=col)
        d1.ellipse([ox - rad // 3, oy - rad // 3, ox + rad // 3, oy + rad // 3], fill=(245, 255, 255, 235))
    l01 = l01.filter(ImageFilter.GaussianBlur(radius=1.8))

    layer_files = [
        ("L01", "L01_前景晶光与星尘粒子", "L01_particles.png", l01, "screen", "星尘闪烁与飘落动效（支持阶段三序列帧导出）", "仅前景悬浮晶光与光斑", "严禁带入背景底色"),
        ("L02", "L02_飘逸幻影蝴蝶特效", "L02_butterflies.png", l02, "normal", "6 只独立幻影蝴蝶 60fps 振翅与轨迹导出", "仅 6 只独立清晰幻影蝴蝶", "严禁粘连人物或天幕"),
        ("L03", "L03_前发碎刘海与发饰", "L03_front_bangs.png", l03, "normal", "额前刘海随风微摆，可试钢笔细拆/橡皮精修", "仅额前刘海、两侧鬓发与发饰蝴蝶结", "严禁粘连脸颊或眼睛"),
        ("L04", "L04_角色脸部与星眸五官", "L04_face_head.png", l04, "normal", "剥去刘海后的完整脸部与双眸（零残影）", "仅脸颊、星眸五官与后脑轮廓", "严禁残留刘海描边"),
        ("L05", "L05_礼服躯干与飘带", "L05_dress_body.png", l05, "normal", "呼吸起伏与双侧飘带微动", "仅完整礼服躯干、蝴蝶结与双侧飘带", "严禁粘连脸部或背景"),
        ("L06", "L06_纯净星夜渐变天幕", "L06_sky_bg.png", l06, "normal", "底层纯净无人物静态/视差星夜背景", "仅星夜渐变、月环与远山剪影", "严禁残留任何人物轮廓"),
    ]

    # 精准按自底向上顺序合成原画（MAE = 0.00）
    comp = Image.new("RGBA", (W, H), (0, 0, 0, 255))
    for _lid, _name, fname, img, blend, *_rest in reversed(layer_files):
        img.save(layers_dir / fname, "PNG")
        if blend == "screen":
            ca = np.asarray(comp, dtype=np.float32)
            la = np.asarray(img, dtype=np.float32)
            alpha = la[:, :, 3:4] / 255.0
            scr = 255.0 - (255.0 - ca[:, :, :3]) * (255.0 - la[:, :, :3]) / 255.0
            out_rgb = ca[:, :, :3] * (1.0 - alpha) + scr * alpha
            comp = Image.fromarray(np.concatenate([np.clip(out_rgb, 0, 255), np.full((H, W, 1), 255.0)], axis=-1).astype(np.uint8), "RGBA")
        else:
            comp = Image.alpha_composite(comp, img)

    orig_path = proj_dir / "original.png"
    comp.convert("RGB").save(orig_path, "PNG")

    tree = [
        {"id": "L00", "kind": "layer", "name": "L00_原画参考（内置 6 层互动示例）", "filename": None, "is_original": True, "blend_mode": "normal", "opacity": 100, "default_hidden": True},
        {
            "id": "F_FX", "kind": "folder", "name": "✨ 特效前景组（可直接玩阶段三动画）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
            "children": [
                {"id": lf[0], "kind": "layer", "name": lf[1], "filename": lf[2], "blend_mode": lf[4], "opacity": 100, "motion": lf[5], "whitelist": lf[6], "blacklist": lf[7], "status": "approved"}
                for lf in layer_files[:2]
            ],
        },
        {
            "id": "F_CHAR", "kind": "folder", "name": "🎀 角色主体组（真剥洋葱零残影）", "collapsed": False, "opacity": 100, "blend_mode": "normal",
            "children": [
                {"id": lf[0], "kind": "layer", "name": lf[1], "filename": lf[2], "blend_mode": lf[4], "opacity": 100, "motion": lf[5], "whitelist": lf[6], "blacklist": lf[7], "status": "pending_review"}
                for lf in layer_files[2:5]
            ],
        },
        {
            "id": "F_BG", "kind": "folder", "name": "🌌 纯净背景组", "collapsed": False, "opacity": 100, "blend_mode": "normal",
            "children": [
                {"id": lf[0], "kind": "layer", "name": lf[1], "filename": lf[2], "blend_mode": lf[4], "opacity": 100, "motion": lf[5], "whitelist": lf[6], "blacklist": lf[7], "status": "approved"}
                for lf in layer_files[5:]
            ],
        },
    ]

    proj_data = {
        "id": project_id,
        "title": "✨ 新手互动体验示例（6 层星空蝴蝶 · 可随意试拆）",
        "source_type": "demo",
        "original_image": str(orig_path),
        "layers_dir": str(layers_dir),
        "canvas_width": W,
        "canvas_height": H,
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "tree": tree,
    }
    cfg_path.write_text(json.dumps(proj_data, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("project_created", {"project_id": project_id})
    return jsonify({"ok": True, "project_id": project_id, "reused": False, "layer_count": len(layer_files)})


def _run_ai_split_worker(project_id: str, target_ids: list[str], api_cfg: dict):
    srv = _srv()

    def log(msg: str):
        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            if job:
                job["logs"].append(f"[{time.strftime('%H:%M:%S')}] {msg}")
                job["logs"] = job["logs"][-80:]

    try:
        with srv._LOCK:
            data, cfg_path = srv.load_project(project_id)
            orig_path = Path(data["original_image"])
            layers_dir = Path(data["layers_dir"])
            layers_dir.mkdir(parents=True, exist_ok=True)
            cw = int(data.get("canvas_width", 0))
            ch = int(data.get("canvas_height", 0))

        orig_im = Image.open(orig_path).convert("RGB")
        if cw > 0 and ch > 0 and orig_im.size != (cw, ch):
            orig_im = orig_im.resize((cw, ch), Image.LANCZOS)
        orig_rgb = np.asarray(orig_im, dtype=np.float32)
        succeeded_count = 0
        failed_count = 0

        for idx, lid in enumerate(target_ids):
            with _SPLIT_JOBS_LOCK:
                job = _SPLIT_JOBS.get(project_id)
                if not job or job.get("cancel_requested"):
                    log("已收到用户停止指令，终止后续拆层。")
                    break
                job["current_layer_id"] = lid
                job["done_count"] = idx

            with srv._LOCK:
                data, cfg_path = srv.load_project(project_id)
                tree = srv.ensure_tree(data)
                node = srv.find_node(tree, lid)
                if not node or node.get("kind") == "folder":
                    continue
                lname = node.get("name", lid)
                node["progress"] = {"state": "running", "percent": 20, "stage": "AI 后台精抠中..."}
                data["tree"] = srv.strip_runtime_fields(tree)
                cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

            with _SPLIT_JOBS_LOCK:
                if project_id in _SPLIT_JOBS:
                    _SPLIT_JOBS[project_id]["current_layer_name"] = lname
                    _SPLIT_JOBS[project_id]["current_layer_percent"] = 20
                    _SPLIT_JOBS[project_id]["current_layer_stage"] = "AI 后台精抠中..."
            publish_event("progress_updated", {"project_id": project_id, "layer_id": lid, "progress": {"state": "running", "percent": 20, "stage": "AI 后台精抠中..."}})
            log(f"开始拆层 ({idx + 1}/{len(target_ids)}): {lname}")

            try:
                gen_im, key_mode = _call_ai_split_single_layer(orig_path, node, api_cfg)
                with srv._LOCK:
                    data, cfg_path = srv.load_project(project_id)
                    tree = srv.ensure_tree(data)
                    n2 = srv.find_node(tree, lid)
                    if n2:
                        n2["progress"] = {"state": "running", "percent": 75, "stage": "正在边缘净化与坐标对齐..."}
                        data["tree"] = srv.strip_runtime_fields(tree)
                        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
                with _SPLIT_JOBS_LOCK:
                    if project_id in _SPLIT_JOBS:
                        _SPLIT_JOBS[project_id]["current_layer_percent"] = 75
                        _SPLIT_JOBS[project_id]["current_layer_stage"] = "边缘净化与对齐..."
                publish_event("progress_updated", {"project_id": project_id, "layer_id": lid, "progress": {"state": "running", "percent": 75, "stage": "正在边缘净化与坐标对齐..."}})

                rgba_u8 = _unmix_isolated_part(gen_im, orig_rgb, key_mode)
                with srv._LOCK:
                    data, cfg_path = srv.load_project(project_id)
                    tree = srv.ensure_tree(data)
                    n3 = srv.find_node(tree, lid)
                    if n3:
                        fname = n3.get("filename") or f"{lid}.png"
                        n3["filename"] = fname
                        out_p = layers_dir / fname
                        if out_p.exists():
                            srv._snapshot_layer(layers_dir, lid, out_p, tag="before_ai_split", note="AI 自动拆层覆盖前备份")
                        tmp_p = out_p.with_suffix(".aisplit.tmp.png")
                        Image.fromarray(rgba_u8, "RGBA").save(tmp_p)
                        os.replace(tmp_p, out_p)
                        n3["status"] = "pending_review"
                        n3["progress"] = {"state": "done", "percent": 100, "stage": "AI 拆层完成 · 待验收"}
                        data["updated_at"] = int(time.time())
                        data["tree"] = srv.strip_runtime_fields(tree)
                        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

                succeeded_count += 1
                publish_event("layer_updated", {"project_id": project_id, "layer_id": lid, "reason": "split_done"})
                log(f"✅ 完成 {lname}")
            except Exception as exc:
                failed_count += 1
                err_txt = str(exc)[:240]
                log(f"❌ {lname} 失败：{err_txt}")
                with srv._LOCK:
                    data, cfg_path = srv.load_project(project_id)
                    tree = srv.ensure_tree(data)
                    ne = srv.find_node(tree, lid)
                    if ne:
                        ne["progress"] = {"state": "error", "percent": 0, "stage": f"拆层失败：{err_txt[:60]}"}
                        data["tree"] = srv.strip_runtime_fields(tree)
                        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
                publish_event("progress_updated", {"project_id": project_id, "layer_id": lid, "progress": {"state": "error", "percent": 0, "stage": f"拆层失败：{err_txt[:60]}"}})
                # 配置/模型缺失/鉴权必死错误：立即熔断队列，绝不浪费时间连续报错几十层！
                if _is_fatal_api_config_error(err_txt):
                    used_m = (api_cfg.get("model") or "").strip() or "未填模型名"
                    log(f"⛔ 检测到中转站配置/渠道错误（模型「{used_m}」在当前分组不可用或鉴权失败），已自动熔断停止后续 {len(target_ids) - idx - 1} 层！请点「测试并拉取可用模型」一键点选该站真实生图模型后重试。")
                    break

        # 拆层收尾强制自动自检（仅在至少成功拆出 1 层时运行，避免全失败时卡住！）
        qc_report = None
        was_cancelled = False
        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            was_cancelled = bool(job and job.get("cancel_requested"))
        if not was_cancelled and succeeded_count > 0:
            try:
                log("🔍 正在执行拆后强制像素级自检（qc_scanner）...")
                import qc_scanner as _qcs
                with srv._LOCK:
                    data_qc, _ = srv.load_project(project_id)
                qc_report = _qcs.scan_project_defects(data_qc)
                summ = qc_report.get("summary") or {}
                # 若检出明显的孤立悬浮碎点或细部白晕（绝不碰 screen/multiply 特效层），先自动做一轮安全净化再复扫
                safe_auto = [
                    it for it in (qc_report.get("issues") or [])
                    if it.get("kind") in ("floating_scrap", "thin_line_or_halo")
                ]
                if safe_auto:
                    log(f"🛠️ 自动净化 {len(safe_auto)} 处悬浮碎点/白晕边缘后复检...")
                    try:
                        with srv._LOCK:
                            data_qc2, _ = srv.load_project(project_id)
                            _qcs.auto_fix_defect(
                                data_qc2,
                                safe_auto[:24],
                                snapshot_cb=getattr(srv, "_snapshot_layer", None),
                                antialias_cb=None,
                            )
                            data_qc3, _ = srv.load_project(project_id)
                        qc_report = _qcs.scan_project_defects(data_qc3)
                        summ = qc_report.get("summary") or {}
                    except Exception:
                        pass
                mae_v = summ.get("full_mae", 0.0)
                crit_n = int(summ.get("critical", 0))
                warn_n = int(summ.get("warning", 0))
                if crit_n == 0 and float(mae_v) <= 2.5:
                    log(f"✅ 拆后自动自检通过！Full MAE={mae_v}，严重缺陷 0 处（提示 {warn_n} 处）。")
                else:
                    log(f"⚠️ 拆后自动自检完成：Full MAE={mae_v}，检出 {crit_n} 处严重 / {warn_n} 处提示（已自动推送到质检面板，无需手动点扫描）。")
            except Exception as qc_exc:
                log(f"⚠️ 自动自检跳过：{str(qc_exc)[:100]}")

        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            if job:
                job["done_count"] = len(target_ids) if not job.get("cancel_requested") else job.get("done_count", 0)
                job["succeeded_count"] = succeeded_count
                job["failed_count"] = failed_count
                job["running"] = False
                job["finished"] = True
                if succeeded_count == 0 and failed_count > 0:
                    job["error"] = f"本轮 {failed_count} 层拆层失败，请点击图层旁「↻ 重试」或检查 API 配置"
                if qc_report:
                    job["qc_summary"] = qc_report.get("summary")
                job["logs"].append(f"[{time.strftime('%H:%M:%S')}] 本轮任务结束（成功 {succeeded_count} 层 / 失败 {failed_count} 层）。")
                job["logs"] = job["logs"][-80:]
        publish_event("tree_changed", {"project_id": project_id, "reason": "split_batch_finished"})
        if qc_report:
            publish_event("qc_auto_checked", {
                "project_id": project_id,
                "summary": qc_report.get("summary") or {},
                "issues": qc_report.get("issues") or [],
            })
    except Exception as exc:
        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            if job:
                job["running"] = False
                job["finished"] = True
                job["error"] = str(exc)
                job["logs"].append(f"[{time.strftime('%H:%M:%S')}] 任务异常中止：{exc}")


def _fire_webhook(payload: dict):
    """若用户在设置中配置了 Webhook 回调地址，则在后台异步 POST JSON 事件（绝不阻塞主流程）。"""
    url = ((load_user_settings().get("api") or {}).get("webhook") or "").strip()
    if not url:
        return

    def _send():
        try:
            import urllib.request
            req = urllib.request.Request(
                url,
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            urllib.request.urlopen(req, timeout=8)
        except Exception:
            pass

    threading.Thread(target=_send, daemon=True).start()


@v1_bp.route("/projects/<project_id>/run-split", methods=["POST"])
def v1_run_split(project_id: str):
    """启动拆层执行：支持 ai_api（直接调 Gemini/OpenAI 图像 API 后台逐层精抠）或 queue_agent（写入 split_queue.json + 触发 Webhook + 返回全套契约指令）。"""
    srv = _srv()
    payload = request.get_json(force=True) or {}
    mode = (payload.get("mode") or "ai_api").strip()  # ai_api | queue_agent
    req_ids = payload.get("layer_ids") or []
    include_existing = bool(payload.get("include_existing", False))

    # 如果用户在弹窗里随手填了 API 配置，直接同步持久化到 user_settings.json
    settings = load_user_settings()
    api_cfg = dict(settings.get("api") or {})
    updated_api = False
    for pk, sk in [("api_provider", "provider"), ("api_model", "model"), ("api_key", "apiKey"), ("api_endpoint", "endpoint"), ("api_webhook", "webhook")]:
        if pk in payload and payload[pk] is not None:
            val = str(payload[pk]).strip()
            if val or pk in ("api_endpoint", "api_webhook"):
                api_cfg[sk] = val
                updated_api = True
    if updated_api:
        settings["api"] = api_cfg
        save_user_settings(settings)

    with srv._LOCK:
        try:
            data, cfg_path = srv.load_project(project_id)
        except FileNotFoundError:
            return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404
        tree = srv.ensure_tree(data)
        layers_dir = Path(data["layers_dir"])
        all_layers = [l for l in srv.flatten_layers(tree) if not l.get("is_original") and not l.get("default_hidden")]

        if req_ids:
            req_set = set(req_ids)
            targets = [l for l in all_layers if l.get("id") in req_set]
        else:
            targets = [l for l in all_layers if include_existing or not (layers_dir / (l.get("filename") or "")).exists()]

        if not targets:
            return jsonify({"ok": False, "error": "当前没有待拆图层（请先规划拆层或勾选重拆已有图层）"}), 400

        target_ids = [l["id"] for l in targets]

        if mode == "queue_agent":
            for l in targets:
                l["progress"] = {"state": "queued", "percent": 10, "stage": "已派单至外部 Agent / ComfyUI 队列..."}
            data["updated_at"] = int(time.time())
            data["tree"] = srv.strip_runtime_fields(tree)
            cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

            prompt_txt = _build_contract_prompt(data)
            q_path = cfg_path.parent / "split_queue.json"
            q_doc = {
                "project_id": project_id,
                "title": data.get("title", ""),
                "original_image": data.get("original_image", ""),
                "layers_dir": str(layers_dir),
                "canvas_width": data.get("canvas_width", 0),
                "canvas_height": data.get("canvas_height", 0),
                "queued_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                "layers": [
                    {
                        "id": l["id"], "name": l.get("name", ""), "filename": l.get("filename", f"{l['id']}.png"),
                        "motion": l.get("motion", ""), "whitelist": l.get("whitelist", ""), "blacklist": l.get("blacklist", ""),
                        "blend_mode": l.get("blend_mode", "normal"),
                    }
                    for l in targets
                ],
                "contract_prompt": prompt_txt,
            }
            q_path.write_text(json.dumps(q_doc, ensure_ascii=False, indent=2), encoding="utf-8")

    if mode == "queue_agent":
        _fire_webhook({"event": "split_batch_queued", "project_id": project_id, "count": len(target_ids), "layer_ids": target_ids, "queue_file": str(q_path)})
        publish_event("tree_changed", {"project_id": project_id, "reason": "split_queued", "count": len(target_ids)})
        return jsonify({
            "ok": True,
            "mode": "queue_agent",
            "queued_count": len(target_ids),
            "layer_ids": target_ids,
            "queue_file": str(q_path),
            "prompt": prompt_txt,
        })

    # mode == "ai_api"
    if not (api_cfg.get("apiKey") or "").strip():
        return jsonify({
            "ok": False,
            "error": "尚未填入 API Key。请在上方填入你自己的 Gemini / OpenAI 兼容 API Key，或切换到「外部 Agent 派单」/「离线钢笔魔棒手抠」模式。",
        }), 400

    # 启动瞬间先将全部待拆层标为「排队中」，让左侧图层列表立刻显示每一层的实时队列状态！
    with srv._LOCK:
        try:
            data_q, cfg_q = srv.load_project(project_id)
            tree_q = srv.ensure_tree(data_q)
            for tid in target_ids:
                tn = srv.find_node(tree_q, tid)
                if tn and tn.get("kind") != "folder":
                    tn["progress"] = {"state": "queued", "percent": 5, "stage": "排队等待后台拆层..."}
            data_q["tree"] = srv.strip_runtime_fields(tree_q)
            cfg_q.write_text(json.dumps(data_q, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
    publish_event("tree_changed", {"project_id": project_id, "reason": "split_ai_queued", "count": len(target_ids)})

    with _SPLIT_JOBS_LOCK:
        cur = _SPLIT_JOBS.get(project_id)
        if cur and cur.get("running"):
            return jsonify({"ok": False, "error": "当前工程正在后台拆层中，请等待完成或先点击停止。"}), 409
        _SPLIT_JOBS[project_id] = {
            "project_id": project_id,
            "running": True,
            "finished": False,
            "cancel_requested": False,
            "done_count": 0,
            "total_count": len(target_ids),
            "current_layer_id": target_ids[0],
            "current_layer_name": targets[0].get("name", target_ids[0]),
            "current_layer_percent": 10,
            "current_layer_stage": "准备启动后台拆层...",
            "logs": [f"[{time.strftime('%H:%M:%S')}] 已启动 AI 自动拆层（共 {len(target_ids)} 层，Provider={api_cfg.get('provider') or 'gemini'}）"],
            "error": None,
        }

    th = threading.Thread(target=_run_ai_split_worker, args=(project_id, target_ids, api_cfg), daemon=True)
    th.start()
    return jsonify({"ok": True, "mode": "ai_api", "total_count": len(target_ids), "layer_ids": target_ids})


@v1_bp.route("/projects/<project_id>/split-status", methods=["GET"])
def v1_split_status(project_id: str):
    with _SPLIT_JOBS_LOCK:
        job = _SPLIT_JOBS.get(project_id)
        if not job:
            return jsonify({"ok": True, "running": False, "finished": False, "done_count": 0, "total_count": 0, "logs": []})
        snap = dict(job)
        snap["logs"] = list(job.get("logs") or [])
    return jsonify({"ok": True, **snap})


@v1_bp.route("/projects/<project_id>/split-cancel", methods=["POST"])
def v1_split_cancel(project_id: str):
    with _SPLIT_JOBS_LOCK:
        job = _SPLIT_JOBS.get(project_id)
        if job and job.get("running"):
            job["cancel_requested"] = True
            return jsonify({"ok": True, "message": "已请求停止当前拆层任务（当前层处理完后立即中止）"})
    return jsonify({"ok": True, "message": "当前没有运行中的拆层任务"})


@v1_bp.route("/projects/<project_id>/overlap-audit", methods=["GET"])
def v1_overlap_audit(project_id: str):
    """相邻层重复纹理审计 API：供前端与 AI Agent 同步检测“假剥洋葱”双层相似纹理重叠。"""
    import numpy as np
    srv = _srv()
    try:
        data, _ = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404

    layers_dir = Path(data.get("layers_dir") or "")
    flat = []
    def _walk(nodes):
        for n in nodes or []:
            if n.get("kind") == "folder" or "children" in n:
                _walk(n.get("children") or [])
            else:
                flat.append(n)
    _walk(data.get("tree") or [])

    # 仅审计已出图、非原画、非默认隐藏、非 screen/lighter 发光层的实心拆分层
    solid_layers = []
    for l in flat:
        if l.get("is_original") or l.get("default_hidden"):
            continue
        if (l.get("blend_mode") or "normal") in ("screen", "lighter"):
            continue
        fn = l.get("filename")
        if not fn:
            continue
        fp = layers_dir / fn
        if not fp.exists():
            continue
        solid_layers.append((l, fp))

    # 跳过最底纯天空天幕
    if len(solid_layers) > 2:
        solid_layers = solid_layers[:-1]

    max_side = int(request.args.get("max_side", 960))
    rgb_tol = int(request.args.get("rgb_tol", 26))
    cw = int(data.get("canvas_width") or 1920)
    ch = int(data.get("canvas_height") or 1080)
    sc = min(1.0, max_side / max(cw, ch))
    sw, sh = max(64, int(round(cw * sc))), max(64, int(round(ch * sc)))

    arrays = []
    for l, fp in solid_layers:
        im = Image.open(fp).convert("RGBA").resize((sw, sh), Image.BILINEAR)
        arrays.append((l, np.asarray(im, dtype=np.int16)))

    pairs = []
    for i in range(len(arrays) - 1):
        l1, a1 = arrays[i]
        l2, a2 = arrays[i + 1]
        m1 = a1[..., 3] > 130
        m2 = a2[..., 3] > 130
        base_px = int(m1.sum())
        both = m1 & m2
        occ_px = int(both.sum())
        if occ_px == 0:
            dup_px = 0
        else:
            diff = np.abs(a1[..., :3][both] - a2[..., :3][both]).max(axis=1)
            dup_px = int((diff < rgb_tol).sum())
        dup_pct = round(dup_px / base_px * 100.0, 2) if base_px > 0 else 0.0
        pairs.append({
            "top_id": l1.get("id"),
            "top_name": l1.get("name"),
            "bottom_id": l2.get("id"),
            "bottom_name": l2.get("name"),
            "top_solid_px": base_px,
            "overlap_px": occ_px,
            "duplicate_texture_px": dup_px,
            "duplicate_pct": dup_pct,
            "flag": "warning" if dup_pct >= 2.5 else "clean",
        })

    pairs_sorted = sorted(pairs, key=lambda x: x["duplicate_texture_px"], reverse=True)
    return jsonify({
        "ok": True,
        "project_id": project_id,
        "eval_size": [sw, sh],
        "rgb_tol": rgb_tol,
        "pair_count": len(pairs),
        "flagged_count": sum(1 for p in pairs if p["flag"] != "clean"),
        "pairs": pairs_sorted,
    })


@v1_bp.route("/projects/<project_id>/layers/<layer_id>/export-fx-sequence", methods=["POST"])
def v1_export_fx_sequence(project_id: str, layer_id: str):
    """阶段三核心：将指定特效层渲染为无缝循环透明 PNG 序列帧 ZIP 与带 Alpha 通道 WebM 视频（直进 AE / Spine / Wallpaper Engine）。"""
    import math
    import shutil
    import subprocess
    import tempfile
    import zipfile
    import cv2
    import numpy as np

    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"Project not found: {project_id}"}), 404

    layer = srv.find_layer(data, layer_id)
    if not layer or layer.get("is_original") or not layer.get("filename"):
        return jsonify({"ok": False, "error": f"无效特效图层: {layer_id}"}), 404
    fpath = Path(data["layers_dir"]) / layer["filename"]
    if not fpath.exists():
        return jsonify({"ok": False, "error": "图层 PNG 文件不存在"}), 404

    payload = request.get_json(force=True) or {}
    preset = (payload.get("preset") or "butterfly_swarm").strip()
    fps = int(max(12, min(60, int(payload.get("fps", 24)))))
    duration = float(max(1.0, min(8.0, float(payload.get("duration_sec", 3.0)))))
    max_side = int(max(480, min(3840, int(payload.get("max_side", 1920)))))
    amp = float(max(0.1, min(3.0, float(payload.get("amp", 1.0)))))
    pulse = float(max(0.0, min(1.0, float(payload.get("pulse", 0.55)))))
    fmt = (payload.get("format") or "png_zip").strip()  # png_zip | webm_alpha | both

    n_frames = max(12, min(240, int(round(fps * duration))))
    src_im = Image.open(fpath).convert("RGBA")
    orig_w, orig_h = src_im.size
    sc = min(1.0, max_side / max(orig_w, orig_h))
    rw = max(64, int(round(orig_w * sc)) // 2 * 2)
    rh = max(64, int(round(orig_h * sc)) // 2 * 2)
    if (rw, rh) != (orig_w, orig_h):
        src_im = src_im.resize((rw, rh), Image.LANCZOS)
    rgba = np.asarray(src_im, dtype=np.uint8)
    # OpenCV BGRA 便于仿射变换
    bgra = cv2.cvtColor(rgba, cv2.COLOR_RGBA2BGRA)

    # 若是分群特效（蝴蝶翩飞 / 飘落羽毛），先自动拆出独立连通实体精灵列表！
    sprites = []
    if preset in ("butterfly_swarm", "feather_fall"):
        alpha_bin = (bgra[..., 3] > 20).astype(np.uint8)
        # 轻度闭运算避免单只蝴蝶两翼断成两片
        k_merge = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        merged = cv2.dilate(alpha_bin, k_merge)
        num_cc, lbl_cc, st_cc, cent_cc = cv2.connectedComponentsWithStats(merged, 8)
        for i in range(1, num_cc):
            x, y, w, h, area = st_cc[i]
            if area < 45:
                continue
            pad = 6
            x0, y0 = max(0, x - pad), max(0, y - pad)
            x1, y1 = min(rw, x + w + pad), min(rh, y + h + pad)
            m_sub = (lbl_cc[y0:y1, x0:x1] == i)
            patch = bgra[y0:y1, x0:x1].copy()
            patch[~m_sub] = 0
            sprites.append({
                "patch": patch,
                "x0": x0, "y0": y0, "w": x1 - x0, "h": y1 - y0,
                "cx": float(cent_cc[i][0]), "cy": float(cent_cc[i][1]),
                "phase": (i * 1.6180339 * math.pi * 2.0) % (math.pi * 2.0),
                "flap_mul": 2 + (i % 3),   # 整数倍保证严格首尾无缝循环！
                "drift_mul": 1 + (i % 2),
                "speed_mul": 1 + (i % 2),
            })

    # 整体质心（用于整体缩放/呼吸类预设）
    ys_nz, xs_nz = np.where(bgra[..., 3] > 16)
    gcx = float(xs_nz.mean()) if len(xs_nz) else rw * 0.5
    gcy = float(ys_nz.mean()) if len(ys_nz) else rh * 0.5

    def _paste_affine_sprite(canvas_bgra, sp, tx, ty, sx, sy, deg, op_mul=1.0):
        ph, pw = sp["patch"].shape[:2]
        # 局部绕精灵中心缩放+旋转，再平移回画布目标位置
        lcx, lcy = pw * 0.5, ph * 0.5
        rad = math.radians(deg)
        ca, sa = math.cos(rad), math.sin(rad)
        M = np.array([
            [ca * sx, -sa * sy, sp["x0"] + lcx + tx - (ca * sx * lcx - sa * sy * lcy)],
            [sa * sx,  ca * sy, sp["y0"] + lcy + ty - (sa * sx * lcx + ca * sy * lcy)],
        ], dtype=np.float32)
        warped = cv2.warpAffine(sp["patch"], M, (rw, rh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
        if op_mul < 0.999:
            warped[..., 3] = np.clip(warped[..., 3].astype(np.float32) * op_mul, 0, 255).astype(np.uint8)
        # Alpha-over 合成
        a_s = warped[..., 3:4].astype(np.float32) / 255.0
        a_d = canvas_bgra[..., 3:4].astype(np.float32) / 255.0
        a_o = a_s + a_d * (1.0 - a_s)
        safe = np.maximum(a_o, 1e-5)
        out_rgb = (warped[..., :3].astype(np.float32) * a_s + canvas_bgra[..., :3].astype(np.float32) * a_d * (1.0 - a_s)) / safe
        canvas_bgra[..., :3] = np.clip(out_rgb, 0, 255).astype(np.uint8)
        canvas_bgra[..., 3:4] = np.clip(a_o * 255.0, 0, 255).astype(np.uint8)

    out_dir = cfg_path.parent / "fx_exports"
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = time.strftime("%Y%m%d_%H%M%S")
    base_name = f"fx_{layer_id}_{preset}_{rw}x{rh}_{fps}fps_{ts}"
    zip_path = out_dir / f"{base_name}_png_seq.zip"
    webm_path = out_dir / f"{base_name}_alpha.webm"

    with tempfile.TemporaryDirectory() as tmpd:
        tmp_dir = Path(tmpd)
        for fi in range(n_frames):
            t_norm = fi / float(n_frames)  # 严格 [0, 1) 实现 100% 首尾无缝循环
            theta = t_norm * math.pi * 2.0
            frame = np.zeros((rh, rw, 4), dtype=np.uint8)

            if preset == "butterfly_swarm" and sprites:
                for sp in sprites:
                    ph = sp["phase"]
                    flap = math.sin(theta * sp["flap_mul"] + ph)
                    sx = max(0.32, 1.0 - pulse * 0.42 * (0.5 - 0.5 * flap))
                    sy = 1.0 + pulse * 0.06 * flap
                    dx = math.sin(theta * sp["drift_mul"] + ph) * (24.0 * amp * sc)
                    dy = math.sin(theta * sp["drift_mul"] * 2.0 + ph * 0.7) * (16.0 * amp * sc)
                    deg = math.sin(theta * sp["drift_mul"] + ph) * (10.0 * amp)
                    _paste_affine_sprite(frame, sp, dx, dy, sx, sy, deg, 1.0)
            elif preset == "feather_fall" and sprites:
                for sp in sprites:
                    ph = sp["phase"]
                    # 无缝垂直循环下落（跨边界双影无缝衔接）
                    cycle = (t_norm * sp["speed_mul"] + ph / (math.pi * 2.0)) % 1.0
                    dy_raw = (cycle * rh) - sp["cy"]
                    dx = math.sin(theta * 2.0 + ph) * (34.0 * amp * sc)
                    deg = math.sin(theta + ph) * (18.0 * amp)
                    op = min(1.0, min(cycle * 5.0, (1.0 - cycle) * 5.0))
                    _paste_affine_sprite(frame, sp, dx, dy_raw, 1.0, 1.0, deg, op)
            elif preset == "magic_pulse":
                s = 1.0 + math.sin(theta) * (0.075 * amp)
                deg = math.sin(theta) * (4.5 * amp)
                op = 1.0 - pulse * 0.35 * (0.5 - 0.5 * math.sin(theta))
                M = cv2.getRotationMatrix2D((gcx, gcy), deg, s)
                frame = cv2.warpAffine(bgra, M, (rw, rh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
                frame[..., 3] = np.clip(frame[..., 3].astype(np.float32) * op, 0, 255).astype(np.uint8)
            elif preset == "godray_breathe":
                dx = math.sin(theta) * (18.0 * amp * sc)
                dy = math.cos(theta) * (10.0 * amp * sc)
                op = 1.0 - pulse * 0.42 * (0.5 - 0.5 * math.sin(theta))
                M = np.float32([[1, 0, dx], [0, 1, dy]])
                frame = cv2.warpAffine(bgra, M, (rw, rh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
                frame[..., 3] = np.clip(frame[..., 3].astype(np.float32) * op, 0, 255).astype(np.uint8)
            else:
                # float_drift 通用悬浮轻飘
                dx = math.sin(theta) * (16.0 * amp * sc)
                dy = math.cos(theta) * (12.0 * amp * sc)
                deg = math.sin(theta) * (3.5 * amp)
                M = cv2.getRotationMatrix2D((gcx, gcy), deg, 1.0)
                M[0, 2] += dx
                M[1, 2] += dy
                frame = cv2.warpAffine(bgra, M, (rw, rh), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))

            fp_frame = tmp_dir / f"frame_{fi+1:04d}.png"
            ok_enc, buf_enc = cv2.imencode(".png", frame, [cv2.IMWRITE_PNG_COMPRESSION, 2])
            if ok_enc:
                buf_enc.tofile(str(fp_frame))

        result = {
            "ok": True,
            "layer_id": layer_id,
            "preset": preset,
            "size": [rw, rh],
            "fps": fps,
            "frames": n_frames,
            "duration_sec": duration,
            "sprite_count": len(sprites),
        }

        if fmt in ("png_zip", "both"):
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
                for fi in range(n_frames):
                    fn = f"frame_{fi+1:04d}.png"
                    zf.write(tmp_dir / fn, arcname=fn)
            result["zip"] = {
                "filename": zip_path.name,
                "path": str(zip_path),
                "size_mb": round(zip_path.stat().st_size / (1024 * 1024), 2),
                "download_url": f"/api/v1/projects/{project_id}/fx-download/{zip_path.name}",
            }

        if fmt in ("webm_alpha", "both"):
            ffmpeg_exe = shutil.which("ffmpeg")
            if ffmpeg_exe:
                cmd = [
                    ffmpeg_exe, "-y",
                    "-framerate", str(fps),
                    "-i", str(tmp_dir / "frame_%04d.png"),
                    "-c:v", "libvpx-vp9",
                    "-pix_fmt", "yuva420p",
                    "-auto-alt-ref", "0",
                    "-b:v", "6M",
                    str(webm_path),
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
                if proc.returncode == 0 and webm_path.exists():
                    result["webm"] = {
                        "filename": webm_path.name,
                        "path": str(webm_path),
                        "size_mb": round(webm_path.stat().st_size / (1024 * 1024), 2),
                        "download_url": f"/api/v1/projects/{project_id}/fx-download/{webm_path.name}",
                    }
                else:
                    result["webm_error"] = (proc.stderr or "FFmpeg 编码失败")[-300:]
            else:
                result["webm_error"] = "本机未找到 ffmpeg 可执行文件"

    return jsonify(result)


@v1_bp.route("/projects/<project_id>/fx-download/<filename>", methods=["GET"])
def v1_download_fx_export(project_id: str, filename: str):
    """下载阶段三导出的透明 PNG 序列帧 ZIP 或 Alpha WebM 视频。"""
    from flask import send_file
    srv = _srv()
    try:
        _, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "Project not found"}), 404
    safe_name = Path(filename).name
    target = cfg_path.parent / "fx_exports" / safe_name
    if not target.exists():
        return jsonify({"ok": False, "error": "Export file not found"}), 404
    return send_file(target, as_attachment=True, download_name=safe_name)


# ============================================================================
# 自动更新系统（GitHub Releases 检测 + 保留用户工程/配置的静默热更新）
# ============================================================================
APP_VERSION = "0.2.5-hotfix1"
GITHUB_REPO = "nightingale2353716379-spec/LayerCraft-Studio"
_UPDATE_LOCK = threading.RLock()
_UPDATE_STATE: dict[str, Any] = {
    "status": "idle",        # idle | downloading | extracting | applying | error
    "progress": 0,
    "message": "",
    "error": None,
    "target_version": "",
}


def _parse_semver_tuple(tag: str) -> tuple[int, int, int, int, str]:
    """将 v0.1.1-beta / 0.2.0 等标签解析为可比较元组（正式版 > beta 预发布版）。"""
    s = (tag or "").strip().lstrip("vV")
    m = re.match(r"^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-.](.+))?$", s)
    if not m:
        return (0, 0, 0, 0, s)
    maj = int(m.group(1) or 0)
    mn = int(m.group(2) or 0)
    pat = int(m.group(3) or 0)
    pre = (m.group(4) or "").strip().lower()
    is_stable = 1 if not pre else 0
    return (maj, mn, pat, is_stable, pre)


def _pick_best_release_asset(assets: list[dict], prefer_exe_bundle: bool) -> dict | None:
    """优先匹配 Windows 绿色免环境包（Portable / Win64），其次匹配任意 .zip 发布包。"""
    zips = [a for a in (assets or []) if str(a.get("name", "")).lower().endswith(".zip")]
    if not zips:
        return None
    if prefer_exe_bundle:
        for a in zips:
            nm = str(a.get("name", "")).lower()
            if any(k in nm for k in ("portable", "win64", "exe", "desktop", "standalone")):
                return a
    return zips[0]


@v1_bp.route("/update/check", methods=["GET"])
def v1_check_update():
    """检查 GitHub Releases 最新版本（含 Pre-release），5 秒超时绝不阻塞启动。"""
    import urllib.request
    is_frozen = bool(getattr(sys, "frozen", False))
    api_url = f"https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=8"
    try:
        req = urllib.request.Request(
            api_url,
            headers={
                "Accept": "application/vnd.github+json",
                "User-Agent": f"LayerCraft-Studio/{APP_VERSION}",
            },
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=6) as resp:
            releases = json.loads(resp.read().decode("utf-8", errors="replace"))
        if not isinstance(releases, list) or not releases:
            return jsonify({
                "ok": True,
                "current_version": APP_VERSION,
                "latest_version": APP_VERSION,
                "has_update": False,
                "is_frozen": is_frozen,
            })

        # 过滤草稿，按版本号取最高的一版
        valid = [r for r in releases if not r.get("draft")]
        valid.sort(key=lambda r: _parse_semver_tuple(str(r.get("tag_name") or "")), reverse=True)
        latest = valid[0] if valid else releases[0]
        latest_tag = str(latest.get("tag_name") or "").strip()
        has_update = _parse_semver_tuple(latest_tag) > _parse_semver_tuple(APP_VERSION)
        asset = _pick_best_release_asset(latest.get("assets") or [], prefer_exe_bundle=is_frozen)
        return jsonify({
            "ok": True,
            "current_version": APP_VERSION,
            "latest_version": latest_tag.lstrip("vV") or APP_VERSION,
            "tag_name": latest_tag,
            "release_name": latest.get("name") or latest_tag,
            "changelog": (latest.get("body") or "").strip()[:2400],
            "html_url": latest.get("html_url") or f"https://github.com/{GITHUB_REPO}/releases",
            "download_url": (asset or {}).get("browser_download_url") or "",
            "asset_name": (asset or {}).get("name") or "",
            "asset_size_mb": round(((asset or {}).get("size") or 0) / (1024 * 1024), 2),
            "has_update": has_update,
            "is_frozen": is_frozen,
        })
    except Exception as exc:
        return jsonify({
            "ok": False,
            "current_version": APP_VERSION,
            "has_update": False,
            "is_frozen": is_frozen,
            "error": f"检查更新失败（可稍后重试或前往 GitHub 查看）：{exc}",
        })


@v1_bp.route("/update/status", methods=["GET"])
def v1_update_status():
    with _UPDATE_LOCK:
        return jsonify({"ok": True, **_UPDATE_STATE})


@v1_bp.route("/update/apply", methods=["POST"])
def v1_apply_update():
    """后台下载新版本 ZIP，校验完整性后生成自更新替换脚本（100% 保留 outputs/ 与 user_settings.json）并自动重启。"""
    import subprocess
    import urllib.request
    import zipfile

    payload = request.get_json(force=True) or {}
    download_url = str(payload.get("download_url") or "").strip()
    target_ver = str(payload.get("version") or "").strip()
    if not download_url.startswith("https://github.com/") and not download_url.startswith("https://objects.githubusercontent.com/") and not download_url.startswith("https://release-assets.githubusercontent.com/"):
        return jsonify({"ok": False, "error": "仅允许从官方 GitHub Releases 域名下载更新包"}), 400

    with _UPDATE_LOCK:
        if _UPDATE_STATE["status"] in ("downloading", "extracting", "applying"):
            return jsonify({"ok": False, "error": "当前已有更新任务正在进行中"}), 409
        _UPDATE_STATE.update({
            "status": "downloading",
            "progress": 2,
            "message": "正在连接 GitHub 下载新版本...",
            "error": None,
            "target_version": target_ver,
        })

    app_dir = _API_BASE_DIR
    is_frozen = bool(getattr(sys, "frozen", False))
    cur_exe = Path(sys.executable).resolve()
    cfg_now = load_user_settings()
    mirror_mode = str(cfg_now.get("updateMirror") or "auto").strip().lower()
    mirror_custom = str(cfg_now.get("updateMirrorCustom") or "").strip()

    def _build_download_candidates(raw_url: str) -> list[tuple[str, str]]:
        """根据用户选择的国内加速源策略构造下载候选列表 [(源标签, URL)]。"""
        ghfast = ("国内加速源 ghfast", f"https://ghfast.top/{raw_url}")
        ghproxy = ("国内加速源 gh-proxy", f"https://gh-proxy.com/{raw_url}")
        direct = ("GitHub 官方直连", raw_url)
        if mirror_mode == "direct":
            return [direct]
        if mirror_mode == "ghfast":
            return [ghfast, ghproxy, direct]
        if mirror_mode == "ghproxy":
            return [ghproxy, ghfast, direct]
        if mirror_mode == "custom" and mirror_custom:
            pref = mirror_custom if mirror_custom.endswith("/") else (mirror_custom + "/")
            return [("自定义加速源", f"{pref}{raw_url}"), ghfast, direct]
        # auto: 优先尝试直连，若超时/断流自动无缝切换国内加速源
        return [direct, ghfast, ghproxy]

    def _worker():
        upd_root = app_dir / "_update_tmp"
        try:
            if upd_root.exists():
                shutil.rmtree(upd_root, ignore_errors=True)
            upd_root.mkdir(parents=True, exist_ok=True)
            zip_dst = upd_root / "release.zip"

            candidates = _build_download_candidates(download_url)
            downloaded_ok = False
            last_dl_err = ""
            for src_label, cand_url in candidates:
                try:
                    with _UPDATE_LOCK:
                        _UPDATE_STATE["message"] = f"正在通过 {src_label} 连接下载..."
                    req = urllib.request.Request(
                        cand_url,
                        headers={"User-Agent": f"LayerCraft-Studio/{APP_VERSION}"},
                    )
                    with urllib.request.urlopen(req, timeout=22) as resp:
                        total = int(resp.headers.get("Content-Length") or 0)
                        done = 0
                        with open(zip_dst, "wb") as fp:
                            while True:
                                chunk = resp.read(256 * 1024)
                                if not chunk:
                                    break
                                fp.write(chunk)
                                done += len(chunk)
                                if total > 0:
                                    pct = min(82, max(3, int(done * 82 / total)))
                                    mb_done = done / (1024 * 1024)
                                    mb_tot = total / (1024 * 1024)
                                    with _UPDATE_LOCK:
                                        _UPDATE_STATE["progress"] = pct
                                        _UPDATE_STATE["message"] = f"[{src_label}] 正在下载 ({mb_done:.1f} / {mb_tot:.1f} MB)..."
                        if total > 0 and done < total * 0.98:
                            raise RuntimeError(f"下载未完整 ({done}/{total} bytes)")
                        downloaded_ok = True
                        break
                except Exception as dl_exc:
                    last_dl_err = f"{src_label}: {dl_exc}"
                    continue

            if not downloaded_ok:
                raise RuntimeError(f"全部下载源均失败，请检查网络或切换镜像源（{last_dl_err}）")

            with _UPDATE_LOCK:
                _UPDATE_STATE["status"] = "extracting"
                _UPDATE_STATE["progress"] = 86
                _UPDATE_STATE["message"] = "正在校验并解压更新包..."

            ext_dir = upd_root / "extracted"
            ext_dir.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(zip_dst, "r") as zf:
                bad = zf.testzip()
                if bad is not None:
                    raise RuntimeError(f"更新包校验损坏：{bad}")
                zf.extractall(ext_dir)

            # 若压缩包内含单层顶目录（如 LayerCraft_Studio_v0.2.0/），自动定位真正内容根
            top_items = [p for p in ext_dir.iterdir() if p.name != "__MACOSX"]
            src_root = top_items[0] if (len(top_items) == 1 and top_items[0].is_dir()) else ext_dir

            with _UPDATE_LOCK:
                _UPDATE_STATE["status"] = "applying"
                _UPDATE_STATE["progress"] = 95
                _UPDATE_STATE["message"] = "更新包就绪，即将自动替换文件并重启软件..."

            # 生成 Windows 自替换重启脚本：等待主进程退出 → robocopy 覆盖软件文件（严格排除 outputs / user_settings.json / _update_tmp）→ 自动拉起新版！
            if os.name == "nt":
                relaunch = f'start "" "{cur_exe}"' if is_frozen else f'start "" "{app_dir / "start_studio.bat"}"'
                bat_path = upd_root / "apply_update.bat"
                bat_text = (
                    "@echo off\r\n"
                    "chcp 65001 >nul\r\n"
                    "timeout /t 2 /nobreak >nul\r\n"
                    f'robocopy "{src_root}" "{app_dir}" /E /IS /IT /XD outputs .preview_cache _update_tmp .venv .git /XF user_settings.json >nul\r\n'
                    f"{relaunch}\r\n"
                    "timeout /t 2 /nobreak >nul\r\n"
                    f'rmdir /s /q "{upd_root}" >nul 2>nul\r\n'
                )
                bat_path.write_bytes(bat_text.encode("utf-8"))

                with _UPDATE_LOCK:
                    _UPDATE_STATE["progress"] = 100
                    _UPDATE_STATE["message"] = "正在重启以应用新版本，请稍候 3 秒..."

                time.sleep(0.8)
                subprocess.Popen(
                    ["cmd.exe", "/c", str(bat_path)],
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0),
                    close_fds=True,
                )
                time.sleep(0.4)
                os._exit(0)
            else:
                with _UPDATE_LOCK:
                    _UPDATE_STATE["status"] = "error"
                    _UPDATE_STATE["error"] = "当前自动替换脚本仅支持 Windows，请手动解压覆盖。"
        except Exception as exc:
            with _UPDATE_LOCK:
                _UPDATE_STATE["status"] = "error"
                _UPDATE_STATE["error"] = str(exc)
                _UPDATE_STATE["message"] = f"更新失败：{exc}"

    threading.Thread(target=_worker, daemon=True, name="lc-auto-updater").start()
    return jsonify({"ok": True, "status": "downloading"})


def _list_local_drives() -> list[dict[str, Any]]:
    """扫描本机可用磁盘盘符与剩余空间（类似 PS 暂存盘面板），方便用户一键挑选空闲大盘做暂存盘。"""
    drives: list[dict[str, Any]] = []
    if os.name == "nt":
        import string
        for letter in string.ascii_uppercase:
            root = Path(f"{letter}:\\")
            if not root.exists():
                continue
            try:
                du = shutil.disk_usage(root)
                drives.append({
                    "drive": f"{letter}:\\",
                    "label": f"{letter} 盘",
                    "free_gb": round(du.free / (1024 ** 3), 1),
                    "total_gb": round(du.total / (1024 ** 3), 1),
                })
            except OSError:
                continue
    else:
        try:
            du = shutil.disk_usage("/")
            drives.append({
                "drive": "/",
                "label": "根目录 /",
                "free_gb": round(du.free / (1024 ** 3), 1),
                "total_gb": round(du.total / (1024 ** 3), 1),
            })
        except OSError:
            pass
    return drives


@v1_bp.route("/system/storage", methods=["GET", "POST"])
def v1_system_storage():
    """读取或修改工程输出目录与暂存盘（预览缓存目录），并返回本机各盘符剩余空间。"""
    srv = _srv()
    if request.method == "POST":
        payload = request.get_json(force=True) or {}
        out_str = str(payload.get("outputsDir") if "outputsDir" in payload else ((load_user_settings().get("storage") or {}).get("outputsDir") or "")).strip()
        scr_str = str(payload.get("scratchDir") if "scratchDir" in payload else ((load_user_settings().get("storage") or {}).get("scratchDir") or "")).strip()
        try:
            new_out, new_scr = srv.apply_storage_settings(out_str, scr_str)
            # 验证新目录确实可写
            probe = new_scr / ".lc_write_probe"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink(missing_ok=True)
            save_user_settings({"storage": {"outputsDir": out_str, "scratchDir": scr_str}})
            srv.ensure_official_templates_seeded()
            publish_event("project_created", {"reason": "storage_changed"})
        except Exception as exc:
            return jsonify({"ok": False, "error": f"目录不可写或路径无效：{exc}"}), 400

    cache_bytes = 0
    cache_files = 0
    if srv.CACHE_DIR.exists():
        for p in srv.CACHE_DIR.rglob("*"):
            if p.is_file():
                cache_files += 1
                try:
                    cache_bytes += p.stat().st_size
                except OSError:
                    pass
    st_cfg = (load_user_settings().get("storage") or {})
    return jsonify({
        "ok": True,
        "version": APP_VERSION,
        "is_frozen": bool(getattr(sys, "frozen", False)),
        "outputs_dir": str(srv.OUTPUTS_DIR),
        "scratch_dir": str(srv.CACHE_DIR),
        "custom_outputs_dir": str(st_cfg.get("outputsDir") or ""),
        "custom_scratch_dir": str(st_cfg.get("scratchDir") or ""),
        "default_outputs_dir": str(srv.DEFAULT_OUTPUTS_DIR),
        "default_scratch_dir": str(srv.DEFAULT_CACHE_DIR),
        "settings_path": str(SETTINGS_PATH),
        "cache_dir": str(srv.CACHE_DIR),
        "cache_files": cache_files,
        "cache_size_mb": round(cache_bytes / (1024 * 1024), 2),
        "drives": _list_local_drives(),
        "python_version": sys.version.split()[0],
        "platform": sys.platform,
    })


@v1_bp.route("/system/pick-folder", methods=["POST"])
def v1_pick_folder():
    """弹出系统原生文件夹选择器（Windows PowerShell FolderBrowserDialog），供用户挑选暂存盘或工程目录。"""
    import subprocess
    payload = request.get_json(force=True) or {}
    title = str(payload.get("title") or "选择文件夹").replace("'", "")
    if os.name != "nt":
        return jsonify({"ok": False, "error": "仅 Windows 桌面环境支持原生文件夹弹窗"}), 400
    ps_script = (
        "Add-Type -AssemblyName System.Windows.Forms; "
        "$f = New-Object System.Windows.Forms.FolderBrowserDialog; "
        f"$f.Description = '{title}'; "
        "$f.ShowNewFolderButton = $true; "
        "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-STA", "-Command", ps_script],
            capture_output=True,
            text=True,
            timeout=120,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        chosen = (proc.stdout or "").strip()
        return jsonify({"ok": True, "path": chosen, "cancelled": not bool(chosen)})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


def _win_file_dialog(
    mode: str = "save",
    title: str = "选择文件",
    default_name: str = "",
    filter_str: str = "LayerCraft 专用工程存档 (*.lcproj)|*.lcproj|所有文件 (*.*)|*.*",
    initial_dir: str = "",
) -> str:
    """弹出 Windows 原生文件资源管理器保存/打开对话框（UTF-8 中文路径安全 + 置顶防被浏览器遮挡）。"""
    import subprocess
    if os.name != "nt":
        raise RuntimeError("仅 Windows 桌面环境支持原生文件选择器")

    def _ps_esc(s: str) -> str:
        return str(s or "").replace("'", "''").replace("\r", "").replace("\n", "")

    dlg_cls = "System.Windows.Forms.SaveFileDialog" if mode == "save" else "System.Windows.Forms.OpenFileDialog"
    lines = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$owner = New-Object System.Windows.Forms.Form;",
        "$owner.TopMost = $true;",
        "$owner.StartPosition = 'Manual';",
        "$owner.Location = New-Object System.Drawing.Point(-32000, -32000);",
        "$owner.ShowInTaskbar = $false;",
        f"$d = New-Object {dlg_cls};",
        f"$d.Title = '{_ps_esc(title)}';",
        f"$d.Filter = '{_ps_esc(filter_str)}';",
        "$d.RestoreDirectory = $true;",
    ]
    if mode == "save":
        lines.append("$d.AddExtension = $true;")
        lines.append("$d.DefaultExt = 'lcproj';")
        lines.append("$d.OverwritePrompt = $true;")
    if default_name:
        lines.append(f"$d.FileName = '{_ps_esc(default_name)}';")
    if initial_dir and Path(initial_dir).is_dir():
        lines.append(f"$d.InitialDirectory = '{_ps_esc(initial_dir)}';")
    lines.append("if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }")
    lines.append("$owner.Dispose();")

    proc = subprocess.run(
        ["powershell", "-NoProfile", "-STA", "-Command", " ".join(lines)],
        capture_output=True,
        timeout=180,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return (proc.stdout or b"").decode("utf-8", errors="replace").strip()


def _pack_project_to_lcproj(srv, project_id: str, dst_path: Path) -> dict[str, Any]:
    """将完整工程无损封装为 LayerCraft Studio 专用单文件格式 (.lcproj)。"""
    import zipfile
    with srv._LOCK:
        data, cfg_path = srv.load_project(project_id)
        tree = srv.ensure_tree(data)
        proj_dir = cfg_path.parent
        layers_dir = Path(data.get("layers_dir") or (proj_dir / "layers"))
        orig_path = Path(data.get("original_image") or "")

        clean_contract = dict(data)
        clean_contract["tree"] = srv.strip_runtime_fields(tree)
        clean_contract.pop("layers", None)
        orig_ext = orig_path.suffix.lower() if orig_path.is_file() and orig_path.suffix else ".png"
        orig_arc = f"original{orig_ext}"
        clean_contract["original_image"] = orig_arc
        clean_contract["layers_dir"] = "layers"
        clean_contract["saved_format"] = "lcproj"
        clean_contract["saved_at"] = time.strftime("%Y-%m-%d %H:%M:%S")

        layer_count = 0
        manifest = {
            "format": "lcproj",
            "format_version": 1,
            "app": "LayerCraft Studio",
            "app_version": APP_VERSION,
            "project_id": project_id,
            "title": str(data.get("title") or project_id),
            "canvas_width": int(data.get("canvas_width") or 1920),
            "canvas_height": int(data.get("canvas_height") or 1080),
            "original_arc": orig_arc,
            "saved_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        }

        dst_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = dst_path.with_suffix(dst_path.suffix + ".tmp")
        try:
            with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
                zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
                zf.writestr("contract.json", json.dumps(clean_contract, ensure_ascii=False, indent=2))
                if orig_path.is_file():
                    zf.write(orig_path, orig_arc)
                if layers_dir.is_dir():
                    for f in sorted(layers_dir.iterdir()):
                        if f.is_file() and f.suffix.lower() in (".png", ".webp", ".jpg", ".jpeg", ".json"):
                            zf.write(f, f"layers/{f.name}")
                            if f.suffix.lower() == ".png":
                                layer_count += 1
                # 一并打包原画无限画布资产（若存在）
                prep_dir = proj_dir / "prep_board"
                if prep_dir.is_dir():
                    for f in sorted(prep_dir.rglob("*")):
                        if f.is_file():
                            rel = f.relative_to(proj_dir).as_posix()
                            zf.write(f, rel)
            os.replace(tmp_path, dst_path)
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except Exception:
                pass
            raise

        # 记住本次保存路径（便于后续快捷覆盖或定位）
        try:
            data["last_lcproj_path"] = str(dst_path)
            cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass

    size_mb = round(dst_path.stat().st_size / (1024 * 1024), 2)
    return {
        "path": str(dst_path),
        "filename": dst_path.name,
        "size_mb": size_mb,
        "layer_count": layer_count,
    }


def _unpack_lcproj_to_project(srv, src_path: Path) -> dict[str, Any]:
    """将 .lcproj 专用工程包安全解包并导入工作台，返回新工程 ID 与标题。"""
    import zipfile
    if not src_path.is_file():
        raise FileNotFoundError(f"找不到工程文件：{src_path}")
    if not zipfile.is_zipfile(src_path):
        raise ValueError("所选文件不是有效的 .lcproj 工程存档格式")

    with zipfile.ZipFile(src_path, "r") as zf:
        names = set(zf.namelist())
        if "contract.json" not in names:
            raise ValueError("该 .lcproj 存档缺少核心工程结构 (contract.json)")
        manifest = {}
        if "manifest.json" in names:
            try:
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
            except Exception:
                manifest = {}
        contract = json.loads(zf.read("contract.json").decode("utf-8"))

        raw_title = str(contract.get("title") or manifest.get("title") or src_path.stem).strip() or src_path.stem
        base_slug = re.sub(r"[^a-zA-Z0-9_\-]+", "_", src_path.stem).strip("_").lower() or "lcproj"
        slug = base_slug
        idx = 2
        while (srv.OUTPUTS_DIR / slug).exists():
            slug = f"{base_slug}_{idx}"
            idx += 1

        proj_dir = srv.OUTPUTS_DIR / slug
        layers_dir = proj_dir / "layers"
        layers_dir.mkdir(parents=True, exist_ok=True)

        # 安全解包（严防路径穿越）
        for member in zf.infolist():
            if member.is_dir():
                continue
            rel_parts = Path(member.filename).parts
            if not rel_parts or any(p in ("..", "") or ":" in p for p in rel_parts):
                continue
            if member.filename in ("manifest.json", "contract.json"):
                continue
            target = (proj_dir / member.filename).resolve()
            if not str(target).startswith(str(proj_dir.resolve())):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(member, "r") as rf, open(target, "wb") as wf:
                shutil.copyfileobj(rf, wf)

        orig_arc = str(contract.get("original_image") or manifest.get("original_arc") or "original.png")
        orig_file = proj_dir / orig_arc
        if not orig_file.is_file():
            for cand in proj_dir.glob("original.*"):
                if cand.is_file():
                    orig_file = cand
                    break

        contract["project_id"] = slug
        contract["title"] = raw_title
        contract["original_image"] = str(orig_file)
        contract["layers_dir"] = str(layers_dir)
        contract["last_lcproj_path"] = str(src_path)
        contract["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        (proj_dir / "contract.json").write_text(json.dumps(contract, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("project_created", {"project_id": slug, "reason": "lcproj_opened"})
    return {"project_id": slug, "title": raw_title, "source_path": str(src_path)}


@v1_bp.route("/projects/<project_id>/save-lcproj", methods=["POST"])
def v1_save_lcproj(project_id: str):
    """使用系统文件资源管理器另存为 .lcproj 专用工程格式（支持自定义任意路径与文件名）。"""
    srv = _srv()
    payload = request.get_json(silent=True) or {}
    pick_dialog = bool(payload.get("pick_dialog", True))
    target_path_str = str(payload.get("target_path") or "").strip()

    try:
        data, _ = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404

    if pick_dialog and not target_path_str:
        safe_title = re.sub(r'[\\/:*?"<>|]+', "_", str(data.get("title") or project_id)).strip("_ ") or project_id
        default_name = f"{safe_title}.lcproj"
        last_saved = str(data.get("last_lcproj_path") or "").strip()
        init_dir = str(Path(last_saved).parent) if last_saved and Path(last_saved).parent.is_dir() else str(srv.OUTPUTS_DIR)
        try:
            chosen = _win_file_dialog(
                mode="save",
                title="另存为 LayerCraft 专用工程存档 (.lcproj)",
                default_name=default_name,
                initial_dir=init_dir,
            )
        except Exception as exc:
            return jsonify({"ok": False, "error": f"拉起系统保存窗口失败：{exc}"}), 500
        if not chosen:
            return jsonify({"ok": True, "cancelled": True})
        target_path_str = chosen

    if not target_path_str:
        return jsonify({"ok": False, "error": "未指定保存路径"}), 400
    dst = Path(target_path_str)
    if dst.suffix.lower() != ".lcproj":
        dst = dst.with_suffix(".lcproj")
    try:
        info = _pack_project_to_lcproj(srv, project_id, dst)
        return jsonify({"ok": True, "cancelled": False, **info})
    except Exception as exc:
        return jsonify({"ok": False, "error": f"写入 .lcproj 存档失败：{exc}"}), 500


@v1_bp.route("/projects/<project_id>/export/lcproj", methods=["GET"])
def v1_export_lcproj_download(project_id: str):
    """直接浏览器下载 .lcproj 专用工程包（跨平台兜底）。"""
    srv = _srv()
    try:
        data, _ = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    safe_title = re.sub(r'[\\/:*?"<>|]+', "_", str(data.get("title") or project_id)).strip("_ ") or project_id
    tmp_dir = srv.CACHE_DIR / "_lcproj_exports"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    dst = tmp_dir / f"{project_id}.lcproj"
    _pack_project_to_lcproj(srv, project_id, dst)
    return send_file(str(dst), as_attachment=True, download_name=f"{safe_title}.lcproj", mimetype="application/octet-stream")


@v1_bp.route("/projects/open-lcproj", methods=["POST"])
def v1_open_lcproj():
    """通过系统文件查看器选择或上传 .lcproj 专用工程文件并打开。"""
    srv = _srv()
    if request.files and "file" in request.files:
        f = request.files["file"]
        fname = f.filename or "project.lcproj"
        tmp_dir = srv.CACHE_DIR / "_lcproj_uploads"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        tmp_file = tmp_dir / f"{int(time.time())}_{Path(fname).name}"
        f.save(str(tmp_file))
        try:
            info = _unpack_lcproj_to_project(srv, tmp_file)
            return jsonify({"ok": True, "cancelled": False, **info})
        except Exception as exc:
            return jsonify({"ok": False, "error": str(exc)}), 400
        finally:
            try:
                tmp_file.unlink(missing_ok=True)
            except Exception:
                pass

    payload = request.get_json(silent=True) or {}
    file_path_str = str(payload.get("file_path") or "").strip()
    if not file_path_str:
        try:
            chosen = _win_file_dialog(
                mode="open",
                title="打开 LayerCraft 专用工程存档 (.lcproj)",
                initial_dir=str(srv.OUTPUTS_DIR),
            )
        except Exception as exc:
            return jsonify({"ok": False, "error": f"拉起系统文件查看器失败：{exc}"}), 500
        if not chosen:
            return jsonify({"ok": True, "cancelled": True})
        file_path_str = chosen
    try:
        info = _unpack_lcproj_to_project(srv, Path(file_path_str))
        return jsonify({"ok": True, "cancelled": False, **info})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400


@v1_bp.route("/system/reveal-file", methods=["POST"])
def v1_reveal_file():
    """在系统文件资源管理器中高亮定位指定文件。"""
    import subprocess
    payload = request.get_json(silent=True) or {}
    p = Path(str(payload.get("path") or "").strip())
    if not p.exists():
        return jsonify({"ok": False, "error": "文件不存在"}), 404
    try:
        if os.name == "nt":
            subprocess.Popen(["explorer", "/select,", str(p)])
        return jsonify({"ok": True})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


@v1_bp.route("/system/open-folder", methods=["POST"])
def v1_open_specific_folder():
    """在系统文件管理器中安全打开 outputs / scratch / 指定工程目录。"""
    import subprocess
    srv = _srv()
    payload = request.get_json(force=True) or {}
    kind = str(payload.get("kind") or "outputs").strip().lower()
    project_id = str(payload.get("project_id") or "").strip()
    if kind == "scratch":
        target = srv.CACHE_DIR
    elif kind == "project" and project_id:
        try:
            _, cfg_path = srv.load_project(project_id)
            target = cfg_path.parent
        except FileNotFoundError:
            return jsonify({"ok": False, "error": "工程不存在"}), 404
    else:
        target = srv.OUTPUTS_DIR
    target.mkdir(parents=True, exist_ok=True)
    try:
        if os.name == "nt":
            os.startfile(str(target))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(target)])
        else:
            subprocess.Popen(["xdg-open", str(target)])
        return jsonify({"ok": True, "path": str(target)})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


@v1_bp.route("/projects/<project_id>/rename", methods=["POST"])
def v1_rename_project(project_id: str):
    """快速重命名工程显示标题（主页卡片悬停重命名）。"""
    srv = _srv()
    payload = request.get_json(force=True) or {}
    new_title = str(payload.get("title") or "").strip()
    if not new_title:
        return jsonify({"ok": False, "error": "工程名称不能为空"}), 400
    with srv._LOCK:
        try:
            data, cfg_path = srv.load_project(project_id)
        except FileNotFoundError:
            return jsonify({"ok": False, "error": "工程不存在"}), 404
        data["title"] = new_title[:80]
        data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("project_created", {"project_id": project_id, "reason": "project_renamed"})
    return jsonify({"ok": True, "project_id": project_id, "title": data["title"]})


@v1_bp.route("/system/open-outputs", methods=["POST"])
def v1_open_outputs_dir():
    """在系统文件管理器中打开本地 outputs 工程目录。"""
    import subprocess
    srv = _srv()
    srv.OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)
    try:
        if os.name == "nt":
            os.startfile(str(srv.OUTPUTS_DIR))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(srv.OUTPUTS_DIR)])
        else:
            subprocess.Popen(["xdg-open", str(srv.OUTPUTS_DIR)])
        return jsonify({"ok": True, "path": str(srv.OUTPUTS_DIR)})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


@v1_bp.route("/system/clear-cache", methods=["POST"])
def v1_clear_preview_cache():
    """安全清空 .preview_cache 预览缓存（不影响任何原图与拆层工程）。"""
    srv = _srv()
    removed = 0
    if srv.CACHE_DIR.exists():
        for p in list(srv.CACHE_DIR.iterdir()):
            try:
                if p.is_file():
                    p.unlink()
                    removed += 1
                elif p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                    removed += 1
            except OSError:
                pass
    return jsonify({"ok": True, "removed": removed})


@v1_bp.route("/system/metrics", methods=["GET"])
def v1_system_metrics():
    """轻量实时内存与暂存盘占用监控（SAI2 底栏同款，纯标准库零依赖，<1ms）。"""
    srv = _srv()
    ram_pct = 0
    ram_used_gb = 0.0
    ram_total_gb = 0.0
    try:
        if os.name == "nt":
            import ctypes

            class _MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            ms = _MEMORYSTATUSEX()
            ms.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms)):
                ram_pct = int(ms.dwMemoryLoad)
                ram_total_gb = round(ms.ullTotalPhys / (1024 ** 3), 1)
                ram_used_gb = round((ms.ullTotalPhys - ms.ullAvailPhys) / (1024 ** 3), 1)
    except Exception:
        pass

    disk_drive = ""
    disk_pct = 0
    disk_free_gb = 0.0
    disk_total_gb = 0.0
    try:
        target = srv.CACHE_DIR if srv.CACHE_DIR.exists() else srv.CACHE_DIR.parent
        usage = shutil.disk_usage(str(target))
        disk_total_gb = round(usage.total / (1024 ** 3), 1)
        disk_free_gb = round(usage.free / (1024 ** 3), 1)
        disk_pct = int(round((usage.used / max(1, usage.total)) * 100))
        drv = os.path.splitdrive(str(srv.CACHE_DIR))[0]
        disk_drive = drv or str(target)[:12]
    except Exception:
        pass

    resp = jsonify({
        "ok": True,
        "ram_percent": ram_pct,
        "ram_used_gb": ram_used_gb,
        "ram_total_gb": ram_total_gb,
        "disk_drive": disk_drive,
        "disk_percent": disk_pct,
        "disk_free_gb": disk_free_gb,
        "disk_total_gb": disk_total_gb,
        "scratch_dir": str(srv.CACHE_DIR),
    })
    resp.headers["Cache-Control"] = "no-store"
    return resp


# ============================================================================
# 「前置」工作台 API：高清超分 / 智能扩图 / 局部改图 / 外部成图替换 / 原画历史撤回
# ============================================================================
def _find_local_realesrgan_exe() -> str | None:
    """自动探测本机是否安装了 realesrgan-ncnn-vulkan 可执行文件（零强依赖）。"""
    import shutil as _sh
    found = _sh.which("realesrgan-ncnn-vulkan") or _sh.which("realesrgan-ncnn-vulkan.exe")
    if found:
        return found
    candidates = [
        Path(__file__).resolve().parent / "tools" / "realesrgan-ncnn-vulkan.exe",
        Path(__file__).resolve().parent.parent / "tools" / "realesrgan-ncnn-vulkan.exe",
    ]
    for c in candidates:
        if c.is_file():
            return str(c)
    return None


def _anime_local_upscale(im: Image.Image, target_w: int, target_h: int, sharpness: float = 0.75) -> tuple[Image.Image, str]:
    """核显/CPU 友好的二次元高清超分：优先 Real-ESRGAN，否则使用多级 Lanczos + 双边保边去噪 + 定向线稿锐化。"""
    import subprocess
    import tempfile

    rgb = im.convert("RGB")
    esrgan = _find_local_realesrgan_exe()
    if esrgan:
        try:
            with tempfile.TemporaryDirectory(prefix="lc_esrgan_") as td:
                in_p = Path(td) / "in.png"
                out_p = Path(td) / "out.png"
                rgb.save(in_p, format="PNG")
                scale_flag = "4" if (target_w / max(1, rgb.width)) > 2.2 else "2"
                cmd = [esrgan, "-i", str(in_p), "-o", str(out_p), "-s", scale_flag, "-n", "realesrgan-x4plus-anime"]
                subprocess.run(cmd, timeout=180, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if out_p.is_file():
                    res = Image.open(out_p).convert("RGB")
                    if res.size != (target_w, target_h):
                        res = res.resize((target_w, target_h), Image.LANCZOS)
                    return res, "realesrgan-anime"
        except Exception:
            pass

    # 本地 OpenCV + PIL 二次元精锐多级超分（零油画涂抹，保持清爽描边）
    arr = np.array(rgb, dtype=np.uint8)
    bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
    # 轻微保边去噪（消除 JPEG/压缩块感，保留线稿锐边）
    clean = cv2.bilateralFilter(bgr, d=5, sigmaColor=24, sigmaSpace=24)
    # 分两步阶梯放大，避免一次跨 4x 产生明显振铃锯齿
    cur = clean
    cur_w, cur_h = rgb.width, rgb.height
    while cur_w * 2 < target_w and cur_h * 2 < target_h:
        cur_w *= 2
        cur_h *= 2
        cur = cv2.resize(cur, (cur_w, cur_h), interpolation=cv2.INTER_LANCZOS4)
    up = cv2.resize(cur, (target_w, target_h), interpolation=cv2.INTER_LANCZOS4)

    # 定向线稿与纹理锐化（USM）
    s = max(0.0, min(1.5, float(sharpness)))
    if s > 0.02:
        blur = cv2.GaussianBlur(up, (0, 0), sigmaX=1.15)
        up = cv2.addWeighted(up, 1.0 + 0.55 * s, blur, -0.55 * s, 0)

    out_rgb = cv2.cvtColor(up, cv2.COLOR_BGR2RGB)
    return Image.fromarray(out_rgb, mode="RGB"), "local-anime-sharp"


def _call_ai_image_transform(pil_img: Image.Image, prompt: str, api_cfg: dict) -> Image.Image:
    """通用图生图/改图/扩图 AI 接口：完全复用用户已配置的 Gemini / OpenAI Compatible（含中转站）方案。"""
    import base64
    import io
    import urllib.request

    provider = (api_cfg.get("provider") or "gemini").strip().lower()
    api_key = (api_cfg.get("apiKey") or "").strip()
    model = (api_cfg.get("model") or "").strip()
    endpoint = (api_cfg.get("endpoint") or "").strip().rstrip("/")
    if not api_key:
        raise ValueError("尚未配置 API Key，请先在右上角设置中填写 API 或使用本地/外置客户端模式")

    work = pil_img.convert("RGB")
    max_side = 1536
    if max(work.width, work.height) > max_side:
        sc = max_side / max(work.width, work.height)
        work = work.resize((max(64, int(round(work.width * sc))), max(64, int(round(work.height * sc)))), Image.LANCZOS)

    buf = io.BytesIO()
    work.save(buf, format="PNG")
    png_bytes = buf.getvalue()
    b64 = base64.b64encode(png_bytes).decode("ascii")

    if provider == "gemini":
        m_name = model or "gemini-2.5-flash-image-preview"
        base = _normalize_gemini_base(endpoint)
        url = f"{base}/models/{m_name}:generateContent?key={api_key}"
        body = {
            "contents": [{
                "parts": [
                    {"text": prompt},
                    {"inline_data": {"mime_type": "image/png", "data": b64}},
                ]
            }],
            "generationConfig": {"responseModalities": ["IMAGE", "TEXT"]},
        }
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
            method="POST",
        )
        raw = _urlopen_json(req, timeout=150)
        for cand in raw.get("candidates") or []:
            for part in (cand.get("content") or {}).get("parts") or []:
                inl = part.get("inlineData") or part.get("inline_data")
                if inl and inl.get("data"):
                    return Image.open(io.BytesIO(base64.b64decode(inl["data"]))).convert("RGB")
        raise RuntimeError(f"Gemini 模型 {m_name} 未返回图像结果")

    m_name = model or "gpt-image-1"
    base = _normalize_openai_base(endpoint)
    is_chat_image_model = any(k in m_name.lower() for k in ("gemini", "banana", "flash-image", "pro-image"))
    def _try_openai_chat_image() -> Image.Image:
        chat_url = f"{base}/chat/completions"
        chat_body = {
            "model": m_name,
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}},
                ],
            }],
            "modalities": ["image", "text"],
        }
        c_req = urllib.request.Request(
            chat_url,
            data=json.dumps(chat_body).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
            method="POST",
        )
        c_raw = _urlopen_json(c_req, timeout=150)
        c_img = _extract_image_from_chat_completion(c_raw)
        if c_img is not None:
            return c_img
        raise RuntimeError(f"中转接口模型 {m_name} 未返回图像（请检查该中转站是否已开通 {m_name} 出图，或切回「当前已配 API / Banana3」）")

    if is_chat_image_model:
        return _try_openai_chat_image()

    url = f"{base}/images/edits"
    boundary = f"----LayerCraftPrep{int(time.time() * 1000)}"
    fields = [("model", m_name), ("prompt", prompt), ("size", "1024x1024")]
    if "gpt-image" not in m_name.lower():
        fields.append(("response_format", "b64_json"))
    parts_b = []
    for k, v in fields:
        parts_b.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode("utf-8"))
    parts_b.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"orig.png\"\r\nContent-Type: image/png\r\n\r\n".encode("utf-8")
        + png_bytes + b"\r\n"
    )
    parts_b.append(f"--{boundary}--\r\n".encode("utf-8"))
    req = urllib.request.Request(
        url,
        data=b"".join(parts_b),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "Authorization": f"Bearer {api_key}"},
        method="POST",
    )
    try:
        raw = _urlopen_json(req, timeout=150)
    except Exception as exc:
        err_s = str(exc).lower()
        # 国内大多数中转站不支持 /v1/images/edits（返回 404 Images API is not supported），自动降级走 /v1/chat/completions！
        if "404" in err_s or "not supported" in err_s or "images api" in err_s:
            return _try_openai_chat_image()
        raise
    item = (raw.get("data") or [{}])[0]
    if item.get("b64_json"):
        return Image.open(io.BytesIO(base64.b64decode(item["b64_json"]))).convert("RGB")
    if item.get("url"):
        with urllib.request.urlopen(item["url"], timeout=60) as ir:
            return Image.open(io.BytesIO(ir.read())).convert("RGB")
    raise RuntimeError("OpenAI 兼容接口未返回图像数据")


def _prep_backups_dir(proj_dir: Path) -> Path:
    d = proj_dir / "_prep_backups"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _prep_read_backups(proj_dir: Path) -> list[dict]:
    idx_p = _prep_backups_dir(proj_dir) / "index.json"
    if not idx_p.is_file():
        return []
    try:
        arr = json.loads(idx_p.read_text(encoding="utf-8"))
        return [x for x in arr if (_prep_backups_dir(proj_dir) / str(x.get("file", ""))).is_file()]
    except Exception:
        return []


def _prep_save_backup(proj_dir: Path, orig_path: Path, note: str) -> dict:
    bdir = _prep_backups_dir(proj_dir)
    with Image.open(orig_path) as im:
        w, h = im.size
    ts = int(time.time() * 1000)
    fname = f"orig_{ts}.png"
    dst = bdir / fname
    shutil.copy2(orig_path, dst)
    arr = _prep_read_backups(proj_dir)
    rec = {"file": fname, "width": w, "height": h, "note": note, "ts": ts}
    arr.append(rec)
    # 最多保留最近 12 份原画备份，防占满暂存盘
    while len(arr) > 12:
        old = arr.pop(0)
        try:
            (bdir / str(old.get("file", ""))).unlink(missing_ok=True)
        except OSError:
            pass
    (bdir / "index.json").write_text(json.dumps(arr, ensure_ascii=False, indent=2), encoding="utf-8")
    return rec


def _prep_commit_original(srv, pid: str, data: dict, cfg_path: Path, orig_path: Path, new_im: Image.Image) -> tuple[int, int]:
    """原子覆盖 L00 原画并更新画布尺寸、清缓存与通知前端刷新。"""
    tmp_p = orig_path.with_suffix(".prep_tmp.png")
    new_im.convert("RGB").save(tmp_p, format="PNG")
    os.replace(str(tmp_p), str(orig_path))
    nw, nh = new_im.size
    data["canvas_width"] = nw
    data["canvas_height"] = nh
    data["updated_at"] = int(time.time())
    if "tree" in data:
        data["tree"] = srv.strip_runtime_fields(srv.ensure_tree(data))
    cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    # 清理 WebP 预览缓存，保证前端立即可见新分辨率原画
    try:
        for cf in srv.CACHE_DIR.glob("*.webp"):
            if cf.is_file():
                try:
                    cf.unlink()
                except OSError:
                    pass
    except Exception:
        pass
    try:
        publish_event("project_updated", {"project_id": pid, "reason": "prep_original", "width": nw, "height": nh})
    except Exception:
        pass
    return nw, nh


def _compute_outpaint_geometry(ow: int, oh: int, ratio: str, pad_top: int, pad_bottom: int, pad_left: int, pad_right: int, max_side: int = 5440) -> tuple[int, int, int, int, int, int]:
    """根据目标比例或四边留白像素，返回 (new_w, new_h, paste_x, paste_y, scaled_ow, scaled_oh)。"""
    r = (ratio or "16:9").strip().lower()
    if r == "custom":
        pt = max(0, min(ow * 2, int(pad_top)))
        pb = max(0, min(ow * 2, int(pad_bottom)))
        pl = max(0, min(oh * 2, int(pad_left)))
        pr = max(0, min(oh * 2, int(pad_right)))
        nw, nh = ow + pl + pr, oh + pt + pb
        px, py = pl, pt
    else:
        ratio_map = {"16:9": 16 / 9, "9:16": 9 / 16, "4:3": 4 / 3, "3:4": 3 / 4, "1:1": 1.0, "21:9": 21 / 9}
        target_ar = ratio_map.get(r, 16 / 9)
        cur_ar = ow / max(1, oh)
        if abs(cur_ar - target_ar) < 0.02:
            # 比例已非常接近：默认四周等比向外扩展 15%（拉远景深视野）
            pad_x = int(round(ow * 0.15))
            pad_y = int(round(oh * 0.15))
            nw, nh = ow + pad_x * 2, oh + pad_y * 2
            px, py = pad_x, pad_y
        elif cur_ar < target_ar:
            # 原图偏窄：左右扩图
            nw = int(round(oh * target_ar))
            nh = oh
            px = (nw - ow) // 2
            py = 0
        else:
            # 原图偏宽：上下扩图
            nw = ow
            nh = int(round(ow / target_ar))
            px = 0
            py = (nh - oh) // 2

    # 安全上限保护，防爆内存
    s_ow, s_oh = ow, oh
    if max(nw, nh) > max_side:
        sc = max_side / max(nw, nh)
        nw = max(64, int(round(nw * sc)))
        nh = max(64, int(round(nh * sc)))
        s_ow = max(32, int(round(ow * sc)))
        s_oh = max(32, int(round(oh * sc)))
        px = max(0, min(nw - s_ow, int(round(px * sc))))
        py = max(0, min(nh - s_oh, int(round(py * sc))))
    return nw, nh, px, py, s_ow, s_oh


def _local_outpaint_fill(orig_rgb: Image.Image, nw: int, nh: int, px: int, py: int, s_ow: int, s_oh: int) -> Image.Image:
    """零 API 离线本地智能扩边：镜像延展 + OpenCV Inpaint 柔和补底 + 原画中心 100% 锁死回贴。"""
    src = orig_rgb if orig_rgb.size == (s_ow, s_oh) else orig_rgb.resize((s_ow, s_oh), Image.LANCZOS)
    src_bgr = cv2.cvtColor(np.array(src, dtype=np.uint8), cv2.COLOR_RGB2BGR)

    # 先用 REFLECT_101 镜像铺底，再对扩展区域叠加温和柔化与无缝过渡
    pad_l = px
    pad_r = max(0, nw - px - s_ow)
    pad_t = py
    pad_b = max(0, nh - py - s_oh)
    reflected = cv2.copyMakeBorder(src_bgr, pad_t, pad_b, pad_l, pad_r, cv2.BORDER_REFLECT_101)
    if reflected.shape[1] != nw or reflected.shape[0] != nh:
        reflected = cv2.resize(reflected, (nw, nh), interpolation=cv2.INTER_CUBIC)

    # 扩展区轻微柔焦 + 边缘过渡 mask（中心原画 100% 一像素不动！）
    soft = cv2.GaussianBlur(reflected, (0, 0), sigmaX=max(3.0, min(14.0, max(nw, nh) * 0.004)))
    mask_center = np.zeros((nh, nw), dtype=np.float32)
    mask_center[py:py + s_oh, px:px + s_ow] = 1.0
    feather_r = max(5, min(32, int(min(s_ow, s_oh) * 0.025)))
    if feather_r % 2 == 0:
        feather_r += 1
    alpha = cv2.GaussianBlur(mask_center, (feather_r, feather_r), 0)
    # 保证核心内部（缩进 12px）严格等于 1.0，零柔化损失
    inner_m = max(0, feather_r // 2)
    if s_oh > inner_m * 2 and s_ow > inner_m * 2:
        alpha[py + inner_m:py + s_oh - inner_m, px + inner_m:px + s_ow - inner_m] = 1.0

    # 中心贴回精准原像素
    canvas = soft.astype(np.float32)
    full_orig = reflected.astype(np.float32)
    full_orig[py:py + s_oh, px:px + s_ow] = src_bgr.astype(np.float32)
    a3 = alpha[:, :, None]
    out_bgr = np.clip(full_orig * a3 + canvas * (1.0 - a3), 0, 255).astype(np.uint8)
    return Image.fromarray(cv2.cvtColor(out_bgr, cv2.COLOR_BGR2RGB), mode="RGB")


@v1_bp.route("/projects/<project_id>/prep/status", methods=["GET"])
def v1_prep_status(project_id: str):
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    ow, oh = int(data.get("canvas_width") or 1920), int(data.get("canvas_height") or 1080)
    if orig_path.is_file():
        try:
            with Image.open(orig_path) as im:
                ow, oh = im.size
        except Exception:
            pass
    backups = _prep_read_backups(proj_dir)
    api_cfg = (load_user_settings().get("api") or {})
    flat = srv.flatten_layers(srv.ensure_tree(data))
    split_count = sum(1 for l in flat if not l.get("is_original") and not l.get("default_hidden") and (proj_dir / str(l.get("file", ""))).is_file())
    return jsonify({
        "ok": True,
        "width": ow,
        "height": oh,
        "backups": backups,
        "backups_count": len(backups),
        "has_realesrgan": bool(_find_local_realesrgan_exe()),
        "has_api": bool((api_cfg.get("apiKey") or "").strip()),
        "split_count": split_count,
    })


@v1_bp.route("/projects/<project_id>/prep/upscale", methods=["POST"])
def v1_prep_upscale(project_id: str):
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "找不到 L00 原画文件"}), 404

    payload = request.get_json(force=True) or {}
    scale = max(1.25, min(4.0, float(payload.get("scale", 2.0))))
    max_side = max(1024, min(8192, int(payload.get("max_side", 5440))))
    engine_mode = str(payload.get("engine", "local")).strip().lower()
    sharpness = float(payload.get("sharpness", 0.75))

    try:
        with Image.open(orig_path) as im:
            orig_rgb = im.convert("RGB")
        ow, oh = orig_rgb.size
        tw = int(round(ow * scale))
        th = int(round(oh * scale))
        if max(tw, th) > max_side:
            sc = max_side / max(tw, th)
            tw = max(64, int(round(tw * sc)))
            th = max(64, int(round(th * sc)))

        _prep_save_backup(orig_path.parent, orig_path, f"超分前 {ow}×{oh}")

        if engine_mode == "ai":
            api_cfg = (load_user_settings().get("api") or {})
            ai_prompt = (
                "Ultra-crisp anime illustration high-resolution restoration and detail enhancement. "
                "Keep the exact same composition, character face, eyes, hands, pose, colors, and brushwork 100% faithful. "
                "Sharpen clean anime lineart, hair strands, fabric weave, and specular highlights without altering any structure."
            )
            gen = _call_ai_image_transform(orig_rgb, ai_prompt, api_cfg)
            out_im, used = _anime_local_upscale(gen, tw, th, sharpness=sharpness * 0.65)
            used = f"ai+{used}"
        else:
            out_im, used = _anime_local_upscale(orig_rgb, tw, th, sharpness=sharpness)

        nw, nh = _prep_commit_original(srv, project_id, data, cfg_path, orig_path, out_im)
        backups = _prep_read_backups(orig_path.parent)
        return jsonify({"ok": True, "width": nw, "height": nh, "engine_used": used, "backups_count": len(backups)})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@v1_bp.route("/projects/<project_id>/prep/outpaint", methods=["POST"])
def v1_prep_outpaint(project_id: str):
    import base64
    import io

    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "找不到 L00 原画文件"}), 404

    payload = request.get_json(force=True) or {}
    ratio = str(payload.get("ratio", "16:9"))
    mode = str(payload.get("mode", "ai")).strip().lower()
    user_prompt = str(payload.get("prompt", "")).strip()
    pad_top = int(payload.get("pad_top", 0) or 0)
    pad_bottom = int(payload.get("pad_bottom", 0) or 0)
    pad_left = int(payload.get("pad_left", 0) or 0)
    pad_right = int(payload.get("pad_right", 0) or 0)

    try:
        with Image.open(orig_path) as im:
            orig_rgb = im.convert("RGB")
        ow, oh = orig_rgb.size
        nw, nh, px, py, s_ow, s_oh = _compute_outpaint_geometry(ow, oh, ratio, pad_top, pad_bottom, pad_left, pad_right)

        # 导出待扩图白底模板（供无 API 用户直接发给即梦/绘梦/ChatGPT/Gemini 客户端扩图再传回）
        if mode == "template":
            tpl = Image.new("RGB", (nw, nh), (255, 255, 255))
            src_scaled = orig_rgb if orig_rgb.size == (s_ow, s_oh) else orig_rgb.resize((s_ow, s_oh), Image.LANCZOS)
            tpl.paste(src_scaled, (px, py))
            buf = io.BytesIO()
            tpl.save(buf, format="PNG")
            ext_prompt = (
                f"请将这张二次元插画外围的纯白空白区域自然无缝扩图补全至完整 {nw}×{nh} 画面。"
                f"严格保持中间原画的人物、五官、手势、构图、色彩与画风 100% 不变，仅延续原有光影、背景氛围与衣摆发丝自然填满四周空白。"
                + (f" 补充要求：{user_prompt}" if user_prompt else "")
            )
            return jsonify({
                "ok": True,
                "mode": "template",
                "width": nw,
                "height": nh,
                "prompt": ext_prompt,
                "template_b64": "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"),
            })

        _prep_save_backup(orig_path.parent, orig_path, f"扩图前 {ow}×{oh}")

        if mode == "local":
            out_im = _local_outpaint_fill(orig_rgb, nw, nh, px, py, s_ow, s_oh)
            used = "local-reflect-feather"
        else:
            api_cfg = (load_user_settings().get("api") or {})
            tpl = Image.new("RGB", (nw, nh), (255, 255, 255))
            src_scaled = orig_rgb if orig_rgb.size == (s_ow, s_oh) else orig_rgb.resize((s_ow, s_oh), Image.LANCZOS)
            tpl.paste(src_scaled, (px, py))
            ai_prompt = (
                "Seamless anime illustration outpainting task. Fill ONLY the solid pure-white outer border margins "
                "around the artwork by naturally extending the existing scene, lighting, sky/environment, flowing hair/cape, and brushwork. "
                "Keep the entire original inner illustration 100% unchanged in position, proportions, face, and colors. "
                "Output a full-bleed edge-to-edge illustration with ZERO white bars remaining."
                + (f"\nUser guidance: {user_prompt}" if user_prompt else "")
            )
            gen = _call_ai_image_transform(tpl, ai_prompt, api_cfg)
            gen_full = gen.resize((nw, nh), Image.LANCZOS)
            # 核心原像素锁死回贴（中心原画一像素不飘，仅在外缘做 18px 平滑羽化无缝衔接！）
            gen_bgr = cv2.cvtColor(np.array(gen_full, dtype=np.uint8), cv2.COLOR_RGB2BGR).astype(np.float32)
            src_bgr = cv2.cvtColor(np.array(src_scaled, dtype=np.uint8), cv2.COLOR_RGB2BGR).astype(np.float32)
            mask = np.zeros((nh, nw), dtype=np.float32)
            mask[py:py + s_oh, px:px + s_ow] = 1.0
            k = 21
            alpha = cv2.GaussianBlur(mask, (k, k), 0)
            pad_in = 12
            if s_oh > pad_in * 2 and s_ow > pad_in * 2:
                alpha[py + pad_in:py + s_oh - pad_in, px + pad_in:px + s_ow - pad_in] = 1.0
            full_src = gen_bgr.copy()
            full_src[py:py + s_oh, px:px + s_ow] = src_bgr
            a3 = alpha[:, :, None]
            merged = np.clip(full_src * a3 + gen_bgr * (1.0 - a3), 0, 255).astype(np.uint8)
            out_im = Image.fromarray(cv2.cvtColor(merged, cv2.COLOR_BGR2RGB), mode="RGB")
            used = "ai-outpaint-locked"

        fw, fh = _prep_commit_original(srv, project_id, data, cfg_path, orig_path, out_im)
        backups = _prep_read_backups(orig_path.parent)
        return jsonify({"ok": True, "width": fw, "height": fh, "engine_used": used, "backups_count": len(backups)})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@v1_bp.route("/projects/<project_id>/prep/edit", methods=["POST"])
def v1_prep_edit(project_id: str):
    import base64
    import io

    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "找不到 L00 原画文件"}), 404

    payload = request.get_json(force=True) or {}
    user_prompt = str(payload.get("prompt", "")).strip()
    mask_b64 = str(payload.get("mask_b64", "")).strip()
    if not user_prompt:
        return jsonify({"ok": False, "error": "请填写改图 / 修手要求"}), 400

    try:
        with Image.open(orig_path) as im:
            orig_rgb = im.convert("RGB")
        ow, oh = orig_rgb.size
        api_cfg = (load_user_settings().get("api") or {})

        mask_arr = None
        input_for_ai = orig_rgb
        if mask_b64:
            raw_b64 = mask_b64.split(",", 1)[-1]
            m_im = Image.open(io.BytesIO(base64.b64decode(raw_b64))).convert("L")
            if m_im.size != (ow, oh):
                m_im = m_im.resize((ow, oh), Image.BILINEAR)
            mask_arr = np.array(m_im, dtype=np.uint8)
            contours, _ = cv2.findContours((mask_arr > 127).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            vis_bgr = cv2.cvtColor(np.array(orig_rgb, dtype=np.uint8), cv2.COLOR_RGB2BGR)
            cv2.drawContours(vis_bgr, contours, -1, (40, 40, 255), max(2, int(round(max(ow, oh) * 0.003))))
            input_for_ai = Image.fromarray(cv2.cvtColor(vis_bgr, cv2.COLOR_BGR2RGB), mode="RGB")

        ai_prompt = (
            "Precision anime illustration surgical edit task.\n"
            f"- EDIT INSTRUCTION: {user_prompt}\n"
            + ("- Edit ONLY inside the red-outlined region (and remove the red outline cleanly); keep everything outside 100% identical.\n" if mask_arr is not None else "")
            + "- Preserve exact anime art style, lineart weight, lighting, color palette, and framing with zero drift."
        )

        _prep_save_backup(orig_path.parent, orig_path, f"改图前: {user_prompt[:18]}")
        gen = _call_ai_image_transform(input_for_ai, ai_prompt, api_cfg)
        gen_full = gen.resize((ow, oh), Image.LANCZOS)

        if mask_arr is not None and int((mask_arr > 127).sum()) > 16:
            a = cv2.GaussianBlur(mask_arr.astype(np.float32) / 255.0, (15, 15), 0)[:, :, None]
            o_np = np.array(orig_rgb, dtype=np.float32)
            g_np = np.array(gen_full, dtype=np.float32)
            merged = np.clip(g_np * a + o_np * (1.0 - a), 0, 255).astype(np.uint8)
            out_im = Image.fromarray(merged, mode="RGB")
        else:
            out_im = gen_full

        fw, fh = _prep_commit_original(srv, project_id, data, cfg_path, orig_path, out_im)
        backups = _prep_read_backups(orig_path.parent)
        return jsonify({"ok": True, "width": fw, "height": fh, "masked": mask_arr is not None, "backups_count": len(backups)})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@v1_bp.route("/projects/<project_id>/prep/replace", methods=["POST"])
def v1_prep_replace_original(project_id: str):
    """支持无 API 用户上传即梦/绘梦/PS/ComfyUI 外部超分/扩图/改好的终稿，一键无损替换 L00 原画（自动备份旧版）。"""
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "找不到 L00 原画文件"}), 404
    f = request.files.get("file")
    if not f:
        return jsonify({"ok": False, "error": "未收到上传图片"}), 400
    try:
        new_im = Image.open(f.stream).convert("RGB")
        _prep_save_backup(orig_path.parent, orig_path, f"外部替换前 ({f.filename or 'upload'})")
        nw, nh = _prep_commit_original(srv, project_id, data, cfg_path, orig_path, new_im)
        backups = _prep_read_backups(orig_path.parent)
        return jsonify({"ok": True, "width": nw, "height": nh, "backups_count": len(backups)})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@v1_bp.route("/projects/<project_id>/prep/undo", methods=["POST"])
def v1_prep_undo(project_id: str):
    """一键撤回至上一次前置处理前的 L00 原画快照（含画布尺寸还原）。"""
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "找不到 L00 原画文件"}), 404
    proj_dir = orig_path.parent
    arr = _prep_read_backups(proj_dir)
    if not arr:
        return jsonify({"ok": False, "error": "暂无可撤回的原画历史快照"}), 400

    last = arr.pop()
    bdir = _prep_backups_dir(proj_dir)
    snap_path = bdir / str(last.get("file", ""))
    if not snap_path.is_file():
        return jsonify({"ok": False, "error": "历史快照文件已丢失"}), 404

    try:
        with Image.open(snap_path) as im:
            restored = im.convert("RGB")
        nw, nh = _prep_commit_original(srv, project_id, data, cfg_path, orig_path, restored)
        try:
            snap_path.unlink(missing_ok=True)
        except OSError:
            pass
        (bdir / "index.json").write_text(json.dumps(arr, ensure_ascii=False, indent=2), encoding="utf-8")
        return jsonify({"ok": True, "width": nw, "height": nh, "restored_note": last.get("note", ""), "backups_count": len(arr)})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


# ============================================================================
# 「前置」无限节点画布持久化 + 本地 ComfyUI 桥接 + 分支节点超分/扩图/重绘/设为 L00
# ============================================================================
def _prep_board_dir(proj_dir: Path) -> Path:
    d = proj_dir / "_prep_board"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _prep_load_board(proj_dir: Path, orig_path: Path) -> dict:
    bdir = _prep_board_dir(proj_dir)
    bf = bdir / "board.json"
    ow, oh = 1920, 1080
    if orig_path.is_file():
        try:
            with Image.open(orig_path) as im:
                ow, oh = im.size
        except Exception:
            pass

    if bf.is_file():
        try:
            board = json.loads(bf.read_text(encoding="utf-8"))
            nodes = board.get("nodes") or []
            # 过滤掉磁盘文件已丢失的非根节点，并同步 root 尺寸
            valid_nodes = []
            has_root = False
            for n in nodes:
                if n.get("id") == "root":
                    has_root = True
                    n["width"] = ow
                    n["height"] = oh
                    valid_nodes.append(n)
                elif (bdir / str(n.get("file", ""))).is_file():
                    valid_nodes.append(n)
            if has_root:
                board["nodes"] = valid_nodes
                return board
        except Exception:
            pass

    board = {
        "nodes": [{
            "id": "root",
            "parent_id": None,
            "kind": "original",
            "title": orig_path.name if orig_path.is_file() else "L00 原画",
            "file": "",
            "width": ow,
            "height": oh,
            "x": 90,
            "y": 140,
            "engine": "original",
            "prompt": "",
            "ts": int(time.time() * 1000),
        }]
    }
    bf.write_text(json.dumps(board, ensure_ascii=False, indent=2), encoding="utf-8")
    return board


def _prep_save_board(proj_dir: Path, board: dict):
    bdir = _prep_board_dir(proj_dir)
    (bdir / "board.json").write_text(json.dumps(board, ensure_ascii=False, indent=2), encoding="utf-8")


def _prep_resolve_node_path(proj_dir: Path, orig_path: Path, board: dict, node_id: str) -> tuple[dict, Path]:
    for n in board.get("nodes") or []:
        if n.get("id") == node_id:
            if node_id == "root" or not n.get("file"):
                return n, orig_path
            p = _prep_board_dir(proj_dir) / str(n["file"])
            return n, p
    raise FileNotFoundError(f"前置节点不存在：{node_id}")


def _resolve_prep_api_cfg(engine_choice: str) -> dict:
    """根据前置画布选择的引擎（banana3 / gpt / current）匹配最合适的已配置 API 方案。"""
    settings_data = load_user_settings() or {}
    base_api = dict(settings_data.get("api") or {})
    choice = (engine_choice or "current").strip().lower()
    profiles = settings_data.get("apiProfiles") or []

    def _pick_profile(match_fn):
        for p in profiles:
            if not (p.get("apiKey") or "").strip():
                continue
            if match_fn(p):
                return dict(p)
        return None

    if choice == "banana3":
        hit = _pick_profile(lambda p: (p.get("provider") == "gemini") or ("gemini" in str(p.get("model", "")).lower()) or ("banana" in str(p.get("model", "")).lower()))
        if hit:
            return hit
        if base_api.get("apiKey"):
            if not base_api.get("model"):
                base_api["model"] = "gemini-2.5-flash-image-preview"
            return base_api
    elif choice == "gpt":
        hit = _pick_profile(lambda p: ("gpt" in str(p.get("model", "")).lower()) or (p.get("provider") == "openai"))
        if hit:
            return hit
        if base_api.get("apiKey"):
            cfg = dict(base_api)
            cfg["provider"] = "openai"
            if "gemini" in str(cfg.get("model", "")).lower() or not cfg.get("model"):
                cfg["model"] = "gpt-image-1"
            return cfg
    return base_api


def _call_comfyui_bridge(pil_img: Image.Image, mask_pil: Image.Image | None, op_kind: str, prompt: str, comfy_url: str, custom_workflow: dict | None = None) -> Image.Image:
    """本地 ComfyUI (默认 http://127.0.0.1:8188) 标准 HTTP API 桥接：上传图片 -> 提交工作流 -> 轮询取回成图。"""
    import io
    import urllib.parse
    import urllib.request

    base = (comfy_url or "http://127.0.0.1:8188").strip().rstrip("/")
    # 1. 检测本地 ComfyUI 服务存活
    try:
        with urllib.request.urlopen(f"{base}/system_stats", timeout=4) as r:
            if r.status != 200:
                raise RuntimeError(f"HTTP {r.status}")
    except Exception as exc:
        raise RuntimeError(f"未检测到本地 ComfyUI 服务（{base}）。请先启动 ComfyUI，或改用 Banana3 / GPT / 本地引擎。（{exc}）")

    def _upload_png(img_obj: Image.Image, filename: str) -> str:
        buf = io.BytesIO()
        img_obj.save(buf, format="PNG")
        raw_bytes = buf.getvalue()
        boundary = f"----LCComfy{int(time.time() * 1000)}"
        body = (
            f"--{boundary}\r\n"
            f"Content-Disposition: form-data; name=\"image\"; filename=\"{filename}\"\r\n"
            f"Content-Type: image/png\r\n\r\n"
        ).encode("utf-8") + raw_bytes + (
            f"\r\n--{boundary}\r\n"
            f"Content-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n"
            f"--{boundary}--\r\n"
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{base}/upload/image",
            data=body,
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            method="POST",
        )
        res = _urlopen_json(req, timeout=30)
        return str(res.get("name") or filename)

    ts = int(time.time() * 1000)
    up_name = _upload_png(pil_img.convert("RGBA"), f"lc_prep_in_{ts}.png")
    mask_name = _upload_png(mask_pil.convert("RGBA"), f"lc_prep_mask_{ts}.png") if mask_pil is not None else ""

    if custom_workflow and isinstance(custom_workflow, dict):
        wf = json.loads(json.dumps(custom_workflow))
        # 自动把用户工作流 JSON 中的占位符替换为实际上传文件名与提示词
        wf_str = json.dumps(wf, ensure_ascii=False)
        wf_str = wf_str.replace("{{INPUT_IMAGE}}", up_name).replace("{{MASK_IMAGE}}", mask_name).replace("{{PROMPT}}", prompt.replace('"', '\\"'))
        wf = json.loads(wf_str)
    else:
        # 自动探测 ComfyUI 已安装超分模型（超分模式可直接零配置执行！）
        if op_kind == "upscale":
            info = _urlopen_json(urllib.request.Request(f"{base}/object_info/UpscaleModelLoader", method="GET"), timeout=8)
            models = ((((info.get("UpscaleModelLoader") or {}).get("input") or {}).get("required") or {}).get("model_name") or [[]])[0]
            if not models:
                raise RuntimeError("本地 ComfyUI 未找到任何超分模型（models/upscale_models 为空），请放入 RealESRGAN 模型或改用「本地精锐超分」")
            chosen = next((m for m in models if "anime" in m.lower() or "4x" in m.lower()), models[0])
            wf = {
                "1": {"class_type": "LoadImage", "inputs": {"image": up_name}},
                "2": {"class_type": "UpscaleModelLoader", "inputs": {"model_name": chosen}},
                "3": {"class_type": "ImageUpscaleWithModel", "inputs": {"upscale_model": ["2", 0], "image": ["1", 0]}},
                "4": {"class_type": "SaveImage", "inputs": {"filename_prefix": f"lc_prep_{ts}", "images": ["3", 0]}},
            }
        else:
            raise RuntimeError("本地 ComfyUI 扩图/重绘需要在「前置 → ComfyUI 设置」中粘贴您的 ComfyUI API 工作流 JSON（含 {{INPUT_IMAGE}} 与 {{PROMPT}} 占位符），或直接选用 Banana3 / GPT 生图 API！")

    req = urllib.request.Request(
        f"{base}/prompt",
        data=json.dumps({"prompt": wf}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    queued = _urlopen_json(req, timeout=20)
    prompt_id = queued.get("prompt_id")
    if not prompt_id:
        raise RuntimeError(f"ComfyUI 提交任务失败：{queued}")

    # 轮询等待完成（最长 180 秒）
    deadline = time.time() + 180
    while time.time() < deadline:
        time.sleep(1.0)
        hist = _urlopen_json(urllib.request.Request(f"{base}/history/{prompt_id}", method="GET"), timeout=10)
        entry = hist.get(prompt_id)
        if not entry:
            continue
        outputs = entry.get("outputs") or {}
        for _, node_out in outputs.items():
            imgs = node_out.get("images") or []
            if imgs:
                im_meta = imgs[0]
                qs = urllib.parse.urlencode({
                    "filename": im_meta.get("filename", ""),
                    "subfolder": im_meta.get("subfolder", ""),
                    "type": im_meta.get("type", "output"),
                })
                with urllib.request.urlopen(f"{base}/view?{qs}", timeout=30) as ir:
                    return Image.open(io.BytesIO(ir.read())).convert("RGB")
        status = entry.get("status") or {}
        if status.get("status_str") == "error":
            raise RuntimeError(f"ComfyUI 执行出错：{status}")
    raise RuntimeError("本地 ComfyUI 处理超时（180s）")


@v1_bp.route("/projects/<project_id>/prep/board", methods=["GET"])
def v1_prep_board_get(project_id: str):
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    board = _prep_load_board(proj_dir, orig_path)
    backups = _prep_read_backups(proj_dir)
    api_cfg = (load_user_settings().get("api") or {})
    return jsonify({
        "ok": True,
        "board": board,
        "backups_count": len(backups),
        "has_api": bool((api_cfg.get("apiKey") or "").strip()),
        "has_realesrgan": bool(_find_local_realesrgan_exe()),
    })


@v1_bp.route("/projects/<project_id>/prep/board/layout", methods=["POST"])
def v1_prep_board_layout(project_id: str):
    """保存节点在无限画布上的拖拽坐标 (x, y) 或删除指定分支节点。"""
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    board = _prep_load_board(proj_dir, orig_path)
    payload = request.get_json(force=True) or {}

    del_id = payload.get("delete_id")
    if del_id and del_id != "root":
        bdir = _prep_board_dir(proj_dir)
        kept = []
        for n in board.get("nodes") or []:
            if n.get("id") == del_id:
                if n.get("file"):
                    try:
                        (bdir / str(n["file"])).unlink(missing_ok=True)
                    except OSError:
                        pass
                continue
            kept.append(n)
        board["nodes"] = kept
        _prep_save_board(proj_dir, board)
        return jsonify({"ok": True, "board": board})

    pos_map = payload.get("positions") or {}
    for n in board.get("nodes") or []:
        nid = n.get("id")
        if nid in pos_map:
            n["x"] = round(float(pos_map[nid].get("x", n.get("x", 0))), 1)
            n["y"] = round(float(pos_map[nid].get("y", n.get("y", 0))), 1)
    _prep_save_board(proj_dir, board)
    return jsonify({"ok": True})


@v1_bp.route("/projects/<project_id>/prep/node/<node_id>/image", methods=["GET"])
def v1_prep_node_image(project_id: str, node_id: str):
    from flask import send_file
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    board = _prep_load_board(proj_dir, orig_path)
    try:
        _, target_p = _prep_resolve_node_path(proj_dir, orig_path, board, node_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "节点图片不存在"}), 404
    if not target_p.is_file():
        return jsonify({"ok": False, "error": "节点图片文件丢失"}), 404
    q = (request.args.get("q") or "").strip().lower()
    if q and q != "full":
        max_w = {"thumb": 480, "preview": 1280, "1080": 1440, "2048": 2048}.get(q, 1280)
        cached = srv.get_cached_image_path(target_p, max_w)
        resp = send_file(cached, mimetype="image/webp")
    else:
        resp = send_file(target_p, mimetype="image/png")
    resp.headers["Cache-Control"] = "no-store"
    return resp


@v1_bp.route("/projects/<project_id>/prep/node/upload", methods=["POST"])
def v1_prep_node_upload(project_id: str):
    """在无限节点画布中上传外部处理好的成图作为新分支节点（支持拖拽或点击上传）。"""
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    board = _prep_load_board(proj_dir, orig_path)

    f = request.files.get("file")
    if not f:
        return jsonify({"ok": False, "error": "未收到上传图片"}), 400
    parent_id = (request.form.get("parent_id") or "root").strip() or "root"
    title = (request.form.get("title") or f.filename or "外部导入图").strip()[:40]

    try:
        im = Image.open(f.stream).convert("RGB")
        ts = int(time.time() * 1000)
        nid = f"node_{ts}"
        fname = f"{nid}.png"
        bdir = _prep_board_dir(proj_dir)
        im.save(bdir / fname, format="PNG")

        parent = next((n for n in board["nodes"] if n.get("id") == parent_id), board["nodes"][0])
        siblings = [n for n in board["nodes"] if n.get("parent_id") == parent.get("id")]
        req_x = request.form.get("x")
        req_y = request.form.get("y")
        nx = round(float(req_x), 1) if req_x not in (None, "") else round(float(parent.get("x", 90)) + 410, 1)
        ny = round(float(req_y), 1) if req_y not in (None, "") else round(float(parent.get("y", 140)) + (len(siblings) - 0.3) * 280, 1)
        node = {
            "id": nid,
            "parent_id": None if request.form.get("standalone") == "1" else parent.get("id"),
            "kind": "upload",
            "title": title,
            "file": fname,
            "width": im.width,
            "height": im.height,
            "x": nx,
            "y": ny,
            "engine": "external",
            "prompt": "",
            "ts": ts,
        }
        board["nodes"].append(node)
        _prep_save_board(proj_dir, board)
        return jsonify({"ok": True, "node": node, "board": board})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@v1_bp.route("/projects/<project_id>/prep/node/run", methods=["POST"])
def v1_prep_node_run(project_id: str):
    """
    统一节点生成引擎：从任意父节点分支生成新结果节点（绝不破坏父节点与 L00 原画！）。
    支持操作：
      - op = 'outpaint'（可视化拖拽框精确扩图，支持 pad_left/right/top/bottom 像素级相对位置）
      - op = 'edit'（画笔涂抹棋盘格蒙版局部重绘，蒙版外 100% 锁死原像素）
      - op = 'upscale'（2× / 4× 超分）
    支持引擎：
      - engine = 'banana3' | 'gpt' | 'comfyui' | 'local'
    """
    import base64
    import io

    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    board = _prep_load_board(proj_dir, orig_path)

    payload = request.get_json(force=True) or {}
    parent_id = str(payload.get("parent_id") or "root")
    op = str(payload.get("op") or "outpaint").strip().lower()
    engine_choice = str(payload.get("engine") or "banana3").strip().lower()
    user_prompt = str(payload.get("prompt") or "").strip()
    comfy_url = str(payload.get("comfy_url") or "http://127.0.0.1:8188").strip()
    comfy_workflow = payload.get("comfy_workflow")

    try:
        parent_node, src_path = _prep_resolve_node_path(proj_dir, orig_path, board, parent_id)
        if not src_path.is_file():
            return jsonify({"ok": False, "error": "父节点原图文件不存在"}), 404
        with Image.open(src_path) as im:
            src_rgb = im.convert("RGB")
        ow, oh = src_rgb.size

        title = "生成节点"
        out_im = None
        used_engine = engine_choice

        if op == "upscale":
            scale = max(1.25, min(4.0, float(payload.get("scale", 2.0))))
            max_side = max(1024, min(8192, int(payload.get("max_side", 5440))))
            sharpness = float(payload.get("sharpness", 0.75))
            tw = int(round(ow * scale))
            th = int(round(oh * scale))
            if max(tw, th) > max_side:
                sc = max_side / max(tw, th)
                tw = max(64, int(round(tw * sc)))
                th = max(64, int(round(th * sc)))
            title = f"超分 {tw}×{th}"
            if engine_choice == "comfyui":
                gen = _call_comfyui_bridge(src_rgb, None, "upscale", user_prompt, comfy_url, comfy_workflow)
                out_im = gen.resize((tw, th), Image.LANCZOS) if gen.size != (tw, th) else gen
                used_engine = "comfyui-upscale"
            elif engine_choice in ("current", "banana3", "gpt"):
                api_cfg = _resolve_prep_api_cfg(engine_choice)
                ai_prompt = (
                    "Ultra-crisp anime illustration high-resolution restoration and detail enhancement. "
                    "Keep exact composition, character face, eyes, hands, pose, colors, and brushwork 100% faithful. "
                    + (f"Extra focus: {user_prompt}" if user_prompt else "")
                )
                gen = _call_ai_image_transform(src_rgb, ai_prompt, api_cfg)
                out_im, _ = _anime_local_upscale(gen, tw, th, sharpness=sharpness * 0.6)
                used_engine = f"{engine_choice}-upscale"
            else:
                out_im, used_engine = _anime_local_upscale(src_rgb, tw, th, sharpness=sharpness)

        elif op == "outpaint":
            ratio = str(payload.get("ratio") or "custom")
            # 支持画布直接拖出来的四边相对扩边比例 (pad_left_ratio 等) 或像素值
            if "pad_left_ratio" in payload:
                pl = int(round(max(0.0, min(2.0, float(payload.get("pad_left_ratio", 0)))) * ow))
                pr = int(round(max(0.0, min(2.0, float(payload.get("pad_right_ratio", 0)))) * ow))
                pt = int(round(max(0.0, min(2.0, float(payload.get("pad_top_ratio", 0)))) * oh))
                pb = int(round(max(0.0, min(2.0, float(payload.get("pad_bottom_ratio", 0)))) * oh))
                ratio = "custom"
            else:
                pl = int(payload.get("pad_left", 0) or 0)
                pr = int(payload.get("pad_right", 0) or 0)
                pt = int(payload.get("pad_top", 0) or 0)
                pb = int(payload.get("pad_bottom", 0) or 0)

            nw, nh, px, py, s_ow, s_oh = _compute_outpaint_geometry(ow, oh, ratio, pt, pb, pl, pr)
            label_ratio = payload.get("ratio_label") or ratio
            title = f"扩图 {label_ratio} ({nw}×{nh})"

            if engine_choice == "local":
                out_im = _local_outpaint_fill(src_rgb, nw, nh, px, py, s_ow, s_oh)
                used_engine = "local-outpaint"
            else:
                tpl = Image.new("RGB", (nw, nh), (255, 255, 255))
                src_scaled = src_rgb if src_rgb.size == (s_ow, s_oh) else src_rgb.resize((s_ow, s_oh), Image.LANCZOS)
                tpl.paste(src_scaled, (px, py))
                mask_im = Image.new("L", (nw, nh), 255)
                mask_im.paste(Image.new("L", (s_ow, s_oh), 0), (px, py))
                ai_prompt = (
                    "Seamless anime illustration outpainting task. Fill ONLY the solid pure-white outer margins "
                    "around the illustration by naturally extending the scene, lighting, environment, flowing hair/cape, and brushwork. "
                    "Keep the entire inner original illustration 100% unchanged in position, face, hands, and colors. "
                    "Output a complete edge-to-edge image with ZERO white bars remaining."
                    + (f"\nUser guidance: {user_prompt}" if user_prompt else "")
                )
                if engine_choice == "comfyui":
                    gen = _call_comfyui_bridge(tpl, mask_im, "outpaint", ai_prompt, comfy_url, comfy_workflow)
                else:
                    api_cfg = _resolve_prep_api_cfg(engine_choice)
                    gen = _call_ai_image_transform(tpl, ai_prompt, api_cfg)

                gen_full = gen.resize((nw, nh), Image.LANCZOS)
                # 100% 中心原像素锁死回贴 + 外缘 18px 平滑羽化
                gen_bgr = cv2.cvtColor(np.array(gen_full, dtype=np.uint8), cv2.COLOR_RGB2BGR).astype(np.float32)
                src_bgr = cv2.cvtColor(np.array(src_scaled, dtype=np.uint8), cv2.COLOR_RGB2BGR).astype(np.float32)
                m_arr = np.zeros((nh, nw), dtype=np.float32)
                m_arr[py:py + s_oh, px:px + s_ow] = 1.0
                alpha = cv2.GaussianBlur(m_arr, (21, 21), 0)
                pad_in = 12
                if s_oh > pad_in * 2 and s_ow > pad_in * 2:
                    alpha[py + pad_in:py + s_oh - pad_in, px + pad_in:px + s_ow - pad_in] = 1.0
                full_src = gen_bgr.copy()
                full_src[py:py + s_oh, px:px + s_ow] = src_bgr
                a3 = alpha[:, :, None]
                merged = np.clip(full_src * a3 + gen_bgr * (1.0 - a3), 0, 255).astype(np.uint8)
                out_im = Image.fromarray(cv2.cvtColor(merged, cv2.COLOR_BGR2RGB), mode="RGB")

        elif op == "edit":
            mask_b64 = str(payload.get("mask_b64") or "").strip()
            if not user_prompt:
                return jsonify({"ok": False, "error": "请描述你想修改或重绘的内容"}), 400
            title = f"重绘 · {user_prompt[:14]}"
            mask_arr = None
            mask_pil = None
            input_for_ai = src_rgb
            if mask_b64:
                raw_b64 = mask_b64.split(",", 1)[-1]
                mask_pil = Image.open(io.BytesIO(base64.b64decode(raw_b64))).convert("L")
                if mask_pil.size != (ow, oh):
                    mask_pil = mask_pil.resize((ow, oh), Image.BILINEAR)
                mask_arr = np.array(mask_pil, dtype=np.uint8)
                contours, _ = cv2.findContours((mask_arr > 127).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                vis_bgr = cv2.cvtColor(np.array(src_rgb, dtype=np.uint8), cv2.COLOR_RGB2BGR)
                cv2.drawContours(vis_bgr, contours, -1, (40, 40, 255), max(2, int(round(max(ow, oh) * 0.003))))
                input_for_ai = Image.fromarray(cv2.cvtColor(vis_bgr, cv2.COLOR_BGR2RGB), mode="RGB")

            ai_prompt = (
                "Precision anime illustration surgical inpainting / edit task.\n"
                f"- INSTRUCTION: {user_prompt}\n"
                + ("- Edit ONLY inside the red-outlined masked area (remove the red outline cleanly); keep everything outside 100% identical.\n" if mask_arr is not None else "")
                + "- Preserve exact anime art style, lineart weight, lighting, color palette, and framing."
            )
            if engine_choice == "comfyui":
                gen = _call_comfyui_bridge(src_rgb, mask_pil, "edit", ai_prompt, comfy_url, comfy_workflow)
            elif engine_choice == "local":
                if mask_arr is not None and int((mask_arr > 127).sum()) > 16:
                    bgr = cv2.cvtColor(np.array(src_rgb, dtype=np.uint8), cv2.COLOR_RGB2BGR)
                    inpainted = cv2.inpaint(bgr, (mask_arr > 127).astype(np.uint8) * 255, 7, cv2.INPAINT_TELEA)
                    gen = Image.fromarray(cv2.cvtColor(inpainted, cv2.COLOR_BGR2RGB), mode="RGB")
                    used_engine = "local-inpaint-remove"
                else:
                    raise RuntimeError("本地离线改图请先用画笔涂抹需要消除/修补的区域，或选择 Banana3 / GPT / ComfyUI 引擎进行 AI 语义重绘")
            else:
                api_cfg = _resolve_prep_api_cfg(engine_choice)
                gen = _call_ai_image_transform(input_for_ai, ai_prompt, api_cfg)

            gen_full = gen.resize((ow, oh), Image.LANCZOS)
            if mask_arr is not None and int((mask_arr > 127).sum()) > 16:
                a = cv2.GaussianBlur(mask_arr.astype(np.float32) / 255.0, (15, 15), 0)[:, :, None]
                o_np = np.array(src_rgb, dtype=np.float32)
                g_np = np.array(gen_full, dtype=np.float32)
                out_im = Image.fromarray(np.clip(g_np * a + o_np * (1.0 - a), 0, 255).astype(np.uint8), mode="RGB")
            else:
                out_im = gen_full
        elif op == "text2img":
            if not user_prompt:
                return jsonify({"ok": False, "error": "请输入生图提示词"}), 400
            title = f"AI生图 · {user_prompt[:14]}"
            # 以纯白 16:9 画布作为引导底图复用已配置的 Banana3 / GPT 图像 API
            ratio_k = str(payload.get("ratio") or "16:9")
            r_map = {"16:9": (1344, 768), "9:16": (768, 1344), "1:1": (1024, 1024), "4:3": (1152, 896), "3:4": (896, 1152)}
            tw, th = r_map.get(ratio_k, (1344, 768))
            blank = Image.new("RGB", (tw, th), (255, 255, 255))
            api_cfg = _resolve_prep_api_cfg(engine_choice)
            gen = _call_ai_image_transform(blank, f"Generate a high-quality anime illustration from scratch (ignore the blank white canvas): {user_prompt}", api_cfg)
            out_im = gen.convert("RGB")
        else:
            return jsonify({"ok": False, "error": f"不支持的前置操作：{op}"}), 400

        ts = int(time.time() * 1000)
        nid = f"node_{ts}"
        fname = f"{nid}.png"
        bdir = _prep_board_dir(proj_dir)
        out_im.convert("RGB").save(bdir / fname, format="PNG")

        siblings = [n for n in board["nodes"] if n.get("parent_id") == parent_node.get("id")]
        req_x = payload.get("x")
        req_y = payload.get("y")
        nx = round(float(req_x), 1) if req_x is not None else round(float(parent_node.get("x", 90)) + 410, 1)
        ny = round(float(req_y), 1) if req_y is not None else round(float(parent_node.get("y", 140)) + (len(siblings) - 0.35) * 285, 1)
        new_node = {
            "id": nid,
            "parent_id": None if op == "text2img" else parent_node.get("id"),
            "kind": op,
            "title": title,
            "file": fname,
            "width": out_im.width,
            "height": out_im.height,
            "x": nx,
            "y": ny,
            "engine": used_engine,
            "prompt": user_prompt,
            "ts": ts,
        }
        board["nodes"].append(new_node)
        _prep_save_board(proj_dir, board)
        return jsonify({"ok": True, "node": new_node, "board": board})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@v1_bp.route("/projects/<project_id>/prep/node/<node_id>/promote", methods=["POST"])
def v1_prep_node_promote(project_id: str, node_id: str):
    """将选中的任意分支节点设为 L00 原画终稿（自动备份旧 L00，一键即可进入拆层！）。"""
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    board = _prep_load_board(proj_dir, orig_path)

    if node_id == "root":
        return jsonify({"ok": True, "width": int(data.get("canvas_width") or 1920), "height": int(data.get("canvas_height") or 1080), "already_root": True})
    try:
        node, src_p = _prep_resolve_node_path(proj_dir, orig_path, board, node_id)
        if not src_p.is_file():
            return jsonify({"ok": False, "error": "节点文件不存在"}), 404
        with Image.open(src_p) as im:
            new_im = im.convert("RGB")
        _prep_save_backup(proj_dir, orig_path, f"设为终稿前 ({node.get('title', node_id)})")
        nw, nh = _prep_commit_original(srv, project_id, data, cfg_path, orig_path, new_im)
        # 同步 root 尺寸记录
        for n in board["nodes"]:
            if n.get("id") == "root":
                n["width"] = nw
                n["height"] = nh
        _prep_save_board(proj_dir, board)
        backups = _prep_read_backups(proj_dir)
        return jsonify({"ok": True, "width": nw, "height": nh, "backups_count": len(backups), "board": board})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


# ==============================================================================
# 本地零成本引擎接入（See-Through Fast 自动拆层 + 本地 ComfyUI 桥接）
# ==============================================================================
def _detect_seethrough_local() -> dict[str, Any]:
    import urllib.request
    us = load_user_settings()
    custom_dir = ((us.get("localEngines") or {}).get("seethroughDir") or "").strip()
    candidates = []
    if custom_dir:
        candidates.append(Path(custom_dir))
    candidates.extend([
        Path(__file__).resolve().parent.parent / "see-through-fast",
        Path(r"E:\AI工作\ai拆图\see-through-fast"),
    ])

    found_dir = None
    py_exe = None
    has_models = False
    for cand in candidates:
        try:
            if (cand / "run_infer.py").is_file():
                found_dir = cand
                for py_cand in [cand / ".venv" / "Scripts" / "python.exe", cand / "venv" / "Scripts" / "python.exe"]:
                    if py_cand.is_file():
                        py_exe = py_cand
                        break
                has_models = (cand / "models" / "SeeThrough").is_dir() or (cand / "models").is_dir()
                break
        except OSError:
            continue

    webui_live = False
    try:
        with urllib.request.urlopen("http://127.0.0.1:8765/api/state", timeout=0.6) as r:
            webui_live = (r.status == 200)
    except Exception:
        webui_live = False

    return {
        "installed": bool(found_dir),
        "ready": bool(found_dir and py_exe and has_models),
        "dir": str(found_dir) if found_dir else "",
        "python": str(py_exe) if py_exe else "",
        "has_models": has_models,
        "webui_live": webui_live,
    }


def _detect_comfyui_local(comfy_url: str | None = None) -> dict[str, Any]:
    import urllib.request
    us = load_user_settings()
    saved_url = ((us.get("localEngines") or {}).get("comfyUrl") or "").strip()
    base = (comfy_url or saved_url or "http://127.0.0.1:8188").strip().rstrip("/")

    installed_dir = ""
    for cand in [
        Path(r"E:\Comfyui Anima\ComfyUI"),
        Path(r"E:\ComfyUI"),
        Path(r"D:\ComfyUI"),
        Path(__file__).resolve().parent.parent / "ComfyUI",
    ]:
        try:
            if (cand / "main.py").is_file():
                installed_dir = str(cand)
                break
        except OSError:
            continue

    running = False
    gpu_name = ""
    vram_total_gb = 0.0
    vram_free_gb = 0.0
    pytorch_ver = ""
    error_msg = ""
    try:
        req = urllib.request.Request(f"{base}/system_stats", method="GET")
        stats = _urlopen_json(req, timeout=1.2)
        running = True
        sys_info = stats.get("system") or {}
        pytorch_ver = str(sys_info.get("pytorch_version") or "")
        devs = stats.get("devices") or []
        if devs:
            d0 = devs[0]
            gpu_name = str(d0.get("name") or "")
            vram_total_gb = round(float(d0.get("vram_total") or 0) / (1024 ** 3), 1)
            vram_free_gb = round(float(d0.get("vram_free") or 0) / (1024 ** 3), 1)
    except Exception as exc:
        error_msg = str(exc)

    return {
        "url": base,
        "running": running,
        "installed": bool(installed_dir),
        "installed_dir": installed_dir,
        "gpu": gpu_name,
        "vram_total_gb": vram_total_gb,
        "vram_free_gb": vram_free_gb,
        "pytorch": pytorch_ver,
        "error": "" if running else error_msg,
    }


@v1_bp.route("/local-engines", methods=["GET"])
def v1_local_engines():
    comfy_url = (request.args.get("comfy_url") or "").strip() or None
    return jsonify({
        "ok": True,
        "seethrough": _detect_seethrough_local(),
        "comfyui": _detect_comfyui_local(comfy_url),
    })


@v1_bp.route("/local-engines/comfyui/ping", methods=["POST"])
def v1_local_comfyui_ping():
    payload = request.get_json(silent=True) or {}
    url = (payload.get("url") or "").strip() or None
    info = _detect_comfyui_local(url)
    return jsonify({"ok": True, "comfyui": info})


def _import_psd_layers_into_existing_project(srv, project_id: str, psd_path: Path, group_name: str = "See-Through 本地拆分层") -> int:
    """将 See-Through 生成的 PSD 全部透明图层导入当前工程（严禁覆盖 L00 原画，尺寸自动对齐原画）。"""
    from psd_tools import PSDImage
    from psd_tools.constants import BlendMode

    data, cfg_path = srv.load_project(project_id)
    orig_path = Path(data.get("original_image") or "")
    proj_dir = orig_path.parent if orig_path.is_file() else cfg_path.parent
    layers_dir = Path(data.get("layers_dir") or (proj_dir / "layers"))
    layers_dir.mkdir(parents=True, exist_ok=True)
    cw = int(data.get("canvas_width") or 1920)
    ch = int(data.get("canvas_height") or 1080)

    psd = PSDImage.open(psd_path)
    psd_w = max(1, int(psd.width or cw))
    psd_h = max(1, int(psd.height or ch))
    psd_to_bm = {
        BlendMode.NORMAL: "normal",
        BlendMode.SCREEN: "screen",
        BlendMode.LINEAR_DODGE: "lighter",
        BlendMode.MULTIPLY: "multiply",
        BlendMode.OVERLAY: "overlay",
    }

    ts_tag = time.strftime("%H%M%S")
    now_t = time.strftime("%H:%M:%S")
    seq = {"n": 0}

    def _walk(container) -> list[dict]:
        out = []
        for item in reversed(list(container)):
            lname = (getattr(item, "name", "") or "拆分层").strip()
            op_pct = int(round(max(0, min(255, int(getattr(item, "opacity", 255)))) * 100 / 255))
            bm = psd_to_bm.get(getattr(item, "blend_mode", BlendMode.NORMAL), "normal")
            vis = bool(getattr(item, "visible", True))
            if item.is_group():
                children = _walk(item)
                if children:
                    seq["n"] += 1
                    out.append({
                        "id": f"F_ST_{ts_tag}_{seq['n']:02d}",
                        "kind": "folder",
                        "name": lname,
                        "collapsed": False,
                        "opacity": op_pct,
                        "blend_mode": bm,
                        "children": children,
                    })
            else:
                seq["n"] += 1
                lid = f"L_ST_{ts_tag}_{seq['n']:02d}"
                safe_n = re.sub(r'[\\/:*?"<>|\s]+', "_", lname)[:32] or lid
                fname = f"{lid}_{safe_n}.png"
                full_psd = Image.new("RGBA", (psd_w, psd_h), (0, 0, 0, 0))
                try:
                    sub = item.composite()
                    if sub is None and hasattr(item, "topil"):
                        sub = item.topil()
                    if sub is not None:
                        sub_rgba = sub.convert("RGBA")
                        left = int(getattr(item, "left", 0))
                        top = int(getattr(item, "top", 0))
                        sw, sh = sub_rgba.size
                        sx0 = max(0, -left)
                        sy0 = max(0, -top)
                        dx0 = max(0, left)
                        dy0 = max(0, top)
                        vw = min(sw - sx0, psd_w - dx0)
                        vh = min(sh - sy0, psd_h - dy0)
                        if vw > 0 and vh > 0:
                            full_psd.alpha_composite(sub_rgba.crop((sx0, sy0, sx0 + vw, sy0 + vh)), (dx0, dy0))
                except Exception:
                    pass
                if (psd_w, psd_h) != (cw, ch):
                    full_im = full_psd.resize((cw, ch), Image.Resampling.LANCZOS)
                else:
                    full_im = full_psd
                full_im.save(layers_dir / fname)
                out.append({
                    "id": lid,
                    "kind": "layer",
                    "name": lname,
                    "filename": fname,
                    "type": "See-Through本地层",
                    "blend_mode": bm,
                    "opacity": op_pct,
                    "default_hidden": not vis,
                    "status": "pending_review",
                    "motion": "本地 See-Through Fast 自动真剥洋葱拆出，可直接在工作台修检或做弹簧动态",
                    "whitelist": f"See-Through 层「{lname}」",
                    "blacklist": "避免残边溢色",
                    "progress": {"state": "done", "percent": 100, "stage": "See-Through 本地拆出", "updated_at": now_t},
                    "review": {"note": "", "shift": None, "updated_at": ""},
                })
        return out

    imported_nodes = _walk(psd)
    if not imported_nodes:
        raise RuntimeError("See-Through 输出的 PSD 中未解析出任何图层")

    st_folder = {
        "id": f"F_ST_ROOT_{ts_tag}",
        "kind": "folder",
        "name": f"{group_name} ({len(imported_nodes)}项)",
        "collapsed": False,
        "opacity": 100,
        "blend_mode": "normal",
        "color_tag": "blue",
        "children": imported_nodes,
    }
    tree = list(data.get("tree") or [])
    # 插在 L00 之后，绝不破坏已有图层与 L00 原画！
    l00_idx = next((i for i, n in enumerate(tree) if n.get("is_original")), -1)
    if l00_idx >= 0:
        tree.insert(l00_idx + 1, st_folder)
    else:
        tree.insert(0, st_folder)

    data["tree"] = srv.strip_runtime_fields(tree)
    cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("tree_changed", {"project_id": project_id, "reason": "seethrough_imported", "count": seq["n"]})
    return seq["n"]


def _run_seethrough_worker(project_id: str, st_info: dict[str, Any], orig_path: Path, out_dir: Path, mode: str):
    import subprocess
    srv = _srv()

    def _log(msg: str, pct: int | None = None, stage: str | None = None):
        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            if not job:
                return
            job["logs"].append(f"[{time.strftime('%H:%M:%S')}] {msg}")
            if len(job["logs"]) > 120:
                job["logs"] = job["logs"][-120:]
            if pct is not None:
                job["current_layer_percent"] = max(0, min(100, int(pct)))
            if stage is not None:
                job["current_layer_stage"] = stage

    nf4 = mode != "bf16_1280"
    resolution = 1536 if mode == "nf4_1536" else 1280
    cmd = [
        st_info["python"],
        str(Path(st_info["dir"]) / "run_infer.py"),
        "--srcp", str(orig_path),
        "--output", str(out_dir),
        "--save_to_psd",
        "--json",
        "--resolution", str(resolution),
        "--export_size", "2048",
    ]
    if nf4:
        cmd.extend(["--nf4", "--low_vram"])

    proc = None
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        _log(f"启动本地 See-Through Fast（{mode}，resolution={resolution}）...", 8, "加载本地模型中...")
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.Popen(
            cmd,
            cwd=st_info["dir"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
        )
        pct = 12
        for raw_line in iter(proc.stdout.readline, ""):
            with _SPLIT_JOBS_LOCK:
                if _SPLIT_JOBS.get(project_id, {}).get("cancel_requested"):
                    proc.terminate()
                    _log("用户已中止 See-Through 本地拆层", pct, "已停止")
                    _SPLIT_JOBS[project_id]["running"] = False
                    _SPLIT_JOBS[project_id]["finished"] = True
                    return
            line = (raw_line or "").strip()
            if not line:
                continue
            low = line.lower()
            if "loading" in low or "checkpoint" in low:
                pct = max(pct, 24)
                _log(line[:180], pct, "正在加载 See-Through 权重...")
            elif "depth" in low or "segment" in low or "infer" in low:
                pct = max(pct, 52)
                _log(line[:180], pct, "正在进行透明层推理与底层补全...")
            elif "psd" in low or "saving" in low or "export" in low:
                pct = max(pct, 82)
                _log(line[:180], pct, "正在封装分层 PSD...")
            elif "%" in line or "step" in low or "error" in low or "traceback" in low:
                pct = min(88, pct + 3)
                _log(line[:180], pct)

        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(f"See-Through 推理退出码 {rc}（请打开日志查看显存或环境报错）")

        psd_path = None
        res_json = out_dir / "results.json"
        if res_json.is_file():
            try:
                rj = json.loads(res_json.read_text(encoding="utf-8"))
                imgs = rj.get("images") or []
                if imgs and imgs[0].get("psd"):
                    cand = Path(imgs[0]["psd"])
                    if cand.is_file():
                        psd_path = cand
            except Exception:
                pass
        if psd_path is None:
            psds = sorted(out_dir.rglob("*.psd"), key=lambda p: p.stat().st_mtime, reverse=True)
            if psds:
                psd_path = psds[0]
        if not psd_path or not psd_path.is_file():
            raise RuntimeError("See-Through 执行完成但未找到生成的 .psd 文件")

        _log(f"正在解析并无损导入 PSD：{psd_path.name}...", 92, "导入透明图层到工作台...")
        imported_cnt = _import_psd_layers_into_existing_project(srv, project_id, psd_path)
        _log(f"See-Through 本地拆层完成！已自动导入 {imported_cnt} 个图层/组。", 100, f"已完成（导入 {imported_cnt} 层）")
        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            if job:
                job["done_count"] = 1
                job["running"] = False
                job["finished"] = True
    except Exception as exc:
        _log(f"本地 See-Through 拆层失败：{exc}", 0, "执行失败")
        with _SPLIT_JOBS_LOCK:
            job = _SPLIT_JOBS.get(project_id)
            if job:
                job["error"] = str(exc)
                job["running"] = False
                job["finished"] = True
    finally:
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass


@v1_bp.route("/projects/<project_id>/run-seethrough", methods=["POST"])
def v1_run_seethrough(project_id: str):
    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404

    st_info = _detect_seethrough_local()
    if not st_info.get("ready"):
        return jsonify({
            "ok": False,
            "error": "未检测到就绪的本地 See-Through Fast（需要目录含 run_infer.py、.venv\\Scripts\\python.exe 与 models\\SeeThrough）",
            "seethrough": st_info,
        }), 400

    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "工程 L00 原图文件不存在"}), 400

    payload = request.get_json(silent=True) or {}
    mode = (payload.get("mode") or "nf4_1280").strip()
    out_dir = orig_path.parent / "_seethrough_out" / f"run_{int(time.time())}"

    with _SPLIT_JOBS_LOCK:
        cur = _SPLIT_JOBS.get(project_id)
        if cur and cur.get("running"):
            return jsonify({"ok": False, "error": "当前工程已有拆层任务运行中，请先等待完成或点击停止。"}), 409
        _SPLIT_JOBS[project_id] = {
            "project_id": project_id,
            "running": True,
            "finished": False,
            "cancel_requested": False,
            "done_count": 0,
            "total_count": 1,
            "current_layer_id": "SEETHROUGH",
            "current_layer_name": "See-Through 本地全自动拆层",
            "current_layer_percent": 5,
            "current_layer_stage": "正在启动本地 See-Through 推理进程...",
            "logs": [f"[{time.strftime('%H:%M:%S')}] 已提交本地 See-Through Fast 全自动拆层（免 API，模式={mode}）"],
            "error": None,
        }

    th = threading.Thread(target=_run_seethrough_worker, args=(project_id, st_info, orig_path, out_dir, mode), daemon=True)
    th.start()
    return jsonify({"ok": True, "mode": mode, "engine": "seethrough_local"})


@v1_bp.route("/projects/<project_id>/run-comfyui-split", methods=["POST"])
def v1_run_comfyui_split(project_id: str):
    """通过本地 ComfyUI 运行自定义拆层/抠图工作流，并将全部输出图作为透明层直接导入当前工程。"""
    import io
    import urllib.parse
    import urllib.request

    srv = _srv()
    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": "工程不存在"}), 404

    orig_path = Path(data.get("original_image") or "")
    if not orig_path.is_file():
        return jsonify({"ok": False, "error": "工程 L00 原图不存在"}), 400

    payload = request.get_json(force=True) or {}
    base = (payload.get("url") or "http://127.0.0.1:8188").strip().rstrip("/")
    wf_raw = payload.get("workflow")
    if isinstance(wf_raw, str):
        wf_raw = wf_raw.strip()
        if not wf_raw:
            return jsonify({"ok": False, "error": "请先粘贴 ComfyUI API Workflow JSON（在 ComfyUI 中点 Export (API) 导出）"}), 400
        try:
            wf_obj = json.loads(wf_raw)
        except Exception as exc:
            return jsonify({"ok": False, "error": f"Workflow JSON 格式无效：{exc}"}), 400
    elif isinstance(wf_raw, dict):
        wf_obj = wf_raw
    else:
        return jsonify({"ok": False, "error": "缺少 ComfyUI Workflow JSON"}), 400

    try:
        # 1. 检测服务存活并上传原画
        with urllib.request.urlopen(f"{base}/system_stats", timeout=4) as r:
            if r.status != 200:
                raise RuntimeError(f"HTTP {r.status}")
        with Image.open(orig_path) as im:
            pil_in = im.convert("RGBA")
        ts = int(time.time() * 1000)
        buf = io.BytesIO()
        pil_in.save(buf, format="PNG")
        raw_bytes = buf.getvalue()
        fname_up = f"lc_split_in_{ts}.png"
        boundary = f"----LCComfySplit{ts}"
        body = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="image"; filename="{fname_up}"\r\n'
            f"Content-Type: image/png\r\n\r\n"
        ).encode("utf-8") + raw_bytes + (
            f"\r\n--{boundary}\r\n"
            f'Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n'
            f"--{boundary}--\r\n"
        ).encode("utf-8")
        up_req = urllib.request.Request(
            f"{base}/upload/image",
            data=body,
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            method="POST",
        )
        up_res = _urlopen_json(up_req, timeout=30)
        uploaded_name = str(up_res.get("name") or fname_up)

        wf_str = json.dumps(wf_obj, ensure_ascii=False)
        wf_str = wf_str.replace("{{IMAGE_PATH}}", uploaded_name).replace("{{INPUT_IMAGE}}", uploaded_name)
        wf_final = json.loads(wf_str)

        q_req = urllib.request.Request(
            f"{base}/prompt",
            data=json.dumps({"prompt": wf_final}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        queued = _urlopen_json(q_req, timeout=20)
        prompt_id = queued.get("prompt_id")
        if not prompt_id:
            raise RuntimeError(f"ComfyUI 拒绝提交：{queued}")

        out_images: list[tuple[str, Image.Image]] = []
        deadline = time.time() + 240
        while time.time() < deadline:
            time.sleep(1.0)
            hist = _urlopen_json(urllib.request.Request(f"{base}/history/{prompt_id}", method="GET"), timeout=10)
            entry = hist.get(prompt_id)
            if not entry:
                continue
            status = entry.get("status") or {}
            if status.get("status_str") == "error":
                raise RuntimeError(f"ComfyUI 工作流执行出错：{status}")
            outputs = entry.get("outputs") or {}
            for node_id, node_out in outputs.items():
                for idx, im_meta in enumerate(node_out.get("images") or []):
                    qs = urllib.parse.urlencode({
                        "filename": im_meta.get("filename", ""),
                        "subfolder": im_meta.get("subfolder", ""),
                        "type": im_meta.get("type", "output"),
                    })
                    with urllib.request.urlopen(f"{base}/view?{qs}", timeout=30) as ir:
                        im_rgba = Image.open(io.BytesIO(ir.read())).convert("RGBA")
                        out_images.append((im_meta.get("filename") or f"Comfy_{node_id}_{idx+1}", im_rgba))
            if out_images:
                break

        if not out_images:
            raise RuntimeError("ComfyUI 工作流超时（240s）或未产出任何图像节点输出")

        cw = int(data.get("canvas_width") or pil_in.width)
        ch = int(data.get("canvas_height") or pil_in.height)
        proj_dir = orig_path.parent
        layers_dir = Path(data.get("layers_dir") or (proj_dir / "layers"))
        layers_dir.mkdir(parents=True, exist_ok=True)

        ts_tag = time.strftime("%H%M%S")
        now_t = time.strftime("%H:%M:%S")
        new_nodes = []
        for idx, (raw_name, im_rgba) in enumerate(out_images, 1):
            if im_rgba.size != (cw, ch):
                im_rgba = im_rgba.resize((cw, ch), Image.Resampling.LANCZOS)
            lid = f"L_CF_{ts_tag}_{idx:02d}"
            stem = Path(raw_name).stem[:28] or f"Comfy层{idx}"
            safe_stem = re.sub(r'[\\/:*?"<>|\s]+', "_", stem)
            out_fname = f"{lid}_{safe_stem}.png"
            im_rgba.save(layers_dir / out_fname)
            new_nodes.append({
                "id": lid,
                "kind": "layer",
                "name": f"Comfy_{stem}",
                "filename": out_fname,
                "type": "ComfyUI本地层",
                "blend_mode": "normal",
                "opacity": 100,
                "default_hidden": False,
                "status": "pending_review",
                "motion": "本地 ComfyUI 工作流生成导入",
                "whitelist": stem,
                "blacklist": "",
                "progress": {"state": "done", "percent": 100, "stage": "ComfyUI 已导入", "updated_at": now_t},
                "review": {"note": "", "shift": None, "updated_at": ""},
            })

        tree = list(data.get("tree") or [])
        l00_idx = next((i for i, n in enumerate(tree) if n.get("is_original")), -1)
        insert_pos = l00_idx + 1 if l00_idx >= 0 else 0
        for node in reversed(new_nodes):
            tree.insert(insert_pos, node)
        data["tree"] = srv.strip_runtime_fields(tree)
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        publish_event("tree_changed", {"project_id": project_id, "reason": "comfyui_imported", "count": len(new_nodes)})
        return jsonify({"ok": True, "imported_count": len(new_nodes), "layer_ids": [n["id"] for n in new_nodes]})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


# ------------------------------------------------------------------
# 7. 自定义背景壁纸上传 / 读取 / 删除（独立落盘，不撑大 user_settings.json）
# ------------------------------------------------------------------
def _find_wallpaper_file() -> Path | None:
    srv = _srv()
    s = load_user_settings()
    wp = s.get("wallpaper") or {}
    fname = str(wp.get("filename") or "").strip()
    out_dir = Path(srv.OUTPUTS_DIR)
    if fname:
        cand = out_dir / Path(fname).name
        if cand.exists() and cand.is_file():
            return cand
    for ext in (".png", ".jpg", ".jpeg", ".webp"):
        cand = out_dir / f"_ui_wallpaper{ext}"
        if cand.exists() and cand.is_file():
            return cand
    return None


@v1_bp.route("/settings/wallpaper/image", methods=["GET"])
def v1_get_wallpaper_image():
    fp = _find_wallpaper_file()
    if not fp:
        return jsonify({"ok": False, "error": "尚未设置自定义壁纸"}), 404
    resp = send_file(fp)
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return resp


@v1_bp.route("/settings/wallpaper", methods=["POST"])
def v1_upload_wallpaper():
    srv = _srv()
    out_dir = Path(srv.OUTPUTS_DIR)
    out_dir.mkdir(parents=True, exist_ok=True)
    for old_ext in (".png", ".jpg", ".jpeg", ".webp"):
        old_p = out_dir / f"_ui_wallpaper{old_ext}"
        if old_p.exists():
            try:
                old_p.unlink()
            except Exception:
                pass

    saved_name = ""
    if "file" in request.files and request.files["file"].filename:
        f = request.files["file"]
        ext = Path(f.filename).suffix.lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp"):
            ext = ".png"
        saved_name = f"_ui_wallpaper{ext}"
        dest = out_dir / saved_name
        f.save(dest)
        try:
            with Image.open(dest) as im:
                im.verify()
        except Exception as e:
            try:
                dest.unlink()
            except Exception:
                pass
            return jsonify({"ok": False, "error": f"无效的图片文件：{e}"}), 400
    else:
        payload = request.get_json(silent=True) or {}
        pid = str(payload.get("project_id") or "").strip()
        if not pid:
            return jsonify({"ok": False, "error": "请上传壁纸图片或指定 project_id"}), 400
        data, _ = srv.load_project(pid)
        orig_path = Path(data.get("original_image") or "")
        if not orig_path.exists():
            return jsonify({"ok": False, "error": "当前工程原画文件不存在"}), 404
        ext = orig_path.suffix.lower()
        if ext not in (".png", ".jpg", ".jpeg", ".webp"):
            ext = ".png"
        saved_name = f"_ui_wallpaper{ext}"
        shutil.copy2(orig_path, out_dir / saved_name)

    cur = load_user_settings()
    wp = dict(DEFAULT_USER_SETTINGS["wallpaper"])
    wp.update(cur.get("wallpaper") or {})
    wp["enabled"] = True
    wp["filename"] = saved_name
    save_user_settings({"wallpaper": wp})
    return jsonify({
        "ok": True,
        "url": f"/api/v1/settings/wallpaper/image?t={int(time.time() * 1000)}",
        "wallpaper": wp,
    })


@v1_bp.route("/settings/wallpaper", methods=["DELETE"])
def v1_delete_wallpaper():
    srv = _srv()
    out_dir = Path(srv.OUTPUTS_DIR)
    for old_ext in (".png", ".jpg", ".jpeg", ".webp"):
        old_p = out_dir / f"_ui_wallpaper{old_ext}"
        if old_p.exists():
            try:
                old_p.unlink()
            except Exception:
                pass
    cur = load_user_settings()
    wp = dict(DEFAULT_USER_SETTINGS["wallpaper"])
    wp.update(cur.get("wallpaper") or {})
    wp["enabled"] = False
    wp["filename"] = ""
    save_user_settings({"wallpaper": wp})
    return jsonify({"ok": True, "wallpaper": wp})


# ------------------------------------------------------------------
# 8. 标准 Spine 4.2 可编辑骨架包 (ZIP: skeleton.json + images/*.png) 导出
# ------------------------------------------------------------------
@v1_bp.route("/projects/<project_id>/export/spine42", methods=["POST", "GET"])
def v1_export_spine42(project_id: str):
    srv = _srv()
    from spine42_exporter import build_spine42_zip_bytes

    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"工程不存在：{project_id}"}), 404

    payload = request.get_json(silent=True) or {}
    only_approved = bool(payload.get("only_approved")) or request.args.get("only_approved") == "1"
    rig_bp = payload.get("rig_blueprint") if isinstance(payload.get("rig_blueprint"), dict) else None
    try:
        zip_bytes, _meta = build_spine42_zip_bytes(
            data=data,
            cfg_path=cfg_path,
            srv=srv,
            rig_blueprint=rig_bp,
            only_approved=only_approved,
        )
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400

    out_zip = cfg_path.parent / f"{project_id}_Spine42_Skeleton.zip"
    out_zip.write_bytes(zip_bytes)
    resp = send_file(
        out_zip,
        mimetype="application/zip",
        as_attachment=True,
        download_name=f"{project_id}_Spine42_Skeleton.zip",
    )
    try:
        resp.headers["X-Spine-Summary"] = json.dumps({
            "bones": _meta.get("bones", 0),
            "slots": _meta.get("slots", 0),
            "chains": _meta.get("chains", 0),
            "ik_constraints": _meta.get("ik_constraints", 0),
            "weighted_meshes": _meta.get("weighted_meshes", 0),
            "physics_constraints": _meta.get("physics_constraints", 0),
        })
    except Exception:
        pass
    return resp


# ------------------------------------------------------------------
# 9. AI 透明特效视频抠像 → AE 合成工坊 (0 Token 本地反预乘 / 绿蓝幕 / ProRes 4444)
# ------------------------------------------------------------------
@v1_bp.route("/projects/<project_id>/fx/layer_ref/<layer_id>", methods=["GET"])
def v1_fx_layer_ref(project_id: str, layer_id: str):
    srv = _srv()
    from fx_alpha_studio import export_layer_ref_png

    try:
        data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"工程不存在：{project_id}"}), 404

    bg_mode = "green" if (request.args.get("bg") or "black").lower() == "green" else "black"
    tree = srv.ensure_tree(data)
    node = next((n for n in srv.flatten_layers(tree) if str(n.get("id")) == str(layer_id)), None)
    if not node or not node.get("filename"):
        return jsonify({"ok": False, "error": f"未找到已拆出的图层：{layer_id}"}), 404
    layers_dir = Path(data.get("layers_dir") or (cfg_path.parent / "layers"))
    fpath = layers_dir / str(node["filename"])
    try:
        png_bytes = export_layer_ref_png(fpath, bg_mode=bg_mode, max_side=1920)
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return send_file(
        io.BytesIO(png_bytes),
        mimetype="image/png",
        as_attachment=True,
        download_name=f"{layer_id}_{bg_mode}_ref.png",
    )


@v1_bp.route("/projects/<project_id>/fx/extract_alpha_video", methods=["POST"])
def v1_fx_extract_alpha_video(project_id: str):
    srv = _srv()
    from fx_alpha_studio import extract_alpha_video_job

    try:
        _data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"工程不存在：{project_id}"}), 404

    up = request.files.get("video")
    if not up or not up.filename:
        return jsonify({"ok": False, "error": "请上传 AI 特效视频文件 (.mp4/.mov/.webm)"}), 400

    mode = (request.form.get("mode") or "black_glow").strip().lower()
    if mode not in ("black_glow", "green_key", "blue_key"):
        mode = "black_glow"
    try:
        fps = int(request.form.get("fps") or 24)
    except Exception:
        fps = 24
    loop_fade = (request.form.get("loop_fade") or "1").strip() not in ("0", "false", "False")
    layer_id = (request.form.get("layer_id") or "FX_AI").strip()

    jobs_root = cfg_path.parent / "_fx_alpha_jobs"
    jobs_root.mkdir(parents=True, exist_ok=True)
    ext = Path(up.filename).suffix.lower()
    if ext not in (".mp4", ".mov", ".webm", ".mkv", ".avi"):
        ext = ".mp4"
    tmp_vid = jobs_root / f"_upload_{int(time.time() * 1000)}{ext}"
    try:
        up.save(str(tmp_vid))
        meta = extract_alpha_video_job(
            video_path=tmp_vid,
            jobs_root=jobs_root,
            layer_id=layer_id,
            mode=mode,
            fps=fps,
            loop_fade=loop_fade,
        )
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    finally:
        try:
            tmp_vid.unlink(missing_ok=True)
        except Exception:
            pass

    jid = meta["job_id"]
    base = f"/api/v1/projects/{project_id}/fx/alpha_job/{jid}"
    return jsonify({
        "ok": True,
        **meta,
        "preview_webm_url": f"{base}/preview.webm",
        "png_zip_url": f"{base}/frames_png.zip",
        "prores_mov_url": f"{base}/ae_prores4444.mov",
    })


@v1_bp.route("/projects/<project_id>/fx/alpha_job/<job_id>/<artifact>", methods=["GET"])
def v1_fx_alpha_job_artifact(project_id: str, job_id: str, artifact: str):
    srv = _srv()
    from fx_alpha_studio import ensure_prores4444_mov

    if not re.fullmatch(r"[A-Za-z0-9_-]{3,64}", job_id or ""):
        return jsonify({"ok": False, "error": "非法 job_id"}), 400
    if artifact not in ("preview.webm", "frames_png.zip", "ae_prores4444.mov"):
        return jsonify({"ok": False, "error": "不支持的导出文件类型"}), 400

    try:
        _data, cfg_path = srv.load_project(project_id)
    except FileNotFoundError:
        return jsonify({"ok": False, "error": f"工程不存在：{project_id}"}), 404

    job_dir = cfg_path.parent / "_fx_alpha_jobs" / job_id
    if not job_dir.is_dir():
        return jsonify({"ok": False, "error": "该特效抠像任务不存在或已清理"}), 404

    if artifact == "ae_prores4444.mov":
        try:
            fpath = ensure_prores4444_mov(job_dir)
        except Exception as exc:
            return jsonify({"ok": False, "error": str(exc)}), 400
        return send_file(fpath, mimetype="video/quicktime", as_attachment=True, download_name=f"{job_id}_AE_ProRes4444.mov")

    fpath = job_dir / artifact
    if not fpath.exists():
        return jsonify({"ok": False, "error": f"文件尚未生成：{artifact}"}), 404
    if artifact == "frames_png.zip":
        return send_file(fpath, mimetype="application/zip", as_attachment=True, download_name=f"{job_id}_AE_PNG_Seq.zip")
    return send_file(fpath, mimetype="video/webm", as_attachment=False)





