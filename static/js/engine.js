/**
 * LayerCraft Studio · 60fps 零闪烁离屏 ImageBitmap + HTML5 Canvas 2D 合成渲染内核
 *
 * 根治传统 DOM <img> 堆叠在轮询和拖拽时闪烁、掉帧的三大架构：
 * 1. 每层 PNG 仅解码一次为 GPU 友好的 ImageBitmap，按 (projectId, layerId, quality, mtime) 缓存；
 * 2. 增量热更新只重拉发生 mtime 变化的单个图层，旧帧继续留在显存，彻底零白屏、零闪烁；
 * 3. 所有图层混合模式、组不透明度连乘、临时位移 (dx, dy)、卷帘裁切、镜像翻转、旋转与变换框 HUD
 *    全部在单次 requestAnimationFrame 中合成绘制，稳定 60fps。
 */
import { API } from './api.js';
import {
  charSpringBank,
  drawAmbientParticles,
  drawCharRigOverlay,
  drawOnionRigOverlay,
  fitBrushStrokeToChainNorm,
  hitTestCharRigPivot,
  renderLive2DCharacterFrame,
} from './char_anim.js?v=9.11';
import { live2dWebGL } from './live2d_webgl.js?v=9.11';
import {
  computeEffectiveLayerStyle,
  findAncestors,
  findNode,
  flattenTree,
  getDescendantLayerIds,
  store,
} from './state.js?v=9.11';

const BLEND_TO_GCO = {
  normal: 'source-over',
  screen: 'screen',
  lighter: 'lighter',
  multiply: 'multiply',
  overlay: 'overlay',
};

export class CanvasEngine {
  constructor(viewportEl, canvasEl, settingsMgr, callbacks = {}) {
    this.viewport = viewportEl;
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d', { alpha: false });
    this.settings = settingsMgr;
    this.cb = callbacks;

    // ImageBitmap 缓存: layerId -> { key, bitmap }
    this.bitmaps = new Map();
    this.inflight = new Set();
    this.checkerPattern = null;
    this.checkerSizeCached = -1;

    // 独立标注离屏画布（保持半分辨率以保证流畅与清晰平衡）
    this.annoCanvas = document.createElement('canvas');
    this.annoCtx = this.annoCanvas.getContext('2d');

    // 无损修图画笔离屏预览画布（橡皮擦 / 原画刷回笔，实时 60fps 预览，保存时走后端全 4K/5K 写盘）
    this.brushCanvas = document.createElement('canvas');
    this.brushCtx = this.brushCanvas.getContext('2d');
    this.brushScratch = document.createElement('canvas');
    this.brushScratchCtx = this.brushScratch.getContext('2d');
    this.brushLayerId = null;
    this.brushStrokes = [];

    // PS 钢笔贝塞尔路径 & 魔棒选区细拆离屏状态
    this.penPoints = [];        // 当前未闭合路径 [{x, y, hxIn, hyIn, hxOut, hyOut}]
    this.penClosedPaths = [];   // 已闭合路径 [{points: [...], mode: 'add'|'sub'}]
    this.selCanvas = document.createElement('canvas');
    this.selCtx = this.selCanvas.getContext('2d', { willReadFrequently: true });
    this.selTintCanvas = document.createElement('canvas');
    this.selTintCtx = this.selTintCanvas.getContext('2d');
    this._selClipCanvas = document.createElement('canvas');
    this._selClipCtx = this._selClipCanvas.getContext('2d');
    this._selClipKey = '';
    this._selRevision = 0;
    this.lassoPoints = null;
    this.penHoverSeg = null;
    this._suppressNextContextMenu = false;
    this.hasWandMask = false;
    this._wandCache = { key: null, w: 0, h: 0, data: null };

    // 相邻层重复纹理透视镜离屏画布（<40ms 实时计算，零后端等待）
    this.overlapCanvas = document.createElement('canvas');
    this.overlapCtx = this.overlapCanvas.getContext('2d', { willReadFrequently: true });
    this._ovScratchA = document.createElement('canvas');
    this._ovScratchACtx = this._ovScratchA.getContext('2d', { willReadFrequently: true });
    this._ovScratchB = document.createElement('canvas');
    this._ovScratchBCtx = this._ovScratchB.getContext('2d', { willReadFrequently: true });
    this.hasOverlapMap = false;

    // 阶段三：特效层连通精灵缓存（自动把蝴蝶/羽毛拆成独立微动精灵，60fps 零卡顿）
    this._fxSpriteCache = new Map(); // layerId -> { key, sprites, gcx, gcy }
    this._pickCanvas = document.createElement('canvas');
    this._pickCanvas.width = 1;
    this._pickCanvas.height = 1;
    this._pickCtx = this._pickCanvas.getContext('2d', { willReadFrequently: true });

    // 60fps 离屏扁平化合成缓存 + Mipmap 金字塔（<=1600px 极速缩放图 + <=360px 导航器专用图）+ PS 三明治分层缓存
    this._compCanvas = document.createElement('canvas');
    this._compCtx = this._compCanvas.getContext('2d');
    this._compKey = '';
    this._compFastCanvas = document.createElement('canvas');
    this._compFastCtx = this._compFastCanvas.getContext('2d');
    this._navThumbCanvas = document.createElement('canvas');
    this._navThumbCtx = this._navThumbCanvas.getContext('2d');
    this._belowCanvas = document.createElement('canvas');
    this._belowCtx = this._belowCanvas.getContext('2d');
    this._belowKey = '';
    this._aboveCanvas = document.createElement('canvas');
    this._aboveCtx = this._aboveCanvas.getContext('2d');
    this._aboveKey = '';
    this._bmpQueue = [];
    this._bmpRunning = 0;
    this._qualityBuckets = new Map(); // qualityKey -> Map(layerId -> {key, bitmap}) 保留最近 2 档已解码位图，回切 0ms 秒切！
    this._syncSeq = 0;
    this._bitmapVersion = 0;
    this._brushVersion = 0;
    this._cachedThemeKey = '';
    this._cachedWellBg = '#e4e3de';
    this._interactingUntil = 0;
    this._settleTimer = null;
    this._pendingCursor = null;
    this._cursorRaf = 0;
    this._activeQuality = '2k';

    this.dirty = true;
    this.dpr = window.devicePixelRatio || 1;
    this.viewW = 800;
    this.viewH = 600;

    // 指针拖拽状态
    this.drag = null; // { kind: 'pan'|'move'|'wipe'|'annotate'|'brush', ... }
    this.lastCursorArt = null;
    this.lastCursorScreen = null;

    this._bindResize();
    this._bindPointer();
    this._startLoop();
  }

  requestRender() {
    this.dirty = true;
  }

  _bindResize() {
    const syncSize = () => {
      const rect = this.viewport.getBoundingClientRect();
      const vw = Math.max(100, Math.floor(rect.width));
      const vh = Math.max(100, Math.floor(rect.height));
      const dpr = window.devicePixelRatio || 1;
      const cw = Math.round(vw * dpr);
      const ch = Math.round(vh * dpr);
      const changed = (cw !== this.canvas.width || ch !== this.canvas.height || vw !== this.viewW || vh !== this.viewH);
      this.viewW = vw;
      this.viewH = vh;
      this.dpr = dpr;
      if (changed) {
        // 关键抗黑屏优化：设置 canvas.width/height 会瞬间清屏，因此紧跟着同步重绘当前帧，拖拽侧栏零黑屏闪烁！
        this.canvas.width = cw;
        this.canvas.height = ch;
        this.canvas.style.width = `${vw}px`;
        this.canvas.style.height = `${vh}px`;
        this.dirty = false;
        this._renderFrame();
      }
    };
    this.resize = syncSize;
    syncSize();
    this.ro = new ResizeObserver(syncSize);
    this.ro.observe(this.viewport);
  }

  clearProjectBitmaps() {
    const closed = new Set();
    for (const entry of this.bitmaps.values()) {
      if (entry?.bitmap && !closed.has(entry.bitmap)) {
        closed.add(entry.bitmap);
        try { entry.bitmap.close?.(); } catch (e) {}
      }
    }
    for (const bucket of this._qualityBuckets.values()) {
      for (const entry of bucket.values()) {
        if (entry?.bitmap && !closed.has(entry.bitmap)) {
          closed.add(entry.bitmap);
          try { entry.bitmap.close?.(); } catch (e) {}
        }
      }
    }
    this._qualityBuckets.clear();
    this.bitmaps.clear();
    this.inflight.clear();
    this._bitmapVersion++;
    this._compKey = '';
    this._belowKey = '';
    this._aboveKey = '';
    this._bmpQueue = [];
    this._syncSeq++;
    this.clearAnnotation();
    this.clearBrushEdits();
    this.clearSelection();
    this.clearOverlapHeatmap();
    this._fxSpriteCache.clear();
    live2dWebGL.clearTextures();
    this.dirty = true;
  }

  sampleColorAt(ax, ay) {
    const proj = store.project;
    if (!proj) return null;
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const scr = this.artworkToScreen(ax, ay, store.sideCompare ? 1 : -1);
    const px = Math.round(scr.x * this.dpr);
    const py = Math.round(scr.y * this.dpr);
    if (px < 0 || py < 0 || px >= this.canvas.width || py >= this.canvas.height) return null;
    try {
      const d = this.ctx.getImageData(px, py, 1, 1).data;
      const hex = '#' + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
      store.brushColor = hex;
      this.cb.onColorPicked?.(hex);
      return hex;
    } catch (e) {
      return null;
    }
  }

