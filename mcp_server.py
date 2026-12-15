"""LayerCraft Studio 内置标准 MCP Server (Streamable HTTP JSON-RPC 2.0)。

为 Claude Code / Cursor / Antigravity / Codex / Cline 等任意 AI Agent 提供零配置接入能力：
- 端点：POST http://127.0.0.1:<port>/mcp（GET /mcp 返回服务元信息与工具清单）
- 协议：Model Context Protocol JSON-RPC 2.0 (initialize / notifications/initialized / ping / tools/list / tools/call)
- 零第三方依赖：与工作台共享同一进程，绿色 .exe 开箱即用，无需另装 Python 或外部桥接脚本
"""
from __future__ import annotations

import json
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any

from flask import Blueprint, jsonify, request
from PIL import Image

from api_v1 import APP_VERSION, load_user_settings, publish_event
from qc_scanner import scan_project_defects

mcp_bp = Blueprint("mcp_server", __name__)

MCP_PROTOCOL_VERSION = "2024-11-05"


def _srv():
    """延迟获取 server 主模块，避免循环导入。"""
    mod = sys.modules.get("server")
    if mod is not None:
        return mod
    mod = sys.modules.get("__main__")
    if mod is not None and hasattr(mod, "OUTPUTS_DIR"):
        return mod
    import server as s
    return s


def _check_mcp_access():
    """校验内置 MCP 服务是否启用及可选 Bearer Token 鉴权。"""
    st = load_user_settings()
    cfg = st.get("mcp") or {}
    if cfg.get("enabled") is False:
        return jsonify({
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": -32001, "message": "LayerCraft Studio 内置 MCP 服务已在设置中关闭"},
        }), 503
    if cfg.get("requireToken") and str(cfg.get("token") or "").strip():
        expected = str(cfg.get("token") or "").strip()
        auth = (request.headers.get("Authorization") or "").strip()
        got = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        if got != expected:
            return jsonify({
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32002, "message": "MCP Bearer Token 校验失败，请在 Authorization: Bearer <token> 中携带正确密钥"},
            }), 401
    return None


MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "get_workbench_status",
        "description": "获取本机 LayerCraft Studio 工作台状态、版本、输出目录与当前工程数量。",
        "inputSchema": {"type": "object", "properties": {}, "required": []},
    },
    {
        "name": "list_projects",
        "description": "列出 LayerCraft Studio 中所有拆图工程（ID、标题、画布分辨率、图层数与审核通过数）。",
        "inputSchema": {"type": "object", "properties": {}, "required": []},
    },
    {
        "name": "get_project_detail",
        "description": "获取指定拆图工程的完整信息，包含原画路径、画布宽高、完整图层契约树与审核进度。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID（可从 list_projects 获取）"},
            },
            "required": ["project_id"],
        },
    },
    {
        "name": "get_layer_image_path",
        "description": "返回指定工程原画或某一透明图层的本机绝对路径，便于多模态 Agent 直接读图核对细节。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
                "layer_id": {"type": "string", "description": "图层 ID（留空或填 L00 返回原画路径）"},
            },
            "required": ["project_id"],
        },
    },
    {
        "name": "get_rework_queue",
        "description": "查询指定工程中所有被「打回返工」或待审核的图层清单、用户修改意见和红笔标注图路径。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
                "include_pending": {"type": "boolean", "description": "是否同时包含待审层（默认 false，仅返回打回层）"},
            },
            "required": ["project_id"],
        },
    },
    {
        "name": "import_image_project",
        "description": "从本机原画图片绝对路径在工作台创建一个新的拆图工程。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "image_path": {"type": "string", "description": "本机原画图片绝对路径（PNG/JPG/WebP）"},
                "title": {"type": "string", "description": "可选工程显示标题"},
                "project_id": {"type": "string", "description": "可选自定义工程 ID（仅字母数字下划线）"},
            },
            "required": ["image_path"],
        },
    },
    {
        "name": "upload_layer_png",
        "description": "将本机已抠好的透明图层 PNG 写入或替换工程中指定图层（尺寸不符自动对齐画布并实时推送前端刷新）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
                "layer_id": {"type": "string", "description": "目标图层 ID（若工程中不存在则自动新建并插在原画之上）"},
                "png_path": {"type": "string", "description": "本机透明 PNG 文件绝对路径"},
                "layer_name": {"type": "string", "description": "新建图层时的中文显示名称（可选）"},
                "status": {"type": "string", "description": "写入后图层状态：pending_review / approved（默认 pending_review）"},
            },
            "required": ["project_id", "layer_id", "png_path"],
        },
    },
    {
        "name": "update_layer_review",
        "description": "更新指定图层的审核状态（approved / rework / pending_review）与评审意见。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
                "layer_id": {"type": "string", "description": "图层 ID"},
                "status": {"type": "string", "enum": ["approved", "rework", "pending_review"], "description": "目标状态"},
                "note": {"type": "string", "description": "可选修改意见或验收说明"},
            },
            "required": ["project_id", "layer_id", "status"],
        },
    },
    {
        "name": "run_qc_scan",
        "description": "对指定工程执行像素级自动找茬扫描（检测白边、溢色、浮渣、跨层重复粘连、与原画吻合度），返回结构化瑕疵报告。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
            },
            "required": ["project_id"],
        },
    },
    {
        "name": "export_psd",
        "description": "将指定工程一键导出为带文件夹分组、色标与 RLE 紧包围盒压缩的标准嵌套 PSD 文件，并返回本机绝对路径。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
                "only_approved": {"type": "boolean", "description": "是否仅导出已通过审核的图层（默认 false）"},
            },
            "required": ["project_id"],
        },
    },
    {
        "name": "export_spine42",
        "description": "将指定工程一键导出为标准 Spine 4.2 可编辑骨架包（ZIP，含 skeleton.json 骨骼/插槽/呼吸+眨眼+飘带待机动画、images/ 紧包围盒透明部件 PNG 与使用说明），并返回本机绝对路径。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string", "description": "工程 ID"},
                "only_approved": {"type": "boolean", "description": "是否仅导出已通过审核的图层（默认 false）"},
            },
            "required": ["project_id"],
        },
    },
    {
        "name": "get_active_settings_summary",
        "description": "查看当前工作台主题、布局模式、画布预览上限与已配置的模型后端摘要（不泄露任何 API Key 明文）。",
        "inputSchema": {"type": "object", "properties": {}, "required": []},
    },
]


