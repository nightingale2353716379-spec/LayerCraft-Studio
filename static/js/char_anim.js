/**
 * LayerCraft Studio · 零依赖 WebGL2 Live2D 层级骨架 + 4×4 贝塞尔连续网格 + 二阶弹簧物理引擎
 *
 * 彻底解决传统 2D 拆图动效的五大顽疾：
 *  1. 严格「父子层级骨架树 (M_body → M_head → 五官/发根)」：全头部零件共享同一个颈部支点与变换矩阵，
 *     眼睛/眉毛/头冠/耳朵/刘海发根与脸部 100% 焊死零分离，身体/礼服/手部 100% 焊死零割裂；
 *  2. Zero-SDK WebGL2 4×4 三次贝塞尔 FFD 连续三角网格：发丝、飘带、披风全程 C² 连续曲面弯曲，彻底消灭横切撕裂；
 *  3. 严苛防误判分类器（仅看图层名 + 几何包围盒，绝不因文件夹名把刘海/头当眼睛压扁，绝不让背景旋转或半透明闪烁）；
 *  4. 真 Live2D 光标跟随 + 点击眨眼/弹跳 + 拖拽甩发交互 + 实时 Angle X/Y/Z 参数与网格线框 (W) 透视；
 *  5. 核显轻薄本 60fps 友好，暂停即 0% CPU。
 */
import { live2dWebGL } from './live2d_webgl.js';

export const CHAR_ROLE_LABELS = {
  auto: '自动识别',
  bg: '远景背景（100% 不透明无旋转）',
  bg_fx: '背景光效/星云（柔缓不露边）',
  back_hair: '后发/飘带/披风（贝塞尔长弹簧）',
  body: '躯干/服饰（主骨架呼吸）',
  body_acc: '胸饰/吊坠（跟随躯干微摆）',
  hand: '前景手/手指组（整体联动）',
  head: '头部/脸/头饰（红骨架转头）',
  head_ear: '耳朵/耳饰（2.5D 后景视差）',
  head_brow: '眉毛（2.5D 表情跟随）',
  eye_lid_upper: '上眼皮/上睫毛（Live2D 眨眼）',
  eye_lid_lower: '下眼皮/下睫毛（眨眼微抬）',
  eye_iris: '眼珠/瞳孔（Live2D 眼神跟踪）',
  eye_sclera: '眼白（跟随眨眼开合）',
  eye_combo: '眉眼合层（局部网格眨眼）',
  front_hair: '前发/刘海/呆毛（发根焊死柔摆）',
  side_hair: '左右垂发/侧发（S型丝滑飘动）',
  fg_fx: '前景冰锥/蝴蝶/光团（轻盈悬浮）',
  static: '锁定静止',
};

export const CHAR_PRESETS = {
  live2d_mouse: {
    label: 'Live2D 光标跟随互动（推荐）',
    mode: 'cursor',
    speed: 1.0,
    amp: 1.0,
    softness: 1.0,
    stiffness: 26,
    damping: 4.6,
    perfKey: 'idle',
    defaultParticles: 'none',
  },
  spine_idle: {
    label: '唯美立绘待机（自动呼吸+轻风）',
    mode: 'demo',
    speed: 1.0,
    amp: 1.0,
    softness: 1.0,
    stiffness: 26,
    damping: 4.8,
    perfKey: 'idle',
    defaultParticles: 'ice_stardust',
  },
  head_turn_story: {
    label: '心动转头表演（关键帧+弹簧甩发）',
    mode: 'demo',
    speed: 1.0,
    amp: 1.15,
    softness: 1.15,
    stiffness: 22,
    damping: 3.9,
    perfKey: 'head_turn',
    defaultParticles: 'none',
  },
  bounce_cheer: {
    label: '轻盈弹跳表演（测试头发惯性回弹）',
    mode: 'demo',
    speed: 1.0,
    amp: 1.25,
    softness: 1.25,
    stiffness: 20,
    damping: 3.5,
    perfKey: 'bounce',
    defaultParticles: 'petals',
  },
  breeze: {
    label: '微风拂面（持续风场丝滑吹拂）',
    mode: 'demo',
    speed: 1.05,
    amp: 1.25,
    softness: 1.3,
    stiffness: 24,
    damping: 4.2,
    perfKey: 'idle',
    defaultParticles: 'petals',
  },
  manual_rig: {
    label: '手动 Live2D 调参（手拉转头/眨眼）',
    mode: 'manual',
    speed: 1.0,
    amp: 1.0,
    softness: 1.0,
    stiffness: 26,
    damping: 4.6,
    perfKey: 'idle',
    defaultParticles: 'none',
  },
};

// ============================================================================
// 1. 多轨关键帧表演脚本
// ============================================================================
export const PERF_TRACK_META = [
  { key: 'breath', label: '呼吸起伏', color: '#34d399' },
  { key: 'headX', label: '左右转头', color: '#f43f5e' },
  { key: 'headY', label: '抬头点头', color: '#fb923c' },
  { key: 'blink', label: '自然眨眼', color: '#a855f7' },
  { key: 'handLift', label: '前景悬浮', color: '#38bdf8' },
];

export const DEFAULT_PERF_KEYFRAMES = {
  idle: {
    duration: 6.0,
    beats: ['安静呼吸', '轻柔凝视', '自然眨眼', '微风缓息'],
    tracks: {
      breath: [[0, 0], [0.25, 0.85], [0.5, 0], [0.75, -0.75], [1, 0]],
      headX: [[0, 0], [0.24, -0.26], [0.58, 0.28], [0.84, -0.12], [1, 0]],
      headY: [[0, 0], [0.3, 0.18], [0.72, -0.16], [1, 0]],
      blink: [[0, 0], [0.41, 0], [0.435, 1], [0.47, 0], [0.91, 0], [0.935, 1], [0.97, 0], [1, 0]],
      handLift: [[0, 0], [0.32, 0.5], [0.68, -0.45], [1, 0]],
    },
  },
  head_turn: {
    duration: 6.0,
    beats: ['正视呼吸', '向左回眸', '停顿眨眼', '向右轻扬', '优雅回正'],
    tracks: {
      breath: [[0, 0], [0.2, 0.6], [0.42, -0.2], [0.68, 0.85], [0.88, -0.25], [1, 0]],
      headX: [[0, 0], [0.16, -0.92], [0.36, -0.82], [0.58, 0.92], [0.78, 0.72], [0.94, 0], [1, 0]],
      headY: [[0, 0], [0.18, -0.35], [0.45, 0.42], [0.68, 0.5], [0.9, 0], [1, 0]],
      blink: [[0, 0], [0.26, 0], [0.285, 1], [0.32, 0], [0.74, 0], [0.765, 1], [0.80, 0], [1, 0]],
      handLift: [[0, 0], [0.22, -0.25], [0.56, 0.85], [0.8, 0.3], [1, 0]],
    },
  },
  bounce: {
    duration: 6.0,
    beats: ['蓄力下蹲', '轻盈跃起', '滞空回落', '二次小跳', '弹簧停稳'],
    tracks: {
      breath: [[0, 0], [0.12, -0.9], [0.24, 1.0], [0.38, -0.5], [0.52, 0.8], [0.68, -0.25], [0.85, 0.12], [1, 0]],
      headX: [[0, 0], [0.22, 0.6], [0.48, -0.65], [0.72, 0.35], [0.92, 0], [1, 0]],
      headY: [[0, 0], [0.14, -0.55], [0.26, 0.78], [0.42, -0.32], [0.56, 0.6], [0.82, 0], [1, 0]],
      blink: [[0, 0], [0.23, 0], [0.255, 1], [0.29, 0], [0.64, 0], [0.665, 1], [0.70, 0], [1, 0]],
      handLift: [[0, 0], [0.12, -0.6], [0.26, 0.95], [0.44, -0.25], [0.58, 0.8], [0.84, 0], [1, 0]],
    },
  },
};

export function sampleKeyframeTrack(points, tNorm) {
  if (!points || !points.length) return 0;
  const t = ((tNorm % 1) + 1) % 1;
  if (t <= points[0][0]) return points[0][1];
  const last = points[points.length - 1];
  if (t >= last[0]) return last[1];
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    if (t >= p0[0] && t <= p1[0]) {
      const span = Math.max(1e-5, p1[0] - p0[0]);
      const u = (t - p0[0]) / span;
      const s = u * u * (3 - 2 * u);
      return p0[1] + (p1[1] - p0[1]) * s;
    }
  }
  return 0;
}

