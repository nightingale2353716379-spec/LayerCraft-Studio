"""LayerCraft Studio · 专业级 Spine 4.2.40 可编辑骨架包 (ZIP) 导出引擎 v2。

对齐专业 Spine 动态壁纸生产规范：
1. 标准父子主干骨骼树 + 部位分色（color）：
   root -> 身体 -> [身体转面 / 身体转面反向 / 左胸 / 右胸 / 左手臂 / 右手臂 / 脖颈 -> 头部 -> 头部转面(左眼睛/右眼睛) + 头发总控]
2. 像素中轴自动追踪多节骨骼链（Chain Bones）：
   基于 NumPy 对头发、飘带、裙摆、前景手臂的 Alpha 轮廓做 PCA 主轴与分段重心追踪，沿真实发丝/丝带弯曲走向生成 3~4 节串联链骨（_1 -> _2 -> _3 -> _4）。
3. 自动权重网格附件（Weighted Mesh）：
   自动生成带规范外轮廓 hull 与内部网格点的 Spine 4.2 Mesh，并按距离场给每节链骨分配平滑权重，结合精确逆向运动学保证 Bind Pose 0.00px 零偏移。
4. 原生 Spine 4.2 Physics Constraints（物理约束）：
   为发丝、飘带、裙摆链骨自动配置 rotate / inertia / damping / mass / wind 物理约束，导入 Spine 4.2.40+ 拖拽身体或播放即可自动产生物理甩动。
5. 开箱即用的中文多段动画：
   内置「待机」（呼吸+2.5D微转+分层相位延迟飘动）、「眨眼」（独立眼部轨道）、「微风飘动」（多节波浪传递）三套动画。
"""
from __future__ import annotations

import hashlib
import io
import json
import math
import re
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


BLEND_MAP_SPINE = {
    "normal": "normal",
    "screen": "screen",
    "lighter": "additive",
    "add": "additive",
    "multiply": "multiply",
}

# Spine 4.2 RRGGBBAA 骨骼配色表（按功能部位分区，打开 Spine 视口一眼分辨）
COLOR_BODY = "00ff07ff"        # 翠绿：躯干 / 脖颈 / 头部主轴
COLOR_TURN = "df00ffff"        # 洋红：2.5D 身体转面 / 头部转面
COLOR_TURN_REV = "9b59b6ff"    # 紫罗兰：2.5D 身体转面反向
COLOR_CHEST = "ff6700ff"       # 亮橙：左胸 / 右胸弹性骨
COLOR_EYE = "00d2ffff"         # 青蓝：左眼睛 / 右眼睛
COLOR_HAND = "fffc00ff"        # 明黄：前景手掌 / 手臂链
COLOR_FX = "5ef2d6ff"          # 冰青：前景粒子 / 蝴蝶 / 羽毛
COLOR_HAIR_ROOT = "004bffff"   # 宝蓝：头发总控

HAIR_CHAIN_PALETTE = [
    "0095ffff",  # 晴空蓝
    "38e8ffff",  # 冰青
    "a855f7ff",  # 幻紫
    "ec4899ff",  # 樱粉
    "4f46e5ff",  # 靛蓝
    "22d3eeff",  # 碧青
]
RIBBON_CHAIN_PALETTE = [
    "ff6700ff",  # 活力橙
    "ffb000ff",  # 暖金
    "ff3b7fff",  # 玫红
    "10b981ff",  # 翡翠绿
]

CHAIN_ROLES = {"front_hair", "side_hair", "back_hair", "body_acc", "body_cloth", "hand_fore"}
HEAD_ATTACHED_ROLES = {
    "head", "head_ear", "head_brow",
    "eye_lid_upper", "eye_lid_lower", "eye_iris", "eye_sclera", "eye_combo",
    "front_hair", "side_hair",
}
PHYSICS_PRESETS = {
    "front_hair": {"rotate": 0.34, "inertia": 0.45, "damping": 0.86, "mass": 1.4, "wind": 5.5},
    "side_hair":  {"rotate": 0.42, "inertia": 0.55, "damping": 0.84, "mass": 1.9, "wind": 8.5},
    "back_hair":  {"rotate": 0.48, "inertia": 0.62, "damping": 0.82, "mass": 2.4, "wind": 11.5},
    "body_acc":   {"rotate": 0.52, "inertia": 0.65, "damping": 0.80, "mass": 2.2, "wind": 13.5},
    "body_cloth": {"rotate": 0.36, "inertia": 0.50, "damping": 0.86, "mass": 2.6, "wind": 7.5},
}


def _safe_name(raw: str, fallback: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\s]+', "_", (raw or "").strip()).strip("_")
    return (cleaned[:36] or fallback)


def _auto_role(name: str) -> str:
    n = (name or "").lower()
    if any(k in n for k in ("背景", "星空", "天幕", "天空", "宇宙", "云雾", "星云", "bg", "back_ground", "景深")):
        return "bg_far"
    if (any(k in n for k in ("丁达尔", "光束", "光晕", "光团", "星尘", "白羽", "羽毛", "花瓣", "粒子", "特效", "萤火", "fx"))
            or ("蝴蝶" in n and "蝴蝶结" not in n)):
        return "fx_fore"
    if any(k in n for k in ("睫毛", "上眼", "eyelid")):
        return "eye_lid_upper"
    if any(k in n for k in ("瞳", "虹膜", "高光", "iris")):
        return "eye_iris"
    if any(k in n for k in ("双眼", "眼部", "眼睛", "eye")):
        return "eye_combo"
    if any(k in n for k in ("眉毛", "brow")):
        return "head_brow"
    has_hair_word = bool(re.search(r"(前发|刘海|碎发|后发|长发|垂发|侧发(?!带)|马尾|hair|bang)", n))
    if not has_hair_word and any(k in n for k in ("发箍", "头箍", "头冠", "皇冠", "王冠", "发冠", "headband", "tiara", "crown")):
        return "head"
    if any(k in n for k in ("刘海", "前发", "bang", "front_hair")):
        return "front_hair"
    if re.search(r"(侧发(?!带)|鬓|耳坠|side_hair)", n):
        return "side_hair"
    if any(k in n for k in ("后发", "长发", "马尾", "双马尾", "发尾", "back_hair")):
        return "back_hair"
    if any(k in n for k in ("脸", "光头", "头", "脖", "face", "head")):
        return "head"
    if any(k in n for k in ("手掌", "右手", "左手", "手指", "手臂", "伸出", "hand", "arm")):
        return "hand_fore"
    if any(k in n for k in ("丝带", "飘带", "飘尾", "披肩", "披风", "ribbon", "cape", "吊坠", "沙漏", "胸针")):
        return "body_acc"
    if any(k in n for k in ("裙", "衣", "礼服", "袖", "胸", "躯干", "身", "body", "dress", "skirt")):
        return "body_cloth"
    return "body_core"


def _dist_point_to_seg(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    seg_len2 = vx * vx + vy * vy
    if seg_len2 < 1e-6:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * vx + (py - ay) * vy) / seg_len2))
    proj_x = ax + t * vx
    proj_y = ay + t * vy
    return math.hypot(px - proj_x, py - proj_y)


