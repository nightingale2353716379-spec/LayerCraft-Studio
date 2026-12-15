r"""通用 AI 拆图实时质检工作台后端（默认端口 39590）。

支持能力：
- 原生递归嵌套文件夹（文件夹套文件夹），严格对应「由粗到细、由大到小、自前到后」的 PS 分层结构；
- 自动扫描 e:\AI工作\ai拆图\outputs\ 下所有带 contract.json 的拆层工程；
- 2K 流畅预览缓存 + 5K 1:1 原像素 PNG 实时加载；
- 拖拽调序（同级/跨文件夹/拖入文件夹）、新建文件夹、一键原图置顶/置底、整组显隐；
- 图层移动对照 + 位置复位 + 无损固化偏移写回 PNG；
- SAI 风格混合模式（正常 / 滤色 / 发光 / 正片叠底 / 覆盖）持久化；
- 画布圈选标注「下一个拆哪里 / 哪里要返工」，自动生成叠合标注图给助手直接读取；
- 一键导出分组 ZIP 与真实嵌套文件夹、紧包围盒 PackBits RLE 压缩的标准 PSD。
"""
import argparse
import base64
import io
import json
import os
import re
import shutil
import sys
import threading
import time
import zipfile
from pathlib import Path

import numpy as np
from flask import Flask, jsonify, render_template, request, send_file
from PIL import Image, ImageDraw, ImageFilter
from psd_tools import PSDImage
from psd_tools.api.layers import Group, PixelLayer
from psd_tools.constants import BlendMode, Compression

from api_v1 import publish_event, v1_bp
from mcp_server import mcp_bp
from auto_sort import auto_sort_project_tree
from qc_scanner import auto_fix_project_issues, scan_project_defects

if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
    RESOURCE_DIR = BASE_DIR if (BASE_DIR / "templates").exists() else Path(getattr(sys, "_MEIPASS", BASE_DIR))
else:
    _THIS_DIR = Path(__file__).resolve().parent
    BASE_DIR = _THIS_DIR.parent if _THIS_DIR.name == "_lc_core" else _THIS_DIR
    RESOURCE_DIR = BASE_DIR
_env_outputs = os.environ.get("LAYERCRAFT_OUTPUTS_DIR", "").strip()
if _env_outputs:
    DEFAULT_OUTPUTS_DIR = Path(_env_outputs)
elif not getattr(sys, "frozen", False) and (BASE_DIR.parent / "outputs").exists():
    DEFAULT_OUTPUTS_DIR = BASE_DIR.parent / "outputs"
else:
    DEFAULT_OUTPUTS_DIR = BASE_DIR / "outputs"
DEFAULT_CACHE_DIR = BASE_DIR / ".preview_cache"

OUTPUTS_DIR = DEFAULT_OUTPUTS_DIR
CACHE_DIR = DEFAULT_CACHE_DIR
ROOT_DIR = OUTPUTS_DIR.parent
TEMPLATES_PROJ_DIR = BASE_DIR / "template_projects"
if not TEMPLATES_PROJ_DIR.exists() and (RESOURCE_DIR / "template_projects").exists():
    TEMPLATES_PROJ_DIR = RESOURCE_DIR / "template_projects"


def apply_storage_settings(outputs_dir_str: str = "", scratch_dir_str: str = "") -> tuple[Path, Path]:
    """根据用户设置动态切换工程存储目录与暂存盘（预览缓存目录），留空则恢复默认位置。"""
    global OUTPUTS_DIR, CACHE_DIR, ROOT_DIR
    out_p = Path(outputs_dir_str.strip()) if (outputs_dir_str or "").strip() else DEFAULT_OUTPUTS_DIR
    cache_p = Path(scratch_dir_str.strip()) if (scratch_dir_str or "").strip() else DEFAULT_CACHE_DIR
    out_p.mkdir(parents=True, exist_ok=True)
    cache_p.mkdir(parents=True, exist_ok=True)
    OUTPUTS_DIR = out_p
    CACHE_DIR = cache_p
    ROOT_DIR = OUTPUTS_DIR.parent
    return OUTPUTS_DIR, CACHE_DIR


def _init_storage_from_user_settings() -> None:
    try:
        from api_v1 import load_user_settings
        st = (load_user_settings() or {}).get("storage") or {}
        apply_storage_settings(str(st.get("outputsDir") or ""), str(st.get("scratchDir") or ""))
    except Exception:
        OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)
        CACHE_DIR.mkdir(parents=True, exist_ok=True)


_init_storage_from_user_settings()


def ensure_official_templates_seeded() -> None:
    """首次启动时自动将官方预置新手模板工程（如 Q 版大头 17 层全五官细拆）复制到 outputs/，
    用户可随意编辑/删改而不污染母版；若用户主动删除过也不再强行复活。"""
    if not TEMPLATES_PROJ_DIR.exists():
        return
    marker = OUTPUTS_DIR / ".official_templates_seeded"
    if marker.exists():
        return
    seeded_any = False
    for tpl_dir in sorted(TEMPLATES_PROJ_DIR.iterdir()):
        if not tpl_dir.is_dir() or not (tpl_dir / "contract.json").exists():
            continue
        dst = OUTPUTS_DIR / tpl_dir.name
        if not dst.exists():
            try:
                shutil.copytree(tpl_dir, dst)
                seeded_any = True
            except Exception:
                pass
    try:
        marker.write_text(time.strftime("%Y-%m-%d %H:%M:%S"), encoding="utf-8")
    except Exception:
        pass


ensure_official_templates_seeded()

app = Flask(
    __name__,
    template_folder=str(RESOURCE_DIR / "templates"),
    static_folder=str(RESOURCE_DIR / "static"),
)
app.config["TEMPLATES_AUTO_RELOAD"] = True
# 4K/5K 多图层商业 PSD 体积常在 200MB~1GB，放宽至 2GB 避免误触发 HTTP 413 HTML 错误页
app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024 * 1024
app.register_blueprint(v1_bp)
app.register_blueprint(mcp_bp)


@app.errorhandler(413)
def _handle_413(_err):
    return jsonify({"ok": False, "error": "上传文件体积超过单次上限（2 GB），请压缩或拆分后再试"}), 413


@app.errorhandler(500)
def _handle_500(err):
    if request.path.startswith("/api/"):
        return jsonify({"ok": False, "error": f"服务端内部异常：{err}"}), 500
    return err
_LOCK = threading.Lock()
_CACHE_LOCKS_GUARD = threading.Lock()
_CACHE_KEY_LOCKS: dict[str, threading.Lock] = {}


def _get_cache_lock(key: str) -> threading.Lock:
    with _CACHE_LOCKS_GUARD:
        lk = _CACHE_KEY_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _CACHE_KEY_LOCKS[key] = lk
        return lk


