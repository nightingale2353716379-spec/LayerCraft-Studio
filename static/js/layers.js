/**
 * LayerCraft Studio · 嵌套文件夹图层树（支持拖拽调序、Alt+眼睛独显、组显隐/不透明度、搜索筛选、双击重命名）
 */
import { API } from './api.js';
import {
  findAncestors,
  findNode,
  flattenTree,
  getDescendantLayerIds,
  saveProjectMemory,
  store,
} from './state.js?v=9.11';

const SVG_EYE_ON = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
const SVG_EYE_OFF = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`;
const SVG_FOLDER = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
const SVG_CHEVRON = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
const SVG_UP = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>`;
const SVG_DOWN = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;

const STATUS_LABEL = {
  approved: { text: '通过', cls: 'st-approved' },
  pending_review: { text: '待审', cls: 'st-pending' },
  rework: { text: '返工', cls: 'st-rework' },
  todo: { text: '待拆', cls: 'st-todo' },
};

const BLEND_LABEL = {
  normal: '正常',
  screen: '滤色',
  lighter: '发光',
  multiply: '正片叠底',
  overlay: '覆盖',
};

let dragSourceId = null;
let lastMetaClick = { id: null, ts: 0 };
// Photoshop / SAI2 经典「按住眼睛垂直拖刷连开关」状态
const eyeSwipe = {
  active: false,
  targetHide: false,
  beforeHidden: null,
  touched: new Set(),
  callbacks: null,
};
window.addEventListener('pointerup', () => {
  if (!eyeSwipe.active) return;
  eyeSwipe.active = false;
  const before = eyeSwipe.beforeHidden;
  const after = new Set(store.hiddenNodes);
  const cbs = eyeSwipe.callbacks;
  const count = eyeSwipe.touched.size;
  eyeSwipe.touched.clear();
  eyeSwipe.beforeHidden = null;
  eyeSwipe.callbacks = null;
  if (count > 0 && before) {
    saveProjectMemory();
    cbs?.onTreeVisualChange?.();
    if (count > 1) {
      store.undoStack.push({
        label: `批量${eyeSwipe.targetHide ? '隐藏' : '显示'} ${count} 个图层`,
        undo: () => { store.hiddenNodes = new Set(before); saveProjectMemory(); cbs?.onTreeVisualChange?.(); },
        redo: () => { store.hiddenNodes = new Set(after); saveProjectMemory(); cbs?.onTreeVisualChange?.(); },
      });
      cbs?.syncUndoButtons?.();
    }
  }
});

function openInlineRenameOnRow(containerEl, row, node, commitTreeMutation, callbacks) {
  if (!row || !node) return;
  const titleEl = row.querySelector('.layer-title');
  if (!titleEl || row.querySelector('input.inline-rename')) return;

  row.draggable = false;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-rename';
  input.value = node.name || '';
  input.setAttribute('aria-label', '重命名图层或文件夹');
  titleEl.replaceWith(input);

  // 防止点击输入框内移动光标或双击选词冒泡触发 row.onclick 导致整棵树重绘丢失焦点！
  input.onclick = (e) => e.stopPropagation();
  input.onmousedown = (e) => e.stopPropagation();
  input.ondblclick = (e) => e.stopPropagation();

  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });

  let finished = false;
  const finish = async (save) => {
    if (finished) return;
    finished = true;
    row.draggable = true;
    input.classList.remove('inline-rename');
    const nextName = input.value.trim();
    if (save && nextName && nextName !== node.name) {
      const before = structuredClone(store.project.tree);
      node.name = nextName;
      await commitTreeMutation(`重命名 ${nextName}`, before, structuredClone(store.project.tree));
      callbacks.showToast?.(`已重命名：${nextName}`);
    } else {
      renderLayerTree(containerEl, callbacks);
    }
  };
  input.onblur = () => finish(true);
  input.onkeydown = (ke) => {
    ke.stopPropagation();
    if (ke.key === 'Enter') {
      ke.preventDefault();
      finish(true);
    } else if (ke.key === 'Escape') {
      ke.preventDefault();
      finish(false);
    }
  };
}

