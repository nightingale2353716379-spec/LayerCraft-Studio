/**
 * LayerCraft Studio · 偏好设置与自定义快捷键系统
 * 支持 SAI 2 / Photoshop / Clip Studio 三套专业键位预设 + 单项按键录制 + 持久化同步
 */
import { API } from './api.js';

export const KEYMAP_PRESETS = {
  sai2: {
    label: 'PaintTool SAI 2 / PS 通用（推荐）',
    bindings: {
      tool_hand: 'KeyH',
      tool_move: 'KeyV',
      tool_pen: 'KeyP',
      tool_wand: 'KeyW',
      tool_paint: 'KeyB',
      tool_eraser: 'KeyE',
      tool_restore: 'KeyR',
      tool_clone: 'KeyS',
      tool_blur: 'KeyU',
      tool_eyedropper: 'KeyI',
      tool_color: 'KeyC',
      tool_annotate: 'KeyA',
      alpha_lock: 'Slash',
      flip_x: 'KeyF',
      zoom_fit: 'Digit0',
      zoom_100: 'Equal',
      undo: 'Ctrl+KeyZ',
      redo: 'Ctrl+KeyY',
      toggle_original: 'Backquote',
      view_onion: 'Digit1',
      view_wipe: 'Digit2',
      view_black: 'Digit3',
      view_white: 'Digit4',
      view_green: 'Digit5',
      view_checker: 'Digit6',
      approve_layer: 'Ctrl+Enter',
      toggle_showcase: 'Shift+Space',
      open_settings: 'Ctrl+Comma',
      reset_offset: 'Escape',
    },
  },
  photoshop: {
    label: 'Adobe Photoshop 习惯',
    bindings: {
      tool_hand: 'KeyH',
      tool_move: 'KeyV',
      tool_pen: 'KeyP',
      tool_wand: 'KeyW',
      tool_eraser: 'KeyE',
      tool_restore: 'KeyR',
      tool_annotate: 'KeyB',
      flip_x: 'KeyF',
      zoom_fit: 'Ctrl+Digit0',
      zoom_100: 'Ctrl+Digit1',
      undo: 'Ctrl+KeyZ',
      redo: 'Ctrl+Shift+KeyZ',
      toggle_original: 'Backquote',
      view_onion: 'Digit1',
      view_wipe: 'Digit2',
      view_black: 'Digit3',
      view_white: 'Digit4',
      view_green: 'Digit5',
      view_checker: 'Digit6',
      approve_layer: 'Ctrl+Enter',
      toggle_showcase: 'Shift+Space',
      open_settings: 'Ctrl+KeyK',
      reset_offset: 'Escape',
    },
  },
  csp: {
    label: 'Clip Studio Paint 习惯',
    bindings: {
      tool_hand: 'KeyH',
      tool_move: 'KeyK',
      tool_pen: 'KeyP',
      tool_wand: 'KeyW',
      tool_eraser: 'KeyE',
      tool_restore: 'KeyR',
      tool_annotate: 'KeyB',
      flip_x: 'KeyF',
      zoom_fit: 'Ctrl+Digit0',
      zoom_100: 'Ctrl+Alt+Digit0',
      undo: 'Ctrl+KeyZ',
      redo: 'Ctrl+KeyY',
      toggle_original: 'Tab',
      view_onion: 'Digit1',
      view_wipe: 'Digit2',
      view_black: 'Digit3',
      view_white: 'Digit4',
      view_green: 'Digit5',
      view_checker: 'Digit6',
      approve_layer: 'Ctrl+Enter',
      toggle_showcase: 'Shift+Space',
      open_settings: 'Ctrl+Comma',
      reset_offset: 'Escape',
    },
  },
};

export const ACTION_META = [
  { id: 'tool_hand', label: '抓手平移画布', group: '工具' },
  { id: 'tool_move', label: '自由移动图层 / 组', group: '工具' },
  { id: 'tool_pen', label: 'PS 钢笔贝塞尔选区细拆', group: '工具' },
  { id: 'tool_wand', label: '魔棒颜色容差选区细拆', group: '工具' },
  { id: 'tool_eraser', label: '精准橡皮擦（擦除当前层杂点/边缘）', group: '工具' },
  { id: 'tool_restore', label: '原画无损刷回笔（从 4K 原画刷回纹理）', group: '工具' },
  { id: 'tool_annotate', label: '画布红笔圈选标注', group: '工具' },
  { id: 'flip_x', label: '水平镜像翻转画布', group: '视图' },
  { id: 'zoom_fit', label: '缩放适配视口', group: '视图' },
  { id: 'zoom_100', label: '100% 原始像素缩放', group: '视图' },
  { id: 'toggle_original', label: '显隐 L00 原画对照层', group: '视图' },
  { id: 'view_onion', label: '切至：正常 / 洋葱皮', group: '审图底色' },
  { id: 'view_wipe', label: '切至：卷帘左右对比', group: '审图底色' },
  { id: 'view_black', label: '切至：纯黑底（查白边）', group: '审图底色' },
  { id: 'view_white', label: '切至：纯白底（查黑边）', group: '审图底色' },
  { id: 'view_green', label: '切至：亮绿底（查镂空）', group: '审图底色' },
  { id: 'view_checker', label: '切至：透明棋盘格', group: '审图底色' },
  { id: 'undo', label: '撤销上一步操作', group: '编辑与质检' },
  { id: 'redo', label: '重做操作', group: '编辑与质检' },
  { id: 'approve_layer', label: '标记当前图层「通过」', group: '编辑与质检' },
  { id: 'toggle_showcase', label: '自动逐层打开展示（播放 / 暂停）', group: '视图' },
  { id: 'reset_offset', label: '复位临时位移 / 退出当前模式', group: '编辑与质检' },
  { id: 'open_settings', label: '打开偏好设置与快捷键', group: '系统' },
];