@app.after_request
def _add_open_api_headers(resp):
    # 允许本地开发脚本/第三方前端调用开源 API
    resp.headers.setdefault("Access-Control-Allow-Origin", "*")
    resp.headers.setdefault("Access-Control-Allow-Headers", "Content-Type, Authorization")
    resp.headers.setdefault("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
    if request.path.startswith("/static/") or request.path == "/":
        resp.headers["Cache-Control"] = "no-cache"
    return resp

BLEND_MODE_TO_PSD = {
    "normal": BlendMode.NORMAL,
    "screen": BlendMode.SCREEN,
    "lighter": BlendMode.LINEAR_DODGE,
    "multiply": BlendMode.MULTIPLY,
    "overlay": BlendMode.OVERLAY,
}


def discover_projects() -> list[dict]:
    projects = []
    if not OUTPUTS_DIR.exists():
        return projects
    for p in sorted(OUTPUTS_DIR.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
        cfg_path = p / "contract.json"
        if p.is_dir() and cfg_path.exists():
            try:
                data = json.loads(cfg_path.read_text(encoding="utf-8"))
                pid = data.get("project_id", p.name)
                flat = [l for l in flatten_layers(ensure_tree(data)) if not l.get("is_original") and not l.get("default_hidden")]
                approved = sum(1 for l in flat if l.get("status") == "approved")
                rework = sum(1 for l in flat if l.get("status") == "rework")
                projects.append({
                    "id": pid,
                    "dir_name": p.name,
                    "title": data.get("title", p.name),
                    "path": str(cfg_path),
                    "canvas_width": int(data.get("canvas_width", 0)),
                    "canvas_height": int(data.get("canvas_height", 0)),
                    "layer_count": len(flat),
                    "approved_count": approved,
                    "rework_count": rework,
                    "source_type": data.get("source_type", "image"),
                    "updated_at": data.get("updated_at", time.strftime("%Y-%m-%d %H:%M", time.localtime(cfg_path.stat().st_mtime))),
                    "mtime": cfg_path.stat().st_mtime,
                    "cover_url": f"/api/project/{pid}/cover?v={int(cfg_path.stat().st_mtime)}",
                })
            except Exception:
                pass
    return projects


def ensure_tree(data: dict) -> list[dict]:
    if isinstance(data.get("tree"), list):
        return data["tree"]
    tree = []
    for l in data.get("layers", []):
        node = dict(l)
        node.setdefault("kind", "layer")
        tree.append(node)
    data["tree"] = tree
    return tree


def flatten_layers(nodes: list[dict], path_parts: list[str] | None = None) -> list[dict]:
    path_parts = path_parts or []
    out = []
    for node in nodes:
        if node.get("kind") == "folder":
            out.extend(flatten_layers(node.get("children", []), path_parts + [node.get("name", node["id"])]))
        else:
            item = dict(node)
            item["folder_path"] = " / ".join(path_parts) if path_parts else "根目录"
            out.append(item)
    return out


def find_node_in_tree(nodes: list[dict], target_id: str):
    for node in nodes:
        if node.get("id") == target_id:
            return node
        if node.get("kind") == "folder":
            hit = find_node_in_tree(node.get("children", []), target_id)
            if hit is not None:
                return hit
    return None


def find_layer(data: dict, layer_id: str):
    node = find_node_in_tree(ensure_tree(data), layer_id)
    if node and node.get("kind") != "folder":
        return node
    return None


# 兼容 api_v1 后台拆层线程调用别名
find_node = find_node_in_tree


def load_project(project_id: str) -> tuple[dict, Path]:
    cfg_path = OUTPUTS_DIR / project_id / "contract.json"
    if not cfg_path.exists():
        for p in discover_projects():
            if p["id"] == project_id or p["dir_name"] == project_id:
                cfg_path = Path(p["path"])
                break
    if not cfg_path.exists():
        raise FileNotFoundError(f"Project not found: {project_id}")
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    # 兼容便携式相对路径（官方预置模板工程解压到任意盘符/目录均可零配置直接加载）
    base_p = cfg_path.parent
    orig_raw = str(data.get("original_image") or "").strip()
    if orig_raw and not Path(orig_raw).is_absolute():
        data["original_image"] = str((base_p / orig_raw).resolve())
    elif orig_raw and not Path(orig_raw).exists() and (base_p / "original.png").exists():
        data["original_image"] = str((base_p / "original.png").resolve())
    ldir_raw = str(data.get("layers_dir") or "").strip()
    if ldir_raw and not Path(ldir_raw).is_absolute():
        data["layers_dir"] = str((base_p / ldir_raw).resolve())
    elif ldir_raw and not Path(ldir_raw).exists() and (base_p / "layers").exists():
        data["layers_dir"] = str((base_p / "layers").resolve())
    ensure_tree(data)
    return data, cfg_path


def get_cached_image_path(src_path: Path, max_w: int, clip_layer: bool = False) -> Path:
    """并发分键极速缓存：预览与缩略图一律输出原生 RGBA WebP（method=0 极速编码，支持 PS 剪切到图层边界）。"""
    if max_w <= 0 and not clip_layer:
        return src_path
    st = src_path.stat()
    suffix_tag = f"{max_w}_clip" if clip_layer else f"{max_w}"
    key = f"{src_path.stem}_{st.st_size}_{int(st.st_mtime)}_{suffix_tag}.webp"
    out_path = CACHE_DIR / key
    if out_path.exists():
        return out_path
    lk = _get_cache_lock(key)
    with lk:
        if out_path.exists():
            return out_path
        im = Image.open(src_path)
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGBA")
        if clip_layer:
            rgba = im if im.mode == "RGBA" else im.convert("RGBA")
            bbox = rgba.getbbox()
            if bbox:
                crop = rgba.crop(bbox)
                cw_c, ch_c = crop.size
                target_box = max(64, int(max_w or 128))
                pad_box = max(48, int(round(target_box * 0.9)))
                sc = min(pad_box / max(1, cw_c), pad_box / max(1, ch_c))
                nw = max(1, int(round(cw_c * sc)))
                nh = max(1, int(round(ch_c * sc)))
                crop_r = crop.resize((nw, nh), Image.BILINEAR)
                canvas = Image.new("RGBA", (target_box, target_box), (0, 0, 0, 0))
                canvas.paste(crop_r, ((target_box - nw) // 2, (target_box - nh) // 2), crop_r)
                im = canvas
            else:
                target_box = max(64, int(max_w or 128))
                im = Image.new("RGBA", (target_box, target_box), (0, 0, 0, 0))
        else:
            w, h = im.size
            if w > max_w:
                scale = max_w / float(w)
                nh = max(1, int(round(h * scale)))
                # 预览层优先极速缩放（2K 以下 BILINEAR、3K/4K BICUBIC），配合 WebP method=0 提速 5~8 倍！
                resample = Image.BILINEAR if max_w <= 2200 else Image.BICUBIC
                im = im.resize((max_w, nh), resample)
        tmp = out_path.with_suffix(".tmp.webp")
        im.save(tmp, format="WEBP", quality=86 if max_w > 256 else 82, method=0)
        os.replace(tmp, out_path)
    return out_path


def _prewarm_project_cache_async(data: dict) -> None:
    """后台多线程预热当前工程的 2K/1440p WebP 预览缓存（已存在则秒跳，首次打开与切精度极大提速）。"""
    def _worker():
        try:
            from concurrent.futures import ThreadPoolExecutor
            jobs: list[tuple[Path, int]] = []
            orig = Path(data.get("original_image") or "")
            if orig.exists():
                jobs.append((orig, 2200))
            layers_dir = Path(data.get("layers_dir") or "")
            flat = [l for l in flatten_layers(ensure_tree(data)) if not l.get("is_original")]
            pre_w = 1440 if len(flat) >= 36 else 2200
            for l in flat:
                fn = l.get("filename")
                if not fn:
                    continue
                fp = layers_dir / fn
                if fp.exists():
                    jobs.append((fp, pre_w))
            if jobs:
                with ThreadPoolExecutor(max_workers=4) as pool:
                    list(pool.map(lambda it: get_cached_image_path(it[0], it[1]), jobs))
        except Exception:
            pass
    threading.Thread(target=_worker, daemon=True).start()


def _send_image_cached(target: Path, has_version: bool):
    mime = "image/webp" if target.suffix.lower() == ".webp" else "image/png"
    resp = send_file(target, mimetype=mime, conditional=True)
    if has_version:
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    else:
        resp.headers["Cache-Control"] = "public, max-age=60"
    return resp


def enrich_tree(nodes: list[dict], layers_dir: Path, orig_path: Path, path_parts: list[str] | None = None):
    path_parts = path_parts or []
    enriched = []
    max_mtime = 0.0
    sig_parts = []
    for node in nodes:
        if node.get("kind") == "folder":
            children, sub_mtime, sub_sig = enrich_tree(
                node.get("children", []), layers_dir, orig_path, path_parts + [node.get("name", node["id"])]
            )
            max_mtime = max(max_mtime, sub_mtime)
            f_op = int(node.get("opacity", 100))
            f_bm = node.get("blend_mode", "normal")
            sig_parts.append(f"F:{node['id']}:{f_op}:{f_bm}[{sub_sig}]")
            enriched.append({
                "id": node["id"],
                "kind": "folder",
                "name": node.get("name", node["id"]),
                "collapsed": bool(node.get("collapsed", False)),
                "opacity": f_op,
                "blend_mode": f_bm,
                "children": children,
            })
        else:
            is_orig = bool(node.get("is_original"))
            if is_orig:
                exists = orig_path.exists()
                mtime = orig_path.stat().st_mtime if exists else 0.0
                size_kb = round(orig_path.stat().st_size / 1024.0, 1) if exists else 0.0
            else:
                fpath = layers_dir / node.get("filename", "")
                exists = bool(node.get("filename")) and fpath.exists()
                mtime = fpath.stat().st_mtime if exists else 0.0
                size_kb = round(fpath.stat().st_size / 1024.0, 1) if exists else 0.0
            max_mtime = max(max_mtime, mtime)
            bm = node.get("blend_mode", "normal")
            op = int(node.get("opacity", 45 if is_orig else 100))
            def_hid = bool(node.get("default_hidden", False))
            prog = node.get("progress") or {"state": "idle", "percent": 0, "stage": ""}
            sig_parts.append(f"L:{node['id']}:{node.get('status')}:{bm}:{op}:{prog.get('state')}:{prog.get('percent')}:{int(mtime)}")
            enriched.append({
                **node,
                "kind": "layer",
                "is_original": is_orig,
                "default_hidden": def_hid,
                "blend_mode": bm,
                "opacity": op,
                "progress": prog,
                "exists": exists,
                "mtime": mtime,
                "size_kb": size_kb,
                "folder_path": " / ".join(path_parts) if path_parts else "根目录",
            })
    return enriched, max_mtime, ",".join(sig_parts)


def compute_project_fingerprint(data: dict) -> dict:
    layers_dir = Path(data["layers_dir"])
    orig_path = Path(data["original_image"])
    tree = ensure_tree(data)
    enriched_tree, max_mtime, sig = enrich_tree(tree, layers_dir, orig_path)
    flat_layers = flatten_layers(enriched_tree)
    return {
        "project_id": data.get("project_id"),
        "title": data.get("title"),
        "canvas_width": data.get("canvas_width", 5472),
        "canvas_height": data.get("canvas_height", 3078),
        "original_exists": orig_path.exists(),
        "next_target": data.get("next_target"),
        "version_token": f"{max_mtime:.3f}_{hash(sig)}",
        "tree": enriched_tree,
        "layers": flat_layers,
    }


def strip_runtime_fields(nodes: list[dict]) -> list[dict]:
    cleaned = []
    for n in nodes:
        if n.get("kind") == "folder":
            cleaned.append({
                "id": n["id"],
                "kind": "folder",
                "name": n.get("name", n["id"]),
                "collapsed": bool(n.get("collapsed", False)),
                "opacity": int(n.get("opacity", 100)),
                "blend_mode": n.get("blend_mode", "normal"),
                "children": strip_runtime_fields(n.get("children", [])),
            })
        else:
            keep = {k: v for k, v in n.items() if k not in ("exists", "mtime", "size_kb", "folder_path")}
            keep["kind"] = "layer"
            cleaned.append(keep)
    return cleaned


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/favicon.ico")
def favicon():
    ico = BASE_DIR / "static" / "img" / "logo.ico"
    if ico.exists():
        return send_file(ico, mimetype="image/x-icon", max_age=86400)
    png = BASE_DIR / "static" / "img" / "logo.png"
    if png.exists():
        return send_file(png, mimetype="image/png", max_age=86400)
    return ("", 204)


@app.route("/api/projects")
def api_projects():
    return jsonify({"projects": discover_projects()})


@app.route("/api/project/<project_id>")
def api_project(project_id: str):
    try:
        data, _ = load_project(project_id)
        _prewarm_project_cache_async(data)
        return jsonify(compute_project_fingerprint(data))
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404


def _resolve_preview_max_w(quality: str) -> int:
    """将画布预览精度参数（full / 2k / 1440 / 3072 / 自定义像素数）解析为最大长边像素。"""
    q = (quality or "2k").strip().lower()
    if q in ("full", "1:1", "0"):
        return 0
    if q in ("2k", "preview"):
        return 2200
    if q in ("1080p", "1k"):
        return 1440
    if q == "3k":
        return 3072
    if q == "4k":
        return 3840
    try:
        v = int(float(q))
        return max(512, min(8192, v))
    except Exception:
        return 2200


@app.route("/api/project/<project_id>/image/original")
def api_original_image(project_id: str):
    data, _ = load_project(project_id)
    src = Path(data["original_image"])
    if not src.exists():
        return jsonify({"error": "Original image not found"}), 404
    quality = request.args.get("max_side") or request.args.get("quality", "2k")
    max_w = _resolve_preview_max_w(quality)
    target = get_cached_image_path(src, max_w)
    return _send_image_cached(target, bool(request.args.get("v")))


@app.route("/api/project/<project_id>/image/layer/<layer_id>")
def api_layer_image(project_id: str, layer_id: str):
    data, _ = load_project(project_id)
    layers_dir = Path(data["layers_dir"])
    node = find_node_in_tree(ensure_tree(data), layer_id)
    if not node or node.get("kind") == "folder":
        return jsonify({"error": "Layer not found"}), 404
    src = layers_dir / node["filename"]
    if not src.exists():
        return jsonify({"error": "Layer PNG not generated yet"}), 404
    quality = request.args.get("max_side") or request.args.get("quality", "2k")
    max_w = _resolve_preview_max_w(quality)
    target = get_cached_image_path(src, max_w)
    return _send_image_cached(target, bool(request.args.get("v")))


@app.route("/api/project/<project_id>/layer/<layer_id>/review", methods=["POST"])
def api_layer_review(project_id: str, layer_id: str):
    payload = request.get_json(force=True) or {}
    status = payload.get("status")
    note = payload.get("note", "")
    if status not in ("todo", "pending_review", "approved", "rework"):
        return jsonify({"error": "Invalid status"}), 400

    with _LOCK:
        data, cfg_path = load_project(project_id)
        node = find_node_in_tree(ensure_tree(data), layer_id)
        if not node or node.get("kind") == "folder":
            return jsonify({"error": "Layer not found"}), 404
        node["status"] = status
        node.setdefault("review", {})
        node["review"]["note"] = note
        node["review"]["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        if status == "rework":
            node["progress"] = {
                "state": "queued",
                "percent": 10,
                "stage": "已自动通知助手 · 正在自动接单返工...",
                "updated_at": time.strftime("%H:%M:%S"),
            }
        elif status == "approved":
            node["progress"] = {"state": "idle", "percent": 100, "stage": "已通过验收", "updated_at": time.strftime("%H:%M:%S")}
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        if status == "rework":
            # 写入事件触发文件，立刻唤醒后台事件监听进程（零延迟自动接单，无需用户在聊天框手动喊话）
            trig_path = cfg_path.parent / "rework_trigger.json"
            trig_payload = {
                "project_id": project_id,
                "layer_id": layer_id,
                "layer_name": node.get("name", layer_id),
                "note": note,
                "ts": time.time(),
            }
            trig_path.write_text(json.dumps(trig_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("review_changed", {"project_id": project_id, "layer_id": layer_id, "status": status, "note": note})
    return jsonify({"ok": True, "layer": node})


@app.route("/api/project/<project_id>/layer/<layer_id>/progress", methods=["POST"])
def api_layer_progress(project_id: str, layer_id: str):
    """更新指定图层的实时拆层/返工进度（供后台脚本实时推送进度条）。"""
    payload = request.get_json(force=True) or {}
    with _LOCK:
        data, cfg_path = load_project(project_id)
        node = find_node_in_tree(ensure_tree(data), layer_id)
        if not node or node.get("kind") == "folder":
            return jsonify({"error": "Layer not found"}), 404
        node["progress"] = {
            "state": payload.get("state", "running"),
            "percent": max(0, min(100, int(payload.get("percent", 0)))),
            "stage": payload.get("stage", ""),
            "updated_at": time.strftime("%H:%M:%S"),
        }
        auto_status = payload.get("auto_status")
        if auto_status in ("todo", "pending_review", "approved", "rework") and node.get("status") != "approved":
            node["status"] = auto_status
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("progress_updated", {"project_id": project_id, "layer_id": layer_id, "progress": node["progress"], "status": node.get("status")})
    return jsonify({"ok": True, "progress": node["progress"]})


@app.route("/api/project/<project_id>/thumb/<layer_id>")
def api_layer_thumb(project_id: str, layer_id: str):
    """返回 PS/SAI 风格图层列表缩略图（支持 clip=layer 剪切到图层非透明边界 / clip=document 文档全幅）。"""
    data, _ = load_project(project_id)
    node = find_node_in_tree(ensure_tree(data), layer_id)
    if not node or node.get("kind") == "folder":
        return jsonify({"error": "Layer not found"}), 404
    src = Path(data["original_image"]) if node.get("is_original") else (Path(data["layers_dir"]) / node.get("filename", ""))
    if not src.exists():
        return jsonify({"error": "File not found"}), 404
    clip_mode = (request.args.get("clip") or "document").strip().lower()
    size_px = max(64, min(192, int(request.args.get("size") or (128 if clip_mode == "layer" else 96))))
    clip_layer = (clip_mode == "layer") and (not node.get("is_original"))
    target = get_cached_image_path(src, size_px, clip_layer=clip_layer)
    return _send_image_cached(target, bool(request.args.get("v")))


@app.route("/api/project/<project_id>/layer/<layer_id>/style", methods=["POST"])
def api_layer_style(project_id: str, layer_id: str):
    """保存单个图层或文件夹组的混合模式与独立不透明度（0~100）。"""
    payload = request.get_json(force=True) or {}
    bm = payload.get("blend_mode")
    op = payload.get("opacity")
    if bm is not None and bm not in BLEND_MODE_TO_PSD:
        return jsonify({"error": "Invalid blend_mode"}), 400

    with _LOCK:
        data, cfg_path = load_project(project_id)
        node = find_node_in_tree(ensure_tree(data), layer_id)
        if not node:
            return jsonify({"error": "Node not found"}), 404
        if bm is not None:
            node["blend_mode"] = bm
        if op is not None:
            node["opacity"] = max(0, min(100, int(round(float(op)))))
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("style_changed", {"project_id": project_id, "layer_id": layer_id, "blend_mode": node.get("blend_mode", "normal"), "opacity": node.get("opacity", 100)})
    return jsonify({"ok": True, "blend_mode": node.get("blend_mode", "normal"), "opacity": node.get("opacity", 100)})


@app.route("/api/project/<project_id>/layer/<layer_id>/offset", methods=["POST"])
def api_bake_layer_offset(project_id: str, layer_id: str):
    """将工作台里手动对齐好的 (dx, dy) 像素偏移无损固化写回 PNG 文件。"""
    payload = request.get_json(force=True) or {}
    dx = int(round(float(payload.get("dx", 0))))
    dy = int(round(float(payload.get("dy", 0))))
    if dx == 0 and dy == 0:
        return jsonify({"ok": True, "dx": 0, "dy": 0})

    with _LOCK:
        data, _ = load_project(project_id)
        node = find_node_in_tree(ensure_tree(data), layer_id)
        if not node or node.get("kind") == "folder" or node.get("is_original"):
            return jsonify({"error": "Cannot offset this layer"}), 400
        fpath = Path(data["layers_dir"]) / node["filename"]
        if not fpath.exists():
            return jsonify({"error": "Layer PNG does not exist"}), 404

        im = Image.open(fpath).convert("RGBA")
        w, h = im.size
        shifted = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        shifted.paste(im, (dx, dy))
        tmp = fpath.with_suffix(".shift.tmp.png")
        shifted.save(tmp)
        os.replace(tmp, fpath)

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "offset_baked"})
    return jsonify({"ok": True, "dx": dx, "dy": dy})


def _make_brush_kernel(radius: float, hardness: float) -> np.ndarray:
    """生成平滑径向笔刷核（支持软边到硬边 0.0~1.0，零锯齿）。"""
    r = max(1.0, float(radius))
    ir = int(np.ceil(r))
    yy, xx = np.mgrid[-ir:ir + 1, -ir:ir + 1].astype(np.float32)
    dist = np.sqrt(xx * xx + yy * yy) / r
    h = float(np.clip(hardness, 0.0, 0.98))
    k = np.zeros_like(dist, dtype=np.float32)
    k[dist <= h] = 1.0
    fall = (dist > h) & (dist < 1.0)
    if np.any(fall):
        t = (1.0 - dist[fall]) / max(1e-4, 1.0 - h)
        k[fall] = t * t * (3.0 - 2.0 * t)
    return k


@app.route("/api/project/<project_id>/layer/<layer_id>/brush", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/brush", methods=["POST"])
def api_apply_layer_brush(project_id: str, layer_id: str):
    """在原始 4K/5K 全分辨率 PNG 上无损执行橡皮擦与原画刷回笔轨迹并原子写回。"""
    payload = request.get_json(force=True) or {}
    strokes = payload.get("strokes") or []
    if not isinstance(strokes, list) or not strokes:
        return jsonify({"error": "No brush strokes provided"}), 400

    with _LOCK:
        data, _ = load_project(project_id)
        node = find_node_in_tree(ensure_tree(data), layer_id)
        if not node or node.get("kind") == "folder" or node.get("is_original"):
            return jsonify({"error": "Cannot brush this layer"}), 400
        fpath = Path(data["layers_dir"]) / node["filename"]
        if not fpath.exists():
            return jsonify({"error": "Layer PNG does not exist"}), 404

        layer_arr = np.array(Image.open(fpath).convert("RGBA"), dtype=np.float32)
        lh, lw = layer_arr.shape[:2]

        orig_rgb_f = None
        need_orig = any(
            s.get("mode") in ("restore_full", "restore_rgb")
            or (s.get("mode") == "clone" and s.get("cloneSource") == "original")
            for s in strokes
        )
        if need_orig:
            orig_im = Image.open(data["original_image"]).convert("RGB")
            if orig_im.size != (lw, lh):
                orig_im = orig_im.resize((lw, lh), Image.LANCZOS)
            orig_rgb_f = np.array(orig_im, dtype=np.float32)

        def _parse_hex_rgb(hex_str: str):
            h = (hex_str or "#ffffff").strip().lstrip("#")
            if len(h) == 3:
                h = "".join(c * 2 for c in h)
            try:
                return np.array([int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)], dtype=np.float32)
            except Exception:
                return np.array([255.0, 255.0, 255.0], dtype=np.float32)

        # 若存在活跃蚂蚁线选区，栅格化选区遮罩严格保护选区外像素（PS 灵魂选区作画！）
        sel_payload = payload.get("selection") or None
        sel_mask_full = _build_selection_mask_from_payload(sel_payload, lw, lh) if isinstance(sel_payload, dict) else None

        for st in strokes:
            mode = st.get("mode", "erase")
            if mode not in ("erase", "restore_full", "restore_rgb", "paint", "clone", "blur"):
                continue
            pts = st.get("points") or []
            if not pts:
                continue
            size = float(np.clip(st.get("size", 32), 2, 600))
            radius = size * 0.5
            hardness = float(np.clip(st.get("hardness", 0.72), 0.0, 1.0))
            strength = float(np.clip(st.get("strength", 1.0), 0.05, 1.0))

            xs = [float(p[0]) for p in pts]
            ys = [float(p[1]) for p in pts]
            pad = int(np.ceil(radius)) + 3
            bx0 = max(0, int(np.floor(min(xs))) - pad)
            by0 = max(0, int(np.floor(min(ys))) - pad)
            bx1 = min(lw, int(np.ceil(max(xs))) + pad + 1)
            by1 = min(lh, int(np.ceil(max(ys))) + pad + 1)
            if bx1 <= bx0 or by1 <= by0:
                continue

            bw, bh = bx1 - bx0, by1 - by0
            mask = np.zeros((bh, bw), dtype=np.float32)
            kernel = _make_brush_kernel(radius, hardness)
            kr = kernel.shape[0] // 2

            # 沿折线等距盖章，形成丝滑无断点的连续笔触蒙版
            stamp_pts = []
            step = max(1.0, radius * 0.22)
            for idx, p in enumerate(pts):
                px, py = float(p[0]), float(p[1])
                if idx == 0:
                    stamp_pts.append((px, py))
                else:
                    qx, qy = float(pts[idx - 1][0]), float(pts[idx - 1][1])
                    dist = float(np.hypot(px - qx, py - qy))
                    steps = max(1, int(np.ceil(dist / step)))
                    for k_i in range(1, steps + 1):
                        t = k_i / steps
                        stamp_pts.append((qx + (px - qx) * t, qy + (py - qy) * t))

            for sx, sy in stamp_pts:
                cx = int(round(sx)) - bx0
                cy = int(round(sy)) - by0
                x0_m = max(0, cx - kr)
                y0_m = max(0, cy - kr)
                x1_m = min(bw, cx + kr + 1)
                y1_m = min(bh, cy + kr + 1)
                if x1_m <= x0_m or y1_m <= y0_m:
                    continue
                kx0 = x0_m - (cx - kr)
                ky0 = y0_m - (cy - kr)
                kx1 = kx0 + (x1_m - x0_m)
                ky1 = ky0 + (y1_m - y0_m)
                np.maximum(mask[y0_m:y1_m, x0_m:x1_m], kernel[ky0:ky1, kx0:kx1], out=mask[y0_m:y1_m, x0_m:x1_m])

            m = np.clip(mask * strength, 0.0, 1.0)
            if sel_mask_full is not None:
                m = m * sel_mask_full[by0:by1, bx0:bx1]
            sub_rgba = layer_arr[by0:by1, bx0:bx1]
            alpha_lock = bool(st.get("alphaLock"))
            saved_alpha = sub_rgba[..., 3].copy() if alpha_lock else None

            if mode == "erase":
                if not alpha_lock:
                    sub_rgba[..., 3] *= (1.0 - m)
                    sub_rgba[sub_rgba[..., 3] < 0.5, :3] = 0.0
                    sub_rgba[sub_rgba[..., 3] < 0.5, 3] = 0.0
            elif mode == "restore_rgb" and orig_rgb_f is not None:
                o_sub = orig_rgb_f[by0:by1, bx0:bx1]
                sub_rgba[..., :3] = sub_rgba[..., :3] * (1.0 - m[..., None]) + o_sub * m[..., None]
            elif mode == "restore_full" and orig_rgb_f is not None:
                o_sub = orig_rgb_f[by0:by1, bx0:bx1]
                a0 = sub_rgba[..., 3] / 255.0
                a_out = m + a0 * (1.0 - m)
                safe = np.maximum(a_out, 1e-5)
                sub_rgba[..., :3] = (o_sub * m[..., None] + sub_rgba[..., :3] * (a0 * (1.0 - m))[..., None]) / safe[..., None]
                sub_rgba[..., 3] = a_out * 255.0
            elif mode == "paint":
                col = _parse_hex_rgb(st.get("color", "#ffffff"))
                a0 = sub_rgba[..., 3] / 255.0
                a_out = m + a0 * (1.0 - m)
                safe = np.maximum(a_out, 1e-5)
                sub_rgba[..., :3] = (col[None, None, :] * m[..., None] + sub_rgba[..., :3] * (a0 * (1.0 - m))[..., None]) / safe[..., None]
                sub_rgba[..., 3] = a_out * 255.0
            elif mode == "clone":
                # 仿制图章补图：按 (offsetX, offsetY) 从源点采样纹理无缝贴入当前缺口
                off = st.get("srcOffset") or [0.0, 0.0]
                dx_c, dy_c = int(round(float(off[0]))), int(round(float(off[1])))
                use_orig_src = (st.get("cloneSource") == "original" and orig_rgb_f is not None)
                src_x = np.clip(np.arange(bx0, bx1) + dx_c, 0, lw - 1)
                src_y = np.clip(np.arange(by0, by1) + dy_c, 0, lh - 1)
                if use_orig_src:
                    s_rgb = orig_rgb_f[np.ix_(src_y, src_x)]
                    s_a = np.ones((bh, bw), dtype=np.float32)
                else:
                    s_rgba = layer_arr[np.ix_(src_y, src_x)]
                    s_rgb = s_rgba[..., :3]
                    s_a = s_rgba[..., 3] / 255.0
                m_eff = m * s_a
                a0 = sub_rgba[..., 3] / 255.0
                a_out = m_eff + a0 * (1.0 - m_eff)
                safe = np.maximum(a_out, 1e-5)
                sub_rgba[..., :3] = (s_rgb * m_eff[..., None] + sub_rgba[..., :3] * (a0 * (1.0 - m_eff))[..., None]) / safe[..., None]
                sub_rgba[..., 3] = a_out * 255.0
            elif mode == "blur":
                import cv2
                sigma = max(1.2, min(14.0, radius * 0.18))
                a0 = sub_rgba[..., 3:4] / 255.0
                pm = np.concatenate([sub_rgba[..., :3] * a0, sub_rgba[..., 3:4]], axis=-1)
                pm_b = cv2.GaussianBlur(pm, (0, 0), sigma)
                ab = np.clip(pm_b[..., 3:4] / 255.0, 0.0, 1.0)
                rgb_b = np.where(ab > 1e-4, np.clip(pm_b[..., :3] / np.maximum(ab, 1e-4), 0.0, 255.0), sub_rgba[..., :3])
                sub_rgba[..., :3] = sub_rgba[..., :3] * (1.0 - m[..., None]) + rgb_b * m[..., None]
                sub_rgba[..., 3] = sub_rgba[..., 3] * (1.0 - m) + pm_b[..., 3] * m

            if alpha_lock and saved_alpha is not None:
                sub_rgba[..., 3] = saved_alpha

        out_u8 = np.clip(np.round(layer_arr), 0, 255).astype(np.uint8)
        out_u8[out_u8[..., 3] == 0, :3] = 0
        snap_before = _snapshot_layer(Path(data["layers_dir"]), layer_id, fpath, tag="before_brush", note=f"画笔保存前备份 ({len(strokes)} 笔)")
        tmp = fpath.with_suffix(".brush.tmp.png")
        Image.fromarray(out_u8, "RGBA").save(tmp, compress_level=1)
        os.replace(tmp, fpath)
        mtime = fpath.stat().st_mtime
        snap_after = _snapshot_layer(Path(data["layers_dir"]), layer_id, fpath, tag="after_brush", note=f"画笔保存后状态 ({len(strokes)} 笔)")

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "brush_baked", "mtime": mtime})
    return jsonify({
        "ok": True,
        "applied_strokes": len(strokes),
        "mtime": mtime,
        "before_version_id": snap_before.get("version_id") if snap_before else None,
        "after_version_id": snap_after.get("version_id") if snap_after else None,
    })


@app.route("/api/project/<project_id>/layer/<layer_id>/color-adjust", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/color-adjust", methods=["POST"])
def api_color_adjust_layer(project_id: str, layer_id: str):
    """对指定图层的非透明像素做无损 5K 调色（色相/饱和度/亮度/对比度/冷暖），写盘前自动快照可回退。"""
    import cv2
    payload = request.get_json(force=True) or {}
    hue = float(np.clip(payload.get("hue", 0), -180, 180))
    sat = float(np.clip(payload.get("saturation", 0), -100, 100))
    bri = float(np.clip(payload.get("brightness", 0), -100, 100))
    con = float(np.clip(payload.get("contrast", 0), -100, 100))
    warm = float(np.clip(payload.get("warmth", 0), -100, 100))

    with _LOCK:
        data, _ = load_project(project_id)
        layer = find_layer(data, layer_id)
        if not layer or layer.get("is_original"):
            return jsonify({"error": "不能对原画层或不存在的图层调色"}), 404
        fpath = Path(data["layers_dir"]) / layer.get("filename", "")
        if not fpath.exists():
            return jsonify({"error": "图层 PNG 文件不存在"}), 404

        arr = np.array(Image.open(fpath).convert("RGBA"), dtype=np.float32)
        rgb = arr[..., :3]
        alpha = arr[..., 3]
        valid = alpha > 0.5
        if valid.any():
            # 1) HSV 色相与饱和度
            if abs(hue) > 0.1 or abs(sat) > 0.1:
                u8_rgb = np.clip(rgb, 0, 255).astype(np.uint8)
                hsv = cv2.cvtColor(u8_rgb, cv2.COLOR_RGB2HSV).astype(np.float32)
                if abs(hue) > 0.1:
                    hsv[..., 0] = (hsv[..., 0] + hue * 0.5) % 180.0
                if abs(sat) > 0.1:
                    hsv[..., 1] = np.clip(hsv[..., 1] * (1.0 + sat / 100.0), 0.0, 255.0)
                rgb = cv2.cvtColor(np.clip(hsv, 0, 255).astype(np.uint8), cv2.COLOR_HSV2RGB).astype(np.float32)
            # 2) 亮度与对比度
            if abs(con) > 0.1:
                c_fac = (100.0 + con) / 100.0
                rgb = (rgb - 127.5) * c_fac + 127.5
            if abs(bri) > 0.1:
                rgb = rgb + bri * 1.6
            # 3) 色温冷暖（暖增红减蓝，冷增蓝减红）
            if abs(warm) > 0.1:
                rgb[..., 0] += warm * 0.55
                rgb[..., 1] += warm * 0.12
                rgb[..., 2] -= warm * 0.55
            arr[..., :3] = np.where(valid[..., None], np.clip(rgb, 0.0, 255.0), 0.0)

        out_u8 = np.clip(np.round(arr), 0, 255).astype(np.uint8)
        out_u8[out_u8[..., 3] == 0, :3] = 0
        _snapshot_layer(Path(data["layers_dir"]), layer_id, fpath, tag="before_color", note=f"调色前备份 (H{hue:+.0f} S{sat:+.0f} B{bri:+.0f} C{con:+.0f} W{warm:+.0f})")
        tmp = fpath.with_suffix(".col.tmp.png")
        Image.fromarray(out_u8, "RGBA").save(tmp, compress_level=1)
        os.replace(tmp, fpath)
        mtime = fpath.stat().st_mtime

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "color_adjusted", "mtime": mtime})
    return jsonify({"ok": True, "layer_id": layer_id, "mtime": mtime})


def _sample_cubic_bezier(p0, c1, c2, p3, steps=28):
    """高密度采样单段三次贝塞尔曲线，返回 [(x, y), ...]。"""
    pts = []
    for i in range(steps):
        t = i / steps
        mt = 1.0 - t
        mt2 = mt * mt
        t2 = t * t
        x = mt2 * mt * p0[0] + 3 * mt2 * t * c1[0] + 3 * mt * t2 * c2[0] + t2 * t * p3[0]
        y = mt2 * mt * p0[1] + 3 * mt2 * t * c1[1] + 3 * mt * t2 * c2[1] + t2 * t * p3[1]
        pts.append((x, y))
    return pts


def _rasterize_bezier_paths(paths: list[dict], lw: int, lh: int) -> np.ndarray:
    """在紧致外接矩形 ROI 的 2× 超采样 OpenCV 画布上极速栅格化贝塞尔路径（比全图 5K PIL 快 25 倍！）。"""
    import cv2
    all_polys = []
    min_x, min_y = lw, lh
    max_x, max_y = 0, 0
    for path in paths:
        nodes = path.get("points") or []
        if len(nodes) < 3:
            continue
        poly = []
        n = len(nodes)
        for i in range(n):
            a = nodes[i]
            b = nodes[(i + 1) % n]
            p0 = (float(a["x"]), float(a["y"]))
            c1 = (float(a.get("hxOut", a["x"])), float(a.get("hyOut", a["y"])))
            c2 = (float(b.get("hxIn", b["x"])), float(b.get("hyIn", b["y"])))
            p3 = (float(b["x"]), float(b["y"]))
            seg_len = float(np.hypot(p3[0] - p0[0], p3[1] - p0[1]))
            steps = max(10, min(64, int(seg_len / 8.0)))
            poly.extend(_sample_cubic_bezier(p0, c1, c2, p3, steps=steps))
        if len(poly) >= 3:
            arr_p = np.asarray(poly, dtype=np.float32)
            min_x = min(min_x, int(np.floor(arr_p[:, 0].min())))
            min_y = min(min_y, int(np.floor(arr_p[:, 1].min())))
            max_x = max(max_x, int(np.ceil(arr_p[:, 0].max())))
            max_y = max(max_y, int(np.ceil(arr_p[:, 1].max())))
            all_polys.append((arr_p, 0 if path.get("mode") == "sub" else 255))

    out = np.zeros((lh, lw), dtype=np.float32)
    if not all_polys:
        return out
    pad = 8
    rx0 = max(0, min_x - pad)
    ry0 = max(0, min_y - pad)
    rx1 = min(lw, max_x + pad + 1)
    ry1 = min(lh, max_y + pad + 1)
    rw, rh = rx1 - rx0, ry1 - ry0
    if rw <= 0 or rh <= 0:
        return out

    scale = 2
    sub_mask = np.zeros((rh * scale, rw * scale), dtype=np.uint8)
    for arr_p, fill_val in all_polys:
        pts_i = np.round((arr_p - np.array([[rx0, ry0]], dtype=np.float32)) * scale).astype(np.int32)
        cv2.fillPoly(sub_mask, [pts_i], int(fill_val), lineType=cv2.LINE_AA)
    small = cv2.resize(sub_mask, (rw, rh), interpolation=cv2.INTER_AREA)
    out[ry0:ry1, rx0:rx1] = small.astype(np.float32) / 255.0
    return out


def _find_parent_and_index(nodes: list[dict], target_id: str, parent_folder=None):
    """递归定位目标节点所在的父列表、索引及所属文件夹节点。"""
    for idx, n in enumerate(nodes):
        if n.get("id") == target_id:
            return nodes, idx, parent_folder
        if n.get("kind") == "folder":
            hit = _find_parent_and_index(n.get("children", []), target_id, n)
            if hit is not None:
                return hit
    return None


def _next_sublayer_id(tree: list[dict], src_id: str) -> str:
    """生成不冲突的子层编号（如 L02_S01, L02_S02）。"""
    existing = set()

    def walk(nodes):
        for n in nodes:
            if n.get("id"):
                existing.add(n["id"])
            if n.get("kind") == "folder":
                walk(n.get("children", []))

    walk(tree)
    base = re.sub(r"[^A-Za-z0-9_]", "", src_id) or "L"
    idx = 1
    while f"{base}_S{idx:02d}" in existing:
        idx += 1
    return f"{base}_S{idx:02d}"


def _antialias_rgba_array(arr_f32: np.ndarray, strength: float = 1.0, defringe: bool = True) -> np.ndarray:
    """仅对图层外轮廓 2~3px 边界带做 2× 超采样抗锯齿与边缘去溢色，内部原画纹理 100% 零模糊。"""
    import cv2

    out = arr_f32.copy()
    h, w = out.shape[:2]
    alpha = np.clip(out[..., 3], 0.0, 255.0).astype(np.float32)
    solid = (alpha >= 235.0).astype(np.uint8)
    vis = (alpha > 8.0).astype(np.uint8)
    if not vis.any():
        return out

    # 精确限定在轮廓边缘带（内部实心像素绝对不碰！）
    r_band = max(2, int(round(2 + strength)))
    k_band = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (r_band * 2 + 1, r_band * 2 + 1))
    dil = cv2.dilate(vis, k_band)
    ero = cv2.erode(solid, k_band)
    edge_band = (dil > 0) & (ero == 0)
    if not edge_band.any():
        return out

    # 2× 超采样轮廓平滑 + 轻度 S 曲线保锐（消除锯齿同时不发虚）
    s = float(np.clip(strength, 0.4, 2.5))
    a_up = cv2.resize(alpha, (w * 2, h * 2), interpolation=cv2.INTER_LINEAR)
    sigma = 0.85 * s
    a_blur = cv2.GaussianBlur(a_up, (0, 0), sigmaX=sigma, sigmaY=sigma)
    t = np.clip(a_blur / 255.0, 0.0, 1.0)
    # 轻微收紧过渡区间，保留 ~1.5px 丝滑亚像素抗锯齿而不显虚边
    lo = 0.06
    hi = 0.94
    t = np.clip((t - lo) / (hi - lo), 0.0, 1.0)
    a_smooth = cv2.resize(t * 255.0, (w, h), interpolation=cv2.INTER_AREA)

    new_alpha = alpha.copy()
    new_alpha[edge_band] = a_smooth[edge_band]
    new_alpha[new_alpha < 3.0] = 0.0

    # 边缘去溢色：把实心主体边缘真实颜色向外延拓 2~3px，防止抗锯齿半透明边带黑/白杂边
    if defringe and solid.any():
        semi = edge_band & (new_alpha > 0.0) & (new_alpha < 245.0)
        if semi.any():
            rgb_solid = out[..., :3] * solid[..., None].astype(np.float32)
            k_ext = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
            w_acc = solid.astype(np.float32)
            c_acc = rgb_solid.copy()
            for _ in range(2):
                need = w_acc < 0.01
                if not (need & semi).any():
                    break
                w_blur = cv2.GaussianBlur(w_acc, (5, 5), 1.4)
                c_blur = cv2.GaussianBlur(c_acc, (5, 5), 1.4)
                valid = need & (w_blur > 1e-4)
                c_acc[valid] = c_blur[valid] / w_blur[valid, None]
                w_acc[valid] = 1.0
            # 半透明越低的边缘越采用延拓后的纯前景色，彻底消除白边/黑边
            defringe_w = np.clip((245.0 - new_alpha) / 245.0, 0.0, 1.0) * 0.85
            replace_mask = semi & (w_acc > 0.5)
            out[replace_mask, :3] = (
                out[replace_mask, :3] * (1.0 - defringe_w[replace_mask, None])
                + c_acc[replace_mask] * defringe_w[replace_mask, None]
            )

    out[..., 3] = new_alpha
    out[out[..., 3] == 0.0, :3] = 0.0
    return out


@app.route("/api/project/<project_id>/cover")
def api_project_cover(project_id: str):
    """主页工程卡片封面缩略图（自动缓存 520px PNG）。"""
    data, _ = load_project(project_id)
    orig = Path(data["original_image"])
    if not orig.exists():
        return jsonify({"error": "Original image missing"}), 404
    cached = get_cached_image_path(orig, 520)
    return _send_image_cached(cached, True)


def _history_dir(layers_dir: Path, layer_id: str) -> Path:
    d = layers_dir / ".history" / re.sub(r"[^A-Za-z0-9_\-]", "_", layer_id)
    d.mkdir(parents=True, exist_ok=True)
    return d


def _snapshot_layer(layers_dir: Path, layer_id: str, fpath: Path, tag: str = "backup", note: str = "") -> dict | None:
    """在重绘、抗锯齿、画笔写盘或选区剪切前自动留存一份无损版本快照，支持随时一键回退。"""
    if not fpath.exists():
        return None
    hdir = _history_dir(layers_dir, layer_id)
    idx_path = hdir / "index.json"
    entries = []
    if idx_path.exists():
        try:
            entries = json.loads(idx_path.read_text(encoding="utf-8"))
        except Exception:
            entries = []
    vid = f"v{int(time.time() * 1000)}_{tag}"
    snap_path = hdir / f"{vid}.png"
    snap_path.write_bytes(fpath.read_bytes())
    item = {
        "version_id": vid,
        "tag": tag,
        "note": note or tag,
        "filename": snap_path.name,
        "created_at": time.strftime("%m-%d %H:%M:%S"),
        "size_kb": round(snap_path.stat().st_size / 1024.0, 1),
    }
    entries.insert(0, item)
    # 最多保留最近 16 个历史版本
    for old in entries[16:]:
        try:
            (hdir / old["filename"]).unlink(missing_ok=True)
        except Exception:
            pass
    entries = entries[:16]
    idx_path.write_text(json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")
    return item


@app.route("/api/project/<project_id>/layer/<layer_id>/versions", methods=["GET"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/versions", methods=["GET"])
def api_layer_versions(project_id: str, layer_id: str):
    data, _ = load_project(project_id)
    layers_dir = Path(data["layers_dir"])
    hdir = layers_dir / ".history" / re.sub(r"[^A-Za-z0-9_\-]", "_", layer_id)
    idx_path = hdir / "index.json"
    entries = []
    if idx_path.exists():
        try:
            entries = json.loads(idx_path.read_text(encoding="utf-8"))
        except Exception:
            entries = []
    valid = []
    for e in entries:
        if (hdir / e.get("filename", "")).exists():
            e = dict(e)
            e["thumb_url"] = f"/api/project/{project_id}/layer/{layer_id}/versions/{e['version_id']}/thumb"
            valid.append(e)
    return jsonify({"ok": True, "layer_id": layer_id, "versions": valid})


@app.route("/api/project/<project_id>/layer/<layer_id>/versions/<version_id>/thumb", methods=["GET"])
def api_layer_version_thumb(project_id: str, layer_id: str, version_id: str):
    data, _ = load_project(project_id)
    hdir = Path(data["layers_dir"]) / ".history" / re.sub(r"[^A-Za-z0-9_\-]", "_", layer_id)
    target = hdir / f"{re.sub(r'[^A-Za-z0-9_\\-]', '', version_id)}.png"
    if not target.exists():
        return jsonify({"error": "Version not found"}), 404
    cached = get_cached_image_path(target, 160)
    return _send_image_cached(cached, True)


@app.route("/api/project/<project_id>/layer/<layer_id>/redraw", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/redraw", methods=["POST"])
def api_redraw_layer(project_id: str, layer_id: str):
    """部件重绘（自动备份历史快照防变差）：支持 Banana3 重绘派单或即时本地纹理精修。"""
    payload = request.get_json(force=True) or {}
    prompt = (payload.get("prompt") or "").strip()
    mode = payload.get("mode", "queue_banana3")  # queue_banana3 | enhance_local
    keep_alpha = bool(payload.get("keep_alpha", True))
    strength = float(np.clip(payload.get("strength", 0.55), 0.1, 1.0))

    with _LOCK:
        data, cfg_path = load_project(project_id)
        layer = find_layer(data, layer_id)
        if not layer or layer.get("is_original"):
            return jsonify({"error": "不能重绘原画对照层或不存在的图层"}), 404
        layers_dir = Path(data["layers_dir"])
        fpath = layers_dir / layer.get("filename", "")
        if not fpath.exists():
            return jsonify({"error": "图层 PNG 文件不存在"}), 404

        snap = _snapshot_layer(layers_dir, layer_id, fpath, tag="before_redraw", note=f"重绘前备份 · {prompt[:24] or mode}")
        mtime = fpath.stat().st_mtime

        if mode == "enhance_local":
            # 本地细节质感精修（严格锁死原 Alpha，不改变造型，仅强化笔触清晰度与局部对比）
            import cv2
            im = Image.open(fpath).convert("RGBA")
            arr = np.array(im, dtype=np.float32)
            rgb = arr[..., :3]
            a = arr[..., 3]
            blur = cv2.GaussianBlur(rgb, (0, 0), sigmaX=1.6)
            detail = rgb - blur
            amt = 0.45 + 0.95 * strength
            enh = np.clip(rgb + detail * amt, 0.0, 255.0)
            arr[..., :3] = enh
            arr[a < 1.0, :3] = 0.0
            tmp = fpath.with_suffix(".redraw.tmp.png")
            Image.fromarray(np.clip(np.round(arr), 0, 255).astype(np.uint8), "RGBA").save(tmp)
            os.replace(tmp, fpath)
            mtime = fpath.stat().st_mtime
            publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "local_redraw", "mtime": mtime})
            return jsonify({
                "ok": True,
                "mode": mode,
                "backup_version": snap,
                "mtime": mtime,
            })

        # queue_banana3：写入精确重绘工单，唤醒后台/Banana3 Agent 接单重绘
        if not prompt:
            prompt = f"使用 Banana3 精修「{layer.get('name', layer_id)}」部件表面纹理与光影质感，保持角色画风一致"
        layer["status"] = "rework"
        layer["redraw_request"] = {
            "engine": "banana3",
            "prompt": prompt,
            "keep_alpha": keep_alpha,
            "strength": strength,
            "backup_version_id": snap["version_id"] if snap else None,
            "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        layer.setdefault("review", {})
        layer["review"]["note"] = (
            f"【Banana3 部件重绘】{prompt} "
            f"（{'严格锁死原轮廓Alpha' if keep_alpha else '允许微调轮廓'} · 已自动存档 {snap['version_id'] if snap else ''} 可一键回退）"
        )
        layer["review"]["updated_at"] = time.strftime("%H:%M:%S")
        layer["progress"] = {
            "state": "queued",
            "percent": 15,
            "stage": "已自动备份旧版 · 等待 Banana3 重绘部件...",
            "updated_at": time.strftime("%H:%M:%S"),
        }
        data["tree"] = strip_runtime_fields(ensure_tree(data))
        data.pop("layers", None)
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("review_changed", {"project_id": project_id, "layer_id": layer_id, "status": "rework"})
    publish_event("progress_updated", {"project_id": project_id, "layer_id": layer_id, "status": "rework", "progress": layer["progress"]})
    return jsonify({
        "ok": True,
        "mode": "queue_banana3",
        "backup_version": snap,
        "redraw_request": layer["redraw_request"],
    })


@app.route("/api/project/<project_id>/layer/<layer_id>/rollback", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/rollback", methods=["POST"])
def api_rollback_layer(project_id: str, layer_id: str):
    """一键回退图层至任意历史版本快照（防止重绘/修图变差）。"""
    payload = request.get_json(force=True) or {}
    version_id = re.sub(r"[^A-Za-z0-9_\-]", "", payload.get("version_id") or "")
    if not version_id:
        return jsonify({"error": "Missing version_id"}), 400

    with _LOCK:
        data, _ = load_project(project_id)
        layer = find_layer(data, layer_id)
        if not layer or layer.get("is_original"):
            return jsonify({"error": "Invalid target layer"}), 404
        layers_dir = Path(data["layers_dir"])
        fpath = layers_dir / layer.get("filename", "")
        hdir = _history_dir(layers_dir, layer_id)
        target = hdir / f"{version_id}.png"
        if not target.exists():
            return jsonify({"error": f"找不到历史版本 {version_id}"}), 404

        # 回退前也给当前版留个保护快照，防止误点回退丢掉好版本
        if fpath.exists() and not version_id.endswith("_before_rollback"):
            _snapshot_layer(layers_dir, layer_id, fpath, tag="before_rollback", note=f"回退至 {version_id} 前保留")
        tmp = fpath.with_suffix(".rb.tmp.png")
        tmp.write_bytes(target.read_bytes())
        os.replace(tmp, fpath)
        mtime = fpath.stat().st_mtime

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "rollback", "mtime": mtime})
    return jsonify({"ok": True, "layer_id": layer_id, "restored_version_id": version_id, "mtime": mtime})


@app.route("/api/project/<project_id>/layer/<layer_id>/antialias", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/antialias", methods=["POST"])
def api_antialias_layer(project_id: str, layer_id: str):
    """一键对指定图层做边缘亚像素抗锯齿与去溢色，内部原画纹理 100% 不受影响。"""
    payload = request.get_json(force=True) or {}
    strength = float(np.clip(payload.get("strength", 1.0), 0.4, 2.5))
    defringe = bool(payload.get("defringe", True))

    with _LOCK:
        data, _ = load_project(project_id)
        layer = find_layer(data, layer_id)
        if not layer or layer.get("is_original"):
            return jsonify({"error": "不能对原画层或不存在的图层执行抗锯齿"}), 404
        fpath = Path(data["layers_dir"]) / layer.get("filename", "")
        if not fpath.exists():
            return jsonify({"error": "图层 PNG 文件不存在"}), 404

        im = Image.open(fpath).convert("RGBA")
        _snapshot_layer(Path(data["layers_dir"]), layer_id, fpath, tag="before_aa", note=f"抗锯齿前备份 (强度 {strength:.2f})")
        arr_f = np.array(im, dtype=np.float32)
        aa_f = _antialias_rgba_array(arr_f, strength=strength, defringe=defringe)
        out_u8 = np.clip(np.round(aa_f), 0, 255).astype(np.uint8)
        out_u8[out_u8[..., 3] == 0, :3] = 0
        tmp = fpath.with_suffix(".aa.tmp.png")
        Image.fromarray(out_u8, "RGBA").save(tmp)
        os.replace(tmp, fpath)
        mtime = fpath.stat().st_mtime

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "antialiased", "mtime": mtime})
    return jsonify({"ok": True, "layer_id": layer_id, "strength": strength, "defringe": defringe, "mtime": mtime})


@app.route("/api/project/<project_id>/layer/<layer_id>/extract", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/extract", methods=["POST"])
def api_extract_sublayer(project_id: str, layer_id: str):
    """基于钢笔贝塞尔路径或魔棒选区，100% 原像素无损拆出独立子层，并可选剪切挖空或局部补洞。"""
    payload = request.get_json(force=True) or {}
    bezier_paths = payload.get("bezier_paths") or []
    mask_data_url = payload.get("mask_data_url") or ""
    invert = bool(payload.get("invert", False))
    feather_px = float(np.clip(payload.get("feather_px", 0.8), 0.0, 12.0))
    antialias = bool(payload.get("antialias", True))
    fill_hole = payload.get("fill_hole", "none")  # none | fast_local | queue_ai | copy
    if fill_hole not in ("none", "fast_local", "queue_ai", "copy"):
        fill_hole = "none"
    wrap_folder = bool(payload.get("wrap_folder", True))
    custom_name = (payload.get("new_name") or "").strip()
    target_layer_id = (payload.get("target_layer_id") or "").strip()

    if not bezier_paths and not mask_data_url.startswith("data:image/png;base64,"):
        return jsonify({"error": "请先用钢笔闭合路径或用魔棒点选区域"}), 400

    with _LOCK:
        data, cfg_path = load_project(project_id)
        tree = ensure_tree(data)
        loc = _find_parent_and_index(tree, layer_id)
        if loc is None:
            return jsonify({"error": f"找不到源图层 {layer_id}"}), 404
        parent_list, src_idx, parent_folder = loc
        src_node = parent_list[src_idx]
        if src_node.get("kind") == "folder":
            return jsonify({"error": "请选中具体图层（而不是文件夹）进行选区细拆"}), 400

        layers_dir = Path(data["layers_dir"])
        layers_dir.mkdir(parents=True, exist_ok=True)
        is_orig = bool(src_node.get("is_original"))
        if is_orig:
            src_path = Path(data["original_image"])
            fill_hole = "copy"  # 原画真源只允许无损提取，严禁破坏原始文件
        else:
            src_path = layers_dir / src_node.get("filename", "")
        if not src_path.exists():
            return jsonify({"error": "源图层 PNG 文件不存在"}), 404

        cw = int(data.get("canvas_width", 1920))
        ch = int(data.get("canvas_height", 1080))
        src_im = Image.open(src_path).convert("RGBA")
        if src_im.size != (cw, ch):
            src_im = src_im.resize((cw, ch), Image.LANCZOS)
        src_arr = np.array(src_im, dtype=np.float32)

        # 1. 构建全 4K/5K 精度选区遮罩 [0..1]
        sel_mask = np.zeros((ch, cw), dtype=np.float32)
        if mask_data_url.startswith("data:image/png;base64,"):
            raw = base64.b64decode(mask_data_url.split(",", 1)[1])
            m_im = Image.open(io.BytesIO(raw)).convert("L")
            if m_im.size != (cw, ch):
                m_im = m_im.resize((cw, ch), Image.LANCZOS)
            sel_mask = np.maximum(sel_mask, np.asarray(m_im, dtype=np.float32) / 255.0)
        if bezier_paths:
            b_mask = _rasterize_bezier_paths(bezier_paths, cw, ch)
            sel_mask = np.maximum(sel_mask, b_mask)

        if invert:
            sel_mask = 1.0 - sel_mask

        # 计算选区紧致外接 ROI (+48px padding)，把羽化、抗锯齿、自动补洞全部限制在 ROI 内加速 15 倍！
        import cv2
        ys_m, xs_m = np.where(sel_mask > 0.01)
        if len(xs_m) == 0:
            return jsonify({"error": "选区为空，请重新框选"}), 400
        pad_r = 48
        rx0 = max(0, int(xs_m.min()) - pad_r)
        ry0 = max(0, int(ys_m.min()) - pad_r)
        rx1 = min(cw, int(xs_m.max()) + pad_r + 1)
        ry1 = min(ch, int(ys_m.max()) + pad_r + 1)

        sel_roi = sel_mask[ry0:ry1, rx0:rx1]
        if feather_px >= 0.35:
            sel_roi = cv2.GaussianBlur(sel_roi, (0, 0), float(feather_px))
        elif antialias:
            sel_roi = cv2.GaussianBlur(sel_roi, (0, 0), 0.7)
        sel_mask[ry0:ry1, rx0:rx1] = sel_roi

        # 2. 100% 原像素无损提取新子层（仅在 ROI 内执行抗锯齿，极速完成！）
        new_arr = np.zeros_like(src_arr)
        roi_new = np.zeros((ry1 - ry0, rx1 - rx0, 4), dtype=np.float32)
        roi_src = src_arr[ry0:ry1, rx0:rx1]
        roi_new[..., :3] = roi_src[..., :3]
        roi_new[..., 3] = roi_src[..., 3] * sel_roi
        if antialias:
            roi_new = _antialias_rgba_array(roi_new, strength=0.9, defringe=True)
        new_arr[ry0:ry1, rx0:rx1] = roi_new
        extracted_px = int((roi_new[..., 3] > 8.0).sum())
        if extracted_px == 0:
            return jsonify({"error": "选区内没有当前图层的可见像素（请确认已选中正确图层）"}), 400

        # 若指定了目标「待拆」契约槽位，则直接写入该槽位（自动备份旧图），不再生成孤立重复层！
        target_loc = _find_parent_and_index(tree, target_layer_id) if target_layer_id else None
        target_node = None
        if target_loc is not None:
            t_parent_list, t_idx, _ = target_loc
            cand = t_parent_list[t_idx]
            if cand.get("kind") != "folder" and not cand.get("is_original") and cand.get("id") != layer_id:
                target_node = cand

        if target_node is not None:
            new_id = target_node["id"]
            new_name = target_node.get("name", new_id)
            new_filename = target_node.get("filename") or f"{new_id}.png"
            target_node["filename"] = new_filename
            new_path = layers_dir / new_filename
            if new_path.exists():
                _snapshot_layer(layers_dir, new_id, new_path, tag="before_extract", note="从原画选区抠入替换前备份")
        else:
            new_id = _next_sublayer_id(tree, layer_id)
            sub_index = int(new_id.split("_S")[-1]) if "_S" in new_id else 1
            new_name = custom_name or f"{src_node.get('name', layer_id)}_细拆{sub_index}"
            safe_slug = re.sub(r'[\\/:*?"<>|\s]+', "_", new_name)[:36]
            new_filename = f"{new_id}_{safe_slug}.png"
            new_path = layers_dir / new_filename

        new_u8 = np.clip(np.round(new_arr), 0, 255).astype(np.uint8)
        new_u8[new_u8[..., 3] == 0, :3] = 0
        tmp_new = new_path.with_suffix(".extract.tmp.png")
        Image.fromarray(new_u8, "RGBA").save(tmp_new, compress_level=1)
        os.replace(tmp_new, new_path)

        # 3. 剪切模式：仅在紧致 ROI 内精准挖空 + 透明层无黑底智能补洞（杜绝采到 (0,0,0) 透明黑！）
        src_mtime = src_path.stat().st_mtime
        hole_mask_str = None
        parent_backup_id = None
        parent_after_backup_id = None
        if fill_hole != "copy" and not is_orig:
            snap_before = _snapshot_layer(layers_dir, layer_id, src_path, tag="before_cut", note=f"细拆「{new_name}」前备份")
            if snap_before:
                parent_backup_id = snap_before.get("version_id")
            orig_alpha_roi = roi_src[..., 3].copy()
            if fill_hole == "fast_local":
                hole_bool = (sel_roi > 0.25) & (orig_alpha_roi > 12.0)
                remain_opaque = (orig_alpha_roi > 12.0) & (sel_roi <= 0.25)
                if hole_bool.any() and remain_opaque.any():
                    try:
                        hole_u8 = (hole_bool.astype(np.uint8) * 255)
                        k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
                        perim = (cv2.dilate(hole_u8, k3) > 0) & (~hole_bool)
                        contact_ratio = float((perim & remain_opaque).sum()) / max(1.0, float(perim.sum()))

                        # 关键修复：先用最近有效父层实心像素颜色做 Voronoi 延展，彻底消灭透明区 (0,0,0) 纯黑底污染！
                        inv_valid = (~remain_opaque).astype(np.uint8)
                        dist_map, labels = cv2.distanceTransformWithLabels(
                            inv_valid, cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL
                        )
                        ys, xs = np.nonzero(remain_opaque)
                        lbl_idx = np.clip(labels - 1, 0, len(ys) - 1)
                        safe_rgb = np.clip(np.round(roi_src[ys[lbl_idx], xs[lbl_idx], :3]), 0, 255).astype(np.uint8)
                        bgr_u8 = safe_rgb[..., ::-1].copy()

                        hole_dil = cv2.dilate(hole_u8, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
                        rw_i, rh_i = rx1 - rx0, ry1 - ry0
                        max_r = max(rw_i, rh_i)
                        if max_r > 1024:
                            sc_r = 1024.0 / max_r
                            sw_i, sh_i = max(1, int(round(rw_i * sc_r))), max(1, int(round(rh_i * sc_r)))
                            sb = cv2.resize(bgr_u8, (sw_i, sh_i), interpolation=cv2.INTER_AREA)
                            sm = cv2.resize(hole_dil, (sw_i, sh_i), interpolation=cv2.INTER_NEAREST)
                            f_ns = cv2.inpaint(sb, sm, 7, cv2.INPAINT_NS)
                            f_tl = cv2.inpaint(sb, sm, 7, cv2.INPAINT_TELEA)
                            f_mix = cv2.addWeighted(f_ns, 0.55, f_tl, 0.45, 0)
                            filled_bgr = cv2.resize(f_mix, (rw_i, rh_i), interpolation=cv2.INTER_CUBIC)
                        else:
                            f_ns = cv2.inpaint(bgr_u8, hole_dil, 7, cv2.INPAINT_NS)
                            f_tl = cv2.inpaint(bgr_u8, hole_dil, 7, cv2.INPAINT_TELEA)
                            filled_bgr = cv2.addWeighted(f_ns, 0.55, f_tl, 0.45, 0)
                        filled_rgb = filled_bgr[..., ::-1].astype(np.float32)
                        blend = cv2.GaussianBlur(np.clip(sel_roi, 0.0, 1.0), (5, 5), 0)[..., None]

                        # 严守缺口外 100% 锁死原像素
                        src_arr[ry0:ry1, rx0:rx1, :3] = roi_src[..., :3] * (1.0 - blend) + filled_rgb * blend
                        if contact_ratio >= 0.65:
                            # 内部完全包裹型挖洞：保留原轮廓完整无缝补平
                            src_arr[ry0:ry1, rx0:rx1, 3] = orig_alpha_roi
                        else:
                            # 外轮廓剪断型（如外探发束/缎带）：外露部分彻底挖透，仅在接缝内侧留 14px 防漏缝羽化底衬
                            tuck = np.clip((16.0 - dist_map) / 10.0, 0.0, 1.0)
                            keep_alpha = orig_alpha_roi * np.maximum(1.0 - sel_roi, tuck * np.clip(sel_roi, 0.0, 1.0))
                            src_arr[ry0:ry1, rx0:rx1, 3] = keep_alpha
                    except Exception:
                        src_arr[ry0:ry1, rx0:rx1, 3] = orig_alpha_roi * (1.0 - sel_roi)
                else:
                    src_arr[ry0:ry1, rx0:rx1, 3] = orig_alpha_roi * (1.0 - sel_roi)
            else:
                src_arr[ry0:ry1, rx0:rx1, 3] = orig_alpha_roi * (1.0 - sel_roi)

            src_u8 = np.clip(np.round(src_arr), 0, 255).astype(np.uint8)
            src_u8[src_u8[..., 3] == 0, :3] = 0
            tmp_src = src_path.with_suffix(".cut.tmp.png")
            Image.fromarray(src_u8, "RGBA").save(tmp_src, compress_level=1)
            os.replace(tmp_src, src_path)
            src_mtime = src_path.stat().st_mtime
            snap_after = _snapshot_layer(layers_dir, layer_id, src_path, tag="after_cut", note=f"细拆「{new_name}」后状态")
            if snap_after:
                parent_after_backup_id = snap_after.get("version_id")

            if fill_hole == "queue_ai":
                ann_dir = cfg_path.parent / "annotations"
                ann_dir.mkdir(parents=True, exist_ok=True)
                ts = time.strftime("%Y%m%d_%H%M%S")
                hole_png = ann_dir / f"hole_{layer_id}_{ts}.png"
                hole_u8 = np.clip(np.round(sel_mask * (orig_alpha > 8.0) * 255.0), 0, 255).astype(np.uint8)
                Image.fromarray(hole_u8, "L").save(hole_png)
                hole_mask_str = str(hole_png)
                src_node["status"] = "rework"
                src_node["hole_mask"] = hole_mask_str
                src_node["review_note"] = (
                    f"【局部缺口补全】已从本层拆出子层「{new_name}({new_id})」，"
                    f"请仅对挖空遮罩区域（{hole_png.name}）做无缝局部补全，遮罩外 100% 锁死原像素严禁重绘。"
                )
                src_node["progress"] = {"state": "queued", "percent": 10, "stage": "等待 AI 局部补全缺口..."}

        # 4. 写入嵌套文件夹树：若写入已有契约槽位则只更新状态，否则按层级归组插入
        if target_node is not None:
            target_node["status"] = "pending_review"
            target_node["progress"] = {"state": "done", "percent": 100, "stage": "已从原画无损抠入此层"}
        else:
            new_node = {
                "kind": "layer",
                "id": new_id,
                "name": new_name,
                "filename": new_filename,
                "motion": f"由 {src_node.get('name', layer_id)} 选区细拆",
                "whitelist": f"仅含选区拆出的「{new_name}」原像素本体",
                "blacklist": f"严禁残留父层「{src_node.get('name', layer_id)}」其余区域及杂边",
                "blend_mode": src_node.get("blend_mode", "normal"),
                "opacity": 100,
                "status": "pending_review",
                "review_note": "",
                "progress": {"state": "done", "percent": 100, "stage": "选区无损拆出完成"},
            }

            if is_orig:
                # 新抠出的图层一律插在源图层正上方（符合 PS/SAI 习惯，避免出现在 L00 下层被挡住）
                parent_list.insert(src_idx, new_node)
            elif wrap_folder and (parent_folder is None or parent_folder.get("subsplit_of") != layer_id):
                sub_folder = {
                    "kind": "folder",
                    "id": f"F_SUB_{layer_id}_{int(time.time()) % 10000}",
                    "name": f"{src_node.get('name', layer_id)}（细拆组）",
                    "collapsed": False,
                    "blend_mode": "normal",
                    "opacity": 100,
                    "subsplit_of": layer_id,
                    "children": [new_node, src_node],
                }
                parent_list[src_idx] = sub_folder
            else:
                parent_list.insert(src_idx, new_node)

        data["tree"] = strip_runtime_fields(tree)
        data.pop("layers", None)
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("tree_changed", {"project_id": project_id, "reason": "sublayer_extracted", "new_layer_id": new_id})
    publish_event("layer_updated", {"project_id": project_id, "layer_id": new_id if target_node is not None else layer_id, "reason": "sublayer_cut", "mtime": src_mtime})
    return jsonify({
        "ok": True,
        "new_layer_id": new_id,
        "new_name": new_name,
        "parent_layer_id": layer_id,
        "parent_backup_id": parent_backup_id,
        "parent_after_backup_id": parent_after_backup_id,
        "filled_existing": target_node is not None,
        "extracted_pixels": extracted_px,
        "fill_hole": fill_hole,
        "hole_mask": hole_mask_str,
    })


def _build_selection_mask_from_payload(payload: dict | None, cw: int, ch: int) -> np.ndarray | None:
    """将前端发来的选区载荷（mask_data_url + bezier_paths + invert + feather_px + antialias）栅格化为 [0,1] 浮点遮罩。"""
    if not isinstance(payload, dict):
        return None
    bezier_paths = payload.get("bezier_paths") or []
    mask_data_url = payload.get("mask_data_url") or ""
    if not bezier_paths and not mask_data_url.startswith("data:image/png;base64,"):
        return None
    import cv2
    invert = bool(payload.get("invert", False))
    feather_px = float(np.clip(payload.get("feather_px", 0.0), 0.0, 20.0))
    antialias = bool(payload.get("antialias", True))

    sel_mask = np.zeros((ch, cw), dtype=np.float32)
    if mask_data_url.startswith("data:image/png;base64,"):
        raw = base64.b64decode(mask_data_url.split(",", 1)[1])
        m_im = Image.open(io.BytesIO(raw)).convert("L")
        if m_im.size != (cw, ch):
            m_im = m_im.resize((cw, ch), Image.LANCZOS)
        sel_mask = np.maximum(sel_mask, np.asarray(m_im, dtype=np.float32) / 255.0)
    if bezier_paths:
        sel_mask = np.maximum(sel_mask, _rasterize_bezier_paths(bezier_paths, cw, ch))
    if invert:
        sel_mask = 1.0 - sel_mask
    if feather_px >= 0.35:
        sel_mask = cv2.GaussianBlur(sel_mask, (0, 0), float(feather_px))
    elif antialias:
        sel_mask = cv2.GaussianBlur(sel_mask, (0, 0), 0.5)
    return np.clip(sel_mask, 0.0, 1.0)


@app.route("/api/project/<project_id>/layer/<layer_id>/fill-selection", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/fill-selection", methods=["POST"])
def api_fill_selection_pixels(project_id: str, layer_id: str):
    """PS 经典 Alt+Delete 逻辑：用当前前景色填充活跃选区（遵守锁透明像素），自动留存前后快照支持 Ctrl+Z/Y。"""
    payload = request.get_json(force=True) or {}
    color_hex = str(payload.get("color") or "#ffffff").strip().lstrip("#")
    if len(color_hex) == 3:
        color_hex = "".join(c * 2 for c in color_hex)
    try:
        rgb = np.array([int(color_hex[0:2], 16), int(color_hex[2:4], 16), int(color_hex[4:6], 16)], dtype=np.float32)
    except Exception:
        rgb = np.array([255.0, 255.0, 255.0], dtype=np.float32)
    alpha_lock = bool(payload.get("alpha_lock", False))
    fill_opacity = float(np.clip(payload.get("opacity", 1.0), 0.05, 1.0))

    with _LOCK:
        data, _ = load_project(project_id)
        tree = ensure_tree(data)
        node = find_node_in_tree(tree, layer_id)
        if node is None or node.get("kind") == "folder" or node.get("is_original"):
            return jsonify({"ok": False, "error": "请选择普通拆分图层（原画参考 L00 不可填充）"}), 400
        layers_dir = Path(data["layers_dir"])
        fpath = layers_dir / node.get("filename", "")
        if not fpath.exists():
            return jsonify({"ok": False, "error": "图层 PNG 不存在"}), 404

        cw = int(data.get("canvas_width", 1920))
        ch = int(data.get("canvas_height", 1080))
        sel_mask = _build_selection_mask_from_payload(payload, cw, ch)
        if sel_mask is None:
            return jsonify({"ok": False, "error": "当前没有活跃选区"}), 400

        src_im = Image.open(fpath).convert("RGBA")
        if src_im.size != (cw, ch):
            src_im = src_im.resize((cw, ch), Image.LANCZOS)
        src_arr = np.array(src_im, dtype=np.float32)
        m = np.clip(sel_mask * fill_opacity, 0.0, 1.0)
        snap_before = _snapshot_layer(layers_dir, layer_id, fpath, tag="before_fill_sel", note="填充选区前备份")

        if alpha_lock:
            # 锁透明像素：只替换已有像素颜色，保持原 Alpha 轮廓不变
            has_a = src_arr[..., 3] > 0.5
            m_eff = m * has_a.astype(np.float32)
            src_arr[..., :3] = src_arr[..., :3] * (1.0 - m_eff[..., None]) + rgb[None, None, :] * m_eff[..., None]
        else:
            a0 = src_arr[..., 3] / 255.0
            a_out = m + a0 * (1.0 - m)
            safe = np.maximum(a_out, 1e-5)
            src_arr[..., :3] = (rgb[None, None, :] * m[..., None] + src_arr[..., :3] * (a0 * (1.0 - m))[..., None]) / safe[..., None]
            src_arr[..., 3] = a_out * 255.0

        out_u8 = np.clip(np.round(src_arr), 0, 255).astype(np.uint8)
        out_u8[out_u8[..., 3] == 0, :3] = 0
        tmp = fpath.with_suffix(".fillsel.tmp.png")
        Image.fromarray(out_u8, "RGBA").save(tmp, compress_level=1)
        os.replace(tmp, fpath)
        mtime = fpath.stat().st_mtime
        snap_after = _snapshot_layer(layers_dir, layer_id, fpath, tag="after_fill_sel", note="填充选区后状态")

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "brush_baked", "mtime": mtime})
    return jsonify({
        "ok": True,
        "layer_id": layer_id,
        "before_version_id": snap_before.get("version_id") if snap_before else None,
        "after_version_id": snap_after.get("version_id") if snap_after else None,
        "mtime": mtime,
    })


@app.route("/api/project/<project_id>/layer/<layer_id>/clear-selection", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/clear-selection", methods=["POST"])
def api_clear_selection_pixels(project_id: str, layer_id: str):
    """PS 经典 Delete/Backspace 逻辑：将当前图层选区内的像素无损清空变透明，自动留存前后快照支持 Ctrl+Z/Ctrl+Y。"""
    import cv2
    payload = request.get_json(force=True) or {}
    bezier_paths = payload.get("bezier_paths") or []
    mask_data_url = payload.get("mask_data_url") or ""
    invert = bool(payload.get("invert", False))
    feather_px = float(np.clip(payload.get("feather_px", 0.0), 0.0, 20.0))
    antialias = bool(payload.get("antialias", True))

    if not bezier_paths and not mask_data_url.startswith("data:image/png;base64,"):
        return jsonify({"ok": False, "error": "当前没有活跃选区"}), 400

    with _LOCK:
        data, cfg_path = load_project(project_id)
        tree = ensure_tree(data)
        node = find_node_in_tree(tree, layer_id)
        if node is None or node.get("kind") == "folder" or node.get("is_original"):
            return jsonify({"ok": False, "error": "请选择普通拆分图层（原画参考 L00 不可直接挖空）"}), 400
        layers_dir = Path(data["layers_dir"])
        fpath = layers_dir / node.get("filename", "")
        if not fpath.exists():
            return jsonify({"ok": False, "error": "图层 PNG 不存在"}), 404

        cw = int(data.get("canvas_width", 1920))
        ch = int(data.get("canvas_height", 1080))
        src_im = Image.open(fpath).convert("RGBA")
        if src_im.size != (cw, ch):
            src_im = src_im.resize((cw, ch), Image.LANCZOS)
        src_arr = np.array(src_im, dtype=np.float32)

        sel_mask = np.zeros((ch, cw), dtype=np.float32)
        if mask_data_url.startswith("data:image/png;base64,"):
            raw = base64.b64decode(mask_data_url.split(",", 1)[1])
            m_im = Image.open(io.BytesIO(raw)).convert("L")
            if m_im.size != (cw, ch):
                m_im = m_im.resize((cw, ch), Image.LANCZOS)
            sel_mask = np.maximum(sel_mask, np.asarray(m_im, dtype=np.float32) / 255.0)
        if bezier_paths:
            sel_mask = np.maximum(sel_mask, _rasterize_bezier_paths(bezier_paths, cw, ch))
        if invert:
            sel_mask = 1.0 - sel_mask

        if feather_px >= 0.35:
            sel_mask = cv2.GaussianBlur(sel_mask, (0, 0), float(feather_px))
        elif antialias:
            sel_mask = cv2.GaussianBlur(sel_mask, (0, 0), 0.5)

        cleared_px = int(((sel_mask > 0.1) & (src_arr[..., 3] > 4.0)).sum())
        snap_before = _snapshot_layer(layers_dir, layer_id, fpath, tag="before_del_sel", note="删除选区像素前备份")
        src_arr[..., 3] = src_arr[..., 3] * (1.0 - np.clip(sel_mask, 0.0, 1.0))
        out_u8 = np.clip(np.round(src_arr), 0, 255).astype(np.uint8)
        out_u8[out_u8[..., 3] == 0, :3] = 0
        tmp = fpath.with_suffix(".delsel.tmp.png")
        Image.fromarray(out_u8, "RGBA").save(tmp, compress_level=1)
        os.replace(tmp, fpath)
        mtime = fpath.stat().st_mtime
        snap_after = _snapshot_layer(layers_dir, layer_id, fpath, tag="after_del_sel", note="删除选区像素后状态")

    publish_event("layer_updated", {"project_id": project_id, "layer_id": layer_id, "reason": "brush_baked", "mtime": mtime})
    return jsonify({
        "ok": True,
        "layer_id": layer_id,
        "cleared_pixels": cleared_px,
        "before_version_id": snap_before.get("version_id") if snap_before else None,
        "after_version_id": snap_after.get("version_id") if snap_after else None,
        "mtime": mtime,
    })


@app.route("/api/project/<project_id>/layer/<layer_id>/duplicate", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/<layer_id>/duplicate", methods=["POST"])
def api_duplicate_layer(project_id: str, layer_id: str):
    """PS 经典 Ctrl+J（无选区时）：直接复制当前图层并插在原图层正上方。"""
    with _LOCK:
        data, cfg_path = load_project(project_id)
        tree = ensure_tree(data)
        loc = _find_parent_and_index(tree, layer_id)
        if loc is None:
            return jsonify({"ok": False, "error": f"找不到图层 {layer_id}"}), 404
        parent_list, src_idx, _ = loc
        src_node = parent_list[src_idx]
        if src_node.get("kind") == "folder":
            return jsonify({"ok": False, "error": "暂不支持直接复制整个文件夹，请选中单个图层"}), 400

        layers_dir = Path(data["layers_dir"])
        layers_dir.mkdir(parents=True, exist_ok=True)
        is_orig = bool(src_node.get("is_original"))
        src_path = Path(data["original_image"]) if is_orig else (layers_dir / src_node.get("filename", ""))
        if not src_path.exists():
            return jsonify({"ok": False, "error": "源图层文件不存在"}), 404

        existing_ids = {n.get("id") for n in flatten_layers(tree)}
        base_id = "L01" if is_orig else layer_id
        k = 1
        while f"{base_id}_C{k:02d}" in existing_ids:
            k += 1
        new_id = f"{base_id}_C{k:02d}"
        base_name = (src_node.get("name") or layer_id).strip()
        new_name = f"{base_name} 副本" if not base_name.endswith("副本") else f"{base_name}{k}"
        safe_fn = re.sub(r'[\\/:*?"<>|\s]+', "_", new_name)[:36] or new_id
        new_filename = f"{new_id}_{safe_fn}.png"
        dst_path = layers_dir / new_filename

        if is_orig:
            Image.open(src_path).convert("RGBA").save(dst_path, compress_level=1)
        else:
            shutil.copy2(src_path, dst_path)

        new_node = {
            "kind": "layer",
            "id": new_id,
            "name": new_name,
            "filename": new_filename,
            "motion": src_node.get("motion", ""),
            "whitelist": src_node.get("whitelist", ""),
            "blacklist": src_node.get("blacklist", ""),
            "blend_mode": src_node.get("blend_mode", "normal"),
            "opacity": int(src_node.get("opacity", 100)),
            "status": "pending_review",
            "review_note": "",
            "progress": {"state": "done", "percent": 100, "stage": "已复制图层"},
        }
        # 复制出的图层一律插在源图层正上方（包含从原画 L00 复制）
        parent_list.insert(src_idx, new_node)
        data["tree"] = strip_runtime_fields(tree)
        data.pop("layers", None)
        data["updated_at"] = int(time.time())
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("tree_changed", {"project_id": project_id, "reason": "sublayer_extracted", "new_layer_id": new_id})
    return jsonify({"ok": True, "new_layer_id": new_id, "new_name": new_name})


@app.route("/api/project/<project_id>/layers/merge", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/layers/merge", methods=["POST"])
def api_merge_layers(project_id: str):
    """PS 经典 Ctrl+E（向下合并 / 合并选中图层）：按真实 Z 序和透明度合成至最底层目标，自动备份支持 Ctrl+Z。"""
    payload = request.get_json(force=True) or {}
    layer_ids = [str(x) for x in (payload.get("layer_ids") or []) if x]
    if len(layer_ids) < 2:
        return jsonify({"ok": False, "error": "至少需要 2 个图层才能合并"}), 400

    with _LOCK:
        data, cfg_path = load_project(project_id)
        tree = ensure_tree(data)
        flat = [l for l in flatten_layers(tree) if not l.get("is_original")]
        # 按树中自顶向下的真实渲染顺序排列选中图层（tree[0] 最顶层，末尾最底层）
        id_set = set(layer_ids)
        ordered = [l for l in flat if l.get("id") in id_set]
        if len(ordered) < 2:
            return jsonify({"ok": False, "error": "未找到足够的可合并普通图层"}), 400

        target_node = ordered[-1]  # 最底层作为合并接收目标（与 PS Ctrl+E 向下合并完全一致）
        upper_nodes = ordered[:-1]
        layers_dir = Path(data["layers_dir"])
        target_path = layers_dir / target_node.get("filename", "")
        if not target_path.exists():
            return jsonify({"ok": False, "error": f"目标图层文件不存在：{target_node.get('id')}"}), 404

        cw = int(data.get("canvas_width", 1920))
        ch = int(data.get("canvas_height", 1080))
        snap_before = _snapshot_layer(layers_dir, target_node["id"], target_path, tag="before_merge", note=f"合并 {len(ordered)} 层前备份")
        _save_project_checkpoint(
            cfg_path,
            data,
            tag="before_merge",
            label=f"合并 {len(ordered)} 个图层至「{target_node.get('name', target_node['id'])}」前自动保护",
            override_layer_versions={target_node["id"]: snap_before["version_id"]} if snap_before else None,
        )

        # 自底向上叠合（先底后顶，严格遵守图层不透明度）
        comp = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        for n in reversed(ordered):
            p = layers_dir / n.get("filename", "")
            if not p.exists():
                continue
            im = Image.open(p).convert("RGBA")
            if im.size != (cw, ch):
                im = im.resize((cw, ch), Image.LANCZOS)
            op = max(0.0, min(1.0, float(n.get("opacity", 100)) / 100.0))
            if op < 0.999:
                arr = np.array(im, dtype=np.float32)
                arr[..., 3] *= op
                im = Image.fromarray(np.clip(np.round(arr), 0, 255).astype(np.uint8), "RGBA")
            comp = Image.alpha_composite(comp, im)

        tmp = target_path.with_suffix(".merge.tmp.png")
        comp.save(tmp, compress_level=1)
        os.replace(tmp, target_path)
        target_node["opacity"] = 100
        mtime = target_path.stat().st_mtime
        snap_after = _snapshot_layer(layers_dir, target_node["id"], target_path, tag="after_merge", note=f"合并 {len(ordered)} 层后状态")

        # 从图层树中移除已被合并进去的上层节点
        for un in upper_nodes:
            loc = _find_parent_and_index(tree, un["id"])
            if loc is not None:
                p_list, idx, _ = loc
                p_list.pop(idx)

        data["tree"] = strip_runtime_fields(tree)
        data.pop("layers", None)
        data["updated_at"] = int(time.time())
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("tree_changed", {"project_id": project_id, "reason": "tree_saved"})
    return jsonify({
        "ok": True,
        "target_layer_id": target_node["id"],
        "target_name": target_node.get("name", target_node["id"]),
        "merged_count": len(ordered),
        "before_version_id": snap_before.get("version_id") if snap_before else None,
        "after_version_id": snap_after.get("version_id") if snap_after else None,
        "mtime": mtime,
    })


# ============================================================================
# 磁盘级「工程时光机 / 还原点」（Ctrl+S 手动保存点 + 删层/合并前自动磁盘保护）
# 彻底解决「实时保存后误删图层又关了软件找不到」的痛点，永不删 PNG 原图！
# ============================================================================
def _checkpoints_dir(cfg_path: Path) -> Path:
    d = cfg_path.parent / "_checkpoints"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _collect_latest_layer_versions(layers_dir: Path, tree: list[dict]) -> dict[str, str]:
    out: dict[str, str] = {}
    for n in flatten_layers(tree):
        lid = n.get("id")
        if not lid or n.get("is_original"):
            continue
        hdir = layers_dir / ".history" / re.sub(r"[^A-Za-z0-9_\-]", "_", lid)
        idx_path = hdir / "index.json"
        if idx_path.exists():
            try:
                entries = json.loads(idx_path.read_text(encoding="utf-8"))
                if entries and isinstance(entries, list) and entries[0].get("version_id"):
                    out[lid] = str(entries[0]["version_id"])
            except Exception:
                pass
    return out


def _save_project_checkpoint(
    cfg_path: Path,
    data: dict,
    tag: str = "manual",
    label: str = "",
    tree_override: list[dict] | None = None,
    override_layer_versions: dict[str, str] | None = None,
    max_keep: int = 40,
) -> dict:
    """将整棵图层树与各层版本指向落盘为轻量还原点（每个仅数 KB，保留最近 40 个）。"""
    cdir = _checkpoints_dir(cfg_path)
    idx_path = cdir / "index.json"
    entries = []
    if idx_path.exists():
        try:
            entries = json.loads(idx_path.read_text(encoding="utf-8"))
        except Exception:
            entries = []

    raw_tree = tree_override if tree_override is not None else ensure_tree(data)
    clean_tree = strip_runtime_fields(raw_tree)
    flat_layers = [l for l in flatten_layers(clean_tree) if not l.get("is_original")]
    layers_dir = Path(data["layers_dir"])
    layer_versions = _collect_latest_layer_versions(layers_dir, clean_tree)
    if override_layer_versions:
        layer_versions.update({k: v for k, v in override_layer_versions.items() if v})

    cp_id = f"cp_{int(time.time() * 1000)}_{tag}"
    cp_payload = {
        "checkpoint_id": cp_id,
        "tag": tag,
        "label": (label or ("手动保存点 (Ctrl+S)" if tag == "manual" else tag)).strip(),
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "ts": int(time.time()),
        "layer_count": len(flat_layers),
        "tree": clean_tree,
        "layer_versions": layer_versions,
    }
    (cdir / f"{cp_id}.json").write_text(json.dumps(cp_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    meta = {
        "checkpoint_id": cp_id,
        "tag": tag,
        "label": cp_payload["label"],
        "created_at": cp_payload["created_at"],
        "ts": cp_payload["ts"],
        "layer_count": cp_payload["layer_count"],
    }
    keep_n = max(10, min(120, int(max_keep or 40)))
    entries.insert(0, meta)
    for old in entries[keep_n:]:
        try:
            (cdir / f"{old['checkpoint_id']}.json").unlink(missing_ok=True)
        except Exception:
            pass
    entries = entries[:keep_n]
    idx_path.write_text(json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")
    return meta


@app.route("/api/project/<project_id>/checkpoints", methods=["GET", "POST"])
@app.route("/api/v1/projects/<project_id>/checkpoints", methods=["GET", "POST"])
def api_project_checkpoints(project_id: str):
    """列出历史还原点或手动打一个 Ctrl+S 工程还原点。"""
    with _LOCK:
        data, cfg_path = load_project(project_id)
        if request.method == "POST":
            payload = request.get_json(silent=True) or {}
            tag = re.sub(r"[^a-zA-Z0-9_]", "", str(payload.get("tag") or "manual")) or "manual"
            max_keep = int(payload.get("max_checkpoints") or 40)
            default_lbl = "定时自动保存" if tag == "autosave" else "手动保存点 (Ctrl+S)"
            label = str(payload.get("label") or "").strip() or default_lbl
            # 检查每个普通图层当前 PNG 是否与最新历史快照完全一致；若发生过任意变动则补打快照，保证自动保存 100% 精确还原像素！
            layers_dir = Path(data["layers_dir"])
            tree = ensure_tree(data)
            override_vers: dict[str, str] = {}
            for n in flatten_layers(tree):
                lid = n.get("id")
                if not lid or n.get("is_original"):
                    continue
                fpath = layers_dir / n.get("filename", "")
                if not fpath.exists():
                    continue
                hdir = layers_dir / ".history" / re.sub(r"[^A-Za-z0-9_\-]", "_", lid)
                idx_p = hdir / "index.json"
                need_snap = True
                if idx_p.exists():
                    try:
                        hist = json.loads(idx_p.read_text(encoding="utf-8"))
                        if hist and isinstance(hist, list):
                            latest_snap_p = hdir / str(hist[0].get("filename", ""))
                            if latest_snap_p.exists() and latest_snap_p.stat().st_size == fpath.stat().st_size:
                                if latest_snap_p.read_bytes() == fpath.read_bytes():
                                    need_snap = False
                    except Exception:
                        need_snap = True
                if need_snap:
                    snap = _snapshot_layer(layers_dir, lid, fpath, tag="checkpoint", note=label)
                    if snap:
                        override_vers[lid] = snap["version_id"]
            meta = _save_project_checkpoint(
                cfg_path,
                data,
                tag=tag,
                label=label,
                override_layer_versions=override_vers,
                max_keep=max_keep,
            )
            return jsonify({"ok": True, "checkpoint": meta})

        cdir = cfg_path.parent / "_checkpoints"
        idx_path = cdir / "index.json"
        entries = []
        if idx_path.exists():
            try:
                entries = json.loads(idx_path.read_text(encoding="utf-8"))
            except Exception:
                entries = []
        valid = [e for e in entries if (cdir / f"{e.get('checkpoint_id', '')}.json").exists()]
        return jsonify({"ok": True, "checkpoints": valid})


@app.route("/api/project/<project_id>/checkpoints/<checkpoint_id>/restore", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/checkpoints/<checkpoint_id>/restore", methods=["POST"])
def api_restore_project_checkpoint(project_id: str, checkpoint_id: str):
    """一键将工程时光倒流到指定还原点（恢复前先自动备份当前状态防误点，并按需恢复各层像素版本）。"""
    safe_cp = re.sub(r"[^A-Za-z0-9_\-]", "", checkpoint_id or "")
    with _LOCK:
        data, cfg_path = load_project(project_id)
        cp_path = cfg_path.parent / "_checkpoints" / f"{safe_cp}.json"
        if not cp_path.exists():
            return jsonify({"ok": False, "error": "找不到该历史还原点"}), 404
        cp = json.loads(cp_path.read_text(encoding="utf-8"))

        # 回退前先自动保护当前状态
        _save_project_checkpoint(cfg_path, data, tag="before_restore", label=f"回退至「{cp.get('label', safe_cp)}」前自动保护")

        restored_tree = cp.get("tree") or []
        data["tree"] = strip_runtime_fields(restored_tree)
        data.pop("layers", None)
        data["updated_at"] = int(time.time())
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

        # 若还原点记录了对应图层的历史版本且该快照文件存在，同步恢复该层像素
        layers_dir = Path(data["layers_dir"])
        layer_versions = cp.get("layer_versions") or {}
        restored_pixels = 0
        for n in flatten_layers(restored_tree):
            lid = n.get("id")
            vid = layer_versions.get(lid)
            if not lid or not vid or n.get("is_original"):
                continue
            hdir = layers_dir / ".history" / re.sub(r"[^A-Za-z0-9_\-]", "_", lid)
            snap_file = hdir / f"{vid}.png"
            dst_file = layers_dir / n.get("filename", "")
            if snap_file.exists() and dst_file.parent.exists():
                try:
                    tmp = dst_file.with_suffix(".cprestore.tmp.png")
                    tmp.write_bytes(snap_file.read_bytes())
                    os.replace(tmp, dst_file)
                    restored_pixels += 1
                except Exception:
                    pass

    publish_event("tree_changed", {"project_id": project_id, "reason": "checkpoint_restored", "checkpoint_id": safe_cp})
    return jsonify({
        "ok": True,
        "checkpoint_id": safe_cp,
        "label": cp.get("label", safe_cp),
        "layer_count": cp.get("layer_count", 0),
        "restored_pixels": restored_pixels,
    })


@app.route("/api/project/<project_id>/annotate", methods=["POST"])
def api_save_annotation(project_id: str):
    """保存用户在画布上圈选标注的「下一个拆哪里 / 返工位置」，并合成叠底图供助手直读。"""
    payload = request.get_json(force=True) or {}
    data_url = payload.get("image_data_url", "")
    note = (payload.get("note") or "").strip()
    target_layer_id = payload.get("layer_id") or ""
    if not data_url.startswith("data:image/png;base64,"):
        return jsonify({"error": "Invalid PNG data URL"}), 400

    raw_bytes = base64.b64decode(data_url.split(",", 1)[1])
    with _LOCK:
        data, cfg_path = load_project(project_id)
        ann_dir = cfg_path.parent / "annotations"
        ann_dir.mkdir(parents=True, exist_ok=True)
        mark_png = ann_dir / "latest_mark_alpha.png"
        mark_png.write_bytes(raw_bytes)

        # 与原画叠合生成 1920 宽清晰预览图，方便助手一秒看清红圈位置
        orig = Image.open(data["original_image"]).convert("RGBA")
        ow, oh = orig.size
        prev_w = min(1920, ow)
        prev_h = int(round(oh * (prev_w / ow)))
        orig_prev = orig.resize((prev_w, prev_h), Image.LANCZOS)
        mark_im = Image.open(io.BytesIO(raw_bytes)).convert("RGBA").resize((prev_w, prev_h), Image.LANCZOS)
        comp = Image.alpha_composite(orig_prev, mark_im).convert("RGB")
        overlay_jpg = ann_dir / "latest_mark_overlay.jpg"
        comp.save(overlay_jpg, quality=92)

        data["next_target"] = {
            "layer_id": target_layer_id,
            "note": note,
            "overlay_image": str(overlay_jpg),
            "alpha_image": str(mark_png),
            "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    return jsonify({"ok": True, "next_target": data["next_target"]})


@app.route("/api/project/<project_id>/tree", methods=["POST"])
def api_save_tree(project_id: str):
    payload = request.get_json(force=True) or {}
    new_tree = payload.get("tree")
    if not isinstance(new_tree, list):
        return jsonify({"error": "Invalid tree"}), 400

    with _LOCK:
        data, cfg_path = load_project(project_id)
        data["tree"] = strip_runtime_fields(new_tree)
        data.pop("layers", None)
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    publish_event("tree_changed", {"project_id": project_id})
    return jsonify({"ok": True})


@app.route("/api/project/<project_id>/qc-scan", methods=["GET", "POST"])
@app.route("/api/v1/projects/<project_id>/qc-scan", methods=["GET", "POST"])
def api_qc_scan(project_id: str):
    """像素级自动找茬质检：扫描合成偏差热区、背景残留碎渣、孤立悬浮点并返回精确坐标框。"""
    with _LOCK:
        data, _ = load_project(project_id)
        ensure_tree(data)
    report = scan_project_defects(data)
    return jsonify(report)


@app.route("/api/project/<project_id>/qc-fix", methods=["POST"])
@app.route("/api/v1/projects/<project_id>/qc-fix", methods=["POST"])
def api_qc_fix(project_id: str):
    """一键自动修复自动找茬检出的单条或全部问题（修前自动备份历史快照，修完自动复扫返回最新状态）。"""
    payload = request.get_json(force=True) or {}
    issues = payload.get("issues") or []
    if not isinstance(issues, list) or not issues:
        return jsonify({"ok": False, "error": "缺少待修复的 issues 列表"}), 400

    with _LOCK:
        data, _ = load_project(project_id)
        ensure_tree(data)
        fix_res = auto_fix_project_issues(
            data,
            issues,
            snapshot_cb=_snapshot_layer,
            antialias_cb=_antialias_rgba_array,
        )
        rescan = scan_project_defects(data)

    for lid, mt in (fix_res.get("updated_mtimes") or {}).items():
        publish_event("layer_updated", {"project_id": project_id, "layer_id": lid, "reason": "qc_autofix", "mtime": mt})

    return jsonify({
        "ok": True,
        "fix": fix_res,
        "scan": rescan,
    })


@app.route("/api/project/<project_id>/auto_sort", methods=["POST"])
def api_auto_sort(project_id: str):
    """基于像素遮挡真值求解 + 通用动画深度语义先验，一键自动纠正图层与文件夹前后排序。"""
    with _LOCK:
        data, cfg_path = load_project(project_id)
        ensure_tree(data)
        report = auto_sort_project_tree(data)
        data["tree"] = strip_runtime_fields(data["tree"])
        data.pop("layers", None)
        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return jsonify(report)


@app.route("/api/project/<project_id>/export/zip")
def api_export_zip(project_id: str):
    data, _ = load_project(project_id)
    layers_dir = Path(data["layers_dir"])
    only_approved = request.args.get("only_approved", "0") == "1"

    buf = io.BytesIO()
    count = 0

    def add_nodes(nodes: list[dict], rel_dir: str):
        nonlocal count
        for n in nodes:
            if n.get("kind") == "folder":
                sub = f"{rel_dir}/{n['name']}" if rel_dir else n["name"]
                add_nodes(n.get("children", []), sub)
            else:
                if n.get("is_original"):
                    continue
                if only_approved and n.get("status") != "approved":
                    continue
                fpath = layers_dir / n.get("filename", "")
                if n.get("filename") and fpath.exists():
                    arc = f"layers/{rel_dir}/{n['filename']}" if rel_dir else f"layers/{n['filename']}"
                    zf.write(fpath, arcname=arc)
                    count += 1

    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        add_nodes(ensure_tree(data), "")
        zf.writestr("contract.json", json.dumps(data, ensure_ascii=False, indent=2))
    if count == 0:
        return jsonify({"error": "当前没有可打包的透明图层 PNG"}), 400
    buf.seek(0)
    return send_file(
        buf,
        mimetype="application/zip",
        as_attachment=True,
        download_name=f"{project_id}_layers.zip",
    )


def crop_tight_rgba(pil_rgba: Image.Image) -> tuple[Image.Image, int, int] | None:
    """裁切 Alpha > 0 的最小紧包围盒，返回 (crop_img, left, top)。"""
    arr = np.asarray(pil_rgba)
    alpha = arr[..., 3]
    ys, xs = np.where(alpha > 0)
    if len(xs) == 0:
        return None
    x1, x2 = int(xs.min()), int(xs.max()) + 1
    y1, y2 = int(ys.min()), int(ys.max()) + 1
    return pil_rgba.crop((x1, y1, x2, y2)), x1, y1


@app.route("/api/project/<project_id>/export/psd")
def api_export_psd(project_id: str):
    """按当前嵌套文件夹树与由前到后顺序导出紧包围盒 + RLE 压缩标准 PSD 文件。"""
    data, cfg_path = load_project(project_id)
    layers_dir = Path(data["layers_dir"])
    orig_path = Path(data["original_image"])
    cw = int(data.get("canvas_width", 5472))
    ch = int(data.get("canvas_height", 3078))
    only_approved = request.args.get("only_approved", "0") == "1"

    psd = PSDImage.new("RGB", (cw, ch))
    written_count = 0

    def has_exportable_leaf(nodes: list[dict]) -> bool:
        for n in nodes:
            if n.get("kind") == "folder":
                if has_exportable_leaf(n.get("children", [])):
                    return True
            else:
                if n.get("is_original") and orig_path.exists():
                    return True
                if only_approved and n.get("status") != "approved":
                    continue
                if n.get("filename") and (layers_dir / n["filename"]).exists():
                    return True
        return False

    from psd_tools.constants import Tag as PsdTag, SheetColorType as PsdSheetColor
    COLOR_TAG_TO_PSD = {
        "red": PsdSheetColor.RED,
        "orange": PsdSheetColor.ORANGE,
        "yellow": PsdSheetColor.YELLOW,
        "green": PsdSheetColor.GREEN,
        "blue": PsdSheetColor.BLUE,
        "purple": PsdSheetColor.VIOLET,
        "gray": PsdSheetColor.GRAY,
    }

    def _apply_psd_color_tag(psd_node, tag_val: str | None):
        ct = COLOR_TAG_TO_PSD.get((tag_val or "").strip().lower())
        if ct is not None:
            try:
                psd_node._record.tagged_blocks.set_data(PsdTag.SHEET_COLOR_SETTING, ct)
            except Exception:
                pass

    def build_nodes(nodes: list[dict], parent):
        nonlocal written_count
        # psd-tools append 顺序是自底向上；我们的 tree[0] 是最顶层，因此逆序写入！
        for n in reversed(nodes):
            if n.get("kind") == "folder":
                if not has_exportable_leaf(n.get("children", [])):
                    continue
                grp = Group.new(parent, name=n.get("name", n["id"]), open_folder=not bool(n.get("collapsed", False)))
                grp.opacity = int(round(max(0, min(100, int(n.get("opacity", 100)))) * 255 / 100))
                _apply_psd_color_tag(grp, n.get("color_tag"))
                build_nodes(n.get("children", []), grp)
            else:
                if n.get("is_original"):
                    if not orig_path.exists():
                        continue
                    im = Image.open(orig_path).convert("RGBA")
                    if im.size != (cw, ch):
                        im = im.resize((cw, ch), Image.LANCZOS)
                    pl = PixelLayer.frompil(im, parent, name=n.get("id", "L00"), top=0, left=0, compression=Compression.RLE)
                    pl.name = n.get("name", "L00_原画对照层")
                    pl.visible = False  # PSD 导出中原画对照层默认隐藏，避免盖住成品
                    _apply_psd_color_tag(pl, n.get("color_tag"))
                    written_count += 1
                    continue

                if only_approved and n.get("status") != "approved":
                    continue
                fname = n.get("filename", "")
                fpath = layers_dir / fname
                if not fname or not fpath.exists():
                    continue
                im = Image.open(fpath).convert("RGBA")
                if im.size != (cw, ch):
                    im = im.resize((cw, ch), Image.LANCZOS)
                cropped = crop_tight_rgba(im)
                if cropped is None:
                    continue
                crop_im, left, top = cropped
                pl = PixelLayer.frompil(
                    crop_im,
                    parent,
                    name=n.get("id", "Layer"),
                    top=top,
                    left=left,
                    compression=Compression.RLE,
                )
                pl.name = n.get("name", n["id"])
                bm_key = n.get("blend_mode", "normal")
                pl.blend_mode = BLEND_MODE_TO_PSD.get(bm_key, BlendMode.NORMAL)
                op_pct = max(0, min(100, int(n.get("opacity", 100))))
                pl.opacity = int(round(op_pct * 255 / 100))
                if n.get("default_hidden"):
                    pl.visible = False
                _apply_psd_color_tag(pl, n.get("color_tag"))
                written_count += 1

    build_nodes(ensure_tree(data), psd)
    if written_count == 0:
        return jsonify({"error": "当前没有可导出的图层"}), 400

    out_psd = cfg_path.parent / f"{project_id}.psd"
    psd.save(str(out_psd), encoding="gbk")
    return send_file(
        out_psd,
        mimetype="image/vnd.adobe.photoshop",
        as_attachment=True,
        download_name=f"{project_id}.psd",
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=39590)
    args = parser.parse_args()
    print(f"[QC-Workbench] Starting on http://{args.host}:{args.port}/", flush=True)
    app.run(host=args.host, port=args.port, debug=False, threaded=True)


if __name__ == "__main__":
    main()
