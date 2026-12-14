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
    this.limit = limit;
    this.past = [];
    this.future = [];
  }

  push(cmd) {
    this.past.push(cmd);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }

  async undo() {
    const cmd = this.past.pop();
    if (!cmd) return null;
    await cmd.undo();
    this.future.push(cmd);
    return cmd.label;
  }

  async redo() {
    const cmd = this.future.pop();
    if (!cmd) return null;
    await cmd.redo();
    this.past.push(cmd);
    return cmd.label;
  }

  clear() {
    this.past = [];
    this.future = [];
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

  // 图层显隐、独显、分层演示高亮与临时偏移
  hiddenNodes: new Set(),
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

  // 状态快照（用于增量对比更新提醒）
  prevSnap: {},
  undoStack: new UndoStack(60),

  // 正在交互标志（拖拽期间绝不触发外部重绘干扰）
  isInteracting: false,
};

function memKey(suffix) {
  return `lc_studio_v2_${store.projectId || 'default'}_${suffix}`;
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
  const ancestors = findAncestors(tree, nodeId) || [];
  let hidden = store.hiddenNodes.has(nodeId);
  let op = (node.opacity ?? 100) / 100;
  let blendMode = node.blend_mode || 'normal';

  for (const anc of ancestors) {
    if (store.hiddenNodes.has(anc.id)) hidden = true;
    op *= (anc.opacity ?? 100) / 100;
    if (blendMode === 'normal' && anc.blend_mode && anc.blend_mode !== 'normal') {
      blendMode = anc.blend_mode;
    }
  }
  return { hidden, opacity: Math.max(0, Math.min(1, op)), blendMode };
}