export function startInlineRename(containerEl, nodeId, callbacks) {
  if (!containerEl || !nodeId || !store.project) return false;
  const node = findNode(store.project.tree || [], nodeId);
  const row = containerEl.querySelector(`.layer-row[data-node-id="${CSS.escape(nodeId)}"]`);
  if (!node || !row) return false;
  const commitTreeMutation = async (label, beforeTree, afterTree) => {
    store.project.tree = afterTree;
    callbacks.onTreeVisualChange?.();
    await API.saveTree(store.projectId, afterTree);
    store.undoStack.push({
      label,
      undo: async () => {
        store.project.tree = structuredClone(beforeTree);
        callbacks.onTreeVisualChange?.();
        await API.saveTree(store.projectId, store.project.tree);
      },
      redo: async () => {
        store.project.tree = structuredClone(afterTree);
        callbacks.onTreeVisualChange?.();
        await API.saveTree(store.projectId, store.project.tree);
      },
    });
    callbacks.syncUndoButtons?.();
  };
  openInlineRenameOnRow(containerEl, row, node, commitTreeMutation, callbacks);
  return true;
}

function removeNodeFromTree(nodes, id) {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) {
      return nodes.splice(i, 1)[0];
    }
    if (nodes[i].kind === 'folder') {
      const hit = removeNodeFromTree(nodes[i].children || [], id);
      if (hit) return hit;
    }
  }
  return null;
}

function insertNodeRelative(nodes, targetId, nodeToInsert, pos) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.id === targetId) {
      if (pos === 'into' && n.kind === 'folder') {
        n.children = n.children || [];
        n.children.unshift(nodeToInsert);
        n.collapsed = false;
      } else if (pos === 'before') {
        nodes.splice(i, 0, nodeToInsert);
      } else {
        nodes.splice(i + 1, 0, nodeToInsert);
      }
      return true;
    }
    if (n.kind === 'folder' && insertNodeRelative(n.children || [], targetId, nodeToInsert, pos)) {
      return true;
    }
  }
  return false;
}

function moveSibling(nodes, id, delta) {
  const idx = nodes.findIndex((n) => n.id === id);
  if (idx !== -1) {
    const target = idx + delta;
    if (target < 0 || target >= nodes.length) return false;
    const [item] = nodes.splice(idx, 1);
    nodes.splice(target, 0, item);
    return true;
  }
  for (const n of nodes) {
    if (n.kind === 'folder' && moveSibling(n.children || [], id, delta)) return true;
  }
  return false;
}

function isDescendant(rootNode, targetId) {
  if (!rootNode || rootNode.kind !== 'folder') return false;
  for (const ch of rootNode.children || []) {
    if (ch.id === targetId || isDescendant(ch, targetId)) return true;
  }
  return false;
}

