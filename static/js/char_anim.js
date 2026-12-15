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
import { live2dWebGL } from './live2d_webgl.js?v=9.11';
import {
  drawSpineBoneDiamond,
  drawSpineControlIcon,
  evaluateSpineRigPose,
  skinMeshToFloat32,
} from './spine_rig_engine.js?v=9.11';

export const CHAR_ROLE_LABELS = {
  auto: '自动识别',
  bg: '远景背景（100% 不透明无旋转）',
  bg_fx: '背景光效/星云（柔缓不露边）',
  back_hair: '后发/长发（发根焊死·发梢飘动）',
  body: '躯干/主身（主骨架呼吸）',
  body_cloth: '礼服/裙摆/斗篷（上身焊死·下摆微动）',
  body_acc: '飘带/丝带/吊坠（接缝焊死·末端轻摆）',
  hand: '前景手/手臂（手腕焊死·指尖呼吸）',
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

  // 5. 前景独立特效（光团 / 飞舞蝴蝶 / 白羽 / 冰锥 / 特效；严格排除服饰上的「蝴蝶结」！）
  if (isAdditive || /(前景.*冰|冰锥|冰晶|光团|流光轨迹|蝴蝶(?!结)|白羽|羽毛|花瓣|星尘|特效|crystal|butterfly|feather|spark)/.test(name)) {
    return 'fg_fx';
  }

  // 6. 眉毛 / 耳朵 / 纯头饰（发箍/皇冠；严禁误伤同时带「前发/刘海/碎发/后发/垂发」的真头发层，注意「左侧发带结」不是侧发！）
  if (/(眉毛|眉影|eyebrow|brow)/.test(name) && !/(眉心)/.test(name)) return 'head_brow';
  if (/(左耳|右耳|耳饰|耳挂|ear)/.test(name)) return 'head_ear';
  const hasHairWord = /(前发|刘海|碎发|呆毛|后发|长发|垂发|侧发(?!带)|鬓角|马尾|发尾|hair|bang)/.test(name);
  if (!hasHairWord && /(发箍|头箍|头冠|皇冠|王冠|发冠|发卡|发夹|headband|tiara|crown)/.test(name)) return 'head';

  // 7. 头发 / 飘带 / 服饰精细分流（丝带/飘带归属 body_acc，裙摆/礼服归属 body_cloth，绝不和后发混在一起！）
  if (/(披肩|肩毛|护肩|袖|上身|衣领|衣袖)/.test(name)) return 'body';
  if (/(前发|刘海|碎发|呆毛|bang|front.?hair|ahoge)/.test(name)) return 'front_hair';
  if (/(左垂发|右垂发|右垂细发|颊边垂发|侧发(?!带)|鬓角|side.?hair)/.test(name)) return 'side_hair';
  if (/(飘带|丝带|缎带|飘尾|沙漏|胸针|吊坠|项链|蝴蝶结|ribbon)/.test(name)) return 'body_acc';
  if (/(裙摆|礼服|长裙|裙|斗篷|披风|cape|cloak|skirt|dress)/.test(name)) return 'body_cloth';
  if (/(后发|长发|马尾|双马尾|发尾|back.?hair|hair)/.test(name)) return 'back_hair';

  // 8. 头部主体 / 脸 / 头冠 / 眉心吊坠
  if (/(头|脸|光头|脖|嘴|鼻|皇冠|王冠|头冠|发箍|发饰|发带|眉心|冰挂饰|head|face|crown|tiara)/.test(name)) {
    return 'head';
  }

  // 9. 其余默认归属躯干主骨架
  return 'body';
}