def _trace_pixel_centerline(
    crop_rgba: Image.Image,
    left: int,
    top: int,
    root_target_px: tuple[float, float],
    num_segs: int,
    x_mask_range: tuple[float, float] | None = None,
) -> list[tuple[float, float]] | None:
    """从图层透明通道自动追踪主轴中线，返回 num_segs+1 个画布像素坐标点 (root -> tip)。
    可选 x_mask_range=(x_min_local_frac, x_max_local_frac) 用于将左右对称的宽后发/宽裙摆拆成左右双链。
    """
    w, h = crop_rgba.size
    max_side = 160
    scale = min(1.0, max_side / max(1, w, h))
    sw = max(8, int(round(w * scale)))
    sh = max(8, int(round(h * scale)))
    alpha = np.asarray(crop_rgba.getchannel("A").resize((sw, sh), Image.Resampling.BILINEAR), dtype=np.float32)

    if x_mask_range is not None:
        x0_i = max(0, int(round(x_mask_range[0] * sw)))
        x1_i = min(sw, int(round(x_mask_range[1] * sw)))
        sub_mask = np.zeros_like(alpha, dtype=bool)
        sub_mask[:, x0_i:x1_i] = True
        ys, xs = np.nonzero((alpha >= 28.0) & sub_mask)
        if len(xs) < 24:
            return None
    else:
        ys, xs = np.nonzero(alpha >= 28.0)
        if len(xs) < 20:
            p0 = (left + w * 0.5, top + h * 0.1)
            p1 = (left + w * 0.5, top + h * 0.9)
            if math.hypot(p1[0] - root_target_px[0], p1[1] - root_target_px[1]) < math.hypot(p0[0] - root_target_px[0], p0[1] - root_target_px[1]):
                p0, p1 = p1, p0
            return [
                (p0[0] + (p1[0] - p0[0]) * (k / num_segs), p0[1] + (p1[1] - p0[1]) * (k / num_segs))
                for k in range(num_segs + 1)
            ]

    wts = alpha[ys, xs]
    w_sum = float(wts.sum())
    mx = float((xs * wts).sum() / w_sum)
    my = float((ys * wts).sum() / w_sum)

    dx = xs - mx
    dy = ys - my
    cxx = float((wts * dx * dx).sum() / w_sum)
    cxy = float((wts * dx * dy).sum() / w_sum)
    cyy = float((wts * dy * dy).sum() / w_sum)

    # 2x2 对称协方差矩阵的最大特征向量（主轴方向）
    trace = cxx + cyy
    det_term = math.sqrt(max(0.0, (cxx - cyy) ** 2 + 4.0 * cxy * cxy))
    eig1 = 0.5 * (trace + det_term)
    if abs(cxy) > 1e-6:
        vx, vy = eig1 - cyy, cxy
    elif cxx >= cyy:
        vx, vy = 1.0, 0.0
    else:
        vx, vy = 0.0, 1.0
    vlen = math.hypot(vx, vy) or 1.0
    vx, vy = vx / vlen, vy / vlen

    proj = dx * vx + dy * vy
    t_lo = float(np.percentile(proj, 5))
    t_hi = float(np.percentile(proj, 95))
    span_px = (t_hi - t_lo) / max(scale, 1e-6)
    if span_px < 48.0:
        num_segs = max(2, min(num_segs, 2))

    # 比较两端谁离父骨骼锚点更近 -> 更近的一端作为发根/链根
    end_lo_px = (left + (mx + t_lo * vx) / scale, top + (my + t_lo * vy) / scale)
    end_hi_px = (left + (mx + t_hi * vx) / scale, top + (my + t_hi * vy) / scale)
    d_lo = math.hypot(end_lo_px[0] - root_target_px[0], end_lo_px[1] - root_target_px[1])
    d_hi = math.hypot(end_hi_px[0] - root_target_px[0], end_hi_px[1] - root_target_px[1])
    if d_hi < d_lo:
        t_start, t_end = t_hi, t_lo
    else:
        t_start, t_end = t_lo, t_hi

    band_half = max(abs(t_end - t_start) / (num_segs * 1.45), 2.0)
    raw_pts: list[tuple[float, float]] = []
    for k in range(num_segs + 1):
        frac = k / num_segs
        tk = t_start + (t_end - t_start) * frac
        mask = np.abs(proj - tk) <= band_half
        if int(mask.sum()) >= 6:
            bw = wts[mask]
            bsum = float(bw.sum())
            cx = float((xs[mask] * bw).sum() / bsum)
            cy = float((ys[mask] * bw).sum() / bsum)
        else:
            cx = mx + tk * vx
            cy = my + tk * vy
        raw_pts.append((left + cx / scale, top + cy / scale))

    # 对中间节点做 1 次温和拉普拉斯平滑，消除锯齿同时贴紧发丝/飘带弯曲轮廓
    if len(raw_pts) >= 3:
        smoothed = [raw_pts[0]]
        for i in range(1, len(raw_pts) - 1):
            sx_p = 0.22 * raw_pts[i - 1][0] + 0.56 * raw_pts[i][0] + 0.22 * raw_pts[i + 1][0]
            sy_p = 0.22 * raw_pts[i - 1][1] + 0.56 * raw_pts[i][1] + 0.22 * raw_pts[i + 1][1]
            smoothed.append((sx_p, sy_p))
        smoothed.append(raw_pts[-1])
        raw_pts = smoothed

    # 防极端重合：确保每段长度至少 16px
    clean_pts = [raw_pts[0]]
    for pt in raw_pts[1:]:
        prev = clean_pts[-1]
        if math.hypot(pt[0] - prev[0], pt[1] - prev[1]) >= 16.0:
            clean_pts.append(pt)
    if len(clean_pts) < 2:
        clean_pts.append((raw_pts[0][0], raw_pts[0][1] + max(40.0, h * 0.45)))
    return clean_pts


class _SpineRigBuilder:
    """维护 Spine 骨骼列表及其精确世界变换，保证子骨与加权网格 0.00px 精准贴合。"""

    def __init__(self) -> None:
        self.bones: list[dict[str, Any]] = []
        self.name_to_idx: dict[str, int] = {}
        self.world: dict[str, tuple[float, float, float]] = {}  # name -> (wx, wy, wrot_deg)

    def add_root(self) -> int:
        b = {"name": "root"}
        self.bones.append(b)
        self.name_to_idx["root"] = 0
        self.world["root"] = (0.0, 0.0, 0.0)
        return 0

    def add_bone_world(
        self,
        name: str,
        parent: str,
        wx: float,
        wy: float,
        wrot_deg: float = 0.0,
        length: float = 0.0,
        color: str | None = None,
        inherit: str | None = None,
    ) -> int:
        if parent not in self.world:
            parent = "root"
        px, py, prot = self.world[parent]
        dx = wx - px
        dy = wy - py
        rad = math.radians(-prot)
        lx = dx * math.cos(rad) - dy * math.sin(rad)
        ly = dx * math.sin(rad) + dy * math.cos(rad)
        lrot = (wrot_deg - prot) % 360.0
        if lrot > 180.0:
            lrot -= 360.0

        b: dict[str, Any] = {"name": name, "parent": parent}
        if length > 0.5:
            b["length"] = round(length, 2)
        if abs(lrot) > 0.01:
            b["rotation"] = round(lrot, 2)
        if abs(lx) > 0.01:
            b["x"] = round(lx, 2)
        if abs(ly) > 0.01:
            b["y"] = round(ly, 2)
        if inherit:
            b["inherit"] = inherit
        if color:
            b["color"] = color

        idx = len(self.bones)
        self.bones.append(b)
        self.name_to_idx[name] = idx
        # 用量化后的局部坐标前推真实世界变换，保证与 Spine 运行时浮点完全一致
        rad_p = math.radians(prot)
        qx = float(b.get("x", 0.0))
        qy = float(b.get("y", 0.0))
        qrot = float(b.get("rotation", 0.0))
        real_wx = px + qx * math.cos(rad_p) - qy * math.sin(rad_p)
        real_wy = py + qx * math.sin(rad_p) + qy * math.cos(rad_p)
        real_wrot = prot + qrot
        self.world[name] = (real_wx, real_wy, real_wrot)
        return idx

    def world_to_local(self, bone_name: str, wx: float, wy: float) -> tuple[float, float]:
        bx, by, brot = self.world[bone_name]
        dx = wx - bx
        dy = wy - by
        rad = math.radians(-brot)
        lx = dx * math.cos(rad) - dy * math.sin(rad)
        ly = dx * math.sin(rad) + dy * math.cos(rad)
        return (round(lx, 2), round(ly, 2))