function matchesFilter(node) {
  const q = (store.searchQuery || '').trim().toLowerCase();
  const fs = store.filterStatus || 'all';

  if (node.kind === 'folder') {
    if (!q && fs === 'all') return true;
    return (node.children || []).some(matchesFilter);
  }
  if (q) {
    const hay = `${node.id} ${node.name || ''} ${node.motion || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (fs === 'all') return true;
  if (fs === 'exists') return !!node.exists;
  return node.status === fs;
}

export function showAllLayers(callbacks, { includeReference = false } = {}) {
  const tree = store.project?.tree || [];
  const beforeHidden = new Set(store.hiddenNodes);
  const beforeSoloId = store.soloTargetId;
  const beforeSoloBackup = store.soloBackup ? new Set(store.soloBackup) : null;

  const nextHidden = new Set();
  const orig = flattenTree(tree).find((l) => l.is_original);
  // 保持 L00 原画原本的显隐状态，不因「显示所有拆分图层」突然盖住画面
  if (orig && beforeHidden.has(orig.id)) {
    nextHidden.add(orig.id);
  }
  if (!includeReference) {
    for (const l of flattenTree(tree)) {
      if (!l.is_original && l.default_hidden) {
        nextHidden.add(l.id);
      }
    }
  }

  const apply = (hiddenSet, soloId, soloBk) => {
    store.hiddenNodes = new Set(hiddenSet);
    store.soloTargetId = soloId;
    store.soloBackup = soloBk ? new Set(soloBk) : null;
    saveProjectMemory();
    callbacks.onTreeVisualChange?.();
  };

  apply(nextHidden, null, null);
  const visibleCount = flattenTree(tree).filter((l) => !l.is_original && !nextHidden.has(l.id)).length;
  callbacks.showToast?.(`已显示所有图层（共 ${visibleCount} 层）`);

  store.undoStack.push({
    label: '显示所有图层',
    undo: () => apply(beforeHidden, beforeSoloId, beforeSoloBackup),
    redo: () => apply(nextHidden, null, null),
  });
  callbacks.syncUndoButtons?.();
}

export function hideAllLayers(callbacks) {
  const tree = store.project?.tree || [];
  const beforeHidden = new Set(store.hiddenNodes);
  const beforeSoloId = store.soloTargetId;
  const beforeSoloBackup = store.soloBackup ? new Set(store.soloBackup) : null;

  const nextHidden = new Set();
  for (const l of flattenTree(tree)) {
    nextHidden.add(l.id);
  }

  const apply = (hiddenSet, soloId, soloBk) => {
    store.hiddenNodes = new Set(hiddenSet);
    store.soloTargetId = soloId;
    store.soloBackup = soloBk ? new Set(soloBk) : null;
    saveProjectMemory();
    callbacks.onTreeVisualChange?.();
  };

  apply(nextHidden, null, null);
  callbacks.showToast?.('已隐藏所有图层（可逐层点亮或播放分层展示）');

  store.undoStack.push({
    label: '隐藏所有图层',
    undo: () => apply(beforeHidden, beforeSoloId, beforeSoloBackup),
    redo: () => apply(nextHidden, null, null),
  });
  callbacks.syncUndoButtons?.();
}

export function setBranchVisibility(folderNode, visible, callbacks) {
  if (!folderNode) return;
  const beforeHidden = new Set(store.hiddenNodes);
  const nextHidden = new Set(store.hiddenNodes);

  const walk = (n) => {
    if (visible) {
      if (n.kind === 'folder' || !n.default_hidden) nextHidden.delete(n.id);
    } else {
      nextHidden.add(n.id);
    }
    if (n.kind === 'folder') {
      for (const ch of n.children || []) walk(ch);
    }
  };
  walk(folderNode);

  if (visible) {
    for (const anc of findAncestors(store.project?.tree || [], folderNode.id) || []) {
      nextHidden.delete(anc.id);
    }
  }

  const apply = (setObj) => {
    store.hiddenNodes = new Set(setObj);
    store.soloTargetId = null;
    store.soloBackup = null;
    saveProjectMemory();
    callbacks.onTreeVisualChange?.();
  };
  apply(nextHidden);
  callbacks.showToast?.(`${visible ? '已显示' : '已隐藏'}「${folderNode.name}」组内图层`);
  store.undoStack.push({
    label: `${visible ? '显示' : '隐藏'}组 ${folderNode.name}`,
    undo: () => apply(beforeHidden),
    redo: () => apply(nextHidden),
  });
  callbacks.syncUndoButtons?.();
}

export function toggleSoloNode(nodeId, callbacks) {
  const tree = store.project?.tree || [];
  const target = findNode(tree, nodeId);
  if (!target) return;

  if (store.soloTargetId === nodeId && store.soloBackup) {
    store.hiddenNodes = new Set(store.soloBackup);
    store.soloBackup = null;
    store.soloTargetId = null;
    callbacks.showToast?.('已退出独显，恢复原图层显隐');
  } else {
    if (!store.soloBackup) store.soloBackup = new Set(store.hiddenNodes);
    const keepVisible = new Set([nodeId, ...getDescendantLayerIds(target)]);
    for (const anc of findAncestors(tree, nodeId) || []) keepVisible.add(anc.id);

    const nextHidden = new Set();
    const walk = (nodes) => {
      for (const n of nodes) {
        if (n.kind === 'folder') {
          if (!keepVisible.has(n.id)) nextHidden.add(n.id);
          walk(n.children || []);
        } else {
          if (!keepVisible.has(n.id)) nextHidden.add(n.id);
        }
      }
    };
    walk(tree);
    store.hiddenNodes = nextHidden;
    store.soloTargetId = nodeId;
    callbacks.showToast?.(`已独显：${target.name}（再次 Alt+点击眼睛恢复）`);
  }
  saveProjectMemory();
  callbacks.onTreeVisualChange?.();
}

export function patchLayerTreeStates(containerEl) {
  // 高性能原位增量刷新（0 次 DOM 重建、0 次 <img> 重解码，<0.8ms！彻底消除 50+ 层剥洋葱/切眼睛闪白卡顿）
  if (!containerEl || !store.project) return false;
  if (containerEl.contains(document.activeElement) && document.activeElement?.classList?.contains('inline-rename')) {
    return true;
  }
  const tree = store.project.tree || [];
  const rows = containerEl.querySelectorAll(':scope > .layer-row');
  if (!rows.length) return false;

  // 统计当前过滤条件下应显示的节点 ID 顺序，若结构有增删则交回全量 renderLayerTree
  const expectedIds = [];
  const walk = (nodes) => {
    for (const n of nodes) {
      if (!matchesFilter(n)) continue;
      expectedIds.push(n.id);
      if (n.kind === 'folder' && !n.collapsed && Array.isArray(n.children)) {
        walk(n.children);
      }
    }
  };
  walk(tree);
  if (expectedIds.length !== rows.length) return false;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].dataset.nodeId !== expectedIds[i]) return false;
  }

  // 独显横幅同步
  const soloBar = document.getElementById('soloBanner');
  if (soloBar) {
    if (store.soloTargetId) {
      const sn = findNode(tree, store.soloTargetId);
      soloBar.hidden = false;
      const snEl = soloBar.querySelector('#soloName');
      if (snEl) snEl.textContent = sn?.name || store.soloTargetId;
    } else {
      soloBar.hidden = true;
    }
  }

  const activeHidden = store.showcaseHiddenNodes || store.hiddenNodes;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const nid = row.dataset.nodeId;
    const isSelected = store.selectedId === nid;
    const isMultiSel = !isSelected && !!store.selectedIds?.has(nid);
    const isHidden = activeHidden.has(nid);
    const isSolo = store.soloTargetId === nid;
    const isShowcaseCur = store.showcaseCurrentId === nid;

    row.classList.toggle('selected', isSelected);
    row.classList.toggle('multi-selected', isMultiSel);
    row.classList.toggle('is-hidden', isHidden);
    row.classList.toggle('is-solo', isSolo);
    row.classList.toggle('is-showcase-current', isShowcaseCur);

    const eyeBtn = row.querySelector(':scope > .icon-eye');
    if (eyeBtn) {
      const wasOff = eyeBtn.classList.contains('off');
      if (wasOff !== isHidden) {
        eyeBtn.classList.toggle('off', isHidden);
        eyeBtn.classList.toggle('on', !isHidden);
        eyeBtn.innerHTML = isHidden ? SVG_EYE_OFF : SVG_EYE_ON;
      }
    }
  }
  return true;
}

export function renderLayerTree(containerEl, callbacks) {
  if (!containerEl || !store.project) return;
  // 若用户正在原地双击改名输入框中打字，绝不因后台轮询/SSE 重建 DOM 打断输入！
  if (containerEl.contains(document.activeElement) && document.activeElement?.classList?.contains('inline-rename')) {
    return;
  }
  const tree = store.project.tree || [];

  // 独显横幅同步
  const soloBar = document.getElementById('soloBanner');
  if (soloBar) {
    if (store.soloTargetId) {
      const sn = findNode(tree, store.soloTargetId);
      soloBar.hidden = false;
      soloBar.querySelector('#soloName').textContent = sn?.name || store.soloTargetId;
    } else {
      soloBar.hidden = true;
    }
  }

  const prevScrollTop = containerEl.scrollTop;
  containerEl.innerHTML = '';

  const commitTreeMutation = async (label, beforeTree, afterTree) => {
    store.project.tree = afterTree;
    callbacks.onTreeVisualChange?.();
    await API.saveTree(store.projectId, afterTree);
    store.undoStack.push({
      label,
      undo: async () => {
        store.project.tree = structuredClone(beforeTree);
        callbacks.onTreeVisualChange?.();
        await API.saveTree(store.projectId, store.project.tree);
      },
      redo: async () => {
        store.project.tree = structuredClone(afterTree);
        callbacks.onTreeVisualChange?.();
        await API.saveTree(store.projectId, store.project.tree);
      },
    });
    callbacks.syncUndoButtons?.();
  };

  const activeHidden = store.showcaseHiddenNodes || store.hiddenNodes;
  const renderNodes = (nodes, depth) => {
    for (const node of nodes) {
      if (!matchesFilter(node)) continue;
      const isFolder = node.kind === 'folder';
      const isSelected = store.selectedId === node.id;
      const isMultiSel = !isSelected && store.selectedIds?.has(node.id);
      const isHidden = activeHidden.has(node.id);
      const isSolo = store.soloTargetId === node.id;
      const isShowcaseCur = store.showcaseCurrentId === node.id;

      const row = document.createElement('div');
      row.className = `layer-row ${isFolder ? 'is-folder' : 'is-layer'} ${isSelected ? 'selected' : ''} ${isMultiSel ? 'multi-selected' : ''} ${isHidden ? 'is-hidden' : ''} ${node.is_original ? 'is-original' : ''} ${isSolo ? 'is-solo' : ''} ${isShowcaseCur ? 'is-showcase-current' : ''}`;
      if (node.color_tag) row.dataset.colorTag = node.color_tag;
      row.style.setProperty('--depth', String(depth));
      row.dataset.nodeId = node.id;
      row.draggable = true;
      row.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (store.selectedId !== node.id) {
          store.selectedId = node.id;
          callbacks.onSelectChange?.();
        }
        callbacks.onEyeContextMenu?.(ev, node);
      };

      // 眼睛按钮（左键显隐 + 按住垂直拖刷连开关 + 右键快捷菜单 + Alt+点击独显）
      const eyeBtn = document.createElement('button');
      eyeBtn.className = `icon-eye ${isHidden ? 'off' : 'on'}`;
      eyeBtn.title = '左键切换显隐 · 按住垂直拖刷连开关 · 右键菜单 · Alt+点击独显';
      eyeBtn.innerHTML = isHidden ? SVG_EYE_OFF : SVG_EYE_ON;
      eyeBtn.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        callbacks.onEyeContextMenu?.(ev, node);
      };
      const applyEyeFast = (targetHide) => {
        if (targetHide) store.hiddenNodes.add(node.id);
        else {
          store.hiddenNodes.delete(node.id);
          if (node.is_original) {
            if (store.viewMode !== 'onion') store.viewMode = 'onion';
            if (store.origOpacity < 0.05) store.origOpacity = 1.0;
          }
        }
        eyeBtn.className = `icon-eye ${targetHide ? 'off' : 'on'}`;
        eyeBtn.innerHTML = targetHide ? SVG_EYE_OFF : SVG_EYE_ON;
        row.classList.toggle('is-hidden', targetHide);
        callbacks.onCanvasOnlyRefresh?.();
      };
      eyeBtn.onpointerdown = (ev) => {
        if (ev.button !== 0 || ev.altKey) return;
        ev.stopPropagation();
        callbacks.onManualEyeAction?.();
        const wasHidden = store.hiddenNodes.has(node.id);
        eyeSwipe.active = true;
        eyeSwipe.targetHide = !wasHidden;
        eyeSwipe.beforeHidden = new Set(store.hiddenNodes);
        eyeSwipe.touched = new Set([node.id]);
        eyeSwipe.callbacks = callbacks;
        applyEyeFast(!wasHidden);
      };
      eyeBtn.onpointerenter = () => {
        if (!eyeSwipe.active || eyeSwipe.touched.has(node.id)) return;
        eyeSwipe.touched.add(node.id);
        applyEyeFast(eyeSwipe.targetHide);
      };
      eyeBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (ev.altKey) {
          callbacks.onManualEyeAction?.();
          toggleSoloNode(node.id, callbacks);
          return;
        }
        // 单击已在 pointerdown 完成即时切换，此处仅补单层 Undo 记录（多行拖刷由 pointerup 统一入栈）
        if (eyeSwipe.touched.size <= 1 && !eyeSwipe.active) {
          const nowHidden = store.hiddenNodes.has(node.id);
          const prevHidden = !nowHidden;
          store.undoStack.push({
            label: `${prevHidden ? '显示' : '隐藏'} ${node.name}`,
            undo: () => {
              if (prevHidden) store.hiddenNodes.add(node.id);
              else store.hiddenNodes.delete(node.id);
              saveProjectMemory();
              callbacks.onTreeVisualChange?.();
            },
            redo: () => {
              if (nowHidden) store.hiddenNodes.add(node.id);
              else store.hiddenNodes.delete(node.id);
              saveProjectMemory();
              callbacks.onTreeVisualChange?.();
            },
          });
          callbacks.syncUndoButtons?.();
        }
      };
      row.appendChild(eyeBtn);

      if (isFolder) {
        const chev = document.createElement('button');
        chev.className = `folder-chev ${node.collapsed ? 'collapsed' : ''}`;
        chev.innerHTML = SVG_CHEVRON;
        chev.onclick = (ev) => {
          ev.stopPropagation();
          node.collapsed = !node.collapsed;
          renderLayerTree(containerEl, callbacks);
          API.saveTree(store.projectId, store.project.tree);
        };
        row.appendChild(chev);

        const fIcon = document.createElement('span');
        fIcon.className = 'folder-ico';
        fIcon.innerHTML = SVG_FOLDER;
        row.appendChild(fIcon);
      } else {
        const thumb = document.createElement('div');
        thumb.className = 'layer-thumb';
        thumb.title = 'Ctrl + 点击缩略图：载入透明选区 · 右键：调整缩略图大小/裁切边界/图层颜色';
        if (node.exists) {
          const img = document.createElement('img');
          img.loading = 'lazy';
          img.decoding = 'async';
          img.alt = node.name;
          const tClip = document.body.dataset.thumbClip || 'layer';
          const tSize = document.body.dataset.thumbSize === 'lg' ? 144 : (tClip === 'layer' ? 128 : 96);
          img.src = API.thumbUrl(store.projectId, node, { clip: tClip, size: tSize });
          thumb.appendChild(img);
        }
        thumb.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (store.selectedId !== node.id) {
            store.selectedId = node.id;
            callbacks.onSelectChange?.();
          }
          callbacks.onEyeContextMenu?.(ev, node, { fromThumb: true });
        };
        thumb.onclick = (ev) => {
          if (ev.ctrlKey || ev.metaKey) {
            ev.preventDefault();
            ev.stopPropagation();
            callbacks.onLoadLayerSelection?.(node, ev);
          }
        };
        row.appendChild(thumb);
      }

      // 名称与副信息（支持双击图层/文件夹名称原地改名，跨重绘防吞双击！）
      const meta = document.createElement('div');
      meta.className = 'layer-meta';
      const titleEl = document.createElement('div');
      titleEl.className = 'layer-title';
      titleEl.textContent = (store.alphaLock?.[node.id] ? '🔒 ' : '') + node.name;
      titleEl.title = `${node.name}（双击改名 · 选中按 F2 改名 · / 锁透明像素）`;
      const triggerRename = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        lastMetaClick = { id: null, ts: 0 };
        openInlineRenameOnRow(containerEl, row, node, commitTreeMutation, callbacks);
      };
      titleEl.ondblclick = triggerRename;
      meta.ondblclick = triggerRename;
      // 关键修复：第 1 次点击未选中行时会触发 renderLayerTree 重建 DOM，导致浏览器原生 dblclick 丢失；
      // 用跨重绘的时间戳检测（420ms 内对同一节点名称区的第 2 次点击）确保任意未选中图层双击都能 100% 弹出改名框！
      meta.onclick = (ev) => {
        if (ev.target?.classList?.contains('inline-rename')) {
          ev.stopPropagation();
          return;
        }
        const now = performance.now();
        if (lastMetaClick.id === node.id && (now - lastMetaClick.ts) < 420) {
          triggerRename(ev);
          return;
        }
        lastMetaClick = { id: node.id, ts: now };
      };
      meta.appendChild(titleEl);

      const sub = document.createElement('div');
      sub.className = 'layer-sub';
      const bmText = BLEND_LABEL[node.blend_mode || 'normal'] || '正常';
      const opVal = node.is_original ? Math.round(store.origOpacity * 100) : (node.opacity ?? 100);
      if (isFolder) {
        const leaves = flattenTree(node.children || []);
        const ready = leaves.filter((x) => x.exists).length;
        sub.textContent = `${bmText} · ${opVal}% · ${ready}/${leaves.length}层`;
      } else {
        const off = store.offsets[node.id];
        const offTxt = off && (off.dx || off.dy) ? ` · 偏移(${off.dx},${off.dy})` : '';
        sub.textContent = `${bmText} · ${opVal}%${node.size_kb ? ` · ${Math.round(node.size_kb)}KB` : ''}${offTxt}`;
      }
      meta.appendChild(sub);

      // 实时进度条（仅当前正在拆的层 / 失败层 / 返工层展开，排队层只用右侧「排队」小标，给图层名留足可读空间！）
      const prog = node.progress;
      const pState = prog?.state || '';
      if (!isFolder && !node.is_original && prog && (pState === 'running' || pState === 'error' || node.status === 'rework')) {
        const bar = document.createElement('div');
        bar.className = `mini-prog ${pState === 'error' ? 'is-error' : ''}`;
        const pct = Math.max(4, Math.min(100, Number(prog.percent || (pState === 'error' ? 100 : 10))));
        const stageTxt = prog.stage || (pState === 'error' ? '拆层失败' : '处理中...');
        bar.innerHTML = `<div class="mini-prog-track"><div class="mini-prog-fill" style="width:${pct}%"></div></div><span></span>`;
        bar.querySelector('span').textContent = pState === 'error' ? stageTxt : `${pct}% · ${stageTxt}`;
        meta.appendChild(bar);
      }
      row.appendChild(meta);

      // 右侧状态徽章（实时优先展示 拆层中 / 排队 / 失败+重试）与微调按钮
      const right = document.createElement('div');
      right.className = 'layer-right';
      if (!isFolder && !node.is_original) {
        const badge = document.createElement('span');
        if (pState === 'running') {
          badge.className = 'status-pill st-running';
          badge.textContent = `${Math.round(Number(prog.percent || 20))}%`;
        } else if (pState === 'queued') {
          badge.className = 'status-pill st-queued';
          badge.textContent = '排队';
        } else if (pState === 'error') {
          badge.className = 'status-pill st-error';
          badge.textContent = '失败';
        } else {
          const st = STATUS_LABEL[node.status] || STATUS_LABEL.todo;
          badge.className = `status-pill ${st.cls}`;
          badge.textContent = st.text;
        }
        right.appendChild(badge);
        if (pState === 'error') {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'mini-retry-btn';
          retryBtn.title = '重试拆这一层';
          retryBtn.textContent = '↻ 重试';
          retryBtn.onclick = (ev) => {
            ev.stopPropagation();
            callbacks.onRetryLayer?.(node);
          };
          right.appendChild(retryBtn);
        }
      }

      const movers = document.createElement('div');
      movers.className = 'row-movers';
      const btnUp = document.createElement('button');
      btnUp.className = 'mini-mv';
      btnUp.title = '上移一层';
      btnUp.innerHTML = SVG_UP;
      btnUp.onclick = async (ev) => {
        ev.stopPropagation();
        const before = structuredClone(store.project.tree);
        const cloned = structuredClone(store.project.tree);
        if (moveSibling(cloned, node.id, -1)) {
          await commitTreeMutation(`上移 ${node.name}`, before, cloned);
        }
      };
      const btnDn = document.createElement('button');
      btnDn.className = 'mini-mv';
      btnDn.title = '下移一层';
      btnDn.innerHTML = SVG_DOWN;
      btnDn.onclick = async (ev) => {
        ev.stopPropagation();
        const before = structuredClone(store.project.tree);
        const cloned = structuredClone(store.project.tree);
        if (moveSibling(cloned, node.id, 1)) {
          await commitTreeMutation(`下移 ${node.name}`, before, cloned);
        }
      };
      movers.append(btnUp, btnDn);
      right.appendChild(movers);
      row.appendChild(right);

      // PS 选中与多选（Ctrl+点击复选 / Shift+点击连选；单击已选行不重建 DOM 保留双击改名手感）
      row.onclick = (ev) => {
        if (ev.target?.classList?.contains('inline-rename')) return;
        if (!store.selectedIds) store.selectedIds = new Set();
        if (ev.ctrlKey || ev.metaKey) {
          if (store.selectedIds.has(node.id) && store.selectedIds.size > 1) {
            store.selectedIds.delete(node.id);
            if (store.selectedId === node.id) store.selectedId = [...store.selectedIds][0] || null;
          } else {
            if (store.selectedId) store.selectedIds.add(store.selectedId);
            store.selectedIds.add(node.id);
            store.selectedId = node.id;
          }
          saveProjectMemory();
          callbacks.onSelectChange?.();
          return;
        }
        if (ev.shiftKey && store.selectedId && store.selectedId !== node.id) {
          const visibleIds = [...containerEl.querySelectorAll('.layer-row')].map((el) => el.dataset.nodeId).filter(Boolean);
          const a = visibleIds.indexOf(store.selectedId);
          const b = visibleIds.indexOf(node.id);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            store.selectedIds = new Set(visibleIds.slice(lo, hi + 1));
            store.selectedId = node.id;
            saveProjectMemory();
            callbacks.onSelectChange?.();
            return;
          }
        }
        if (store.selectedId === node.id && store.selectedIds.size <= 1) return;
        store.selectedId = node.id;
        store.selectedIds = new Set([node.id]);
        saveProjectMemory();
        callbacks.onSelectChange?.();
      };

      // 拖拽调序（支持拖到前后或拖进文件夹）
      row.ondragstart = (ev) => {
        dragSourceId = node.id;
        row.classList.add('dragging');
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData('text/plain', node.id);
      };
      row.ondragend = () => {
        dragSourceId = null;
        row.classList.remove('dragging');
        containerEl.querySelectorAll('.drop-before,.drop-after,.drop-into').forEach((el) => el.classList.remove('drop-before', 'drop-after', 'drop-into'));
      };
      row.ondragover = (ev) => {
        if (!dragSourceId || dragSourceId === node.id) return;
        ev.preventDefault();
        const rect = row.getBoundingClientRect();
        const rel = (ev.clientY - rect.top) / rect.height;
        row.classList.remove('drop-before', 'drop-after', 'drop-into');
        if (isFolder && rel > 0.25 && rel < 0.75) row.classList.add('drop-into');
        else if (rel < 0.5) row.classList.add('drop-before');
        else row.classList.add('drop-after');
      };
      row.ondragleave = () => row.classList.remove('drop-before', 'drop-after', 'drop-into');
      row.ondrop = async (ev) => {
        ev.preventDefault();
        const srcId = dragSourceId;
        const pos = row.classList.contains('drop-into') ? 'into' : (row.classList.contains('drop-before') ? 'before' : 'after');
        row.classList.remove('drop-before', 'drop-after', 'drop-into');
        if (!srcId || srcId === node.id) return;

        const srcNode = findNode(store.project.tree, srcId);
        if (!srcNode || isDescendant(srcNode, node.id)) return;

        const before = structuredClone(store.project.tree);
        const cloned = structuredClone(store.project.tree);
        const popped = removeNodeFromTree(cloned, srcId);
        if (!popped) return;
        insertNodeRelative(cloned, node.id, popped, pos);
        await commitTreeMutation(`移动 ${popped.name}`, before, cloned);
      };

      containerEl.appendChild(row);
      if (isFolder && !node.collapsed) {
        renderNodes(node.children || [], depth + 1);
      }
    }
  };

  renderNodes(tree, 0);
  containerEl.scrollTop = prevScrollTop;
}