export function computeLayerDepthScore(role, zNorm) {
  const roleBias = {
    bg: -1.0,
    bg_fx: -0.8,
    back_hair: -0.45,
    body: -0.05,
    body_cloth: -0.02,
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
// 4. 通用解剖轮廓识别 + 相邻层像素接触区自动焊接（全图通用零断裂核心！）
// ============================================================================
const _ALPHA128_CACHE = new WeakMap();
const _SEAM_WELD_CACHE = new WeakMap();
let _mask128Canvas = null;
let _mask128Ctx = null;

function _getAlphaMask128(srcImg) {
  if (!srcImg || !srcImg.width || !srcImg.height) return null;
  const hit = _ALPHA128_CACHE.get(srcImg);
  if (hit) return hit;
  if (!_mask128Canvas) {
    _mask128Canvas = document.createElement('canvas');
    _mask128Canvas.width = 128;
    _mask128Canvas.height = 128;
    _mask128Ctx = _mask128Canvas.getContext('2d', { willReadFrequently: true });
  }
  _mask128Ctx.clearRect(0, 0, 128, 128);
  _mask128Ctx.drawImage(srcImg, 0, 0, 128, 128);
  const d = _mask128Ctx.getImageData(0, 0, 128, 128).data;
  const mask = new Uint8Array(128 * 128);
  for (let i = 0; i < 128 * 128; i++) mask[i] = d[i * 4 + 3];
  _ALPHA128_CACHE.set(srcImg, mask);
  return mask;
}

function _combineAlphaMasks(list) {
  const out = new Uint8Array(128 * 128);
  let hasAny = false;
  for (const m of list) {
    if (!m) continue;
    hasAny = true;
    for (let i = 0; i < out.length; i++) {
      if (m[i] > out[i]) out[i] = m[i];
    }
  }
  return hasAny ? out : null;
}

function _dilateMask128(mask, rad = 2) {
  const out = new Uint8Array(128 * 128);
  for (let y = 0; y < 128; y++) {
    const y0 = Math.max(0, y - rad);
    const y1 = Math.min(127, y + rad);
    for (let x = 0; x < 128; x++) {
      if (mask[y * 128 + x] < 28) continue;
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(127, x + rad);
      for (let yy = y0; yy <= y1; yy++) {
        const ro = yy * 128;
        for (let xx = x0; xx <= x1; xx++) out[ro + xx] = 255;
      }
    }
  }
  return out;
}

/**
 * 通用头层轮廓分析：沿垂直方向扫描水平不透明宽度曲线，自动定位真脖颈窄腰、真下巴、
 * 真双眼高度，并与躯干层求像素交集定位真领口焊接线（兼容「纯头层」与「头+脖+裸胸」合层！）
 */
function _analyzeHeadSilhouette(headMask, bodyMask) {
  if (!headMask) return null;
  const G = 128;
  let yTop = G, yBot = -1;
  const rowW = new Float32Array(G);
  const rowCx = new Float32Array(G);
  let totalCx = 0, totalCnt = 0;
  for (let y = 0; y < G; y++) {
    let xMin = G, xMax = -1, sx = 0, sc = 0;
    const ro = y * G;
    for (let x = 0; x < G; x++) {
      if (headMask[ro + x] >= 32) {
        if (x < xMin) xMin = x;
        if (x > xMax) xMax = x;
        sx += x; sc++;
      }
    }
    if (sc > 0) {
      if (y < yTop) yTop = y;
      if (y > yBot) yBot = y;
      rowW[y] = xMax - xMin + 1;
      rowCx[y] = sx / sc;
      totalCx += sx; totalCnt += sc;
    }
  }
  if (yBot <= yTop + 4 || totalCnt < 16) return null;
  const fallbackCx = totalCx / totalCnt;
  for (let y = 0; y < G; y++) if (rowW[y] === 0) rowCx[y] = fallbackCx;

  // 5 邻域平滑宽度曲线
  const sw = new Float32Array(G);
  for (let y = yTop; y <= yBot; y++) {
    let acc = 0, c = 0;
    for (let k = -2; k <= 2; k++) {
      const yy = Math.max(yTop, Math.min(yBot, y + k));
      acc += rowW[yy]; c++;
    }
    sw[y] = acc / c;
  }

  const h = Math.max(1, yBot - yTop);
  const skullEnd = Math.min(yBot, yTop + Math.round(h * 0.56));
  let skullPeakY = yTop;
  for (let y = yTop; y <= skullEnd; y++) {
    if (sw[y] > sw[skullPeakY]) skullPeakY = y;
  }
  const skullMaxW = Math.max(4, sw[skullPeakY]);

  const searchStart = Math.max(skullPeakY + 2, yTop + Math.round(h * 0.36));
  const searchEnd = Math.min(yBot, yTop + Math.round(h * 0.90));
  let neckY = Math.min(yBot, yTop + Math.round(h * 0.82));
  let neckW = skullMaxW;
  if (searchEnd > searchStart + 1) {
    neckY = searchStart;
    neckW = sw[searchStart];
    for (let y = searchStart + 1; y <= searchEnd; y++) {
      if (sw[y] < neckW) {
        neckW = sw[y];
        neckY = y;
      }
    }
  }

  // 与躯干/衣领求真实像素重叠：只要头层下缘和躯干层有重叠，就把重叠线及以下 100% 焊死在躯干上！
  let overlapTopY = -1;
  let overlapSumY = 0;
  let overlapCnt = 0;
  if (bodyMask) {
    const bodyDil = _dilateMask128(bodyMask, 2);
    for (let y = Math.max(yTop, skullPeakY + 2); y <= yBot; y++) {
      const ro = y * G;
      for (let x = 0; x < G; x++) {
        if (headMask[ro + x] >= 28 && bodyDil[ro + x] >= 28) {
          if (overlapTopY < 0) overlapTopY = y;
          overlapSumY += y;
          overlapCnt++;
        }
      }
    }
  }

  let belowMaxW = neckW;
  for (let y = neckY; y <= yBot; y++) if (sw[y] > belowMaxW) belowMaxW = sw[y];
  const hasChestFlare = (belowMaxW > neckW * 1.16) && ((yBot - neckY) > h * 0.14);
  const hasChestSeam = (overlapCnt >= 10) || hasChestFlare;

  const chinY = Math.round(skullPeakY + (neckY - skullPeakY) * 0.76);
  const skullH = Math.max(6, chinY - yTop);
  const eyeY = Math.max(yTop + 2, Math.min(chinY - 2, Math.round(yTop + skullH * 0.50)));
  const eyeCx = rowCx[eyeY];
  const eyeSpanW = Math.max(6, sw[eyeY]);

  let collarY = yBot;
  if (overlapCnt >= 10) {
    const overlapMeanY = overlapSumY / overlapCnt;
    collarY = Math.max(neckY + 1, Math.round(overlapTopY * 0.45 + overlapMeanY * 0.55));
  } else if (hasChestFlare) {
    collarY = Math.min(yBot, neckY + Math.max(3, Math.round((yBot - neckY) * 0.35)));
  }

  return {
    yTopNorm: yTop / G,
    yBotNorm: yBot / G,
    chinYNorm: chinY / G,
    neckXNorm: rowCx[neckY] / G,
    neckYNorm: neckY / G,
    collarYNorm: collarY / G,
    hasChestSeam,
    eyeLXNorm: (eyeCx - eyeSpanW * 0.24) / G,
    eyeRXNorm: (eyeCx + eyeSpanW * 0.24) / G,
    eyeYNorm: eyeY / G,
    eyeRxNorm: Math.max(0.014, (eyeSpanW * 0.19) / G),
    eyeRyNorm: Math.max(0.011, (skullH * 0.115) / G),
    headTopXNorm: rowCx[Math.min(yBot, yTop + Math.round(skullH * 0.14))] / G,
    headTopYNorm: (yTop + skullH * 0.12) / G,
  };
}

/**
 * 计算子层与父层之间的真实像素重叠焊接点 (weldX, weldY) 与焊区半径（全图通用，0 猜测）
 */
function _findSeamWeldNorm(childImg, childMask, parentKey, parentDilatedMask, fallbackNorm) {
  if (!childImg || !childMask) {
    return { x: fallbackNorm.x, y: fallbackNorm.y, radius: 0.03, maxTipDist: 0.18, hasOverlap: false };
  }
  let byParent = _SEAM_WELD_CACHE.get(childImg);
  if (byParent && byParent.has(parentKey)) return byParent.get(parentKey);

  const G = 128;
  let sumX = 0, sumY = 0, cnt = 0;
  const ovXs = [];
  const ovYs = [];
  const chXs = [];
  const chYs = [];
  for (let y = 0; y < G; y++) {
    const ro = y * G;
    for (let x = 0; x < G; x++) {
      if (childMask[ro + x] >= 28) {
        chXs.push(x); chYs.push(y);
        if (parentDilatedMask && parentDilatedMask[ro + x] >= 28) {
          sumX += x; sumY += y; cnt++;
          ovXs.push(x); ovYs.push(y);
        }
      }
    }
  }

  let wx = fallbackNorm.x;
  let wy = fallbackNorm.y;
  let weldRad = 0.028;
  let hasOverlap = false;

  if (cnt >= 3) {
    wx = (sumX / cnt) / G;
    wy = (sumY / cnt) / G;
    let rSum = 0;
    for (let i = 0; i < cnt; i++) {
      rSum += Math.hypot(ovXs[i] / G - wx, ovYs[i] / G - wy);
    }
    weldRad = Math.max(0.018, Math.min(0.085, (rSum / cnt) * 1.25));
    hasOverlap = true;
  } else if (chXs.length > 0) {
    // 无直接像素重叠时：找子层上距离父节点最近的不透明像素作为焊接点
    let bestD2 = Infinity;
    const step = Math.max(1, Math.floor(chXs.length / 220));
    for (let i = 0; i < chXs.length; i += step) {
      const cx = chXs[i] / G;
      const cy = chYs[i] / G;
      const d2 = (cx - fallbackNorm.x) ** 2 + (cy - fallbackNorm.y) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        wx = cx;
        wy = cy;
      }
    }
  }

  // 计算子层最远自由端距离（95 分位，排除孤立飞点）
  let maxTipDist = 0.16;
  if (chXs.length > 0) {
    const dists = [];
    const step = Math.max(1, Math.floor(chXs.length / 240));
    for (let i = 0; i < chXs.length; i += step) {
      dists.push(Math.hypot(chXs[i] / G - wx, chYs[i] / G - wy));
    }
    dists.sort((a, b) => a - b);
    maxTipDist = Math.max(weldRad + 0.05, dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.95))]);
  }

  const res = { x: wx, y: wy, radius: weldRad, maxTipDist, hasOverlap };
  if (!byParent) {
    byParent = new Map();
    _SEAM_WELD_CACHE.set(childImg, byParent);
  }
  byParent.set(parentKey, res);
  return res;
}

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
  const headMasks = [];
  const coreBodyMasks = [];
  const bodyMasks = [];
  for (const it of preparedLayers) {
    const r = it.role;
    const m128 = it.srcImg ? _getAlphaMask128(it.srcImg) : null;
    if (r === 'head' && /(脸|光头|头|face|head)/.test((it.layer.name || '').toLowerCase())) {
      faceBoxes.push(it.bbox);
      if (m128) headMasks.push(m128);
    }
    if (['head', 'head_ear', 'head_brow', 'eye_lid_upper', 'eye_lid_lower', 'eye_iris', 'eye_sclera', 'eye_combo', 'front_hair'].includes(r)) {
      headAllBoxes.push(it.bbox);
    }
    if (r === 'body') {
      bodyBoxes.push(it.bbox);
      if (m128) {
        coreBodyMasks.push(m128);
        bodyMasks.push(m128);
      }
    } else if (r === 'body_cloth') {
      bodyBoxes.push(it.bbox);
      if (m128) bodyMasks.push(m128);
    }
    if (r === 'hand') handBoxes.push(it.bbox);
  }

  const faceU = unionBBoxes(faceBoxes) || unionBBoxes(headAllBoxes) || { x: 0.38, y: 0.18, w: 0.24, h: 0.28, cx: 0.5, cy: 0.32 };
  const bodyU = unionBBoxes(bodyBoxes) || { x: 0.25, y: 0.38, w: 0.5, h: 0.56, cx: faceU.cx, cy: 0.66 };
  const handU = unionBBoxes(handBoxes);

  // 轮廓分析：自动精准找真脖颈、真下巴、真双眼与真胸口衣领焊接线！
  const headMaskCombined = _combineAlphaMasks(headMasks);
  const coreBodyCombined = _combineAlphaMasks(coreBodyMasks.length ? coreBodyMasks : bodyMasks);
  const bodyMaskCombined = _combineAlphaMasks(bodyMasks);
  const headSil = _analyzeHeadSilhouette(headMaskCombined, coreBodyCombined || bodyMaskCombined);
  const headDil = headMaskCombined ? _dilateMask128(headMaskCombined, 2) : null;
  const bodyDil = coreBodyCombined ? _dilateMask128(coreBodyCombined, 2) : null;

  const customHead = customPivots?.__HEAD__;
  const customBody = customPivots?.__BODY__;
  const customEyeL = customPivots?.__EYE_L__;
  const customEyeR = customPivots?.__EYE_R__;

  const eyeSockets = { L: null, R: null };
  const detectEyeSide = (name, bbox) => {
    if (/左|left|_l\b|\bl_/.test(name)) return 'L';
    if (/右|right|_r\b|\br_/.test(name)) return 'R';
    return bbox.cx <= faceU.cx ? 'L' : 'R';
  };
  for (const it of preparedLayers) {
    if (!['eye_sclera', 'eye_iris', 'eye_lid_upper', 'eye_lid_lower'].includes(it.role)) continue;
    const side = detectEyeSide((it.layer.name || '').toLowerCase(), it.bbox);
    if (!eyeSockets[side]) eyeSockets[side] = { sclera: null, iris: null, upper: null, lower: null };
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
    return { openTopY, openBotY, openH, seamY: openTopY + openH * 0.78 };
  };

  const hasSplitEyes = Boolean(eyeSockets.L || eyeSockets.R);
  const autoNeckX = headSil ? headSil.neckXNorm : faceU.cx;
  const autoNeckY = headSil ? headSil.neckYNorm : (faceU.y + faceU.h * 0.84);
  const autoEyeLX = (eyeSockets.L?.iris?.cx ?? eyeSockets.L?.sclera?.cx ?? (headSil ? headSil.eyeLXNorm : (faceU.x + faceU.w * 0.34))) * cw;
  const autoEyeLY = (eyeSockets.L?.iris?.cy ?? eyeSockets.L?.sclera?.cy ?? (headSil ? headSil.eyeYNorm : (faceU.y + faceU.h * 0.48))) * ch;
  const autoEyeRX = (eyeSockets.R?.iris?.cx ?? eyeSockets.R?.sclera?.cx ?? (headSil ? headSil.eyeRXNorm : (faceU.x + faceU.w * 0.66))) * cw;
  const autoEyeRY = (eyeSockets.R?.iris?.cy ?? eyeSockets.R?.sclera?.cy ?? (headSil ? headSil.eyeYNorm : (faceU.y + faceU.h * 0.48))) * ch;
  const eyeRx = headSil ? Math.max(10, headSil.eyeRxNorm * cw) : Math.max(10, faceU.w * cw * 0.145);
  const eyeRy = headSil ? Math.max(8, headSil.eyeRyNorm * ch) : Math.max(8, faceU.h * ch * 0.085);

  const headPivotX = (customHead ? customHead.x : autoNeckX) * cw;
  const headPivotY = (customHead ? customHead.y : autoNeckY) * ch;
  const bodyPivotX = (customBody ? customBody.x : bodyU.cx) * cw;
  const bodyPivotY = (customBody ? customBody.y : Math.min(0.95, bodyU.y + bodyU.h * 0.84)) * ch;
  const headTopX = (headSil ? headSil.headTopXNorm : faceU.cx) * cw;
  const headTopY = (headSil ? headSil.headTopYNorm : (faceU.y + faceU.h * 0.12)) * ch;

  // 为每一层建立父子真实像素重叠焊接点（weldMap）
  const weldMap = new Map();
  const parentHeadKey = `H:${headMasks.length}:${Math.round(autoNeckX * 100)}:${Math.round(autoNeckY * 100)}`;
  const parentBodyKey = `B:${bodyMasks.length}:${Math.round(bodyU.cx * 100)}:${Math.round(bodyU.cy * 100)}`;
  const headFallback = { x: headTopX / Math.max(1, cw), y: headTopY / Math.max(1, ch) };
  const bodyFallback = { x: (bodyPivotX * 0.5 + headPivotX * 0.5) / Math.max(1, cw), y: (bodyPivotY * 0.45 + headPivotY * 0.55) / Math.max(1, ch) };

  for (const it of preparedLayers) {
    const r = it.role;
    if (r === 'bg' || r === 'bg_fx' || r === 'fg_fx' || r === 'static') continue;
    const cMask = it.srcImg ? _getAlphaMask128(it.srcImg) : null;
    const isHeadChild = (r === 'front_hair' || r === 'side_hair' || r === 'back_hair');
    const pMask = isHeadChild ? headDil : bodyDil;
    const pKey = isHeadChild ? parentHeadKey : parentBodyKey;
    const fb = isHeadChild ? headFallback : bodyFallback;
    const wNorm = _findSeamWeldNorm(it.srcImg, cMask, pKey, pMask, fb);
    const customPiv = customPivots?.[it.layer.id];
    const wx = (customPiv ? customPiv.x : wNorm.x) * cw;
    const wy = (customPiv ? customPiv.y : wNorm.y) * ch;
    const diag = Math.hypot(cw, ch) * 0.7071;
    weldMap.set(it.layer.id, {
      weldX: wx,
      weldY: wy,
      weldNormX: wx / Math.max(1, cw),
      weldNormY: wy / Math.max(1, ch),
      weldRadius: Math.max(18, wNorm.radius * diag),
      maxTipDist: Math.max(48, wNorm.maxTipDist * diag),
      hasOverlap: wNorm.hasOverlap,
    });
  }

  return {
    headPivotX,
    headPivotY,
    headTopX,
    headTopY,
    chinY: (headSil ? headSil.chinYNorm : (faceU.y + faceU.h * 0.74)) * ch,
    collarY: (headSil ? headSil.collarYNorm : (faceU.y + faceU.h * 0.96)) * ch,
    hasChestSeam: Boolean(headSil?.hasChestSeam),
    bodyPivotX,
    bodyPivotY,
    handPivotX: handU ? handU.cx * cw : bodyPivotX,
    handPivotY: handU ? (handU.y + handU.h * 0.78) * ch : bodyPivotY,
    eyeLeftX: customEyeL ? customEyeL.x * cw : autoEyeLX,
    eyeLeftY: customEyeL ? customEyeL.y * ch : autoEyeLY,
    eyeRightX: customEyeR ? customEyeR.x * cw : autoEyeRX,
    eyeRightY: customEyeR ? customEyeR.y * ch : autoEyeRY,
    eyeRx,
    eyeRy,
    hasSplitEyes,
    faceBox: faceU,
    bodyBox: bodyU,
    eyeSocketL: finalizeSocket(eyeSockets.L),
    eyeSocketR: finalizeSocket(eyeSockets.R),
    weldMap,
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

  // 更自然有机的眨眼节奏（约 3.8s 一次常规眨眼 + 偶发自然双击眨眼，告别机械节拍器）
  const autoBlinkWave = (() => {
    const cycle = ((timeSec * 0.24) % 1 + 1) % 1;
    if (cycle > 0.84 && cycle < 0.895) {
      return Math.sin(((cycle - 0.84) / 0.055) * Math.PI);
    }
    const dblPhase = Math.floor(timeSec * 0.24) % 3 === 0;
    if (dblPhase && cycle > 0.915 && cycle < 0.968) {
      return Math.sin(((cycle - 0.915) / 0.053) * Math.PI);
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
  spineRig = null,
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

  // 0. 若用户在「真 Spine 4.2 绑骨工坊」已构建骨架，直接 1:1 走 WebGL2 多骨 LBS + 递减飘带物理 + 2-Bone IK 渲染！
  if (spineRig && Array.isArray(spineRig.bones) && spineRig.bones.length > 1 && Object.keys(spineRig.slots || {}).length > 0 && live2dWebGL.supported) {
    const params = resolveLive2DFrameParams(animState, timeSec);
    const poseDeltas = {};
    if (Math.abs(params.angleZ) > 0.001 || Math.abs(params.angleX) > 0.001) {
      poseDeltas.bone_head = {
        dx: params.angleX * 4.5 * amp,
        dy: -params.angleY * 3.0 * amp,
        drot: (params.angleZ * 0.065 + params.angleX * 0.02) * amp,
      };
      poseDeltas.bone_body = {
        dx: params.angleX * 5.0 * bodyAmp,
        dy: -params.breath * 5.5 * bodyAmp,
        drot: params.angleZ * 0.015 * bodyAmp,
      };
    }
    const evalRes = evaluateSpineRigPose(spineRig, {
      poseDeltas,
      timeSec: timeSec * speed,
      animate: playing,
      bodyAmp,
      ribbonAmp: hairAmp,
    });

    const glFrame = live2dWebGL.beginFrame(cw, ch, maxWebGLSide, viewRect, targetPxW, targetPxH);
    let glPending = false;
    const flushSpineGL = () => {
      if (!glPending || !glFrame) return;
      targetCtx.save();
      targetCtx.globalAlpha = 1;
      targetCtx.globalCompositeOperation = 'source-over';
      targetCtx.drawImage(live2dWebGL.canvas, glFrame.vx, glFrame.vy, glFrame.vw, glFrame.vh);
      targetCtx.restore();
      live2dWebGL.beginFrame(cw, ch, maxWebGLSide, viewRect, targetPxW, targetPxH);
      glPending = false;
    };

    for (const item of drawList) {
      if (item.isOrig) continue;
      const lid = item.l.id;
      const fxCfg = fxConfigs?.[lid];
      if (fxCfg?.enabled && onDrawFxLayer) {
        flushSpineGL();
        onDrawFxLayer({
          layer: item.l,
          srcImg: item.srcImg,
          off: item.off || { dx: 0, dy: 0 },
          opacity: item.op ?? 1,
          blendMode: item.blendMode || item.l.blend_mode || 'normal',
        }, fxCfg);
        continue;
      }
      const sl = spineRig.slots?.[lid];
      if (sl?.mesh?.verts?.length && sl.mesh.triangles?.length) {
        const skinned = skinMeshToFloat32(spineRig, sl.mesh, evalRes.skinMats);
        live2dWebGL.drawCustomMesh({
          layerId: lid,
          srcImg: item.srcImg,
          verts: skinned,
          triangles: sl.mesh.triangles,
          alpha: item.op ?? 1,
          blendMode: item.blendMode || item.l.blend_mode || 'normal',
          wireframe: showWireframe,
        });
        glPending = true;
      } else {
        const m = evalRes.skinMats.get(sl?.boneId || 'root') || { c: 1, s: 0, tx: 0, ty: 0 };
        const qVerts = new Float32Array([
          m.tx, m.ty, 0, 0,
          cw * m.c + m.tx, cw * m.s + m.ty, 1, 0,
          -ch * m.s + m.tx, ch * m.c + m.ty, 0, 1,
          cw * m.c - ch * m.s + m.tx, cw * m.s + ch * m.c + m.ty, 1, 1,
        ]);
        live2dWebGL.drawCustomMesh({
          layerId: lid,
          srcImg: item.srcImg,
          verts: qVerts,
          triangles: [0, 1, 3, 0, 3, 2],
          alpha: item.op ?? 1,
          blendMode: item.blendMode || item.l.blend_mode || 'normal',
          wireframe: false,
        });
        glPending = true;
      }
    }
    flushSpineGL();

    if (showRig) {
      const invZ = Math.max(0.5, cw / 1400);
      for (const b of spineRig.bones) {
        if (b.id === 'root') continue;
        const w = evalRes.pose.get(b.id);
        if (!w) continue;
        const rad = ((w.wrot || 0) * Math.PI) / 180;
        const tipX = w.wx + Math.cos(rad) * (b.length || 0);
        const tipY = w.wy + Math.sin(rad) * (b.length || 0);
        if (b.kind === 'ik_target' || b.kind === 'ctrl' || b.length < 4) {
          drawSpineControlIcon(targetCtx, w.wx, w.wy, b.color || '#facc15', b.kind === 'ik_target' ? 'ik' : 'ctrl', invZ, b.name, false);
        } else {
          drawSpineBoneDiamond(targetCtx, w.wx, w.wy, tipX, tipY, b.color || '#38bdf8', invZ, {
            isRibbon: b.kind === 'ribbon',
          });
        }
      }
      lastRigFrameMeta.cw = cw;
      lastRigFrameMeta.ch = ch;
      lastRigFrameMeta.items = [];
    }
    return params;
  }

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
    const userRigLayer = animState?.userRig?.layers?.[layer.id] || null;
    const userChains = (userRigLayer && !userRigLayer.skip && Array.isArray(userRigLayer.chains) && userRigLayer.chains.length)
      ? userRigLayer.chains
      : null;

    // 尊重剥洋葱绑骨里用户确认的解剖父级（头发 -> 头部，四肢/服饰 -> 身体，背景/特效 -> root！）
    const effectiveParentBone = userRigLayer?.parentBone || resolveAnatomicalParentBone(
      userRigLayer?.part || roleToOnionPart(role),
      layer.name || ''
    );
    const parentIsHead = (effectiveParentBone === '头部' || effectiveParentBone === '头发总控');
    const parentIsRoot = (effectiveParentBone === 'root');

    initRectControlPoints(_cpX, _cpY, x0, y0, dw, dh);
    let drawAlpha = opacity;
    let meshCols = 1;
    let meshRows = 1;
    let vertexDeformFn = null;
    // 统一给本层骨架预览用的同源变形函数（确保画布菱形骨与 WebGL 网格 100% 严丝合缝！）
    let rigDeformPt = null;

    const cosB = Math.cos(bodyRot);
    const sinB = Math.sin(bodyRot);
    const applyBodyPt = (px, py) => {
      const blx = (px - anchors.bodyPivotX) * bodyScX;
      const bly = (py - anchors.bodyPivotY) * bodyScY;
      return [
        anchors.bodyPivotX + bodyTx + (blx * cosB - bly * sinB),
        anchors.bodyPivotY + bodyTy + (blx * sinB + bly * cosB),
      ];
    };
    const applyHeadRelPt = (px, py, w = 1.0) => {
      if (w <= 0.0001) return [px, py];
      const r = headRelRot * w;
      const cH = Math.cos(r);
      const sH = Math.sin(r);
      const hlx = px - anchors.headPivotX;
      const hly = py - anchors.headPivotY;
      return [
        anchors.headPivotX + headRelTx * w + (hlx * cH - hly * sH),
        anchors.headPivotY + headRelTy * w + (hlx * sH + hly * cH),
      ];
    };
    const smoothstep01 = (edge0, edge1, val) => {
      const denom = edge1 - edge0;
      if (Math.abs(denom) < 1e-4) return val >= edge1 ? 1 : 0;
      const u = Math.max(0, Math.min(1, (val - edge0) / denom));
      return u * u * (3 - 2 * u);
    };

    // --- A. 远景背景（100% 不透明 · 绝不旋转 · 超大保护缩放绝不露白边/棋盘格！）---
    if (role === 'bg' || (userRigLayer?.skip && parentIsRoot)) {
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
    } else if (role === 'head' && !userChains) {
      // === 头部/脸层：通用「颈胸平滑蒙皮」彻底消灭胸口/领口断裂 + 双目椭圆局部眨眼 ===
      const turnX = params.angleX;
      const turnY = params.angleY;
      const isFaceLayer = /(脸|面|五官|头|face|head)/.test((layer.name || '').toLowerCase());
      const useLocalEyeBlink = isFaceLayer && !anchors.hasSplitEyes && params.blink > 0.005;
      const useNeckBlend = anchors.hasChestSeam;
      meshCols = useLocalEyeBlink ? 18 : 10;
      meshRows = useLocalEyeBlink ? 18 : 14;
      const bAmt = params.blink;
      const rx = anchors.eyeRx;
      const ry = anchors.eyeRy;
      const elx = anchors.eyeLeftX, ely = anchors.eyeLeftY;
      const erx = anchors.eyeRightX, ery = anchors.eyeRightY;
      const chinY = anchors.chinY;
      const collarY = anchors.collarY;
      const fCx = anchors.headPivotX;
      const fHalfW = Math.max(30, anchors.faceBox.w * cw * 0.5);

      const deformHeadPt = (ox, oy) => {
        // 领口线以下（裸胸/肩）wHead = 0.000 -> 100% 焊死在 body 上，与礼服 0.00px 零断裂！
        // 下巴线以上（脸/眼/颅）wHead = 1.000 -> 100% 完整跟头转动！
        const wHead = useNeckBlend ? smoothstep01(collarY, chinY, oy) : 1.0;
        let px = ox;
        let py = oy;
        if (wHead > 0.001) {
          const un = Math.max(-1, Math.min(1, (px - fCx) / fHalfW));
          const centerBell = Math.max(0, 1 - un * un * 0.72);
          px += turnX * centerBell * 3.4 * scaleRef * wHead;
          py -= turnY * centerBell * 2.4 * scaleRef * wHead;
          if (useLocalEyeBlink) {
            for (let k = 0; k < 2; k++) {
              const ex = k === 0 ? elx : erx;
              const ey = k === 0 ? ely : ery;
              const dx = (px - ex) / rx;
              const dy = (py - ey) / ry;
              const d2 = dx * dx + dy * dy;
              if (d2 < 1.0) {
                const falloff = (1 - d2) * (1 - d2);
                const arch = Math.cos(Math.min(1, Math.abs(dx)) * Math.PI * 0.5) * ry * 0.16;
                const seamY = ey + ry * 0.24 - arch;
                py += (seamY - py) * bAmt * 0.88 * falloff;
              }
            }
          }
        }
        const [hx, hy] = applyHeadRelPt(px, py, wHead);
        return applyBodyPt(hx, hy);
      };
      vertexDeformFn = (_u, _v, ox, oy) => deformHeadPt(ox, oy);
      rigDeformPt = deformHeadPt;
    } else if (role === 'eye_iris' || role === 'eye_sclera' || role === 'eye_lid_upper' || role === 'eye_lid_lower' || role === 'eye_combo' || role === 'head_brow' || role === 'head_ear') {
      // === 独立拆分五官 / 眉眼 / 耳朵：100% 锁死头部刚体基准，绝不脱离眼眶 ===
      if (role === 'eye_iris' || role === 'eye_sclera' || role === 'eye_lid_upper' || role === 'eye_lid_lower') {
        const lname = (layer.name || '').toLowerCase();
        const isLeftEye = /左|left|_l\b|\bl_/.test(lname) || (!/右|right|_r\b|\br_/.test(lname) && bbox.cx <= anchors.faceBox.cx);
        const sock = (isLeftEye ? anchors.eyeSocketL : anchors.eyeSocketR) || {
          openTopY: y0, openBotY: y0 + dh, openH: Math.max(4, dh), seamY: y0 + dh * 0.78,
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
          for (let i = 0; i < 16; i++) _cpY[i] = _cpY[i] + (sock.seamY - _cpY[i]) * (bAmt * 0.96);
          if (bAmt > 0.78) drawAlpha = opacity * Math.max(0, (1 - bAmt) / 0.22);
        } else if (role === 'eye_lid_upper') {
          meshCols = 6; meshRows = 4;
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
          meshCols = 4; meshRows = 2;
          if (bAmt > 0.002) {
            const lift = sock.openH * 0.10 * bAmt;
            for (let r = 0; r < 4; r++) {
              for (let c = 0; c < 4; c++) _cpY[r * 4 + c] -= lift * ((c === 1 || c === 2) ? 1.0 : 0.35);
            }
          }
        }
      } else if (role === 'eye_combo') {
        // 眉眼合层（如 L09A 独立双眉与星瞳）：使用与脸部 100% 同源的「双目局部椭圆闭合」，保住眉毛不压扁且与脸完全同步！
        const bAmt = params.blink;
        const rx = anchors.eyeRx;
        const ry = anchors.eyeRy;
        const elx = anchors.eyeLeftX, ely = anchors.eyeLeftY;
        const erx = anchors.eyeRightX, ery = anchors.eyeRightY;
        const fCx = anchors.headPivotX;
        const fHalfW = Math.max(30, anchors.faceBox.w * cw * 0.5);
        meshCols = bAmt > 0.005 ? 14 : 4;
        meshRows = bAmt > 0.005 ? 12 : 4;
        const deformEyeComboPt = (ox, oy) => {
          const un = Math.max(-1, Math.min(1, (ox - fCx) / fHalfW));
          const centerBell = Math.max(0, 1 - un * un * 0.72);
          let px = ox + params.angleX * centerBell * 3.4 * scaleRef;
          let py = oy - params.angleY * centerBell * 2.4 * scaleRef;
          if (bAmt > 0.005) {
            for (let k = 0; k < 2; k++) {
              const ex = k === 0 ? elx : erx;
              const ey = k === 0 ? ely : ery;
              const dx = (px - ex) / rx;
              const dy = (py - ey) / ry;
              const d2 = dx * dx + dy * dy;
              if (d2 < 1.0) {
                const falloff = (1 - d2) * (1 - d2);
                const arch = Math.cos(Math.min(1, Math.abs(dx)) * Math.PI * 0.5) * ry * 0.16;
                const seamY = ey + ry * 0.24 - arch;
                py += (seamY - py) * bAmt * 0.88 * falloff;
              }
            }
          }
          const [hx, hy] = applyHeadRelPt(px, py, 1.0);
          return applyBodyPt(hx, hy);
        };
        vertexDeformFn = (_u, _v, ox, oy) => deformEyeComboPt(ox, oy);
        rigDeformPt = deformEyeComboPt;
      } else if (role === 'head_brow') {
        const browLift = (-params.angleY * 2.2 - params.blink * 1.6) * scaleRef;
        for (let i = 0; i < 16; i++) _cpY[i] += browLift;
      }
      if (!vertexDeformFn) {
        const faceFollowX = params.angleX * 2.8 * scaleRef;
        const faceFollowY = -params.angleY * 2.0 * scaleRef;
        applyTransformToCP(_cpX, _cpY, anchors.headPivotX, anchors.headPivotY, headRelTx + faceFollowX, headRelTy + faceFollowY, headRelRot, 1, 1);
        applyTransformToCP(_cpX, _cpY, anchors.bodyPivotX, anchors.bodyPivotY, bodyTx, bodyTy, bodyRot, bodyScX, bodyScY);
      }
    } else if (userRigLayer?.skip) {
      // 用户在剥洋葱绑骨中标记为「刚体不弯折」的部件：只随解剖父骨整体刚性运动，绝对不裂！
      if (parentIsHead) {
        applyTransformToCP(_cpX, _cpY, anchors.headPivotX, anchors.headPivotY, headRelTx, headRelTy, headRelRot, 1, 1);
      }
      applyTransformToCP(_cpX, _cpY, anchors.bodyPivotX, anchors.bodyPivotY, bodyTx, bodyTy, bodyRot, bodyScX, bodyScY);
    } else {
      // === 通用零断裂焊点距离场蒙皮（发丝 / 后发 / 飘带 / 吊坠 / 礼服裙摆 / 前景手掌 / 用户自拉骨链）===
      const isHair = (role === 'front_hair' || role === 'side_hair' || role === 'back_hair' || userRigLayer?.part === 'hair');
      const isHand = (role === 'hand' || userRigLayer?.part === 'limb');
      const isAcc = (role === 'body_acc' || userRigLayer?.part === 'cloth_acc');
      const isCloth = (role === 'body_cloth');
      // 含双腿/下身/骨盆的裙摆合层（如「大裙摆与双腿」）若无用户手动拉链，与上身 100% 同源 T_body 焊死，彻底杜绝腰部身体与裙子断裂！
      const hasLegsInCloth = isCloth && !userChains && /(双腿|大腿|小腿|腿|leg|thigh|下身|骨盆)/.test((layer.name || '').toLowerCase());
      const isFlexible = !hasLegsInCloth && (isHair || isHand || isAcc || isCloth || Boolean(userChains));

      if (!isFlexible) {
        // 刚性躯干本体：100% 严格遵循 T_body（与所有焊在身体上的子部件 0.00px 严丝合缝！）
        if (parentIsHead) {
          applyTransformToCP(_cpX, _cpY, anchors.headPivotX, anchors.headPivotY, headRelTx, headRelTy, headRelRot, 1, 1);
        }
        applyTransformToCP(_cpX, _cpY, anchors.bodyPivotX, anchors.bodyPivotY, bodyTx, bodyTy, bodyRot, bodyScX, bodyScY);
      } else {
        meshCols = (isHair || isCloth || userChains) ? 10 : 8;
        meshRows = (isHair || isCloth || userChains) ? 10 : 8;

        const weld = anchors.weldMap?.get(layer.id) || {
          weldX: x0 + dw * 0.5,
          weldY: y0 + dh * 0.08,
          weldRadius: Math.max(24, Math.min(dw, dh) * 0.14),
          maxTipDist: Math.max(80, Math.hypot(dw, dh) * 0.65),
        };
        // 若用户在剥洋葱中亲手拉了骨链，取每条链的起骨点作为精准焊点！
        const pinPoints = userChains
          ? userChains.filter((c) => c.points?.length >= 2).map((c) => ({
            wx: c.points[0].x * cw,
            wy: c.points[0].y * ch,
            tx: c.points[c.points.length - 1].x * cw,
            ty: c.points[c.points.length - 1].y * ch,
            len: Math.max(40, Math.hypot((c.points[c.points.length - 1].x - c.points[0].x) * cw, (c.points[c.points.length - 1].y - c.points[0].y) * ch)),
          }))
          : [{
            wx: weld.weldX,
            wy: weld.weldY,
            tx: x0 + dw * 0.5,
            ty: y0 + dh * 0.85,
            len: Math.max(60, weld.maxTipDist),
          }];

        const sp = isHair
          ? (role === 'back_hair' ? spBack : (role === 'side_hair' ? spSide : spFront))
          : (isAcc ? spSide : spFront);
        const microLag = (seed - 0.5) * 0.32;
        const swayBase = sp.x * (isHair ? (role === 'back_hair' ? 0.85 : role === 'side_hair' ? 0.72 : 0.48) : (isAcc ? 0.55 : isCloth ? 0.25 : 0.18)) * (1 + microLag * 0.2);
        const waveAmp = (isHair
          ? (role === 'back_hair' ? 8.5 : role === 'side_hair' ? 6.2 : 3.2)
          : (isAcc ? 6.8 : isCloth ? 3.2 : 1.6)) * hairAmp * scaleRef;
        const handRotPeak = (Math.sin(t * 1.1 + phaseOff) * 0.015 * amp + params.angleX * 0.014);
        const accRotPeak = (sp.x * 0.0018 + Math.sin(t * 1.85 + phaseOff) * 0.022 * hairAmp);
        const clothWaistY = Math.max(weld.weldY + dh * 0.14, anchors.bodyPivotY - ch * 0.02);

        const deformFlexPt = (ox, oy) => {
          // 找距离当前顶点最近的焊点（支持单链或多链分叉！）
          let bestPin = pinPoints[0];
          let bestDist = Math.hypot(ox - bestPin.wx, oy - bestPin.wy);
          for (let p = 1; p < pinPoints.length; p++) {
            const d = Math.hypot(ox - pinPoints[p].wx, oy - pinPoints[p].wy);
            if (d < bestDist) {
              bestDist = d;
              bestPin = pinPoints[p];
            }
          }
          const pinRad = Math.max(22 * scaleRef, Math.min(weld.weldRadius, bestPin.len * 0.28));
          let tFlex = smoothstep01(pinRad, Math.max(pinRad + 32, bestPin.len), bestDist);
          // 礼服/裙摆层：腰线及中央躯干带 100% 锁死在身体上，仅最外侧裙边做 ≤3px 呼吸轻动，绝不与上身裂开！
          if (isCloth) {
            const skirtGate = smoothstep01(clothWaistY, Math.min(y0 + dh, clothWaistY + dh * 0.36), oy);
            tFlex *= skirtGate;
          }
          const flex = Math.pow(tFlex, 1.35);

          let px = ox;
          let py = oy;
          if (flex > 0.0005) {
            if (isHand) {
              // 手部围绕精确手腕焊点做极柔微旋转：手腕处 flex=0 -> 0.00px 绝对不脱节！
              const r = handRotPeak * flex;
              const cr = Math.cos(r), sr = Math.sin(r);
              const dx = px - bestPin.wx, dy = py - bestPin.wy;
              px = bestPin.wx + (dx * cr - dy * sr);
              py = bestPin.wy + (dx * sr + dy * cr) - params.handLift * 2.4 * scaleRef * flex;
            } else if (isAcc) {
              // 丝带 / 吊坠围绕精确接触焊点摆动 + 波浪传递：焊点处 flex=0 -> 0.00px 绝对不飘离胸口/肩膀！
              const r = accRotPeak * flex;
              const cr = Math.cos(r), sr = Math.sin(r);
              const dx = px - bestPin.wx, dy = py - bestPin.wy;
              const wave = Math.sin(t * 2.1 + phaseOff - tFlex * 2.6) * waveAmp * flex;
              const dLen = Math.max(1, bestDist);
              // 垂直于焊点->像素连线的切向波浪，斜飘带和竖吊坠都自然摆动！
              const perpX = -dy / dLen;
              const perpY = dx / dLen;
              px = bestPin.wx + (dx * cr - dy * sr) + perpX * wave;
              py = bestPin.wy + (dx * sr + dy * cr) + perpY * wave;
            } else {
              // 发丝 / 后发 / 宽裙摆：发根处 flex=0 死锁头颅，发梢柔顺波浪随风飘动！
              const bx = swayBase * flex + Math.sin(t * 2.15 + phaseOff - tFlex * 2.4) * waveAmp * flex;
              const by = Math.abs(bx) * 0.05 + sp.y * flex * 0.20;
              px += bx;
              py += by;
            }
          }

          // 严格解剖层级父骨矩阵：所有头发(含后发!) 100% 跟头部，所有四肢/飘带/服饰 100% 跟身体！
          if (parentIsHead) {
            const [hx, hy] = applyHeadRelPt(px, py, 1.0);
            return applyBodyPt(hx, hy);
          }
          if (parentIsRoot) return [px, py];
          return applyBodyPt(px, py);
        };

        vertexDeformFn = (_u, _v, ox, oy) => deformFlexPt(ox, oy);
        rigDeformPt = deformFlexPt;
      }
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
        vertexDeform: vertexDeformFn,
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
      const isChainRole = (
        role === 'front_hair' || role === 'side_hair' || role === 'back_hair'
        || role === 'body_acc' || role === 'body_cloth' || role === 'hand'
      );
      const isSpring = (role === 'front_hair' || role === 'side_hair' || role === 'back_hair' || role === 'body_acc');
      const weld = anchors.weldMap?.get(layer.id);
      const rootTargetNorm = weld
        ? { x: weld.weldNormX, y: weld.weldNormY }
        : (parentIsHead
          ? { x: anchors.headTopX / Math.max(1, cw), y: anchors.headTopY / Math.max(1, ch) }
          : { x: anchors.bodyPivotX / Math.max(1, cw), y: anchors.bodyPivotY / Math.max(1, ch) });
      const splitCenterXNorm = (role === 'back_hair' ? anchors.headPivotX : anchors.bodyPivotX) / Math.max(1, cw);

      const mapChainPt = (ox, oy) => {
        if (rigDeformPt) {
          const [nx, ny] = rigDeformPt(ox, oy);
          return { x: nx, y: ny };
        }
        return { x: ox, y: oy };
      };

      let chainsPx = null;
      let chainColors = null;
      if (showRig && userChains) {
        chainsPx = userChains
          .filter((c) => c.points?.length >= 2)
          .map((c) => c.points.map((p) => mapChainPt(p.x * cw, p.y * ch)));
        chainColors = userChains.filter((c) => c.points?.length >= 2).map((c) => c.color || null);
      } else if (showRig && isChainRole && !userRigLayer?.skip && Math.max(bbox.w * cw, bbox.h * ch) >= 95) {
        const uvBranches = _traceLayerChainsUV(srcImg, bbox, role, rootTargetNorm, splitCenterXNorm);
        if (uvBranches && uvBranches.length) {
          chainsPx = uvBranches.map((br) => br.map((pt) => {
            if (rigDeformPt) {
              const ox = x0 + pt.u * dw;
              const oy = y0 + pt.v * dh;
              const [nx, ny] = rigDeformPt(ox, oy);
              return { x: nx, y: ny };
            }
            return _evalBezierGridPoint(_cpX, _cpY, pt.u, pt.v);
          }));
        }
      }

      const rootX = chainsPx?.[0]?.[0]?.x ?? (weld ? mapChainPt(weld.weldX, weld.weldY).x : (_cpX[1] + _cpX[2]) * 0.5);
      const rootY = chainsPx?.[0]?.[0]?.y ?? (weld ? mapChainPt(weld.weldX, weld.weldY).y : (_cpY[1] + _cpY[2]) * 0.5);
      const lastBr = chainsPx?.[0];
      const tipX = lastBr ? lastBr[lastBr.length - 1].x : ((_cpX[13] + _cpX[14]) * 0.5);
      const tipY = lastBr ? lastBr[lastBr.length - 1].y : ((_cpY[13] + _cpY[14]) * 0.5);
      lastRigFrameMeta.items.push({
        layerId: layer.id,
        name: layer.name,
        role,
        parentBone: effectiveParentBone,
        isSpring,
        isChain: Boolean(chainsPx && chainsPx.length),
        chainsPx,
        chainColors,
        depth,
        rootX,
        rootY,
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

  // 注入专业 Spine 4.2 主干骨骼与可拖拽主控制关节（身体/转面/左右胸/脖颈/头部/左右眼/头发总控）
  if (showRig) {
    const cosB = Math.cos(bodyRot), sinB = Math.sin(bodyRot);
    const mapBody = (px, py) => {
      const blx = (px - anchors.bodyPivotX) * bodyScX;
      const bly = (py - anchors.bodyPivotY) * bodyScY;
      return [
        anchors.bodyPivotX + bodyTx + (blx * cosB - bly * sinB),
        anchors.bodyPivotY + bodyTy + (blx * sinB + bly * cosB),
      ];
    };
    const cosH = Math.cos(headRelRot), sinH = Math.sin(headRelRot);
    const mapHead = (px, py) => {
      const hlx = px - anchors.headPivotX;
      const hly = py - anchors.headPivotY;
      return mapBody(
        anchors.headPivotX + headRelTx + (hlx * cosH - hly * sinH),
        anchors.headPivotY + headRelTy + (hlx * sinH + hly * cosH)
      );
    };
    const [bX, bY] = mapBody(anchors.bodyPivotX, anchors.bodyPivotY);
    const [hX, hY] = mapHead(anchors.headPivotX, anchors.headPivotY);
    const [headTopX, headTopY] = mapHead(anchors.headTopX, anchors.headTopY);
    const chestRawX = anchors.bodyPivotX * 0.45 + anchors.headPivotX * 0.55;
    const chestRawY = anchors.bodyPivotY * 0.42 + anchors.headPivotY * 0.58;
    const [chestX, chestY] = mapBody(chestRawX + params.angleX * 0.45, chestRawY);
    const chestSpan = Math.max(cw * 0.036, anchors.faceBox.w * cw * 0.36);
    const [chestLX, chestLY] = mapBody(chestRawX - chestSpan, chestRawY + 8);
    const [chestRX, chestRY] = mapBody(chestRawX + chestSpan, chestRawY + 8);
    const [eyeLX, eyeLY] = mapHead(anchors.eyeLeftX, anchors.eyeLeftY);
    const [eyeRX, eyeRY] = mapHead(anchors.eyeRightX, anchors.eyeRightY);
    lastRigFrameMeta.items.push(
      { layerId: '__TURN__', name: '身体转面', role: 'ctrl_turn', isControl: true, color: '#df00ff', rootX: chestX, rootY: chestY, tipX: chestX, tipY: chestY, labelDir: 'right', bboxPx: { x: chestX - 8, y: chestY - 8, w: 16, h: 16 } },
      { layerId: '__TURN_REV__', name: '身体转面反向', role: 'ctrl_turn_rev', isControl: true, color: '#a855f7', rootX: chestX, rootY: chestY + 26, tipX: chestX, tipY: chestY + 26, labelDir: 'none', bboxPx: { x: chestX - 8, y: chestY + 18, w: 16, h: 16 } },
      { layerId: '__CHEST_L__', name: '左胸', role: 'ctrl_chest', isControl: true, color: '#ff6700', rootX: chestLX, rootY: chestLY, tipX: chestLX, tipY: chestLY, labelDir: 'left', bboxPx: { x: chestLX - 8, y: chestLY - 8, w: 16, h: 16 } },
      { layerId: '__CHEST_R__', name: '右胸', role: 'ctrl_chest', isControl: true, color: '#ff6700', rootX: chestRX, rootY: chestRY, tipX: chestRX, tipY: chestRY, labelDir: 'right', bboxPx: { x: chestRX - 8, y: chestRY - 8, w: 16, h: 16 } },
      { layerId: '__HAIR_ROOT__', name: '头发总控', role: 'ctrl_hair', isControl: true, color: '#004bff', rootX: headTopX, rootY: headTopY, tipX: headTopX, tipY: headTopY, labelDir: 'top', bboxPx: { x: headTopX - 8, y: headTopY - 8, w: 16, h: 16 } },
      { layerId: '__BODY__', name: '身体', role: 'master', isMaster: true, color: '#00ff07', rootX: bX, rootY: bY, tipX: hX, tipY: hY, labelDir: 'bottom', bboxPx: { x: bX - 10, y: bY - 10, w: 20, h: 20 } },
      { layerId: '__HEAD__', name: '脖颈·头部', role: 'master', isMaster: true, color: '#00ff07', rootX: hX, rootY: hY, tipX: headTopX, tipY: headTopY, labelDir: 'right', bboxPx: { x: hX - 10, y: hY - 10, w: 20, h: 20 } },
      { layerId: '__EYE_L__', name: '左眼', role: 'eye_pin', isMaster: true, color: '#00d2ff', rootX: eyeLX, rootY: eyeLY, tipX: eyeLX + anchors.eyeRx, tipY: eyeLY, eyeRx: anchors.eyeRx, eyeRy: anchors.eyeRy, labelDir: 'left', bboxPx: { x: eyeLX - 10, y: eyeLY - 10, w: 20, h: 20 } },
      { layerId: '__EYE_R__', name: '右眼', role: 'eye_pin', isMaster: true, color: '#00d2ff', rootX: eyeRX, rootY: eyeRY, tipX: eyeRX + anchors.eyeRx, tipY: eyeRY, eyeRx: anchors.eyeRx, eyeRy: anchors.eyeRy, labelDir: 'right', bboxPx: { x: eyeRX - 10, y: eyeRY - 10, w: 20, h: 20 } }
    );
  }

  return params;
}

// ============================================================================
// 5.5 剥洋葱逐层绑骨（自动/手动同源引擎 + 严格解剖层级父子级推导）
// ============================================================================
export const ONION_PART_META = [
  { id: 'body',      label: '躯干/主身',  parentBone: 'root',     color: '#00ff07', hint: '作为全身根主干（挂在 root 下）' },
  { id: 'head',      label: '头部/脸',    parentBone: '身体',      color: '#22c55e', hint: '解剖父级：身体（脖颈）' },
  { id: 'hair',      label: '头发',       parentBone: '头发总控',  color: '#38bdf8', hint: '解剖父级：头部 → 头发总控（无论头发多长都挂在头上）' },
  { id: 'eye_face',  label: '五官/头饰',  parentBone: '头部',      color: '#00d2ff', hint: '解剖父级：头部（眉眼/耳饰/发冠）' },
  { id: 'limb',      label: '四肢/手臂',  parentBone: '身体',      color: '#fffc00', hint: '解剖父级：身体（手/臂/腿，绝不误挂到头上）' },
  { id: 'cloth_acc', label: '飘带/裙/饰', parentBone: '身体',      color: '#ff6700', hint: '解剖父级：身体（丝带/裙摆/吊坠/披肩）' },
  { id: 'fx_bg',     label: '背景/特效',  parentBone: 'root',     color: '#5ef2d6', hint: '独立场景或前景粒子（挂在 root 下）' },
];

export function roleToOnionPart(role) {
  if (role === 'head') return 'head';
  if (role === 'front_hair' || role === 'side_hair' || role === 'back_hair') return 'hair';
  if (role === 'eye_lid_upper' || role === 'eye_lid_lower' || role === 'eye_iris' || role === 'eye_sclera' || role === 'eye_combo' || role === 'head_brow' || role === 'head_ear') return 'eye_face';
  if (role === 'hand') return 'limb';
  if (role === 'body_acc' || role === 'body_cloth') return 'cloth_acc';
  if (role === 'bg' || role === 'bg_fx' || role === 'fg_fx' || role === 'static') return 'fx_bg';
  return 'body';
}

export function onionPartToRole(part, layerName = '') {
  const n = (layerName || '').toLowerCase();
  if (part === 'head') return 'head';
  if (part === 'hair') {
    if (/(前发|刘海|碎发|呆毛|bang|front)/.test(n)) return 'front_hair';
    if (/(侧发|垂发|鬓|side)/.test(n)) return 'side_hair';
    return 'back_hair';
  }
  if (part === 'eye_face') {
    if (/(眉|brow)/.test(n)) return 'head_brow';
    if (/(耳|ear)/.test(n)) return 'head_ear';
    if (/(眼|瞳|睫|eye|iris)/.test(n)) return 'eye_combo';
    return 'head';
  }
  if (part === 'limb') return 'hand';
  if (part === 'cloth_acc') {
    if (/(裙|礼服|斗篷|披风|skirt|dress|cape)/.test(n)) return 'body_cloth';
    return 'body_acc';
  }
  if (part === 'fx_bg') {
    if (/(背景|星空|天幕|bg|sky)/.test(n)) return 'bg';
    return 'fg_fx';
  }
  return 'body';
}

/**
 * 严格按人体解剖语义决定父骨骼（头发永远挂在头部，四肢/服饰永远挂在躯干，绝不靠盲目像素重叠误挂！）
 */
export function resolveAnatomicalParentBone(part, layerName = '', availablePalmLayerId = null) {
  const n = (layerName || '').toLowerCase();
  if (part === 'hair') return '头发总控';
  if (part === 'eye_face') return '头部';
  if (part === 'head') return '身体';
  if (part === 'limb') {
    if (availablePalmLayerId && /(大拇指|食指|中指|无名指|小指|手指|finger)/.test(n) && !/(手掌|右掌|左掌|palm)/.test(n)) {
      return `chain:${availablePalmLayerId}`;
    }
    return '身体';
  }
  if (part === 'cloth_acc') return '身体';
  if (part === 'body') return 'root';
  return 'root';
}

/**
 * 将画师按住 Shift 一笔划出的自由手绘轨迹平滑重采样为 3~4 节 Spine 菱形链骨
 */
export function fitBrushStrokeToChainNorm(strokePtsNorm, numSegs = 3) {
  if (!Array.isArray(strokePtsNorm) || strokePtsNorm.length < 2) return null;
  const cum = [0];
  let total = 0;
  for (let i = 1; i < strokePtsNorm.length; i++) {
    total += Math.hypot(strokePtsNorm[i].x - strokePtsNorm[i - 1].x, strokePtsNorm[i].y - strokePtsNorm[i - 1].y);
    cum.push(total);
  }
  if (total < 0.015) return null;
  const segs = Math.max(2, Math.min(5, total > 0.22 ? Math.max(numSegs, 4) : numSegs));
  const out = [];
  for (let k = 0; k <= segs; k++) {
    const target = (total * k) / segs;
    let idx = 1;
    while (idx < cum.length - 1 && cum[idx] < target) idx++;
    const segL = Math.max(1e-6, cum[idx] - cum[idx - 1]);
    const frac = Math.max(0, Math.min(1, (target - cum[idx - 1]) / segL));
    out.push({
      x: strokePtsNorm[idx - 1].x + (strokePtsNorm[idx].x - strokePtsNorm[idx - 1].x) * frac,
      y: strokePtsNorm[idx - 1].y + (strokePtsNorm[idx].y - strokePtsNorm[idx - 1].y) * frac,
    });
  }
  return out;
}

/**
 * 为「剥洋葱自动绑骨 / 单层自动生成骨链」计算指定图层的像素中轴链骨（返回归一化坐标）
 */
export function computeAutoChainsForLayer(item, anchors, cw, ch, partOverride = null) {
  const { layer, srcImg, bbox, role } = item;
  const part = partOverride || roleToOnionPart(role);
  const effRole = partOverride ? onionPartToRole(part, layer.name || '') : role;
  const partMeta = ONION_PART_META.find((p) => p.id === part) || ONION_PART_META[0];

  // 远景背景 / 纯特效默认不生成链骨（标记刚体/独立浮动）
  if (part === 'fx_bg') {
    return { part, parentBone: 'root', chains: [], skip: false };
  }
  // 头部/躯干核心若用户点单层自动生成，给出一根主干参考骨；否则灵活层用像素中轴多节链
  if (part === 'head') {
    const nx = anchors.headPivotX / Math.max(1, cw);
    const ny = anchors.headPivotY / Math.max(1, ch);
    const tx = anchors.headTopX / Math.max(1, cw);
    const ty = anchors.headTopY / Math.max(1, ch);
    return {
      part,
      parentBone: '身体',
      chains: [{ id: `c_${layer.id}_0`, color: '#22c55e', points: [{ x: nx, y: ny }, { x: tx, y: ty }] }],
      skip: false,
    };
  }
  if (part === 'body') {
    const bx = anchors.bodyPivotX / Math.max(1, cw);
    const by = anchors.bodyPivotY / Math.max(1, ch);
    const nx = anchors.headPivotX / Math.max(1, cw);
    const ny = anchors.headPivotY / Math.max(1, ch);
    return {
      part,
      parentBone: 'root',
      chains: [{ id: `c_${layer.id}_0`, color: '#00ff07', points: [{ x: bx, y: by }, { x: nx, y: ny }] }],
      skip: false,
    };
  }
  if (part === 'eye_face') {
    return { part, parentBone: '头部', chains: [], skip: true };
  }

  const weld = anchors.weldMap?.get(layer.id);
  const headCenterNorm = {
    x: anchors.headPivotX / Math.max(1, cw),
    y: (anchors.headTopY * 0.55 + anchors.headPivotY * 0.45) / Math.max(1, ch),
  };
  const rootTargetNorm = part === 'hair'
    ? headCenterNorm
    : (weld
      ? { x: weld.weldNormX, y: weld.weldNormY }
      : { x: anchors.bodyPivotX / Math.max(1, cw), y: anchors.bodyPivotY / Math.max(1, ch) });
  const splitCenterXNorm = (part === 'hair' ? anchors.headPivotX : anchors.bodyPivotX) / Math.max(1, cw);
  const uvBranches = _traceLayerChainsUV(srcImg, bbox, effRole, rootTargetNorm, splitCenterXNorm);
  const palette = part === 'hair' ? SPINE_HAIR_COLORS : (part === 'limb' ? ['#fffc00'] : SPINE_RIBBON_COLORS);
  const seedIdx = Math.floor(hashStr(layer.id || layer.name || '0') * palette.length);
  const chains = (uvBranches || []).map((br, bi) => ({
    id: `c_${layer.id}_${bi}`,
    color: palette[(seedIdx + bi) % palette.length] || partMeta.color,
    points: br.map((pt) => ({
      x: Math.max(0.005, Math.min(0.995, bbox.x + pt.u * bbox.w)),
      y: Math.max(0.005, Math.min(0.995, bbox.y + pt.v * bbox.h)),
    })),
  }));
  return {
    part,
    parentBone: resolveAnatomicalParentBone(part, layer.name || ''),
    chains,
    skip: chains.length === 0,
  };
}

/**
 * 预处理工程图层并计算解剖锚点（供剥洋葱自动/手动绑骨工作台调用）
 */
export function prepareOnionRigContext(drawList, cw, ch, animState) {
  const nonOrigTotal = drawList.reduce((acc, it) => acc + (it.isOrig ? 0 : 1), 0);
  const prepared = [];
  let idx = 0;
  for (const item of drawList) {
    if (item.isOrig) continue;
    const zNorm = nonOrigTotal > 1 ? idx / (nonOrigTotal - 1) : 0.5;
    idx++;
    const bbox = getTightBBoxNorm(item.srcImg);
    if (bbox.empty) continue;
    const role = classifyLayerRigRole(item.l, item.folderPath || '', zNorm, animState?.roleOverrides, bbox);
    prepared.push({ layer: item.l, srcImg: item.srcImg, bbox, role, zNorm });
  }
  const anchors = buildSharedAnchors(prepared, cw, ch, animState?.customPivots);
  // 按剥洋葱「由内主干向外层」顺序排好播片队列：躯干 -> 头部 -> 五官 -> 后发/侧发/前发 -> 服饰飘带 -> 四肢 -> 特效
  const partOrder = { body: 0, head: 1, eye_face: 2, cloth_acc: 3, limb: 4, hair: 5, fx_bg: 6 };
  const ordered = [...prepared].sort((a, b) => {
    const pa = partOrder[roleToOnionPart(a.role)] ?? 5;
    const pb = partOrder[roleToOnionPart(b.role)] ?? 5;
    if (pa !== pb) return pa - pb;
    return a.zNorm - b.zNorm;
  });
  return { prepared, ordered, anchors };
}

/**
 * 导出当前 Live2D / 剥洋葱绑骨配置摘要（供后端生成标准 Spine 4.2.40 专业骨架包 ZIP 使用）
 */
export function buildSpineRigBlueprint(drawList, cw, ch, animState) {
  const { prepared, anchors } = prepareOnionRigContext(drawList, cw, ch, animState);
  const roles = {};
  const welds = {};
  for (const it of prepared) {
    roles[it.layer.id] = it.role;
    const w = anchors.weldMap?.get(it.layer.id);
    if (w) {
      welds[it.layer.id] = { x: w.weldX, y: w.weldY, radius: w.weldRadius, hasOverlap: w.hasOverlap };
    }
  }
  return {
    anchors: {
      bodyPivotX: anchors.bodyPivotX,
      bodyPivotY: anchors.bodyPivotY,
      headPivotX: anchors.headPivotX,
      headPivotY: anchors.headPivotY,
      headTopX: anchors.headTopX,
      headTopY: anchors.headTopY,
      chinY: anchors.chinY,
      collarY: anchors.collarY,
      hasChestSeam: anchors.hasChestSeam,
      handPivotX: anchors.handPivotX,
      handPivotY: anchors.handPivotY,
      eyeLeftX: anchors.eyeLeftX,
      eyeLeftY: anchors.eyeLeftY,
      eyeRightX: anchors.eyeRightX,
      eyeRightY: anchors.eyeRightY,
    },
    roles,
    welds,
    userRig: animState?.userRig || null,
    spineRig: animState?.spineRig || null,
  };
}

// ============================================================================
// 6. 像素中轴自动多节 Spine 链骨追踪 + 专业 Spine 4.2 分色菱形骨架叠加层
// ============================================================================
const _CHAIN_UV_CACHE = new WeakMap();
let _chainScanCanvas = null;
let _chainScanCtx = null;

function _evalBezierGridPoint(cpX, cpY, u, v) {
  const iu = 1 - u, iv = 1 - v;
  const bu0 = iu * iu * iu, bu1 = 3 * iu * iu * u, bu2 = 3 * iu * u * u, bu3 = u * u * u;
  const bv0 = iv * iv * iv, bv1 = 3 * iv * iv * v, bv2 = 3 * iv * v * v, bv3 = v * v * v;
  const bu = [bu0, bu1, bu2, bu3];
  const bv = [bv0, bv1, bv2, bv3];
  let x = 0, y = 0;
  for (let r = 0; r < 4; r++) {
    const wv = bv[r];
    const rowOff = r * 4;
    for (let c = 0; c < 4; c++) {
      const w = wv * bu[c];
      x += cpX[rowOff + c] * w;
      y += cpY[rowOff + c] * w;
    }
  }
  return { x, y };
}

function _traceSingleBranchUV(alpha, sw, sh, bbox, rootTargetNorm, numSegs, xMinI, xMaxI) {
  const xs = [];
  const ys = [];
  const ws = [];
  let wSum = 0, mx = 0, my = 0;
  for (let y = 0; y < sh; y++) {
    const rowOff = y * sw;
    for (let x = xMinI; x < xMaxI; x++) {
      const a = alpha[rowOff + x];
      if (a >= 28) {
        xs.push(x);
        ys.push(y);
        ws.push(a);
        wSum += a;
        mx += x * a;
        my += y * a;
      }
    }
  }
  if (xs.length < 18 || wSum <= 0) return null;
  mx /= wSum;
  my /= wSum;

  let cxx = 0, cxy = 0, cyy = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    const w = ws[i];
    cxx += w * dx * dx;
    cxy += w * dx * dy;
    cyy += w * dy * dy;
  }
  cxx /= wSum; cxy /= wSum; cyy /= wSum;

  const trace = cxx + cyy;
  const det = Math.sqrt(Math.max(0, (cxx - cyy) * (cxx - cyy) + 4 * cxy * cxy));
  const eig1 = 0.5 * (trace + det);
  let vx, vy;
  if (Math.abs(cxy) > 1e-6) { vx = eig1 - cyy; vy = cxy; }
  else if (cxx >= cyy) { vx = 1; vy = 0; }
  else { vx = 0; vy = 1; }
  const vlen = Math.hypot(vx, vy) || 1;
  vx /= vlen; vy /= vlen;

  const projs = new Float32Array(xs.length);
  const sortedProjs = new Float32Array(xs.length);
  for (let i = 0; i < xs.length; i++) {
    const p = (xs[i] - mx) * vx + (ys[i] - my) * vy;
    projs[i] = p;
    sortedProjs[i] = p;
  }
  sortedProjs.sort();
  const tLo = sortedProjs[Math.floor(sortedProjs.length * 0.05)];
  const tHi = sortedProjs[Math.min(sortedProjs.length - 1, Math.floor(sortedProjs.length * 0.95))];
  if (tHi - tLo < 4) return null;

  const endLoNormX = bbox.x + ((mx + tLo * vx) / sw) * bbox.w;
  const endLoNormY = bbox.y + ((my + tLo * vy) / sh) * bbox.h;
  const endHiNormX = bbox.x + ((mx + tHi * vx) / sw) * bbox.w;
  const endHiNormY = bbox.y + ((my + tHi * vy) / sh) * bbox.h;
  const dLo = Math.hypot(endLoNormX - rootTargetNorm.x, endLoNormY - rootTargetNorm.y);
  const dHi = Math.hypot(endHiNormX - rootTargetNorm.x, endHiNormY - rootTargetNorm.y);
  const tStart = dHi < dLo ? tHi : tLo;
  const tEnd = dHi < dLo ? tLo : tHi;

  const bandHalf = Math.max(Math.abs(tEnd - tStart) / (numSegs * 1.45), 1.8);
  const pts = [];
  for (let k = 0; k <= numSegs; k++) {
    const tk = tStart + (tEnd - tStart) * (k / numSegs);
    let bx = 0, by = 0, bw = 0, cnt = 0;
    for (let i = 0; i < xs.length; i++) {
      if (Math.abs(projs[i] - tk) <= bandHalf) {
        const w = ws[i];
        bx += xs[i] * w;
        by += ys[i] * w;
        bw += w;
        cnt++;
      }
    }
    const cx = cnt >= 5 && bw > 0 ? bx / bw : mx + tk * vx;
    const cy = cnt >= 5 && bw > 0 ? by / bw : my + tk * vy;
    pts.push({
      u: Math.max(0.01, Math.min(0.99, cx / sw)),
      v: Math.max(0.01, Math.min(0.99, cy / sh)),
    });
  }
  if (pts.length >= 3) {
    for (let i = 1; i < pts.length - 1; i++) {
      pts[i] = {
        u: 0.22 * pts[i - 1].u + 0.56 * pts[i].u + 0.22 * pts[i + 1].u,
        v: 0.22 * pts[i - 1].v + 0.56 * pts[i].v + 0.22 * pts[i + 1].v,
      };
    }
  }
  return pts;
}

/**
 * 严格「从发根（上）→ 发梢（下）」逐行质心追链（专为刘海 / 颊边垂发 / 披发设计，数学上绝不会横穿额头或脸部！）
 */
function _traceVerticalLockUV(alpha, sw, sh, numSegs, maskFn) {
  let yMin = sh, yMax = -1, totalPx = 0;
  for (let y = 0; y < sh; y++) {
    const rowOff = y * sw;
    for (let x = 0; x < sw; x++) {
      if (alpha[rowOff + x] >= 28 && maskFn(x, y)) {
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
        totalPx++;
      }
    }
  }
  if (totalPx < 16 || yMax - yMin < 5) return null;
  const spanY = yMax - yMin;
  const yStart = yMin + spanY * 0.04;
  const yEnd = yMax - spanY * 0.03;
  const bandHalf = Math.max(spanY / (numSegs * 1.5), 1.6);

  const pts = [];
  let lastCx = sw * 0.5;
  for (let k = 0; k <= numSegs; k++) {
    const yk = yStart + (yEnd - yStart) * (k / numSegs);
    let bx = 0, by = 0, bw = 0, cnt = 0;
    const r0 = Math.max(0, Math.floor(yk - bandHalf));
    const r1 = Math.min(sh - 1, Math.ceil(yk + bandHalf));
    for (let y = r0; y <= r1; y++) {
      const rowOff = y * sw;
      for (let x = 0; x < sw; x++) {
        const a = alpha[rowOff + x];
        if (a >= 28 && maskFn(x, y)) {
          bx += x * a;
          by += y * a;
          bw += a;
          cnt++;
        }
      }
    }
    const cx = (cnt >= 3 && bw > 0) ? (bx / bw) : lastCx;
    const cy = (cnt >= 3 && bw > 0) ? (by / bw) : yk;
    lastCx = cx;
    pts.push({
      u: Math.max(0.01, Math.min(0.99, cx / sw)),
      v: Math.max(0.01, Math.min(0.99, cy / sh)),
    });
  }
  if (pts.length >= 3) {
    for (let i = 1; i < pts.length - 1; i++) {
      pts[i] = {
        u: 0.22 * pts[i - 1].u + 0.56 * pts[i].u + 0.22 * pts[i + 1].u,
        v: 0.22 * pts[i - 1].v + 0.56 * pts[i].v + 0.22 * pts[i + 1].v,
      };
    }
  }
  return pts;
}

/**
 * 2D 连通域 + 下半部发缕波峰拆分（自动把「中分刘海」拆成左/中/右 3 缕垂直向下骨链，把「左右颊边垂发」拆成左右 2 缕独立垂发，彻底杜绝横穿脸部的横骨！）
 */
function _segmentHairLocksUV(alpha, sw, sh, srcW, srcH, role) {
  const labels = new Int32Array(sw * sh);
  const comps = [];
  const queue = new Int32Array(sw * sh);
  let totalForeground = 0;
  let curLabel = 0;

  for (let i = 0; i < sw * sh; i++) {
    if (alpha[i] >= 28) totalForeground++;
  }
  if (totalForeground < 20) return [];

  for (let sy = 0; sy < sh; sy++) {
    for (let sx = 0; sx < sw; sx++) {
      const idx0 = sy * sw + sx;
      if (alpha[idx0] < 28 || labels[idx0] !== 0) continue;
      curLabel++;
      let head = 0, tail = 0;
      queue[tail++] = idx0;
      labels[idx0] = curLabel;
      let cnt = 0, minX = sx, maxX = sx, minY = sy, maxY = sy;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % sw;
        const cy = (cur - cx) / sw;
        cnt++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        // 4-邻域连通
        if (cx > 0 && alpha[cur - 1] >= 28 && labels[cur - 1] === 0) { labels[cur - 1] = curLabel; queue[tail++] = cur - 1; }
        if (cx + 1 < sw && alpha[cur + 1] >= 28 && labels[cur + 1] === 0) { labels[cur + 1] = curLabel; queue[tail++] = cur + 1; }
        if (cy > 0 && alpha[cur - sw] >= 28 && labels[cur - sw] === 0) { labels[cur - sw] = curLabel; queue[tail++] = cur - sw; }
        if (cy + 1 < sh && alpha[cur + sw] >= 28 && labels[cur + sw] === 0) { labels[cur + sw] = curLabel; queue[tail++] = cur + sw; }
      }
      if (cnt >= Math.max(22, totalForeground * 0.055) && (maxY - minY) >= 8) {
        comps.push({ label: curLabel, cnt, minX, maxX, minY, maxY, cx: (minX + maxX) * 0.5 });
      }
    }
  }
  // 先按像素面积从大到小选出真正的 3 缕主发块（避免边缘小碎渣挤掉右颊大垂发！），再按从左到右排序！
  comps.sort((a, b) => b.cnt - a.cnt);
  const mainComps = comps.slice(0, 3).sort((a, b) => a.cx - b.cx);

  const branches = [];
  const numSegs = role === 'back_hair' ? 4 : 3;
  const aspectPx = (srcW / Math.max(1, sw)) / (srcH / Math.max(1, sh));

  for (const comp of mainComps) {
    const cwL = (comp.maxX - comp.minX + 1) * aspectPx;
    const chL = comp.maxY - comp.minY + 1;
    const compAspect = cwL / Math.max(1, chL);

    // 若单个连通发片横向偏宽（如顶部相连的中分刘海 L08A、或左右相连的大后发 L13），自动按横向缕数切分为多条独立垂直向下发缕！
    if (compAspect > 0.84 && (comp.maxX - comp.minX) >= 14) {
      const nSub = (role === 'front_hair' && compAspect > 0.98) ? 3 : 2;
      // 在下半部 65% 找自然分缝谷底，若不明显则均匀切分
      const yMid = Math.floor(comp.minY + (comp.maxY - comp.minY) * 0.35);
      const colMass = new Float32Array(sw);
      for (let x = comp.minX; x <= comp.maxX; x++) {
        let s = 0;
        for (let y = yMid; y <= comp.maxY; y++) {
          const id = y * sw + x;
          if (labels[id] === comp.label) s += alpha[id];
        }
        colMass[x] = s;
      }
      const cuts = [comp.minX];
      const spanX = comp.maxX - comp.minX;
      for (let k = 1; k < nSub; k++) {
        const ideal = Math.round(comp.minX + (spanX * k) / nSub);
        const searchR = Math.max(2, Math.floor(spanX * 0.14));
        let bestX = ideal;
        let bestVal = Infinity;
        for (let x = Math.max(comp.minX + 3, ideal - searchR); x <= Math.min(comp.maxX - 3, ideal + searchR); x++) {
          if (colMass[x] < bestVal) {
            bestVal = colMass[x];
            bestX = x;
          }
        }
        cuts.push(bestX);
      }
      cuts.push(comp.maxX + 1);

      for (let k = 0; k < nSub; k++) {
        const x0 = cuts[k];
        const x1 = cuts[k + 1];
        const br = _traceVerticalLockUV(alpha, sw, sh, numSegs, (x, y) => x >= x0 && x < x1 && labels[y * sw + x] === comp.label);
        if (br) branches.push(br);
      }
    } else {
      const br = _traceVerticalLockUV(alpha, sw, sh, numSegs, (x, y) => labels[y * sw + x] === comp.label);
      if (br) branches.push(br);
    }
  }
  return branches.slice(0, 4);
}

/**
 * 长后发智能流向追链（支持「单向大风长波浪」与「左右对称双翼长发」两种真实形态！）：
 * - 若后发明显单侧迎风飘扬（如 reachR / reachL > 1.42，流萤 L13 暗影大发浪）：
 *   以内弯圆心做极角扫描，从脑后/颈侧发根起骨 → 沿真实发丝笔触向上翻越头顶 → 一路顺风甩到远端发尾（完整连续单条 S 型弧链，绝不横切发丝！）
 * - 若后发左右基本对称：分左右两翼从头心向外径向辐射追链！
 */
function _traceBackHairRadialUV(alpha, sw, sh, bbox, headCenterNorm, splitCenterXNorm) {
  const hx = ((headCenterNorm.x - bbox.x) / Math.max(1e-4, bbox.w)) * sw;
  const hy = ((headCenterNorm.y - bbox.y) / Math.max(1e-4, bbox.h)) * sh;
  const splitX = ((splitCenterXNorm - bbox.x) / Math.max(1e-4, bbox.w)) * sw;

  // 1. 先探测左右延伸比，判断是否属于「单向大风整片甩发」
  let xMin = sw, xMax = -1, yMax = -1, totalPx = 0;
  for (let y = 0; y < sh; y++) {
    const rowOff = y * sw;
    for (let x = 0; x < sw; x++) {
      if (alpha[rowOff + x] >= 28) {
        if (x < xMin) xMin = x;
        if (x > xMax) xMax = x;
        if (y > yMax) yMax = y;
        totalPx++;
      }
    }
  }
  if (totalPx < 30 || xMax <= xMin) return [];

  const reachL = Math.max(1, hx - xMin);
  const reachR = Math.max(1, xMax - hx);
  const windRight = reachR > reachL * 1.42 && (xMax - xMin) > sh * 0.75;
  const windLeft = reachL > reachR * 1.42 && (xMax - xMin) > sh * 0.75;

  if (windRight || windLeft) {
    // 单向大风发浪：以内弯圆心做极角切片，严格顺着发丝弧线从脑后发根 -> 翻越头顶 -> 远端发尾！
    const headSpanX = Math.max(sw * 0.14, Math.min(reachL, reachR) * 0.65);
    const cxBend = windRight ? (hx + headSpanX * 0.28) : (hx - headSpanX * 0.28);
    const cyBend = Math.max(hy + headSpanX * 0.85, yMax * 0.92 + headSpanX * 0.35);

    const xs = [], ys = [], ws = [], angs = [];
    for (let y = 0; y < sh; y++) {
      const rowOff = y * sw;
      for (let x = 0; x < sw; x++) {
        const a = alpha[rowOff + x];
        if (a >= 28) {
          xs.push(x);
          ys.push(y);
          ws.push(a);
          let deg = (Math.atan2(y - cyBend, x - cxBend) * 180) / Math.PI;
          if (windRight) {
            if (deg > 60) deg -= 360; // 左下(-170) -> 头顶(-90) -> 右侧(-20) 单调递增！
          } else {
            if (deg < -120) deg += 360; // 右下(-10) -> 头顶(-90) -> 左侧(-170) 反转处理
            deg = -deg; // 统一单调递增：从右下发根 -> 头顶 -> 左端发尾
          }
          angs.push(deg);
        }
      }
    }
    if (angs.length >= 30) {
      const sortedA = Float32Array.from(angs).sort();
      const aLo = sortedA[Math.floor(sortedA.length * 0.03)];
      const aHi = sortedA[Math.min(sortedA.length - 1, Math.floor(sortedA.length * 0.97))];
      const numSegs = 6;
      const band = Math.max((aHi - aLo) / (numSegs * 1.42), 6.0);
      const rootRefX = windRight ? (hx - headSpanX * 0.48) : (hx + headSpanX * 0.48);
      const rootRefY = hy + headSpanX * 0.35;
      const pts = [];
      for (let k = 0; k <= numSegs; k++) {
        const ak = aLo + (aHi - aLo) * (k / numSegs);
        let bx = 0, by = 0, bw = 0, cnt = 0;
        for (let i = 0; i < xs.length; i++) {
          if (Math.abs(angs[i] - ak) <= band) {
            let w = ws[i];
            if (k === 0) {
              // 第 1 根起点向脑后发根聚拢，避免被最外侧单根细飘丝拉跑！
              const dh = Math.hypot(xs[i] - rootRefX, ys[i] - rootRefY);
              w *= Math.exp(-((dh / Math.max(8, headSpanX * 0.92)) ** 2));
            }
            bx += xs[i] * w;
            by += ys[i] * w;
            bw += w;
            cnt++;
          }
        }
        if (cnt >= 4 && bw > 1e-4) {
          pts.push({
            u: Math.max(0.01, Math.min(0.99, (bx / bw) / sw)),
            v: Math.max(0.01, Math.min(0.99, (by / bw) / sh)),
          });
        }
      }
      if (pts.length >= 4) {
        for (let pass = 0; pass < 2; pass++) {
          for (let i = 1; i < pts.length - 1; i++) {
            pts[i] = {
              u: 0.24 * pts[i - 1].u + 0.52 * pts[i].u + 0.24 * pts[i + 1].u,
              v: 0.24 * pts[i - 1].v + 0.52 * pts[i].v + 0.24 * pts[i + 1].v,
            };
          }
        }
        return [pts];
      }
    }
  }

  const traceSide = (isLeft) => {
    const xs = [], ys = [], ws = [], rs = [];
    let totalW = 0;
    for (let y = 0; y < sh; y++) {
      const rowOff = y * sw;
      for (let x = 0; x < sw; x++) {
        if (isLeft ? x > splitX + 3 : x < splitX - 3) continue;
        const a = alpha[rowOff + x];
        if (a >= 28) {
          xs.push(x);
          ys.push(y);
          ws.push(a);
          rs.push(Math.hypot(x - hx, y - hy));
          totalW += a;
        }
      }
    }
    if (xs.length < 24 || totalW <= 0) return null;
    const sortedR = Float32Array.from(rs).sort();
    const rMin = sortedR[Math.floor(sortedR.length * 0.03)];
    const rMax = sortedR[Math.min(sortedR.length - 1, Math.floor(sortedR.length * 0.96))];
    if (rMax - rMin < 7) return null;

    const numSegs = 4;
    const bandHalf = Math.max((rMax - rMin) / (numSegs * 1.35), 2.5);
    const pts = [];
    for (let k = 0; k <= numSegs; k++) {
      const rk = rMin + (rMax - rMin) * (k / numSegs);
      let bx = 0, by = 0, bw = 0, cnt = 0;
      for (let i = 0; i < xs.length; i++) {
        if (Math.abs(rs[i] - rk) <= bandHalf) {
          const w = ws[i];
          bx += xs[i] * w;
          by += ys[i] * w;
          bw += w;
          cnt++;
        }
      }
      let cx = (cnt >= 4 && bw > 0) ? (bx / bw) : (pts.length ? pts[pts.length - 1].u * sw : hx);
      let cy = (cnt >= 4 && bw > 0) ? (by / bw) : (pts.length ? pts[pts.length - 1].v * sh : hy);
      // 第 1 根起点向头心靠拢，确保所有头发骨骼第一根都真正从头部出发！
      if (k === 0) {
        const clampedHx = Math.max(0, Math.min(sw - 1, hx));
        const clampedHy = Math.max(0, Math.min(sh - 1, hy));
        cx = cx * 0.55 + clampedHx * 0.45;
        cy = cy * 0.55 + clampedHy * 0.45;
      }
      pts.push({
        u: Math.max(0.01, Math.min(0.99, cx / sw)),
        v: Math.max(0.01, Math.min(0.99, cy / sh)),
      });
    }
    // 两次轻量平滑，保证大发浪骨链呈优雅连续的 S 型弧线
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < pts.length - 1; i++) {
        pts[i] = {
          u: 0.24 * pts[i - 1].u + 0.52 * pts[i].u + 0.24 * pts[i + 1].u,
          v: 0.24 * pts[i - 1].v + 0.52 * pts[i].v + 0.24 * pts[i + 1].v,
        };
      }
    }
    return pts;
  };

  const branches = [];
  const leftBr = traceSide(true);
  const rightBr = traceSide(false);
  if (leftBr) branches.push(leftBr);
  if (rightBr) branches.push(rightBr);
  return branches;
}

/**
 * 颊边侧发（如 L08B 左右颊边垂发）：按头中心 X 干净分左右两颊，各取主发缕从头部/鬓角向下追链，绝不挤出 4 条杂碎短骨！
 */
function _traceSideHairLocksUV(alpha, sw, sh, bbox, headCenterNorm, splitCenterXNorm) {
  const splitX = Math.max(4, Math.min(sw - 4, Math.round(((splitCenterXNorm - bbox.x) / Math.max(1e-4, bbox.w)) * sw)));
  const hx = Math.max(0, Math.min(sw - 1, ((headCenterNorm.x - bbox.x) / Math.max(1e-4, bbox.w)) * sw));
  const hy = Math.max(0, Math.min(sh - 1, ((headCenterNorm.y - bbox.y) / Math.max(1e-4, bbox.h)) * sh));
  const branches = [];

  for (const isLeft of [true, false]) {
    const xMin = isLeft ? 0 : splitX;
    const xMax = isLeft ? splitX : sw;
    const br = _traceVerticalLockUV(alpha, sw, sh, 3, (x, y) => x >= xMin && x < xMax);
    if (br && br.length >= 2) {
      // 第 1 根起点向太阳穴/头部方向柔和衔接，确保从头部出发！
      const p0x = br[0].u * sw;
      const p0y = br[0].v * sh;
      br[0] = {
        u: Math.max(0.01, Math.min(0.99, (p0x * 0.72 + hx * 0.28) / sw)),
        v: Math.max(0.01, Math.min(0.99, (p0y * 0.72 + Math.min(p0y, hy) * 0.28) / sh)),
      };
      branches.push(br);
    }
  }
  return branches;
}

function _traceLayerChainsUV(srcImg, bbox, role, rootTargetNorm, splitCenterXNorm) {
  if (!srcImg || !srcImg.width || !srcImg.height) return null;
  const cacheKey = `v4|${role}|${Math.round(rootTargetNorm.x * 20)}|${Math.round(rootTargetNorm.y * 20)}|${Math.round(splitCenterXNorm * 20)}`;
  let byKey = _CHAIN_UV_CACHE.get(srcImg);
  if (byKey && byKey.has(cacheKey)) return byKey.get(cacheKey);

  if (!_chainScanCanvas) {
    _chainScanCanvas = document.createElement('canvas');
    _chainScanCtx = _chainScanCanvas.getContext('2d', { willReadFrequently: true });
  }
  const srcW = Math.max(1, Math.round(bbox.w * srcImg.width));
  const srcH = Math.max(1, Math.round(bbox.h * srcImg.height));
  const scale = Math.min(1, 128 / Math.max(srcW, srcH));
  const sw = Math.max(12, Math.round(srcW * scale));
  const sh = Math.max(12, Math.round(srcH * scale));
  _chainScanCanvas.width = sw;
  _chainScanCanvas.height = sh;
  _chainScanCtx.clearRect(0, 0, sw, sh);
  _chainScanCtx.drawImage(
    srcImg,
    bbox.x * srcImg.width, bbox.y * srcImg.height, srcW, srcH,
    0, 0, sw, sh
  );
  const data = _chainScanCtx.getImageData(0, 0, sw, sh).data;
  const alpha = new Uint8Array(sw * sh);
  for (let i = 0; i < sw * sh; i++) alpha[i] = data[i * 4 + 3];

  const branches = [];
  // 1. 长后发（如 L13 暗影长后发浪潮）：从头心出发，按径向距离 r 向左右两翼发尾辐射追链！
  if (role === 'back_hair') {
    const radialBranches = _traceBackHairRadialUV(alpha, sw, sh, bbox, rootTargetNorm, splitCenterXNorm);
    if (radialBranches.length) branches.push(...radialBranches);
  }
  // 2. 颊边侧发（如 L08B 左右颊边垂发）：按头中心干净分左右两颊，从头部/鬓角向下垂落追链！
  if (!branches.length && role === 'side_hair') {
    const sideLocks = _traceSideHairLocksUV(alpha, sw, sh, bbox, rootTargetNorm, splitCenterXNorm);
    if (sideLocks.length) branches.push(...sideLocks);
  }
  // 3. 前发刘海（如 L08A 中分碎刘海）：2D 连通域 + 3 缕垂直向下发链，第一根全部从发际线/头顶出发！
  if (!branches.length && role === 'front_hair') {
    const hairLocks = _segmentHairLocksUV(alpha, sw, sh, srcW, srcH, role);
    if (hairLocks.length) branches.push(...hairLocks);
  }
  if (!branches.length) {
    const splitFrac = (splitCenterXNorm - bbox.x) / Math.max(1e-4, bbox.w);
    const shouldDual = (role === 'body_cloth') && srcW > srcH * 1.12 && splitFrac >= 0.22 && splitFrac <= 0.78;
    if (shouldDual) {
      const splitI = Math.max(4, Math.min(sw - 4, Math.round(splitFrac * sw)));
      const leftBr = _traceSingleBranchUV(alpha, sw, sh, bbox, rootTargetNorm, 3, 0, splitI);
      const rightBr = _traceSingleBranchUV(alpha, sw, sh, bbox, rootTargetNorm, 3, splitI, sw);
      if (leftBr && rightBr) {
        branches.push(leftBr, rightBr);
      }
    }
  }
  if (!branches.length) {
    const numSegs = (role === 'back_hair' || role === 'body_acc') ? 4 : 3;
    const single = _traceSingleBranchUV(alpha, sw, sh, bbox, rootTargetNorm, numSegs, 0, sw);
    if (single) branches.push(single);
  }

  if (!byKey) {
    byKey = new Map();
    _CHAIN_UV_CACHE.set(srcImg, byKey);
  }
  byKey.set(cacheKey, branches);
  return branches;
}

const SPINE_HAIR_COLORS = ['#0095ff', '#38e8ff', '#a855f7', '#ec4899', '#4f46e5', '#22d3ee'];
const SPINE_RIBBON_COLORS = ['#ff6700', '#ffb000', '#ff3b7f', '#10b981'];

function _drawSpineDiamond(ctx, x0, y0, x1, y1, color, invZ, widthScale = 1.0, fillAlpha = 0.28) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 2) return;
  const nx = -dy / len;
  const ny = dx / len;
  const bw = Math.max(3.2 * invZ, Math.min(11 * invZ * widthScale, len * 0.14));
  const mx = x0 + dx * 0.18;
  const my = y0 + dy * 0.18;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(mx + nx * bw, my + ny * bw);
  ctx.lineTo(x1, y1);
  ctx.lineTo(mx - nx * bw, my - ny * bw);
  ctx.closePath();
  ctx.globalAlpha = fillAlpha;
  ctx.fillStyle = color;
  ctx.fill();
  ctx.globalAlpha = 0.96;
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.5, 2.0 * widthScale) * invZ;
  ctx.stroke();

  // 骨节中心白点
  ctx.beginPath();
  ctx.arc(x0, y0, Math.max(2.6, 3.6 * widthScale) * invZ, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 1.4 * invZ;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.restore();
}

