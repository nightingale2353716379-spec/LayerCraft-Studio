/**
 * LayerCraft Studio v2.0 · 主控模块
 * 串联：60fps Canvas 零闪烁渲染内核 + 偏好与自定义快捷键 + SSE 增量同步 + 撤销重做 + 新建工程弹窗
 */
import { API } from './api.js';
import {
  CHAR_PRESETS,
  CHAR_ROLE_LABELS,
  DEFAULT_PERF_KEYFRAMES,
  ONION_PART_META,
  PERF_TRACK_META,
  buildSpineRigBlueprint,
  charSpringBank,
  classifyLayerRigRole,
  evaluatePerformanceFrame,
  getActivePerformance,
  getTightBBoxNorm,
  recordCharAnimVideo,
  resolveAnatomicalParentBone,
  roleToOnionPart,
  sampleKeyframeTrack,
} from './char_anim.js?v=9.11';
import { CanvasEngine } from './engine.js?v=9.11';
import { SpineRigStudio } from './spine_rig_studio.js?v=9.11';
import { PrepBoardController } from './prep_board.js';
import { initCustomSelects } from './ui_select.js';
import { export3dExplodedPoster, record3dCinemaVideo } from './view3d_fx.js';
import {
  hideAllLayers,
  patchLayerTreeStates,
  renderLayerTree,
  setBranchVisibility,
  showAllLayers,
  startInlineRename,
  toggleSoloNode,
} from './layers.js?v=9.11';
import { ACTION_META, eventToCombo, formatCombo, KEYMAP_PRESETS, SettingsManager } from './settings.js';
import {
  computeEffectiveLayerStyle,
  findAncestors,
  findNode,
  flattenTree,
  getAllNodeIds,
  getDescendantLayerIds,
  loadPenPathHistory,
  loadSpineRigMemory,
  loadUserRigMemory,
  restoreProjectMemory,
  savePenPathHistory,
  saveProjectMemory,
  saveSpineRigMemory,
  saveUserRigMemory,
  store,
} from './state.js?v=9.11';

const $ = (id) => document.getElementById(id);

/**
 * 应用内自定义深色确认/输入对话框，彻底替代浏览器原生 127.0.0.1 弹窗
 */
let _activeDialogResolve = null;
function showAppDialog({
  mode = 'confirm',
  title = 'LayerCraft Studio',
  message = '',
  defaultValue = '',
  placeholder = '',
  okText = '确定',
  cancelText = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    if (_activeDialogResolve) {
      const prev = _activeDialogResolve;
      _activeDialogResolve = null;
      prev(mode === 'prompt' ? null : false);
    }
    let mask = document.getElementById('lcAppDialogMask');
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'lcAppDialogMask';
      mask.className = 'lc-dialog-mask';
      mask.hidden = true;
      mask.innerHTML = `
        <div class="lc-dialog" role="dialog" aria-modal="true">
          <div class="lc-dialog-head">
            <span class="lc-dialog-title" id="lcDialogTitle"></span>
            <button type="button" class="lc-dialog-close" id="lcDialogClose" title="取消 (Esc)">×</button>
          </div>
          <div class="lc-dialog-body">
            <p class="lc-dialog-msg" id="lcDialogMsg"></p>
            <input type="text" class="lc-dialog-input" id="lcDialogInput" hidden />
          </div>
          <div class="lc-dialog-foot">
            <button type="button" class="lc-dialog-btn" id="lcDialogCancel">取消</button>
            <button type="button" class="lc-dialog-btn primary" id="lcDialogOk">确定</button>
          </div>
        </div>
      `;
      document.body.appendChild(mask);
    }

    const titleEl = mask.querySelector('#lcDialogTitle');
    const msgEl = mask.querySelector('#lcDialogMsg');
    const inputEl = mask.querySelector('#lcDialogInput');
    const okBtn = mask.querySelector('#lcDialogOk');
    const cancelBtn = mask.querySelector('#lcDialogCancel');
    const closeBtn = mask.querySelector('#lcDialogClose');

    titleEl.textContent = title || 'LayerCraft Studio';
    titleEl.className = `lc-dialog-title${danger ? ' danger' : ''}`;
    msgEl.textContent = message || '';
    okBtn.textContent = okText || '确定';
    okBtn.className = `lc-dialog-btn ${danger ? 'danger' : 'primary'}`;
    cancelBtn.textContent = cancelText || '取消';

    const isPrompt = mode === 'prompt';
    inputEl.hidden = !isPrompt;
    if (isPrompt) {
      inputEl.value = defaultValue ?? '';
      inputEl.placeholder = placeholder || '';
    }

    const cleanup = (val) => {
      mask.hidden = true;
      window.removeEventListener('keydown', onKeyDown, true);
      mask.onclick = null;
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      closeBtn.onclick = null;
      _activeDialogResolve = null;
      resolve(val);
    };
    _activeDialogResolve = cleanup;

    const confirmVal = () => cleanup(isPrompt ? inputEl.value : true);
    const cancelVal = () => cleanup(isPrompt ? null : false);

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelVal();
      } else if (e.key === 'Enter') {
        if (isPrompt || document.activeElement !== cancelBtn) {
          e.preventDefault();
          e.stopPropagation();
          confirmVal();
        }
      }
    };

    okBtn.onclick = confirmVal;
    cancelBtn.onclick = cancelVal;
    closeBtn.onclick = cancelVal;
    mask.onclick = (e) => {
      if (e.target === mask) cancelVal();
    };
    window.addEventListener('keydown', onKeyDown, true);
    mask.hidden = false;

    requestAnimationFrame(() => {
      if (isPrompt) {
        inputEl.focus();
        inputEl.select();
      } else {
        okBtn.focus();
      }
    });
  });
}

const appConfirm = (message, opts = {}) => showAppDialog({ mode: 'confirm', message, ...opts });
const appPrompt = (message, defaultValue = '', opts = {}) =>
  showAppDialog({ mode: 'prompt', message, defaultValue, ...opts });
window.appConfirm = appConfirm;
window.appPrompt = appPrompt;

const settings = new SettingsManager();
let engine = null;
let recordingActionId = null;
let toastTimer = null;

function showToast(msg, duration = 2400) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function showUpdateBanner(names = []) {
  const el = $('updateBanner');
  if (!el || !names.length) return;
  const list = Array.isArray(names) ? names : [String(names)];
  const preview = list.length <= 3 ? list.join('、') : `${list.slice(0, 3).join('、')} 等 ${list.length} 层`;
  $('updateBannerText').textContent = `图层已热更新（零闪烁刷新）：${preview}`;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 5500);
}

const PANEL_DEFAULTS = { layerW: 276 };

function switchRightTab(tab, { expand = true } = {}) {
  const next = ['layers', 'bones', 'inspector', 'ai'].includes(tab) ? tab : 'layers';
  store.rightPanelTab = next;
  if (next === 'bones') window.__lcRenderRightBoneTree?.();
  if (expand) setPanelCollapsed('layer', false, { save: false });
  document.querySelectorAll('#rightStudioTabs .rtab-btn').forEach((b) => {
    const act = b.dataset.rtab === next;
    b.classList.toggle('active', act);
    b.setAttribute('aria-selected', act ? 'true' : 'false');
  });
  document.querySelectorAll('#layerPane .rtab-pane').forEach((p) => {
    const act = p.dataset.rtabPane === next;
    p.hidden = !act;
    p.classList.toggle('active', act);
  });
  if (next === 'inspector') syncInspector(true);
  if (next === 'ai') {
    const m = settings.data?.api?.model || '自配 API';
    if ($('aiChatModelTag')) $('aiChatModelTag').textContent = m;
    setTimeout(() => $('aiChatInput')?.focus(), 60);
  }
  requestAnimationFrame(() => { engine?.resize?.(); engine?.requestRender?.(); });
}

function setPanelWidth(kind, px) {
  const ws = document.querySelector('.workspace');
  if (!ws) return;
  const clamped = Math.max(220, Math.min(440, Math.round(px)));
  ws.style.setProperty('--layer-pane-w', `${clamped}px`);
  try { localStorage.setItem('lc_layer_pane_w', String(clamped)); } catch (e) {}
  engine?.resize?.();
}

function setPanelCollapsed(kind, collapsed, { save = true } = {}) {
  if (kind !== 'layer') {
    if (!collapsed) switchRightTab('inspector', { expand: true });
    return;
  }
  const el = $('layerPane');
  if (!el) return;
  el.classList.toggle('collapsed', !!collapsed);
  if (save) {
    try { localStorage.setItem('lc_layer_collapsed', collapsed ? '1' : '0'); } catch (e) {}
  }
  setTimeout(() => { engine?.resize?.(); engine?.requestRender?.(); }, 160);
}

function initPanelResizers() {
  try {
    const lw = Number(localStorage.getItem('lc_layer_pane_w'));
    if (lw >= 220 && lw <= 440) setPanelWidth('layer', lw);
    const lc = localStorage.getItem('lc_layer_collapsed');
    if (lc === '1') setPanelCollapsed('layer', true, { save: false });
  } catch (e) {}

  const handle = $('layerPaneResizer');
  if (handle) {
    handle.addEventListener('dblclick', () => {
      setPanelWidth('layer', PANEL_DEFAULTS.layerW);
      showToast('已恢复侧栏默认宽度');
    });
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const pane = $('layerPane');
      if (!pane || pane.classList.contains('collapsed')) return;
      const startX = ev.clientX;
      const startW = pane.getBoundingClientRect().width;
      const sign = store.uiLayout === 'sai' ? 1 : -1;
      handle.classList.add('dragging');
      document.body.classList.add('is-resizing-pane');
      handle.setPointerCapture(ev.pointerId);

      const onMove = (mev) => setPanelWidth('layer', startW + (mev.clientX - startX) * sign);
      const onUp = () => {
        handle.classList.remove('dragging');
        document.body.classList.remove('is-resizing-pane');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        const curW = Math.round($('layerPane')?.getBoundingClientRect().width || PANEL_DEFAULTS.layerW);
        window.__lcSyncWorkspaceWidth?.(curW);
        engine?.resize?.();
        engine?.requestRender?.();
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  }

  if ($('btnCollapseLayerPane')) $('btnCollapseLayerPane').onclick = () => setPanelCollapsed('layer', true);
  if ($('btnExpandLayerRail')) $('btnExpandLayerRail').onclick = () => setPanelCollapsed('layer', false);
  document.querySelectorAll('#rightStudioTabs .rtab-btn').forEach((btn) => {
    btn.onclick = () => switchRightTab(btn.dataset.rtab, { expand: true });
  });
}

function applyUiLayout(layout) {
  const next = layout === 'sai' ? 'sai' : 'ps';
  store.uiLayout = next;
  document.body.dataset.layout = next;
  try { localStorage.setItem('lc_ui_layout', next); } catch (e) {}
  requestAnimationFrame(() => {
    engine?.resize?.();
    engine?.requestRender?.();
  });
}

const UI_SCALE_ORDER = ['sm', 'md', 'lg', 'xl'];
const UI_SCALE_LABEL = { sm: '紧凑', md: '标准', lg: '大号', xl: '超大' };

function resolvePreviewQuality(cfg = settings.data) {
  const q = String(cfg?.quality || '2k');
  if (q === 'custom') {
    const px = Math.max(512, Math.min(8192, Number(cfg?.customPreviewPx) || 2200));
    return String(px);
  }
  return q;
}

function formatQualityBadgeLabel(cfg = settings.data) {
  const q = String(cfg?.quality || '2k');
  if (q === '1440') return '1080p';
  if (q === '2k') return '2K';
  if (q === '3072') return '3K';
  if (q === '3840') return '4K';
  if (q === 'custom') return `${Math.max(512, Math.min(8192, Number(cfg?.customPreviewPx) || 2200))}px`;
  return '2K';
}

function applySettingsToDom(cfg) {
  document.body.dataset.theme = cfg.theme || 'dark';
  document.body.dataset.thumbSize = cfg.thumbSize || 'md';
  document.body.dataset.thumbClip = cfg.thumbClip || 'layer';
  const fs = cfg.uiFontScale || 'md';
  document.body.dataset.fontScale = fs;
  window.__lcRefreshWallpaperTone?.();
  if (cfg.uiLayout && cfg.uiLayout !== store.uiLayout) {
    applyUiLayout(cfg.uiLayout);
  }
  const penCol = cfg.penPathColor || '#2563eb';
  if (store.penPathColor !== penCol) {
    store.penPathColor = penCol;
    engine?.requestRender?.();
  }
  syncPenColorUi();
  const cbg = cfg.customBgColor || '#00ff66';
  if (store.customBgColor !== cbg) {
    store.customBgColor = cbg;
    if (store.viewMode === 'custom') engine?.requestRender?.();
  }
  syncCanvasBgColorUi();
  const labPos = cfg.layerBarPosition === 'bottom' ? 'bottom' : 'top';
  const labEl = $('layerActionsBar');
  if (labEl) {
    labEl.classList.toggle('is-top', labPos === 'top');
    labEl.classList.toggle('is-bottom', labPos === 'bottom');
  }
  const undoLim = Math.max(10, Math.min(200, Math.round(Number(cfg.undoHistoryLimit ?? 50) || 50)));
  if (store.undoStack.limit !== undoLim) {
    store.undoStack.setLimit(undoLim);
  }
  if ($('historyLimitInput') && document.activeElement !== $('historyLimitInput')) {
    $('historyLimitInput').value = String(undoLim);
  }
  if ($('setUndoLimit') && document.activeElement !== $('setUndoLimit')) {
    $('setUndoLimit').value = String(undoLim);
  }
  setTimeout(() => { engine?.resize?.(); engine?.requestRender?.(); }, 60);
  document.body.classList.toggle('reduced-motion', !!cfg.reducedMotion);
  $('btnPixelated')?.classList.toggle('active', !!cfg.pixelated);
  const rawQ = String(cfg.quality || '2k');
  const isFullQ = rawQ === 'full';
  const syncQualityPair = (selId, fullBtnId) => {
    const qSel = $(selId);
    const qWrap = qSel?.closest('.sb-quality-seg');
    if (qSel) {
      let customOpt = qSel.querySelector('option[data-custom-q="1"]');
      if (rawQ === 'custom' || !['1440', '2k', '3072', '3840', 'full'].includes(rawQ)) {
        const pxVal = rawQ === 'custom' ? (Number(cfg.customPreviewPx) || 2200) : (Number(rawQ) || 2200);
        if (!customOpt) {
          customOpt = document.createElement('option');
          customOpt.dataset.customQ = '1';
          qSel.appendChild(customOpt);
        }
        customOpt.value = rawQ;
        customOpt.textContent = `${pxVal}px`;
        qSel.value = rawQ;
      } else if (!isFullQ) {
        qSel.value = rawQ;
      }
      qSel._lcSyncTrigger?.();
    }
    if (qWrap) qWrap.classList.toggle('is-preview-active', !isFullQ);
    $(fullBtnId)?.classList.toggle('active', isFullQ);
  };
  syncQualityPair('quickQualitySelect', 'btnQuickQFull');
  syncQualityPair('topQualitySelect', 'btnTopQFull');
  if ($('newProjMaxPxSel') && cfg.maxImportPixels !== undefined) {
    const sel = $('newProjMaxPxSel');
    const vStr = String(cfg.maxImportPixels);
    if ([...sel.options].some((o) => o.value === vStr)) {
      sel.value = vStr;
    }
  }
  const apiPill = $('btnTopApiPill');
  const apiPillTxt = $('topApiPillText');
  if (apiPill && apiPillTxt) {
    const hasKey = Boolean((cfg.api?.apiKey || '').trim());
    const profs = Array.isArray(cfg.apiProfiles) ? cfg.apiProfiles : [];
    const activeProf = profs.find((p) => p.id === cfg.activeApiProfileId);
    if (hasKey) {
      apiPill.classList.add('ready');
      const label = activeProf?.name || (cfg.api?.provider === 'openai' ? 'OpenAI / 中转' : (cfg.api?.provider === 'gemini' ? 'Gemini / 中转' : 'API'));
      apiPillTxt.textContent = `${label} · 已就绪`;
    } else {
      apiPill.classList.remove('ready');
      apiPillTxt.textContent = '离线精修';
    }
  }
  const qcMenuBtn = $('menuToggleQcGate');
  if (qcMenuBtn) {
    qcMenuBtn.textContent = cfg.preDeliveryGate !== false ? '交付前检查门禁：已开启 ✓' : '交付前检查门禁：已关闭';
  }
  engine?.requestRender();
}

function updateHeaderStats() {
  const flat = flattenTree(store.project?.tree || []).filter((l) => !l.is_original);
  const total = flat.length;
  const approved = flat.filter((l) => l.status === 'approved').length;
  const pending = flat.filter((l) => l.status === 'pending_review').length;
  const rework = flat.filter((l) => l.status === 'rework').length;
  const existCnt = flat.filter((l) => l.exists).length;
  if ($('scProgressPill')) $('scProgressPill').textContent = `已出图 ${existCnt} / ${total} 层`;
  const ready = total > 0 && pending === 0 && rework === 0 && approved === total;
  if ($('exportWsReadyPill')) {
    $('exportWsReadyPill').textContent = ready
      ? `门禁绿灯 (${approved}/${total})`
      : `通过 ${approved}/${total} · 待审 ${pending} · 返工 ${rework}`;
  }
  if ($('exportWsResTag')) {
    $('exportWsResTag').textContent = store.project
      ? `${store.project.canvas_width}×${store.project.canvas_height} · ${total} 层`
      : '--';
  }
  if ($('exportWsSubtitle')) {
    $('exportWsSubtitle').textContent = store.project
      ? `当前工程：${store.project.title || store.project.project_id}`
      : '尚未选择工程';
  }
  const treeBox = $('exportWsTreeList');
  if (treeBox && store.project?.tree) {
    const lines = [];
    const walk = (nodes) => {
      for (const n of nodes) {
        if (n.kind === 'folder') {
          lines.push(`<div class="exp-tree-folder">▸ ${n.name || n.id} (${n.blend_mode || 'normal'})</div>`);
          walk(n.children || []);
        } else if (!n.is_original) {
          const stCls = n.status === 'approved' ? 'st-ok' : (n.status === 'rework' ? 'st-bad' : 'st-warn');
          const stTxt = n.exists ? (n.status === 'approved' ? '通过' : (n.status === 'rework' ? '返工' : '待审')) : '待拆';
          lines.push(`<div class="exp-tree-layer"><span>├─ ${n.id}_${n.name || ''}</span><span class="${stCls}">${stTxt}</span></div>`);
        }
      }
    };
    walk(store.project.tree);
    treeBox.innerHTML = lines.length ? lines.join('') : '<div class="hint-text">当前工程还没有拆分图层，请先在「🧩 AI 拆层」或「🖌️ 精修」拆出图层。</div>';
  }
  try {
    const title = store.project?.title;
    document.title = title ? `LayerCraft Studio - ${title}` : 'LayerCraft Studio';
  } catch (e) {}
  const dimEl = $('sbCanvasDim');
  if (dimEl && store.project) {
    const cw = store.project.canvas_width || 0;
    const ch = store.project.canvas_height || 0;
    dimEl.textContent = cw && ch ? `${cw}×${ch}` : '--×--';
  }
}

function initRichTooltips() {
  if (window.__lcRichTipInit) return;
  window.__lcRichTipInit = true;
  const tip = document.createElement('div');
  tip.id = 'lcRichTooltip';
  tip.className = 'lc-rich-tip';
  tip.innerHTML = `
    <div class="lc-rich-tip-head">
      <span class="lc-rich-tip-title" id="lcTipTitle"></span>
      <span class="lc-rich-tip-kbd" id="lcTipKbd" hidden></span>
    </div>
    <div class="lc-rich-tip-desc" id="lcTipDesc"></div>
  `;
  document.body.appendChild(tip);
  const titleEl = tip.querySelector('#lcTipTitle');
  const kbdEl = tip.querySelector('#lcTipKbd');
  const descEl = tip.querySelector('#lcTipDesc');

  let timer = null;
  let activeTarget = null;

  const hideTip = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    activeTarget = null;
    tip.classList.remove('show');
  };

  const positionTip = (el) => {
    const rect = el.getBoundingClientRect();
    const tw = tip.offsetWidth || 240;
    const th = tip.offsetHeight || 56;
    let left = rect.left + (rect.width - tw) / 2;
    left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
    let top = rect.bottom + 8;
    if (top + th > window.innerHeight - 10) {
      top = Math.max(10, rect.top - th - 8);
    }
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };

  const resolveTipHost = (node) => {
    if (!node || typeof node.closest !== 'function') return null;
    const explicit = node.closest('[data-tip-title]');
    if (explicit) return explicit;
    // 仅自动升级核心栏位中的原生 title，避免干扰普通文件名截断提示
    const fallback = node.closest('.menubar [title], .float-bottom [title], .tool-dock [title], .docked-options-stack [title]');
    if (fallback && fallback.getAttribute('title')) {
      const raw = fallback.getAttribute('title');
      fallback.setAttribute('data-native-title', raw);
      fallback.removeAttribute('title');
      const parts = raw.split(/[：:（(]/);
      const t = (parts[0] || raw).trim();
      const d = parts.length > 1 ? raw.slice(t.length).replace(/^[：:（(\s]+/, '').replace(/[）)]$/, '').trim() : '';
      fallback.dataset.tipTitle = t;
      if (d) fallback.dataset.tipDesc = d;
      return fallback;
    }
    return null;
  };

  document.addEventListener('mouseover', (e) => {
    const host = resolveTipHost(e.target);
    if (!host) {
      if (activeTarget) hideTip();
      return;
    }
    if (host === activeTarget) return;
    hideTip();
    activeTarget = host;
    timer = setTimeout(() => {
      if (activeTarget !== host || !document.body.contains(host)) return;
      const t = host.dataset.tipTitle || '';
      const d = host.dataset.tipDesc || '';
      const k = host.dataset.tipKbd || '';
      if (!t && !d) return;
      titleEl.textContent = t;
      kbdEl.textContent = k;
      kbdEl.hidden = !k;
      descEl.textContent = d;
      descEl.hidden = !d;
      tip.style.left = '-9999px';
      tip.style.top = '-9999px';
      positionTip(host);
      tip.classList.add('show');
    }, 160);
  }, true);

  document.addEventListener('mouseout', (e) => {
    if (!activeTarget) return;
    if (!activeTarget.contains(e.relatedTarget)) hideTip();
  }, true);
  window.addEventListener('pointerdown', hideTip, true);
  window.addEventListener('scroll', hideTip, true);
  window.addEventListener('blur', hideTip);
}

function startFeatureTour() {
  const steps = [
    {
      selector: '#topUndoGroup',
      title: '撤销 / 重做 / 操作历史 / 磁盘存档',
      desc: '• ↩ / ↪：撤销 (Ctrl+Z) 与重做 (Ctrl+Y)；\n• 「历史」：查看每一步操作，点任意行一键跳转，支持自由设定最大保存步数（10~200 步）；\n• 「存档」：磁盘级工程时光机 (Ctrl+S)，就算关软件或误删图层也能救回。',
    },
    {
      selector: '#workspaceTabBar',
      title: '4 大工作区顺手切换（Alt+1 ~ Alt+4）',
      desc: '• 原画：扩图、超分、局部重绘改图；\n• 拆层：API 或本机 See-Through / ComfyUI 拆图；\n• 修检：1:1 对照原画精修与防穿帮检查；\n• 动画：3D 分层展开、特效序列帧与微动画验穿帮。',
    },
    {
      selector: '.tool-dock',
      title: '左侧 PS / SAI 级精修与钢笔工具箱',
      desc: '• 钢笔 (P)：顶栏带「路径色」自由取色盘和「路径历史」一键复选，抠出新图层会自动插在源层正上方；\n• 刷回 (R)：AI 拆糊或纹理变味的区域，一笔把原画无损细节刷回来；\n• 画笔 (B) 支持「/」键锁定透明像素防蹭花。',
    },
    {
      selector: '#topQualitySeg',
      title: '顶层醒目「画质 / 原图1:1」实时精度切换',
      desc: '• 电脑卡顿时可将实时预览降到 2K / 1080P 提速；\n• 放大细修发丝与五官纹理时，直接点「原图1:1」拉满 4K/5K 原始无损像素。\n（注：无论选哪档预览，最终导出 PSD 始终保持 100% 原始分辨率）',
    },
    {
      selector: '#btnOpenExportModal',
      title: '图层审检与规范 PSD 往返导出',
      desc: '右侧面板可整理图层组、色标、检查属性或问 AI 助手；修检完成后点顶部绿色「导出」即可一键导出规范嵌套 PSD，支持与 PS / Live2D / Spine / 壁纸引擎来回导入导出。',
    },
  ];

  let layer = document.getElementById('lcFeatureTourLayer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'lcFeatureTourLayer';
    layer.className = 'lc-tour-layer';
    layer.innerHTML = `
      <div class="lc-tour-spot" id="lcTourSpot"></div>
      <div class="lc-tour-card" id="lcTourCard">
        <div class="lc-tour-step" id="lcTourStep"></div>
        <h4 class="lc-tour-title" id="lcTourTitle"></h4>
        <p class="lc-tour-desc" id="lcTourDesc"></p>
        <div class="lc-tour-foot">
          <button type="button" class="btn btn-xs" id="lcTourSkip">跳过导览 (Esc)</button>
          <div class="lc-tour-nav">
            <button type="button" class="btn btn-xs" id="lcTourPrev">上一步</button>
            <button type="button" class="btn btn-xs primary" id="lcTourNext">下一步</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(layer);
  }

  const spotEl = layer.querySelector('#lcTourSpot');
  const cardEl = layer.querySelector('#lcTourCard');
  const stepEl = layer.querySelector('#lcTourStep');
  const titleEl = layer.querySelector('#lcTourTitle');
  const descEl = layer.querySelector('#lcTourDesc');
  const skipBtn = layer.querySelector('#lcTourSkip');
  const prevBtn = layer.querySelector('#lcTourPrev');
  const nextBtn = layer.querySelector('#lcTourNext');

  let idx = 0;
  const closeTour = () => {
    layer.hidden = true;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', renderStep);
  };

  const renderStep = () => {
    const st = steps[idx];
    const target = document.querySelector(st.selector);
    const rect = target ? target.getBoundingClientRect() : { left: window.innerWidth / 2 - 80, top: 80, width: 160, height: 36, right: window.innerWidth / 2 + 80, bottom: 116 };
    const pad = 6;
    const sx = Math.max(4, rect.left - pad);
    const sy = Math.max(4, rect.top - pad);
    const sw = Math.min(window.innerWidth - sx - 4, rect.width + pad * 2);
    const sh = Math.min(window.innerHeight - sy - 4, rect.height + pad * 2);
    spotEl.style.left = `${Math.round(sx)}px`;
    spotEl.style.top = `${Math.round(sy)}px`;
    spotEl.style.width = `${Math.round(sw)}px`;
    spotEl.style.height = `${Math.round(sh)}px`;

    stepEl.textContent = `功能导览 · 第 ${idx + 1} / ${steps.length} 步`;
    titleEl.textContent = st.title;
    descEl.textContent = st.desc;
    prevBtn.disabled = idx === 0;
    nextBtn.textContent = idx === steps.length - 1 ? '完成导览' : '下一步';

    const cw = Math.min(336, window.innerWidth * 0.9);
    const ch = 195;
    let cx = sx;
    let cy = sy + sh + 14;
    if (cy + ch > window.innerHeight - 12) {
      cy = Math.max(12, sy - ch - 14);
    }
    if (st.selector === '.tool-dock') {
      cx = sx + sw + 14;
      cy = Math.max(76, Math.min(window.innerHeight - ch - 20, window.innerHeight * 0.25));
    }
    cx = Math.max(12, Math.min(window.innerWidth - cw - 12, cx));
    cardEl.style.left = `${Math.round(cx)}px`;
    cardEl.style.top = `${Math.round(cy)}px`;
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeTour();
    } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (idx < steps.length - 1) { idx += 1; renderStep(); } else closeTour();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      if (idx > 0) { idx -= 1; renderStep(); }
    }
  };

  skipBtn.onclick = closeTour;
  prevBtn.onclick = () => { if (idx > 0) { idx -= 1; renderStep(); } };
  nextBtn.onclick = () => { if (idx < steps.length - 1) { idx += 1; renderStep(); } else closeTour(); };
  layer.onclick = (e) => { if (e.target === layer) closeTour(); };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', renderStep);
  layer.hidden = false;
  renderStep();
}

function syncUndoButtons() {
  const u = $('btnUndo');
  const r = $('btnRedo');
  if (u) u.disabled = !store.undoStack.canUndo;
  if (r) r.disabled = !store.undoStack.canRedo;
  const cntEl = $('actionHistoryCount');
  if (cntEl) cntEl.textContent = String(store.undoStack.past.length);
  const pop = $('actionHistoryPopover');
  if (pop && !pop.hidden) renderActionHistoryPopover();
  window.__lcMarkProjectDirty?.();
}

const _penHsv = { h: 221, s: 0.84, v: 0.92 };

function _hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function _rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function _rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
    if (h < 0) h += 360;
  }
  const s = max <= 1e-6 ? 0 : d / max;
  return { h, s, v: max };
}

function _hsvToRgb(h, s, v) {
  const hh = ((Number(h) % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = v - c;
  let r1 = 0, g1 = 0, b1 = 0;
  if (hh < 60) [r1, g1, b1] = [c, x, 0];
  else if (hh < 120) [r1, g1, b1] = [x, c, 0];
  else if (hh < 180) [r1, g1, b1] = [0, c, x];
  else if (hh < 240) [r1, g1, b1] = [0, x, c];
  else if (hh < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

function renderPenSvCanvas() {
  const cv = $('penSvCanvas');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const w = cv.width, h = cv.height;
  const pure = _hsvToRgb(_penHsv.h, 1, 1);
  ctx.fillStyle = _rgbToHex(pure.r, pure.g, pure.b);
  ctx.fillRect(0, 0, w, h);

  const whiteGrad = ctx.createLinearGradient(0, 0, w, 0);
  whiteGrad.addColorStop(0, '#ffffff');
  whiteGrad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = whiteGrad;
  ctx.fillRect(0, 0, w, h);

  const blackGrad = ctx.createLinearGradient(0, 0, 0, h);
  blackGrad.addColorStop(0, 'rgba(0,0,0,0)');
  blackGrad.addColorStop(1, '#000000');
  ctx.fillStyle = blackGrad;
  ctx.fillRect(0, 0, w, h);

  const cur = $('penSvCursor');
  if (cur) {
    cur.style.left = `${Math.max(0, Math.min(1, _penHsv.s)) * 100}%`;
    cur.style.top = `${(1 - Math.max(0, Math.min(1, _penHsv.v))) * 100}%`;
  }
}

function syncPenColorUi({ keepHue = false } = {}) {
  const col = (store.penPathColor || '#2563eb').toLowerCase();
  const rgb = _hexToRgb(col) || { r: 37, g: 99, b: 235 };
  if (!keepHue) {
    const hsv = _rgbToHsv(rgb.r, rgb.g, rgb.b);
    if (hsv.s > 0.001 && hsv.v > 0.001) _penHsv.h = hsv.h;
    _penHsv.s = hsv.s;
    _penHsv.v = hsv.v;
  }
  if ($('penColorDot')) $('penColorDot').style.background = col;
  if ($('penColorPreview')) $('penColorPreview').style.background = col;
  if ($('penHueSlider') && document.activeElement !== $('penHueSlider')) {
    $('penHueSlider').value = String(Math.round(_penHsv.h));
  }
  if ($('penHexInput') && document.activeElement !== $('penHexInput')) $('penHexInput').value = col;
  if ($('penRInput') && document.activeElement !== $('penRInput')) $('penRInput').value = String(rgb.r);
  if ($('penGInput') && document.activeElement !== $('penGInput')) $('penGInput').value = String(rgb.g);
  if ($('penBInput') && document.activeElement !== $('penBInput')) $('penBInput').value = String(rgb.b);
  document.querySelectorAll('.pen-swatch[data-pen-color]').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.penColor || '').toLowerCase() === col);
  });
  renderPenSvCanvas();
}

function applyPenPathColor(hex, { persist = true, keepHue = false } = {}) {
  const clean = /^#[0-9a-f]{6}$/i.test(String(hex || '')) ? String(hex).toLowerCase() : '#2563eb';
  store.penPathColor = clean;
  syncPenColorUi({ keepHue });
  engine?.requestRender?.();
  if (persist) settings.update({ penPathColor: clean });
}

const _bgHsv = { h: 144, s: 1, v: 1 };

function renderBgSvCanvas() {
  const cv = $('bgSvCanvas');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const w = cv.width, h = cv.height;
  const pure = _hsvToRgb(_bgHsv.h, 1, 1);
  ctx.fillStyle = _rgbToHex(pure.r, pure.g, pure.b);
  ctx.fillRect(0, 0, w, h);

  const whiteGrad = ctx.createLinearGradient(0, 0, w, 0);
  whiteGrad.addColorStop(0, '#ffffff');
  whiteGrad.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = whiteGrad;
  ctx.fillRect(0, 0, w, h);

  const blackGrad = ctx.createLinearGradient(0, 0, 0, h);
  blackGrad.addColorStop(0, 'rgba(0,0,0,0)');
  blackGrad.addColorStop(1, '#000000');
  ctx.fillStyle = blackGrad;
  ctx.fillRect(0, 0, w, h);

  const cur = $('bgSvCursor');
  if (cur) {
    cur.style.left = `${Math.max(0, Math.min(1, _bgHsv.s)) * 100}%`;
    cur.style.top = `${(1 - Math.max(0, Math.min(1, _bgHsv.v))) * 100}%`;
  }
}

function syncCanvasBgColorUi({ keepHue = false } = {}) {
  const col = (store.customBgColor || '#00ff66').toLowerCase();
  const rgb = _hexToRgb(col) || { r: 0, g: 255, b: 102 };
  if (!keepHue) {
    const hsv = _rgbToHsv(rgb.r, rgb.g, rgb.b);
    if (hsv.s > 0.001 && hsv.v > 0.001) _bgHsv.h = hsv.h;
    _bgHsv.s = hsv.s;
    _bgHsv.v = hsv.v;
  }
  if ($('bgColorPreview')) $('bgColorPreview').style.background = col;
  if ($('cbgCustomIco')) $('cbgCustomIco').style.background = col;
  if ($('bgHueSlider') && document.activeElement !== $('bgHueSlider')) {
    $('bgHueSlider').value = String(Math.round(_bgHsv.h));
  }
  if ($('bgHexInput') && document.activeElement !== $('bgHexInput')) $('bgHexInput').value = col;
  if ($('bgRInput') && document.activeElement !== $('bgRInput')) $('bgRInput').value = String(rgb.r);
  if ($('bgGInput') && document.activeElement !== $('bgGInput')) $('bgGInput').value = String(rgb.g);
  if ($('bgBInput') && document.activeElement !== $('bgBInput')) $('bgBInput').value = String(rgb.b);
  document.querySelectorAll('.cbg-mode-btn[data-cbg-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.cbgMode === store.viewMode);
  });
  renderBgSvCanvas();
}

function applyCustomCanvasBgColor(hex, { persist = true, keepHue = false } = {}) {
  const clean = /^#[0-9a-f]{6}$/i.test(String(hex || '')) ? String(hex).toLowerCase() : '#00ff66';
  store.customBgColor = clean;
  if (store.viewMode !== 'custom') {
    store.viewMode = 'custom';
    saveProjectMemory();
  }
  syncCanvasBgColorUi({ keepHue });
  syncToolbarStates();
  engine?.requestRender?.();
  if (persist) settings.update({ customBgColor: clean });
}

function applyUndoHistoryLimit(rawVal, { persist = true } = {}) {
  const n = Math.max(10, Math.min(200, Math.round(Number(rawVal) || 50)));
  store.undoStack.setLimit(n);
  if ($('historyLimitInput')) $('historyLimitInput').value = String(n);
  if ($('setUndoLimit')) $('setUndoLimit').value = String(n);
  if (persist) settings.update({ undoHistoryLimit: n });
  renderActionHistoryPopover();
  return n;
}

function syncPenHistoryBadge() {
  const btn = $('btnPenHistory');
  const cnt = Array.isArray(store.penPathHistory) ? store.penPathHistory.length : 0;
  if (btn) btn.textContent = `路径历史 (${cnt})`;
}

function _penPathsFingerprint(paths, status = 'closed') {
  try {
    const body = paths.map((p) =>
      (p.points || []).map((pt) => `${Math.round(pt.x)},${Math.round(pt.y)}:${Math.round(pt.hxIn ?? pt.x)},${Math.round(pt.hyIn ?? pt.y)}:${Math.round(pt.hxOut ?? pt.x)},${Math.round(pt.hyOut ?? pt.y)}`).join(';')
    ).join('|');
    return `${status === 'open' ? 'open' : 'closed'}::${body}`;
  } catch (e) {
    return '';
  }
}

function buildPenThumbSvg(paths, color = '#38bdf8', status = 'closed') {
  const allPts = [];
  for (const p of paths || []) {
    for (const pt of p.points || []) {
      allPts.push(pt);
    }
  }
  if (!allPts.length) return '';
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pt of allPts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  const scale = 28 / Math.max(w, h);
  const ox = 3 + (28 - w * scale) * 0.5;
  const oy = 3 + (28 - h * scale) * 0.5;
  const tx = (x) => ((x - minX) * scale + ox).toFixed(1);
  const ty = (y) => ((y - minY) * scale + oy).toFixed(1);

  const isOpen = status === 'open' || (paths || []).every((p) => p.closed === false);
  const dParts = [];
  const endDots = [];
  for (const p of paths || []) {
    const pts = p.points || [];
    if (pts.length < 2) continue;
    let d = `M${tx(pts[0].x)},${ty(pts[0].y)}`;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      d += ` C${tx(a.hxOut ?? a.x)},${ty(a.hyOut ?? a.y)} ${tx(b.hxIn ?? b.x)},${ty(b.hyIn ?? b.y)} ${tx(b.x)},${ty(b.y)}`;
    }
    if (!isOpen && p.closed !== false && pts.length >= 3) {
      const last = pts[pts.length - 1];
      const first = pts[0];
      d += ` C${tx(last.hxOut ?? last.x)},${ty(last.hyOut ?? last.y)} ${tx(first.hxIn ?? first.x)},${ty(first.hyIn ?? first.y)} ${tx(first.x)},${ty(first.y)} Z`;
    } else {
      const last = pts[pts.length - 1];
      endDots.push(`<circle cx="${tx(pts[0].x)}" cy="${ty(pts[0].y)}" r="2" fill="#f59e0b"/>`);
      endDots.push(`<circle cx="${tx(last.x)}" cy="${ty(last.y)}" r="2" fill="#fde68a"/>`);
    }
    dParts.push(d);
  }
  const strokeCol = isOpen ? '#f59e0b' : (/^#[0-9a-f]{6}$/i.test(color) ? color : '#38bdf8');
  const fillAttr = isOpen ? 'none' : `${strokeCol}22`;
  const dashAttr = isOpen ? ' stroke-dasharray="2.6 1.8"' : '';
  return `<svg viewBox="0 0 34 34" fill="none"><path d="${dParts.join(' ')}" stroke="${strokeCol}" stroke-width="1.6" fill="${fillAttr}"${dashAttr} stroke-linejoin="round" stroke-linecap="round"/>${endDots.join('')}</svg>`;
}

function recordPenPathToHistory(paths, sourceLabel = '钢笔路径', { manual = false, status = 'closed', replaceId = null } = {}) {
  if (!Array.isArray(paths) || !paths.length) return null;
  const normStatus = status === 'open' ? 'open' : 'closed';
  const minPts = normStatus === 'open' ? 2 : 3;
  const cleanPaths = paths
    .filter((p) => Array.isArray(p.points) && p.points.length >= minPts)
    .map((p) => ({
      mode: p.mode || 'add',
      closed: normStatus !== 'open',
      points: p.points.map((pt) => ({
        x: Math.round((Number(pt.x) || 0) * 10) / 10,
        y: Math.round((Number(pt.y) || 0) * 10) / 10,
        hxIn: Math.round((Number(pt.hxIn ?? pt.x) || 0) * 10) / 10,
        hyIn: Math.round((Number(pt.hyIn ?? pt.y) || 0) * 10) / 10,
        hxOut: Math.round((Number(pt.hxOut ?? pt.x) || 0) * 10) / 10,
        hyOut: Math.round((Number(pt.hyOut ?? pt.y) || 0) * 10) / 10,
      })),
    }));
  if (!cleanPaths.length) return null;
  const fp = _penPathsFingerprint(cleanPaths, normStatus);
  const list = store.penPathHistory || [];
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const ptCount = cleanPaths.reduce((s, p) => s + p.points.length, 0);

  // 1. 严格几何去重（含手动「+存当前」）：相同状态与锚点形状绝不重复刷条
  const existingIdx = list.findIndex((it) => it.fp === fp);
  if (existingIdx >= 0) {
    const [ex] = list.splice(existingIdx, 1);
    ex.createdAt = timeStr;
    // 若是从某个未闭合草稿原地闭合为已有相同路径，顺便清理该旧草稿
    if (replaceId && replaceId !== ex.id) {
      const rIdx = list.findIndex((it) => it.id === replaceId && it.status === 'open');
      if (rIdx >= 0) list.splice(rIdx, 1);
    }
    list.unshift(ex);
    store.penPathHistory = list;
    savePenPathHistory(store.projectId);
    syncPenHistoryBadge();
    if (!$('penHistoryPopover')?.hidden) renderPenPathHistoryPopover();
    return { ok: true, action: 'duplicate', id: ex.id };
  }

  // 2. 若正在续画某条未闭合草稿或微调已有历史路径，原地更新/升级为「已闭合」，不产生重复条目
  if (replaceId) {
    const rIdx = list.findIndex((it) => it.id === replaceId);
    if (rIdx >= 0) {
      const [ex] = list.splice(rIdx, 1);
      ex.status = normStatus;
      ex.sourceLabel = sourceLabel;
      ex.createdAt = timeStr;
      ex.pointCount = ptCount;
      ex.pathCount = cleanPaths.length;
      ex.fp = fp;
      ex.paths = cleanPaths;
      list.unshift(ex);
      store.penPathHistory = list;
      savePenPathHistory(store.projectId);
      syncPenHistoryBadge();
      if (!$('penHistoryPopover')?.hidden) renderPenPathHistoryPopover();
      return { ok: true, action: normStatus === 'closed' ? 'upgraded' : 'updated', id: ex.id };
    }
  }

  // 3. 新建条目（仅记已闭合完成路径或新的未闭合路径）
  const seq = list.length + 1;
  const curNode = findNode(store.project?.tree || [], store.selectedId);
  const prefix = curNode && !curNode.is_original ? curNode.name.slice(0, 10) : (normStatus === 'open' ? '未闭合路径' : '路径');
  const entry = {
    id: `pen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: `${prefix} #${seq}`,
    status: normStatus,
    sourceLabel,
    createdAt: timeStr,
    pointCount: ptCount,
    pathCount: cleanPaths.length,
    fp,
    paths: cleanPaths,
  };
  store.penPathHistory = [entry, ...list].slice(0, 40);
  savePenPathHistory(store.projectId);
  syncPenHistoryBadge();
  if (!$('penHistoryPopover')?.hidden) renderPenPathHistoryPopover();
  return { ok: true, action: 'created', id: entry.id };
}

function renderActionHistoryPopover() {
  const listEl = $('actionHistoryList');
  const metaEl = $('actionHistoryMeta');
  if (!listEl) return;
  const snap = store.undoStack.getEntries();
  if (metaEl) {
    metaEl.textContent = `当前第 ${snap.currentIndex} / ${snap.total} 步 · 最多保存 ${snap.limit} 步（点击任意行一键跳转）`;
  }
  if ($('historyLimitInput') && document.activeElement !== $('historyLimitInput')) {
    $('historyLimitInput').value = String(snap.limit);
  }
  listEl.innerHTML = '';

  const makeRow = (targetIdx, label, timeStr, state) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ah-item${state === 'current' ? ' is-current' : ''}${state === 'future' ? ' is-future' : ''}`;
    const idxSpan = document.createElement('span');
    idxSpan.className = 'ah-idx';
    idxSpan.textContent = targetIdx === 0 ? '起点' : `#${targetIdx}`;
    const lblSpan = document.createElement('span');
    lblSpan.className = 'ah-label';
    lblSpan.textContent = label;
    btn.append(idxSpan, lblSpan);
    if (state === 'current') {
      const badge = document.createElement('span');
      badge.className = 'ah-badge';
      badge.textContent = '当前';
      btn.appendChild(badge);
    } else if (timeStr) {
      const tSpan = document.createElement('span');
      tSpan.className = 'ah-time';
      tSpan.textContent = timeStr;
      btn.appendChild(tSpan);
    }
    btn.onclick = async () => {
      if (targetIdx === snap.currentIndex) return;
      const changed = await store.undoStack.jumpTo(targetIdx);
      syncUndoButtons();
      if (changed) {
        showToast(targetIdx === 0 ? '已回退到操作起点' : `已跳转到历史第 ${targetIdx} 步：${label}`);
      }
    };
    return btn;
  };

  listEl.appendChild(makeRow(0, '当前会话初始状态', '', snap.currentIndex === 0 ? 'current' : 'past'));
  snap.past.forEach((cmd, i) => {
    const stepNo = i + 1;
    listEl.appendChild(makeRow(stepNo, cmd.label || '操作', cmd.time || '', stepNo === snap.currentIndex ? 'current' : 'past'));
  });
  snap.future.forEach((cmd, i) => {
    const stepNo = snap.past.length + i + 1;
    listEl.appendChild(makeRow(stepNo, cmd.label || '操作', cmd.time || '', 'future'));
  });
  const curRow = listEl.querySelector('.ah-item.is-current');
  curRow?.scrollIntoView?.({ block: 'nearest' });
}

function renderPenPathHistoryPopover() {
  const listEl = $('penHistoryList');
  if (!listEl) return;
  syncPenHistoryBadge();
  const list = store.penPathHistory || [];
  listEl.innerHTML = '';
  if (!list.length) {
    listEl.innerHTML = '<div class="lc-pop-empty">还没有钢笔路径记录。<br/>仅记录「已闭合路径」与「新的未闭合草稿」（自动去重，随时一键复选或续画）。</div>';
    return;
  }
  const thumbColor = store.penPathColor || '#38bdf8';
  for (const item of list) {
    const isOpen = item.status === 'open' || (item.paths || []).every((p) => p.closed === false);
    const row = document.createElement('div');
    row.className = `ph-item${isOpen ? ' is-open' : ''}`;

    const thumb = document.createElement('div');
    thumb.className = 'ph-thumb';
    thumb.innerHTML = buildPenThumbSvg(item.paths, thumbColor, isOpen ? 'open' : 'closed');

    const info = document.createElement('div');
    info.className = 'ph-info';
    const nameRow = document.createElement('div');
    nameRow.className = 'ph-name-row';
    const nameEl = document.createElement('div');
    nameEl.className = 'ph-name';
    nameEl.textContent = item.name || '未命名路径';
    nameEl.title = '点击重命名此路径记录';
    nameEl.onclick = async () => {
      const next = await appPrompt('请输入新的路径历史名称：', item.name || '', {
        title: '重命名钢笔路径',
        okText: '保存名称',
      });
      if (!next || !next.trim()) return;
      item.name = next.trim();
      savePenPathHistory(store.projectId);
      renderPenPathHistoryPopover();
    };
    const badgeEl = document.createElement('span');
    badgeEl.className = `ph-status-badge ${isOpen ? 'open' : 'closed'}`;
    badgeEl.textContent = isOpen ? '未闭合' : '已闭合';
    nameRow.append(nameEl, badgeEl);
    const metaEl = document.createElement('div');
    metaEl.className = 'ph-meta';
    metaEl.textContent = `${item.pointCount || 0} 锚点 · ${item.pathCount || 1} 段 · ${item.createdAt || ''}`;
    info.append(nameRow, metaEl);

    const acts = document.createElement('div');
    acts.className = 'ph-acts';

    if (!isOpen) {
      const selBtn = document.createElement('button');
      selBtn.type = 'button';
      selBtn.className = 'btn btn-xs primary-soft';
      selBtn.textContent = '复选';
      selBtn.title = '立即恢复为当前蚂蚁线选区（替换当前选区）';
      selBtn.onclick = () => {
        if (engine?.loadPenPaths(item.paths, { asSelection: true, op: 'new', label: `复选路径 ${item.name}`, historyId: item.id, status: 'closed' })) {
          showToast(`已复选钢笔选区：${item.name}`);
          if ($('penHistoryPopover')) $('penHistoryPopover').hidden = true;
        }
      };

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn btn-xs';
      addBtn.textContent = '+加选';
      addBtn.title = '将此路径叠加添加到当前选区';
      addBtn.onclick = () => {
        if (engine?.loadPenPaths(item.paths, { asSelection: true, op: 'add', label: `加选路径 ${item.name}`, historyId: item.id, status: 'closed' })) {
          showToast(`已叠加到当前选区：${item.name}`);
        }
      };
      acts.append(selBtn, addBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = isOpen ? 'btn btn-xs primary-soft' : 'btn btn-xs';
    editBtn.textContent = isOpen ? '继续画' : '编辑';
    editBtn.title = isOpen ? '恢复这条未闭合路径并继续点击追加锚点' : '载入回可拖拽锚点与手柄的钢笔路径（修改后原地更新此条记录）';
    editBtn.onclick = () => {
      setTool('pen');
      if (engine?.loadPenPaths(item.paths, { asSelection: false, label: `${isOpen ? '续画未闭合路径' : '载入钢笔路径'} ${item.name}`, historyId: item.id, status: isOpen ? 'open' : 'closed' })) {
        showToast(isOpen ? `已载入未闭合路径「${item.name}」，可直接接着点击追加锚点` : `已载入路径「${item.name}」，可微调锚点或按 Ctrl+Enter 建立选区`);
        if ($('penHistoryPopover')) $('penHistoryPopover').hidden = true;
      }
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-xs';
    delBtn.textContent = '×';
    delBtn.title = '删除此条路径记录';
    delBtn.onclick = () => {
      store.penPathHistory = (store.penPathHistory || []).filter((x) => x.id !== item.id);
      if (engine?.activePenHistoryId === item.id) engine.activePenHistoryId = null;
      savePenPathHistory(store.projectId);
      renderPenPathHistoryPopover();
    };

    acts.append(editBtn, delBtn);
    row.append(thumb, info, acts);
    listEl.appendChild(row);
  }
}

function syncLayerStyleControls() {
  const node = findNode(store.project?.tree || [], store.selectedId);
  const nameEl = $('activeNodeName');
  const bmSel = $('blendSelect');
  const opSlider = $('opacitySlider');
  const opVal = $('opacityVal');

  if (!node) {
    nameEl.textContent = '未选中图层';
    bmSel.disabled = true;
    opSlider.disabled = true;
    opVal.textContent = '--';
    return;
  }

  nameEl.textContent = node.name;
  bmSel.disabled = false;
  opSlider.disabled = false;
  bmSel.value = node.blend_mode || 'normal';
  const curOp = node.is_original ? Math.round(store.origOpacity * 100) : (node.opacity ?? 100);
  opSlider.value = String(curOp);
  opVal.textContent = `${curOp}%`;
}

function syncMoveHud() {
  const hud = $('moveHud');
  if (!hud) return;
  const node = findNode(store.project?.tree || [], store.selectedId);
  const ids = getDescendantLayerIds(node).filter((id) => {
    const l = findNode(store.project?.tree || [], id);
    return l && !l.is_original && l.exists;
  });
  const firstOff = ids.length ? (store.offsets[ids[0]] || { dx: 0, dy: 0 }) : { dx: 0, dy: 0 };
  const hasOffset = ids.some((id) => {
    const o = store.offsets[id];
    return o && (o.dx !== 0 || o.dy !== 0);
  });

  hud.hidden = !(store.tool === 'move' || hasOffset);
  $('moveOffsetReadout').textContent = `dx ${firstOff.dx}px · dy ${firstOff.dy}px`;
  $('btnBakeOffset').disabled = !(hasOffset && node && node.kind !== 'folder');
  $('btnResetOffset').disabled = !hasOffset;
}

function syncInspector(resetNote = true) {
  const node = findNode(store.project?.tree || [], store.selectedId);
  const empty = $('inspectorEmpty');
  const body = $('inspectorBody');
  if (!node || node.kind === 'folder') {
    empty.hidden = false;
    body.hidden = true;
    empty.querySelector('p').textContent = node?.kind === 'folder'
      ? `已选中文件夹「${node.name}」：可直接在左侧调组不透明度、组混合模式或整组自由移动。`
      : '请选择左侧任意图层查看规格与验收意见。';
    return;
  }

  empty.hidden = true;
  body.hidden = false;
  $('inspTitle').textContent = node.name;
  $('inspPath').textContent = `${node.folder_path || '根目录'} · ${node.type || '实心物体层'}`;
  $('inspMotion').textContent = node.motion || '未填写动态用途';
  $('inspWhite').textContent = node.whitelist || '未指定';
  $('inspBlack').textContent = node.blacklist || '未指定';

  const stMap = { approved: ['已通过', 'st-approved'], pending_review: ['待验收', 'st-pending'], rework: ['返工中', 'st-rework'], todo: ['待拆分', 'st-todo'] };
  const [stText, stCls] = stMap[node.status] || stMap.todo;
  const badge = $('inspStatusBadge');
  badge.textContent = stText;
  badge.className = `status-pill ${stCls}`;

  if (resetNote) {
    $('reviewNoteInput').value = node.review?.note || '';
  }

  const prog = node.progress;
  const progBox = $('inspProgBox');
  if (!node.is_original && prog && (prog.state === 'running' || prog.state === 'queued' || node.status === 'rework')) {
    progBox.hidden = false;
    $('inspProgText').textContent = prog.stage || '处理中...';
    $('inspProgPct').textContent = `${prog.percent || 10}%`;
    $('inspProgFill').style.width = `${prog.percent || 10}%`;
  } else {
    progBox.hidden = true;
  }

  const isOrig = !!node.is_original;
  const isTodoEmpty = !isOrig && !node.exists;
  if ($('btnEditContract')) $('btnEditContract').hidden = isOrig;
  if ($('btnDeleteLayer')) $('btnDeleteLayer').hidden = isOrig;
  if ($('origQuickPanel')) $('origQuickPanel').hidden = !isOrig;
  if ($('todoLayerQuickPanel')) $('todoLayerQuickPanel').hidden = !isTodoEmpty;
  if ($('layerActionsWrap')) $('layerActionsWrap').hidden = isOrig;
  if ($('contractEditForm')) $('contractEditForm').hidden = true;
  $('btnApprove').disabled = isOrig;
  $('btnRework').disabled = isOrig;
  if ($('btnUploadLayerPng')) $('btnUploadLayerPng').disabled = isOrig;
  $('btnDownloadPng').disabled = !node.exists || isOrig;
  if ($('btnAntialiasLayer')) $('btnAntialiasLayer').disabled = !node.exists || isOrig;
  if ($('btnRunRedraw')) $('btnRunRedraw').disabled = !node.exists || isOrig;
  if (!isOrig && node.exists) {
    loadLayerVersions(node.id);
  } else if ($('layerVersionsList')) {
    $('layerVersionsList').innerHTML = '<div class="hint-text" style="padding:6px 0">原画参考层或待拆空层暂无历史备份</div>';
  }
}

function syncEmptyProjectGuide() {
  const card = $('emptyProjectGuide');
  const flat = flattenTree(store.project?.tree || []);
  const splitLayers = flat.filter((l) => !l.is_original && !l.default_hidden);
  const todoLayers = splitLayers.filter((l) => !l.exists);
  if (card) card.hidden = splitLayers.length > 0;

  // 同步「⚡ 开始拆层」主按钮实时待拆数量角标
  const btnSplit = $('btnStartSplit');
  if (btnSplit && !btnSplit.classList.contains('is-running')) {
    if (todoLayers.length > 0) {
      btnSplit.textContent = `⚡ 开始拆层 (${todoLayers.length})`;
      btnSplit.classList.add('primary');
      btnSplit.classList.remove('primary-soft');
    } else if (splitLayers.length > 0) {
      btnSplit.textContent = '⚡ AI 拆层';
      btnSplit.classList.remove('primary');
      btnSplit.classList.add('primary-soft');
    } else {
      btnSplit.textContent = '⚡ 开始拆层';
      btnSplit.classList.add('primary');
      btnSplit.classList.remove('primary-soft');
    }
  }

  // 同步钢笔/魔棒顶部工具栏的「目标写入槽位」下拉菜单（让用户直接抠入已规划好的 L01..L18 槽位！）
  const slotSel = $('selTargetSlotSel');
  if (slotSel) {
    const prevVal = slotSel.value;
    const opts = ['<option value="">→ 新建独立子层</option>'];
    for (const l of todoLayers) {
      opts.push(`<option value="${l.id}">填入待拆：${l.name}</option>`);
    }
    slotSel.innerHTML = opts.join('');
    if (prevVal && todoLayers.some((l) => l.id === prevVal)) {
      slotSel.value = prevVal;
    }
  }
}

async function loadLayerVersions(layerId) {
  const listEl = $('layerVersionsList');
  if (!listEl || !store.projectId || !layerId) return;
  try {
    const res = await API.getLayerVersions(store.projectId, layerId);
    if (store.selectedId !== layerId) return;
    const vers = res?.versions || [];
    if (!vers.length) {
      listEl.innerHTML = '<div class="hint-text" style="padding:6px 0">暂无历史备份（重绘 / 抗锯齿 / 画笔保存前会自动存档）</div>';
      return;
    }
    listEl.innerHTML = '';
    for (const v of vers) {
      const card = document.createElement('div');
      card.className = 'ver-card';
      const shortTime = String(v.created_at || '').slice(5, 16) || '历史快照';
      card.innerHTML = `
        <div class="ver-card-thumb"><img src="${v.thumb_url}" alt="${v.tag}" loading="lazy" /></div>
        <div class="ver-card-note" title="${v.note}">${v.note || v.tag || '自动备份'}</div>
        <div class="ver-card-foot">
          <span>${shortTime}</span>
          <button type="button" class="ver-card-btn">回退</button>
        </div>
      `;
      card.querySelector('button').onclick = async () => {
        const rb = await API.rollbackLayer(store.projectId, layerId, v.version_id);
        if (!rb.ok) {
          showToast(`回退失败：${rb.error || '未知错误'}`);
          return;
        }
        await loadProject({ isRefresh: false });
        await loadLayerVersions(layerId);
        showToast(`已一键回退至历史版本：${v.note}`);
      };
      listEl.appendChild(card);
    }
  } catch (e) {}
}

// ============================================================================
// PS 风格主页（Home Screen）+ 顶部主菜单栏
// ============================================================================
let homeFilter = 'all';

function renderHomeGrid() {
  const grid = $('homeProjectsGrid');
  if (!grid) return;
  const list = (store.projects || []).filter((p) => {
    if (homeFilter === 'psd') return p.source_type === 'psd';
    return true;
  });
  $('homeProjectCount').textContent = `共 ${list.length} 个工程`;
  grid.innerHTML = '';
  if (!list.length) {
    grid.innerHTML = `
      <div class="hint-text" style="padding:18px 0;display:flex;flex-wrap:wrap;align-items:center;gap:12px;">
        <span>当前还没有工程。你可以点上方「上传原画 / 导入 PSD」，或一键恢复内置「模板工程」直接体验全部功能：</span>
        <button type="button" class="btn accent" id="btnHomeCreateDemo">🎁 恢复内置「模板工程」</button>
      </div>
    `;
    const demoBtn = $('btnHomeCreateDemo');
    if (demoBtn) {
      demoBtn.onclick = async () => {
        demoBtn.disabled = true;
        demoBtn.textContent = '正在恢复模板工程...';
        try {
          await ensureSandboxProjectReady();
          closeHomeScreen();
          showToast('已恢复并载入内置「模板工程」，3D 展开 / 钢笔 / 独显 / 调色均可直接实操！');
        } catch (err) {
          showToast(`恢复模板工程失败：${err.message}`);
          demoBtn.disabled = false;
          demoBtn.textContent = '🎁 恢复内置「模板工程」';
        }
      };
    }
    return;
  }
  for (const p of list) {
    const card = document.createElement('div');
    card.className = `proj-card ${p.id === store.projectId ? 'current' : ''}`;
    const tag = p.source_type === 'psd' ? 'PSD' : (p.source_type === 'demo' ? '官方模板' : '原画工程');
    const resTxt = p.canvas_width && p.canvas_height ? `${p.canvas_width}×${p.canvas_height}` : '--';
    card.innerHTML = `
      <div class="proj-cover">
        <img src="${p.cover_url || `/api/project/${encodeURIComponent(p.id)}/cover`}" alt="${p.title}" loading="lazy" />
        <span class="proj-type-tag">${tag}</span>
        <div class="proj-card-actions">
          <button type="button" class="proj-act-btn proj-rename-btn" title="重命名此工程">重命名</button>
          <button type="button" class="proj-act-btn proj-open-btn" title="在资源管理器中打开此工程文件夹">📂</button>
          <button type="button" class="proj-act-btn danger proj-del-btn" title="删除此工程及磁盘上的拆分图层">删除</button>
        </div>
      </div>
      <div class="proj-card-body">
        <div class="proj-card-title" title="${p.title}">${p.title}</div>
        <div class="proj-card-meta"><span>${resTxt}</span><span>通过 ${p.approved_count ?? 0}/${p.layer_count ?? 0}</span></div>
      </div>
    `;
    const renameBtn = card.querySelector('.proj-rename-btn');
    if (renameBtn) {
      renameBtn.onclick = async (ev) => {
        ev.stopPropagation();
        const nextName = await appPrompt('输入新的工程显示名称：', p.title, {
          title: '重命名工程',
          okText: '保存名称',
        });
        if (!nextName || !nextName.trim() || nextName.trim() === p.title) return;
        try {
          const res = await API.renameProject(p.id, nextName.trim());
          if (!res.ok) throw new Error(res.error || '重命名失败');
          await loadProjectsList(store.projectId);
          renderHomeGrid();
          showToast(`已重命名工程为：${res.title}`);
        } catch (err) {
          showToast(`重命名失败：${err.message}`);
        }
      };
    }
    const openDirBtn = card.querySelector('.proj-open-btn');
    if (openDirBtn) {
      openDirBtn.onclick = async (ev) => {
        ev.stopPropagation();
        const res = await API.openFolder('project', p.id);
        showToast(res?.ok ? `已打开工程目录：${p.title}` : `打开失败：${res?.error || ''}`);
      };
    }
    const delBtn = card.querySelector('.proj-del-btn');
    if (delBtn) {
      delBtn.onclick = async (ev) => {
        ev.stopPropagation();
        if (!(await appConfirm(`确定永久删除工程「${p.title}」及其全部拆分图层吗？\n\n此操作不可恢复。`, {
          title: '删除工程',
          okText: '永久删除',
          danger: true,
        }))) return;
        delBtn.disabled = true;
        delBtn.textContent = '删除中...';
        try {
          const res = await API.deleteProject(p.id);
          if (!res.ok) throw new Error(res.error || '删除失败');
          const wasCurrent = store.projectId === p.id;
          await loadProjectsList(wasCurrent ? null : store.projectId);
          renderHomeGrid();
          if (wasCurrent && store.projectId) {
            store.project = null;
            store.versionToken = null;
            await loadProject({ isRefresh: false, fit: true });
          }
          showToast(`已删除工程：${p.title}`);
        } catch (err) {
          showToast(`删除失败：${err.message}`);
          delBtn.disabled = false;
          delBtn.textContent = '删除';
        }
      };
    }
    card.onclick = async () => {
      closeHomeScreen();
      if (store.projectId !== p.id) {
        store.projectId = p.id;
        $('projectSelect').value = p.id;
        localStorage.setItem('lc_last_project_id', p.id);
        store.project = null;
        store.versionToken = null;
        await loadProject({ isRefresh: false, fit: true });
      }
      showToast(`已打开工程：${p.title}`);
    };
    grid.appendChild(card);
  }
}

async function ensureSandboxProjectReady() {
  // 若新用户当前还没有任何可用工程，自动 1 秒生成内置 6 层互动沙盒并加载，绝不落到空黑画布！
  if (store.projectId && store.project) {
    const hasImgLayer = flattenTree(store.project.tree || []).some((l) => !l.is_original && l.exists);
    if (hasImgLayer) return false;
  }
  if ((store.projects || []).length > 0 && store.projectId) {
    return false;
  }
  const res = await API.createDemoProject(false);
  if (!res.ok) throw new Error(res.error || '示例工程生成失败');
  await loadProjectsList(res.project_id);
  store.projectId = res.project_id;
  if ($('projectSelect')) $('projectSelect').value = res.project_id;
  localStorage.setItem('lc_last_project_id', res.project_id);
  store.project = null;
  store.versionToken = null;
  await loadProject({ isRefresh: false, fit: true });
  // 默认选中 L02 前发中分刘海（或第 1 个已出图图层），让钢笔/橡皮/3D/微动立刻能上手！
  const firstUsable = flattenTree(store.project?.tree || []).find((l) => l.id === 'L02' || l.id === 'L03')
    || flattenTree(store.project?.tree || []).find((l) => !l.is_original && l.exists);
  if (firstUsable) {
    store.selectedId = firstUsable.id;
    renderLayerTree($('layerTree'), treeCallbacks);
    syncInspector(true);
  }
  return true;
}

// ============================================================================
// 清晰层级导航（主页为根层级 0 → 工程画布为子层级 1 → 3D/全检为子视图 2）
// - 在工程画布点 ← 返回：先退出 3D/全检子视图，若已在普通画布则直接返回「主页」
// - 在主页点 → 前进：前进进入当前工程画布（主页本身已是根层级，← 置灰）
// ============================================================================
function syncNavButtons() {
  const onHome = !$('homeScreen')?.hidden;
  const hasProj = !!(store.projectId && (store.projects || []).length > 0);
  if ($('btnNavBack')) {
    $('btnNavBack').disabled = onHome;
    $('btnNavBack').title = onHome ? '当前已在主页' : (store.view3d ? '退出 3D 视图返回画布 (Alt+←)' : '返回主页 (Alt+←)');
  }
  if ($('btnNavForward')) {
    $('btnNavForward').disabled = !onHome || !hasProj;
    $('btnNavForward').title = onHome && hasProj ? '进入当前工程画布 (Alt+→)' : '当前已在画布中';
  }
}

function pushNavEntry() {
  syncNavButtons();
}

async function navigateHistory(delta) {
  const onHome = !$('homeScreen')?.hidden;
  if (delta < 0) {
    // ← 返回上一级：若弹窗开着先关弹窗 → 若 3D 开着退 3D → 若在全检退全检 → 在画布里则直接返回主页！
    if (onHome) return;
    if (store.view3d) { toggleView3d(false); syncNavButtons(); return; }
    if (qcGate?.active) { stopQcGate?.(); syncNavButtons(); return; }
    await openHomeScreen();
  } else if (delta > 0) {
    // → 前进进入画布：从主页进入当前工程画布
    if (onHome && store.projectId && (store.projects || []).length > 0) {
      closeHomeScreen();
    }
  }
}

async function openHomeScreen() {
  try {
    localStorage.setItem('lc_active_view', 'home');
    if (window.location.hash !== '#home') history.replaceState(null, '', '#home');
  } catch (e) {}
  await loadProjectsList(store.projectId);
  renderHomeGrid();
  $('homeScreen').hidden = false;
  document.body.classList.add('is-home-open');
  $('btnGoHome')?.classList.add('active');
  if ($('btnHomeReturnTop')) $('btnHomeReturnTop').hidden = !(store.projects || []).length;
  syncNavButtons();
}

function closeHomeScreen() {
  try {
    localStorage.setItem('lc_active_view', 'editor');
    if (window.location.hash === '#home') history.replaceState(null, '', '#editor');
  } catch (e) {}
  $('homeScreen').hidden = true;
  document.body.classList.remove('is-home-open');
  $('btnGoHome')?.classList.remove('active');
  syncNavButtons();
  engine?.requestRender();
}

function closeAllMenus() {
  document.querySelectorAll('.menu-item.open').forEach((el) => el.classList.remove('open'));
  document.querySelectorAll('.menu-dropdown').forEach((el) => { el.hidden = true; });
}

// ============================================================================
// 交付前 4 步自动化质检向导（可开关 · 本地零额度消耗）
// 步骤：1 分层展示 → 2 独显三底 → 3 隐藏查底洞 → 4 部件往复微移震动 (Wiggle Test)
// ============================================================================
const qcGate = {
  active: false,
  step: 'showcase', // showcase | solo | hide | wiggle
  layers: [],
  idx: 0,
  bgModes: ['black', 'white', 'green'],
  bgIdx: 0,
  backupHidden: null,
  backupViewMode: null,
  backupSideCompare: false,
  wiggleRaf: null,
  wiggleLayerId: null,
};

function stopQcWiggle() {
  if (qcGate.wiggleRaf) {
    cancelAnimationFrame(qcGate.wiggleRaf);
    qcGate.wiggleRaf = null;
  }
  if (qcGate.wiggleLayerId) {
    store.offsets[qcGate.wiggleLayerId] = { dx: 0, dy: 0 };
    qcGate.wiggleLayerId = null;
    engine?.requestRender();
  }
}

function applyQcGateView() {
  if (!qcGate.active) return;
  stopQcWiggle();
  const hud = $('qcGateHud');
  hud.hidden = false;
  document.querySelectorAll('.qc-step-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.qcStep === qcGate.step);
  });
  $('btnQcBgCycle').hidden = qcGate.step !== 'solo';

  const cur = qcGate.layers[qcGate.idx];
  $('qcTargetLabel').textContent = cur
    ? `${qcGate.idx + 1}/${qcGate.layers.length} · ${cur.name}`
    : '无待检图层';
  if (!cur) return;

  store.selectedId = cur.id;

  if (qcGate.step === 'showcase') {
    store.viewMode = 'onion';
    if (!showcase.active) startShowcase();
    refreshLayerTreeFast();
    syncInspector(true);
    return;
  }

  if (showcase.active) stopShowcase({ restore: false, silent: true });

  const tree = store.project?.tree || [];
  const flat = flattenTree(tree);
  const orig = flat.find((l) => l.is_original);

  if (qcGate.step === 'solo') {
    store.sideCompare = false;
    store.viewMode = qcGate.bgModes[qcGate.bgIdx % 3];
    const nextH = new Set();
    for (const l of flat) {
      if (l.id !== cur.id) nextH.add(l.id);
    }
    // 同样使用非破坏性展示叠加层，绝不污染工作区 store.hiddenNodes 或 localStorage！
    store.showcaseHiddenNodes = nextH;
    store.soloTargetId = cur.id;
    engine?.requestRender();
  } else if (qcGate.step === 'hide') {
    // 隐藏当前部件、其余全部显示 → 专查底层残影/黑洞/重绘穿帮！
    store.sideCompare = true;
    store.viewMode = 'onion';
    const nextH = new Set();
    if (orig) nextH.add(orig.id);
    for (const l of flat) {
      if (!l.is_original && (l.default_hidden || l.id === cur.id)) nextH.add(l.id);
    }
    store.showcaseHiddenNodes = nextH;
    store.soloTargetId = null;
    engine?.fitToViewport(40);
  } else if (qcGate.step === 'wiggle') {
    // 部件 60fps 往复微移震动 → 1 秒看穿遮挡补全够不够完整、会不会露黑缝！
    store.sideCompare = false;
    store.viewMode = 'onion';
    const nextH = new Set();
    if (orig) nextH.add(orig.id);
    for (const l of flat) {
      if (!l.is_original && l.default_hidden) nextH.add(l.id);
    }
    store.showcaseHiddenNodes = nextH;
    store.soloTargetId = null;
    qcGate.wiggleLayerId = cur.id;
    const t0 = performance.now();
    const tick = (now) => {
      if (!qcGate.active || qcGate.step !== 'wiggle' || qcGate.wiggleLayerId !== cur.id) return;
      const dx = Math.round(Math.sin((now - t0) * 0.0052) * 28);
      const dy = Math.round(Math.cos((now - t0) * 0.0034) * 10);
      store.offsets[cur.id] = { dx, dy };
      engine?.requestRender();
      qcGate.wiggleRaf = requestAnimationFrame(tick);
    };
    qcGate.wiggleRaf = requestAnimationFrame(tick);
  }

  renderLayerTree($('layerTree'), treeCallbacks);
  syncInspector(true);
  syncToolbarStates();
}

function startQcGate(initialStep = 'showcase') {
  closeHomeScreen();
  const layers = flattenTree(store.project?.tree || []).filter((l) => !l.is_original && !l.default_hidden && l.exists);
  if (!layers.length) {
    showToast('当前工程没有可巡检的透明图层');
    return;
  }
  qcGate.active = true;
  qcGate.layers = layers;
  qcGate.idx = 0;
  qcGate.step = initialStep;
  qcGate.bgIdx = 0;
  qcGate.backupHidden = new Set(store.hiddenNodes);
  qcGate.backupViewMode = store.viewMode;
  qcGate.backupSideCompare = !!store.sideCompare;
  applyQcGateView();
  showToast('已启动交付前 4 步全检：1 分层展示 → 2 独显三底 → 3 隐藏查底 → 4 部件微移');
}

function stopQcGate() {
  if (!qcGate.active) return;
  stopQcWiggle();
  if (showcase.active) stopShowcase({ restore: false, silent: true });
  qcGate.active = false;
  $('qcGateHud').hidden = true;
  $('qcIssuesDrawer').hidden = true;
  store.qcIssues = [];
  store.activeQcIssueId = null;
  store.showcaseHiddenNodes = null;
  store.soloTargetId = null;
  if (qcGate.backupViewMode) store.viewMode = qcGate.backupViewMode;
  store.sideCompare = !!qcGate.backupSideCompare;
  engine?.fitToViewport(48);
  refreshLayerTreeFast();
  syncToolbarStates();
  window.__lcSyncActiveModeExitBar?.();
  engine?.requestRender();
}

function renderQcScanResult(res) {
  store.qcIssues = res.issues || [];
  store.activeQcIssueId = store.qcIssues[0]?.id || null;
  const sum = res.summary || {};
  const drawer = $('qcIssuesDrawer');
  drawer.hidden = false;
  $('btnQcFixAll').disabled = store.qcIssues.length === 0;
  $('qcIssuesSummary').textContent = store.qcIssues.length === 0
    ? `✅ 自动像素找茬通过（0 异常 · 整图 MAE=${sum.full_mae ?? '--'}）`
    : `⚠️ 检出 ${sum.critical ?? 0} 处严重 / ${sum.warning ?? 0} 处提示（MAE=${sum.full_mae ?? '--'}）`;
  const listEl = $('qcIssuesList');
  listEl.innerHTML = '';
  if (!store.qcIssues.length) {
    listEl.innerHTML = '<div class="hint-text" style="padding:4px 0">未检测到明显叠合穿帮、背景浮渣或悬浮碎点。</div>';
  } else {
    for (const it of store.qcIssues) {
      const row = document.createElement('div');
      row.className = `qc-issue-row ${store.activeQcIssueId === it.id ? 'active' : ''}`;
      row.innerHTML = `
        <span class="qc-sev-tag ${it.severity === 'critical' ? '' : 'warn'}">${it.severity === 'critical' ? '严重' : '提示'}</span>
        <div class="qc-issue-body" title="点击定位放大 350% 查看"><b>${it.title}</b><div class="hint-text">${it.detail}</div></div>
        <div class="qc-issue-actions">
          <button class="btn qc-loc-btn" style="height:24px;padding:0 7px;font-size:11px">定位</button>
          <button class="btn primary qc-fix-btn" style="height:24px;padding:0 8px;font-size:11px">一键修复</button>
        </div>
      `;
      const focusThis = () => {
        store.activeQcIssueId = it.id;
        listEl.querySelectorAll('.qc-issue-row').forEach((el) => el.classList.remove('active'));
        row.classList.add('active');
        if (showcase.active) stopShowcase({ keepAllVisible: true });
        stopQcWiggle();
        store.selectedId = it.layer_id;
        if (it.kind === 'composite_mismatch') {
          showAllLayers(treeCallbacks);
          store.sideCompare = true;
          setViewMode('onion');
        } else {
          store.sideCompare = false;
          const flat = flattenTree(store.project?.tree || []);
          const nextH = new Set();
          for (const l of flat) { if (l.id !== it.layer_id) nextH.add(l.id); }
          store.hiddenNodes = nextH;
          store.soloTargetId = it.layer_id;
        }
        const [bx, by, bw, bh] = it.bbox || [0, 0, 200, 200];
        engine?.focusArtworkBox(bx, by, bw, bh);
        renderLayerTree($('layerTree'), treeCallbacks);
        syncInspector(true);
        syncToolbarStates();
      };
      row.querySelector('.qc-issue-body').onclick = focusThis;
      row.querySelector('.qc-loc-btn').onclick = focusThis;
      row.querySelector('.qc-fix-btn').onclick = async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true;
        b.textContent = '修复中...';
        await runQcAutoFix([it]);
      };
      listEl.appendChild(row);
    }
  }
  engine?.requestRender();
}

async function runQcAutoFix(issuesList) {
  if (!store.projectId || !issuesList?.length) return;
  const fixAllBtn = $('btnQcFixAll');
  if (fixAllBtn) { fixAllBtn.disabled = true; fixAllBtn.textContent = '正在智能修复...'; }
  try {
    const res = await API.autoFixDefects(store.projectId, issuesList);
    if (!res.ok) throw new Error(res.error || '修复失败');
    await loadProject({ isRefresh: false });
    if (res.scan) renderQcScanResult(res.scan);
    const fx = res.fix || {};
    showToast(`已自动修复 ${fx.fixed_count || 0} 处问题（涉及 ${(fx.fixed_layers || []).join(' / ') || '无'}，旧版均已自动备份可随时回退）`);
  } catch (err) {
    showToast(`自动修复失败：${err.message}`);
  } finally {
    if (fixAllBtn) {
      fixAllBtn.textContent = '一键修复全部';
      fixAllBtn.disabled = store.qcIssues.length === 0;
    }
  }
}

let _qcAutoScanning = false;

async function runQcAutoScan() {
  if (!store.projectId || _qcAutoScanning) return;
  _qcAutoScanning = true;
  const btn = $('btnQcAutoScan');
  const topBtn = $('btnViewAutoScan');
  const topSpan = topBtn?.querySelector('span');
  const card = $('qcScanProgressCard');
  const titleEl = $('qspTitle');
  const elapsedEl = $('qspElapsed');
  const pctEl = $('qspPct');
  const fillEl = $('qspFill');
  const stageEl = $('qspStage');

  const layerCount = flattenTree(store.project?.tree || []).filter((l) => !l.is_original && l.exists).length;
  if (btn) { btn.disabled = true; btn.textContent = '扫描像素偏差中...'; }
  if (topBtn) {
    topBtn.disabled = true;
    topBtn.classList.add('active');
    if (topSpan) topSpan.textContent = '找茬中...';
  }

  // 立即弹出找茬进度条浮卡，给足即时响应反馈
  const t0 = performance.now();
  let curPct = 8;
  const stages = [
    [15, `① 正在读取原画 L00 与 ${layerCount || '全部'} 个拆分图层...`],
    [42, '② 正在逐像素比对合成错位与透底偏差...'],
    [70, '③ 正在检测发丝白边、绿幕溢色与孤立浮渣...'],
    [88, '④ 正在聚合异常区域并生成一键修复方案...'],
  ];
  const updateCard = (pct, stageText, titleText) => {
    curPct = Math.max(curPct, Math.min(100, pct));
    if (fillEl) fillEl.style.width = `${curPct.toFixed(0)}%`;
    if (pctEl) pctEl.textContent = `${Math.round(curPct)}%`;
    if (elapsedEl) elapsedEl.textContent = `${((performance.now() - t0) / 1000).toFixed(1)}s`;
    if (stageText && stageEl) stageEl.textContent = stageText;
    if (titleText && titleEl) titleEl.textContent = titleText;
  };
  if (card) {
    card.hidden = false;
    updateCard(8, stages[0][1], '正在执行像素级自动找茬...');
  }
  const progTimer = setInterval(() => {
    const dt = (performance.now() - t0) / 1000;
    // 平滑渐近推进到 93%，避免进度卡死不动
    const target = Math.min(93, 10 + (1 - Math.exp(-dt * 0.55)) * 84);
    let stageMsg = stages[0][1];
    for (const [thr, msg] of stages) {
      if (target >= thr) stageMsg = msg;
    }
    updateCard(target, stageMsg);
  }, 110);

  try {
    const res = await API.scanDefects(store.projectId);
    if (!res.ok) throw new Error(res.error || '扫描失败');
    clearInterval(progTimer);
    const cnt = (res.issues || []).length;
    updateCard(
      100,
      cnt ? `扫描完成，共定位 ${cnt} 处异常，正在打开修复面板...` : '扫描完成，全部图层像素找茬通过！',
      '自动找茬扫描完成'
    );
    await new Promise((r) => setTimeout(r, 280));
    if (card) card.hidden = true;
    renderQcScanResult(res);
    syncToolbarStates();
    showToast(store.qcIssues.length ? `自动找茬标出 ${store.qcIssues.length} 处异常，可直接点「一键修复」或定位查看` : '自动像素找茬全部通过！');
  } catch (err) {
    clearInterval(progTimer);
    if (card) card.hidden = true;
    showToast(`自动找茬失败：${err.message}`);
  } finally {
    _qcAutoScanning = false;
    if (btn) { btn.disabled = false; btn.textContent = '自动找茬扫描'; }
    if (topBtn) {
      topBtn.disabled = false;
      if (topSpan) topSpan.textContent = '自动找茬';
    }
    syncToolbarStates();
  }
}

function syncSelectHud() {
  const hud = $('selectToolbar');
  if (!hud) return;
  const sum = engine?.getSelectionSummary?.() || {
    openPts: 0, workingClosedCount: 0, selectionCount: 0, closedCount: 0,
    hasWand: false, hasWorkingPath: false, hasActiveSelection: false,
    canClose: false, canMakeSelection: false, canExtract: false,
  };
  const isSelTool = store.tool === 'pen' || store.tool === 'wand' || store.tool === 'marquee' || store.tool === 'lasso';
  hud.hidden = !(isSelTool || sum.canExtract || sum.openPts > 0);
  if (hud.hidden) return;

  const isPen = store.tool === 'pen' || (store.tool !== 'wand' && store.tool !== 'marquee' && store.tool !== 'lasso' && sum.hasWorkingPath);
  $('selModeTag').textContent = store.tool === 'pen'
    ? '钢笔路径 (P)'
    : store.tool === 'marquee'
      ? '矩形选框 (M)'
      : store.tool === 'lasso'
        ? '自由套索 (L)'
        : store.tool === 'wand'
          ? '魔棒选区 (W)'
          : '当前选区';
  $('selPenBox').hidden = !isPen;
  $('selWandBox').hidden = store.tool !== 'wand';
  $('wandTolSlider').value = String(store.wandTolerance);
  $('wandTolVal').textContent = String(store.wandTolerance);
  $('wandContigChk').checked = !!store.wandContiguous;
  $('selAaChk').checked = !!store.selAntialias;
  $('selFillHoleSel').value = store.selFillHole || 'none';
  $('btnSelInvert').classList.toggle('active', !!store.selInvert);

  if (sum.openPts > 0) {
    $('selPenStatus').textContent = `路径 ${sum.openPts} 点${sum.canClose ? '（点起点闭合 · Ctrl+Enter 建选区）' : '（继续点选 · 拖拽拉弧线）'}`;
  } else if (sum.workingClosedCount > 0) {
    $('selPenStatus').textContent = `已闭合路径 · 右键或 Ctrl+Enter 建立蚂蚁线选区`;
  } else if (sum.hasActiveSelection) {
    $('selPenStatus').textContent = `蚂蚁线选区就绪 · Ctrl+J 复制 · Ctrl+Shift+J 剪切 · Ctrl+D 取消`;
  } else {
    $('selPenStatus').textContent = '右键/Ctrl+Enter 建选区 · Alt 断手柄';
  }
  if ($('btnPenMakeSel')) $('btnPenMakeSel').disabled = !sum.canMakeSelection;
  $('btnPenClose').disabled = !sum.canClose;
  $('btnPenUndoPt').disabled = !(sum.openPts > 0 || sum.workingClosedCount > 0);
  if ($('btnSelCopyLayer')) $('btnSelCopyLayer').disabled = !sum.canExtract;
  $('btnSelExtract').disabled = !sum.canExtract;
  $('btnSelClear').disabled = !(sum.openPts > 0 || sum.closedCount > 0 || sum.hasWand);
}

async function runExtractSublayer(modeOverride = null) {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node || node.kind === 'folder' || !node.exists) {
    showToast('请先在图层面板选中一个已出图的图层再拆分子层');
    return;
  }
  const sum = engine?.getSelectionSummary?.();
  if (!sum?.canExtract) {
    showToast('请先用钢笔闭合路径（至少 3 个点）或用魔棒点选区域');
    return;
  }
  // PS 肌肉记忆：Ctrl+J 复制到新层 (copy)，Ctrl+Shift+J 剪切到新层 (cut)
  let effectiveFillHole = store.selFillHole || 'none';
  if (modeOverride === 'copy') {
    effectiveFillHole = 'copy';
  } else if (modeOverride === 'cut') {
    effectiveFillHole = effectiveFillHole === 'copy' ? 'none' : effectiveFillHole;
  }

  const beforeTree = structuredClone(store.project?.tree || []);
  const prevSelectedId = store.selectedId;
  const srcLayerId = node.id;
  const projectIdSnap = store.projectId;

  const btn = $('btnSelExtract');
  btn.disabled = true;
  btn.textContent = effectiveFillHole === 'copy' ? '正在复制选区...' : '正在剪切拆出...';
  window.__lcSuppressRefresh?.(3200);
  try {
    const payload = engine.getSelectionPayload();
    const targetSlotId = $('selTargetSlotSel')?.value || '';
    const res = await API.extractSublayer(projectIdSnap, srcLayerId, {
      ...payload,
      new_name: $('selNewNameInput').value.trim(),
      target_layer_id: targetSlotId,
      invert: !!store.selInvert,
      feather_px: Number(store.selFeather ?? 0),
      antialias: !!store.selAntialias,
      fill_hole: effectiveFillHole,
      wrap_folder: false,
    });
    if (!res.ok) throw new Error(res.error || '拆出失败');
    engine.clearSelection();
    $('selNewNameInput').value = '';
    await loadProject({ isRefresh: false });
    const afterTree = structuredClone(store.project?.tree || []);

    // 完整接入 Ctrl+Z 撤销 / Ctrl+Y 重做（同时恢复父层剪切前 5K PNG 与图层树结构！）
    store.undoStack.push({
      label: `${effectiveFillHole === 'copy' ? '复制选区' : '剪切拆层'} ${res.new_name}`,
      undo: async () => {
        if (res.parent_backup_id) {
          await API.rollbackLayer(projectIdSnap, srcLayerId, res.parent_backup_id);
        }
        await API.saveTree(projectIdSnap, beforeTree);
        store.selectedId = prevSelectedId;
        await loadProject({ isRefresh: false });
      },
      redo: async () => {
        if (res.parent_after_backup_id) {
          await API.rollbackLayer(projectIdSnap, srcLayerId, res.parent_after_backup_id);
        }
        await API.saveTree(projectIdSnap, afterTree);
        store.selectedId = res.new_layer_id;
        await loadProject({ isRefresh: false });
      },
    });
    syncUndoButtons();

    if (res.filled_existing && $('selTargetSlotSel')) {
      const nextTodo = flattenTree(store.project?.tree || []).find((l) => !l.is_original && !l.default_hidden && !l.exists);
      $('selTargetSlotSel').value = nextTodo ? nextTodo.id : '';
    }
    store.selectedId = res.new_layer_id;
    if (node.is_original) {
      store.hiddenNodes.add(node.id);
      if (store.viewMode === 'onion') store.viewMode = 'checker';
      saveProjectMemory();
    }
    renderLayerTree($('layerTree'), treeCallbacks);
    syncEmptyProjectGuide();
    syncInspector(true);
    syncLayerStyleControls();
    syncToolbarStates();
    engine.requestRender();
    const extra = res.filled_existing
      ? '（已写入契约槽位，Ctrl+Z 可撤销）'
      : res.fill_hole === 'copy'
        ? '（已按 PS Ctrl+J 复制到新层，原层保持不变 · Ctrl+Z 可撤销）'
        : res.fill_hole === 'fast_local'
          ? '（已剪切并无黑边补平接缝 · Ctrl+Z 可完整撤销）'
          : res.fill_hole === 'queue_ai'
            ? '（已标记缺口待 AI 补全 · Ctrl+Z 可撤销）'
            : '（已干净剪切 · Ctrl+Z 可撤销）';
    showToast(`已拆出「${res.new_name}」${extra}`);
  } catch (err) {
    showToast(`拆出失败：${err.message}`);
  } finally {
    btn.textContent = '剪切层 ^⇧J';
    syncSelectHud();
  }
}

// ============================================================================
// Photoshop 核心选区与图层操作对齐（Del 挖空 / Ctrl+J 复制层 / Ctrl+E 合并 / Ctrl+G 编组 / Ctrl+[] 调序）
// ============================================================================
function _findParentListAndIdx(nodes, targetId) {
  if (!Array.isArray(nodes)) return null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.id === targetId) return { list: nodes, index: i, node: n };
    if (n.kind === 'folder' && Array.isArray(n.children)) {
      const hit = _findParentListAndIdx(n.children, targetId);
      if (hit) return hit;
    }
  }
  return null;
}

function _isDescendantNode(parentNode, targetId) {
  if (!parentNode || parentNode.kind !== 'folder' || !Array.isArray(parentNode.children)) return false;
  for (const ch of parentNode.children) {
    if (ch.id === targetId || _isDescendantNode(ch, targetId)) return true;
  }
  return false;
}

function _getEffectiveSelectedIds() {
  const tree = store.project?.tree || [];
  const raw = store.selectedIds && store.selectedIds.size > 0
    ? [...store.selectedIds]
    : (store.selectedId ? [store.selectedId] : []);
  // 过滤掉不存在、原画层、以及父文件夹已被同时选中的子节点
  const valid = raw.filter((id) => {
    const n = findNode(tree, id);
    return n && !n.is_original;
  });
  return valid.filter((id) => !valid.some((otherId) => {
    if (otherId === id) return false;
    const other = findNode(tree, otherId);
    return _isDescendantNode(other, id);
  }));
}

async function fillActiveSelectionPixels() {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node || node.kind === 'folder' || node.is_original || !node.exists) {
    showToast('请先选中一个普通已出图图层，再按 Alt+Delete 填充前景色');
    return;
  }
  const sum = engine?.getSelectionSummary?.();
  if (!sum?.hasActiveSelection) {
    showToast('当前没有活跃选区（可用钢笔/套索/矩形框选后再按 Alt+Delete 填充）');
    return;
  }
  const projectIdSnap = store.projectId;
  const layerIdSnap = node.id;
  const layerNameSnap = node.name;
  const colorHex = store.brushColor || '#ffffff';
  window.__lcSuppressRefresh?.(3200);
  try {
    const payload = engine.getSelectionPayload();
    const res = await API.fillSelectionPixels(projectIdSnap, layerIdSnap, {
      ...payload,
      color: colorHex,
      alpha_lock: !!store.alphaLockLayers?.has?.(layerIdSnap),
      opacity: 1.0,
      invert: !!store.selInvert,
      feather_px: Number(store.selFeather ?? 0),
      antialias: !!store.selAntialias,
    });
    if (!res.ok) throw new Error(res.error || '填充选区失败');
    await loadProject({ isRefresh: false });
    await engine.reloadLayerBitmap(store.project, layerIdSnap, resolvePreviewQuality(settings.data));
    engine.requestRender();

    store.undoStack.push({
      label: `填充选区 ${layerNameSnap} (${colorHex})`,
      undo: async () => {
        if (!res.before_version_id) return;
        window.__lcSuppressRefresh?.(2600);
        await API.rollbackLayer(projectIdSnap, layerIdSnap, res.before_version_id);
        await loadProject({ isRefresh: false });
        await engine.reloadLayerBitmap(store.project, layerIdSnap, resolvePreviewQuality(settings.data));
        engine.requestRender();
      },
      redo: async () => {
        if (!res.after_version_id) return;
        window.__lcSuppressRefresh?.(2600);
        await API.rollbackLayer(projectIdSnap, layerIdSnap, res.after_version_id);
        await loadProject({ isRefresh: false });
        await engine.reloadLayerBitmap(store.project, layerIdSnap, resolvePreviewQuality(settings.data));
        engine.requestRender();
      },
    });
    syncUndoButtons();
    showToast(`已用前景色 ${colorHex} 填充「${layerNameSnap}」选区 (Alt+Del · Ctrl+Z 可撤销)`);
  } catch (err) {
    showToast(`填充选区失败：${err.message}`);
  }
}

async function clearActiveSelectionPixels() {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node || node.kind === 'folder' || node.is_original || !node.exists) {
    showToast('请先选中一个普通已出图图层，再按 Delete 清空选区内像素');
    return;
  }
  const sum = engine?.getSelectionSummary?.();
  if (!sum?.hasActiveSelection) {
    showToast('当前没有活跃选区（可用钢笔转选区或 M 框选后再按 Delete 挖空）');
    return;
  }
  const projectIdSnap = store.projectId;
  const layerIdSnap = node.id;
  const layerNameSnap = node.name;
  window.__lcSuppressRefresh?.(3200);
  try {
    const payload = engine.getSelectionPayload();
    const res = await API.clearSelectionPixels(projectIdSnap, layerIdSnap, {
      ...payload,
      invert: !!store.selInvert,
      feather_px: Number(store.selFeather ?? 0),
      antialias: !!store.selAntialias,
    });
    if (!res.ok) throw new Error(res.error || '清空选区失败');
    await loadProject({ isRefresh: false });
    await engine.reloadLayerBitmap(store.project, layerIdSnap, settings.data.quality);
    engine.requestRender();

    store.undoStack.push({
      label: `清空选区像素 ${layerNameSnap}`,
      undo: async () => {
        if (!res.before_version_id) return;
        window.__lcSuppressRefresh?.(2600);
        await API.rollbackLayer(projectIdSnap, layerIdSnap, res.before_version_id);
        await loadProject({ isRefresh: false });
        await engine.reloadLayerBitmap(store.project, layerIdSnap, settings.data.quality);
        engine.requestRender();
      },
      redo: async () => {
        if (!res.after_version_id) return;
        window.__lcSuppressRefresh?.(2600);
        await API.rollbackLayer(projectIdSnap, layerIdSnap, res.after_version_id);
        await loadProject({ isRefresh: false });
        await engine.reloadLayerBitmap(store.project, layerIdSnap, settings.data.quality);
        engine.requestRender();
      },
    });
    syncUndoButtons();
    showToast(`已清空「${layerNameSnap}」选区内像素（Ctrl+Z 可撤销 · Ctrl+D 取消选区）`);
  } catch (err) {
    showToast(`清空选区像素失败：${err.message}`);
  }
}

async function duplicateCurrentLayer(targetId = null) {
  const id = targetId || store.selectedId;
  const node = findNode(store.project?.tree || [], id);
  if (!node || node.kind === 'folder' || !node.exists) {
    showToast('请先选中一个已有像素的图层再复制 (Ctrl+J)');
    return;
  }
  const projectIdSnap = store.projectId;
  const beforeTree = structuredClone(store.project?.tree || []);
  const prevSelectedId = store.selectedId;
  window.__lcSuppressRefresh?.(3200);
  try {
    const res = await API.duplicateLayer(projectIdSnap, node.id);
    if (!res.ok) throw new Error(res.error || '复制图层失败');
    await loadProject({ isRefresh: false });
    const afterTree = structuredClone(store.project?.tree || []);
    store.selectedId = res.new_layer_id;
    store.selectedIds = new Set([res.new_layer_id]);
    renderLayerTree($('layerTree'), treeCallbacks);
    syncInspector(true);
    syncLayerStyleControls();
    engine.requestRender();

    store.undoStack.push({
      label: `复制图层 ${res.new_name}`,
      undo: async () => {
        window.__lcSuppressRefresh?.(2600);
        await API.saveTree(projectIdSnap, beforeTree);
        store.selectedId = prevSelectedId;
        store.selectedIds = prevSelectedId ? new Set([prevSelectedId]) : new Set();
        await loadProject({ isRefresh: false });
      },
      redo: async () => {
        window.__lcSuppressRefresh?.(2600);
        await API.saveTree(projectIdSnap, afterTree);
        store.selectedId = res.new_layer_id;
        store.selectedIds = new Set([res.new_layer_id]);
        await loadProject({ isRefresh: false });
      },
    });
    syncUndoButtons();
    showToast(`已复制图层「${res.new_name}」(Ctrl+J · Ctrl+Z 可撤销)`);
  } catch (err) {
    showToast(`复制图层失败：${err.message}`);
  }
}

async function mergeSelectedOrDownLayers(targetId = null) {
  const tree = store.project?.tree || [];
  const flat = flattenTree(tree).filter((l) => !l.is_original && l.exists);
  // 优先检查多选（至少 2 个普通已出图图层）
  const multiLayerIds = [...(store.selectedIds || [])].filter((id) => {
    const n = findNode(tree, id);
    return n && n.kind !== 'folder' && !n.is_original && n.exists;
  });

  let mergeIds = [];
  if (!targetId && multiLayerIds.length >= 2) {
    mergeIds = multiLayerIds;
  } else {
    const curId = targetId || store.selectedId;
    const idx = flat.findIndex((l) => l.id === curId);
    if (idx < 0) {
      showToast('请先选中一个普通图层再向下合并 (Ctrl+E)');
      return;
    }
    if (idx >= flat.length - 1) {
      showToast('当前已是最底层，下方没有可合并的普通图层');
      return;
    }
    mergeIds = [flat[idx].id, flat[idx + 1].id];
  }

  const projectIdSnap = store.projectId;
  const beforeTree = structuredClone(tree);
  const prevSelectedId = store.selectedId;
  window.__lcSuppressRefresh?.(3200);
  try {
    const res = await API.mergeLayers(projectIdSnap, mergeIds);
    if (!res.ok) throw new Error(res.error || '合并图层失败');
    await loadProject({ isRefresh: false });
    const afterTree = structuredClone(store.project?.tree || []);
    await engine.reloadLayerBitmap(store.project, res.target_layer_id, settings.data.quality);
    store.selectedId = res.target_layer_id;
    store.selectedIds = new Set([res.target_layer_id]);
    renderLayerTree($('layerTree'), treeCallbacks);
    syncInspector(true);
    syncLayerStyleControls();
    engine.requestRender();

    store.undoStack.push({
      label: `合并 ${res.merged_count} 个图层至 ${res.target_name}`,
      undo: async () => {
        window.__lcSuppressRefresh?.(2600);
        if (res.before_version_id) {
          await API.rollbackLayer(projectIdSnap, res.target_layer_id, res.before_version_id);
        }
        await API.saveTree(projectIdSnap, beforeTree);
        store.selectedId = prevSelectedId;
        store.selectedIds = prevSelectedId ? new Set([prevSelectedId]) : new Set();
        await loadProject({ isRefresh: false });
        await engine.reloadLayerBitmap(store.project, res.target_layer_id, settings.data.quality);
        engine.requestRender();
      },
      redo: async () => {
        window.__lcSuppressRefresh?.(2600);
        if (res.after_version_id) {
          await API.rollbackLayer(projectIdSnap, res.target_layer_id, res.after_version_id);
        }
        await API.saveTree(projectIdSnap, afterTree);
        store.selectedId = res.target_layer_id;
        store.selectedIds = new Set([res.target_layer_id]);
        await loadProject({ isRefresh: false });
        await engine.reloadLayerBitmap(store.project, res.target_layer_id, settings.data.quality);
        engine.requestRender();
      },
    });
    syncUndoButtons();
    showToast(`已将 ${res.merged_count} 个图层合并至「${res.target_name}」(Ctrl+E · Ctrl+Z 可撤销)`);
  } catch (err) {
    showToast(`合并图层失败：${err.message}`);
  }
}

async function groupSelectedLayers() {
  const ids = _getEffectiveSelectedIds();
  if (!ids.length) {
    showToast('请先选中 1 个或多个普通图层后再编组 (Ctrl+G)');
    return;
  }
  const projectIdSnap = store.projectId;
  const beforeTree = structuredClone(store.project?.tree || []);
  const cloned = structuredClone(beforeTree);
  // 定位最先选中的节点作为新文件夹插入点
  const anchorLoc = _findParentListAndIdx(cloned, ids[0]);
  if (!anchorLoc) return;

  const extracted = [];
  const collectInOrder = (list) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (ids.includes(n.id)) {
        extracted.push(n);
      } else if (n.kind === 'folder' && Array.isArray(n.children)) {
        collectInOrder(n.children);
      }
    }
  };
  collectInOrder(cloned);
  if (!extracted.length) return;

  const folderId = `F_${Date.now().toString(36).slice(-6)}`;
  const folderName = extracted.length === 1 ? `${extracted[0].name} 组` : `新建分组 (${extracted.length})`;
  const newFolder = {
    kind: 'folder',
    id: folderId,
    name: folderName,
    collapsed: false,
    opacity: 100,
    blend_mode: 'normal',
    children: extracted,
  };

  // 先在锚点插入，再移除原有位置节点（通过占位索引避免偏移错位）
  anchorLoc.list.splice(anchorLoc.index, 0, newFolder);
  const removeOld = (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i];
      if (n.id === folderId) continue;
      if (ids.includes(n.id)) {
        list.splice(i, 1);
      } else if (n.kind === 'folder' && Array.isArray(n.children)) {
        removeOld(n.children);
      }
    }
  };
  removeOld(cloned);

  window.__lcSuppressRefresh?.(2600);
  store.project.tree = cloned;
  store.selectedId = folderId;
  store.selectedIds = new Set([folderId]);
  await API.saveTree(projectIdSnap, cloned);
  renderLayerTree($('layerTree'), treeCallbacks);
  syncInspector(true);
  engine.requestRender();

  const afterTree = structuredClone(cloned);
  store.undoStack.push({
    label: `编组 ${folderName}`,
    undo: async () => {
      window.__lcSuppressRefresh?.(2600);
      await API.saveTree(projectIdSnap, beforeTree);
      store.selectedId = ids[0];
      store.selectedIds = new Set(ids);
      await loadProject({ isRefresh: false });
    },
    redo: async () => {
      window.__lcSuppressRefresh?.(2600);
      await API.saveTree(projectIdSnap, afterTree);
      store.selectedId = folderId;
      store.selectedIds = new Set([folderId]);
      await loadProject({ isRefresh: false });
    },
  });
  syncUndoButtons();
  showToast(`已编组为「${folderName}」(Ctrl+G · Ctrl+Shift+G 可解散)`);
}

async function ungroupFolder(targetId = null) {
  const id = targetId || store.selectedId;
  const node = findNode(store.project?.tree || [], id);
  if (!node || node.kind !== 'folder') {
    showToast('请先选中一个文件夹分组再解散编组 (Ctrl+Shift+G)');
    return;
  }
  const projectIdSnap = store.projectId;
  const beforeTree = structuredClone(store.project?.tree || []);
  const cloned = structuredClone(beforeTree);
  const loc = _findParentListAndIdx(cloned, node.id);
  if (!loc) return;
  const children = Array.isArray(loc.node.children) ? loc.node.children : [];
  loc.list.splice(loc.index, 1, ...children);

  window.__lcSuppressRefresh?.(2600);
  store.project.tree = cloned;
  const childIds = children.map((c) => c.id);
  store.selectedId = childIds[0] || null;
  store.selectedIds = new Set(childIds);
  await API.saveTree(projectIdSnap, cloned);
  renderLayerTree($('layerTree'), treeCallbacks);
  syncInspector(true);
  engine.requestRender();

  const afterTree = structuredClone(cloned);
  store.undoStack.push({
    label: `解散分组 ${node.name}`,
    undo: async () => {
      window.__lcSuppressRefresh?.(2600);
      await API.saveTree(projectIdSnap, beforeTree);
      store.selectedId = node.id;
      store.selectedIds = new Set([node.id]);
      await loadProject({ isRefresh: false });
    },
    redo: async () => {
      window.__lcSuppressRefresh?.(2600);
      await API.saveTree(projectIdSnap, afterTree);
      store.selectedId = childIds[0] || null;
      store.selectedIds = new Set(childIds);
      await loadProject({ isRefresh: false });
    },
  });
  syncUndoButtons();
  showToast(`已解散分组「${node.name}」(Ctrl+Shift+G · Ctrl+Z 可撤销)`);
}

async function moveSelectedLayerZOrder(dir) {
  const id = store.selectedId;
  const node = findNode(store.project?.tree || [], id);
  if (!node || node.is_original) return;
  const projectIdSnap = store.projectId;
  const beforeTree = structuredClone(store.project?.tree || []);
  const cloned = structuredClone(beforeTree);
  const loc = _findParentListAndIdx(cloned, id);
  if (!loc) return;
  const targetIdx = loc.index + dir;
  if (targetIdx < 0 || targetIdx >= loc.list.length) return;
  const [item] = loc.list.splice(loc.index, 1);
  loc.list.splice(targetIdx, 0, item);

  window.__lcSuppressRefresh?.(2400);
  store.project.tree = cloned;
  await API.saveTree(projectIdSnap, cloned);
  renderLayerTree($('layerTree'), treeCallbacks);
  engine.requestRender();

  const afterTree = structuredClone(cloned);
  store.undoStack.push({
    label: `${dir < 0 ? '上移' : '下移'}图层 ${node.name}`,
    undo: async () => {
      window.__lcSuppressRefresh?.(2400);
      await API.saveTree(projectIdSnap, beforeTree);
      await loadProject({ isRefresh: false });
    },
    redo: async () => {
      window.__lcSuppressRefresh?.(2400);
      await API.saveTree(projectIdSnap, afterTree);
      await loadProject({ isRefresh: false });
    },
  });
  syncUndoButtons();
  showToast(`已${dir < 0 ? '上移' : '下移'}图层「${node.name}」(${dir < 0 ? 'Ctrl+]' : 'Ctrl+['})`);
}

function syncToolbarStates() {
  const vmSel = $('viewModeSelect');
  if (vmSel && vmSel.value !== store.viewMode) vmSel.value = store.viewMode;
  document.querySelectorAll('[data-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === store.tool);
  });
  $('btnDisplayStack')?.classList.toggle('active', store.displayMode === 'stack');
  $('btnDisplaySingle')?.classList.toggle('active', store.displayMode === 'single');
  $('btnSideCompare')?.classList.toggle('active', !!store.sideCompare);
  $('btnShowcaseCompare')?.classList.toggle('active', !!store.sideCompare);
  $('btnViewWipe')?.classList.toggle('active', !store.sideCompare && store.viewMode === 'wipe');
  $('btnLiveShake')?.classList.toggle('active', !!store.liveShake);
  $('btnOverlapHeatmap')?.classList.toggle('active', !!store.overlapHeatmap);
  $('btnView3d')?.classList.toggle('active', !!store.view3d);
  $('btnFlipX')?.classList.toggle('active', !!store.flipX);
  $('btnPixelated')?.classList.toggle('active', !!settings.data.pixelated);
  $('btnViewQcGate')?.classList.toggle('active', !!qcGate?.active);
  const qcDrawerOpen = !!($('qcIssuesDrawer') && !$('qcIssuesDrawer').hidden);
  $('btnViewAutoScan')?.classList.toggle('active', _qcAutoScanning || qcDrawerOpen || !!(store.qcIssues && store.qcIssues.length > 0));
  $('btnStartShowcase')?.classList.toggle('active', !!showcase?.active);
  $('btnAlphaLock')?.classList.toggle('active', Boolean(store.selectedId && store.alphaLock?.[store.selectedId]));
  if ($('btnDeleteLayerQuick')) {
    const selNode = findNode(store.project?.tree || [], store.selectedId);
    $('btnDeleteLayerQuick').disabled = !selNode || !!selNode.is_original;
  }

  const bgNameMap = {
    onion: '背景: 洋葱',
    wipe: '背景: 卷帘',
    checker: '背景: 浅格',
    checker_dark: '背景: 深格',
    white: '背景: 纯白',
    black: '背景: 纯黑',
    gray: '背景: 中灰',
    green: '背景: 亮绿',
    custom: '背景: 自定义',
  };
  const bgBtn = $('btnViewBgCycle');
  const bgLbl = $('viewBgLabel');
  const bgDot = $('viewBgSwatch');
  if (bgLbl) bgLbl.textContent = bgNameMap[store.viewMode] || '背景: 洋葱';
  if (bgDot) {
    bgDot.className = 'cvs-bg-dot';
    bgDot.style.background = '';
    if (store.viewMode === 'checker') bgDot.classList.add('is-checker-light');
    else if (store.viewMode === 'checker_dark') bgDot.classList.add('is-checker-dark');
    else if (store.viewMode === 'onion' || store.viewMode === 'wipe') bgDot.classList.add('is-onion');
    else if (store.viewMode === 'white') bgDot.style.background = '#ffffff';
    else if (store.viewMode === 'black') bgDot.style.background = '#000000';
    else if (store.viewMode === 'gray') bgDot.style.background = '#808080';
    else if (store.viewMode === 'green') bgDot.style.background = '#00ff00';
    else if (store.viewMode === 'custom') bgDot.style.background = store.customBgColor || '#00ff66';
  }
  if (bgBtn) {
    bgBtn.classList.toggle('active', ['black', 'white', 'gray', 'green', 'checker', 'checker_dark', 'custom'].includes(store.viewMode));
  }
  document.querySelectorAll('.cbg-mode-btn[data-cbg-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.cbgMode === store.viewMode);
  });

  window.__lcSyncActiveModeExitBar?.();
  if ($('annoToolbar')) $('annoToolbar').hidden = store.tool !== 'annotate';
  if ($('origOpacitySlider')) $('origOpacitySlider').value = String(Math.round(store.origOpacity * 100));
  if ($('origOpacityVal')) $('origOpacityVal').textContent = `${Math.round(store.origOpacity * 100)}%`;
  if ($('zoomReadout')) $('zoomReadout').textContent = `${Math.round(store.zoom * 100)}%`;
  if ($('rotReadout')) $('rotReadout').textContent = `${Math.round(store.rotation)}°`;
  syncMoveHud();
  syncBrushHud();
  syncSelectHud();
  syncColorHud();
  syncFxAnimHud();
}

function syncBrushHud() {
  const hud = $('brushToolbar');
  if (!hud) return;
  const st = engine?.getBrushState?.() || { layerId: null, strokeCount: 0 };
  const isBrushTool = ['paint', 'clone', 'eraser', 'restore', 'blur'].includes(store.tool);
  hud.hidden = !(isBrushTool || st.strokeCount > 0);
  if (hud.hidden) return;

  const lblMap = {
    paint: '画笔 (B)',
    clone: '图章 (S)',
    eraser: '橡皮 (E)',
    restore: '刷回 (R)',
    blur: '模糊 (U)',
  };
  const lbl = $('brushModeLabel');
  if (lbl) {
    lbl.textContent = lblMap[store.tool] || '画笔';
    lbl.classList.toggle('is-eraser', store.tool === 'eraser');
  }

  const colEl = $('brushColorPicker');
  if (colEl) {
    colEl.hidden = store.tool !== 'paint';
    colEl.value = store.brushColor || '#ffffff';
  }
  const dockCol = $('dockColorPicker');
  if (dockCol && dockCol.value !== (store.brushColor || '#ffffff')) {
    dockCol.value = store.brushColor || '#ffffff';
  }

  const cloneSel = $('brushCloneSrcSel');
  const cloneHint = $('brushCloneHint');
  if (cloneSel) {
    cloneSel.hidden = store.tool !== 'clone';
    cloneSel.value = store.cloneSource || 'layer';
  }
  if (cloneHint) {
    cloneHint.hidden = store.tool !== 'clone';
    cloneHint.textContent = store.cloneAnchor
      ? `采样 (${Math.round(store.cloneAnchor.x)}, ${Math.round(store.cloneAnchor.y)})`
      : 'Alt+点击设采样点';
  }

  const subSel = $('brushRestoreModeSel');
  if (subSel) {
    subSel.hidden = store.tool !== 'restore';
    subSel.value = store.restoreSubMode || 'restore_full';
  }
  $('brushSizeSlider').value = String(store.brushSize);
  $('brushSizeVal').textContent = `${store.brushSize}px`;
  $('brushHardnessSlider').value = String(Math.round(store.brushHardness * 100));
  $('brushHardnessVal').textContent = `${Math.round(store.brushHardness * 100)}%`;
  if ($('brushStrengthSlider')) {
    const spct = Math.round((store.brushStrength ?? 1.0) * 100);
    $('brushStrengthSlider').value = String(spct);
    $('brushStrengthVal').textContent = `${spct}%`;
  }
  const stabVal = Math.max(0, Math.min(7, Number(store.brushStabilizer) || 0));
  if ($('brushStabSel')) $('brushStabSel').value = String(stabVal);
  document.querySelectorAll('#brushQuickSizes .sz-pill').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.bsz) === Math.round(store.brushSize));
  });

  const badge = $('brushStrokeBadge');
  if (badge) {
    if (st.strokeCount > 0) {
      badge.textContent = `自动保存中 (${st.strokeCount}笔)...`;
      badge.classList.add('saving');
    } else {
      const locked = Boolean(store.selectedId && store.alphaLock?.[store.selectedId]);
      badge.textContent = locked ? '✓ 锁透明 · 落笔自动保存' : '✓ 落笔自动保存';
      badge.classList.remove('saving');
    }
  }
  if ($('btnBrushSave')) $('btnBrushSave').disabled = st.strokeCount === 0;
  $('btnBrushDiscard').disabled = st.strokeCount === 0;
}

function resetColorPreviewState() {
  store.colorPreview.hue = 0;
  store.colorPreview.saturation = 0;
  store.colorPreview.brightness = 0;
  store.colorPreview.contrast = 0;
  store.colorPreview.warmth = 0;
}

function syncColorHud() {
  const hud = $('colorToolbar');
  if (!hud) return;
  const isColorTool = store.tool === 'color';
  hud.hidden = !isColorTool;
  if (!isColorTool) {
    if (store.colorPreview.active) {
      store.colorPreview.active = false;
      engine?.requestRender();
    }
    return;
  }
  const node = findNode(store.project?.tree || [], store.selectedId);
  const valid = !!(node && node.kind !== 'folder' && !node.is_original && node.exists);
  store.colorPreview.active = valid;
  store.colorPreview.layerId = valid ? node.id : null;
  const cp = store.colorPreview;
  if ($('colHueSlider')) { $('colHueSlider').value = String(cp.hue); $('colHueVal').textContent = `${cp.hue}°`; }
  if ($('colSatSlider')) { $('colSatSlider').value = String(cp.saturation); $('colSatVal').textContent = String(cp.saturation); }
  if ($('colBriSlider')) { $('colBriSlider').value = String(cp.brightness); $('colBriVal').textContent = String(cp.brightness); }
  if ($('colConSlider')) { $('colConSlider').value = String(cp.contrast); $('colConVal').textContent = String(cp.contrast); }
  if ($('colWarmSlider')) { $('colWarmSlider').value = String(cp.warmth); $('colWarmVal').textContent = String(cp.warmth); }
  const hasChange = !!(cp.hue || cp.saturation || cp.brightness || cp.contrast || cp.warmth);
  if ($('btnColorApply')) $('btnColorApply').disabled = !valid || !hasChange;
}

// ============================================================================
// 阶段三：特效层一键 60fps 实时动画预览 + 透明 PNG 序列帧 ZIP / Alpha WebM 导出
// ============================================================================
function guessFxPresetForLayer(node) {
  const txt = `${node?.id || ''} ${node?.name || ''} ${node?.motion || ''} ${node?.type || ''}`.toLowerCase();
  if (/蝴蝶|蝶|butterfly|moth/.test(txt)) return 'butterfly_swarm';
  if (/羽|花瓣|落叶|雪|粒子|星尘|feather|petal|particle|snow/.test(txt)) return 'feather_fall';
  if (/光团|掌心|魔法|火|能量|电|星芒|glow|magic|flame|spark|pulse/.test(txt)) return 'magic_pulse';
  if (/圣光|光束|丁达尔|星云|薄雾|云|氛围|godray|nebula|mist|fog|ray|beam/.test(txt)) return 'godray_breathe';
  return 'float_drift';
}

function isLikelyFxLayer(node) {
  if (!node || node.kind === 'folder' || node.is_original || !node.exists || node.default_hidden) return false;
  const name = (node.name || '').toLowerCase();
  // 严格排除任何人物躯体/服装/饰品/发丝层（防止「蝴蝶结」「蓝蝶胸针」「透发眉眼」被误判成特效层！）
  if (/蝴蝶结|胸针|礼服|裙|上身|上衣|下装|衣服|发箍|刘海|前发|侧发|垂发|后发|头发|透发|眉眼|双眼|脸|光头|手掌|手臂|沙漏|丝带|腿|躯干/.test(name)) {
    return false;
  }
  const bm = (node.blend_mode || 'normal').toLowerCase();
  if (bm === 'screen' || bm === 'lighter' || bm === 'add') return true;
  const txt = `${name} ${(node.type || '').toLowerCase()}`;
  return /蝴蝶|羽毛|白羽|花瓣|粒子|光团|光效|特效|圣光|光束|星云|星光|火星|火焰|烟花|飘雪|薄雾|butterfly|feather|glow|particle|godray|fx|effect/.test(txt);
}

function getOrInitFxConfig(layerId, node = null) {
  if (!store.fxAnim.configs[layerId]) {
    const preset = guessFxPresetForLayer(node);
    store.fxAnim.configs[layerId] = {
      enabled: false,
      preset,
      duration: preset === 'godray_breathe' ? 5.0 : preset === 'feather_fall' ? 4.5 : 3.5,
      amp: 1.0,
      pulse: preset === 'magic_pulse' ? 0.7 : 0.5,
    };
  }
  return store.fxAnim.configs[layerId];
}

function toggleFxAnimHud(forceVal = null) {
  const next = forceVal === null ? !store.fxAnim.open : !!forceVal;
  store.fxAnim.open = next;
  if (next) {
    // 保持顶部停靠属性栏单行清爽：打开特效工坊时自动退出调色/选区/画笔工具栏避免叠行
    if (['color', 'pen', 'wand', 'paint', 'clone', 'eraser', 'restore', 'blur', 'annotate'].includes(store.tool)) {
      store.colorPreview.active = false;
      store.tool = 'hand';
    }
  } else if (store.fxAnim.playing) {
    store.fxAnim.playing = false;
  }
  syncToolbarStates();
  engine?.requestRender();
}

function syncFxAnimHud() {
  const btnPlay = $('btnFxPlayToggle');
  if (btnPlay) {
    const strongEl = btnPlay.querySelector('strong');
    const txt = store.fxAnim.playing ? '⏸ 暂停 60fps 特效预览' : '▶ 播放 60fps 特效预览';
    if (strongEl) strongEl.textContent = txt;
    else btnPlay.textContent = txt;
    btnPlay.classList.toggle('primary', !store.fxAnim.playing);
  }

  const node = findNode(store.project?.tree || [], store.selectedId);
  const valid = !!(node && node.kind !== 'folder' && !node.is_original && node.exists);
  const chk = $('fxLayerEnableChk');
  const sel = $('fxPresetSel');
  const durEl = $('fxDurSlider');
  const ampEl = $('fxAmpSlider');
  const pulEl = $('fxPulseSlider');

  if (!valid) {
    if (chk) { chk.checked = false; chk.disabled = true; }
    if (sel) sel.disabled = true;
    if ($('btnFxExportZip')) $('btnFxExportZip').disabled = true;
    if ($('btnFxExportWebm')) $('btnFxExportWebm').disabled = true;
    return;
  }

  const cfg = getOrInitFxConfig(node.id, node);
  if (chk) { chk.disabled = false; chk.checked = !!cfg.enabled; }
  if (sel) { sel.disabled = false; sel.value = cfg.preset || 'float_drift'; }
  if (durEl) { durEl.value = String(cfg.duration ?? 3.5); if ($('fxDurVal')) $('fxDurVal').textContent = `${Number(cfg.duration ?? 3.5).toFixed(1)}s`; }
  if (ampEl) { ampEl.value = String(cfg.amp ?? 1.0); if ($('fxAmpVal')) $('fxAmpVal').textContent = `${Number(cfg.amp ?? 1.0).toFixed(1)}×`; }
  if (pulEl) {
    const pp = Math.round((cfg.pulse ?? 0.5) * 100);
    pulEl.value = String(pp);
    if ($('fxPulseVal')) $('fxPulseVal').textContent = `${pp}%`;
  }
  if ($('btnFxExportZip')) $('btnFxExportZip').disabled = false;
  if ($('btnFxExportWebm')) $('btnFxExportWebm').disabled = false;
  syncCharAnimHud();
}

function syncCharAnimHud() {
  const ca = store.charAnim;
  const btn = $('btnCharAnimToggle');
  if (btn) {
    const strongEl = btn.querySelector('strong');
    const txt = ca.playing ? '⏸ 暂停 Live2D 实时互动' : '▶ 启动 Live2D 实时互动';
    if (strongEl) strongEl.textContent = txt;
    else btn.textContent = txt;
    btn.classList.toggle('primary', !ca.playing);
  }
  const activeTrackMode = ca.trackMode || 'cursor';
  document.querySelectorAll('.l2d-mode-btn').forEach((el) => {
    el.classList.toggle('active', el.dataset.l2dMode === activeTrackMode);
  });
  if ($('charAnimPresetSel')) $('charAnimPresetSel').value = ca.preset || 'live2d_mouse';
  if ($('l2dAngleX')) $('l2dAngleX').value = String(Math.round(Number(ca.paramAngleX || 0)));
  if ($('l2dAngleXVal')) $('l2dAngleXVal').textContent = `${Math.round(Number(ca.paramAngleX || 0))}°`;
  if ($('l2dAngleY')) $('l2dAngleY').value = String(Math.round(Number(ca.paramAngleY || 0)));
  if ($('l2dAngleYVal')) $('l2dAngleYVal').textContent = `${Math.round(Number(ca.paramAngleY || 0))}°`;
  if ($('l2dAngleZ')) $('l2dAngleZ').value = String(Math.round(Number(ca.paramAngleZ || 0)));
  if ($('l2dAngleZVal')) $('l2dAngleZVal').textContent = `${Math.round(Number(ca.paramAngleZ || 0))}°`;
  if ($('l2dEyeOpen')) $('l2dEyeOpen').value = String(Number(ca.paramEyeOpen ?? 1).toFixed(2));
  if ($('l2dEyeOpenVal')) $('l2dEyeOpenVal').textContent = `${Number(ca.paramEyeOpen ?? 1).toFixed(2)}`;

  if ($('charAnimBodyAmpSlider')) $('charAnimBodyAmpSlider').value = String(ca.bodyAmp ?? 1.0);
  if ($('charAnimBodyAmpVal')) $('charAnimBodyAmpVal').textContent = `${Number(ca.bodyAmp ?? 1.0).toFixed(1)}×`;
  if ($('charAnimSpeedSlider')) $('charAnimSpeedSlider').value = String(ca.speed ?? 1.0);
  if ($('charAnimSpeedVal')) $('charAnimSpeedVal').textContent = `${Number(ca.speed ?? 1.0).toFixed(1)}×`;
  if ($('charAnimAmpSlider')) $('charAnimAmpSlider').value = String(ca.amp ?? 1.0);
  if ($('charAnimAmpVal')) $('charAnimAmpVal').textContent = `${Number(ca.amp ?? 1.0).toFixed(1)}×`;
  if ($('charAnimHairAmpSlider')) $('charAnimHairAmpSlider').value = String(ca.hairAmp ?? 1.2);
  if ($('charAnimHairAmpVal')) $('charAnimHairAmpVal').textContent = `${Number(ca.hairAmp ?? 1.2).toFixed(1)}×`;
  if ($('charAnimStiffSlider')) $('charAnimStiffSlider').value = String(ca.stiffness ?? 26);
  if ($('charAnimStiffVal')) $('charAnimStiffVal').textContent = `${Math.round(Number(ca.stiffness ?? 26))}`;
  if ($('charAnimDampSlider')) $('charAnimDampSlider').value = String(ca.damping ?? 4.6);
  if ($('charAnimDampVal')) $('charAnimDampVal').textContent = `${Number(ca.damping ?? 4.6).toFixed(1)}`;
  if ($('charAnimParticleSel')) $('charAnimParticleSel').value = ca.particles || 'none';
  $('btnCharShowWireframe')?.classList.toggle('active', !!ca.showWireframe);
  $('btnCharShowRig')?.classList.toggle('active', !!ca.showRig);
  $('btnCharShowDepth')?.classList.toggle('active', !!ca.showDepthMap);
  $('btnCharToggleTimeline')?.classList.toggle('active', !!ca.timelineOpen);
  const tlBar = $('charTimelineBar');
  if (tlBar) {
    const showTl = store.workspaceMode === 'fx' && !!ca.timelineOpen;
    if (tlBar.hidden !== !showTl) {
      tlBar.hidden = !showTl;
      requestAnimationFrame(() => engine?.resize?.());
    }
  }
  const activePerfKey = ca.perfKey || CHAR_PRESETS[ca.preset || 'live2d_mouse']?.perfKey || 'idle';
  document.querySelectorAll('.char-tl-pill').forEach((el) => {
    el.classList.toggle('active', el.dataset.perfKey === activePerfKey);
  });
  renderCharTimelineCanvas(evaluatePerformanceFrame(ca, ca.playing ? (performance.now() - (ca.t0 || 0)) * 0.001 : (ca.pausedTimeSec || 0)));

  const node = findNode(store.project?.tree || [], store.selectedId);
  const valid = !!(node && node.kind !== 'folder' && !node.is_original && node.exists);
  const roleSel = $('charAnimRoleSel');
  const tag = $('charAnimLayerTag');
  if (!valid) {
    if (roleSel) { roleSel.value = 'auto'; roleSel.disabled = true; }
    if (tag) tag.textContent = '选中任意拆分图层可单独微调其骨骼通道';
  } else {
    const ancs = findAncestors(store.project?.tree || [], node.id) || [];
    const folderPath = ancs.map((a) => a.name || '').join(' ');
    const bmp = engine?.bitmaps?.get(node.id)?.bitmap || null;
    const bbox = bmp ? getTightBBoxNorm(bmp) : null;
    const autoRole = classifyLayerRigRole(node, folderPath, 0.5, null, bbox);
    const ov = ca.roleOverrides?.[node.id] || 'auto';
    if (roleSel) {
      roleSel.disabled = false;
      roleSel.value = ov;
    }
    if (tag) {
      tag.textContent = `当前层「${node.name}」→ ${ov === 'auto' ? `自动：${CHAR_ROLE_LABELS[autoRole] || autoRole}` : `手动：${CHAR_ROLE_LABELS[ov] || ov}`}`;
    }
  }
  window.__lcSyncActiveModeExitBar?.();
}

function setCharAnimPlaying(nextVal, { silent = false } = {}) {
  const next = !!nextVal;
  if (next && showcase.active) stopShowcase({ restore: true, silent: true });
  if (next && store.view3d) toggleView3d(false);
  if (!next && store.charAnim.playing) {
    store.charAnim.pausedTimeSec = (performance.now() - (store.charAnim.t0 || 0)) * 0.001;
  }
  store.charAnim.playing = next;
  if (next) {
    store.charAnim.t0 = performance.now() - Number(store.charAnim.pausedTimeSec || 0) * 1000;
    store.charAnim.mouseCurX = 0;
    store.charAnim.mouseCurY = 0;
    charSpringBank.reset();
  }
  syncCharAnimHud();
  engine?.requestRender();
  if (!silent) {
    const pMeta = CHAR_PRESETS[store.charAnim.preset] || CHAR_PRESETS.spine_idle;
    showToast(next ? `已启动 60fps 二阶弹簧动态：${pMeta.label}` : '已暂停人物动态测试（0% CPU 占用）');
  }
}

let _lastCharTlDrawMs = 0;
function renderCharTimelineCanvas(perfSample = null) {
  const ca = store.charAnim;
  const tel = charSpringBank.telemetry;
  if ($('physBodyVal')) $('physBodyVal').textContent = `${Number(tel.bodyPx || 0).toFixed(1)}`;
  if ($('physBackVal')) $('physBackVal').textContent = `${Number(tel.backHairPx || 0).toFixed(1)}`;
  if ($('physFrontVal')) $('physFrontVal').textContent = `${Number(tel.frontHairPx || 0).toFixed(1)}`;

  const cv = $('charTimelineCanvas');
  const tlBar = $('charTimelineBar');
  if (!cv || !tlBar || tlBar.hidden || store.workspaceMode !== 'fx') return;

  const rect = cv.getBoundingClientRect();
  const cssW = Math.max(240, Math.round(rect.width || 720));
  const cssH = Math.max(82, Math.round(rect.height || 92));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const perf = getActivePerformance(ca);
  const pf = perfSample || evaluatePerformanceFrame(ca, ca.pausedTimeSec || 0);
  const dur = pf.duration || 6.0;
  const curSec = pf.tNorm * dur;
  if ($('charTlTime')) $('charTlTime').textContent = `${curSec.toFixed(2)}s / ${dur.toFixed(2)}s`;

  const beatsEl = $('charTlBeats');
  const beats = perf.beats || [];
  if (beatsEl && beats.length) {
    const curBeatIdx = Math.min(beats.length - 1, Math.floor(pf.tNorm * beats.length));
    if (beatsEl.dataset.key !== `${beats.join('|')}:${curBeatIdx}`) {
      beatsEl.dataset.key = `${beats.join('|')}:${curBeatIdx}`;
      beatsEl.innerHTML = beats.map((b, i) => `<span class="char-tl-beat${i === curBeatIdx ? ' active' : ''}">${b}</span>`).join('');
    }
  }

  // 网格背景与节拍刻度线
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  const beatCount = Math.max(4, beats.length || 4);
  for (let i = 1; i < beatCount; i++) {
    const gx = (i / beatCount) * cssW;
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, cssH);
    ctx.stroke();
  }
  const rows = PERF_TRACK_META.length + 1;
  const rowH = cssH / rows;
  for (let r = 1; r < rows; r++) {
    const gy = r * rowH;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(cssW, gy);
    ctx.stroke();
  }

  // 1..5 绘制 5 条可编辑表演关键帧曲线与关键帧圆点
  PERF_TRACK_META.forEach((trMeta, idx) => {
    const pts = perf.tracks?.[trMeta.key] || [];
    const yTop = idx * rowH + 2;
    const yMid = yTop + (rowH - 4) * 0.5;
    const ySpan = (rowH - 6) * 0.45;
    ctx.save();
    ctx.strokeStyle = trMeta.color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const samples = 72;
    for (let s = 0; s <= samples; s++) {
      const tn = s / samples;
      const val = sampleKeyframeTrack(pts, tn);
      const x = tn * cssW;
      const y = trMeta.key === 'blink'
        ? (yTop + rowH - 5 - Math.max(0, val) * (rowH - 8))
        : (yMid - val * ySpan);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = trMeta.color;
    for (const [tn, val] of pts) {
      if (tn <= 0.001 || tn >= 0.999) continue;
      const x = tn * cssW;
      const y = trMeta.key === 'blink'
        ? (yTop + rowH - 5 - Math.max(0, val) * (rowH - 8))
        : (yMid - val * ySpan);
      ctx.beginPath();
      ctx.arc(x, y, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  });

  // 第 6 轨：实时二阶弹簧-阻尼物理响应蓝线波形（实测后发弹簧惯性甩动与过冲回弹！）
  const sRowY = PERF_TRACK_META.length * rowH;
  const sMid = sRowY + rowH * 0.5;
  const hist = tel.history || [];
  ctx.save();
  ctx.strokeStyle = '#60a5fa';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  if (hist.length > 1) {
    for (let i = 0; i < hist.length; i++) {
      const x = (i / Math.max(1, hist.length - 1)) * cssW;
      const norm = Math.max(-1, Math.min(1, hist[i] / 28));
      const y = sMid - norm * (rowH * 0.44);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
  } else {
    ctx.moveTo(0, sMid);
    ctx.lineTo(cssW, sMid);
  }
  ctx.stroke();
  ctx.restore();

  // 当前时间播放头红线
  const px = pf.tNorm * cssW;
  ctx.save();
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, cssH);
  ctx.stroke();
  ctx.fillStyle = '#34d399';
  ctx.beginPath();
  ctx.arc(px, 4, 3.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function autoEnableAllFxLayers() {
  const flat = flattenTree(store.project?.tree || []);
  let count = 0;
  const names = [];
  for (const l of flat) {
    if (!isLikelyFxLayer(l)) continue;
    const cfg = getOrInitFxConfig(l.id, l);
    cfg.enabled = true;
    store.hiddenNodes.delete(l.id);
    count += 1;
    names.push(l.id);
  }
  if (count === 0) {
    const cur = findNode(store.project?.tree || [], store.selectedId);
    if (cur && cur.kind !== 'folder' && !cur.is_original && cur.exists) {
      const cfg = getOrInitFxConfig(cur.id, cur);
      cfg.enabled = true;
      count = 1;
      names.push(cur.id);
    }
  }
  if (!count) {
    showToast('未找到可动效化的透明图层，请先选中任意透明层勾选「当前层启用」');
    return;
  }
  // 关闭 L00 原画叠底以免盖住动效，切到纯黑或洋葱皮全显合成
  const orig = flat.find((l) => l.is_original);
  if (orig) store.hiddenNodes.add(orig.id);
  store.fxAnim.open = true;
  store.fxAnim.playing = true;
  store.fxAnim.t0 = performance.now();
  renderLayerTree($('layerTree'), treeCallbacks);
  syncToolbarStates();
  engine?.requestRender();
  showToast(`✨ 已一键激活 ${count} 个特效层 60fps 实时循环预览（${names.join(' / ')}）！人物纹理 100% 锁定零损`);
}

async function exportCurrentFxLayer(format) {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node || node.kind === 'folder' || node.is_original || !node.exists) {
    showToast('请先在左侧选中一个特效图层（如 L02 蝴蝶 / L03 羽毛 / L01 光团）再导出');
    return;
  }
  const cfg = getOrInitFxConfig(node.id, node);
  const maxSide = Number($('fxExportResSel')?.value || 1920);
  const fps = Number($('fxExportFpsSel')?.value || 24);
  const btn = format === 'webm' ? $('btnFxExportWebm') : $('btnFxExportZip');
  const origText = btn?.textContent || '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = format === 'webm' ? '渲染透明 WebM 中...' : '渲染序列帧 ZIP 中...';
  }
  try {
    const res = await API.exportFxSequence(store.projectId, node.id, {
      preset: cfg.preset || 'float_drift',
      duration_sec: Number(cfg.duration || 3.5),
      fps,
      max_side: maxSide,
      amp: Number(cfg.amp || 1.0),
      pulse: Number(cfg.pulse ?? 0.5),
      format,
    });
    if (!res.ok) throw new Error(res.error || '渲染导出失败');
    const url = format === 'webm'
      ? (res.webm?.download_url || res.webm_url)
      : (res.zip?.download_url || res.zip_url);
    if (url) {
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    const frameCnt = res.frames ?? res.frame_count ?? 0;
    const sizeMb = format === 'webm' ? res.webm?.size_mb : res.zip?.size_mb;
    showToast(`✅ 导出完成！「${node.name}」${frameCnt} 帧透明序列 (${res.size[0]}×${res.size[1]} @ ${res.fps}fps · ${sizeMb ?? '--'} MB) 已开始下载`);
  } catch (err) {
    showToast(`特效导出失败：${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function refreshLayerTreeFast() {
  if (!patchLayerTreeStates($('layerTree'))) {
    renderLayerTree($('layerTree'), treeCallbacks);
  }
}

const treeCallbacks = {
  showToast,
  syncUndoButtons,
  onManualEyeAction() {
    // 展示只是展示：用户手动操作图层眼睛时，立刻无损退出展示并恢复原本工作显隐，绝不污染工作区！
    if (showcase.active) {
      stopShowcase({ silent: true });
    }
  },
  onEyeContextMenu(ev, node, opts = {}) {
    openEyeContextMenu(ev, node, opts);
  },
  onLoadLayerSelection(node, ev) {
    if (!node || node.kind === 'folder' || !node.exists) return;
    const opMode = ev?.altKey ? 'sub' : (ev?.shiftKey ? 'add' : 'replace');
    if (engine?.loadSelectionFromLayerAlpha?.(node.id, opMode)) {
      syncSelectHud();
      const opTxt = opMode === 'add' ? '添加到选区' : opMode === 'sub' ? '从选区减去' : '载入不透明像素选区';
      showToast(`已${opTxt}：「${node.name}」（Del 可在其他层挖空 · Ctrl+D 取消）`);
    } else {
      showToast(`无法载入「${node.name}」选区（图层可能全透明或尚未加载完毕）`);
    }
  },
  onRetryLayer(node) {
    if (!node || !store.projectId) return;
    store.selectedId = node.id;
    window.__lcRetrySingleLayer?.(node.id, node.name);
  },
  onCanvasOnlyRefresh() {
    if (store.view3d) syncView3dCards();
    engine?.requestRender();
  },
  onTreeVisualChange() {
    refreshLayerTreeFast();
    syncLayerStyleControls();
    syncToolbarStates();
    if (store.overlapHeatmap) scheduleOverlapRecompute();
    if (store.view3d) syncView3dCards(false);
    else engine?.requestRender();
  },
  onSelectChange() {
    refreshLayerTreeFast();
    syncLayerStyleControls();
    syncInspector(true);
    syncToolbarStates();
    if (store.overlapHeatmap) scheduleOverlapRecompute();
    if (store.view3d) syncView3dCards(false);
    else engine?.requestRender();
  },
};

// ============================================================================
// 功能一：小眼睛右键快捷菜单（显示所有图层 / 隐藏所有 / 独显 / 分组显隐 / 逐层展示）
// ============================================================================
function closeEyeContextMenu() {
  const menu = $('eyeContextMenu');
  if (menu) menu.hidden = true;
}

function openEyeContextMenu(ev, node, opts = {}) {
  const menu = $('eyeContextMenu');
  if (!menu || !store.project) return;
  menu.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'ctx-head';
  head.textContent = opts?.fromThumb ? `缩览图与图层 · ${node.name}` : `图层操作 · ${node.name}`;
  menu.appendChild(head);

  const addItem = (label, onClick, { kbd = '', primary = false } = {}) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ctx-item ${primary ? 'primary-item' : ''}`;
    btn.setAttribute('role', 'menuitem');
    const left = document.createElement('span');
    left.className = 'ctx-item-left';
    left.textContent = label;
    btn.appendChild(left);
    if (kbd) {
      const k = document.createElement('span');
      k.className = 'ctx-kbd';
      k.textContent = kbd;
      btn.appendChild(k);
    }
    btn.onclick = (e) => {
      e.stopPropagation();
      closeEyeContextMenu();
      onClick();
    };
    menu.appendChild(btn);
  };

  const addSep = () => {
    const s = document.createElement('div');
    s.className = 'ctx-sep';
    menu.appendChild(s);
  };

  // PS 高频图层编辑操作置顶
  if (node.kind !== 'folder' && node.exists) {
    addItem('复制图层', () => {
      duplicateCurrentLayer(node.id);
    }, { kbd: 'Ctrl+J', primary: true });
    addItem('载入图层透明选区', () => {
      treeCallbacks.onLoadLayerSelection(node, {});
    }, { kbd: 'Ctrl+点缩略图' });
  }
  if (!node.is_original) {
    const multiCount = [...(store.selectedIds || [])].filter((id) => {
      const n = findNode(store.project?.tree || [], id);
      return n && n.kind !== 'folder' && !n.is_original && n.exists;
    }).length;
    if (node.kind !== 'folder' && node.exists) {
      addItem(multiCount >= 2 ? `合并选中的 ${multiCount} 个图层` : '向下合并图层', () => {
        mergeSelectedOrDownLayers(multiCount >= 2 ? null : node.id);
      }, { kbd: 'Ctrl+E' });
    }
    if (node.kind === 'folder') {
      addItem('解散分组', () => {
        ungroupFolder(node.id);
      }, { kbd: 'Ctrl+⇧+G' });
    } else {
      addItem('编组为文件夹', () => {
        if (!store.selectedIds?.has(node.id)) {
          store.selectedId = node.id;
          store.selectedIds = new Set([node.id]);
        }
        groupSelectedLayers();
      }, { kbd: 'Ctrl+G' });
    }
    addItem('重命名', () => {
      startInlineRename($('layerTree'), node.id, treeCallbacks);
    }, { kbd: 'F2' });
    addSep();
  }

  addItem('显示所有图层', () => {
    if (showcase.active) stopShowcase({ restore: false, silent: true });
    showAllLayers(treeCallbacks);
  });

  addItem('隐藏所有图层', () => {
    if (showcase.active) stopShowcase({ restore: false, silent: true });
    hideAllLayers(treeCallbacks);
  });

  const isSolo = store.soloTargetId === node.id;
  addItem(
    isSolo ? '退出独显并恢复' : `仅独显「${node.name.length > 12 ? `${node.name.slice(0, 12)}…` : node.name}」`,
    () => {
      if (showcase.active) stopShowcase({ restore: false, silent: true });
      toggleSoloNode(node.id, treeCallbacks);
    },
    { kbd: 'Alt+左键' }
  );

  if (node.kind === 'folder') {
    addSep();
    addItem('显示此组内全部图层', () => {
      if (showcase.active) stopShowcase({ restore: false, silent: true });
      setBranchVisibility(node, true, treeCallbacks);
    });
    addItem('隐藏此组内全部图层', () => {
      if (showcase.active) stopShowcase({ restore: false, silent: true });
      setBranchVisibility(node, false, treeCallbacks);
    });
  }

  addSep();
  addItem('正向逐层打开展示 ▶', () => {
    startShowcase({ mode: 'stack' });
  }, { kbd: 'Shift+Space' });
  addItem('反向剥洋葱（逐层关闭）', () => {
    startShowcase({ mode: 'peel' });
  });
  addItem('「独显→关眼」双拍巡检', () => {
    startShowcase({ mode: 'patrol' });
  });

  if (node.kind !== 'folder' && !node.is_original && !node.default_hidden && node.exists) {
    addItem('从此层开始向上逐层展示 ▶', () => {
      startShowcase({ mode: 'stack', startFromLayerId: node.id });
    });
  }

  if (!node.is_original) {
    addSep();
    addItem(node.kind === 'folder' ? '删除此分组（Ctrl+Z 可恢复）' : '删除此图层（Ctrl+Z 可恢复）', () => {
      window.__lcDeleteLayerNode?.(node.id);
    }, { kbd: 'Del' });
  }

  // PS 同款缩览图大小与裁切边界（右键缩览图或图层行均可秒切，全局记忆！）
  addSep();
  const curSize = settings.data?.thumbSize || 'md';
  const curClip = settings.data?.thumbClip || 'layer';
  const applyThumbPref = async (patch, tip) => {
    await settings.update(patch);
    document.body.dataset.thumbSize = settings.data.thumbSize || 'md';
    document.body.dataset.thumbClip = settings.data.thumbClip || 'layer';
    renderLayerTree($('layerTree'), treeCallbacks);
    showToast(tip);
  };
  const sizeDefs = [
    ['none', '无缩览图'],
    ['sm', '小缩览图'],
    ['md', '中缩览图'],
    ['lg', '大缩览图'],
  ];
  for (const [k, lbl] of sizeDefs) {
    addItem(`${curSize === k ? '✓ ' : '　 '}${lbl}`, () => applyThumbPref({ thumbSize: k }, `图层面板已切换为：${lbl}`));
  }
  addSep();
  addItem(`${curClip === 'layer' ? '✓ ' : '　 '}将缩览图剪切到图层边界`, () => applyThumbPref({ thumbClip: 'layer' }, '缩览图已设为：剪切到图层非透明边界（小零件放大清晰）'));
  addItem(`${curClip === 'document' ? '✓ ' : '　 '}将缩览图剪切到文档边界`, () => applyThumbPref({ thumbClip: 'document' }, '缩览图已设为：文档全幅边界（直观观察部件位置）'));

  // PS 同款 8 色图层颜色标注（直接写入工程 tree 并随工程保存！）
  addSep();
  const colorBar = document.createElement('div');
  colorBar.className = 'ctx-color-bar';
  const colors = [
    ['', '无颜色', ''],
    ['red', '红色（高危/重点返工）', '#ef4444'],
    ['orange', '橙色（发丝/飘带动态）', '#f97316'],
    ['yellow', '黄色（五官/表情部件）', '#eab308'],
    ['green', '绿色（已验收/定稿）', '#22c55e'],
    ['blue', '蓝色（躯干/服装主体）', '#3b82f6'],
    ['purple', '紫色（特效/粒子/发光）', '#a855f7'],
    ['gray', '灰色（参考/背景底层）', '#94a3b8'],
  ];
  const curColor = node.color_tag || '';
  for (const [cid, title, hex] of colors) {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = `ctx-color-dot ${cid === '' ? 'none' : ''} ${curColor === cid ? 'active' : ''}`;
    dot.title = `标记颜色：${title}`;
    if (hex) dot.style.background = hex;
    else dot.textContent = '×';
    dot.onclick = async (e) => {
      e.stopPropagation();
      closeEyeContextMenu();
      const targetIds = store.selectedIds?.has(node.id) && store.selectedIds.size > 1
        ? [...store.selectedIds]
        : [node.id];
      const before = structuredClone(store.project.tree);
      for (const tid of targetIds) {
        const tn = findNode(store.project.tree, tid);
        if (tn) {
          if (cid) tn.color_tag = cid;
          else delete tn.color_tag;
        }
      }
      const after = structuredClone(store.project.tree);
      window.__lcSuppressRefresh?.(2400);
      await API.saveTree(store.projectId, after);
      renderLayerTree($('layerTree'), treeCallbacks);
      store.undoStack.push({
        label: `标注图层颜色 (${title.split('（')[0]})`,
        undo: async () => { await API.saveTree(store.projectId, before); await loadProject({ isRefresh: false }); },
        redo: async () => { await API.saveTree(store.projectId, after); await loadProject({ isRefresh: false }); },
      });
      syncUndoButtons();
      showToast(cid ? `已将 ${targetIds.length} 个图层标注为：${title}` : `已清除图层颜色标注`);
    };
    colorBar.appendChild(dot);
  }
  menu.appendChild(colorBar);

  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(ev.clientX + 4, window.innerWidth - rect.width - 10));
  const top = Math.max(8, Math.min(ev.clientY + 4, window.innerHeight - rect.height - 10));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

// ============================================================================
// 功能二：增强版分层展示 & 双拍自动巡检播放器 + 三底快闪 + 一键录屏导出 (WebM)
// 支持 4 大模式：
//   1) stack  = 正向逐层打开（自底向上逐层叠加）
//   2) peel   = 反向剥洋葱（从全显开始，自顶向下逐层关闭查底）
//   3) patrol = 「独显 → 关眼验底」双拍自动巡检（每层 2 拍，空格暂停直接标返工）
//   4) solo   = 单层依次独显
// ============================================================================
const TEST_BG_MODES = ['checker', 'black', 'white', 'green'];
const TEST_BG_LABELS = { checker: '棋盘格', black: '纯黑底', white: '纯白底', green: '亮绿底' };

const showcase = {
  active: false,
  playing: false,
  mode: 'stack', // stack | peel | patrol | solo
  queue: [],
  step: 0,
  timer: null,
  bgFlash: false,
  bgFlashTimer: null,
  bgIdx: 1, // 默认从纯黑底起闪
  lastTickAt: 0,
  backup: null,
  // WebM 录屏导出状态
  recording: false,
  recorder: null,
  recChunks: [],
  recAutoStop: false,
};

function cycleTestBackdrop({ toast = true } = {}) {
  const curIdx = TEST_BG_MODES.indexOf(store.viewMode);
  const nextIdx = (curIdx + 1) % TEST_BG_MODES.length;
  const nextMode = TEST_BG_MODES[nextIdx];
  showcase.bgIdx = nextIdx;
  setViewMode(nextMode);
  if (toast) showToast(`测试底色：${TEST_BG_LABELS[nextMode] || nextMode}（按 G 循环快闪）`);
}

function stopBgFlashLoop() {
  if (showcase.bgFlashTimer) {
    clearInterval(showcase.bgFlashTimer);
    showcase.bgFlashTimer = null;
  }
}

function syncBgFlashLoop() {
  stopBgFlashLoop();
  if (!showcase.active || !showcase.bgFlash) return;
  const isSoloBeat = (showcase.mode === 'solo' && showcase.step > 0)
    || (showcase.mode === 'patrol' && showcase.step > 0 && showcase.step % 2 === 1);
  if (!isSoloBeat) return;
  const subMs = Math.max(220, Math.min(750, Math.round((Number(settings.data.showcaseIntervalMs) || 700) * 0.42)));
  showcase.bgFlashTimer = setInterval(() => {
    if (!showcase.active || !showcase.bgFlash) {
      stopBgFlashLoop();
      return;
    }
    showcase.bgIdx = (showcase.bgIdx + 1) % TEST_BG_MODES.length;
    setViewMode(TEST_BG_MODES[showcase.bgIdx]);
  }, subMs);
}

function getShowcaseQueue(mode = showcase.mode) {
  const flat = flattenTree(store.project?.tree || []).filter((l) => l.exists && !l.is_original && !l.default_hidden);
  // stack 自底向上（背景 -> 前景）；peel / patrol / solo 自顶向下（前景 -> 背景，符合真剥洋葱顺序！）
  if (mode === 'stack') return [...flat].reverse();
  return flat;
}

function getShowcaseTotalSteps() {
  const n = showcase.queue.length;
  return showcase.mode === 'patrol' ? n * 2 : n;
}

function getShowcaseCurrentLayer(step = showcase.step) {
  if (step <= 0 || !showcase.queue.length) return null;
  if (showcase.mode === 'patrol') {
    return showcase.queue[Math.floor((step - 1) / 2)] || null;
  }
  return showcase.queue[step - 1] || null;
}

function formatShowcaseSpeed(ms) {
  return `${(ms / 1000).toFixed(2)}s/${showcase.mode === 'patrol' ? '拍' : '层'}`;
}

function syncShowcaseSpeedControls() {
  const ms = Math.max(150, Math.min(3000, Number(settings.data.showcaseIntervalMs) || 700));
  const slider = $('showcaseSpeedSlider');
  const valEl = $('showcaseSpeedVal');
  const preset = $('showcaseSpeedPreset');
  if (slider) slider.value = String(ms);
  if (valEl) valEl.textContent = formatShowcaseSpeed(ms);
  if (preset) {
    const match = ['250', '450', '700', '1200', '2000'].includes(String(ms)) ? String(ms) : 'custom';
    preset.value = match;
  }
}

function syncShowcaseHud() {
  const hud = $('showcaseHud');
  const startBtn = $('btnStartShowcase');
  if (startBtn) startBtn.classList.toggle('active', showcase.active);
  window.__lcSyncActiveModeExitBar?.();
  if (!hud) return;

  hud.hidden = !showcase.active;
  if (!showcase.active) return;

  const total = getShowcaseTotalSteps();
  const playBtn = $('btnShowcasePlayPause');
  if (playBtn) {
    playBtn.textContent = showcase.playing ? '⏸ 暂停' : (showcase.step >= total && total > 0 ? '▶ 重播' : '▶ 继续');
  }

  const modeSel = $('showcaseModeSel');
  if (modeSel && modeSel.value !== showcase.mode) {
    modeSel.value = showcase.mode;
  }
  $('btnShowcaseBgFlash')?.classList.toggle('active', !!showcase.bgFlash);
  $('btnShowcaseCompare')?.classList.toggle('active', !!store.sideCompare);
  const recBtn = $('btnShowcaseRecord');
  if (recBtn) {
    recBtn.classList.toggle('is-recording', !!showcase.recording);
    recBtn.textContent = showcase.recording ? '⏹ 停止并保存' : '⏺ 录屏导出';
  }

  const stepSlider = $('showcaseStepSlider');
  if (stepSlider) {
    stepSlider.max = String(total);
    stepSlider.value = String(showcase.step);
  }

  const progTxt = $('showcaseProgressText');
  if (progTxt) {
    if (showcase.step === 0) {
      if (showcase.mode === 'peel') progTxt.textContent = `0 / ${total} · 全层完整起点（准备逐层剥离）`;
      else if (showcase.mode === 'patrol') progTxt.textContent = `0 / ${total} · 双拍巡检就绪`;
      else progTxt.textContent = `0 / ${total} · 空白画布起点`;
    } else {
      const cur = getShowcaseCurrentLayer(showcase.step);
      const doneTag = showcase.step >= total && !showcase.playing ? ' (已完成)' : '';
      if (showcase.mode === 'peel') {
        progTxt.textContent = `剥第 ${showcase.step}/${total} 层 · 已关「${cur?.name || ''}」查底${doneTag}`;
      } else if (showcase.mode === 'patrol') {
        const layerIdx = Math.floor((showcase.step - 1) / 2) + 1;
        const beatTag = showcase.step % 2 === 1 ? '拍1/2 独显' : '拍2/2 关眼验底';
        progTxt.textContent = `${layerIdx}/${showcase.queue.length} [${beatTag}] · ${cur?.name || ''}${doneTag}`;
      } else {
        progTxt.textContent = `${showcase.step} / ${total} · ${cur?.name || ''}${doneTag}`;
      }
    }
    progTxt.title = progTxt.textContent;
  }

  $('btnShowcasePrev').disabled = showcase.step <= 0;
  $('btnShowcaseNext').disabled = showcase.step >= total;
  syncShowcaseSpeedControls();
}

function revealLayerIdsWithAncestors(tree, layerList, nextHidden, expandTargetId = null) {
  for (const layer of layerList) {
    if (!layer) continue;
    nextHidden.delete(layer.id);
    const ancestors = findAncestors(tree, layer.id) || [];
    for (const anc of ancestors) {
      nextHidden.delete(anc.id);
      if (expandTargetId && layer.id === expandTargetId && anc.collapsed) {
        anc.collapsed = false;
      }
    }
  }
}

function applyShowcaseStep(targetStep, { scrollTree = true } = {}) {
  if (!store.project) return;
  const tree = store.project.tree || [];
  const total = getShowcaseTotalSteps();
  const step = Math.max(0, Math.min(total, targetStep));
  showcase.step = step;

  const nextHidden = new Set(getAllNodeIds(tree));
  const curLayer = getShowcaseCurrentLayer(step);
  let layersToShow = [];

  const setPreviewBg = (mode) => {
    if (store.viewMode !== mode) {
      store.viewMode = mode;
    }
  };

  if (showcase.mode === 'stack') {
    if (step > 0) layersToShow = showcase.queue.slice(0, step);
    if (store.viewMode !== 'onion' && !showcase.bgFlash) setPreviewBg('onion');
  } else if (showcase.mode === 'peel') {
    // 反向剥洋葱：step=0 显示全部拆分层；step=k 隐藏最顶前 k 层，只留剩下的底层！
    layersToShow = showcase.queue.slice(step);
    if (store.viewMode !== 'onion' && !showcase.bgFlash) setPreviewBg('onion');
  } else if (showcase.mode === 'solo') {
    if (curLayer) layersToShow = [curLayer];
    if (curLayer && store.viewMode === 'onion') {
      setPreviewBg(TEST_BG_MODES[showcase.bgIdx % TEST_BG_MODES.length]);
    }
  } else if (showcase.mode === 'patrol') {
    if (step === 0) {
      layersToShow = [...showcase.queue];
      setPreviewBg('onion');
    } else if (step % 2 === 1) {
      // 拍 1/2：独显当前层（纯黑/白/绿/棋盘格查边缘脏边）
      if (curLayer) layersToShow = [curLayer];
      const bgMode = TEST_BG_MODES[showcase.bgIdx % TEST_BG_MODES.length];
      setPreviewBg(bgMode);
    } else {
      // 拍 2/2：关掉当前层、其余全开（查底层补全与描边残影！）
      layersToShow = showcase.queue.filter((l) => !curLayer || l.id !== curLayer.id);
      setPreviewBg('onion');
    }
  }

  revealLayerIdsWithAncestors(tree, layersToShow, nextHidden, curLayer?.id || null);

  // 核心铁律：「展示只是展示，不影响工作」——绝不改动真实工作区 store.hiddenNodes，仅写非破坏性展示叠加层！
  store.showcaseHiddenNodes = nextHidden;
  store.soloTargetId = (showcase.mode === 'solo' || (showcase.mode === 'patrol' && step % 2 === 1)) && curLayer ? curLayer.id : null;
  store.displayMode = 'stack';
  store.showcaseCurrentId = curLayer ? curLayer.id : null;
  if (curLayer) {
    store.selectedId = curLayer.id;
  }

  // 零重建原位刷新图层树（彻底消除 50+ 层剥洋葱右侧闪白卡顿！）
  refreshLayerTreeFast();
  syncShowcaseHud();
  syncBgFlashLoop();
  if (store.view3d) {
    syncView3dCards(false);
  } else {
    syncLayerStyleControls();
    syncInspector(false);
    syncToolbarStates();
    if (store.overlapHeatmap) scheduleOverlapRecompute();
    engine?.requestRender();
  }

  if (scrollTree && curLayer) {
    const row = $('layerTree')?.querySelector(`[data-node-id="${CSS.escape(curLayer.id)}"]`);
    row?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  }
}

function scheduleNextShowcaseTick(isInitialBlank = false) {
  clearTimeout(showcase.timer);
  if (!showcase.active || !showcase.playing) return;

  const baseMs = Math.max(150, Math.min(3000, Number(settings.data.showcaseIntervalMs) || 700));
  const total = getShowcaseTotalSteps();
  let waitMs = isInitialBlank ? Math.min(baseMs, 550) : baseMs;
  if (!isInitialBlank && showcase.lastTickAt > 0) {
    const elapsed = performance.now() - showcase.lastTickAt;
    waitMs = Math.max(40, baseMs - elapsed);
  }

  showcase.timer = setTimeout(() => {
    if (!showcase.active || !showcase.playing) return;
    showcase.lastTickAt = performance.now();
    if (showcase.step < total) {
      applyShowcaseStep(showcase.step + 1);
      if (showcase.step >= total) {
        showcase.playing = false;
        stopBgFlashLoop();
        syncShowcaseHud();
        const modeTitle = { stack: '正向分层展示', peel: '反向剥洋葱展示', patrol: '双拍自动巡检', solo: '单层独显巡检' }[showcase.mode] || '分层展示';
        showToast(`${modeTitle}完成（共 ${showcase.queue.length} 层）`);
        if (showcase.recording && showcase.recAutoStop) {
          setTimeout(() => stopShowcaseRecording(), 650);
        }
      } else {
        scheduleNextShowcaseTick(false);
      }
    } else {
      showcase.playing = false;
      stopBgFlashLoop();
      syncShowcaseHud();
    }
  }, waitMs);
}

function startShowcaseRecording() {
  if (showcase.recording) {
    stopShowcaseRecording();
    return;
  }
  if (!engine?.canvas || typeof engine.canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
    showToast('当前浏览器不支持原生 Canvas 录屏（MediaRecorder）');
    return;
  }
  try {
    const stream = engine.canvas.captureStream(30);
    const mimeCandidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
    const rec = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 8_000_000 } : { videoBitsPerSecond: 8_000_000 });
    showcase.recChunks = [];
    showcase.recorder = rec;
    showcase.recording = true;
    showcase.recAutoStop = true;

    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) showcase.recChunks.push(ev.data);
    };
    rec.onstop = () => {
      const chunks = showcase.recChunks;
      showcase.recording = false;
      showcase.recorder = null;
      showcase.recChunks = [];
      showcase.recAutoStop = false;
      syncShowcaseHud();
      if (!chunks.length) return;
      const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      a.download = `${store.projectId || 'layercraft'}_${showcase.mode}_${stamp}.webm`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 6000);
      showToast(`已导出高清分层展示视频：${a.download}`);
    };

    // 录屏前自动复位到起点并开始播放
    applyShowcaseStep(0);
    rec.start(250);
    showcase.playing = true;
    showcase.lastTickAt = performance.now();
    syncShowcaseHud();
    scheduleNextShowcaseTick(true);
    showToast('⏺ 开始录制高清 WebM 分层展示视频（播完自动保存，也可随时手动停止）');
  } catch (err) {
    showcase.recording = false;
    showcase.recorder = null;
    syncShowcaseHud();
    showToast(`启动录屏失败：${err.message}`);
  }
}

function stopShowcaseRecording() {
  if (!showcase.recording || !showcase.recorder) return;
  try {
    if (showcase.recorder.state !== 'inactive') {
      showcase.recorder.stop();
    }
  } catch (e) {
    showcase.recording = false;
    showcase.recorder = null;
    syncShowcaseHud();
  }
}

function collectCollapsedIds(nodes = [], out = new Set()) {
  for (const n of nodes) {
    if (n.kind === 'folder') {
      if (n.collapsed) out.add(n.id);
      collectCollapsedIds(n.children || [], out);
    }
  }
  return out;
}

function restoreCollapsedIds(nodes = [], collapsedSet = new Set()) {
  for (const n of nodes) {
    if (n.kind === 'folder') {
      n.collapsed = collapsedSet.has(n.id);
      restoreCollapsedIds(n.children || [], collapsedSet);
    }
  }
}

function startShowcase({ startFromLayerId = null, mode = null } = {}) {
  if (!store.project) return;
  if (mode) showcase.mode = mode;
  const queue = getShowcaseQueue(showcase.mode);
  if (!queue.length) {
    showToast('当前工程暂无已出图的拆分图层可供展示');
    return;
  }

  if (!showcase.active) {
    showcase.backup = {
      hiddenNodes: new Set(store.hiddenNodes),
      soloTargetId: store.soloTargetId,
      soloBackup: store.soloBackup ? new Set(store.soloBackup) : null,
      displayMode: store.displayMode,
      viewMode: store.viewMode,
      sideCompare: store.sideCompare,
      selectedId: store.selectedId,
      collapsedIds: collectCollapsedIds(store.project.tree || []),
    };
    if (!store.sideCompare && !store.view3d) {
      store.sideCompare = true;
      engine?.fitToViewport(40);
    }
  }

  clearTimeout(showcase.timer);
  stopBgFlashLoop();
  showcase.queue = queue;
  showcase.active = true;
  showcase.playing = true;
  showcase.lastTickAt = performance.now();

  let initStep = 0;
  if (startFromLayerId) {
    const idx = queue.findIndex((l) => l.id === startFromLayerId);
    if (idx !== -1) initStep = showcase.mode === 'patrol' ? idx * 2 + 1 : idx + 1;
  }

  applyShowcaseStep(initStep);
  const total = getShowcaseTotalSteps();
  if (initStep >= total) {
    showcase.playing = false;
    syncShowcaseHud();
  } else {
    scheduleNextShowcaseTick(initStep === 0);
  }
}

function pauseShowcase() {
  clearTimeout(showcase.timer);
  stopBgFlashLoop();
  showcase.playing = false;
  syncShowcaseHud();
}

function toggleShowcasePlayPause() {
  if (!showcase.active) {
    startShowcase();
    return;
  }
  if (showcase.playing) {
    pauseShowcase();
  } else {
    showcase.queue = getShowcaseQueue(showcase.mode);
    const total = getShowcaseTotalSteps();
    if (showcase.step >= total) {
      applyShowcaseStep(0);
    }
    showcase.playing = true;
    showcase.lastTickAt = performance.now();
    syncShowcaseHud();
    syncBgFlashLoop();
    scheduleNextShowcaseTick(showcase.step === 0);
  }
}

function stopShowcase({ restore = true, silent = false } = {}) {
  clearTimeout(showcase.timer);
  stopBgFlashLoop();
  if (showcase.recording) stopShowcaseRecording();
  const bk = showcase.backup;
  showcase.active = false;
  showcase.playing = false;
  showcase.step = 0;
  showcase.backup = null;
  store.showcaseCurrentId = null;
  // 清空非破坏性展示叠加层：用户原本的 store.hiddenNodes 从始至终一字未改！
  store.showcaseHiddenNodes = null;

  if (restore && bk && store.project) {
    store.soloTargetId = bk.soloTargetId;
    store.soloBackup = bk.soloBackup ? new Set(bk.soloBackup) : null;
    store.displayMode = bk.displayMode || 'stack';
    if (bk.viewMode) store.viewMode = bk.viewMode;
    const prevCompare = !!bk.sideCompare;
    if (store.sideCompare !== prevCompare) {
      store.sideCompare = prevCompare;
      engine?.fitToViewport(48);
    }
    if (bk.selectedId && findNode(store.project.tree, bk.selectedId)) {
      store.selectedId = bk.selectedId;
    }
    restoreCollapsedIds(store.project.tree || [], bk.collapsedIds);
    if (!silent) showToast('已退出分层展示，工作区图层状态保持原样');
  } else {
    store.soloTargetId = null;
    if (bk?.viewMode) store.viewMode = bk.viewMode;
    const prevCompare = !!bk?.sideCompare;
    if (bk && store.sideCompare !== prevCompare) {
      store.sideCompare = prevCompare;
      engine?.fitToViewport(48);
    }
  }

  syncShowcaseHud();
  if (store.project) {
    refreshLayerTreeFast();
    syncLayerStyleControls();
    syncInspector(true);
    syncToolbarStates();
    if (store.view3d) syncView3dCards();
    engine?.requestRender();
  }
}

// ============================================================================
// 功能三：微动穿帮巡检（Live Shake Test · 全员 Z 序错相呼吸 / 单层拉扯）
// ============================================================================
const liveShakeCtrl = {
  raf: null,
  t0: 0,
  touchedIds: new Set(),
};

function syncShakeHud() {
  const hud = $('shakeHud');
  if (!hud) return;
  hud.hidden = !store.liveShake;
  $('btnLiveShake')?.classList.toggle('active', !!store.liveShake);
  $('btnShakeModeAll')?.classList.toggle('active', store.liveShakeMode === 'all');
  $('btnShakeModeSel')?.classList.toggle('active', store.liveShakeMode === 'selected');
  if ($('shakeAmpSlider')) $('shakeAmpSlider').value = String(store.liveShakeAmp);
  if ($('shakeAmpVal')) $('shakeAmpVal').textContent = `±${store.liveShakeAmp}px`;
}

function stopLiveShake({ silent = false } = {}) {
  if (liveShakeCtrl.raf) {
    cancelAnimationFrame(liveShakeCtrl.raf);
    liveShakeCtrl.raf = null;
  }
  for (const id of liveShakeCtrl.touchedIds) {
    store.offsets[id] = { dx: 0, dy: 0 };
  }
  liveShakeCtrl.touchedIds.clear();
  store.liveShake = false;
  syncShakeHud();
  syncToolbarStates();
  engine?.requestRender();
  if (!silent) showToast('已停止微动穿帮巡检并复位全部图层坐标');
}

function startLiveShake() {
  if (!store.project) return;
  stopQcWiggle();
  store.liveShake = true;
  liveShakeCtrl.t0 = performance.now();
  syncShakeHud();
  syncToolbarStates();

  const tick = (now) => {
    if (!store.liveShake || !store.project) return;
    const elapsed = (now - liveShakeCtrl.t0) * 0.001;
    const amp = Number(store.liveShakeAmp) || 18;
    const flat = flattenTree(store.project.tree || []).filter((l) => l.exists && !l.is_original && !l.default_hidden);
    // 清理上一帧未参与层的偏移
    const activeIds = new Set();
    if (store.liveShakeMode === 'selected') {
      const sel = findNode(store.project.tree || [], store.selectedId);
      const ids = getDescendantLayerIds(sel).filter((id) => {
        const l = findNode(store.project.tree || [], id);
        return l && !l.is_original && l.exists;
      });
      for (const id of ids) {
        activeIds.add(id);
        store.offsets[id] = {
          dx: Math.round(Math.sin(elapsed * 4.2) * amp),
          dy: Math.round(Math.cos(elapsed * 2.9) * (amp * 0.45)),
        };
      }
    } else {
      // 全员按 Z 序错相呼吸：最底静态背景不动，越靠前景摆幅越大、相位错开
      const total = Math.max(1, flat.length - 1);
      flat.forEach((l, idx) => {
        if (idx === flat.length - 1) return; // 锁定最底天幕背景
        const st = computeEffectiveLayerStyle(l.id);
        if (st.hidden) return;
        const depthWeight = 0.35 + 0.65 * (1 - idx / total);
        const phase = idx * 1.15;
        activeIds.add(l.id);
        store.offsets[l.id] = {
          dx: Math.round(Math.sin(elapsed * 3.1 + phase) * amp * depthWeight),
          dy: Math.round(Math.cos(elapsed * 2.2 + phase * 0.7) * amp * 0.42 * depthWeight),
        };
      });
    }
    for (const prevId of liveShakeCtrl.touchedIds) {
      if (!activeIds.has(prevId)) store.offsets[prevId] = { dx: 0, dy: 0 };
    }
    liveShakeCtrl.touchedIds = activeIds;
    engine?.requestRender();
    liveShakeCtrl.raf = requestAnimationFrame(tick);
  };
  liveShakeCtrl.raf = requestAnimationFrame(tick);
  showToast('已启动微动穿帮巡检：观察图层边缘是否露黑缝、发根是否断头');
}

function toggleLiveShake() {
  if (store.liveShake) {
    stopLiveShake();
  } else {
    if (store.view3d) toggleView3d(false);
    if (store.overlapHeatmap) toggleOverlapHeatmap(false);
    startLiveShake();
  }
}

// ============================================================================
// 功能四：相邻层重复纹理透视镜（Overlap Heatmap）
// ============================================================================
let _overlapTimer = null;

function syncOverlapHud() {
  const hud = $('overlapHud');
  if (!hud) return;
  hud.hidden = !store.overlapHeatmap;
  $('btnOverlapHeatmap')?.classList.toggle('active', !!store.overlapHeatmap);
  $('btnOverlapModeSel')?.classList.toggle('active', store.overlapMode === 'selected_vs_below');
  $('btnOverlapModeAll')?.classList.toggle('active', store.overlapMode === 'all_adjacent');
  const txt = $('overlapStatsText');
  const st = store.overlapStats;
  if (txt) {
    if (!st) {
      txt.textContent = '计算中...';
    } else {
      const warn = st.dupPct >= 2.5 ? ' ⚠️' : ' ✅';
      const topHint = st.topPairs?.length ? ` · 最高 ${st.topPairs[0].topName.slice(0, 6)}↔${st.topPairs[0].botName.slice(0, 6)}(${st.topPairs[0].dupPct}%)` : '';
      txt.textContent = `相似重复 ${st.dupPct}%${warn} · ${st.label}${topHint}`;
      txt.title = txt.textContent;
    }
  }
}

function scheduleOverlapRecompute() {
  clearTimeout(_overlapTimer);
  if (!store.overlapHeatmap || !engine) return;
  _overlapTimer = setTimeout(() => {
    if (!store.overlapHeatmap) return;
    engine.recomputeOverlapHeatmap();
    syncOverlapHud();
  }, 50);
}

function toggleOverlapHeatmap(forceVal = null) {
  const next = forceVal === null ? !store.overlapHeatmap : !!forceVal;
  store.overlapHeatmap = next;
  if (!next) {
    engine?.clearOverlapHeatmap();
    syncOverlapHud();
    syncToolbarStates();
    return;
  }
  if (store.view3d) toggleView3d(false);
  if (store.sideCompare) store.sideCompare = false;
  if (store.viewMode === 'wipe') store.viewMode = 'onion';
  if (store.liveShake) stopLiveShake();
  syncOverlapHud();
  syncToolbarStates();
  engine?.recomputeOverlapHeatmap();
  syncOverlapHud();
  showToast('已开启重复纹理透视镜：品红=双层重复纹理（假剥洋葱），青色=正常底层补全');
}

// ============================================================================
// 功能五：真 3D 景深爆炸展开视图（CSS preserve-3d 真透视自由旋转 + 单一写入源防闪架构）
// ============================================================================
const view3dCtrl = {
  dragging: false,
  lastX: 0,
  lastY: 0,
  builtKey: '',
  rafId: 0,
  dirty: false,
  needCardsZ: true,
  parallaxTarget: { rx: 0, ry: 0 },
  parallaxCur: { rx: 0, ry: 0 },
  lastBreathTs: 0,
};

function collectVisible3dExportLayers() {
  const flatBottomUp = flattenTree(store.project?.tree || [])
    .filter((l) => l.exists && !l.is_original && !l.default_hidden)
    .reverse();
  const out = [];
  for (const l of flatBottomUp) {
    const st = computeEffectiveLayerStyle(l.id);
    if (st.hidden) continue;
    const bmp = engine?.bitmaps?.get(l.id)?.bitmap || null;
    if (!bmp) continue;
    out.push({
      id: l.id,
      name: l.name || l.id,
      bitmap: bmp,
      opacity: st.opacity,
      blendMode: st.blendMode || 'normal',
      colorTag: l.color_tag || '',
    });
  }
  return out;
}

function syncView3dHud() {
  const hud = $('view3dHud');
  const overlay = $('stage3dOverlay');
  if (hud) hud.hidden = !store.view3d;
  if (overlay) overlay.hidden = !store.view3d;
  $('btnView3d')?.classList.toggle('active', !!store.view3d);
  window.__lcSyncActiveModeExitBar?.();

  if ($('view3dGapSlider')) $('view3dGapSlider').value = String(store.view3dGap);
  if ($('view3dGapVal')) $('view3dGapVal').textContent = `${store.view3dGap}px`;

  const plateOp = Math.max(0, Math.min(30, Number(store.view3dPlateOpacity ?? 0)));
  if ($('view3dOpacitySlider')) $('view3dOpacitySlider').value = String(plateOp);
  if ($('view3dOpacityVal')) $('view3dOpacityVal').textContent = `${plateOp}%`;
  if ($('stage3dScene')) {
    $('stage3dScene').style.setProperty('--card3d-plate-alpha', String((plateOp / 100).toFixed(3)));
  }

  const sliceIdx = Number(store.view3dSlice ?? 0);
  if ($('view3dSliceSlider')) $('view3dSliceSlider').value = String(sliceIdx);
  if ($('view3dSliceVal')) $('view3dSliceVal').textContent = sliceIdx > 0 ? `第${sliceIdx}层` : '全部';

  $('btnView3dParallax')?.classList.toggle('active', !!store.view3dParallax);
  $('btnView3dDof')?.classList.toggle('active', !!store.view3dDof);
  $('btnView3dMotion')?.classList.toggle('active', !!store.view3dMotion);
}

/**
 * 唯一真源 3D 变换写入器（彻底根治闪烁）：
 *  1. 唯一 rAF 循环写入 scene.style.transform（旋转 + 2.5D 视差偏移 + 呼吸缩放一次合成，绝不两套循环抢写）；
 *  2. 严格约束总 Z 轴深度跨度 <= 960px（远小于 perspective: 2400px），无论 6 层还是 150 层永不触发近平面爆炸！
 */
function scheduleView3dFrame(updateCardsZ = false) {
  if (!store.view3d) return;
  view3dCtrl.dirty = true;
  if (updateCardsZ) view3dCtrl.needCardsZ = true;
  if (view3dCtrl.rafId) return;

  const tick = (now) => {
    view3dCtrl.rafId = 0;
    if (!store.view3d) return;
    const scene = $('stage3dScene');
    const continuous = !!(store.view3dParallax || store.view3dMotion);

    if (scene && (view3dCtrl.dirty || continuous)) {
      view3dCtrl.dirty = false;
      if (store.view3dParallax && !view3dCtrl.dragging) {
        view3dCtrl.parallaxCur.rx += (view3dCtrl.parallaxTarget.rx - view3dCtrl.parallaxCur.rx) * 0.1;
        view3dCtrl.parallaxCur.ry += (view3dCtrl.parallaxTarget.ry - view3dCtrl.parallaxCur.ry) * 0.1;
      } else if (!store.view3dParallax) {
        view3dCtrl.parallaxCur.rx = 0;
        view3dCtrl.parallaxCur.ry = 0;
      }

      const breathZoom = store.view3dParallax && !view3dCtrl.dragging ? Math.sin(now * 0.0014) * 0.014 : 0;
      const effRotX = Math.max(-75, Math.min(75, Number(store.view3dRotX || 0) + view3dCtrl.parallaxCur.rx));
      const effRotY = Math.max(-88, Math.min(88, Number(store.view3dRotY || 0) + view3dCtrl.parallaxCur.ry));
      const effScale = Math.max(0.32, Math.min(2.4, Number(store.view3dScale || 0.78) + breathZoom));
      scene.style.transform = `scale(${effScale.toFixed(4)}) rotateX(${effRotX.toFixed(2)}deg) rotateY(${effRotY.toFixed(2)}deg)`;

      const shouldUpdateBreath = !!store.view3dMotion && (now - view3dCtrl.lastBreathTs >= 34);
      if (view3dCtrl.needCardsZ || shouldUpdateBreath) {
        view3dCtrl.needCardsZ = false;
        if (shouldUpdateBreath) view3dCtrl.lastBreathTs = now;
        const cards = scene.querySelectorAll('.card-3d-layer');
        const total = cards.length;
        const rawGap = Math.max(0, Number(store.view3dGap) || 0);
        // 关键防爆约束：总 Z 跨度严格 <= 960px（perspective = 2400px），绝不跨越近平面翻转闪现！
        const effGap = total > 1 ? Math.min(rawGap, 960 / (total - 1)) : 0;
        const t = now * 0.0022;

        for (let idx = 0; idx < total; idx++) {
          const card = cards[idx];
          const isSel = card.dataset.layerId === store.selectedId;
          card.classList.toggle('is-selected', isSel);
          const z = (idx - (total - 1) / 2) * effGap;
          const selOff = isSel ? -6 : 0;
          if (store.view3dMotion && !card.classList.contains('is-hidden')) {
            const depthRatio = total > 1 ? idx / (total - 1) : 1;
            const dy = Math.sin(t + idx * 0.45) * (2.5 + depthRatio * 6.5);
            const dx = Math.cos(t * 0.7 + idx * 0.38) * (1.2 + depthRatio * 3.5);
            card.style.transform = `translate3d(${dx.toFixed(1)}px, ${(dy + selOff).toFixed(1)}px, ${z.toFixed(1)}px)`;
          } else {
            card.style.transform = `translate3d(0px, ${selOff}px, ${z.toFixed(1)}px)`;
          }
        }
      }
    }

    if (store.view3d && (continuous || view3dCtrl.dirty)) {
      view3dCtrl.rafId = requestAnimationFrame(tick);
    }
  };
  view3dCtrl.rafId = requestAnimationFrame(tick);
}

function stopView3dLoop() {
  if (view3dCtrl.rafId) {
    cancelAnimationFrame(view3dCtrl.rafId);
    view3dCtrl.rafId = 0;
  }
  view3dCtrl.parallaxTarget = { rx: 0, ry: 0 };
  view3dCtrl.parallaxCur = { rx: 0, ry: 0 };
}

function syncView3dCards(forceRebuild = false) {
  if (!store.view3d || !store.project) return;
  const scene = $('stage3dScene');
  const overlay = $('stage3dOverlay');
  if (!scene || !overlay) return;

  const cw = store.project.canvas_width || 1920;
  const ch = store.project.canvas_height || 1080;
  const rect = overlay.getBoundingClientRect();
  const maxW = Math.max(260, rect.width * 0.62);
  const maxH = Math.max(200, rect.height * 0.66);
  const sc = Math.min(maxW / cw, maxH / ch);
  scene.style.width = `${Math.round(cw * sc)}px`;
  scene.style.height = `${Math.round(ch * sc)}px`;

  const flatBottomUp = flattenTree(store.project.tree || [])
    .filter((l) => l.exists && !l.is_original && !l.default_hidden)
    .reverse();

  const buildKey = `${store.projectId}|${flatBottomUp.map((l) => `${l.id}:${l.mtime || 0}`).join(',')}`;
  if (forceRebuild || view3dCtrl.builtKey !== buildKey) {
    view3dCtrl.builtKey = buildKey;
    scene.innerHTML = '';
    const hoverTag = $('stage3dHoverTag');
    const cardQuality = flatBottomUp.length > 32 ? '768' : (flatBottomUp.length > 16 ? '960' : '1200');
    const frag = document.createDocumentFragment();
    flatBottomUp.forEach((l, idx) => {
      const card = document.createElement('div');
      card.className = 'card-3d-layer';
      card.dataset.layerId = l.id;
      card.style.zIndex = String(idx + 1);
      const img = document.createElement('img');
      img.src = API.layerImageUrl(store.projectId, l, cardQuality);
      img.alt = l.name;
      img.decoding = 'async';
      img.loading = 'eager';
      if (l.blend_mode && l.blend_mode !== 'normal') {
        img.style.mixBlendMode = l.blend_mode === 'lighter' ? 'screen' : l.blend_mode;
      }
      const badge = document.createElement('span');
      badge.className = 'card-3d-badge';
      badge.textContent = `${flatBottomUp.length - idx}. ${l.name}`;
      card.appendChild(img);
      card.appendChild(badge);

      card.addEventListener('pointerenter', () => {
        if (hoverTag) {
          hoverTag.textContent = `Z=${flatBottomUp.length - idx} · ${l.name} (${l.blend_mode || 'normal'})`;
          hoverTag.hidden = false;
        }
      });
      card.addEventListener('pointerleave', () => {
        if (hoverTag) hoverTag.hidden = true;
      });
      card.addEventListener('click', (ev) => {
        ev.stopPropagation();
        store.selectedId = l.id;
        treeCallbacks.onSelectChange();
      });
      card.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        store.selectedId = l.id;
        toggleView3d(false);
        treeCallbacks.onSelectChange();
        showToast(`已退出 3D 并定位到「${l.name}」`);
      });
      frag.appendChild(card);
    });
    scene.appendChild(frag);
  }

  const cards = scene.querySelectorAll('.card-3d-layer');
  const totalCards = cards.length;
  if ($('view3dSliceSlider')) {
    $('view3dSliceSlider').max = String(Math.max(1, totalCards));
    if (Number(store.view3dSlice || 0) > totalCards) {
      store.view3dSlice = 0;
      if ($('view3dSliceVal')) $('view3dSliceVal').textContent = '全部';
    }
  }
  const sliceVal = Number(store.view3dSlice || 0);
  let focusIdx = totalCards - 1;
  if (sliceVal > 0) {
    focusIdx = Math.max(0, Math.min(totalCards - 1, totalCards - sliceVal));
  } else {
    cards.forEach((c, i) => { if (c.dataset.layerId === store.selectedId) focusIdx = i; });
  }
  const useDof = !!store.view3dDof;

  cards.forEach((card, idx) => {
    const lid = card.dataset.layerId;
    const node = findNode(store.project.tree || [], lid);
    if (node?.color_tag) card.dataset.colorTag = node.color_tag;
    else delete card.dataset.colorTag;
    const st = computeEffectiveLayerStyle(lid);
    card.classList.toggle('is-hidden', st.hidden);
    const dist = Math.abs(idx - focusIdx);
    const isSliceDim = sliceVal > 0 && dist > 2;
    card.classList.toggle('is-slice-dim', isSliceDim);
    card.classList.toggle('is-dof-far', useDof && !st.hidden && !isSliceDim && dist >= 5);
    card.classList.toggle('is-dof-mid', useDof && !st.hidden && !isSliceDim && dist >= 2 && dist < 5);
    if (!st.hidden) {
      card.style.opacity = String(Math.max(0.12, st.opacity));
    }
  });
  scheduleView3dFrame(true);
}

function toggleView3d(forceVal = null) {
  const next = forceVal === null ? !store.view3d : !!forceVal;
  store.view3d = next;
  if (next) {
    if (store.overlapHeatmap) toggleOverlapHeatmap(false);
    if (store.liveShake) stopLiveShake();
    if (store.sideCompare) store.sideCompare = false;
    if (store.viewMode === 'wipe') store.viewMode = 'onion';
  }
  if (!next) {
    if (showcase.active) stopShowcase({ silent: true });
    stopView3dLoop();
    store.view3dParallax = false;
    store.view3dMotion = false;
  }
  syncView3dHud();
  syncToolbarStates();
  if (next) {
    syncView3dCards(true);
    showToast('已进入 3D 景深展开（拖拽自由 3D 旋转 · 滚轮缩放 · 双击定位图层）');
  } else {
    syncLayerStyleControls();
    syncInspector(true);
    engine?.requestRender();
  }
}

async function loadProjectsList(selectId = null) {
  const res = await API.getProjects();
  store.projects = res.projects || [];
  const sel = $('projectSelect');
  sel.innerHTML = '';
  for (const p of store.projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.title || p.id;
    sel.appendChild(opt);
  }
  const savedPid = localStorage.getItem('lc_last_project_id');
  const chosen = selectId || (store.projects.some((p) => p.id === savedPid) ? savedPid : store.projects[0]?.id);
  if (chosen) {
    store.projectId = chosen;
    sel.value = chosen;
  }
}

let suppressRefreshUntil = 0;
let brushSavingActive = false;
window.__lcSuppressRefresh = (ms = 2500) => {
  suppressRefreshUntil = Math.max(suppressRefreshUntil, Date.now() + ms);
};

async function loadProject({ isRefresh = false, fit = false, silentBanner = false } = {}) {
  if (!store.projectId) return;
  // 本地画笔未落盘、正在自动保存、刚做完本地操作或正在拖拽时，绝不用后台轮询覆盖画面导致回退！
  if (isRefresh && (store.isInteracting || brushSavingActive || (engine?.brushStrokes?.length > 0) || Date.now() < suppressRefreshUntil)) {
    return;
  }

  let proj;
  try {
    proj = await API.getProject(store.projectId);
  } catch (e) {
    const errMsg = String(e?.message || e || '');
    if (errMsg.includes('404') || errMsg.includes('Not Found')) {
      // 工程已在其他标签页或主页被删除：立刻停止轮询死 ID，刷新工程列表并干净切回主页！
      store.projectId = null;
      store.project = null;
      store.versionToken = null;
      localStorage.removeItem('lc_last_project_id');
      await loadProjectsList();
      if (store.projectId) {
        return loadProject({ isRefresh: false, fit: true });
      }
      await openHomeScreen();
      return;
    }
    if (!isRefresh) showToast(`加载工程失败：${errMsg}`);
    return;
  }

  const changed = store.versionToken !== proj.version_token;
  const firstLoad = !store.project || store.project.project_id !== proj.project_id;
  store.project = proj;
  store.versionToken = proj.version_token;

  if (firstLoad) {
    if (showcase.active) stopShowcase({ restore: false, silent: true });
    if (store.liveShake) stopLiveShake({ silent: true });
    if (store.overlapHeatmap) toggleOverlapHeatmap(false);
    if (store.view3d) toggleView3d(false);
    if (store.charAnim?.playing) setCharAnimPlaying(false, { silent: true });
    if (qcGate.active) stopQcGate();
    store.sideCompare = false;
    view3dCtrl.builtKey = '';
    stopView3dLoop();
    if ($('stage3dScene')) $('stage3dScene').innerHTML = '';
    if ($('stage3dHoverTag')) $('stage3dHoverTag').hidden = true;
    store.undoStack.clear();
    restoreProjectMemory(proj);
    loadPenPathHistory(proj.project_id || store.projectId);
    loadUserRigMemory(proj.project_id || store.projectId);
    loadSpineRigMemory(proj.project_id || store.projectId);
    store.fxAlphaClips = {};
    window.__lcSyncOnionRigSavedTag?.();
    syncPenHistoryBadge();
    if (!$('penHistoryPopover')?.hidden) renderPenPathHistoryPopover();
    // 若为刚导入的新原图（尚无任何已出图的拆分图层），强制 100% 原亮度显示 L00 原画，绝不发灰变暗！
    const splitExistCount = flattenTree(proj.tree).filter((l) => !l.is_original && l.exists).length;
    if (splitExistCount === 0) {
      store.viewMode = 'onion';
      store.origOpacity = 1.0;
      const origNode = flattenTree(proj.tree).find((l) => l.is_original);
      if (origNode) store.hiddenNodes.delete(origNode.id);
    }
    if (!store.selectedId || !findNode(proj.tree, store.selectedId)) {
      const flat = flattenTree(proj.tree);
      const first = flat.find((l) => !l.is_original && !l.default_hidden && l.exists && l.status === 'pending_review')
        || flat.find((l) => !l.is_original && !l.default_hidden && l.exists)
        || flat[0];
      store.selectedId = first?.id || null;
    }
    engine.clearProjectBitmaps();
    engine.syncBitmaps(proj, resolvePreviewQuality(settings.data));
    engine.fitToViewport(48);
  } else if (changed) {
    const updatedNames = [];
    for (const l of flattenTree(proj.tree)) {
      if (l.is_original) continue;
      const prev = store.prevSnap[l.id];
      const mChg = !prev ? l.exists : (l.exists && Math.abs((l.mtime || 0) - (prev.mtime || 0)) > 0.01);
      const sChg = prev && prev.status !== l.status;
      if (mChg || sChg) updatedNames.push(l.name);
    }
    if (isRefresh && !silentBanner && updatedNames.length > 0) showUpdateBanner(updatedNames);
    engine.syncBitmaps(proj, resolvePreviewQuality(settings.data));
  }

  if (fit) engine.fitToViewport(48);

  const snap = {};
  for (const l of flattenTree(proj.tree)) {
    snap[l.id] = { mtime: l.mtime || 0, status: l.status, exists: !!l.exists };
  }
  store.prevSnap = snap;

  updateHeaderStats();
  syncEmptyProjectGuide();
  renderLayerTree($('layerTree'), treeCallbacks);
  syncLayerStyleControls();
  syncInspector(!isRefresh);
  syncToolbarStates();
  syncUndoButtons();
  if (store.overlapHeatmap) scheduleOverlapRecompute();
  if (store.view3d) syncView3dCards(true);
  if (store.workspaceMode === 'prep' && firstLoad) window.__lcPrepBoard?.load(store.projectId);
  engine.requestRender();
}

function setTool(toolName) {
  if (store.tool === 'pen' && toolName !== 'pen') {
    // 切换离开钢笔工具时，若画布上有未闭合的新路径（≥2 锚点），自动存为未闭合草稿
    engine?.recordOpenDraftIfAny?.('未闭合路径');
  }
  if (store.tool === 'color' && toolName !== 'color') {
    store.colorPreview.active = false;
  }
  store.tool = toolName;
  if (toolName === 'color') {
    resetColorPreviewState();
    store.colorPreview.active = true;
    store.colorPreview.layerId = store.selectedId;
  }
  syncToolbarStates();
  engine?.requestRender();
}

function setViewMode(mode) {
  store.viewMode = mode;
  saveProjectMemory();
  syncToolbarStates();
  engine?.requestRender();
}

function resetOffsetsForSelected() {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node) return;
  const ids = getDescendantLayerIds(node);
  const before = {};
  const after = {};
  let changed = false;
  for (const id of ids) {
    const cur = store.offsets[id] || { dx: 0, dy: 0 };
    if (cur.dx || cur.dy) changed = true;
    before[id] = { ...cur };
    after[id] = { dx: 0, dy: 0 };
    store.offsets[id] = { dx: 0, dy: 0 };
  }
  if (changed) {
    store.undoStack.push({
      label: `复位 ${node.name} 位移`,
      undo: () => { Object.assign(store.offsets, structuredClone(before)); syncMoveHud(); renderLayerTree($('layerTree'), treeCallbacks); engine.requestRender(); },
      redo: () => { Object.assign(store.offsets, structuredClone(after)); syncMoveHud(); renderLayerTree($('layerTree'), treeCallbacks); engine.requestRender(); },
    });
    syncUndoButtons();
    syncMoveHud();
    renderLayerTree($('layerTree'), treeCallbacks);
    engine.requestRender();
    showToast('已复位临时位移');
  }
}

async function submitReview(status) {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node || node.kind === 'folder' || node.is_original) return;
  const note = $('reviewNoteInput').value.trim();
  const prevStatus = node.status;
  const prevNote = node.review?.note || '';

  await API.saveReview(store.projectId, node.id, { status, note });
  node.status = status;
  node.review = { ...(node.review || {}), note };
  if (status === 'rework') {
    node.progress = { state: 'queued', percent: 10, stage: '已自动通知助手 · 正在自动接单返工...' };
  }
  updateHeaderStats();
  syncEmptyProjectGuide();
  renderLayerTree($('layerTree'), treeCallbacks);
  syncInspector(false);
  showToast(status === 'approved' ? `已通过：${node.name}` : status === 'rework' ? `已打回返工：${node.name}` : '已保存备注');

  store.undoStack.push({
    label: `验收状态变更 ${node.name}`,
    undo: async () => {
      await API.saveReview(store.projectId, node.id, { status: prevStatus, note: prevNote });
      await loadProject({ isRefresh: true });
    },
    redo: async () => {
      await API.saveReview(store.projectId, node.id, { status, note });
      await loadProject({ isRefresh: true });
    },
  });
  syncUndoButtons();
}

// ============================================================================
// 设置弹窗与快捷键自定义录制器
// ============================================================================
function renderSettingsModal() {
  const cfg = settings.data;
  $('setThemeSelect').value = cfg.theme || 'dark';
  if ($('setLayoutSelect')) $('setLayoutSelect').value = cfg.uiLayout || store.uiLayout || 'ps';
  if ($('setFontScaleSelect')) $('setFontScaleSelect').value = cfg.uiFontScale || 'md';
  const qVal = cfg.quality || '2k';
  const knownQ = ['1440', '2k', '3072', '3840', 'full', 'custom'];
  $('setQualitySelect').value = knownQ.includes(qVal) ? qVal : 'custom';
  if ($('setQualityCustomPx')) {
    $('setQualityCustomPx').value = String(Number(cfg.customPreviewPx) || (knownQ.includes(qVal) ? 2200 : Number(qVal) || 2200));
  }
  if ($('setQualityCustomWrap')) {
    $('setQualityCustomWrap').hidden = $('setQualitySelect').value !== 'custom';
  }
  if ($('setMaxImportSelect')) {
    const mp = Number(cfg.maxImportPixels ?? 3840);
    const knownMp = [2560, 3840, 5440, 0];
    $('setMaxImportSelect').value = knownMp.includes(mp) ? String(mp) : 'custom';
    if ($('setMaxImportCustomPx')) $('setMaxImportCustomPx').value = String(mp > 0 ? mp : 3840);
    if ($('setMaxImportCustomWrap')) $('setMaxImportCustomWrap').hidden = $('setMaxImportSelect').value !== 'custom';
  }
  $('setCheckerSelect').value = String(cfg.checkerSize);
  $('setPixelated').checked = !!cfg.pixelated;
  $('setReducedMotion').checked = !!cfg.reducedMotion;
  $('setWheelCursor').checked = !!cfg.wheelZoomToCursor;
  $('setInvertWheel').checked = !!cfg.invertWheelZoom;
  $('setSpaceAction').value = cfg.spaceAction;
  $('setNudgeStep').value = String(cfg.nudgeStep);
  $('setNudgeFast').value = String(cfg.nudgeFastStep);
  $('setTransformHud').checked = !!cfg.showTransformHud;
  $('setShowcaseSpeed').value = String(cfg.showcaseIntervalMs || 700);
  if ($('setPreDeliveryGate')) $('setPreDeliveryGate').checked = cfg.preDeliveryGate !== false;
  if ($('setAutoCheckUpdate')) $('setAutoCheckUpdate').checked = cfg.autoCheckUpdate !== false;
  if ($('setAutoSaveInterval')) $('setAutoSaveInterval').value = String(Number(cfg.autoSaveIntervalMin ?? 5));
  if ($('setMaxCheckpoints')) $('setMaxCheckpoints').value = String(Number(cfg.maxCheckpoints ?? 40));
  if ($('setUndoLimit')) $('setUndoLimit').value = String(Number(cfg.undoHistoryLimit ?? 50));
  window.__lcSyncAutoSaveStatusText?.();
  if ($('setUpdateMirrorSelect')) {
    const mm = cfg.updateMirror || 'auto';
    $('setUpdateMirrorSelect').value = mm;
    if ($('setUpdateMirrorCustom')) {
      $('setUpdateMirrorCustom').value = cfg.updateMirrorCustom || '';
      $('setUpdateMirrorCustom').hidden = mm !== 'custom';
    }
  }
  $('setKeymapPreset').value = cfg.keymapPreset;

  // 渲染多套 API 预设方案下拉框
  if ($('setApiProfileSelect')) {
    const sel = $('setApiProfileSelect');
    const profs = Array.isArray(cfg.apiProfiles) ? cfg.apiProfiles : [];
    sel.innerHTML = '<option value="">当前配置（未保存为预设）</option>';
    for (const p of profs) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.provider || 'api'} · ${p.model || '-'})`;
      sel.appendChild(opt);
    }
    sel.value = profs.some((p) => p.id === cfg.activeApiProfileId) ? cfg.activeApiProfileId : '';
  }

  $('setApiProvider').value = cfg.api?.provider || 'custom_agent';
  $('setApiModel').value = cfg.api?.model || 'gemini-2.5-flash-image-preview';
  if ($('setApiPlanModel')) $('setApiPlanModel').value = cfg.api?.planModel || '';
  if ($('setApiKey')) $('setApiKey').value = cfg.api?.apiKey || '';
  $('setApiEndpoint').value = cfg.api?.endpoint || '';
  $('setApiWebhook').value = cfg.api?.webhookUrl || '';

  const tbody = $('keymapList');
  tbody.innerHTML = '';
  for (const act of ACTION_META) {
    const tr = document.createElement('div');
    tr.className = 'km-row';
    const isRec = recordingActionId === act.id;
    const combo = cfg.keybindings?.[act.id] || '';
    tr.innerHTML = `
      <div class="km-info"><span class="km-group">${act.group}</span><span class="km-label">${act.label}</span></div>
      <button class="km-btn ${isRec ? 'recording' : ''}" data-act="${act.id}">${isRec ? '请按下新快捷键...' : formatCombo(combo)}</button>
    `;
    tbody.appendChild(tr);
  }
}

function openSettingsModal(tab = 'appearance') {
  recordingActionId = null;
  renderSettingsModal();
  switchSettingsTab(tab);
  $('settingsModal').hidden = false;
  window.__lcRefreshStorageAndAbout?.();
}

function closeSettingsModal() {
  recordingActionId = null;
  $('settingsModal').hidden = true;
}

function switchSettingsTab(tabId) {
  document.querySelectorAll('.stab-btn').forEach((b) => b.classList.toggle('active', b.dataset.stab === tabId));
  document.querySelectorAll('.stab-pane').forEach((p) => { p.hidden = p.dataset.spane !== tabId; });
}

// ============================================================================
// 全局快捷键绑定
// ============================================================================
function bindKeyboard() {
  window.addEventListener('keydown', async (ev) => {
    // 快捷键录制模式优先截获
    if (recordingActionId) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.code === 'Escape') {
        recordingActionId = null;
        renderSettingsModal();
        return;
      }
      const combo = eventToCombo(ev);
      if (!combo) return;
      const next = { ...(settings.data.keybindings || {}), [recordingActionId]: combo };
      recordingActionId = null;
      await settings.update({ keymapPreset: 'custom', keybindings: next });
      renderSettingsModal();
      showToast(`已绑定快捷键：${formatCombo(combo)}`);
      return;
    }

    const tag = (ev.target?.tagName || '').toLowerCase();
    const inInput = tag === 'input' || tag === 'textarea' || tag === 'select';

    // 分层展示 / 双拍巡检期间：Space 直接暂停/继续，← / → 单拍步进！
    if (showcase.active && !inInput && $('settingsModal').hidden && $('newProjModal').hidden) {
      if (ev.code === 'Space' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault();
        toggleShowcasePlayPause();
        return;
      }
      if (store.tool !== 'move' && (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight')) {
        ev.preventDefault();
        pauseShowcase();
        applyShowcaseStep(showcase.step + (ev.code === 'ArrowRight' ? 1 : -1));
        return;
      }
    }

    // 快捷键 G：随时循环切换三底盲审测试背景（棋盘格 / 纯黑 / 纯白 / 亮绿）
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === 'KeyG' && $('settingsModal').hidden && $('newProjModal').hidden) {
      ev.preventDefault();
      cycleTestBackdrop({ toast: true });
      return;
    }

    // 空格键速览原画或临时抓手
    if (ev.code === 'Space' && !inInput && $('settingsModal').hidden && $('newProjModal').hidden) {
      ev.preventDefault();
      if (settings.data.spaceAction === 'pan') {
        if (!store.spacePanning) {
          store.spacePanning = true;
          engine.canvas.style.cursor = 'grab';
        }
      } else {
        if (!store.spacePeeking) {
          store.spacePeeking = true;
          engine.requestRender();
        }
      }
      return;
    }

    // 移动工具下方向键 1px / Shift 10px 精准微调（零闪烁！）
    if (!inInput && store.tool === 'move' && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.code)) {
      ev.preventDefault();
      const step = ev.shiftKey ? Number(settings.data.nudgeFastStep || 10) : Number(settings.data.nudgeStep || 1);
      const dx = ev.code === 'ArrowLeft' ? -step : ev.code === 'ArrowRight' ? step : 0;
      const dy = ev.code === 'ArrowUp' ? -step : ev.code === 'ArrowDown' ? step : 0;
      const node = findNode(store.project?.tree || [], store.selectedId);
      const ids = getDescendantLayerIds(node).filter((id) => {
        const l = findNode(store.project?.tree || [], id);
        return l && !l.is_original && l.exists;
      });
      if (ids.length) {
        for (const id of ids) {
          const cur = store.offsets[id] || { dx: 0, dy: 0 };
          store.offsets[id] = { dx: cur.dx + dx, dy: cur.dy + dy };
        }
        syncMoveHud();
        engine.requestRender();
      }
      return;
    }

    // PS 全局选区、图层与视图快捷键（任意工具下均生效，100% 对齐 Photoshop 肌肉记忆）
    if (!inInput && $('settingsModal')?.hidden && $('homeScreen')?.hidden) {
      const selSum = engine?.getSelectionSummary?.() || {};
      const noPopup = $('newProjModal')?.hidden && $('plannerModal')?.hidden && $('newLayerModal')?.hidden
        && $('importPsdModal')?.hidden && $('exportModal')?.hidden;

      // PS Ctrl+S：立即手动写入磁盘工程还原点（关软件重开也能找回误删图层）
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.code === 'KeyS') {
        ev.preventDefault();
        window.__lcSaveManualCheckpoint?.();
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.code === 'KeyD') {
        if (selSum.openPts > 0 || selSum.closedCount > 0 || selSum.hasWand) {
          ev.preventDefault();
          engine.clearSelection({ recordUndo: true });
          showToast('已取消选区 (Ctrl+D · Ctrl+Z 可恢复)');
          return;
        }
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && !ev.altKey && ev.code === 'KeyI') {
        if (selSum.canExtract) {
          ev.preventDefault();
          store.selInvert = !store.selInvert;
          syncSelectHud();
          showToast(store.selInvert ? '已反选当前选区 (Ctrl+Shift+I)' : '已取消反选');
          return;
        }
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.code === 'Enter') {
        if (selSum.canMakeSelection) {
          ev.preventDefault();
          const op = ev.altKey ? 'sub' : (ev.shiftKey ? 'add' : 'new');
          if (engine.convertPenPathToSelection(op)) {
            const msgMap = { new: '已建立蚂蚁线选区（Ctrl+J 复制 · Ctrl+Shift+J 剪切 · Del 挖空 · Ctrl+D 取消）', add: '已添加到现有选区', sub: '已从现有选区减去' };
            showToast(msgMap[op]);
          }
          return;
        }
      }
      // PS Ctrl+J：有选区时复制到新层，无选区时直接复制整层；Ctrl+Shift+J 剪切选区到新层
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.code === 'KeyJ' && noPopup) {
        ev.preventDefault();
        if (selSum.canExtract) {
          await runExtractSublayer(ev.shiftKey ? 'cut' : 'copy');
        } else if (!ev.shiftKey) {
          await duplicateCurrentLayer();
        } else {
          showToast('剪切到新层 (Ctrl+Shift+J) 需要先有活跃选区');
        }
        return;
      }
      // PS Ctrl+E：向下合并 / 合并选中图层
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.code === 'KeyE' && noPopup) {
        ev.preventDefault();
        await mergeSelectedOrDownLayers();
        return;
      }
      // PS Ctrl+G / Ctrl+Shift+G：编组 / 解散分组
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.code === 'KeyG' && noPopup) {
        ev.preventDefault();
        if (ev.shiftKey) {
          await ungroupFolder();
        } else {
          await groupSelectedLayers();
        }
        return;
      }
      // PS Ctrl+[ / Ctrl+]：下移 / 上移图层顺序
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && (ev.code === 'BracketLeft' || ev.code === 'BracketRight') && noPopup) {
        ev.preventDefault();
        await moveSelectedLayerZOrder(ev.code === 'BracketLeft' ? 1 : -1);
        return;
      }
      // PS Ctrl+0 适配视口 / Ctrl+1 100% 原始像素 / Ctrl++ 与 Ctrl+- 缩放画布
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && noPopup) {
        if (ev.code === 'Digit0' || ev.code === 'Numpad0') {
          ev.preventDefault();
          engine.fitToViewport(48);
          showToast('画布已适配视口 (Ctrl+0)');
          return;
        }
        if (ev.code === 'Digit1' || ev.code === 'Numpad1') {
          ev.preventDefault();
          engine.setZoom(1.0);
          showToast('100% 原始像素视图 (Ctrl+1)');
          return;
        }
        if (ev.code === 'Equal' || ev.code === 'NumpadAdd') {
          ev.preventDefault();
          engine.setZoom(store.zoom * 1.25);
          return;
        }
        if (ev.code === 'Minus' || ev.code === 'NumpadSubtract') {
          ev.preventDefault();
          engine.setZoom(store.zoom / 1.25);
          return;
        }
      }
      if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === 'KeyM' && noPopup) {
        ev.preventDefault();
        setTool('marquee');
        showToast('矩形选框工具 (M)：拖拽建立选区 · 单击空白取消选区 · Shift加选 · Alt减选');
        return;
      }
      if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === 'KeyL' && noPopup) {
        ev.preventDefault();
        setTool('lasso');
        showToast('自由套索工具 (L)：手绘圈选区域 · 单击空白取消选区 · Shift加选 · Alt减选');
        return;
      }
      // PS Alt+Delete / Alt+Backspace：用当前前景色填充活跃选区！
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && (ev.code === 'Delete' || ev.code === 'Backspace') && noPopup) {
        if (selSum.hasActiveSelection) {
          ev.preventDefault();
          await fillActiveSelectionPixels();
          return;
        }
      }
    }

    // 钢笔路径退锚点 & 普通 Enter 闭合路径
    if (!inInput && store.tool === 'pen') {
      if (ev.code === 'Backspace' || ev.code === 'Delete') {
        if (engine.penUndoLastPoint()) {
          ev.preventDefault();
          return;
        }
      }
      if (ev.code === 'Enter' && !ev.ctrlKey && !ev.metaKey) {
        if (engine.penCloseCurrentPath('add')) {
          ev.preventDefault();
          showToast('路径已闭合：按 Ctrl+Enter 建立蚂蚁线选区，或右键画布选择「建立选区...」');
          return;
        }
      }
    }

    // PS 真实 Delete / Backspace 优先级：1. 清空活跃选区内像素 -> 2. 删除工作路径 -> 3. Delete 键删除选中的图层/多选图层
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.code === 'Delete' || ev.code === 'Backspace')
      && $('settingsModal')?.hidden && $('homeScreen')?.hidden && $('exportModal')?.hidden
      && $('newProjModal')?.hidden && $('plannerModal')?.hidden && $('newLayerModal')?.hidden) {
      const selSum = engine?.getSelectionSummary?.() || {};
      if (selSum.hasActiveSelection) {
        ev.preventDefault();
        await clearActiveSelectionPixels();
        return;
      }
      if (selSum.hasWorkingPath) {
        ev.preventDefault();
        engine.deleteWorkingPenPath();
        showToast('已删除当前钢笔路径');
        return;
      }
      if (ev.code === 'Delete') {
        const effIds = _getEffectiveSelectedIds();
        if (effIds.length > 0) {
          ev.preventDefault();
          window.__lcDeleteLayerNode?.(effIds.length > 1 ? effIds : effIds[0]);
          return;
        }
      }
    }

    // 绘图/补图/橡皮/刷回/模糊画笔下按 [ / ] 实时缩放画笔直径（SAI / PS 肌肉记忆）
    if (!inInput && ['paint', 'clone', 'eraser', 'restore', 'blur'].includes(store.tool) && (ev.code === 'BracketLeft' || ev.code === 'BracketRight')) {
      ev.preventDefault();
      const delta = ev.code === 'BracketLeft' ? -1 : 1;
      const step = store.brushSize < 24 ? 4 : store.brushSize < 80 ? 8 : 16;
      store.brushSize = Math.max(4, Math.min(300, store.brushSize + delta * step));
      syncBrushHud();
      engine.requestRender();
      return;
    }

    // 正在图层列表原地改名时，所有键盘事件完全交给改名输入框
    if (document.activeElement?.classList?.contains('inline-rename')) return;

    // Alt+← / Alt+→ 快速返回/前进视图与工程历史
    if (!inInput && ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.code === 'ArrowLeft' || ev.code === 'ArrowRight')) {
      ev.preventDefault();
      navigateHistory(ev.code === 'ArrowLeft' ? -1 : 1);
      return;
    }

    // F2 快速原地重命名当前选中图层/文件夹（PS / Windows 习惯）
    if (!inInput && ev.code === 'F2' && !ev.ctrlKey && !ev.metaKey && !ev.altKey && store.selectedId) {
      ev.preventDefault();
      startInlineRename($('layerTree'), store.selectedId, treeCallbacks);
      return;
    }

    // Alt + 1~6 快速切换顶部多工作区（AI拆层 / 精修抠图 / 逐层巡检 / 验收返工 / 特效动效 / 交付打包）
    if (!inInput && ev.altKey && !ev.ctrlKey && !ev.metaKey && /^Digit[1-6]$/.test(ev.code)) {
      ev.preventDefault();
      const idx = Number(ev.code.replace('Digit', '')) - 1;
      window.__lcSwitchWorkspaceByIndex?.(idx);
      return;
    }

    // Tab 键：全屏纯净画布一键开关（隐藏左右所有面板，再按恢复）
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === 'Tab' && $('settingsModal').hidden && $('homeScreen').hidden) {
      ev.preventDefault();
      store.fullscreenCanvas = !store.fullscreenCanvas;
      document.body.classList.toggle('fullscreen-canvas', store.fullscreenCanvas);
      window.__lcSyncActiveModeExitBar?.();
      requestAnimationFrame(() => { engine?.resize?.(); engine?.requestRender?.(); });
      showToast(store.fullscreenCanvas ? '已进入全屏纯画布模式（按 Tab 或 Esc 恢复面板）' : '已恢复工作区面板');
      return;
    }

    // / 键：切换当前图层「锁透明像素」
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === 'Slash' && $('settingsModal').hidden && $('homeScreen').hidden) {
      ev.preventDefault();
      window.__lcToggleAlphaLock?.();
      return;
    }

    if (ev.code === 'Escape') {
      if ($('penContextMenu') && !$('penContextMenu').hidden) {
        $('penContextMenu').hidden = true;
        return;
      }
      if ($('makeSelectionModal') && !$('makeSelectionModal').hidden) {
        $('makeSelectionModal').hidden = true;
        return;
      }
      if ($('appUpdateModal') && !$('appUpdateModal').hidden) {
        $('appUpdateModal').hidden = true;
        return;
      }
      if ($('projectHistoryModal') && !$('projectHistoryModal').hidden) {
        $('projectHistoryModal').hidden = true;
        return;
      }
      if ($('exportModal') && !$('exportModal').hidden) {
        $('exportModal').hidden = true;
        return;
      }
      if (store.fullscreenCanvas) {
        store.fullscreenCanvas = false;
        document.body.classList.remove('fullscreen-canvas');
        window.__lcSyncActiveModeExitBar?.();
        requestAnimationFrame(() => { engine?.resize?.(); engine?.requestRender?.(); });
        return;
      }
    }

    // PS/SAI 绘图精修单键工具快捷键（B/N 画笔 / S 仿制图章 / U 模糊 / I 吸管 / C 调色）
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && $('settingsModal').hidden && $('newProjModal').hidden && $('plannerModal').hidden && $('newLayerModal').hidden && $('importPsdModal').hidden) {
      if (ev.code === 'KeyB' || ev.code === 'KeyN') { ev.preventDefault(); setTool('paint'); showToast('画笔 (B)：Alt+点击吸色，/ 锁透明防溢出，[ / ] 调大小'); return; }
      if (ev.code === 'KeyS') { ev.preventDefault(); setTool('clone'); showToast('仿制图章补图笔 (S)：先 Alt+点击画面设采样源点，再涂抹无缝修补'); return; }
      if (ev.code === 'KeyU') { ev.preventDefault(); setTool('blur'); showToast('局部柔化模糊笔 (U)：消除边缘硬线与接缝，[ / ] 调大小'); return; }
      if (ev.code === 'KeyI') { ev.preventDefault(); setTool('eyedropper'); showToast('吸管取色 (I)：点击画布任意像素拾取颜色'); return; }
      if (ev.code === 'KeyC') { ev.preventDefault(); setTool('color'); showToast('无损调色面板 (C)：实时预览色相/饱和度/亮度/对比度/冷暖，点应用写入 5K PNG'); return; }
    }

    const action = settings.matchAction(ev);
    if (!action) return;
    // 在输入框内只允许 Ctrl+Enter / Ctrl+, / Escape 等系统快捷键
    if (inInput && !ev.ctrlKey && !ev.metaKey && ev.code !== 'Escape') return;

    ev.preventDefault();
    switch (action) {
      case 'tool_hand': setTool('hand'); break;
      case 'tool_move': setTool('move'); showToast('自由移动模式：拖动画布移动选中图层/组，方向键可 1px 微调'); break;
      case 'tool_pen': setTool('pen'); showToast('PS 钢笔选区：单击折点、拖拽拉平滑曲线、点起点闭合，Ctrl+Shift+J 拆为子层'); break;
      case 'tool_wand': setTool('wand'); showToast('魔棒选区：点击当前层色块选中，Shift 加选 / Alt 减选，Ctrl+Shift+J 拆为子层'); break;
      case 'tool_eraser': setTool('eraser'); showToast('精准橡皮擦：擦除当前选中层杂点/边缘，[ / ] 调大小，支持 Ctrl+Z'); break;
      case 'tool_restore': setTool('restore'); showToast('原画无损刷回笔：直接把 4K 原画像素刷回当前层，[ / ] 调大小'); break;
      case 'tool_annotate': setTool('annotate'); break;
      case 'flip_x': store.flipX = !store.flipX; syncToolbarStates(); engine.requestRender(); break;
      case 'zoom_fit': engine.fitToViewport(48); break;
      case 'zoom_100': engine.setZoom(1.0); break;
      case 'view_onion': setViewMode('onion'); break;
      case 'view_wipe': setViewMode('wipe'); break;
      case 'view_black': setViewMode('black'); break;
      case 'view_white': setViewMode('white'); break;
      case 'view_green': setViewMode('green'); break;
      case 'view_checker': setViewMode('checker'); break;
      case 'toggle_original': {
        const orig = flattenTree(store.project?.tree || []).find((l) => l.is_original);
        if (orig) {
          if (store.hiddenNodes.has(orig.id)) store.hiddenNodes.delete(orig.id);
          else store.hiddenNodes.add(orig.id);
          saveProjectMemory();
          treeCallbacks.onTreeVisualChange();
        }
        break;
      }
      case 'undo': {
        const lbl = await store.undoStack.undo();
        if (lbl) showToast(`已撤销：${lbl}`);
        syncUndoButtons();
        break;
      }
      case 'redo': {
        const lbl = await store.undoStack.redo();
        if (lbl) showToast(`已重做：${lbl}`);
        syncUndoButtons();
        break;
      }
      case 'approve_layer': await submitReview('approved'); break;
      case 'toggle_showcase': toggleShowcasePlayPause(); break;
      case 'open_settings': openSettingsModal(); break;
      case 'reset_offset':
        if (!$('eyeContextMenu').hidden) closeEyeContextMenu();
        else if (!$('settingsModal').hidden) closeSettingsModal();
        else if (!$('plannerModal').hidden) $('plannerModal').hidden = true;
        else if (!$('newLayerModal').hidden) $('newLayerModal').hidden = true;
        else if (!$('newProjModal').hidden) $('newProjModal').hidden = true;
        else if (!$('importPsdModal').hidden) $('importPsdModal').hidden = true;
        else if (!$('homeScreen').hidden) closeHomeScreen();
        else if (store.workspaceMode === 'prep' && window.__lcPrepBoard?.mode) window.__lcPrepBoard.closeEditorMode();
        else if (store.view3d) toggleView3d(false);
        else if (store.charAnim?.playing) setCharAnimPlaying(false);
        else if (store.fxAnim.open) toggleFxAnimHud(false);
        else if (store.liveShake) stopLiveShake();
        else if (store.overlapHeatmap) toggleOverlapHeatmap(false);
        else if (qcGate.active) stopQcGate();
        else if (showcase.active) stopShowcase({ restore: true });
        else if (engine?.getSelectionSummary?.().openPts > 0 || engine?.getSelectionSummary?.().canExtract) {
          engine.clearSelection();
          showToast('已清空当前钢笔 / 魔棒选区');
        }
        else resetOffsetsForSelected();
        break;
    }
  });

  window.addEventListener('keyup', (ev) => {
    if (ev.code === 'Space') {
      if (store.spacePeeking) {
        store.spacePeeking = false;
        engine?.requestRender();
      }
      if (store.spacePanning) {
        store.spacePanning = false;
        if (engine) engine.canvas.style.cursor = store.tool === 'move' ? 'move' : 'grab';
      }
    }
  });
}

// ============================================================================
// UI 控件事件绑定与启动
// ============================================================================
function bindUiEvents() {
  $('projectSelect').onchange = async (e) => {
    store.projectId = e.target.value;
    localStorage.setItem('lc_last_project_id', store.projectId);
    store.project = null;
    store.versionToken = null;
    await loadProject({ isRefresh: false, fit: true });
    showToast(`已切换工程：${e.target.selectedOptions[0]?.textContent || store.projectId}`);
  };

  $('btnUndo').onclick = async () => { const l = await store.undoStack.undo(); if (l) showToast(`已撤销：${l}`); syncUndoButtons(); };
  $('btnRedo').onclick = async () => { const l = await store.undoStack.redo(); if (l) showToast(`已重做：${l}`); syncUndoButtons(); };

  // 操作历史记录面板开关、步数上限实时调整与清空
  if ($('btnActionHistory')) {
    $('btnActionHistory').onclick = (ev) => {
      ev.stopPropagation();
      const pop = $('actionHistoryPopover');
      if (!pop) return;
      const nextOpen = pop.hidden;
      if ($('penHistoryPopover')) $('penHistoryPopover').hidden = true;
      pop.hidden = !nextOpen;
      $('btnActionHistory').classList.toggle('active', nextOpen);
      if (nextOpen) renderActionHistoryPopover();
    };
  }
  if ($('btnCloseActionHistory')) {
    $('btnCloseActionHistory').onclick = () => {
      if ($('actionHistoryPopover')) $('actionHistoryPopover').hidden = true;
      $('btnActionHistory')?.classList.remove('active');
    };
  }
  if ($('historyLimitInput')) {
    $('historyLimitInput').onchange = (e) => {
      const n = applyUndoHistoryLimit(e.target.value, { persist: true });
      showToast(`操作历史最大保存步数已设为 ${n} 步`);
    };
  }
  if ($('btnClearActionHistory')) {
    $('btnClearActionHistory').onclick = async () => {
      if (store.undoStack.past.length === 0 && store.undoStack.future.length === 0) return;
      if (!(await appConfirm('确定清空当前会话的操作历史记录吗？（不会影响已保存的图层和工程时光机）', {
        title: '清空操作历史',
        okText: '确认清空',
      }))) return;
      store.undoStack.clear();
      syncUndoButtons();
      renderActionHistoryPopover();
      showToast('已清空当前会话操作历史');
    };
  }

  // 钢笔路径自定义 HSV 自由取色盘 + 路径历史面板
  const closePenColorPopover = () => {
    if ($('penColorPopover')) $('penColorPopover').hidden = true;
    $('btnPenColorTrigger')?.classList.remove('active');
  };
  if ($('btnPenColorTrigger')) {
    $('btnPenColorTrigger').onclick = (ev) => {
      ev.stopPropagation();
      const pop = $('penColorPopover');
      if (!pop) return;
      const nextOpen = pop.hidden;
      if ($('actionHistoryPopover')) $('actionHistoryPopover').hidden = true;
      $('btnActionHistory')?.classList.remove('active');
      if ($('penHistoryPopover')) $('penHistoryPopover').hidden = true;
      pop.hidden = !nextOpen;
      $('btnPenColorTrigger').classList.toggle('active', nextOpen);
      if (nextOpen) {
        const rect = $('btnPenColorTrigger').getBoundingClientRect();
        pop.style.top = `${Math.min(window.innerHeight - 330, Math.round(rect.bottom + 6))}px`;
        pop.style.left = `${Math.max(12, Math.min(window.innerWidth - 264, Math.round(rect.left)))}px`;
        syncPenColorUi();
      }
    };
  }
  if ($('btnClosePenColor')) $('btnClosePenColor').onclick = closePenColorPopover;
  if ($('btnPenColorReset')) $('btnPenColorReset').onclick = () => applyPenPathColor('#2563eb', { persist: true });

  const svWrap = $('penSvWrap');
  if (svWrap) {
    let draggingSv = false;
    const pickSvFromEvent = (ev, persist) => {
      const rect = svWrap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      _penHsv.s = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      _penHsv.v = Math.max(0, Math.min(1, 1 - (ev.clientY - rect.top) / rect.height));
      const rgb = _hsvToRgb(_penHsv.h, _penHsv.s, _penHsv.v);
      applyPenPathColor(_rgbToHex(rgb.r, rgb.g, rgb.b), { persist, keepHue: true });
    };
    svWrap.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      draggingSv = true;
      svWrap.setPointerCapture?.(ev.pointerId);
      pickSvFromEvent(ev, false);
    });
    svWrap.addEventListener('pointermove', (ev) => {
      if (!draggingSv) return;
      pickSvFromEvent(ev, false);
    });
    const endSv = (ev) => {
      if (!draggingSv) return;
      draggingSv = false;
      pickSvFromEvent(ev, true);
    };
    svWrap.addEventListener('pointerup', endSv);
    svWrap.addEventListener('pointercancel', endSv);
  }
  if ($('penHueSlider')) {
    const onHue = (persist) => {
      _penHsv.h = Math.max(0, Math.min(360, Number($('penHueSlider').value) || 0));
      const rgb = _hsvToRgb(_penHsv.h, _penHsv.s, _penHsv.v);
      applyPenPathColor(_rgbToHex(rgb.r, rgb.g, rgb.b), { persist, keepHue: true });
    };
    $('penHueSlider').oninput = () => onHue(false);
    $('penHueSlider').onchange = () => onHue(true);
  }
  if ($('penHexInput')) {
    const commitHex = (persist) => {
      let v = ($('penHexInput').value || '').trim();
      if (v && !v.startsWith('#')) v = `#${v}`;
      if (/^#[0-9a-f]{6}$/i.test(v)) {
        applyPenPathColor(v, { persist });
      }
    };
    $('penHexInput').oninput = () => commitHex(false);
    $('penHexInput').onchange = () => commitHex(true);
  }
  const commitRgb = (persist) => {
    const r = Math.max(0, Math.min(255, Number($('penRInput')?.value) || 0));
    const g = Math.max(0, Math.min(255, Number($('penGInput')?.value) || 0));
    const b = Math.max(0, Math.min(255, Number($('penBInput')?.value) || 0));
    applyPenPathColor(_rgbToHex(r, g, b), { persist });
  };
  ['penRInput', 'penGInput', 'penBInput'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.oninput = () => commitRgb(false);
    el.onchange = () => commitRgb(true);
  });
  document.querySelectorAll('.pen-swatch[data-pen-color]').forEach((btn) => {
    btn.onclick = () => {
      applyPenPathColor(btn.dataset.penColor, { persist: true });
    };
  });
  if ($('btnPenHistory')) {
    $('btnPenHistory').onclick = (ev) => {
      ev.stopPropagation();
      const pop = $('penHistoryPopover');
      if (!pop) return;
      const nextOpen = pop.hidden;
      if ($('actionHistoryPopover')) $('actionHistoryPopover').hidden = true;
      $('btnActionHistory')?.classList.remove('active');
      closePenColorPopover();
      pop.hidden = !nextOpen;
      if (nextOpen) renderPenPathHistoryPopover();
    };
  }
  if ($('btnClosePenHistory')) {
    $('btnClosePenHistory').onclick = () => {
      if ($('penHistoryPopover')) $('penHistoryPopover').hidden = true;
    };
  }
  if ($('btnSaveCurrentPenPath')) {
    $('btnSaveCurrentPenPath').onclick = () => {
      const rec = engine?.getRecordablePenPaths?.();
      if (!rec || !rec.paths?.length) {
        showToast('当前画布没有可保存的钢笔路径（未闭合至少需 2 个锚点，闭合路径需 3 个锚点）');
        return;
      }
      const res = recordPenPathToHistory(rec.paths, rec.status === 'open' ? '手动存未闭合路径' : '手动收藏', {
        manual: true,
        status: rec.status,
        replaceId: rec.replaceId,
      });
      if (res?.action === 'duplicate') {
        showToast('相同路径已在历史中，已为你置顶');
      } else if (res?.ok) {
        if (rec.status === 'open' && engine) engine.activePenHistoryId = res.id;
        showToast(rec.status === 'open' ? '已将当前未闭合路径存入历史（可随时继续画）' : '已将当前钢笔路径存入路径历史');
      }
    };
  }
  if ($('btnClearPenHistory')) {
    $('btnClearPenHistory').onclick = async () => {
      if (!store.penPathHistory?.length) return;
      if (!(await appConfirm('确定清空当前工程保存的全部钢笔路径历史吗？', {
        title: '清空路径历史',
        okText: '确认清空',
        danger: true,
      }))) return;
      store.penPathHistory = [];
      savePenPathHistory(store.projectId);
      renderPenPathHistoryPopover();
      showToast('已清空当前工程的钢笔路径历史');
    };
  }

  // 点击浮层外自动关闭操作历史 / 路径历史面板
  window.addEventListener('pointerdown', (e) => {
    const ahPop = $('actionHistoryPopover');
    if (ahPop && !ahPop.hidden && !ahPop.contains(e.target) && !$('btnActionHistory')?.contains(e.target)) {
      ahPop.hidden = true;
      $('btnActionHistory')?.classList.remove('active');
    }
    const phPop = $('penHistoryPopover');
    if (phPop && !phPop.hidden && !phPop.contains(e.target) && !$('btnPenHistory')?.contains(e.target)) {
      phPop.hidden = true;
    }
    const pcPop = $('penColorPopover');
    if (pcPop && !pcPop.hidden && !pcPop.contains(e.target) && !$('btnPenColorTrigger')?.contains(e.target)) {
      pcPop.hidden = true;
      $('btnPenColorTrigger')?.classList.remove('active');
    }
    const bgPop = $('canvasBgPopover');
    if (bgPop && !bgPop.hidden && !bgPop.contains(e.target) && !$('btnViewBgCycle')?.contains(e.target)) {
      bgPop.hidden = true;
    }
  });

  // 全站 0.16s 即时富文本引导气泡（替代浏览器迟钝原生 title，悬停立刻看懂按钮用途与快捷键）
  initRichTooltips();

  // 底部状态栏实时本地时钟（1 秒刷新一次，全屏修图随时看时间）
  const startClockTs = Date.now();
  const tickStatusClock = () => {
    const el = $('sbClockText');
    if (!el) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    el.textContent = `${dateStr} ${timeStr}`;
    const pill = $('sbClockPill');
    if (pill) {
      const mins = Math.floor((Date.now() - startClockTs) / 60000);
      pill.dataset.tipDesc = `本次已专注修图 ${mins} 分钟`;
    }
  };
  tickStatusClock();
  setInterval(tickStatusClock, 1000);

  // 一键 5 步聚光灯功能位置导览
  if ($('btnFeatureTour')) {
    $('btnFeatureTour').onclick = () => startFeatureTour();
  }

  // 图层增删工具栏自定义位置（图层树上方 ↔ 图层树底部，持久化保存）
  if ($('btnToggleLayerBarPos')) {
    $('btnToggleLayerBarPos').onclick = () => {
      const nextPos = settings.data.layerBarPosition === 'bottom' ? 'top' : 'bottom';
      settings.update({ layerBarPosition: nextPos });
      showToast(nextPos === 'top' ? '图层操作栏已移至图层树上方' : '图层操作栏已移至图层树底部');
    };
  }

  const cycleStudioTheme = () => {
    const order = ['dark', 'sai', 'light'];
    const labels = { light: '柔白 Studio 浅色', dark: '专业暗灰深色', sai: '经典 SAI 2 浅灰' };
    const next = order[(order.indexOf(settings.data.theme) + 1) % order.length];
    settings.update({ theme: next });
    showToast(`已切换主题：${labels[next]}`);
  };

  const openOutputsDirectory = async () => {
    const pid = (store.projectId && $('homeScreen')?.hidden) ? store.projectId : '';
    const res = await API.openFolder(pid ? 'project' : 'outputs', pid);
    showToast(res?.ok ? '已在资源管理器中打开输出目录' : `打开失败：${res?.error || ''}`);
  };
  const doExportZipNow = () => {
    showToast('正在打包全部透明 PNG (ZIP)...');
    window.open(`/api/v1/projects/${encodeURIComponent(store.projectId)}/export/zip`, '_blank');
  };
  const doExportPsdNow = () => {
    showToast('正在打包标准嵌套文件夹 PSD...');
    window.open(`/api/v1/projects/${encodeURIComponent(store.projectId)}/export/psd`, '_blank');
  };
  const triggerExportPsd = async () => {
    const flat = flattenTree(store.project?.tree || []).filter((l) => !l.is_original && !l.default_hidden && l.exists);
    if (!flat.length) {
      showToast('当前工程还没有任何已出图的拆分图层，请先去「拆层」规划或用钢笔 (P) 抠图');
      return;
    }
    const unapproved = flat.filter((l) => l.status !== 'approved').length;
    if (settings.data.preDeliveryGate !== false && unapproved > 0 && !qcGate.active) {
      const goQc = await appConfirm(
        `当前还有 ${unapproved} / ${flat.length} 层未标记通过。\n\n` +
        `建议先跑一遍「交付前 4 步全检」（本地零消耗），也可以直接跳过门禁导出 PSD。`,
        {
          title: '交付前质检提醒',
          okText: '启动 4 步全检',
          cancelText: '直接导出 PSD',
        }
      );
      if (goQc) {
        if ($('exportModal')) $('exportModal').hidden = true;
        startQcGate('showcase');
        return;
      }
    }
    doExportPsdNow();
  };
  const openExportModal = () => {
    updateHeaderStats();
    if ($('exportModal')) $('exportModal').hidden = false;
  };
  window.__lcTriggerExportPsd = triggerExportPsd;
  window.__lcTriggerExportZip = doExportZipNow;
  window.__lcOpenOutputsDir = openOutputsDirectory;
  window.__lcCycleStudioTheme = cycleStudioTheme;
  window.__lcOpenExportModal = openExportModal;

  if ($('btnOpenExportModal')) $('btnOpenExportModal').onclick = openExportModal;
  if ($('btnCloseExportModal')) $('btnCloseExportModal').onclick = () => { $('exportModal').hidden = true; };
  if ($('exportModal')) $('exportModal').onclick = (e) => { if (e.target.id === 'exportModal') $('exportModal').hidden = true; };

  if ($('btnTopApiPill')) {
    $('btnTopApiPill').onclick = () => { openSettingsModal('api'); refreshStorageAndAbout(); };
  }
  $('btnOpenSettings').onclick = () => { openSettingsModal('appearance'); refreshStorageAndAbout(); };
  $('btnCloseSettings').onclick = closeSettingsModal;
  if ($('btnCloseSettingsFoot')) $('btnCloseSettingsFoot').onclick = closeSettingsModal;
  $('settingsModal').onclick = (e) => { if (e.target.id === 'settingsModal') closeSettingsModal(); };

  // 设置面板实时搜索 + 暂存盘/数据存储 + 多套 API 预设 + 国内更新源 + 关于我们
  window.__lcRefreshStorageAndAbout = refreshStorageAndAbout;
  async function refreshStorageAndAbout() {
    try {
      const info = await API.getStorageInfo();
      if (!info?.ok) return;
      if ($('setOutputsPathBox')) $('setOutputsPathBox').textContent = `当前生效路径：${info.outputs_dir || '-'}`;
      if ($('setOutputsDirInput')) $('setOutputsDirInput').value = info.custom_outputs_dir || '';
      if ($('setScratchDirInput')) $('setScratchDirInput').value = info.custom_scratch_dir || '';
      if ($('setConfigPathBox')) $('setConfigPathBox').textContent = info.settings_path || '-';
      if ($('setCacheStatsDesc')) {
        $('setCacheStatsDesc').textContent = `当前暂存盘：${info.scratch_dir || '-'} · 已占用 ${info.cache_size_mb} MB（${info.cache_files} 个缓存文件）`;
      }
      if ($('scratchDrivesGrid')) {
        const grid = $('scratchDrivesGrid');
        grid.innerHTML = '';
        const curScr = String(info.scratch_dir || '').toUpperCase();
        for (const d of (info.drives || [])) {
          const btn = document.createElement('button');
          btn.type = 'button';
          const isCur = curScr.startsWith(String(d.drive || '').toUpperCase());
          btn.className = `drive-chip${isCur ? ' active' : ''}`;
          btn.innerHTML = `<strong>${d.label} (${d.drive})</strong><small>可用 ${d.free_gb} GB / 共 ${d.total_gb} GB</small>`;
          btn.onclick = async () => {
            const targetPath = `${d.drive}LayerCraft_Scratch`;
            if ($('setScratchDirInput')) $('setScratchDirInput').value = targetPath;
            const res = await API.saveStorageSettings({ scratchDir: targetPath });
            if (res?.ok) {
              settings.update({ storage: { ...(settings.data.storage || {}), scratchDir: targetPath } });
              showToast(`✅ 暂存盘已切换至 ${targetPath}`);
              refreshStorageAndAbout();
            } else {
              showToast(`切换失败：${res?.error || ''}`);
            }
          };
          grid.appendChild(btn);
        }
      }
      if ($('aboutVerPill')) $('aboutVerPill').textContent = `v${info.version}`;
      if ($('aboutRuntimeMeta')) {
        const modeTxt = info.is_frozen ? '免环境独立桌面版 (.exe)' : `源码运行版 (Python ${info.python_version})`;
        $('aboutRuntimeMeta').textContent = `作者：夜莺Night · QQ 交流群：1126290785 · ${modeTxt}`;
      }
      if ($('setVersionDesc')) {
        $('setVersionDesc').textContent = `当前版本：v${info.version}（支持保留工程与 API 配置一键热更新）`;
      }
      window.__lcStorageDiag = info;
    } catch (e) {}
  }
  const applyStoragePatch = async (patch, okMsg) => {
    try {
      const res = await API.saveStorageSettings(patch);
      if (!res?.ok) throw new Error(res?.error || '保存失败');
      await settings.update({ storage: { ...(settings.data.storage || {}), ...patch } });
      showToast(okMsg);
      refreshStorageAndAbout();
      if ('outputsDir' in patch) {
        await loadProjectsList();
        renderHomeGrid();
      }
    } catch (err) {
      showToast(`存储设置失败：${err.message}`);
    }
  };
  if ($('btnBrowseScratchDir')) {
    $('btnBrowseScratchDir').onclick = async () => {
      const res = await API.pickFolder('选择 LayerCraft Studio 暂存盘目录（建议选择空间大的非系统盘）');
      if (res?.ok && res.path) {
        if ($('setScratchDirInput')) $('setScratchDirInput').value = res.path;
        await applyStoragePatch({ scratchDir: res.path }, `✅ 暂存盘已设为：${res.path}`);
      }
    };
  }
  if ($('btnApplyScratchDir')) {
    $('btnApplyScratchDir').onclick = () => applyStoragePatch({ scratchDir: ($('setScratchDirInput')?.value || '').trim() }, '✅ 暂存盘路径已保存生效');
  }
  if ($('btnResetScratchDir')) {
    $('btnResetScratchDir').onclick = () => {
      if ($('setScratchDirInput')) $('setScratchDirInput').value = '';
      applyStoragePatch({ scratchDir: '' }, '已恢复默认暂存盘目录');
    };
  }
  if ($('btnOpenScratchDir')) {
    $('btnOpenScratchDir').onclick = async () => {
      const res = await API.openFolder('scratch');
      showToast(res?.ok ? '已在资源管理器中打开暂存盘目录' : `打开失败：${res?.error || ''}`);
    };
  }
  if ($('btnBrowseOutputsDir')) {
    $('btnBrowseOutputsDir').onclick = async () => {
      const res = await API.pickFolder('选择工程与导出文件存放目录 (outputs)');
      if (res?.ok && res.path) {
        if ($('setOutputsDirInput')) $('setOutputsDirInput').value = res.path;
        await applyStoragePatch({ outputsDir: res.path }, `✅ 工程目录已切换至：${res.path}`);
      }
    };
  }
  if ($('btnApplyOutputsDir')) {
    $('btnApplyOutputsDir').onclick = () => applyStoragePatch({ outputsDir: ($('setOutputsDirInput')?.value || '').trim() }, '✅ 工程存储目录已保存生效');
  }
  if ($('btnResetOutputsDir')) {
    $('btnResetOutputsDir').onclick = () => {
      if ($('setOutputsDirInput')) $('setOutputsDirInput').value = '';
      applyStoragePatch({ outputsDir: '' }, '已恢复默认工程输出目录');
    };
  }

  // 多套 API 预设方案切换 / 新增 / 更新 / 删除
  const readApiFormValues = () => ({
    provider: $('setApiProvider')?.value || 'custom_agent',
    model: ($('setApiModel')?.value || '').trim(),
    planModel: ($('setApiPlanModel')?.value || '').trim(),
    apiKey: ($('setApiKey')?.value || '').trim(),
    endpoint: ($('setApiEndpoint')?.value || '').trim(),
    webhookUrl: ($('setApiWebhook')?.value || '').trim(),
    autoWatchRework: true,
  });
  if ($('setApiProfileSelect')) {
    $('setApiProfileSelect').onchange = async (e) => {
      const id = e.target.value;
      if (!id) return;
      const prof = (settings.data.apiProfiles || []).find((p) => p.id === id);
      if (!prof) return;
      await settings.update({
        activeApiProfileId: prof.id,
        api: {
          provider: prof.provider || 'gemini',
          model: prof.model || '',
          planModel: prof.planModel || '',
          apiKey: prof.apiKey || '',
          endpoint: prof.endpoint || '',
          webhookUrl: prof.webhookUrl || '',
          autoWatchRework: true,
        },
      });
      renderSettingsModal();
      showToast(`✅ 已切换至 API 方案：${prof.name}`);
    };
  }
  if ($('btnApiProfileAdd')) {
    $('btnApiProfileAdd').onclick = async () => {
      const vals = readApiFormValues();
      const name = await appPrompt('为当前 API 配置起个方案名称（如「主力中转站」「Google 官方」）：', `${vals.provider} 方案`, {
        title: '保存 API 方案',
        okText: '保存方案',
      });
      if (!name || !name.trim()) return;
      const id = `prof_${Date.now()}`;
      const nextList = [...(settings.data.apiProfiles || []), { id, name: name.trim(), ...vals }];
      await settings.update({ apiProfiles: nextList, activeApiProfileId: id, api: vals });
      renderSettingsModal();
      showToast(`✅ 已保存并启用新 API 方案：${name.trim()}`);
    };
  }
  if ($('btnApiProfileUpdate')) {
    $('btnApiProfileUpdate').onclick = async () => {
      const id = $('setApiProfileSelect')?.value;
      if (!id) {
        showToast('请先在下拉框选中一个已有方案，或点「+ 保存为新方案」');
        return;
      }
      const vals = readApiFormValues();
      const nextList = (settings.data.apiProfiles || []).map((p) => (p.id === id ? { ...p, ...vals } : p));
      await settings.update({ apiProfiles: nextList, activeApiProfileId: id, api: vals });
      renderSettingsModal();
      showToast('✅ 已更新当前选中的 API 方案');
    };
  }
  if ($('btnApiProfileDelete')) {
    $('btnApiProfileDelete').onclick = async () => {
      const id = $('setApiProfileSelect')?.value;
      if (!id) {
        showToast('当前未选中可删除的预设方案');
        return;
      }
      const target = (settings.data.apiProfiles || []).find((p) => p.id === id);
      if (!(await appConfirm(`确定删除 API 预设方案「${target?.name || id}」吗？`, {
        title: '删除 API 方案',
        okText: '确认删除',
        danger: true,
      }))) return;
      const nextList = (settings.data.apiProfiles || []).filter((p) => p.id !== id);
      await settings.update({ apiProfiles: nextList, activeApiProfileId: '' });
      renderSettingsModal();
      showToast('已删除该 API 预设方案');
    };
  }

  // 国内更新下载源切换
  if ($('setUpdateMirrorSelect')) {
    $('setUpdateMirrorSelect').onchange = (e) => {
      const mm = e.target.value;
      if ($('setUpdateMirrorCustom')) $('setUpdateMirrorCustom').hidden = mm !== 'custom';
      settings.update({ updateMirror: mm });
      showToast('已保存应用内更新下载源设置');
    };
  }
  if ($('setUpdateMirrorCustom')) {
    $('setUpdateMirrorCustom').onchange = (e) => {
      settings.update({ updateMirrorCustom: (e.target.value || '').trim() });
      showToast('已保存自定义加速镜像前缀');
    };
  }
  if ($('settingsSearchInput')) {
    $('settingsSearchInput').oninput = (e) => {
      const q = (e.target.value || '').trim().toLowerCase();
      const panes = document.querySelectorAll('#settingsModal .stab-pane');
      if (!q) {
        const activeTab = document.querySelector('#settingsModal .stab-btn.active')?.dataset?.stab || 'appearance';
        panes.forEach((p) => {
          p.hidden = p.dataset.spane !== activeTab;
          p.querySelectorAll('.form-row').forEach((r) => { r.style.display = ''; });
        });
        return;
      }
      panes.forEach((p) => {
        let anyHit = false;
        p.querySelectorAll('.form-row').forEach((r) => {
          const hit = (r.textContent || '').toLowerCase().includes(q);
          r.style.display = hit ? '' : 'none';
          if (hit) anyHit = true;
        });
        p.hidden = !anyHit;
      });
    };
  }
  if ($('btnOpenOutputsDir')) {
    $('btnOpenOutputsDir').onclick = async () => {
      const res = await API.openOutputsDir();
      showToast(res?.ok ? '已在资源管理器中打开工程目录' : `打开失败：${res?.error || ''}`);
    };
  }
  if ($('btnClearPreviewCache')) {
    $('btnClearPreviewCache').onclick = async () => {
      const res = await API.clearPreviewCache();
      if (res?.ok) {
        showToast(`已清理 ${res.removed || 0} 个预览缓存文件`);
        refreshStorageAndAbout();
      }
    };
  }
  if ($('setAutoCheckUpdate')) {
    $('setAutoCheckUpdate').onchange = (e) => {
      settings.update({ autoCheckUpdate: e.target.checked });
      showToast(e.target.checked ? '已开启启动自动检测更新' : '已关闭启动自动检测更新');
    };
  }
  if ($('setAutoSaveInterval')) {
    $('setAutoSaveInterval').onchange = (e) => {
      const mins = Number(e.target.value || 0);
      settings.update({ autoSaveIntervalMin: mins });
      window.__lcRestartAutoSaveTimer?.();
      showToast(mins > 0 ? `已开启定时自动保存：每 ${mins} 分钟存一个还原点` : '已关闭定时自动保存（仍保留 Ctrl+S 与删层前自动保护）');
    };
  }
  if ($('setMaxCheckpoints')) {
    $('setMaxCheckpoints').onchange = (e) => {
      const n = Number(e.target.value || 40);
      settings.update({ maxCheckpoints: n });
      showToast(`单工程还原点上限已设为最近 ${n} 个`);
    };
  }
  if ($('setUndoLimit')) {
    $('setUndoLimit').onchange = (e) => {
      const n = applyUndoHistoryLimit(e.target.value, { persist: true });
      showToast(`操作历史最大保存步数已设为 ${n} 步`);
    };
  }
  if ($('btnOpenHistoryFromSettings')) {
    $('btnOpenHistoryFromSettings').onclick = () => {
      if ($('settingsModal')) $('settingsModal').hidden = true;
      $('btnProjectHistory')?.click();
    };
  }
  if ($('btnCopyQqGroup')) {
    $('btnCopyQqGroup').onclick = async () => {
      try {
        await navigator.clipboard.writeText('1126290785');
        showToast('✅ 已复制 QQ 交流群号：1126290785');
      } catch (e) {
        showToast('QQ 交流群号：1126290785');
      }
    };
  }
  if ($('btnCopyDiagnostics')) {
    $('btnCopyDiagnostics').onclick = async () => {
      const d = window.__lcStorageDiag || {};
      const cfg = settings.data || {};
      const txt = [
        `LayerCraft Studio 诊断信息（已自动隐藏 API Key）`,
        `- 版本：v${d.version || '0.1.2-beta'} (${d.is_frozen ? '独立 exe 版' : '源码版'})`,
        `- 系统：${d.platform || navigator.platform} · 浏览器内核：${navigator.userAgent}`,
        `- 偏好：theme=${cfg.theme} layout=${cfg.uiLayout} font=${cfg.uiFontScale} quality=${cfg.quality}(${cfg.customPreviewPx || 2200}) maxImport=${cfg.maxImportPixels}`,
        `- API Provider：${cfg.api?.provider || 'custom_agent'} · model=${cfg.api?.model || '-'} · planModel=${cfg.api?.planModel || '-'} · hasKey=${Boolean(cfg.api?.apiKey)}`,
        `- 工程目录：${d.outputs_dir || '-'} · 缓存：${d.cache_size_mb ?? '-'} MB`,
      ].join('\n');
      try {
        await navigator.clipboard.writeText(txt);
        showToast('✅ 已复制脱敏诊断信息（不含任何 API Key），可直接粘贴反馈！');
      } catch (e) {
        showToast('复制失败，请检查剪贴板权限');
      }
    };
  }

  // 设置标签页切换与实时保存
  document.querySelectorAll('.stab-btn').forEach((b) => {
    b.onclick = () => {
      if ($('settingsSearchInput') && $('settingsSearchInput').value) {
        $('settingsSearchInput').value = '';
        document.querySelectorAll('#settingsModal .form-row').forEach((r) => { r.style.display = ''; });
      }
      switchSettingsTab(b.dataset.stab);
      if (b.dataset.stab === 'storage' || b.dataset.stab === 'about') refreshStorageAndAbout();
    };
  });
  $('setThemeSelect').onchange = (e) => settings.update({ theme: e.target.value });
  if ($('setLayoutSelect')) {
    $('setLayoutSelect').onchange = (e) => {
      applyUiLayout(e.target.value);
      settings.update({ uiLayout: e.target.value });
    };
  }
  if ($('setFontScaleSelect')) {
    $('setFontScaleSelect').onchange = (e) => {
      settings.update({ uiFontScale: e.target.value });
      showToast('已即时应用新界面字体大小');
    };
  }
  if ($('setMaxImportSelect')) {
    $('setMaxImportSelect').onchange = (e) => {
      const val = e.target.value;
      const wrap = $('setMaxImportCustomWrap');
      if (val === 'custom') {
        if (wrap) wrap.hidden = false;
        const cpx = Math.max(512, Math.min(16384, Number($('setMaxImportCustomPx')?.value) || 3840));
        settings.update({ maxImportPixels: cpx });
        showToast(`已启用自定义导入像素上限：${cpx}px`);
      } else {
        if (wrap) wrap.hidden = true;
        settings.update({ maxImportPixels: Number(val) || 0 });
        showToast('已更新导入原图最大像素上限');
      }
    };
  }
  if ($('setMaxImportCustomPx')) {
    $('setMaxImportCustomPx').onchange = (e) => {
      const cpx = Math.max(512, Math.min(16384, Number(e.target.value) || 3840));
      e.target.value = String(cpx);
      settings.update({ maxImportPixels: cpx });
      showToast(`导入原图最大像素上限已设为 ${cpx}px`);
    };
  }
  if ($('btnOpenSetupFromSettings')) {
    $('btnOpenSetupFromSettings').onclick = () => {
      closeSettingsModal();
      openSetupWizard();
    };
  }
  $('setQualitySelect').onchange = (e) => {
    const val = e.target.value;
    const wrap = $('setQualityCustomWrap');
    if (val === 'custom') {
      if (wrap) wrap.hidden = false;
      const cpx = Math.max(512, Math.min(8192, Number($('setQualityCustomPx')?.value) || settings.data.customPreviewPx || 2200));
      settings.update({ quality: 'custom', customPreviewPx: cpx });
      engine.syncBitmaps(store.project, String(cpx));
      showToast(`画布预览精度已设为自定义 ${cpx}px`);
    } else {
      if (wrap) wrap.hidden = true;
      settings.update({ quality: val });
      engine.syncBitmaps(store.project, val);
      showToast(`画布预览精度已切换为 ${formatQualityBadgeLabel(settings.data)}`);
    }
  };
  if ($('setQualityCustomPx')) {
    $('setQualityCustomPx').onchange = (e) => {
      const cpx = Math.max(512, Math.min(8192, Number(e.target.value) || 2200));
      e.target.value = String(cpx);
      settings.update({ quality: 'custom', customPreviewPx: cpx });
      engine.syncBitmaps(store.project, String(cpx));
      showToast(`自定义画布预览精度已更新为 ${cpx}px`);
    };
  }
  if ($('btnCheckUpdateManual')) {
    $('btnCheckUpdateManual').onclick = () => window.__lcCheckAppUpdate?.({ manual: true });
  }
  $('setCheckerSelect').onchange = (e) => settings.update({ checkerSize: Number(e.target.value) });
  $('setPixelated').onchange = (e) => settings.update({ pixelated: e.target.checked });
  $('setReducedMotion').onchange = (e) => settings.update({ reducedMotion: e.target.checked });
  $('setWheelCursor').onchange = (e) => settings.update({ wheelZoomToCursor: e.target.checked });
  $('setInvertWheel').onchange = (e) => settings.update({ invertWheelZoom: e.target.checked });
  $('setSpaceAction').onchange = (e) => settings.update({ spaceAction: e.target.value });
  $('setNudgeStep').onchange = (e) => settings.update({ nudgeStep: Math.max(1, Number(e.target.value) || 1) });
  $('setNudgeFast').onchange = (e) => settings.update({ nudgeFastStep: Math.max(2, Number(e.target.value) || 10) });
  $('setTransformHud').onchange = (e) => settings.update({ showTransformHud: e.target.checked });
  $('setShowcaseSpeed').onchange = (e) => {
    const ms = Math.max(150, Math.min(5000, Number(e.target.value) || 700));
    settings.update({ showcaseIntervalMs: ms });
    syncShowcaseSpeedControls();
  };
  $('setPreDeliveryGate').onchange = (e) => {
    settings.update({ preDeliveryGate: !!e.target.checked });
    showToast(e.target.checked ? '已开启交付前 4 步检查门禁' : '已关闭交付前检查门禁（导出 PSD 将直接下载）');
  };

  // PS 风格顶部主菜单栏 & 主页（Home Screen）交互
  $('btnGoHome').onclick = () => {
    if ($('homeScreen').hidden) openHomeScreen();
    else closeHomeScreen();
  };
  $('btnHomeBackEditor').onclick = async () => {
    if (!store.projectId || !(store.projects || []).length) {
      try {
        await ensureSandboxProjectReady();
        closeHomeScreen();
        showToast('当前还没有工程，已自动为你载入内置 6 层互动体验工程！');
      } catch (err) {
        $('newProjModal').hidden = false;
      }
      return;
    }
    closeHomeScreen();
  };
  $('btnHomeNewProj').onclick = () => { closeHomeScreen(); $('newProjModal').hidden = false; };
  $('homeCardNewImg').onclick = () => { closeHomeScreen(); $('newProjModal').hidden = false; };
  const openImportPsdModal = () => { closeAllMenus(); $('importPsdModal').hidden = false; };
  $('btnHomeImportPsd').onclick = openImportPsdModal;
  $('homeCardImportPsd').onclick = openImportPsdModal;
  $('btnCloseImportPsd').onclick = () => { $('importPsdModal').hidden = true; };
  $('importPsdModal').onclick = (e) => { if (e.target.id === 'importPsdModal') $('importPsdModal').hidden = true; };
  $('btnHomeOpenQc').onclick = () => startQcGate('showcase');
  $('homeCardQcGate').onclick = () => startQcGate('showcase');
  $('btnHomeSettings').onclick = () => { openSettingsModal('appearance'); refreshStorageAndAbout(); };

  document.querySelectorAll('[data-home-filter]').forEach((b) => {
    b.onclick = () => {
      homeFilter = b.dataset.homeFilter;
      document.querySelectorAll('[data-home-filter]').forEach((x) => x.classList.toggle('active', x === b));
      renderHomeGrid();
    };
  });

  // 导入已有 PSD 表单提交
  $('importPsdForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = $('importPsdFile').files?.[0];
    if (!f) { showToast('请选择 .psd 文件'); return; }
    const fd = new FormData();
    fd.append('psd', f);
    fd.append('title', $('importPsdTitle').value.trim());
    const btn = $('btnImportPsdSubmit');
    btn.disabled = true;
    btn.textContent = '正在解析 PSD 图层与文件夹...';
    try {
      const res = await API.importPsd(fd);
      if (!res.ok) throw new Error(res.error || 'PSD 导入失败');
      $('importPsdModal').hidden = true;
      $('importPsdForm').reset();
      closeHomeScreen();
      await loadProjectsList(res.project_id);
      store.projectId = res.project_id;
      $('projectSelect').value = res.project_id;
      localStorage.setItem('lc_last_project_id', res.project_id);
      store.project = null;
      store.versionToken = null;
      await loadProject({ isRefresh: false, fit: true });
      showToast(`已导入 PSD「${res.title}」（${res.folders_imported} 组 / ${res.layers_imported} 层）`);
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '解析 PSD 并打开编辑';
    }
  };

  // 顶部下拉菜单展开与命令派发
  document.querySelectorAll('.menu-trigger').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const item = btn.closest('.menu-item');
      const panel = item.querySelector('.menu-dropdown');
      const wasOpen = item.classList.contains('open');
      closeAllMenus();
      if (!wasOpen) {
        item.classList.add('open');
        panel.hidden = false;
      }
    };
  });
  window.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.app-menubar')) closeAllMenus();
  });
  document.querySelectorAll('[data-menu-act]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.menuAct;
      closeAllMenus();
      switch (act) {
        case 'new_project': closeHomeScreen(); $('newProjModal').hidden = false; break;
        case 'import_psd': openImportPsdModal(); break;
        case 'export_psd': window.__lcTriggerExportPsd?.(); break;
        case 'export_zip': window.__lcTriggerExportZip?.(); break;
        case 'go_home': openHomeScreen(); break;
        case 'undo': $('btnUndo').click(); break;
        case 'redo': $('btnRedo').click(); break;
        case 'open_settings': openSettingsModal('appearance'); break;
        case 'open_planner': closeHomeScreen(); openPlannerModal(); break;
        case 'open_split_run': closeHomeScreen(); window.__lcOpenSplitRun?.(); break;
        case 'new_layer': closeHomeScreen(); openNewLayerModal(); break;
        case 'copy_ai_prompt': closeHomeScreen(); copyAiContractPrompt(); break;
        case 'show_all': closeHomeScreen(); showAllLayers(treeCallbacks); break;
        case 'hide_all': closeHomeScreen(); hideAllLayers(treeCallbacks); break;
        case 'auto_sort': closeHomeScreen(); $('btnAutoSort').click(); break;
        case 'tool_pen': closeHomeScreen(); setTool('pen'); break;
        case 'tool_wand': closeHomeScreen(); setTool('wand'); break;
        case 'antialias': closeHomeScreen(); $('btnAntialiasLayer')?.click(); break;
        case 'focus_redraw': closeHomeScreen(); $('redrawPromptInput')?.focus(); break;
        case 'start_qc_gate': startQcGate('showcase'); break;
        case 'toggle_showcase': closeHomeScreen(); $('btnStartShowcase').click(); break;
        case 'start_peel_showcase': closeHomeScreen(); startShowcase({ mode: 'peel' }); break;
        case 'start_patrol_showcase': closeHomeScreen(); startShowcase({ mode: 'patrol' }); break;
        case 'toggle_live_shake': closeHomeScreen(); toggleLiveShake(); break;
        case 'toggle_overlap_heatmap': closeHomeScreen(); toggleOverlapHeatmap(); break;
        case 'toggle_view_3d': closeHomeScreen(); toggleView3d(); break;
        case 'cycle_test_bg': closeHomeScreen(); cycleTestBackdrop({ toast: true }); break;
        case 'toggle_side_compare': closeHomeScreen(); $('btnSideCompare').click(); break;
        case 'toggle_qc_gate_setting': {
          const next = settings.data.preDeliveryGate === false;
          settings.update({ preDeliveryGate: next });
          showToast(next ? '已开启交付前 4 步检查门禁' : '已关闭交付前检查门禁');
          break;
        }
        case 'zoom_fit': closeHomeScreen(); engine.fitToViewport(48); break;
        case 'zoom_100': closeHomeScreen(); engine.setZoom(1.0); break;
        case 'flip_x': closeHomeScreen(); store.flipX = !store.flipX; syncToolbarStates(); engine.requestRender(); break;
        case 'cycle_theme': window.__lcCycleStudioTheme?.(); break;
        case 'open_api': window.open('/api/v1/docs', '_blank'); break;
        case 'open_keymaps': openSettingsModal('keybindings'); break;
      }
    };
  });

  // 交付前 4 步全检向导 HUD 绑定
  $('btnQcAutoScan').onclick = runQcAutoScan;
  $('btnQcFixAll').onclick = () => runQcAutoFix([...store.qcIssues]);
  $('btnQcClearBoxes').onclick = () => {
    store.qcIssues = [];
    store.activeQcIssueId = null;
    $('qcIssuesDrawer').hidden = true;
    syncToolbarStates();
    engine?.requestRender();
  };
  document.querySelectorAll('.qc-step-btn').forEach((b) => {
    b.onclick = () => {
      qcGate.step = b.dataset.qcStep;
      applyQcGateView();
    };
  });
  $('btnQcPrev').onclick = () => {
    if (!qcGate.layers.length) return;
    qcGate.idx = (qcGate.idx - 1 + qcGate.layers.length) % qcGate.layers.length;
    applyQcGateView();
  };
  $('btnQcNext').onclick = () => {
    if (!qcGate.layers.length) return;
    qcGate.idx = (qcGate.idx + 1) % qcGate.layers.length;
    applyQcGateView();
  };
  $('btnQcBgCycle').onclick = () => {
    qcGate.bgIdx = (qcGate.bgIdx + 1) % qcGate.bgModes.length;
    applyQcGateView();
  };
  $('btnQcPassLayer').onclick = async () => {
    await submitReview('approved');
    if (qcGate.idx < qcGate.layers.length - 1) {
      qcGate.idx += 1;
      applyQcGateView();
    } else {
      showToast('本步最后一层已通过！可切换下一步检查或直接导出 PSD');
    }
  };
  $('btnQcRejectLayer').onclick = async () => {
    const cur = qcGate.layers[qcGate.idx];
    if (!cur) return;
    const reason = await appPrompt(`请填写「${cur.name}」的打回重修原因（如：边缘锯齿 / 底层穿帮 / 纹理失真）：`, $('reviewNoteInput').value || '', {
      title: '打回重修备注',
      okText: '提交打回',
    });
    if (reason === null) return;
    $('reviewNoteInput').value = reason.trim() || `交付前全检（${qcGate.step}）发现异常，打回重修`;
    await submitReview('rework');
  };
  $('btnQcFinishExport').onclick = () => {
    stopQcGate();
    doExportPsdNow();
  };
  $('btnQcClose').onclick = stopQcGate;

  // 部件重绘 + 历史版本刷新
  $('btnRefreshVersions').onclick = () => {
    if (store.selectedId) loadLayerVersions(store.selectedId);
  };
  $('btnRunRedraw').onclick = async () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.kind === 'folder' || node.is_original || !node.exists) return;
    const mode = $('redrawModeSel').value || 'queue_banana3';
    const prompt = $('redrawPromptInput').value.trim();
    const keep_alpha = !!$('redrawKeepAlphaChk').checked;
    const btn = $('btnRunRedraw');
    btn.disabled = true;
    btn.textContent = mode === 'enhance_local' ? '正在精修纹理并备份...' : '正在备份并派单 Banana3...';
    try {
      const res = await API.redrawLayer(store.projectId, node.id, { mode, prompt, keep_alpha, strength: 0.6 });
      if (!res.ok) throw new Error(res.error || '操作失败');
      await loadProject({ isRefresh: false });
      await loadLayerVersions(node.id);
      showToast(
        mode === 'enhance_local'
          ? `已完成局部纹理精修（旧版已备份，不满意可随时一键回退）`
          : `已备份旧版并派单 Banana3 重绘「${node.name}」（重绘变差可一键回退）`
      );
    } catch (err) {
      showToast(`重绘失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '发起部件重绘（自动备份旧版）';
    }
  };

  // 小眼睛右键菜单全局点击自动收起
  window.addEventListener('pointerdown', (e) => {
    const menu = $('eyeContextMenu');
    if (menu && !menu.hidden && !menu.contains(e.target)) {
      closeEyeContextMenu();
    }
  });
  window.addEventListener('blur', closeEyeContextMenu);
  $('layerTree').addEventListener('scroll', closeEyeContextMenu, { passive: true });

  // 自动分层展示播放器事件绑定（点击顶部「分层展示」按钮为纯开/关切换：开=展示，再点=无损退出不改图层）
  $('btnStartShowcase').onclick = () => {
    if (showcase.active) {
      stopShowcase({ restore: true });
    } else {
      startShowcase();
    }
  };
  $('btnShowcasePlayPause').onclick = () => toggleShowcasePlayPause();
  $('btnShowcasePrev').onclick = () => {
    pauseShowcase();
    applyShowcaseStep(showcase.step - 1);
  };
  $('btnShowcaseNext').onclick = () => {
    pauseShowcase();
    applyShowcaseStep(showcase.step + 1);
  };
  $('btnShowcaseReplay').onclick = () => {
    startShowcase({ mode: showcase.mode });
  };
  $('showcaseModeSel').onchange = (e) => {
    const nextMode = e.target.value || 'stack';
    showcase.mode = nextMode;
    showcase.queue = getShowcaseQueue(nextMode);
    applyShowcaseStep(0, { scrollTree: false });
    if (showcase.playing) scheduleNextShowcaseTick(true);
    const labelMap = { stack: '正向逐层打开', peel: '反向剥洋葱（逐层关闭）', patrol: '「独显→关眼」双拍巡检', solo: '单层依次独显' };
    showToast(`已切换展示模式：${labelMap[nextMode] || nextMode}`);
  };
  $('btnShowcaseBgFlash').onclick = () => {
    showcase.bgFlash = !showcase.bgFlash;
    syncShowcaseHud();
    syncBgFlashLoop();
    showToast(showcase.bgFlash ? '已开启三底自动快闪（黑/白/绿/棋盘格）' : '已关闭三底自动快闪（可随时按 G 手动切换）');
  };
  $('btnShowcaseReject').onclick = async () => {
    pauseShowcase();
    const cur = getShowcaseCurrentLayer(showcase.step);
    if (!cur) {
      showToast('当前停留在起点帧，请先进入具体图层再标记返工');
      return;
    }
    store.selectedId = cur.id;
    syncInspector(true);
    const reason = await appPrompt(`请填写「${cur.name}」的返工原因（如：发梢白边 / 关眼留残影 / 漏拆发片）：`, $('reviewNoteInput').value || '', {
      title: '标记返工备注',
      okText: '确认返工',
    });
    if (reason === null) return;
    $('reviewNoteInput').value = reason.trim() || `巡检模式（${showcase.mode}）发现异常，打回返工`;
    await submitReview('rework');
  };
  $('btnShowcaseRecord').onclick = () => startShowcaseRecording();

  // 微动穿帮巡检 HUD 绑定
  $('btnLiveShake').onclick = toggleLiveShake;
  $('btnShakeModeAll').onclick = () => {
    store.liveShakeMode = 'all';
    syncShakeHud();
  };
  $('btnShakeModeSel').onclick = () => {
    store.liveShakeMode = 'selected';
    syncShakeHud();
  };
  $('shakeAmpSlider').oninput = (e) => {
    store.liveShakeAmp = Number(e.target.value) || 18;
    syncShakeHud();
  };
  $('btnShakeClose').onclick = () => stopLiveShake();

  // 相邻层重复纹理透视镜 HUD 绑定
  $('btnOverlapHeatmap').onclick = () => toggleOverlapHeatmap();
  $('btnOverlapModeSel').onclick = () => {
    store.overlapMode = 'selected_vs_below';
    syncOverlapHud();
    scheduleOverlapRecompute();
  };
  $('btnOverlapModeAll').onclick = () => {
    store.overlapMode = 'all_adjacent';
    syncOverlapHud();
    scheduleOverlapRecompute();
  };
  $('btnOverlapRecalc').onclick = () => {
    engine?.recomputeOverlapHeatmap();
    syncOverlapHud();
  };
  $('btnOverlapClose').onclick = () => toggleOverlapHeatmap(false);

  // 3D 景深爆炸展开视图 HUD 与真 3D 鼠标拖拽旋转绑定（单一写入源，零闪烁）
  $('btnView3d').onclick = () => toggleView3d();
  $('btnView3dClose').onclick = () => toggleView3d(false);
  $('btnView3dReset').onclick = () => {
    store.view3dRotY = -34;
    store.view3dRotX = 16;
    store.view3dScale = 0.78;
    store.view3dGap = 34;
    store.view3dPlateOpacity = 0;
    store.view3dSlice = 0;
    store.view3dParallax = false;
    store.view3dDof = false;
    store.view3dMotion = false;
    stopView3dLoop();
    syncView3dHud();
    syncView3dCards(false);
  };
  $('btnView3dPeel').onclick = () => {
    startShowcase({ mode: 'peel' });
  };
  $('view3dGapSlider').oninput = (e) => {
    store.view3dGap = Number(e.target.value) || 0;
    syncView3dHud();
    scheduleView3dFrame(true);
  };
  $('view3dOpacitySlider')?.addEventListener('input', (e) => {
    store.view3dPlateOpacity = Number(e.target.value) || 0;
    syncView3dHud();
  });
  $('view3dSliceSlider')?.addEventListener('input', (e) => {
    store.view3dSlice = Number(e.target.value) || 0;
    syncView3dHud();
    syncView3dCards(false);
  });
  $('btnView3dMoveUp')?.addEventListener('click', async () => {
    await moveSelectedLayerZOrder(-1);
    if (store.view3d) syncView3dCards(true);
  });
  $('btnView3dMoveDown')?.addEventListener('click', async () => {
    await moveSelectedLayerZOrder(1);
    if (store.view3d) syncView3dCards(true);
  });
  $('btnView3dParallax')?.addEventListener('click', () => {
    store.view3dParallax = !store.view3dParallax;
    if (store.view3dParallax) {
      store.view3dRotY = 0;
      store.view3dRotX = 0;
      store.view3dGap = Math.max(24, Number(store.view3dGap || 34));
    } else {
      view3dCtrl.parallaxTarget = { rx: 0, ry: 0 };
      view3dCtrl.parallaxCur = { rx: 0, ry: 0 };
    }
    syncView3dHud();
    scheduleView3dFrame(true);
    showToast(store.view3dParallax ? '已开启 2.5D 鼠标视差（轻晃鼠标感受真 3D 景深，退出自动停止）' : '已关闭 2.5D 鼠标视差');
  });
  $('btnView3dDof')?.addEventListener('click', () => {
    store.view3dDof = !store.view3dDof;
    syncView3dHud();
    syncView3dCards(false);
    showToast(store.view3dDof ? '已开启按需景深虚化（选中层清晰，远处层柔焦）' : '已关闭景深虚化（0 模糊开销）');
  });
  $('btnView3dMotion')?.addEventListener('click', () => {
    store.view3dMotion = !store.view3dMotion;
    syncView3dHud();
    scheduleView3dFrame(true);
    showToast(store.view3dMotion ? '已开启 3D 立体错相呼吸微动' : '已关闭 3D 立体呼吸');
  });
  const stage3d = $('stage3dOverlay');
  if (stage3d) {
    stage3d.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      view3dCtrl.dragging = true;
      view3dCtrl.lastX = ev.clientX;
      view3dCtrl.lastY = ev.clientY;
      stage3d.classList.add('is-dragging');
      stage3d.setPointerCapture?.(ev.pointerId);
    });
    stage3d.addEventListener('pointermove', (ev) => {
      if (store.view3dParallax && !view3dCtrl.dragging) {
        const r = stage3d.getBoundingClientRect();
        const nx = ((ev.clientX - r.left) / Math.max(1, r.width) - 0.5) * 2;
        const ny = ((ev.clientY - r.top) / Math.max(1, r.height) - 0.5) * 2;
        view3dCtrl.parallaxTarget.ry = nx * 18;
        view3dCtrl.parallaxTarget.rx = -ny * 12;
      }
      if (!view3dCtrl.dragging) return;
      const dx = ev.clientX - view3dCtrl.lastX;
      const dy = ev.clientY - view3dCtrl.lastY;
      view3dCtrl.lastX = ev.clientX;
      view3dCtrl.lastY = ev.clientY;
      store.view3dRotY = Math.max(-88, Math.min(88, Number(store.view3dRotY || 0) + dx * 0.42));
      store.view3dRotX = Math.max(-75, Math.min(75, Number(store.view3dRotX || 0) - dy * 0.35));
      scheduleView3dFrame(false);
    });
    const end3dDrag = () => {
      view3dCtrl.dragging = false;
      stage3d.classList.remove('is-dragging');
    };
    stage3d.addEventListener('pointerup', end3dDrag);
    stage3d.addEventListener('pointercancel', end3dDrag);
    stage3d.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.08 : 0.92;
      store.view3dScale = Math.max(0.32, Math.min(2.4, Number(store.view3dScale || 0.78) * factor));
      scheduleView3dFrame(false);
    }, { passive: false });
  }
  $('btnView3dPoster')?.addEventListener('click', async () => {
    const layers = collectVisible3dExportLayers();
    if (!layers.length) {
      showToast('当前没有可见的已加载图层可供生成爆炸图');
      return;
    }
    const btn = $('btnView3dPoster');
    btn.disabled = true;
    btn.textContent = '渲染中...';
    try {
      const safeName = (store.project?.title || store.projectId || 'LayerCraft').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 32);
      await export3dExplodedPoster({
        layers,
        cw: store.project.canvas_width || 1920,
        ch: store.project.canvas_height || 1080,
        rotY: store.view3dRotY ?? -34,
        rotX: store.view3dRotX ?? 14,
        gap: Number(store.view3dGap ?? 34),
        plateAlpha: Number(store.view3dPlateOpacity || 0) / 100,
        slice: Number(store.view3dSlice || 0),
        dof: !!store.view3dDof,
        selectedId: store.selectedId,
        title: store.project?.title || store.projectId,
        filenameBase: safeName,
      });
      showToast('已导出 2560×1440 高清「3D 爆炸分解图」PNG 海报！');
    } catch (err) {
      showToast(`导出爆炸图失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '导爆炸图';
    }
  });
  $('btnView3dVideo')?.addEventListener('click', async () => {
    const layers = collectVisible3dExportLayers();
    if (!layers.length) {
      showToast('当前没有可见的已加载图层可供录制视频');
      return;
    }
    const btn = $('btnView3dVideo');
    btn.disabled = true;
    try {
      const safeName = (store.project?.title || store.projectId || 'LayerCraft').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 32);
      showToast('开始录制 6 秒电影级 3D 拆图展示视频（1080p 30fps），请稍候...');
      await record3dCinemaVideo({
        layers,
        cw: store.project.canvas_width || 1920,
        ch: store.project.canvas_height || 1080,
        gap: Number(store.view3dGap || 34),
        plateAlpha: Number(store.view3dPlateOpacity || 0) / 100,
        title: store.project?.title || store.projectId,
        filenameBase: safeName,
        onProgress: (pct) => {
          btn.textContent = `录制 ${pct}%`;
        },
      });
      showToast('6 秒电影级 3D 炫技展示视频已自动下载 (.webm)！');
    } catch (err) {
      showToast(`录制 3D 视频失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '录6s视频';
    }
  });
  const toggleSideCompare = () => {
    const next = !store.sideCompare;
    if (next) {
      if (store.view3d) toggleView3d(false);
      if (store.overlapHeatmap) toggleOverlapHeatmap(false);
      if (store.viewMode === 'wipe') store.viewMode = 'onion';
    }
    store.sideCompare = next;
    engine?.fitToViewport(store.sideCompare ? 40 : 48);
    syncToolbarStates();
    syncShowcaseHud();
    showToast(store.sideCompare ? '已开启左右同步「并排原画比对」（带同步准星）' : '已切回单栏画布视图');
  };
  $('btnSideCompare').onclick = toggleSideCompare;
  $('btnShowcaseCompare').onclick = toggleSideCompare;
  $('showcaseStepSlider').oninput = (e) => {
    pauseShowcase();
    applyShowcaseStep(Number(e.target.value));
  };
  const updateShowcaseSpeedLive = (ms) => {
    const clamped = Math.max(150, Math.min(3000, Math.round(ms / 50) * 50));
    settings.update({ showcaseIntervalMs: clamped });
    syncShowcaseSpeedControls();
    if (showcase.active && showcase.playing) {
      scheduleNextShowcaseTick(false);
    }
  };
  $('showcaseSpeedSlider').oninput = (e) => {
    updateShowcaseSpeedLive(Number(e.target.value));
  };
  $('showcaseSpeedPreset').onchange = (e) => {
    if (e.target.value !== 'custom') {
      updateShowcaseSpeedLive(Number(e.target.value));
    }
  };
  $('btnShowcaseRestore').onclick = () => stopShowcase({ restore: true });

  $('setKeymapPreset').onchange = async (e) => {
    await settings.applyPreset(e.target.value);
    renderSettingsModal();
    showToast(`已切换键位方案：${KEYMAP_PRESETS[e.target.value]?.label || e.target.value}`);
  };
  $('keymapList').onclick = (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    recordingActionId = btn.dataset.act;
    renderSettingsModal();
  };
  if ($('btnNavBack')) $('btnNavBack').onclick = () => navigateHistory(-1);
  if ($('btnNavForward')) $('btnNavForward').onclick = () => navigateHistory(1);
  if ($('btnHomeReturnTop')) {
    $('btnHomeReturnTop').onclick = () => $('btnHomeBackEditor')?.click();
  }

  $('btnSaveApiSettings').onclick = async () => {
    const provider = $('setApiProvider').value;
    const apiKey = ($('setApiKey')?.value || '').trim();
    const endpoint = $('setApiEndpoint').value.trim();
    await settings.update({
      api: {
        provider,
        model: $('setApiModel').value.trim(),
        planModel: ($('setApiPlanModel')?.value || '').trim(),
        apiKey,
        endpoint,
        webhookUrl: $('setApiWebhook').value.trim(),
        autoWatchRework: true,
      },
    });
    const out = $('apiTestResult');
    if (provider !== 'gemini' && apiKey.startsWith('sk-') && !endpoint) {
      if (out) {
        out.style.color = 'var(--warn)';
        out.textContent = '⚠️ 已保存，但提示：「API 接口地址 (Base URL)」为空，系统会默认请求 OpenAI 官方；如果你使用的是国内中转站/聚合平台，请补填带 /v1 的接口地址并点「测试 API 连通性」！';
      }
      showToast('已保存（⚠️ 用中转站 Key 请务必补填 Base URL，否则会报 401）');
    } else {
      showToast('API 与模型配置已加密保存至本机');
    }
  };
  // 统一的中转站可用模型一键点选面板（复用于：设置页 / 新手向导 / AI 自动拆层弹窗，彻底消灭假绿灯！）
  const escapeModelHtml = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const renderApiModelPicker = (res, opts) => {
    const {
      msgEl,
      pickerEl,
      providerEl,
      modelEl,
      planModelEl = null,
      retestFn = null,
    } = opts || {};
    const hasWarn = Boolean(res?.warning || res?.model_found === false || res?.suggested_provider);
    if (msgEl) {
      msgEl.style.color = hasWarn ? 'var(--warn)' : 'var(--ok)';
      msgEl.textContent = `${hasWarn ? '⚠️' : '✅'} ${res?.message || '连接成功'}`;
    }
    if (!pickerEl) return;
    const allModels = Array.isArray(res?.models) ? res.models : [];
    const imgModels = Array.isArray(res?.image_models) ? res.image_models : [];
    const visModels = Array.isArray(res?.vision_models) ? res.vision_models : [];
    const sugProv = res?.suggested_provider || '';

    if (!allModels.length && !sugProv) {
      pickerEl.hidden = true;
      pickerEl.innerHTML = '';
      return;
    }

    pickerEl.hidden = false;
    pickerEl.classList.toggle('is-warn', hasWarn);

    const buildBody = (filterText = '') => {
      const q = filterText.trim().toLowerCase();
      const curModel = (modelEl?.value || '').trim().toLowerCase();
      const curPlan = (planModelEl?.value || '').trim().toLowerCase();
      const filt = (arr) => (q ? arr.filter((m) => m.toLowerCase().includes(q)) : arr);

      const fImg = filt(imgModels);
      const imgSet = new Set(imgModels);
      const fOther = filt(allModels.filter((m) => !imgSet.has(m)));

      let html = '';
      if (sugProv) {
        const sugLabel = sugProv === 'openai' ? 'OpenAI 兼容协议' : 'Google Gemini 原生协议';
        html += `<div class="api-mp-switch-bar">
          <span>💡 探测到该中转站在 <b>${sugLabel}</b> 下可用，推荐直接切换协议：</span>
          <button type="button" class="btn primary-soft" data-mp-switch="${sugProv}" style="height:26px;padding:0 10px;font-size:11.5px">🔄 切到 ${sugLabel}</button>
        </div>`;
      }

      html += `<div class="api-mp-head">
        <span class="api-mp-title">📋 该中转站实测可用模型（共 ${allModels.length} 个 · 点击即填入生图模型）</span>
        ${allModels.length > 10 ? `<input type="text" class="api-mp-search" placeholder="筛选模型名..." value="${escapeModelHtml(filterText)}" />` : ''}
      </div>`;

      if (fImg.length) {
        html += `<div><div class="api-mp-group-label">🎨 识别到的生图 / 拆层推荐模型（点击设为生图模型）</div><div class="api-mp-chips">`;
        for (const m of fImg) {
          const act = m.toLowerCase() === curModel ? ' is-active' : '';
          html += `<button type="button" class="api-model-chip is-img${act}" data-mp-pick-img="${escapeModelHtml(m)}" title="点击设为生图拆层模型">🎨 ${escapeModelHtml(m)}</button>`;
        }
        html += `</div></div>`;
      } else if (!q) {
        html += `<div style="color:var(--warn);font-size:11.5px">⚠️ 该分组下未识别到带 image / banana / flux / gpt-image 关键字的生图模型；如拆图报错，请确认中转站令牌分组是否包含画图渠道，或点击下方对应生图别名。</div>`;
      }

      if (fOther.length) {
        const label = planModelEl
          ? '🧠 其余可用模型（左键填入生图模型 · 右键填入「看图规划模型」）'
          : '📦 其余可用模型（点击填入）';
        html += `<div><div class="api-mp-group-label">${label}</div><div class="api-mp-chips">`;
        for (const m of fOther) {
          const act = m.toLowerCase() === curModel ? ' is-active' : '';
          const planTag = (planModelEl && m.toLowerCase() === curPlan) ? ' · 规划' : '';
          html += `<button type="button" class="api-model-chip${act}" data-mp-pick-img="${escapeModelHtml(m)}" data-mp-pick-plan="${escapeModelHtml(m)}" title="左键设生图模型${planModelEl ? ' / 右键设规划模型' : ''}">${escapeModelHtml(m)}${planTag}</button>`;
        }
        html += `</div></div>`;
      }

      pickerEl.innerHTML = html;

      const searchEl = pickerEl.querySelector('.api-mp-search');
      if (searchEl) {
        searchEl.oninput = () => {
          const pos = searchEl.selectionStart || searchEl.value.length;
          buildBody(searchEl.value);
          const nextIn = pickerEl.querySelector('.api-mp-search');
          if (nextIn) { nextIn.focus(); nextIn.setSelectionRange(pos, pos); }
        };
      }

      const swBtn = pickerEl.querySelector('[data-mp-switch]');
      if (swBtn && providerEl) {
        swBtn.onclick = () => {
          providerEl.value = swBtn.dataset.mpSwitch;
          showToast(`已切换协议为 ${swBtn.dataset.mpSwitch === 'openai' ? 'OpenAI 兼容协议' : 'Gemini 原生协议'}，正在重新校验...`);
          if (typeof retestFn === 'function') retestFn();
        };
      }

      pickerEl.querySelectorAll('[data-mp-pick-img]').forEach((chip) => {
        chip.onclick = () => {
          const m = chip.dataset.mpPickImg;
          if (modelEl) modelEl.value = m;
          // 如果未填规划模型且存在推荐视觉模型，顺手贴心自动回填
          if (planModelEl && !planModelEl.value.trim() && res?.recommended_plan_model) {
            planModelEl.value = res.recommended_plan_model;
          }
          if (msgEl) {
            msgEl.style.color = 'var(--ok)';
            msgEl.textContent = `✅ 已选中该站真实模型「${m}」（点击保存或开始拆层即可生效）`;
          }
          pickerEl.classList.remove('is-warn');
          showToast(`已填入生图模型：${m}`);
          buildBody(pickerEl.querySelector('.api-mp-search')?.value || '');
        };
        if (planModelEl) {
          chip.oncontextmenu = (ev) => {
            ev.preventDefault();
            const m = chip.dataset.mpPickPlan || chip.dataset.mpPickImg;
            planModelEl.value = m;
            showToast(`已填入看图规划模型：${m}`);
            buildBody(pickerEl.querySelector('.api-mp-search')?.value || '');
          };
        }
      });
    };

    buildBody('');
  };

  if ($('btnTestApiSettings')) {
    const runSettingsApiTest = async () => {
      const btn = $('btnTestApiSettings');
      const out = $('apiTestResult');
      btn.disabled = true;
      btn.textContent = '拉取模型中...';
      if (out) { out.style.color = 'var(--text-2)'; out.textContent = '正在探测接口并拉取该中转站真实可用模型列表...'; }
      try {
        const res = await API.testApi({
          provider: $('setApiProvider').value,
          model: $('setApiModel').value.trim(),
          apiKey: ($('setApiKey')?.value || '').trim(),
          endpoint: $('setApiEndpoint').value.trim(),
        });
        if (!res.ok) throw new Error(res.error || '连接失败');
        renderApiModelPicker(res, {
          msgEl: out,
          pickerEl: $('apiModelsPicker'),
          providerEl: $('setApiProvider'),
          modelEl: $('setApiModel'),
          planModelEl: $('setApiPlanModel'),
          retestFn: runSettingsApiTest,
        });
        showToast(res.warning ? '接口已通，但模型名不匹配——请在下方一键点选！' : res.message);
      } catch (err) {
        if (out) {
          out.style.color = 'var(--bad)';
          out.textContent = `❌ 测试失败：${err.message}`;
        }
        if ($('apiModelsPicker')) $('apiModelsPicker').hidden = true;
        showToast(`API 测试失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '🔌 测试并拉取可用模型';
      }
    };
    $('btnTestApiSettings').onclick = runSettingsApiTest;
  }
  $('btnResetSettings').onclick = async () => {
    await settings.resetAll();
    renderSettingsModal();
    showToast('已恢复默认软件设置');
  };

  // 新建工程弹窗：实时本地分辨率预检（超限等比缩放，偏小提示且绝不强行放大！）
  let pendingNewProjDim = null;
  const updateNewProjResCheck = () => {
    const box = $('newProjResCheck');
    if (!box) return;
    if (!pendingNewProjDim) {
      box.hidden = true;
      return;
    }
    const { w, h } = pendingNewProjDim;
    const maxPx = Number($('newProjMaxPxSel')?.value || 0);
    const longSide = Math.max(w, h);
    box.hidden = false;
    box.className = 'res-check-box';
    if (maxPx <= 0 || longSide === maxPx) {
      box.classList.add('ok');
      box.textContent = `✅ 原图尺寸 ${w}×${h} · 将 100% 保留原像素导入`;
    } else if (longSide > maxPx) {
      const sc = maxPx / longSide;
      const nw = Math.round(w * sc);
      const nh = Math.round(h * sc);
      box.classList.add('scale');
      box.textContent = `📐 原图 ${w}×${h} 超出当前设定上限 (${maxPx}px)，导入时将高质量等比缩放至 ${nw}×${nh}`;
    } else {
      box.classList.add('warn');
      box.textContent = `⚠️ 提示：当前原图仅 ${w}×${h}，低于你设定的目标上限 (${maxPx}px)。我们将严格保留原像素绝不强行放大，建议换更高清原图以保发丝细节。`;
    }
  };
  if ($('newProjFile')) {
    $('newProjFile').onchange = (e) => {
      const f = e.target.files?.[0];
      pendingNewProjDim = null;
      if (!f) { updateNewProjResCheck(); return; }
      const url = URL.createObjectURL(f);
      const im = new Image();
      im.onload = () => {
        pendingNewProjDim = { w: im.naturalWidth, h: im.naturalHeight };
        URL.revokeObjectURL(url);
        updateNewProjResCheck();
      };
      im.onerror = () => URL.revokeObjectURL(url);
      im.src = url;
    };
  }
  if ($('newProjMaxPxSel')) $('newProjMaxPxSel').onchange = updateNewProjResCheck;

  const openNewProjModal = () => {
    if ($('newProjMaxPxSel')) $('newProjMaxPxSel').value = String(settings.data.maxImportPixels ?? 3840);
    pendingNewProjDim = null;
    updateNewProjResCheck();
    $('newProjModal').hidden = false;
  };
  $('btnNewProject').onclick = openNewProjModal;
  $('btnCloseNewProj').onclick = () => { $('newProjModal').hidden = true; };
  $('newProjModal').onclick = (e) => { if (e.target.id === 'newProjModal') $('newProjModal').hidden = true; };
  $('newProjForm').onsubmit = async (e) => {
    e.preventDefault();
    const file = $('newProjFile').files?.[0];
    if (!file) { showToast('请先选择一张原图 PNG/JPG'); return; }
    const fd = new FormData();
    fd.append('image', file);
    fd.append('title', $('newProjTitle').value.trim() || file.name.replace(/\.[^.]+$/, ''));
    fd.append('project_id', $('newProjSlug').value.trim());
    fd.append('max_import_pixels', String($('newProjMaxPxSel')?.value ?? settings.data.maxImportPixels ?? 3840));
    $('btnCreateProjSubmit').disabled = true;
    try {
      const res = await API.createProject(fd);
      if (!res.ok) throw new Error(res.error || '创建失败');
      $('newProjModal').hidden = true;
      $('newProjForm').reset();
      pendingNewProjDim = null;
      updateNewProjResCheck();
      await loadProjectsList(res.project_id);
      store.project = null;
      store.versionToken = null;
      await loadProject({ isRefresh: false, fit: true });
      syncEmptyProjectGuide();
      window.__lcShowNewProjRouteModal?.({
        title: res.title || res.project_id,
        width: store.project?.canvas_width || 0,
        height: store.project?.canvas_height || 0,
        notice: res.resolution_notice?.message || '',
      });
    } catch (err) {
      showToast(`创建失败：${err.message}`);
    } finally {
      $('btnCreateProjSubmit').disabled = false;
    }
  };

  // 黄金视觉中心核心行动坞按钮绑定（AI 助手 / 验收 / 交付全检 / 分层展示 / 导出 PSD）
  const aiChatHistory = [];
  let aiChatPendingImages = [];

  function setAiChatOpen(open, opts = {}) {
    if (open) {
      switchRightTab('ai', { expand: true });
      if (opts.includeOriginal && $('aiChatIncOrig')) $('aiChatIncOrig').checked = true;
      if (opts.prefill && $('aiChatInput') && !$('aiChatInput').value.trim()) {
        $('aiChatInput').value = opts.prefill;
      }
      setTimeout(() => $('aiChatInput')?.focus(), 80);
    } else if (store.rightPanelTab === 'ai') {
      switchRightTab('layers', { expand: false });
    }
  }
  window.__lcOpenAiChat = setAiChatOpen;

  function renderAiChatAttachments() {
    const bar = $('aiChatAttachBar');
    if (!bar) return;
    bar.hidden = aiChatPendingImages.length === 0;
    bar.innerHTML = '';
    aiChatPendingImages.forEach((dataUrl, idx) => {
      const chip = document.createElement('div');
      chip.className = 'ai-attach-chip';
      const img = document.createElement('img');
      img.src = dataUrl;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.onclick = () => { aiChatPendingImages.splice(idx, 1); renderAiChatAttachments(); };
      chip.appendChild(img);
      chip.appendChild(del);
      bar.appendChild(chip);
    });
  }

  function addAiChatFiles(fileList) {
    for (const f of Array.from(fileList || [])) {
      if (!f.type.startsWith('image/')) continue;
      if (aiChatPendingImages.length >= 3) {
        showToast('单条消息最多附带 3 张参考图');
        break;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string' && aiChatPendingImages.length < 3) {
          aiChatPendingImages.push(reader.result);
          renderAiChatAttachments();
        }
      };
      reader.readAsDataURL(f);
    }
  }

  function executeSafeChatAction(act) {
    if (!act || !act.action) return;
    switch (act.action) {
      case 'run_qc_scan': runQcAutoScan(); break;
      case 'open_planner': openPlannerModal(); break;
      case 'start_ai_split': openSplitRunModal(); break;
      case 'antialias_layer': $('btnAntialiasLayer')?.click(); break;
      case 'switch_view_mode':
        if (['onion', 'wipe', 'black', 'white', 'green', 'checker'].includes(act.mode)) setViewMode(act.mode);
        break;
      case 'toggle_fx_anim': toggleFxAnimHud(true); break;
      case 'select_layer':
        if (act.layer_id && findNode(store.project?.tree || [], act.layer_id)) {
          store.selectedId = act.layer_id;
          treeCallbacks.onSelectChange();
          showToast(`已定位至图层：${act.layer_id}`);
        }
        break;
      default:
        showToast('已安全拦截未授权动作（仅允许当前拆图工程白名单操作）');
    }
  }

  function appendAiChatBubble(role, text, { images = [], safeActions = [] } = {}) {
    const list = $('aiChatMessages');
    if (!list) return null;
    const wrap = document.createElement('div');
    wrap.className = `chat-msg ${role === 'user' ? 'user' : 'assistant'}`;
    if (images.length > 0) {
      const row = document.createElement('div');
      row.className = 'chat-imgs-row';
      for (const u of images) {
        const im = document.createElement('img');
        im.src = u;
        row.appendChild(im);
      }
      wrap.appendChild(row);
    }
    const bub = document.createElement('div');
    bub.className = 'chat-bubble';
    // 严格使用 textContent 防 XSS，绝不执行模型输出的任何脚本或 HTML！
    bub.textContent = text;
    wrap.appendChild(bub);

    if (role === 'assistant' && safeActions.length > 0) {
      const actRow = document.createElement('div');
      actRow.className = 'chat-actions-row';
      for (const act of safeActions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn primary-soft';
        b.style.cssText = 'height:25px;padding:0 9px;font-size:11.5px';
        b.textContent = `▶ ${act.label || act.action}`;
        b.onclick = () => executeSafeChatAction(act);
        actRow.appendChild(b);
      }
      wrap.appendChild(actRow);
    }

    list.appendChild(wrap);
    list.scrollTop = list.scrollHeight;
    return bub;
  }

  async function sendAiChatMessage(forcedText = null) {
    const inp = $('aiChatInput');
    const text = (forcedText !== null ? forcedText : (inp?.value || '')).trim();
    const imgs = [...aiChatPendingImages];
    if (!text && imgs.length === 0) return;

    const btn = $('btnAiChatSend');
    if (btn) { btn.disabled = true; btn.textContent = '思考中...'; }
    if (inp && forcedText === null) inp.value = '';
    aiChatPendingImages = [];
    renderAiChatAttachments();

    appendAiChatBubble('user', text || '（已发送图片）', { images: imgs });
    const pendingBub = appendAiChatBubble('assistant', '正在结合当前工程与图片分析中...');

    try {
      const res = await API.aiChat(store.projectId || '_default', {
        message: text,
        images: imgs,
        selected_layer_id: store.selectedId || '',
        include_current_layer: !!$('aiChatIncLayer')?.checked,
        include_original: !!$('aiChatIncOrig')?.checked,
        history: aiChatHistory.slice(-8),
      });
      if (!res.ok) throw new Error(res.error || '请求失败');
      if (pendingBub) pendingBub.parentElement?.remove();
      const suffix = res.attached_images_count > 0 ? `\n\n[已附带 ${res.attached_images_count} 张图 · ${res.model} · ${res.latency_ms}ms]` : '';
      appendAiChatBubble('assistant', `${res.reply}${suffix}`, { safeActions: res.safe_actions || [] });
      aiChatHistory.push({ role: 'user', text }, { role: 'assistant', text: res.reply });
    } catch (err) {
      const msg = String(err.message || err);
      if (pendingBub) {
        pendingBub.textContent = `⚠️ ${msg}`;
        if (msg.includes('API') || msg.includes('401') || msg.includes('Base URL') || msg.includes('Key')) {
          const fixRow = document.createElement('div');
          fixRow.className = 'ai-chat-actions';
          const fixBtn = document.createElement('button');
          fixBtn.type = 'button';
          fixBtn.className = 'ai-chat-action-btn';
          fixBtn.textContent = '⚙️ 立刻打开 API 设置修正 Base URL / Key';
          fixBtn.onclick = () => openSettingsModal('api');
          fixRow.appendChild(fixBtn);
          pendingBub.appendChild(fixRow);
        }
      }
      if (msg.includes('API Key') || msg.includes('401')) {
        showToast('API 鉴权失败，点聊天框里的「⚙️ 立刻打开 API 设置」检查中转站 Base URL 与 Key');
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '发送'; }
    }
  }

  if ($('btnAiChatConfig')) $('btnAiChatConfig').onclick = () => openSettingsModal('api');
  if ($('btnAiChatClear')) {
    $('btnAiChatClear').onclick = () => {
      aiChatHistory.length = 0;
      if ($('aiChatMessages')) {
        $('aiChatMessages').innerHTML = '<div class="chat-msg assistant"><div class="chat-bubble">对话已清空。随时发文字或贴图继续沟通当前拆图工程！</div></div>';
      }
    };
  }
  if ($('btnAiChatPickImg')) $('btnAiChatPickImg').onclick = () => $('aiChatFileInput')?.click();
  if ($('aiChatFileInput')) {
    $('aiChatFileInput').onchange = (e) => { addAiChatFiles(e.target.files); e.target.value = ''; };
  }
  if ($('aiChatInput')) {
    $('aiChatInput').onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendAiChatMessage();
      }
    };
    $('aiChatInput').onpaste = (e) => {
      const items = e.clipboardData?.items || [];
      const files = [];
      for (const it of items) {
        if (it.type && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length) addAiChatFiles(files);
    };
  }
  if ($('btnAiChatSend')) $('btnAiChatSend').onclick = () => sendAiChatMessage();
  document.querySelectorAll('[data-chat-quick]').forEach((b) => {
    b.onclick = () => sendAiChatMessage(b.dataset.chatQuick);
  });

  // 4 步交互式新手初始化向导（支持首次打开自动弹出！）
  let swStep = 1;
  function syncSetupWizardCards() {
    const cfg = settings.data;
    document.querySelectorAll('[data-sw-theme]').forEach((b) => b.classList.toggle('active', b.dataset.swTheme === (cfg.theme || 'dark')));
    document.querySelectorAll('[data-sw-layout]').forEach((b) => b.classList.toggle('active', b.dataset.swLayout === (cfg.uiLayout || store.uiLayout || 'ps')));
    document.querySelectorAll('[data-sw-font]').forEach((b) => b.classList.toggle('active', b.dataset.swFont === (cfg.uiFontScale || 'md')));
    document.querySelectorAll('[data-sw-quality]').forEach((b) => b.classList.toggle('active', b.dataset.swQuality === (cfg.quality || '2k')));
    document.querySelectorAll('[data-sw-maxpx]').forEach((b) => b.classList.toggle('active', String(b.dataset.swMaxpx) === String(cfg.maxImportPixels ?? 3840)));
    document.querySelectorAll('[data-sw-keymap]').forEach((b) => b.classList.toggle('active', b.dataset.swKeymap === (cfg.keymapPreset || 'sai2')));
    document.querySelectorAll('[data-sw-space]').forEach((b) => b.classList.toggle('active', b.dataset.swSpace === (cfg.spaceAction || 'peek_orig')));
    document.querySelectorAll('[data-sw-qcgate]').forEach((b) => b.classList.toggle('active', String(cfg.preDeliveryGate !== false) === b.dataset.swQcgate));
    if ($('swApiProvider')) $('swApiProvider').value = cfg.api?.provider || 'custom_agent';
    if ($('swApiModel')) $('swApiModel').value = cfg.api?.model || 'gemini-2.5-flash-image-preview';
    if ($('swApiKey')) $('swApiKey').value = cfg.api?.apiKey || '';
    if ($('swApiEndpoint')) $('swApiEndpoint').value = cfg.api?.endpoint || '';
  }
  function setSetupWizardStep(step) {
    swStep = Math.max(1, Math.min(4, Number(step) || 1));
    document.querySelectorAll('[data-sw-step-btn]').forEach((b) => b.classList.toggle('active', Number(b.dataset.swStepBtn) === swStep));
    document.querySelectorAll('[data-sw-pane]').forEach((p) => { p.hidden = Number(p.dataset.swPane) !== swStep; });
    if ($('btnSwPrev')) $('btnSwPrev').hidden = swStep <= 1;
    if ($('btnSwNext')) $('btnSwNext').hidden = swStep >= 4;
    if ($('btnFinishSetupWizard')) $('btnFinishSetupWizard').hidden = swStep < 4;
    if ($('swStepHint')) $('swStepHint').textContent = `第 ${swStep} / 4 步 · 随时可在「设置」重新打开本向导`;
  }
  function openSetupWizard() {
    syncSetupWizardCards();
    setSetupWizardStep(1);
    $('setupWizardModal').hidden = false;
  }
  window.__lcOpenSetupWizard = openSetupWizard;
  async function closeSetupWizard({ saveApi = false } = {}) {
    if (saveApi && $('swApiProvider')) {
      const patchApi = {
        provider: $('swApiProvider').value,
        model: $('swApiModel').value.trim(),
        apiKey: ($('swApiKey').value || '').trim(),
        endpoint: ($('swApiEndpoint').value || '').trim(),
        autoWatchRework: true,
      };
      await settings.update({ onboardingDone: true, api: patchApi });
    } else {
      await settings.update({ onboardingDone: true });
    }
    $('setupWizardModal').hidden = true;
    try { localStorage.setItem('lc_onboarding_done', '1'); } catch (e) {}
  }
  document.querySelectorAll('[data-sw-step-btn]').forEach((b) => {
    b.onclick = () => setSetupWizardStep(Number(b.dataset.swStepBtn));
  });
  if ($('btnSwPrev')) $('btnSwPrev').onclick = () => setSetupWizardStep(swStep - 1);
  if ($('btnSwNext')) $('btnSwNext').onclick = () => setSetupWizardStep(swStep + 1);
  if ($('btnHomeSetupWizard')) $('btnHomeSetupWizard').onclick = openSetupWizard;
  if ($('btnSkipSetupWizard')) $('btnSkipSetupWizard').onclick = () => closeSetupWizard({ saveApi: false });
  if ($('setupWizardModal')) {
    $('setupWizardModal').onclick = (e) => {
      if (e.target.id === 'setupWizardModal') closeSetupWizard({ saveApi: false });
    };
  }
  if ($('btnFinishSetupWizard')) {
    $('btnFinishSetupWizard').onclick = async () => {
      await closeSetupWizard({ saveApi: true });
      // 始终停留在 PS 风格主页，让用户清晰看到「模板工程」与新建入口，不再直接跳进工程遮住主页
      await openHomeScreen();
      showToast('✅ 全部初始化偏好已永久保存！点击下方「模板工程」或直接拖图开始');
    };
  }
  document.querySelectorAll('[data-sw-theme]').forEach((b) => {
    b.onclick = () => { settings.update({ theme: b.dataset.swTheme }); syncSetupWizardCards(); };
  });
  document.querySelectorAll('[data-sw-layout]').forEach((b) => {
    b.onclick = () => { applyUiLayout(b.dataset.swLayout); settings.update({ uiLayout: b.dataset.swLayout }); syncSetupWizardCards(); };
  });
  document.querySelectorAll('[data-sw-font]').forEach((b) => {
    b.onclick = () => { settings.update({ uiFontScale: b.dataset.swFont }); syncSetupWizardCards(); };
  });
  document.querySelectorAll('[data-sw-quality]').forEach((b) => {
    b.onclick = () => { settings.update({ quality: b.dataset.swQuality }); engine?.syncBitmaps(store.project, b.dataset.swQuality); syncSetupWizardCards(); };
  });
  document.querySelectorAll('[data-sw-maxpx]').forEach((b) => {
    b.onclick = () => { settings.update({ maxImportPixels: Number(b.dataset.swMaxpx) || 0 }); syncSetupWizardCards(); };
  });
  document.querySelectorAll('[data-sw-keymap]').forEach((b) => {
    b.onclick = () => {
      const preset = b.dataset.swKeymap;
      const kb = KEYMAP_PRESETS[preset]?.bindings || settings.data.keybindings;
      settings.update({ keymapPreset: preset, keybindings: { ...kb } });
      syncSetupWizardCards();
    };
  });
  document.querySelectorAll('[data-sw-space]').forEach((b) => {
    b.onclick = () => { settings.update({ spaceAction: b.dataset.swSpace }); syncSetupWizardCards(); };
  });
  document.querySelectorAll('[data-sw-qcgate]').forEach((b) => {
    b.onclick = () => { settings.update({ preDeliveryGate: b.dataset.swQcgate === 'true' }); syncSetupWizardCards(); };
  });
  if ($('btnSwTestApi')) {
    const runWizardApiTest = async () => {
      const btn = $('btnSwTestApi');
      const msg = $('swApiTestMsg');
      btn.disabled = true;
      btn.textContent = '拉取模型中...';
      if (msg) { msg.style.color = 'var(--text-2)'; msg.textContent = '正在探测接口并拉取可用模型...'; }
      try {
        const res = await API.testApi({
          provider: $('swApiProvider').value,
          model: $('swApiModel').value.trim(),
          apiKey: ($('swApiKey').value || '').trim(),
          endpoint: ($('swApiEndpoint').value || '').trim(),
        });
        if (!res.ok) throw new Error(res.error || '连通失败');
        renderApiModelPicker(res, {
          msgEl: msg,
          pickerEl: $('swModelsPicker'),
          providerEl: $('swApiProvider'),
          modelEl: $('swApiModel'),
          retestFn: runWizardApiTest,
        });
      } catch (err) {
        if (msg) { msg.style.color = 'var(--bad)'; msg.textContent = `❌ ${err.message}`; }
        if ($('swModelsPicker')) $('swModelsPicker').hidden = true;
      } finally {
        btn.disabled = false;
        btn.textContent = '🔌 测试并拉取可用模型';
      }
    };
    $('btnSwTestApi').onclick = runWizardApiTest;
  }

  // Photoshop 2026 风格主页居中指令台（拖拽/选择原画或 PSD 直接创建开工 + 全功能宣传片）
  let homeCmdMode = 'image'; // image | psd | fx
  let homeQuickFile = null;
  const syncHomeCmdUi = () => {
    document.querySelectorAll('[data-hcmd-tab]').forEach((b) => b.classList.toggle('active', b.dataset.hcmdTab === homeCmdMode));
    const inp = $('homeQuickFileInput');
    const lbl = $('homeDropLabel');
    const ta = $('homeQuickPromptInput');
    const go = $('btnHomeQuickGo');
    if (homeCmdMode === 'psd') {
      if (inp) inp.accept = '.psd';
      if (lbl) lbl.textContent = homeQuickFile ? homeQuickFile.name.slice(0, 14) : '上传 .psd 文件';
      if (ta) ta.placeholder = '输入 PSD 工程显示名（留空用原文件名），导入后完整保留所有嵌套文件夹与混合模式...';
      if (go) go.textContent = '📂 解析并打开 PSD';
    } else if (homeCmdMode === 'fx') {
      if (inp) inp.accept = 'image/*';
      if (lbl) lbl.textContent = '一键进入特效工坊';
      if (ta) ta.placeholder = '直接切入当前工程开启蝴蝶/白羽/掌心晶光 60fps 动效预览与透明 PNG 序列帧 / WebM 导出...';
      if (go) go.textContent = '✨ 进入特效工坊';
    } else {
      if (inp) inp.accept = 'image/*';
      if (lbl) lbl.textContent = homeQuickFile ? homeQuickFile.name.slice(0, 14) : '上传原画图片';
      if (ta) ta.placeholder = '输入工程名称（留空自动用文件名），例如：《流萤末光》4K 精拆。超限自动等比缩、偏小提醒不强行放大...';
      if (go) go.textContent = '✨ 立即建工程拆层';
    }
  };
  document.querySelectorAll('[data-hcmd-tab]').forEach((b) => {
    b.onclick = () => { homeCmdMode = b.dataset.hcmdTab; homeQuickFile = null; syncHomeCmdUi(); };
  });
  const handleHomeFilePicked = (f) => {
    if (!f) return;
    homeQuickFile = f;
    if (f.name.toLowerCase().endsWith('.psd')) homeCmdMode = 'psd';
    syncHomeCmdUi();
    if (homeCmdMode === 'image' && $('homeQuickResHint')) {
      const u = URL.createObjectURL(f);
      const im = new Image();
      im.onload = () => {
        const maxPx = Number(settings.data.maxImportPixels ?? 3840);
        const ls = Math.max(im.naturalWidth, im.naturalHeight);
        if (maxPx > 0 && ls < maxPx) {
          $('homeQuickResHint').textContent = `⚠️ 原图 ${im.naturalWidth}×${im.naturalHeight} 低于设定上限 ${maxPx}px，将保留原像素不强行放大`;
        } else if (maxPx > 0 && ls > maxPx) {
          $('homeQuickResHint').textContent = `📐 原图 ${im.naturalWidth}×${im.naturalHeight} 超出上限 ${maxPx}px，将高质量等比缩放`;
        } else {
          $('homeQuickResHint').textContent = `✅ 已选 ${f.name} (${im.naturalWidth}×${im.naturalHeight})`;
        }
        URL.revokeObjectURL(u);
      };
      im.src = u;
    } else if ($('homeQuickResHint')) {
      $('homeQuickResHint').textContent = `✅ 已选文件：${f.name}`;
    }
  };
  if ($('homeQuickFileInput')) $('homeQuickFileInput').onchange = (e) => handleHomeFilePicked(e.target.files?.[0]);
  if ($('homeDropZone')) {
    const dz = $('homeDropZone');
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('dragover'); handleHomeFilePicked(e.dataTransfer?.files?.[0]); };
  }
  if ($('btnHomeQuickGo')) {
    $('btnHomeQuickGo').onclick = async () => {
      if (homeCmdMode === 'fx') {
        closeHomeScreen();
        toggleFxAnimHud(true);
        autoEnableAllFxLayers();
        return;
      }
      if (!homeQuickFile) {
        $('homeQuickFileInput')?.click();
        return;
      }
      const btn = $('btnHomeQuickGo');
      btn.disabled = true;
      btn.textContent = '处理中...';
      try {
        const titleTxt = $('homeQuickPromptInput')?.value.trim() || homeQuickFile.name.replace(/\.[^.]+$/, '');
        const fd = new FormData();
        if (homeCmdMode === 'psd') {
          fd.append('psd', homeQuickFile);
          fd.append('title', titleTxt);
          const res = await API.importPsd(fd);
          if (!res.ok) throw new Error(res.error || '导入失败');
          homeQuickFile = null;
          if ($('homeQuickPromptInput')) $('homeQuickPromptInput').value = '';
          if ($('homeQuickResHint')) $('homeQuickResHint').textContent = '支持拖拽 PNG/JPG/WebP 或 .psd · 零门槛独立运行';
          syncHomeCmdUi();
          closeHomeScreen();
          await loadProjectsList(res.project_id);
          store.projectId = res.project_id;
          store.project = null;
          store.versionToken = null;
          await loadProject({ isRefresh: false, fit: true });
          showToast(`已导入 PSD「${res.title}」（${res.layers_imported} 层）`);
        } else {
          fd.append('image', homeQuickFile);
          fd.append('title', titleTxt);
          fd.append('max_import_pixels', String(settings.data.maxImportPixels ?? 3840));
          const res = await API.createProject(fd);
          if (!res.ok) throw new Error(res.error || '创建失败');
          homeQuickFile = null;
          if ($('homeQuickPromptInput')) $('homeQuickPromptInput').value = '';
          if ($('homeQuickResHint')) $('homeQuickResHint').textContent = '支持拖拽 PNG/JPG/WebP 或 .psd · 零门槛独立运行';
          syncHomeCmdUi();
          closeHomeScreen();
          await loadProjectsList(res.project_id);
          store.projectId = res.project_id;
          store.project = null;
          store.versionToken = null;
          await loadProject({ isRefresh: false, fit: true });
          syncEmptyProjectGuide();
          window.__lcShowNewProjRouteModal?.({
            title: titleTxt,
            width: store.project?.canvas_width || 0,
            height: store.project?.canvas_height || 0,
            notice: res.resolution_notice?.message || '',
          });
        }
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        syncHomeCmdUi();
      }
    };
  }
  const openFullShowcaseVideo = () => {
    activeGuideDemo = { action: () => closeHomeScreen() };
    $('guideVideoTitle').textContent = 'LayerCraft Studio 全链路实机演示（《流萤末光》5K 案例）';
    $('guideVideoStage').innerHTML = '<video src="/static/guides/full_showcase.mp4?v=3" controls autoplay playsinline></video>';
    $('guideVideoDesc').textContent = '基于《流萤末光》5K 工程完整实机演示：主页与自定义壁纸毛玻璃 → 3D 景深爆炸展开 & 反向剥洋葱 → 1:1 并排原画比对与多底色切查白边 → PS 钢笔自定义取色与路径历史 → 原画无损刷回与自动找茬 → 特效层粒子动效与 PS 式模块化工作区。';
    $('guideVideoModal').hidden = false;
  };
  if ($('btnHomeWatchFullVideo')) $('btnHomeWatchFullVideo').onclick = openFullShowcaseVideo;
  if ($('btnGalleryPlayFull')) $('btnGalleryPlayFull').onclick = () => {
    if ($('videoGalleryModal')) $('videoGalleryModal').hidden = true;
    openFullShowcaseVideo();
  };

  // 全功能演示视频库（8 个模块，全部基于《流萤末光》实机录屏，主页精选前 4 个，点「查看更多」看全量分类库）
  const GUIDE_DEMOS = {
    peel: {
      id: 'peel',
      cat: 'qc',
      badge: '3D 展开 & 剥洋葱',
      title: '1. 3D 景深爆炸展开 & 反向剥洋葱',
      shortDesc: '自由拖拽 360° 透视全部图层 Z 序层次，联动剥洋葱查遮挡补洞',
      desc: '点击顶栏「3D展开」可在 3D 空间自由拖拽旋转审视《流萤末光》全部图层 Z 序层次，联动 3D 剥洋葱一眼查清遮挡底层有没有漏补黑洞。',
      video: '/static/guides/demo_peel.mp4?v=3',
      action: () => { closeHomeScreen(); toggleView3d(true); },
    },
    pen: {
      id: 'pen',
      cat: 'retouch',
      badge: '钢笔 & 路径历史',
      title: '2. PS 钢笔补洞 / 路径历史 / 原画无损刷回',
      shortDesc: '自定义路径颜色与路径历史（支持未闭合草稿续画）、原画无损刷回笔',
      desc: '左工具箱全套精修工具：P 钢笔自定义 HSV 取色 + 路径历史（自动记已闭合与未闭合草稿）、E 橡皮清杂点、R 原画无损刷回笔、S 仿制图章补图，全支持 Ctrl+Z 撤销。',
      video: '/static/guides/demo_wipe_pen.mp4?v=3',
      action: () => { closeHomeScreen(); setTool('pen'); showToast('已切至 PS 钢笔 (P)，沿部件单击/拖拽即可细拆！'); },
    },
    qc: {
      id: 'qc',
      cat: 'qc',
      badge: '1:1 核对 & 找茬',
      title: '3. 1:1 并排原画 / 自动找茬 / 多底色切换',
      shortDesc: '同步准星原画核对纹理、SAI2 多色背景查白边、一键找茬进度条',
      desc: '并排原画带 1:1 同步准星实时对照《流萤末光》原画纹理，支持 SAI2 风格多底色与自定义纯色背景查白边，配合一键「自动找茬」实时进度条定位所有瑕疵。',
      video: '/static/guides/demo_qc_shake.mp4?v=3',
      action: () => { closeHomeScreen(); toggleSideCompare(true); },
    },
    fx: {
      id: 'fx',
      cat: 'workspace',
      badge: '动效 & 序列帧',
      title: '4. 前景粒子特效 + 早期微动穿帮预览',
      shortDesc: '蝴蝶/白羽/圣光导透明序列帧，配合轻量微动提前测漏底穿帮',
      desc: '人物继续走原像素 PSD 进 Live2D / Spine / 壁纸引擎；蝴蝶、白羽、掌心晶光可实时预览并导出原生 RGBA 透明序列帧 ZIP / Alpha WebM。',
      video: '/static/guides/demo_fx_full.mp4?v=3',
      action: () => { closeHomeScreen(); applyWorkspaceMode('fx'); },
    },
    prep: {
      id: 'prep',
      cat: 'prep',
      badge: '原画前置节点',
      title: '5. 原画前置无限节点画布（扩图 / 超分 / 局部重绘）',
      shortDesc: '开拆前在原画工作台完成扩图、超分与涂抹局部改图，一图多分支对比',
      desc: 'Alt+1 切入「原画」无限节点画布，支持在拆层前直接做无损扩图、超分和涂抹局部改图，改满意后一键送入拆层工作区。',
      video: '/static/guides/demo_prep_nodes.mp4?v=3',
      action: () => { closeHomeScreen(); applyWorkspaceMode('prep'); },
    },
    split: {
      id: 'split',
      cat: 'prep',
      badge: 'AI 拆层 & 本地接入',
      title: '6. AI 规划拆层 + 本地 ComfyUI / See-Through 接入',
      shortDesc: '自由填中转/官方 Key 或接本机 ComfyUI，也支持直接导外部 PSD 进来修',
      desc: 'Alt+2 切入「拆层」工作区：支持看图自动规划层级树、单层定向重拆，也能直接接入本机 ComfyUI / See-Through 或往返导入导出 PSD。',
      video: '/static/guides/demo_split_psd.mp4?v=3',
      action: () => { closeHomeScreen(); applyWorkspaceMode('split'); },
    },
    bg_inspect: {
      id: 'bg_inspect',
      cat: 'retouch',
      badge: '多底色 & 重叠镜',
      title: '7. SAI2 自定义底色 + 重叠纹理透视镜 + 原图 1:1 精度',
      shortDesc: '任意调纯色底查浅色/深色部件脏边，重叠镜透视相邻层纹理粘连',
      desc: '顶栏「背景」支持浅/深透明格、纯白、纯黑、中灰、亮绿与自由选色；配合「画质 → 原图1:1」和「重叠镜」逐像素查发梢咬边与跨层粘连。',
      video: '/static/guides/demo_bg_overlap.mp4?v=3',
      action: () => { closeHomeScreen(); toggleOverlapHeatmap(); },
    },
    modular_ws: {
      id: 'modular_ws',
      cat: 'workspace',
      badge: '模块化工作区 & 壁纸',
      title: '8. PS 式模块化工作区预设 + 自定义毛玻璃壁纸 + 内置 MCP',
      shortDesc: '自由组合面板显隐/停靠/宽度并存预设，支持毛玻璃壁纸与 Agent MCP 接入',
      desc: '顶栏「布局」像 PS 一样自由开关每个模块、切换左右停靠与保存自定义预设；主页支持自定义壁纸位置大小与毛玻璃浓度，并内置 MCP 给外部 Agent 协同拆修。',
      video: '/static/guides/demo_modular_ws.mp4?v=3',
      action: () => { closeHomeScreen(); $('btnWorkspaceLayout')?.click(); },
    },
  };
  let activeGuideDemo = null;
  const openGuideDemoById = (id) => {
    const g = GUIDE_DEMOS[id];
    if (!g) return;
    activeGuideDemo = g;
    $('guideVideoTitle').textContent = g.title;
    $('guideVideoStage').innerHTML = `<video src="${g.video}" controls autoplay loop playsinline></video>`;
    $('guideVideoDesc').textContent = g.desc;
    $('guideVideoModal').hidden = false;
  };
  document.querySelectorAll('[data-guide-id]').forEach((card) => {
    card.onclick = () => openGuideDemoById(card.dataset.guideId);
  });

  // 渲染「更多功能演示视频库」弹窗
  let activeVgCat = 'all';
  const renderVideoGallery = (cat = 'all') => {
    activeVgCat = cat;
    document.querySelectorAll('#vgCategoryTabs .vg-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.vgCat === cat);
    });
    const grid = $('vgCardsGrid');
    if (!grid) return;
    const items = Object.values(GUIDE_DEMOS).filter((it) => cat === 'all' || it.cat === cat);
    grid.innerHTML = '';
    items.forEach((it) => {
      const card = document.createElement('div');
      card.className = 'guide-card';
      card.tabIndex = 0;
      card.innerHTML = `
        <div class="guide-thumb">
          <video src="${it.video}" autoplay loop muted playsinline></video>
          <span class="gt-play">▶ 放大演示</span>
          <span class="gt-badge">${it.badge}</span>
        </div>
        <div class="guide-meta">
          <strong>${it.title}</strong>
          <span>${it.shortDesc}</span>
        </div>
      `;
      card.onclick = () => {
        if ($('videoGalleryModal')) $('videoGalleryModal').hidden = true;
        openGuideDemoById(it.id);
      };
      grid.appendChild(card);
    });
  };
  const openVideoGalleryModal = (cat = 'all') => {
    renderVideoGallery(cat);
    if ($('videoGalleryModal')) $('videoGalleryModal').hidden = false;
  };
  $('btnOpenVideoGallery')?.addEventListener('click', () => openVideoGalleryModal('all'));
  $('btnCloseVideoGallery')?.addEventListener('click', () => {
    if ($('videoGalleryModal')) $('videoGalleryModal').hidden = true;
    if ($('vgCardsGrid')) $('vgCardsGrid').innerHTML = '';
  });
  $('videoGalleryModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'videoGalleryModal') {
      $('videoGalleryModal').hidden = true;
      if ($('vgCardsGrid')) $('vgCardsGrid').innerHTML = '';
    }
  });
  document.querySelectorAll('#vgCategoryTabs .vg-tab').forEach((btn) => {
    btn.onclick = () => renderVideoGallery(btn.dataset.vgCat || 'all');
  });

  if ($('btnCloseGuideVideo')) $('btnCloseGuideVideo').onclick = () => { $('guideVideoModal').hidden = true; $('guideVideoStage').innerHTML = ''; };
  if ($('guideVideoModal')) $('guideVideoModal').onclick = (e) => { if (e.target.id === 'guideVideoModal') { $('guideVideoModal').hidden = true; $('guideVideoStage').innerHTML = ''; } };
  if ($('btnGuideTryNow')) {
    $('btnGuideTryNow').onclick = async () => {
      const btn = $('btnGuideTryNow');
      const prevTxt = btn.textContent;
      btn.disabled = true;
      btn.textContent = '正在准备画布...';
      try {
        const createdDemo = await ensureSandboxProjectReady();
        $('guideVideoModal').hidden = true;
        $('guideVideoStage').innerHTML = '';
        activeGuideDemo?.action?.();
        if (createdDemo) {
          showToast('当前还没有工程，已自动为你生成「内置 6 层互动体验工程」直接动手实操！');
        }
      } catch (err) {
        showToast(`进入体验画布失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = prevTxt;
      }
    };
  }

  // 左侧图层操作区
  $('layerSearch').oninput = (e) => { store.searchQuery = e.target.value; renderLayerTree($('layerTree'), treeCallbacks); };
  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.onclick = () => {
      store.filterStatus = btn.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderLayerTree($('layerTree'), treeCallbacks);
    };
  });

  $('btnExitSolo').onclick = () => { if (store.soloTargetId) toggleSoloNode(store.soloTargetId, treeCallbacks); };

  // 独立不透明度与混合模式（图层 & 文件夹均支持，带防抖写盘）
  let styleSaveTimer = null;
  const pushStyle = (node, patch) => {
    if (node.is_original) {
      store.origOpacity = (patch.opacity ?? Math.round(store.origOpacity * 100)) / 100;
      if (patch.blend_mode) node.blend_mode = patch.blend_mode;
      saveProjectMemory();
      syncToolbarStates();
      engine.requestRender();
      return;
    }
    if (patch.blend_mode !== undefined) node.blend_mode = patch.blend_mode;
    if (patch.opacity !== undefined) node.opacity = patch.opacity;
    renderLayerTree($('layerTree'), treeCallbacks);
    engine.requestRender();
    clearTimeout(styleSaveTimer);
    styleSaveTimer = setTimeout(() => {
      API.saveStyle(store.projectId, node.id, { blend_mode: node.blend_mode || 'normal', opacity: node.opacity ?? 100 });
    }, 160);
  };

  $('blendSelect').onchange = (e) => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (node) pushStyle(node, { blend_mode: e.target.value });
  };
  $('opacitySlider').oninput = (e) => {
    const v = Number(e.target.value);
    $('opacityVal').textContent = `${v}%`;
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (node) pushStyle(node, { opacity: v });
  };

  $('btnNewFolder').onclick = async () => {
    const name = await appPrompt('请输入新文件夹组名称：', '新建部件组', {
      title: '新建图层分组',
      okText: '创建分组',
    });
    if (!name || !name.trim()) return;
    const before = structuredClone(store.project.tree);
    const id = `F_${Date.now().toString(36).toUpperCase()}`;
    const insertPos = Math.max(0, store.project.tree.findIndex((n) => n.id === store.selectedId));
    store.project.tree.splice(insertPos >= 0 ? insertPos : 0, 0, { id, kind: 'folder', name: name.trim(), collapsed: false, opacity: 100, blend_mode: 'normal', children: [] });
    await API.saveTree(store.projectId, store.project.tree);
    store.undoStack.push({
      label: `新建组 ${name.trim()}`,
      undo: async () => { store.project.tree = structuredClone(before); treeCallbacks.onTreeVisualChange(); await API.saveTree(store.projectId, store.project.tree); },
      redo: async () => { await loadProject({ isRefresh: false }); },
    });
    syncUndoButtons();
    treeCallbacks.onTreeVisualChange();
    showToast(`已新建文件夹组：${name.trim()}`);
  };

  $('btnAutoSort').onclick = async () => {
    const btn = $('btnAutoSort');
    btn.disabled = true;
    showToast('正在进行像素遮挡真值 + 深度语义自动排序...');
    try {
      const res = await API.autoSort(store.projectId);
      await loadProject({ isRefresh: false });
      showToast(res.summary || 'AI 自动排序完成');
    } catch (e) {
      showToast(`排序失败：${e.message}`);
    } finally {
      btn.disabled = false;
    }
  };

  $('btnOrigTop').onclick = async () => {
    const tree = store.project?.tree;
    if (!tree) return;
    const idx = tree.findIndex((n) => n.is_original);
    if (idx > 0) {
      const [orig] = tree.splice(idx, 1);
      tree.unshift(orig);
      await API.saveTree(store.projectId, tree);
      treeCallbacks.onTreeVisualChange();
      showToast('已将 L00 原画置顶');
    }
  };

  $('btnDisplayStack').onclick = () => { store.displayMode = 'stack'; saveProjectMemory(); syncToolbarStates(); engine.requestRender(); };
  $('btnDisplaySingle').onclick = () => { store.displayMode = 'single'; saveProjectMemory(); syncToolbarStates(); engine.requestRender(); };

  // 中央画布停靠视图条 & 左竖排工具箱
  document.querySelectorAll('[data-view-mode]').forEach((b) => { b.onclick = () => setViewMode(b.dataset.viewMode); });
  if ($('viewModeSelect')) $('viewModeSelect').onchange = (e) => setViewMode(e.target.value);
  document.querySelectorAll('[data-tool]').forEach((b) => { b.onclick = () => setTool(b.dataset.tool); });

  $('origOpacitySlider').oninput = (e) => {
    store.origOpacity = Number(e.target.value) / 100;
    $('origOpacityVal').textContent = `${e.target.value}%`;
    const orig = flattenTree(store.project?.tree || []).find((l) => l.is_original);
    if (orig && store.origOpacity > 0) store.hiddenNodes.delete(orig.id);
    saveProjectMemory();
    if (store.selectedId === orig?.id) syncLayerStyleControls();
    engine.requestRender();
  };

  $('btnFlipX').onclick = () => { store.flipX = !store.flipX; syncToolbarStates(); engine.requestRender(); };
  $('btnRotLeft').onclick = () => { store.rotation = (store.rotation - 15 + 360) % 360; syncToolbarStates(); engine.requestRender(); };
  $('btnRotRight').onclick = () => { store.rotation = (store.rotation + 15) % 360; syncToolbarStates(); engine.requestRender(); };
  $('rotReadout').onclick = () => { store.rotation = 0; syncToolbarStates(); engine.requestRender(); };
  $('btnPixelated').onclick = () => settings.update({ pixelated: !settings.data.pixelated });

  $('btnZoomFit').onclick = () => engine.fitToViewport(48);
  $('btnZoom100').onclick = () => engine.setZoom(1.0);
  $('btnZoom250').onclick = () => engine.setZoom(2.5);
  $('btnZoom500').onclick = () => engine.setZoom(5.0);
  const switchQuickQuality = async (q) => {
    const labelMap = { '1440': '1080P 极速预览', '2k': '2K 流畅预览', '3072': '3K 清晰预览', '3840': '4K 超清预览', full: '1:1 原始无损满精度' };
    await settings.update({ quality: q });
    if (store.project) {
      engine.syncBitmaps(store.project, resolvePreviewQuality(settings.data));
      engine.requestRender();
    }
    showToast(`画布精度已切换：${labelMap[q] || q}`);
  };
  $('quickQualitySelect')?.addEventListener('change', (e) => {
    switchQuickQuality(e.target.value || '2k');
  });
  $('topQualitySelect')?.addEventListener('change', (e) => {
    switchQuickQuality(e.target.value || '2k');
  });
  const toggleFullQuality = (fallbackSelId) => {
    if (String(settings.data.quality) === 'full') {
      const backQ = $(fallbackSelId)?.value || '2k';
      switchQuickQuality(backQ);
    } else {
      switchQuickQuality('full');
    }
  };
  $('btnQuickQFull')?.addEventListener('click', () => toggleFullQuality('quickQualitySelect'));
  $('btnTopQFull')?.addEventListener('click', () => toggleFullQuality('topQualitySelect'));

  $('btnResetOffset').onclick = resetOffsetsForSelected;
  $('btnBakeOffset').onclick = async () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.kind === 'folder' || node.is_original) return;
    const off = store.offsets[node.id];
    if (!off || (!off.dx && !off.dy)) return;
    await API.bakeOffset(store.projectId, node.id, off.dx, off.dy);
    store.offsets[node.id] = { dx: 0, dy: 0 };
    syncMoveHud();
    await loadProject({ isRefresh: false });
    showToast(`已无损固化偏移 (${off.dx}, ${off.dy}) 写回 PNG`);
  };

  // 钢笔贝塞尔 & 魔棒选区细拆工具栏
  $('btnPenClose').onclick = () => {
    if (engine.penCloseCurrentPath('add')) showToast('路径已闭合，点「拆为子层」或按 Ctrl+Shift+J 无损拆出');
  };
  $('btnPenUndoPt').onclick = () => engine.penUndoLastPoint();
  $('wandTolSlider').oninput = (e) => {
    store.wandTolerance = Math.max(1, Math.min(120, Number(e.target.value) || 32));
    $('wandTolVal').textContent = String(store.wandTolerance);
  };
  $('wandContigChk').onchange = (e) => { store.wandContiguous = !!e.target.checked; };
  $('selAaChk').onchange = (e) => { store.selAntialias = !!e.target.checked; };
  $('selFillHoleSel').onchange = (e) => { store.selFillHole = e.target.value; };
  $('btnSelInvert').onclick = () => {
    store.selInvert = !store.selInvert;
    syncSelectHud();
    showToast(store.selInvert ? '已开启反选（将拆出选区外部）' : '已取消反选');
  };
  // PS 经典「建立选区」弹窗 + 画布右键菜单 + 快捷按钮
  const closePenContextMenu = () => {
    if ($('penContextMenu')) $('penContextMenu').hidden = true;
  };
  const openMakeSelectionModal = () => {
    closePenContextMenu();
    const sum = engine?.getSelectionSummary?.() || {};
    if (!sum.canMakeSelection) {
      showToast('请先用钢笔点出至少 3 个锚点形成路径');
      return;
    }
    if ($('msFeatherInput')) $('msFeatherInput').value = String(store.selFeather ?? 0);
    if ($('msAntialiasChk')) $('msAntialiasChk').checked = !!store.selAntialias;
    // 对齐 PS：如果画布上已有蚂蚁线选区，默认勾选「添加到选区」方便连续拼合选区！
    const defaultOp = sum.hasActiveSelection ? 'add' : 'new';
    document.querySelectorAll('input[name="msOp"]').forEach((r) => {
      r.checked = r.value === defaultOp;
    });
    if ($('makeSelectionModal')) $('makeSelectionModal').hidden = false;
  };
  if ($('btnPenMakeSel')) $('btnPenMakeSel').onclick = openMakeSelectionModal;
  if ($('btnCloseMakeSel')) $('btnCloseMakeSel').onclick = () => { $('makeSelectionModal').hidden = true; };
  if ($('btnCancelMakeSel')) $('btnCancelMakeSel').onclick = () => { $('makeSelectionModal').hidden = true; };
  if ($('makeSelectionModal')) {
    $('makeSelectionModal').onclick = (e) => { if (e.target.id === 'makeSelectionModal') $('makeSelectionModal').hidden = true; };
  }
  if ($('makeSelectionForm')) {
    $('makeSelectionForm').onsubmit = (e) => {
      e.preventDefault();
      const feather = Number($('msFeatherInput')?.value || 0);
      const antialias = !!$('msAntialiasChk')?.checked;
      const op = document.querySelector('input[name="msOp"]:checked')?.value || 'new';
      $('makeSelectionModal').hidden = true;
      if (engine.convertPenPathToSelection(op, { feather, antialias })) {
        syncSelectHud();
        const txt = op === 'add' ? '已添加到选区' : op === 'sub' ? '已从选区减去' : '已建立蚂蚁线选区';
        showToast(`${txt}（羽化 ${feather}px · Ctrl+J 复制 · Ctrl+Shift+J 剪切 · Ctrl+D 取消）`);
      }
    };
  }
  if ($('btnSelCopyLayer')) $('btnSelCopyLayer').onclick = () => runExtractSublayer('copy');
  $('btnSelExtract').onclick = () => runExtractSublayer('cut');
  $('btnSelClear').onclick = () => {
    engine.clearSelection({ recordUndo: true });
    showToast('已取消选区 (Ctrl+D · Ctrl+Z 可恢复)');
  };

  // 画布右键 PS 钢笔 / 选区快捷菜单
  $('studioCanvas')?.addEventListener('contextmenu', (ev) => {
    if (engine?._suppressNextContextMenu) {
      engine._suppressNextContextMenu = false;
      ev.preventDefault();
      return;
    }
    const sum = engine?.getSelectionSummary?.() || {};
    const inSelCtx = ['pen', 'marquee', 'lasso', 'wand'].includes(store.tool) || sum.hasWorkingPath || sum.hasActiveSelection;
    if (!inSelCtx) return;
    ev.preventDefault();
    const menu = $('penContextMenu');
    if (!menu) return;
    menu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'ctx-head';
    head.textContent = sum.hasWorkingPath ? '钢笔路径 · PS 快捷菜单' : '当前选区 · PS 快捷菜单';
    menu.appendChild(head);

    const addItem = (label, onClick, { kbd = '', primary = false, disabled = false } = {}) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ctx-item ${primary ? 'primary-item' : ''}`;
      b.disabled = !!disabled;
      b.innerHTML = `<span class="ctx-item-left">${label}</span>${kbd ? `<span class="ctx-kbd">${kbd}</span>` : ''}`;
      b.onclick = (e) => { e.stopPropagation(); closePenContextMenu(); onClick(); };
      menu.appendChild(b);
    };
    const addSep = () => { const s = document.createElement('div'); s.className = 'ctx-sep'; menu.appendChild(s); };

    if (sum.canMakeSelection) {
      addItem('建立选区...', openMakeSelectionModal, { kbd: '弹窗设置', primary: true });
      addItem('快速新建选区', () => { engine.convertPenPathToSelection('new'); showToast('已建立蚂蚁线选区'); }, { kbd: 'Ctrl+Enter' });
      if (sum.hasActiveSelection) {
        addItem('添加到现有选区', () => { engine.convertPenPathToSelection('add'); showToast('已添加到选区'); }, { kbd: 'Ctrl+⇧+Enter' });
        addItem('从现有选区减去', () => { engine.convertPenPathToSelection('sub'); showToast('已从选区减去'); }, { kbd: 'Ctrl+Alt+Enter' });
      }
      addSep();
    }
    if (sum.canExtract) {
      addItem('通过拷贝的图层（复制到新层）', () => runExtractSublayer('copy'), { kbd: 'Ctrl+J' });
      addItem('通过剪切的图层（剪切到新层）', () => runExtractSublayer('cut'), { kbd: 'Ctrl+⇧+J' });
      if (sum.hasActiveSelection) {
        addItem('清空选区内像素（挖空透明）', () => clearActiveSelectionPixels(), { kbd: 'Del' });
        addItem(`前景色填充选区 (${store.brushColor || '#ffffff'})`, () => fillActiveSelectionPixels(), { kbd: 'Alt+Del' });
        addSep();
        addItem('修改选区：扩展 +2px', () => {
          if (engine.modifySelectionMorph(2)) showToast('选区已向外扩展 +2px（Ctrl+Z 可撤销）');
        });
        addItem('修改选区：收缩 -1px（剃白边）', () => {
          if (engine.modifySelectionMorph(-1)) showToast('选区已向内收缩 -1px（反选按 Del 可一键剃净白边）');
        });
        addItem('修改选区：自定义扩展 / 收缩...', async () => {
          const raw = await appPrompt('请输入扩展/收缩像素值（正数扩展，如 3；负数收缩，如 -2）：', '2', {
            title: '修改选区像素',
            okText: '应用修改',
          });
          if (raw === null) return;
          const v = Math.round(Number(raw));
          if (!Number.isFinite(v) || v === 0) return;
          if (engine.modifySelectionMorph(v)) showToast(`选区已${v > 0 ? `扩展 +${v}px` : `收缩 ${v}px`}（Ctrl+Z 可撤销）`);
        });
      }
      addItem(store.selInvert ? '取消反选' : '选择反向（反选）', () => { store.selInvert = !store.selInvert; syncSelectHud(); }, { kbd: 'Ctrl+⇧+I' });
      addSep();
    }
    if (sum.hasWorkingPath) {
      addItem('删除当前钢笔路径', () => { engine.deleteWorkingPenPath(); showToast('已删除当前路径'); }, { kbd: 'Del' });
    }
    if (sum.hasActiveSelection || sum.hasWorkingPath) {
      addItem('取消选区', () => { engine.clearSelection({ recordUndo: true }); showToast('已取消选区 (Ctrl+D)'); }, { kbd: 'Ctrl+D' });
    }

    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(ev.clientX + 4, window.innerWidth - rect.width - 10))}px`;
    menu.style.top = `${Math.max(8, Math.min(ev.clientY + 4, window.innerHeight - rect.height - 10))}px`;
  });
  window.addEventListener('pointerdown', (e) => {
    if ($('penContextMenu') && !$('penContextMenu').hidden && !e.target.closest('#penContextMenu')) {
      closePenContextMenu();
    }
  });

  // 一键图层边缘抗锯齿（仅平滑轮廓 2~3px 亚像素边 + 去溢色，内部纹理零模糊）
  $('btnAntialiasLayer').onclick = async () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.kind === 'folder' || node.is_original || !node.exists) return;
    const btn = $('btnAntialiasLayer');
    btn.disabled = true;
    btn.textContent = '抗锯齿处理中...';
    try {
      const strength = Number($('aaStrengthSel')?.value || 1.05);
      const res = await API.antialiasLayer(store.projectId, node.id, { strength, defringe: true });
      if (!res.ok) throw new Error(res.error || '处理失败');
      await loadProject({ isRefresh: false });
      showToast(`已完成边缘抗锯齿与去溢色：${node.name}`);
    } catch (err) {
      showToast(`抗锯齿失败：${err.message}`);
    } finally {
      btn.textContent = '边缘抗锯齿';
      btn.disabled = false;
    }
  };

  // 画笔 / 仿制图章补图 / 橡皮擦 / 原画刷回笔 / 模糊工具栏
  const syncPickedColor = (hex) => {
    store.brushColor = hex || '#ffffff';
    if ($('brushColorPicker')) $('brushColorPicker').value = store.brushColor;
    if ($('dockColorPicker')) $('dockColorPicker').value = store.brushColor;
  };
  if ($('brushColorPicker')) $('brushColorPicker').oninput = (e) => syncPickedColor(e.target.value);
  if ($('dockColorPicker')) $('dockColorPicker').oninput = (e) => syncPickedColor(e.target.value);
  if ($('brushCloneSrcSel')) {
    $('brushCloneSrcSel').onchange = (e) => {
      store.cloneSource = e.target.value || 'layer';
      showToast(store.cloneSource === 'original' ? '仿制图章：采样 5K 原画纹理' : '仿制图章：采样当前图层纹理');
    };
  }
  $('brushRestoreModeSel').onchange = (e) => {
    store.restoreSubMode = e.target.value;
    showToast(store.restoreSubMode === 'restore_rgb' ? '仅刷回 4K/5K 清晰纹理（严格锁住当前边缘不外扩）' : '同步刷回原画 4K/5K 像素与缺失轮廓');
  };
  $('brushSizeSlider').oninput = (e) => {
    store.brushSize = Math.max(4, Math.min(300, Number(e.target.value) || 42));
    $('brushSizeVal').textContent = `${store.brushSize}px`;
    engine.requestRender();
  };
  $('brushHardnessSlider').oninput = (e) => {
    const pct = Math.max(0, Math.min(100, Number(e.target.value) || 72));
    store.brushHardness = pct / 100;
    $('brushHardnessVal').textContent = `${pct}%`;
  };
  if ($('brushStrengthSlider')) {
    $('brushStrengthSlider').oninput = (e) => {
      const pct = Math.max(10, Math.min(100, Number(e.target.value) || 100));
      store.brushStrength = pct / 100;
      $('brushStrengthVal').textContent = `${pct}%`;
    };
  }
  $('btnBrushDiscard').onclick = () => {
    engine.clearBrushEdits();
    showToast('已放弃未保存的画笔涂抹');
  };
  // 画笔 900ms 防抖静默自动保存到 5K 原图 PNG（零回退竞态：等新图解码完成后才移除已存笔触，并保留真实 Ctrl+Z 撤销！）
  let brushAutoSaveTimer = null;
  const flushBrushAutoSave = async ({ manual = false } = {}) => {
    clearTimeout(brushAutoSaveTimer);
    if (brushSavingActive) return;
    const st = engine?.getBrushState?.();
    if (!st || !st.layerId || st.strokeCount === 0) return;

    const projectIdSnap = store.projectId;
    const targetLayerId = st.layerId;
    const sentCount = st.strokes.length;
    const strokesToSend = st.strokes.slice(0, sentCount);

    brushSavingActive = true;
    window.__lcSuppressRefresh?.(4000);
    const badge = $('brushStrokeBadge');
    if (badge) {
      badge.textContent = '正在无损保存...';
      badge.classList.add('saving');
    }
    try {
      const selSum = engine?.getSelectionSummary?.();
      const activeSelPayload = selSum?.hasActiveSelection
        ? {
            ...engine.getSelectionPayload(),
            invert: !!store.selInvert,
            feather_px: Number(store.selFeather ?? 0),
            antialias: !!store.selAntialias,
          }
        : null;
      const res = await API.applyBrush(projectIdSnap, targetLayerId, strokesToSend, activeSelPayload);
      if (!res.ok) throw new Error(res.error || '自动保存失败');
      window.__lcMarkProjectDirty?.();

      // 拉取最新元数据并等待该单层最新 WebP 位图解码进内存后，再精准移除已提交的 sentCount 笔（零回闪、零丢笔！）
      const proj = await API.getProject(projectIdSnap);
      if (store.projectId === projectIdSnap) {
        store.project = proj;
        store.versionToken = proj.version_token;
        const snap = {};
        for (const l of flattenTree(proj.tree)) {
          snap[l.id] = { mtime: l.mtime || 0, status: l.status, exists: !!l.exists };
        }
        store.prevSnap = snap;
        await engine.reloadLayerBitmap(proj, targetLayerId, resolvePreviewQuality(settings.data));
        engine.consumeSavedBrushStrokes(targetLayerId, sentCount);
        window.__lcSuppressRefresh?.(2000);
      }

      // 写入真正的后端版本快照撤销项（自动保存后按 Ctrl+Z 依然能撤销刚刚画的几笔！）
      if (res.before_version_id && res.after_version_id) {
        store.undoStack.push({
          label: `画笔精修 (${targetLayerId} · ${sentCount}笔)`,
          undo: async () => {
            window.__lcSuppressRefresh?.(3000);
            await API.rollbackLayer(projectIdSnap, targetLayerId, res.before_version_id);
            await loadProject({ isRefresh: false, silentBanner: true });
          },
          redo: async () => {
            window.__lcSuppressRefresh?.(3000);
            await API.rollbackLayer(projectIdSnap, targetLayerId, res.after_version_id);
            await loadProject({ isRefresh: false, silentBanner: true });
          },
        });
        syncUndoButtons();
      }

      if (badge) {
        badge.textContent = `✓ 已自动保存 (${sentCount}笔)`;
        badge.classList.remove('saving');
      }
      if (manual) showToast(`已无损写入 ${res.applied_strokes} 笔到原图 PNG`);
    } catch (err) {
      showToast(`画笔保存失败：${err.message}`);
    } finally {
      brushSavingActive = false;
      syncBrushHud();
      // 若保存期间用户又继续画了新笔触，立即继续自动保存
      if ((engine?.getBrushState?.().strokeCount || 0) > 0) {
        window.__lcScheduleBrushAutoSave?.();
      }
    }
  };
  window.__lcScheduleBrushAutoSave = () => {
    clearTimeout(brushAutoSaveTimer);
    brushAutoSaveTimer = setTimeout(() => flushBrushAutoSave({ manual: false }), 900);
  };
  $('btnBrushSave').onclick = () => flushBrushAutoSave({ manual: true });

  // 非破坏图层调色栏 (C)
  const bindColorSlider = (id, key, suffix = '') => {
    const el = $(id);
    if (!el) return;
    el.oninput = (e) => {
      store.colorPreview[key] = Number(e.target.value) || 0;
      syncColorHud();
      engine?.requestRender();
    };
  };
  bindColorSlider('colHueSlider', 'hue', '°');
  bindColorSlider('colSatSlider', 'saturation');
  bindColorSlider('colBriSlider', 'brightness');
  bindColorSlider('colConSlider', 'contrast');
  bindColorSlider('colWarmSlider', 'warmth');
  if ($('btnColorReset')) {
    $('btnColorReset').onclick = () => {
      resetColorPreviewState();
      syncColorHud();
      engine?.requestRender();
    };
  }
  if ($('btnColorApply')) {
    $('btnColorApply').onclick = async () => {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (!node || node.kind === 'folder' || node.is_original || !node.exists) {
        showToast('请先选中一个已出图的普通拆分图层');
        return;
      }
      const btn = $('btnColorApply');
      btn.disabled = true;
      btn.textContent = '正在写入 5K PNG...';
      try {
        const cp = store.colorPreview;
        const res = await API.adjustLayerColor(store.projectId, node.id, {
          hue: cp.hue,
          saturation: cp.saturation,
          brightness: cp.brightness,
          contrast: cp.contrast,
          warmth: cp.warmth,
        });
        if (!res.ok) throw new Error(res.error || '调色应用失败');
        resetColorPreviewState();
        await loadProject({ isRefresh: false });
        await loadLayerVersions(node.id);
        showToast(`✅ 已将调色参数无损写入「${node.name}」原图 PNG（旧版已自动备份可回退）`);
      } catch (err) {
        showToast(`调色失败：${err.message}`);
      } finally {
        btn.textContent = '应用到 5K PNG';
        syncColorHud();
      }
    };
  }

  // 阶段三：特效动画工坊控制条绑定（直接绑定 #fxConsolePane 原生 ID，零隐藏中转）
  if ($('btnFxPlayToggle')) {
    $('btnFxPlayToggle').onclick = () => {
      const hasEnabled = Object.values(store.fxAnim.configs || {}).some((c) => c && c.enabled);
      if (!store.fxAnim.playing && !hasEnabled) {
        autoEnableAllFxLayers();
        return;
      }
      store.fxAnim.playing = !store.fxAnim.playing;
      if (store.fxAnim.playing) store.fxAnim.t0 = performance.now();
      syncToolbarStates();
      engine?.requestRender();
    };
  }
  if ($('btnFxAutoPresetAll')) $('btnFxAutoPresetAll').onclick = autoEnableAllFxLayers;
  if ($('fxLayerEnableChk')) {
    $('fxLayerEnableChk').onchange = (e) => {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (!node || node.kind === 'folder' || node.is_original) return;
      const cfg = getOrInitFxConfig(node.id, node);
      cfg.enabled = !!e.target.checked;
      if (cfg.enabled && !store.fxAnim.playing) {
        store.fxAnim.playing = true;
        store.fxAnim.t0 = performance.now();
      }
      syncToolbarStates();
      engine?.requestRender();
    };
  }
  if ($('fxPresetSel')) {
    $('fxPresetSel').onchange = (e) => {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (!node || node.kind === 'folder' || node.is_original) return;
      const cfg = getOrInitFxConfig(node.id, node);
      cfg.preset = e.target.value;
      cfg.enabled = true;
      if (!store.fxAnim.playing) {
        store.fxAnim.playing = true;
        store.fxAnim.t0 = performance.now();
      }
      syncToolbarStates();
      engine?.requestRender();
    };
  }
  if ($('fxDurSlider')) {
    $('fxDurSlider').oninput = (e) => {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (!node) return;
      const cfg = getOrInitFxConfig(node.id, node);
      cfg.duration = Number(e.target.value) || 3.5;
      $('fxDurVal').textContent = `${cfg.duration.toFixed(1)}s`;
      engine?.requestRender();
    };
  }
  if ($('fxAmpSlider')) {
    $('fxAmpSlider').oninput = (e) => {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (!node) return;
      const cfg = getOrInitFxConfig(node.id, node);
      cfg.amp = Number(e.target.value) || 1.0;
      $('fxAmpVal').textContent = `${cfg.amp.toFixed(1)}×`;
      engine?.requestRender();
    };
  }
  if ($('fxPulseSlider')) {
    $('fxPulseSlider').oninput = (e) => {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (!node) return;
      const cfg = getOrInitFxConfig(node.id, node);
      const pct = Number(e.target.value) || 0;
      cfg.pulse = pct / 100;
      $('fxPulseVal').textContent = `${pct}%`;
      engine?.requestRender();
    };
  }
  if ($('btnFxExportZip')) $('btnFxExportZip').onclick = () => exportCurrentFxLayer('zip');
  if ($('btnFxExportWebm')) $('btnFxExportWebm').onclick = () => exportCurrentFxLayer('webm');

  // AI 透明特效视频抠像 → AE 序列工坊（0 Token 纯本地反预乘 / 绿蓝幕抠像 / 无缝循环 / ProRes 4444）
  let _lastFxAlphaResult = null;
  const _downloadUrlDirect = (url, filename) => {
    const a = document.createElement('a');
    a.href = url;
    if (filename) a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  const exportFxRefImage = (bgMode) => {
    if (!store.projectId) { showToast('请先打开工程'); return; }
    const lid = store.selectedId;
    const node = lid ? findNode(store.project?.tree || [], lid) : null;
    if (!node || !node.exists || node.is_original) {
      showToast('请先在右侧图层树选中一个已拆出的特效层（如蝴蝶/光团/羽毛），再导出参考图');
      return;
    }
    const url = `/api/v1/projects/${encodeURIComponent(store.projectId)}/fx/layer_ref/${encodeURIComponent(lid)}?bg=${encodeURIComponent(bgMode)}`;
    _downloadUrlDirect(url, `${lid}_${bgMode}_ref.png`);
    showToast(`已导出 ${lid} 的${bgMode === 'green' ? '纯绿幕' : '纯黑底'} 1080p 参考图，可直接丢进即梦/可灵/MiniMax/ComfyUI 生成动态特效！`);
  };
  $('btnFxExportRefBlack')?.addEventListener('click', () => exportFxRefImage('black'));
  $('btnFxExportRefGreen')?.addEventListener('click', () => exportFxRefImage('green'));
  $('btnFxPickAiVideo')?.addEventListener('click', () => {
    if (!store.projectId) { showToast('请先打开工程'); return; }
    $('fxAiVideoInput')?.click();
  });
  $('fxAiVideoInput')?.addEventListener('change', async (ev) => {
    const file = ev.target?.files?.[0];
    ev.target.value = '';
    if (!file || !store.projectId) return;
    const mode = $('fxAlphaModeSel')?.value || 'black_glow';
    const fps = Number($('fxAlphaFpsSel')?.value || 24);
    const loopFade = !!$('fxLoopFadeChk')?.checked;
    const lid = store.selectedId || 'FX_AI';
    if ($('fxAiVideoFileName')) $('fxAiVideoFileName').textContent = `处理中：${file.name}`;
    if ($('fxAlphaProgBox')) $('fxAlphaProgBox').hidden = false;
    if ($('fxAlphaProgText')) $('fxAlphaProgText').textContent = `正在本地抠取 Alpha (${mode})...`;
    if ($('fxAlphaProgPct')) $('fxAlphaProgPct').textContent = '执行中';
    try {
      const fd = new FormData();
      fd.append('video', file);
      fd.append('layer_id', lid);
      fd.append('mode', mode);
      fd.append('fps', String(fps));
      fd.append('loop_fade', loopFade ? '1' : '0');
      const res = await fetch(`/api/v1/projects/${encodeURIComponent(store.projectId)}/fx/extract_alpha_video`, {
        method: 'POST',
        body: fd,
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      _lastFxAlphaResult = data;
      if ($('fxAiVideoFileName')) $('fxAiVideoFileName').textContent = `已完成：${file.name} (${data.frames} 帧 · ${data.fps}fps)`;
      if ($('fxAlphaSummary')) $('fxAlphaSummary').textContent = `${data.width}×${data.height} · ${data.frames}帧 · ${data.fps}fps`;
      if ($('fxAlphaResultBox')) $('fxAlphaResultBox').hidden = false;

      const miniVid = $('fxAlphaMiniPreview');
      if (miniVid && data.preview_webm_url) {
        miniVid.src = data.preview_webm_url;
        miniVid.play().catch(() => {});
      }
      // 同步创建离屏透明视频叠加层，实时叠在主角色画布上检查融合效果！
      const overlayVid = document.createElement('video');
      overlayVid.src = data.preview_webm_url;
      overlayVid.loop = true;
      overlayVid.muted = true;
      overlayVid.playsInline = true;
      overlayVid.crossOrigin = 'anonymous';
      overlayVid.play().catch(() => {});
      store.fxAlphaClips[data.job_id] = {
        jobId: data.job_id,
        layerId: lid,
        videoEl: overlayVid,
        enabled: !!$('fxAlphaOverlayChk')?.checked,
        opacity: 1.0,
        blend: 'normal',
      };
      engine?.requestRender();
      showToast(`AI 特效视频已抠出纯透明通道（${data.frames} 帧 · 0 Token 本地处理）！已在画布实时叠加预览，满意可一键导出 AE 序列 / ProRes 4444`);
    } catch (err) {
      if ($('fxAiVideoFileName')) $('fxAiVideoFileName').textContent = `失败：${err.message}`;
      showToast(`AI 特效视频抠透明失败：${err.message}`);
    } finally {
      if ($('fxAlphaProgBox')) $('fxAlphaProgBox').hidden = true;
    }
  });
  $('fxAlphaOverlayChk')?.addEventListener('change', (e) => {
    const on = !!e.target.checked;
    for (const clip of Object.values(store.fxAlphaClips || {})) {
      clip.enabled = on;
    }
    engine?.requestRender();
  });
  $('btnFxDlPngZip')?.addEventListener('click', () => {
    if (!_lastFxAlphaResult?.png_zip_url) { showToast('请先导入并抠取一段 AI 特效视频'); return; }
    _downloadUrlDirect(_lastFxAlphaResult.png_zip_url, `${_lastFxAlphaResult.job_id}_AE_PNG_Seq.zip`);
    showToast('已开始下载透明 PNG 序列帧 ZIP（拖进 AE 勾选 PNG Sequence 即可合成！）');
  });
  $('btnFxDlProresMov')?.addEventListener('click', () => {
    if (!_lastFxAlphaResult?.prores_mov_url) { showToast('请先导入并抠取一段 AI 特效视频'); return; }
    _downloadUrlDirect(_lastFxAlphaResult.prores_mov_url, `${_lastFxAlphaResult.job_id}_AE_ProRes4444.mov`);
    showToast('正在生成并下载 AE 原生 ProRes 4444 带透明通道 .mov（直接拖入 AE 时间轴零黑边！）');
  });
  $('btnFxDlAlphaWebm')?.addEventListener('click', () => {
    if (!_lastFxAlphaResult?.preview_webm_url) { showToast('请先导入并抠取一段 AI 特效视频'); return; }
    _downloadUrlDirect(_lastFxAlphaResult.preview_webm_url, `${_lastFxAlphaResult.job_id}_Alpha.webm`);
    showToast('已开始下载透明 Alpha WebM');
  });

  // 红笔标注工具栏
  $('btnAnnoClear').onclick = () => { engine.clearAnnotation({ recordUndo: true }); showToast('已清空红笔标注（Ctrl+Z 可恢复）'); };
  $('btnAnnoSave').onclick = async () => {
    if (!store.annoHasStrokes) { showToast('请先在画布上圈选要拆或要改的位置'); return; }
    const note = $('annoNoteInput').value.trim();
    const res = await API.saveAnnotation(store.projectId, {
      layer_id: store.selectedId || '',
      note,
      image_data_url: engine.getAnnotationDataUrl(),
    });
    if (res.ok) showToast('已保存标注叠底图，可直接让助手按圈选位置处理');
  };

  // 图层验收与快捷底条（无需切页即可直接通过/返工/去白边）
  $('btnApprove').onclick = () => submitReview('approved');
  $('btnRework').onclick = () => submitReview('rework');
  if ($('btnQuickApprove')) $('btnQuickApprove').onclick = () => submitReview('approved');
  if ($('btnQuickRework')) {
    $('btnQuickRework').onclick = () => {
      submitReview('rework');
      switchRightTab('inspector', { expand: true });
      setTimeout(() => $('reviewNoteInput')?.focus(), 80);
    };
  }
  if ($('btnQuickAa')) $('btnQuickAa').onclick = () => $('btnAntialiasLayer')?.click();
  $('btnSaveNote').onclick = () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (node) submitReview(node.status || 'pending_review');
  };
  $('btnDownloadPng').onclick = () => {
    if (store.selectedId) window.open(`/api/project/${encodeURIComponent(store.projectId)}/image/layer/${encodeURIComponent(store.selectedId)}?quality=full`, '_blank');
  };
  $('btnCopyRework').onclick = async () => {
    const reworks = flattenTree(store.project?.tree || []).filter((l) => l.status === 'rework');
    const txt = reworks.length
      ? reworks.map((l) => `- [${l.id}] ${l.name}：${l.review?.note || '需返工'}`).join('\n')
      : '当前没有返工项。';
    try { await navigator.clipboard.writeText(txt); showToast(`已复制 ${reworks.length} 条返工清单`); } catch (e) { showToast(txt); }
  };
  $('btnCloseBanner').onclick = () => $('updateBanner').classList.remove('show');

  // ============================================================================
  // 新手开箱即用闭环：规划拆层弹窗 / 新建图层 / 编辑契约 / 删除节点 / 上传 PNG / 复制 AI 指令
  // ============================================================================
  async function copyAiContractPrompt() {
    if (!store.projectId) return;
    try {
      const res = await API.exportContractPrompt(store.projectId);
      if (!res.ok) throw new Error(res.error || '生成失败');
      await navigator.clipboard.writeText(res.prompt);
      showToast('已复制完整《分层契约 + 真剥洋葱》AI 拆图指令到剪贴板');
    } catch (err) {
      showToast(`复制失败：${err.message}`);
    }
  };

  const startManualPenFromOrig = () => {
    const orig = flattenTree(store.project?.tree || []).find((l) => l.is_original);
    if (orig) {
      store.selectedId = orig.id;
      store.hiddenNodes.delete(orig.id);
      store.origOpacity = 1.0;
      renderLayerTree($('layerTree'), treeCallbacks);
      syncInspector(true);
      syncLayerStyleControls();
    }
    setTool('pen');
    engine?.requestRender();
    showToast('已选中 L00 原画并切至钢笔 (P)：沿部件单击/拖拽闭合路径，点「拆为子层」无损拆出！');
  };

  const startManualWandFromOrig = () => {
    const orig = flattenTree(store.project?.tree || []).find((l) => l.is_original);
    if (orig) {
      store.selectedId = orig.id;
      store.hiddenNodes.delete(orig.id);
      store.origOpacity = 1.0;
      renderLayerTree($('layerTree'), treeCallbacks);
      syncInspector(true);
      syncLayerStyleControls();
    }
    setTool('wand');
    engine?.requestRender();
    showToast('已选中 L00 原画并切至魔棒 (W)：点选色块后点「拆为子层」无损拆出！');
  };

  async function openPlannerModal() {
    const modal = $('plannerModal');
    const listEl = $('plannerTemplateList');
    if (!modal || !listEl) return;
    modal.hidden = false;
    listEl.innerHTML = '<div class="hint-text">正在加载专业拆层预设模板...</div>';
    try {
      const res = await API.getPlanTemplates();
      const tpls = res?.templates || [];
      listEl.innerHTML = '';
      for (const t of tpls) {
        const card = document.createElement('div');
        card.className = 'planner-tpl-card';
        card.innerHTML = `
          <div class="ptc-meta">
            <strong>${t.name}</strong>
            <span>${t.desc}</span>
          </div>
          <button class="btn primary" style="flex-shrink:0">套用模板</button>
        `;
        card.querySelector('button').onclick = async (ev) => {
          const b = ev.currentTarget;
          b.disabled = true;
          b.textContent = '生成中...';
          try {
            const r = await API.planLayers(store.projectId, { mode: 'preset', template_id: t.id, replace_empty: true });
            if (!r.ok) throw new Error(r.error || '套用失败');
            modal.hidden = true;
            await loadProject({ isRefresh: false });
            // 套用模板后自动选中第 1 个待拆图层（别停在 L00 原画），方便直接点「开始拆层」或单层拆！
            const firstTodo = flattenTree(store.project?.tree || []).find((l) => !l.is_original && !l.default_hidden && !l.exists);
            if (firstTodo) {
              store.selectedId = firstTodo.id;
              renderLayerTree($('layerTree'), treeCallbacks);
              syncInspector(true);
            }
            syncEmptyProjectGuide();
            showToast(`已生成 ${r.added_count} 个标准待拆图层契约！点「⚡ 开始拆层」即可启动`);
          } catch (err) {
            showToast(`套用失败：${err.message}`);
          } finally {
            b.disabled = false;
            b.textContent = '套用模板';
          }
        };
        listEl.appendChild(card);
      }
    } catch (err) {
      listEl.innerHTML = `<div class="hint-text">加载失败：${err.message}</div>`;
    }
  }

  function openNewLayerModal() {
    const modal = $('newLayerModal');
    const sel = $('nlFolderSelect');
    if (!modal || !sel) return;
    const folders = [];
    const walk = (nodes, prefix = '') => {
      for (const n of nodes || []) {
        if (n.kind === 'folder') {
          folders.push({ id: n.id, label: prefix ? `${prefix} / ${n.name}` : n.name });
          walk(n.children || [], prefix ? `${prefix} / ${n.name}` : n.name);
        }
      }
    };
    walk(store.project?.tree || []);
    sel.innerHTML = '<option value="">根目录（不归组）</option>' + folders.map((f) => `<option value="${f.id}">${f.label}</option>`).join('');
    // 若当前选中了某个文件夹，自动预选它
    const cur = findNode(store.project?.tree || [], store.selectedId);
    if (cur?.kind === 'folder') sel.value = cur.id;
    else if (folders.length > 0) sel.value = folders[Math.min(1, folders.length - 1)].id;
    $('newLayerForm').reset();
    if (cur?.kind === 'folder') sel.value = cur.id;
    else if (folders.length > 0) sel.value = folders[Math.min(1, folders.length - 1)].id;
    modal.hidden = false;
    setTimeout(() => $('nlNameInput')?.focus(), 40);
  }

  // 切入 L00 并锁定目标待拆契约槽位（钢笔 / 魔棒直接抠入对应槽位！）
  const startManualCutIntoSlot = (toolName, targetLayerId = null) => {
    const flat = flattenTree(store.project?.tree || []);
    const orig = flat.find((l) => l.is_original);
    const todo = targetLayerId
      ? flat.find((l) => l.id === targetLayerId)
      : flat.find((l) => !l.is_original && !l.default_hidden && !l.exists);
    if (orig) {
      store.selectedId = orig.id;
      store.hiddenNodes.delete(orig.id);
      store.viewMode = 'onion';
      store.origOpacity = 1.0;
      renderLayerTree($('layerTree'), treeCallbacks);
      syncInspector(true);
      syncLayerStyleControls();
    }
    setTool(toolName);
    syncEmptyProjectGuide();
    if (todo && $('selTargetSlotSel')) {
      $('selTargetSlotSel').value = todo.id;
    }
    engine?.requestRender();
    const slotTip = todo ? `目标槽位已锁定为「${todo.name}」` : '拆出后将新建独立子层';
    showToast(`已切至 ${toolName === 'pen' ? 'PS 钢笔 (P)' : '魔棒 (W)'} · ${slotTip}，选好后点「拆为子层」即可写入！`);
  };

  // =========================================================================
  // ⚡ 开始拆层执行台（AI Image API 直出 / 外部 Agent 队列派单 / 离线目标槽手抠）
  // =========================================================================
  let splitPollTimer = null;

  function switchSplitTab(tabName) {
    document.querySelectorAll('[data-split-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.splitTab === tabName);
    });
    document.querySelectorAll('[data-split-pane]').forEach((p) => {
      p.hidden = p.dataset.splitPane !== tabName;
    });
  }

  function renderSplitJobStatus(st) {
    const btnMain = $('btnStartSplit');
    const progBox = $('srProgBox');
    const btnStart = $('btnStartAiSplit');
    const btnCancel = $('btnCancelAiSplit');
    const liveHud = $('liveSplitHud');
    if (!st) return;

    if (st.running) {
      const doneN = Number(st.done_count || 0);
      const totN = Math.max(1, Number(st.total_count || 1));
      const curLayerPct = Number(st.current_layer_percent || 20);
      const overallPct = Math.min(99, Math.max(4, Math.round(((doneN + curLayerPct / 100) / totN) * 100)));
      const remainN = Math.max(0, totN - doneN - 1);
      const curName = st.current_layer_name || st.current_layer_id || '...';
      const curStage = st.current_layer_stage ? ` · ${st.current_layer_stage}` : '';

      if (btnMain) {
        btnMain.classList.add('is-running');
        btnMain.textContent = `⚡ 拆层中 ${doneN}/${totN}`;
      }
      if (liveHud) {
        liveHud.hidden = false;
        if ($('liveSplitText')) $('liveSplitText').textContent = `⚡ 总进度 ${doneN}/${totN} (${overallPct}%) · 正在拆：${curName}${curStage}${remainN > 0 ? ` · 剩余排队 ${remainN} 层` : ''}`;
        if ($('liveSplitFill')) $('liveSplitFill').style.width = `${overallPct}%`;
      }
      if (progBox) progBox.hidden = false;
      if (btnStart) btnStart.disabled = true;
      if (btnCancel) btnCancel.hidden = false;
      if ($('srProgText')) $('srProgText').textContent = `正在精抠：${curName}${curStage}`;
      if ($('srProgPct')) $('srProgPct').textContent = `${doneN} / ${totN}`;
      if ($('srProgFill')) $('srProgFill').style.width = `${overallPct}%`;
    } else {
      if (btnMain) btnMain.classList.remove('is-running');
      if (liveHud) liveHud.hidden = true;
      syncEmptyProjectGuide();
      if (btnStart) btnStart.disabled = false;
      if (btnCancel) btnCancel.hidden = true;
      if (st.finished && progBox) {
        progBox.hidden = false;
        if ($('srProgText')) $('srProgText').textContent = st.error ? `任务中止：${st.error}` : '本轮自动拆层已完成！';
        if ($('srProgPct')) $('srProgPct').textContent = `${st.done_count || 0} / ${st.total_count || 0}`;
        if ($('srProgFill')) $('srProgFill').style.width = '100%';
      }
    }
    if ($('srLogBox') && Array.isArray(st.logs) && st.logs.length) {
      $('srLogBox').textContent = st.logs.join('\n');
      $('srLogBox').scrollTop = $('srLogBox').scrollHeight;
    }
  }

  if ($('btnLiveSplitLogs')) $('btnLiveSplitLogs').onclick = () => openSplitRunModal({ tab: 'ai_api' });
  if ($('btnLiveSplitStop')) $('btnLiveSplitStop').onclick = async () => {
    const res = await API.cancelSplit(store.projectId);
    showToast(res.message || '已发送停止指令');
  };

  window.__lcRetrySingleLayer = async (layerId, layerName) => {
    const apiCfg = settings.data?.api || {};
    if (!apiCfg.apiKey) {
      openSplitRunModal({ scope: 'selected_only', tab: 'ai_api' });
      return;
    }
    try {
      const res = await API.runSplit(store.projectId, {
        mode: 'ai_api',
        layer_ids: [layerId],
        include_existing: true,
        api_provider: apiCfg.provider === 'openai' ? 'openai' : 'gemini',
        api_model: apiCfg.model || '',
        api_key: apiCfg.apiKey,
        api_endpoint: apiCfg.endpoint || '',
      });
      if (!res.ok) throw new Error(res.error || '重试失败');
      showToast(`已重新启动单层拆图：${layerName || layerId}`);
      pollSplitStatusOnce();
    } catch (err) {
      showToast(`重试失败：${err.message}`);
    }
  };

  async function pollSplitStatusOnce() {
    if (!store.projectId) return;
    try {
      const st = await API.getSplitStatus(store.projectId);
      renderSplitJobStatus(st);
      if (st.running) {
        clearTimeout(splitPollTimer);
        splitPollTimer = setTimeout(pollSplitStatusOnce, 1600);
      } else if (st.finished) {
        clearTimeout(splitPollTimer);
        splitPollTimer = null;
        await loadProject({ isRefresh: false });
      }
    } catch (e) {
      // 偶发网络抖动绝不中断轮询，2.5 秒后自动续轮防止顶部进度条假死！
      if ($('liveSplitHud') && !$('liveSplitHud').hidden) {
        clearTimeout(splitPollTimer);
        splitPollTimer = setTimeout(pollSplitStatusOnce, 2500);
      }
    }
  }
  window.__lcPollSplitStatus = pollSplitStatusOnce;

  function openSplitRunModal(opts = {}) {
    const modal = $('splitRunModal');
    if (!modal || !store.projectId) return;
    const flat = flattenTree(store.project?.tree || []);
    const splitLayers = flat.filter((l) => !l.is_original && !l.default_hidden);
    const todoLayers = splitLayers.filter((l) => !l.exists);
    if (!splitLayers.length) {
      showToast('当前工程尚未规划图层，先帮你打开「规划拆层」选一套契约模板吧！');
      openPlannerModal();
      return;
    }

    $('splitRunSummary').textContent = `当前工程共 ${splitLayers.length} 层，其中「待拆」${todoLayers.length} 层 · 已出图 ${splitLayers.length - todoLayers.length} 层`;
    if (opts.scope) $('splitScopeSel').value = opts.scope;
    else $('splitScopeSel').value = todoLayers.length > 0 ? 'all_todo' : 'selected_only';

    // 回填设置里的 API 配置
    const apiCfg = settings.data?.api || {};
    $('srProviderSel').value = apiCfg.provider === 'openai' ? 'openai' : 'gemini';
    $('srModelInput').value = apiCfg.model || ($('srProviderSel').value === 'gemini' ? 'gemini-2.5-flash-image-preview' : 'gpt-image-1');
    $('srApiKeyInput').value = apiCfg.apiKey || '';
    $('srEndpointInput').value = apiCfg.endpoint || '';
    $('srQueueResult').textContent = '';

    // 如果已配置 Key 默认停在 Tab1，否则同样停在 Tab1 方便粘贴 Key（或按参数指定）
    switchSplitTab(opts.tab || 'ai_api');
    modal.hidden = false;
    pollSplitStatusOnce();
  }

  window.__lcOpenSplitRun = openSplitRunModal;

  document.querySelectorAll('[data-split-tab]').forEach((b) => {
    b.onclick = () => switchSplitTab(b.dataset.splitTab);
  });
  $('btnStartSplit').onclick = () => openSplitRunModal();
  if ($('btnOrigStartSplit')) $('btnOrigStartSplit').onclick = () => openSplitRunModal();
  $('btnCloseSplitRun').onclick = () => { $('splitRunModal').hidden = true; };
  $('splitRunModal').onclick = (e) => { if (e.target.id === 'splitRunModal') $('splitRunModal').hidden = true; };

  $('srProviderSel').onchange = () => {
    const m = $('srModelInput');
    if (!m.value.trim() || m.value.includes('gemini') || m.value.includes('gpt-image')) {
      m.value = $('srProviderSel').value === 'gemini' ? 'gemini-2.5-flash-image-preview' : 'gpt-image-1';
    }
  };

  if ($('btnSrTestApi')) {
    const runSplitModalApiTest = async () => {
      const btn = $('btnSrTestApi');
      const msg = $('srApiTestMsg');
      btn.disabled = true;
      btn.textContent = '拉取模型中...';
      if (msg) { msg.style.color = 'var(--text-2)'; msg.textContent = '正在探测接口并拉取可用模型...'; }
      try {
        const res = await API.testApi({
          provider: $('srProviderSel').value,
          model: $('srModelInput').value.trim(),
          apiKey: ($('srApiKeyInput').value || '').trim(),
          endpoint: ($('srEndpointInput').value || '').trim(),
        });
        if (!res.ok) throw new Error(res.error || '连接失败');
        renderApiModelPicker(res, {
          msgEl: msg,
          pickerEl: $('srModelsPicker'),
          providerEl: $('srProviderSel'),
          modelEl: $('srModelInput'),
          retestFn: runSplitModalApiTest,
        });
      } catch (err) {
        if (msg) { msg.style.color = 'var(--bad)'; msg.textContent = `❌ ${err.message}`; }
        if ($('srModelsPicker')) $('srModelsPicker').hidden = true;
      } finally {
        btn.disabled = false;
        btn.textContent = '🔌 测试并拉取该站可用模型';
      }
    };
    $('btnSrTestApi').onclick = runSplitModalApiTest;
  }

  const getSelectedSplitLayerIds = () => {
    const scope = $('splitScopeSel').value;
    if (scope === 'selected_only') {
      const node = findNode(store.project?.tree || [], store.selectedId);
      if (node && node.kind !== 'folder' && !node.is_original) return { layer_ids: [node.id], include_existing: true };
      // 若当前误停在 L00 或文件夹，自动顺延到第 1 个待拆图层，绝不卡死新用户！
      const fallback = flattenTree(store.project?.tree || []).find((l) => !l.is_original && !l.default_hidden && !l.exists)
        || flattenTree(store.project?.tree || []).find((l) => !l.is_original && !l.default_hidden);
      if (fallback) {
        store.selectedId = fallback.id;
        return { layer_ids: [fallback.id], include_existing: true };
      }
      showToast('请先规划拆层契约后再启动拆层');
      return null;
    }
    return { layer_ids: [], include_existing: scope === 'all_rework' };
  };

  $('btnStartAiSplit').onclick = async () => {
    const scopeArgs = getSelectedSplitLayerIds();
    if (!scopeArgs) return;
    const apiKey = $('srApiKeyInput').value.trim();
    if (!apiKey) {
      showToast('请先填入 Gemini / OpenAI 兼容 API Key；没有 Key 可切 Tab 2 外部派单或 Tab 3 离线手抠！');
      $('srApiKeyInput').focus();
      return;
    }
    const btn = $('btnStartAiSplit');
    btn.disabled = true;
    try {
      const res = await API.runSplit(store.projectId, {
        mode: 'ai_api',
        ...scopeArgs,
        api_provider: $('srProviderSel').value,
        api_model: $('srModelInput').value.trim(),
        api_key: apiKey,
        api_endpoint: $('srEndpointInput').value.trim(),
      });
      if (!res.ok) throw new Error(res.error || '启动拆层失败');
      // 同步本地前端设置缓存，立刻收起弹窗不挡画布，转为顶部非阻塞浮条 + 图层树逐行实时进度！
      settings.data.api = {
        ...(settings.data.api || {}),
        provider: $('srProviderSel').value,
        model: $('srModelInput').value.trim(),
        apiKey,
        endpoint: $('srEndpointInput').value.trim(),
      };
      $('splitRunModal').hidden = true;
      showToast(`已转入后台拆层（共 ${res.total_count} 层），画布顶条与图层列表将实时同步进度！`);
      await loadProject({ isRefresh: false });
      pollSplitStatusOnce();
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
    }
  };

  $('btnCancelAiSplit').onclick = async () => {
    const res = await API.cancelSplit(store.projectId);
    showToast(res.message || '已发送停止指令');
  };

  $('btnDispatchSplitQueue').onclick = async () => {
    const scopeArgs = getSelectedSplitLayerIds();
    if (!scopeArgs) return;
    const btn = $('btnDispatchSplitQueue');
    btn.disabled = true;
    try {
      const res = await API.runSplit(store.projectId, { mode: 'queue_agent', ...scopeArgs });
      if (!res.ok) throw new Error(res.error || '派单失败');
      $('srQueueResult').textContent = `✅ 已将 ${res.queued_count} 个待拆图层写入队列：${res.queue_file}（左侧已标为「队列中」，并已触发 Webhook）`;
      await loadProject({ isRefresh: false });
      showToast(`已派单 ${res.queued_count} 层到外部 Agent / ComfyUI 队列！`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  };

  $('btnSplitCopyPrompt').onclick = copyAiContractPrompt;
  $('btnStartSlotPen').onclick = () => { $('splitRunModal').hidden = true; startManualCutIntoSlot('pen'); };
  $('btnStartSlotWand').onclick = () => { $('splitRunModal').hidden = true; startManualCutIntoSlot('wand'); };

  // 右侧「待拆空图层」专属 5 个一键快捷动作
  if ($('btnTodoAiSingle')) $('btnTodoAiSingle').onclick = () => openSplitRunModal({ scope: 'selected_only', tab: 'ai_api' });
  if ($('btnTodoRunAll')) $('btnTodoRunAll').onclick = () => openSplitRunModal({ scope: 'all_todo', tab: 'ai_api' });
  if ($('btnTodoPenInto')) $('btnTodoPenInto').onclick = () => startManualCutIntoSlot('pen', store.selectedId);
  if ($('btnTodoWandInto')) $('btnTodoWandInto').onclick = () => startManualCutIntoSlot('wand', store.selectedId);
  if ($('btnTodoUploadPng')) $('btnTodoUploadPng').onclick = () => $('layerUploadFileInput')?.click();

  // 把工具函数暴露到顶层菜单作用域
  window.__lcOpenPlanner = openPlannerModal;
  window.__lcOpenNewLayer = openNewLayerModal;
  window.__lcCopyAiPrompt = copyAiContractPrompt;

  $('btnOpenPlanner').onclick = openPlannerModal;
  $('btnNewLayer').onclick = openNewLayerModal;
  $('btnGuidePlan').onclick = openPlannerModal;
  $('btnGuidePen').onclick = startManualPenFromOrig;
  $('btnGuideAddLayer').onclick = openNewLayerModal;

  $('btnOrigOpenPlanner').onclick = openPlannerModal;
  $('btnOrigNewLayer').onclick = openNewLayerModal;
  $('btnOrigStartPen').onclick = startManualPenFromOrig;
  $('btnOrigStartWand').onclick = startManualWandFromOrig;
  $('btnOrigCopyPrompt').onclick = copyAiContractPrompt;

  $('btnClosePlanner').onclick = () => { $('plannerModal').hidden = true; };
  $('plannerModal').onclick = (e) => { if (e.target.id === 'plannerModal') $('plannerModal').hidden = true; };
  const runBackgroundAiPlan = async ({ btn, progBox, progText, progPct, progFill, errBox, closeModal = false }) => {
    if (!store.projectId) return;
    if (btn) btn.disabled = true;
    if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
    if (progBox) progBox.hidden = false;
    const stages = [
      [18, '① 正在上传压缩原画到后台视觉模型...'],
      [48, '② 正在识别前景、人物五官发丝与背景层次...'],
      [78, '③ 正在自动生成分层契约与图层树...'],
    ];
    let stIdx = 0;
    const setProg = (pct, txt) => {
      if (progText) progText.textContent = txt;
      if (progPct) progPct.textContent = `${pct}%`;
      if (progFill) progFill.style.width = `${pct}%`;
    };
    setProg(stages[0][0], stages[0][1]);
    const progTimer = setInterval(() => {
      stIdx = Math.min(stages.length - 1, stIdx + 1);
      setProg(stages[stIdx][0], stages[stIdx][1]);
    }, 2400);

    try {
      const r = await API.planLayers(store.projectId, { mode: 'ai_vision', replace_empty: true });
      clearInterval(progTimer);
      if (!r.ok) throw new Error(r.error || '后台分析规划失败');
      setProg(100, `✅ 分析完成，已自动写入 ${r.added_count} 个可动图层！`);
      await loadProject({ isRefresh: false });
      syncEmptyProjectGuide();
      setTimeout(() => {
        if (progBox) progBox.hidden = true;
        if (closeModal && $('plannerModal')) $('plannerModal').hidden = true;
      }, 450);
      showToast(`✨ AI 后台规划完成（共 ${r.added_count} 层），直接点击「⚡ 开始拆层」即可自动执行！`);
    } catch (err) {
      clearInterval(progTimer);
      if (progBox) progBox.hidden = true;
      if (errBox) {
        errBox.hidden = false;
        errBox.textContent = `❌ ${err.message}（可点右上角「设置 → 开放 API」检查中转站与模型名，或直接选用预设模板）`;
      }
      showToast(err.message);
      if (String(err.message).includes('API Key') || String(err.message).includes('401')) {
        if (closeModal && $('plannerModal')) $('plannerModal').hidden = true;
        openSettingsModal('api');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  if ($('btnGuideAiPlan')) {
    $('btnGuideAiPlan').onclick = () => runBackgroundAiPlan({
      btn: $('btnGuideAiPlan'),
      progBox: $('guideAiProgBox'),
      progText: $('guideAiProgText'),
      progPct: $('guideAiProgPct'),
      progFill: $('guideAiProgFill'),
      errBox: $('guideAiErrBox'),
      closeModal: false,
    });
  }
  $('btnPlannerStartPen').onclick = () => { $('plannerModal').hidden = true; startManualPenFromOrig(); };
  $('btnPlanByAiVision').onclick = () => runBackgroundAiPlan({
    btn: $('btnPlanByAiVision'),
    progBox: $('plannerAiProgBox'),
    progText: $('plannerAiProgText'),
    progPct: $('plannerAiProgPct'),
    progFill: $('plannerAiProgFill'),
    errBox: $('plannerAiErrBox'),
    closeModal: true,
  });

  $('btnCloseNewLayer').onclick = () => { $('newLayerModal').hidden = true; };
  $('newLayerModal').onclick = (e) => { if (e.target.id === 'newLayerModal') $('newLayerModal').hidden = true; };
  $('newLayerForm').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('nlNameInput').value.trim();
    if (!name) return;
    try {
      const res = await API.createLayer(store.projectId, {
        folder_id: $('nlFolderSelect').value,
        name,
        motion: $('nlMotionInput').value.trim(),
        whitelist: $('nlWhiteInput').value.trim(),
        blacklist: $('nlBlackInput').value.trim(),
      });
      if (!res.ok) throw new Error(res.error || '创建失败');
      $('newLayerModal').hidden = true;
      await loadProject({ isRefresh: false });
      store.selectedId = res.layer.id;
      syncEmptyProjectGuide();
      renderLayerTree($('layerTree'), treeCallbacks);
      syncInspector(true);
      showToast(`已新建待拆图层「${name}」，可点击右侧「上传 PNG」填入素材`);
    } catch (err) {
      showToast(`新建失败：${err.message}`);
    }
  };

  // 右侧原地编辑契约 & 删除图层 & 上传 PNG 替换图层
  $('btnEditContract').onclick = () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.kind === 'folder' || node.is_original) return;
    const form = $('contractEditForm');
    if (!form.hidden) { form.hidden = true; return; }
    $('editLayerName').value = node.name || '';
    $('editLayerMotion').value = node.motion || '';
    $('editLayerWhite').value = node.whitelist || '';
    $('editLayerBlack').value = node.blacklist || '';
    form.hidden = false;
  };
  $('btnCancelContractEdit').onclick = () => { $('contractEditForm').hidden = true; };
  $('btnSaveContractEdit').onclick = async () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.is_original) return;
    try {
      const res = await API.updateLayerMeta(store.projectId, node.id, {
        name: $('editLayerName').value.trim() || node.name,
        motion: $('editLayerMotion').value.trim(),
        whitelist: $('editLayerWhite').value.trim(),
        blacklist: $('editLayerBlack').value.trim(),
      });
      if (!res.ok) throw new Error(res.error || '保存失败');
      $('contractEditForm').hidden = true;
      await loadProject({ isRefresh: false });
      showToast(`已保存图层契约：${res.layer.name}`);
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  };

  const deleteLayerNodeById = async (targetIdOrIds = null) => {
    const rawList = Array.isArray(targetIdOrIds)
      ? targetIdOrIds
      : [targetIdOrIds || store.selectedId];
    const nodes = rawList
      .map((id) => findNode(store.project?.tree || [], id))
      .filter((n) => n && !n.is_original);
    if (!nodes.length) {
      showToast('请先选中一个普通图层或分组（原画参考 L00 不可删除）');
      return;
    }
    const labelText = nodes.length === 1
      ? `${nodes[0].kind === 'folder' ? '分组及其子图层' : '图层'}「${nodes[0].name}」`
      : `选中的 ${nodes.length} 个图层/分组`;
    if (!(await appConfirm(`确定从图层树中删除${labelText}吗？（支持 Ctrl+Z 撤销恢复）`, {
      title: '删除图层',
      okText: '确认删除',
      danger: true,
    }))) return;
    const beforeTree = structuredClone(store.project?.tree || []);
    const projectIdSnap = store.projectId;
    const deletedIds = nodes.map((n) => n.id);
    window.__lcSuppressRefresh?.(3000);
    try {
      for (const n of nodes) {
        const res = await API.deleteLayerNode(projectIdSnap, n.id);
        if (!res.ok) throw new Error(res.error || '删除失败');
      }
      if (deletedIds.includes(store.selectedId)) store.selectedId = null;
      if (store.selectedIds) deletedIds.forEach((id) => store.selectedIds.delete(id));
      await loadProject({ isRefresh: false });
      const afterTree = structuredClone(store.project?.tree || []);
      store.undoStack.push({
        label: `删除 ${nodes.length === 1 ? nodes[0].name : `${nodes.length} 个图层`}`,
        undo: async () => {
          window.__lcSuppressRefresh?.(2600);
          await API.saveTree(projectIdSnap, beforeTree);
          store.selectedId = deletedIds[0];
          store.selectedIds = new Set(deletedIds);
          await loadProject({ isRefresh: false });
        },
        redo: async () => {
          window.__lcSuppressRefresh?.(2600);
          await API.saveTree(projectIdSnap, afterTree);
          store.selectedId = null;
          store.selectedIds = new Set();
          await loadProject({ isRefresh: false });
        },
      });
      syncUndoButtons();
      syncEmptyProjectGuide();
      showToast(`已删除${labelText}（按 Ctrl+Z 可撤销恢复）`);
    } catch (err) {
      showToast(`删除失败：${err.message}`);
    }
  };
  window.__lcDeleteLayerNode = deleteLayerNodeById;
  $('btnDeleteLayer').onclick = () => deleteLayerNodeById();
  if ($('btnDeleteLayerQuick')) $('btnDeleteLayerQuick').onclick = () => deleteLayerNodeById();

  $('btnUploadLayerPng').onclick = () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.kind === 'folder' || node.is_original) return;
    $('layerUploadFileInput').value = '';
    $('layerUploadFileInput').click();
  };
  $('layerUploadFileInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!file || !node || node.is_original) return;
    showToast(`正在上传并对齐至画布尺寸：${file.name}...`);
    try {
      const res = await API.uploadLayerPng(store.projectId, node.id, file);
      if (!res.ok) throw new Error(res.error || '上传失败');
      // 上传成功后确保该层可见，若 L00 盖在上面自动把 L00 隐藏方便验收
      store.hiddenNodes.delete(node.id);
      await loadProject({ isRefresh: false });
      await loadLayerVersions(node.id);
      showToast(`已上传并热更新图层「${node.name}」（旧版已自动存档可回退）`);
    } catch (err) {
      showToast(`上传失败：${err.message}`);
    }
  };
}

async function init() {
  settings.subscribe(applySettingsToDom);
  store.undoStack.onChange = () => syncUndoButtons();
  // 优先从本机 user_settings.json 拉取持久化偏好，彻底避免旧 localStorage 覆盖或换端口丢失设置！
  await settings.syncFromServer();
  applySettingsToDom(settings.data);
  applyUiLayout(settings.data.uiLayout || 'ps');

  engine = new CanvasEngine($('canvasViewport'), $('studioCanvas'), settings, {
    onCursorMove(x, y) {
      $('cursorReadout').textContent = `X ${x} · Y ${y}`;
    },
    onViewTransform() {
      $('zoomReadout').textContent = `${Math.round(store.zoom * 100)}%`;
    },
    onOffsetChange() {
      syncMoveHud();
    },
    onMoveCommitted(targetIds, before, after) {
      store.undoStack.push({
        label: `移动 ${targetIds.length} 个图层`,
        undo: () => { Object.assign(store.offsets, structuredClone(before)); syncMoveHud(); renderLayerTree($('layerTree'), treeCallbacks); engine.requestRender(); },
        redo: () => { Object.assign(store.offsets, structuredClone(after)); syncMoveHud(); renderLayerTree($('layerTree'), treeCallbacks); engine.requestRender(); },
      });
      syncUndoButtons();
      renderLayerTree($('layerTree'), treeCallbacks);
      syncMoveHud();
    },
    onBrushStateChange() {
      syncBrushHud();
    },
    onBrushSizeChanged() {
      syncBrushHud();
    },
    onSelectionChange() {
      syncSelectHud();
    },
    onSelectionCommitted(label, before, after) {
      store.undoStack.push({
        label,
        undo: () => { engine.restoreSelectionSnapshot(before); syncSelectHud(); },
        redo: () => { engine.restoreSelectionSnapshot(after); syncSelectHud(); },
      });
      syncUndoButtons();
    },
    onPenPathRecorded(paths, sourceLabel, opts = {}) {
      return recordPenPathToHistory(paths, sourceLabel, { manual: false, ...opts });
    },
    onAnnoCommitted(label, before, after) {
      store.undoStack.push({
        label,
        undo: () => { engine.restoreAnnoSnapshot(before); },
        redo: () => { engine.restoreAnnoSnapshot(after); },
      });
      syncUndoButtons();
    },
    onSelectInvalidTarget() {
      showToast('请先在左侧选中一个已出图的图层（不能选文件夹）再使用钢笔或魔棒');
    },
    onWandEmptyClick() {
      showToast('点击处为透明空白区域，请点在当前图层的可见像素上');
    },
    onBrushInvalidTarget() {
      showToast('请先在左侧选中一个已出图的普通拆分图层（不能涂抹文件夹或 L00 原画）');
    },
    onBrushUnsavedLayerSwitch(prevLayerId) {
      showToast(`图层 ${prevLayerId} 还有未保存画笔修改，请先点「保存到 PNG」或「放弃」`);
    },
    onColorPicked(hex) {
      store.brushColor = hex;
      if ($('brushColorPicker')) $('brushColorPicker').value = hex;
      if ($('dockColorPicker')) $('dockColorPicker').value = hex;
      showToast(`吸管已取色：${hex}`);
    },
    onCloneAnchorSet(ax, ay) {
      syncBrushHud();
      showToast(`已设仿制图章采样源点 (${Math.round(ax)}, ${Math.round(ay)})，现在可直接涂抹无缝补图`);
    },
    onCloneAnchorMissing() {
      showToast('请先按住 Alt + 点击画面设定仿制图章采样源点！');
    },
    onCharAnimTick(perfSample, _timeSec, liveParams) {
      const now = performance.now();
      if (now - _lastCharTlDrawMs >= 50) {
        _lastCharTlDrawMs = now;
        renderCharTimelineCanvas(perfSample);
        // 在光标跟随/表演模式下实时同步右侧 Live2D 参数滑杆读数（如 LangCore Live2D Studio！）
        if (liveParams && store.charAnim.trackMode !== 'manual') {
          const ax = Math.round(liveParams.angleX * 30);
          const ay = Math.round(liveParams.angleY * 25);
          const az = Math.round(liveParams.angleZ * 20);
          const eo = Math.max(0, Math.min(1, 1 - liveParams.blink));
          if ($('l2dAngleX')) $('l2dAngleX').value = String(Math.max(-30, Math.min(30, ax)));
          if ($('l2dAngleXVal')) $('l2dAngleXVal').textContent = `${ax}°`;
          if ($('l2dAngleY')) $('l2dAngleY').value = String(Math.max(-25, Math.min(25, ay)));
          if ($('l2dAngleYVal')) $('l2dAngleYVal').textContent = `${ay}°`;
          if ($('l2dAngleZ')) $('l2dAngleZ').value = String(Math.max(-20, Math.min(20, az)));
          if ($('l2dAngleZVal')) $('l2dAngleZVal').textContent = `${az}°`;
          if ($('l2dEyeOpen')) $('l2dEyeOpen').value = eo.toFixed(2);
          if ($('l2dEyeOpenVal')) $('l2dEyeOpenVal').textContent = eo.toFixed(2);
        }
      }
    },
    onCharPivotSelect(layerId) {
      if (layerId && !String(layerId).startsWith('__') && layerId !== store.selectedId) {
        selectNode(layerId);
      }
    },
    onCharPivotChanged(layerId, name) {
      showToast(`已微调「${name || layerId}」关节/支点位置（已同步至 Live2D 与 Spine 4.2 导出）`);
    },
    onOnionRigPauseAuto() {
      window.__lcOnionPauseAuto?.();
    },
    onOnionRigDraftChanged() {
      window.__lcOnionSyncHud?.();
    },
    onOnionRigChanged(msg) {
      saveUserRigMemory();
      window.__lcOnionSyncHud?.();
      if (msg) showToast(msg);
    },
    onOnionRigAddChain(layerId, ptsNorm) {
      window.__lcOnionAddChain?.(layerId, ptsNorm);
    },
    onOnionRigCommitDraft() {
      window.__lcOnionCommitDraft?.();
    },
    onBrushStrokeCommitted(layerId, stroke) {
      const modeNameMap = {
        erase: '橡皮擦',
        restore_full: '原画刷回',
        restore_rgb: '纹理刷回',
        paint: '画笔手绘',
        clone: '仿制图章补图',
        blur: '局部模糊',
      };
      const actName = modeNameMap[stroke.mode] || '画笔';
      store.undoStack.push({
        label: `${actName} (${layerId})`,
        undo: () => {
          if (engine.brushLayerId === layerId && engine.brushStrokes.length > 0) {
            engine.brushStrokes.pop();
            engine.rebuildBrushPreview();
          }
        },
        redo: () => {
          if (engine.brushLayerId === layerId) {
            engine.brushStrokes.push(stroke);
            engine.rebuildBrushPreview();
          }
        },
      });
      syncUndoButtons();
      syncBrushHud();
      window.__lcScheduleBrushAutoSave?.();
    },
    onBitmapLoaded() {
      if (store.overlapHeatmap) scheduleOverlapRecompute();
    },
    onOverlapComputed() {
      syncOverlapHud();
    },
    onFrameRendered() {
      window.__lcRenderNavigator?.();
    },
  });

  bindUiEvents();
  initCustomSelects();
  initPanelResizers();
  initWorkspaceAndSaiPanels();
  bindKeyboard();

  await loadProjectsList();
  await loadProject({ isRefresh: false, fit: true });
  // 刷新页面后自动探测是否仍有后台拆层排队任务在跑，若有立即恢复顶部横贯总进度条！
  window.__lcPollSplitStatus?.();

  // 启动视图规则：仅当地址栏显式处于 #editor（工程内按 F5 刷新）时停留在画布；
  // 每次全新打开软件（无 hash 或 #home）始终默认进入 PS 风格主页！
  try {
    const stayInEditor = window.location.hash === '#editor' && (store.projects || []).length > 0;
    if (!stayInEditor) {
      await openHomeScreen();
    } else {
      pushNavEntry('editor', store.projectId);
    }
  } catch (e) {}

  // 首屏工程与界面全部挂载完毕，平滑淡出启动加载界面
  window.__dismissBootSplash?.('准备就绪');

  // 首次使用仅自动弹出 1 次：弹出的瞬间即刻持久化 onboardingDone=true，无论跳过、完成、点空白还是直接关窗都绝不再重复打扰！
  try {
    if (!settings.data.onboardingDone && !localStorage.getItem('lc_onboarding_done')) {
      setTimeout(() => {
        window.__lcOpenSetupWizard?.();
        settings.update({ onboardingDone: true });
        try { localStorage.setItem('lc_onboarding_done', '1'); } catch (e) {}
      }, 350);
    }
  } catch (e) {}

  // SSE 实时增量事件流（零闪烁热更新，替代旧版 2 秒暴力重建 DOM！）
  API.subscribeEvents((type, ev) => {
    if (type === 'project_created') {
      loadProjectsList(store.projectId);
      return;
    }
    if (ev.project_id && ev.project_id !== store.projectId) return;
    if (type === 'qc_auto_checked') {
      const issues = Array.isArray(ev.issues) ? ev.issues : [];
      const summ = ev.summary || {};
      store.qcIssues = issues;
      store.qcSummary = summ;
      renderQcIssuesDrawer();
      engine?.requestRender();
      const crit = Number(summ.critical || 0);
      const mae = summ.full_mae != null ? Number(summ.full_mae).toFixed(2) : '-';
      showToast(
        crit === 0
          ? `✅ 拆后自动自检通过！全图 MAE=${mae}，严重缺陷 0 处`
          : `🔍 拆后自动自检完成（MAE=${mae} · ${crit} 处严重），已自动标出无需手动扫描`
      );
      return;
    }
    if (type === 'progress_updated') {
      const node = findNode(store.project?.tree || [], ev.layer_id);
      if (node) {
        node.progress = ev.progress;
        if (ev.status) node.status = ev.status;
        renderLayerTree($('layerTree'), treeCallbacks);
        if (store.selectedId === ev.layer_id) syncInspector(false);
      }
      if ($('liveSplitHud') && !$('liveSplitHud').hidden) window.__lcPollSplitStatus?.();
      return;
    }
    if (ev.reason === 'split_batch_finished' || ev.reason === 'split_done' || ev.reason === 'split_error') {
      window.__lcPollSplitStatus?.();
    }
    // 忽略本窗口自己触发的本地编辑回声，彻底避免热更新把刚画的笔触/刚拆的层突然顶回退或弹打扰横幅！
    const selfReasons = new Set(['brush_baked', 'sublayer_cut', 'sublayer_extracted', 'node_deleted', 'tree_saved']);
    if (selfReasons.has(ev.reason) && Date.now() < suppressRefreshUntil) {
      return;
    }
    loadProject({ isRefresh: true, silentBanner: selfReasons.has(ev.reason) });
  });

  // 自动更新提示系统（顶部非打扰横幅 + 详情/下载弹窗，保留工程与配置热更新）
  let pendingUpdateInfo = null;
  let updPollTimer = null;
  const showUpdateBanner = (info) => {
    pendingUpdateInfo = info;
    if ($('appUpdBannerText')) {
      $('appUpdBannerText').textContent = `发现新版本 v${info.latest_version}（当前 v${info.current_version}）`;
    }
    if ($('appUpdBannerSub')) {
      $('appUpdBannerSub').textContent = info.asset_size_mb ? `绿色包 ${info.asset_size_mb} MB · 更新自动保留工程与配置` : '点击查看最新更新内容';
    }
    if ($('appUpdBannerBarWrap')) $('appUpdBannerBarWrap').hidden = true;
    if ($('btnBannerUpdateNow')) {
      $('btnBannerUpdateNow').disabled = false;
      $('btnBannerUpdateNow').textContent = info.download_url ? '应用内下载安装' : '前往 GitHub 下载';
    }
    if ($('appUpdateBanner')) $('appUpdateBanner').hidden = false;
    document.body.classList.add('has-upd-banner');
  };
  const openUpdateModal = (info) => {
    pendingUpdateInfo = info;
    if ($('updNewVerTag')) $('updNewVerTag').textContent = `v${info.latest_version}`;
    if ($('updVerMeta')) {
      const sz = info.asset_size_mb ? ` · 更新包 ${info.asset_size_mb} MB` : '';
      $('updVerMeta').textContent = `当前版本：v${info.current_version} → 最新版本：v${info.latest_version}${sz}`;
    }
    if ($('updChangelog')) $('updChangelog').textContent = info.changelog || '本次更新包含性能优化与体验修复。';
    if ($('btnUpdateOpenGh')) $('btnUpdateOpenGh').href = info.html_url || 'https://github.com/nightingale2353716379-spec/LayerCraft-Studio/releases';
    if ($('btnUpdateNow')) {
      $('btnUpdateNow').disabled = !info.download_url;
      $('btnUpdateNow').textContent = info.download_url ? '⚡ 立即下载并更新' : '暂无可直连更新包';
    }
    if ($('updProgressWrap')) $('updProgressWrap').hidden = true;
    if ($('appUpdateModal')) $('appUpdateModal').hidden = false;
  };
  const closeUpdateModal = () => {
    if ($('appUpdateModal')) $('appUpdateModal').hidden = true;
  };
  const startInAppUpdate = async () => {
    if (!pendingUpdateInfo?.download_url) {
      window.open(pendingUpdateInfo?.html_url || 'https://github.com/nightingale2353716379-spec/LayerCraft-Studio/releases', '_blank');
      return;
    }
    if ($('btnUpdateNow')) { $('btnUpdateNow').disabled = true; $('btnUpdateNow').textContent = '正在下载更新...'; }
    if ($('btnBannerUpdateNow')) { $('btnBannerUpdateNow').disabled = true; $('btnBannerUpdateNow').textContent = '正在下载...'; }
    if ($('updProgressWrap')) $('updProgressWrap').hidden = false;
    if ($('appUpdBannerBarWrap')) $('appUpdBannerBarWrap').hidden = false;
    try {
      const res = await API.startAppUpdate(pendingUpdateInfo.download_url, pendingUpdateInfo.latest_version);
      if (!res.ok) throw new Error(res.error || '启动更新失败');
      clearInterval(updPollTimer);
      updPollTimer = setInterval(async () => {
        try {
          const st = await API.getAppUpdateStatus();
          const pct = Number(st.progress || 0);
          if ($('updProgressBar')) $('updProgressBar').style.width = `${pct}%`;
          if ($('updProgressPct')) $('updProgressPct').textContent = `${pct}%`;
          if ($('updProgressText')) $('updProgressText').textContent = st.message || '正在更新...';
          if ($('appUpdBannerBar')) $('appUpdBannerBar').style.width = `${pct}%`;
          if ($('appUpdBannerSub')) $('appUpdBannerSub').textContent = `${pct}% · ${st.message || '正在下载...'}`;
          if (st.status === 'error') {
            clearInterval(updPollTimer);
            if ($('btnUpdateNow')) { $('btnUpdateNow').disabled = false; $('btnUpdateNow').textContent = '重试下载更新'; }
            if ($('btnBannerUpdateNow')) { $('btnBannerUpdateNow').disabled = false; $('btnBannerUpdateNow').textContent = '重试下载'; }
            showToast(`更新失败：${st.error || '网络异常'}`);
          } else if (pct >= 100) {
            clearInterval(updPollTimer);
            showToast('更新包就绪，软件将在 3 秒后自动重启！');
            setTimeout(() => window.location.reload(), 4500);
          }
        } catch (e) {
          clearInterval(updPollTimer);
          if ($('updProgressText')) $('updProgressText').textContent = '新版本正在重启，马上自动刷新页面...';
          if ($('appUpdBannerSub')) $('appUpdBannerSub').textContent = '新版本正在重启，即将自动刷新...';
          setTimeout(() => window.location.reload(), 3800);
        }
      }, 650);
    } catch (err) {
      if ($('btnUpdateNow')) { $('btnUpdateNow').disabled = false; $('btnUpdateNow').textContent = '重试下载更新'; }
      if ($('btnBannerUpdateNow')) { $('btnBannerUpdateNow').disabled = false; $('btnBannerUpdateNow').textContent = '应用内下载安装'; }
      showToast(`更新启动失败：${err.message}`);
    }
  };
  $('btnCloseUpdateModal')?.addEventListener('click', closeUpdateModal);
  $('btnUpdateLater')?.addEventListener('click', closeUpdateModal);
  $('appUpdateModal')?.addEventListener('click', (e) => {
    if (e.target === $('appUpdateModal')) closeUpdateModal();
  });
  $('btnUpdateNow')?.addEventListener('click', startInAppUpdate);
  $('btnBannerUpdateNow')?.addEventListener('click', startInAppUpdate);
  $('btnBannerUpdateDetail')?.addEventListener('click', () => {
    if (pendingUpdateInfo) {
      openUpdateModal(pendingUpdateInfo);
    } else {
      window.__lcCheckAppUpdate?.({ manual: true });
    }
  });
  $('btnBannerUpdateLater')?.addEventListener('click', () => {
    if ($('appUpdateBanner')) $('appUpdateBanner').hidden = true;
    document.body.classList.remove('has-upd-banner');
  });

  // 工程时光机 / 历史还原点（Ctrl+S 手动点 + 删层/合并自动保护，彻底防误删防炸档）
  const renderProjectCheckpoints = async () => {
    const listEl = $('projectCheckpointList');
    if (!listEl || !store.projectId) return;
    listEl.innerHTML = '<div class="empty-hint">正在读取历史还原点...</div>';
    try {
      const res = await API.listCheckpoints(store.projectId);
      const cps = res?.checkpoints || [];
      if (!cps.length) {
        listEl.innerHTML = '<div class="empty-hint">当前工程尚无还原点。按 Ctrl+S 或点上方按钮可立即建立，删除/合并图层前也会自动备份。</div>';
        return;
      }
      listEl.innerHTML = '';
      for (const cp of cps) {
        const row = document.createElement('div');
        row.className = 'cp-item';
        const isManual = cp.tag === 'manual';
        const badgeTxt = isManual
          ? '手动保存'
          : cp.tag === 'autosave'
            ? '定时存档'
            : cp.tag === 'before_delete'
              ? '删层保护'
              : cp.tag === 'before_merge'
                ? '合并保护'
                : '自动保护';
        row.innerHTML = `
          <div class="cp-item-meta">
            <div class="cp-item-title">
              <span class="cp-badge ${isManual ? '' : 'auto'}">${badgeTxt}</span>
              <span>${cp.label || cp.checkpoint_id}</span>
            </div>
            <div class="cp-item-sub">${cp.created_at || ''} · 共 ${cp.layer_count ?? '-'} 个拆分图层</div>
          </div>
        `;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn';
        btn.textContent = '恢复到此版本';
        btn.onclick = async () => {
          if (!(await appConfirm(`确定将当前工程恢复到「${cp.label}」（${cp.created_at}）吗？\n恢复前会自动备份当前状态，随时可反悔。`, {
            title: '恢复工程时光机',
            okText: '确认恢复',
          }))) return;
          btn.disabled = true;
          btn.textContent = '正在恢复...';
          window.__lcSuppressRefresh?.(3500);
          try {
            const rr = await API.restoreCheckpoint(store.projectId, cp.checkpoint_id);
            if (!rr.ok) throw new Error(rr.error || '恢复失败');
            if ($('projectHistoryModal')) $('projectHistoryModal').hidden = true;
            await loadProject({ isRefresh: false });
            engine?.requestRender?.();
            showToast(`已恢复到「${cp.label}」（共 ${rr.layer_count} 层，还原前状态已自动备份）`);
          } catch (err) {
            showToast(`恢复失败：${err.message}`);
            btn.disabled = false;
            btn.textContent = '恢复到此版本';
          }
        };
        row.appendChild(btn);
        listEl.appendChild(row);
      }
    } catch (err) {
      listEl.innerHTML = `<div class="empty-hint">读取失败：${err.message}</div>`;
    }
  };

  let autoSaveTimer = null;
  let projectDirtyForAutoSave = false;
  let lastAutoSaveTimeStr = '';
  const syncAutoSaveStatusText = () => {
    const el = $('setAutoSaveStatusDesc');
    if (!el) return;
    const mins = Number(settings.data?.autoSaveIntervalMin ?? 5);
    if (mins <= 0) {
      el.textContent = '已关闭定时存档（仍支持 Ctrl+S 手动存档，且删除/合并图层前始终强制自动备份）';
    } else {
      const tail = lastAutoSaveTimeStr ? ` · 上次自动存档：${lastAutoSaveTimeStr}` : '（仅在有新改动时写入，不占冗余空间）';
      el.textContent = `已开启 · 每 ${mins} 分钟自动保存一次还原点${tail}`;
    }
  };
  window.__lcSyncAutoSaveStatusText = syncAutoSaveStatusText;
  window.__lcMarkProjectDirty = () => { projectDirtyForAutoSave = true; };

  const restartAutoSaveTimer = () => {
    clearInterval(autoSaveTimer);
    autoSaveTimer = null;
    const mins = Number(settings.data?.autoSaveIntervalMin ?? 5);
    syncAutoSaveStatusText();
    if (mins <= 0) return;
    autoSaveTimer = setInterval(async () => {
      if (!store.projectId || !projectDirtyForAutoSave) return;
      if ($('homeScreen') && !$('homeScreen').hidden) return;
      try {
        const res = await API.createCheckpoint(store.projectId, `定时自动保存（每 ${mins} 分钟）`, {
          tag: 'autosave',
          maxCheckpoints: Number(settings.data?.maxCheckpoints ?? 40),
        });
        if (res?.ok) {
          projectDirtyForAutoSave = false;
          lastAutoSaveTimeStr = res.checkpoint?.created_at?.slice(11) || new Date().toTimeString().slice(0, 8);
          syncAutoSaveStatusText();
        }
      } catch (e) {}
    }, Math.max(1, mins) * 60 * 1000);
  };
  window.__lcRestartAutoSaveTimer = restartAutoSaveTimer;
  setTimeout(restartAutoSaveTimer, 1500);
  // 退出/刷新窗口前若有未入时光机的新改动，用 sendBeacon 极速落盘一条「关闭前自动保护」还原点
  window.addEventListener('beforeunload', () => {
    if (!store.projectId || !projectDirtyForAutoSave) return;
    try {
      const url = `/api/project/${encodeURIComponent(store.projectId)}/checkpoints`;
      const body = JSON.stringify({
        label: '关闭软件前自动保护',
        tag: 'autosave',
        max_checkpoints: Number(settings.data?.maxCheckpoints ?? 40),
      });
      navigator.sendBeacon?.(url, new Blob([body], { type: 'application/json' }));
    } catch (e) {}
  });

  const saveManualCheckpoint = async () => {
    if (!store.projectId) {
      showToast('请先打开一个工程再保存还原点');
      return;
    }
    try {
      const res = await API.createCheckpoint(store.projectId, '手动保存点 (Ctrl+S)', {
        tag: 'manual',
        maxCheckpoints: Number(settings.data?.maxCheckpoints ?? 40),
      });
      if (!res.ok) throw new Error(res.error || '保存失败');
      projectDirtyForAutoSave = false;
      lastAutoSaveTimeStr = res.checkpoint?.created_at?.slice(11) || '';
      syncAutoSaveStatusText();
      showToast(`已保存工程还原点 (${lastAutoSaveTimeStr}) · 关软件重开也能随时回退`);
      if ($('projectHistoryModal') && !$('projectHistoryModal').hidden) {
        await renderProjectCheckpoints();
      }
    } catch (err) {
      showToast(`保存还原点失败：${err.message}`);
    }
  };
  window.__lcSaveManualCheckpoint = saveManualCheckpoint;

  $('btnProjectHistory')?.addEventListener('click', async () => {
    if (!store.projectId) {
      showToast('请先打开一个工程');
      return;
    }
    if ($('projectHistoryModal')) $('projectHistoryModal').hidden = false;
    syncLcprojPathUi();
    await renderProjectCheckpoints();
  });
  $('btnCloseProjectHistory')?.addEventListener('click', () => {
    if ($('projectHistoryModal')) $('projectHistoryModal').hidden = true;
  });
  $('projectHistoryModal')?.addEventListener('click', (e) => {
    if (e.target === $('projectHistoryModal')) $('projectHistoryModal').hidden = true;
  });
  $('btnCreateManualCheckpoint')?.addEventListener('click', saveManualCheckpoint);

  const syncLcprojPathUi = (savedPath = '') => {
    const p = savedPath || store.project?.last_lcproj_path || '';
    const bar = $('lcprojLastPathBar');
    const revBtn = $('btnRevealLastLcproj');
    if (bar) {
      bar.hidden = !p;
      if (p) bar.textContent = `最近保存位置：${p}`;
    }
    if (revBtn) {
      revBtn.hidden = !p;
      revBtn.dataset.path = p;
    }
  };

  const handleSaveLcprojAs = async () => {
    if (!store.projectId) {
      showToast('请先打开一个工程');
      return;
    }
    const btn = $('btnSaveLcprojAs');
    if (btn) { btn.disabled = true; btn.textContent = '请在文件窗口选择保存位置...'; }
    try {
      const res = await API.saveLcproj(store.projectId, { pickDialog: true });
      if (res?.cancelled) {
        showToast('已取消另存为 .lcproj');
        return;
      }
      if (!res?.ok) throw new Error(res?.error || '保存失败');
      if (store.project) store.project.last_lcproj_path = res.path;
      syncLcprojPathUi(res.path);
      showToast(`已保存专用工程文件：${res.filename}（${res.size_mb} MB · ${res.layer_count} 层）`, 4200);
    } catch (err) {
      showToast(`另存为 .lcproj 失败：${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '💾 另存为 .lcproj（自选路径）'; }
    }
  };

  const handleOpenLcproj = async (triggerBtn = null) => {
    const origText = triggerBtn?.textContent || '';
    if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = '请选择 .lcproj 文件...'; }
    try {
      const res = await API.openLcproj();
      if (res?.cancelled) return;
      if (!res?.ok || !res.project_id) throw new Error(res?.error || '打开 .lcproj 失败');
      if ($('projectHistoryModal')) $('projectHistoryModal').hidden = true;
      closeHomeScreen();
      await loadProjectsList(res.project_id);
      store.projectId = res.project_id;
      if ($('projectSelect')) $('projectSelect').value = res.project_id;
      localStorage.setItem('lc_last_project_id', res.project_id);
      store.project = null;
      store.versionToken = null;
      await loadProject({ isRefresh: false, fit: true });
      showToast(`已打开 .lcproj 工程：${res.title}`, 3600);
    } catch (err) {
      showToast(`打开 .lcproj 失败：${err.message}`);
    } finally {
      if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.textContent = origText; }
    }
  };

  $('btnSaveLcprojAs')?.addEventListener('click', handleSaveLcprojAs);
  $('btnOpenLcprojFromModal')?.addEventListener('click', (e) => handleOpenLcproj(e.currentTarget));
  $('btnHomeOpenLcproj')?.addEventListener('click', (e) => handleOpenLcproj(e.currentTarget));
  $('btnRevealLastLcproj')?.addEventListener('click', async (e) => {
    const p = e.currentTarget.dataset.path || store.project?.last_lcproj_path || '';
    if (!p) return;
    try {
      await API.revealFile(p);
    } catch (err) {
      showToast(`定位文件失败：${err.message}`);
    }
  });
  window.__lcCheckAppUpdate = async ({ manual = false } = {}) => {
    try {
      const info = await API.checkAppUpdate();
      if ($('setVersionDesc') && info.current_version) {
        $('setVersionDesc').textContent = `当前版本：v${info.current_version}（支持保留工程与 API 配置一键热更新）`;
      }
      if ($('aboutVerPill') && info.current_version) {
        $('aboutVerPill').textContent = `v${info.current_version}`;
      }
      if (!info.ok) {
        if (manual) showToast(info.error || '检查更新失败，请检查网络连接');
        return;
      }
      if (info.has_update) {
        showUpdateBanner(info);
        if (manual) openUpdateModal(info);
      } else if (manual) {
        showToast(`✅ 当前已是最新版本 (v${info.current_version})`);
      }
    } catch (e) {
      if (manual) showToast('检查更新失败，请稍后重试');
    }
  };
  // 允许 ?preview_update=0.2.0 本地快速核验横幅样式
  const previewUpd = new URLSearchParams(window.location.search).get('preview_update');
  if (previewUpd) {
    showUpdateBanner({
      current_version: '0.1.2-beta',
      latest_version: previewUpd,
      asset_size_mb: 121.5,
      changelog: '这是一个新版本横幅视觉预览。',
      html_url: 'https://github.com/nightingale2353716379-spec/LayerCraft-Studio/releases',
      download_url: '',
    });
  } else if (settings.data.autoCheckUpdate !== false) {
    setTimeout(() => window.__lcCheckAppUpdate({ manual: false }), 2400);
  }

  // 低频兜底检查（仅用于外部脚本直接改 contract.json 未走 HTTP 的场景；绝不销毁已有 ImageBitmap！）
  setInterval(() => loadProject({ isRefresh: true }), 5000);
}

// ============================================================================
// LayerCraft Studio v0.2.0 · 3 核心工作区 + 眼平视口条 + 锁透明 + 导出弹窗 + 导航器 + 系统监控
// ============================================================================
const WS_DEFINITIONS = [
  { id: 'prep', label: '原画' },
  { id: 'split', label: '拆层' },
  { id: 'work', label: '修检' },
  { id: 'fx', label: '动画' },
];

function normalizeWorkspaceId(raw) {
  if (raw === 'prep' || raw === 'split' || raw === 'fx') return raw;
  return 'work';
}

function initWorkspaceAndSaiPanels() {
  const prepBoard = new PrepBoardController({
    rootEl: $('prepBoardOverlay'),
    api: API,
    showToast,
    getSplitLayerCount: () => flattenTree(store.project?.tree || []).filter((l) => !l.is_original && !l.default_hidden && l.exists).length,
    onPromotedToL00: async (meta = null) => {
      const pid = store.projectId;
      engine?.clearProjectBitmaps?.();
      await loadProject({ isRefresh: false, fit: true, silentBanner: true });
      // 把「设为 L00 终稿」纳入全局 Ctrl+Z 撤销栈，在任意工作区按 Ctrl+Z 或点顶部撤销都能立刻回档！
      if (meta?.promotedNodeId && pid) {
        store.undoStack.push({
          label: `替换 L00 原画 (${meta.title || meta.promotedNodeId})`,
          undo: async () => {
            await API.prepUndo(pid);
            engine?.clearProjectBitmaps?.();
            await loadProject({ isRefresh: false, fit: true, silentBanner: true });
            if (store.workspaceMode === 'prep') await prepBoard.load(pid);
            showToast('已通过撤销恢复上一版 L00 原画！');
          },
          redo: async () => {
            await API.prepPromoteNode(pid, meta.promotedNodeId);
            engine?.clearProjectBitmaps?.();
            await loadProject({ isRefresh: false, fit: true, silentBanner: true });
            if (store.workspaceMode === 'prep') await prepBoard.load(pid);
            showToast(`已重做替换 L00 原画 (${meta.title || meta.promotedNodeId})`);
          },
        });
        syncUndoButtons();
      }
    },
    onEnterSplit: () => {
      applyWorkspaceMode('split', { persist: true });
    },
  });
  window.__lcPrepBoard = prepBoard;

  // 新建原图工程后引导弹窗：询问是否需要先超分/扩图/改图（跳「原画」工作台）或直接进「拆层」
  const routeModal = $('newProjRouteModal');
  window.__lcShowNewProjRouteModal = ({ title = '', width = 0, height = 0, notice = '' } = {}) => {
    if (!routeModal) return;
    const infoEl = $('newProjRouteInfo');
    if (infoEl) {
      const dimTxt = width && height ? `${width} × ${height}` : '已载入';
      const needSuggest = (width > 0 && Math.max(width, height) < 2048) || (width > 0 && height > 0 && Math.abs((width / height) - (16 / 9)) > 0.15);
      infoEl.innerHTML = `已创建原图工程 <strong>${title || store.projectId || ''}</strong>（当前尺寸 <code>${dimTxt}</code>）。`
        + (notice ? `<div style="margin-top:4px;color:var(--warn)">${notice}</div>` : '')
        + (needSuggest ? '<div style="margin-top:4px;color:var(--accent)">💡 提示：如需先超分放大、扩图成 16:9 或局部修手改图，建议先进入「原画」工作台定稿后再拆层。</div>' : '');
    }
    routeModal.hidden = false;
  };
  $('btnCloseNewProjRoute')?.addEventListener('click', () => { if (routeModal) routeModal.hidden = true; });
  routeModal?.addEventListener('click', (ev) => { if (ev.target === routeModal) routeModal.hidden = true; });
  $('btnRouteGoPrep')?.addEventListener('click', () => {
    if (routeModal) routeModal.hidden = true;
    applyWorkspaceMode('prep', { persist: true });
  });
  $('btnRouteGoSplit')?.addEventListener('click', () => {
    if (routeModal) routeModal.hidden = true;
    applyWorkspaceMode('split', { persist: true });
  });

  const renderWorkspaceTabs = () => {
    const track = $('wsTabsTrack');
    if (!track) return;
    track.querySelectorAll('.ws-tab').forEach((b) => {
      const isAct = b.dataset.wsTab === store.workspaceMode;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
  };

  const applyWorkspaceMode = (rawMode, { persist = true, silent = false } = {}) => {
    const id = normalizeWorkspaceId(rawMode);
    const meta = WS_DEFINITIONS.find((w) => w.id === id) || WS_DEFINITIONS[2];
    const prevMode = store.workspaceMode;

    if (prevMode === 'fx' && meta.id !== 'fx') {
      if (store.charAnim?.playing) setCharAnimPlaying(false, { silent: true });
      if (store.fxAnim?.open) toggleFxAnimHud(false);
      if (store.rightPanelTab === 'bones') switchRightTab('layers', { expand: false });
    }
    if (prevMode === 'prep' && meta.id !== 'prep') {
      prepBoard.closeEditorMode();
    }

    store.workspaceMode = meta.id;
    document.body.dataset.ws = meta.id;
    renderWorkspaceTabs();

    if (meta.id === 'prep') {
      if (store.view3d) toggleView3d(false);
      if (showcase.active) stopShowcase({ restore: true, silent: true });
      if (store.projectId) prepBoard.load(store.projectId);
    } else if (meta.id === 'split') {
      if (['paint', 'clone', 'eraser', 'restore', 'blur', 'pen', 'wand', 'color'].includes(store.tool)) {
        setTool('hand');
      }
      window.__lcRefreshLocalEngines?.({ silent: true });
    } else if (meta.id === 'fx') {
      toggleFxAnimHud(true);
      syncCharAnimHud();
      switchRightTab('bones', { expand: false });
    }

    if (persist) settings.update({ workspaceMode: meta.id });

    requestAnimationFrame(() => {
      if (meta.id !== 'prep') {
        engine?.resize?.();
        // 从全屏前置画布切回 2D 画布时重新适配视口，避免保留之前 0×0 时的极小缩放率
        if (prevMode === 'prep') engine?.fitToViewport?.(48);
        engine?.requestRender?.();
      } else {
        prepBoard.fitView();
      }
    });
    if (!silent) showToast(`已切换至「${meta.label}」工作区`);
  };

  // 动画工作台子页签（人物动态测试 | 特效层序列帧）与全部 Spine/Live2D 控件绑定
  const switchAnimSubTab = (tabName) => {
    const isChar = tabName !== 'fx';
    $('btnAnimTabChar')?.classList.toggle('active', isChar);
    $('btnAnimTabFx')?.classList.toggle('active', !isChar);
    if ($('animPaneChar')) $('animPaneChar').hidden = !isChar;
    if ($('animPaneFx')) $('animPaneFx').hidden = isChar;
  };
  $('btnAnimTabChar')?.addEventListener('click', () => switchAnimSubTab('char'));
  $('btnAnimTabFx')?.addEventListener('click', () => switchAnimSubTab('fx'));

  $('btnCharAnimToggle')?.addEventListener('click', () => {
    setCharAnimPlaying(!store.charAnim.playing);
  });
  document.querySelectorAll('.l2d-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.l2dMode || 'cursor';
      store.charAnim.trackMode = m;
      if (m === 'cursor') store.charAnim.preset = 'live2d_mouse';
      else if (m === 'manual') store.charAnim.preset = 'manual_rig';
      else if (store.charAnim.preset === 'live2d_mouse' || store.charAnim.preset === 'manual_rig') {
        store.charAnim.preset = 'spine_idle';
      }
      syncCharAnimHud();
      if (!store.charAnim.playing) setCharAnimPlaying(true, { silent: true });
      else engine?.requestRender();
      const labels = { cursor: 'Live2D 光标跟随（移鼠标跟头追眼，点击眨眼，拖拽甩发）', demo: '自动关键帧表演', manual: '手动调参模式' };
      showToast(`已切换：${labels[m] || m}`);
    });
  });
  document.querySelectorAll('.l2d-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.l2dAct;
      const ca = store.charAnim;
      if (!ca.playing) setCharAnimPlaying(true, { silent: true });
      const nowSec = (performance.now() - (ca.t0 || 0)) * 0.001;
      if (act === 'blink') {
        charSpringBank.triggerTapReaction(nowSec);
        showToast('触发一次灵动眨眼 + 头发微弹');
      } else if (act === 'look_left') {
        ca.trackMode = 'manual';
        ca.preset = 'manual_rig';
        ca.paramAngleX = -22;
        ca.paramAngleY = 5;
        ca.paramAngleZ = -7;
        ca.paramEyeX = -0.8;
        ca.paramEyeOpen = 1.0;
        charSpringBank.injectDragImpulse(160, 0);
      } else if (act === 'look_right') {
        ca.trackMode = 'manual';
        ca.preset = 'manual_rig';
        ca.paramAngleX = 22;
        ca.paramAngleY = 6;
        ca.paramAngleZ = 8;
        ca.paramEyeX = 0.8;
        ca.paramEyeOpen = 1.0;
        charSpringBank.injectDragImpulse(-160, 0);
      } else if (act === 'reset') {
        ca.paramAngleX = 0;
        ca.paramAngleY = 0;
        ca.paramAngleZ = 0;
        ca.paramEyeX = 0;
        ca.paramEyeY = 0;
        ca.paramEyeOpen = 1.0;
        ca.trackMode = 'cursor';
        ca.preset = 'live2d_mouse';
        charSpringBank.reset();
      }
      syncCharAnimHud();
      engine?.requestRender();
    });
  });
  const bindL2dSlider = (id, field) => {
    $(id)?.addEventListener('input', (e) => {
      const ca = store.charAnim;
      ca.trackMode = 'manual';
      ca.preset = 'manual_rig';
      ca[field] = Number(e.target.value);
      if (!ca.playing) setCharAnimPlaying(true, { silent: true });
      syncCharAnimHud();
      engine?.requestRender();
    });
  };
  bindL2dSlider('l2dAngleX', 'paramAngleX');
  bindL2dSlider('l2dAngleY', 'paramAngleY');
  bindL2dSlider('l2dAngleZ', 'paramAngleZ');
  bindL2dSlider('l2dEyeOpen', 'paramEyeOpen');

  $('charAnimPresetSel')?.addEventListener('change', (e) => {
    const key = e.target.value || 'live2d_mouse';
    store.charAnim.preset = key;
    const p = CHAR_PRESETS[key];
    if (p?.mode) store.charAnim.trackMode = p.mode;
    if (p?.defaultParticles !== undefined) store.charAnim.particles = p.defaultParticles;
    if (p?.perfKey) store.charAnim.perfKey = p.perfKey;
    if (p?.stiffness != null) store.charAnim.stiffness = p.stiffness;
    if (p?.damping != null) store.charAnim.damping = p.damping;
    charSpringBank.reset();
    syncCharAnimHud();
    if (!store.charAnim.playing) setCharAnimPlaying(true);
    else engine?.requestRender();
  });
  $('btnCharShowWireframe')?.addEventListener('click', () => {
    store.charAnim.showWireframe = !store.charAnim.showWireframe;
    syncCharAnimHud();
    engine?.requestRender();
    showToast(store.charAnim.showWireframe ? '已开启 WebGL2 4×4 贝塞尔连续网格线框透视' : '已关闭网格线框');
  });
  $('charAnimBodyAmpSlider')?.addEventListener('input', (e) => {
    store.charAnim.bodyAmp = Number(e.target.value);
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('charAnimSpeedSlider')?.addEventListener('input', (e) => {
    store.charAnim.speed = Number(e.target.value) || 1.0;
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('charAnimAmpSlider')?.addEventListener('input', (e) => {
    store.charAnim.amp = Number(e.target.value);
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('charAnimHairAmpSlider')?.addEventListener('input', (e) => {
    store.charAnim.hairAmp = Number(e.target.value);
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('charAnimStiffSlider')?.addEventListener('input', (e) => {
    store.charAnim.stiffness = Number(e.target.value) || 26;
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('charAnimDampSlider')?.addEventListener('input', (e) => {
    store.charAnim.damping = Number(e.target.value) || 4.8;
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('btnCharShowRig')?.addEventListener('click', () => {
    store.charAnim.showRig = !store.charAnim.showRig;
    syncCharAnimHud();
    engine?.requestRender();
    showToast(store.charAnim.showRig ? '已开启红蓝骨架与支点视图（红=刚性骨架 · 蓝=物理弹簧，可直接拖拽白圈改发根）' : '已隐藏红蓝骨架叠加');
  });
  $('btnCharShowDepth')?.addEventListener('click', () => {
    store.charAnim.showDepthMap = !store.charAnim.showDepthMap;
    syncCharAnimHud();
    engine?.requestRender();
    showToast(store.charAnim.showDepthMap ? '已开启 2.5D 深浅热力图（蓝=远后脑 → 红=近前景）' : '已关闭深浅热力图');
  });
  $('btnCharToggleTimeline')?.addEventListener('click', () => {
    store.charAnim.timelineOpen = !store.charAnim.timelineOpen;
    syncCharAnimHud();
  });
  $('btnCharTlClose')?.addEventListener('click', () => {
    store.charAnim.timelineOpen = false;
    syncCharAnimHud();
  });
  $('btnCharResetPivots')?.addEventListener('click', () => {
    store.charAnim.customPivots = {};
    engine?.requestRender();
    showToast('已复位全部发根与关节支点为自动计算位置');
  });
  document.querySelectorAll('.char-tl-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pk = btn.dataset.perfKey || 'idle';
      store.charAnim.perfKey = pk;
      charSpringBank.reset();
      syncCharAnimHud();
      engine?.requestRender();
      showToast(`已切换表演脚本：${btn.textContent.trim()}`);
    });
  });
  $('btnCharTlReset')?.addEventListener('click', () => {
    const pk = store.charAnim.perfKey || 'idle';
    if (store.charAnim.customTracks) delete store.charAnim.customTracks[pk];
    charSpringBank.reset();
    syncCharAnimHud();
    engine?.requestRender();
    showToast('已重置当前表演关键帧曲线');
  });
  // 交互式点击/拖拽表演关键帧时间轴：点击任意轨道插入/微调关键帧，或点弹簧行拖动播放头！
  const tlCanvas = $('charTimelineCanvas');
  if (tlCanvas) {
    const applyTlPointer = (ev) => {
      const rect = tlCanvas.getBoundingClientRect();
      const xFrac = Math.max(0.02, Math.min(0.98, (ev.clientX - rect.left) / Math.max(1, rect.width)));
      const yFrac = Math.max(0, Math.min(0.999, (ev.clientY - rect.top) / Math.max(1, rect.height)));
      const rows = PERF_TRACK_META.length + 1;
      const rowIdx = Math.floor(yFrac * rows);
      const ca = store.charAnim;
      const pk = ca.perfKey || CHAR_PRESETS[ca.preset || 'spine_idle']?.perfKey || 'idle';

      // 点在最底行（弹簧实测波形）或按住 Alt：直接拖动播放头实时预览任意帧姿态！
      if (rowIdx >= PERF_TRACK_META.length || ev.altKey) {
        const dur = (getActivePerformance(ca).duration) || 6.0;
        ca.pausedTimeSec = xFrac * dur;
        if (ca.playing) {
          ca.t0 = performance.now() - ca.pausedTimeSec * 1000;
        }
        renderCharTimelineCanvas(evaluatePerformanceFrame(ca, ca.pausedTimeSec));
        engine?.requestRender();
        return;
      }

      const trMeta = PERF_TRACK_META[rowIdx];
      const localY = (yFrac * rows) - rowIdx; // 0(top) .. 1(bottom)
      const nextVal = trMeta.key === 'blink'
        ? Math.max(0, Math.min(1, 1 - localY))
        : Math.max(-1, Math.min(1, (0.5 - localY) * 2.1));

      if (!ca.customTracks) ca.customTracks = {};
      if (!ca.customTracks[pk]) {
        const base = DEFAULT_PERF_KEYFRAMES[pk] || DEFAULT_PERF_KEYFRAMES.idle;
        ca.customTracks[pk] = structuredClone(base);
      }
      const pts = ca.customTracks[pk].tracks[trMeta.key] || [[0, 0], [1, 0]];
      // 找最近的关键帧点（0.055 范围内直接拖动更新，否则插入新关键帧）
      let bestI = -1;
      let bestD = 0.055;
      for (let i = 1; i < pts.length - 1; i++) {
        const d = Math.abs(pts[i][0] - xFrac);
        if (d < bestD) { bestD = d; bestI = i; }
      }
      if (bestI >= 0) {
        pts[bestI][0] = +xFrac.toFixed(3);
        pts[bestI][1] = +nextVal.toFixed(3);
      } else {
        pts.push([+xFrac.toFixed(3), +nextVal.toFixed(3)]);
        pts.sort((a, b) => a[0] - b[0]);
      }
      renderCharTimelineCanvas();
      engine?.requestRender();
    };
    let tlDragging = false;
    tlCanvas.addEventListener('pointerdown', (ev) => {
      tlDragging = true;
      tlCanvas.setPointerCapture?.(ev.pointerId);
      applyTlPointer(ev);
    });
    tlCanvas.addEventListener('pointermove', (ev) => {
      if (tlDragging) applyTlPointer(ev);
    });
    const endTlDrag = () => { tlDragging = false; };
    tlCanvas.addEventListener('pointerup', endTlDrag);
    tlCanvas.addEventListener('pointercancel', endTlDrag);
  }
  $('charAnimParticleSel')?.addEventListener('change', (e) => {
    store.charAnim.particles = e.target.value || 'none';
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('charAnimRoleSel')?.addEventListener('change', (e) => {
    const lid = store.selectedId;
    if (!lid) return;
    const v = e.target.value || 'auto';
    if (v === 'auto') delete store.charAnim.roleOverrides[lid];
    else store.charAnim.roleOverrides[lid] = v;
    syncCharAnimHud();
    engine?.requestRender();
  });
  $('btnCharAnimResetRoles')?.addEventListener('click', () => {
    store.charAnim.roleOverrides = {};
    syncCharAnimHud();
    engine?.requestRender();
    showToast('已恢复全部图层自动骨骼通道识别');
  });
  $('btnCharAnimRecord')?.addEventListener('click', async () => {
    const btn = $('btnCharAnimRecord');
    const flatBottomUp = flattenTree(store.project?.tree || [])
      .filter((l) => l.exists && !l.is_original && !l.default_hidden)
      .reverse();
    const layers = [];
    for (const l of flatBottomUp) {
      const st = computeEffectiveLayerStyle(l.id);
      if (st.hidden) continue;
      const bmp = engine?.bitmaps?.get(l.id)?.bitmap || null;
      if (!bmp) continue;
      const ancs = findAncestors(store.project?.tree || [], l.id) || [];
      layers.push({
        layer: l,
        folderPath: ancs.map((a) => a.name || '').join(' '),
        bitmap: bmp,
        opacity: st.opacity,
        blendMode: st.blendMode || 'normal',
      });
    }
    if (!layers.length) {
      showToast('当前没有可见的已加载拆分图层可供录制');
      return;
    }
    btn.disabled = true;
    try {
      const safeName = (store.project?.title || store.projectId || 'LayerCraft').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 32);
      showToast('正在录制 6 秒高清人物动态展示视频（1080p 30fps），请稍候...');
      await recordCharAnimVideo({
        layers,
        cw: store.project.canvas_width || 1920,
        ch: store.project.canvas_height || 1080,
        animState: store.charAnim,
        filenameBase: safeName,
        onProgress: (pct) => { btn.textContent = `录制中 ${pct}%`; },
      });
      showToast('6 秒高清人物动态展示视频已自动下载 (.webm)！');
    } catch (err) {
      showToast(`录制动态视频失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '录制 6s 高清动态展示 (WebM)';
    }
  });

  const exportCurrentProjectSpine42 = async (triggerBtn = null) => {
    if (!store.projectId || !store.project) {
      showToast('请先打开一个已拆分的工程再导出 Spine 4.2 骨架包');
      return;
    }
    const origText = triggerBtn?.textContent || '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      if (triggerBtn.id === 'btnExportSpine42Anim') triggerBtn.textContent = '正在打包 Spine 4.2...';
    }
    try {
      const flatBottomUp = flattenTree(store.project?.tree || [])
        .filter((l) => l.exists && !l.is_original)
        .reverse();
      const drawList = [];
      for (const l of flatBottomUp) {
        const st = computeEffectiveLayerStyle(l.id);
        if (st.hidden) continue;
        const bmp = engine?.bitmaps?.get(l.id)?.bitmap || null;
        if (!bmp) continue;
        const ancs = findAncestors(store.project?.tree || [], l.id) || [];
        drawList.push({
          l,
          folderPath: ancs.map((a) => a.name || '').join(' '),
          srcImg: bmp,
          isOrig: false,
        });
      }
      const cw = store.project.canvas_width || 1920;
      const ch = store.project.canvas_height || 1080;
      const animPayload = { ...store.charAnim, spineRig: store.spineRig };
      const rigBlueprint = drawList.length
        ? buildSpineRigBlueprint(drawList, cw, ch, animPayload)
        : {
          customPivots: store.charAnim?.customPivots || {},
          roles: store.charAnim?.roleOverrides || {},
          spineRig: store.spineRig || null,
        };

      showToast('正在生成标准 Spine 4.2 骨架包（skeleton.json + 紧包围盒 PNG）...');
      const res = await fetch(`/api/v1/projects/${encodeURIComponent(store.projectId)}/export/spine42`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          only_approved: false,
          rig_blueprint: rigBlueprint,
        }),
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch {}
        throw new Error(msg);
      }
      const summaryHdr = res.headers.get('X-Spine-Summary');
      let sumObj = null;
      try { if (summaryHdr) sumObj = JSON.parse(summaryHdr); } catch {}
      const blob = await res.blob();
      const safeName = (store.project?.title || store.projectId || 'LayerCraft').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 32);
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `${safeName}_Spine42_Skeleton.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 8000);
      if (sumObj) {
        showToast(`已导出 Spine 4.2.40 专业骨架包：${sumObj.bones} 根骨骼 · ${sumObj.chains} 条多节链骨 · ${sumObj.weighted_meshes} 个权重网格 · ${sumObj.physics_constraints} 个物理约束！`);
      } else {
        showToast('已导出标准 Spine 4.2.40 专业骨架包 (.zip)！解压后可直接导入 Spine 4.2');
      }
    } catch (err) {
      showToast(`导出 Spine 4.2 失败：${err.message}`);
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        if (triggerBtn.id === 'btnExportSpine42Anim') triggerBtn.textContent = origText;
      }
    }
  };
  window.__lcTriggerExportSpine42 = exportCurrentProjectSpine42;
  $('btnExportSpine42Anim')?.addEventListener('click', (e) => exportCurrentProjectSpine42(e.currentTarget));

  // ==========================================================================
  // 独立全屏「真 Spine 4.2 绑骨工坊」+ 右侧真 Spine 骨骼层次树
  // ==========================================================================
  const clearAllCustomBones = () => {
    store.charAnim.userRig = { layers: {} };
    store.charAnim.roleOverrides = {};
    store.charAnim.customPivots = {};
    store.spineRig = null;
    saveUserRigMemory();
    saveSpineRigMemory();
    syncOnionRigSavedTag();
    renderRightBoneHierarchyTree();
    engine?.requestRender();
    showToast('已一键清空全部自定义骨骼、网格与 IK，已恢复默认自动焊点蒙皮');
  };

  const renderRightBoneHierarchyTree = () => {
    const bodyEl = $('rightBoneTreeBody');
    const badgeEl = $('btSummaryBadge');
    if (!bodyEl) return;
    if (!store.project?.tree) {
      bodyEl.innerHTML = '<div class="hint-text" style="padding:12px">打开拆分层工程后自动展示 Spine 骨骼层次树</div>';
      return;
    }

    // 优先展示真 Spine 4.2 绑骨工坊构建的真实嵌套骨骼树（root → 常规骨/飘带链/IK靶心 → [插槽+网格]）
    const rig = store.spineRig;
    if (rig && Array.isArray(rig.bones) && rig.bones.length > 1) {
      const ikCnt = (rig.ikConstraints || []).length;
      const slotCnt = Object.keys(rig.slots || {}).length;
      if (badgeEl) badgeEl.textContent = `${rig.bones.length} 骨 · ${ikCnt} IK · ${slotCnt} 槽`;

      const kidsByParent = new Map();
      for (const b of rig.bones) {
        const p = b.parent || '__TOP__';
        if (!kidsByParent.has(p)) kidsByParent.set(p, []);
        kidsByParent.get(p).push(b);
      }
      const slotsByBone = new Map();
      for (const sl of Object.values(rig.slots || {})) {
        const bid = sl.boneId || 'root';
        if (!slotsByBone.has(bid)) slotsByBone.set(bid, []);
        slotsByBone.get(bid).push(sl);
      }
      const renderBoneNode = (bone, depth) => {
        const icon = bone.id === 'root' ? '🌐'
          : bone.kind === 'ribbon' ? '🎀'
            : bone.kind === 'ik_target' ? '🎯'
              : bone.kind === 'ctrl' ? '✚' : '🦴';
        const pad = Math.min(72, depth * 11);
        const slotHtml = (slotsByBone.get(bone.id) || []).map((sl) => `
          <div class="bt-spine-slot" style="padding-left:${pad + 16}px" data-bt-edit="${sl.layerId}" title="点击进入工坊精修「${sl.name}」网格与权重">
            <span>⚪</span>
            <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${sl.layerId} · ${sl.name}</span>
            ${sl.mesh ? `<span class="spt-badge mesh">🕸️${sl.mesh.boundBoneIds?.length || 0}</span>` : ''}
          </div>
        `).join('');
        const childHtml = (kidsByParent.get(bone.id) || []).map((c) => renderBoneNode(c, depth + 1)).join('');
        return `
          <div class="bt-spine-node" style="margin-left:${pad}px" data-bt-bone="${bone.id}" title="点击进入真 Spine 工坊编辑此骨">
            <span class="bt-leaf-dot" style="background:${bone.color || '#38bdf8'}"></span>
            <span>${icon}</span>
            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600">${bone.name}</span>
            ${bone.length > 1 ? `<span class="spt-len">${Math.round(bone.length)}px</span>` : ''}
            ${bone.kind === 'ribbon' ? '<span class="spt-badge phys">物理</span>' : ''}
            ${bone.kind === 'ik_target' ? '<span class="spt-badge ik">IK</span>' : ''}
          </div>
          ${slotHtml}
          ${childHtml}
        `;
      };
      const root = rig.bones.find((b) => b.id === 'root') || rig.bones[0];
      bodyEl.innerHTML = renderBoneNode(root, 0);
      bodyEl.querySelectorAll('[data-bt-edit]').forEach((el) => {
        el.addEventListener('click', () => {
          if (store.charAnim.playing) setCharAnimPlaying(false, { silent: true });
          onionRigStudio.open({ autoPlay: false, focusLayerId: el.dataset.btEdit });
        });
      });
      bodyEl.querySelectorAll('[data-bt-bone]').forEach((el) => {
        el.addEventListener('click', () => {
          if (store.charAnim.playing) setCharAnimPlaying(false, { silent: true });
          onionRigStudio.open({ autoPlay: false });
          onionRigStudio.selectedBoneId = el.dataset.btBone;
          onionRigStudio._renderAllUI?.();
          onionRigStudio.requestRender?.();
        });
      });
      return;
    }

    const flat = flattenTree(store.project.tree)
      .filter((l) => l.exists && !l.is_original && !l.default_hidden);
    const uLayers = store.charAnim?.userRig?.layers || {};
    const total = flat.length;

    const groups = {
      body: [],
      head: [],
      hair: [],
      root: [],
    };
    let chainSum = 0;

    flat.forEach((l, idx) => {
      const zNorm = total > 1 ? (total - 1 - idx) / (total - 1) : 0.5;
      const role = classifyLayerRigRole(l, '', zNorm, store.charAnim?.roleOverrides, null);
      const autoPart = roleToOnionPart(role);
      const uCfg = uLayers[l.id];
      const part = (uCfg && (uCfg.handEdited || !(uCfg.part === 'fx_bg' && autoPart !== 'fx_bg')))
        ? uCfg.part
        : autoPart;
      const parentBone = (uCfg && (uCfg.handEdited || !(uCfg.part === 'fx_bg' && autoPart !== 'fx_bg')))
        ? (uCfg.parentBone || resolveAnatomicalParentBone(part, l.name || ''))
        : resolveAnatomicalParentBone(part, l.name || '');
      const chainCount = uCfg ? (uCfg.skip ? 0 : (uCfg.chains?.length || 0)) : 0;
      chainSum += chainCount;
      const pm = ONION_PART_META.find((p) => p.id === part) || ONION_PART_META[0];
      const item = { layer: l, part, parentBone, chainCount, skip: Boolean(uCfg?.skip), pm };
      if (parentBone === '头发总控') groups.hair.push(item);
      else if (parentBone === '头部') groups.head.push(item);
      else if (parentBone === '身体' || (parentBone || '').startsWith('chain:') || part === 'body') groups.body.push(item);
      else groups.root.push(item);
    });

    if (badgeEl) {
      badgeEl.textContent = chainSum > 0 ? `${flat.length}层 · ${chainSum}条链` : `${flat.length}层 · 待建骨`;
    }

    const renderLeaf = (it) => {
      const cntTxt = it.skip ? '刚体' : (it.chainCount > 0 ? `${it.chainCount}条链` : it.pm.label);
      const opts = [
        { val: '头发总控', label: '头发总控' },
        { val: '头部', label: '头部' },
        { val: '身体', label: '身体' },
        { val: 'root', label: 'root' },
      ];
      return `
        <div class="bt-leaf" data-bt-lid="${it.layer.id}">
          <div class="bt-leaf-top">
            <span class="bt-leaf-dot" style="background:${it.pm.color}"></span>
            <div class="bt-leaf-name" title="${it.layer.name}">${it.layer.id} · ${it.layer.name}</div>
          </div>
          <div class="bt-leaf-bot">
            <span class="bt-leaf-sub">${it.pm.label} · ${cntTxt}</span>
            <span class="bt-leaf-acts">
              <select class="bt-leaf-sel" data-bt-parent="${it.layer.id}" title="修改该层的解剖父骨骼">
                ${opts.map((o) => `<option value="${o.val}" ${it.parentBone === o.val ? 'selected' : ''}>${o.label}</option>`).join('')}
              </select>
              <button type="button" class="bt-leaf-edit" data-bt-edit="${it.layer.id}" title="在真 Spine 工坊中独显编辑该层骨骼">绑骨</button>
            </span>
          </div>
        </div>
      `;
    };

    bodyEl.innerHTML = `
      <div class="bt-branch">
        <div class="bt-branch-head">🌐 root（全局根骨）</div>
        <div class="bt-branch-children">
          <div class="bt-branch">
            <div class="bt-branch-head" style="color:#10b981">🟢 身体（躯干 / 四肢 / 飘带 / 裙摆）</div>
            <div class="bt-branch-children">
              <div class="bt-branch">
                <div class="bt-branch-head" style="color:#22c55e">🟢 脖颈 → 头部（脸 / 五官 / 2.5D 转头）</div>
                <div class="bt-branch-children">
                  ${groups.head.map(renderLeaf).join('')}
                  <div class="bt-branch">
                    <div class="bt-branch-head" style="color:#38bdf8">🔵 头发总控（全部头发层 · ${groups.hair.length}层）</div>
                    <div class="bt-branch-children">
                      ${groups.hair.length ? groups.hair.map(renderLeaf).join('') : '<div class="hint-text" style="font-size:11px;padding:3px 6px">暂无头发层</div>'}
                    </div>
                  </div>
                </div>
              </div>
              ${groups.body.map(renderLeaf).join('')}
            </div>
          </div>
          ${groups.root.length ? `
          <div class="bt-branch">
            <div class="bt-branch-head" style="color:#5ef2d6">✨ 场景与独立粒子（${groups.root.length}层）</div>
            <div class="bt-branch-children">
              ${groups.root.map(renderLeaf).join('')}
            </div>
          </div>` : ''}
        </div>
      </div>
    `;

    bodyEl.querySelectorAll('.bt-leaf-sel').forEach((sel) => {
      sel.addEventListener('change', () => {
        const lid = sel.dataset.btParent;
        if (!store.charAnim.userRig) store.charAnim.userRig = { layers: {} };
        if (!store.charAnim.userRig.layers[lid]) {
          store.charAnim.userRig.layers[lid] = { part: 'body', parentBone: sel.value, chains: [], skip: false, handEdited: true };
        } else {
          store.charAnim.userRig.layers[lid].parentBone = sel.value;
          store.charAnim.userRig.layers[lid].handEdited = true;
        }
        saveUserRigMemory();
        renderRightBoneHierarchyTree();
        engine?.requestRender();
        showToast(`已将 ${lid} 挂入父骨「${sel.value}」`);
      });
    });
    bodyEl.querySelectorAll('.bt-leaf-edit').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lid = btn.dataset.btEdit;
        if (store.charAnim.playing) setCharAnimPlaying(false, { silent: true });
        onionRigStudio.open({ autoPlay: false, focusLayerId: lid });
      });
    });
  };
  window.__lcRenderRightBoneTree = renderRightBoneHierarchyTree;

  const syncOnionRigSavedTag = () => {
    const el = $('onionRigSavedTag');
    if (!el) return;
    const rig = store.spineRig;
    if (rig && Array.isArray(rig.bones) && rig.bones.length > 1) {
      const ribbonCnt = rig.bones.filter((b) => b.kind === 'ribbon').length;
      const ikCnt = (rig.ikConstraints || []).length;
      const meshCnt = Object.values(rig.slots || {}).filter((s) => s?.mesh?.verts?.length).length;
      el.textContent = `已保存真 Spine 骨架：${rig.bones.length} 骨（含 ${ribbonCnt} 飘带骨 · ${ikCnt} IK · ${meshCnt} 权重网格）`;
    } else {
      el.textContent = '0 Token 纯本地 · 支持常规长骨/2-Bone IK/递减飘带物理链/饼图权重';
    }
    if (store.rightPanelTab === 'bones') renderRightBoneHierarchyTree();
  };
  window.__lcSyncOnionRigSavedTag = syncOnionRigSavedTag;

  const onionRigStudio = new SpineRigStudio({
    engine,
    showToast,
    onSavedChange: () => syncOnionRigSavedTag(),
    onApplyAndPlay: () => {
      store.charAnim.showRig = true;
      syncCharAnimHud();
      setCharAnimPlaying(true, { silent: true });
      renderRightBoneHierarchyTree();
      engine?.requestRender();
      showToast('已应用真 Spine 4.2 骨架并开启 60fps 飘带物理与蒙皮预览（导出 Spine 4.2 将 1:1 输出骨骼/IK/权重）');
    },
  });
  const openOnionStudio = (autoPlay) => {
    if (store.charAnim.playing) setCharAnimPlaying(false, { silent: true });
    onionRigStudio.open({ autoPlay });
  };
  $('btnOnionAutoRig')?.addEventListener('click', () => openOnionStudio(true));
  $('btnOnionManualRig')?.addEventListener('click', () => openOnionStudio(false));
  $('btnOnionClearAllSide')?.addEventListener('click', clearAllCustomBones);
  $('btnViewOnionRig')?.addEventListener('click', () => openOnionStudio(false));
  $('btnBtOpenAuto')?.addEventListener('click', () => openOnionStudio(true));
  $('btnBtOpenManual')?.addEventListener('click', () => openOnionStudio(false));
  $('btnBtClearAll')?.addEventListener('click', clearAllCustomBones);

  $('wsTabsTrack')?.querySelectorAll('.ws-tab').forEach((btn) => {
    btn.onclick = () => applyWorkspaceMode(btn.dataset.wsTab, { persist: true });
  });
  window.__lcSwitchWorkspaceByIndex = (idx) => {
    if (idx >= 0 && idx < WS_DEFINITIONS.length) {
      applyWorkspaceMode(WS_DEFINITIONS[idx].id, { persist: true });
    }
  };

  // 1. 眼平视口检视与质检行动条 (#canvasViewStrip) 绑定：SAI2 风格画布背景调整面板
  $('btnViewBgCycle')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const pop = $('canvasBgPopover');
    if (!pop) return;
    const nextOpen = pop.hidden;
    if ($('actionHistoryPopover')) $('actionHistoryPopover').hidden = true;
    if ($('penHistoryPopover')) $('penHistoryPopover').hidden = true;
    if ($('penColorPopover')) $('penColorPopover').hidden = true;
    pop.hidden = !nextOpen;
    if (nextOpen) {
      const rect = $('btnViewBgCycle').getBoundingClientRect();
      pop.style.top = `${Math.min(window.innerHeight - 360, Math.round(rect.bottom + 6))}px`;
      pop.style.left = `${Math.max(12, Math.min(window.innerWidth - 298, Math.round(rect.left)))}px`;
      syncCanvasBgColorUi();
  const labPos = cfg.layerBarPosition === 'bottom' ? 'bottom' : 'top';
  const labEl = $('layerActionsBar');
  if (labEl) {
    labEl.classList.toggle('is-top', labPos === 'top');
    labEl.classList.toggle('is-bottom', labPos === 'bottom');
  }
    }
  });
  $('btnCloseCanvasBg')?.addEventListener('click', () => {
    if ($('canvasBgPopover')) $('canvasBgPopover').hidden = true;
  });
  document.querySelectorAll('.cbg-mode-btn[data-cbg-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.cbgMode;
      if (m) setViewMode(m);
      syncCanvasBgColorUi();
  const labPos = cfg.layerBarPosition === 'bottom' ? 'bottom' : 'top';
  const labEl = $('layerActionsBar');
  if (labEl) {
    labEl.classList.toggle('is-top', labPos === 'top');
    labEl.classList.toggle('is-bottom', labPos === 'bottom');
  }
    });
  });
  const bgSvWrap = $('bgSvWrap');
  if (bgSvWrap) {
    let draggingBgSv = false;
    const pickBgSv = (ev, persist) => {
      const rect = bgSvWrap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      _bgHsv.s = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      _bgHsv.v = Math.max(0, Math.min(1, 1 - (ev.clientY - rect.top) / rect.height));
      const rgb = _hsvToRgb(_bgHsv.h, _bgHsv.s, _bgHsv.v);
      applyCustomCanvasBgColor(_rgbToHex(rgb.r, rgb.g, rgb.b), { persist, keepHue: true });
    };
    bgSvWrap.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      draggingBgSv = true;
      bgSvWrap.setPointerCapture?.(ev.pointerId);
      pickBgSv(ev, false);
    });
    bgSvWrap.addEventListener('pointermove', (ev) => {
      if (!draggingBgSv) return;
      pickBgSv(ev, false);
    });
    const endBgSv = (ev) => {
      if (!draggingBgSv) return;
      draggingBgSv = false;
      pickBgSv(ev, true);
    };
    bgSvWrap.addEventListener('pointerup', endBgSv);
    bgSvWrap.addEventListener('pointercancel', endBgSv);
  }
  if ($('bgHueSlider')) {
    const onBgHue = (persist) => {
      _bgHsv.h = Math.max(0, Math.min(360, Number($('bgHueSlider').value) || 0));
      const rgb = _hsvToRgb(_bgHsv.h, _bgHsv.s, _bgHsv.v);
      applyCustomCanvasBgColor(_rgbToHex(rgb.r, rgb.g, rgb.b), { persist, keepHue: true });
    };
    $('bgHueSlider').oninput = () => onBgHue(false);
    $('bgHueSlider').onchange = () => onBgHue(true);
  }
  if ($('bgHexInput')) {
    const commitBgHex = (persist) => {
      let v = ($('bgHexInput').value || '').trim();
      if (v && !v.startsWith('#')) v = `#${v}`;
      if (/^#[0-9a-f]{6}$/i.test(v)) applyCustomCanvasBgColor(v, { persist });
    };
    $('bgHexInput').oninput = () => commitBgHex(false);
    $('bgHexInput').onchange = () => commitBgHex(true);
  }
  const commitBgRgb = (persist) => {
    const r = Math.max(0, Math.min(255, Number($('bgRInput')?.value) || 0));
    const g = Math.max(0, Math.min(255, Number($('bgGInput')?.value) || 0));
    const b = Math.max(0, Math.min(255, Number($('bgBInput')?.value) || 0));
    applyCustomCanvasBgColor(_rgbToHex(r, g, b), { persist });
  };
  ['bgRInput', 'bgGInput', 'bgBInput'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.oninput = () => commitBgRgb(false);
    el.onchange = () => commitBgRgb(true);
  });
  $('btnViewWipe')?.addEventListener('click', () => {
    const nextWipe = store.viewMode !== 'wipe';
    if (nextWipe) {
      if (store.view3d) toggleView3d(false);
      if (store.overlapHeatmap) toggleOverlapHeatmap(false);
      if (store.sideCompare) store.sideCompare = false;
    }
    setViewMode(nextWipe ? 'wipe' : 'onion');
  });
  $('btnViewAutoScan')?.addEventListener('click', () => {
    runQcAutoScan();
  });
  $('btnViewQcGate')?.addEventListener('click', () => {
    if (qcGate.active) stopQcGate();
    else startQcGate('showcase');
  });

  // 2. 真实锁透明像素 (#btnAlphaLock + / 快捷键)
  const toggleAlphaLock = () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.kind === 'folder' || node.is_original) {
      showToast('请先选中一个拆分图层再切换锁透明');
      return;
    }
    const next = !store.alphaLock?.[node.id];
    store.alphaLock[node.id] = next;
    renderLayerTree($('layerTree'), treeCallbacks);
    syncToolbarStates();
    showToast(next ? `已锁定「${node.name}」透明像素 (/)` : `已解除「${node.name}」透明锁定`);
  };
  window.__lcToggleAlphaLock = toggleAlphaLock;
  $('btnAlphaLock')?.addEventListener('click', toggleAlphaLock);

  // 3. 统一导出弹窗 (#exportModal) 按钮绑定
  $('btnExpBigPsd')?.addEventListener('click', () => window.__lcTriggerExportPsd?.());
  $('btnExpBigZip')?.addEventListener('click', () => window.__lcTriggerExportZip?.());
  $('btnExpBigSpine42')?.addEventListener('click', () => {
    if ($('exportModal')) $('exportModal').hidden = true;
    window.__lcTriggerExportSpine42?.();
  });
  $('btnExpBigQc')?.addEventListener('click', () => {
    if ($('exportModal')) $('exportModal').hidden = true;
    applyWorkspaceMode('work', { persist: true, silent: true });
    startQcGate('showcase');
  });
  $('btnExpBigRecord')?.addEventListener('click', () => {
    if ($('exportModal')) $('exportModal').hidden = true;
    applyWorkspaceMode('work', { persist: true, silent: true });
    startShowcase({ mode: 'stack' });
  });
  $('btnExpBigOpenDir')?.addEventListener('click', () => window.__lcOpenOutputsDir?.());

  // 4. 拆层工作区左侧台 (#splitConsolePane) 按钮绑定
  $('scBtnAiPlan')?.addEventListener('click', () => {
    const emptyGuideBtn = $('btnGuideAiPlan');
    if (emptyGuideBtn && $('emptyProjectGuide') && !$('emptyProjectGuide').hidden) {
      emptyGuideBtn.click();
    } else {
      $('btnOpenPlanner')?.click();
    }
  });
  $('scBtnRunSingle')?.addEventListener('click', () => {
    if ($('btnTodoAiSingle') && $('todoLayerQuickPanel') && !$('todoLayerQuickPanel').hidden) {
      $('btnTodoAiSingle').click();
    } else {
      $('btnStartSplit')?.click();
    }
  });
  $('scBtnUploadPng')?.addEventListener('click', () => $('btnUploadLayerPng')?.click());
  $('scBtnAiChat')?.addEventListener('click', () => switchRightTab('ai', { expand: true }));
  $('scBtnGoRetouchPen')?.addEventListener('click', () => {
    applyWorkspaceMode('work', { persist: true });
    setTool('pen');
  });

  // 4b. 本地零成本引擎（See-Through Fast / ComfyUI）自动探测与一键调用
  let _lastLocalEngines = null;
  const refreshLocalEnginesStatus = async ({ silent = false } = {}) => {
    const bSt = $('badgeSeeThrough');
    const bCf = $('badgeComfyLocal');
    const savedUrl = localStorage.getItem('lc_comfy_url_v1') || 'http://127.0.0.1:8188';
    try {
      const res = await API.getLocalEngines(savedUrl);
      if (!res?.ok) return;
      _lastLocalEngines = res;
      const st = res.seethrough || {};
      const cf = res.comfyui || {};
      if (bSt) {
        bSt.className = `eng-pill ${st.ready ? 'ready' : (st.installed ? 'warn' : '')}`;
        bSt.textContent = st.ready
          ? '✓ See-Through 就绪'
          : (st.installed ? 'See-Through 缺权重' : '未检测到 See-Through');
        bSt.title = st.dir ? `本地目录：${st.dir}` : '未在本机发现 see-through-fast';
      }
      if (bCf) {
        bCf.className = `eng-pill ${cf.running ? 'ready' : (cf.installed ? 'warn' : '')}`;
        bCf.textContent = cf.running
          ? `✓ ComfyUI 在线${cf.vram_total_gb ? ` (${cf.vram_total_gb}G)` : ''}`
          : (cf.installed ? 'ComfyUI 已装(未启动)' : 'ComfyUI 未连接');
        bCf.title = cf.running
          ? `${cf.url} · ${cf.gpu || 'GPU'} · 剩余显存 ${cf.vram_free_gb}G`
          : (cf.installed_dir ? `已发现本机安装目录：${cf.installed_dir}（启动后自动在线）` : `地址：${cf.url}`);
      }
      if (!silent) {
        showToast(`探测完成：See-Through ${st.ready ? '就绪' : '未就绪'} · ComfyUI ${cf.running ? '在线' : (cf.installed ? '已安装未启动' : '未连接')}`);
      }
    } catch (err) {
      if (!silent) showToast(`本地引擎探测失败：${err.message}`);
    }
  };
  window.__lcRefreshLocalEngines = refreshLocalEnginesStatus;
  $('scBtnPingLocalEngines')?.addEventListener('click', () => refreshLocalEnginesStatus({ silent: false }));

  $('scBtnRunSeeThrough')?.addEventListener('click', async () => {
    if (!store.projectId) {
      showToast('请先打开或新建一个工程');
      return;
    }
    const mode = $('seethroughModeSel')?.value || 'nf4_1280';
    const btn = $('scBtnRunSeeThrough');
    if (btn) btn.disabled = true;
    try {
      const res = await API.runSeeThroughSplit(store.projectId, mode);
      if (!res?.ok) {
        showToast(res?.error || '启动 See-Through 失败');
        return;
      }
      if ($('liveSplitHud')) $('liveSplitHud').hidden = false;
      if ($('liveSplitText')) $('liveSplitText').textContent = 'See-Through 本地推理拆层中...';
      showToast('已启动本机 See-Through Fast 全自动拆层（免 API，完成后自动导入透明图层）！');
      window.__lcPollSplitStatus?.();
    } catch (err) {
      showToast(`启动 See-Through 失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const openComfySplitModal = async () => {
    const modal = $('comfySplitModal');
    if (!modal) return;
    const savedUrl = localStorage.getItem('lc_comfy_url_v1') || 'http://127.0.0.1:8188';
    const savedWf = localStorage.getItem('lc_comfy_split_wf_v1') || '';
    if ($('comfySplitUrlInp')) $('comfySplitUrlInp').value = savedUrl;
    if ($('comfySplitWorkflowTa')) $('comfySplitWorkflowTa').value = savedWf;
    modal.hidden = false;
    await runComfySplitPing(true);
  };

  const runComfySplitPing = async (quiet = false) => {
    const url = ($('comfySplitUrlInp')?.value || 'http://127.0.0.1:8188').trim();
    localStorage.setItem('lc_comfy_url_v1', url);
    const box = $('comfySplitStatusBox');
    if (box) box.textContent = `正在检测 ${url} ...`;
    try {
      const res = await API.pingComfyUI(url);
      const cf = res?.comfyui || {};
      if (cf.running) {
        if (box) {
          box.innerHTML = `<span style="color:#34d399;font-weight:700">✓ ComfyUI 已在线连接</span>（${cf.url}）<br>显卡：${cf.gpu || '已识别'} · 显存剩余 ${cf.vram_free_gb}G / ${cf.vram_total_gb}G · PyTorch ${cf.pytorch || '-'}`;
        }
      } else if (cf.installed) {
        if (box) {
          box.innerHTML = `<span style="color:#fbbf24;font-weight:700">⚡ 已检测到本机 ComfyUI 安装目录</span>：<code>${cf.installed_dir}</code><br>当前端口 <code>${cf.url}</code> 尚未启动，请先双击启动 ComfyUI 后再点「检测连接」。`;
        }
      } else {
        if (box) {
          box.innerHTML = `<span style="color:#f87171;font-weight:700">✕ 未连接到 ComfyUI</span>（${cf.url}）<br>${cf.error || '请确认服务已启动且端口一致。'}`;
        }
      }
      refreshLocalEnginesStatus({ silent: true });
      if (!quiet) showToast(cf.running ? 'ComfyUI 连接成功！' : 'ComfyUI 当前未运行');
    } catch (err) {
      if (box) box.textContent = `连接检测失败：${err.message}`;
    }
  };

  $('scBtnComfySplit')?.addEventListener('click', () => openComfySplitModal());
  $('btnCloseComfySplitModal')?.addEventListener('click', () => { if ($('comfySplitModal')) $('comfySplitModal').hidden = true; });
  $('comfySplitModal')?.addEventListener('click', (e) => { if (e.target === $('comfySplitModal')) $('comfySplitModal').hidden = true; });
  $('btnComfySplitPing')?.addEventListener('click', () => runComfySplitPing(false));
  $('btnComfySplitSave')?.addEventListener('click', () => {
    localStorage.setItem('lc_comfy_url_v1', ($('comfySplitUrlInp')?.value || 'http://127.0.0.1:8188').trim());
    localStorage.setItem('lc_comfy_split_wf_v1', $('comfySplitWorkflowTa')?.value || '');
    showToast('已保存本地 ComfyUI 地址与拆层工作流 JSON');
  });
  $('btnComfySplitRun')?.addEventListener('click', async () => {
    if (!store.projectId) { showToast('请先打开工程'); return; }
    const url = ($('comfySplitUrlInp')?.value || 'http://127.0.0.1:8188').trim();
    const workflow = ($('comfySplitWorkflowTa')?.value || '').trim();
    localStorage.setItem('lc_comfy_url_v1', url);
    localStorage.setItem('lc_comfy_split_wf_v1', workflow);
    if (!workflow) {
      showToast('请先粘贴 ComfyUI 的 API Workflow JSON（Export API 格式）');
      return;
    }
    const btn = $('btnComfySplitRun');
    if (btn) { btn.disabled = true; btn.textContent = 'ComfyUI 推理中...'; }
    try {
      const res = await API.runComfyUiSplit(store.projectId, { url, workflow });
      if (!res?.ok) {
        showToast(`ComfyUI 执行失败：${res?.error || '未知错误'}`);
        return;
      }
      if ($('comfySplitModal')) $('comfySplitModal').hidden = true;
      await loadProject({ isRefresh: false });
      showToast(`ComfyUI 完成！已自动导入 ${res.imported_count} 个透明图层到当前工程`);
    } catch (err) {
      showToast(`ComfyUI 执行失败：${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '运行工作流并导入图层'; }
    }
  });
  // 初始化后静默探测一次本机引擎状态
  setTimeout(() => refreshLocalEnginesStatus({ silent: true }), 900);

  // 5. 暗房安全型特殊视图退出浮标 (#activeModeExitBar)
  window.__lcSyncActiveModeExitBar = () => {
    const bar = $('activeModeExitBar');
    if (!bar) return;
    const chips = [];
    if (store.fullscreenCanvas) {
      chips.push({
        label: '全屏纯画布',
        onExit: () => {
          store.fullscreenCanvas = false;
          document.body.classList.remove('fullscreen-canvas');
          window.__lcSyncActiveModeExitBar?.();
          requestAnimationFrame(() => { engine?.resize?.(); engine?.requestRender?.(); });
        },
      });
    }
    if (showcase.active) {
      const total = getShowcaseTotalSteps();
      chips.push({ label: `分层展示 ${showcase.step}/${total}`, onExit: () => stopShowcase({ restore: true }) });
    }
    if (qcGate?.active) chips.push({ label: '4步全检', onExit: () => stopQcGate() });
    if (store.view3d) chips.push({ label: '3D 景深展开', onExit: () => toggleView3d(false) });
    if (store.sideCompare && (!showcase.active || showcase.backup?.sideCompare)) {
      chips.push({ label: '并排原画比对', onExit: () => $('btnSideCompare')?.click() });
    }
    if (!store.sideCompare && store.viewMode === 'wipe') chips.push({ label: '卷帘对比', onExit: () => setViewMode('onion') });
    if (['black', 'white', 'green'].includes(store.viewMode)) {
      const nm = store.viewMode === 'black' ? '纯黑盲审底' : (store.viewMode === 'white' ? '纯白盲审底' : '亮绿盲审底');
      chips.push({ label: nm, onExit: () => setViewMode('onion') });
    }
    if (store.charAnim?.playing) chips.push({ label: '人物动态测试', onExit: () => setCharAnimPlaying(false) });
    if (store.liveShake) chips.push({ label: '微动巡检', onExit: () => stopLiveShake() });
    if (store.overlapHeatmap) chips.push({ label: '重叠透视镜', onExit: () => toggleOverlapHeatmap(false) });
    if (store.soloTargetId) chips.push({ label: `独显 ${store.soloTargetId}`, onExit: () => $('btnExitSolo')?.click() });
    bar.hidden = chips.length === 0;
    bar.innerHTML = '';
    for (const c of chips) {
      const el = document.createElement('div');
      el.className = 'ame-chip';
      el.innerHTML = `<span>${c.label}</span><button type="button" class="ame-chip-close">✕ 退出</button>`;
      el.querySelector('button').onclick = c.onExit;
      bar.appendChild(el);
    }
  };

  // 6. SAI2 实时导航器小窗
  const navCard = $('saiNavigatorCard');
  const navCanvas = $('navMiniCanvas');
  let lastNavGeo = null;
  let navDragging = false;
  const setNavCollapsed = (collapsed, save = true) => {
    if (!navCard) return;
    navCard.classList.toggle('is-collapsed', !!collapsed);
    if ($('btnToggleNavBody')) $('btnToggleNavBody').textContent = collapsed ? '▸' : '▾';
    if (save) settings.update({ showNavigator: !collapsed });
    if (!collapsed) requestAnimationFrame(() => window.__lcRenderNavigator?.());
  };
  setNavCollapsed(settings.data.showNavigator === false, false);
  $('btnToggleNavBody')?.addEventListener('click', () => {
    setNavCollapsed(!navCard?.classList.contains('is-collapsed'), true);
  });
  $('btnNavFlip')?.addEventListener('click', () => {
    store.flipX = !store.flipX;
    syncToolbarStates();
    engine?.requestRender();
  });
  $('btnNavFit')?.addEventListener('click', () => engine?.fitToViewport(48));
  $('btnNavRotReset')?.addEventListener('click', () => {
    store.rotation = 0;
    syncToolbarStates();
    engine?.requestRender();
  });
  $('navZoomSlider')?.addEventListener('input', (e) => {
    const pct = Math.max(15, Math.min(400, Number(e.target.value) || 100));
    engine?.setZoom(pct / 100);
  });

  const panFromNavPointer = (ev) => {
    if (!navCanvas || !lastNavGeo || !store.project) return;
    const rect = navCanvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    let artX = (mx - lastNavGeo.ox) / Math.max(0.0001, lastNavGeo.scale);
    const artY = (my - lastNavGeo.oy) / Math.max(0.0001, lastNavGeo.scale);
    if (store.flipX) artX = lastNavGeo.cw - artX;
    artX = Math.max(0, Math.min(lastNavGeo.cw, artX));
    const clampedY = Math.max(0, Math.min(lastNavGeo.ch, artY));
    engine?.panToArtworkCenter(artX, clampedY);
  };
  if (navCanvas) {
    navCanvas.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      navDragging = true;
      navCanvas.setPointerCapture?.(ev.pointerId);
      panFromNavPointer(ev);
    });
    navCanvas.addEventListener('pointermove', (ev) => {
      if (navDragging) panFromNavPointer(ev);
    });
    const endNavDrag = () => { navDragging = false; };
    navCanvas.addEventListener('pointerup', endNavDrag);
    navCanvas.addEventListener('pointercancel', endNavDrag);
  }
  window.__lcRenderNavigator = () => {
    if ($('navZoomBadge')) $('navZoomBadge').textContent = `${Math.round((store.zoom || 1) * 100)}%`;
    if ($('navZoomSlider') && document.activeElement !== $('navZoomSlider')) {
      $('navZoomSlider').value = String(Math.max(15, Math.min(400, Math.round((store.zoom || 1) * 100))));
    }
    if ($('btnNavFlip')) $('btnNavFlip').classList.toggle('active', !!store.flipX);
    if ($('btnNavRotReset')) $('btnNavRotReset').textContent = `${Math.round(store.rotation || 0)}°`;
    if (!navCanvas || navCard?.classList.contains('is-collapsed') || $('layerPane')?.classList.contains('collapsed')) return;
    lastNavGeo = engine?.renderNavigator?.(navCanvas) || null;
  };

  // 7. 手抖修正 + 快捷笔刷尺寸按钮组
  store.brushStabilizer = Math.max(0, Math.min(7, Number(settings.data.brushStabilizer) || 0));
  const setBrushStabilizer = (val) => {
    const v = Math.max(0, Math.min(7, Number(val) || 0));
    store.brushStabilizer = v;
    settings.update({ brushStabilizer: v });
    syncBrushHud();
  };
  $('brushStabSel')?.addEventListener('change', (e) => {
    setBrushStabilizer(e.target.value);
    showToast(store.brushStabilizer > 0 ? `已开启手抖修正 S-${store.brushStabilizer}` : '已关闭手抖修正');
  });
  document.querySelectorAll('#brushQuickSizes .sz-pill').forEach((btn) => {
    btn.onclick = () => {
      const sz = Math.max(2, Math.min(360, Number(btn.dataset.bsz) || 24));
      store.brushSize = sz;
      syncBrushHud();
      engine?.requestRender();
    };
  });

  // 8. 固定停靠左侧控制台拖拽调宽 & 一键折叠（零悬浮窗口）
  const initFixedConsolePane = (paneId, lsKey) => {
    const pane = $(paneId);
    if (!pane) return;
    const state = { width: 272, collapsed: false };
    try {
      const raw = JSON.parse(localStorage.getItem(lsKey) || '{}');
      if (raw.width >= 210 && raw.width <= 440) state.width = raw.width;
      if (typeof raw.collapsed === 'boolean') state.collapsed = raw.collapsed;
    } catch (e) {}
    const saveState = () => { try { localStorage.setItem(lsKey, JSON.stringify(state)); } catch (e) {} };
    const apply = () => {
      pane.style.setProperty('--console-w', `${state.width}px`);
      pane.classList.toggle('collapsed', !!state.collapsed);
      requestAnimationFrame(() => { engine?.resize?.(); engine?.requestRender?.(); });
    };
    apply();

    const resizer = pane.querySelector('[data-console-resize]');
    if (resizer) {
      resizer.addEventListener('dblclick', () => {
        state.width = 272;
        saveState();
        apply();
      });
      resizer.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || state.collapsed) return;
        ev.preventDefault();
        const startX = ev.clientX;
        const startW = state.width;
        resizer.classList.add('dragging');
        resizer.setPointerCapture?.(ev.pointerId);
        const onMove = (mev) => {
          state.width = Math.max(210, Math.min(440, Math.round(startW + (mev.clientX - startX))));
          pane.style.setProperty('--console-w', `${state.width}px`);
        };
        const onUp = () => {
          resizer.classList.remove('dragging');
          resizer.removeEventListener('pointermove', onMove);
          resizer.removeEventListener('pointerup', onUp);
          resizer.removeEventListener('pointercancel', onUp);
          saveState();
          engine?.resize?.();
          engine?.requestRender?.();
        };
        resizer.addEventListener('pointermove', onMove);
        resizer.addEventListener('pointerup', onUp);
        resizer.addEventListener('pointercancel', onUp);
      });
    }
    pane.querySelector('[data-console-collapse]')?.addEventListener('click', () => {
      state.collapsed = true; saveState(); apply();
    });
    pane.querySelector('[data-console-expand]')?.addEventListener('click', () => {
      state.collapsed = false; saveState(); apply();
    });
  };
  initFixedConsolePane('splitConsolePane', 'lc_split_console_v2');
  initFixedConsolePane('fxConsolePane', 'lc_fx_console_v2');

  // 9. 底栏实时内存与暂存盘监控
  const applyBarState = (el, pct) => {
    if (!el) return;
    el.style.width = `${Math.max(2, Math.min(100, pct))}%`;
    el.classList.toggle('warn', pct >= 72 && pct < 88);
    el.classList.toggle('danger', pct >= 88);
  };
  const pollSystemMetrics = async () => {
    if (document.hidden) return;
    try {
      const m = await API.getSystemMetrics();
      if (!m?.ok) return;
      const rPct = Number(m.ram_percent || 0);
      const dPct = Number(m.disk_percent || 0);
      applyBarState($('smRamFill'), rPct);
      if ($('smRamVal')) $('smRamVal').textContent = `${rPct}%`;
      applyBarState($('smDiskFill'), dPct);
      if ($('smDiskLbl')) $('smDiskLbl').textContent = m.disk_drive ? `暂存盘 ${m.disk_drive}` : '暂存盘';
      if ($('smDiskVal')) $('smDiskVal').textContent = `${dPct}%`;
      if ($('sysMetricsPill')) {
        $('sysMetricsPill').title = `内存：${m.ram_used_gb}/${m.ram_total_gb} GB (${rPct}%) · 暂存盘 (${m.disk_drive}) 剩余 ${m.disk_free_gb} GB · 点击切换暂存盘`;
      }
    } catch (e) {}
  };
  $('sysMetricsPill')?.addEventListener('click', () => openSettingsModal('storage'));
  pollSystemMetrics();
  setInterval(pollSystemMetrics, 6000);

  // 10. PS 式模块化工作区布局与自定义预设（显隐模块 / 左右停靠 / 栏宽 / 预设保存与一键切换）
  const BUILTIN_WS_LAYOUT_PRESETS = [
    {
      id: 'ps_default',
      name: 'PS 默认',
      builtin: true,
      modules: { toolDock: true, viewStrip: true, sidePane: true, navigator: true, statusBar: true, dockSide: 'ps', sidePaneWidth: 276, sideTab: 'layers' },
    },
    {
      id: 'sai_left',
      name: 'SAI 左栏',
      builtin: true,
      modules: { toolDock: true, viewStrip: true, sidePane: true, navigator: true, statusBar: true, dockSide: 'sai', sidePaneWidth: 280, sideTab: 'layers' },
    },
    {
      id: 'focus_retouch',
      name: '精修大画布',
      builtin: true,
      modules: { toolDock: true, viewStrip: true, sidePane: true, navigator: false, statusBar: true, dockSide: 'ps', sidePaneWidth: 246, sideTab: 'layers' },
    },
    {
      id: 'zen_canvas',
      name: '极简纯画布',
      builtin: true,
      modules: { toolDock: true, viewStrip: false, sidePane: false, navigator: false, statusBar: false, dockSide: 'ps', sidePaneWidth: 276, sideTab: 'layers' },
    },
    {
      id: 'qc_inspect',
      name: '质检审图台',
      builtin: true,
      modules: { toolDock: false, viewStrip: true, sidePane: true, navigator: true, statusBar: true, dockSide: 'ps', sidePaneWidth: 304, sideTab: 'inspector' },
    },
  ];

  const getDefaultWsModules = () => ({ ...BUILTIN_WS_LAYOUT_PRESETS[0].modules });
  const getWsModules = () => ({
    ...getDefaultWsModules(),
    ...(settings.data.workspaceModules || {}),
  });
  const getAllWsPresets = () => [
    ...BUILTIN_WS_LAYOUT_PRESETS,
    ...((Array.isArray(settings.data.workspacePresets) ? settings.data.workspacePresets : []).filter((p) => p && p.id && p.name)),
  ];

  const syncWsLayoutPopoverUI = () => {
    const mods = getWsModules();
    const activeId = settings.data.activeWorkspacePreset || 'ps_default';
    const allPresets = getAllWsPresets();
    const curPreset = allPresets.find((p) => p.id === activeId);
    if ($('topWsLayoutLabel')) {
      $('topWsLayoutLabel').textContent = curPreset ? `布局·${curPreset.name}` : '布局·自定义';
    }
    if ($('wslModTools')) $('wslModTools').checked = mods.toolDock !== false;
    if ($('wslModViewStrip')) $('wslModViewStrip').checked = mods.viewStrip !== false;
    if ($('wslModSidePane')) $('wslModSidePane').checked = mods.sidePane !== false;
    if ($('wslModNavigator')) $('wslModNavigator').checked = mods.navigator !== false;
    if ($('wslModStatusBar')) $('wslModStatusBar').checked = mods.statusBar !== false;
    if ($('wslDockRight')) $('wslDockRight').classList.toggle('active', mods.dockSide !== 'sai');
    if ($('wslDockLeft')) $('wslDockLeft').classList.toggle('active', mods.dockSide === 'sai');
    if ($('wslTabLayers')) $('wslTabLayers').classList.toggle('active', mods.sideTab !== 'inspector');
    if ($('wslTabInspector')) $('wslTabInspector').classList.toggle('active', mods.sideTab === 'inspector');
    const w = Math.max(220, Math.min(420, Number(mods.sidePaneWidth) || 276));
    if ($('wslSideWidthRange')) $('wslSideWidthRange').value = String(w);
    if ($('wslSideWidthVal')) $('wslSideWidthVal').textContent = `${w}px`;
    if ($('btnUpdateWsPresetCur')) {
      $('btnUpdateWsPresetCur').hidden = !(curPreset && !curPreset.builtin);
    }

    const grid = $('wslPresetsGrid');
    if (grid) {
      grid.innerHTML = '';
      allPresets.forEach((preset) => {
        const chip = document.createElement('div');
        chip.className = `wsl-preset-chip${preset.id === activeId ? ' active' : ''}`;
        chip.dataset.wsPresetId = preset.id;
        const lbl = document.createElement('span');
        lbl.textContent = preset.name;
        chip.appendChild(lbl);
        chip.onclick = (e) => {
          if (e.target.closest('.wsl-del')) return;
          applyWorkspaceModules({ ...getDefaultWsModules(), ...(preset.modules || {}) }, { persist: true, presetId: preset.id });
          showToast(`已切换工作区布局：${preset.name}`);
        };
        if (!preset.builtin) {
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'wsl-del';
          del.title = '删除此自定义预设';
          del.textContent = '×';
          del.onclick = async (e) => {
            e.stopPropagation();
            if (!(await appConfirm(`确定删除自定义工作区预设「${preset.name}」吗？`, { title: '删除布局预设', okText: '删除', danger: true }))) return;
            const nextList = (settings.data.workspacePresets || []).filter((x) => x.id !== preset.id);
            const nextActive = activeId === preset.id ? 'custom' : activeId;
            await settings.update({ workspacePresets: nextList, activeWorkspacePreset: nextActive });
            syncWsLayoutPopoverUI();
            showToast(`已删除预设「${preset.name}」`);
          };
          chip.appendChild(del);
        }
        grid.appendChild(chip);
      });
    }
  };

  const applyWorkspaceModules = (mods, { persist = true, presetId = null } = {}) => {
    const m = { ...getDefaultWsModules(), ...(mods || {}) };
    document.body.classList.toggle('mod-hide-tools', m.toolDock === false);
    document.body.classList.toggle('mod-hide-viewstrip', m.viewStrip === false);
    document.body.classList.toggle('mod-hide-sidepane', m.sidePane === false);
    document.body.classList.toggle('mod-hide-navigator', m.navigator === false);
    document.body.classList.toggle('mod-hide-statusbar', m.statusBar === false);
    applyUiLayout(m.dockSide === 'sai' ? 'sai' : 'ps');
    if (m.sidePane !== false) {
      setPanelCollapsed('layer', false, { save: false });
      setPanelWidth('layer', Math.max(220, Math.min(420, Number(m.sidePaneWidth) || 276)));
      if (m.sideTab === 'inspector' || m.sideTab === 'layers') {
        switchRightTab(m.sideTab, { expand: false });
      }
    }
    setNavCollapsed(m.navigator === false, false);
    if (persist) {
      const patch = {
        workspaceModules: m,
        uiLayout: m.dockSide === 'sai' ? 'sai' : 'ps',
        showNavigator: m.navigator !== false,
      };
      if (presetId !== null) patch.activeWorkspacePreset = presetId;
      settings.update(patch);
    }
    syncWsLayoutPopoverUI();
    requestAnimationFrame(() => {
      engine?.resize?.();
      engine?.requestRender?.();
      window.__lcRenderNavigator?.();
    });
  };

  window.__lcSyncWorkspaceWidth = (w) => {
    const clamped = Math.max(220, Math.min(420, Math.round(Number(w) || 276)));
    const m = { ...getWsModules(), sidePaneWidth: clamped };
    settings.update({ workspaceModules: m, activeWorkspacePreset: 'custom' });
    syncWsLayoutPopoverUI();
  };

  const patchOneModule = (key, val) => {
    const next = { ...getWsModules(), [key]: val };
    applyWorkspaceModules(next, { persist: true, presetId: 'custom' });
  };

  const wsLayoutPop = $('workspaceLayoutPopover');
  $('btnWorkspaceLayout')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!wsLayoutPop) return;
    const willOpen = wsLayoutPop.hidden;
    wsLayoutPop.hidden = !willOpen;
    if (willOpen) syncWsLayoutPopoverUI();
  });
  $('btnCloseWsLayout')?.addEventListener('click', () => {
    if (wsLayoutPop) wsLayoutPop.hidden = true;
  });
  window.addEventListener('pointerdown', (e) => {
    if (wsLayoutPop && !wsLayoutPop.hidden && !e.target.closest('#workspaceLayoutPopover') && !e.target.closest('#btnWorkspaceLayout')) {
      wsLayoutPop.hidden = true;
    }
  });

  $('wslModTools')?.addEventListener('change', (e) => patchOneModule('toolDock', !!e.target.checked));
  $('wslModViewStrip')?.addEventListener('change', (e) => patchOneModule('viewStrip', !!e.target.checked));
  $('wslModSidePane')?.addEventListener('change', (e) => patchOneModule('sidePane', !!e.target.checked));
  $('wslModNavigator')?.addEventListener('change', (e) => patchOneModule('navigator', !!e.target.checked));
  $('wslModStatusBar')?.addEventListener('change', (e) => patchOneModule('statusBar', !!e.target.checked));
  $('wslDockRight')?.addEventListener('click', () => patchOneModule('dockSide', 'ps'));
  $('wslDockLeft')?.addEventListener('click', () => patchOneModule('dockSide', 'sai'));
  $('wslTabLayers')?.addEventListener('click', () => patchOneModule('sideTab', 'layers'));
  $('wslTabInspector')?.addEventListener('click', () => patchOneModule('sideTab', 'inspector'));
  $('wslSideWidthRange')?.addEventListener('input', (e) => {
    const w = Math.max(220, Math.min(420, Number(e.target.value) || 276));
    if ($('wslSideWidthVal')) $('wslSideWidthVal').textContent = `${w}px`;
    setPanelWidth('layer', w);
  });
  $('wslSideWidthRange')?.addEventListener('change', (e) => {
    patchOneModule('sidePaneWidth', Math.max(220, Math.min(420, Number(e.target.value) || 276)));
  });
  $('btnResetWsLayout')?.addEventListener('click', () => {
    applyWorkspaceModules(getDefaultWsModules(), { persist: true, presetId: 'ps_default' });
    showToast('已恢复 PS 默认全能工作区布局');
  });
  $('btnSaveWsPresetNew')?.addEventListener('click', async () => {
    const name = await appPrompt('给当前自定义工作区布局起个名字：', '我的精修布局', {
      title: '保存为自定义工作区预设',
      okText: '保存预设',
    });
    if (!name || !name.trim()) return;
    const id = `ws_${Date.now().toString(36)}`;
    const curMods = getWsModules();
    const nextList = [...(Array.isArray(settings.data.workspacePresets) ? settings.data.workspacePresets : []), {
      id,
      name: name.trim().slice(0, 18),
      builtin: false,
      modules: curMods,
    }];
    await settings.update({ workspacePresets: nextList, activeWorkspacePreset: id, workspaceModules: curMods });
    syncWsLayoutPopoverUI();
    showToast(`已保存自定义工作区预设「${name.trim()}」`);
  });
  $('btnUpdateWsPresetCur')?.addEventListener('click', async () => {
    const activeId = settings.data.activeWorkspacePreset;
    const list = Array.isArray(settings.data.workspacePresets) ? [...settings.data.workspacePresets] : [];
    const idx = list.findIndex((p) => p.id === activeId);
    if (idx < 0) return;
    list[idx] = { ...list[idx], modules: getWsModules() };
    await settings.update({ workspacePresets: list, workspaceModules: getWsModules() });
    syncWsLayoutPopoverUI();
    showToast(`已更新工作区预设「${list[idx].name}」`);
  });

  // 11. 自定义背景壁纸与毛玻璃引擎（透自定义壁纸 / 透工程画布 + 实时像素亮度测算自适应字体反色）
  const DEFAULT_WP = {
    enabled: false,
    filename: '',
    scope: 'global',
    backdropMode: 'wallpaper', // wallpaper | workspace
    textTone: 'auto',          // auto | light_text | dark_text
    blur: 14,
    dim: 50,
    panelOpacity: 74,
    scale: 108,
    posX: 50,
    posY: 50,
    parallax: 22,              // 0..56 px 鼠标视差强度（0=关闭）
  };
  let wpCacheBust = Date.now();
  let wpMeasuredLum = 90;      // 0..255，加载壁纸后由 32x32 离屏画布实测感知亮度
  let wpMeasuredUrl = '';
  const getWpState = () => ({ ...DEFAULT_WP, ...(settings.data.wallpaper || {}) });

  const measureWallpaperLum = (imgUrl) => {
    if (!imgUrl || imgUrl === wpMeasuredUrl) return;
    wpMeasuredUrl = imgUrl;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = 32;
        c.height = 32;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 32, 32);
        const px = ctx.getImageData(0, 0, 32, 32).data;
        let sum = 0;
        const total = px.length / 4;
        for (let i = 0; i < px.length; i += 4) {
          sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
        }
        wpMeasuredLum = Math.round(sum / Math.max(1, total));
        applyWallpaperToDom(getWpState());
      } catch (e) {}
    };
    img.src = imgUrl;
  };

  const resolveEffectiveTone = (w) => {
    // 返回 'dark'（暗玻璃 + 亮白字）或 'light'（浅玻璃 + 深墨字）
    if (w.textTone === 'light_text') return 'dark';
    if (w.textTone === 'dark_text') return 'light';
    const theme = document.body.dataset.theme || 'dark';
    const isLightTheme = theme === 'light' || theme === 'sai';
    const dimAlpha = Math.max(0.1, Math.min(0.92, (Number(w.dim ?? 56)) / 100));
    if (w.backdropMode === 'workspace') {
      // 透出工程画布时，按当前主题底色与画布暗房明度综合判断
      return isLightTheme && dimAlpha < 0.48 ? 'light' : 'dark';
    }
    // 透自定义壁纸时：将实测壁纸原图亮度与压暗/提亮遮罩混合后判读最终可读性
    const overlayBase = isLightTheme ? 245 : 14;
    const effLum = wpMeasuredLum * (1 - dimAlpha) + overlayBase * dimAlpha;
    return effLum >= 142 ? 'light' : 'dark';
  };

  const applyWallpaperToDom = (wp, { bust = false } = {}) => {
    const w = { ...DEFAULT_WP, ...(wp || {}) };
    if (bust) {
      wpCacheBust = Date.now();
      wpMeasuredUrl = '';
    }
    const hasImg = !!w.filename;
    const backdropMode = w.backdropMode === 'workspace' ? 'workspace' : 'wallpaper';
    const active = !!w.enabled && (backdropMode === 'workspace' || hasImg);
    const imgUrl = hasImg ? `/api/v1/settings/wallpaper/image?t=${wpCacheBust}` : '';
    if (hasImg && imgUrl !== wpMeasuredUrl) {
      measureWallpaperLum(imgUrl);
    }

    const tone = resolveEffectiveTone(w); // 'dark' | 'light'
    const rawScale = Math.max(1, Math.min(2.4, (Number(w.scale) || 100) / 100));
    const parallaxPx = Math.max(0, Math.min(56, Number(w.parallax ?? 22)));
    // 视差安全放大底线：避免鼠标滑到屏幕边缘时壁纸露出黑边
    const minSafeScale = parallaxPx > 0 ? 1 + (parallaxPx * 2.2) / Math.max(600, Math.min(window.innerWidth, window.innerHeight)) : 1;
    const renderScale = Math.max(rawScale, minSafeScale);
    const root = document.documentElement;
    root.style.setProperty('--wp-url', imgUrl ? `url("${imgUrl}")` : 'none');
    root.style.setProperty('--wp-scale', String(rawScale));
    root.style.setProperty('--wp-render-scale', renderScale.toFixed(4));
    root.style.setProperty('--wp-x', `${Math.max(0, Math.min(100, Number(w.posX ?? 50)))}%`);
    root.style.setProperty('--wp-y', `${Math.max(0, Math.min(100, Number(w.posY ?? 50)))}%`);
    root.style.setProperty('--wp-blur', `${Math.max(0, Math.min(36, Number(w.blur ?? 14)))}px`);
    root.style.setProperty('--wp-dim', String(Math.max(0.1, Math.min(0.92, (Number(w.dim ?? 50)) / 100))));
    root.style.setProperty('--wp-panel-alpha', String(Math.max(0.38, Math.min(0.96, (Number(w.panelOpacity ?? 74)) / 100))));
    if (!active || backdropMode !== 'wallpaper' || parallaxPx <= 0) {
      root.style.setProperty('--wp-px', '0px');
      root.style.setProperty('--wp-py', '0px');
    }

    document.body.classList.toggle('has-wallpaper', active);
    document.body.classList.toggle('wp-scope-global', active && w.scope !== 'home');
    document.body.classList.toggle('wp-scope-home', active && w.scope === 'home');
    document.body.classList.toggle('wp-backdrop-wallpaper', active && backdropMode === 'wallpaper');
    document.body.classList.toggle('wp-backdrop-workspace', active && backdropMode === 'workspace');
    document.body.classList.toggle('wp-tone-dark', active && tone === 'dark');
    document.body.classList.toggle('wp-tone-light', active && tone === 'light');

    // 同步大面板主页实时镜像预览屏（背景 / 遮罩 / 模糊 / 浓度 / 字体明暗 1:1 实时同步）
    const pImg = $('wpPreviewImg');
    const pEmpty = $('wpPreviewEmpty');
    const pDim = $('wpPreviewDim');
    const pGlass = $('wpPreviewGlass');
    if (pImg) {
      pImg.style.backgroundImage = imgUrl ? `url("${imgUrl}")` : 'none';
      pImg.style.backgroundPosition = `${w.posX}% ${w.posY}%`;
      pImg.style.transformOrigin = `${w.posX}% ${w.posY}%`;
      pImg.style.transform = `translate3d(var(--wp-m-px, 0px), var(--wp-m-py, 0px), 0) scale(${renderScale.toFixed(4)})`;
    }
    if (pEmpty) pEmpty.hidden = hasImg || backdropMode === 'workspace';
    if (pDim) {
      const dAlpha = Math.max(0.1, Math.min(0.92, (Number(w.dim ?? 50)) / 100));
      pDim.style.background = tone === 'light'
        ? `rgba(244, 247, 252, ${dAlpha})`
        : `rgba(11, 15, 23, ${dAlpha})`;
    }
    if (pGlass) {
      const a = Math.max(0.38, Math.min(0.96, (Number(w.panelOpacity ?? 74)) / 100));
      pGlass.classList.toggle('is-light', tone === 'light');
      pGlass.style.setProperty('--m-glass', tone === 'light' ? `rgba(255, 255, 255, ${a})` : `rgba(18, 23, 34, ${a})`);
      pGlass.style.setProperty('--m-blur', `${Math.max(0, Math.min(36, Number(w.blur ?? 14)))}px`);
      pGlass.hidden = false;
    }

    // 同步表单控件
    if ($('wpEnableToggle')) $('wpEnableToggle').checked = !!w.enabled;
    if ($('wpBackdropWallpaper')) $('wpBackdropWallpaper').classList.toggle('active', backdropMode === 'wallpaper');
    if ($('wpBackdropWorkspace')) $('wpBackdropWorkspace').classList.toggle('active', backdropMode === 'workspace');
    if ($('wpScopeGlobal')) $('wpScopeGlobal').classList.toggle('active', w.scope !== 'home');
    if ($('wpScopeHome')) $('wpScopeHome').classList.toggle('active', w.scope === 'home');
    if ($('wpToneAuto')) $('wpToneAuto').classList.toggle('active', !w.textTone || w.textTone === 'auto');
    if ($('wpToneLightText')) $('wpToneLightText').classList.toggle('active', w.textTone === 'light_text');
    if ($('wpToneDarkText')) $('wpToneDarkText').classList.toggle('active', w.textTone === 'dark_text');
    if ($('wpToneLabel')) {
      $('wpToneLabel').textContent = (!w.textTone || w.textTone === 'auto')
        ? `字体配色 · 自动${tone === 'dark' ? '亮字' : '暗字'}`
        : '字体配色';
    }
    const syncSlider = (rid, vid, val, unit) => {
      if ($(rid) && document.activeElement !== $(rid)) $(rid).value = String(val);
      if ($(vid)) $(vid).textContent = `${val}${unit}`;
    };
    syncSlider('wpParallaxRange', 'wpParallaxVal', Math.round(Number(w.parallax ?? 22)), 'px');
    syncSlider('wpScaleRange', 'wpScaleVal', Math.round(Number(w.scale) || 108), '%');
    syncSlider('wpPosXRange', 'wpPosXVal', Math.round(Number(w.posX ?? 50)), '%');
    syncSlider('wpPosYRange', 'wpPosYVal', Math.round(Number(w.posY ?? 50)), '%');
    syncSlider('wpBlurRange', 'wpBlurVal', Math.round(Number(w.blur ?? 14)), 'px');
    syncSlider('wpDimRange', 'wpDimVal', Math.round(Number(w.dim ?? 50)), '%');
    syncSlider('wpPanelOpacityRange', 'wpPanelOpacityVal', Math.round(Number(w.panelOpacity ?? 74)), '%');
    const readoutStr = `${Math.round(Number(w.scale) || 108)}% · X ${Math.round(Number(w.posX ?? 50))}% · Y ${Math.round(Number(w.posY ?? 50))}%`;
    if ($('wpFullDragReadout')) $('wpFullDragReadout').textContent = readoutStr;
    if ($('wpStageReadout')) $('wpStageReadout').textContent = readoutStr;
  };

  window.__lcRefreshWallpaperTone = () => applyWallpaperToDom(getWpState());

  let wpSaveTimer = null;
  const updateWallpaperState = (patch, { immediatePersist = false, bust = false } = {}) => {
    const next = { ...getWpState(), ...(patch || {}) };
    settings.data.wallpaper = next;
    applyWallpaperToDom(next, { bust });
    clearTimeout(wpSaveTimer);
    if (immediatePersist) {
      settings.update({ wallpaper: next });
    } else {
      wpSaveTimer = setTimeout(() => settings.update({ wallpaper: next }), 220);
    }
  };

  const setHomeWallpaperView = (open) => {
    if (open) {
      // 确保处于主页视图并切到宽敞的「壁纸与毛玻璃工坊」大面板
      if ($('homeScreen')?.hidden) {
        $('homeScreen').hidden = false;
        document.body.classList.add('is-home-open');
      }
      if ($('homeDefaultPane')) $('homeDefaultPane').hidden = true;
      if ($('homeWallpaperStudio')) $('homeWallpaperStudio').hidden = false;
      document.querySelectorAll('.home-nav-item[data-home-filter]').forEach((b) => b.classList.remove('active'));
      $('btnHomeWallpaper')?.classList.add('active');
      applyWallpaperToDom(getWpState());
    } else {
      if ($('homeWallpaperStudio')) $('homeWallpaperStudio').hidden = true;
      if ($('homeDefaultPane')) $('homeDefaultPane').hidden = false;
      $('btnHomeWallpaper')?.classList.remove('active');
      document.querySelector('.home-nav-item[data-home-filter="all"]')?.classList.add('active');
    }
  };
  $('btnHomeWallpaper')?.addEventListener('click', () => setHomeWallpaperView(true));
  $('btnHomeWallpaperTop')?.addEventListener('click', () => setHomeWallpaperView(true));
  $('btnWpBackHome')?.addEventListener('click', () => setHomeWallpaperView(false));
  document.querySelectorAll('.home-nav-item[data-home-filter]').forEach((btn) => {
    btn.addEventListener('click', () => setHomeWallpaperView(false));
  });
  $('btnOpenWallpaperFromSettings')?.addEventListener('click', () => {
    if ($('settingsModal')) $('settingsModal').hidden = true;
    setHomeWallpaperView(true);
  });

  $('wpFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const fd = new FormData();
      fd.append('file', file);
      const r = await fetch('/api/v1/settings/wallpaper', { method: 'POST', body: fd });
      const data = await r.json();
      if (!r.ok || !data?.ok) throw new Error(data?.error || '上传失败');
      settings.data.wallpaper = data.wallpaper;
      applyWallpaperToDom(data.wallpaper, { bust: true });
      showToast('自定义壁纸已启用，可拖动预览框自由调位置与大小');
    } catch (err) {
      showToast(`壁纸上传失败：${err.message}`);
    }
  });

  $('btnWpUseCurrentOrig')?.addEventListener('click', async () => {
    const pid = store.projectId || (store.projects?.[0]?.project_id || '');
    if (!pid) {
      showToast('当前还没有工程原画，请先导入图片或选择本地壁纸');
      return;
    }
    try {
      const r = await fetch('/api/v1/settings/wallpaper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: pid }),
      });
      const data = await r.json();
      if (!r.ok || !data?.ok) throw new Error(data?.error || '设置失败');
      settings.data.wallpaper = data.wallpaper;
      applyWallpaperToDom(data.wallpaper, { bust: true });
      showToast('已将当前工程原画设为毛玻璃壁纸');
    } catch (err) {
      showToast(`设置失败：${err.message}`);
    }
  });

  $('btnWpResetTransform')?.addEventListener('click', () => {
    updateWallpaperState({ scale: 100, posX: 50, posY: 50, blur: 14, dim: 56, panelOpacity: 78 }, { immediatePersist: true });
    showToast('已复位壁纸位置、大小与毛玻璃默认参数');
  });

  $('btnWpClear')?.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/v1/settings/wallpaper', { method: 'DELETE' });
      const data = await r.json();
      settings.data.wallpaper = data.wallpaper || { ...DEFAULT_WP };
      applyWallpaperToDom(settings.data.wallpaper, { bust: true });
      showToast('已清除自定义壁纸，恢复纯色暗房主题');
    } catch (err) {
      showToast(`清除失败：${err.message}`);
    }
  });

  $('wpEnableToggle')?.addEventListener('change', (e) => {
    const cur = getWpState();
    if (e.target.checked && cur.backdropMode !== 'workspace' && !cur.filename) {
      e.target.checked = false;
      showToast('请先选择壁纸图片、点「用当前原画」，或将玻璃透底切为「工程画布」');
      return;
    }
    updateWallpaperState({ enabled: !!e.target.checked }, { immediatePersist: true });
  });
  $('wpBackdropWallpaper')?.addEventListener('click', () => {
    updateWallpaperState({ backdropMode: 'wallpaper' }, { immediatePersist: true });
    showToast('已切换为「透自定义壁纸」模式：主页毛玻璃下纯透你的壁纸');
  });
  $('wpBackdropWorkspace')?.addEventListener('click', () => {
    updateWallpaperState({ backdropMode: 'workspace', enabled: true }, { immediatePersist: true });
    showToast('已切换为「透工程画布」模式：主页毛玻璃下直接透出当前画布');
  });
  $('wpScopeGlobal')?.addEventListener('click', () => updateWallpaperState({ scope: 'global' }, { immediatePersist: true }));
  $('wpScopeHome')?.addEventListener('click', () => updateWallpaperState({ scope: 'home' }, { immediatePersist: true }));
  $('wpToneAuto')?.addEventListener('click', () => updateWallpaperState({ textTone: 'auto' }, { immediatePersist: true }));
  $('wpToneLightText')?.addEventListener('click', () => updateWallpaperState({ textTone: 'light_text' }, { immediatePersist: true }));
  $('wpToneDarkText')?.addEventListener('click', () => updateWallpaperState({ textTone: 'dark_text' }, { immediatePersist: true }));

  const bindWpSlider = (id, key) => {
    $(id)?.addEventListener('input', (e) => updateWallpaperState({ [key]: Number(e.target.value) }));
    $(id)?.addEventListener('change', (e) => updateWallpaperState({ [key]: Number(e.target.value) }, { immediatePersist: true }));
  };
  bindWpSlider('wpParallaxRange', 'parallax');
  bindWpSlider('wpScaleRange', 'scale');
  bindWpSlider('wpPosXRange', 'posX');
  bindWpSlider('wpPosYRange', 'posY');
  bindWpSlider('wpBlurRange', 'blur');
  bindWpSlider('wpDimRange', 'dim');
  bindWpSlider('wpPanelOpacityRange', 'panelOpacity');

  // 4 套一键风格预设（点一下即出片，不用挨个拖滑条）
  const WP_STYLE_PRESETS = {
    glow: { label: '通透微光', backdropMode: 'wallpaper', blur: 8, dim: 32, panelOpacity: 62, parallax: 24, textTone: 'auto' },
    darkroom: { label: '沉浸暗房', backdropMode: 'wallpaper', blur: 16, dim: 64, panelOpacity: 82, parallax: 16, textTone: 'light_text' },
    frost: { label: '清透白纱', backdropMode: 'wallpaper', blur: 18, dim: 38, panelOpacity: 78, parallax: 18, textTone: 'dark_text' },
    canvas: { label: '透出画布', backdropMode: 'workspace', blur: 14, dim: 46, panelOpacity: 72, parallax: 0, textTone: 'auto' },
  };
  document.querySelectorAll('[data-wp-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = WP_STYLE_PRESETS[btn.dataset.wpPreset];
      if (!p) return;
      const cur = getWpState();
      if (p.backdropMode === 'wallpaper' && !cur.filename) {
        showToast('请先点「换壁纸」或「当前原画」选一张背景图');
        return;
      }
      updateWallpaperState({ enabled: true, ...p }, { immediatePersist: true });
      showToast(`已套用「${p.label}」壁纸风格`);
    });
  });

  // 全屏直拖壁纸定位与滚轮缩放模式（所见即所得）
  const wpFullOverlay = $('wpFullDragOverlay');
  const setFullDragMode = (on) => {
    if (on && !getWpState().filename) {
      showToast('请先选一张壁纸图片再定位');
      return;
    }
    if (on) updateWallpaperState({ enabled: true, backdropMode: 'wallpaper' }, { immediatePersist: false });
    document.body.classList.toggle('is-wp-fulldrag', !!on);
    if (wpFullOverlay) wpFullOverlay.hidden = !on;
    if (!on) updateWallpaperState({}, { immediatePersist: true });
  };
  $('btnWpFullDrag')?.addEventListener('click', () => setFullDragMode(true));
  $('btnWpFullDragDone')?.addEventListener('click', () => setFullDragMode(false));
  $('btnWpFullDragReset')?.addEventListener('click', () => {
    updateWallpaperState({ scale: 108, posX: 50, posY: 50 }, { immediatePersist: true });
  });
  if (wpFullOverlay) {
    let fDrag = false, fsx = 0, fsy = 0, fbx = 50, fby = 50;
    wpFullOverlay.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('.wp-fulldrag-bar')) return;
      ev.preventDefault();
      fDrag = true;
      fsx = ev.clientX; fsy = ev.clientY;
      const cur = getWpState();
      fbx = Number(cur.posX ?? 50); fby = Number(cur.posY ?? 50);
      wpFullOverlay.setPointerCapture?.(ev.pointerId);
    });
    wpFullOverlay.addEventListener('pointermove', (ev) => {
      if (!fDrag) return;
      const dxPct = ((ev.clientX - fsx) / Math.max(320, window.innerWidth)) * 100;
      const dyPct = ((ev.clientY - fsy) / Math.max(240, window.innerHeight)) * 100;
      updateWallpaperState({
        posX: Math.max(0, Math.min(100, Math.round(fbx - dxPct))),
        posY: Math.max(0, Math.min(100, Math.round(fby - dyPct))),
      });
    });
    const endFullDrag = () => {
      if (!fDrag) return;
      fDrag = false;
      updateWallpaperState({}, { immediatePersist: true });
    };
    wpFullOverlay.addEventListener('pointerup', endFullDrag);
    wpFullOverlay.addEventListener('pointercancel', endFullDrag);
    wpFullOverlay.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const cur = Number(getWpState().scale || 108);
      const next = Math.max(100, Math.min(240, Math.round(cur + (ev.deltaY < 0 ? 8 : -8))));
      updateWallpaperState({ scale: next });
    }, { passive: false });
  }

  // 60fps 丝滑缓动鼠标视差引擎（静止自动停帧零 CPU 占用；开启全屏定位或减少动效时自动暂停）
  let pxCur = 0, pyCur = 0, pxTgt = 0, pyTgt = 0, pxRaf = 0;
  const tickParallax = () => {
    pxRaf = 0;
    pxCur += (pxTgt - pxCur) * 0.10;
    pyCur += (pyTgt - pyCur) * 0.10;
    if (Math.abs(pxTgt - pxCur) < 0.08 && Math.abs(pyTgt - pyCur) < 0.08) {
      pxCur = pxTgt;
      pyCur = pyTgt;
    } else {
      pxRaf = requestAnimationFrame(tickParallax);
    }
    const root = document.documentElement;
    root.style.setProperty('--wp-px', `${pxCur.toFixed(2)}px`);
    root.style.setProperty('--wp-py', `${pyCur.toFixed(2)}px`);
    // 同步在大面板镜像预览屏中呈现等比例实时视差
    root.style.setProperty('--wp-m-px', `${(pxCur * 0.65).toFixed(2)}px`);
    root.style.setProperty('--wp-m-py', `${(pyCur * 0.65).toFixed(2)}px`);
  };
  window.addEventListener('pointermove', (ev) => {
    if (document.body.classList.contains('is-wp-fulldrag')) return;
    if (!document.body.classList.contains('has-wallpaper') || !document.body.classList.contains('wp-backdrop-wallpaper')) return;
    if (settings.data.reducedMotion) return;
    const amp = Math.max(0, Math.min(56, Number(getWpState().parallax ?? 22)));
    if (amp <= 0) return;
    const nx = (ev.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;  // -1..1
    const ny = (ev.clientY / Math.max(1, window.innerHeight) - 0.5) * 2; // -1..1
    pxTgt = -nx * amp;
    pyTgt = -ny * amp;
    if (!pxRaf) pxRaf = requestAnimationFrame(tickParallax);
  }, { passive: true });
  window.addEventListener('pointerleave', () => {
    pxTgt = 0; pyTgt = 0;
    if (!pxRaf && (Math.abs(pxCur) > 0.1 || Math.abs(pyCur) > 0.1)) {
      pxRaf = requestAnimationFrame(tickParallax);
    }
  });

  // 预览框内直接按住拖拽调 X/Y 位置 + 滚轮缩放大小
  const wpStage = $('wpPreviewStage');
  if (wpStage) {
    let dragging = false;
    let sx = 0, sy = 0, baseX = 50, baseY = 50;
    wpStage.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !getWpState().filename) return;
      ev.preventDefault();
      dragging = true;
      sx = ev.clientX;
      sy = ev.clientY;
      const cur = getWpState();
      baseX = Number(cur.posX ?? 50);
      baseY = Number(cur.posY ?? 50);
      wpStage.setPointerCapture?.(ev.pointerId);
    });
    wpStage.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const rect = wpStage.getBoundingClientRect();
      const dxPct = ((ev.clientX - sx) / Math.max(120, rect.width)) * 100;
      const dyPct = ((ev.clientY - sy) / Math.max(80, rect.height)) * 100;
      const nextX = Math.max(0, Math.min(100, Math.round(baseX - dxPct)));
      const nextY = Math.max(0, Math.min(100, Math.round(baseY - dyPct)));
      updateWallpaperState({ posX: nextX, posY: nextY });
    });
    const endWpDrag = () => {
      if (!dragging) return;
      dragging = false;
      updateWallpaperState({}, { immediatePersist: true });
    };
    wpStage.addEventListener('pointerup', endWpDrag);
    wpStage.addEventListener('pointercancel', endWpDrag);
    wpStage.addEventListener('wheel', (ev) => {
      if (!getWpState().filename) return;
      ev.preventDefault();
      const cur = Number(getWpState().scale || 100);
      const next = Math.max(100, Math.min(240, Math.round(cur + (ev.deltaY < 0 ? 8 : -8))));
      updateWallpaperState({ scale: next });
    }, { passive: false });
  }
  applyWallpaperToDom(getWpState());

  // 12. 内置 MCP Server 接入卡片（实时端点 / Token 配置 / 一键复制 JSON / 自检 tools/list）
  const getMcpState = () => ({
    enabled: true,
    requireToken: false,
    token: '',
    ...(settings.data.mcp || {}),
  });
  const buildMcpConfigJson = (cfg) => {
    const endpoint = `${window.location.origin}/mcp`;
    const serverEntry = { url: endpoint };
    if (cfg.requireToken && cfg.token) {
      serverEntry.headers = { Authorization: `Bearer ${cfg.token}` };
    }
    return JSON.stringify({ mcpServers: { 'layercraft-studio': serverEntry } }, null, 2);
  };
  const syncMcpSettingsUI = () => {
    const cfg = getMcpState();
    const endpoint = `${window.location.origin}/mcp`;
    if ($('setMcpEnabled')) $('setMcpEnabled').checked = cfg.enabled !== false;
    if ($('setMcpEndpointText')) $('setMcpEndpointText').textContent = endpoint;
    if ($('setMcpRequireToken')) $('setMcpRequireToken').checked = !!cfg.requireToken;
    if ($('setMcpTokenInput') && document.activeElement !== $('setMcpTokenInput')) {
      $('setMcpTokenInput').value = cfg.token || '';
    }
    if ($('setMcpConfigPreview')) $('setMcpConfigPreview').textContent = buildMcpConfigJson(cfg);
  };
  const saveMcpPatch = async (patch) => {
    const next = { ...getMcpState(), ...(patch || {}) };
    await settings.update({ mcp: next });
    syncMcpSettingsUI();
  };
  $('setMcpEnabled')?.addEventListener('change', (e) => {
    saveMcpPatch({ enabled: !!e.target.checked });
    showToast(e.target.checked ? '已启用内置 MCP Server' : '已关闭内置 MCP Server');
  });
  $('setMcpRequireToken')?.addEventListener('change', (e) => {
    saveMcpPatch({ requireToken: !!e.target.checked });
  });
  $('setMcpTokenInput')?.addEventListener('change', (e) => {
    saveMcpPatch({ token: e.target.value.trim() });
  });
  $('btnGenMcpToken')?.addEventListener('click', () => {
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const tok = `lc_mcp_${rand}`;
    if ($('setMcpTokenInput')) $('setMcpTokenInput').value = tok;
    saveMcpPatch({ requireToken: true, token: tok });
    showToast('已生成新的 MCP Bearer Token 并开启鉴权');
  });
  $('btnCopyMcpUrl')?.addEventListener('click', async () => {
    const url = `${window.location.origin}/mcp`;
    try { await navigator.clipboard.writeText(url); showToast(`已复制 MCP 地址：${url}`); } catch (e) { showToast(url); }
  });
  $('btnCopyMcpJson')?.addEventListener('click', async () => {
    const txt = buildMcpConfigJson(getMcpState());
    try { await navigator.clipboard.writeText(txt); showToast('已复制 mcpServers JSON，可直接粘贴进 Cursor / Claude Code / Antigravity'); } catch (e) { showToast('复制失败，请手动选中上方 JSON'); }
  });
  $('btnTestMcpServer')?.addEventListener('click', async () => {
    const out = $('mcpTestResult');
    if (out) out.textContent = '正在向 /mcp 发送 JSON-RPC tools/list...';
    const cfg = getMcpState();
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.requireToken && cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    try {
      const r = await fetch('/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const data = await r.json();
      if (!r.ok || data.error) throw new Error(data.error?.message || `HTTP ${r.status}`);
      const cnt = data.result?.tools?.length || 0;
      if (out) out.textContent = `✓ MCP 正常在线 · 已暴露 ${cnt} 个 Agent 工具`;
      showToast(`内置 MCP 自检通过（${cnt} 个工具就绪）`);
    } catch (err) {
      if (out) out.textContent = `✕ 检测失败：${err.message}`;
    }
  });
  syncMcpSettingsUI();

  // 初始化恢复上次工作区与模块化布局
  applyWorkspaceModules(getWsModules(), { persist: false });
  const savedWs = normalizeWorkspaceId(settings.data.workspaceMode || 'work');
  applyWorkspaceMode(savedWs, { persist: false, silent: true });
}

init();