def _tool_get_workbench_status(_args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    st = load_user_settings()
    projects = srv.list_projects_summary() if hasattr(srv, "list_projects_summary") else []
    if not projects:
        out_dir = Path(srv.OUTPUTS_DIR)
        if out_dir.exists():
            projects = [p.name for p in out_dir.iterdir() if p.is_dir() and (p / "contract.json").exists()]
    return {
        "ok": True,
        "name": "LayerCraft Studio",
        "version": APP_VERSION,
        "outputs_dir": str(srv.OUTPUTS_DIR),
        "project_count": len(projects),
        "mcp_enabled": (st.get("mcp") or {}).get("enabled", True),
        "mcp_require_token": bool((st.get("mcp") or {}).get("requireToken", False)),
    }


def _tool_list_projects(_args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    out_dir = Path(srv.OUTPUTS_DIR)
    items = []
    if out_dir.exists():
        for d in sorted(out_dir.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
            cfg = d / "contract.json"
            if not d.is_dir() or not cfg.exists():
                continue
            try:
                data = json.loads(cfg.read_text(encoding="utf-8"))
                tree = srv.ensure_tree(data)
                leaves = [n for n in srv.flatten_layers(tree) if not n.get("is_original")]
                approved = sum(1 for n in leaves if n.get("status") == "approved")
                rework = sum(1 for n in leaves if n.get("status") == "rework")
                items.append({
                    "project_id": d.name,
                    "title": data.get("title") or d.name,
                    "canvas_width": data.get("canvas_width"),
                    "canvas_height": data.get("canvas_height"),
                    "layer_count": len(leaves),
                    "approved_count": approved,
                    "rework_count": rework,
                })
            except Exception:
                continue
    return {"ok": True, "count": len(items), "projects": items}


def _tool_get_project_detail(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    if not pid:
        raise ValueError("缺少必填参数 project_id")
    data, cfg_path = srv.load_project(pid)
    tree = srv.ensure_tree(data)
    layers_dir = Path(data.get("layers_dir") or (cfg_path.parent / "layers"))
    leaves = []
    for n in srv.flatten_layers(tree):
        fname = n.get("filename") or ""
        exists = Path(data.get("original_image") or "").exists() if n.get("is_original") else (bool(fname) and (layers_dir / fname).exists())
        leaves.append({
            "id": n.get("id"),
            "name": n.get("name"),
            "is_original": bool(n.get("is_original")),
            "filename": fname,
            "exists": exists,
            "status": n.get("status", "pending_review"),
            "blend_mode": n.get("blend_mode", "normal"),
            "opacity": n.get("opacity", 100),
            "note": (n.get("review") or {}).get("note", ""),
        })
    return {
        "ok": True,
        "project_id": pid,
        "title": data.get("title") or pid,
        "canvas_width": data.get("canvas_width"),
        "canvas_height": data.get("canvas_height"),
        "original_image": str(data.get("original_image") or ""),
        "layers_dir": str(layers_dir),
        "layers": leaves,
    }


def _tool_get_layer_image_path(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    lid = str(args.get("layer_id") or "").strip()
    if not pid:
        raise ValueError("缺少必填参数 project_id")
    data, cfg_path = srv.load_project(pid)
    if not lid or lid.upper() == "L00":
        p = Path(data.get("original_image") or "")
        return {"ok": p.exists(), "project_id": pid, "layer_id": "L00", "path": str(p), "exists": p.exists()}
    tree = srv.ensure_tree(data)
    node = srv.find_node_in_tree(tree, lid)
    if not node:
        raise ValueError(f"工程 {pid} 中找不到图层 {lid}")
    if node.get("is_original"):
        p = Path(data.get("original_image") or "")
    else:
        layers_dir = Path(data.get("layers_dir") or (cfg_path.parent / "layers"))
        p = layers_dir / str(node.get("filename") or "")
    return {"ok": p.exists(), "project_id": pid, "layer_id": lid, "name": node.get("name"), "path": str(p), "exists": p.exists()}


def _tool_get_rework_queue(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    inc_pending = bool(args.get("include_pending", False))
    if not pid:
        raise ValueError("缺少必填参数 project_id")
    data, cfg_path = srv.load_project(pid)
    tree = srv.ensure_tree(data)
    layers_dir = Path(data.get("layers_dir") or (cfg_path.parent / "layers"))
    queue_items = []
    for n in srv.flatten_layers(tree):
        if n.get("is_original"):
            continue
        st = n.get("status", "pending_review")
        if st == "rework" or (inc_pending and st == "pending_review"):
            rev = n.get("review") or {}
            anno_name = rev.get("annotation_file") or ""
            anno_path = str(cfg_path.parent / "annotations" / anno_name) if anno_name else ""
            queue_items.append({
                "layer_id": n.get("id"),
                "name": n.get("name"),
                "status": st,
                "note": rev.get("note", ""),
                "png_path": str(layers_dir / str(n.get("filename") or "")) if n.get("filename") else "",
                "annotation_path": anno_path,
                "updated_at": rev.get("updated_at", ""),
            })
    return {"ok": True, "project_id": pid, "count": len(queue_items), "items": queue_items}


def _tool_import_image_project(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    img_path = Path(str(args.get("image_path") or "").strip())
    if not img_path.exists() or not img_path.is_file():
        raise ValueError(f"原画图片不存在：{img_path}")
    title = str(args.get("title") or img_path.stem).strip()
    raw_pid = str(args.get("project_id") or "").strip()
    pid = re.sub(r"[^A-Za-z0-9_\-]+", "_", raw_pid) if raw_pid else f"mcp_{int(time.time())}"
    proj_dir = Path(srv.OUTPUTS_DIR) / pid
    layers_dir = proj_dir / "layers"
    layers_dir.mkdir(parents=True, exist_ok=True)
    ext = img_path.suffix.lower() if img_path.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp") else ".png"
    dst_orig = proj_dir / f"original{ext}"
    shutil.copy2(img_path, dst_orig)
    with Image.open(dst_orig) as im:
        cw, ch = im.size
    contract = {
        "project_id": pid,
        "title": title,
        "canvas_width": cw,
        "canvas_height": ch,
        "original_image": str(dst_orig),
        "layers_dir": str(layers_dir),
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "tree": [
            {
                "id": "L00",
                "kind": "layer",
                "name": "L00_原画顶层参考",
                "is_original": True,
                "filename": dst_orig.name,
                "blend_mode": "normal",
                "opacity": 100,
                "status": "approved",
            }
        ],
    }
    (proj_dir / "contract.json").write_text(json.dumps(contract, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("project_created", {"project_id": pid, "title": title})
    return {"ok": True, "project_id": pid, "title": title, "canvas_width": cw, "canvas_height": ch, "original_image": str(dst_orig)}


def _tool_upload_layer_png(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    lid = str(args.get("layer_id") or "").strip()
    png_path = Path(str(args.get("png_path") or "").strip())
    if not pid or not lid:
        raise ValueError("缺少必填参数 project_id 或 layer_id")
    if not png_path.exists() or not png_path.is_file():
        raise ValueError(f"PNG 文件不存在：{png_path}")
    data, cfg_path = srv.load_project(pid)
    tree = srv.ensure_tree(data)
    layers_dir = Path(data.get("layers_dir") or (cfg_path.parent / "layers"))
    layers_dir.mkdir(parents=True, exist_ok=True)
    cw = int(data.get("canvas_width") or 0)
    ch = int(data.get("canvas_height") or 0)

    im = Image.open(png_path).convert("RGBA")
    if cw > 0 and ch > 0 and im.size != (cw, ch):
        im = im.resize((cw, ch), Image.Resampling.LANCZOS)

    node = srv.find_node_in_tree(tree, lid)
    status = str(args.get("status") or "pending_review").strip()
    if status not in ("approved", "rework", "pending_review"):
        status = "pending_review"
    now_t = time.strftime("%H:%M:%S")
    if node is None:
        safe_lid = re.sub(r"[^A-Za-z0-9_\-]+", "_", lid)
        lname = str(args.get("layer_name") or lid).strip()
        out_fname = f"{safe_lid}.png"
        im.save(layers_dir / out_fname)
        new_node = {
            "id": lid,
            "kind": "layer",
            "name": lname,
            "filename": out_fname,
            "type": "MCP写入层",
            "blend_mode": "normal",
            "opacity": 100,
            "default_hidden": False,
            "status": status,
            "progress": {"state": "done", "percent": 100, "stage": "MCP 已写入", "updated_at": now_t},
            "review": {"note": "", "shift": None, "updated_at": now_t},
        }
        l00_idx = next((i for i, n in enumerate(tree) if n.get("is_original")), -1)
        tree.insert(l00_idx if l00_idx >= 0 else 0, new_node)
    else:
        if node.get("is_original"):
            raise ValueError("不允许覆盖 L00 原画参考层")
        out_fname = str(node.get("filename") or f"{lid}.png")
        im.save(layers_dir / out_fname)
        node["filename"] = out_fname
        node["status"] = status
        node["progress"] = {"state": "done", "percent": 100, "stage": "MCP 已更新", "updated_at": now_t}

    data["tree"] = srv.strip_runtime_fields(tree)
    cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    if hasattr(srv, "invalidate_layer_cache"):
        try:
            srv.invalidate_layer_cache(pid, lid)
        except Exception:
            pass
    publish_event("layer_updated", {"project_id": pid, "layer_id": lid, "source": "mcp"})
    return {"ok": True, "project_id": pid, "layer_id": lid, "filename": out_fname, "size": list(im.size)}


def _tool_update_layer_review(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    lid = str(args.get("layer_id") or "").strip()
    status = str(args.get("status") or "").strip()
    note = str(args.get("note") or "").strip()
    if status not in ("approved", "rework", "pending_review"):
        raise ValueError("status 必须是 approved / rework / pending_review")
    data, cfg_path = srv.load_project(pid)
    tree = srv.ensure_tree(data)
    node = srv.find_node_in_tree(tree, lid)
    if not node:
        raise ValueError(f"找不到图层 {lid}")
    node["status"] = status
    rev = dict(node.get("review") or {})
    if note or status == "rework":
        rev["note"] = note
    rev["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    node["review"] = rev
    data["tree"] = srv.strip_runtime_fields(tree)
    cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    publish_event("review_changed", {"project_id": pid, "layer_id": lid, "status": status, "note": rev.get("note", "")})
    return {"ok": True, "project_id": pid, "layer_id": lid, "status": status, "note": rev.get("note", "")}


def _tool_run_qc_scan(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    if not pid:
        raise ValueError("缺少必填参数 project_id")
    data, cfg_path = srv.load_project(pid)
    report = scan_project_defects(data, cfg_path)
    return {"ok": True, "project_id": pid, "report": report}


def _tool_export_psd(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    only_approved = bool(args.get("only_approved", False))
    if not pid:
        raise ValueError("缺少必填参数 project_id")
    data, cfg_path = srv.load_project(pid)
    with srv.app.test_request_context(f"/api/projects/{pid}/export/psd?only_approved={'1' if only_approved else '0'}"):
        resp = srv.export_psd(pid)
    if isinstance(resp, tuple) and len(resp) >= 2 and int(resp[1]) >= 400:
        raise RuntimeError(f"导出 PSD 失败（HTTP {resp[1]}）")
    out_psd = cfg_path.parent / f"{pid}.psd"
    if not out_psd.exists():
        raise RuntimeError("PSD 导出未生成目标文件")
    return {"ok": True, "project_id": pid, "psd_path": str(out_psd), "size_bytes": out_psd.stat().st_size}


def _tool_export_spine42(args: dict[str, Any]) -> dict[str, Any]:
    srv = _srv()
    pid = str(args.get("project_id") or "").strip()
    only_approved = bool(args.get("only_approved", False))
    if not pid:
        raise ValueError("缺少必填参数 project_id")
    data, cfg_path = srv.load_project(pid)
    from spine42_exporter import build_spine42_zip_bytes
    zip_bytes, summary = build_spine42_zip_bytes(
        data,
        cfg_path,
        srv,
        rig_blueprint=None,
        only_approved=only_approved,
    )
    out_zip = cfg_path.parent / f"{pid}_Spine42_Skeleton.zip"
    out_zip.write_bytes(zip_bytes)
    return {
        "ok": True,
        "project_id": pid,
        "zip_path": str(out_zip),
        "size_bytes": len(zip_bytes),
        **summary,
    }


def _tool_get_active_settings_summary(_args: dict[str, Any]) -> dict[str, Any]:
    st = load_user_settings()
    api_cfg = st.get("api") or {}
    return {
        "ok": True,
        "version": APP_VERSION,
        "theme": st.get("theme"),
        "layout": st.get("layout"),
        "previewMaxEdge": st.get("previewMaxEdge"),
        "activeWorkspacePreset": st.get("activeWorkspacePreset"),
        "api_provider": api_cfg.get("provider"),
        "api_model": api_cfg.get("model"),
        "api_key_configured": bool(str(api_cfg.get("apiKey") or "").strip()),
        "wallpaper_enabled": bool((st.get("wallpaper") or {}).get("enabled")),
    }


_TOOL_HANDLERS = {
    "get_workbench_status": _tool_get_workbench_status,
    "list_projects": _tool_list_projects,
    "get_project_detail": _tool_get_project_detail,
    "get_layer_image_path": _tool_get_layer_image_path,
    "get_rework_queue": _tool_get_rework_queue,
    "import_image_project": _tool_import_image_project,
    "upload_layer_png": _tool_upload_layer_png,
    "update_layer_review": _tool_update_layer_review,
    "run_qc_scan": _tool_run_qc_scan,
    "export_psd": _tool_export_psd,
    "export_spine42": _tool_export_spine42,
    "get_active_settings_summary": _tool_get_active_settings_summary,
}


@mcp_bp.route("/mcp", methods=["GET"])
def mcp_info():
    """方便浏览器或脚本检查内置 MCP 服务是否在线。"""
    st = load_user_settings()
    cfg = st.get("mcp") or {}
    return jsonify({
        "ok": True,
        "name": "layercraft-studio",
        "version": APP_VERSION,
        "protocol": "MCP Streamable HTTP (JSON-RPC 2.0)",
        "protocolVersion": MCP_PROTOCOL_VERSION,
        "enabled": cfg.get("enabled", True),
        "requireToken": bool(cfg.get("requireToken", False)),
        "endpoint": request.url,
        "toolCount": len(MCP_TOOLS),
        "tools": [t["name"] for t in MCP_TOOLS],
    })


@mcp_bp.route("/mcp", methods=["POST"])
def mcp_jsonrpc():
    """标准 MCP Streamable HTTP JSON-RPC 2.0 入口。"""
    denied = _check_mcp_access()
    if denied is not None:
        return denied

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": -32700, "message": "Invalid JSON-RPC payload"},
        }), 400

    req_id = payload.get("id")
    method = str(payload.get("method") or "").strip()
    params = payload.get("params") or {}

    if method == "initialize":
        return jsonify({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {
                    "name": "layercraft-studio",
                    "version": APP_VERSION,
                },
            },
        })

    if method in ("notifications/initialized", "initialized"):
        return ("", 204)

    if method == "ping":
        return jsonify({"jsonrpc": "2.0", "id": req_id, "result": {}})

    if method == "tools/list":
        return jsonify({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"tools": MCP_TOOLS},
        })

    if method == "tools/call":
        tool_name = str(params.get("name") or "").strip()
        tool_args = params.get("arguments") or {}
        if not isinstance(tool_args, dict):
            return jsonify({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "arguments must be an object"},
            }), 200
        handler = _TOOL_HANDLERS.get(tool_name)
        if not handler:
            return jsonify({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Unknown tool: {tool_name}"},
            }), 200
        try:
            res = handler(tool_args)
            return jsonify({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False, indent=2)}],
                    "isError": False,
                },
            })
        except Exception as exc:
            return jsonify({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)}],
                    "isError": True,
                },
            })

    return jsonify({
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Unsupported MCP method: {method}"},
    }), 200
