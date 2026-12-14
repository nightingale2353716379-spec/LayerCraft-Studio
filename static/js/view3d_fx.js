/**
 * LayerCraft Studio · 统一单画布 3D 景深交互与影视导出引擎（核显轻薄本友好 · 零闪烁架构）
 *
 * 架构铁律（从根源杜绝闪烁与跳变）：
 *  1. 彻底摒弃 DOM CSS preserve-3d 卡片栈（消除近平面透视爆炸、Chromium blur Z-fighting、多循环抢写）；
 *  2. 单一 <canvas> + 单一 rAF 循环 + 单一渲染真源 render3dExplodedFrame()：
 *     旋转/缩放/层间距/底板黑度/CT切片/景深虚化/2.5D视差/立体呼吸/悬停选中 全部在同一帧原子合成；
 *  3. 零额外网络请求与显存复制：直接复用主引擎内存中的 ImageBitmap，66~150 层秒开；
 *  4. 静态自动休眠：无拖拽、无 2.5D 视差、无立体呼吸时 rAF 自动停转，0% CPU/GPU 占用；
 *  5. 所见即所得：交互 3D 视图、2560×1440 爆炸图海报、6s 电影运镜 WebM 共享同一套数学投影。
 */

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

const COLOR_TAG_HEX = {
  red: '#ef4444',
  orange: '#f97316',
  yellow: '#eab308',
  green: '#22c55e',
  blue: '#3b82f6',
  purple: '#a855f7',
  gray: '#94a3b8',
};

const BLEND_TO_GCO = {
  normal: 'source-over',
  screen: 'screen',
  lighter: 'lighter',
  multiply: 'multiply',
  overlay: 'overlay',
};

/**
 * 纯函数单帧渲染器：将全部可见拆分层按确定性 Painter's Algorithm（从底到顶）绘制到目标 2D Canvas。
 * 所有数学投影严格有界（无近平面奇点、无翻转爆炸），支持交互命中表 outHits 回填。
 */
