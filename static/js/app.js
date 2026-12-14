/**
 * LayerCraft Studio v2.0 · 主控模块
 * 串联：60fps Canvas 零闪烁渲染内核 + 偏好与自定义快捷键 + SSE 增量同步 + 撤销重做 + 新建工程弹窗
 */
import { API } from './api.js';
import { CanvasEngine } from './engine.js';
import {
  hideAllLayers,
  renderLayerTree,
  setBranchVisibility,
  showAllLayers,
  startInlineRename,
  toggleSoloNode,
} from './layers.js';
import { ACTION_META, eventToCombo, formatCombo, KEYMAP_PRESETS, SettingsManager } from './settings.js';
import {
  computeEffectiveLayerStyle,
  findAncestors,
  findNode,
  flattenTree,
  getAllNodeIds,
  getDescendantLayerIds,
  restoreProjectMemory,
  saveProjectMemory,
  store,
} from './state.js';

const $ = (id) => document.getElementById(id);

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

const PANEL_DEFAULTS = { layerW: 276, inspectorW: 262 };

function setPanelWidth(kind, px) {
  const ws = document.querySelector('.workspace');
  if (!ws) return;
  if (kind === 'layer') {
    const clamped = Math.max(190, Math.min(480, Math.round(px)));
    ws.style.setProperty('--layer-pane-w', `${clamped}px`);
    try { localStorage.setItem('lc_layer_pane_w', String(clamped)); } catch (e) {}
  } else {
    const clamped = Math.max(200, Math.min(440, Math.round(px)));
    ws.style.setProperty('--inspector-pane-w', `${clamped}px`);
    try { localStorage.setItem('lc_inspector_pane_w', String(clamped)); } catch (e) {}
  }
  engine?.resize?.();
}

function setPanelCollapsed(kind, collapsed, { save = true } = {}) {
  const el = kind === 'layer' ? $('layerPane') : $('inspectorPane');
  if (!el) return;
  el.classList.toggle('collapsed', !!collapsed);
  if (kind === 'inspector') {
    if (!collapsed) $('aiChatPane')?.classList.add('collapsed');
    $('btnToggleInspector')?.classList.toggle('active', !collapsed);
    $('btnQuickOpenInspector')?.classList.toggle('active', !collapsed);
    $('btnHeroInspector')?.classList.toggle('active', !collapsed);
    if (!collapsed) {
      $('btnHeroAiChat')?.classList.remove('active');
      $('btnDockAiChat')?.classList.remove('active');
    }
  }
  if (save) {
    try { localStorage.setItem(kind === 'layer' ? 'lc_layer_collapsed' : 'lc_inspector_collapsed', collapsed ? '1' : '0'); } catch (e) {}
  }
  setTimeout(() => { engine?.resize?.(); engine?.requestRender?.(); }, 180);
}

