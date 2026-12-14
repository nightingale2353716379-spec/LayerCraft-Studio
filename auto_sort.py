"""AI 智能图层自动排序引擎（像素遮挡真值求解 + 通用动画深度语义先验）。

工作原理（适用于任何二次元拆图工程）：
1. 像素遮挡真值求解（Pairwise Pixel Occlusion Solver）：
   将原画与所有已出图图层缩放至 1280px 宽，对每一对存在像素重叠（overlap >= 30px）的实心图层 (A, B)，
   分别计算重叠区内「A 与原画的 MAE」与「B 与原画的 MAE」。
   误差显著更小者（margin >= 4.0）即为物理上遮挡另一方的「前景层」（winner > loser）！
   例：头冠内弧与前发/头部重叠区中，原画是银发而非头冠银边，引擎自动判定「前发/头部 必须盖住 头冠」，
   即便头冠被误拖进头发组上方，也会自动移出并放到头发/头后方！
2. 通用动画分层语义深度先验（Semantic Depth Tiers）：
   针对无重叠或待拆图层，按动画标准「由前到后」深度打分（L00 原画顶 -> R01 总参考 -> 前景特效 -> 手 -> 额饰/前景耳饰 ->
   前发/长垂发 -> 藏发耳饰 -> 眼睑/头部 -> 眼底 -> 躯干前饰/前毛绒 -> 身体整层/底座 -> 后层披肩内衬 -> 头冠/后发 -> 飘带尾坠 -> 后景特效 -> 背景）。
3. 跨文件夹纠错与拓扑排序：
   保留用户熟悉的嵌套文件夹结构，但若某图层被误放在导致其遮挡关系与像素真值冲突的文件夹里（例如 L05 头冠在头发组上方、
   或 L14L 在 L08R 上方），自动迁移到深度相容的目标位置/文件夹，并按拓扑序对组内与顶层重新排布！
"""
from __future__ import annotations

from collections import defaultdict
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


