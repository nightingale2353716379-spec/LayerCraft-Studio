"""LayerCraft Studio · AI 特效视频本地抠透明通道与 AE 序列导出引擎 (0 Token 纯本地)。

工作流闭环：
1. 导出纯黑底 / 纯绿幕 1080p 参考图给任意 AI 视频模型（即梦 / 可灵 / MiniMax-H3 / ComfyUI / Veo）；
2. 将 AI 生成的特效视频拖回工作台，本地通过 FFmpeg + NumPy 矢量抠出无黑边 / 无绿溢的 Straight RGBA 通道：
   - black_glow：Max-RGB 反预乘发光抠透明（Unmultiply），专治蝴蝶/圣光/魔法阵/火焰/星尘，零黑边！
   - green_key / blue_key：色度抠像 + Despill 去溢色，专治实心花瓣/羽毛/道具；
   - 可选首尾交叉淡化（Seamless Loop Crossfade），直接无缝循环动态壁纸！
3. 一键输出：
   - preview_alpha.webm (VP9 yuva420p) — 直接叠在主画布角色上方实时预览融合效果；
   - frames_png.zip (Straight RGBA PNG 序列) — 拖进 AE 勾选 PNG Sequence 零损合成；
   - ae_prores4444.mov (ProRes 4444 yuva444p10le) — AE 原生无损带透明通道视频，零黑边！
"""
from __future__ import annotations

import io
import json
import re
import shutil
import subprocess
import time
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


def _find_ffmpeg() -> str:
    ff = shutil.which("ffmpeg")
    if ff:
        return ff
    for cand in (
        Path(r"C:\ffmpeg\bin\ffmpeg.exe"),
        Path(r"D:\software\ffmpeg\bin\ffmpeg.exe"),
    ):
        if cand.exists():
            return str(cand)
    raise RuntimeError("未检测到 ffmpeg，请确认系统 PATH 中已安装 ffmpeg")


def _find_ffprobe() -> str:
    fp = shutil.which("ffprobe")
    if fp:
        return fp
    ff = Path(_find_ffmpeg())
    sib = ff.parent / ("ffprobe.exe" if ff.suffix.lower() == ".exe" else "ffprobe")
    if sib.exists():
        return str(sib)
    raise RuntimeError("未检测到 ffprobe")


def export_layer_ref_png(layer_path: Path, bg_mode: str = "black", max_side: int = 1920) -> bytes:
    """将指定透明特效层合成到纯黑或纯绿幕底图并缩放到 <=1080p 偶数尺寸，供 AI 视频模型参考。"""
    if not layer_path.exists():
        raise FileNotFoundError(f"图层文件不存在：{layer_path.name}")
    im = Image.open(layer_path).convert("RGBA")
    w, h = im.size
    if max(w, h) > max_side:
        scale = max_side / float(max(w, h))
        w = max(2, int(round(w * scale)) & ~1)
        h = max(2, int(round(h * scale)) & ~1)
        im = im.resize((w, h), Image.Resampling.LANCZOS)
    else:
        w = max(2, w & ~1)
        h = max(2, h & ~1)
        if (w, h) != im.size:
            im = im.resize((w, h), Image.Resampling.LANCZOS)

    bg_col = (0, 255, 0, 255) if bg_mode == "green" else (0, 0, 0, 255)
    canvas = Image.new("RGBA", (w, h), bg_col)
    canvas.alpha_composite(im)
    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", compress_level=4)
    return out.getvalue()