export function render3dExplodedFrame(ctx, W, H, layers, params) {
  const {
    cw = 1920,
    ch = 1080,
    rotYDeg = -34,
    rotXDeg = 14,
    gapPx = 34,
    plateAlpha = 0,
    zoom = 0.84,
    title = '',
    showBadges = 'interactive', // 'interactive' | 'export' | 'none'
    breathPhase = 0,
    motionTime = 0, // >0 开启立体错相呼吸微动
    sliceIdx = 0, // 0=全部，1..N=从顶层数第 sliceIdx 层
    dof = false,
    selectedId = null,
    hoveredId = null,
    fastMode = false,
    outHits = null,
  } = params;

  if (outHits) outHits.length = 0;

  // 1. 深空工作室径向渐变底
  const bgGrad = ctx.createRadialGradient(W * 0.5, H * 0.44, W * 0.04, W * 0.5, H * 0.5, W * 0.72);
  bgGrad.addColorStop(0, '#18202e');
  bgGrad.addColorStop(0.56, '#0f141d');
  bgGrad.addColorStop(1, '#080b10');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // 极淡空间参考网格线
  ctx.save();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.045)';
  ctx.lineWidth = 1;
  const gridStep = Math.max(40, Math.round(W / 24));
  ctx.beginPath();
  for (let x = gridStep; x < W; x += gridStep) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
  }
  for (let y = gridStep; y < H; y += gridStep) {
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
  }
  ctx.stroke();
  ctx.restore();

  const n = layers.length;
  if (!n) {
    ctx.save();
    ctx.fillStyle = 'rgba(203, 213, 225, 0.65)';
    ctx.font = '600 15px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('当前没有可见的拆分图层', W * 0.5, H * 0.5);
    ctx.restore();
    return;
  }

  const clampedRotY = Math.max(-80, Math.min(80, Number(rotYDeg) || 0));
  const clampedRotX = Math.max(-55, Math.min(55, Number(rotXDeg) || 0));
  const radY = (clampedRotY * Math.PI) / 180;
  const radX = (clampedRotX * Math.PI) / 180;
  const cosY = Math.max(0.24, Math.cos(radY));
  const sinY = Math.sin(radY);
  const sinX = Math.sin(radX);

  // 基准卡片尺寸：始终优雅适配当前视口比例
  const baseMaxW = W * 0.60 * zoom;
  const baseMaxH = H * 0.68 * zoom;
  const sc = Math.min(baseMaxW / Math.max(1, cw), baseMaxH / Math.max(1, ch));
  const cardW = cw * sc;
  const cardH = ch * sc;

  // 有界总跨度：无论 6 层还是 150 层，都绝不会跨越近平面导致透视爆炸或出屏闪烁！
  const safeGap = Math.max(0, Number(gapPx) || 0);
  const maxSpread = Math.min(W * 0.46, Math.max(460, W * 0.42)) * Math.max(0.6, Math.min(1.5, zoom));
  const rawSpread = (n - 1) * safeGap;
  const effGap = n > 1 && rawSpread > maxSpread ? maxSpread / (n - 1) : safeGap;

  const cx = W * 0.5;
  const cy = H * 0.505;
  const skewY = -sinY * sinX * 0.36;

  // 计算焦点层索引（优先 CT 切片层，其次当前选中层，否则顶层）
  let focusIdx = n - 1;
  const validSlice = sliceIdx > 0 ? Math.max(1, Math.min(n, Math.round(sliceIdx))) : 0;
  if (validSlice > 0) {
    focusIdx = Math.max(0, Math.min(n - 1, n - validSlice));
  } else if (selectedId) {
    const selFound = layers.findIndex((l) => l.id === selectedId);
    if (selFound >= 0) focusIdx = selFound;
  }

  const smoothQuality = fastMode ? 'low' : 'high';
  let topBadgeInfo = null;

  // 自底向上确定性绘制（layers[0] 最底背景 -> layers[n-1] 最顶前景）
  for (let i = 0; i < n; i++) {
    const item = layers[i];
    const zIndex = i - (n - 1) / 2;
    const zDist = zIndex * effGap;
    const distFromFocus = Math.abs(i - focusIdx);
    const isSliceDim = validSlice > 0 && distFromFocus > 2;
    const isSel = !!selectedId && item.id === selectedId;
    const isHov = !!hoveredId && item.id === hoveredId;

    // 严格有界透视系数（[0.62, 1.38]），数学上杜绝奇点放大与负缩放翻转
    const persp = Math.max(0.62, Math.min(1.38, 1 + zDist / 2600));

    // 统一在单帧内叠加呼吸/立体错相微动（绝不与其他循环打架）
    const depthRatio = n > 1 ? i / (n - 1) : 1;
    let dxExtra = 0;
    let dyExtra = 0;
    if (breathPhase !== 0) {
      dyExtra += Math.sin(breathPhase + i * 0.55) * (3.5 + depthRatio * 5.0);
    }
    if (motionTime > 0) {
      dyExtra += Math.sin(motionTime * 2.1 + i * 0.45) * (2.5 + depthRatio * 6.5);
      dxExtra += Math.cos(motionTime * 1.45 + i * 0.38) * (1.2 + depthRatio * 3.8);
    }
    if (isSel) {
      dyExtra -= 5;
    }

    const tx = cx - zDist * sinY * 0.92 + dxExtra;
    const ty = cy + zDist * sinX * 0.42 + dyExtra;

    const a = cosY * persp;
    const b = skewY * persp;
    const c = 0;
    const d = persp;

    // 记录供交互点击/悬停使用的逆变换命中信息（非切片淡化层才参与拾取）
    if (outHits && !isSliceDim) {
      outHits.push({
        id: item.id,
        name: item.name,
        blendMode: item.blendMode || 'normal',
        zRank: n - i,
        tx,
        ty,
        a,
        b,
        c,
        d,
        halfW: cardW * 0.5,
        halfH: cardH * 0.5,
      });
    }

    const layerAlpha = isSliceDim
      ? 0.055
      : Math.max(0.06, Math.min(1, item.opacity ?? 1));

    ctx.save();
    ctx.translate(tx, ty);
    ctx.transform(a, b, c, d, 0, 0);

    const x0 = -cardW * 0.5;
    const y0 = -cardH * 0.5;

    // 1) 可选玻璃底板黑度（0 = 100% 清透）
    if (plateAlpha > 0.002 && !isSliceDim) {
      ctx.fillStyle = `rgba(12, 18, 30, ${plateAlpha})`;
      ctx.fillRect(x0, y0, cardW, cardH);
    }

    // 2) 绘制高清图层像素（支持按需景深虚化，无 Z-fighting）
    if (item.bitmap) {
      ctx.save();
      ctx.globalAlpha = layerAlpha;
      ctx.globalCompositeOperation = isSliceDim ? 'source-over' : (BLEND_TO_GCO[item.blendMode] || 'source-over');
      if (dof && !isSliceDim && distFromFocus >= 2) {
        const blurPx = distFromFocus >= 5 ? 2.6 : 1.1;
        ctx.filter = `blur(${blurPx}px)`;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = smoothQuality;
      ctx.drawImage(item.bitmap, x0, y0, cardW, cardH);
      ctx.restore();
    }

    // 3) 卡片边界框（联动 PS 图层色标 / 选中翠绿高亮 / 悬停高亮）
    let borderStroke = COLOR_TAG_HEX[item.colorTag] || 'rgba(255, 255, 255, 0.16)';
    let lineW = item.colorTag ? 1.6 : 1.0;
    if (isSliceDim) {
      borderStroke = 'rgba(255, 255, 255, 0.05)';
      lineW = 0.8;
    } else if (isSel) {
      borderStroke = '#34d399';
      lineW = 2.4;
    } else if (isHov) {
      borderStroke = 'rgba(52, 211, 153, 0.85)';
      lineW = 1.9;
    } else if (i === n - 1 && !item.colorTag) {
      borderStroke = 'rgba(52, 211, 153, 0.45)';
      lineW = 1.3;
    }

    ctx.strokeStyle = borderStroke;
    ctx.lineWidth = lineW / Math.max(0.5, persp);
    ctx.strokeRect(x0, y0, cardW, cardH);

    // 4) 导出海报/视频时的稀疏干净角标
    if (showBadges === 'export' && !isSliceDim && (n <= 14 || i === n - 1 || i === 0 || i % Math.ceil(n / 10) === 0)) {
      drawCardBadge(ctx, x0 + 8, y0 + 8, `${n - i}. ${item.name}`, COLOR_TAG_HEX[item.colorTag] || 'rgba(15, 23, 42, 0.84)');
    }

    // 交互模式下把悬停/选中角标留到循环末尾最顶层绘制，避免被前层遮挡或叠成黑坨
    if (showBadges === 'interactive' && (isHov || isSel)) {
      const priority = isHov ? 2 : 1;
      if (!topBadgeInfo || priority >= topBadgeInfo.priority) {
        topBadgeInfo = {
          priority,
          text: `${n - i}. ${item.name}`,
          bg: isSel ? 'rgba(16, 185, 129, 0.94)' : (COLOR_TAG_HEX[item.colorTag] || 'rgba(15, 23, 42, 0.88)'),
          tx,
          ty,
          a,
          b,
          c,
          d,
          x0,
          y0,
        };
      }
    }

    ctx.restore();
  }

  // 交互模式：仅绘制当前选中/悬停层的清晰铭牌（置于最前景，绝不堆字）
  if (topBadgeInfo) {
    ctx.save();
    ctx.translate(topBadgeInfo.tx, topBadgeInfo.ty);
    ctx.transform(topBadgeInfo.a, topBadgeInfo.b, topBadgeInfo.c, topBadgeInfo.d, 0, 0);
    drawCardBadge(ctx, topBadgeInfo.x0 + 8, topBadgeInfo.y0 + 8, topBadgeInfo.text, topBadgeInfo.bg);
    ctx.restore();
  }

  // 右下角低调水印（仅在导出海报/视频传 title 时绘制）
  if (title) {
    ctx.save();
    ctx.font = '600 15px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
    const foot = `LayerCraft Studio · ${title} · ${n} 层 3D 景深分解`;
    const fw = ctx.measureText(foot).width + 24;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(W - fw - 24, H - 46, fw, 30, 8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = 'rgba(226, 232, 240, 0.9)';
    ctx.fillText(foot, W - fw - 12, H - 26);
    ctx.restore();
  }
}

function drawCardBadge(ctx, x, y, rawText, bgFill) {
  const txt = rawText.length > 18 ? `${rawText.slice(0, 18)}…` : rawText;
  ctx.font = '600 12.5px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
  const tw = ctx.measureText(txt).width + 16;
  ctx.fillStyle = bgFill;
  ctx.beginPath();
  ctx.roundRect(x, y, tw, 23, 5);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(txt, x + 8, y + 16);
}

/**
 * 交互式单画布 3D 渲染控制器：
 *  - 独占一个 rAF 循环，所有 UI 滑块/按钮/拖拽/视差/呼吸仅修改状态并 markDirty()；
 *  - 无动画时自动休眠（0% CPU/GPU），切换任何参数 0 闪烁、0 跳变、0 DOM 抖动。
 */
export class View3dEngine {
  constructor({ overlayEl, canvasEl, hoverTagEl, getState, getLayers, onRotate, onZoom, onSelectLayer, onDblClickLayer }) {
    this.overlay = overlayEl;
    this.canvas = canvasEl;
    this.hoverTag = hoverTagEl;
    this.ctx = canvasEl ? canvasEl.getContext('2d', { alpha: false }) : null;
    this.getState = getState;
    this.getLayers = getLayers;
    this.onRotate = onRotate;
    this.onZoom = onZoom;
    this.onSelectLayer = onSelectLayer;
    this.onDblClickLayer = onDblClickLayer;

    this.active = false;
    this.dirty = false;
    this.rafId = 0;
    this.cssW = 1;
    this.cssH = 1;
    this.dpr = 1;

    this.dragging = false;
    this.downX = 0;
    this.downY = 0;
    this.lastX = 0;
    this.lastY = 0;
    this.movedDist = 0;
    this.hoveredId = null;
    this.hits = [];

    this.parallaxTarget = { rx: 0, ry: 0 };
    this.parallaxCur = { rx: 0, ry: 0 };

    this._bindEvents();
  }

  _bindEvents() {
    if (!this.overlay || !this.canvas) return;

    this._resizeObserver = new ResizeObserver(() => {
      if (this.active) {
        this._syncCanvasSize();
        this.markDirty();
      }
    });
    this._resizeObserver.observe(this.overlay);

    this.overlay.addEventListener('pointerdown', (ev) => {
      if (!this.active || ev.button !== 0) return;
      this.dragging = true;
      this.downX = ev.clientX;
      this.downY = ev.clientY;
      this.lastX = ev.clientX;
      this.lastY = ev.clientY;
      this.movedDist = 0;
      this.overlay.classList.add('is-dragging');
      this.overlay.setPointerCapture?.(ev.pointerId);
      this.markDirty();
    });

    this.overlay.addEventListener('pointermove', (ev) => {
      if (!this.active) return;
      const rect = this.overlay.getBoundingClientRect();
      const st = this.getState();

      if (st.parallax && !this.dragging) {
        const nx = ((ev.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
        const ny = ((ev.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
        this.parallaxTarget.ry = nx * 18;
        this.parallaxTarget.rx = -ny * 12;
      }

      if (this.dragging) {
        const dx = ev.clientX - this.lastX;
        const dy = ev.clientY - this.lastY;
        this.lastX = ev.clientX;
        this.lastY = ev.clientY;
        this.movedDist += Math.hypot(dx, dy);
        this.onRotate?.(dx * 0.42, -dy * 0.35);
        this.markDirty();
        return;
      }

      // 悬停命中检测（仅在悬停层真正变化时触发重绘，零多余渲染）
      const hit = this.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      const nextId = hit ? hit.id : null;
      if (nextId !== this.hoveredId) {
        this.hoveredId = nextId;
        if (this.hoverTag) {
          if (hit) {
            this.hoverTag.textContent = `Z=${hit.zRank} · ${hit.name} (${hit.blendMode})`;
            this.hoverTag.hidden = false;
          } else {
            this.hoverTag.hidden = true;
          }
        }
        this.overlay.style.cursor = hit ? 'pointer' : 'grab';
        this.markDirty();
      }
    });

    const endDrag = (ev) => {
      if (!this.dragging) return;
      const wasClick = this.movedDist < 5;
      this.dragging = false;
      this.overlay.classList.remove('is-dragging');
      if (wasClick && this.active && ev) {
        const rect = this.overlay.getBoundingClientRect();
        const hit = this.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
        if (hit) {
          this.onSelectLayer?.(hit.id);
        }
      }
      this.markDirty();
    };
    this.overlay.addEventListener('pointerup', endDrag);
    this.overlay.addEventListener('pointercancel', () => endDrag(null));
    this.overlay.addEventListener('pointerleave', () => {
      this.parallaxTarget.rx = 0;
      this.parallaxTarget.ry = 0;
      if (this.hoveredId !== null) {
        this.hoveredId = null;
        if (this.hoverTag) this.hoverTag.hidden = true;
        this.overlay.style.cursor = 'grab';
        this.markDirty();
      }
    });

    this.overlay.addEventListener('dblclick', (ev) => {
      if (!this.active) return;
      const rect = this.overlay.getBoundingClientRect();
      const hit = this.hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      if (hit) {
        this.onDblClickLayer?.(hit.id, hit.name);
      }
    });

    this.overlay.addEventListener('wheel', (ev) => {
      if (!this.active) return;
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.08 : 0.92;
      this.onZoom?.(factor);
      this.markDirty();
    }, { passive: false });
  }

  _syncCanvasSize() {
    if (!this.overlay || !this.canvas) return;
    const rect = this.overlay.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    // 恒定 DPR 上限 1.5：既锐利清晰又大幅减轻 4K 屏核显压力，且绝不因动态切分辨率闪屏
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    this.cssW = w;
    this.cssH = h;
    this.dpr = dpr;
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
  }

  /**
   * 逆变换命中检测：从最前景卡片向下遍历，精准判断光标是否落在卡片投影平行四边形内。
   */
  hitTest(x, y) {
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const h = this.hits[i];
      const dx = x - h.tx;
      const dy = y - h.ty;
      const det = h.a * h.d - h.b * h.c;
      if (Math.abs(det) < 1e-5) continue;
      const lx = (h.d * dx - h.c * dy) / det;
      const ly = (-h.b * dx + h.a * dy) / det;
      if (Math.abs(lx) <= h.halfW && Math.abs(ly) <= h.halfH) {
        return h;
      }
    }
    return null;
  }

  setActive(active) {
    this.active = !!active;
    if (!this.active) {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      this.dragging = false;
      this.hoveredId = null;
      this.hits.length = 0;
      this.parallaxTarget = { rx: 0, ry: 0 };
      this.parallaxCur = { rx: 0, ry: 0 };
      if (this.hoverTag) this.hoverTag.hidden = true;
      return;
    }
    this._syncCanvasSize();
    this.markDirty();
  }

  resetParallax() {
    this.parallaxTarget = { rx: 0, ry: 0 };
    this.parallaxCur = { rx: 0, ry: 0 };
    this.markDirty();
  }

  markDirty() {
    if (!this.active) return;
    this.dirty = true;
    if (!this.rafId) {
      this.rafId = requestAnimationFrame((now) => this._tick(now));
    }
  }

  _tick(now) {
    this.rafId = 0;
    if (!this.active || !this.ctx) return;

    const st = this.getState();
    const continuous = !!(st.parallax || st.motion);

    // 在单一循环内平滑插值 2.5D 视差偏移（若关闭则平滑归零，绝不突跳）
    if (st.parallax && !this.dragging) {
      this.parallaxCur.rx += (this.parallaxTarget.rx - this.parallaxCur.rx) * 0.12;
      this.parallaxCur.ry += (this.parallaxTarget.ry - this.parallaxCur.ry) * 0.12;
    } else if (!st.parallax) {
      this.parallaxCur.rx = 0;
      this.parallaxCur.ry = 0;
    }

    if (this.dirty || continuous) {
      this.dirty = false;
      this._render(now, st);
    }

    // 仅当开启持续动效（2.5D视差 / 立体呼吸）时继续排下一帧；静态时彻底休眠 0% CPU！
    if (this.active && (continuous || this.dirty)) {
      this.rafId = requestAnimationFrame((t) => this._tick(t));
    }
  }

  _render(now, st) {
    this._syncCanvasSize();
    const ctx = this.ctx;
    const layers = this.getLayers() || [];

    const breathZoom = st.parallax && !this.dragging ? Math.sin(now * 0.0014) * 0.015 : 0;
    const effRotX = Math.max(-55, Math.min(55, (st.rotX || 0) + this.parallaxCur.rx));
    const effRotY = Math.max(-80, Math.min(80, (st.rotY || 0) + this.parallaxCur.ry));
    const effZoom = Math.max(0.32, Math.min(2.2, (st.scale || 0.78) + breathZoom));

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    render3dExplodedFrame(ctx, this.cssW, this.cssH, layers, {
      cw: st.cw,
      ch: st.ch,
      rotYDeg: effRotY,
      rotXDeg: effRotX,
      gapPx: st.gap,
      plateAlpha: st.plateAlpha,
      zoom: effZoom,
      title: '',
      showBadges: 'interactive',
      breathPhase: 0,
      motionTime: st.motion ? now * 0.001 : 0,
      sliceIdx: st.slice,
      dof: st.dof,
      selectedId: st.selectedId,
      hoveredId: this.hoveredId,
      fastMode: this.dragging || st.motion || st.parallax,
      outHits: this.hits,
    });

    ctx.restore();
  }
}

/**
 * 一键导出高清「立体爆炸分解图」PNG 海报（2560×1440，用完即释放画布，核显 0 残留内存！）
 */
export async function export3dExplodedPoster({ layers, cw, ch, rotY, rotX, gap, plateAlpha, slice = 0, dof = false, selectedId = null, title, filenameBase }) {
  const W = 2560;
  const H = 1440;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  render3dExplodedFrame(ctx, W, H, layers, {
    cw,
    ch,
    rotYDeg: rotY,
    rotXDeg: rotX,
    gapPx: gap * 1.45,
    plateAlpha,
    zoom: 0.9,
    title,
    showBadges: 'export',
    sliceIdx: slice,
    dof,
    selectedId,
    fastMode: false,
  });

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = 1;
  canvas.height = 1;
  if (!blob) throw new Error('海报编码失败');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filenameBase || 'LayerCraft'}_3D爆炸分解图.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * 一键录制 6 秒电影级 3D 拆图炫技短视频（1920×1080 · 30fps VP9/VP8 WebM，核显轻薄本友好）
 * 运镜脚本：完整原画合拢 -> 丝滑侧摇并手风琴式展开全部图层 -> 双向扫掠立体展示 -> 优雅合拢归位！
 */
export async function record3dCinemaVideo({ layers, cw, ch, gap, plateAlpha, title, filenameBase, onProgress }) {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('当前内核不支持 MediaRecorder 视频录制');
  }
  const W = 1920;
  const H = 1080;
  const FPS = 30;
  const DURATION_SEC = 6.0;
  const totalFrames = Math.round(FPS * DURATION_SEC);

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const mimeCandidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const stream = canvas.captureStream(FPS);
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 6_500_000 } : undefined);
  const chunks = [];
  recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };

  const donePromise = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
    recorder.onerror = (e) => reject(e.error || new Error('视频录制中断'));
  });

  recorder.start();
  const targetGap = Math.max(26, Math.min(72, gap || 38)) * 1.18;

  for (let f = 0; f <= totalFrames; f++) {
    const t = f / totalFrames;
    let rotY = 0;
    let rotX = 0;
    let curGap = 0;
    let zoom = 0.94;
    let breath = 0;

    if (t < 0.16) {
      const k = easeInOutCubic(t / 0.16);
      zoom = 0.96 - 0.04 * k;
    } else if (t < 0.48) {
      const k = easeInOutCubic((t - 0.16) / 0.32);
      rotY = -38 * k;
      rotX = 14 * k;
      curGap = targetGap * k;
      zoom = 0.92 - 0.08 * k;
      breath = k * Math.PI * 1.2;
    } else if (t < 0.78) {
      const k = easeInOutCubic((t - 0.48) / 0.30);
      rotY = -38 + 64 * k;
      rotX = 14 - 4 * Math.sin(k * Math.PI);
      curGap = targetGap;
      zoom = 0.84;
      breath = Math.PI * 1.2 + k * Math.PI * 2.0;
    } else {
      const k = easeInOutCubic((t - 0.78) / 0.22);
      rotY = 26 * (1 - k);
      rotX = 14 * (1 - k);
      curGap = targetGap * (1 - k);
      zoom = 0.84 + 0.12 * k;
      breath = 0;
    }

    render3dExplodedFrame(ctx, W, H, layers, {
      cw,
      ch,
      rotYDeg: rotY,
      rotXDeg: rotX,
      gapPx: curGap,
      plateAlpha,
      zoom,
      title,
      showBadges: curGap > 8 ? 'export' : 'none',
      breathPhase: breath,
      fastMode: false,
    });

    onProgress?.(Math.round((f / totalFrames) * 100));
    await new Promise((r) => setTimeout(r, Math.round(1000 / FPS)));
  }

  recorder.stop();
  const blob = await donePromise;
  stream.getTracks().forEach((tr) => tr.stop());
  canvas.width = 1;
  canvas.height = 1;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filenameBase || 'LayerCraft'}_3D炫技展示_6s.webm`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 6000);
}
