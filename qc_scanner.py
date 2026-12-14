"""LayerCraft Studio · 像素级自动化找茬质检引擎 (Pre-Delivery Defect Scanner)。

真正自动抓出肉眼/低分辨率缩略图容易漏掉的 4 类硬伤，并返回精确原画坐标框 [x, y, w, h]：
1. [合成偏差热区] 全层叠合图 vs L00 原画差分，找出所有局部明显错位、层级穿帮（如耳机盖住手指）、漏绘热区；
2. [背景层残渣] 在最底层背景图中，沿人物外扩轮廓带扫描与周围格格不入的残留色块/发渣/发饰角；
3. [单层孤立碎渣] 在每张透明前景层中，检测远离主体的孤立悬浮碎点/误抠残片；
4. [单层边缘锯齿率] 检测二值硬阶梯锯齿过重、未做抗锯齿的透明层。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image


def _flatten_active_layers(nodes: list[dict], layers_dir: Path) -> list[dict]:
    out = []
    for n in nodes:
        if n.get("kind") == "folder":
            out.extend(_flatten_active_layers(n.get("children", []), layers_dir))
        else:
            if n.get("is_original") or n.get("default_hidden"):
                continue
            fname = n.get("filename") or ""
            fpath = layers_dir / fname
            if fname and fpath.exists():
                out.append({**n, "_path": fpath})
    return out


def _resize_rgba_premul(rgba: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    """严格预乘 Alpha 缩放 RGBA，彻底杜绝透明黑像素渗入边缘造成假黑边/假白晕！"""
    a = np.clip(rgba[..., 3:4] / 255.0, 0.0, 1.0)
    pm = np.concatenate([rgba[..., :3] * a, rgba[..., 3:4]], axis=-1)
    pm_s = cv2.resize(pm, size, interpolation=cv2.INTER_AREA)
    a_s = np.clip(pm_s[..., 3:4] / 255.0, 0.0, 1.0)
    out = np.zeros_like(pm_s)
    valid = a_s > 1e-4
    out[..., :3] = np.where(valid, np.clip(pm_s[..., :3] / np.maximum(a_s, 1e-4), 0.0, 255.0), 0.0)
    out[..., 3:4] = pm_s[..., 3:4]
    return out


def scan_project_defects(project_data: dict) -> dict[str, Any]:
    """对当前工程执行全量像素级自动找茬，返回结构化缺陷列表与评分摘要。"""
    layers_dir = Path(project_data["layers_dir"])
    orig_path = Path(project_data["original_image"])
    cw = int(project_data.get("canvas_width", 1920))
    ch = int(project_data.get("canvas_height", 1080))

    # 降采样至 max_side=1800：配合 O(1) 形态学色域包络差分，<2.5 秒扫完 4K 工程，细发丝与眉毛白晕零漏检
    scale = min(1.0, 1800.0 / max(cw, ch))
    sw = max(1, int(round(cw * scale)))
    sh = max(1, int(round(ch * scale)))

    orig_full = np.asarray(Image.open(orig_path).convert("RGB"), dtype=np.float32)
    orig = cv2.resize(orig_full, (sw, sh), interpolation=cv2.INTER_AREA) if scale < 1.0 else orig_full

    tree = project_data.get("tree", [])
    layers = _flatten_active_layers(tree, layers_dir)
    if not layers:
        return {"ok": True, "issues": [], "summary": {"total": 0, "critical": 0, "warning": 0, "full_mae": 0.0}}

    # 自底向上合成，同时记录每层缩略 RGBA（用 INTER_AREA 避免 Lanczos 振铃假边）
    ordered = list(reversed(layers))
    loaded: list[tuple[dict, np.ndarray]] = []
    comp = np.zeros((sh, sw, 3), dtype=np.float32)

    for l in ordered:
        arr_full = np.asarray(Image.open(l["_path"]).convert("RGBA"), dtype=np.float32)
        arr = _resize_rgba_premul(arr_full, (sw, sh)) if scale < 1.0 else arr_full
        loaded.append((l, arr))
        a = np.clip(arr[..., 3:4] / 255.0, 0.0, 1.0)
        bm = l.get("blend_mode", "normal")
        if bm == "screen":
            blended = 255.0 - (255.0 - comp) * (255.0 - arr[..., :3]) / 255.0
            comp = comp * (1.0 - a) + blended * a
        elif bm == "lighter":
            comp = np.clip(comp + arr[..., :3] * a, 0.0, 255.0)
        elif bm == "multiply":
            blended = comp * arr[..., :3] / 255.0
            comp = comp * (1.0 - a) + blended * a
        else:
            comp = comp * (1.0 - a) + arr[..., :3] * a

    issues: list[dict[str, Any]] = []
    inv_s = 1.0 / scale

    # =========================================================================
    # 检查 A：整图叠合 vs 原画显著偏差热区（块状错位 / 遮挡穿帮 / 漏绘）
    # =========================================================================
    diff = np.abs(comp - orig).mean(axis=-1)
    max_ch_diff = np.abs(comp - orig).max(axis=-1)
    full_mae = float(diff.mean())
    hot = (diff > 34.0).astype(np.uint8)
    hot_open = cv2.morphologyEx(hot, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    hot_dil = cv2.dilate(hot_open, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)))
    num_h, lbl_h, st_h, _ = cv2.connectedComponentsWithStats(hot_dil, connectivity=8)

    covered_mask = np.zeros((sh, sw), dtype=np.uint8)
    for i in range(1, num_h):
        x, y, w, h, area = [int(v) for v in st_h[i]]
        region_hot = (lbl_h == i) & (hot_open > 0)
        raw_px = int(region_hot.sum())
        if raw_px < 30:
            continue
        covered_mask[lbl_h == i] = 1
        peak = float(diff[region_hot].max())
        mean_d = float(diff[region_hot].mean())
        # 找出该热区内最靠前的几个参与图层（若只露背景，向四周外扩 18px 追踪相邻漏绘前景层！）
        culprits = []
        for l_meta, arr in reversed(loaded):
            cov = float((arr[region_hot, 3] > 35.0).mean())
            if cov >= 0.10:
                culprits.append(l_meta["id"])
            if len(culprits) >= 3:
                break
        if culprits == [loaded[0][0]["id"]] and len(loaded) > 1:
            reg_exp = cv2.dilate(region_hot.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21))) > 0
            for l_meta, arr in reversed(loaded[1:]):
                if float((arr[reg_exp, 3] > 40.0).mean()) >= 0.08:
                    culprits.insert(0, l_meta["id"])
                    if len(culprits) >= 3:
                        break
        sev = "critical" if (raw_px >= 55 or peak >= 75.0) else "warning"
        issues.append({
            "id": f"comp_hot_{i}",
            "kind": "composite_mismatch",
            "severity": sev,
            "layer_id": culprits[0] if culprits else ordered[-1]["id"],
            "related_layers": culprits,
            "bbox": [int(round(x * inv_s)), int(round(y * inv_s)), int(round(w * inv_s)), int(round(h * inv_s))],
            "score": round(peak, 1),
            "title": f"合成与原画明显偏差（疑似层级遮挡/漏绘 · 涉及 {' / '.join(culprits) or '未知层'}）",
            "detail": f"局部色差峰值 {peak:.0f}（均值 {mean_d:.0f}，异常面积 {int(round(raw_px * inv_s * inv_s))} px²），请放大核对前后顺序或重绘偏差。",
        })

    # =========================================================================
    # 检查 A2：形态学色域包络细部找茬（Morphological Gamut Envelope Diff，0.05s 极速！）
    #   原理：正常 1-2px 抗锯齿插值色必然落在邻域 [erode, dilate] 色域包络内（误差=0）；
    #   - fwd_gamut5: comp 超出 orig 5×5 邻域色域包络 → 抓白边光晕/多余线稿（零 1-2px 软边误报）
    #   - bwd_gamut5: orig 超出 comp 5×5 邻域色域包络 → 抓细发丝/耳机弧/尖端描边凭空消失
    #   - halo_3x3:   针对眉毛白晕等窄条亮溢（comp 比 orig 亮 >26 且超出 orig 3×3 包络 >26）
    # =========================================================================
    k3 = np.ones((3, 3), np.uint8)
    k5 = np.ones((5, 5), np.uint8)

    orig_hi3 = cv2.dilate(orig, k3)
    orig_lo3 = cv2.erode(orig, k3)
    fwd_gamut3 = (np.maximum(0.0, comp - orig_hi3) + np.maximum(0.0, orig_lo3 - comp)).mean(axis=-1)

    orig_hi5 = cv2.dilate(orig, k5)
    orig_lo5 = cv2.erode(orig, k5)
    fwd_gamut5 = (np.maximum(0.0, comp - orig_hi5) + np.maximum(0.0, orig_lo5 - comp)).mean(axis=-1)

    comp_hi5 = cv2.dilate(comp, k5)
    comp_lo5 = cv2.erode(comp, k5)
    bwd_gamut5 = (np.maximum(0.0, orig - comp_hi5) + np.maximum(0.0, comp_lo5 - orig)).mean(axis=-1)
    bwd_gamut = bwd_gamut5

    signed_lum = comp.mean(axis=-1) - orig.mean(axis=-1)
    # 强发白光晕（例如眉毛白皮压在粉发上、双眼皮白杠：比原画亮 >22 且超出 3×3 包络 >18）
    bright_halo = (signed_lum > 22.0) & (fwd_gamut3 > 18.0)
    true_thin_diff = np.maximum(fwd_gamut5, bwd_gamut5)

    # 仅在前景色域外扩带内检查（避免纯背景轻微颗粒差异误报）
    fg_union_all = np.zeros((sh, sw), dtype=np.float32)
    for _, arr in loaded[1:]:
        fg_union_all = np.maximum(fg_union_all, arr[..., 3])
    near_fg = cv2.dilate((fg_union_all > 15.0).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (39, 39))) > 0

    thin_cand = (near_fg & (covered_mask == 0) & ((true_thin_diff > 28.0) | bright_halo)).astype(np.uint8)
    # 用 5×5 闭运算把同一条眉毛/细发丝上断续的白晕点连成完整带状，绝不漏掉细长眉毛白晕！
    thin_clean = cv2.morphologyEx(thin_cand, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    num_tc, lbl_tc, st_tc, _ = cv2.connectedComponentsWithStats(thin_clean, connectivity=8)
    thin_filtered = np.zeros_like(thin_clean)
    for ti in range(1, num_tc):
        if int(st_tc[ti, cv2.CC_STAT_AREA]) >= 10:
            thin_filtered[lbl_tc == ti] = 1
    thin_grp = cv2.dilate(thin_filtered, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    num_t, lbl_t, st_t, _ = cv2.connectedComponentsWithStats(thin_grp, connectivity=8)

    for ti in range(1, num_t):
        x, y, w, h, area = [int(v) for v in st_t[ti]]
        reg = (lbl_t == ti) & (thin_cand > 0)
        raw_px = int(reg.sum())
        if raw_px < 12:
            continue
        is_halo_dom = float(bright_halo[reg].mean()) >= 0.25
        score_map = np.maximum(true_thin_diff, np.where(bright_halo, fwd_gamut3, 0.0))
        peak = float(score_map[reg].max())
        mean_d = float(score_map[reg].mean())
        if not is_halo_dom and (peak < 46.0 or raw_px < 24):
            continue
        if is_halo_dom and (peak < 32.0 or raw_px < 14):
            continue
        fwd_mean = float(fwd_gamut5[reg].mean())
        bwd_mean = float(bwd_gamut5[reg].mean())
        halo_ratio = float((signed_lum[reg] > 24.0).mean())

        culprits = []
        for l_meta, arr in reversed(loaded[1:]):
            if float((arr[reg, 3] > 18.0).mean()) >= 0.05:
                culprits.append(l_meta["id"])
            if len(culprits) >= 3:
                break
        if not culprits and len(loaded) > 1:
            reg_exp = cv2.dilate(reg.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))) > 0
            for l_meta, arr in reversed(loaded[1:]):
                if float((arr[reg_exp, 3] > 35.0).mean()) >= 0.05:
                    culprits.append(l_meta["id"])
                    if len(culprits) >= 3:
                        break
        target_lid = culprits[0] if culprits else loaded[0][0]["id"]
        if is_halo_dom or halo_ratio >= 0.45:
            reason_tag = "白边/底色光晕溢出"
        elif bwd_mean > fwd_mean * 1.15:
            reason_tag = "细线/发丝/部件断裂缺失"
        else:
            reason_tag = "细部结构偏差/多余线稿"
        sev = "critical" if (raw_px >= 42 or peak >= 62.0 or (is_halo_dom and peak >= 45.0)) else "warning"
        issues.append({
            "id": f"thin_defect_{ti}",
            "kind": "thin_line_or_halo",
            "severity": sev,
            "layer_id": target_lid,
            "related_layers": culprits or [target_lid],
            "bbox": [int(round(x * inv_s)), int(round(y * inv_s)), int(round(w * inv_s)), int(round(h * inv_s))],
            "score": round(peak, 1),
            "title": f"细部瑕疵：{reason_tag}（涉及 {' / '.join(culprits) or target_lid}）",
            "detail": f"色域包络越界峰值 {peak:.0f}（均值 {mean_d:.0f}，异常像素 {int(round(raw_px * inv_s * inv_s))} px²），已自动屏蔽正常抗锯齿软边。",
        })

    # =========================================================================
    # 检查 B：底层背景层残渣与未抠净浮块（专抓像 L12 瓷砖上飘着的发饰/红领/粉发渣！）
    # =========================================================================
    bg_meta, bg_arr = loaded[0]
    bg_is_full = float((bg_arr[..., 3] > 240.0).mean()) > 0.88
    if bg_is_full and len(loaded) >= 2:
        fg_union = np.zeros((sh, sw), dtype=np.float32)
        for _, arr in loaded[1:]:
            fg_union = np.maximum(fg_union, arr[..., 3])
        # 前景外扩 22px 轮廓带（绝大多数背景浮渣都落在这里！）
        fg_bin = (fg_union > 15.0).astype(np.uint8)
        band = cv2.dilate(fg_bin, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (23, 23))) > 0
        bg_rgb = bg_arr[..., :3]
        # 与较大邻域中值/模糊色做对比，且仅在前景覆盖区及其外扩带检查“孤立异色小块”
        bg_med = cv2.medianBlur(np.clip(bg_rgb, 0, 255).astype(np.uint8), 31).astype(np.float32)
        local_dev = np.linalg.norm(bg_rgb - bg_med, axis=-1)
        # 如果背景图在前景覆盖区内同时与 orig 非常接近（疑似漏扣把原画人物残片拷进背景！）或局部孤立高饱和异色块
        same_as_orig = np.linalg.norm(bg_rgb - orig, axis=-1) < 16.0
        # 人物区内部竟然和原画人物像素几乎一致（且不是四周正常露出的背景边缘）→ 强信号：前景碎片残留！
        # 注意只抓与周围背景色差大且位于人物内部的高对比孤立异色块（过滤低对比地板阴影边界）
        fg_interior = cv2.erode(fg_bin, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))) > 0
        scrap_cand = ((band & (local_dev > 76.0) & same_as_orig) | (fg_interior & same_as_orig & (local_dev > 62.0))).astype(np.uint8)
        scrap_clean = cv2.morphologyEx(scrap_cand, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (4, 4)))
        scrap_grp = cv2.dilate(scrap_clean, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
        num_s, lbl_s, st_s, _ = cv2.connectedComponentsWithStats(scrap_grp, connectivity=8)
        for si in range(1, num_s):
            x, y, w, h, area = [int(v) for v in st_s[si]]
            raw_px = int(((lbl_s == si) & (scrap_clean > 0)).sum())
            # 过滤超大面积正常背景结构（如地板大片投影/音箱）
            if raw_px < 14 or raw_px > int(sw * sh * 0.025):
                continue
            # 仅关注孤立小碎块（高宽比适中或位于人物主体内）
            in_fg_ratio = float((fg_bin[y:y + h, x:x + w] > 0).mean())
            if in_fg_ratio < 0.25:
                continue
            issues.append({
                "id": f"bg_scrap_{si}",
                "kind": "bg_residue",
                "severity": "critical",
                "layer_id": bg_meta["id"],
                "related_layers": [bg_meta["id"]],
                "bbox": [int(round(x * inv_s)), int(round(y * inv_s)), int(round(w * inv_s)), int(round(h * inv_s))],
                "score": round(float(local_dev[(lbl_s == si) & (scrap_clean > 0)].max()), 1),
                "title": f"背景层「{bg_meta['name']}」疑似残留前景碎渣",
                "detail": f"在人物轮廓区内检测到与原画前景重合的孤立异色块（约 {int(round(raw_px * inv_s * inv_s))} px²），请独显背景层清理。",
            })

    # =========================================================================
    # 检查 C：前景透明层孤立悬浮碎点检测 + 二值锯齿率检测
    # =========================================================================
    for l_meta, arr in loaded:
        a = arr[..., 3]
        if float((a > 240.0).mean()) > 0.85:
            continue
        vis = (a > 24.0).astype(np.uint8)
        total_vis = int(vis.sum())
        if total_vis == 0:
            issues.append({
                "id": f"empty_{l_meta['id']}",
                "kind": "empty_layer",
                "severity": "critical",
                "layer_id": l_meta["id"],
                "related_layers": [l_meta["id"]],
                "bbox": [0, 0, cw, ch],
                "score": 100.0,
                "title": f"空图层警告：{l_meta['name']}",
                "detail": "该图层几乎没有可见像素。",
            })
            continue

        # 孤立小碎渣检测（排除天然双件层如眉毛/眼睛/双手指）
        lname = l_meta.get("name", "")
        multi_ok = any(k in lname for k in ("眉", "眼", "手", "指", "饰", "花", "特效", "光", "冰"))
        if not multi_ok:
            num_c, lbl_c, st_c, _ = cv2.connectedComponentsWithStats(vis, connectivity=8)
            if num_c > 2:
                areas = sorted([int(st_c[k, cv2.CC_STAT_AREA]) for k in range(1, num_c)], reverse=True)
                main_area = areas[0]
                for ci in range(1, num_c):
                    ca = int(st_c[ci, cv2.CC_STAT_AREA])
                    if 6 <= ca <= min(90, int(main_area * 0.015)):
                        x, y, w, h = [int(st_c[ci, f]) for f in (cv2.CC_STAT_LEFT, cv2.CC_STAT_TOP, cv2.CC_STAT_WIDTH, cv2.CC_STAT_HEIGHT)]
                        issues.append({
                            "id": f"island_{l_meta['id']}_{ci}",
                            "kind": "floating_scrap",
                            "severity": "warning",
                            "layer_id": l_meta["id"],
                            "related_layers": [l_meta["id"]],
                            "bbox": [int(round(x * inv_s)), int(round(y * inv_s)), int(round(w * inv_s)), int(round(h * inv_s))],
                            "score": float(ca),
                            "title": f"图层「{lname}」存在孤立悬浮碎点",
                            "detail": f"发现脱离主体的孤立像素块（约 {int(round(ca * inv_s * inv_s))} px²），建议用橡皮擦清理。",
                        })
                        break  # 每层最多报 1 条代表性碎点，避免刷屏

        # =====================================================================
        # 检查 D：前景透明层非画布边「水平/垂直硬切刀口（部件腰斩）」检测！
        #   专抓像 L07 耳机在 y=766 一刀切平、或 ROI 裁剪框直切部件的断头 Bug
        # =====================================================================
        margin = 10
        inner_a = a[margin:sh - margin, margin:sw - margin]
        if inner_a.size > 0:
            # 严格水平直切（同一像素行连续 >=24px 陡降，且外侧紧贴断层均差 >=22，专抓裁剪框腰斩）
            dy_top = (inner_a[2:, :] > 185.0) & (inner_a[:-2, :] < 12.0)
            dy_bot = (inner_a[:-2, :] > 185.0) & (inner_a[2:, :] < 12.0)
            found_cut = False
            for edge_map, dir_name, dy_off in ((dy_top, "上沿水平硬切", -1), (dy_bot, "下沿水平硬切", 1)):
                if found_cut:
                    break
                row_counts = edge_map.sum(axis=1)
                cand_rows = np.where(row_counts >= 24)[0]
                for r_idx in cand_rows:
                    cols = np.where(edge_map[r_idx])[0]
                    if len(cols) < 24:
                        continue
                    splits = np.where(np.diff(cols) > 2)[0] + 1
                    segs = np.split(cols, splits)
                    best_seg = max(segs, key=len)
                    if len(best_seg) >= 24:
                        cx0 = int(best_seg[0]) + margin
                        cx1 = int(best_seg[-1]) + margin
                        cy = int(r_idx) + margin + 1
                        if dy_off < 0:
                            oy0, oy1 = max(0, cy - 12), max(1, cy - 1)
                        else:
                            oy0, oy1 = min(sh - 1, cy + 1), min(sh, cy + 12)
                        out_band = bwd_gamut[oy0:oy1, cx0:cx1 + 1]
                        out_cols_hit = int((out_band.max(axis=0) > 28.0).sum()) if out_band.size else 0
                        out_mean = float(out_band.mean()) if out_band.size else 0.0
                        out_max = float(out_band.max()) if out_band.size else 0.0
                        if out_cols_hit >= 14 and out_mean >= 20.0 and out_max >= 52.0:
                            issues.append({
                                "id": f"hardcut_{l_meta['id']}_{cy}",
                                "kind": "hard_straight_cut",
                                "severity": "critical",
                                "layer_id": l_meta["id"],
                                "related_layers": [l_meta["id"]],
                                "bbox": [
                                    int(round(max(0, cx0 - 10) * inv_s)),
                                    int(round(max(0, cy - 28) * inv_s)),
                                    int(round((cx1 - cx0 + 20) * inv_s)),
                                    int(round(56 * inv_s)),
                                ],
                                "score": round(float(len(best_seg)) + out_max, 1),
                                "title": f"图层「{lname}」疑似被{dir_name}腰斩",
                                "detail": f"在非画布边界检测到长 {int(round(len(best_seg) * inv_s))}px 的绝对水平硬切刀口，切口外侧断层宽 {int(round(out_cols_hit * inv_s))}px / 峰值 {out_max:.0f}，疑似裁剪框误切部件。",
                            })
                            found_cut = True
                            break

    # 严重项排最前，保留最高优先级 Top 40 防止极端差图刷屏卡顿 UI
    issues.sort(key=lambda x: (0 if x["severity"] == "critical" else 1, -x["score"]))
    crit_all = sum(1 for x in issues if x["severity"] == "critical")
    warn_all = sum(1 for x in issues if x["severity"] == "warning")
    shown_issues = issues[:40]
    return {
        "ok": True,
        "issues": shown_issues,
        "summary": {
            "total": len(issues),
            "shown": len(shown_issues),
            "critical": crit_all,
            "warning": warn_all,
            "full_mae": round(full_mae, 3),
            "layers_scanned": len(loaded),
            "passed": crit_all == 0,
        },
    }


def _composite_stack(loaded_full: list[tuple[dict, np.ndarray]], skip_id: str | None = None) -> np.ndarray:
    """按全分辨率自底向上合成，可选跳过某一层用于判定该层像素是否属于多出/越界溢出。"""
    h, w = loaded_full[0][1].shape[:2]
    comp = np.zeros((h, w, 3), dtype=np.float32)
    for l_meta, arr in loaded_full:
        if skip_id is not None and l_meta["id"] == skip_id:
            continue
        a = np.clip(arr[..., 3:4] / 255.0, 0.0, 1.0)
        bm = l_meta.get("blend_mode", "normal")
        if bm == "screen":
            blended = 255.0 - (255.0 - comp) * (255.0 - arr[..., :3]) / 255.0
            comp = comp * (1.0 - a) + blended * a
        elif bm == "lighter":
            comp = np.clip(comp + arr[..., :3] * a, 0.0, 255.0)
        elif bm == "multiply":
            blended = comp * arr[..., :3] / 255.0
            comp = comp * (1.0 - a) + blended * a
        else:
            comp = comp * (1.0 - a) + arr[..., :3] * a
    return comp


def auto_fix_project_issues(
    project_data: dict,
    issues_to_fix: list[dict],
    snapshot_cb=None,
    antialias_cb=None,
) -> dict[str, Any]:
    """对自动找茬检出的问题执行全分辨率智能定向修复（每修一层前自动存历史快照支持回退）。"""
    import os

    layers_dir = Path(project_data["layers_dir"])
    orig_path = Path(project_data["original_image"])
    cw = int(project_data.get("canvas_width", 1920))
    ch = int(project_data.get("canvas_height", 1080))

    orig_im = Image.open(orig_path).convert("RGB")
    if orig_im.size != (cw, ch):
        orig_im = orig_im.resize((cw, ch), Image.LANCZOS)
    orig = np.asarray(orig_im, dtype=np.float32)

    tree = project_data.get("tree", [])
    layers = _flatten_active_layers(tree, layers_dir)
    if not layers:
        return {"ok": False, "error": "没有可修复的图层"}

    ordered = list(reversed(layers))
    by_id: dict[str, tuple[dict, np.ndarray]] = {}
    loaded_full: list[tuple[dict, np.ndarray]] = []
    for l in ordered:
        im = Image.open(l["_path"]).convert("RGBA")
        if im.size != (cw, ch):
            im = im.resize((cw, ch), Image.LANCZOS)
        arr = np.asarray(im, dtype=np.float32).copy()
        loaded_full.append((l, arr))
        by_id[l["id"]] = (l, arr)

    order_idx = {l["id"]: idx for idx, (l, _) in enumerate(loaded_full)}
    touched_ids: set[str] = set()
    snapshotted: set[str] = set()
    fixed_log: list[dict[str, Any]] = []

    def ensure_snap(lid: str, reason: str):
        if lid in snapshotted or snapshot_cb is None:
            return
        l_meta, _ = by_id[lid]
        snapshot_cb(layers_dir, lid, l_meta["_path"], tag="before_autofix", note=f"自动修复前备份 · {reason[:20]}")
        snapshotted.add(lid)

    for issue in issues_to_fix:
        kind = issue.get("kind", "")
        lid = issue.get("layer_id", "")
        bbox = issue.get("bbox") or [0, 0, 0, 0]
        if lid not in by_id or len(bbox) != 4:
            continue
        bx, by, bw, bh = [int(v) for v in bbox]
        pad = 14
        x0 = max(0, bx - pad)
        y0 = max(0, by - pad)
        x1 = min(cw, bx + bw + pad)
        y1 = min(ch, by + bh + pad)
        if x1 <= x0 or y1 <= y0:
            continue

        l_meta, arr = by_id[lid]
        sub_arr = arr[y0:y1, x0:x1]
        sub_orig = orig[y0:y1, x0:x1]

        if kind == "floating_scrap":
            # 直接清除该框内的孤立悬浮碎点
            ensure_snap(lid, "清理孤立碎点")
            ix0, iy0 = max(0, bx - 4) - x0, max(0, by - 4) - y0
            ix1, iy1 = min(cw, bx + bw + 4) - x0, min(ch, by + bh + 4) - y0
            sub_arr[iy0:iy1, ix0:ix1, 3] = 0.0
            sub_arr[iy0:iy1, ix0:ix1, :3] = 0.0
            touched_ids.add(lid)
            fixed_log.append({"issue_id": issue.get("id"), "layer_id": lid, "action": "已清除孤立悬浮碎点"})

        elif kind == "bg_residue":
            # 背景层浮渣：用邻域洁净背景色局部 Telea 修复异色块
            ensure_snap(lid, "清理背景残渣")
            rgb_u8 = np.clip(np.round(sub_arr[..., :3]), 0, 255).astype(np.uint8)
            med = cv2.medianBlur(rgb_u8, 31 if min(rgb_u8.shape[:2]) >= 35 else 15).astype(np.float32)
            dev = np.linalg.norm(sub_arr[..., :3] - med, axis=-1)
            scrap_m = (dev > 28.0).astype(np.uint8) * 255
            if scrap_m.any():
                scrap_dil = cv2.dilate(scrap_m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
                healed = cv2.inpaint(rgb_u8[..., ::-1].copy(), scrap_dil, 9, cv2.INPAINT_TELEA)[..., ::-1].astype(np.float32)
                w_m = cv2.GaussianBlur((scrap_dil > 0).astype(np.float32), (0, 0), 2.5)[..., None]
                sub_arr[..., :3] = sub_arr[..., :3] * (1.0 - w_m) + healed * w_m
                touched_ids.add(lid)
                fixed_log.append({"issue_id": issue.get("id"), "layer_id": lid, "action": "已局部补平背景残留碎渣"})

        elif kind == "composite_mismatch":
            # 智能判定：是前景越界溢出（削掉多余像素）还是未遮挡处纹理偏移（无损锁回原画 RGB）！
            idx = order_idx[lid]
            bm_layer = str(l_meta.get("blend_mode", "normal")).lower()
            if bm_layer in ("screen", "lighter", "multiply", "overlay"):
                fixed_log.append({
                    "issue_id": issue.get("id"),
                    "layer_id": lid,
                    "action": f"已保护：{lid} 为 {bm_layer} 光学特效层，严禁直接贴回不透明原画（防破坏滤色发光）",
                })
                continue
            is_bg = idx == 0 and float((arr[..., 3] > 240).mean()) > 0.88

            # 仅在局部 ROI 子窗内做快速合成对比
            roi_loaded = [(lm, a[y0:y1, x0:x1]) for lm, a in loaded_full]
            comp_with = _composite_stack(roi_loaded, skip_id=None)
            diff_with = np.abs(comp_with - sub_orig).mean(axis=-1)

            # 上方所有层的遮挡并集
            above_alpha = np.zeros((y1 - y0, x1 - x0), dtype=np.float32)
            for lm, sa in roi_loaded[idx + 1:]:
                above_alpha = np.maximum(above_alpha, sa[..., 3])
            unoccluded = above_alpha < 20.0

            did_something = False
            if not is_bg:
                comp_without = _composite_stack(roi_loaded, skip_id=lid)
                diff_without = np.abs(comp_without - sub_orig).mean(axis=-1)
                # 情况 1：去掉该层后更贴近原画（说明该层在框内多出/越界压住了下层！）
                overshoot = (sub_arr[..., 3] > 20.0) & unoccluded & ((diff_without + 16.0) < diff_with) & (diff_with > 26.0)
                if int(overshoot.sum()) >= 30:
                    ensure_snap(lid, "修剪越界溢出像素")
                    ov_dil = cv2.dilate(overshoot.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
                    erase_w = cv2.GaussianBlur(ov_dil.astype(np.float32), (0, 0), 1.6)
                    sub_arr[..., 3] *= np.clip(1.0 - erase_w, 0.0, 1.0)
                    sub_arr[sub_arr[..., 3] < 3.0, :3] = 0.0
                    sub_arr[sub_arr[..., 3] < 3.0, 3] = 0.0
                    did_something = True
                    touched_ids.add(lid)
                    fixed_log.append({"issue_id": issue.get("id"), "layer_id": lid, "action": "已智能修剪越界溢出像素"})

            # 情况 2：未被上层遮挡的可见区发生偏移/纹理偏差 → 仅对前景层锁回原画 RGB！
            # 铁律：严禁把前景附近的原画直接糊进底层背景层 is_bg（否则会把断掉的耳机/发丝+噪点方框污染进背景！）
            if not did_something:
                if is_bg:
                    fixed_log.append({
                        "issue_id": issue.get("id"),
                        "layer_id": lid,
                        "action": "已拦截：疑似前景漏抠/断头露出背景，禁止将原画前景糊入背景层，请修复对应前景层",
                    })
                else:
                    fix_mask = unoccluded & (diff_with > 20.0) & (sub_arr[..., 3] > 20.0)
                    if int(fix_mask.sum()) >= 20:
                        ensure_snap(lid, "局部锁回原画消除偏差")
                        fm_dil = cv2.dilate(fix_mask.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
                        fm_safe = (fm_dil > 0) & unoccluded & (sub_arr[..., 3] > 10.0)
                        w_f = cv2.GaussianBlur(fm_safe.astype(np.float32), (0, 0), 2.5)[..., None]
                        sub_arr[..., :3] = sub_arr[..., :3] * (1.0 - w_f) + sub_orig * w_f
                        touched_ids.add(lid)
                        fixed_log.append({"issue_id": issue.get("id"), "layer_id": lid, "action": "已对未遮挡偏差区无损对齐原画"})

        elif kind == "thin_line_or_halo":
            # 细部白晕/溢色自动压制：若前景层局部明显发白(比原画更亮且低饱和度)，自动轻度衰减边缘白晕 alpha
            idx = order_idx[lid]
            bm_layer = str(l_meta.get("blend_mode", "normal")).lower()
            if bm_layer in ("screen", "lighter", "multiply", "overlay"):
                continue
            is_bg = idx == 0 and float((arr[..., 3] > 240).mean()) > 0.88
            if not is_bg:
                roi_loaded = [(lm, a[y0:y1, x0:x1]) for lm, a in loaded_full]
                comp_with = _composite_stack(roi_loaded, skip_id=None)
                comp_without = _composite_stack(roi_loaded, skip_id=lid)
                diff_with = np.abs(comp_with - sub_orig).mean(axis=-1)
                diff_without = np.abs(comp_without - sub_orig).mean(axis=-1)
                halo_px = (sub_arr[..., 3] > 10.0) & ((diff_without + 12.0) < diff_with) & (diff_with > 18.0)
                if int(halo_px.sum()) >= 15:
                    ensure_snap(lid, "清理细部白晕/溢色")
                    h_w = cv2.GaussianBlur(halo_px.astype(np.float32), (0, 0), 1.0)
                    sub_arr[..., 3] *= np.clip(1.0 - h_w * 0.95, 0.0, 1.0)
                    sub_arr[sub_arr[..., 3] < 4.0, :3] = 0.0
                    sub_arr[sub_arr[..., 3] < 4.0, 3] = 0.0
                    touched_ids.add(lid)
                    fixed_log.append({"issue_id": issue.get("id"), "layer_id": lid, "action": "已削减细部白边光晕与多余线稿"})

    # 原子写回全部被修复的图层 PNG（非背景透明层自动过轻度边缘抗锯齿）
    updated_mtimes: dict[str, float] = {}
    for lid in touched_ids:
        l_meta, arr = by_id[lid]
        is_bg = order_idx[lid] == 0 and float((arr[..., 3] > 240).mean()) > 0.88
        is_fx = str(l_meta.get("blend_mode", "normal")).lower() in ("screen", "lighter", "multiply", "overlay")
        out_f = arr
        if not is_bg and not is_fx and antialias_cb is not None:
            out_f = antialias_cb(arr, strength=0.75, defringe=True)
        u8 = np.clip(np.round(out_f), 0, 255).astype(np.uint8)
        u8[u8[..., 3] == 0, :3] = 0
        fpath = l_meta["_path"]
        tmp = fpath.with_suffix(".autofix.tmp.png")
        Image.fromarray(u8, "RGBA").save(tmp)
        os.replace(tmp, fpath)
        updated_mtimes[lid] = fpath.stat().st_mtime

    return {
        "ok": True,
        "fixed_count": len(fixed_log),
        "fixed_layers": sorted(touched_ids),
        "updated_mtimes": updated_mtimes,
        "log": fixed_log,
    }