def _probe_video_dims(video_path: Path) -> tuple[int, int, float]:
    ffprobe = _find_ffprobe()
    cmd = [
        ffprobe, "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height,r_frame_rate",
        "-of", "json",
        str(video_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"无法读取视频信息：{res.stderr.strip()[:200]}")
    info = json.loads(res.stdout or "{}")
    streams = info.get("streams") or []
    if not streams:
        raise RuntimeError("视频文件中没有有效的视频流")
    st = streams[0]
    w = int(st.get("width") or 1280)
    h = int(st.get("height") or 720)
    rate_str = str(st.get("r_frame_rate") or "24/1")
    try:
        if "/" in rate_str:
            a, b = rate_str.split("/", 1)
            fps = float(a) / max(1.0, float(b))
        else:
            fps = float(rate_str)
    except Exception:
        fps = 24.0
    return w, h, max(1.0, min(60.0, fps))


def _matte_black_glow(rgb_u8: np.ndarray) -> np.ndarray:
    """黑底发光反预乘抠透明（Unmultiply Max-RGB）：零黑边，完美保留光晕与半透明羽化。"""
    rgb = rgb_u8.astype(np.float32) * (1.0 / 255.0)
    mx = np.max(rgb, axis=2)  # (H, W)
    # 压制 MP4 暗部压缩噪点（< 0.035 直接归零，0.035..0.09 平滑过渡）
    floor = 0.032
    a = np.clip((mx - floor) / (1.0 - floor), 0.0, 1.0)
    # 温和提亮极暗半透明光晕的可视通透度
    a_safe = np.maximum(a, 0.045)
    straight = np.clip(rgb / a_safe[..., None], 0.0, 1.0)
    straight = np.where((a > 0.002)[..., None], straight, 0.0)
    rgba = np.empty((rgb_u8.shape[0], rgb_u8.shape[1], 4), dtype=np.uint8)
    rgba[..., :3] = np.clip(np.rint(straight * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 3] = np.clip(np.rint(a * 255.0), 0, 255).astype(np.uint8)
    return rgba


def _matte_chroma_key(rgb_u8: np.ndarray, key: str = "green") -> np.ndarray:
    """专业绿幕 / 蓝幕色度抠像 + Despill 去溢色（彻底消除绿边/蓝边）。"""
    rgb = rgb_u8.astype(np.float32) * (1.0 / 255.0)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    if key == "blue":
        other_max = np.maximum(r, g)
        other_avg = 0.5 * (r + g)
        excess = b - other_max
        # excess >= 0.24 完全透明，<= 0.06 完全不透明
        a = np.clip(1.0 - (excess - 0.06) / 0.18, 0.0, 1.0)
        b_clean = np.minimum(b, other_avg + 0.02)
        out_r, out_g, out_b = r, g, np.where(excess > 0.02, b_clean, b)
    else:
        other_max = np.maximum(r, b)
        other_avg = 0.5 * (r + b)
        excess = g - other_max
        a = np.clip(1.0 - (excess - 0.06) / 0.18, 0.0, 1.0)
        g_clean = np.minimum(g, other_avg + 0.02)
        out_r, out_g, out_b = r, np.where(excess > 0.02, g_clean, g), b

    a = np.where(a < 0.02, 0.0, a)
    rgba = np.empty((rgb_u8.shape[0], rgb_u8.shape[1], 4), dtype=np.uint8)
    rgba[..., 0] = np.clip(np.rint(out_r * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 1] = np.clip(np.rint(out_g * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 2] = np.clip(np.rint(out_b * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 3] = np.clip(np.rint(a * 255.0), 0, 255).astype(np.uint8)
    return rgba


def _apply_seamless_loop(frames: list[np.ndarray]) -> list[np.ndarray]:
    """将末尾 15% 帧平滑叠化到开头 15% 帧上，实现动态壁纸 / AE 零跳变无缝循环。"""
    n = len(frames)
    fade = min(18, n // 4)
    if fade < 3 or n < 12:
        return frames
    out = [f.copy() for f in frames[: n - fade]]
    for i in range(fade):
        # t: 0 -> 1 表示逐渐切向主序列（开头保留一点尾帧做无缝衔接）
        w_tail = 1.0 - (i + 0.5) / float(fade)
        w_head = 1.0 - w_tail
        head_f = out[i].astype(np.float32)
        tail_f = frames[n - fade + i].astype(np.float32)
        # 在预乘空间混合再反预乘，防止半透明边缘发灰
        ha = head_f[..., 3:4] / 255.0
        ta = tail_f[..., 3:4] / 255.0
        pa = ha * w_head + ta * w_tail
        pm_rgb = head_f[..., :3] * ha * w_head + tail_f[..., :3] * ta * w_tail
        safe_a = np.maximum(pa, 1e-4)
        blended = np.empty_like(out[i])
        blended[..., :3] = np.clip(np.rint(pm_rgb / safe_a), 0, 255).astype(np.uint8)
        blended[..., 3:4] = np.clip(np.rint(pa * 255.0), 0, 255).astype(np.uint8)
        out[i] = blended
    return out


def extract_alpha_video_job(
    video_path: Path,
    jobs_root: Path,
    layer_id: str = "FX_AI",
    mode: str = "black_glow",
    fps: int = 24,
    loop_fade: bool = True,
    max_side: int = 1280,
    max_frames: int = 240,
) -> dict[str, Any]:
    """执行本地 0 Token AI 特效视频抠透明全流程，落盘 PNG 序列 ZIP + 透明预览 WebM。"""
    ffmpeg = _find_ffmpeg()
    src_w, src_h, _src_fps = _probe_video_dims(video_path)
    target_fps = max(8, min(60, int(fps or 24)))
    if max(src_w, src_h) > max_side:
        sc = max_side / float(max(src_w, src_h))
        w = max(2, int(round(src_w * sc)) & ~1)
        h = max(2, int(round(src_h * sc)) & ~1)
    else:
        w = max(2, src_w & ~1)
        h = max(2, src_h & ~1)

    safe_lid = re.sub(r"[^A-Za-z0-9_-]+", "_", layer_id or "FX_AI")[:24] or "FX_AI"
    job_id = f"{safe_lid}_{int(time.time() * 1000) % 10000000}"
    job_dir = jobs_root / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    frames_dir = job_dir / "frames"
    frames_dir.mkdir(exist_ok=True)

    # 1. FFmpeg 管道解码为紧凑 RGB24 帧流
    vf = f"fps={target_fps},scale={w}:{h}:flags=lanczos"
    dec_cmd = [
        ffmpeg, "-v", "error", "-i", str(video_path),
        "-vf", vf,
        "-frames:v", str(max_frames),
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]
    proc = subprocess.run(dec_cmd, capture_output=True, timeout=180, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg 解码失败：{proc.stderr.decode('utf-8', 'ignore')[:240]}")

    raw = proc.stdout
    frame_bytes = w * h * 3
    n_raw = len(raw) // frame_bytes
    if n_raw < 1:
        raise RuntimeError("未能从视频中解码出有效帧，请确认视频未损坏")

    # 2. 逐帧 NumPy 抠取无黑边 / 无绿溢 Straight RGBA
    rgba_frames: list[np.ndarray] = []
    for i in range(n_raw):
        chunk = raw[i * frame_bytes : (i + 1) * frame_bytes]
        rgb = np.frombuffer(chunk, dtype=np.uint8).reshape((h, w, 3))
        if mode == "green_key":
            rgba_frames.append(_matte_chroma_key(rgb, "green"))
        elif mode == "blue_key":
            rgba_frames.append(_matte_chroma_key(rgb, "blue"))
        else:
            rgba_frames.append(_matte_black_glow(rgb))

    if loop_fade and len(rgba_frames) >= 12:
        rgba_frames = _apply_seamless_loop(rgba_frames)

    # 3. 落盘 Straight RGBA PNG 序列 + 打包 AE PNG 序列 ZIP
    png_zip_path = job_dir / "frames_png.zip"
    with zipfile.ZipFile(png_zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as zf:
        for idx, arr in enumerate(rgba_frames, 1):
            fname = f"{idx:04d}.png"
            im = Image.fromarray(arr, mode="RGBA")
            fpath = frames_dir / fname
            im.save(fpath, format="PNG", compress_level=3)
            zf.write(fpath, arcname=f"{safe_lid}_seq/{fname}")

    # 4. 编码透明 Alpha WebM (VP9 yuva420p) 供主画布实时叠加预览 + 轻量导出
    preview_webm = job_dir / "preview.webm"
    webm_cmd = [
        ffmpeg, "-y", "-v", "error",
        "-framerate", str(target_fps),
        "-i", str(frames_dir / "%04d.png"),
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-auto-alt-ref", "0",
        "-b:v", "0", "-crf", "26",
        "-deadline", "realtime", "-cpu-used", "6",
        str(preview_webm),
    ]
    w_res = subprocess.run(webm_cmd, capture_output=True, timeout=180, check=False)
    if w_res.returncode != 0 or not preview_webm.exists():
        raise RuntimeError(f"透明 WebM 编码失败：{w_res.stderr.decode('utf-8', 'ignore')[:240]}")

    meta = {
        "job_id": job_id,
        "layer_id": safe_lid,
        "mode": mode,
        "width": w,
        "height": h,
        "fps": target_fps,
        "frames": len(rgba_frames),
        "loop_fade": bool(loop_fade),
    }
    (job_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return meta


def ensure_prores4444_mov(job_dir: Path) -> Path:
    """按需生成 AE 原生无损带透明通道 ProRes 4444 (.mov, yuva444p10le)，生成后缓存复用。"""
    out_mov = job_dir / "ae_prores4444.mov"
    if out_mov.exists() and out_mov.stat().st_size > 1024:
        return out_mov
    meta_path = job_dir / "meta.json"
    frames_dir = job_dir / "frames"
    if not meta_path.exists() or not frames_dir.exists():
        raise FileNotFoundError("透明特效任务缓存已过期，请重新导入视频")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fps = int(meta.get("fps") or 24)
    ffmpeg = _find_ffmpeg()
    cmd = [
        ffmpeg, "-y", "-v", "error",
        "-framerate", str(fps),
        "-i", str(frames_dir / "%04d.png"),
        "-c:v", "prores_ks",
        "-profile:v", "4444",
        "-pix_fmt", "yuva444p10le",
        "-alpha_bits", "16",
        str(out_mov),
    ]
    res = subprocess.run(cmd, capture_output=True, timeout=240, check=False)
    if res.returncode != 0 or not out_mov.exists():
        raise RuntimeError(f"ProRes 4444 编码失败：{res.stderr.decode('utf-8', 'ignore')[:240]}")
    return out_mov