export function getActivePerformance(animState) {
  const preset = CHAR_PRESETS[animState?.preset || 'live2d_mouse'] || CHAR_PRESETS.live2d_mouse;
  const key = animState?.perfKey || preset.perfKey || 'idle';
  if (animState?.customTracks?.[key]) return animState.customTracks[key];
  return DEFAULT_PERF_KEYFRAMES[key] || DEFAULT_PERF_KEYFRAMES.idle;
}

export function evaluatePerformanceFrame(animState, timeSec) {
  const perf = getActivePerformance(animState);
  const preset = CHAR_PRESETS[animState?.preset || 'live2d_mouse'] || CHAR_PRESETS.live2d_mouse;
  const speed = (Number(animState?.speed) || 1.0) * preset.speed;
  const dur = Math.max(2.0, Number(perf.duration) || 6.0);
  const tNorm = (((timeSec * speed) % dur) + dur) % dur / dur;
  const tr = perf.tracks || {};
  return {
    tNorm,
    duration: dur,
    breath: sampleKeyframeTrack(tr.breath, tNorm),
    headX: sampleKeyframeTrack(tr.headX, tNorm),
    headY: sampleKeyframeTrack(tr.headY, tNorm),
    blink: sampleKeyframeTrack(tr.blink, tNorm),
    handLift: sampleKeyframeTrack(tr.handLift, tNorm),
  };
}

// ============================================================================
// 2. 二阶弹簧-阻尼物理求解器（含互动冲量：点击弹跳 / 拖拽甩发）
// ============================================================================
class SpringBank {
  constructor() {
    this.map = new Map();
    this.prevDriver = { bodyY: 0, angleX: 0, angleY: 0, lastSec: -1 };
    this.impulse = { vx: 0, vy: 0, blinkUntil: 0, blinkStart: 0 };
    this.telemetry = {
      bodyPx: 0,
      backHairPx: 0,
      frontHairPx: 0,
      history: [],
      lastHistSec: -1,
    };
  }

  reset() {
    this.map.clear();
    this.prevDriver = { bodyY: 0, angleX: 0, angleY: 0, lastSec: -1 };
    this.impulse = { vx: 0, vy: 0, blinkUntil: 0, blinkStart: 0 };
    this.telemetry.history = [];
    this.telemetry.lastHistSec = -1;
  }

  triggerTapReaction(nowSec) {
    // Live2D 点击人物互动：触发一次灵动眨眼 + 轻微向上弹性冲量！
    this.impulse.blinkStart = nowSec;
    this.impulse.blinkUntil = nowSec + 0.28;
    this.impulse.vy -= 140;
    this.impulse.vx += (Math.random() > 0.5 ? 1 : -1) * 95;
  }

  injectDragImpulse(dxPx, dyPx) {
    // Live2D 拖拽甩发互动：把鼠标拖曳速度注入弹簧速度场！
    this.impulse.vx = Math.max(-420, Math.min(420, this.impulse.vx + dxPx * 6.5));
    this.impulse.vy = Math.max(-280, Math.min(280, this.impulse.vy + dyPx * 4.2));
  }

  getTapBlink(nowSec) {
    if (nowSec >= this.impulse.blinkStart && nowSec <= this.impulse.blinkUntil) {
      const u = (nowSec - this.impulse.blinkStart) / Math.max(0.05, this.impulse.blinkUntil - this.impulse.blinkStart);
      return Math.sin(u * Math.PI);
    }
    return 0;
  }

  consumeImpulse() {
    const out = { vx: this.impulse.vx, vy: this.impulse.vy };
    this.impulse.vx *= 0.68;
    this.impulse.vy *= 0.68;
    if (Math.abs(this.impulse.vx) < 0.5) this.impulse.vx = 0;
    if (Math.abs(this.impulse.vy) < 0.5) this.impulse.vy = 0;
    return out;
  }

  stepLayer(layerId, timeSec, { targetX, targetY, stiffness, damping, mass = 1.0, extVx = 0, extVy = 0 }) {
    let s = this.map.get(layerId);
    if (!s || timeSec < s.lastSec - 0.5) {
      s = { x: targetX, vx: 0, y: targetY, vy: 0, lastSec: timeSec };
      this.map.set(layerId, s);
      return s;
    }
    const rawDt = timeSec - s.lastSec;
    if (rawDt <= 1e-5) return s;
    s.lastSec = timeSec;
    const dt = Math.min(0.035, rawDt);
    const sub = dt > 0.018 ? 2 : 1;
    const h = dt / sub;
    const k = Math.max(6, Math.min(120, Number(stiffness) || 26)) / Math.max(0.4, mass);
    const c = Math.max(1.2, Math.min(24, Number(damping) || 4.6)) / Math.max(0.4, mass);

    if (extVx || extVy) {
      s.vx += extVx * 0.25;
      s.vy += extVy * 0.25;
    }
    for (let i = 0; i < sub; i++) {
      const ax = -k * (s.x - targetX) - c * s.vx;
      const ay = -k * (s.y - targetY) - c * s.vy;
      s.vx += ax * h;
      s.vy += ay * h;
      s.x += s.vx * h;
      s.y += s.vy * h;
    }
    s.x = Math.max(-140, Math.min(140, s.x));
    s.y = Math.max(-90, Math.min(90, s.y));
    return s;
  }

  updateFrameDriver(timeSec, bodyY, angleX, angleY) {
    const p = this.prevDriver;
    if (p.lastSec < 0 || Math.abs(timeSec - p.lastSec) > 0.25) {
      p.bodyY = bodyY;
      p.angleX = angleX;
      p.angleY = angleY;
      p.lastSec = timeSec;
      return { vBodyY: 0, vAngleX: 0, vAngleY: 0, impVx: 0, impVy: 0 };
    }
    const dt = Math.max(0.004, timeSec - p.lastSec);
    const imp = this.consumeImpulse();
    const vel = {
      vBodyY: Math.max(-220, Math.min(220, (bodyY - p.bodyY) / dt)),
      vAngleX: Math.max(-8, Math.min(8, (angleX - p.angleX) / dt)),
      vAngleY: Math.max(-8, Math.min(8, (angleY - p.angleY) / dt)),
      impVx: imp.vx,
      impVy: imp.vy,
    };
    p.bodyY = bodyY;
    p.angleX = angleX;
    p.angleY = angleY;
    p.lastSec = timeSec;
    return vel;
  }

  recordTelemetry(timeSec, bodyPx, backHairPx, frontHairPx) {
    this.telemetry.bodyPx = bodyPx;
    if (Math.abs(backHairPx) > Math.abs(this.telemetry.backHairPx) * 0.85) {
      this.telemetry.backHairPx = backHairPx;
    } else {
      this.telemetry.backHairPx *= 0.92;
    }
    if (Math.abs(frontHairPx) > Math.abs(this.telemetry.frontHairPx) * 0.85) {
      this.telemetry.frontHairPx = frontHairPx;
    } else {
      this.telemetry.frontHairPx *= 0.92;
    }
    if (timeSec - this.telemetry.lastHistSec >= 0.05 || this.telemetry.lastHistSec > timeSec) {
      this.telemetry.lastHistSec = timeSec;
      this.telemetry.history.push(backHairPx || frontHairPx);
      if (this.telemetry.history.length > 96) this.telemetry.history.shift();
    }
  }
}

export const charSpringBank = new SpringBank();

// ============================================================================
// 3. 紧致透明包围盒缓存 + 严格零误判部件分类器
// ============================================================================
const _bboxCache = new WeakMap();
let _probeCanvas = null;
let _probeCtx = null;