function _drawSpineCross(ctx, x, y, color, invZ, size = 8.5) {
  const r = size * invZ;
  ctx.save();
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 4.2 * invZ;
  ctx.beginPath();
  ctx.moveTo(x - r, y); ctx.lineTo(x + r, y);
  ctx.moveTo(x, y - r); ctx.lineTo(x, y + r);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = 2.4 * invZ;
  ctx.beginPath();
  ctx.moveTo(x - r, y); ctx.lineTo(x + r, y);
  ctx.moveTo(x, y - r); ctx.lineTo(x, y + r);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(x, y, 2.8 * invZ, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();
}

function _drawSpineLabel(ctx, x, y, text, color, invZ, dir = 'right') {
  if (!text || dir === 'none') return;
  ctx.save();
  const fs = Math.round(11 * invZ);
  ctx.font = `700 ${fs}px "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif`;
  const padX = 7 * invZ;
  const h = 18 * invZ;
  const tw = ctx.measureText(text).width + padX * 2;
  let bx = x + 12 * invZ;
  let by = y - h * 0.5;
  if (dir === 'left') {
    bx = x - tw - 12 * invZ;
  } else if (dir === 'top') {
    bx = x - tw * 0.5;
    by = y - h - 12 * invZ;
  } else if (dir === 'bottom') {
    bx = x - tw * 0.5;
    by = y + 12 * invZ;
  }
  ctx.fillStyle = 'rgba(10, 15, 28, 0.86)';
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.2 * invZ;
  ctx.beginPath();
  ctx.roundRect?.(bx, by, tw, h, 4 * invZ) ?? ctx.rect(bx, by, tw, h);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#f8fafc';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + padX, by + h * 0.52);
  ctx.restore();
}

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
      if (it.isMaster || it.isControl) continue;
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
    let hairColorIdx = 0;
    let ribbonColorIdx = 0;

    // 第一遍：先画所有像素追踪的多节 Spine 菱形链骨（发丝 / 飘带 / 裙摆 / 手臂）
    for (const it of items) {
      if (it.isMaster || it.isControl) continue;
      const isSel = it.layerId === selectedId;
      const isHov = it.layerId === hoveredPivotId;

      if (it.isChain && it.chainsPx?.length) {
        const isHair = (it.role === 'front_hair' || it.role === 'side_hair' || it.role === 'back_hair');
        const isHand = (it.role === 'hand');
        for (let bi = 0; bi < it.chainsPx.length; bi++) {
          const pts = it.chainsPx[bi];
          let col;
          if (isHov) col = '#34d399';
          else if (it.chainColors?.[bi]) col = it.chainColors[bi];
          else if (isHand) col = '#fffc00';
          else if (isHair) col = SPINE_HAIR_COLORS[(hairColorIdx++) % SPINE_HAIR_COLORS.length];
          else col = SPINE_RIBBON_COLORS[(ribbonColorIdx++) % SPINE_RIBBON_COLORS.length];

          const wScale = (isSel || isHov) ? 1.25 : 0.92;
          for (let k = 0; k < pts.length - 1; k++) {
            _drawSpineDiamond(ctx, pts[k].x, pts[k].y, pts[k + 1].x, pts[k + 1].y, col, invZ, wScale, (isSel || isHov) ? 0.40 : 0.26);
          }
          // 链梢微光点
          const endPt = pts[pts.length - 1];
          ctx.save();
          ctx.beginPath();
          ctx.arc(endPt.x, endPt.y, 2.8 * invZ, 0, Math.PI * 2);
          ctx.fillStyle = col;
          ctx.fill();
          ctx.restore();
        }
        if (isHov) {
          _drawSpineLabel(ctx, it.rootX, it.rootY, `链骨 · ${(it.name || '').slice(0, 10)}`, '#34d399', invZ, 'top');
        }
      } else if (it.role === 'fx') {
        // 特效层（蝴蝶/羽毛/光团）用小冰青十字标出
        _drawSpineCross(ctx, it.bboxPx.x + it.bboxPx.w * 0.5, it.bboxPx.y + it.bboxPx.h * 0.5, '#5ef2d6', invZ, 5.5);
      }
    }

    // 第二遍：画专业主干骨骼（身体/脖颈绿骨 + 2.5D 转面/左右胸/头发总控十字 + 左右眼椭圆）
    for (const it of items) {
      if (!it.isMaster && !it.isControl) continue;
      const isHov = it.layerId === hoveredPivotId;
      const col = isHov ? '#34d399' : (it.color || '#00ff07');

      if (it.isControl) {
        _drawSpineCross(ctx, it.rootX, it.rootY, col, invZ, 7.5);
        _drawSpineLabel(ctx, it.rootX, it.rootY, it.name, col, invZ, it.labelDir || 'right');
      } else if (it.role === 'eye_pin') {
        if (it.eyeRx && it.eyeRy) {
          ctx.save();
          ctx.strokeStyle = col;
          ctx.lineWidth = (isHov ? 2.4 : 1.6) * invZ;
          ctx.setLineDash([4 * invZ, 3 * invZ]);
          ctx.beginPath();
          ctx.ellipse(it.rootX, it.rootY, it.eyeRx, it.eyeRy, 0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
        _drawSpineCross(ctx, it.rootX, it.rootY, col, invZ, isHov ? 9.5 : 7.5);
        _drawSpineLabel(ctx, it.rootX, it.rootY, isHov ? `拖动·${it.name}` : it.name, col, invZ, it.labelDir || 'left');
      } else if (it.isMaster) {
        _drawSpineDiamond(ctx, it.rootX, it.rootY, it.tipX, it.tipY, col, invZ, isHov ? 1.45 : 1.25, 0.34);
        // 可拖拽主关节外圈高亮
        ctx.save();
        ctx.beginPath();
        ctx.arc(it.rootX, it.rootY, (isHov ? 8.5 : 6.2) * invZ, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.lineWidth = 2.0 * invZ;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
        ctx.restore();
        _drawSpineLabel(ctx, it.rootX, it.rootY, isHov ? `拖动·${it.name}` : it.name, col, invZ, it.labelDir || 'bottom');
      }
    }
  }
  ctx.restore();
}

export function hitTestCharRigPivot(artX, artY, zoom = 1) {
  const hitRadius = 15 / Math.max(0.15, zoom);
  let best = null;
  let bestDist = hitRadius;
  for (let i = lastRigFrameMeta.items.length - 1; i >= 0; i--) {
    const it = lastRigFrameMeta.items[i];
    if (it.isControl) continue;
    const d = Math.hypot(artX - it.rootX, artY - it.rootY);
    if (d <= bestDist) {
      bestDist = d;
      best = it;
    }
  }
  return best;
}

/**
 * 剥洋葱逐层绑骨模式专属画布叠加层：
 * - 淡色显示其余已绑层的骨骼参考
 * - 高亮显示当前独显层的所有链骨（带可拖拽骨节白点）
 * - 实时绘制正在点击拉骨的橡皮筋菱形预览 / Shift 一笔刷骨轨迹
 * - 父子级确认阶段绘制虚线父子连线箭头（直观验证 头发->头部、四肢->身体！）
 */
export function drawOnionRigOverlay(ctx, cw, ch, onionRig, userRigLayers, { zoom = 1, cursorArt = null } = {}) {
  if (!onionRig?.active) return;
  const invZ = 1 / Math.max(0.15, zoom);
  const curId = onionRig.currentLayerId;
  const layersMap = userRigLayers || {};
  const anchors = onionRig.anchors || null;

  ctx.save();

  // 1. 画极淡的解剖主干参考（身体 -> 脖颈 -> 头顶）
  if (anchors) {
    ctx.save();
    ctx.globalAlpha = onionRig.showParentLinks ? 0.92 : 0.48;
    _drawSpineDiamond(ctx, anchors.bodyPivotX, anchors.bodyPivotY, anchors.headPivotX, anchors.headPivotY, '#00ff07', invZ, 1.05, 0.18);
    _drawSpineDiamond(ctx, anchors.headPivotX, anchors.headPivotY, anchors.headTopX, anchors.headTopY, '#00ff07', invZ, 1.0, 0.18);
    if (onionRig.showParentLinks) {
      _drawSpineLabel(ctx, anchors.bodyPivotX, anchors.bodyPivotY, '主干·身体', '#00ff07', invZ, 'bottom');
      _drawSpineLabel(ctx, anchors.headTopX, anchors.headTopY, '主干·头部/头发总控', '#38bdf8', invZ, 'top');
    }
    ctx.restore();
  }

  // 2. 画其他已绑好图层的参考骨骼（30% 透明，或父子级确认阶段 75% 透明）
  if (onionRig.showOtherBones || onionRig.showParentLinks) {
    ctx.save();
    ctx.globalAlpha = onionRig.showParentLinks ? 0.85 : 0.28;
    for (const [lid, cfg] of Object.entries(layersMap)) {
      if (lid === curId || cfg.skip || !cfg.chains?.length) continue;
      for (const chObj of cfg.chains) {
        const pts = chObj.points || [];
        if (pts.length < 2) continue;
        const col = chObj.color || '#38bdf8';
        for (let k = 0; k < pts.length - 1; k++) {
          _drawSpineDiamond(ctx, pts[k].x * cw, pts[k].y * ch, pts[k + 1].x * cw, pts[k + 1].y * ch, col, invZ, 0.85, 0.18);
        }
      }
    }
    ctx.restore();
  }

  // 3. 父子级确认阶段：用彩色虚线把每条链的起骨点连到它的解剖父骨！
  if (onionRig.showParentLinks && anchors) {
    const parentPos = (pName) => {
      if (pName === '头发总控') return [anchors.headTopX, anchors.headTopY];
      if (pName === '头部') return [anchors.headPivotX, anchors.headPivotY];
      if (pName === '身体') return [anchors.bodyPivotX, anchors.bodyPivotY];
      if (pName && pName.startsWith('chain:')) {
        const refLid = pName.slice(6);
        const refPts = layersMap[refLid]?.chains?.[0]?.points;
        if (refPts?.length) return [refPts[refPts.length - 1].x * cw, refPts[refPts.length - 1].y * ch];
      }
      return null;
    };
    ctx.save();
    ctx.setLineDash([6 * invZ, 5 * invZ]);
    ctx.lineWidth = 1.8 * invZ;
    for (const [lid, cfg] of Object.entries(layersMap)) {
      if (cfg.skip || !cfg.chains?.length) continue;
      const pPos = parentPos(cfg.parentBone);
      if (!pPos) continue;
      const partMeta = ONION_PART_META.find((p) => p.id === cfg.part);
      const col = partMeta?.color || '#38bdf8';
      ctx.strokeStyle = col;
      for (const chObj of cfg.chains) {
        if (!chObj.points?.length) continue;
        const rx = chObj.points[0].x * cw;
        const ry = chObj.points[0].y * ch;
        ctx.beginPath();
        ctx.moveTo(pPos[0], pPos[1]);
        ctx.lineTo(rx, ry);
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  // 4. 画当前独显层的「接触焊点」参考光圈（如果有）
  const curWeld = anchors?.weldMap?.get(curId);
  if (curWeld && curWeld.hasOverlap && !onionRig.showParentLinks) {
    ctx.save();
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.85)';
    ctx.fillStyle = 'rgba(52, 211, 153, 0.14)';
    ctx.lineWidth = 2.0 * invZ;
    ctx.setLineDash([5 * invZ, 4 * invZ]);
    ctx.beginPath();
    ctx.arc(curWeld.weldX, curWeld.weldY, Math.max(16 * invZ, Math.min(44 * invZ, curWeld.weldRadius * 0.55)), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);
    _drawSpineLabel(ctx, curWeld.weldX, curWeld.weldY, '建议起骨焊点', '#34d399', invZ, 'top');
    ctx.restore();
  }

  // 5. 高亮画当前层已拉好的全部骨链 + 可拖拽骨节控制点
  const curCfg = layersMap[curId];
  if (curCfg && !curCfg.skip && curCfg.chains?.length) {
    for (let ci = 0; ci < curCfg.chains.length; ci++) {
      const chObj = curCfg.chains[ci];
      const pts = chObj.points || [];
      const col = chObj.color || '#38bdf8';
      for (let k = 0; k < pts.length - 1; k++) {
        _drawSpineDiamond(ctx, pts[k].x * cw, pts[k].y * ch, pts[k + 1].x * cw, pts[k + 1].y * ch, col, invZ, 1.25, 0.36);
      }
      for (let k = 0; k < pts.length; k++) {
        const px = pts[k].x * cw;
        const py = pts[k].y * ch;
        const isRoot = (k === 0);
        const isHov = onionRig.hoveredJoint && onionRig.hoveredJoint.chainIdx === ci && onionRig.hoveredJoint.ptIdx === k;
        ctx.save();
        ctx.beginPath();
        ctx.arc(px, py, (isHov ? 8.5 : isRoot ? 7.2 : 5.4) * invZ, 0, Math.PI * 2);
        ctx.fillStyle = isHov ? '#34d399' : (isRoot ? col : '#ffffff');
        ctx.fill();
        ctx.lineWidth = 2.2 * invZ;
        ctx.strokeStyle = isRoot ? '#ffffff' : col;
        ctx.stroke();
        ctx.restore();
        if (isRoot) {
          _drawSpineLabel(ctx, px, py, `链${ci + 1}·根`, col, invZ, 'left');
        }
      }
    }
  }

  // 6. 画正在逐点点击拉骨的草稿链 + 跟随鼠标的橡皮筋预览骨
  const draft = onionRig.draftPoints || [];
  if (draft.length > 0) {
    const col = '#fbbf24';
    for (let k = 0; k < draft.length - 1; k++) {
      _drawSpineDiamond(ctx, draft[k].x * cw, draft[k].y * ch, draft[k + 1].x * cw, draft[k + 1].y * ch, col, invZ, 1.25, 0.40);
    }
    const last = draft[draft.length - 1];
    if (cursorArt) {
      ctx.save();
      ctx.globalAlpha = 0.78;
      _drawSpineDiamond(ctx, last.x * cw, last.y * ch, cursorArt.x, cursorArt.y, '#fef08a', invZ, 1.05, 0.22);
      ctx.restore();
    }
    for (let k = 0; k < draft.length; k++) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(draft[k].x * cw, draft[k].y * ch, (k === 0 ? 7.5 : 5.5) * invZ, 0, Math.PI * 2);
      ctx.fillStyle = k === 0 ? '#fbbf24' : '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2 * invZ;
      ctx.strokeStyle = '#0f172a';
      ctx.stroke();
      ctx.restore();
    }
  }

  // 7. 画 Shift+拖拽「一笔刷骨」实时自由曲线
  const stroke = onionRig.brushStroke || [];
  if (stroke.length >= 2) {
    ctx.save();
    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 3.5 * invZ;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(stroke[0].x * cw, stroke[0].y * ch);
    for (let i = 1; i < stroke.length; i++) ctx.lineTo(stroke[i].x * cw, stroke[i].y * ch);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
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