function initPanelResizers() {
  // 恢复上次记住的宽度与折叠状态（首次进入默认收缩右侧属性栏，给画布留出最大视野，点右侧「属性验收」竖条秒开）
  try {
    const lw = Number(localStorage.getItem('lc_layer_pane_w'));
    const iw = Number(localStorage.getItem('lc_inspector_pane_w'));
    if (lw >= 190 && lw <= 480) setPanelWidth('layer', lw);
    if (iw >= 200 && iw <= 440) setPanelWidth('inspector', iw);
    const lc = localStorage.getItem('lc_layer_collapsed');
    const ic = localStorage.getItem('lc_inspector_collapsed');
    if (lc === '1') setPanelCollapsed('layer', true, { save: false });
    if (ic === null || ic === '1') setPanelCollapsed('inspector', true, { save: false });
    else setPanelCollapsed('inspector', false, { save: false });
  } catch (e) {}

  const bindDrag = (handleId, kind) => {
    const handle = $(handleId);
    if (!handle) return;
    handle.addEventListener('dblclick', () => {
      setPanelWidth(kind, kind === 'layer' ? PANEL_DEFAULTS.layerW : PANEL_DEFAULTS.inspectorW);
      showToast(`已恢复${kind === 'layer' ? '图层栏' : '属性栏'}默认宽度`);
    });
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const pane = kind === 'layer' ? $('layerPane') : $('inspectorPane');
      if (!pane || pane.classList.contains('collapsed')) return;
      const startX = ev.clientX;
      const startW = pane.getBoundingClientRect().width;
      // PS 布局下图层栏在右侧（向左拖变宽），SAI 布局下图层栏在左侧（向右拖变宽）；属性栏始终在最右（向左拖变宽）
      const sign = (kind === 'layer' && store.uiLayout === 'sai') ? 1 : -1;
      handle.classList.add('dragging');
      document.body.classList.add('is-resizing-pane');
      handle.setPointerCapture(ev.pointerId);

      const onMove = (mev) => {
        const dx = mev.clientX - startX;
        setPanelWidth(kind, startW + dx * sign);
      };
      const onUp = () => {
        handle.classList.remove('dragging');
        document.body.classList.remove('is-resizing-pane');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        engine?.resize?.();
        engine?.requestRender?.();
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  };
  bindDrag('layerPaneResizer', 'layer');
  bindDrag('inspectorResizer', 'inspector');

  if ($('btnCollapseLayerPane')) $('btnCollapseLayerPane').onclick = () => setPanelCollapsed('layer', true);
  if ($('btnExpandLayerRail')) $('btnExpandLayerRail').onclick = () => setPanelCollapsed('layer', false);
  if ($('btnCollapseInspector')) $('btnCollapseInspector').onclick = () => setPanelCollapsed('inspector', true);
  if ($('btnExpandInspectorRail')) $('btnExpandInspectorRail').onclick = () => setPanelCollapsed('inspector', false);
  if ($('btnQuickOpenInspector')) {
    $('btnQuickOpenInspector').onclick = () => {
      const isCollapsed = $('inspectorPane')?.classList.contains('collapsed');
      setPanelCollapsed('inspector', !isCollapsed);
    };
  }
}

function applyUiLayout(layout) {
  const next = layout === 'sai' ? 'sai' : 'ps';
  store.uiLayout = next;
  document.body.dataset.layout = next;
  $('btnLayoutPs')?.classList.toggle('active', next === 'ps');
  $('btnLayoutSai')?.classList.toggle('active', next === 'sai');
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
  const fs = cfg.uiFontScale || 'md';
  document.body.dataset.fontScale = fs;
  if ($('uiScaleReadout')) $('uiScaleReadout').textContent = UI_SCALE_LABEL[fs] || '标准';
  if (cfg.uiLayout && cfg.uiLayout !== store.uiLayout) {
    applyUiLayout(cfg.uiLayout);
  }
  setTimeout(() => { engine?.resize?.(); engine?.requestRender?.(); }, 60);
  document.body.classList.toggle('reduced-motion', !!cfg.reducedMotion);
  const b2k = $('btnQuality2k');
  if (b2k) {
    b2k.classList.toggle('active', cfg.quality !== 'full');
    b2k.textContent = formatQualityBadgeLabel(cfg);
  }
  $('btnQualityFull')?.classList.toggle('active', cfg.quality === 'full');
  $('btnPixelated')?.classList.toggle('active', !!cfg.pixelated);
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
      apiPillTxt.textContent = '离线精修模式';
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
  $('statTotal').textContent = total;
  $('statApproved').textContent = approved;
  $('statPending').textContent = pending;
  $('statRework').textContent = rework;
  if ($('rcStatPending')) $('rcStatPending').textContent = pending;
  if ($('rcStatRework')) $('rcStatRework').textContent = rework;
  if ($('rcStatApproved')) $('rcStatApproved').textContent = approved;
  const existCnt = flat.filter((l) => l.exists).length;
  if ($('scProgressPill')) $('scProgressPill').textContent = `已出图 ${existCnt} / ${total} 层`;
  $('canvasResTag').textContent = store.project ? `${store.project.canvas_width}×${store.project.canvas_height}` : '--';
  if ($('exportReadyBadge')) {
    const ready = total > 0 && pending === 0 && rework === 0 && approved === total;
    const summaryText = ready
      ? `✅ 全部 ${approved}/${total} 层已通过验收，可直接商用交付`
      : `通过 ${approved}/${total} 层 · 待审 ${pending} · 返工 ${rework}`;
    $('exportReadyBadge').textContent = summaryText;
    if ($('reviewStatsBadge')) $('reviewStatsBadge').textContent = summaryText;
    if ($('exportWsReadyPill')) $('exportWsReadyPill').textContent = ready ? `✅ 门禁绿灯 (${approved}/${total})` : `通过 ${approved}/${total} · 待审 ${pending} · 返工 ${rework}`;
    if ($('exportWsResTag')) $('exportWsResTag').textContent = store.project ? `${store.project.canvas_width}×${store.project.canvas_height} · ${total} 层` : '--';
    if ($('exportWsSubtitle')) $('exportWsSubtitle').textContent = store.project ? `当前工程：${store.project.title || store.project.project_id}` : '尚未选择工程';
  }
  const treeBox = $('exportWsTreeList');
  if (treeBox && store.project?.tree) {
    const lines = [];
    const walk = (nodes) => {
      for (const n of nodes) {
        if (n.kind === 'folder') {
          lines.push(`<div class="exp-tree-folder">📁 ${n.name || n.id} (${n.blend_mode || 'normal'})</div>`);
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
}

function syncUndoButtons() {
  const u = $('btnUndo');
  const r = $('btnRedo');
  if (u) u.disabled = !store.undoStack.canUndo;
  if (r) r.disabled = !store.undoStack.canRedo;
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
        const nextName = window.prompt('输入新的工程显示名称：', p.title);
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
        if (!window.confirm(`确定永久删除工程「${p.title}」及其全部拆分图层吗？\n\n此操作不可恢复。`)) return;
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
    setViewMode('onion');
    if (!showcase.active) startShowcase();
    renderLayerTree($('layerTree'), treeCallbacks);
    syncInspector(true);
    return;
  }

  if (showcase.active) stopShowcase({ keepAllVisible: true });

  const tree = store.project?.tree || [];
  const flat = flattenTree(tree);
  const orig = flat.find((l) => l.is_original);

  if (qcGate.step === 'solo') {
    store.sideCompare = false;
    setViewMode(qcGate.bgModes[qcGate.bgIdx % 3]);
    const nextH = new Set();
    for (const l of flat) {
      if (l.id !== cur.id) nextH.add(l.id);
    }
    store.hiddenNodes = nextH;
    store.soloTargetId = cur.id;
    store.soloBackup = new Set(qcGate.backupHidden || []);
    engine?.requestRender();
  } else if (qcGate.step === 'hide') {
    // 隐藏当前部件、其余全部显示 → 专查底层残影/黑洞/重绘穿帮！
    store.sideCompare = true;
    setViewMode('onion');
    const nextH = new Set();
    if (orig) nextH.add(orig.id);
    for (const l of flat) {
      if (!l.is_original && (l.default_hidden || l.id === cur.id)) nextH.add(l.id);
    }
    store.hiddenNodes = nextH;
    store.soloTargetId = null;
    engine?.fitToViewport(40);
  } else if (qcGate.step === 'wiggle') {
    // 部件 60fps 往复微移震动 → 1 秒看穿遮挡补全够不够完整、会不会露黑缝！
    store.sideCompare = false;
    setViewMode('onion');
    const nextH = new Set();
    if (orig) nextH.add(orig.id);
    for (const l of flat) {
      if (!l.is_original && l.default_hidden) nextH.add(l.id);
    }
    store.hiddenNodes = nextH;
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
  if (showcase.active) stopShowcase({ restore: false });
  qcGate.active = false;
  $('qcGateHud').hidden = true;
  $('qcIssuesDrawer').hidden = true;
  store.qcIssues = [];
  store.activeQcIssueId = null;
  if (qcGate.backupHidden) store.hiddenNodes = new Set(qcGate.backupHidden);
  store.soloTargetId = null;
  store.soloBackup = null;
  if (qcGate.backupViewMode) setViewMode(qcGate.backupViewMode);
  store.sideCompare = !!qcGate.backupSideCompare;
  engine?.fitToViewport(48);
  renderLayerTree($('layerTree'), treeCallbacks);
  syncToolbarStates();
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

async function runQcAutoScan() {
  if (!store.projectId) return;
  const btn = $('btnQcAutoScan');
  if (btn) { btn.disabled = true; btn.textContent = '扫描像素偏差中...'; }
  try {
    const res = await API.scanDefects(store.projectId);
    if (!res.ok) throw new Error(res.error || '扫描失败');
    renderQcScanResult(res);
    showToast(store.qcIssues.length ? `自动找茬标出 ${store.qcIssues.length} 处异常，可直接点「一键修复」或定位查看` : '自动像素找茬全部通过！');
  } catch (err) {
    showToast(`自动找茬失败：${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '自动找茬扫描'; }
  }
}

function syncSelectHud() {
  const hud = $('selectToolbar');
  if (!hud) return;
  const sum = engine?.getSelectionSummary?.() || { openPts: 0, closedCount: 0, hasWand: false, canClose: false, canExtract: false };
  const isSelTool = store.tool === 'pen' || store.tool === 'wand';
  hud.hidden = !(isSelTool || sum.canExtract || sum.openPts > 0);
  if (hud.hidden) return;

  const isPen = store.tool === 'pen' || (store.tool !== 'wand' && !sum.hasWand);
  $('selModeTag').textContent = store.tool === 'pen' ? '钢笔贝塞尔 (P)' : store.tool === 'wand' ? '魔棒选区 (W)' : '当前选区';
  $('selPenBox').hidden = !isPen;
  $('selWandBox').hidden = store.tool !== 'wand';
  $('wandTolSlider').value = String(store.wandTolerance);
  $('wandTolVal').textContent = String(store.wandTolerance);
  $('wandContigChk').checked = !!store.wandContiguous;
  $('selAaChk').checked = !!store.selAntialias;
  $('selFillHoleSel').value = store.selFillHole || 'none';
  $('btnSelInvert').classList.toggle('active', !!store.selInvert);

  if (sum.openPts > 0) {
    $('selPenStatus').textContent = `已放 ${sum.openPts} 锚点${sum.canClose ? '（点绿起点或按 Enter 闭合）' : '（继续点选，拖拽拉弧线）'}`;
  } else if (sum.closedCount > 0) {
    $('selPenStatus').textContent = `已闭合 ${sum.closedCount} 条路径 · 可拖锚点/手柄微调`;
  } else {
    $('selPenStatus').textContent = '单击折点 · 拖拽平滑曲线 · 点起点闭合';
  }
  $('btnPenClose').disabled = !sum.canClose;
  $('btnPenUndoPt').disabled = !(sum.openPts > 0 || sum.closedCount > 0);
  $('btnSelExtract').disabled = !sum.canExtract;
  $('btnSelClear').disabled = !(sum.openPts > 0 || sum.closedCount > 0 || sum.hasWand);
}

async function runExtractSublayer() {
  const node = findNode(store.project?.tree || [], store.selectedId);
  if (!node || node.kind === 'folder' || !node.exists) {
    showToast('请先在左侧选中一个已出图的图层再拆分子层');
    return;
  }
  const sum = engine?.getSelectionSummary?.();
  if (!sum?.canExtract) {
    showToast('请先用钢笔闭合路径（至少 3 个点）或用魔棒点选区域');
    return;
  }
  const btn = $('btnSelExtract');
  btn.disabled = true;
  btn.textContent = '正在无损拆出...';
  try {
    const payload = engine.getSelectionPayload();
    const targetSlotId = $('selTargetSlotSel')?.value || '';
    const res = await API.extractSublayer(store.projectId, node.id, {
      ...payload,
      new_name: $('selNewNameInput').value.trim(),
      target_layer_id: targetSlotId,
      invert: !!store.selInvert,
      feather_px: Number(store.selFeather ?? 0.8),
      antialias: !!store.selAntialias,
      fill_hole: store.selFillHole || 'none',
      wrap_folder: true,
    });
    if (!res.ok) throw new Error(res.error || '拆出失败');
    engine.clearSelection();
    $('selNewNameInput').value = '';
    await loadProject({ isRefresh: false });
    // 若刚才写入了待拆契约槽位，自动切到下一个待拆槽位方便连抠；同时选中刚完成的图层查看效果
    if (res.filled_existing && $('selTargetSlotSel')) {
      const nextTodo = flattenTree(store.project?.tree || []).find((l) => !l.is_original && !l.default_hidden && !l.exists);
      $('selTargetSlotSel').value = nextTodo ? nextTodo.id : '';
    }
    store.selectedId = res.new_layer_id;
    // 若是从 L00 原画拆出第一层，自动将 L00 隐藏(按住空格随时速览原画)并切到清晰透明底，让新手立刻看见刚拆出的独立层！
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
      ? '（已直接写入规划好的契约槽位，按住空格速览原画）'
      : res.fill_hole === 'fast_local'
        ? '，并已即时本地补平缺口'
        : res.fill_hole === 'queue_ai'
          ? '，并已标记缺口等待 AI 局部补全'
          : node.is_original
            ? '（已自动隐藏 L00 以便查看新层，按住空格随时对照原画）'
            : '';
    showToast(`已无损拆出「${res.new_name}」${extra}`);
  } catch (err) {
    showToast(`拆出失败：${err.message}`);
  } finally {
    btn.textContent = '拆为子层';
    syncSelectHud();
  }
}

function syncToolbarStates() {
  document.querySelectorAll('[data-view-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.viewMode === store.viewMode);
  });
  const vmSel = $('viewModeSelect');
  if (vmSel && vmSel.value !== store.viewMode) vmSel.value = store.viewMode;
  document.querySelectorAll('[data-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === store.tool);
  });
  $('btnLayoutPs')?.classList.toggle('active', store.uiLayout !== 'sai');
  $('btnLayoutSai')?.classList.toggle('active', store.uiLayout === 'sai');
  $('btnDisplayStack')?.classList.toggle('active', store.displayMode === 'stack');
  $('btnDisplaySingle')?.classList.toggle('active', store.displayMode === 'single');
  $('btnSideCompare')?.classList.toggle('active', !!store.sideCompare);
  $('btnShowcaseCompare')?.classList.toggle('active', !!store.sideCompare);
  $('btnLiveShake')?.classList.toggle('active', !!store.liveShake);
  $('btnOverlapHeatmap')?.classList.toggle('active', !!store.overlapHeatmap);
  // 同步「🔍 逐层巡检台」大卡片控制台状态
  document.querySelectorAll('[data-ic-vm]').forEach((b) => {
    b.classList.toggle('active', b.dataset.icVm === store.viewMode);
  });
  $('icSideCompare')?.classList.toggle('active', !!store.sideCompare);
  $('icFlipX')?.classList.toggle('active', !!store.flipX);
  $('icPixelated')?.classList.toggle('active', !!store.pixelated);
  if ($('icRotReset')) $('icRotReset').textContent = `${Math.round(store.rotation || 0)}°`;
  if ($('icOrigOpSlider')) $('icOrigOpSlider').value = String(Math.round((store.origOpacity ?? 0.45) * 100));
  if ($('icOrigOpVal')) $('icOrigOpVal').textContent = `${Math.round((store.origOpacity ?? 0.45) * 100)}%`;
  const syncBigSw = (id, active, onTxt, offTxt) => {
    const el = $(id);
    if (!el) return;
    el.classList.toggle('active', !!active);
    const badge = el.querySelector('.ic-sw-badge');
    if (badge) badge.textContent = active ? onTxt : offTxt;
  };
  syncBigSw('icBtn3d', store.view3d, '已开启', '开启');
  syncBigSw('icBtnShake', store.liveShake, '晃动中', '启动');
  syncBigSw('icBtnOverlap', store.overlapHeatmap, '扫描中', '启动');

  // 同步底栏「跨工作区全局画布快捷条」状态
  $('btnBottomSideCompare')?.classList.toggle('active', !!store.sideCompare);
  $('btnBottomWipe')?.classList.toggle('active', !store.sideCompare && store.viewMode === 'wipe');
  $('btnBottomFlipX')?.classList.toggle('active', !!store.flipX);
  const bgLblMap = { onion: '🎨 洋葱皮', wipe: '🎨 卷帘', black: '⬛ 纯黑底', white: '⬜ 纯白底', green: '🟩 亮绿底', checker: '🏁 棋盘格' };
  const bgBtn = $('btnBottomBgCycle');
  if (bgBtn) {
    bgBtn.textContent = bgLblMap[store.viewMode] || '🎨 底色';
    bgBtn.classList.toggle('active', ['black', 'white', 'green', 'checker'].includes(store.viewMode));
  }
  // 同步画布右上角「醒目退出浮标」（跨工作区随时可见一键退出！）
  window.__lcSyncActiveModeExitBar?.();
  $('btnView3d')?.classList.toggle('active', !!store.view3d);
  $('btnDockFxAnim')?.classList.toggle('active', !!store.fxAnim.open || !!store.fxAnim.playing);
  $('btnFxAnimTop')?.classList.toggle('active', !!store.fxAnim.open || !!store.fxAnim.playing);
  $('btnFlipX')?.classList.toggle('active', store.flipX);
  $('annoToolbar').hidden = store.tool !== 'annotate';
  $('origOpacitySlider').value = String(Math.round(store.origOpacity * 100));
  $('origOpacityVal').textContent = `${Math.round(store.origOpacity * 100)}%`;
  $('zoomReadout').textContent = `${Math.round(store.zoom * 100)}%`;
  $('rotReadout').textContent = `${Math.round(store.rotation)}°`;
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
    paint: '画笔手绘 (N)',
    clone: '仿制图章补图 (S)',
    eraser: '精准橡皮擦 (E)',
    restore: '原画刷回笔 (R)',
    blur: '局部柔化模糊 (U)',
  };
  const lbl = $('brushModeLabel');
  if (lbl) {
    lbl.textContent = lblMap[store.tool] || '画笔未保存';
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
      ? `采样点 (${Math.round(store.cloneAnchor.x)}, ${Math.round(store.cloneAnchor.y)}) · Alt重设`
      : '请先 Alt+点击画面设采样源点';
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
  document.querySelectorAll('#brushQuickSizes .sz-pill, #cbpSizeGrid button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.bsz) === Math.round(store.brushSize));
  });
  if ($('cbpSizeSlider')) {
    $('cbpSizeSlider').value = String(store.brushSize);
    if ($('cbpSizeVal')) $('cbpSizeVal').textContent = `${store.brushSize}px`;
  }
  if ($('cbpStrSlider')) {
    const spct = Math.round((store.brushStrength ?? 1.0) * 100);
    $('cbpStrSlider').value = String(spct);
    if ($('cbpStrVal')) $('cbpStrVal').textContent = `${spct}%`;
  }
  if ($('cbpHardSlider')) {
    const hpct = Math.round((store.brushHardness ?? 0.72) * 100);
    $('cbpHardSlider').value = String(hpct);
    if ($('cbpHardVal')) $('cbpHardVal').textContent = `${hpct}%`;
  }
  if ($('cbpStabSlider')) {
    $('cbpStabSlider').value = String(stabVal);
    if ($('cbpStabVal')) $('cbpStabVal').textContent = stabVal > 0 ? `S-${stabVal}` : '关';
  }

  const badge = $('brushStrokeBadge');
  if (badge) {
    if (st.strokeCount > 0) {
      const targetNode = findNode(store.project?.tree || [], st.layerId);
      badge.textContent = `${targetNode?.id || st.layerId} · 待保存 ${st.strokeCount} 笔`;
    } else if (store.tool === 'paint') {
      badge.textContent = 'Alt+点击吸色 · [ / ] 调大小';
    } else {
      badge.textContent = '[ / ] 调大小 · Ctrl+Z 撤销';
    }
  }
  $('btnBrushSave').disabled = st.strokeCount === 0;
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
  const hud = $('fxAnimHud');
  if (!hud) return;
  hud.hidden = !store.fxAnim.open;
  if (hud.hidden) return;

  const btnPlay = $('btnFxPlayToggle');
  if (btnPlay) {
    btnPlay.textContent = store.fxAnim.playing ? '⏸ 暂停预览' : '▶ 播放预览';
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
    window.__lcSyncFxConsole?.();
    return;
  }

  const cfg = getOrInitFxConfig(node.id, node);
  if (chk) { chk.disabled = false; chk.checked = !!cfg.enabled; }
  if (sel) { sel.disabled = false; sel.value = cfg.preset || 'float_drift'; }
  if (durEl) { durEl.value = String(cfg.duration ?? 3.5); $('fxDurVal').textContent = `${Number(cfg.duration ?? 3.5).toFixed(1)}s`; }
  if (ampEl) { ampEl.value = String(cfg.amp ?? 1.0); $('fxAmpVal').textContent = `${Number(cfg.amp ?? 1.0).toFixed(1)}×`; }
  if (pulEl) {
    const pp = Math.round((cfg.pulse ?? 0.5) * 100);
    pulEl.value = String(pp);
    $('fxPulseVal').textContent = `${pp}%`;
  }
  if ($('btnFxExportZip')) $('btnFxExportZip').disabled = false;
  if ($('btnFxExportWebm')) $('btnFxExportWebm').disabled = false;
  window.__lcSyncFxConsole?.();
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

const treeCallbacks = {
  showToast,
  syncUndoButtons,
  onManualEyeAction() {
    if (showcase.playing) {
      pauseShowcase();
    }
  },
  onEyeContextMenu(ev, node) {
    openEyeContextMenu(ev, node);
  },
  onRetryLayer(node) {
    if (!node || !store.projectId) return;
    store.selectedId = node.id;
    window.__lcRetrySingleLayer?.(node.id, node.name);
  },
  onTreeVisualChange() {
    renderLayerTree($('layerTree'), treeCallbacks);
    syncLayerStyleControls();
    syncToolbarStates();
    if (store.overlapHeatmap) scheduleOverlapRecompute();
    if (store.view3d) syncView3dCards();
    engine?.requestRender();
  },
  onSelectChange() {
    renderLayerTree($('layerTree'), treeCallbacks);
    syncLayerStyleControls();
    syncInspector(true);
    syncToolbarStates();
    if (store.overlapHeatmap) scheduleOverlapRecompute();
    if (store.view3d) syncView3dCards();
    engine?.requestRender();
  },
};

// ============================================================================
// 功能一：小眼睛右键快捷菜单（显示所有图层 / 隐藏所有 / 独显 / 分组显隐 / 逐层展示）
// ============================================================================
function closeEyeContextMenu() {
  const menu = $('eyeContextMenu');
  if (menu) menu.hidden = true;
}

function openEyeContextMenu(ev, node) {
  const menu = $('eyeContextMenu');
  if (!menu || !store.project) return;
  menu.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'ctx-head';
  head.textContent = `眼睛快捷操作 · ${node.name}`;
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

  addItem('显示所有图层', () => {
    if (showcase.active) stopShowcase({ restore: false, silent: true });
    showAllLayers(treeCallbacks);
  }, { primary: true });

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

  if (showcase.mode === 'stack') {
    if (step > 0) layersToShow = showcase.queue.slice(0, step);
    if (store.viewMode !== 'onion' && !showcase.bgFlash) setViewMode('onion');
  } else if (showcase.mode === 'peel') {
    // 反向剥洋葱：step=0 显示全部拆分层；step=k 隐藏最顶前 k 层，只留剩下的底层！
    layersToShow = showcase.queue.slice(step);
    if (store.viewMode !== 'onion' && !showcase.bgFlash) setViewMode('onion');
  } else if (showcase.mode === 'solo') {
    if (curLayer) layersToShow = [curLayer];
    if (curLayer && store.viewMode === 'onion') {
      setViewMode(TEST_BG_MODES[showcase.bgIdx % TEST_BG_MODES.length]);
    }
  } else if (showcase.mode === 'patrol') {
    if (step === 0) {
      layersToShow = [...showcase.queue];
      setViewMode('onion');
    } else if (step % 2 === 1) {
      // 拍 1/2：独显当前层（纯黑/白/绿/棋盘格查边缘脏边）
      if (curLayer) layersToShow = [curLayer];
      const bgMode = TEST_BG_MODES[showcase.bgIdx % TEST_BG_MODES.length];
      setViewMode(bgMode);
    } else {
      // 拍 2/2：关掉当前层、其余全开（查底层补全与描边残影！）
      layersToShow = showcase.queue.filter((l) => !curLayer || l.id !== curLayer.id);
      setViewMode('onion');
    }
  }

  revealLayerIdsWithAncestors(tree, layersToShow, nextHidden, curLayer?.id || null);

  store.hiddenNodes = nextHidden;
  store.soloTargetId = (showcase.mode === 'solo' || (showcase.mode === 'patrol' && step % 2 === 1)) && curLayer ? curLayer.id : null;
  store.soloBackup = null;
  store.displayMode = 'stack';
  store.showcaseCurrentId = curLayer ? curLayer.id : null;
  if (curLayer) {
    store.selectedId = curLayer.id;
  }

  renderLayerTree($('layerTree'), treeCallbacks);
  syncLayerStyleControls();
  syncInspector(true);
  syncToolbarStates();
  syncShowcaseHud();
  syncBgFlashLoop();
  if (store.overlapHeatmap) scheduleOverlapRecompute();
  if (store.view3d) syncView3dCards();
  engine?.requestRender();

  if (scrollTree && curLayer) {
    const row = $('layerTree')?.querySelector(`[data-node-id="${CSS.escape(curLayer.id)}"]`);
    row?.scrollIntoView({ block: 'nearest', behavior: settings.data.reducedMotion ? 'auto' : 'smooth' });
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

function stopShowcase({ restore = false, keepAllVisible = false, silent = false } = {}) {
  clearTimeout(showcase.timer);
  stopBgFlashLoop();
  if (showcase.recording) stopShowcaseRecording();
  const bk = showcase.backup;
  showcase.active = false;
  showcase.playing = false;
  showcase.step = 0;
  showcase.backup = null;
  store.showcaseCurrentId = null;

  if (restore && bk && store.project) {
    store.hiddenNodes = new Set(bk.hiddenNodes);
    store.soloTargetId = bk.soloTargetId;
    store.soloBackup = bk.soloBackup ? new Set(bk.soloBackup) : null;
    store.displayMode = bk.displayMode || 'stack';
    if (bk.viewMode) setViewMode(bk.viewMode);
    const prevCompare = !!bk.sideCompare;
    if (store.sideCompare !== prevCompare) {
      store.sideCompare = prevCompare;
      engine?.fitToViewport(48);
    }
    if (bk.selectedId && findNode(store.project.tree, bk.selectedId)) {
      store.selectedId = bk.selectedId;
    }
    restoreCollapsedIds(store.project.tree || [], bk.collapsedIds);
    saveProjectMemory();
    if (!silent) showToast('已退出分层展示并还原之前的显隐状态');
  } else if (keepAllVisible && store.project) {
    const nextHidden = new Set();
    const flat = flattenTree(store.project.tree || []);
    for (const l of flat) {
      if (l.is_original) {
        if (bk?.hiddenNodes?.has(l.id)) nextHidden.add(l.id);
      } else if (l.default_hidden) {
        nextHidden.add(l.id);
      }
    }
    store.hiddenNodes = nextHidden;
    store.soloTargetId = null;
    store.soloBackup = null;
    if (bk?.viewMode) setViewMode(bk.viewMode);
    saveProjectMemory();
    if (!silent) showToast('已关闭展示条，保留全部图层开启状态');
  }

  syncShowcaseHud();
  if (store.project) {
    renderLayerTree($('layerTree'), treeCallbacks);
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
  if (store.liveShake) stopLiveShake();
  else startLiveShake();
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
  syncOverlapHud();
  syncToolbarStates();
  engine?.recomputeOverlapHeatmap();
  syncOverlapHud();
  showToast('已开启重复纹理透视镜：品红=双层重复纹理（假剥洋葱），青色=正常底层补全');
}

// ============================================================================
// 功能五：3D 景深爆炸展开视图（CSS 3D preserve-3d，支持拖拽旋转与同步剥洋葱演示）
// ============================================================================
const view3dCtrl = {
  dragging: false,
  lastX: 0,
  lastY: 0,
  builtKey: '',
};

function syncView3dHud() {
  const hud = $('view3dHud');
  const overlay = $('stage3dOverlay');
  if (hud) hud.hidden = !store.view3d;
  if (overlay) overlay.hidden = !store.view3d;
  $('btnView3d')?.classList.toggle('active', !!store.view3d);
  if ($('icBtn3d')) {
    $('icBtn3d').classList.toggle('active', !!store.view3d);
    const b = $('icBtn3d').querySelector('.ic-sw-badge');
    if (b) b.textContent = store.view3d ? '已开启' : '开启';
  }
  window.__lcSyncActiveModeExitBar?.();
  if ($('view3dGapSlider')) $('view3dGapSlider').value = String(store.view3dGap);
  if ($('view3dGapVal')) $('view3dGapVal').textContent = `${store.view3dGap}px`;
}

function updateView3dTransform() {
  const scene = $('stage3dScene');
  if (!scene) return;
  scene.style.transform = `scale(${store.view3dScale}) rotateX(${store.view3dRotX}deg) rotateY(${store.view3dRotY}deg)`;
  const cards = scene.querySelectorAll('.card-3d-layer');
  const total = cards.length;
  const gap = Number(store.view3dGap) || 0;
  cards.forEach((card, idx) => {
    // idx=0 是最底背景，idx=total-1 是最顶前景
    const z = (idx - (total - 1) / 2) * gap;
    const isSel = card.dataset.layerId === store.selectedId;
    card.style.transform = `translateZ(${z}px)${isSel ? ' translateY(-6px)' : ''}`;
    card.classList.toggle('is-selected', isSel);
  });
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

  // 自底向上排列拆分层
  const flatBottomUp = flattenTree(store.project.tree || [])
    .filter((l) => l.exists && !l.is_original && !l.default_hidden)
    .reverse();

  const buildKey = `${store.projectId}|${flatBottomUp.map((l) => `${l.id}:${l.mtime || 0}`).join(',')}`;
  if (forceRebuild || view3dCtrl.builtKey !== buildKey) {
    view3dCtrl.builtKey = buildKey;
    scene.innerHTML = '';
    const hoverTag = $('stage3dHoverTag');
    flatBottomUp.forEach((l, idx) => {
      const card = document.createElement('div');
      card.className = 'card-3d-layer';
      card.dataset.layerId = l.id;
      card.style.zIndex = String(idx + 1);
      const img = document.createElement('img');
      img.src = API.layerImageUrl(store.projectId, l, 'preview');
      img.alt = l.name;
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
      scene.appendChild(card);
    });
  }

  // 实时同步每张 3D 卡片的显隐与不透明度（联动反向剥洋葱 / 正向展开！）
  const cards = scene.querySelectorAll('.card-3d-layer');
  cards.forEach((card) => {
    const lid = card.dataset.layerId;
    const st = computeEffectiveLayerStyle(lid);
    card.classList.toggle('is-hidden', st.hidden);
    card.style.opacity = st.hidden ? '0' : String(Math.max(0.12, st.opacity));
  });
  updateView3dTransform();
}

function toggleView3d(forceVal = null) {
  const next = forceVal === null ? !store.view3d : !!forceVal;
  store.view3d = next;
  if (next && store.overlapHeatmap) {
    toggleOverlapHeatmap(false);
  }
  syncView3dHud();
  syncToolbarStates();
  if (next) {
    syncView3dCards(true);
    showToast('已进入 3D 景深爆炸展开视图（左键拖拽旋转 · 滚轮缩放 · 可联动反向剥洋葱）');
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

async function loadProject({ isRefresh = false, fit = false } = {}) {
  if (!store.projectId) return;
  if (isRefresh && store.isInteracting) return; // 拖拽期间绝不打断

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
    if (qcGate.active) stopQcGate();
    store.sideCompare = false;
    view3dCtrl.builtKey = '';
    if ($('stage3dScene')) $('stage3dScene').innerHTML = '';
    if ($('stage3dHoverTag')) $('stage3dHoverTag').hidden = true;
    store.undoStack.clear();
    restoreProjectMemory(proj);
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
    if (isRefresh && updatedNames.length > 0) showUpdateBanner(updatedNames);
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
  engine.requestRender();
}

function setTool(toolName) {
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
  $('setApiModel').value = cfg.api?.model || 'gemini-nano-banana-3';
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

    // 钢笔 / 魔棒快捷操作：Ctrl+Shift+J 一键拆为子层，Backspace 退锚点，Enter 闭合路径
    if (!inInput && (store.tool === 'pen' || store.tool === 'wand' || engine?.getSelectionSummary?.().canExtract)) {
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.code === 'KeyJ') {
        ev.preventDefault();
        await runExtractSublayer();
        return;
      }
      if (store.tool === 'pen' && (ev.code === 'Backspace' || ev.code === 'Delete')) {
        if (engine.penUndoLastPoint()) {
          ev.preventDefault();
          return;
        }
      }
      if (store.tool === 'pen' && ev.code === 'Enter' && !ev.ctrlKey && !ev.metaKey) {
        if (engine.penCloseCurrentPath('add')) {
          ev.preventDefault();
          showToast('钢笔路径已闭合，按 Ctrl+Shift+J 或点「拆为子层」即可无损拆出');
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

    // Q 键快速弹出/关闭 SAI2 风格光标旁迷你笔刷浮窗
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.code === 'KeyQ' && $('settingsModal').hidden && $('homeScreen').hidden) {
      ev.preventDefault();
      window.__lcToggleCanvasBrushPop?.();
      return;
    }

    if (ev.code === 'Escape') {
      if ($('canvasBrushPop') && !$('canvasBrushPop').hidden) {
        $('canvasBrushPop').hidden = true;
        return;
      }
      if ($('wsArrangePopover') && !$('wsArrangePopover').hidden) {
        $('wsArrangePopover').hidden = true;
        return;
      }
    }

    // 新增 PS/SAI 绘图精修单键工具快捷键（N 画笔 / S 仿制图章补图 / U 模糊 / I 吸管 / C 调色）
    if (!inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey && $('settingsModal').hidden && $('newProjModal').hidden && $('plannerModal').hidden && $('newLayerModal').hidden && $('importPsdModal').hidden) {
      if (ev.code === 'KeyN') { ev.preventDefault(); setTool('paint'); showToast('画笔手绘模式 (N)：Alt+点击画面吸色，[ / ] 调大小'); return; }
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
        else if (store.view3d) toggleView3d(false);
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

  $('btnRefresh').onclick = () => { loadProject({ isRefresh: false }); showToast('已刷新工程'); };
  $('btnUndo').onclick = async () => { const l = await store.undoStack.undo(); if (l) showToast(`已撤销：${l}`); syncUndoButtons(); };
  $('btnRedo').onclick = async () => { const l = await store.undoStack.redo(); if (l) showToast(`已重做：${l}`); syncUndoButtons(); };

  $('btnLayoutPs').onclick = () => { applyUiLayout('ps'); settings.update({ uiLayout: 'ps' }); showToast('已切换为 Photoshop 布局（已永久记住）'); };
  $('btnLayoutSai').onclick = () => { applyUiLayout('sai'); settings.update({ uiLayout: 'sai' }); showToast('已切换为 SAI2 布局（已永久记住）'); };

  $('btnQuality2k').onclick = () => {
    const target = settings.data.quality === 'full' ? '2k' : settings.data.quality;
    settings.update({ quality: target });
    const rq = resolvePreviewQuality(settings.data);
    engine.syncBitmaps(store.project, rq);
    showToast(`已切至流畅预览 (${formatQualityBadgeLabel(settings.data)})`);
  };
  $('btnQualityFull').onclick = () => { settings.update({ quality: 'full' }); engine.syncBitmaps(store.project, 'full'); showToast('原始 1:1 像素模式'); };
  $('btnThemeQuick').onclick = () => {
    const order = ['light', 'dark', 'sai'];
    const labels = { light: '柔白 Studio 浅色', dark: '专业暗灰深色', sai: '经典 SAI 2 浅灰' };
    const next = order[(order.indexOf(settings.data.theme) + 1) % order.length];
    settings.update({ theme: next });
    showToast(`已切换主题：${labels[next]}`);
  };

  $('btnExportZip').onclick = () => {
    showToast('正在打包全部透明 PNG (ZIP)... 导出后可点右上角「📁 输出目录」快速查看');
    window.open(`/api/v1/projects/${encodeURIComponent(store.projectId)}/export/zip`, '_blank');
  };
  const doExportPsdNow = () => {
    showToast('正在打包标准嵌套文件夹 PSD（同时存档于工程目录，可点右上角「📁 输出目录」打开）...');
    window.open(`/api/v1/projects/${encodeURIComponent(store.projectId)}/export/psd`, '_blank');
  };
  $('btnExportPsd').onclick = () => {
    const flat = flattenTree(store.project?.tree || []).filter((l) => !l.is_original && !l.default_hidden && l.exists);
    if (!flat.length) {
      showToast('当前工程还没有任何已出图的拆分图层，请先点「规划拆层」或用钢笔 (P) 从原画抠出图层');
      return;
    }
    const unapproved = flat.filter((l) => l.status !== 'approved').length;
    if (settings.data.preDeliveryGate !== false && unapproved > 0 && !qcGate.active) {
      const goQc = window.confirm(
        `当前还有 ${unapproved} / ${flat.length} 层未标记通过。\n\n` +
        `【确定】立即启动「交付前 4 步全检」（分层展示 → 独显三底 → 隐藏查底 → 部件微移，本地零消耗）；\n` +
        `【取消】跳过门禁直接导出 PSD。（可在「设置 → 操作」或顶部「质检」菜单随时关闭此提醒）`
      );
      if (goQc) {
        startQcGate('showcase');
        return;
      }
    }
    doExportPsdNow();
  };
  if ($('btnOpenApiDocs')) $('btnOpenApiDocs').onclick = () => window.open('/api/v1/docs', '_blank');
  if ($('btnTopApiPill')) {
    $('btnTopApiPill').onclick = () => { openSettingsModal('api'); refreshStorageAndAbout(); };
  }
  if ($('btnTopOpenOutputs')) {
    $('btnTopOpenOutputs').onclick = async () => {
      const pid = (store.projectId && $('homeScreen')?.hidden) ? store.projectId : '';
      const res = await API.openFolder(pid ? 'project' : 'outputs', pid);
      showToast(res?.ok ? '已在资源管理器中打开目录' : `打开失败：${res?.error || ''}`);
    };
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
      const name = window.prompt('为当前 API 配置起个方案名称（如「主力中转站」「Google 官方」）：', `${vals.provider} 方案`);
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
      if (!window.confirm(`确定删除 API 预设方案「${target?.name || id}」吗？`)) return;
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
  $('btnImportPsdTop').onclick = openImportPsdModal;
  $('btnCloseImportPsd').onclick = () => { $('importPsdModal').hidden = true; };
  $('importPsdModal').onclick = (e) => { if (e.target.id === 'importPsdModal') $('importPsdModal').hidden = true; };
  $('btnHomeOpenQc').onclick = () => startQcGate('showcase');
  $('homeCardQcGate').onclick = () => startQcGate('showcase');
  $('btnStartQcGateTop').onclick = () => {
    if (qcGate.active) stopQcGate();
    else startQcGate('showcase');
  };
  $('btnHomeSettings').onclick = () => { openSettingsModal('appearance'); refreshStorageAndAbout(); };
  if ($('btnHomeApi')) $('btnHomeApi').onclick = () => window.open('/api/v1/docs', '_blank');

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
        case 'export_psd': $('btnExportPsd').click(); break;
        case 'export_zip': $('btnExportZip').click(); break;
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
        case 'cycle_theme': $('btnThemeQuick').click(); break;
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
    const reason = window.prompt(`请填写「${cur.name}」的打回重修原因（如：边缘锯齿 / 底层穿帮 / 纹理失真）：`, $('reviewNoteInput').value || '');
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

  // 自动分层展示播放器事件绑定
  $('btnStartShowcase').onclick = () => {
    if (showcase.active) {
      toggleShowcasePlayPause();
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
    const reason = window.prompt(`请填写「${cur.name}」的返工原因（如：发梢白边 / 关眼留残影 / 漏拆发片）：`, $('reviewNoteInput').value || '');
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

  // 3D 景深爆炸展开视图 HUD 与鼠标拖拽旋转绑定
  $('btnView3d').onclick = () => toggleView3d();
  $('btnView3dClose').onclick = () => toggleView3d(false);
  $('btnView3dReset').onclick = () => {
    store.view3dRotY = -34;
    store.view3dRotX = 16;
    store.view3dScale = 0.78;
    store.view3dGap = 34;
    syncView3dHud();
    updateView3dTransform();
  };
  $('btnView3dPeel').onclick = () => {
    startShowcase({ mode: 'peel' });
  };
  $('view3dGapSlider').oninput = (e) => {
    store.view3dGap = Number(e.target.value) || 0;
    syncView3dHud();
    updateView3dTransform();
  };
  const stage3d = $('stage3dOverlay');
  if (stage3d) {
    stage3d.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      view3dCtrl.dragging = true;
      view3dCtrl.lastX = ev.clientX;
      view3dCtrl.lastY = ev.clientY;
      stage3d.classList.add('is-dragging');
      stage3d.setPointerCapture?.(ev.pointerId);
    });
    stage3d.addEventListener('pointermove', (ev) => {
      if (!view3dCtrl.dragging) return;
      const dx = ev.clientX - view3dCtrl.lastX;
      const dy = ev.clientY - view3dCtrl.lastY;
      view3dCtrl.lastX = ev.clientX;
      view3dCtrl.lastY = ev.clientY;
      store.view3dRotY = Math.max(-85, Math.min(85, store.view3dRotY + dx * 0.42));
      store.view3dRotX = Math.max(-65, Math.min(65, store.view3dRotX - dy * 0.35));
      updateView3dTransform();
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
      store.view3dScale = Math.max(0.32, Math.min(1.65, store.view3dScale * factor));
      updateView3dTransform();
    }, { passive: false });
  }
  const toggleSideCompare = () => {
    store.sideCompare = !store.sideCompare;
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
  $('btnShowcaseKeepClose').onclick = () => stopShowcase({ keepAllVisible: true });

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
  // 顶部返回/前进导航 + 全局 UI 缩放调节 (A- / A+) + 主页返回画布按钮
  if ($('btnNavBack')) $('btnNavBack').onclick = () => navigateHistory(-1);
  if ($('btnNavForward')) $('btnNavForward').onclick = () => navigateHistory(1);
  if ($('btnHomeReturnTop')) {
    $('btnHomeReturnTop').onclick = () => $('btnHomeBackEditor')?.click();
  }
  const stepUiScale = (delta) => {
    const cur = settings.data?.uiFontScale || 'md';
    const idx = Math.max(0, UI_SCALE_ORDER.indexOf(cur));
    const next = UI_SCALE_ORDER[Math.max(0, Math.min(UI_SCALE_ORDER.length - 1, idx + delta))];
    if (next === cur) return;
    settings.update({ uiFontScale: next });
    showToast(`全局界面 UI 大小已切换为「${UI_SCALE_LABEL[next]}」`);
  };
  if ($('btnUiScaleDown')) $('btnUiScaleDown').onclick = () => stepUiScale(-1);
  if ($('btnUiScaleUp')) $('btnUiScaleUp').onclick = () => stepUiScale(1);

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
  if ($('btnTestApiSettings')) {
    $('btnTestApiSettings').onclick = async () => {
      const btn = $('btnTestApiSettings');
      const out = $('apiTestResult');
      btn.disabled = true;
      btn.textContent = '测试连接中...';
      if (out) out.textContent = '正在探测三方 API 接口与鉴权...';
      try {
        const res = await API.testApi({
          provider: $('setApiProvider').value,
          model: $('setApiModel').value.trim(),
          apiKey: ($('setApiKey')?.value || '').trim(),
          endpoint: $('setApiEndpoint').value.trim(),
        });
        if (!res.ok) throw new Error(res.error || '连接失败');
        if (out) {
          out.style.color = 'var(--ok)';
          out.textContent = `✅ ${res.message}${res.model_found ? '' : '（提示：未在列表里看到所填模型名，若为中转隐藏模型可忽略）'}`;
        }
        showToast(res.message);
      } catch (err) {
        if (out) {
          out.style.color = 'var(--bad)';
          out.textContent = `❌ 测试失败：${err.message}`;
        }
        showToast(`API 测试失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '🔌 测试 API 连通性';
      }
    };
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
      const notice = res.resolution_notice?.message;
      showToast(notice ? `${notice} · 工程已创建` : `已创建新工程「${res.project_id}」，点击「规划拆层」或按 P 钢笔起抠！`, 4800);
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
    const pane = $('aiChatPane');
    if (!pane) return;
    pane.classList.toggle('collapsed', !open);
    if (open) {
      setPanelCollapsed('inspector', true, { save: false });
      const m = settings.data?.api?.model || '自配 API';
      if ($('aiChatModelTag')) $('aiChatModelTag').textContent = m;
      if (opts.includeOriginal && $('aiChatIncOrig')) $('aiChatIncOrig').checked = true;
      if (opts.prefill && $('aiChatInput') && !$('aiChatInput').value.trim()) {
        $('aiChatInput').value = opts.prefill;
      }
      setTimeout(() => $('aiChatInput')?.focus(), 80);
    }
    $('btnHeroAiChat')?.classList.toggle('active', !!open);
    $('btnDockAiChat')?.classList.toggle('active', !!open);
    setTimeout(() => { engine?.resize?.(); engine?.requestRender?.(); }, 80);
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

  if ($('btnHeroAiChat')) $('btnHeroAiChat').onclick = () => setAiChatOpen($('aiChatPane')?.classList.contains('collapsed'));
  if ($('btnDockAiChat')) $('btnDockAiChat').onclick = () => setAiChatOpen($('aiChatPane')?.classList.contains('collapsed'));
  if ($('btnCloseAiChat')) $('btnCloseAiChat').onclick = () => setAiChatOpen(false);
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

  if ($('btnHeroInspector')) {
    $('btnHeroInspector').onclick = () => {
      const isCollapsed = $('inspectorPane')?.classList.contains('collapsed');
      setPanelCollapsed('inspector', !isCollapsed);
    };
  }
  if ($('btnHeroQcGate')) {
    $('btnHeroQcGate').onclick = () => {
      if (qcGate.active) stopQcGate();
      else startQcGate('showcase');
    };
  }
  if ($('btnHeroShowcase')) {
    $('btnHeroShowcase').onclick = () => $('btnStartShowcase')?.click();
  }
  if ($('btnHeroExportPsd')) {
    $('btnHeroExportPsd').onclick = () => $('btnExportPsd')?.click();
  }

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
    $('btnSwTestApi').onclick = async () => {
      const btn = $('btnSwTestApi');
      const msg = $('swApiTestMsg');
      btn.disabled = true;
      btn.textContent = '测试中...';
      try {
        const res = await API.testApi({
          provider: $('swApiProvider').value,
          model: $('swApiModel').value.trim(),
          apiKey: ($('swApiKey').value || '').trim(),
          endpoint: ($('swApiEndpoint').value || '').trim(),
        });
        if (!res.ok) throw new Error(res.error || '连通失败');
        if (msg) { msg.style.color = 'var(--ok)'; msg.textContent = `✅ ${res.message}`; }
      } catch (err) {
        if (msg) { msg.style.color = 'var(--bad)'; msg.textContent = `❌ ${err.message}`; }
      } finally {
        btn.disabled = false;
        btn.textContent = '🔌 测试 API 连通性';
      }
    };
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
          showToast(res.resolution_notice?.message || `已创建新工程「${titleTxt}」`, 4500);
        }
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        syncHomeCmdUi();
      }
    };
  }
  if ($('btnHomeWatchFullVideo')) {
    $('btnHomeWatchFullVideo').onclick = () => {
      activeGuideDemo = { action: () => closeHomeScreen() };
      $('guideVideoTitle').textContent = 'LayerCraft Studio 1080p60 实机全功能演示宣传片';
      $('guideVideoStage').innerHTML = '<video src="/static/guides/full_showcase.mp4?v=2" controls autoplay playsinline></video>';
      $('guideVideoDesc').textContent = '完整实机演示：PS 风格主页与 4 步初始化向导 → PS/SAI 双布局切换 → 并排原画同步准星 & 卷帘对比 → 3D 景深爆炸展开 & 3D 剥洋葱 → 微动穿帮 & 重叠镜 & 三底快闪 → PS 钢笔/橡皮/原画刷回笔/实时调色 → 验收属性 & 交付前全检 → 阶段三特效动画工坊。（母版：outputs/LayerCraft_Studio_Full_Showcase_1080p60.mp4）';
      $('guideVideoModal').hidden = false;
    };
  }

  // 主页功能视频引导弹窗（全部使用真实实机录屏 MP4！）
  const GUIDE_DEMOS = {
    peel: {
      title: '1. 3D 景深爆炸展开 & 反向剥洋葱',
      desc: '点击画布顶栏「3D展开」可在 3D 空间自由拖拽旋转审视全部图层 Z 序层次，并同步播放 3D 剥洋葱演示。',
      html: '<video src="/static/guides/demo_peel.mp4?v=2" controls autoplay loop playsinline></video>',
      action: () => { closeHomeScreen(); toggleView3d(true); },
    },
    pen: {
      title: '2. PS 钢笔 / 橡皮 / 原画无损刷回笔 / 实时调色',
      desc: '左工具箱全套精修工具：P 钢笔自动补洞、E 橡皮擦清杂点、R 原画无损刷回笔、S 仿制图章补图、C 实时调色，全支持 Ctrl+Z 撤销。',
      html: '<video src="/static/guides/demo_wipe_pen.mp4?v=2" controls autoplay loop playsinline></video>',
      action: () => { closeHomeScreen(); setTool('pen'); showToast('已切至 PS 钢笔 (P)，沿部件单击/拖拽即可细拆！'); },
    },
    qc: {
      title: '3. 并排原画比对 / 微动穿帮 / 重叠镜 / 验收全检',
      desc: '并排原画带同步准星核对细节，微动穿帮 1 秒暴露底洞/断头，重叠镜标出相邻层重复纹理，配合顶部 C 位「✅ 验收属性」与「🛡️ 交付全检」闭环把关。',
      html: '<video src="/static/guides/demo_qc_shake.mp4?v=2" controls autoplay loop playsinline></video>',
      action: () => { closeHomeScreen(); toggleLiveShake(); },
    },
    fx: {
      title: '4. 阶段三：特效层 60fps 动效 + 透明序列帧导出',
      desc: '人物继续走原像素 PSD 进 AE / Spine；蝴蝶、白羽、掌心晶光直接在工作台实时预览，并导出原生 RGBA 透明 PNG 序列帧 ZIP / Alpha WebM！',
      html: '<video src="/static/guides/demo_fx_full.mp4?v=2" controls autoplay loop playsinline></video>',
      action: () => { closeHomeScreen(); toggleFxAnimHud(true); autoEnableAllFxLayers(); },
    },
  };
  let activeGuideDemo = null;
  document.querySelectorAll('[data-guide-id]').forEach((card) => {
    card.onclick = () => {
      const g = GUIDE_DEMOS[card.dataset.guideId];
      if (!g) return;
      activeGuideDemo = g;
      $('guideVideoTitle').textContent = g.title;
      $('guideVideoStage').innerHTML = g.html;
      $('guideVideoDesc').textContent = g.desc;
      $('guideVideoModal').hidden = false;
    };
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
    const name = window.prompt('请输入新文件夹组名称：', '新建部件组');
    if (!name || !name.trim()) return;
    const before = structuredClone(store.project.tree);
    const id = `F_${Date.now().toString(36).toUpperCase()}`;
    store.project.tree.splice(1, 0, { id, kind: 'folder', name: name.trim(), collapsed: false, opacity: 100, blend_mode: 'normal', children: [] });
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
  $('btnSelExtract').onclick = runExtractSublayer;
  $('btnSelClear').onclick = () => {
    engine.clearSelection({ recordUndo: true });
    showToast('已清空选区（Ctrl+Z 可恢复）');
  };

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
  $('btnBrushSave').onclick = async () => {
    const st = engine.getBrushState();
    if (!st.layerId || st.strokeCount === 0) return;
    const btn = $('btnBrushSave');
    btn.disabled = true;
    btn.textContent = '正在无损写入原图 PNG...';
    try {
      const res = await API.applyBrush(store.projectId, st.layerId, st.strokes);
      if (!res.ok) throw new Error(res.error || '保存失败');
      engine.clearBrushEdits();
      await loadProject({ isRefresh: false });
      showToast(`已将 ${res.applied_strokes} 笔无损写入 4K/5K 原图 PNG（已自动备份旧版）`);
    } catch (err) {
      showToast(`写入失败：${err.message}`);
    } finally {
      btn.textContent = '保存到 PNG';
      syncBrushHud();
    }
  };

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

  // 阶段三：特效动画工坊控制条绑定
  if ($('btnDockFxAnim')) $('btnDockFxAnim').onclick = () => toggleFxAnimHud();
  if ($('btnFxAnimTop')) $('btnFxAnimTop').onclick = () => toggleFxAnimHud();
  if ($('btnFxClose')) $('btnFxClose').onclick = () => toggleFxAnimHud(false);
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

  // 右侧质检验收面板展开/收缩
  $('btnToggleInspector').onclick = () => {
    const isCollapsed = $('inspectorPane').classList.contains('collapsed');
    setPanelCollapsed('inspector', !isCollapsed);
  };
  $('btnApprove').onclick = () => submitReview('approved');
  $('btnRework').onclick = () => submitReview('rework');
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

  $('btnDeleteLayer').onclick = async () => {
    const node = findNode(store.project?.tree || [], store.selectedId);
    if (!node || node.is_original) return;
    if (!window.confirm(`确定从图层树中移除「${node.name}」吗？（不会删除磁盘上的原始原画）`)) return;
    try {
      const res = await API.deleteLayerNode(store.projectId, node.id);
      if (!res.ok) throw new Error(res.error || '删除失败');
      store.selectedId = null;
      await loadProject({ isRefresh: false });
      syncEmptyProjectGuide();
      showToast(`已移除图层：${node.name}`);
    } catch (err) {
      showToast(`删除失败：${err.message}`);
    }
  };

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
    // 其余增量事件拉取一次轻量元数据并仅重解码发生 mtime 变化的单层
    loadProject({ isRefresh: true });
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
  $('btnUpdateNow')?.addEventListener('click', startInAppUpdate);
  $('btnBannerUpdateNow')?.addEventListener('click', startInAppUpdate);
  $('btnBannerUpdateDetail')?.addEventListener('click', () => { if (pendingUpdateInfo) openUpdateModal(pendingUpdateInfo); });
  $('btnBannerUpdateLater')?.addEventListener('click', () => {
    if ($('appUpdateBanner')) $('appUpdateBanner').hidden = true;
    document.body.classList.remove('has-upd-banner');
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
// Langbai × SAI2 多工作区模式切换 + 排列顶栏 + 实时导航器 + 笔刷浮窗 + 系统监控条
// ============================================================================
const WS_DEFINITIONS = [
  {
    id: 'split',
    icon: '🧩',
    label: 'AI 拆层',
    hint: 'AI 拆层区 · 规划图层契约、批量排队拆层、AI 助手与单层版本快照',
    defaults: { layerCollapsed: false, inspectorCollapsed: true },
  },
  {
    id: 'retouch',
    icon: '🖌️',
    label: '精修抠图',
    hint: '精修区 · 纯正 PS/SAI 画板，按 Q 或画笔模式下右键弹出笔刷微调浮窗',
    defaults: { layerCollapsed: false, inspectorCollapsed: true },
  },
  {
    id: 'inspect',
    icon: '🔍',
    label: '逐层巡检',
    hint: '逐层巡检区（防误触）· 专注三底盲审、并排原画、剥洋葱、微动与 3D 景深展开',
    defaults: { layerCollapsed: false, inspectorCollapsed: true },
  },
  {
    id: 'review',
    icon: '✅',
    label: '验收返工',
    hint: '验收返工区 · 自动展开右侧验收面板，一键跑 4 步全检与自动找茬',
    defaults: { layerCollapsed: false, inspectorCollapsed: false },
  },
  {
    id: 'fx',
    icon: '✨',
    label: '特效动效',
    hint: '特效动效区 · 60fps 粒子/花瓣/光团实时预演 + 导出透明 PNG 序列帧 / WebM',
    defaults: { layerCollapsed: false, inspectorCollapsed: true },
  },
  {
    id: 'export',
    icon: '📦',
    label: '交付打包',
    hint: '交付打包区 · 核对验收通过率，一键导出商用嵌套 PSD / PNG ZIP / 录屏',
    defaults: { layerCollapsed: false, inspectorCollapsed: true },
  },
];

function initWorkspaceAndSaiPanels() {
  const DEFAULT_TAB_IDS = WS_DEFINITIONS.map((w) => w.id);

  // 1. 顶部工作区标签渲染与「排列顶栏」自定义
  const getActiveTabOrder = () => {
    const raw = settings.data.workspaceTabs;
    if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_TAB_IDS];
    const valid = raw.filter((id) => DEFAULT_TAB_IDS.includes(id));
    return valid.length ? valid : [...DEFAULT_TAB_IDS];
  };

  const renderWorkspaceTabs = () => {
    const track = $('wsTabsTrack');
    if (!track) return;
    const activeIds = getActiveTabOrder();
    const btnMap = new Map();
    track.querySelectorAll('.ws-tab').forEach((b) => btnMap.set(b.dataset.wsTab, b));
    // 先把可见的按用户顺序排好，隐藏的放后面并加 hidden
    for (const id of activeIds) {
      const b = btnMap.get(id);
      if (b) {
        b.hidden = false;
        track.appendChild(b);
      }
    }
    for (const id of DEFAULT_TAB_IDS) {
      if (!activeIds.includes(id)) {
        const b = btnMap.get(id);
        if (b) {
          b.hidden = true;
          track.appendChild(b);
        }
      }
    }
    track.querySelectorAll('.ws-tab').forEach((b) => {
      const isAct = b.dataset.wsTab === store.workspaceMode;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
  };

  const renderWsArrangeList = () => {
    const box = $('wsArrangeList');
    if (!box) return;
    const activeIds = getActiveTabOrder();
    const hiddenIds = DEFAULT_TAB_IDS.filter((id) => !activeIds.includes(id));
    const orderedAll = [...activeIds, ...hiddenIds];
    box.innerHTML = '';
    orderedAll.forEach((id, idx) => {
      const meta = WS_DEFINITIONS.find((w) => w.id === id);
      if (!meta) return;
      const checked = activeIds.includes(id);
      const row = document.createElement('div');
      row.className = 'ws-arr-item';
      row.innerHTML = `
        <label>
          <input type="checkbox" ${checked ? 'checked' : ''} />
          <span>${meta.icon} ${meta.label}</span>
        </label>
        <div class="ws-arr-arrows">
          <button type="button" data-dir="-1" title="前移">↑</button>
          <button type="button" data-dir="1" title="后移">↓</button>
        </div>
      `;
      row.querySelector('input').onchange = (e) => {
        let next = getActiveTabOrder();
        if (e.target.checked) {
          if (!next.includes(id)) next.push(id);
        } else {
          if (next.length <= 1) {
            e.target.checked = true;
            showToast('至少保留 1 个工作区标签');
            return;
          }
          next = next.filter((x) => x !== id);
        }
        settings.update({ workspaceTabs: next });
        renderWorkspaceTabs();
        renderWsArrangeList();
        if (!next.includes(store.workspaceMode)) applyWorkspaceMode(next[0], { persist: true });
      };
      row.querySelectorAll('.ws-arr-arrows button').forEach((btn) => {
        btn.onclick = () => {
          const dir = Number(btn.dataset.dir);
          const next = getActiveTabOrder();
          const curIdx = next.indexOf(id);
          if (curIdx < 0) return;
          const swapIdx = curIdx + dir;
          if (swapIdx < 0 || swapIdx >= next.length) return;
          [next[curIdx], next[swapIdx]] = [next[swapIdx], next[curIdx]];
          settings.update({ workspaceTabs: next });
          renderWorkspaceTabs();
          renderWsArrangeList();
        };
      });
      box.appendChild(row);
    });
  };

  const applyWorkspaceMode = (mode, { persist = true, silent = false } = {}) => {
    const meta = WS_DEFINITIONS.find((w) => w.id === mode) || WS_DEFINITIONS[1];
    const prevMode = store.workspaceMode;

    // 记忆离开前的面板折叠状态
    if (prevMode && prevMode !== meta.id && persist) {
      const wsLayouts = { ...(settings.data.wsLayouts || {}) };
      wsLayouts[prevMode] = {
        layerCollapsed: $('layerPane')?.classList.contains('collapsed') || false,
        inspectorCollapsed: $('inspectorPane')?.classList.contains('collapsed') || false,
      };
      settings.update({ wsLayouts });
    }

    store.workspaceMode = meta.id;
    document.body.dataset.ws = meta.id;
    if ($('wsModeHint')) $('wsModeHint').textContent = meta.hint;
    renderWorkspaceTabs();

    // 恢复目标工作区记忆的面板折叠状态（或启用最佳默认）
    const saved = settings.data.wsLayouts?.[meta.id];
    const targetLayerCol = saved ? !!saved.layerCollapsed : !!meta.defaults.layerCollapsed;
    const targetInspCol = saved ? !!saved.inspectorCollapsed : !!meta.defaults.inspectorCollapsed;
    setPanelCollapsed('layer', targetLayerCol, { save: false });
    setPanelCollapsed('inspector', targetInspCol, { save: false });

    // 按工作区上下文自动切换防误触工具与专属行动栏（拆层 / 巡检 / 交付切回抓手，彻底与精修区划清界限！）
    if (meta.id === 'split' || meta.id === 'inspect' || meta.id === 'export') {
      if (['paint', 'clone', 'eraser', 'restore', 'blur', 'pen', 'wand'].includes(store.tool)) {
        setTool('hand');
      }
    }
    if ($('exportDeckHud')) $('exportDeckHud').hidden = true;
    if ($('exportWorkspaceOverlay')) $('exportWorkspaceOverlay').hidden = meta.id !== 'export';
    if ($('reviewDeckHud')) $('reviewDeckHud').hidden = meta.id !== 'review';
    if (meta.id === 'fx') {
      toggleFxAnimHud(true);
    } else if ($('fxAnimHud') && !$('fxAnimHud').hidden && prevMode === 'fx') {
      toggleFxAnimHud(false);
    }
    if (meta.id === 'review') {
      syncInspector(true);
    }
    if (meta.id === 'export') {
      updateHeaderStats();
    }
    if (persist) settings.update({ workspaceMode: meta.id });

    requestAnimationFrame(() => {
      engine?.resize?.();
      engine?.requestRender?.();
    });
    if (!silent) showToast(`已切换至「${meta.icon} ${meta.label}」工作区`);
  };

  $('wsTabsTrack')?.querySelectorAll('.ws-tab').forEach((btn) => {
    btn.onclick = () => applyWorkspaceMode(btn.dataset.wsTab, { persist: true });
  });
  $('btnArrangeWsTabs')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('wsArrangePopover');
    if (!pop) return;
    const nextHidden = !pop.hidden;
    pop.hidden = nextHidden;
    if (!nextHidden) renderWsArrangeList();
  });
  $('btnResetWsTabs')?.addEventListener('click', () => {
    settings.update({ workspaceTabs: [...DEFAULT_TAB_IDS] });
    renderWorkspaceTabs();
    renderWsArrangeList();
    showToast('已恢复默认工作区顶栏顺序');
  });
  window.addEventListener('pointerdown', (e) => {
    const pop = $('wsArrangePopover');
    if (pop && !pop.hidden && !e.target.closest('.ws-arrange-wrap')) pop.hidden = true;
  });
  window.__lcSwitchWorkspaceByIndex = (idx) => {
    const activeIds = getActiveTabOrder();
    if (idx >= 0 && idx < activeIds.length) {
      applyWorkspaceMode(activeIds[idx], { persist: true });
    }
  };

  // 交付打包台按钮直连（顶条 + 达芬奇式大卡片出货台）
  $('btnDeckExportPsd')?.addEventListener('click', () => $('btnExportPsd')?.click());
  $('btnDeckExportZip')?.addEventListener('click', () => $('btnExportZip')?.click());
  $('btnDeckQcGate')?.addEventListener('click', () => startQcGate('showcase'));
  $('btnDeckRecord3d')?.addEventListener('click', () => startShowcase({ mode: 'stack' }));
  $('btnDeckOpenOut')?.addEventListener('click', () => $('btnTopOpenOutputs')?.click());
  $('btnExpBigPsd')?.addEventListener('click', () => $('btnExportPsd')?.click());
  $('btnExpBigZip')?.addEventListener('click', () => $('btnExportZip')?.click());
  $('btnExpBigQc')?.addEventListener('click', () => { applyWorkspaceMode('review', { persist: true, silent: true }); startQcGate('showcase'); });
  $('btnExpBigRecord')?.addEventListener('click', () => { applyWorkspaceMode('inspect', { persist: true, silent: true }); startShowcase({ mode: 'stack' }); });
  $('btnExpBigOpenDir')?.addEventListener('click', () => $('btnTopOpenOutputs')?.click());
  $('btnExpBackCanvas')?.addEventListener('click', () => applyWorkspaceMode('retouch', { persist: true }));

  // 验收终审行动条直连
  $('btnRevQcGate')?.addEventListener('click', () => startQcGate('showcase'));
  $('btnRevAutoScan')?.addEventListener('click', () => $('btnQcAutoScan')?.click());
  $('btnRevSideCmp')?.addEventListener('click', () => $('btnSideCompare')?.click());
  $('btnRevBgFlash')?.addEventListener('click', () => {
    const cycle = ['black', 'white', 'green', 'checker', 'onion'];
    const idx = cycle.indexOf(store.viewMode);
    setViewMode(cycle[(idx + 1) % cycle.length]);
  });
  $('btnRevAnnotate')?.addEventListener('click', () => setTool(store.tool === 'annotate' ? 'hand' : 'annotate'));

  // 逐层巡检台大卡片控制台直连（并排原画与卷帘自动互斥，避免同时亮绿！）
  // AI 拆层工作区专属左侧大卡片控制台直连
  $('scBtnAiPlan')?.addEventListener('click', () => {
    const emptyGuideBtn = $('btnGuideAiPlan');
    if (emptyGuideBtn && $('emptyProjectGuide') && !$('emptyProjectGuide').hidden) {
      emptyGuideBtn.click();
    } else {
      $('btnOpenPlanner')?.click();
    }
  });
  $('scBtnTemplate')?.addEventListener('click', () => $('btnOpenPlanner')?.click());
  $('scBtnNewLayer')?.addEventListener('click', () => $('btnNewLayer')?.click());
  $('scBtnNewFolder')?.addEventListener('click', () => $('btnNewFolder')?.click());
  $('scBtnRunAll')?.addEventListener('click', () => $('btnStartSplit')?.click());
  $('scBtnRunSingle')?.addEventListener('click', () => {
    if ($('btnTodoAiSingle') && $('todoLayerQuickPanel') && !$('todoLayerQuickPanel').hidden) {
      $('btnTodoAiSingle').click();
    } else {
      $('btnStartSplit')?.click();
    }
  });
  $('scBtnAutoSort')?.addEventListener('click', () => $('btnAutoSort')?.click());
  $('scBtnUploadPng')?.addEventListener('click', () => $('btnUploadLayerPng')?.click());
  $('scBtnAiChat')?.addEventListener('click', () => $('btnDockAiChat')?.click());
  $('scBtnGoRetouchPen')?.addEventListener('click', () => {
    applyWorkspaceMode('retouch', { persist: true });
    setTool('pen');
  });

  document.querySelectorAll('[data-ic-vm]').forEach((b) => {
    b.onclick = () => {
      const vm = b.dataset.icVm;
      if (vm === 'wipe') {
        if (store.sideCompare) store.sideCompare = false;
        setViewMode(store.viewMode === 'wipe' ? 'onion' : 'wipe');
        return;
      }
      setViewMode(vm);
    };
  });
  $('icSideCompare')?.addEventListener('click', () => {
    if (!store.sideCompare && store.viewMode === 'wipe') store.viewMode = 'onion';
    $('btnSideCompare')?.click();
  });

  // 底栏「跨工作区全局画布快捷条」直连（在 拆层 / 精修 / 巡检 / 验收 / 特效 任意区均可一键开关！）
  $('btnBottomSideCompare')?.addEventListener('click', () => {
    if (!store.sideCompare && store.viewMode === 'wipe') store.viewMode = 'onion';
    $('btnSideCompare')?.click();
  });
  $('btnBottomWipe')?.addEventListener('click', () => {
    if (store.sideCompare) store.sideCompare = false;
    setViewMode(store.viewMode === 'wipe' ? 'onion' : 'wipe');
  });
  $('btnBottomBgCycle')?.addEventListener('click', () => {
    const cycle = ['onion', 'black', 'white', 'green', 'checker'];
    const idx = cycle.indexOf(store.viewMode);
    setViewMode(cycle[(idx + 1) % cycle.length]);
  });
  $('btnBottomFlipX')?.addEventListener('click', () => $('btnFlipX')?.click());

  // 画布右上角「全局特殊模式醒目退出浮标」渲染器
  window.__lcSyncActiveModeExitBar = () => {
    const bar = $('activeModeExitBar');
    if (!bar) return;
    const chips = [];
    if (store.view3d) chips.push({ label: '🧊 3D 景深展开中', onExit: () => toggleView3d(false) });
    if (store.sideCompare) chips.push({ label: '🌗 并排原画比对中', onExit: () => $('btnSideCompare')?.click() });
    if (!store.sideCompare && store.viewMode === 'wipe') chips.push({ label: '↔ 卷帘对比中', onExit: () => setViewMode('onion') });
    if (['black', 'white', 'green'].includes(store.viewMode)) {
      const nm = store.viewMode === 'black' ? '纯黑盲审底' : (store.viewMode === 'white' ? '纯白盲审底' : '亮绿盲审底');
      chips.push({ label: `🎨 ${nm}`, onExit: () => setViewMode('onion') });
    }
    if (store.liveShake) chips.push({ label: '🌊 微动穿帮巡检中', onExit: () => stopLiveShake() });
    if (store.overlapHeatmap) chips.push({ label: '🔥 重复纹理透视镜', onExit: () => toggleOverlapHeatmap(false) });
    if (store.soloId) chips.push({ label: `👁 独显 ${store.soloId}`, onExit: () => $('btnExitSolo')?.click() });
    bar.hidden = chips.length === 0;
    bar.innerHTML = '';
    for (const c of chips) {
      const el = document.createElement('div');
      el.className = 'ame-chip';
      el.innerHTML = `<span>${c.label}</span><button type="button" class="ame-chip-close">退出 ✕</button>`;
      el.querySelector('button').onclick = c.onExit;
      bar.appendChild(el);
    }
  };
  $('icOrigOpSlider')?.addEventListener('input', (e) => {
    const pct = Math.max(0, Math.min(100, Number(e.target.value) || 0));
    store.origOpacity = pct / 100;
    if ($('origOpacitySlider')) $('origOpacitySlider').value = String(pct);
    if ($('origOpacityVal')) $('origOpacityVal').textContent = `${pct}%`;
    if ($('icOrigOpVal')) $('icOrigOpVal').textContent = `${pct}%`;
    engine?.requestRender();
  });
  $('icFlipX')?.addEventListener('click', () => $('btnFlipX')?.click());
  $('icRotLeft')?.addEventListener('click', () => $('btnRotLeft')?.click());
  $('icRotReset')?.addEventListener('click', () => $('rotReadout')?.click());
  $('icRotRight')?.addEventListener('click', () => $('btnRotRight')?.click());
  $('icPixelated')?.addEventListener('click', () => $('btnPixelated')?.click());
  $('icBtn3d')?.addEventListener('click', () => { toggleView3d(); syncToolbarStates(); });
  $('icBtnShake')?.addEventListener('click', () => { toggleLiveShake(); syncToolbarStates(); });
  $('icBtnOverlap')?.addEventListener('click', () => { toggleOverlapHeatmap(); syncToolbarStates(); });
  $('icBtnShowStack')?.addEventListener('click', () => startShowcase({ mode: 'stack' }));
  $('icBtnShowPeel')?.addEventListener('click', () => startShowcase({ mode: 'peel' }));
  $('icBtnShowPatrol')?.addEventListener('click', () => startShowcase({ mode: 'patrol' }));

  // 2. SAI2 风格实时导航器小窗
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

  // 3. SAI2 手抖修正 + 快捷笔刷尺寸矩阵 + 光标旁迷你笔刷浮窗
  store.brushStabilizer = Math.max(0, Math.min(7, Number(settings.data.brushStabilizer) || 0));
  const setBrushStabilizer = (val) => {
    const v = Math.max(0, Math.min(7, Number(val) || 0));
    store.brushStabilizer = v;
    settings.update({ brushStabilizer: v });
    syncBrushHud();
  };
  $('brushStabSel')?.addEventListener('change', (e) => {
    setBrushStabilizer(e.target.value);
    showToast(store.brushStabilizer > 0 ? `已开启 SAI 手抖修正 S-${store.brushStabilizer}` : '已关闭手抖修正');
  });
  document.querySelectorAll('#brushQuickSizes .sz-pill, #cbpSizeGrid button').forEach((btn) => {
    btn.onclick = () => {
      const sz = Math.max(2, Math.min(360, Number(btn.dataset.bsz) || 24));
      store.brushSize = sz;
      syncBrushHud();
      engine?.requestRender();
    };
  });

  const cbp = $('canvasBrushPop');
  $('cbpSizeSlider')?.addEventListener('input', (e) => {
    store.brushSize = Math.max(4, Math.min(360, Number(e.target.value) || 42));
    syncBrushHud();
    engine?.requestRender();
  });
  $('cbpStrSlider')?.addEventListener('input', (e) => {
    store.brushStrength = Math.max(0.1, Math.min(1, (Number(e.target.value) || 100) / 100));
    syncBrushHud();
  });
  $('cbpHardSlider')?.addEventListener('input', (e) => {
    store.brushHardness = Math.max(0, Math.min(1, (Number(e.target.value) || 72) / 100));
    syncBrushHud();
  });
  $('cbpStabSlider')?.addEventListener('input', (e) => setBrushStabilizer(e.target.value));

  const openCanvasBrushPopAt = (clientX, clientY) => {
    const vp = $('canvasViewport');
    if (!cbp || !vp) return;
    if (!['paint', 'clone', 'eraser', 'restore', 'blur'].includes(store.tool)) {
      setTool('eraser');
    }
    syncBrushHud();
    const rect = vp.getBoundingClientRect();
    const popW = 228;
    const popH = 196;
    let left = (clientX - rect.left) + 14;
    let top = (clientY - rect.top) - 24;
    if (left + popW > rect.width - 8) left = Math.max(8, (clientX - rect.left) - popW - 14);
    if (top + popH > rect.height - 8) top = Math.max(8, rect.height - popH - 8);
    if (top < 8) top = 8;
    cbp.style.left = `${Math.round(left)}px`;
    cbp.style.top = `${Math.round(top)}px`;
    cbp.hidden = false;
  };
  window.__lcToggleCanvasBrushPop = () => {
    if (!cbp) return;
    if (!cbp.hidden) {
      cbp.hidden = true;
      return;
    }
    const vp = $('canvasViewport');
    const rect = vp?.getBoundingClientRect();
    const cx = engine?.lastCursorScreen && rect ? rect.left + engine.lastCursorScreen.x : (rect ? rect.left + rect.width * 0.5 : 320);
    const cy = engine?.lastCursorScreen && rect ? rect.top + engine.lastCursorScreen.y : (rect ? rect.top + rect.height * 0.45 : 240);
    openCanvasBrushPopAt(cx, cy);
  };
  $('studioCanvas')?.addEventListener('contextmenu', (ev) => {
    if (['paint', 'clone', 'eraser', 'restore', 'blur'].includes(store.tool)) {
      ev.preventDefault();
      openCanvasBrushPopAt(ev.clientX, ev.clientY);
    }
  });
  window.addEventListener('pointerdown', (ev) => {
    if (cbp && !cbp.hidden && !ev.target.closest('#canvasBrushPop')) {
      cbp.hidden = true;
    }
  });

  // 4. SAI2 底栏实时内存 + 暂存盘占用监控条（每 6 秒轻量轮询）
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
  $('sysMetricsPill')?.addEventListener('click', () => {
    openSettingsModal('storage');
  });
  pollSystemMetrics();
  setInterval(pollSystemMetrics, 6000);

  // 初始化恢复上次工作区模式（静默不弹 toast）
  const initDockableConsolePane = (paneId, bodyFloatCls, lsKey) => {
    const pane = $(paneId);
    if (!pane) return;
    const state = { width: 282, floating: false, x: 24, y: 68, collapsed: false };
    try {
      const raw = JSON.parse(localStorage.getItem(lsKey) || '{}');
      if (raw.width >= 210 && raw.width <= 480) state.width = raw.width;
      if (typeof raw.floating === 'boolean') state.floating = raw.floating;
      if (typeof raw.x === 'number') state.x = raw.x;
      if (typeof raw.y === 'number') state.y = raw.y;
      if (typeof raw.collapsed === 'boolean') state.collapsed = raw.collapsed;
    } catch (e) {}

    const saveState = () => {
      try { localStorage.setItem(lsKey, JSON.stringify(state)); } catch (e) {}
    };
    const clampPos = () => {
      const maxX = Math.max(12, window.innerWidth - state.width - 12);
      const maxY = Math.max(54, window.innerHeight - 140);
      state.x = Math.max(8, Math.min(maxX, state.x));
      state.y = Math.max(52, Math.min(maxY, state.y));
    };
    const apply = () => {
      pane.style.setProperty('--console-w', `${state.width}px`);
      pane.classList.toggle('collapsed', !!state.collapsed && !state.floating);
      pane.classList.toggle('is-floating', !!state.floating);
      document.body.classList.toggle(bodyFloatCls, !!state.floating);
      if (state.floating) {
        clampPos();
        pane.style.left = `${Math.round(state.x)}px`;
        pane.style.top = `${Math.round(state.y)}px`;
      } else {
        pane.style.left = '';
        pane.style.top = '';
      }
      const floatBtn = pane.querySelector('[data-console-float]');
      if (floatBtn) {
        floatBtn.textContent = state.floating ? '📌' : '❐';
        floatBtn.title = state.floating ? '停靠回左侧边栏' : '弹出为可自由拖拽的悬浮小窗';
      }
      requestAnimationFrame(() => {
        engine?.resize?.();
        engine?.requestRender?.();
      });
    };
    apply();

    // 右边缘拖拽调整宽度（停靠与悬浮态均支持，双击恢复默认 282px）
    const resizer = pane.querySelector('[data-console-resize]');
    if (resizer) {
      resizer.addEventListener('dblclick', () => {
        state.width = 282;
        saveState();
        apply();
        showToast('已恢复默认控制台宽度');
      });
      resizer.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || state.collapsed) return;
        ev.preventDefault();
        const startX = ev.clientX;
        const startW = state.width;
        resizer.classList.add('dragging');
        resizer.setPointerCapture?.(ev.pointerId);
        const onMove = (mev) => {
          state.width = Math.max(210, Math.min(480, Math.round(startW + (mev.clientX - startX))));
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

    // 标题栏拖拽移动位置（从停靠态往右拖出即自动变悬浮小窗；拖回最左侧自动吸附停靠！）
    const dragHead = pane.querySelector('[data-console-drag]');
    if (dragHead) {
      dragHead.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || ev.target.closest('button')) return;
        ev.preventDefault();
        const rect = pane.getBoundingClientRect();
        const startClientX = ev.clientX;
        const startClientY = ev.clientY;
        const offX = ev.clientX - rect.left;
        const offY = ev.clientY - rect.top;
        let detached = state.floating;
        dragHead.setPointerCapture?.(ev.pointerId);

        const onMove = (mev) => {
          const dist = Math.hypot(mev.clientX - startClientX, mev.clientY - startClientY);
          if (!detached && dist > 14) {
            detached = true;
            state.floating = true;
            state.collapsed = false;
            state.x = mev.clientX - offX;
            state.y = mev.clientY - offY;
            apply();
          }
          if (detached) {
            state.x = mev.clientX - offX;
            state.y = mev.clientY - offY;
            clampPos();
            pane.style.left = `${Math.round(state.x)}px`;
            pane.style.top = `${Math.round(state.y)}px`;
          }
        };
        const onUp = (uev) => {
          dragHead.removeEventListener('pointermove', onMove);
          dragHead.removeEventListener('pointerup', onUp);
          dragHead.removeEventListener('pointercancel', onUp);
          if (detached && uev.clientX - offX <= 22) {
            state.floating = false;
            apply();
            showToast('已自动吸附停靠回左侧边栏');
          }
          saveState();
        };
        dragHead.addEventListener('pointermove', onMove);
        dragHead.addEventListener('pointerup', onUp);
        dragHead.addEventListener('pointercancel', onUp);
      });
    }

    // 一键悬浮/停靠 & 一键收缩/展开
    pane.querySelector('[data-console-float]')?.addEventListener('click', () => {
      state.floating = !state.floating;
      if (state.floating) {
        state.collapsed = false;
        if (state.x < 24) state.x = 28;
        if (state.y < 60) state.y = 66;
      }
      saveState();
      apply();
    });
    pane.querySelector('[data-console-collapse]')?.addEventListener('click', () => {
      state.floating = false;
      state.collapsed = true;
      saveState();
      apply();
    });
    pane.querySelector('[data-console-expand]')?.addEventListener('click', () => {
      state.collapsed = false;
      saveState();
      apply();
    });
  };
  initDockableConsolePane('splitConsolePane', 'split-is-floating', 'lc_split_console_v1');
  initDockableConsolePane('inspectConsolePane', 'inspect-is-floating', 'lc_inspect_console_v1');
  initDockableConsolePane('reviewConsolePane', 'review-is-floating', 'lc_review_console_v1');
  initDockableConsolePane('fxConsolePane', 'fx-is-floating', 'lc_fx_console_v1');

  // 验收终审台大卡片按钮直连
  document.querySelectorAll('[data-rc-filter]').forEach((b) => {
    b.onclick = () => {
      const f = b.dataset.rcFilter;
      document.querySelector(`.filter-chips .chip[data-filter="${f}"]`)?.click();
      showToast(`已筛选「${b.querySelector('span')?.textContent || f}」图层`);
    };
  });
  $('rcBtnQcGate')?.addEventListener('click', () => startQcGate('showcase'));
  $('rcBtnAutoScan')?.addEventListener('click', () => $('btnQcAutoScan')?.click());
  $('rcBtnSideCmp')?.addEventListener('click', () => $('btnBottomSideCompare')?.click());
  $('rcBtnBgFlash')?.addEventListener('click', () => $('btnBottomBgCycle')?.click());
  $('rcBtnAnnotate')?.addEventListener('click', () => setTool(store.tool === 'annotate' ? 'hand' : 'annotate'));
  $('rcBtnApprove')?.addEventListener('click', () => $('btnApprove')?.click());
  $('rcBtnRework')?.addEventListener('click', () => $('btnRework')?.click());

  // 特效动效工坊大卡片控制台直连（与原 fxAnimHud 控件双向实时同步）
  const syncFxConsoleFromHud = () => {
    if ($('fcPlayLabel')) $('fcPlayLabel').textContent = store.fxAnim?.playing ? '⏸ 暂停 60fps 特效预览' : '▶ 播放 60fps 特效预览';
    if ($('fcEnableChk') && $('fxLayerEnableChk')) $('fcEnableChk').checked = $('fxLayerEnableChk').checked;
    if ($('fcPresetSel') && $('fxPresetSel')) $('fcPresetSel').value = $('fxPresetSel').value;
    if ($('fcDurSlider') && $('fxDurSlider')) { $('fcDurSlider').value = $('fxDurSlider').value; if ($('fcDurVal')) $('fcDurVal').textContent = $('fxDurVal')?.textContent || '3.5s'; }
    if ($('fcAmpSlider') && $('fxAmpSlider')) { $('fcAmpSlider').value = $('fxAmpSlider').value; if ($('fcAmpVal')) $('fcAmpVal').textContent = $('fxAmpVal')?.textContent || '1.0×'; }
    if ($('fcPulseSlider') && $('fxPulseSlider')) { $('fcPulseSlider').value = $('fxPulseSlider').value; if ($('fcPulseVal')) $('fcPulseVal').textContent = $('fxPulseVal')?.textContent || '60%'; }
  };
  $('fcBtnPlayToggle')?.addEventListener('click', () => { $('btnFxPlayToggle')?.click(); setTimeout(syncFxConsoleFromHud, 40); });
  $('fcBtnAutoAll')?.addEventListener('click', () => { $('btnFxAutoPresetAll')?.click(); setTimeout(syncFxConsoleFromHud, 60); });
  $('fcEnableChk')?.addEventListener('change', (e) => {
    if ($('fxLayerEnableChk')) { $('fxLayerEnableChk').checked = e.target.checked; $('fxLayerEnableChk').dispatchEvent(new Event('change')); }
  });
  $('fcPresetSel')?.addEventListener('change', (e) => {
    if ($('fxPresetSel')) { $('fxPresetSel').value = e.target.value; $('fxPresetSel').dispatchEvent(new Event('change')); }
  });
  $('fcDurSlider')?.addEventListener('input', (e) => {
    if ($('fxDurSlider')) { $('fxDurSlider').value = e.target.value; $('fxDurSlider').dispatchEvent(new Event('input')); }
    if ($('fcDurVal')) $('fcDurVal').textContent = `${Number(e.target.value).toFixed(1)}s`;
  });
  $('fcAmpSlider')?.addEventListener('input', (e) => {
    if ($('fxAmpSlider')) { $('fxAmpSlider').value = e.target.value; $('fxAmpSlider').dispatchEvent(new Event('input')); }
    if ($('fcAmpVal')) $('fcAmpVal').textContent = `${Number(e.target.value).toFixed(1)}×`;
  });
  $('fcPulseSlider')?.addEventListener('input', (e) => {
    if ($('fxPulseSlider')) { $('fxPulseSlider').value = e.target.value; $('fxPulseSlider').dispatchEvent(new Event('input')); }
    if ($('fcPulseVal')) $('fcPulseVal').textContent = `${e.target.value}%`;
  });
  $('fcResSel')?.addEventListener('change', (e) => { if ($('fxExportResSel')) $('fxExportResSel').value = e.target.value; });
  $('fcFpsSel')?.addEventListener('change', (e) => { if ($('fxExportFpsSel')) $('fxExportFpsSel').value = e.target.value; });
  $('fcBtnExportZip')?.addEventListener('click', () => $('btnFxExportZip')?.click());
  $('fcBtnExportWebm')?.addEventListener('click', () => $('btnFxExportWebm')?.click());
  window.__lcSyncFxConsole = syncFxConsoleFromHud;

  const savedWs = settings.data.workspaceMode || 'retouch';
  applyWorkspaceMode(savedWs, { persist: false, silent: true });
}

init();