const LOCAL_KEY = 'layercraft_studio_settings_v2';

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  uiLayout: 'ps',
  uiFontScale: 'md',
  quality: '2k',
  customPreviewPx: 2200,
  maxImportPixels: 3840,
  onboardingDone: false,
  checkerSize: 16,
  pixelated: false,
  wheelZoomToCursor: true,
  invertWheelZoom: false,
  spaceAction: 'pan',
  nudgeStep: 1,
  nudgeFastStep: 10,
  showcaseIntervalMs: 700,
  showTransformHud: true,
  reducedMotion: false,
  preDeliveryGate: true,
  autoCheckUpdate: true,
  autoSaveIntervalMin: 5,
  maxCheckpoints: 40,
  undoHistoryLimit: 50,
  penPathColor: '#2563eb',
  customBgColor: '#00ff66',
  layerBarPosition: 'top',
  updateMirror: 'auto',
  updateMirrorCustom: '',
  storage: {
    outputsDir: '',
    scratchDir: '',
  },
  apiProfiles: [],
  activeApiProfileId: '',
  workspaceMode: 'work',
  workspaceTabs: ['split', 'work', 'fx'],
  wsLayouts: {},
  brushStabilizer: 0,
  showNavigator: true,
  thumbSize: 'md',
  thumbClip: 'layer',
  keymapPreset: 'sai2',
  keybindings: { ...KEYMAP_PRESETS.sai2.bindings },
  api: {
    provider: 'custom_agent',
    endpoint: '',
    model: 'gemini-nano-banana-3',
    webhookUrl: '',
    autoWatchRework: true,
  },
};

export function eventToCombo(ev) {
  const code = ev.code;
  if (!code || ['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'].includes(code)) {
    return null;
  }
  const parts = [];
  if (ev.ctrlKey || ev.metaKey) parts.push('Ctrl');
  if (ev.altKey) parts.push('Alt');
  if (ev.shiftKey) parts.push('Shift');
  parts.push(code);
  return parts.join('+');
}

export function formatCombo(combo) {
  if (!combo) return '未绑定';
  return combo
    .replaceAll('Key', '')
    .replaceAll('Digit', '')
    .replaceAll('Backquote', '`')
    .replaceAll('Comma', ',')
    .replaceAll('Equal', '=')
    .replaceAll('Minus', '-')
    .replaceAll('Escape', 'Esc')
    .replaceAll('+', ' + ');
}

export class SettingsManager {
  constructor() {
    this.data = structuredClone(DEFAULT_SETTINGS);
    this.listeners = new Set();
    try {
      const cached = localStorage.getItem(LOCAL_KEY);
      if (cached) this._mergeIn(JSON.parse(cached));
    } catch (e) {}
  }

  _mergeIn(patch) {
    if (!patch || typeof patch !== 'object') return;
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && this.data[k] && typeof this.data[k] === 'object') {
        this.data[k] = { ...this.data[k], ...v };
      } else {
        this.data[k] = v;
      }
    }
  }

  async syncFromServer() {
    try {
      const res = await API.getSettings();
      if (res?.ok && res.settings) {
        this._mergeIn(res.settings);
        this._saveLocal();
        this._emit();
      }
    } catch (e) {}
  }

  async update(patch) {
    this._mergeIn(patch);
    this._saveLocal();
    this._emit();
    try {
      await API.saveSettings(patch);
    } catch (e) {}
  }

  async resetAll() {
    this.data = structuredClone(DEFAULT_SETTINGS);
    this._saveLocal();
    this._emit();
    try {
      await API.saveSettings({ _reset: true });
    } catch (e) {}
  }

  async applyPreset(presetId) {
    const preset = KEYMAP_PRESETS[presetId];
    if (!preset) return;
    await this.update({
      keymapPreset: presetId,
      keybindings: { ...preset.bindings },
    });
  }

  matchAction(ev) {
    const combo = eventToCombo(ev);
    if (!combo) return null;
    for (const [actionId, bound] of Object.entries(this.data.keybindings || {})) {
      if (bound === combo) return actionId;
    }
    // 兼容 Ctrl+T 始终可唤起自由移动（SAI / PS 经典习惯）
    if (combo === 'Ctrl+KeyT') return 'tool_move';
    return null;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _saveLocal() {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(this.data));
    } catch (e) {}
  }

  _emit() {
    for (const fn of this.listeners) fn(this.data);
  }
}