def _build_chain_weighted_mesh(
    rig: _SpineRigBuilder,
    chain_segments: list[tuple[str, tuple[float, float], tuple[float, float]]],
    left: int,
    top: int,
    crop_w: int,
    crop_h: int,
    cw: int,
    ch: int,
    parent_anchor: tuple[str, tuple[float, float], float] | None = None,
) -> dict[str, Any]:
    """为多节链骨生成标准 Spine 4.2 加权 Mesh（外圈 hull 规范 + 根部父骨焊点防断裂权重）。"""
    aspect = crop_w / max(1.0, float(crop_h))
    if aspect >= 1.45:
        cols, rows = 8, 5
    elif aspect <= 0.68:
        cols, rows = 5, 8
    else:
        cols, rows = 6, 6

    # 1. 按 Spine 规范顺序排列顶点：先外圈 hull（顺时针一圈），再内部网格点
    ordered_grid: list[tuple[int, int]] = []
    for ix in range(cols):
        ordered_grid.append((ix, 0))
    for iy in range(1, rows):
        ordered_grid.append((cols - 1, iy))
    for ix in range(cols - 2, -1, -1):
        ordered_grid.append((ix, rows - 1))
    for iy in range(rows - 2, 0, -1):
        ordered_grid.append((0, iy))
    hull_count = len(ordered_grid)

    for iy in range(1, rows - 1):
        for ix in range(1, cols - 1):
            ordered_grid.append((ix, iy))

    grid_to_vidx = {pos: idx for idx, pos in enumerate(ordered_grid)}

    # 2. 三角剖分（每个矩形格切为 2 个三角形）
    triangles: list[int] = []
    for iy in range(rows - 1):
        for ix in range(cols - 1):
            v00 = grid_to_vidx[(ix, iy)]
            v10 = grid_to_vidx[(ix + 1, iy)]
            v11 = grid_to_vidx[(ix + 1, iy + 1)]
            v01 = grid_to_vidx[(ix, iy + 1)]
            triangles.extend([v00, v10, v11, v00, v11, v01])

    # 3. 外轮廓边（Spine JSON 规范 edges 存 2 * vertex_index）
    edges: list[int] = []
    for k in range(hull_count):
        nxt = (k + 1) % hull_count
        edges.extend([k * 2, nxt * 2])

    # 4. 计算平滑距离场权重 + 精确逆向运动学局部顶点坐标
    seg_lens = [
        math.hypot(b[0] - a[0], b[1] - a[1])
        for _, a, b in chain_segments
    ]
    avg_len = max(32.0, sum(seg_lens) / max(1, len(seg_lens)))
    sigma = max(avg_len * 0.78, 36.0)

    uvs: list[float] = []
    vertices: list[Any] = []
    for ix, iy in ordered_grid:
        u = ix / (cols - 1)
        v = iy / (rows - 1)
        uvs.extend([round(u, 5), round(v, 5)])

        # 精确 Spine 世界坐标（Y 向上，原点在画布底中）
        px = left + u * crop_w
        py = top + v * crop_h
        wx = px - cw * 0.5
        wy = ch - py

        raw_influences: list[tuple[float, str]] = []
        for bname, a_pt, b_pt in chain_segments:
            d = _dist_point_to_seg(wx, wy, a_pt[0], a_pt[1], b_pt[0], b_pt[1])
            w_val = math.exp(-((d / sigma) ** 2))
            raw_influences.append((w_val, bname))
        # 在根部接触焊点半径内额外叠加父骨锚定权重：进 Spine 4.2 弯折链骨时根部接缝依然严丝合缝不断裂！
        if parent_anchor is not None:
            p_bname, p_pt, p_rad = parent_anchor
            if p_bname in rig.name_to_idx:
                dp = math.hypot(wx - p_pt[0], wy - p_pt[1])
                if dp < p_rad * 1.45:
                    p_w = 1.65 * math.exp(-((dp / max(24.0, p_rad * 0.72)) ** 2))
                    raw_influences.append((p_w, p_bname))

        raw_influences.sort(key=lambda x: x[0], reverse=True)
        picked = [(wv, bn) for wv, bn in raw_influences[:3] if wv > 0.008]
        if not picked:
            picked = [raw_influences[0]]
        w_total = sum(wv for wv, _ in picked) or 1.0
        norm_weights = [wv / w_total for wv, _ in picked]
        # 量化并保证总权重精确等于 1.0
        q_weights = [round(w, 5) for w in norm_weights]
        q_weights[0] = round(1.0 - sum(q_weights[1:]), 5)

        vertices.append(len(picked))
        for (_, bname), qwt in zip(picked, q_weights):
            bidx = rig.name_to_idx[bname]
            lx, ly = rig.world_to_local(bname, wx, wy)
            vertices.extend([bidx, lx, ly, qwt])

    return {
        "type": "mesh",
        "uvs": uvs,
        "triangles": triangles,
        "vertices": vertices,
        "hull": hull_count,
        "edges": edges,
        "width": crop_w,
        "height": crop_h,
    }


def _hex_to_spine_rgba(hex_str: str | None, fallback: str = "38bdf8ff") -> str:
    h = (hex_str or "").strip().lstrip("#")
    if len(h) == 6:
        return (h + "ff").lower()
    if len(h) == 8:
        return h.lower()
    return fallback