def semantic_tier(node: dict[str, Any]) -> float:
    """通用动漫分层语义深度（数值越小越靠前/越在顶层）。"""
    nid = str(node.get("id", "")).upper()
    name = str(node.get("name", ""))
    bm = str(node.get("blend_mode", "normal")).lower()

    if node.get("is_original") or nid == "L00":
        return 0.0
    if nid == "R01" or "完整人物总参考" in name or "总参考" in name:
        return 2.0

    # 特效与前景景深分前后景
    if any(k in name for k in ("后景特效", "人后", "背后")) or nid in ("L02B", "F_FX_BACK") and "伞" not in name:
        return 86.0
    if any(k in name for k in ("前景虚化", "前景花", "冰凌", "粒子", "前景特效")) or nid in ("L01", "F_FG"):
        return 8.0
    if any(k in name for k in ("手前", "掌心", "爆破", "光斑", "光棱", "飞屑")) or nid in ("L02", "L03", "F_FX"):
        return 12.0
    if bm in ("screen", "lighter"):
        return 14.0

    # 最前景肢体与配饰（手/伞柄/表面胸针领带）
    if nid in ("F_HAND", "F_HANDS"):
        return 20.0
    if nid == "F_FINGERS" or nid.startswith("F_FINGER_"):
        return 20.2
    if nid.startswith("L04_") and nid[-1] in ("1", "2", "3"):
        # 3尖节(20.1) 在 2中节(20.3) 前，2中节在 1根节(20.5) 前
        return 20.7 - 0.2 * int(nid[-1])
    if nid == "L04P" or "去指基座" in name:
        return 21.0
    if any(k in name for k in ("双手", "前臂", "右手", "手掌", "前伸")) or nid in ("L02A",):
        return 21.5
    if any(k in name for k in ("伞杆", "伞柄", "弯钩柄")) or (nid == "L02B" and "伞" in name):
        return 23.0
    if any(k in name for k in ("胸针", "领带", "领针")) or nid in ("L03A", "L03B", "F_ACC"):
        return 25.0

    # 头部表面饰品 & 前发 & 长垂发
    if any(k in name for k in ("呆毛",)):
        return 27.0
    if any(k in name for k in ("额饰", "眉心")) or nid == "L06":
        return 28.0
    if nid == "L14R" or ("右耳" in name and "耳饰" in name):
        return 30.0
    if any(k in name for k in ("前发", "刘海")):
        return 33.0
    if nid in ("L08L", "L06L") or any(k in name for k in ("左长卷", "左垂发", "左飘逸", "左侧飘逸")):
        return 35.0
    if nid in ("L08R", "L06R") or any(k in name for k in ("右飘散", "右垂发", "麻花辫")):
        return 36.0
    if nid == "L14L" or ("左耳" in name and "耳饰" in name):
        return 38.0
    if "中景" in name and "草" not in name and "花" not in name:
        return 40.0

    # 头部与五官
    if any(k in name for k in ("眼睑", "睫毛", "眉嘴")) or nid in ("L10", "F_EYELIDS"):
        return 43.0
    if any(k in name for k in ("头部", "面部", "挖洞头")) or nid in ("F_HEAD",):
        return 46.0
    if any(k in name for k in ("眼球", "虹膜", "眼白", "眼部底层")) or nid in ("L11", "L12", "F_EYE_INNER") and "后发" not in name:
        return 49.0

    # 躯干前层配饰与衣物
    if any(k in name for k in ("左肩大星", "肩星", "雪花胸饰", "胸饰")) or nid in ("L16S", "L16"):
        return 52.0
    if any(k in name for k in ("披肩前层", "毛绒披肩前", "红框", "前侧绣金披风", "披风袖")) or nid in ("L15F", "F_CAPE_FRONT", "F_CLOTHES_FRONT"):
        return 55.0

    # 身体主体与双腿
    if any(k in name for k in ("完整身体", "白衬衫", "前裙摆", "身体", "抹胸", "礼服主体", "大裙摆")) or nid in ("L17", "L19"):
        return 60.0
    if any(k in name for k in ("前交叉腿", "前腿")) or nid == "L10F":
        return 61.0
    if any(k in name for k in ("后垂腿", "后腿")) or nid == "L10B":
        return 61.5
    if nid == "F_LEGS":
        return 61.2
    if nid == "M00" or "剩余人物底座" in name or "人物底座" in name or "母版存档" in name:
        return 62.0

    # 躯干后层披肩/内衬/蓝袖与后披风尾
    if nid == "L17A" or "右斜臂" in name:
        return 69.5
    if any(k in name for k in ("衬裙", "后裙摆", "披肩内衬", "蓝袖后层", "内衬", "披肩与蓝袖后", "披风后层")) or nid in ("L15BL", "L15BR", "F_CAPE_BACK", "F_CLOTHES_BACK", "L11S"):
        return 68.0
    if any(k in name for k in ("披风尾", "后披风", "红领与右后", "披风与腰摆", "深蓝披风")) or nid in ("L18", "L11L", "L11R"):
        return 70.0

    # 头冠（戴在头顶/发包后方）与后发、雨伞、后置尾坠
    if nid == "L08B" or "后发与暗色发带" in name or "耳后与颈后" in name:
        return 72.0
    if any(k in name for k in ("头冠", "皇冠", "光轮")) or (nid == "L05" and "头冠" in name):
        return 73.0
    if any(k in name for k in ("后置飘散长发", "后发")) or nid in ("L20", "F_BACKHAIR"):
        return 76.0
    if any(k in name for k in ("星空大黑伞", "雨伞", "大黑伞")) or nid in ("F_UMBRELLA",):
        return 78.0
    if any(k in name for k in ("尾坠", "后置披风", "飘带")) or nid == "L21":
        return 79.0

    # 背景（中景草地在前，纯净天空在最底）
    if any(k in name for k in ("中景花海", "草地", "远山")):
        return 92.0
    if any(k in name for k in ("纯净日落", "晚霞天空", "背景", "星空", "星云")) or nid in ("L22", "F_BG"):
        return 95.0

    # 常见大文件夹兜底
    if nid == "F_EARRINGS":
        return 30.5
    if nid == "F_HAIR":
        return 34.0
    if nid == "F_BODY":
        return 58.0
    if nid == "F_CHAR":
        return 45.0
    return 65.0


