/**
 * LayerCraft Studio · 集中状态容器 + 完整撤销/重做栈 (Undo/Redo) + 分工程视图记忆
 */
export function flattenTree(nodes = [], parentHidden = false, parentOpacity = 100) {
  const out = [];
  for (const n of nodes) {
    if (n.kind === 'folder') {
      out.push(...flattenTree(n.children || [], parentHidden, parentOpacity));
    } else {
      out.push(n);
    }
  }
  return out;
}

export function findNode(nodes = [], id) {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.kind === 'folder') {
      const hit = findNode(n.children || [], id);
      if (hit) return hit;
    }
  }
  return null;
}

export function findAncestors(nodes = [], targetId, acc = []) {
  for (const n of nodes) {
    if (n.id === targetId) return acc;
    if (n.kind === 'folder') {
      const res = findAncestors(n.children || [], targetId, [...acc, n]);
      if (res) return res;
    }
  }
  return null;
}

export function getDescendantLayerIds(node) {
  if (!node) return [];
  if (node.kind !== 'folder') return [node.id];
  const ids = [];
  for (const ch of node.children || []) ids.push(...getDescendantLayerIds(ch));
  return ids;
}

export function getAllNodeIds(nodes = []) {
  const out = [];
  for (const n of nodes) {
    out.push(n.id);
    if (n.kind === 'folder') out.push(...getAllNodeIds(n.children || []));
  }
  return out;
}

export class UndoStack {
  constructor(limit = 50) {
    this.limit = Math.max(5, Math.min(200, Number(limit) || 50));
    this.past = [];
    this.future = [];
    this._seq = 0;
    this._jumping = false;
    this.onChange = null;
  }

  _emit() {
    try { this.onChange?.(); } catch (e) {}
  }

  setLimit(limit) {
    const next = Math.max(5, Math.min(200, Math.round(Number(limit) || 50)));
    this.limit = next;
    while (this.past.length > this.limit) this.past.shift();
    this._emit();
  }