def _export_from_custom_spine_rig(
    spine_rig: dict[str, Any],
    valid_items: list[dict[str, Any]],
    cw: int,
    ch: int,
    data: dict[str, Any],
) -> tuple[bytes, dict[str, Any]]:
    """1:1 导出用户在「真 Spine 4.2 绑骨工坊」构建的真实骨架（常规骨 / 递减飘带链 / 2-Bone IK / 轮廓网格与饼图权重 / 物理约束）。"""
    raw_bones = list(spine_rig.get("bones") or [])
    raw_slots = dict(spine_rig.get("slots") or {})
    raw_iks = list(spine_rig.get("ikConstraints") or [])

    def to_spine(px: float, py: float) -> tuple[float, float]:
        return (round(px - cw * 0.5, 2), round(ch - py, 2))

    # 1. 拓扑排序保证父骨一定先于子骨写入
    by_id: dict[str, dict[str, Any]] = {str(b.get("id")): b for b in raw_bones if b.get("id")}
    ordered_bones: list[dict[str, Any]] = []
    visited: set[str] = set()

    def _visit(bid: str) -> None:
        if bid in visited or bid not in by_id:
            return
        b = by_id[bid]
        pid = b.get("parent")
        if pid and str(pid) in by_id and str(pid) != bid:
            _visit(str(pid))
        visited.add(bid)
        ordered_bones.append(b)

    for b in raw_bones:
        if b.get("id"):
            _visit(str(b["id"]))

    # 2. 精确计算每根骨在 Canvas 下的世界起点与角度，再转为 Spine 4.2 (Y-up) 局部变换
    rig = _SpineRigBuilder()
    rig.add_root()
    id_to_name: dict[str, str] = {"root": "root"}
    ribbon_bones_by_prefix: dict[str, list[tuple[int, str]]] = {}
    physics_constraints: list[dict[str, Any]] = []

    for b in ordered_bones:
        bid = str(b.get("id") or "")
        if not bid or bid == "root":
            continue
        pid = str(b.get("parent") or "root")
        parent_name = id_to_name.get(pid, "root")
        raw_name = _safe_name(str(b.get("name") or bid), bid)
        bname = raw_name
        sfx = 2
        while bname in rig.name_to_idx:
            bname = f"{raw_name}_{sfx}"
            sfx += 1
        id_to_name[bid] = bname

        wx_px = float(b.get("x", cw * 0.5))
        wy_px = float(b.get("y", ch * 0.5))
        length = max(0.0, float(b.get("length", 0.0)))
        # 兼容前端 SpineRig 的角度制 rot (deg) 与弧度制 rotation (rad)
        if b.get("rot") is not None:
            rot_deg_canvas = float(b.get("rot") or 0.0)
        else:
            rot_deg_canvas = math.degrees(float(b.get("rotation") or 0.0))
        sp_x, sp_y = to_spine(wx_px, wy_px)
        # Canvas Y 向下 -> Spine Y 向上，角度取负
        sp_rot_deg = round(-rot_deg_canvas, 3)
        col = _hex_to_spine_rgba(b.get("color"))
        rig.add_bone_world(bname, parent_name, sp_x, sp_y, sp_rot_deg, length, col)

        # 原生 Spine 4.2 物理约束（飘带递减链骨：第 1 根最小/不动，越往后越轻越飘）
        phys = b.get("physics") or {}
        if b.get("kind") == "ribbon" and phys.get("enabled"):
            order_idx = len(physics_constraints)
            seg_i = int(b.get("ribbonIndex", 0) or 0)
            seg_n = max(1, int(b.get("ribbonTotal", 4) or 4))
            t_ratio = seg_i / max(1, seg_n - 1)
            if seg_i > 0 or float(phys.get("rotate", 0.0)) > 0.05:
                physics_constraints.append({
                    "name": f"物理_{bname}",
                    "order": order_idx,
                    "bone": bname,
                    "rotate": round(float(phys.get("rotate", 0.35 + 0.55 * t_ratio)), 4),
                    "inertia": round(float(phys.get("inertia", 0.55)), 3),
                    "damping": round(float(phys.get("damping", 0.84)), 3),
                    "mass": round(float(phys.get("mass", 1.8 - 0.5 * t_ratio)), 2),
                    "wind": round(float(phys.get("wind", 6.0 + 10.0 * t_ratio)), 2),
                })
            # 收集同链飘带骨以便写入错帧波浪动画
            grp_key = re.sub(r"_\d+$", "", bname)
            ribbon_bones_by_prefix.setdefault(grp_key, []).append((seg_i, bname))

    # 3. 导出原生 Spine 4.2 IK Constraints（1-Bone / 2-Bone IK）
    ik_constraints: list[dict[str, Any]] = []
    for idx, ik in enumerate(raw_iks):
        b_ids = [str(x) for x in (ik.get("bones") or []) if str(x) in id_to_name]
        tgt_id = str(ik.get("target") or "")
        if not b_ids or tgt_id not in id_to_name:
            continue
        ik_name = _safe_name(str(ik.get("name") or f"IK_{idx + 1}"), f"IK_{idx + 1}")
        ik_constraints.append({
            "name": ik_name,
            "order": idx,
            "bones": [id_to_name[x] for x in b_ids],
            "target": id_to_name[tgt_id],
            # Canvas Y 向下与 Spine Y 向上互为镜像，弯折方向取反以保持完全一致的视觉弯曲！
            "bendPositive": not bool(ik.get("bendPositive", True)),
            "mix": round(max(0.0, min(1.0, float(ik.get("mix", 1.0)))), 3),
        })

    # 4. 导出全部插槽与精确加权网格 / Region 附件（Bind Pose 误差 < 0.05 px）
    slots: list[dict[str, Any]] = []
    default_attachments: dict[str, dict[str, Any]] = {}
    weighted_mesh_count = 0

    for it in valid_items:
        lid = it["id"]
        att = it["att_name"]
        left, top, right, bottom = it["bbox"]
        crop_w = max(1, int(it["w"]))
        crop_h = max(1, int(it["h"]))
        sl_cfg = raw_slots.get(lid) or {}
        bone_name = id_to_name.get(str(sl_cfg.get("boneId") or "root"), "root")

        slot_obj: dict[str, Any] = {"name": att, "bone": bone_name, "attachment": att}
        if it["blend"] != "normal":
            slot_obj["blend"] = it["blend"]
        if it["opacity"] < 100:
            alpha_hex = f"{round(it['opacity'] * 255 / 100):02x}"
            slot_obj["color"] = f"ffffff{alpha_hex}"
        slots.append(slot_obj)

        mesh_cfg = sl_cfg.get("mesh")
        verts_in = (mesh_cfg or {}).get("verts") if isinstance(mesh_cfg, dict) else None
        tris_in = (mesh_cfg or {}).get("triangles") if isinstance(mesh_cfg, dict) else None

        if isinstance(verts_in, list) and len(verts_in) >= 3 and isinstance(tris_in, list) and len(tris_in) >= 3:
            uvs: list[float] = []
            vertices_out: list[float] = []
            for v in verts_in:
                if v.get("u") is not None and v.get("v") is not None:
                    vx = float(v["u"]) * float(cw)
                    vy = float(v["v"]) * float(ch)
                else:
                    vx = float(v.get("x", left))
                    vy = float(v.get("y", top))
                u = max(0.0, min(1.0, (vx - left) / float(crop_w)))
                vv = max(0.0, min(1.0, (vy - top) / float(crop_h)))
                uvs.extend([round(u, 5), round(vv, 5)])

                sp_vx, sp_vy = to_spine(vx, vy)
                w_raw = v.get("weights")
                valid_w: list[tuple[int, str, float]] = []
                w_sum = 0.0
                if isinstance(w_raw, list):
                    w_pairs = [(item.get("boneId"), item.get("w")) for item in w_raw if isinstance(item, dict)]
                elif isinstance(w_raw, dict):
                    w_pairs = list(w_raw.items())
                else:
                    w_pairs = []
                for wb_id, wv in w_pairs:
                    wv_f = float(wv or 0.0)
                    b_n = id_to_name.get(str(wb_id))
                    if b_n and b_n in rig.name_to_idx and wv_f > 1e-4:
                        valid_w.append((rig.name_to_idx[b_n], b_n, wv_f))
                        w_sum += wv_f
                if not valid_w or w_sum <= 1e-6:
                    b_idx = rig.name_to_idx.get(bone_name, 0)
                    lx, ly = rig.world_to_local(bone_name if bone_name in rig.name_to_idx else "root", sp_vx, sp_vy)
                    vertices_out.extend([1, b_idx, round(lx, 2), round(ly, 2), 1.0])
                else:
                    valid_w.sort(key=lambda t: t[2], reverse=True)
                    valid_w = valid_w[:4]
                    norm_s = sum(t[2] for t in valid_w)
                    vertices_out.append(len(valid_w))
                    for b_idx, b_n, wv_f in valid_w:
                        lx, ly = rig.world_to_local(b_n, sp_vx, sp_vy)
                        vertices_out.extend([b_idx, round(lx, 2), round(ly, 2), round(wv_f / norm_s, 5)])

            valid_tris: list[int] = []
            n_v = len(verts_in)
            for ti in range(0, len(tris_in) - 2, 3):
                a, b_i, c = int(tris_in[ti]), int(tris_in[ti + 1]), int(tris_in[ti + 2])
                if 0 <= a < n_v and 0 <= b_i < n_v and 0 <= c < n_v and a != b_i and b_i != c and a != c:
                    valid_tris.extend([a, b_i, c])

            if valid_tris:
                default_attachments[att] = {
                    att: {
                        "type": "mesh",
                        "uvs": uvs,
                        "triangles": valid_tris,
                        "vertices": vertices_out,
                        "hull": min(n_v, 4),
                        "edges": [],
                        "width": crop_w,
                        "height": crop_h,
                    }
                }
                weighted_mesh_count += 1
                continue

        # 未建网格的槽位：按精确局部坐标写入 region 附件
        sp_cx, sp_cy = to_spine(it["cx"], it["cy"])
        lx, ly = rig.world_to_local(bone_name, sp_cx, sp_cy)
        wrot = rig.world[bone_name][2] if bone_name in rig.world else 0.0
        reg: dict[str, Any] = {
            "x": round(lx, 2),
            "y": round(ly, 2),
            "width": crop_w,
            "height": crop_h,
        }
        if abs(wrot) > 1e-3:
            reg["rotation"] = round(-wrot, 3)
        default_attachments[att] = {att: reg}

    # 5. 生成「待机」与「飘带物理」动画（严格遵循第 1 根几乎不动 -> 越往后越飘的错帧波浪规律）
    idle_bones: dict[str, Any] = {}
    wind_bones: dict[str, Any] = {}
    body_bname = id_to_name.get("bone_body")
    head_bname = id_to_name.get("bone_head")
    if body_bname:
        idle_bones[body_bname] = {
            "translate": [
                {"time": 0.0, "y": 0.0},
                {"time": 1.6, "y": 6.0},
                {"time": 3.2, "y": 0.0},
            ],
            "scale": [
                {"time": 0.0, "x": 1.0, "y": 1.0},
                {"time": 1.6, "x": 1.005, "y": 1.009},
                {"time": 3.2, "x": 1.0, "y": 1.0},
            ],
        }
    if head_bname:
        idle_bones[head_bname] = {
            "rotate": [
                {"time": 0.0, "value": 0.0},
                {"time": 0.8, "value": 1.8},
                {"time": 2.4, "value": -1.8},
                {"time": 3.2, "value": 0.0},
            ]
        }

    for grp_i, (_prefix, seg_list) in enumerate(ribbon_bones_by_prefix.items()):
        seg_list.sort(key=lambda t: t[0])
        n_seg = max(1, len(seg_list))
        for idx_s, (_orig_i, bn) in enumerate(seg_list):
            t_ratio = idx_s / max(1, n_seg - 1)
            # 第 1 根几乎不动 (0.6 deg)，越往后越短幅度越大（平方级递增 + 错帧相位）
            amp_idle = 0.6 + (t_ratio * t_ratio) * 9.5
            amp_wind = 1.0 + (t_ratio * t_ratio) * 18.0
            phase = idx_s * 0.42 + grp_i * 0.55
            idle_keys = []
            wind_keys = []
            for step in range(9):
                tm = round(step * 0.4, 2)
                ang = (step / 8.0) * math.tau - phase
                idle_keys.append({"time": tm, "value": round(math.sin(ang) * amp_idle, 2)})
                wind_keys.append({"time": tm, "value": round(math.sin(ang) * amp_wind + t_ratio * 3.5, 2)})
            idle_bones[bn] = {"rotate": idle_keys}
            wind_bones[bn] = {"rotate": wind_keys}

    skel_hash = hashlib.md5(f"spine_rig:{data.get('project_id')}:{len(rig.bones)}:{len(ik_constraints)}:{cw}x{ch}".encode("utf-8")).hexdigest()[:12]
    skeleton_json: dict[str, Any] = {
        "skeleton": {
            "hash": skel_hash,
            "spine": "4.2.40",
            "x": round(-cw * 0.5, 2),
            "y": 0.0,
            "width": cw,
            "height": ch,
            "images": "./images/",
            "audio": "",
        },
        "bones": rig.bones,
        "slots": slots,
        "skins": [{"name": "default", "attachments": default_attachments}],
        "animations": {
            "待机": {"bones": idle_bones},
            "飘带物理": {"bones": wind_bones},
        },
    }
    if ik_constraints:
        skeleton_json["ik"] = ik_constraints
    if physics_constraints:
        skeleton_json["physics"] = physics_constraints

    readme_txt = (
        f"LayerCraft Studio · 真 Spine 4.2.40 自定义骨架包\n"
        f"====================================================\n"
        f"工程名称: {data.get('title') or data.get('project_id')}\n"
        f"原始画布: {cw} x {ch} px\n"
        f"导出骨骼: {len(rig.bones)} 根（1:1 保留你在绑骨工坊中编辑的常规骨、递减飘带链与父子层级）\n"
        f"IK 约束: {len(ik_constraints)} 个原生 1-Bone / 2-Bone IK Constraints\n"
        f"加权网格: {weighted_mesh_count} 个轮廓权重 Mesh（1:1 保留彩色饼图权重刷与焊接权重）\n"
        f"物理约束: {len(physics_constraints)} 个原生 Spine 4.2 Physics Constraints\n"
        f"内置动画: 待机 / 飘带物理\n"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr("skeleton.json", json.dumps(skeleton_json, ensure_ascii=False, indent=2))
        zf.writestr("README_Spine42.txt", readme_txt)
        for it in valid_items:
            img_buf = io.BytesIO()
            it["crop"].save(img_buf, format="PNG", compress_level=3)
            zf.writestr(f"images/{it['att_name']}.png", img_buf.getvalue())

    summary = {
        "spine_version": "4.2.40",
        "mode": "custom_spine_rig",
        "bones": len(rig.bones),
        "slots": len(slots),
        "chains": len(ribbon_bones_by_prefix),
        "ik_constraints": len(ik_constraints),
        "weighted_meshes": weighted_mesh_count,
        "physics_constraints": len(physics_constraints),
        "animations": ["待机", "飘带物理"],
        "canvas": [cw, ch],
    }
    return buf.getvalue(), summary


def build_spine42_zip_bytes(
    data: dict[str, Any],
    cfg_path: Path,
    srv: Any,
    rig_blueprint: dict[str, Any] | None = None,
    only_approved: bool = False,
) -> tuple[bytes, dict[str, Any]]:
    """根据当前工程合同与 Live2D 骨架配置，生成专业级 Spine 4.2.40 可编辑骨架 ZIP 字节流。"""
    cw = int(data.get("canvas_width") or 0)
    ch = int(data.get("canvas_height") or 0)
    if cw <= 0 or ch <= 0:
        orig_p = Path(data.get("original_image") or "")
        if orig_p.exists():
            with Image.open(orig_p) as im0:
                cw, ch = im0.size
        else:
            cw, ch = 1920, 1080

    layers_dir = Path(data.get("layers_dir") or (cfg_path.parent / "layers"))
    tree = srv.ensure_tree(data)
    flat_leaves = [n for n in srv.flatten_layers(tree) if not n.get("is_original")]

    bp = rig_blueprint or {}
    bp_anchors = bp.get("anchors") or {}
    bp_roles = bp.get("roles") or {}
    bp_welds = bp.get("welds") or {}
    bp_user_layers = ((bp.get("userRig") or {}).get("layers")) or {}

    def to_spine(px: float, py: float) -> tuple[float, float]:
        return (round(px - cw * 0.5, 2), round(ch - py, 2))

    # 1. 收集有效非透明图层及其紧包围盒
    valid_items: list[dict[str, Any]] = []
    used_names: set[str] = set()
    for idx, node in enumerate(reversed(flat_leaves), 1):
        if only_approved and node.get("status") != "approved":
            continue
        if node.get("default_hidden"):
            continue
        fname = str(node.get("filename") or "").strip()
        fpath = layers_dir / fname
        if not fname or not fpath.exists():
            continue
        im = Image.open(fpath).convert("RGBA")
        if im.size != (cw, ch):
            im = im.resize((cw, ch), Image.Resampling.LANCZOS)
        bbox = im.getbbox()
        if not bbox:
            continue
        left, top, right, bottom = bbox
        crop = im.crop(bbox)
        lid = str(node.get("id") or f"L{idx:02d}")
        base_att = _safe_name(f"{lid}_{node.get('name') or lid}", f"layer_{idx:02d}")
        att_name = base_att
        suffix = 2
        while att_name in used_names:
            att_name = f"{base_att}_{suffix}"
            suffix += 1
        used_names.add(att_name)

        role = str(bp_roles.get(lid) or _auto_role(str(node.get("name") or "")))
        blend_raw = str(node.get("blend_mode") or "normal").lower()
        opacity = max(0, min(100, int(node.get("opacity", 100) or 100)))
        valid_items.append({
            "id": lid,
            "name": str(node.get("name") or lid),
            "att_name": att_name,
            "role": role,
            "blend": BLEND_MAP_SPINE.get(blend_raw, "normal"),
            "opacity": opacity,
            "bbox": bbox,
            "crop": crop,
            "cx": (left + right) * 0.5,
            "cy": (top + bottom) * 0.5,
            "w": right - left,
            "h": bottom - top,
        })

    if not valid_items:
        raise RuntimeError("没有可导出的可见非透明图层")

    # 1.5 若用户在「真 Spine 4.2 绑骨工坊」构建了自定义骨架，1:1 原样导出全部骨骼 / IK / 物理 / 饼图权重网格！
    custom_spine_rig = bp.get("spineRig")
    if isinstance(custom_spine_rig, dict) and len(custom_spine_rig.get("bones") or []) > 1:
        return _export_from_custom_spine_rig(custom_spine_rig, valid_items, cw, ch, data)

    # 2. 推算角色核心解剖坐标（优先采纳用户在画布拖过的主关节）
    head_item = next((it for it in valid_items if it["role"] == "head"), None)
    body_item = next((it for it in valid_items if it["role"] in ("body_core", "body_cloth")), None)

    if bp_anchors.get("bodyPivotX") is not None:
        body_px = (float(bp_anchors["bodyPivotX"]), float(bp_anchors["bodyPivotY"]))
    elif body_item:
        body_px = (body_item["cx"], body_item["bbox"][3] - body_item["h"] * 0.14)
    else:
        body_px = (cw * 0.5, ch * 0.78)

    if bp_anchors.get("headPivotX") is not None:
        neck_px = (float(bp_anchors["headPivotX"]), float(bp_anchors["headPivotY"]))
    elif head_item:
        neck_px = (head_item["cx"], head_item["bbox"][3] - head_item["h"] * 0.12)
    else:
        neck_px = (body_px[0], body_px[1] - ch * 0.24)

    head_center_px = (
        head_item["cx"] if head_item else neck_px[0],
        (head_item["cy"] - head_item["h"] * 0.04) if head_item else (neck_px[1] - ch * 0.10),
    )
    head_top_px = (
        float(bp_anchors["headTopX"]) if bp_anchors.get("headTopX") is not None else head_center_px[0],
        float(bp_anchors["headTopY"]) if bp_anchors.get("headTopY") is not None else (
            (head_item["bbox"][1] + head_item["h"] * 0.12) if head_item else (head_center_px[1] - ch * 0.09)
        ),
    )

    if bp_anchors.get("eyeLeftX") is not None:
        eye_l_px = (float(bp_anchors["eyeLeftX"]), float(bp_anchors["eyeLeftY"]))
        eye_r_px = (float(bp_anchors["eyeRightX"]), float(bp_anchors["eyeRightY"]))
    elif head_item:
        hw, hh = head_item["w"], head_item["h"]
        eye_y = head_item["bbox"][1] + hh * 0.44
        eye_l_px = (head_item["cx"] - hw * 0.16, eye_y)
        eye_r_px = (head_item["cx"] + hw * 0.16, eye_y)
    else:
        eye_l_px = (head_center_px[0] - cw * 0.028, head_center_px[1] - ch * 0.01)
        eye_r_px = (head_center_px[0] + cw * 0.028, head_center_px[1] - ch * 0.01)

    chest_mid_px = (
        body_px[0] * 0.45 + neck_px[0] * 0.55,
        body_px[1] * 0.42 + neck_px[1] * 0.58,
    )
    chest_span = max(cw * 0.036, (body_item["w"] * 0.16) if body_item else cw * 0.04)
    chest_l_px = (chest_mid_px[0] - chest_span, chest_mid_px[1])
    chest_r_px = (chest_mid_px[0] + chest_span, chest_mid_px[1])

    body_sp = to_spine(*body_px)
    chest_sp = to_spine(*chest_mid_px)
    chest_l_sp = to_spine(*chest_l_px)
    chest_r_sp = to_spine(*chest_r_px)
    neck_sp = to_spine(*neck_px)
    head_sp = to_spine(*head_center_px)
    head_top_sp = to_spine(*head_top_px)
    eye_l_sp = to_spine(*eye_l_px)
    eye_r_sp = to_spine(*eye_r_px)

    # 3. 构建专业分级主干骨架（对齐真实 Spine 生产习惯）
    rig = _SpineRigBuilder()
    rig.add_root()

    body_len = max(60.0, math.hypot(neck_sp[0] - body_sp[0], neck_sp[1] - body_sp[1]))
    body_rot = math.degrees(math.atan2(neck_sp[1] - body_sp[1], neck_sp[0] - body_sp[0]))
    rig.add_bone_world("身体", "root", body_sp[0], body_sp[1], body_rot, body_len * 0.65, COLOR_BODY)
    rig.add_bone_world("身体转面", "身体", chest_sp[0], chest_sp[1], 0.0, 0.0, COLOR_TURN)
    rig.add_bone_world("身体转面反向", "身体", chest_sp[0], chest_sp[1] - 24.0, 0.0, 0.0, COLOR_TURN_REV)
    rig.add_bone_world("左胸", "身体转面", chest_l_sp[0], chest_l_sp[1], 0.0, 0.0, COLOR_CHEST)
    rig.add_bone_world("右胸", "身体转面", chest_r_sp[0], chest_r_sp[1], 0.0, 0.0, COLOR_CHEST)

    neck_len = max(36.0, math.hypot(head_sp[0] - neck_sp[0], head_sp[1] - neck_sp[1]))
    neck_rot = math.degrees(math.atan2(head_sp[1] - neck_sp[1], head_sp[0] - neck_sp[0]))
    rig.add_bone_world("脖颈", "身体", neck_sp[0], neck_sp[1], neck_rot, neck_len * 0.55, COLOR_BODY)

    head_len = max(64.0, math.hypot(head_top_sp[0] - head_sp[0], head_top_sp[1] - head_sp[1]) * 1.1)
    head_rot = math.degrees(math.atan2(head_top_sp[1] - head_sp[1], head_top_sp[0] - head_sp[0]))
    rig.add_bone_world("头部", "脖颈", head_sp[0], head_sp[1], head_rot, head_len, COLOR_BODY)
    rig.add_bone_world("头部转面", "头部", head_sp[0], head_sp[1], 0.0, 0.0, COLOR_TURN)
    rig.add_bone_world("左眼睛", "头部转面", eye_l_sp[0], eye_l_sp[1], 0.0, 0.0, COLOR_EYE)
    rig.add_bone_world("右眼睛", "头部转面", eye_r_sp[0], eye_r_sp[1], 0.0, 0.0, COLOR_EYE)
    rig.add_bone_world("头发总控", "头部", head_top_sp[0], head_top_sp[1], 0.0, 0.0, COLOR_HAIR_ROOT)

    # 4. 为每个图层绑定骨骼链 + 自动权重网格 + Spine 4.2 物理约束
    slots: list[dict[str, Any]] = []
    default_attachments: dict[str, Any] = {}
    physics_constraints: list[dict[str, Any]] = []
    chain_groups: list[dict[str, Any]] = []  # 用于生成波浪延迟动画
    fx_bones: list[str] = []
    weighted_mesh_count = 0
    hair_color_idx = 0
    ribbon_color_idx = 0

    # 记录每层第一/末段骨名，供手指挂手掌等二级解剖父级使用
    layer_tip_bone: dict[str, str] = {}

    for it in valid_items:
        role = it["role"]
        att = it["att_name"]
        left, top, right, bottom = it["bbox"]
        crop = it["crop"]
        u_cfg = bp_user_layers.get(it["id"]) if isinstance(bp_user_layers, dict) else None
        u_chains = (
            u_cfg.get("chains")
            if isinstance(u_cfg, dict) and not u_cfg.get("skip") and isinstance(u_cfg.get("chains"), list) and len(u_cfg.get("chains")) > 0
            else None
        )
        u_parent = str(u_cfg.get("parentBone") or "").strip() if isinstance(u_cfg, dict) else ""
        if u_parent.startswith("chain:"):
            ref_lid = u_parent[6:]
            u_parent = layer_tip_bone.get(ref_lid, "身体")
        if u_parent and u_parent not in rig.name_to_idx:
            u_parent = "头部" if u_parent == "头发总控" else "身体"

        slot_obj: dict[str, Any] = {"name": att, "bone": "root", "attachment": att}
        if it["blend"] != "normal":
            slot_obj["blend"] = it["blend"]
        if it["opacity"] < 100:
            alpha_hex = f"{int(round(it['opacity'] * 2.55)):02x}"
            slot_obj["color"] = f"ffffff{alpha_hex}"

        # 判断是否需要多节链骨 + 自动权重 Mesh（优先采纳用户在剥洋葱绑骨里拉的骨链！）
        use_chain = (not (isinstance(u_cfg, dict) and u_cfg.get("skip"))) and (
            bool(u_chains) or ((role in CHAIN_ROLES) and (max(it["w"], it["h"]) >= 110))
        )

        if use_chain:
            weld_info = bp_welds.get(it["id"]) if isinstance(bp_welds, dict) else None
            if role in ("front_hair", "side_hair"):
                parent_bone = u_parent or "头发总控"
                root_target = (float(weld_info["x"]), float(weld_info["y"])) if weld_info else head_top_px
                num_segs = 3
                chain_color = HAIR_CHAIN_PALETTE[hair_color_idx % len(HAIR_CHAIN_PALETTE)]
                hair_color_idx += 1
            elif role == "back_hair":
                parent_bone = u_parent or "头发总控"
                root_target = (float(weld_info["x"]), float(weld_info["y"])) if weld_info else head_top_px
                num_segs = 4
                chain_color = HAIR_CHAIN_PALETTE[hair_color_idx % len(HAIR_CHAIN_PALETTE)]
                hair_color_idx += 1
            elif role == "hand_fore":
                parent_bone = u_parent or "身体"
                root_target = (float(weld_info["x"]), float(weld_info["y"])) if weld_info else chest_mid_px
                num_segs = 3
                chain_color = COLOR_HAND
            else:
                parent_bone = u_parent or "身体"
                root_target = (float(weld_info["x"]), float(weld_info["y"])) if weld_info else (chest_mid_px if role == "body_acc" else body_px)
                num_segs = 4 if role == "body_acc" else 3
                chain_color = RIBBON_CHAIN_PALETTE[ribbon_color_idx % len(RIBBON_CHAIN_PALETTE)]
                ribbon_color_idx += 1

            chain_prefix = _safe_name(f"{it['id']}_{it['name'][:8]}", it["id"])
            chain_segments: list[tuple[str, tuple[float, float], tuple[float, float]]] = []
            branch_specs: list[tuple[str, list[tuple[float, float]], str]] = []

            if u_chains:
                for ci, uc in enumerate(u_chains):
                    pts_norm = uc.get("points") or []
                    if len(pts_norm) < 2:
                        continue
                    pts_px = [(float(p["x"]) * cw, float(p["y"]) * ch) for p in pts_norm]
                    raw_col = str(uc.get("color") or "").lstrip("#")
                    c_hex = (raw_col + "ff") if len(raw_col) == 6 else (raw_col if len(raw_col) == 8 else chain_color)
                    br_name = chain_prefix if len(u_chains) == 1 else f"{chain_prefix}_链{ci + 1}"
                    branch_specs.append((br_name, pts_px, c_hex))

            if not branch_specs:
                # 若为横跨角色中轴左右两侧的宽大后发或宽裙摆，自动拆成左右双支链（防跨头/跨裙水平横桥！）
                split_center_x = head_center_px[0] if role == "back_hair" else body_px[0]
                split_frac = (split_center_x - left) / max(1.0, float(it["w"]))
                should_dual_branch = (
                    role in ("back_hair", "body_cloth")
                    and it["w"] > it["h"] * 1.12
                    and 0.22 <= split_frac <= 0.78
                )
                if should_dual_branch:
                    sub_segs = 3
                    left_pts = _trace_pixel_centerline(crop, left, top, root_target, sub_segs, x_mask_range=(0.0, split_frac))
                    right_pts = _trace_pixel_centerline(crop, left, top, root_target, sub_segs, x_mask_range=(split_frac, 1.0))
                    if left_pts and right_pts:
                        alt_palette = HAIR_CHAIN_PALETTE if role == "back_hair" else RIBBON_CHAIN_PALETTE
                        alt_color = alt_palette[(hair_color_idx if role == "back_hair" else ribbon_color_idx) % len(alt_palette)]
                        if role == "back_hair":
                            hair_color_idx += 1
                        else:
                            ribbon_color_idx += 1
                        branch_specs.append((f"{chain_prefix}_左", left_pts, chain_color))
                        branch_specs.append((f"{chain_prefix}_右", right_pts, alt_color))

                if not branch_specs:
                    single_pts = _trace_pixel_centerline(crop, left, top, root_target, num_segs)
                    if single_pts:
                        branch_specs.append((chain_prefix, single_pts, chain_color))

            first_bone_name = parent_bone
            for br_prefix, pts_px, br_color in branch_specs:
                pts_sp = [to_spine(px, py) for px, py in pts_px]
                prev_bone = parent_bone
                seg_names: list[str] = []
                for s_i in range(len(pts_sp) - 1):
                    a_sp = pts_sp[s_i]
                    b_sp = pts_sp[s_i + 1]
                    seg_len = max(16.0, math.hypot(b_sp[0] - a_sp[0], b_sp[1] - a_sp[1]))
                    seg_rot = math.degrees(math.atan2(b_sp[1] - a_sp[1], b_sp[0] - a_sp[0]))
                    bname = f"{br_prefix}_{s_i + 1}"
                    while bname in rig.name_to_idx:
                        bname += "x"
                    rig.add_bone_world(bname, prev_bone, a_sp[0], a_sp[1], seg_rot, seg_len, br_color)
                    if first_bone_name == parent_bone:
                        first_bone_name = bname
                    chain_segments.append((bname, a_sp, b_sp))
                    seg_names.append(bname)
                    prev_bone = bname

                    # 为头发/飘带/裙摆链骨挂接原生 Spine 4.2 Physics Constraint
                    if role in PHYSICS_PRESETS:
                        p_cfg = PHYSICS_PRESETS[role]
                        tip_ratio = (s_i + 1) / max(1, len(pts_sp) - 1)
                        if s_i > 0 or role in ("back_hair", "body_acc"):
                            physics_constraints.append({
                                "name": f"物理_{bname}",
                                "order": len(physics_constraints),
                                "bone": bname,
                                "rotate": round(p_cfg["rotate"] * (0.55 + 0.55 * tip_ratio), 4),
                                "inertia": round(p_cfg["inertia"], 3),
                                "damping": round(p_cfg["damping"], 3),
                                "mass": round(p_cfg["mass"] * (1.15 - 0.30 * tip_ratio), 2),
                                "wind": round(p_cfg["wind"] * (0.65 + 0.45 * tip_ratio), 2),
                            })
                if seg_names:
                    chain_groups.append({"role": role, "bones": seg_names})
                    layer_tip_bone[it["id"]] = seg_names[-1]

            slot_obj["bone"] = first_bone_name
            slots.append(slot_obj)

            # 根部焊点父骨防断裂锚定（首条链起骨点附近网格顶点分配父骨权重）
            p_anchor = None
            if chain_segments and parent_bone in rig.name_to_idx and parent_bone != "root":
                root_sp = chain_segments[0][1]
                w_rad = float(weld_info.get("radius", 64.0)) if isinstance(weld_info, dict) else max(42.0, min(it["w"], it["h"]) * 0.14)
                p_anchor = (parent_bone, root_sp, max(36.0, min(160.0, w_rad)))

            mesh_att = _build_chain_weighted_mesh(
                rig=rig,
                chain_segments=chain_segments,
                left=left,
                top=top,
                crop_w=it["w"],
                crop_h=it["h"],
                cw=cw,
                ch=ch,
                parent_anchor=p_anchor,
            )
            default_attachments[att] = {att: mesh_att}
            weighted_mesh_count += 1
        else:
            # 刚性或前景独立挂件：使用精确 Region 附件（严格遵循解剖父级）
            if u_parent:
                bone_name = u_parent
            elif role in ("bg_far", "bg_mid"):
                bone_name = "root"
            elif role in ("eye_lid_upper", "eye_lid_lower", "eye_iris", "eye_sclera", "eye_combo"):
                bone_name = "左眼睛" if it["cx"] < head_center_px[0] else "右眼睛"
            elif role in HEAD_ATTACHED_ROLES:
                bone_name = "头部转面" if role == "head_brow" else "头部"
            elif role == "fx_fore":
                bone_name = f"特效_{it['id']}"
                while bone_name in rig.name_to_idx:
                    bone_name += "x"
                c_sp = to_spine(it["cx"], it["cy"])
                rig.add_bone_world(bone_name, "root", c_sp[0], c_sp[1], 0.0, 0.0, COLOR_FX)
                fx_bones.append(bone_name)
            else:
                bone_name = "身体"

            slot_obj["bone"] = bone_name
            slots.append(slot_obj)

            center_sp = to_spine(it["cx"], it["cy"])
            lx, ly = rig.world_to_local(bone_name, center_sp[0], center_sp[1])
            _, _, brot = rig.world[bone_name]
            att_rot = round((-brot) % 360.0, 2)
            if att_rot > 180.0:
                att_rot -= 360.0
            reg_att: dict[str, Any] = {
                "x": lx,
                "y": ly,
                "width": it["w"],
                "height": it["h"],
            }
            if abs(att_rot) > 0.01:
                reg_att["rotation"] = att_rot
            default_attachments[att] = {att: reg_att}

    # 5. 生成 3 套中文开箱可播动画：「待机」「眨眼」「微风飘动」
    idle_bones: dict[str, Any] = {
        "身体": {
            "translate": [
                {"time": 0.0, "y": 0.0, "curve": [0.667, 0.0, 1.333, 0.0, 0.667, 0.0, 1.333, 9.0]},
                {"time": 2.0, "y": 9.0, "curve": [2.667, 0.0, 3.333, 0.0, 2.667, 9.0, 3.333, 0.0]},
                {"time": 4.0, "y": 0.0},
            ],
            "scale": [
                {"time": 0.0, "x": 1.0, "y": 1.0},
                {"time": 2.0, "x": 1.008, "y": 1.012},
                {"time": 4.0, "x": 1.0, "y": 1.0},
            ],
        },
        "身体转面": {
            "translate": [
                {"time": 0.0, "x": 0.0, "y": 0.0},
                {"time": 1.0, "x": 6.0, "y": 3.0},
                {"time": 3.0, "x": -6.0, "y": -2.0},
                {"time": 4.0, "x": 0.0, "y": 0.0},
            ],
        },
        "左胸": {
            "translate": [
                {"time": 0.0, "y": 0.0},
                {"time": 2.15, "y": 5.5},
                {"time": 4.0, "y": 0.0},
            ],
        },
        "右胸": {
            "translate": [
                {"time": 0.0, "y": 0.0},
                {"time": 2.15, "y": 5.5},
                {"time": 4.0, "y": 0.0},
            ],
        },
        "头部": {
            "rotate": [
                {"time": 0.0, "value": 0.0},
                {"time": 1.1, "value": 1.8},
                {"time": 3.0, "value": -1.6},
                {"time": 4.0, "value": 0.0},
            ],
        },
    }

    wind_bones: dict[str, Any] = {}
    for g_idx, cg in enumerate(chain_groups):
        role = cg["role"]
        b_list = cg["bones"]
        base_amp = 4.2 if role in ("back_hair", "body_acc") else (2.4 if role in ("front_hair", "side_hair") else 1.8)
        wind_mul = 2.1 if role in ("back_hair", "body_acc", "side_hair", "front_hair") else 1.2
        sign = 1.0 if (g_idx % 2 == 0) else -1.0

        for seg_i, bname in enumerate(b_list):
            # 链骨逐节递增幅度 + 0.25s 相位延迟，做出真正的波浪传递感
            amp_idle = round(base_amp * (0.55 + 0.35 * seg_i) * sign, 2)
            amp_wind = round(base_amp * wind_mul * (0.60 + 0.40 * seg_i) * sign, 2)
            lag = (seg_i * 0.28) % 4.0
            t1 = round((1.0 + lag) % 4.0, 3)
            t2 = round((3.0 + lag) % 4.0, 3)
            pts_idle = sorted([
                (0.0, round(amp_idle * 0.25, 2)),
                (t1, amp_idle),
                (t2, -amp_idle),
                (4.0, round(amp_idle * 0.25, 2)),
            ], key=lambda x: x[0])
            idle_bones[bname] = {
                "rotate": [{"time": t, "value": val} for t, val in pts_idle]
            }
            pts_wind = sorted([
                (0.0, round(amp_wind * 0.35, 2)),
                (t1, amp_wind),
                (t2, round(-amp_wind * 0.75, 2)),
                (4.0, round(amp_wind * 0.35, 2)),
            ], key=lambda x: x[0])
            wind_bones[bname] = {
                "rotate": [{"time": t, "value": val} for t, val in pts_wind]
            }

    for f_idx, fbn in enumerate(fx_bones):
        dy = 14.0 if (f_idx % 2 == 0) else -12.0
        dx = 10.0 if (f_idx % 2 == 0) else -9.0
        idle_bones[fbn] = {
            "translate": [
                {"time": 0.0, "x": 0.0, "y": 0.0},
                {"time": 2.0, "x": dx, "y": dy},
                {"time": 4.0, "x": 0.0, "y": 0.0},
            ]
        }

    blink_bones = {
        "左眼睛": {
            "scale": [
                {"time": 0.0, "x": 1.0, "y": 1.0},
                {"time": 0.6, "x": 1.0, "y": 1.0},
                {"time": 0.72, "x": 1.04, "y": 0.08},
                {"time": 0.90, "x": 1.0, "y": 1.0},
                {"time": 2.0, "x": 1.0, "y": 1.0},
            ]
        },
        "右眼睛": {
            "scale": [
                {"time": 0.0, "x": 1.0, "y": 1.0},
                {"time": 0.6, "x": 1.0, "y": 1.0},
                {"time": 0.72, "x": 1.04, "y": 0.08},
                {"time": 0.90, "x": 1.0, "y": 1.0},
                {"time": 2.0, "x": 1.0, "y": 1.0},
            ]
        },
    }

    skel_hash = hashlib.md5(f"{data.get('project_id')}:{len(slots)}:{len(rig.bones)}:{cw}x{ch}".encode("utf-8")).hexdigest()[:12]
    skeleton_json: dict[str, Any] = {
        "skeleton": {
            "hash": skel_hash,
            "spine": "4.2.40",
            "x": round(-cw * 0.5, 2),
            "y": 0.0,
            "width": cw,
            "height": ch,
            "images": "./images/",
            "audio": "",
        },
        "bones": rig.bones,
        "slots": slots,
        "skins": [
            {
                "name": "default",
                "attachments": default_attachments,
            }
        ],
        "animations": {
            "待机": {"bones": idle_bones},
            "眨眼": {"bones": blink_bones},
            "微风飘动": {"bones": wind_bones},
        },
    }
    if physics_constraints:
        skeleton_json["physics"] = physics_constraints

    readme_txt = (
        f"LayerCraft Studio · 专业级 Spine 4.2.40 可编辑骨架包\n"
        f"====================================================\n"
        f"工程名称: {data.get('title') or data.get('project_id')}\n"
        f"原始画布: {cw} x {ch} px\n"
        f"导出骨骼: {len(rig.bones)} 根（含主干分色 + {len(chain_groups)} 条多节发丝/飘带/手臂链骨）\n"
        f"加权网格: {weighted_mesh_count} 个自动权重 Mesh（已按外圈 hull 规范排点，Bind Pose 0.00px 零偏移）\n"
        f"物理约束: {len(physics_constraints)} 个原生 Spine 4.2 Physics Constraints\n"
        f"内置动画: 待机 / 眨眼 / 微风飘动\n\n"
        f"【Spine 4.2 导入步骤】\n"
        f"1. 将本压缩包完整解压到任意不含特殊符号的文件夹。\n"
        f"2. 打开 Spine 4.2.40+ -> 主菜单「导入数据 (Import Data)」-> 选择本目录的 skeleton.json。\n"
        f"3. 保持 images/ 文件夹与 skeleton.json 同级，全部部件即自动零偏移对齐。\n"
        f"4. 切到「动画 (Animate)」模式直接预览「待机」「眨眼」「微风飘动」；\n"
        f"   拖拽「身体」「头部」即可触发发丝与飘带的原生 Spine 4.2 物理摆动，后续可随时增删网格点或精调权重。\n"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr("skeleton.json", json.dumps(skeleton_json, ensure_ascii=False, indent=2))
        zf.writestr("README_Spine42.txt", readme_txt)
        for it in valid_items:
            img_buf = io.BytesIO()
            it["crop"].save(img_buf, format="PNG", compress_level=3)
            zf.writestr(f"images/{it['att_name']}.png", img_buf.getvalue())

    summary = {
        "spine_version": "4.2.40",
        "bones": len(rig.bones),
        "slots": len(slots),
        "chains": len(chain_groups),
        "weighted_meshes": weighted_mesh_count,
        "physics_constraints": len(physics_constraints),
        "animations": ["待机", "眨眼", "微风飘动"],
        "canvas": [cw, ch],
    }
    return buf.getvalue(), summary