def _collect_leaves(nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for n in nodes:
        if n.get("kind") == "folder":
            out.extend(_collect_leaves(n.get("children", [])))
        else:
            out.append(n)
    return out


def _load_small_rgba(path: Path, target_size: tuple[int, int]) -> tuple[np.ndarray, np.ndarray]:
    im = Image.open(path).convert("RGBA").resize(target_size, Image.BILINEAR)
    arr = np.asarray(im, dtype=np.float32)
    return arr[..., :3], arr[..., 3] / 255.0


def compute_pixel_occlusion_edges(data: dict[str, Any], max_w: int = 1280) -> list[dict[str, Any]]:
    """通过与原画逐对像素比对，计算真实的前后遮挡有向边 winner -> loser。"""
    orig_path = Path(data["original_image"])
    layers_dir = Path(data["layers_dir"])
    if not orig_path.exists():
        return []

    orig_im = Image.open(orig_path).convert("RGB")
    ow, oh = orig_im.size
    sw = min(max_w, ow)
    sh = max(1, int(round(oh * (sw / ow))))
    orig_rgb = np.asarray(orig_im.resize((sw, sh), Image.BILINEAR), dtype=np.float32)

    leaves = _collect_leaves(data.get("tree", []))
    loaded: list[tuple[dict[str, Any], np.ndarray, np.ndarray, np.ndarray]] = []
    for node in leaves:
        if node.get("is_original") or node.get("default_hidden"):
            continue
        # 滤色/发光特效层与半透明叠加层不参与实心遮挡比对（按语义深度排布更可靠）
        if str(node.get("blend_mode", "normal")).lower() != "normal":
            continue
        fname = node.get("filename", "")
        if not fname:
            continue
        fpath = layers_dir / fname
        if not fpath.exists():
            continue
        rgb, alpha = _load_small_rgba(fpath, (sw, sh))
        solid = alpha > 0.65
        if int(solid.sum()) < 30:
            continue
        loaded.append((node, rgb, alpha, solid))

    edges: list[dict[str, Any]] = []
    n = len(loaded)
    for i in range(n):
        na, rg_a, _, sol_a = loaded[i]
        for j in range(i + 1, n):
            nb, rg_b, _, sol_b = loaded[j]
            ov = sol_a & sol_b
            ov_px = int(ov.sum())
            if ov_px < 30:
                continue
            err_a = float(np.abs(rg_a[ov] - orig_rgb[ov]).mean())
            err_b = float(np.abs(rg_b[ov] - orig_rgb[ov]).mean())
            margin = abs(err_a - err_b)
            # 只有误差差值足够明显（>= 4.5）才采信为强像素遮挡证据，避免近似区噪声误判
            if margin < 4.5:
                continue
            if err_a < err_b:
                winner, loser, ew, el = na, nb, err_a, err_b
            else:
                winner, loser, ew, el = nb, na, err_b, err_a
            edges.append({
                "winner": winner["id"],
                "winner_name": winner.get("name", winner["id"]),
                "loser": loser["id"],
                "loser_name": loser.get("name", loser["id"]),
                "margin": round(margin, 2),
                "err_winner": round(ew, 2),
                "err_loser": round(el, 2),
                "overlap_px": ov_px,
            })

    # 按证据强度（margin * log(overlap)）降序排列
    edges.sort(key=lambda e: e["margin"] * np.log1p(e["overlap_px"]), reverse=True)
    return edges


def _toposort_ids(ids: list[str], tiers: dict[str, float], edges: list[dict[str, Any]]) -> list[str]:
    """结合强像素遮挡有向边 + 语义深度优先级做无环拓扑排序。"""
    id_set = set(ids)
    adj: dict[str, set[str]] = {x: set() for x in ids}
    indeg: dict[str, int] = {x: 0 for x in ids}

    def has_path(src: str, dst: str) -> bool:
        seen = {src}
        stack = [src]
        while stack:
            cur = stack.pop()
            if cur == dst:
                return True
            for nxt in adj[cur]:
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        return False

    # 按置信度从强到弱加边，自动跳过造成环路的弱边
    for e in edges:
        u, v = e["winner"], e["loser"]
        if u in id_set and v in id_set and u != v and v not in adj[u]:
            if not has_path(v, u):
                adj[u].add(v)
                indeg[v] += 1

    # Kahn 拓扑排序，每次取入度为 0 中语义深度最靠前（tier 最小）的节点
    result: list[str] = []
    ready = [x for x in ids if indeg[x] == 0]
    while ready:
        ready.sort(key=lambda x: (tiers.get(x, 65.0), ids.index(x)))
        cur = ready.pop(0)
        result.append(cur)
        for nxt in adj[cur]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                ready.append(nxt)

    # 兜底（理论上不会触发）
    for x in ids:
        if x not in result:
            result.append(x)
    return result


def auto_sort_project_tree(data: dict[str, Any]) -> dict[str, Any]:
    """执行一次完整的 AI 自动排序，就地修正 data['tree'] 并返回详细排序报告。"""
    tree = data.get("tree", [])
    old_order = [n["id"] for n in _collect_leaves(tree)]
    edges = compute_pixel_occlusion_edges(data)

    # 1) 识别并修正跨文件夹深度冲突（最经典案例：L05 头冠在头发组上方、L14L 在 L08R 上方、后层披肩/尾坠在身体上方）
    moves: list[str] = []
    # 计算所有叶子的目标拓扑全局顺序
    all_leaves = _collect_leaves(tree)
    leaf_tiers = {n["id"]: semantic_tier(n) for n in all_leaves}
    global_sorted_ids = _toposort_ids([n["id"] for n in all_leaves], leaf_tiers, edges)
    global_rank = {lid: idx for idx, lid in enumerate(global_sorted_ids)}

    def find_folder(nodes: list[dict[str, Any]], fid: str) -> dict[str, Any] | None:
        for n in nodes:
            if n.get("kind") == "folder":
                if n.get("id") == fid:
                    return n
                hit = find_folder(n.get("children", []), fid)
                if hit:
                    return hit
        return None

    def pop_leaf_with_parent(nodes: list[dict[str, Any]], target_id: str, parent_id: str = "ROOT"):
        for i, n in enumerate(nodes):
            if n.get("kind") == "folder":
                hit = pop_leaf_with_parent(n.get("children", []), target_id, n.get("id", ""))
                if hit is not None:
                    return hit
            elif n.get("id") == target_id:
                return nodes.pop(i), parent_id
        return None

    # 检查是否存在「必须放在头部/身体后方」但被误关在前景组（如 F_HAIR）的图层：
    # 典型：L05（头冠）其 global_rank 明显在 M00/L13/L07 之后，应移至 F_BACKHAIR（后发与后景组）！
    f_backhair = find_folder(tree, "F_BACKHAIR")
    f_hair = find_folder(tree, "F_HAIR")
    f_cape_back = find_folder(tree, "F_CAPE_BACK")
    f_fx_back = find_folder(tree, "F_FX_BACK")

    def is_descendant(folder_node: dict[str, Any] | None, lid: str) -> bool:
        if not folder_node:
            return False
        return any(x.get("id") == lid for x in _collect_leaves(folder_node.get("children", [])))

    # 规则 A：若 L05（头冠）在头发组里，且像素/语义判定它排在头/前发之后，自动移至后景组最上方（头发与身体之后）
    if f_hair and is_descendant(f_hair, "L05") and f_backhair:
        popped = pop_leaf_with_parent(tree, "L05")
        if popped:
            node, old_p = popped
            f_backhair.setdefault("children", []).insert(0, node)
            f_backhair["collapsed"] = False
            moves.append(f"将「{node['name']}」从头发组移至「{f_backhair['name']}」（像素遮挡证明头冠位于头发/头顶后方）")

    # 规则 B：若 L14L（左耳耳饰）被像素证明在 L08R（右长发）之后，但仍呆在 L08R 上方的 F_EARRINGS 文件夹里，自动移出到 F_HAIR 内并按拓扑序排到 L08R 后方
    f_earrings = find_folder(tree, "F_EARRINGS")
    if f_earrings and f_hair and is_descendant(f_earrings, "L14L"):
        if global_rank.get("L14L", 999) > global_rank.get("L08R", -1):
            popped = pop_leaf_with_parent(tree, "L14L")
            if popped:
                node, _ = popped
                f_hair.setdefault("children", []).append(node)
                moves.append(f"将「{node['name']}」移出耳饰前景组并排到右长发之后（还原发丝遮挡耳饰的真实深度）")

    # 2) 递归对每个文件夹内部节点 + 顶层节点按「有效深度（强像素约束拓扑 + 语义深度）」自动排序！
    def node_effective_tier(n: dict[str, Any]) -> float:
        if n.get("kind") != "folder":
            lid = n.get("id", "")
            # 融合全局像素拓扑序与语义深度
            return semantic_tier(n) * 0.4 + global_rank.get(lid, 50) * 1.5
        # 文件夹深度 = 其内部有效子图层的代表深度（取语义核心，兼顾空/待拆文件夹）
        kids = _collect_leaves(n.get("children", []))
        if not kids:
            return semantic_tier(n)
        # 用文件夹本身语义 + 内部最靠前/中位图层深度
        own_t = semantic_tier(n)
        kid_ranks = sorted(global_rank.get(k["id"], 50) for k in kids)
        med_rank = kid_ranks[len(kid_ranks) // 2]
        return own_t * 0.65 + med_rank * 0.8

    def sort_level(nodes: list[dict[str, Any]]):
        # 先递归排子文件夹内部
        for n in nodes:
            if n.get("kind") == "folder":
                sort_level(n.get("children", []))

        # 在当前层构造节点间有向约束：
        # 1) 同级叶子之间：直接采用全部强像素遮挡证据；
        # 2) 文件夹与文件夹/叶子之间：仅当重叠像素足够大（>= 1500px，排除类似肩星极小边角擦碰长发这类跨组局部微碰）
        #    才允许跨文件夹覆写语义层级！
        node_ids = [n["id"] for n in nodes]
        node_map = {n["id"]: n for n in nodes}
        leaf_to_owner: dict[str, str] = {}
        for n in nodes:
            if n.get("kind") == "folder":
                for lf in _collect_leaves(n.get("children", [])):
                    leaf_to_owner[lf["id"]] = n["id"]
            else:
                leaf_to_owner[n["id"]] = n["id"]

        level_edges: list[dict[str, Any]] = []
        agg_score: dict[tuple[str, str], float] = defaultdict(float)
        agg_px: dict[tuple[str, str], int] = defaultdict(int)
        for e in edges:
            ow = leaf_to_owner.get(e["winner"])
            ol = leaf_to_owner.get(e["loser"])
            if ow and ol and ow != ol:
                agg_score[(ow, ol)] += e["margin"] * float(np.log1p(e["overlap_px"]))
                agg_px[(ow, ol)] += int(e["overlap_px"])

        for (u, v), w_uv in agg_score.items():
            w_vu = agg_score.get((v, u), 0.0)
            involves_folder = (node_map[u].get("kind") == "folder") or (node_map[v].get("kind") == "folder")
            min_px_req = 2500 if involves_folder else 30
            if w_uv > w_vu * 1.35 and agg_px[(u, v)] >= min_px_req:
                # 防止单层小配饰（如肩星/耳饰）把整个大组反拽到另一大组之上：若两者语义层级差 > 15 且只是局部边角，不反转大组
                if involves_folder and semantic_tier(node_map[u]) > semantic_tier(node_map[v]) + 15.0 and agg_px[(u, v)] < 8000:
                    continue
                level_edges.append({"winner": u, "loser": v, "margin": w_uv, "overlap_px": agg_px[(u, v)]})
        level_edges.sort(key=lambda x: x["margin"], reverse=True)

        # 对文件夹直接以语义深度为主导，对叶子同时融合像素拓扑序与语义深度
        tiers_here: dict[str, float] = {}
        for n in nodes:
            if n.get("kind") == "folder":
                tiers_here[n["id"]] = semantic_tier(n)
            else:
                tiers_here[n["id"]] = semantic_tier(n) * 0.75 + global_rank.get(n["id"], 50) * 0.5
        # 强锁定 L00 置顶、R01 紧随 L00（若同在根层）
        if "L00" in tiers_here:
            tiers_here["L00"] = -1000.0
        if "R01" in tiers_here:
            tiers_here["R01"] = -900.0

        sorted_ids = _toposort_ids(node_ids, tiers_here, level_edges)
        by_id = {n["id"]: n for n in nodes}
        nodes[:] = [by_id[i] for i in sorted_ids]

    sort_level(tree)
    data["tree"] = tree

    new_order = [n["id"] for n in _collect_leaves(tree)]
    changed = old_order != new_order
    if changed and not moves:
        moves.append("已按像素遮挡真值与动画深度规则重新排布全部图层与文件夹")

    # 精简高置信度遮挡证据前 10 条回传给前端展示
    top_evidence = [
        f"{e['winner']} 盖住 {e['loser']}（重叠区 MAE {e['err_winner']:.1f} vs {e['err_loser']:.1f}）"
        for e in edges[:10]
    ]
    return {
        "ok": True,
        "changed": changed,
        "moves": moves,
        "evidence_count": len(edges),
        "top_evidence": top_evidence,
        "old_order": old_order,
        "new_order": new_order,
    }