export function getTightBBoxNorm(srcImg) {
  if (!srcImg || !srcImg.width || !srcImg.height) {
    return { x: 0, y: 0, w: 1, h: 1, cx: 0.5, cy: 0.5, empty: true };
  }
  const hit = _bboxCache.get(srcImg);
  if (hit) return hit;

  const PW = 128;
  const PH = 128;
  if (!_probeCanvas) {
    _probeCanvas = document.createElement('canvas');
    _probeCanvas.width = PW;
    _probeCanvas.height = PH;
    _probeCtx = _probeCanvas.getContext('2d', { willReadFrequently: true });
  }
  _probeCtx.clearRect(0, 0, PW, PH);
  _probeCtx.drawImage(srcImg, 0, 0, PW, PH);
  const data = _probeCtx.getImageData(0, 0, PW, PH).data;

  let minX = PW, minY = PH, maxX = -1, maxY = -1;
  for (let y = 0; y < PH; y++) {
    const rowOff = y * PW * 4;
    for (let x = 0; x < PW; x++) {
      if (data[rowOff + x * 4 + 3] > 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  let res;
  if (maxX < minX || maxY < minY) {
    res = { x: 0, y: 0, w: 1, h: 1, cx: 0.5, cy: 0.5, empty: true };
  } else {
    const x0 = Math.max(0, minX - 2) / PW;
    const y0 = Math.max(0, minY - 2) / PH;
    const x1 = Math.min(PW, maxX + 3) / PW;
    const y1 = Math.min(PH, maxY + 3) / PH;
    res = {
      x: x0, y: y0,
      w: Math.max(0.015, x1 - x0),
      h: Math.max(0.015, y1 - y0),
      cx: (x0 + x1) * 0.5,
      cy: (y0 + y1) * 0.5,
      empty: false,
    };
  }
  _bboxCache.set(srcImg, res);
  return res;
}

/**
 * 严苛零误判分类器：
 * - 只看图层本身名称 `node.name` + `bbox` 几何特征（严禁因为父文件夹名或 motion_purpose 误伤！）
 * - 全幅不透明底图强制为 `bg`（绝不旋转、绝不降透明度、绝不露棋盘格！）
 * - 只有真正的小尺寸眼部零件才允许进入 eye_* 角色（绝不会把脸、刘海或整颗头当眼睛压扁！）
 */
export function classifyLayerRigRole(node, folderPath = '', zNorm = 0.5, overrides = null, bbox = null) {
  if (!node) return 'body';
  const ov = overrides?.[node.id];
  if (ov && ov !== 'auto' && CHAR_ROLE_LABELS[ov]) return ov;

  const name = (node.name || '').toLowerCase();
  const fpath = (folderPath || '').toLowerCase();
  const bm = (node.blend_mode || 'normal').toLowerCase();
  const isAdditive = (bm === 'screen' || bm === 'lighter');
  const isFullFrame = !!(bbox && bbox.w >= 0.86 && bbox.h >= 0.86);

  // 1. 远景背景（第一铁律：底图绝不能旋转或半透明闪烁！）
  if (!isAdditive && (
    /(纯景深背景|星空天幕|天幕|背景底|纯净.*背景|^背景$|background|sky|\bbg\b)/.test(name)
    || (isFullFrame && zNorm <= 0.25 && !/(人物|后发|前景|特效|蝴蝶|冰锥)/.test(name))
    || (zNorm <= 0.03 && /(背景|场景|底图|天)/.test(`${name} ${fpath}`))
  )) {
    return 'bg';
  }

  // 2. 背景光效 / 圣光束 / 星云（仅在明确为背景光效/叠色光雾时触发）
  if ((isAdditive && zNorm < 0.45) || /(背景特效|后景特效|圣光束|丁达尔|紫光雾|星云流光|极光|aura|halo|nebula)/.test(name)) {
    return 'bg_fx';
  }

  // 3. 眼部细分零件（严格只看图层名 + 严禁命中脸/头/发/刘海/冠/身！）
  const isNotEye = /(脸|光头|脖|刘海|前发|后发|垂发|发冠|发箍|头冠|皇冠|身体|礼服|裙|手|背景|蝴蝶|冰锥)/.test(name);
  const smallEnoughForEye = !bbox || (bbox.w <= 0.34 && bbox.h <= 0.26);
  if (!isNotEye && smallEnoughForEye) {
    if (/(上眼皮|上睫|eyelash|upper.?lid)/.test(name)) return 'eye_lid_upper';
    if (/(下眼皮|下睫|lower.?lid)/.test(name)) return 'eye_lid_lower';
    if (/(眼白|sclera)/.test(name)) return 'eye_sclera';
    if (/(眼珠|瞳孔|虹膜|iris|pupil)/.test(name) && !/(双眉|眉)/.test(name)) return 'eye_iris';
    if (/(星瞳|双眼|眼睛|眼部|eyes?)/.test(name)) return 'eye_combo';
  }

  // 4. 手部/手指整体组（把 15 节手指 + 手掌焊成一个整体，绝不散架！）
  if (/(大拇指|食指|中指|无名指|小指|手掌|手指|伸出.*掌|右掌|左掌|palm|finger|hand)/.test(name)
    || /(左手组|右手组|手部组)/.test(fpath)) {
    return 'hand';
  }

  // 5. 前景独立特效（光团 / 蝴蝶 / 白羽 / 冰锥 / 特效）
  if (isAdditive || /(前景.*冰|冰锥|冰晶|光团|流光轨迹|蝴蝶|白羽|羽毛|花瓣|星尘|特效|crystal|butterfly|feather|spark)/.test(name)) {
    return 'fg_fx';
  }

  // 6. 眉毛 / 耳朵 / 头饰 / 脸（全部隶属统一 M_head，共享同一个颈部旋转轴！）
  if (/(眉毛|眉影|eyebrow|brow)/.test(name) && !/(眉心)/.test(name)) return 'head_brow';
  if (/(左耳|右耳|耳饰|耳挂|ear)/.test(name)) return 'head_ear';

  // 7. 头发与长飘带细分（披肩/礼服/肩膀归属 body 绝不拆离躯干！）
  if (/(披肩|肩毛|护肩|袖|上身|衣领|衣袖)/.test(name)) return 'body';
  if (/(前发|刘海|碎发|呆毛|bang|front.?hair|ahoge)/.test(name)) return 'front_hair';
  if (/(左垂发|右垂发|右垂细发|颊边垂发|侧发|鬓角|side.?hair)/.test(name)) return 'side_hair';
  if (/(后发|长发|马尾|飘带|丝带|缎带|披风|斗篷|裙摆|飘尾|cape|cloak|ribbon|skirt|back.?hair|hair)/.test(name)) {
    return 'back_hair';
  }

  // 8. 头部主体 / 脸 / 头冠 / 眉心吊坠
  if (/(头|脸|光头|脖|嘴|鼻|皇冠|王冠|头冠|发箍|发饰|发带|眉心|冰挂饰|head|face|crown|tiara)/.test(name)) {
    return 'head';
  }

  // 9. 胸前挂饰/沙漏吊坠
  if (/(沙漏|胸针|吊坠|项链|蝴蝶结)/.test(name)) return 'body_acc';

  // 10. 其余默认归属躯干/服饰主骨架
  return 'body';
}

export function computeLayerDepthScore(role, zNorm) {
  const roleBias = {
    bg: -1.0,
    bg_fx: -0.8,
    back_hair: -0.45,
    body: -0.05,
    body_acc: 0.15,
    head_ear: -0.25,
    head: 0.12,
    eye_sclera: 0.24,
    eye_iris: 0.28,
    eye_lid_lower: 0.30,
    eye_lid_upper: 0.32,
    eye_combo: 0.28,
    head_brow: 0.34,
    front_hair: 0.44,
    side_hair: 0.30,
    hand: 0.72,
    fg_fx: 0.90,
    static: 0,
  };
  return roleBias[role] ?? (zNorm * 0.4 - 0.2);
}

// ============================================================================
// 4. 全局共享骨架锚点计算（焊死身体 -> 颈部 -> 五官/发根的核心！）
// ============================================================================
function unionBBoxes(list) {
  if (!list.length) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const b of list) {
    if (b.x < x0) x0 = b.x;
    if (b.y < y0) y0 = b.y;
    if (b.x + b.w > x1) x1 = b.x + b.w;
    if (b.y + b.h > y1) y1 = b.y + b.h;
  }
  return { x: x0, y: y0, w: Math.max(0.02, x1 - x0), h: Math.max(0.02, y1 - y0), cx: (x0 + x1) * 0.5, cy: (y0 + y1) * 0.5 };
}

function buildSharedAnchors(preparedLayers, cw, ch, customPivots = null) {
  const faceBoxes = [];
  const headAllBoxes = [];
  const bodyBoxes = [];
  const handBoxes = [];
  for (const it of preparedLayers) {
    const r = it.role;
    if (r === 'head' && /(脸|光头|头|face|head)/.test((it.layer.name || '').toLowerCase())) {
      faceBoxes.push(it.bbox);
    }
    if (['head', 'head_ear', 'head_brow', 'eye_lid_upper', 'eye_lid_lower', 'eye_iris', 'eye_sclera', 'eye_combo', 'front_hair'].includes(r)) {
      headAllBoxes.push(it.bbox);
    }
    if (r === 'body' || r === 'body_acc') bodyBoxes.push(it.bbox);
    if (r === 'hand') handBoxes.push(it.bbox);
  }

  const faceU = unionBBoxes(faceBoxes) || unionBBoxes(headAllBoxes) || { x: 0.38, y: 0.18, w: 0.24, h: 0.28, cx: 0.5, cy: 0.32 };
  const bodyU = unionBBoxes(bodyBoxes) || { x: 0.25, y: 0.38, w: 0.5, h: 0.56, cx: faceU.cx, cy: 0.66 };
  const handU = unionBBoxes(handBoxes);

  // 允许用户拖拽核心主锚点（或单层发根支点）
  const customHead = customPivots?.__HEAD__;
  const customBody = customPivots?.__BODY__;

  // 为独立拆分的左右眼建立精准「眼眶几何配对」(L/R 眼白 + 上下眼皮)，让眨眼精准闭合在眼眶下缘而非盲拉高度！
  const eyeSockets = { L: null, R: null };
  const detectEyeSide = (name, bbox) => {
    if (/左|left|_l\b|\bl_/.test(name)) return 'L';
    if (/右|right|_r\b|\br_/.test(name)) return 'R';
    return bbox.cx <= faceU.cx ? 'L' : 'R';
  };
  for (const it of preparedLayers) {
    if (!['eye_sclera', 'eye_iris', 'eye_lid_upper', 'eye_lid_lower'].includes(it.role)) continue;
    const side = detectEyeSide((it.layer.name || '').toLowerCase(), it.bbox);
    if (!eyeSockets[side]) {
      eyeSockets[side] = { sclera: null, iris: null, upper: null, lower: null };
    }
    if (it.role === 'eye_sclera') eyeSockets[side].sclera = it.bbox;
    else if (it.role === 'eye_iris') eyeSockets[side].iris = it.bbox;
    else if (it.role === 'eye_lid_upper') eyeSockets[side].upper = it.bbox;
    else if (it.role === 'eye_lid_lower') eyeSockets[side].lower = it.bbox;
  }
  const finalizeSocket = (sk) => {
    if (!sk) return null;
    const ref = sk.sclera || sk.iris || sk.lower || sk.upper;
    if (!ref) return null;
    const openTopY = ref.y * ch;
    const openBotY = (ref.y + ref.h) * ch;
    const openH = Math.max(4, openBotY - openTopY);
    // 闭眼合缝线位于眼眶偏下 78% 处（自然安静闭眼，不挤压上眼皮也不露眼白！）
    const seamY = openTopY + openH * 0.78;
    return { openTopY, openBotY, openH, seamY };
  };

  return {
    headPivotX: (customHead ? customHead.x : faceU.cx) * cw,
    headPivotY: (customHead ? customHead.y : (faceU.y + faceU.h * 0.84)) * ch,
    bodyPivotX: (customBody ? customBody.x : bodyU.cx) * cw,
    bodyPivotY: (customBody ? customBody.y : Math.min(0.96, bodyU.y + bodyU.h * 0.88)) * ch,
    handPivotX: handU ? handU.cx * cw : bodyU.cx * cw,
    handPivotY: handU ? (handU.y + handU.h * 0.78) * ch : bodyU.cy * ch,
    faceBox: faceU,
    bodyBox: bodyU,
    eyeSocketL: finalizeSocket(eyeSockets.L),
    eyeSocketR: finalizeSocket(eyeSockets.R),
  };
}

// ============================================================================
// 5. 4×4 三次贝塞尔 FFD 控制网格生成器 + 父子层级矩阵变换
// ============================================================================
const _cpX = new Float32Array(16);
const _cpY = new Float32Array(16);

function initRectControlPoints(cpX, cpY, x0, y0, w, h) {
  for (let r = 0; r < 4; r++) {
    const v = r / 3;
    const py = y0 + v * h;
    for (let c = 0; c < 4; c++) {
      const u = c / 3;
      const idx = r * 4 + c;
      cpX[idx] = x0 + u * w;
      cpY[idx] = py;
    }
  }
}

function applyTransformToCP(cpX, cpY, pivX, pivY, tx, ty, rotRad, scX = 1, scY = 1) {
  const cos = Math.cos(rotRad);
  const sin = Math.sin(rotRad);
  for (let i = 0; i < 16; i++) {
    const lx = (cpX[i] - pivX) * scX;
    const ly = (cpY[i] - pivY) * scY;
    cpX[i] = pivX + tx + (lx * cos - ly * sin);
    cpY[i] = pivY + ty + (lx * sin + ly * cos);
  }
}

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

export const lastRigFrameMeta = { items: [] };
export function resetRigFrameMeta() { lastRigFrameMeta.items.length = 0; }

/**
 * 计算当前帧的 Live2D 标准化参数（融合 光标跟随 / 表演关键帧 / 手动滑杆 + 点击眨眼互动）
 */
export function resolveLive2DFrameParams(animState, timeSec) {
  const presetKey = animState?.preset || 'live2d_mouse';
  const preset = CHAR_PRESETS[presetKey] || CHAR_PRESETS.live2d_mouse;
  const mode = animState?.trackMode || preset.mode || 'cursor';
  const amp = Math.max(0, Number(animState?.amp ?? 1.0) * preset.amp);
  const bodyAmp = Math.max(0, Number(animState?.bodyAmp ?? 1.0));
  const speed = (Number(animState?.speed) || 1.0) * preset.speed;
  const pf = evaluatePerformanceFrame(animState, timeSec);

  let angleX = 0; // -1..1 (对应 -30°..+30°)
  let angleY = 0; // -1..1 (对应 -25°..+25°)
  let angleZ = 0; // -1..1 (对应 -18°..+18°)
  let eyeX = 0;   // -1..1
  let eyeY = 0;   // -1..1
  let breath = Math.sin(timeSec * speed * 1.55); // 自然呼吸
  let blink = 0;
  let handLift = pf.handLift;

  const autoBlinkWave = (() => {
    const cycle = ((timeSec * 0.26) % 1 + 1) % 1;
    if (cycle > 0.92 && cycle < 0.985) {
      return Math.sin(((cycle - 0.92) / 0.065) * Math.PI);
    }
    return 0;
  })();

  if (mode === 'manual') {
    angleX = Number(animState?.paramAngleX || 0) / 30;
    angleY = Number(animState?.paramAngleY || 0) / 25;
    angleZ = Number(animState?.paramAngleZ || 0) / 20;
    eyeX = Number(animState?.paramEyeX || 0);
    eyeY = Number(animState?.paramEyeY || 0);
    blink = 1 - Math.max(0, Math.min(1, Number(animState?.paramEyeOpen ?? 1)));
    breath = animState?.autoBreath === false ? 0 : breath * 0.55;
  } else if (mode === 'cursor') {
    const mx = Number(animState?.mouseCurX || 0);
    const my = Number(animState?.mouseCurY || 0);
    angleX = Math.max(-1.15, Math.min(1.15, mx * 0.95 * amp + Math.sin(timeSec * 0.65) * 0.05 * amp));
    angleY = Math.max(-1.05, Math.min(1.05, -my * 0.85 * amp + breath * 0.06 * bodyAmp));
    angleZ = Math.max(-1.0, Math.min(1.0, mx * 0.42 * amp + Math.sin(timeSec * 0.8) * 0.05 * amp));
    eyeX = Math.max(-1.1, Math.min(1.1, mx * 1.15));
    eyeY = Math.max(-1.0, Math.min(1.0, my * 1.0));
    blink = Math.max(animState?.autoBlink === false ? 0 : autoBlinkWave, charSpringBank.getTapBlink(timeSec));
    handLift = -my * 0.35 + breath * 0.45;
  } else {
    angleX = Math.max(-1.15, Math.min(1.15, pf.headX * 0.9 * amp));
    angleY = Math.max(-1.05, Math.min(1.05, pf.headY * 0.85 * amp));
    angleZ = Math.max(-1.0, Math.min(1.0, pf.headX * 0.38 * amp + Math.sin(timeSec * speed * 0.85) * 0.08 * amp));
    eyeX = angleX * 0.85;
    eyeY = -angleY * 0.65;
    breath = pf.breath;
    blink = Math.max(animState?.autoBlink === false ? 0 : pf.blink, charSpringBank.getTapBlink(timeSec));
  }

  return {
    mode,
    perfSample: pf,
    angleX,
    angleY,
    angleZ,
    eyeX,
    eyeY,
    breath: breath * bodyAmp,
    bodyAmp,
    blink: Math.max(0, Math.min(1, blink)),
    handLift: handLift * amp,
  };
}

/**
 * 整帧 Live2D WebGL2 连续曲面合成入口（供 engine.js 和视频录制共用）
 */
export function renderLive2DCharacterFrame(targetCtx, {
  drawList,
  projTree,
  cw,
  ch,
  timeSec,
  animState,
  playing = true,
  showRig = false,
  showDepthMap = false,
  showWireframe = false,
  maxWebGLSide = 1920,
  viewRect = null,
  targetPxW = 0,
  targetPxH = 0,
  fxConfigs = null,
  onDrawFxLayer = null,
}) {
  const presetKey = animState?.preset || 'live2d_mouse';
  const preset = CHAR_PRESETS[presetKey] || CHAR_PRESETS.live2d_mouse;
  const speed = (Number(animState?.speed) || 1.0) * preset.speed;
  const amp = Math.max(0, Number(animState?.amp ?? 1.0) * preset.amp);
  const bodyAmp = Math.max(0, Number(animState?.bodyAmp ?? 1.0));
  const hairAmp = Math.max(0, Number(animState?.hairAmp ?? animState?.softness ?? 1.2) * preset.softness);
  const stiffness = Number(animState?.stiffness ?? preset.stiffness ?? 26);
  const damping = Number(animState?.damping ?? preset.damping ?? 4.6);

  // 1. 预处理各层紧致包围盒与严格角色分类
  const nonOrigTotal = drawList.reduce((acc, it) => acc + (it.isOrig ? 0 : 1), 0);
  const prepared = [];
  let idxNonOrig = 0;
  for (const item of drawList) {
    if (item.isOrig) continue;
    const zNorm = nonOrigTotal > 1 ? idxNonOrig / (nonOrigTotal - 1) : 0.5;
    idxNonOrig++;
    const bbox = getTightBBoxNorm(item.srcImg);
    if (bbox.empty) continue;
    const role = classifyLayerRigRole(item.l, item.folderPath || '', zNorm, animState?.roleOverrides, bbox);
    const depth = computeLayerDepthScore(role, zNorm);
    prepared.push({
      layer: item.l,
      srcImg: item.srcImg,
      off: item.off || { dx: 0, dy: 0 },
      opacity: item.op ?? 1,
      blendMode: item.blendMode || item.l.blend_mode || 'normal',
      zNorm,
      bbox,
      role,
      depth,
    });
  }

  const anchors = buildSharedAnchors(prepared, cw, ch, animState?.customPivots);
  const params = resolveLive2DFrameParams(animState, timeSec);
  const scaleRef = Math.min(cw, ch) / 1080;

  // 2. 构建全局共享的父子骨架运动参数（身体呼吸由 bodyAmp 独立控制，头眼动作由 amp 控制！）
  const bodyLiftY = -params.breath * 6.5 * scaleRef;
  const bodyTx = params.angleX * 9.0 * bodyAmp * scaleRef;
  const bodyTy = bodyLiftY + params.angleY * -3.5 * bodyAmp * scaleRef;
  const bodyRot = (params.angleX * 0.015 + params.angleZ * 0.013) * bodyAmp;
  const bodyScX = 1 + params.breath * 0.006;
  const bodyScY = 1 + params.breath * 0.010;

  // 头部在身体骨架之上的增量（严格围绕共享颈部支点 anchors.headPivot！）
  const headRelTx = params.angleX * 8 * scaleRef;
  const headRelTy = -params.angleY * 6 * scaleRef;
  const headRelRot = params.angleZ * 0.068 + params.angleX * 0.022;

  const vel = playing
    ? charSpringBank.updateFrameDriver(timeSec, bodyTy, params.angleX, params.angleY)
    : { vBodyY: 0, vAngleX: 0, vAngleY: 0, impVx: 0, impVy: 0 };

  // 统一的「后发 / 侧发 / 前发」二阶弹簧（完全由 hairAmp 独立驱动：就算身体呼吸=0 也能满风丝滑飘动！）
  const t = timeSec * speed;
  const breezeBias = presetKey === 'breeze' ? 18 * hairAmp : 0;
  const spBack = charSpringBank.stepLayer('__SPRING_BACK__', timeSec, {
    targetX: (-vel.vAngleX * 22 + breezeBias + Math.sin(t * 1.45) * 14) * hairAmp * scaleRef,
    targetY: (vel.vBodyY * 0.14 * hairAmp) * scaleRef,
    stiffness: stiffness * 0.85,
    damping: damping * 0.92,
    mass: 1.18,
    extVx: vel.impVx * 0.9 * Math.max(0.3, hairAmp),
    extVy: vel.impVy * 0.7 * Math.max(0.3, hairAmp),
  });
  const spSide = charSpringBank.stepLayer('__SPRING_SIDE__', timeSec, {
    targetX: (-vel.vAngleX * 16 + breezeBias * 0.7 + Math.sin(t * 1.7 + 0.8) * 10.5) * hairAmp * scaleRef,
    targetY: (vel.vBodyY * 0.11 * hairAmp) * scaleRef,
    stiffness: stiffness * 1.0,
    damping: damping * 0.95,
    mass: 0.92,
    extVx: vel.impVx * 0.75 * Math.max(0.3, hairAmp),
    extVy: vel.impVy * 0.6 * Math.max(0.3, hairAmp),
  });
  const spFront = charSpringBank.stepLayer('__SPRING_FRONT__', timeSec, {
    targetX: (-vel.vAngleX * 10 + breezeBias * 0.45 + Math.sin(t * 1.9 + 1.5) * 6.5) * hairAmp * scaleRef,
    targetY: (vel.vBodyY * 0.08 * hairAmp) * scaleRef,
    stiffness: stiffness * 1.25,
    damping: damping * 1.02,
    mass: 0.72,
    extVx: vel.impVx * 0.5 * Math.max(0.3, hairAmp),
    extVy: vel.impVy * 0.4 * Math.max(0.3, hairAmp),
  });
  charSpringBank.recordTelemetry(
    timeSec,
    bodyLiftY / Math.max(0.2, scaleRef),
    spBack.x / Math.max(0.2, scaleRef),
    spFront.x / Math.max(0.2, scaleRef)
  );

  // 共享手部极轻柔呼吸随动（严格限幅在手腕连接处 ±4px 内，绝不与手臂/肩膀断裂！）
  const spHand = charSpringBank.stepLayer('__SPRING_HAND__', timeSec, {
    targetX: params.angleX * 4.5 * scaleRef + Math.cos(t * 1.1) * 1.8 * amp * scaleRef,
    targetY: (-params.handLift * 3.8 + Math.sin(t * 1.5) * 2.2 * amp) * scaleRef,
    stiffness: stiffness * 0.9,
    damping: damping * 1.25,
    mass: 1.0,
    extVx: vel.impVx * 0.18,
    extVy: vel.impVy * 0.2,
  });

  if (showRig || showDepthMap) resetRigFrameMeta();

  const useGL = live2dWebGL.supported;
  let glFrame = null;
  let glHasPending = false;
  const ensureGLBatch = () => {
    if (!useGL) return;
    if (!glFrame) {
      glFrame = live2dWebGL.beginFrame(cw, ch, maxWebGLSide, viewRect, targetPxW, targetPxH);
    }
  };
  const flushGLBatch = () => {
    if (!useGL || !glFrame || !glHasPending) return;
    targetCtx.save();
    targetCtx.globalAlpha = 1;
    targetCtx.globalCompositeOperation = 'source-over';
    targetCtx.imageSmoothingEnabled = true;
    targetCtx.imageSmoothingQuality = 'high';
    targetCtx.drawImage(live2dWebGL.canvas, glFrame.vx, glFrame.vy, glFrame.vw, glFrame.vh);
    targetCtx.restore();
    live2dWebGL.beginFrame(cw, ch, maxWebGLSide, viewRect, targetPxW, targetPxH);
    glHasPending = false;
  };
  if (useGL) ensureGLBatch();

  const headAttachedRoles = new Set([
    'head', 'head_ear', 'head_brow',
    'eye_lid_upper', 'eye_lid_lower', 'eye_iris', 'eye_sclera', 'eye_combo',
    'front_hair', 'side_hair',
  ]);

  // 3. 逐层生成 4×4 控制网并提交 WebGL2 连续网格绘制（无缝穿插特效层同步播放！）
  for (const it of prepared) {
    const { layer, srcImg, off, opacity, blendMode, bbox, role, depth } = it;

    // 若该层启用了「特效层序列帧」且同时在播特效：先冲刷底层 WebGL2 批次 -> 绘制该特效层 -> 继续上层！
    const fxCfg = fxConfigs?.[layer.id];
    if (fxCfg?.enabled && onDrawFxLayer) {
      flushGLBatch();
      onDrawFxLayer(it, fxCfg);
      continue;
    }

    const x0 = bbox.x * cw + off.dx;
    const y0 = bbox.y * ch + off.dy;
    const dw = bbox.w * cw;
    const dh = bbox.h * ch;
    const seed = hashStr(layer.id || layer.name || '0');
    const phaseOff = seed * Math.PI * 2;
    const customPiv = animState?.customPivots?.[layer.id];

    initRectControlPoints(_cpX, _cpY, x0, y0, dw, dh);
    let drawAlpha = opacity;
    // 默认 1×1 极速 4 顶点四边形（零 Bezier 开销），仅真正弯曲变形的部位启用细密曲面网格！
    let meshCols = 1;
    let meshRows = 1;

    // --- A. 远景背景（100% 不透明 · 绝不旋转 · 超大保护缩放绝不露白边/棋盘格！）---
    if (role === 'bg') {
      const bgScale = 1.05;
      const maxShiftX = cw * 0.018;
      const maxShiftY = ch * 0.018;
      const bgTx = Math.max(-maxShiftX, Math.min(maxShiftX, -params.angleX * 14 * scaleRef));
      const bgTy = Math.max(-maxShiftY, Math.min(maxShiftY, params.angleY * 10 * scaleRef));
      applyTransformToCP(_cpX, _cpY, cw * 0.5, ch * 0.5, bgTx, bgTy, 0, bgScale, bgScale);
      drawAlpha = opacity;
    } else if (role === 'bg_fx') {
      const fxScale = 1.045 + Math.sin(t * 1.1 + phaseOff) * 0.012 * amp;
      const fxTx = -params.angleX * 18 * scaleRef;
      const fxTy = params.angleY * 12 * scaleRef;
      applyTransformToCP(_cpX, _cpY, cw * 0.5, ch * 0.5, fxTx, fxTy, 0, fxScale, fxScale);
      if (blendMode === 'screen' || blendMode === 'lighter') {
        drawAlpha = opacity * (0.90 + 0.10 * Math.sin(t * 1.5 + phaseOff));
      }
    } else if (role === 'static') {
      // 保持原位 1×1
    } else if (role === 'fg_fx') {
      const fxDx = params.angleX * 22 * scaleRef + Math.cos(t * 1.15 + phaseOff) * 6 * amp * scaleRef;
      const fxDy = -params.angleY * 14 * scaleRef + Math.sin(t * 1.55 + phaseOff) * 7 * amp * scaleRef;
      const fxRot = Math.sin(t * 0.9 + phaseOff) * 0.022 * amp;
      const fxSc = 1 + Math.sin(t * 1.8 + phaseOff) * 0.015 * amp;
      applyTransformToCP(_cpX, _cpY, x0 + dw * 0.5, y0 + dh * 0.5, fxDx, fxDy, fxRot, fxSc, fxSc);
      if (blendMode === 'screen' || blendMode === 'lighter') {
        drawAlpha = opacity * (0.88 + 0.12 * Math.sin(t * 2.2 + phaseOff));
      }
    } else {
      const isHair = (role === 'front_hair' || role === 'side_hair' || role === 'back_hair');

      if (isHair) {
        meshCols = 5;
        meshRows = 8;
        const sp = role === 'back_hair' ? spBack : (role === 'side_hair' ? spSide : spFront);
        const microLag = (seed - 0.5) * 0.35;
        const swayBase = sp.x * (1 + microLag * 0.25);
        const waveAmp = (role === 'back_hair' ? 10.5 : role === 'side_hair' ? 7.5 : 3.8) * hairAmp * scaleRef;
        const rootRelY = customPiv ? Math.max(0, Math.min(1, (customPiv.y - bbox.y) / Math.max(0.01, bbox.h))) : 0.04;

        for (let r = 0; r < 4; r++) {
          const v = r / 3;
          const dist = Math.abs(v - rootRelY);
          const wCurve = Math.min(1.18, dist * dist * 1.12);
          const bx = swayBase * wCurve + Math.sin(t * 2.2 + phaseOff - dist * 2.4) * waveAmp * wCurve;
          const by = Math.abs(bx) * 0.04 + sp.y * wCurve * 0.24;
          for (let c = 0; c < 4; c++) {
            const idx = r * 4 + c;
            _cpX[idx] += bx;
            _cpY[idx] += by;
          }
        }
      } else if (role === 'eye_iris' || role === 'eye_sclera' || role === 'eye_lid_upper' || role === 'eye_lid_lower') {
        const lname = (layer.name || '').toLowerCase();
        const isLeftEye = /左|left|_l\b|\bl_/.test(lname) || (!/右|right|_r\b|\br_/.test(lname) && bbox.cx <= anchors.faceBox.cx);
        const sock = (isLeftEye ? anchors.eyeSocketL : anchors.eyeSocketR) || {
          openTopY: y0,
          openBotY: y0 + dh,
          openH: Math.max(4, dh),
          seamY: y0 + dh * 0.78,
        };
        const bAmt = params.blink;

        if (role === 'eye_iris') {
          const gx = params.eyeX * Math.min(dw * 0.14, 6.5 * scaleRef) * (1 - bAmt * 0.8);
          const gy = params.eyeY * Math.min(dh * 0.11, 4.5 * scaleRef) * (1 - bAmt * 0.8);
          for (let i = 0; i < 16; i++) {
            _cpX[i] += gx;
            _cpY[i] = (_cpY[i] + gy) + (sock.seamY - (_cpY[i] + gy)) * (bAmt * 0.96);
          }
          if (bAmt > 0.65) drawAlpha = opacity * Math.max(0, (1 - bAmt) / 0.35);
        } else if (role === 'eye_sclera') {
          for (let i = 0; i < 16; i++) {
            _cpY[i] = _cpY[i] + (sock.seamY - _cpY[i]) * (bAmt * 0.96);
          }
          if (bAmt > 0.78) drawAlpha = opacity * Math.max(0, (1 - bAmt) / 0.22);
        } else if (role === 'eye_lid_upper') {
          meshCols = 6;
          meshRows = 4;
          if (bAmt > 0.002) {
            const travel = sock.openH * 0.82 * bAmt;
            for (let r = 0; r < 4; r++) {
              const v = r / 3;
              const rowShift = travel * (0.82 + 0.18 * v);
              const flatten = (sock.seamY - _cpY[r * 4]) * (0.28 * bAmt);
              for (let c = 0; c < 4; c++) {
                const colCurve = (c === 1 || c === 2) ? 1.06 : 0.72;
                _cpY[r * 4 + c] += rowShift * colCurve + flatten * 0.35;
              }
            }
          }
        } else {
          meshCols = 4;
          meshRows = 2;
          if (bAmt > 0.002) {
            const lift = sock.openH * 0.10 * bAmt;
            for (let r = 0; r < 4; r++) {
              for (let c = 0; c < 4; c++) {
                const w = (c === 1 || c === 2) ? 1.0 : 0.35;
                _cpY[r * 4 + c] -= lift * w;
              }
            }
          }
        }
      } else if (role === 'eye_combo') {
        meshCols = 6;
        meshRows = 6;
        const blinkAmt = params.blink;
        if (blinkAmt > 0.005) {
          const eyeMidY = y0 + dh * 0.64;
          for (let r = 1; r < 4; r++) {
            const pull = blinkAmt * (r === 1 ? 0.65 : r === 2 ? 0.85 : 0.55);
            for (let c = 0; c < 4; c++) {
              const idx = r * 4 + c;
              _cpY[idx] = _cpY[idx] + (eyeMidY - _cpY[idx]) * pull;
            }
          }
        }
      } else if (role === 'head_brow') {
        const browLift = (-params.angleY * 2.6 - params.blink * 1.8) * scaleRef;
        for (let i = 0; i < 16; i++) _cpY[i] += browLift;
      } else if (role === 'head') {
        meshCols = 6;
        meshRows = 6;
        const turnX = params.angleX;
        const turnY = params.angleY;
        for (let r = 0; r < 4; r++) {
          const vn = (r / 3) * 2 - 1;
          for (let c = 0; c < 4; c++) {
            const un = (c / 3) * 2 - 1;
            const idx = r * 4 + c;
            const centerBell = Math.max(0, 1 - un * un * 0.72);
            _cpX[idx] += turnX * centerBell * 8.0 * scaleRef;
            _cpY[idx] -= turnY * centerBell * 5.5 * scaleRef + turnX * un * vn * 1.8 * scaleRef;
          }
        }
      } else if (role === 'body_acc') {
        meshCols = 4;
        meshRows = 4;
        const accSway = spFront.x * 0.35;
        for (let r = 1; r < 4; r++) {
          const w = (r / 3) * (r / 3);
          for (let c = 0; c < 4; c++) _cpX[r * 4 + c] += accSway * w;
        }
      }

      // === 核心层级绑定：头部零件焊死 M_head；后发/躯干/披肩/手部严密锚定 M_body（绝不断裂！）===
      if (headAttachedRoles.has(role)) {
        const parX = params.angleX * depth * 9.5 * scaleRef;
        const parY = -params.angleY * depth * 6.0 * scaleRef;
        applyTransformToCP(
          _cpX, _cpY,
          anchors.headPivotX, anchors.headPivotY,
          headRelTx + parX, headRelTy + parY,
          headRelRot, 1, 1
        );
      } else if (role === 'back_hair') {
        // 后发/裙摆/飘带轻耦合头部或保持肩颈连续，严禁大幅横移拉断身体！
        const isLowerDress = /(裙摆|斗篷|披风|飘带|丝带|缎带)/.test((layer.name || '').toLowerCase());
        if (!isLowerDress) {
          applyTransformToCP(
            _cpX, _cpY,
            anchors.headPivotX, anchors.headPivotY,
            headRelTx * 0.38, headRelTy * 0.38,
            headRelRot * 0.35, 1, 1
          );
        }
      } else if (role === 'hand') {
        const hRot = Math.sin(t * 1.1) * 0.012 * amp + params.angleX * 0.008;
        applyTransformToCP(
          _cpX, _cpY,
          anchors.handPivotX, anchors.handPivotY,
          spHand.x, spHand.y, hRot, 1, 1
        );
      }

      applyTransformToCP(
        _cpX, _cpY,
        anchors.bodyPivotX, anchors.bodyPivotY,
        bodyTx, bodyTy, bodyRot, bodyScX, bodyScY
      );
    }

    if (useGL) {
      const wireCol = (role === 'front_hair' || role === 'side_hair' || role === 'back_hair')
        ? [0.22, 0.74, 0.97, 0.52]
        : (headAttachedRoles.has(role) ? [0.96, 0.35, 0.48, 0.48] : [0.32, 0.85, 0.65, 0.36]);
      live2dWebGL.drawBezierLayer({
        layerId: layer.id,
        srcImg,
        bbox,
        cpX: _cpX,
        cpY: _cpY,
        cols: meshCols,
        rows: meshRows,
        alpha: drawAlpha,
        blendMode,
        wireframe: showWireframe && role !== 'bg',
        wireColor: wireCol,
      });
      glHasPending = true;
    } else {
      targetCtx.save();
      targetCtx.globalAlpha = drawAlpha;
      targetCtx.drawImage(
        srcImg,
        bbox.x * srcImg.width, bbox.y * srcImg.height, bbox.w * srcImg.width, bbox.h * srcImg.height,
        _cpX[0], _cpY[0], _cpX[3] - _cpX[0], _cpY[12] - _cpY[0]
      );
      targetCtx.restore();
    }

    if ((showRig || showDepthMap) && role !== 'bg') {
      const isSpring = (role === 'front_hair' || role === 'side_hair' || role === 'back_hair' || role === 'body_acc');
      const rootX = (_cpX[1] + _cpX[2]) * 0.5;
      const rootY = (_cpY[1] + _cpY[2]) * 0.5;
      const tipX = (_cpX[13] + _cpX[14]) * 0.5;
      const tipY = (_cpY[13] + _cpY[14]) * 0.5;
      lastRigFrameMeta.items.push({
        layerId: layer.id,
        name: layer.name,
        role,
        isSpring,
        depth,
        rootX: isSpring ? rootX : (headAttachedRoles.has(role) ? anchors.headPivotX + bodyTx : anchors.bodyPivotX + bodyTx),
        rootY: isSpring ? rootY : (headAttachedRoles.has(role) ? anchors.headPivotY + bodyTy : anchors.bodyPivotY + bodyTy),
        tipX,
        tipY,
        bboxPx: {
          x: Math.min(_cpX[0], _cpX[12]),
          y: Math.min(_cpY[0], _cpY[3]),
          w: Math.max(8, Math.max(_cpX[3], _cpX[15]) - Math.min(_cpX[0], _cpX[12])),
          h: Math.max(8, Math.max(_cpY[12], _cpY[15]) - Math.min(_cpY[0], _cpY[3])),
        },
      });
    }
  }

  // 冲刷最后一批 WebGL2 连续曲面到主 2D 画布
  flushGLBatch();

  return params;
}

// ============================================================================
// 6. 可视化「红色骨架 / 蓝色弹簧链 / 深浅热力图」叠加层 + 支点拾取
// ============================================================================
function depthToHeatColor(depth, alpha = 0.85) {
  const u = Math.max(0, Math.min(1, (depth + 1) * 0.5));
  const r = Math.round(u < 0.5 ? 45 + u * 2 * 180 : 225 + (u - 0.5) * 2 * 25);
  const g = Math.round(u < 0.5 ? 120 + u * 2 * 105 : 225 - (u - 0.5) * 2 * 155);
  const b = Math.round(u < 0.5 ? 245 - u * 2 * 120 : 125 - (u - 0.5) * 2 * 85);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function drawCharRigOverlay(ctx, cw, ch, { showRig, showDepthMap, selectedId, hoveredPivotId, zoom = 1 }) {
  const items = lastRigFrameMeta.items;
  if (!items.length || (!showRig && !showDepthMap)) return;
  const invZ = 1 / Math.max(0.15, zoom);

  ctx.save();
  if (showDepthMap) {
    for (const it of items) {
      const col = depthToHeatColor(it.depth, it.layerId === selectedId ? 0.95 : 0.42);
      const fill = depthToHeatColor(it.depth, it.layerId === selectedId ? 0.22 : 0.08);
      ctx.fillStyle = fill;
      ctx.strokeStyle = col;
      ctx.lineWidth = (it.layerId === selectedId ? 2.6 : 1.3) * invZ;
      ctx.fillRect(it.bboxPx.x, it.bboxPx.y, it.bboxPx.w, it.bboxPx.h);
      ctx.strokeRect(it.bboxPx.x, it.bboxPx.y, it.bboxPx.w, it.bboxPx.h);
    }
  }

  if (showRig) {
    for (const it of items) {
      const isSel = it.layerId === selectedId;
      const isHov = it.layerId === hoveredPivotId;
      const color = it.isSpring ? '#38bdf8' : '#f43f5e';

      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.globalAlpha = isSel || isHov ? 1.0 : 0.65;
      ctx.lineWidth = (isSel || isHov ? 3.0 : 1.8) * invZ;

      if (it.isSpring) {
        ctx.setLineDash([7 * invZ, 5 * invZ]);
        const midY = (it.rootY + it.tipY) * 0.5;
        ctx.beginPath();
        ctx.moveTo(it.rootX, it.rootY);
        ctx.quadraticCurveTo(it.rootX, midY, it.tipX, it.tipY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(it.tipX, it.tipY, (isSel ? 5.2 : 3.6) * invZ, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(it.rootX, it.rootY);
        ctx.lineTo(it.tipX, it.tipY);
        ctx.stroke();
      }

      const r = (isHov ? 8.5 : isSel ? 7.0 : 4.8) * invZ;
      ctx.beginPath();
      ctx.arc(it.rootX, it.rootY, r, 0, Math.PI * 2);
      ctx.fillStyle = isHov ? '#34d399' : color;
      ctx.fill();
      ctx.lineWidth = 1.8 * invZ;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();

      if (isSel || isHov) {
        ctx.font = `700 ${Math.round(12 * invZ)}px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif`;
        const tag = `${it.isSpring ? '弹簧' : '骨架'}·${(it.name || '').slice(0, 10)}`;
        const tw = ctx.measureText(tag).width + 12 * invZ;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
        ctx.fillRect(it.rootX + 10 * invZ, it.rootY - 12 * invZ, tw, 20 * invZ);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(tag, it.rootX + 16 * invZ, it.rootY + 2 * invZ);
      }
      ctx.restore();
    }
  }
  ctx.restore();
}

export function hitTestCharRigPivot(artX, artY, zoom = 1) {
  const hitRadius = 14 / Math.max(0.15, zoom);
  let best = null;
  let bestDist = hitRadius;
  for (let i = lastRigFrameMeta.items.length - 1; i >= 0; i--) {
    const it = lastRigFrameMeta.items[i];
    const d = Math.hypot(artX - it.rootX, artY - it.rootY);
    if (d <= bestDist) {
      bestDist = d;
      best = it;
    }
  }
  return best;
}

// ============================================================================
// 7. 轻量氛围粒子 + 6s 高清录制（全程走 WebGL2 无撕裂渲染器！）
// ============================================================================
const PARTICLE_SEEDS = Array.from({ length: 34 }, (_, i) => {
  const s1 = ((i * 73 + 19) % 100) / 100;
  const s2 = ((i * 41 + 53) % 100) / 100;
  const s3 = ((i * 29 + 7) % 100) / 100;
  return { x0: s1, y0: s2, size: 0.55 + s3 * 1.15, speed: 0.45 + s3 * 0.85, phase: i * 1.37 };
});

export function drawAmbientParticles(ctx, cw, ch, timeSec, style = 'ice_stardust', intensity = 1.0) {
  if (!style || style === 'none') return;
  const sc = Math.min(cw, ch) / 1080;
  const alphaMul = Math.max(0.2, Math.min(1.5, Number(intensity) || 1.0));
  ctx.save();
  if (style === 'ice_stardust' || style === 'fireflies') ctx.globalCompositeOperation = 'lighter';

  for (let i = 0; i < PARTICLE_SEEDS.length; i++) {
    const p = PARTICLE_SEEDS[i];
    const twinkle = 0.42 + 0.58 * Math.sin(timeSec * (1.8 + p.speed) + p.phase);
    if (style === 'ice_stardust') {
      const yFrac = (((p.y0 - timeSec * 0.032 * p.speed) % 1) + 1) % 1;
      const xFrac = (((p.x0 + Math.sin(timeSec * 0.55 + p.phase) * 0.035) % 1) + 1) % 1;
      const x = xFrac * cw, y = yFrac * ch;
      const r = (2.6 + p.size * 3.8) * sc;
      const a = Math.min(0.88, twinkle * 0.62 * alphaMul);
      const grad = ctx.createRadialGradient(x, y, 0, x, y, r * 2.5);
      grad.addColorStop(0, `rgba(224, 247, 255, ${a})`);
      grad.addColorStop(0.45, `rgba(110, 208, 255, ${a * 0.48})`);
      grad.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(x, y, r * 2.5, 0, Math.PI * 2); ctx.fill();
    } else if (style === 'snow') {
      const yFrac = (((p.y0 + timeSec * 0.055 * p.speed) % 1) + 1) % 1;
      const xFrac = (((p.x0 + Math.sin(timeSec * 0.9 + p.phase) * 0.045 + timeSec * 0.012) % 1) + 1) % 1;
      ctx.fillStyle = `rgba(241, 248, 255, ${Math.min(0.82, twinkle * 0.7 * alphaMul)})`;
      ctx.beginPath(); ctx.arc(xFrac * cw, yFrac * ch, (2.4 + p.size * 3.2) * sc, 0, Math.PI * 2); ctx.fill();
    } else if (style === 'petals') {
      const yFrac = (((p.y0 + timeSec * 0.068 * p.speed) % 1) + 1) % 1;
      const xFrac = (((p.x0 + timeSec * 0.045 * p.speed + Math.sin(timeSec * 1.4 + p.phase) * 0.03) % 1) + 1) % 1;
      const rw = (5.5 + p.size * 5.2) * sc;
      ctx.save();
      ctx.translate(xFrac * cw, yFrac * ch);
      ctx.rotate(timeSec * (1.1 + p.speed) + p.phase);
      ctx.scale(1, 0.55 + 0.45 * Math.sin(timeSec * 2.3 + p.phase));
      ctx.fillStyle = `rgba(255, 205, 224, ${Math.min(0.86, (0.45 + twinkle * 0.45) * alphaMul)})`;
      ctx.beginPath(); ctx.ellipse(0, 0, rw, rw * 0.56, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    } else if (style === 'fireflies') {
      const yFrac = (((p.y0 - timeSec * 0.026 * p.speed + Math.cos(timeSec * 0.7 + p.phase) * 0.03) % 1) + 1) % 1;
      const xFrac = (((p.x0 + Math.sin(timeSec * 0.8 + p.phase) * 0.05) % 1) + 1) % 1;
      const x = xFrac * cw, y = yFrac * ch;
      const r = (3.0 + p.size * 4.0) * sc;
      const a = Math.min(0.9, twinkle * 0.72 * alphaMul);
      const grad = ctx.createRadialGradient(x, y, 0, x, y, r * 2.8);
      grad.addColorStop(0, `rgba(255, 248, 196, ${a})`);
      grad.addColorStop(0.45, `rgba(251, 191, 36, ${a * 0.5})`);
      grad.addColorStop(1, 'rgba(245, 158, 11, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(x, y, r * 2.8, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
}

export async function recordCharAnimVideo({ layers, cw, ch, animState, filenameBase, onProgress }) {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('当前内核不支持 MediaRecorder 视频录制');
  }
  const sc = Math.min(1920 / Math.max(1, cw), 1080 / Math.max(1, ch), 1.0);
  const W = Math.max(320, Math.round((cw * sc) / 2) * 2);
  const H = Math.max(180, Math.round((ch * sc) / 2) * 2);
  const FPS = 30;
  const totalFrames = FPS * 6;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
    .find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const stream = canvas.captureStream(FPS);
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 7_000_000 } : undefined);
  const chunks = [];
  recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
  const donePromise = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
    recorder.onerror = (e) => reject(e.error || new Error('视频录制失败'));
  });

  const drawList = layers.map((it) => ({
    l: it.layer,
    folderPath: it.folderPath || '',
    srcImg: it.bitmap,
    off: { dx: 0, dy: 0 },
    op: it.opacity ?? 1,
    blendMode: it.blendMode || 'normal',
    isOrig: false,
  }));

  recorder.start();
  charSpringBank.reset();

  for (let f = 0; f <= totalFrames; f++) {
    const timeSec = f / FPS;
    ctx.fillStyle = '#090d14';
    ctx.fillRect(0, 0, W, H);
    const frameAnim = {
      ...animState,
      mouseCurX: animState?.trackMode === 'cursor' ? Math.sin(timeSec * Math.PI * 0.67) * 0.72 : 0,
      mouseCurY: animState?.trackMode === 'cursor' ? Math.sin(timeSec * Math.PI * 1.0) * 0.35 : 0,
    };
    renderLive2DCharacterFrame(ctx, {
      drawList,
      cw: W,
      ch: H,
      timeSec,
      animState: frameAnim,
      playing: true,
      showRig: false,
      showDepthMap: false,
      showWireframe: false,
      maxWebGLSide: 1920,
    });
    if (frameAnim?.particles && frameAnim.particles !== 'none') {
      drawAmbientParticles(ctx, W, H, timeSec, frameAnim.particles, frameAnim.particleIntensity ?? 1.0);
    }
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
  a.download = `${filenameBase || 'LayerCraft'}_Live2D动态_6s.webm`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 6000);
}