  _getFxSprites(layerId, bmp) {
    const key = this.bitmaps.get(layerId)?.key || layerId;
    const cached = this._fxSpriteCache.get(layerId);
    if (cached && cached.key === key) return cached;

    // 降采样到 480px 以内极速提取连通精灵外框 (<15ms)，渲染时直接从原高清 ImageBitmap 裁绘！
    const bw = bmp.width;
    const bh = bmp.height;
    const sc = Math.min(1.0, 480 / Math.max(bw, bh));
    const sw = Math.max(32, Math.round(bw * sc));
    const sh = Math.max(32, Math.round(bh * sc));

    const c = document.createElement('canvas');
    c.width = sw;
    c.height = sh;
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(bmp, 0, 0, sw, sh);
    const data = cx.getImageData(0, 0, sw, sh).data;

    // 计算整体质心与简易 2px 膨胀连通域
    const bin = new Uint8Array(sw * sh);
    let gx = 0, gy = 0, gcnt = 0;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (data[(y * sw + x) * 4 + 3] > 22) {
          bin[y * sw + x] = 1;
          gx += x; gy += y; gcnt++;
        }
      }
    }
    const dil = new Uint8Array(sw * sh);
    for (let y = 1; y < sh - 1; y++) {
      for (let x = 1; x < sw - 1; x++) {
        const idx = y * sw + x;
        if (bin[idx] || bin[idx - 1] || bin[idx + 1] || bin[idx - sw] || bin[idx + sw]) {
          dil[idx] = 1;
        }
      }
    }

    const vis = new Uint8Array(sw * sh);
    const sprites = [];
    const stack = new Int32Array(sw * sh);
    for (let i = 0; i < sw * sh; i++) {
      if (!dil[i] || vis[i]) continue;
      let sp = 0;
      stack[sp++] = i;
      vis[i] = 1;
      let x0 = sw, y0 = sh, x1 = 0, y1 = 0, area = 0;
      while (sp > 0) {
        const cur = stack[--sp];
        const x = cur % sw;
        const y = (cur - x) / sw;
        area++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (x > 0 && dil[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; stack[sp++] = cur - 1; }
        if (x + 1 < sw && dil[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; stack[sp++] = cur + 1; }
        if (y > 0 && dil[cur - sw] && !vis[cur - sw]) { vis[cur - sw] = 1; stack[sp++] = cur - sw; }
        if (y + 1 < sh && dil[cur + sw] && !vis[cur + sw]) { vis[cur + sw] = 1; stack[sp++] = cur + sw; }
      }
      if (area >= 10) {
        const pad = 2;
        const rx0 = Math.max(0, x0 - pad) / sw;
        const ry0 = Math.max(0, y0 - pad) / sh;
        const rx1 = Math.min(sw, x1 + pad + 1) / sw;
        const ry1 = Math.min(sh, y1 + pad + 1) / sh;
        const idxSp = sprites.length + 1;
        sprites.push({
          rx0, ry0, rw: rx1 - rx0, rh: ry1 - ry0,
          phase: (idxSp * 1.6180339 * Math.PI * 2) % (Math.PI * 2),
          flapMul: 2 + (idxSp % 3),
          driftMul: 1 + (idxSp % 2),
          speedMul: 1 + (idxSp % 2),
        });
      }
    }

    const entry = {
      key,
      sprites: sprites.slice(0, 60),
      gcx: gcnt > 0 ? (gx / gcnt) / sw : 0.5,
      gcy: gcnt > 0 ? (gy / gcnt) / sh : 0.5,
    };
    this._fxSpriteCache.set(layerId, entry);
    return entry;
  }

  _drawFxAnimatedLayer(ctx, layerId, srcImg, off, cw, ch, baseOpacity, cfg) {
    const dur = Math.max(1.2, Number(cfg.duration) || 3.5);
    const amp = Number(cfg.amp) || 1.0;
    const pulse = Number(cfg.pulse ?? 0.6);
    const elapsed = (performance.now() - (store.fxAnim.t0 || 0)) * 0.001;
    const tNorm = ((elapsed % dur) + dur) % dur / dur;
    const theta = tNorm * Math.PI * 2;
    const preset = cfg.preset || 'butterfly_swarm';

    const bw = srcImg.width;
    const bh = srcImg.height;
    const info = this._getFxSprites(layerId, srcImg);

    if ((preset === 'butterfly_swarm' || preset === 'feather_fall') && info.sprites.length > 0) {
      for (const sp of info.sprites) {
        const sx = sp.rx0 * bw;
        const sy = sp.ry0 * bh;
        const sw = sp.rw * bw;
        const sh = sp.rh * bh;
        const dw = sp.rw * cw;
        const dh = sp.rh * ch;
        const cx = (sp.rx0 + sp.rw * 0.5) * cw + off.dx;
        const cy = (sp.ry0 + sp.rh * 0.5) * ch + off.dy;
        const ph = sp.phase;

        let dx = 0, dy = 0, scaleX = 1, scaleY = 1, rot = 0, op = baseOpacity;
        if (preset === 'butterfly_swarm') {
          const flap = Math.sin(theta * sp.flapMul + ph);
          scaleX = Math.max(0.32, 1.0 - pulse * 0.42 * (0.5 - 0.5 * flap));
          scaleY = 1.0 + pulse * 0.06 * flap;
          dx = Math.sin(theta * sp.driftMul + ph) * (24 * amp);
          dy = Math.sin(theta * sp.driftMul * 2 + ph * 0.7) * (16 * amp);
          rot = Math.sin(theta * sp.driftMul + ph) * (10 * amp) * (Math.PI / 180);
        } else {
          // feather_fall 无缝循环飘落
          const cycle = (tNorm * sp.speedMul + ph / (Math.PI * 2)) % 1.0;
          dy = cycle * ch - cy;
          dx = Math.sin(theta * 2 + ph) * (34 * amp);
          rot = Math.sin(theta + ph) * (18 * amp) * (Math.PI / 180);
          op = baseOpacity * Math.min(1, Math.min(cycle * 5, (1 - cycle) * 5));
        }

        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, op));
        ctx.translate(cx + dx, cy + dy);
        if (rot !== 0) ctx.rotate(rot);
        if (scaleX !== 1 || scaleY !== 1) ctx.scale(scaleX, scaleY);
        ctx.drawImage(srcImg, sx, sy, sw, sh, -dw * 0.5, -dh * 0.5, dw, dh);
        ctx.restore();
      }
      return;
    }

    // 整体呼吸 / 脉冲 / 圣光漂移
    const gcx = info.gcx * cw + off.dx;
    const gcy = info.gcy * ch + off.dy;
    let dx = 0, dy = 0, scale = 1, rot = 0, op = baseOpacity;
    if (preset === 'magic_pulse') {
      scale = 1 + Math.sin(theta) * (0.075 * amp);
      rot = Math.sin(theta) * (4.5 * amp) * (Math.PI / 180);
      op = baseOpacity * (1 - pulse * 0.35 * (0.5 - 0.5 * Math.sin(theta)));
    } else if (preset === 'godray_breathe') {
      dx = Math.sin(theta) * (18 * amp);
      dy = Math.cos(theta) * (10 * amp);
      op = baseOpacity * (1 - pulse * 0.42 * (0.5 - 0.5 * Math.sin(theta)));
    } else {
      dx = Math.sin(theta) * (16 * amp);
      dy = Math.cos(theta) * (12 * amp);
      rot = Math.sin(theta) * (3.5 * amp) * (Math.PI / 180);
    }

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, op));
    ctx.translate(gcx + dx, gcy + dy);
    if (rot !== 0) ctx.rotate(rot);
    if (scale !== 1) ctx.scale(scale, scale);
    ctx.drawImage(srcImg, -gcx + off.dx, -gcy + off.dy, cw, ch);
    ctx.restore();
  }

  clearOverlapHeatmap() {
    this.hasOverlapMap = false;
    this.overlapCanvas.width = 1;
    this.overlapCanvas.height = 1;
    store.overlapStats = null;
    this.dirty = true;
  }

  /**
   * 实时计算「相邻层重复纹理透视镜」热力图（纯前端离屏像素比对，<40ms 完成）：
   * - 品红色 (236, 72, 153)：两层均实心不透明且 RGB 极高度相似 (maxDiff < 26) -> 抓“假剥洋葱”双层重复纹理！
   * - 青色   (6, 182, 212)：两层均实心不透明但颜色不同 (maxDiff >= 26) -> 正常真剥洋葱底层补全重叠！
   */
  recomputeOverlapHeatmap() {
    const proj = store.project;
    if (!proj) return null;
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const sc = Math.min(1.0, 960 / Math.max(cw, ch));
    const sw = Math.max(64, Math.round(cw * sc));
    const sh = Math.max(64, Math.round(ch * sc));

    const flat = flattenTree(proj.tree || []);
    // 顶到底的有效实心拆分图层（跳过原画 L00、隐藏层、纯发光 screen/lighter 层与最底纯背景底色）
    const active = flat.filter((l) => {
      if (!l.exists || l.is_original) return false;
      const st = computeEffectiveLayerStyle(l.id);
      if (st.hidden || st.opacity <= 0.05) return false;
      if (!this.bitmaps.get(l.id)?.bitmap) return false;
      return true;
    });

    this.overlapCanvas.width = sw;
    this.overlapCanvas.height = sh;
    this._ovScratchA.width = sw;
    this._ovScratchA.height = sh;
    this._ovScratchB.width = sw;
    this._ovScratchB.height = sh;

    const outImg = this.overlapCtx.createImageData(sw, sh);
    const out = outImg.data;
    let dupPx = 0;
    let occPx = 0;
    let basePx = 0;
    let label = '无可用对比层';
    const topPairs = [];

    const drawLayerTo = (ctx, layer) => {
      const entry = this.bitmaps.get(layer.id);
      if (!entry?.bitmap) return;
      const off = store.offsets[layer.id] || { dx: 0, dy: 0 };
      const st = computeEffectiveLayerStyle(layer.id);
      ctx.globalAlpha = st.opacity;
      ctx.globalCompositeOperation = BLEND_TO_GCO[st.blendMode] || 'source-over';
      ctx.drawImage(entry.bitmap, off.dx * sc, off.dy * sc, sw, sh);
    };

    const mode = store.overlapMode || 'selected_vs_below';
    const selIdx = active.findIndex((l) => l.id === store.selectedId);

    if (mode === 'selected_vs_below' && selIdx >= 0 && selIdx < active.length - 1) {
      const cur = active[selIdx];
      label = `${cur.name} vs 下方 ${active.length - 1 - selIdx} 层`;
      this._ovScratchACtx.clearRect(0, 0, sw, sh);
      this._ovScratchACtx.globalCompositeOperation = 'source-over';
      this._ovScratchACtx.globalAlpha = 1;
      drawLayerTo(this._ovScratchACtx, cur);

      // 将所有位于选中层下方的可见实心层（排除最底全画幅天空底，保留人物与后发/服装层）自底向上合成到 B
      this._ovScratchBCtx.clearRect(0, 0, sw, sh);
      const belowList = active.slice(selIdx + 1).reverse();
      for (const bl of belowList) {
        if (bl.blend_mode === 'screen' || bl.blend_mode === 'lighter') continue;
        drawLayerTo(this._ovScratchBCtx, bl);
      }

      const dA = this._ovScratchACtx.getImageData(0, 0, sw, sh).data;
      const dB = this._ovScratchBCtx.getImageData(0, 0, sw, sh).data;
      for (let p = 0; p < dA.length; p += 4) {
        const aA = dA[p + 3];
        if (aA < 130) continue;
        basePx += 1;
        const aB = dB[p + 3];
        if (aB < 130) continue;
        const md = Math.max(
          Math.abs(dA[p] - dB[p]),
          Math.abs(dA[p + 1] - dB[p + 1]),
          Math.abs(dA[p + 2] - dB[p + 2]),
        );
        if (md < 26) {
          dupPx += 1;
          out[p] = 236; out[p + 1] = 72; out[p + 2] = 153; out[p + 3] = 205;
        } else {
          occPx += 1;
          out[p] = 6; out[p + 1] = 182; out[p + 2] = 212; out[p + 3] = 92;
        }
      }
    } else {
      // 全图相邻实心层两两扫描（跳过最底全画幅背景底图与 screen 发光层）
      const solidList = active.filter((l, idx) => {
        if (l.blend_mode === 'screen' || l.blend_mode === 'lighter') return false;
        if (idx === active.length - 1) return false; // 跳过最底静态天幕
        return true;
      });
      label = `全图 ${Math.max(0, solidList.length - 1)} 组相邻实心层`;
      for (let i = 0; i < solidList.length - 1; i++) {
        const topL = solidList[i];
        const botL = solidList[i + 1];
        this._ovScratchACtx.clearRect(0, 0, sw, sh);
        this._ovScratchACtx.globalCompositeOperation = 'source-over';
        this._ovScratchACtx.globalAlpha = 1;
        drawLayerTo(this._ovScratchACtx, topL);

        this._ovScratchBCtx.clearRect(0, 0, sw, sh);
        this._ovScratchBCtx.globalCompositeOperation = 'source-over';
        this._ovScratchBCtx.globalAlpha = 1;
        drawLayerTo(this._ovScratchBCtx, botL);

        const dA = this._ovScratchACtx.getImageData(0, 0, sw, sh).data;
        const dB = this._ovScratchBCtx.getImageData(0, 0, sw, sh).data;
        let pairDup = 0;
        let pairBase = 0;
        for (let p = 0; p < dA.length; p += 4) {
          if (dA[p + 3] < 130) continue;
          pairBase += 1;
          if (dB[p + 3] < 130) continue;
          const md = Math.max(
            Math.abs(dA[p] - dB[p]),
            Math.abs(dA[p + 1] - dB[p + 1]),
            Math.abs(dA[p + 2] - dB[p + 2]),
          );
          if (md < 26) {
            pairDup += 1;
            dupPx += 1;
            out[p] = 236; out[p + 1] = 72; out[p + 2] = 153; out[p + 3] = 200;
          } else if (out[p + 3] === 0) {
            occPx += 1;
            out[p] = 6; out[p + 1] = 182; out[p + 2] = 212; out[p + 3] = 72;
          }
        }
        basePx += pairBase;
        if (pairDup > 80) {
          topPairs.push({
            topId: topL.id,
            topName: topL.name,
            botName: botL.name,
            dupPx: pairDup,
            dupPct: pairBase > 0 ? +(pairDup / pairBase * 100).toFixed(2) : 0,
          });
        }
      }
      topPairs.sort((a, b) => b.dupPx - a.dupPx);
    }

    this.overlapCtx.putImageData(outImg, 0, 0);
    this.hasOverlapMap = true;
    const dupPct = basePx > 0 ? +(dupPx / basePx * 100).toFixed(2) : 0;
    const stats = { dupPx, occPx, basePx, dupPct, label, topPairs: topPairs.slice(0, 5) };
    store.overlapStats = stats;
    this.dirty = true;
    this.cb.onOverlapComputed?.(stats);
    return stats;
  }

  captureSelectionSnapshot() {
    return {
      penPoints: this.penPoints.map((p) => ({ ...p })),
      penClosedPaths: this.penClosedPaths.map((path) => ({
        mode: path.mode,
        isSelection: !!path.isSelection,
        points: path.points.map((p) => ({ ...p })),
      })),
      hasWandMask: !!this.hasWandMask,
      wandW: this.hasWandMask ? this.selCanvas.width : 0,
      wandH: this.hasWandMask ? this.selCanvas.height : 0,
      wandImg: this.hasWandMask
        ? new ImageData(
            new Uint8ClampedArray(this.selCtx.getImageData(0, 0, this.selCanvas.width, this.selCanvas.height).data),
            this.selCanvas.width,
            this.selCanvas.height,
          )
        : null,
      selInvert: !!store.selInvert,
    };
  }

  restoreSelectionSnapshot(snap) {
    if (!snap) return;
    this.penPoints = (snap.penPoints || []).map((p) => ({ ...p }));
    this.penClosedPaths = (snap.penClosedPaths || []).map((path) => ({
      mode: path.mode,
      isSelection: !!path.isSelection,
      points: (path.points || []).map((p) => ({ ...p })),
    }));
    store.selInvert = !!snap.selInvert;
    if (snap.hasWandMask && snap.wandImg && snap.wandW > 0 && snap.wandH > 0) {
      this.selCanvas.width = snap.wandW;
      this.selCanvas.height = snap.wandH;
      this.selCtx.putImageData(snap.wandImg, 0, 0);
      this._rebuildSelTint();
    } else {
      this.hasWandMask = false;
      this.selCanvas.width = 1;
      this.selCanvas.height = 1;
      this.selTintCanvas.width = 1;
      this.selTintCanvas.height = 1;
    }
    this.dirty = true;
    this.cb.onSelectionChange?.();
  }

  clearSelection({ recordUndo = false } = {}) {
    const hadAny = this.penPoints.length > 0 || this.penClosedPaths.length > 0 || this.hasWandMask;
    const before = (recordUndo && hadAny) ? this.captureSelectionSnapshot() : null;
    this.penPoints = [];
    this.penClosedPaths = [];
    this.hasWandMask = false;
    this.selCanvas.width = 1;
    this.selCanvas.height = 1;
    this.selTintCanvas.width = 1;
    this.selTintCanvas.height = 1;
    this._wandCache = { key: null, w: 0, h: 0, data: null };
    store.selInvert = false;
    this.dirty = true;
    this.cb.onSelectionChange?.();
    if (before) {
      this.cb.onSelectionCommitted?.('清空选区', before, this.captureSelectionSnapshot());
    }
  }

  getSelectionSummary() {
    const workingClosedCount = this.penClosedPaths.filter((p) => !p.isSelection).length;
    const selectionCount = this.penClosedPaths.filter((p) => !!p.isSelection).length;
    const hasWorkingPath = this.penPoints.length > 0 || workingClosedCount > 0;
    const hasActiveSelection = selectionCount > 0 || this.hasWandMask;
    return {
      openPts: this.penPoints.length,
      workingClosedCount,
      selectionCount,
      closedCount: this.penClosedPaths.length,
      hasWand: this.hasWandMask,
      hasWorkingPath,
      hasActiveSelection,
      canClose: this.penPoints.length >= 3,
      canMakeSelection: this.penPoints.length >= 3 || workingClosedCount > 0,
      canExtract: this.penClosedPaths.length > 0 || this.hasWandMask || this.penPoints.length >= 3,
    };
  }

  penCloseCurrentPath(mode = 'add') {
    if (this.penPoints.length < 3) return false;
    const before = this.captureSelectionSnapshot();
    const closedCopy = {
      points: this.penPoints.map((p) => ({ ...p })),
      mode,
      closed: true,
      isSelection: false,
    };
    const replaceId = this.activePenHistoryId || null;
    this.penClosedPaths.push(closedCopy);
    this.penPoints = [];
    this.activePenHistoryId = null;
    this.dirty = true;
    this.cb.onSelectionChange?.();
    this.cb.onSelectionCommitted?.('钢笔闭合路径', before, this.captureSelectionSnapshot());
    this.cb.onPenPathRecorded?.([closedCopy], '闭合路径', { status: 'closed', replaceId });
    return true;
  }

  /**
   * 当存在尚未闭合的新钢笔路径（≥2 个锚点）时，将其作为「未闭合」记录存入路径历史
   */
  recordOpenDraftIfAny(sourceLabel = '未闭合路径') {
    if (!Array.isArray(this.penPoints) || this.penPoints.length < 2) return false;
    const draftCopy = {
      points: this.penPoints.map((p) => ({ ...p })),
      mode: 'add',
      closed: false,
      isSelection: false,
    };
    const res = this.cb.onPenPathRecorded?.([draftCopy], sourceLabel, {
      status: 'open',
      replaceId: this.activePenHistoryId || null,
    });
    if (res && res.id) {
      this.activePenHistoryId = res.id;
    }
    return !!res;
  }

  convertPenPathToSelection(op = 'new', { feather, antialias } = {}) {
    const existingWorking = this.penClosedPaths.filter((p) => !p.isSelection);
    const hadOpenPoints = this.penPoints.length >= 3;
    const openClosedCopy = hadOpenPoints
      ? { points: this.penPoints.map((p) => ({ ...p })), mode: 'add', closed: true, isSelection: false }
      : null;
    const working = openClosedCopy ? [...existingWorking, openClosedCopy] : [...existingWorking];
    if (!working.length) return false;
    const before = this.captureSelectionSnapshot();
    if (typeof feather === 'number' && Number.isFinite(feather)) {
      store.selFeather = Math.max(0, Math.min(20, feather));
    }
    if (typeof antialias === 'boolean') {
      store.selAntialias = antialias;
    }
    const existingSels = this.penClosedPaths.filter((p) => !!p.isSelection);
    const mode = op === 'sub' ? 'sub' : 'add';
    const converted = working.map((p) => ({
      points: p.points.map((pt) => ({ ...pt })),
      mode,
      isSelection: true,
    }));
    const replaceId = this.activePenHistoryId || null;
    if (op === 'new') {
      this.penClosedPaths = converted;
      this.hasWandMask = false;
      this.selCanvas.width = 1;
      this.selCanvas.height = 1;
      this.selTintCanvas.width = 1;
      this.selTintCanvas.height = 1;
    } else {
      this.penClosedPaths = [...existingSels, ...converted];
    }
    this.penPoints = [];
    this.activePenHistoryId = null;
    this._selRevision++;
    this.dirty = true;
    this.cb.onSelectionChange?.();
    const lbl = op === 'add' ? '添加到选区' : op === 'sub' ? '从选区减去' : '建立选区';
    this.cb.onSelectionCommitted?.(lbl, before, this.captureSelectionSnapshot());
    // 仅当本次直接闭合了开放路径、编辑了已有历史路径、或合并了多段复合路径时才写入历史；
    // 单段已闭合路径在闭合瞬间已记入历史，转选区时不再重复记录。
    if (hadOpenPoints || replaceId || working.length > 1) {
      const payload = working.map((p) => ({ points: p.points.map((pt) => ({ ...pt })), mode: p.mode || 'add', closed: true }));
      this.cb.onPenPathRecorded?.(payload, lbl, { status: 'closed', replaceId });
    }
    return true;
  }

  /**
   * 提取当前画布中可存入路径历史的贝塞尔路径（支持未闭合新路径 ≥2 锚点，以及已闭合路径/选区 ≥3 锚点）
   */
  getRecordablePenPaths() {
    if (this.penPoints.length >= 2) {
      return {
        status: 'open',
        replaceId: this.activePenHistoryId || null,
        paths: [{ points: this.penPoints.map((pt) => ({ ...pt })), mode: 'add', closed: false }],
      };
    }
    const working = this.penClosedPaths.filter((p) => !p.isSelection && Array.isArray(p.points) && p.points.length >= 3);
    if (working.length) {
      return {
        status: 'closed',
        replaceId: this.activePenHistoryId || null,
        paths: working.map((p) => ({ points: p.points.map((pt) => ({ ...pt })), mode: p.mode || 'add', closed: true })),
      };
    }
    const selPaths = this.penClosedPaths.filter((p) => !!p.isSelection && Array.isArray(p.points) && p.points.length >= 3);
    if (selPaths.length) {
      return {
        status: 'closed',
        replaceId: null,
        paths: selPaths.map((p) => ({ points: p.points.map((pt) => ({ ...pt })), mode: p.mode || 'add', closed: true })),
      };
    }
    return { status: 'closed', replaceId: null, paths: [] };
  }

  /**
   * 从钢笔路径历史记录恢复路径：支持恢复「未闭合草稿」接着画、「已闭合路径」微调编辑，或直接一键复选为选区
   */
  loadPenPaths(paths, { asSelection = false, op = 'new', label = '复选历史路径', historyId = null, status = 'closed' } = {}) {
    if (!Array.isArray(paths) || !paths.length) return false;
    const isOpenDraft = !asSelection && (status === 'open' || paths.every((p) => p.closed === false));
    const minPts = isOpenDraft ? 2 : 3;
    const valid = paths
      .filter((p) => Array.isArray(p.points) && p.points.length >= minPts)
      .map((p) => ({
        points: p.points.map((pt) => ({
          x: Number(pt.x) || 0,
          y: Number(pt.y) || 0,
          hxIn: Number(pt.hxIn ?? pt.x) || 0,
          hyIn: Number(pt.hyIn ?? pt.y) || 0,
          hxOut: Number(pt.hxOut ?? pt.x) || 0,
          hyOut: Number(pt.hyOut ?? pt.y) || 0,
        })),
        mode: asSelection ? (op === 'sub' ? 'sub' : 'add') : (p.mode || 'add'),
        closed: !isOpenDraft,
        isSelection: !!asSelection,
      }));
    if (!valid.length) return false;
    const before = this.captureSelectionSnapshot();
    if (asSelection) {
      if (op === 'new') {
        this.penClosedPaths = valid;
        this.hasWandMask = false;
        this.selCanvas.width = 1;
        this.selCanvas.height = 1;
        this.selTintCanvas.width = 1;
        this.selTintCanvas.height = 1;
      } else {
        const existingSels = this.penClosedPaths.filter((p) => !!p.isSelection);
        this.penClosedPaths = [...existingSels, ...valid];
      }
      this.penPoints = [];
      this.activePenHistoryId = null;
      this._selRevision++;
    } else if (isOpenDraft) {
      // 恢复为开放未闭合路径，用户可继续点选追加锚点或点击首锚点完成闭合
      const existingSels = this.penClosedPaths.filter((p) => !!p.isSelection);
      this.penClosedPaths = existingSels;
      this.penPoints = valid[0].points.map((pt) => ({ ...pt }));
      this.activePenHistoryId = historyId || null;
    } else {
      const existingSels = this.penClosedPaths.filter((p) => !!p.isSelection);
      this.penClosedPaths = [...existingSels, ...valid];
      this.penPoints = [];
      this.activePenHistoryId = historyId || null;
    }
    this.dirty = true;
    this.cb.onSelectionChange?.();
    this.cb.onSelectionCommitted?.(label, before, this.captureSelectionSnapshot());
    return true;
  }

  deleteWorkingPenPath() {
    const hasWorking = this.penPoints.length > 0 || this.penClosedPaths.some((p) => !p.isSelection);
    if (!hasWorking) return false;
    // 若存在尚未闭合的新路径（≥2 个锚点），删除前先留一份未闭合草稿在历史里防止误删白画
    if (this.penPoints.length >= 2) {
      this.recordOpenDraftIfAny('未闭合草稿');
    }
    const before = this.captureSelectionSnapshot();
    this.penPoints = [];
    this.penClosedPaths = this.penClosedPaths.filter((p) => !!p.isSelection);
    this.activePenHistoryId = null;
    this.dirty = true;
    this.cb.onSelectionChange?.();
    this.cb.onSelectionCommitted?.('删除当前路径', before, this.captureSelectionSnapshot());
    return true;
  }

  penUndoLastPoint() {
    if (this.penPoints.length > 0) {
      const before = this.captureSelectionSnapshot();
      this.penPoints.pop();
      this.dirty = true;
      this.cb.onSelectionChange?.();
      this.cb.onSelectionCommitted?.('钢笔退锚点', before, this.captureSelectionSnapshot());
      return true;
    }
    if (this.penClosedPaths.length > 0) {
      const before = this.captureSelectionSnapshot();
      const last = this.penClosedPaths.pop();
      this.penPoints = last.points || [];
      this.dirty = true;
      this.cb.onSelectionChange?.();
      this.cb.onSelectionCommitted?.('钢笔打开路径', before, this.captureSelectionSnapshot());
      return true;
    }
    return false;
  }

  getSelectionPayload() {
    const paths = this.penClosedPaths.map((p) => ({
      mode: p.mode,
      points: p.points.map((pt) => ({
        x: pt.x, y: pt.y,
        hxIn: pt.hxIn, hyIn: pt.hyIn,
        hxOut: pt.hxOut, hyOut: pt.hyOut,
      })),
    }));
    if (this.penPoints.length >= 3) {
      paths.push({
        mode: 'add',
        points: this.penPoints.map((pt) => ({
          x: pt.x, y: pt.y,
          hxIn: pt.hxIn, hyIn: pt.hyIn,
          hxOut: pt.hxOut, hyOut: pt.hyOut,
        })),
      });
    }
    const mask_data_url = this.hasWandMask ? this.selCanvas.toDataURL('image/png') : '';
    return { bezier_paths: paths, mask_data_url };
  }

  _getPenCloseTol() {
    // 屏幕 16px 统一命中半径（高倍放大与缩小下均保持舒适且与起点双蓝圈 1:1 严格一致）
    return 16 / Math.max(0.05, store.zoom);
  }

  _isHoveringPenCloseStart(artX, artY) {
    if (this.penPoints.length < 3 || artX == null || artY == null) return false;
    const p0 = this.penPoints[0];
    return Math.hypot(artX - p0.x, artY - p0.y) <= this._getPenCloseTol();
  }

  _hitTestPen(artX, artY, { ctrlKey = false } = {}) {
    // 绝对第一优先级：当已有 >= 3 个锚点且鼠标落在起点闭合圈内（且未按住 Ctrl 白箭头微调），无条件优先闭合！
    if (!ctrlKey && this._isHoveringPenCloseStart(artX, artY)) {
      return { kind: 'close_start', point: this.penPoints[0], index: 0, pathRef: null, isOpen: true };
    }
    const tol = 11 / Math.max(0.05, store.zoom);
    const checkList = (pts, pathRef, isOpen) => {
      // 优先命中非零且明显伸出的控制手柄（避免 1~3px 微抖短手柄遮挡锚点本身）
      const minHandleLen = 5 / Math.max(0.05, store.zoom);
      for (let i = pts.length - 1; i >= 0; i--) {
        const p = pts[i];
        if (Math.hypot(p.hxOut - p.x, p.hyOut - p.y) >= minHandleLen && Math.hypot(artX - p.hxOut, artY - p.hyOut) <= tol) {
          return { kind: 'handle', which: 'out', point: p, index: i, pathRef, isOpen };
        }
        if (Math.hypot(p.hxIn - p.x, p.hyIn - p.y) >= minHandleLen && Math.hypot(artX - p.hxIn, artY - p.hyIn) <= tol) {
          return { kind: 'handle', which: 'in', point: p, index: i, pathRef, isOpen };
        }
      }
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (Math.hypot(artX - p.x, artY - p.y) <= tol) {
          return { kind: 'anchor', point: p, index: i, pathRef, isOpen };
        }
      }
      return null;
    };

    const hitOpen = checkList(this.penPoints, null, true);
    if (hitOpen) return hitOpen;
    for (let k = this.penClosedPaths.length - 1; k >= 0; k--) {
      const hitClosed = checkList(this.penClosedPaths[k].points, this.penClosedPaths[k], false);
      if (hitClosed) return hitClosed;
    }
    return null;
  }

  _hitTestPenSegment(artX, artY) {
    // 检测鼠标是否悬停在钢笔贝塞尔线段中途（用于 De Casteljau 零变形插点）
    const tol = 8 / Math.max(0.05, store.zoom);
    let best = null;
    const scan = (pts, closed, pathRef) => {
      const n = pts.length;
      if (n < 2) return;
      const segCount = closed ? n : n - 1;
      for (let i = 0; i < segCount; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % n];
        const p0x = a.x, p0y = a.y;
        const p1x = a.hxOut, p1y = a.hyOut;
        const p2x = b.hxIn, p2y = b.hyIn;
        const p3x = b.x, p3y = b.y;
        const steps = 20;
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          const u = 1 - t;
          const x = u * u * u * p0x + 3 * u * u * t * p1x + 3 * u * t * t * p2x + t * t * t * p3x;
          const y = u * u * u * p0y + 3 * u * u * t * p1y + 3 * u * t * t * p2y + t * t * t * p3y;
          const d = Math.hypot(artX - x, artY - y);
          if (d <= tol && (!best || d < best.dist)) {
            best = { pts, segIdx: i, t, x, y, dist: d, closed, pathRef };
          }
        }
      }
    };
    scan(this.penPoints, false, null);
    for (let k = this.penClosedPaths.length - 1; k >= 0; k--) {
      if (!this.penClosedPaths[k].isSelection) {
        scan(this.penClosedPaths[k].points, true, this.penClosedPaths[k]);
      }
    }
    return best;
  }

  _insertPenPointOnSegment(seg) {
    // De Casteljau 三次贝塞尔精确分裂：插入新锚点后原曲线几何形状 100% 不变形！
    const { pts, segIdx, t } = seg;
    const nextIdx = (segIdx + 1) % pts.length;
    const a = pts[segIdx];
    const b = pts[nextIdx];
    const lerp = (u, v) => u + (v - u) * t;
    const q0x = lerp(a.x, a.hxOut), q0y = lerp(a.y, a.hyOut);
    const q1x = lerp(a.hxOut, b.hxIn), q1y = lerp(a.hyOut, b.hyIn);
    const q2x = lerp(b.hxIn, b.x), q2y = lerp(b.hyIn, b.y);
    const r0x = lerp(q0x, q1x), r0y = lerp(q0y, q1y);
    const r1x = lerp(q1x, q2x), r1y = lerp(q1y, q2y);
    const sx = lerp(r0x, r1x), sy = lerp(r0y, r1y);

    a.hxOut = q0x; a.hyOut = q0y;
    b.hxIn = q2x; b.hyIn = q2y;
    const inserted = { x: sx, y: sy, hxIn: r0x, hyIn: r0y, hxOut: r1x, hyOut: r1y };
    pts.splice(segIdx + 1, 0, inserted);
    return inserted;
  }

  modifySelectionMorph(deltaPx = 2) {
    // PS「修改选区 -> 扩展 / 收缩」：统一光栅化当前所有活跃蚂蚁线选区并用可分离 1D 形态学极速扩缩！
    const proj = store.project;
    if (!proj) return false;
    const sum = this.getSelectionSummary();
    if (!sum.hasActiveSelection) return false;
    const d = Math.round(Number(deltaPx) || 0);
    if (d === 0) return false;

    const before = this.captureSelectionSnapshot();
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(cw, ch));
    const w = Math.max(2, Math.round(cw * scale));
    const h = Math.max(2, Math.round(ch * scale));

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.clearRect(0, 0, w, h);
    if (this.hasWandMask && this.selCanvas.width > 1) {
      tctx.drawImage(this.selCanvas, 0, 0, w, h);
    }
    const sx = w / cw;
    const sy = h / ch;
    for (const item of this.penClosedPaths) {
      if (!item.isSelection) continue;
      const pts = item.points || [];
      if (pts.length < 3) continue;
      tctx.save();
      tctx.globalCompositeOperation = item.mode === 'sub' ? 'destination-out' : 'source-over';
      tctx.fillStyle = '#ffffff';
      tctx.beginPath();
      tctx.moveTo(pts[0].x * sx, pts[0].y * sy);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        tctx.bezierCurveTo(a.hxOut * sx, a.hyOut * sy, b.hxIn * sx, b.hyIn * sy, b.x * sx, b.y * sy);
      }
      const last = pts[pts.length - 1], first = pts[0];
      tctx.bezierCurveTo(last.hxOut * sx, last.hyOut * sy, first.hxIn * sx, first.hyIn * sy, first.x * sx, first.y * sy);
      tctx.closePath();
      tctx.fill();
      tctx.restore();
    }

    const img = tctx.getImageData(0, 0, w, h);
    const src = img.data;
    const rad = Math.max(1, Math.min(40, Math.round(Math.abs(d) * scale)));
    const isExpand = d > 0;
    const bin = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) bin[i] = src[i * 4 + 3] > 127 ? 1 : 0;

    // 水平 + 垂直两趟距离变换（O(W*H)，1600px 下 < 12ms！）
    const hPass = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    const targetVal = isExpand ? 1 : 0;
    for (let y = 0; y < h; y++) {
      const rowOff = y * w;
      let dist = rad + 1;
      for (let x = 0; x < w; x++) {
        dist = bin[rowOff + x] === targetVal ? 0 : dist + 1;
        hPass[rowOff + x] = dist <= rad ? targetVal : (1 - targetVal);
      }
      dist = rad + 1;
      for (let x = w - 1; x >= 0; x--) {
        dist = bin[rowOff + x] === targetVal ? 0 : dist + 1;
        if (dist <= rad) hPass[rowOff + x] = targetVal;
      }
    }
    for (let x = 0; x < w; x++) {
      let dist = rad + 1;
      for (let y = 0; y < h; y++) {
        const idx = y * w + x;
        dist = hPass[idx] === targetVal ? 0 : dist + 1;
        out[idx] = dist <= rad ? targetVal : (1 - targetVal);
      }
      dist = rad + 1;
      for (let y = h - 1; y >= 0; y--) {
        const idx = y * w + x;
        dist = hPass[idx] === targetVal ? 0 : dist + 1;
        if (dist <= rad) out[idx] = targetVal;
      }
    }

    let anyOn = false;
    for (let i = 0; i < w * h; i++) {
      const v = out[i] ? 255 : 0;
      if (v) anyOn = true;
      src[i * 4] = 255; src[i * 4 + 1] = 255; src[i * 4 + 2] = 255; src[i * 4 + 3] = v;
    }
    this.selCanvas.width = w;
    this.selCanvas.height = h;
    this.selCtx.putImageData(img, 0, 0);
    // 保留未转选区的工作路径，清掉已合入光栅选区的 isSelection 矢量框
    this.penClosedPaths = this.penClosedPaths.filter((p) => !p.isSelection);
    this.hasWandMask = anyOn;
    this._selRevision++;
    this._rebuildSelTint();
    this.dirty = true;
    this.cb.onSelectionChange?.();
    this.cb.onSelectionCommitted?.(isExpand ? `扩展选区 +${d}px` : `收缩选区 ${d}px`, before, this.captureSelectionSnapshot());
    return anyOn;
  }

  _ensureBrushSelClip(bw, bh) {
    // 缓存当前活跃蚂蚁线选区对应的画笔裁切遮罩，实现 60fps 零卡顿选区保护作画！
    const sum = this.getSelectionSummary();
    if (!sum.hasActiveSelection || !store.project) return null;
    const selPaths = this.penClosedPaths.filter((p) => p.isSelection);
    const key = `${bw}x${bh}|w${this.hasWandMask ? this.selCanvas.width : 0}|p${selPaths.length}|i${store.selInvert ? 1 : 0}|r${this._selRevision}`;
    if (this._selClipKey === key && this._selClipCanvas.width === bw && this._selClipCanvas.height === bh) {
      return this._selClipCanvas;
    }
    this._selClipCanvas.width = bw;
    this._selClipCanvas.height = bh;
    const c = this._selClipCtx;
    c.clearRect(0, 0, bw, bh);
    if (this.hasWandMask && this.selCanvas.width > 1) {
      c.drawImage(this.selCanvas, 0, 0, bw, bh);
    }
    const cw = store.project.canvas_width || 1920;
    const ch = store.project.canvas_height || 1080;
    const sx = bw / cw;
    const sy = bh / ch;
    for (const item of selPaths) {
      const pts = item.points || [];
      if (pts.length < 3) continue;
      c.save();
      c.globalCompositeOperation = item.mode === 'sub' ? 'destination-out' : 'source-over';
      c.fillStyle = '#ffffff';
      c.beginPath();
      c.moveTo(pts[0].x * sx, pts[0].y * sy);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        c.bezierCurveTo(a.hxOut * sx, a.hyOut * sy, b.hxIn * sx, b.hyIn * sy, b.x * sx, b.y * sy);
      }
      const last = pts[pts.length - 1], first = pts[0];
      c.bezierCurveTo(last.hxOut * sx, last.hyOut * sy, first.hxIn * sx, first.hyIn * sy, first.x * sx, first.y * sy);
      c.closePath();
      c.fill();
      c.restore();
    }
    if (store.selInvert) {
      c.save();
      c.globalCompositeOperation = 'source-out';
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, bw, bh);
      c.restore();
    }
    this._selClipKey = key;
    return this._selClipCanvas;
  }

  _getWandSourcePixels(layerNode) {
    const entry = this.bitmaps.get(layerNode.id);
    const srcImg = (this.brushLayerId === layerNode.id && this.brushStrokes.length > 0)
      ? this.brushCanvas
      : entry?.bitmap;
    if (!srcImg) return null;
    const key = `${layerNode.id}_${layerNode.mtime || 0}_${this.brushLayerId === layerNode.id ? this.brushStrokes.length : 0}`;
    if (this._wandCache.key === key && this._wandCache.data) {
      return this._wandCache;
    }
    const maxSide = 1600;
    const sw0 = srcImg.width;
    const sh0 = srcImg.height;
    const scale = Math.min(1, maxSide / Math.max(sw0, sh0));
    const w = Math.max(1, Math.round(sw0 * scale));
    const h = Math.max(1, Math.round(sh0 * scale));
    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.drawImage(srcImg, 0, 0, w, h);
    const data = tctx.getImageData(0, 0, w, h).data;
    this._wandCache = { key, w, h, data };
    return this._wandCache;
  }

  _rebuildSelTint() {
    this._selRevision++;
    const w = this.selCanvas.width;
    const h = this.selCanvas.height;
    if (w <= 1 || h <= 1) {
      this.hasWandMask = false;
      return;
    }
    const maskData = this.selCtx.getImageData(0, 0, w, h).data;
    this.selTintCanvas.width = w;
    this.selTintCanvas.height = h;
    const outImg = this.selTintCtx.createImageData(w, h);
    const out = outImg.data;
    let count = 0;

    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const idx = row + x;
        const m = maskData[idx * 4];
        if (m < 128) continue;
        count++;
        const isEdge =
          x === 0 || x === w - 1 || y === 0 || y === h - 1 ||
          maskData[(idx - 1) * 4] < 128 ||
          maskData[(idx + 1) * 4] < 128 ||
          maskData[(idx - w) * 4] < 128 ||
          maskData[(idx + w) * 4] < 128;
        const p = idx * 4;
        if (isEdge) {
          // 纯正 PS 黑白蚂蚁线边缘（彻底去掉糊住画面的绿罩！）
          const stripe = (((x + y) >> 2) & 1) === 0;
          out[p] = stripe ? 255 : 15;
          out[p + 1] = stripe ? 255 : 15;
          out[p + 2] = stripe ? 255 : 15;
          out[p + 3] = 245;
        }
      }
    }
    this.selTintCtx.putImageData(outImg, 0, 0);
    this.hasWandMask = count > 0;
  }

  /**
   * PS 神技：Ctrl + 点击图层缩略图，瞬间把该图层全部非透明像素轮廓载入为蚂蚁线选区！
   * 支持 opMode: 'replace' (Ctrl+点) | 'add' (Ctrl+Shift+点) | 'sub' (Ctrl+Alt+点)
   */
  loadSelectionFromLayerAlpha(layerId, opMode = 'replace') {
    const proj = store.project;
    if (!proj || !layerId) return false;
    const entry = this.bitmaps.get(layerId);
    const bmp = entry?.bitmap;
    if (!bmp) return false;

    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.clearRect(0, 0, w, h);
    tctx.drawImage(bmp, 0, 0, w, h);
    const px = tctx.getImageData(0, 0, w, h).data;

    const beforeSnap = this.captureSelectionSnapshot();
    if (opMode === 'replace' || !this.hasWandMask || this.selCanvas.width !== w || this.selCanvas.height !== h) {
      this.selCanvas.width = w;
      this.selCanvas.height = h;
      this.selCtx.clearRect(0, 0, w, h);
      if (opMode === 'replace') {
        this.penPoints = [];
        this.penClosedPaths = [];
        store.selInvert = false;
      }
    }
    const curImg = this.selCtx.getImageData(0, 0, w, h);
    const cur = curImg.data;
    let count = 0;
    for (let i = 0; i < w * h; i++) {
      const hasAlpha = px[i * 4 + 3] > 12;
      if (!hasAlpha) continue;
      const p = i * 4;
      if (opMode === 'sub') {
        cur[p] = cur[p + 1] = cur[p + 2] = cur[p + 3] = 0;
      } else {
        cur[p] = cur[p + 1] = cur[p + 2] = cur[p + 3] = 255;
        count++;
      }
    }
    this.selCtx.putImageData(curImg, 0, 0);
    this._rebuildSelTint();
    this.dirty = true;
    this.cb.onSelectionChange?.();
    this.cb.onSelectionCommitted?.(
      opMode === 'add' ? '加选图层像素' : opMode === 'sub' ? '减选图层像素' : '载入图层选区',
      beforeSnap,
      this.captureSelectionSnapshot()
    );
    return count > 0 || opMode === 'sub';
  }

  _runMagicWand(artX, artY, opMode = 'replace') {
    const proj = store.project;
    if (!proj) return false;
    const node = findNode(proj.tree, store.selectedId);
    if (!node || node.kind === 'folder' || !node.exists) {
      this.cb.onSelectInvalidTarget?.();
      return false;
    }
    const cache = this._getWandSourcePixels(node);
    if (!cache) return false;
    const { w, h, data } = cache;
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const sx = Math.max(0, Math.min(w - 1, Math.floor((artX / cw) * w)));
    const sy = Math.max(0, Math.min(h - 1, Math.floor((artY / ch) * h)));

    const seedOff = (sy * w + sx) * 4;
    const sr = data[seedOff];
    const sg = data[seedOff + 1];
    const sb = data[seedOff + 2];
    const sa = data[seedOff + 3];
    if (sa < 8) {
      this.cb.onWandEmptyClick?.();
      return false;
    }

    const tol = Math.max(1, Math.min(200, Number(store.wandTolerance) || 32));
    const total = w * h;
    const hit = new Uint8Array(total);
    const match = (idx) => {
      const o = idx * 4;
      const a = data[o + 3];
      if (a < 8) return false;
      return (
        Math.abs(data[o] - sr) <= tol &&
        Math.abs(data[o + 1] - sg) <= tol &&
        Math.abs(data[o + 2] - sb) <= tol &&
        Math.abs(a - sa) <= Math.max(tol, 48)
      );
    };

    if (store.wandContiguous) {
      const q = new Int32Array(total);
      let head = 0;
      let tail = 0;
      const startIdx = sy * w + sx;
      hit[startIdx] = 1;
      q[tail++] = startIdx;
      while (head < tail) {
        const cur = q[head++];
        const cx = cur % w;
        const cy = (cur - cx) / w;
        if (cx > 0) {
          const n = cur - 1;
          if (!hit[n] && match(n)) { hit[n] = 1; q[tail++] = n; }
        }
        if (cx < w - 1) {
          const n = cur + 1;
          if (!hit[n] && match(n)) { hit[n] = 1; q[tail++] = n; }
        }
        if (cy > 0) {
          const n = cur - w;
          if (!hit[n] && match(n)) { hit[n] = 1; q[tail++] = n; }
        }
        if (cy < h - 1) {
          const n = cur + w;
          if (!hit[n] && match(n)) { hit[n] = 1; q[tail++] = n; }
        }
      }
    } else {
      for (let i = 0; i < total; i++) {
        if (match(i)) hit[i] = 1;
      }
    }

    const beforeSnap = this.captureSelectionSnapshot();
    if (this.selCanvas.width !== w || this.selCanvas.height !== h || opMode === 'replace') {
      this.selCanvas.width = w;
      this.selCanvas.height = h;
      this.selCtx.clearRect(0, 0, w, h);
    }
    const curImg = this.selCtx.getImageData(0, 0, w, h);
    const dst = curImg.data;
    for (let i = 0; i < total; i++) {
      if (!hit[i]) continue;
      const o = i * 4;
      if (opMode === 'sub') {
        dst[o] = 0; dst[o + 1] = 0; dst[o + 2] = 0; dst[o + 3] = 0;
      } else {
        dst[o] = 255; dst[o + 1] = 255; dst[o + 2] = 255; dst[o + 3] = 255;
      }
    }
    this.selCtx.putImageData(curImg, 0, 0);
    this._rebuildSelTint();
    this.dirty = true;
    this.cb.onSelectionChange?.();
    const actLabel = opMode === 'add' ? '魔棒加选' : opMode === 'sub' ? '魔棒减选' : '魔棒选区';
    this.cb.onSelectionCommitted?.(actLabel, beforeSnap, this.captureSelectionSnapshot());
    return true;
  }

  getBrushState() {
    return {
      layerId: this.brushLayerId,
      strokeCount: this.brushStrokes.length,
      strokes: this.brushStrokes,
    };
  }

  clearBrushEdits() {
    this.brushLayerId = null;
    this.brushStrokes = [];
    this.brushCanvas.width = 1;
    this.brushCanvas.height = 1;
    this._brushVersion++;
    this.dirty = true;
    this.cb.onBrushStateChange?.();
  }

  _getOrigBitmap() {
    const flat = flattenTree(store.project?.tree || []);
    const orig = flat.find((l) => l.is_original);
    return orig ? (this.bitmaps.get(orig.id)?.bitmap || null) : null;
  }

  _ensureBrushBufferForLayer(layerId) {
    const entry = this.bitmaps.get(layerId);
    if (!entry?.bitmap) return false;
    const bmp = entry.bitmap;
    if (this.brushLayerId !== layerId || this.brushCanvas.width !== bmp.width || this.brushCanvas.height !== bmp.height) {
      this.brushLayerId = layerId;
      this.brushStrokes = [];
      this.brushCanvas.width = bmp.width;
      this.brushCanvas.height = bmp.height;
      this.brushCtx.clearRect(0, 0, bmp.width, bmp.height);
      this.brushCtx.drawImage(bmp, 0, 0);
    }
    return true;
  }

  rebuildBrushPreview() {
    if (!this.brushLayerId) {
      this.dirty = true;
      this.cb.onBrushStateChange?.();
      return;
    }
    const entry = this.bitmaps.get(this.brushLayerId);
    if (!entry?.bitmap) return;
    const bmp = entry.bitmap;
    this.brushCanvas.width = bmp.width;
    this.brushCanvas.height = bmp.height;
    this.brushCtx.clearRect(0, 0, bmp.width, bmp.height);
    this.brushCtx.drawImage(bmp, 0, 0);
    for (const st of this.brushStrokes) {
      this._renderStrokeOntoBuffer(st);
    }
    this._brushVersion++;
    this.dirty = true;
    this.cb.onBrushStateChange?.();
  }

  _stampDabOntoBuffer(mode, ax, ay, size, hardness, strength, extra = {}) {
    const proj = store.project;
    if (!proj || !this.brushLayerId) return;
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const bw = this.brushCanvas.width;
    const bh = this.brushCanvas.height;
    const sx = bw / cw;
    const sy = bh / ch;

    const px = ax * sx;
    const py = ay * sy;
    const pr = Math.max(1, (size * 0.5) * ((sx + sy) * 0.5));
    const hardStop = Math.max(0.01, Math.min(0.98, hardness));
    const bctx = this.brushCtx;

    const aLock = !!extra.alphaLock;
    const selClip = this._ensureBrushSelClip(bw, bh);
    const pad = Math.ceil(pr) + 4;
    const bx0 = Math.max(0, Math.floor(px - pad));
    const by0 = Math.max(0, Math.floor(py - pad));
    const bx1 = Math.min(bw, Math.ceil(px + pad));
    const by1 = Math.min(bh, Math.ceil(py + pad));
    const rw = bx1 - bx0;
    const rh = by1 - by0;
    if (rw <= 0 || rh <= 0) return;

    if (mode === 'erase') {
      if (aLock) return;
      if (!selClip) {
        bctx.save();
        bctx.globalCompositeOperation = 'destination-out';
        const grad = bctx.createRadialGradient(px, py, pr * hardStop, px, py, pr);
        grad.addColorStop(0, `rgba(0,0,0,${strength})`);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        bctx.fillStyle = grad;
        bctx.beginPath();
        bctx.arc(px, py, pr, 0, Math.PI * 2);
        bctx.fill();
        bctx.restore();
        return;
      }
      this.brushScratch.width = rw;
      this.brushScratch.height = rh;
      const sctx = this.brushScratchCtx;
      sctx.clearRect(0, 0, rw, rh);
      const lpx = px - bx0, lpy = py - by0;
      const grad = sctx.createRadialGradient(lpx, lpy, pr * hardStop, lpx, lpy, pr);
      grad.addColorStop(0, `rgba(0,0,0,${strength})`);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      sctx.fillStyle = grad;
      sctx.beginPath();
      sctx.arc(lpx, lpy, pr, 0, Math.PI * 2);
      sctx.fill();
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(selClip, bx0, by0, rw, rh, 0, 0, rw, rh);
      bctx.save();
      bctx.globalCompositeOperation = 'destination-out';
      bctx.drawImage(this.brushScratch, bx0, by0);
      bctx.restore();
      return;
    }

    if (mode === 'paint') {
      const hex = (extra.color || store.brushColor || '#ffffff').replace('#', '');
      const r = parseInt(hex.slice(0, 2), 16) || 255;
      const g = parseInt(hex.slice(2, 4), 16) || 255;
      const b = parseInt(hex.slice(4, 6), 16) || 255;
      if (!selClip) {
        bctx.save();
        bctx.globalCompositeOperation = aLock ? 'source-atop' : 'source-over';
        const grad = bctx.createRadialGradient(px, py, pr * hardStop, px, py, pr);
        grad.addColorStop(0, `rgba(${r},${g},${b},${strength})`);
        grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
        bctx.fillStyle = grad;
        bctx.beginPath();
        bctx.arc(px, py, pr, 0, Math.PI * 2);
        bctx.fill();
        bctx.restore();
        return;
      }
      this.brushScratch.width = rw;
      this.brushScratch.height = rh;
      const sctx = this.brushScratchCtx;
      sctx.clearRect(0, 0, rw, rh);
      const lpx = px - bx0, lpy = py - by0;
      const grad = sctx.createRadialGradient(lpx, lpy, pr * hardStop, lpx, lpy, pr);
      grad.addColorStop(0, `rgba(${r},${g},${b},${strength})`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      sctx.fillStyle = grad;
      sctx.beginPath();
      sctx.arc(lpx, lpy, pr, 0, Math.PI * 2);
      sctx.fill();
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(selClip, bx0, by0, rw, rh, 0, 0, rw, rh);
      bctx.save();
      bctx.globalCompositeOperation = aLock ? 'source-atop' : 'source-over';
      bctx.drawImage(this.brushScratch, bx0, by0);
      bctx.restore();
      return;
    }

    this.brushScratch.width = rw;
    this.brushScratch.height = rh;
    const sctx = this.brushScratchCtx;
    sctx.clearRect(0, 0, rw, rh);
    const lpx = px - bx0;
    const lpy = py - by0;
    const grad = sctx.createRadialGradient(lpx, lpy, pr * hardStop, lpx, lpy, pr);
    grad.addColorStop(0, `rgba(255,255,255,${strength})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    sctx.fillStyle = grad;
    sctx.beginPath();
    sctx.arc(lpx, lpy, pr, 0, Math.PI * 2);
    sctx.fill();
    if (selClip) {
      sctx.globalCompositeOperation = 'destination-in';
      sctx.drawImage(selClip, bx0, by0, rw, rh, 0, 0, rw, rh);
    }
    sctx.globalCompositeOperation = 'source-in';

    if (mode === 'clone') {
      const off = extra.srcOffset || [0, 0];
      const useOrig = extra.cloneSource === 'original';
      const srcBmp = useOrig ? this._getOrigBitmap() : this.brushCanvas;
      if (!srcBmp) return;
      const ox0 = ((bx0 / bw) * cw + off[0]) * (srcBmp.width / cw);
      const oy0 = ((by0 / bh) * ch + off[1]) * (srcBmp.height / ch);
      const ow = (rw / bw) * srcBmp.width;
      const oh = (rh / bh) * srcBmp.height;
      sctx.drawImage(srcBmp, ox0, oy0, ow, oh, 0, 0, rw, rh);
      bctx.save();
      bctx.globalCompositeOperation = aLock ? 'source-atop' : 'source-over';
      bctx.drawImage(this.brushScratch, bx0, by0);
      bctx.restore();
      return;
    }

    if (mode === 'blur') {
      sctx.save();
      sctx.filter = `blur(${Math.max(1.2, Math.min(8, pr * 0.22)).toFixed(1)}px)`;
      sctx.drawImage(this.brushCanvas, bx0, by0, rw, rh, 0, 0, rw, rh);
      sctx.restore();
      bctx.save();
      bctx.globalCompositeOperation = 'source-atop';
      bctx.drawImage(this.brushScratch, bx0, by0);
      bctx.restore();
      return;
    }

    const origBmp = this._getOrigBitmap();
    if (!origBmp) return;
    const ox0 = (bx0 / bw) * origBmp.width;
    const oy0 = (by0 / bh) * origBmp.height;
    const ow = (rw / bw) * origBmp.width;
    const oh = (rh / bh) * origBmp.height;
    sctx.drawImage(origBmp, ox0, oy0, ow, oh, 0, 0, rw, rh);

    bctx.save();
    bctx.globalCompositeOperation = (mode === 'restore_rgb' || aLock) ? 'source-atop' : 'source-over';
    bctx.drawImage(this.brushScratch, bx0, by0);
    bctx.restore();
  }

  _stampBrushSegment(mode, x1, y1, x2, y2, size, hardness, strength, extra = {}) {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const step = Math.max(1.5, size * 0.14);
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      this._stampDabOntoBuffer(mode, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, size, hardness, strength, extra);
    }
    this._brushVersion++;
    this.dirty = true;
  }

  _renderStrokeOntoBuffer(st) {
    const pts = st.points || [];
    if (!pts.length) return;
    const extra = { color: st.color, srcOffset: st.srcOffset, cloneSource: st.cloneSource, alphaLock: !!st.alphaLock };
    this._stampDabOntoBuffer(st.mode, pts[0][0], pts[0][1], st.size, st.hardness, st.strength, extra);
    for (let i = 1; i < pts.length; i++) {
      this._stampBrushSegment(st.mode, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], st.size, st.hardness, st.strength, extra);
    }
  }

  syncAnnotationSize(cw, ch) {
    const aw = Math.max(1, Math.round(cw / 2));
    const ah = Math.max(1, Math.round(ch / 2));
    if (this.annoCanvas.width !== aw || this.annoCanvas.height !== ah) {
      this.annoCanvas.width = aw;
      this.annoCanvas.height = ah;
      store.annoHasStrokes = false;
    }
  }

  captureAnnoSnapshot() {
    if (!this.annoCanvas.width || !this.annoCanvas.height) return null;
    return {
      hasStrokes: !!store.annoHasStrokes,
      img: new ImageData(
        new Uint8ClampedArray(this.annoCtx.getImageData(0, 0, this.annoCanvas.width, this.annoCanvas.height).data),
        this.annoCanvas.width,
        this.annoCanvas.height,
      ),
    };
  }

  restoreAnnoSnapshot(snap) {
    if (!snap || !snap.img) return;
    if (this.annoCanvas.width !== snap.img.width || this.annoCanvas.height !== snap.img.height) {
      this.annoCanvas.width = snap.img.width;
      this.annoCanvas.height = snap.img.height;
    }
    this.annoCtx.putImageData(snap.img, 0, 0);
    store.annoHasStrokes = !!snap.hasStrokes;
    this.dirty = true;
  }

  clearAnnotation({ recordUndo = false } = {}) {
    const before = (recordUndo && store.annoHasStrokes) ? this.captureAnnoSnapshot() : null;
    this.annoCtx.clearRect(0, 0, this.annoCanvas.width, this.annoCanvas.height);
    store.annoHasStrokes = false;
    this.dirty = true;
    if (before) {
      this.cb.onAnnoCommitted?.('清空红笔标注', before, this.captureAnnoSnapshot());
    }
  }

  getAnnotationDataUrl() {
    return this.annoCanvas.toDataURL('image/png');
  }

  /**
   * 增量同步所有已出图层的 ImageBitmap：仅加载新增或 mtime 变化的那几层，绝不销毁未变图层。
   */
  async reloadLayerBitmap(proj, layerId, quality) {
    if (!proj || !layerId) return false;
    const node = findNode(proj.tree || [], layerId);
    if (!node || !node.exists) return false;
    const url = API.layerImageUrl(store.projectId, node, quality);
    const key = `${store.projectId}|${node.id}|${url}`;
    const pidSnapshot = store.projectId;
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) return false;
      const blob = await r.blob();
      const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply' });
      if (store.projectId !== pidSnapshot) {
        bmp.close?.();
        return false;
      }
      const prev = this.bitmaps.get(node.id);
      this.bitmaps.set(node.id, { key, bitmap: bmp });
      this._bitmapVersion++;
      if (prev && prev.bitmap && prev.bitmap !== bmp) {
        try { prev.bitmap.close?.(); } catch (e) {}
      }
      this.dirty = true;
      return true;
    } catch (_e) {
      return false;
    }
  }

  consumeSavedBrushStrokes(layerId, count) {
    if (this.brushLayerId !== layerId) return;
    if (count >= this.brushStrokes.length) {
      this.clearBrushEdits();
    } else {
      this.brushStrokes.splice(0, count);
      this.rebuildBrushPreview();
    }
  }

  _pumpBitmapQueue() {
    const MAX_CONCURRENCY = 8;
    while (this._bmpRunning < MAX_CONCURRENCY && this._bmpQueue.length > 0) {
      const job = this._bmpQueue.shift();
      if (!job) break;
      // 抛弃已过期的旧精度排队任务，防止连续切换精度时互相抢带宽！
      if (store.projectId !== job.pidSnapshot || job.seq !== this._syncSeq) {
        this.inflight.delete(job.key);
        continue;
      }
      this._bmpRunning++;
      fetch(job.url)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((blob) => createImageBitmap(blob, { premultiplyAlpha: 'premultiply' }))
        .then((bmp) => {
          this.inflight.delete(job.key);
          if (store.projectId !== job.pidSnapshot || job.seq !== this._syncSeq) {
            bmp.close?.();
            return;
          }
          this.bitmaps.set(job.layerId, { key: job.key, bitmap: bmp });
          // 存入当前精度桶，下次切回该精度直接 0ms 内存秒切！
          let bucket = this._qualityBuckets.get(job.qKey);
          if (!bucket) {
            bucket = new Map();
            this._qualityBuckets.set(job.qKey, bucket);
          }
          bucket.set(job.layerId, { key: job.key, bitmap: bmp });
          this._bitmapVersion++;
          clearTimeout(this._bmpBatchTimer);
          const pendingForSeq = this._bmpQueue.some((j) => j.seq === this._syncSeq);
          if (!pendingForSeq && this._bmpRunning <= 1) {
            this.dirty = true;
          } else {
            this._bmpBatchTimer = setTimeout(() => { this.dirty = true; }, 55);
          }
          this.cb.onBitmapLoaded?.(job.layerId);
        })
        .catch(() => {
          this.inflight.delete(job.key);
        })
        .finally(() => {
          this._bmpRunning = Math.max(0, this._bmpRunning - 1);
          if (this._bmpQueue.length > 0) {
            requestAnimationFrame(() => this._pumpBitmapQueue());
          }
        });
    }
  }

  syncBitmaps(proj, quality) {
    if (!proj) return;
    const prevQKey = `${store.projectId}|${this._activeQuality}`;
    const qStr = String(quality || '2k');
    const qKey = `${store.projectId}|${qStr}`;
    const qualityChanged = prevQKey !== qKey;

    // 切换精度时：把旧精度已解码的位图整桶保存到 LRU 缓存（最多保留最近 2 个精度桶，回切 0ms 秒切！）
    if (qualityChanged && this.bitmaps.size > 0) {
      if (!this._qualityBuckets.has(prevQKey)) {
        this._qualityBuckets.set(prevQKey, new Map(this.bitmaps));
      }
      // LRU 淘汰超出 2 桶的更老缓存，避免爆内存
      const keys = [...this._qualityBuckets.keys()].filter((k) => k !== qKey && k !== prevQKey);
      while (keys.length > 1) {
        const dropK = keys.shift();
        const dropB = this._qualityBuckets.get(dropK);
        if (dropB) {
          for (const e of dropB.values()) {
            try { e?.bitmap?.close?.(); } catch (err) {}
          }
          this._qualityBuckets.delete(dropK);
        }
      }
      this._bmpQueue = [];
      this._syncSeq++;
    }

    this._activeQuality = qStr;
    this.syncAnnotationSize(proj.canvas_width, proj.canvas_height);
    const flat = flattenTree(proj.tree || []);
    const activeIds = new Set();

    // 若目标精度桶已命中缓存，直接瞬间换上已解码位图实现 0ms 秒切！
    const cachedBucket = this._qualityBuckets.get(qKey);
    let instantHitCount = 0;

    // 工程超过 36 层且默认 2k 时自动柔和降压到 1440px 预览（full/3072/3840 严格尊重用户选择！）
    const existingCount = flat.filter((l) => l.exists && !l.is_original).length;
    let effQuality = quality;
    if (existingCount >= 36 && qStr === '2k') {
      effQuality = '1440';
    }

    const visibleJobs = [];
    const hiddenJobs = [];
    const seqNow = this._syncSeq;

    for (const l of flat) {
      if (!l.exists) continue;
      activeIds.add(l.id);
      const url = API.layerImageUrl(store.projectId, l, l.is_original ? quality : effQuality);
      const key = `${store.projectId}|${l.id}|${url}`;

      const curEntry = this.bitmaps.get(l.id);
      if (curEntry && curEntry.key === key) continue;

      const hitEntry = cachedBucket?.get(l.id);
      if (hitEntry && hitEntry.key === key && hitEntry.bitmap) {
        this.bitmaps.set(l.id, hitEntry);
        instantHitCount++;
        continue;
      }

      if (this.inflight.has(key)) continue;
      this.inflight.add(key);
      const job = { layerId: l.id, url, key, qKey, seq: seqNow, pidSnapshot: store.projectId };
      const st = l.is_original ? { hidden: store.hiddenNodes.has(l.id) && store.viewMode !== 'onion' && store.viewMode !== 'wipe' && !store.sideCompare } : computeEffectiveLayerStyle(l.id);
      if (l.id === store.selectedId) visibleJobs.unshift(job);
      else if (!st.hidden) visibleJobs.push(job);
      else hiddenJobs.push(job);
    }

    if (instantHitCount > 0) {
      this._bitmapVersion++;
      this._compKey = '';
      this._belowKey = '';
      this._aboveKey = '';
      this.dirty = true;
    }

    // 绝对优先加载可见层，隐藏层垫后，保证首屏和切精度速度翻倍！
    this._bmpQueue.push(...visibleJobs, ...hiddenJobs);
    this._pumpBitmapQueue();

    // 清理已从树中删除的旧图层缓存
    for (const [lid, entry] of this.bitmaps.entries()) {
      if (!activeIds.has(lid)) {
        try { entry.bitmap?.close?.(); } catch (e) {}
        this.bitmaps.delete(lid);
        this._bitmapVersion++;
      }
    }
    this.dirty = true;
  }

  fitToViewport(padding = 48) {
    const proj = store.project;
    if (!proj) return;
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const availW = store.sideCompare ? Math.max(120, this.viewW * 0.5) : this.viewW;
    const padX = store.sideCompare ? Math.min(padding, 24) : padding;
    const scale = Math.min((availW - padX * 2) / cw, (this.viewH - padding * 2) / ch);
    store.zoom = Math.max(0.05, Math.min(4, scale));
    store.panX = 0;
    store.panY = 0;
    this.dirty = true;
    this.cb.onViewTransform?.();
  }

  setZoom(targetZoom, anchorScreenX = null, anchorScreenY = null) {
    const clamped = Math.max(0.05, Math.min(12, targetZoom));
    if (anchorScreenX !== null && anchorScreenY !== null && this.settings.data.wheelZoomToCursor) {
      const paneIdx = store.sideCompare ? (anchorScreenX < this.viewW * 0.5 ? 0 : 1) : -1;
      const before = this.screenToArtwork(anchorScreenX, anchorScreenY);
      store.zoom = clamped;
      const after = this.artworkToScreen(before.x, before.y, paneIdx);
      store.panX += anchorScreenX - after.x;
      store.panY += anchorScreenY - after.y;
    } else {
      store.zoom = clamped;
    }
    this.dirty = true;
    this.cb.onViewTransform?.();
  }

  /**
   * 屏幕坐标 (相对于 canvas 左上角) <-> 原画像素坐标 (0..cw, 0..ch)
   * 支持单栏与左右并排双栏比对模式（左右完全同缩放、同平移、同光标映射）
   */
  _paneMetrics(sx = null, forcedPane = -1) {
    if (!store.sideCompare) {
      return { cx: this.viewW / 2, cy: this.viewH / 2, pane: -1 };
    }
    const halfW = Math.floor(this.viewW / 2);
    const pane = forcedPane >= 0 ? forcedPane : (sx !== null && sx < halfW ? 0 : 1);
    const cx = pane === 0 ? halfW / 2 : halfW + (this.viewW - halfW) / 2;
    return { cx, cy: this.viewH / 2, pane };
  }

  screenToArtwork(sx, sy) {
    const proj = store.project;
    const cw = proj?.canvas_width || 1920;
    const ch = proj?.canvas_height || 1080;
    const { cx, cy } = this._paneMetrics(sx);
    let x = sx - (cx + store.panX);
    let y = sy - (cy + store.panY);
    const rad = (-store.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rx = x * cos - y * sin;
    const ry = x * sin + y * cos;
    const fx = store.flipX ? -rx : rx;
    return {
      x: fx / store.zoom + cw / 2,
      y: ry / store.zoom + ch / 2,
    };
  }

  artworkToScreen(ax, ay, forcedPane = -1) {
    const proj = store.project;
    const cw = proj?.canvas_width || 1920;
    const ch = proj?.canvas_height || 1080;
    const { cx, cy } = this._paneMetrics(null, forcedPane >= 0 ? forcedPane : (store.sideCompare ? 1 : -1));
    let x = (ax - cw / 2) * store.zoom;
    let y = (ay - ch / 2) * store.zoom;
    if (store.flipX) x = -x;
    const rad = (store.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return {
      x: x * cos - y * sin + cx + store.panX,
      y: x * sin + y * cos + cy + store.panY,
    };
  }

  _getMoveTargetLayerIds() {
    if (!store.project || !store.selectedId) return [];
    const node = findNode(store.project.tree, store.selectedId);
    if (!node || node.is_original) return [];
    const flat = flattenTree(store.project.tree);
    const byId = Object.fromEntries(flat.map((l) => [l.id, l]));
    return getDescendantLayerIds(node).filter((id) => byId[id] && !byId[id].is_original && byId[id].exists);
  }

  _markInteracting() {
    this._interactingUntil = performance.now() + 140;
    clearTimeout(this._settleTimer);
    this._settleTimer = setTimeout(() => {
      this.dirty = true;
    }, 155);
  }

  _bindPointer() {
    this.canvas.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      this._markInteracting();
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      if (store.charAnim?.playing) {
        store.charAnim.mouseTargetX = Math.max(-1, Math.min(1, ((sx / Math.max(1, rect.width)) - 0.5) * 2));
        store.charAnim.mouseTargetY = Math.max(-1, Math.min(1, ((sy / Math.max(1, rect.height)) - 0.5) * 2));
      }
      // 指数丝滑缩放：同时顺滑兼容鼠标滚轮与笔记本触控板双指捏合
      const inv = this.settings.data.invertWheelZoom ? -1 : 1;
      const rawDelta = Math.max(-180, Math.min(180, ev.deltaY));
      const factor = Math.exp((-rawDelta * inv) * 0.00145);
      this.setZoom(store.zoom * factor, sx, sy);
    }, { passive: false });

    this.canvas.addEventListener('pointerdown', (ev) => {
      if (!store.project) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      if (store.charAnim?.playing) {
        store.charAnim.mouseTargetX = Math.max(-1, Math.min(1, ((sx / Math.max(1, rect.width)) - 0.5) * 2));
        store.charAnim.mouseTargetY = Math.max(-1, Math.min(1, ((sy / Math.max(1, rect.height)) - 0.5) * 2));
      }
      const art = this.screenToArtwork(sx, sy);

      // PS / SAI 同款画笔快捷缩放手势：Alt + 右键左右拖动实时缩放画笔直径！
      if (ev.button === 2 && ev.altKey && ['eraser', 'restore', 'paint', 'clone', 'blur'].includes(store.tool)) {
        ev.preventDefault();
        this._suppressNextContextMenu = true;
        store.isInteracting = true;
        this.drag = {
          kind: 'brush_resize',
          startX: sx,
          startY: sy,
          startSize: Number(store.brushSize || 32),
          anchorScrX: sx,
          anchorScrY: sy,
        };
        this.canvas.setPointerCapture(ev.pointerId);
        this.dirty = true;
        return;
      }

      // 中键或空格平移始终优先为抓手
      const isMiddle = ev.button === 1;
      if (isMiddle || store.spacePanning) {
        this._beginPan(ev, sx, sy);
        return;
      }
      if (ev.button !== 0) return;

      // 剥洋葱逐层手动绑骨模式（最高优先级：拖白点微调 / Shift一笔刷骨 / 左键点连拉骨）
      if (store.onionRig?.active && !store.onionRig.showParentLinks) {
        const cw = store.project.canvas_width || 1920;
        const ch = store.project.canvas_height || 1080;
        const curId = store.onionRig.currentLayerId;
        const hitRad = 14 / Math.max(0.15, store.zoom);
        const curChains = store.charAnim?.userRig?.layers?.[curId]?.chains || [];
        let hitJ = null;
        for (let ci = curChains.length - 1; ci >= 0 && !hitJ; ci--) {
          const pts = curChains[ci].points || [];
          for (let pi = pts.length - 1; pi >= 0; pi--) {
            if (Math.hypot(art.x - pts[pi].x * cw, art.y - pts[pi].y * ch) <= hitRad) {
              hitJ = { chainIdx: ci, ptIdx: pi };
              break;
            }
          }
        }
        if (hitJ) {
          store.isInteracting = true;
          this.drag = { kind: 'onion_joint', layerId: curId, chainIdx: hitJ.chainIdx, ptIdx: hitJ.ptIdx };
          store.onionRig.hoveredJoint = hitJ;
          this.canvas.setPointerCapture(ev.pointerId);
          this.canvas.style.cursor = 'grabbing';
          this.dirty = true;
          return;
        }
        const nx = Math.max(0.005, Math.min(0.995, art.x / cw));
        const ny = Math.max(0.005, Math.min(0.995, art.y / ch));
        if (ev.shiftKey) {
          // Shift + 拖拽：一笔划出平滑骨骼曲线，松手自动拟合为 3~4 节 Spine 菱形链骨！
          store.isInteracting = true;
          store.onionRig.draftPoints = [];
          store.onionRig.brushStroke = [{ x: nx, y: ny }];
          this.drag = { kind: 'onion_brush', layerId: curId };
          this.canvas.setPointerCapture(ev.pointerId);
          this.canvas.style.cursor = 'crosshair';
          this.dirty = true;
          return;
        }
        // 普通左键：Spine 风格点连拉骨（右键/双击/回车结束当前链，可连拉多条链！）
        if (store.onionRig.autoPlaying) this.cb.onOnionRigPauseAuto?.();
        store.onionRig.draftPoints.push({ x: nx, y: ny });
        this.cb.onOnionRigDraftChanged?.();
        this.dirty = true;
        return;
      }

      // 动画工作区「红蓝骨架支点」鼠标直接拖拽微调发根/关节支点（最高优先级）
      if (store.workspaceMode === 'fx' && store.charAnim?.showRig) {
        const hitPiv = hitTestCharRigPivot(art.x, art.y, store.zoom);
        if (hitPiv) {
          store.isInteracting = true;
          this.drag = { kind: 'char_pivot', layerId: hitPiv.layerId, name: hitPiv.name };
          this._hoveredPivotId = hitPiv.layerId;
          this.canvas.setPointerCapture(ev.pointerId);
          this.canvas.style.cursor = 'grabbing';
          this.cb.onCharPivotSelect?.(hitPiv.layerId);
          this.dirty = true;
          return;
        }
      }

      // 卷帘模式下点击中缝附近自动拖卷帘
      if (store.viewMode === 'wipe') {
        const cw = store.project.canvas_width;
        const wipeArtX = cw * store.wipeRatio;
        const wipeScr = this.artworkToScreen(wipeArtX, store.project.canvas_height / 2);
        if (Math.abs(sx - wipeScr.x) <= 16) {
          store.isInteracting = true;
          this.drag = { kind: 'wipe' };
          this.canvas.setPointerCapture(ev.pointerId);
          return;
        }
      }

      if (store.tool === 'pen') {
        const node = findNode(store.project.tree, store.selectedId);
        if (!node || node.kind === 'folder' || !node.exists) {
          this.cb.onSelectInvalidTarget?.();
          return;
        }
        const hit = this._hitTestPen(art.x, art.y, { ctrlKey: ev.ctrlKey || ev.metaKey });
        if (hit) {
          if (hit.kind === 'close_start' || (!ev.ctrlKey && !ev.metaKey && hit.kind === 'anchor' && hit.isOpen && hit.index === 0 && this.penPoints.length >= 3)) {
            const penBefore = this.captureSelectionSnapshot();
            if (this.penCloseCurrentPath(ev.altKey ? 'sub' : 'add')) {
              // 支持 PS 同款「点住起点并拖动拉出最后一段平滑曲线」；直接松手则保持干净闭合
              const closedPath = this.penClosedPaths[this.penClosedPaths.length - 1];
              const p0 = closedPath?.points?.[0];
              if (p0) {
                store.isInteracting = true;
                this.drag = { kind: 'pen_close_drag', point: p0, penBefore, moved: false };
                this.canvas.setPointerCapture(ev.pointerId);
              }
            }
            return;
          }
          // PS 经典钢笔手势：Alt + 点击锚点直接折断出射切线手柄（专切头发尖角！）
          if (hit.kind === 'anchor' && ev.altKey) {
            const before = this.captureSelectionSnapshot();
            hit.point.hxOut = hit.point.x;
            hit.point.hyOut = hit.point.y;
            this.dirty = true;
            this.cb.onSelectionCommitted?.('钢笔折断手柄', before, this.captureSelectionSnapshot());
            return;
          }
          store.isInteracting = true;
          const penBefore = this.captureSelectionSnapshot();
          if (hit.kind === 'anchor') {
            this.drag = {
              kind: 'pen_move_pt',
              point: hit.point,
              startArtX: art.x,
              startArtY: art.y,
              orig: { ...hit.point },
              penBefore,
            };
          } else {
            this.drag = {
              kind: 'pen_move_handle',
              point: hit.point,
              which: hit.which,
              penBefore,
            };
          }
          this.canvas.setPointerCapture(ev.pointerId);
          return;
        }
        // PS 进阶钢笔：点击已有路径线段中途，De Casteljau 无变形精准插点并可直接拖动微调！
        if (!ev.ctrlKey && !ev.metaKey) {
          const segHit = this._hitTestPenSegment(art.x, art.y);
          if (segHit) {
            const penBefore = this.captureSelectionSnapshot();
            const inserted = this._insertPenPointOnSegment(segHit);
            this.penHoverSeg = null;
            store.isInteracting = true;
            this.drag = {
              kind: 'pen_move_pt',
              point: inserted,
              startArtX: art.x,
              startArtY: art.y,
              orig: { ...inserted },
              penBefore,
            };
            this.canvas.setPointerCapture(ev.pointerId);
            this.dirty = true;
            this.cb.onSelectionChange?.();
            return;
          }
        }
        const penBefore = this.captureSelectionSnapshot();
        const pt = { x: art.x, y: art.y, hxIn: art.x, hyIn: art.y, hxOut: art.x, hyOut: art.y };
        this.penPoints.push(pt);
        store.isInteracting = true;
        this.drag = { kind: 'pen_place', point: pt, penBefore };
        this.canvas.setPointerCapture(ev.pointerId);
        this.dirty = true;
        this.cb.onSelectionChange?.();
        return;
      }

      if (store.tool === 'marquee') {
        const before = this.captureSelectionSnapshot();
        const op = ev.altKey ? 'sub' : (ev.shiftKey ? 'add' : 'new');
        store.isInteracting = true;
        this.marqueeRect = { x0: art.x, y0: art.y, x1: art.x, y1: art.y, op };
        this.drag = { kind: 'marquee', startX: art.x, startY: art.y, op, before };
        this.canvas.setPointerCapture(ev.pointerId);
        this.dirty = true;
        return;
      }

      if (store.tool === 'lasso') {
        const before = this.captureSelectionSnapshot();
        const op = ev.altKey ? 'sub' : (ev.shiftKey ? 'add' : 'new');
        store.isInteracting = true;
        this.lassoPoints = [{ x: art.x, y: art.y }];
        this.drag = { kind: 'lasso', op, before };
        this.canvas.setPointerCapture(ev.pointerId);
        this.dirty = true;
        return;
      }

      if (store.tool === 'wand') {
        const opMode = ev.altKey ? 'sub' : (ev.shiftKey ? 'add' : 'replace');
        this._runMagicWand(art.x, art.y, opMode);
        return;
      }

      if (store.tool === 'eyedropper' || (store.tool === 'paint' && ev.altKey)) {
        this.sampleColorAt(art.x, art.y);
        return;
      }

      if (['eraser', 'restore', 'paint', 'clone', 'blur'].includes(store.tool)) {
        // 仿制图章：Alt + 点击设定纹理采样源点
        if (store.tool === 'clone' && ev.altKey) {
          store.cloneAnchor = { x: art.x, y: art.y };
          this.dirty = true;
          this.cb.onCloneAnchorSet?.(art.x, art.y);
          return;
        }
        const node = findNode(store.project.tree, store.selectedId);
        if (!node || node.kind === 'folder' || node.is_original || !node.exists) {
          this.cb.onBrushInvalidTarget?.();
          return;
        }
        if (this.brushLayerId && this.brushLayerId !== node.id && this.brushStrokes.length > 0) {
          this.cb.onBrushUnsavedLayerSwitch?.(this.brushLayerId, node.id);
          return;
        }
        if (store.tool === 'clone' && !store.cloneAnchor) {
          this.cb.onCloneAnchorMissing?.();
          return;
        }
        if (!this._ensureBrushBufferForLayer(node.id)) return;
        const mode = store.tool === 'eraser'
          ? 'erase'
          : (store.tool === 'restore' ? (store.restoreSubMode || 'restore_full') : store.tool);
        const srcOffset = store.tool === 'clone'
          ? [store.cloneAnchor.x - art.x, store.cloneAnchor.y - art.y]
          : null;
        const stroke = {
          mode,
          size: store.brushSize,
          hardness: store.brushHardness,
          strength: store.brushStrength,
          color: store.brushColor,
          srcOffset,
          cloneSource: store.cloneSource,
          alphaLock: !!store.alphaLock?.[node.id],
          points: [[art.x, art.y]],
        };
        store.isInteracting = true;
        this.drag = { kind: 'brush', layerId: node.id, stroke, lastX: art.x, lastY: art.y, smoothX: art.x, smoothY: art.y };
        this.canvas.setPointerCapture(ev.pointerId);
        this._stampDabOntoBuffer(mode, art.x, art.y, stroke.size, stroke.hardness, stroke.strength, stroke);
        this._brushVersion++;
        this.dirty = true;
        return;
      }

      if (store.tool === 'annotate') {
        const annoBefore = this.captureAnnoSnapshot();
        store.isInteracting = true;
        this.drag = { kind: 'annotate', lastX: art.x, lastY: art.y, annoBefore };
        this.canvas.setPointerCapture(ev.pointerId);
        this._drawAnnoSegment(art.x, art.y, art.x + 0.1, art.y + 0.1);
        return;
      }

      if (store.tool === 'move') {
        const targetIds = this._getMoveTargetLayerIds();
        if (targetIds.length > 0) {
          store.isInteracting = true;
          const initialOffsets = {};
          for (const id of targetIds) {
            const cur = store.offsets[id] || { dx: 0, dy: 0 };
            initialOffsets[id] = { dx: cur.dx, dy: cur.dy };
          }
          this.drag = { kind: 'move', startArtX: art.x, startArtY: art.y, targetIds, initialOffsets };
          this.canvas.setPointerCapture(ev.pointerId);
          return;
        }
      }

      // 动画工作区「Live2D 点击眨眼 / 拖拽甩发互动」（按住空格或中键仍正常平移画布！）
      if (store.workspaceMode === 'fx' && store.charAnim?.playing && !store.spacePanning && store.tool === 'hand') {
        store.isInteracting = true;
        this.drag = { kind: 'live2d_interact', startX: sx, startY: sy, lastX: sx, lastY: sy, moved: 0 };
        this.canvas.setPointerCapture(ev.pointerId);
        this.canvas.style.cursor = 'grabbing';
        return;
      }

      this._beginPan(ev, sx, sy);
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      if (!store.project) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      if (store.charAnim?.playing) {
        store.charAnim.mouseTargetX = Math.max(-1, Math.min(1, ((sx / Math.max(1, rect.width)) - 0.5) * 2));
        store.charAnim.mouseTargetY = Math.max(-1, Math.min(1, ((sy / Math.max(1, rect.height)) - 0.5) * 2));
      }
      const art = this.screenToArtwork(sx, sy);
      this.lastCursorArt = art;
      this.lastCursorScreen = { x: sx, y: sy };
      // 节流坐标文字 DOM 更新到 rAF，避免高回报率鼠标每毫秒强制改写 DOM
      this._pendingCursor = { x: Math.round(art.x), y: Math.round(art.y) };
      if (!this._cursorRaf) {
        this._cursorRaf = requestAnimationFrame(() => {
          this._cursorRaf = 0;
          if (this._pendingCursor) {
            this.cb.onCursorMove?.(this._pendingCursor.x, this._pendingCursor.y);
            this._pendingCursor = null;
          }
        });
      }

      if (!this.drag) {
        if (store.onionRig?.active && !store.onionRig.showParentLinks) {
          const cw = store.project.canvas_width || 1920;
          const ch = store.project.canvas_height || 1080;
          const curId = store.onionRig.currentLayerId;
          const hitRad = 14 / Math.max(0.15, store.zoom);
          const curChains = store.charAnim?.userRig?.layers?.[curId]?.chains || [];
          let hitJ = null;
          for (let ci = curChains.length - 1; ci >= 0 && !hitJ; ci--) {
            const pts = curChains[ci].points || [];
            for (let pi = pts.length - 1; pi >= 0; pi--) {
              if (Math.hypot(art.x - pts[pi].x * cw, art.y - pts[pi].y * ch) <= hitRad) {
                hitJ = { chainIdx: ci, ptIdx: pi };
                break;
              }
            }
          }
          store.onionRig.hoveredJoint = hitJ;
          this.canvas.style.cursor = hitJ ? 'grab' : 'crosshair';
          this.dirty = true;
          return;
        }
        if (store.workspaceMode === 'fx' && store.charAnim?.showRig) {
          const hitPiv = hitTestCharRigPivot(art.x, art.y, store.zoom);
          const nextHov = hitPiv ? hitPiv.layerId : null;
          if (nextHov !== this._hoveredPivotId) {
            this._hoveredPivotId = nextHov;
            this.dirty = true;
          }
          if (hitPiv) {
            this.canvas.style.cursor = 'grab';
            return;
          }
        } else if (this._hoveredPivotId) {
          this._hoveredPivotId = null;
          this.dirty = true;
        }
        this._updateCursor(sx, sy);
        if (store.tool === 'pen') {
          const hit = this._hitTestPen(art.x, art.y, { ctrlKey: ev.ctrlKey || ev.metaKey });
          this.penHoverSeg = (!hit && !ev.ctrlKey && !ev.metaKey) ? this._hitTestPenSegment(art.x, art.y) : null;
        } else {
          this.penHoverSeg = null;
        }
        if (['eraser', 'restore', 'paint', 'clone', 'blur', 'pen'].includes(store.tool) || store.sideCompare) {
          this.dirty = true;
        }
        return;
      }

      if (this.drag.kind === 'onion_joint') {
        const cw = store.project.canvas_width || 1920;
        const ch = store.project.canvas_height || 1080;
        const chArr = store.charAnim?.userRig?.layers?.[this.drag.layerId]?.chains;
        const pt = chArr?.[this.drag.chainIdx]?.points?.[this.drag.ptIdx];
        if (pt) {
          pt.x = Math.max(0.005, Math.min(0.995, art.x / cw));
          pt.y = Math.max(0.005, Math.min(0.995, art.y / ch));
          this.dirty = true;
        }
      } else if (this.drag.kind === 'onion_brush') {
        const cw = store.project.canvas_width || 1920;
        const ch = store.project.canvas_height || 1080;
        const nx = Math.max(0.005, Math.min(0.995, art.x / cw));
        const ny = Math.max(0.005, Math.min(0.995, art.y / ch));
        const arr = store.onionRig.brushStroke;
        const last = arr[arr.length - 1];
        if (!last || Math.hypot(nx - last.x, ny - last.y) >= 0.006) {
          arr.push({ x: nx, y: ny });
          this.dirty = true;
        }
      } else if (this.drag.kind === 'char_pivot') {
        const cw = store.project.canvas_width || 1920;
        const ch = store.project.canvas_height || 1080;
        if (!store.charAnim.customPivots) store.charAnim.customPivots = {};
        store.charAnim.customPivots[this.drag.layerId] = {
          x: Math.max(0.01, Math.min(0.99, art.x / cw)),
          y: Math.max(0.01, Math.min(0.99, art.y / ch)),
        };
        this.dirty = true;
      } else if (this.drag.kind === 'live2d_interact') {
        const ddx = sx - this.drag.lastX;
        const ddy = sy - this.drag.lastY;
        this.drag.moved += Math.hypot(ddx, ddy);
        this.drag.lastX = sx;
        this.drag.lastY = sy;
        // 鼠标拖拽甩发物理冲量 + 顺滑带动视线转头！
        charSpringBank.injectDragImpulse(ddx, ddy);
        store.charAnim.mouseTargetX = Math.max(-1, Math.min(1, ((sx / Math.max(1, rect.width)) - 0.5) * 2.2));
        store.charAnim.mouseTargetY = Math.max(-1, Math.min(1, ((sy / Math.max(1, rect.height)) - 0.5) * 2.2));
        this.dirty = true;
      } else if (this.drag.kind === 'pan') {
        this._markInteracting();
        store.panX = this.drag.startPanX + (sx - this.drag.startX);
        store.panY = this.drag.startPanY + (sy - this.drag.startY);
        this.dirty = true;
      } else if (this.drag.kind === 'wipe') {
        const cw = store.project.canvas_width;
        store.wipeRatio = Math.max(0.01, Math.min(0.99, art.x / cw));
        this.dirty = true;
      } else if (this.drag.kind === 'move') {
        const ddx = Math.round(art.x - this.drag.startArtX);
        const ddy = Math.round(art.y - this.drag.startArtY);
        for (const id of this.drag.targetIds) {
          const base = this.drag.initialOffsets[id];
          store.offsets[id] = { dx: base.dx + ddx, dy: base.dy + ddy };
        }
        this.dirty = true;
        this.cb.onOffsetChange?.();
      } else if (this.drag.kind === 'annotate') {
        const stab = Math.max(0, Math.min(7, Number(store.brushStabilizer) || 0));
        const alpha = stab > 0 ? (1 / (1 + stab * 1.15)) : 1;
        const tx = this.drag.lastX + (art.x - this.drag.lastX) * alpha;
        const ty = this.drag.lastY + (art.y - this.drag.lastY) * alpha;
        this._drawAnnoSegment(this.drag.lastX, this.drag.lastY, tx, ty);
        this.drag.lastX = tx;
        this.drag.lastY = ty;
      } else if (this.drag.kind === 'brush_resize') {
        const dx = sx - this.drag.startX;
        const nextSize = Math.max(4, Math.min(300, Math.round(this.drag.startSize + dx * 0.65)));
        if (nextSize !== store.brushSize) {
          store.brushSize = nextSize;
          this.cb.onBrushSizeChanged?.(nextSize);
        }
        this.dirty = true;
      } else if (this.drag.kind === 'marquee') {
        this.marqueeRect = { x0: this.drag.startX, y0: this.drag.startY, x1: art.x, y1: art.y, op: this.drag.op };
        this.dirty = true;
      } else if (this.drag.kind === 'lasso') {
        const pts = this.lassoPoints;
        if (pts && pts.length) {
          const last = pts[pts.length - 1];
          const minStep = 3 / Math.max(0.05, store.zoom);
          if (Math.hypot(art.x - last.x, art.y - last.y) >= minStep) {
            pts.push({ x: art.x, y: art.y });
            this.dirty = true;
          }
        }
      } else if (this.drag.kind === 'pen_place' || this.drag.kind === 'pen_close_drag') {
        const pt = this.drag.point;
        const deadzone = 4 / Math.max(0.05, store.zoom);
        const dist = Math.hypot(art.x - pt.x, art.y - pt.y);
        if (dist >= deadzone) {
          this.drag.moved = true;
          pt.hxOut = art.x;
          pt.hyOut = art.y;
          if (!ev.altKey) {
            pt.hxIn = pt.x * 2 - art.x;
            pt.hyIn = pt.y * 2 - art.y;
          }
        } else if (this.drag.kind === 'pen_place') {
          pt.hxOut = pt.x; pt.hyOut = pt.y;
          pt.hxIn = pt.x; pt.hyIn = pt.y;
        }
        this.dirty = true;
      } else if (this.drag.kind === 'pen_move_pt') {
        const dx = art.x - this.drag.startArtX;
        const dy = art.y - this.drag.startArtY;
        const pt = this.drag.point;
        const o = this.drag.orig;
        pt.x = o.x + dx; pt.y = o.y + dy;
        pt.hxIn = o.hxIn + dx; pt.hyIn = o.hyIn + dy;
        pt.hxOut = o.hxOut + dx; pt.hyOut = o.hyOut + dy;
        this.dirty = true;
      } else if (this.drag.kind === 'pen_move_handle') {
        const pt = this.drag.point;
        if (this.drag.which === 'out') {
          pt.hxOut = art.x; pt.hyOut = art.y;
          if (!ev.altKey) {
            pt.hxIn = pt.x * 2 - art.x;
            pt.hyIn = pt.y * 2 - art.y;
          }
        } else {
          pt.hxIn = art.x; pt.hyIn = art.y;
          if (!ev.altKey) {
            pt.hxOut = pt.x * 2 - art.x;
            pt.hyOut = pt.y * 2 - art.y;
          }
        }
        this.dirty = true;
      } else if (this.drag.kind === 'brush') {
        const st = this.drag.stroke;
        // SAI 风格手抖修正（S-0 ~ S-7 指数平滑，低抖动且零卡顿）
        const stab = Math.max(0, Math.min(7, Number(store.brushStabilizer) || 0));
        let tx = art.x;
        let ty = art.y;
        if (stab > 0) {
          const alpha = 1 / (1 + stab * 1.45);
          this.drag.smoothX += (art.x - this.drag.smoothX) * alpha;
          this.drag.smoothY += (art.y - this.drag.smoothY) * alpha;
          tx = this.drag.smoothX;
          ty = this.drag.smoothY;
        }
        if (Math.hypot(tx - this.drag.lastX, ty - this.drag.lastY) >= 1.2) {
          st.points.push([tx, ty]);
          this._stampBrushSegment(st.mode, this.drag.lastX, this.drag.lastY, tx, ty, st.size, st.hardness, st.strength, st);
          this.drag.lastX = tx;
          this.drag.lastY = ty;
        }
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.lastCursorScreen = null;
      if (store.tool === 'eraser' || store.tool === 'restore') this.dirty = true;
    });

    this.canvas.addEventListener('contextmenu', (ev) => {
      if (store.onionRig?.active && !store.onionRig.showParentLinks) {
        ev.preventDefault();
        this.cb.onOnionRigCommitDraft?.();
      }
    });

    this.canvas.addEventListener('dblclick', (ev) => {
      if (store.onionRig?.active && !store.onionRig.showParentLinks) {
        ev.preventDefault();
        // 双击时去掉最后一次重复点并闭合提交当前链
        if (store.onionRig.draftPoints.length > 2) {
          const a = store.onionRig.draftPoints[store.onionRig.draftPoints.length - 1];
          const b = store.onionRig.draftPoints[store.onionRig.draftPoints.length - 2];
          if (Math.hypot(a.x - b.x, a.y - b.y) < 0.015) store.onionRig.draftPoints.pop();
        }
        this.cb.onOnionRigCommitDraft?.();
      }
    });

    const endDrag = (ev) => {
      if (!this.drag) return;
      const finished = this.drag;
      this.drag = null;
      store.isInteracting = false;
      try { this.canvas.releasePointerCapture(ev.pointerId); } catch (e) {}

      if (finished.kind === 'onion_joint') {
        this.cb.onOnionRigChanged?.('已微调骨节位置');
      } else if (finished.kind === 'onion_brush') {
        const rawStroke = store.onionRig.brushStroke || [];
        store.onionRig.brushStroke = [];
        const fitted = fitBrushStrokeToChainNorm(rawStroke, 3);
        if (fitted && fitted.length >= 2) {
          this.cb.onOnionRigAddChain?.(finished.layerId, fitted);
        }
        this.dirty = true;
      } else if (finished.kind === 'char_pivot') {
        this.cb.onCharPivotChanged?.(finished.layerId, finished.name);
      } else if (finished.kind === 'live2d_interact') {
        if (finished.moved < 8) {
          const nowSec = (performance.now() - (store.charAnim.t0 || 0)) * 0.001;
          charSpringBank.triggerTapReaction(nowSec);
          this.dirty = true;
        }
      } else if (finished.kind === 'move') {
        // 将整次拖拽压入撤销栈（一次拖拽 = 一步撤销）
        const before = structuredClone(finished.initialOffsets);
        const after = {};
        let moved = false;
        for (const id of finished.targetIds) {
          after[id] = { ...(store.offsets[id] || { dx: 0, dy: 0 }) };
          if (after[id].dx !== before[id].dx || after[id].dy !== before[id].dy) moved = true;
        }
        if (moved) {
          this.cb.onMoveCommitted?.(finished.targetIds, before, after);
        }
      } else if (finished.kind === 'brush') {
        this.brushStrokes.push(finished.stroke);
        this.cb.onBrushStrokeCommitted?.(finished.layerId, finished.stroke);
        this.cb.onBrushStateChange?.();
      } else if (finished.kind === 'brush_resize') {
        this.cb.onBrushSizeChanged?.(store.brushSize);
      } else if (finished.kind === 'lasso') {
        const raw = this.lassoPoints || [];
        this.lassoPoints = null;
        if (raw.length < 4) {
          if (finished.op === 'new') this.clearSelection({ recordUndo: true });
        } else {
          const polyPts = raw.map((p) => ({ x: p.x, y: p.y, hxIn: p.x, hyIn: p.y, hxOut: p.x, hyOut: p.y }));
          const item = { points: polyPts, mode: finished.op === 'sub' ? 'sub' : 'add', isSelection: true };
          if (finished.op === 'new') {
            this.penClosedPaths = [item];
            this.hasWandMask = false;
            this.selCanvas.width = 1;
            this.selCanvas.height = 1;
            this.selTintCanvas.width = 1;
            this.selTintCanvas.height = 1;
          } else {
            this.penClosedPaths.push(item);
          }
          this._selRevision++;
          this.cb.onSelectionChange?.();
          this.cb.onSelectionCommitted?.(finished.op === 'sub' ? '套索减选' : finished.op === 'add' ? '套索加选' : '套索选区', finished.before, this.captureSelectionSnapshot());
        }
      } else if (finished.kind === 'marquee') {
        const mr = this.marqueeRect;
        this.marqueeRect = null;
        if (mr) {
          const x0 = Math.min(mr.x0, mr.x1);
          const y0 = Math.min(mr.y0, mr.y1);
          const x1 = Math.max(mr.x0, mr.x1);
          const y1 = Math.max(mr.y0, mr.y1);
          if ((x1 - x0) < 3 && (y1 - y0) < 3) {
            // PS 经典习惯：矩形选框单击画布空白处直接取消选区！
            if (finished.op === 'new') this.clearSelection({ recordUndo: true });
          } else {
            const rectPts = [
              { x: x0, y: y0, hxIn: x0, hyIn: y0, hxOut: x0, hyOut: y0 },
              { x: x1, y: y0, hxIn: x1, hyIn: y0, hxOut: x1, hyOut: y0 },
              { x: x1, y: y1, hxIn: x1, hyIn: y1, hxOut: x1, hyOut: y1 },
              { x: x0, y: y1, hxIn: x0, hyIn: y1, hxOut: x0, hyOut: y1 },
            ];
            const item = { points: rectPts, mode: finished.op === 'sub' ? 'sub' : 'add', isSelection: true };
            if (finished.op === 'new') {
              this.penClosedPaths = [item];
              this.hasWandMask = false;
              this.selCanvas.width = 1;
              this.selCanvas.height = 1;
              this.selTintCanvas.width = 1;
              this.selTintCanvas.height = 1;
            } else {
              this.penClosedPaths.push(item);
            }
            this.cb.onSelectionChange?.();
            this.cb.onSelectionCommitted?.(finished.op === 'sub' ? '矩形减选' : finished.op === 'add' ? '矩形加选' : '矩形选区', finished.before, this.captureSelectionSnapshot());
          }
        }
      } else if (finished.kind === 'pen_place' || finished.kind === 'pen_move_pt' || finished.kind === 'pen_move_handle' || finished.kind === 'pen_close_drag') {
        if (finished.penBefore && (finished.kind !== 'pen_close_drag' || finished.moved)) {
          const lbl = finished.kind === 'pen_place' ? '钢笔落点' : finished.kind === 'pen_close_drag' ? '钢笔闭合曲线' : finished.kind === 'pen_move_pt' ? '移动钢笔锚点' : '调整钢笔手柄';
          this.cb.onSelectionCommitted?.(lbl, finished.penBefore, this.captureSelectionSnapshot());
        }
      } else if (finished.kind === 'annotate') {
        if (finished.annoBefore) {
          this.cb.onAnnoCommitted?.('红笔标注', finished.annoBefore, this.captureAnnoSnapshot());
        }
      }
      this.dirty = true;
    };

    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
  }

  _beginPan(ev, sx, sy) {
    store.isInteracting = true;
    this.drag = { kind: 'pan', startX: sx, startY: sy, startPanX: store.panX, startPanY: store.panY };
    this.canvas.setPointerCapture(ev.pointerId);
    this.canvas.style.cursor = 'grabbing';
  }

  _updateCursor(sx) {
    if (store.spacePanning) {
      this.canvas.style.cursor = 'grab';
      return;
    }
    if (store.viewMode === 'wipe' && store.project) {
      const wipeScr = this.artworkToScreen(store.project.canvas_width * store.wipeRatio, store.project.canvas_height / 2);
      if (Math.abs(sx - wipeScr.x) <= 14) {
        this.canvas.style.cursor = 'ew-resize';
        return;
      }
    }
    if (store.tool === 'move') this.canvas.style.cursor = 'move';
    else if (['eraser', 'restore', 'paint', 'clone', 'blur'].includes(store.tool)) this.canvas.style.cursor = 'none';
    else if (['pen', 'wand', 'marquee', 'lasso', 'annotate', 'eyedropper'].includes(store.tool)) this.canvas.style.cursor = 'crosshair';
    else this.canvas.style.cursor = 'grab';
  }

  _drawAnnoSegment(x1, y1, x2, y2) {
    const ctx = this.annoCtx;
    ctx.save();
    ctx.strokeStyle = store.annoColor;
    ctx.lineWidth = Math.max(2, store.annoSize);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x1 / 2, y1 / 2);
    ctx.lineTo(x2 / 2, y2 / 2);
    ctx.stroke();
    ctx.restore();
    store.annoHasStrokes = true;
    this.dirty = true;
  }

  _ensureCheckerPattern(ctx, dark = false) {
    const sz = Number(this.settings.data.checkerSize) || 16;
    const key = `${sz}_${dark ? 'd' : 'l'}`;
    if (this._checkerCacheKey === key && this.checkerPattern) return this.checkerPattern;
    const p = document.createElement('canvas');
    p.width = sz * 2;
    p.height = sz * 2;
    const pc = p.getContext('2d');
    pc.fillStyle = dark ? '#3e434d' : '#e5e5e5';
    pc.fillRect(0, 0, sz * 2, sz * 2);
    pc.fillStyle = dark ? '#2d3139' : '#cccccc';
    pc.fillRect(0, 0, sz, sz);
    pc.fillRect(sz, sz, sz, sz);
    this.checkerPattern = ctx.createPattern(p, 'repeat');
    this._checkerCacheKey = key;
    return this.checkerPattern;
  }

  _resolveSolidBgColor(vm) {
    if (vm === 'black') return '#000000';
    if (vm === 'white') return '#ffffff';
    if (vm === 'gray') return '#808080';
    if (vm === 'green') return '#00ff00';
    if (vm === 'custom') return /^#[0-9a-f]{6}$/i.test(store.customBgColor || '') ? store.customBgColor : '#00ff66';
    return null;
  }

  _startLoop() {
    let lastAntsTs = 0;
    const tick = (now) => {
      // 3D 视图或前置节点画布全屏覆盖时暂停底层 2D 画布重绘，把全部核显算力留给当前前台视图！
      if (!store.view3d && store.workspaceMode !== 'prep') {
        const needAnts = this.penClosedPaths.length > 0 && (now - lastAntsTs >= 75);
        const charPlaying = !!store.charAnim?.playing;
        const hasAlphaFxVideo = Object.values(store.fxAlphaClips || {}).some((c) => c?.enabled && c.videoEl && c.videoEl.readyState >= 2);
        if (charPlaying) {
          store.charAnim.mouseCurX += (store.charAnim.mouseTargetX - store.charAnim.mouseCurX) * 0.1;
          store.charAnim.mouseCurY += (store.charAnim.mouseTargetY - store.charAnim.mouseCurY) * 0.1;
        }
        if (this.dirty || store.fxAnim?.playing || charPlaying || hasAlphaFxVideo || needAnts) {
          if (needAnts) lastAntsTs = now;
          this.dirty = false;
          this._renderFrame();
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  _drawArtboardInPane(ctx, proj, paneX, paneW, renderOriginalOnly = false) {
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const flat = flattenTree(proj.tree || []);
    const origLayer = flat.find((l) => l.is_original);
    const origBmp = origLayer ? this.bitmaps.get(origLayer.id)?.bitmap : null;

    ctx.save();
    // 裁剪到当前视口分栏内（防止放大时左右分栏互相越界）
    ctx.beginPath();
    ctx.rect(paneX, 0, paneW, this.viewH);
    ctx.clip();

    // 应用画布视口变换（平移 + 旋转 + 镜像 + 缩放）
    ctx.translate(paneX + paneW / 2 + store.panX, this.viewH / 2 + store.panY);
    if (store.rotation !== 0) ctx.rotate((store.rotation * Math.PI) / 180);
    ctx.scale(store.flipX ? -store.zoom : store.zoom, store.zoom);
    ctx.translate(-cw / 2, -ch / 2);

    ctx.imageSmoothingEnabled = !this.settings.data.pixelated;
    const isInteractingFast = this.drag?.kind === 'pan' || performance.now() < this._interactingUntil;
    ctx.imageSmoothingQuality = isInteractingFast ? 'low' : 'high';

    // 极轻量画板投影外框（彻底移除 4K/5K 巨幅矩形上的 ctx.shadowBlur，根治集显/笔记本掉帧！）
    const px = 1 / Math.max(0.05, store.zoom);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
    ctx.fillRect(4 * px, 6 * px, cw, ch);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.34)';
    ctx.lineWidth = px;
    ctx.strokeRect(-0.5 * px, -0.5 * px, cw + px, ch + px);

    // 裁剪到画布边界内并绘制底色
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, cw, ch);
    ctx.clip();

    const vm = store.viewMode;
    const solidBg = this._resolveSolidBgColor(vm);
    const hasSolidBg = !!solidBg;
    if (hasSolidBg) {
      ctx.fillStyle = solidBg;
      ctx.fillRect(0, 0, cw, ch);
    } else {
      const pat = this._ensureCheckerPattern(ctx, vm === 'checker_dark');
      if (pat) {
        ctx.save();
        const inv = 1 / Math.max(0.15, store.zoom);
        ctx.scale(inv, inv);
        ctx.fillStyle = pat;
        ctx.fillRect(0, 0, cw / inv, ch / inv);
        ctx.restore();
      }
    }

    if ((renderOriginalOnly || store.spacePeeking) && origBmp) {
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(origBmp, 0, 0, cw, ch);
    } else if (!renderOriginalOnly) {
      const ordered = [...flat].reverse(); // 自底向上绘制
      const selectedNode = findNode(proj.tree, store.selectedId);
      const selectedLeafSet = new Set(getDescendantLayerIds(selectedNode));

      // 构建当前可见图层列表与缓存指纹：图层内容/属性未变时，平移/缩放全程只做 1 次离屏 blit！
      const drawList = [];
      const activeQ = String(this._activeQuality || '2k');
      let sig = `${store.projectId}|${cw}x${ch}|${activeQ}|${vm}|${vm === 'custom' ? (store.customBgColor || '') : ''}|${store.displayMode}|${store.sideCompare ? 1 : 0}|${this._bitmapVersion}|${this._brushVersion}`;
      const cp = store.colorPreview;
      if (cp?.active) {
        sig += `|cp:${cp.layerId}:${cp.hue}:${cp.saturation}:${cp.brightness}:${cp.contrast}:${cp.warmth}`;
      }

      let onionOverlayItem = null;
      for (const l of ordered) {
        if (!l.exists) continue;
        const entry = this.bitmaps.get(l.id);
        if (!entry?.bitmap) continue;

        if (l.is_original) {
          // 人物动态播放时自动隐藏底层静态 L00 洋葱皮以免头发飘动时透出重影
          if (store.charAnim?.playing) continue;
          const explicitShowOrig = (store.selectedId === l.id) && !store.hiddenNodes.has(l.id);
          if (store.sideCompare || (vm !== 'onion' && !explicitShowOrig)) continue;
          const st = computeEffectiveLayerStyle(l.id);
          if (st.hidden) continue;
          const op = Math.max(0, Math.min(1, store.origOpacity));
          if (op <= 0.005) continue;
          const gco = BLEND_TO_GCO[st.blendMode] || 'source-over';
          const origItem = { l, srcImg: entry.bitmap, off: { dx: 0, dy: 0 }, op, gco, isOrig: true };
          // 半透明洋葱皮对照（< 100% 且未显式选中 L00）延后叠在最顶层方便透视核对；其余按真实树层级绘制，绝不盖住上方抠出的图层
          if (vm === 'onion' && !explicitShowOrig && op < 0.995) {
            onionOverlayItem = origItem;
          } else {
            drawList.push(origItem);
            sig += `|O:${op.toFixed(3)}:${gco}`;
          }
          continue;
        }

        if (store.displayMode === 'single' && !selectedLeafSet.has(l.id)) continue;
        const st = computeEffectiveLayerStyle(l.id);
        if (st.hidden || st.opacity <= 0.002) continue;

        const off = store.offsets[l.id] || { dx: 0, dy: 0 };
        const gco = BLEND_TO_GCO[st.blendMode] || 'source-over';
        const isBrush = (this.brushLayerId === l.id && (this.brushStrokes.length > 0 || this.drag?.kind === 'brush'));
        const srcImg = isBrush ? this.brushCanvas : entry.bitmap;
        drawList.push({ l, srcImg, off, op: st.opacity, gco, isOrig: false });
        sig += `|${l.id}:${st.opacity.toFixed(3)}:${gco}:${off.dx},${off.dy}:${isBrush ? 1 : 0}`;
      }
      if (onionOverlayItem) {
        drawList.push(onionOverlayItem);
        sig += `|Otop:${onionOverlayItem.op.toFixed(3)}:${onionOverlayItem.gco}`;
      }

      const charRigOverlayOn = store.workspaceMode === 'fx' && !!(store.charAnim?.showRig || store.charAnim?.showDepthMap || store.charAnim?.showWireframe);
      const hasAlphaFxVideo = Object.values(store.fxAlphaClips || {}).some((c) => c?.enabled && c.videoEl && c.videoEl.readyState >= 2);
      const useDirectDraw = !!store.onionRig?.active || !!store.fxAnim?.playing || !!store.charAnim?.playing || charRigOverlayOn || hasAlphaFxVideo || drawList.length <= 1;
      // Photoshop 经典「三明治分层缓存 (Below + Active + Above)」：
      // 50~150 层工程中画笔涂抹 / 单层移动 / 实时调色时，每帧固定仅 3 次 drawImage，恒定 60fps！
      let activeLayerId = null;
      if (this.brushLayerId && (this.brushStrokes.length > 0 || this.drag?.kind === 'brush')) {
        activeLayerId = this.brushLayerId;
      } else if (this.drag?.kind === 'move' && this.drag.targetIds?.length === 1) {
        activeLayerId = this.drag.targetIds[0];
      } else if (cp?.active && cp.layerId && (cp.hue || cp.saturation || cp.brightness || cp.contrast || cp.warmth)) {
        activeLayerId = cp.layerId;
      }
      const activeIdx = (!useDirectDraw && activeLayerId && drawList.length >= 4)
        ? drawList.findIndex((it) => !it.isOrig && it.l.id === activeLayerId)
        : -1;

      if (activeIdx >= 0) {
        let maxCompSide = Math.max(cw, ch);
        if (activeQ !== 'full') {
          const parsedQ = parseInt(activeQ, 10);
          const cap = Number.isFinite(parsedQ) && parsedQ >= 512 ? Math.min(8192, parsedQ) : 2200;
          maxCompSide = Math.min(maxCompSide, cap);
        }
        const compScale = Math.min(1.0, maxCompSide / Math.max(cw, ch));
        const tw = Math.max(64, Math.round(cw * compScale));
        const th = Math.max(64, Math.round(ch * compScale));

        const buildBandSig = (arr, includeBg) => {
          let s = `${store.projectId}|v${this._bitmapVersion}|${tw}x${th}|bg:${includeBg ? vm : 'none'}`;
          for (const it of arr) {
            s += `|${it.l.id}:${it.op.toFixed(3)}:${it.gco}:${it.off.dx},${it.off.dy}`;
          }
          return s;
        };
        const renderBand = (canvas, bctx, arr, includeBg) => {
          if (canvas.width !== tw || canvas.height !== th) {
            canvas.width = tw;
            canvas.height = th;
          }
          bctx.setTransform(1, 0, 0, 1, 0, 0);
          bctx.globalAlpha = 1;
          bctx.globalCompositeOperation = 'source-over';
          bctx.filter = 'none';
          bctx.clearRect(0, 0, tw, th);
          if (includeBg && hasSolidBg) {
            bctx.fillStyle = solidBg;
            bctx.fillRect(0, 0, tw, th);
          }
          bctx.imageSmoothingEnabled = true;
          bctx.imageSmoothingQuality = 'high';
          for (const it of arr) {
            bctx.globalAlpha = it.op;
            bctx.globalCompositeOperation = it.gco;
            bctx.drawImage(it.srcImg, it.off.dx * compScale, it.off.dy * compScale, tw, th);
          }
          bctx.globalAlpha = 1;
          bctx.globalCompositeOperation = 'source-over';
        };

        const belowArr = drawList.slice(0, activeIdx);
        const activeItem = drawList[activeIdx];
        const aboveArr = drawList.slice(activeIdx + 1);

        const bSig = buildBandSig(belowArr, true);
        if (this._belowKey !== bSig || this._belowCanvas.width !== tw || this._belowCanvas.height !== th) {
          renderBand(this._belowCanvas, this._belowCtx, belowArr, true);
          this._belowKey = bSig;
        }
        const aSig = buildBandSig(aboveArr, false);
        if (aboveArr.length > 0 && (this._aboveKey !== aSig || this._aboveCanvas.width !== tw || this._aboveCanvas.height !== th)) {
          renderBand(this._aboveCanvas, this._aboveCtx, aboveArr, false);
          this._aboveKey = aSig;
        }

        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(this._belowCanvas, 0, 0, cw, ch);

        ctx.globalAlpha = activeItem.op;
        ctx.globalCompositeOperation = activeItem.gco;
        const applyColFilter = cp?.active && cp.layerId === activeItem.l.id && (cp.hue || cp.saturation || cp.brightness || cp.contrast || cp.warmth);
        if (applyColFilter) {
          const bri = Math.max(0.1, 1 + (cp.brightness || 0) / 100);
          const con = Math.max(0.1, 1 + (cp.contrast || 0) / 100);
          const sat = Math.max(0, 1 + (cp.saturation || 0) / 100);
          const hue = (cp.hue || 0) + (cp.warmth ? -cp.warmth * 0.14 : 0);
          const sep = cp.warmth > 0 ? Math.min(0.6, cp.warmth / 160) : 0;
          ctx.filter = `hue-rotate(${hue}deg) saturate(${sat}) brightness(${bri}) contrast(${con})${sep > 0 ? ` sepia(${sep})` : ''}`;
        }
        ctx.drawImage(activeItem.srcImg, activeItem.off.dx, activeItem.off.dy, cw, ch);
        if (applyColFilter) ctx.filter = 'none';

        if (aboveArr.length > 0) {
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = 'source-over';
          ctx.drawImage(this._aboveCanvas, 0, 0, cw, ch);
        }
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      } else if (!useDirectDraw) {
        let maxCompSide = Math.max(cw, ch);
        if (activeQ !== 'full') {
          const parsedQ = parseInt(activeQ, 10);
          const cap = Number.isFinite(parsedQ) && parsedQ >= 512 ? Math.min(8192, parsedQ) : 2200;
          maxCompSide = Math.min(maxCompSide, cap);
        }
        const compScale = Math.min(1.0, maxCompSide / Math.max(cw, ch));
        const tw = Math.max(64, Math.round(cw * compScale));
        const th = Math.max(64, Math.round(ch * compScale));
        sig += `|sz:${tw}x${th}`;

        if (this._compKey !== sig || this._compCanvas.width !== tw || this._compCanvas.height !== th) {
          if (this._compCanvas.width !== tw || this._compCanvas.height !== th) {
            this._compCanvas.width = tw;
            this._compCanvas.height = th;
          }
          const cctx = this._compCtx;
          cctx.setTransform(1, 0, 0, 1, 0, 0);
          cctx.globalAlpha = 1;
          cctx.globalCompositeOperation = 'source-over';
          cctx.filter = 'none';
          cctx.clearRect(0, 0, tw, th);
          if (hasSolidBg) {
            cctx.fillStyle = solidBg;
            cctx.fillRect(0, 0, tw, th);
          }
          cctx.imageSmoothingEnabled = true;
          cctx.imageSmoothingQuality = 'high';

          for (const item of drawList) {
            cctx.globalAlpha = item.op;
            cctx.globalCompositeOperation = item.gco;
            const applyColFilter = !item.isOrig && cp?.active && cp.layerId === item.l.id && (cp.hue || cp.saturation || cp.brightness || cp.contrast || cp.warmth);
            if (applyColFilter) {
              const bri = Math.max(0.1, 1 + (cp.brightness || 0) / 100);
              const con = Math.max(0.1, 1 + (cp.contrast || 0) / 100);
              const sat = Math.max(0, 1 + (cp.saturation || 0) / 100);
              const hue = (cp.hue || 0) + (cp.warmth ? -cp.warmth * 0.14 : 0);
              const sep = cp.warmth > 0 ? Math.min(0.6, cp.warmth / 160) : 0;
              cctx.filter = `hue-rotate(${hue}deg) saturate(${sat}) brightness(${bri}) contrast(${con})${sep > 0 ? ` sepia(${sep})` : ''}`;
            }
            cctx.drawImage(item.srcImg, item.off.dx * compScale, item.off.dy * compScale, tw, th);
            if (applyColFilter) cctx.filter = 'none';
          }
          cctx.globalAlpha = 1;
          cctx.globalCompositeOperation = 'source-over';
          this._compKey = sig;

          // 同步生成 Mipmap 金字塔：<=1600px 极速缩放层（滚轮缩放 5K 像素量降 12 倍！）+ <=360px 导航器专用图
          const fastMax = 1600;
          if (Math.max(tw, th) > fastMax) {
            const fsc = fastMax / Math.max(tw, th);
            const fw = Math.max(64, Math.round(tw * fsc));
            const fh = Math.max(64, Math.round(th * fsc));
            if (this._compFastCanvas.width !== fw || this._compFastCanvas.height !== fh) {
              this._compFastCanvas.width = fw;
              this._compFastCanvas.height = fh;
            }
            this._compFastCtx.clearRect(0, 0, fw, fh);
            this._compFastCtx.imageSmoothingEnabled = true;
            this._compFastCtx.imageSmoothingQuality = 'medium';
            this._compFastCtx.drawImage(this._compCanvas, 0, 0, fw, fh);
          } else {
            this._compFastCanvas.width = 0;
          }
          const navMax = 360;
          const nsc = Math.min(1, navMax / Math.max(tw, th));
          const nw = Math.max(32, Math.round(tw * nsc));
          const nh = Math.max(32, Math.round(th * nsc));
          if (this._navThumbCanvas.width !== nw || this._navThumbCanvas.height !== nh) {
            this._navThumbCanvas.width = nw;
            this._navThumbCanvas.height = nh;
          }
          this._navThumbCtx.clearRect(0, 0, nw, nh);
          this._navThumbCtx.drawImage(this._compCanvas, 0, 0, nw, nh);
        }

        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        // Mipmap + 视口 Frustum 裁切绘制：滚轮缩放/缩小时用极速层，高倍放大仅贴屏幕可见局部矩形，5K 稳锁 60fps！
        const dispW = cw * store.zoom * this.dpr;
        const useFastMip = (this._compFastCanvas.width > 0) && (isInteractingFast || dispW <= this._compFastCanvas.width * 1.12);
        const blitSrc = useFastMip ? this._compFastCanvas : this._compCanvas;
        if (store.rotation === 0 && !store.flipX) {
          const halfPane = paneW / 2;
          const cxScr = paneX + halfPane + store.panX;
          const cyScr = this.viewH / 2 + store.panY;
          const ax0 = Math.max(0, Math.floor((paneX - cxScr) / store.zoom + cw / 2) - 2);
          const ay0 = Math.max(0, Math.floor((0 - cyScr) / store.zoom + ch / 2) - 2);
          const ax1 = Math.min(cw, Math.ceil((paneX + paneW - cxScr) / store.zoom + cw / 2) + 2);
          const ay1 = Math.min(ch, Math.ceil((this.viewH - cyScr) / store.zoom + ch / 2) + 2);
          if (ax1 > ax0 && ay1 > ay0) {
            const rx = blitSrc.width / cw;
            const ry = blitSrc.height / ch;
            ctx.drawImage(
              blitSrc,
              ax0 * rx, ay0 * ry, (ax1 - ax0) * rx, (ay1 - ay0) * ry,
              ax0, ay0, ax1 - ax0, ay1 - ay0
            );
          }
        } else {
          ctx.drawImage(blitSrc, 0, 0, cw, ch);
        }
      } else {
        const onionActive = !!store.onionRig?.active;
        const charPlaying = !onionActive && !!store.charAnim?.playing;
        const charActive = !onionActive && (charPlaying || charRigOverlayOn);
        const charTimeSec = charPlaying
          ? (performance.now() - (store.charAnim.t0 || 0)) * 0.001
          : Number(store.charAnim?.pausedTimeSec || 0);

        if (onionActive) {
          // 剥洋葱逐层绑骨专属视图：压暗原画底稿 + 当前层 100% 清晰独显（或父子级总览态全层显示）
          if (store.onionRig.showParentLinks) {
            for (const item of drawList) {
              if (item.isOrig) continue;
              ctx.globalAlpha = item.op * 0.85;
              ctx.globalCompositeOperation = item.gco;
              ctx.drawImage(item.srcImg, item.off.dx, item.off.dy, cw, ch);
            }
          } else {
            const origNode = flattenTree(proj.tree || []).find((n) => n.is_original);
            const origBmp = origNode ? this.bitmaps.get(origNode.id)?.bitmap : null;
            if (store.onionRig.showGhost && origBmp) {
              ctx.save();
              ctx.globalAlpha = 0.20;
              ctx.globalCompositeOperation = 'source-over';
              ctx.drawImage(origBmp, 0, 0, cw, ch);
              ctx.restore();
            }
            const curId = store.onionRig.currentLayerId;
            const curBmp = curId ? this.bitmaps.get(curId)?.bitmap : null;
            if (curBmp) {
              const curOff = store.offsets[curId] || { dx: 0, dy: 0 };
              ctx.save();
              ctx.globalAlpha = 1.0;
              ctx.globalCompositeOperation = 'source-over';
              ctx.drawImage(curBmp, curOff.dx, curOff.dy, cw, ch);
              ctx.restore();
            }
          }
          drawOnionRigOverlay(ctx, cw, ch, store.onionRig, store.charAnim?.userRig?.layers, {
            zoom: store.zoom,
            cursorArt: this.lastCursorArt,
          });
        } else if (charActive) {
          // Zero-SDK WebGL2 4×4 连续贝塞尔网格 Live2D + 特效层序列帧 100% 同步同播（按精确 Z 序穿插！）
          // 缓存 folderPath 映射，避免 66 层每帧重复递归 findAncestors！
          if (this._folderPathTreeRef !== proj.tree) {
            this._folderPathTreeRef = proj.tree;
            const fpMap = new Map();
            const walkFp = (ns, acc) => {
              for (const n of ns || []) {
                if (n.kind === 'folder') walkFp(n.children, acc ? `${acc} ${n.name || ''}` : (n.name || ''));
                else fpMap.set(n.id, acc);
              }
            };
            walkFp(proj.tree, '');
            this._folderPathMap = fpMap;
          }
          const fpMap = this._folderPathMap || new Map();
          const enriched = drawList.map((item) => {
            if (item.isOrig) return item;
            const st = computeEffectiveLayerStyle(item.l.id);
            return {
              ...item,
              folderPath: fpMap.get(item.l.id) || '',
              blendMode: st.blendMode || item.l.blend_mode || 'normal',
            };
          });
          // 计算当前屏幕可见的局部画布视口，让 WebGL2 直接按屏幕 1:1 物理像素光栅化！
          let l2dViewRect = null;
          let l2dTargetW = 0;
          let l2dTargetH = 0;
          if (store.rotation === 0 && !store.flipX) {
            const halfPane = paneW / 2;
            const cxScr = paneX + halfPane + store.panX;
            const cyScr = this.viewH / 2 + store.panY;
            const ax0 = Math.max(0, (paneX - cxScr) / store.zoom + cw / 2);
            const ay0 = Math.max(0, (0 - cyScr) / store.zoom + ch / 2);
            const ax1 = Math.min(cw, (paneX + paneW - cxScr) / store.zoom + cw / 2);
            const ay1 = Math.min(ch, (this.viewH - cyScr) / store.zoom + ch / 2);
            if (ax1 - ax0 > 4 && ay1 - ay0 > 4) {
              l2dViewRect = { x: ax0, y: ay0, w: ax1 - ax0, h: ay1 - ay0 };
              l2dTargetW = Math.round((ax1 - ax0) * store.zoom * this.dpr);
              l2dTargetH = Math.round((ay1 - ay0) * store.zoom * this.dpr);
            }
          }
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, cw, ch);
          ctx.clip();
          const liveParams = renderLive2DCharacterFrame(ctx, {
            drawList: enriched,
            projTree: proj.tree || [],
            cw,
            ch,
            timeSec: charTimeSec,
            animState: store.charAnim,
            spineRig: store.spineRig,
            playing: charPlaying,
            showRig: !!store.charAnim.showRig,
            showDepthMap: !!store.charAnim.showDepthMap,
            showWireframe: !!store.charAnim.showWireframe,
            maxWebGLSide: 1920,
            viewRect: l2dViewRect,
            targetPxW: l2dTargetW,
            targetPxH: l2dTargetH,
            fxConfigs: store.fxAnim?.playing ? store.fxAnim.configs : null,
            onDrawFxLayer: (it, fxCfg) => {
              ctx.save();
              ctx.globalAlpha = it.opacity;
              ctx.globalCompositeOperation = BLEND_TO_GCO[it.blendMode] || 'source-over';
              this._drawFxAnimatedLayer(ctx, it.layer.id, it.srcImg, it.off, cw, ch, it.opacity, fxCfg);
              ctx.restore();
            },
          });
          if (charPlaying && store.charAnim.particles && store.charAnim.particles !== 'none') {
            drawAmbientParticles(ctx, cw, ch, charTimeSec, store.charAnim.particles, store.charAnim.particleIntensity ?? 1.0);
          }
          ctx.restore();
          if (store.charAnim.showRig || store.charAnim.showDepthMap) {
            drawCharRigOverlay(ctx, cw, ch, {
              showRig: !!store.charAnim.showRig,
              showDepthMap: !!store.charAnim.showDepthMap,
              selectedId: store.selectedId,
              hoveredPivotId: this._hoveredPivotId || null,
              zoom: store.zoom,
            });
          }
          if (charPlaying && liveParams) {
            this.cb.onCharAnimTick?.(liveParams.perfSample, charTimeSec, liveParams);
          }
        } else {
          for (const item of drawList) {
            ctx.globalAlpha = item.op;
            ctx.globalCompositeOperation = item.gco;
            const applyColFilter = !item.isOrig && cp?.active && cp.layerId === item.l.id && (cp.hue || cp.saturation || cp.brightness || cp.contrast || cp.warmth);
            if (applyColFilter) {
              const bri = Math.max(0.1, 1 + (cp.brightness || 0) / 100);
              const con = Math.max(0.1, 1 + (cp.contrast || 0) / 100);
              const sat = Math.max(0, 1 + (cp.saturation || 0) / 100);
              const hue = (cp.hue || 0) + (cp.warmth ? -cp.warmth * 0.14 : 0);
              const sep = cp.warmth > 0 ? Math.min(0.6, cp.warmth / 160) : 0;
              ctx.filter = `hue-rotate(${hue}deg) saturate(${sat}) brightness(${bri}) contrast(${con})${sep > 0 ? ` sepia(${sep})` : ''}`;
            }
            const fxCfg = (!item.isOrig && store.fxAnim?.playing) ? store.fxAnim.configs?.[item.l.id] : null;
            if (fxCfg?.enabled) {
              this._drawFxAnimatedLayer(ctx, item.l.id, item.srcImg, item.off, cw, ch, item.op, fxCfg);
            } else {
              ctx.drawImage(item.srcImg, item.off.dx, item.off.dy, cw, ch);
            }
            if (applyColFilter) ctx.filter = 'none';
          }
        }

        // 叠加 AI 透明特效视频实时预览（黑底反预乘 / 绿幕抠像生成的 Alpha WebM 直接叠在角色画布上验收！）
        const alphaClips = Object.values(store.fxAlphaClips || {});
        if (alphaClips.length) {
          for (const clip of alphaClips) {
            if (!clip?.enabled || !clip.videoEl || clip.videoEl.readyState < 2) continue;
            ctx.save();
            ctx.globalAlpha = clip.opacity ?? 1;
            ctx.globalCompositeOperation = clip.blend === 'screen' ? 'screen' : 'source-over';
            ctx.drawImage(clip.videoEl, 0, 0, cw, ch);
            ctx.restore();
          }
        }
      }

      // 卷帘对比模式（单栏模式生效）
      if (!store.sideCompare && vm === 'wipe' && origBmp) {
        const splitX = cw * store.wipeRatio;
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, splitX, ch);
        ctx.clip();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(origBmp, 0, 0, cw, ch);
        ctx.restore();

        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        const lw = Math.max(1.5, 2 / store.zoom);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(splitX, 0);
        ctx.lineTo(splitX, ch);
        ctx.stroke();

        const r = 14 / store.zoom;
        ctx.fillStyle = '#2d8a68';
        ctx.beginPath();
        ctx.arc(splitX, ch / 2, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2 / store.zoom;
        ctx.stroke();
        ctx.restore();
      }

      // 叠绘相邻层重复纹理透视镜热力图（仅叠在分层合成侧，不干扰左侧原画对照）
      if (store.overlapHeatmap && this.hasOverlapMap) {
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(this.overlapCanvas, 0, 0, cw, ch);
        ctx.restore();
      }

      // 叠绘用户红笔标注画布
      if (store.annoHasStrokes) {
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(this.annoCanvas, 0, 0, cw, ch);
      }

      // 叠绘钢笔贝塞尔路径与魔棒实时选区
      this._drawSelectionOverlay(ctx, cw, ch);

      // 叠绘自动像素级找茬质检红框（点击报告项自动居中放大定位！）
      if (store.qcIssues && store.qcIssues.length > 0) {
        const invZ = 1 / Math.max(0.08, store.zoom);
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        for (const it of store.qcIssues) {
          const [bx, by, bw, bh] = it.bbox || [0, 0, 0, 0];
          if (bw <= 0 || bh <= 0) continue;
          const isAct = store.activeQcIssueId === it.id;
          const isCrit = it.severity === 'critical';
          ctx.strokeStyle = 'rgba(255,255,255,0.92)';
          ctx.lineWidth = (isAct ? 5.2 : 3.2) * invZ;
          ctx.strokeRect(bx, by, bw, bh);
          ctx.strokeStyle = isCrit ? '#ef4444' : '#f59e0b';
          ctx.lineWidth = (isAct ? 3.2 : 1.9) * invZ;
          ctx.strokeRect(bx, by, bw, bh);
          if (isAct) {
            ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
            ctx.fillRect(bx, by, bw, bh);
          }
        }
        ctx.restore();
      }

      // 自由移动模式 HUD 变换框
      if (store.tool === 'move' && this.settings.data.showTransformHud) {
        const targets = this._getMoveTargetLayerIds();
        if (targets.length > 0) {
          const off = store.offsets[targets[0]] || { dx: 0, dy: 0 };
          ctx.save();
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = 'source-over';
          ctx.strokeStyle = '#2d8a68';
          ctx.lineWidth = 2 / store.zoom;
          ctx.setLineDash([8 / store.zoom, 6 / store.zoom]);
          ctx.strokeRect(off.dx + 1 / store.zoom, off.dy + 1 / store.zoom, cw - 2 / store.zoom, ch - 2 / store.zoom);
          ctx.setLineDash([]);
          const cx = cw / 2 + off.dx;
          const cy = ch / 2 + off.dy;
          const arm = 14 / store.zoom;
          ctx.beginPath();
          ctx.moveTo(cx - arm, cy); ctx.lineTo(cx + arm, cy);
          ctx.moveTo(cx, cy - arm); ctx.lineTo(cx, cy + arm);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    ctx.restore(); // 结束画布边界 clip
    ctx.restore(); // 结束分栏 clip 与视口变换
  }

  focusArtworkBox(x, y, w, h) {
    const proj = store.project;
    if (!proj) return;
    const cw = proj.canvas_width || 1920;
    const ch = proj.canvas_height || 1080;
    const paneW = store.sideCompare ? Math.max(120, Math.floor(this.viewW / 2)) : Math.max(120, this.viewW);
    const padW = Math.max((Number(w) || 80) * 2.8, 220);
    const padH = Math.max((Number(h) || 80) * 2.8, 220);
    const rawZ = Math.min(paneW / padW, Math.max(120, this.viewH) / padH);
    const z = Number.isFinite(rawZ) ? Math.max(0.6, Math.min(4.0, rawZ)) : 1.5;
    store.zoom = z;
    store.rotation = 0;
    store.flipX = false;
    const cx = (Number(x) || 0) + (Number(w) || 0) * 0.5;
    const cy = (Number(y) || 0) + (Number(h) || 0) * 0.5;
    const nextPanX = (cw * 0.5 - cx) * z;
    const nextPanY = (ch * 0.5 - cy) * z;
    store.panX = Number.isFinite(nextPanX) ? nextPanX : 0;
    store.panY = Number.isFinite(nextPanY) ? nextPanY : 0;
    this.dirty = true;
    this.cb.onViewTransform?.();
  }

  _drawSelectionOverlay(ctx, cw, ch) {
    if (!this.hasWandMask && this.penClosedPaths.length === 0 && this.penPoints.length === 0) return;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // 1. 魔棒半透明绿罩 + 轮廓线
    if (this.hasWandMask) {
      ctx.drawImage(this.selTintCanvas, 0, 0, cw, ch);
    }

    const invZ = 1 / Math.max(0.08, store.zoom);
    const tracePath = (pts, close) => {
      if (pts.length === 0) return;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        ctx.bezierCurveTo(a.hxOut, a.hyOut, b.hxIn, b.hyIn, b.x, b.y);
      }
      if (close && pts.length >= 3) {
        const last = pts[pts.length - 1];
        const first = pts[0];
        ctx.bezierCurveTo(last.hxOut, last.hyOut, first.hxIn, first.hyIn, first.x, first.y);
        ctx.closePath();
      }
    };

    // 2. 已闭合路径（区分 PS 蚂蚁线选区 vs PS 蓝色矢量路径，彻底去掉糊住线条的绿罩！）
    let hasAnts = false;
    for (const item of this.penClosedPaths) {
      const pts = item.points;
      if (pts.length < 3) continue;
      tracePath(pts, true);

      if (item.isSelection) {
        hasAnts = true;
        // 纯正 PS 黑白滚动蚂蚁线（零绿罩遮挡发丝与首饰！）
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.lineWidth = 1.6 * invZ;
        ctx.stroke();
        ctx.setLineDash([5 * invZ, 5 * invZ]);
        ctx.lineDashOffset = -((performance.now() * 0.022) % 20) * invZ;
        ctx.strokeStyle = item.mode === 'sub' ? '#ef4444' : '#111827';
        ctx.lineWidth = 1.4 * invZ;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      } else {
        // PS 矢量闭合路径：清爽 1.2px PS 蓝细线 + 微白描边，零填充遮挡
        // 钢笔工作路径使用用户自定义颜色 + 自动明暗反差描边，确保任意浅/深底图上都清晰可见
        const penCol = store.penPathColor || '#2563eb';
        const penHalo = this._getPenHaloColor(penCol);
        ctx.strokeStyle = penHalo;
        ctx.lineWidth = 2.2 * invZ;
        ctx.stroke();
        ctx.strokeStyle = penCol;
        ctx.lineWidth = 1.35 * invZ;
        ctx.stroke();

        if (store.tool === 'pen') {
          const sq = 3.2 * invZ;
          for (const p of pts) {
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = penCol;
            ctx.lineWidth = 1.25 * invZ;
            ctx.fillRect(p.x - sq, p.y - sq, sq * 2, sq * 2);
            ctx.strokeRect(p.x - sq, p.y - sq, sq * 2, sq * 2);
          }
        }
      }
    }

    const penCol = store.penPathColor || '#2563eb';
    const penHalo = this._getPenHaloColor(penCol);

    // 钢笔悬停路径线段中途：高亮插点圆圈提示（点击 De Casteljau 零变形加锚点！）
    if (store.tool === 'pen' && this.penHoverSeg && !this.drag) {
      ctx.beginPath();
      ctx.arc(this.penHoverSeg.x, this.penHoverSeg.y, 5.5 * invZ, 0, Math.PI * 2);
      ctx.fillStyle = penCol;
      ctx.fill();
      ctx.strokeStyle = penHalo;
      ctx.lineWidth = 1.6 * invZ;
      ctx.stroke();
    }

    // 实时自由套索路径预览 (L)
    if (this.lassoPoints && this.lassoPoints.length > 1) {
      hasAnts = true;
      ctx.beginPath();
      ctx.moveTo(this.lassoPoints[0].x, this.lassoPoints[0].y);
      for (let i = 1; i < this.lassoPoints.length; i++) {
        ctx.lineTo(this.lassoPoints[i].x, this.lassoPoints[i].y);
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.lineWidth = 2.0 * invZ;
      ctx.stroke();
      ctx.strokeStyle = penCol;
      ctx.lineWidth = 1.25 * invZ;
      ctx.stroke();
    }

    // 实时矩形选框拖拽预览 (M)
    if (this.marqueeRect) {
      hasAnts = true;
      const x0 = Math.min(this.marqueeRect.x0, this.marqueeRect.x1);
      const y0 = Math.min(this.marqueeRect.y0, this.marqueeRect.y1);
      const rw = Math.abs(this.marqueeRect.x1 - this.marqueeRect.x0);
      const rh = Math.abs(this.marqueeRect.y1 - this.marqueeRect.y0);
      ctx.beginPath();
      ctx.rect(x0, y0, rw, rh);
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1.6 * invZ;
      ctx.stroke();
      ctx.setLineDash([5 * invZ, 5 * invZ]);
      ctx.lineDashOffset = -((performance.now() * 0.022) % 20) * invZ;
      ctx.strokeStyle = this.marqueeRect.op === 'sub' ? '#ef4444' : '#111827';
      ctx.lineWidth = 1.4 * invZ;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
    }

    // 蚂蚁线低功耗缓慢滚动定时器（每 150ms 触发一帧，零 CPU 负担）
    if (hasAnts && !this._antsTimer) {
      this._antsTimer = setTimeout(() => {
        this._antsTimer = 0;
        if (this.penClosedPaths.some((p) => p.isSelection) || this.marqueeRect) {
          this.dirty = true;
        }
      }, 150);
    }

    // 3. 正在绘制的钢笔开放路径（自定义路径颜色 + 反差外描边 + 锚点手柄）
    if (this.penPoints.length > 0) {
      tracePath(this.penPoints, false);
      ctx.strokeStyle = penHalo;
      ctx.lineWidth = 2.2 * invZ;
      ctx.stroke();
      ctx.strokeStyle = penCol;
      ctx.lineWidth = 1.35 * invZ;
      ctx.stroke();

      // 实时橡皮筋预览曲线到光标
      if (store.tool === 'pen' && this.lastCursorArt && !this.drag) {
        const last = this.penPoints[this.penPoints.length - 1];
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.bezierCurveTo(last.hxOut, last.hyOut, this.lastCursorArt.x, this.lastCursorArt.y, this.lastCursorArt.x, this.lastCursorArt.y);
        ctx.setLineDash([4 * invZ, 4 * invZ]);
        ctx.strokeStyle = penCol;
        ctx.lineWidth = 1.25 * invZ;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      const sq = 3.5 * invZ;
      const hr = 3.0 * invZ;
      for (let i = 0; i < this.penPoints.length; i++) {
        const p = this.penPoints[i];
        // 绘制贝塞尔切线手柄
        if (p.hxIn !== p.x || p.hyIn !== p.y) {
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.hxIn, p.hyIn);
          ctx.strokeStyle = penCol;
          ctx.lineWidth = 1.05 * invZ;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(p.hxIn, p.hyIn, hr, 0, Math.PI * 2);
          ctx.fillStyle = penCol;
          ctx.fill();
        }
        if (p.hxOut !== p.x || p.hyOut !== p.y) {
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.hxOut, p.hyOut);
          ctx.strokeStyle = penCol;
          ctx.lineWidth = 1.05 * invZ;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(p.hxOut, p.hyOut, hr, 0, Math.PI * 2);
          ctx.fillStyle = penCol;
          ctx.fill();
        }
        // 起点悬停闭合圆环提示（与 _isHoveringPenCloseStart 1:1 严格同步，亮圈必可闭合！）
        if (i === 0 && this.lastCursorArt && this._isHoveringPenCloseStart(this.lastCursorArt.x, this.lastCursorArt.y)) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 10 * invZ, 0, Math.PI * 2);
          ctx.strokeStyle = penCol;
          ctx.lineWidth = 2.0 * invZ;
          ctx.stroke();
        }
        ctx.fillStyle = i === this.penPoints.length - 1 ? penCol : '#ffffff';
        ctx.strokeStyle = penCol;
        ctx.lineWidth = 1.25 * invZ;
        ctx.fillRect(p.x - sq, p.y - sq, sq * 2, sq * 2);
        ctx.strokeRect(p.x - sq, p.y - sq, sq * 2, sq * 2);
      }
    }

    ctx.restore();
  }

  _getPenHaloColor(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return 'rgba(255, 255, 255, 0.78)';
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    // 亮色路径配深色外描边，暗色路径配白色外描边，确保在黑白/浅色背景上都清晰
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return luma > 185 ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.80)';
  }

  _drawPaneTag(ctx, x, y, text, accent = false) {
    ctx.save();
    ctx.font = '600 11.5px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
    const w = ctx.measureText(text).width + 18;
    ctx.fillStyle = accent ? 'rgba(45, 138, 104, 0.88)' : 'rgba(24, 28, 34, 0.78)';
    ctx.beginPath();
    ctx.roundRect(x, y, w, 24, 7);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, x + 9, y + 16);
    ctx.restore();
  }

  _renderFrame() {
    const ctx = this.ctx;
    const dpr = this.dpr;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. 视口中性背景（按主题缓存，绝不在 60fps 循环里每帧调 getComputedStyle）
    const curThemeKey = `${document.body.dataset.theme || ''}|${document.body.dataset.layout || ''}`;
    if (curThemeKey !== this._cachedThemeKey) {
      this._cachedThemeKey = curThemeKey;
      this._cachedWellBg = getComputedStyle(document.body).getPropertyValue('--canvas-well').trim() || '#e4e3de';
    }
    ctx.fillStyle = this._cachedWellBg;
    ctx.fillRect(0, 0, this.viewW, this.viewH);

    const proj = store.project;
    if (!proj) {
      ctx.restore();
      return;
    }

    if (store.sideCompare) {
      const halfW = Math.floor(this.viewW / 2);
      // 左栏：100% 原始真源原画 (L00)
      this._drawArtboardInPane(ctx, proj, 0, halfW, true);
      // 右栏：当前分层实时合成 / 分层展示画面
      this._drawArtboardInPane(ctx, proj, halfW, this.viewW - halfW, false);

      // 中央清晰分栏线与双栏角标
      ctx.save();
      ctx.strokeStyle = 'rgba(45, 138, 104, 0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(halfW, 0);
      ctx.lineTo(halfW, this.viewH);
      ctx.stroke();
      ctx.restore();

      this._drawPaneTag(ctx, 16, this.viewH - 76, '原画对照 · L00', false);
      this._drawPaneTag(ctx, halfW + 16, this.viewH - 76, '分层实时合成（同步缩放）', true);

      // 镜像同位准星：鼠标在一侧审图时，另一侧同步标出精确同一像素点！
      if (this.lastCursorScreen && this.lastCursorArt) {
        const hoverPane = this.lastCursorScreen.x < halfW ? 0 : 1;
        const mirrorPane = hoverPane === 0 ? 1 : 0;
        const mp = this.artworkToScreen(this.lastCursorArt.x, this.lastCursorArt.y, mirrorPane);
        if ((mirrorPane === 0 && mp.x >= 0 && mp.x <= halfW) || (mirrorPane === 1 && mp.x >= halfW && mp.x <= this.viewW)) {
          ctx.save();
          ctx.strokeStyle = 'rgba(0,0,0,0.75)';
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.moveTo(mp.x - 9, mp.y); ctx.lineTo(mp.x + 9, mp.y);
          ctx.moveTo(mp.x, mp.y - 9); ctx.lineTo(mp.x, mp.y + 9);
          ctx.stroke();
          ctx.strokeStyle = '#34d399';
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(mp.x - 9, mp.y); ctx.lineTo(mp.x + 9, mp.y);
          ctx.moveTo(mp.x, mp.y - 9); ctx.lineTo(mp.x, mp.y + 9);
          ctx.stroke();
          ctx.restore();
        }
      }
    } else {
      this._drawArtboardInPane(ctx, proj, 0, this.viewW, false);
    }

    // 画笔 / 仿制图章 / 模糊 / 橡皮擦 / 原画刷回笔的实时屏幕光圈指针（精确反映当前缩放下的画笔真实直径）
    if (['eraser', 'restore', 'paint', 'clone', 'blur'].includes(store.tool) && this.lastCursorScreen && !store.spacePanning) {
      const { x, y } = this.lastCursorScreen;
      const cxDraw = this.drag?.kind === 'brush_resize' ? this.drag.anchorScrX : x;
      const cyDraw = this.drag?.kind === 'brush_resize' ? this.drag.anchorScrY : y;
      const r = Math.max(3, (store.brushSize * 0.5) * store.zoom);
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.beginPath();
      ctx.arc(cxDraw, cyDraw, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.lineWidth = 2.4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cxDraw, cyDraw, r, 0, Math.PI * 2);
      ctx.strokeStyle = this.drag?.kind === 'brush_resize'
        ? '#38bdf8'
        : (store.tool === 'eraser' ? '#f87171' : (store.tool === 'paint' ? store.brushColor : (store.tool === 'clone' ? '#38bdf8' : (store.tool === 'blur' ? '#c084fc' : '#34d399'))));
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(cxDraw, cyDraw, 1.5, 0, Math.PI * 2);
      ctx.fill();

      if (this.drag?.kind === 'brush_resize') {
        const badge = `直径 ${Math.round(store.brushSize)}px`;
        ctx.font = '700 12px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
        const tw = ctx.measureText(badge).width + 14;
        const bx = cxDraw - tw / 2;
        const by = cyDraw + r + 10;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
        ctx.beginPath();
        ctx.roundRect(bx, by, tw, 22, 6);
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(badge, bx + 7, by + 15);
      }

      // 仿制图章采样源点实时十字准星
      if (store.tool === 'clone' && store.cloneAnchor) {
        const srcArtX = this.drag?.kind === 'brush' && this.drag.stroke?.srcOffset && this.lastCursorArt
          ? this.lastCursorArt.x + this.drag.stroke.srcOffset[0]
          : store.cloneAnchor.x;
        const srcArtY = this.drag?.kind === 'brush' && this.drag.stroke?.srcOffset && this.lastCursorArt
          ? this.lastCursorArt.y + this.drag.stroke.srcOffset[1]
          : store.cloneAnchor.y;
        const sp = this.artworkToScreen(srcArtX, srcArtY, store.sideCompare ? 1 : -1);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(sp.x - 8, sp.y); ctx.lineTo(sp.x + 8, sp.y);
        ctx.moveTo(sp.x, sp.y - 8); ctx.lineTo(sp.x, sp.y + 8);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.restore(); // 结束 dpr 变换
    this.cb.onFrameRendered?.();
  }

  /**
   * SAI2 风格实时导航器缩略图渲染（ResizeObserver 缓存尺寸零强制回流 + 15fps 节流，60fps 画布零掉帧！）
   */
  renderNavigator(navCanvas, force = false) {
    if (!navCanvas || !store.project) return this._lastNavGeo || null;
    if (this._navEl !== navCanvas) {
      this._navEl = navCanvas;
      this._navRect = { width: navCanvas.clientWidth || 240, height: navCanvas.clientHeight || 104 };
      this._navRo?.disconnect();
      if (typeof ResizeObserver !== 'undefined') {
        this._navRo = new ResizeObserver((entries) => {
          const r = entries[0]?.contentRect;
          if (r && r.width > 10 && r.height > 10) {
            this._navRect = { width: r.width, height: r.height };
            this.renderNavigator(navCanvas, true);
          }
        });
        this._navRo.observe(navCanvas);
      }
    }
    const now = performance.now();
    if (!force && this._lastNavDrawTs && (now - this._lastNavDrawTs) < 66) {
      return this._lastNavGeo || null;
    }
    this._lastNavDrawTs = now;
    const rect = this._navRect || { width: 240, height: 104 };
    if (rect.width < 20 || rect.height < 20) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (navCanvas.width !== pw || navCanvas.height !== ph) {
      navCanvas.width = pw;
      navCanvas.height = ph;
    }
    const nctx = navCanvas.getContext('2d');
    nctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = rect.width;
    const H = rect.height;
    nctx.clearRect(0, 0, W, H);
    nctx.fillStyle = this._cachedWell || '#14171d';
    nctx.fillRect(0, 0, W, H);

    const cw = store.project.canvas_width || 1;
    const ch = store.project.canvas_height || 1;
    const pad = 6;
    const scale = Math.min((W - pad * 2) / cw, (H - pad * 2) / ch);
    const dw = cw * scale;
    const dh = ch * scale;
    const ox = (W - dw) * 0.5;
    const oy = (H - dh) * 0.5;

    // 暗灰棋盘底
    nctx.fillStyle = '#242934';
    nctx.fillRect(ox, oy, dw, dh);

    // 优先绘制 360px 轻量级导航器专用图（不再每帧把 5K 大图全量下采样！）
    const origEntry = this.bitmaps.get('L00');
    const navSrc = (this._navThumbCanvas && this._navThumbCanvas.width > 0 && this._compKey)
      ? this._navThumbCanvas
      : ((this._compCanvas && this._compCanvas.width > 0 && this._compKey) ? this._compCanvas : null);
    let drew = false;
    if (navSrc) {
      nctx.save();
      if (store.flipX) {
        nctx.translate(ox + dw, oy);
        nctx.scale(-1, 1);
        nctx.drawImage(navSrc, 0, 0, dw, dh);
      } else {
        nctx.drawImage(navSrc, ox, oy, dw, dh);
      }
      nctx.restore();
      drew = true;
    } else if (origEntry?.bitmap) {
      nctx.save();
      if (store.flipX) {
        nctx.translate(ox + dw, oy);
        nctx.scale(-1, 1);
        nctx.drawImage(origEntry.bitmap, 0, 0, dw, dh);
      } else {
        nctx.drawImage(origEntry.bitmap, ox, oy, dw, dh);
      }
      nctx.restore();
      drew = true;
    }

    // 绘制边框
    nctx.strokeStyle = 'rgba(255,255,255,0.22)';
    nctx.lineWidth = 1;
    nctx.strokeRect(ox + 0.5, oy + 0.5, dw - 1, dh - 1);

    // 绘制当前视口对应在原画中的红/绿高亮方框（SAI2 核心导航指示器）
    if (drew && this.viewW > 0 && this.viewH > 0) {
      const paneW = store.sideCompare ? this.viewW * 0.5 : this.viewW;
      const p0 = this.screenToArtwork(0, 0);
      const p1 = this.screenToArtwork(paneW, 0);
      const p2 = this.screenToArtwork(paneW, this.viewH);
      const p3 = this.screenToArtwork(0, this.viewH);
      const minX = Math.max(0, Math.min(p0.x, p1.x, p2.x, p3.x));
      const maxX = Math.min(cw, Math.max(p0.x, p1.x, p2.x, p3.x));
      const minY = Math.max(0, Math.min(p0.y, p1.y, p2.y, p3.y));
      const maxY = Math.min(ch, Math.max(p0.y, p1.y, p2.y, p3.y));
      if (maxX > minX && maxY > minY) {
        let rx = ox + minX * scale;
        const rw = (maxX - minX) * scale;
        const ry = oy + minY * scale;
        const rh = (maxY - minY) * scale;
        if (store.flipX) rx = ox + (cw - maxX) * scale;
        nctx.fillStyle = 'rgba(52, 211, 153, 0.10)';
        nctx.fillRect(rx, ry, rw, rh);
        nctx.strokeStyle = 'rgba(0,0,0,0.75)';
        nctx.lineWidth = 2.4;
        nctx.strokeRect(rx, ry, rw, rh);
        nctx.strokeStyle = '#34d399';
        nctx.lineWidth = 1.4;
        nctx.strokeRect(rx, ry, rw, rh);
      }
    }
    this._lastNavGeo = { ox, oy, dw, dh, cw, ch, scale };
    return this._lastNavGeo;
  }

  /**
   * 拖动 SAI 导航器时把主画布平滑定位到目标原画坐标中心
   */
  panToArtworkCenter(artX, artY) {
    if (!store.project) return;
    const cw = store.project.canvas_width || 1;
    const ch = store.project.canvas_height || 1;
    const rad = (store.rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    let dx = (artX - cw * 0.5) * store.zoom;
    let dy = (artY - ch * 0.5) * store.zoom;
    if (store.flipX) dx = -dx;
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    store.panX = -rx;
    store.panY = -ry;
    this.dirty = true;
  }
}