  push(cmd) {
    if (!cmd) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const entry = {
      ...cmd,
      _id: ++this._seq,
      time: cmd.time || `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
    };
    this.past.push(entry);
    while (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this._emit();
  }

  async undo() {
    const cmd = this.past.pop();
    if (!cmd) return null;
    await cmd.undo();
    this.future.push(cmd);
    this._emit();
    return cmd.label;
  }

  async redo() {
    const cmd = this.future.pop();
    if (!cmd) return null;
    await cmd.redo();
    this.past.push(cmd);
    this._emit();
    return cmd.label;
  }

  /**
   * 跳转到历史记录中的指定位置（targetPastCount = 0 表示回到初始态，past.length 表示当前态）
   */
  async jumpTo(targetPastCount) {
    if (this._jumping) return false;
    const total = this.past.length + this.future.length;
    const target = Math.max(0, Math.min(total, Math.round(Number(targetPastCount) || 0)));
    if (target === this.past.length) return false;
    this._jumping = true;
    try {
      while (this.past.length > target) {
        const cmd = this.past.pop();
        if (!cmd) break;
        await cmd.undo();
        this.future.push(cmd);
      }
      while (this.past.length < target) {
        const cmd = this.future.pop();
        if (!cmd) break;
        await cmd.redo();
        this.past.push(cmd);
      }
      this._emit();
      return true;
    } finally {
      this._jumping = false;
    }
  }

  getEntries() {
    const redoList = [...this.future].reverse();
    return {
      limit: this.limit,
      currentIndex: this.past.length, // 0 = 初始态，1..N = 对应步骤
      past: this.past,
      future: redoList,
      total: this.past.length + redoList.length,
    };
  }

  clear() {
    this.past = [];
    this.future = [];
    this._emit();
  }

  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
}

export const store = {
  projects: [],
  projectId: null,
  project: null,
  versionToken: null,
  selectedId: null,
  selectedIds: new Set(),  // PS 多选图层集合（Ctrl+点复选 / Shift+点连选，支持 Ctrl+G 编组与 Ctrl+E 合并）

  // 视图与交互状态
  uiLayout: 'ps',         // 'ps' (PS 专业布局：左工具条+中画布+右统一面板) | 'sai' (SAI 布局：左工具+左统一面板+中画布)
  workspaceMode: 'work',  // split (拆层) | work (修检合一主战场) | fx (特效)
  rightPanelTab: 'layers', // layers | inspector | ai
  alphaLock: {},          // { [layerId]: true } 图层锁定透明像素 (/)
  fullscreenCanvas: false, // Tab 一键隐藏所有侧栏纯画布模式
  viewMode: 'onion',      // onion | wipe | black | white | green | checker
  displayMode: 'stack',   // stack | single
  sideCompare: false,     // 左右同步并排原画比对（左：原画 L00 · 右：当前拆分层实时合成）
  tool: 'hand',           // hand | move | pen | wand | paint | clone | eraser | restore | blur | eyedropper | color | annotate
  filterStatus: 'all',    // all | exists | pending_review | rework | approved
  searchQuery: '',
  brushStabilizer: 0,     // SAI 风格手抖修正 (0..7)

  // 钢笔贝塞尔 & 魔棒 & 选框细拆参数（对齐 PS 默认习惯）
  wandTolerance: 32,          // 魔棒颜色容差 (1..120)
  wandContiguous: true,       // 魔棒是否仅选连续像素
  selFeather: 0,              // 选区边缘羽化 px (PS 默认 0)
  selAntialias: true,         // 拆出子层自动边缘抗锯齿 + 去溢色
  selFillHole: 'none',        // PS 默认干净剪切留缺口；可选 fast_local 无黑边补洞 / queue_ai / copy
  selInvert: false,           // 是否反选

  // 无损修图与绘画工具参数（画笔 / 仿制图章补图 / 橡皮擦 / 原画刷回笔 / 模糊）
  brushSize: 42,              // 原画像素直径 (4..360)
  brushHardness: 0.72,        // 0.0 柔边 ~ 1.0 硬边
  brushStrength: 1.0,         // 0.1 ~ 1.0
  brushColor: '#ffffff',      // 画笔前景色 (hex)
  cloneSource: 'layer',       // 'layer' 采样当前层 | 'original' 采样原画 L00
  cloneAnchor: null,          // { x, y } 仿制图章 Alt+点击设定的采样源点
  restoreSubMode: 'restore_full', // 'restore_full'（像素+边缘） | 'restore_rgb'（仅刷回清晰纹理）

  // 图层实时调色预览参数（非破坏预览，点应用才 5K 写盘并自动备份）
  colorPreview: { active: false, layerId: null, hue: 0, saturation: 0, brightness: 0, contrast: 0, warmth: 0 },

  // 阶段三：特效层实时 60fps 动画预览引擎状态
  fxAnim: {
    open: false,              // 是否打开特效动画控制条
    playing: false,           // 是否正在 60fps 播放预览
    t0: 0,
    configs: {},              // { layerId: { enabled, preset, duration, amp, pulse } }
  },

  // 画布变换（纯内存实时更新，零 DOM 销毁）
  zoom: 0.35,
  panX: 0,
  panY: 0,
  rotation: 0,
  flipX: false,
  wipeRatio: 0.5,
  origOpacity: 0.45,
  spacePeeking: false,
  spacePanning: false,

  // 图层显隐、独显、分层演示（非破坏性只读覆盖层，绝不污染工作显隐）与临时偏移
  hiddenNodes: new Set(),
  showcaseHiddenNodes: null, // 非 null 时仅用于分层展示画面渲染，退出即清空，永不覆盖 hiddenNodes
  soloBackup: null,
  soloTargetId: null,
  showcaseCurrentId: null,
  offsets: {},            // { layerId: { dx, dy } }

  // 标注状态
  annoColor: '#ef4444',
  annoSize: 12,
  annoHasStrokes: false,

  // 自动像素级找茬质检结果（画布红框定位）
  qcIssues: [],
  activeQcIssueId: null,

  // 进阶质检巡检神器状态（微动穿帮 / 相邻层重复纹理透视镜 / 3D 景深爆炸展开）
  liveShake: false,
  liveShakeMode: 'all',               // 'all' 全员错相微动 | 'selected' 仅晃动当前选中层
  liveShakeAmp: 18,                   // 振幅 px (6..36)
  overlapHeatmap: false,              // 相邻层重复纹理透视镜开关
  overlapMode: 'selected_vs_below',   // 'selected_vs_below' | 'all_adjacent'
  overlapStats: null,                 // { dupPx, occPx, dupPct, label, topPairs }
  view3d: false,                      // 3D 景深爆炸展开视图开关
  view3dGap: 34,                      // 3D 层间距 px (0..90)
  view3dRotY: -34,                    // 3D 水平旋转角
  view3dRotX: 16,                     // 3D 俯仰角
  view3dScale: 0.78,                  // 3D 整体缩放

  // 人物 Zero-SDK WebGL2 Live2D 连续网格 + 层级骨架 + 二阶弹簧物理状态（暂停即 0% CPU）
  charAnim: {
    playing: false,
    trackMode: 'cursor',              // 'cursor' (Live2D 光标跟随) | 'demo' (自动关键帧表演) | 'manual' (手动调参)
    preset: 'live2d_mouse',           // 'live2d_mouse' | 'spine_idle' | 'head_turn_story' | 'bounce_cheer' | 'breeze' | 'manual_rig'
    perfKey: 'idle',                  // 'idle' | 'head_turn' | 'bounce'
    speed: 1.0,
    bodyAmp: 1.0,                     // 身体呼吸与躯干随动幅度 (0.0..2.4，独立可控！)
    amp: 1.0,                         // 头眼/手部动作幅度 (0.0..2.4，独立可控！)
    hairAmp: 1.2,                     // 发丝/飘带/裙摆飘动幅度 (0.0..2.8，完全与身体呼吸解耦！)
    softness: 1.0,
    stiffness: 26,                    // 二阶弹簧刚度 k (8..60)
    damping: 4.6,                     // 二阶弹簧阻尼 c (1.5..12)
    autoBlink: true,
    autoBreath: true,
    paramAngleX: 0,                   // -30..+30 deg
    paramAngleY: 0,                   // -25..+25 deg
    paramAngleZ: 0,                   // -20..+20 deg
    paramEyeX: 0,                     // -1..+1
    paramEyeY: 0,                     // -1..+1
    paramEyeOpen: 1.0,                // 0..1
    showWireframe: false,             // WebGL2 4×4 贝塞尔连续网格线框透视 (W)
    showRig: false,                   // 红蓝骨架 + 支点可视化叠加层
    showDepthMap: false,              // 2.5D 深浅热力图（蓝远 → 红近）
    timelineOpen: true,               // 底部表演时间轴抽屉展开状态
    particles: 'none',                // 'none' | 'ice_stardust' | 'snow' | 'petals' | 'fireflies'
    particleIntensity: 1.0,
    t0: 0,
    pausedTimeSec: 0,
    roleOverrides: {},                // { [layerId]: 'back_hair' | 'body' | 'head' | ... }
    customPivots: {},                 // { [layerId]: { x: 0..1, y: 0..1 } } 鼠标拖拽自定义发根/关节支点
    userRig: { layers: {} },          // 剥洋葱自动/手动绑骨持久数据：{ layers: { [lid]: { part, parentBone, chains, skip } } }
    customTracks: {},                 // { [perfKey]: { duration, beats, tracks } }
    mouseTargetX: 0,
    mouseTargetY: 0,
    mouseCurX: 0,
    mouseCurY: 0,
  },

  // 剥洋葱逐层独显绑骨工作台状态（自动播片 + 手动拉骨 + 解剖父子级确认）
  onionRig: {
    active: false,
    autoPlaying: false,
    queue: [],
    index: 0,
    currentLayerId: null,
    anchors: null,
    showGhost: true,
    showOtherBones: true,
    showParentLinks: false,
    draftPoints: [],
    brushStroke: [],
    hoveredJoint: null,
  },

  // 真 Spine 4.2 绑骨工坊持久数据（常规骨 / 递减飘带物理链 / 2-Bone IK / 轮廓网格与饼图权重）
  spineRig: null,

  // AI 透明特效视频抠像工坊（导入 AI 特效视频 → 0 Token 本地抠透明 → 画布叠加预览 → 导出 AE ProRes 4444 / PNG 序列）
  fxAlphaClips: {}, // { [layerId]: { jobId, previewUrl, pngZipUrl, proresUrl, webmUrl, mode, blend, opacity, enabled, fps, frames } }

  // 状态快照（用于增量对比更新提醒）
  prevSnap: {},
  undoStack: new UndoStack(50),

  // 钢笔自定义路径颜色 & 工程级钢笔路径历史记录（支持复选选区与再次编辑）
  penPathColor: '#2563eb',
  customBgColor: '#00ff66',
  penPathHistory: [],

  // 正在交互标志（拖拽期间绝不触发外部重绘干扰）
  isInteracting: false,
};

function memKey(suffix) {
  return `lc_studio_v2_${store.projectId || 'default'}_${suffix}`;
}

export function loadPenPathHistory(projectId = store.projectId) {
  if (!projectId) {
    store.penPathHistory = [];
    return [];
  }
  try {
    const raw = localStorage.getItem(`lc_studio_v2_${projectId}_pen_paths`);
    const list = raw ? JSON.parse(raw) : [];
    store.penPathHistory = Array.isArray(list) ? list.slice(0, 40) : [];
  } catch (e) {
    store.penPathHistory = [];
  }
  return store.penPathHistory;
}

export function savePenPathHistory(projectId = store.projectId) {
  if (!projectId) return;
  try {
    const list = Array.isArray(store.penPathHistory) ? store.penPathHistory.slice(0, 40) : [];
    localStorage.setItem(`lc_studio_v2_${projectId}_pen_paths`, JSON.stringify(list));
  } catch (e) {}
}

export function loadUserRigMemory(projectId = store.projectId) {
  if (!projectId) {
    store.charAnim.userRig = { layers: {} };
    return store.charAnim.userRig;
  }
  try {
    const raw = localStorage.getItem(`lc_studio_v2_${projectId}_user_rig`);
    const obj = raw ? JSON.parse(raw) : null;
    if (obj && typeof obj === 'object' && obj.layers && typeof obj.layers === 'object') {
      store.charAnim.userRig = obj;
      return obj;
    }
  } catch (e) {}
  store.charAnim.userRig = { layers: {} };
  return store.charAnim.userRig;
}

export function saveUserRigMemory(projectId = store.projectId) {
  if (!projectId) return;
  try {
    localStorage.setItem(`lc_studio_v2_${projectId}_user_rig`, JSON.stringify(store.charAnim.userRig || { layers: {} }));
  } catch (e) {}
}

export function loadSpineRigMemory(projectId = store.projectId) {
  if (!projectId) {
    store.spineRig = null;
    return null;
  }
  try {
    const raw = localStorage.getItem(`lc_studio_v2_${projectId}_spine_rig`);
    const obj = raw ? JSON.parse(raw) : null;
    if (obj && typeof obj === 'object' && Array.isArray(obj.bones) && obj.bones.length) {
      store.spineRig = obj;
      return obj;
    }
  } catch (e) {}
  store.spineRig = null;
  return null;
}

export function saveSpineRigMemory(projectId = store.projectId) {
  if (!projectId) return;
  try {
    if (!store.spineRig || !Array.isArray(store.spineRig.bones) || store.spineRig.bones.length <= 1 && !Object.keys(store.spineRig.slots || {}).length) {
      localStorage.removeItem(`lc_studio_v2_${projectId}_spine_rig`);
      return;
    }
    localStorage.setItem(`lc_studio_v2_${projectId}_spine_rig`, JSON.stringify(store.spineRig));
  } catch (e) {}
}

export function saveProjectMemory() {
  if (!store.projectId) return;
  try {
    localStorage.setItem(memKey('view'), JSON.stringify({
      hidden: [...store.hiddenNodes],
      selectedId: store.selectedId,
      viewMode: store.viewMode,
      displayMode: store.displayMode,
      origOpacity: store.origOpacity,
      filterStatus: store.filterStatus,
    }));
  } catch (e) {}
}

export function restoreProjectMemory(proj) {
  store.hiddenNodes = new Set();
  store.soloBackup = null;
  store.soloTargetId = null;
  store.offsets = {};

  const flat = flattenTree(proj.tree || []);
  let restored = false;
  try {
    const raw = localStorage.getItem(memKey('view'));
    if (raw) {
      const m = JSON.parse(raw);
      if (Array.isArray(m.hidden)) {
        store.hiddenNodes = new Set(m.hidden);
        restored = true;
      }
      if (m.selectedId && findNode(proj.tree, m.selectedId)) store.selectedId = m.selectedId;
      if (m.viewMode) store.viewMode = m.viewMode;
      if (m.displayMode) store.displayMode = m.displayMode;
      if (typeof m.origOpacity === 'number') store.origOpacity = m.origOpacity;
      if (m.filterStatus) store.filterStatus = m.filterStatus;
    }
  } catch (e) {}

  if (!restored) {
    const hasReadySplits = flat.some((l) => !l.is_original && !l.default_hidden && l.exists);
    store.origOpacity = hasReadySplits ? 0.45 : 1.0;
    for (const l of flat) {
      if (l.default_hidden) store.hiddenNodes.add(l.id);
    }
  } else {
    // 仅对首次出现的新 default_hidden 图层默认隐藏，绝不覆盖用户手动记忆
    try {
      const seenRaw = localStorage.getItem(memKey('seen'));
      const seen = new Set(seenRaw ? JSON.parse(seenRaw) : []);
      for (const l of flat) {
        if (l.default_hidden && !seen.has(l.id)) store.hiddenNodes.add(l.id);
      }
    } catch (e) {}
  }

  try {
    localStorage.setItem(memKey('seen'), JSON.stringify(getAllNodeIds(proj.tree || [])));
  } catch (e) {}
}

export function computeEffectiveLayerStyle(nodeId) {
  const tree = store.project?.tree || [];
  const node = findNode(tree, nodeId);
  if (!node) return { hidden: true, opacity: 1, blendMode: 'normal' };
  const hiddenSet = store.showcaseHiddenNodes || store.hiddenNodes;
  const ancestors = findAncestors(tree, nodeId) || [];
  let hidden = hiddenSet.has(nodeId);
  let op = (node.opacity ?? 100) / 100;
  let blendMode = node.blend_mode || 'normal';

  for (const anc of ancestors) {
    if (hiddenSet.has(anc.id)) hidden = true;
    op *= (anc.opacity ?? 100) / 100;
    if (blendMode === 'normal' && anc.blend_mode && anc.blend_mode !== 'normal') {
      blendMode = anc.blend_mode;
    }
  }
  return { hidden, opacity: Math.max(0, Math.min(1, op)), blendMode };
}
