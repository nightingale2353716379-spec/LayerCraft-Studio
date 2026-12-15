/**
 * LayerCraft Studio · 独立全屏「真 Spine 4.2 绑骨工坊」
 * 严格对齐真实 Spine 4.2 操作逻辑与 B 站专业工作流：
 * 1. 五大正统工具：
 *    - C 常规长骨：选父骨 → 画布拖建子骨（连拖成链，绑躯干/四肢/手指，支持一键绑 2-Bone IK！）
 *    - B 飘带递减链：一笔顺着发丝/飘带划出，自动按 0.74^k 从长到短切分 3~7 节物理链骨（第1根最长几乎不动，越往后越短越飘！）
 *    - E 改骨起点/补偿：拖黄点改骨骼起点、拖蓝点改长度角度；开启「补偿图片」时图片/网格 0.00px 不动！
 *    - W 轮廓网格与彩色饼图权重刷：生成贴边轮廓 Mesh → 勾选多骨 Bind → 彩色饼图顶点显示 → 加/减/平滑权重刷 + 边缘焊接 Weld！
 *    - R 拽骨/IK测试：直接拖常规骨旋转或拖 IK 靶心实时弯曲四肢，配合 ▶ 实时播放飘带错帧物理，所见即所得！
 * 2. 右侧真 Spine 层级树：root → 骨骼（常规/飘带/IK/十字）→ [插槽(图层)+网格] + 子骨骼，支持点击选父骨、拖放改父子级、重命名、改色、删骨！
 * 3. 左侧剥洋葱插槽队列：独显当前图层辅助绑骨，保留 0 Token 慢速逐层自动建骨演示（随时半路接管修改再交回）！
 */
import { prepareOnionRigContext } from './char_anim.js?v=9.11';
import { live2dWebGL } from './live2d_webgl.js?v=9.11';
import {
  BONE_PALETTE,
  addNormalBone,
  addTaperedRibbonChain,
  autoBuildSpineRigForLayer,
  computeAutoWeightsForMesh,
  createEmptySpineRig,
  createIKConstraintForBone,
  deleteBone,
  drawSpineBoneDiamond,
  drawSpineControlIcon,
  drawSpineMeshAndPieWeights,
  evaluateSpineRigPose,
  generateContourMeshForLayer,
  getBoneById,
  isBoneDescendant,
  moveBoneOrigin,
  moveBoneTip,
  paintMeshWeights,
  reparentBone,
  skinMeshToFloat32,
  sortBonesTopological,
  weldMeshSeamToBone,
} from './spine_rig_engine.js?v=9.11';
import { findAncestors, flattenTree, saveSpineRigMemory, store } from './state.js?v=9.11';

const BLEND_TO_GCO = {
  normal: 'source-over',
  screen: 'screen',
  lighter: 'lighter',
  multiply: 'multiply',
};

export class SpineRigStudio {
  constructor({ engine, onApplyAndPlay, onSavedChange, showToast }) {
    this.engine = engine;
    this.onApplyAndPlay = onApplyAndPlay;
    this.onSavedChange = onSavedChange;
    this.showToast = showToast || (() => {});

    this.modal = document.getElementById('onionRigStudioModal');
    this.canvas = document.getElementById('onionRigCanvas');
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;

    this.active = false;
    this.cw = 1920;
    this.ch = 1080;
    this.origBmp = null;
    this.queue = [];
    this.preparedMap = new Map();
    this.anchors = null;
    this.index = 0;

    // 6 大 Spine 专业工具：'select' | 'create_normal' | 'create_ribbon' | 'edit' | 'weight' | 'pose'
    this.tool = 'select';
    this.selectedBoneId = 'root';
    this.selectedBoneIds = new Set(['root']);
    this._lastTreeClickBoneId = null;
    this.hoveredBoneId = null;
    this.hoveredHandle = null; // 'origin' | 'tip' | 'body' | null
    this.compensate = true;    // Spine 补偿模式：改骨骼起点不影响图片位置！
    this.dimOtherSlotBones = true; // 独显当前层时淡化其余图层无关骨骼，避免满屏干扰

    // 完整撤销 / 重做历史栈（最多 60 步，支持 Ctrl+Z / Ctrl+Y / 顶栏按钮）
    this.undoStack = [];
    this.redoStack = [];

    // 飘带递减链工具参数
    this.ribbonSegCount = 5;
    this.ribbonTaper = 0.74;

    // 权重画笔参数
    this.weightBrushMode = 'add'; // 'add' | 'sub' | 'smooth'
    this.weightBrushRadius = 90;  // 画布像素半径
    this.weightBrushStrength = 0.28;
    this.showMeshWire = true;
    this.showPieWeights = true;

    // 视图与播放状态
    this.soloCurrentSlot = true;
    this.ghostOpacity = 0.22;
    this.animPlaying = false;
    this.animT0 = 0;
    this.poseDeltas = {}; // { [boneId]: { dx, dy, drot } }

    // 慢速剥洋葱自动演示
    this.autoPlaying = false;
    this.autoTimer = null;
    this.autoDelayMs = 950;

    // 画布视口
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.dpr = 1;
    this.viewW = 900;
    this.viewH = 650;
    this.spaceDown = false;
    this.cursorArt = null;
    this.drag = null;
    this._dragTreeBoneId = null;
    this._raf = 0;

    this._bindDom();
    this._bindCanvas();
    this._bindKeys();
  }

  _el(id) { return document.getElementById(id); }

  _rig() {
    if (!store.spineRig || !Array.isArray(store.spineRig.bones) || !store.spineRig.bones.length) {
      store.spineRig = createEmptySpineRig(this.cw, this.ch);
    }
    store.spineRig.cw = this.cw;
    store.spineRig.ch = this.ch;
    return store.spineRig;
  }

  _currentItem() {
    return this.queue[this.index] || null;
  }

  _currentSlot() {
    const it = this._currentItem();
    if (!it) return null;
    const rig = this._rig();
    return rig.slots?.[it.layer.id] || null;
  }

  /**
   * 完整快照撤销 / 重做栈（涵盖建骨、飘带、改起点、改父子级、删骨、刷权重、建 IK、自动建骨、清空）
   */
  _pushUndo(label = '操作') {
    const rig = this._rig();
    try {
      const snap = {
        label,
        rigJson: JSON.stringify(rig),
        selectedBoneId: this.selectedBoneId,
        selectedBoneIds: [...this.selectedBoneIds],
      };
      this.undoStack.push(snap);
      if (this.undoStack.length > 60) this.undoStack.shift();
      this.redoStack = [];
      this._syncUndoButtons();
    } catch {}
  }

  _undo() {
    if (!this.undoStack.length) return;
    this._stopAutoTimer();
    const curSnap = {
      label: '重做',
      rigJson: JSON.stringify(this._rig()),
      selectedBoneId: this.selectedBoneId,
      selectedBoneIds: [...this.selectedBoneIds],
    };
    const prev = this.undoStack.pop();
    this.redoStack.push(curSnap);
    try {
      store.spineRig = JSON.parse(prev.rigJson);
      this.selectedBoneId = prev.selectedBoneId || 'root';
      this.selectedBoneIds = new Set(prev.selectedBoneIds?.length ? prev.selectedBoneIds : [this.selectedBoneId]);
      if (this.selectedBoneIds.size > 1) this.selectedBoneIds.delete('root');
      saveSpineRigMemory();
      this._renderAllUI();
      this.requestRender();
      this.showToast(`已撤销：${prev.label}`);
    } catch {}
  }

  _redo() {
    if (!this.redoStack.length) return;
    this._stopAutoTimer();
    const curSnap = {
      label: '撤销',
      rigJson: JSON.stringify(this._rig()),
      selectedBoneId: this.selectedBoneId,
      selectedBoneIds: [...this.selectedBoneIds],
    };
    const next = this.redoStack.pop();
    this.undoStack.push(curSnap);
    try {
      store.spineRig = JSON.parse(next.rigJson);
      this.selectedBoneId = next.selectedBoneId || 'root';
      this.selectedBoneIds = new Set(next.selectedBoneIds?.length ? next.selectedBoneIds : [this.selectedBoneId]);
      if (this.selectedBoneIds.size > 1) this.selectedBoneIds.delete('root');
      saveSpineRigMemory();
      this._renderAllUI();
      this.requestRender();
      this.showToast('已重做上一步操作');
    } catch {}
  }

  _syncUndoButtons() {
    const uBtn = this._el('btnOrsUndo');
    const rBtn = this._el('btnOrsRedo');
    if (uBtn) {
      uBtn.disabled = this.undoStack.length === 0;
      uBtn.textContent = this.undoStack.length ? `↶ 撤销 (${this.undoStack.length})` : '↶ 撤销';
    }
    if (rBtn) {
      rBtn.disabled = this.redoStack.length === 0;
      rBtn.textContent = this.redoStack.length ? `↷ 重做 (${this.redoStack.length})` : '↷ 重做';
    }
  }

  /**
   * 统一选骨入口（支持单选 / Ctrl 加减多选 / Shift 选整条子骨链 / 自动滚右侧骨骼树到可见区域）
   */
  _selectBone(boneId, { ctrl = false, shift = false, scrollTree = false, syncSlot = false } = {}) {
    const rig = this._rig();
    if (!boneId || !getBoneById(rig, boneId)) {
      this.selectedBoneId = 'root';
      this.selectedBoneIds = new Set(['root']);
      return;
    }
    if (ctrl) {
      if (this.selectedBoneIds.has(boneId) && this.selectedBoneIds.size > 1) {
        this.selectedBoneIds.delete(boneId);
        this.selectedBoneId = [...this.selectedBoneIds][this.selectedBoneIds.length - 1];
      } else {
        this.selectedBoneIds.delete('root');
        this.selectedBoneIds.add(boneId);
        this.selectedBoneId = boneId;
      }
    } else if (shift) {
      // 画布 Shift+点：连选当前骨及其整条后代骨链（如一缕头发全部 5 节骨！）
      this.selectedBoneIds.delete('root');
      this.selectedBoneIds.add(boneId);
      for (const b of rig.bones) {
        if (isBoneDescendant(rig, b.id, boneId)) this.selectedBoneIds.add(b.id);
      }
      this.selectedBoneId = boneId;
    } else {
      this.selectedBoneId = boneId;
      this.selectedBoneIds = new Set([boneId]);
    }
    if (syncSlot) {
      const b = getBoneById(rig, boneId);
      const ownerLid = b?.autoLayerId || Object.values(rig.slots || {}).find((s) => s.boneId === boneId)?.layerId;
      if (ownerLid) {
        const qi = this.queue.findIndex((q) => q.layer.id === ownerLid);
        if (qi >= 0) this.index = qi;
      }
    }
    this._renderAllUI();
    if (scrollTree) this._scrollTreeToBone(boneId);
    this.requestRender();
  }

  _scrollTreeToBone(boneId) {
    const box = this._el('orsParentList');
    if (!box || !boneId) return;
    const row = box.querySelector(`[data-spt-bone="${CSS.escape(boneId)}"]`);
    if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  _scrollTreeToSlot(layerId) {
    const box = this._el('orsParentList');
    if (!box || !layerId) return;
    const slotRow = box.querySelector(`[data-spt-slot="${CSS.escape(layerId)}"]`);
    if (slotRow) {
      slotRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    const owned = this._getSlotOwnedBoneIds(layerId);
    const firstBone = [...owned][0];
    if (firstBone) this._scrollTreeToBone(firstBone);
  }

  /**
   * 计算某个左侧插槽在右侧 Spine 骨骼树中的归属骨骼组（用于在右侧树自动高亮 + 画布突出显示）
   */
  _getSlotOwnedBoneIds(layerId) {
    const rig = this._rig();
    const out = new Set();
    if (!layerId) return out;
    const SHARED_MASTERS = new Set(['root', 'bone_body', 'bone_turn', 'bone_chest_l', 'bone_chest_r', 'bone_neck', 'bone_head', 'bone_hair_root']);
    for (const b of rig.bones) {
      if (b.autoLayerId === layerId) out.add(b.id);
    }
    const sl = rig.slots?.[layerId];
    if (sl) {
      if (sl.boneId && getBoneById(rig, sl.boneId)) {
        out.add(sl.boneId);
        if (!SHARED_MASTERS.has(sl.boneId)) {
          for (const b of rig.bones) {
            if (isBoneDescendant(rig, b.id, sl.boneId)) out.add(b.id);
          }
        }
      }
      for (const bid of sl.mesh?.boundBoneIds || []) {
        if (getBoneById(rig, bid) && (!SHARED_MASTERS.has(bid) || out.size === 0)) out.add(bid);
      }
    }
    return out;
  }

  _deleteSelectedBones() {
    const rig = this._rig();
    const targets = [...this.selectedBoneIds].filter((id) => id !== 'root' && getBoneById(rig, id));
    if (!targets.length) return;
    this._pushUndo(`删除 ${targets.length} 根骨骼`);
    let count = 0;
    for (const bid of targets) {
      if (deleteBone(rig, bid)) count++;
    }
    this.selectedBoneId = 'root';
    this.selectedBoneIds = new Set(['root']);
    saveSpineRigMemory();
    this._renderAllUI();
    this.requestRender();
    this.showToast(`已删除 ${count} 根骨骼（Ctrl+Z 可一键撤销）`);
  }

  open({ autoPlay = false, focusLayerId = null } = {}) {
    if (!store.project || !this.modal || !this.canvas) {
      this.showToast('请先打开一个已拆分的工程');
      return;
    }
    const flatBottomUp = flattenTree(store.project.tree || [])
      .filter((l) => l.exists && !l.is_original && !l.default_hidden)
      .reverse();
    const drawList = [];
    for (const l of flatBottomUp) {
      const bmp = this.engine?.bitmaps?.get(l.id)?.bitmap || null;
      if (!bmp) continue;
      const ancs = findAncestors(store.project.tree || [], l.id) || [];
      drawList.push({ l, folderPath: ancs.map((a) => a.name || '').join(' '), srcImg: bmp, isOrig: false });
    }
    if (!drawList.length) {
      this.showToast('当前工程没有已加载的可见拆分层');
      return;
    }
    const origNode = flattenTree(store.project.tree || []).find((n) => n.is_original);
    this.origBmp = origNode ? (this.engine?.bitmaps?.get(origNode.id)?.bitmap || null) : null;
    this.cw = store.project.canvas_width || 1920;
    this.ch = store.project.canvas_height || 1080;

    const ctxObj = prepareOnionRigContext(drawList, this.cw, this.ch, store.charAnim);
    const rigQueue = ctxObj.ordered.filter((it) => it.role !== 'bg' && it.role !== 'bg_fx');
    if (!rigQueue.length) {
      this.showToast('没有需要绑定骨骼的角色图层');
      return;
    }

    this.queue = rigQueue;
    this.preparedMap = new Map(rigQueue.map((it) => [it.layer.id, it]));
    this.anchors = ctxObj.anchors;
    this.index = 0;
    if (focusLayerId) {
      const fi = this.queue.findIndex((q) => q.layer.id === focusLayerId);
      if (fi >= 0) this.index = fi;
    }

    const rig = this._rig();
    if (!getBoneById(rig, this.selectedBoneId)) {
      this.selectedBoneId = rig.bones.find((b) => b.id === 'bone_body')?.id || rig.bones[0].id;
    }
    this.selectedBoneIds = new Set([this.selectedBoneId]);
    this.undoStack = [];
    this.redoStack = [];
    this._syncUndoButtons();

    this.poseDeltas = {};
    this.animPlaying = false;
    this.soloCurrentSlot = !autoPlay;
    this.active = true;
    this._stopAutoTimer();
    this.modal.hidden = false;
    this._resizeCanvas();
    this.fitView();
    this._renderAllUI();
    if (focusLayerId) this._scrollTreeToSlot(focusLayerId);
    this.requestRender();

    if (autoPlay) {
      this.soloCurrentSlot = true;
      this.autoPlaying = true;
      this._pushUndo('剥洋葱自动建骨');
      this._syncToolbar();
      this.showToast(`剥洋葱自动生成真 Spine 骨架开始（共 ${this.queue.length} 层 · 0 Token 纯本地），随时可点画布暂停接管`);
      this._stepAutoBuild();
    } else {
      this.showToast('真 Spine 4.2 绑骨工坊：V 选择/框选(Ctrl+Shift多选) · C 常规骨 · B 飘带链 · E 改起点 · W 权重 · R 拽骨/IK · Ctrl+Z 撤销');
    }
  }

  close({ applyAndPlay = false } = {}) {
    if (!this.active) return;
    this._stopAutoTimer();
    this.animPlaying = false;
    this.active = false;
    if (this.modal) this.modal.hidden = true;
    saveSpineRigMemory();
    this.onSavedChange?.();
    if (applyAndPlay) this.onApplyAndPlay?.();
  }

  _resizeCanvas() {
    if (!this.canvas || !this.active) return;
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    if (!rect || rect.width < 10 || rect.height < 10) return;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.viewW = rect.width;
    this.viewH = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.requestRender();
  }

  fitView() {
    const pad = 44;
    const availW = Math.max(120, this.viewW - pad * 2);
    const availH = Math.max(120, this.viewH - pad * 2 - 58);
    this.zoom = Math.min(availW / Math.max(1, this.cw), availH / Math.max(1, this.ch));
    this.panX = 0;
    this.panY = -12;
    this.requestRender();
  }

  screenToArtwork(sx, sy) {
    const cx = this.viewW * 0.5 + this.panX;
    const cy = this.viewH * 0.5 + this.panY;
    return {
      x: (sx - cx) / this.zoom + this.cw * 0.5,
      y: (sy - cy) / this.zoom + this.ch * 0.5,
    };
  }

  _setTool(nextTool) {
    this.tool = nextTool;
    if (nextTool !== 'pose' && this.animPlaying) {
      this.animPlaying = false;
    }
    if (nextTool === 'weight') {
      this._ensureCurrentLayerMesh();
    }
    this._syncToolbar();
    this._renderContextBar();
    this.requestRender();
  }

  _ensureCurrentLayerMesh(density = 'medium') {
    const item = this._currentItem();
    if (!item) return null;
    const rig = this._rig();
    let sl = rig.slots[item.layer.id];
    if (!sl) {
      sl = {
        layerId: item.layer.id,
        name: item.layer.name,
        boneId: this.selectedBoneId || 'root',
        mesh: null,
      };
      rig.slots[item.layer.id] = sl;
    }
    if (!sl.mesh) {
      sl.mesh = generateContourMeshForLayer(item.srcImg, this.cw, this.ch, density);
      if (sl.mesh) {
        const defaultBones = this.selectedBoneId && this.selectedBoneId !== 'root'
          ? [this.selectedBoneId]
          : rig.bones.filter((b) => b.id !== 'root').slice(0, 3).map((b) => b.id);
        computeAutoWeightsForMesh(rig, sl.mesh, defaultBones.length ? defaultBones : ['root']);
      }
      saveSpineRigMemory();
    }
    return sl;
  }

  _stopAutoTimer() {
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = null;
    }
    this.autoPlaying = false;
    this._syncToolbar();
  }

  _stepAutoBuild() {
    if (!this.active || !this.autoPlaying) return;
    const item = this._currentItem();
    if (!item) { this._stopAutoTimer(); return; }
    const rig = this._rig();
    const sl = autoBuildSpineRigForLayer(rig, item, this.anchors, this.cw, this.ch);
    if (sl?.boneId) this.selectedBoneId = sl.boneId;
    saveSpineRigMemory();
    this._renderAllUI();
    this.requestRender();

    const bCount = rig.bones.length;
    if (this._el('orsLiveBanner')) {
      this._el('orsLiveBanner').textContent = `剥洋葱自动建骨 ${this.index + 1}/${this.queue.length}：${item.layer.name}（已建 ${bCount} 根骨 · 含递减飘带链与轮廓网格）· 点击画布可随时接管精修`;
    }

    if (this.index >= this.queue.length - 1) {
      this._stopAutoTimer();
      this.soloCurrentSlot = false;
      this.tool = 'pose';
      this.animPlaying = true;
      this.animT0 = performance.now();
      this._renderAllUI();
      this.requestRender();
      this.showToast(`全套真 Spine 4.2 骨架已生成（${rig.bones.length} 根骨）并自动开启飘带物理预览！随时可切 C/B/E/W 精修`);
      return;
    }
    this.autoTimer = setTimeout(() => {
      if (!this.active || !this.autoPlaying) return;
      this.index = Math.min(this.queue.length - 1, this.index + 1);
      this._stepAutoBuild();
    }, Math.max(360, this.autoDelayMs));
  }

  _syncToolbar() {
    const rig = this._rig();
    const item = this._currentItem();
    const selBone = getBoneById(rig, this.selectedBoneId);
    if (this._el('orsStepBadge')) this._el('orsStepBadge').textContent = `${this.index + 1} / ${Math.max(1, this.queue.length)}`;
    if (this._el('orsLayerName')) this._el('orsLayerName').textContent = item ? `${item.layer.id} · ${item.layer.name}` : '--';
    if (this._el('orsChainCount')) this._el('orsChainCount').textContent = `${rig.bones.length} 骨 · ${(rig.ikConstraints || []).length} IK`;

    document.querySelectorAll('[data-spine-tool]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.spineTool === this.tool);
    });
    if (this._el('btnOrsAutoPlay')) {
      this._el('btnOrsAutoPlay').textContent = this.autoPlaying ? '⏸ 暂停接管' : '✨ 剥洋葱自动建骨';
    }
    if (this._el('btnOrsPlayDemo')) {
      this._el('btnOrsPlayDemo').classList.toggle('active', this.animPlaying);
      this._el('btnOrsPlayDemo').textContent = this.animPlaying ? '⏸ 停止飘带预览' : '▶ 播放飘带与物理';
    }
    if (this._el('btnOrsToggleLinks')) {
      this._el('btnOrsToggleLinks').classList.toggle('active', !this.soloCurrentSlot);
      this._el('btnOrsToggleLinks').textContent = this.soloCurrentSlot ? '👁 全角色视图' : '🧅 独显当前层';
    }
    if (this._el('orsLiveBanner') && !this.autoPlaying) {
      const parentName = selBone ? selBone.name : 'root';
      const multiCnt = this.selectedBoneIds.size;
      const multiTxt = multiCnt > 1 ? `已多选 ${multiCnt} 根骨` : `当前选中「${parentName}」`;
      const tips = {
        select: `选择/框选模式 (V) · ${multiTxt}：点骨选中 · Ctrl+点多选 · Shift+点选整链 · 拖空处框选 · 拖骨可直接补偿移动`,
        create_normal: `常规长骨模式 (C) · 父骨「${parentName}」：单击现有骨可换父骨，按住拖出新子骨（右键回父骨，Ctrl+拖框选）`,
        create_ribbon: `飘带递减物理链 (B) · 父骨「${parentName}」：沿发丝/飘带从根划到梢，按 ${Math.round(this.ribbonTaper * 100)}% 递减切 ${this.ribbonSegCount} 节骨`,
        edit: `改骨骼起点/长度 (E) · ${this.compensate ? '🔒 补偿已开（移起点图片 0px 不动）' : '联动子树'}：拖黄圆点改起点，拖蓝圆点改长度`,
        weight: `轮廓网格 & 彩色饼图刷权重 (W) · 当前刷骨「${parentName}」：涂抹顶点权重，右下可批量 Bind 多选骨 / 焊接接缝`,
        pose: `拽骨与 IK 测试 (R) · 拖普通骨旋转，拖黄色 IK 靶心弯曲四肢，点「▶ 播放飘带与物理」实时验穿帮！`,
      };
      this._el('orsLiveBanner').textContent = tips[this.tool] || '';
    }
    this._syncUndoButtons();
  }

  _renderAllUI() {
    this._syncToolbar();
    this._renderSlotQueue();
    this._renderSpineBoneTree();
    this._renderContextBar();
    this.onSavedChange?.();
  }

  _renderSlotQueue() {
    const box = this._el('orsQueueList');
    if (!box) return;
    const rig = this._rig();
    box.innerHTML = this.queue.map((q, idx) => {
      const sl = rig.slots?.[q.layer.id];
      const hasMesh = Boolean(sl?.mesh?.verts?.length);
      const bCnt = sl?.mesh?.boundBoneIds?.length || 0;
      const badge = hasMesh ? `🕸️ ${bCnt}骨` : '未建网';
      return `
        <button type="button" class="ors-q-item ${idx === this.index ? 'active' : ''}" data-ors-idx="${idx}">
          <span class="ors-q-dot" style="background:${hasMesh ? '#38bdf8' : '#64748b'}"></span>
          <span class="ors-q-info">
            <span class="ors-q-name" title="${q.layer.name}">${q.layer.id} · ${q.layer.name}</span>
            <span class="ors-q-sub">${sl?.boneId ? (getBoneById(rig, sl.boneId)?.name || 'root') : '点击独显建骨'}</span>
          </span>
          <span class="ors-q-badge ${hasMesh ? 'done' : 'todo'}">${badge}</span>
        </button>
      `;
    }).join('');
    box.querySelectorAll('.ors-q-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._stopAutoTimer();
        this.index = Number(btn.dataset.orsIdx || 0);
        if (!this.animPlaying && this.tool === 'pose') this.tool = 'select';
        this.soloCurrentSlot = !this.animPlaying;
        const curIt = this._currentItem();
        if (this.tool === 'weight') this._ensureCurrentLayerMesh();
        // 选择左侧插槽 → 自动高亮并滚动到右侧 Spine 骨骼树对应的骨骼组！
        if (curIt) {
          const sl = rig.slots?.[curIt.layer.id];
          if (sl?.boneId && getBoneById(rig, sl.boneId)) {
            this.selectedBoneId = sl.boneId;
            this.selectedBoneIds = new Set([sl.boneId]);
          }
        }
        this._renderAllUI();
        if (curIt) this._scrollTreeToSlot(curIt.layer.id);
        this.requestRender();
      });
    });
  }

  /**
   * 右侧真正的 Spine 4.2 骨骼层次树：root → 骨骼 → [插槽+网格] + 子骨骼
   * 支持：点击选父骨 / 拖放改父子级 / 双击重命名 / 改颜色 / 一键绑 IK / 删骨！
   */
  _renderSpineBoneTree() {
    const box = this._el('orsParentList');
    if (!box) return;
    const rig = this._rig();
    sortBonesTopological(rig);

    const childrenByParent = new Map();
    for (const b of rig.bones) {
      const p = b.parent || '__ROOT_TOP__';
      if (!childrenByParent.has(p)) childrenByParent.set(p, []);
      childrenByParent.get(p).push(b);
    }
    const slotsByBone = new Map();
    for (const sl of Object.values(rig.slots || {})) {
      const bid = sl.boneId || 'root';
      if (!slotsByBone.has(bid)) slotsByBone.set(bid, []);
      slotsByBone.get(bid).push(sl);
    }
    const ikByBone = new Map();
    for (const ik of rig.ikConstraints || []) {
      for (const bid of ik.bones || []) ikByBone.set(bid, ik);
      if (ik.target) ikByBone.set(ik.target, ik);
    }

    const curSlotLayerId = this._currentItem()?.layer?.id || null;
    const ownedBoneIds = this._getSlotOwnedBoneIds(curSlotLayerId);
    const flatTreeBoneOrder = [];

    const renderNode = (bone, depth) => {
      flatTreeBoneOrder.push(bone.id);
      const isSel = this.selectedBoneIds.has(bone.id) || bone.id === this.selectedBoneId;
      const isOwned = ownedBoneIds.has(bone.id);
      const icon = bone.id === 'root' ? '🌐'
        : bone.kind === 'ribbon' ? '🎀'
          : bone.kind === 'ik_target' ? '🎯'
            : bone.kind === 'ctrl' ? '✚' : '🦴';
      const ik = ikByBone.get(bone.id);
      const ikTag = ik ? `<span class="spt-badge ik" title="IK 约束：${ik.name}">IK</span>` : '';
      const physTag = (bone.kind === 'ribbon' && bone.physics?.enabled) ? '<span class="spt-badge phys" title="已启用 Spine 4.2 物理">物理</span>' : '';
      const lenTxt = bone.length > 1 ? `${Math.round(bone.length)}px` : '';
      const indent = Math.min(84, depth * 12);

      const attachedSlots = (slotsByBone.get(bone.id) || []).map((sl) => `
        <div class="spt-slot-row ${sl.layerId === curSlotLayerId ? 'active-slot' : ''}" style="padding-left:${indent + 18}px" data-spt-slot="${sl.layerId}">
          <span>⚪</span>
          <span class="spt-slot-name" title="${sl.name}">${sl.layerId}</span>
          ${sl.mesh ? `<span class="spt-badge mesh" title="网格 ${sl.mesh.verts.length} 顶点">🕸️ ${sl.mesh.boundBoneIds.length}骨</span>` : ''}
        </div>
      `).join('');

      const kids = (childrenByParent.get(bone.id) || []).map((c) => renderNode(c, depth + 1)).join('');
      return `
        <div class="spt-bone-row ${isSel ? 'selected' : ''} ${isOwned ? 'slot-owned' : ''}" style="padding-left:${indent + 6}px"
             draggable="${bone.id !== 'root'}" data-spt-bone="${bone.id}">
          <span class="spt-col-dot" style="background:${bone.color || '#38bdf8'}" data-spt-color="${bone.id}" title="点击切换骨骼颜色"></span>
          <span class="spt-icon">${icon}</span>
          <span class="spt-name" data-spt-rename="${bone.id}" title="Ctrl+点多选 · Shift+点连选 · 双击重命名 · 拖放改父子级">${bone.name}</span>
          <span class="spt-len">${lenTxt}</span>
          ${ikTag}${physTag}
          ${bone.id !== 'root' ? `<button type="button" class="spt-del" data-spt-del="${bone.id}" title="删除该骨">×</button>` : ''}
        </div>
        ${attachedSlots}
        ${kids}
      `;
    };

    const root = getBoneById(rig, 'root') || rig.bones[0];
    const ikSection = (rig.ikConstraints || []).length ? `
      <div class="spt-ik-box">
        <div class="spt-ik-head">🎯 IK 反向动力学约束 (${rig.ikConstraints.length})</div>
        ${rig.ikConstraints.map((ik) => `
          <div class="spt-ik-row">
            <span class="spt-ik-name">${ik.name}</span>
            <button type="button" class="orh-btn" style="height:22px;padding:0 6px;font-size:10.5px" data-ik-flip="${ik.id}">
              ${ik.bendPositive ? '正向弯曲' : '反向弯曲'}
            </button>
            <button type="button" class="spt-del" data-ik-del="${ik.id}" title="删除 IK 约束">×</button>
          </div>
        `).join('')}
      </div>
    ` : '';

    box.innerHTML = `${renderNode(root, 0)}${ikSection}`;

    // 点击选中父骨（支持 Ctrl 多选 / Shift 范围连选）+ 拖拽改父子级（支持批量改父骨！）+ 双击重命名 + 换色 + 删除
    box.querySelectorAll('.spt-bone-row').forEach((row) => {
      const bid = row.dataset.sptBone;
      row.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.dataset.sptColor) return;
        if (e.shiftKey && this._lastTreeClickBoneId) {
          const i0 = flatTreeBoneOrder.indexOf(this._lastTreeClickBoneId);
          const i1 = flatTreeBoneOrder.indexOf(bid);
          if (i0 >= 0 && i1 >= 0) {
            const lo = Math.min(i0, i1), hi = Math.max(i0, i1);
            if (!e.ctrlKey && !e.metaKey) this.selectedBoneIds.clear();
            for (let k = lo; k <= hi; k++) this.selectedBoneIds.add(flatTreeBoneOrder[k]);
            this.selectedBoneId = bid;
            this._renderAllUI();
            this.requestRender();
            return;
          }
        }
        this._lastTreeClickBoneId = bid;
        this._selectBone(bid, { ctrl: e.ctrlKey || e.metaKey, shift: false, scrollTree: false, syncSlot: false });
      });
      row.addEventListener('dragstart', (e) => {
        if (bid === 'root') { e.preventDefault(); return; }
        this._dragTreeBoneId = bid;
        e.dataTransfer?.setData('text/plain', bid);
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => {
        this._dragTreeBoneId = null;
        row.classList.remove('dragging');
      });
      row.addEventListener('dragover', (e) => {
        if (this._dragTreeBoneId && this._dragTreeBoneId !== bid) {
          e.preventDefault();
          row.classList.add('drag-over');
        }
      });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const srcId = this._dragTreeBoneId;
        this._dragTreeBoneId = null;
        const movingIds = (srcId && this.selectedBoneIds.has(srcId) && this.selectedBoneIds.size > 1)
          ? [...this.selectedBoneIds].filter((id) => id !== 'root' && id !== bid)
          : (srcId ? [srcId] : []);
        if (!movingIds.length) return;
        this._pushUndo('修改骨骼父子级');
        let moved = 0;
        for (const mid of movingIds) {
          if (reparentBone(rig, mid, bid)) moved++;
        }
        if (moved) {
          saveSpineRigMemory();
          this._renderAllUI();
          this.requestRender();
          this.showToast(`已将 ${moved} 根骨骼改挂到「${getBoneById(rig, bid)?.name}」下`);
        }
      });
    });

    box.querySelectorAll('[data-spt-rename]').forEach((el) => {
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        const b = getBoneById(rig, el.dataset.sptRename);
        if (!b || b.id === 'root') return;
        const next = window.prompt('输入新的骨骼名称：', b.name);
        if (next && next.trim()) {
          this._pushUndo(`重命名 ${b.name}`);
          b.name = next.trim().slice(0, 28);
          saveSpineRigMemory();
          this._renderSpineBoneTree();
          this._syncToolbar();
          this.requestRender();
        }
      });
    });

    box.querySelectorAll('[data-spt-color]').forEach((dot) => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        const b = getBoneById(rig, dot.dataset.sptColor);
        if (!b) return;
        this._pushUndo('切换骨骼颜色');
        const ci = BONE_PALETTE.indexOf(b.color);
        const nextCol = BONE_PALETTE[(ci + 1) % BONE_PALETTE.length];
        const targets = (this.selectedBoneIds.has(b.id) && this.selectedBoneIds.size > 1)
          ? [...this.selectedBoneIds]
          : [b.id];
        for (const tid of targets) {
          const tb = getBoneById(rig, tid);
          if (tb) tb.color = nextCol;
        }
        saveSpineRigMemory();
        this._renderSpineBoneTree();
        this.requestRender();
      });
    });

    box.querySelectorAll('[data-spt-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const bid = btn.dataset.sptDel;
        const b = getBoneById(rig, bid);
        this._pushUndo(`删除 ${b?.name || bid}`);
        if (deleteBone(rig, bid)) {
          this.selectedBoneIds.delete(bid);
          if (this.selectedBoneId === bid) this.selectedBoneId = [...this.selectedBoneIds][0] || 'root';
          if (!this.selectedBoneIds.size) this.selectedBoneIds.add('root');
          saveSpineRigMemory();
          this._renderAllUI();
          this.requestRender();
          this.showToast(`已删除骨骼「${b?.name || bid}」（Ctrl+Z 可撤销）`);
        }
      });
    });

    box.querySelectorAll('[data-spt-slot]').forEach((row) => {
      row.addEventListener('click', () => {
        const lid = row.dataset.sptSlot;
        const idx = this.queue.findIndex((q) => q.layer.id === lid);
        if (idx >= 0) {
          this.index = idx;
          this._renderAllUI();
          this.requestRender();
        }
      });
    });

    box.querySelectorAll('[data-ik-flip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ik = (rig.ikConstraints || []).find((x) => x.id === btn.dataset.ikFlip);
        if (ik) {
          this._pushUndo(`切换 IK 弯曲方向`);
          ik.bendPositive = !ik.bendPositive;
          saveSpineRigMemory();
          this._renderSpineBoneTree();
          this.requestRender();
        }
      });
    });
    box.querySelectorAll('[data-ik-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.ikDel;
        const ik = (rig.ikConstraints || []).find((x) => x.id === id);
        this._pushUndo(`删除 IK ${ik?.name || ''}`);
        rig.ikConstraints = (rig.ikConstraints || []).filter((x) => x.id !== id);
        if (ik?.target) deleteBone(rig, ik.target);
        saveSpineRigMemory();
        this._renderSpineBoneTree();
        this.requestRender();
      });
    });
  }

  /**
   * 底部上下文工具栏：随当前所选工具 (V/C/B/E/W/R) 与多选状态动态呈现专业操作！
   */
  _renderContextBar() {
    const box = this._el('orsPartChips');
    if (!box) return;
    const rig = this._rig();
    const selBone = getBoneById(rig, this.selectedBoneId);
    const multiList = [...this.selectedBoneIds].filter((id) => id !== 'root' && getBoneById(rig, id));
    const sl = this._currentSlot();

    if (this.tool === 'select') {
      box.innerHTML = `
        <span class="orh-part-label">${multiList.length > 1 ? `已多选 ${multiList.length} 根骨骼` : `当前：${selBone?.name || 'root'}`}</span>
        <label class="ors-mini-ctrl"><input id="orsCompensateChkSel" type="checkbox" ${this.compensate ? 'checked' : ''} /> 🔒 补偿移动</label>
        <button id="btnOrsBatchBind" type="button" class="orh-btn accent" style="height:24px;font-size:11px" title="把选中的全部骨骼一键 Bind 到当前图层网格并算权重">🕸️ Bind 到当前层 (${Math.max(1, multiList.length)})</button>
        <button id="btnOrsBatchColor" type="button" class="orh-btn" style="height:24px;font-size:11px">🎨 换色</button>
        <button id="btnOrsMakeIKSel" type="button" class="orh-btn" style="height:24px;font-size:11px">🎯 建 IK</button>
        <button id="btnOrsBatchDel" type="button" class="orh-btn danger" style="height:24px;font-size:11px" ${multiList.length ? '' : 'disabled'}>🗑️ 删除 (${multiList.length})</button>
        <span style="font-size:11px;color:#94a3b8">Ctrl+点多选 · Shift+点选整链 · 拖空处框选</span>
      `;
      this._el('orsCompensateChkSel')?.addEventListener('change', (e) => { this.compensate = Boolean(e.target.checked); this._syncToolbar(); });
      this._el('btnOrsBatchBind')?.addEventListener('click', () => {
        const ids = multiList.length ? multiList : (this.selectedBoneId ? [this.selectedBoneId] : []);
        if (!ids.length) return;
        this._pushUndo('批量 Bind 骨骼到网格');
        const curSl = this._ensureCurrentLayerMesh();
        if (curSl?.mesh) {
          curSl.boneId = ids[0];
          for (const id of ids) if (!curSl.mesh.boundBoneIds.includes(id)) curSl.mesh.boundBoneIds.push(id);
          computeAutoWeightsForMesh(rig, curSl.mesh, curSl.mesh.boundBoneIds);
          saveSpineRigMemory();
          this._renderAllUI();
          this.requestRender();
          this.showToast(`已将 ${ids.length} 根骨骼 Bind 到「${curSl.name}」并重算平滑权重！`);
        }
      });
      this._el('btnOrsBatchColor')?.addEventListener('click', () => {
        const ids = multiList.length ? multiList : [this.selectedBoneId];
        const first = getBoneById(rig, ids[0]);
        if (!first) return;
        this._pushUndo('批量换色');
        const nextCol = BONE_PALETTE[(BONE_PALETTE.indexOf(first.color) + 1) % BONE_PALETTE.length];
        for (const id of ids) { const b = getBoneById(rig, id); if (b) b.color = nextCol; }
        saveSpineRigMemory();
        this._renderSpineBoneTree();
        this.requestRender();
      });
      this._el('btnOrsMakeIKSel')?.addEventListener('click', () => this._triggerCreateIK());
      this._el('btnOrsBatchDel')?.addEventListener('click', () => this._deleteSelectedBones());
      return;
    }

    if (this.tool === 'create_ribbon') {
      box.innerHTML = `
        <span class="orh-part-label">飘带节数</span>
        <select id="orsRibbonCntSel" class="opp-parent-sel" style="height:24px">
          ${[3, 4, 5, 6, 7].map((n) => `<option value="${n}" ${this.ribbonSegCount === n ? 'selected' : ''}>${n} 节递减链</option>`).join('')}
        </select>
        <span class="orh-part-label">逐节递减比</span>
        <select id="orsRibbonTaperSel" class="opp-parent-sel" style="height:24px">
          <option value="0.78" ${this.ribbonTaper === 0.78 ? 'selected' : ''}>温和 78%</option>
          <option value="0.74" ${this.ribbonTaper === 0.74 ? 'selected' : ''}>标准 74%（推荐）</option>
          <option value="0.68" ${this.ribbonTaper === 0.68 ? 'selected' : ''}>发梢加密 68%</option>
        </select>
        <span style="font-size:11px;color:#94a3b8">第1根最长锚定不动 → 越往后越短越飘，自动带物理错帧</span>
      `;
      this._el('orsRibbonCntSel')?.addEventListener('change', (e) => { this.ribbonSegCount = Number(e.target.value || 5); this._syncToolbar(); });
      this._el('orsRibbonTaperSel')?.addEventListener('change', (e) => { this.ribbonTaper = Number(e.target.value || 0.74); this._syncToolbar(); });
    } else if (this.tool === 'edit') {
      box.innerHTML = `
        <label class="ors-mini-ctrl"><input id="orsCompensateChk" type="checkbox" ${this.compensate ? 'checked' : ''} /> 🔒 Spine 补偿模式（改起点不拖歪图片与子骨）</label>
        <button id="btnOrsMakeIK" type="button" class="orh-btn accent" style="height:24px;font-size:11.5px">🎯 为「${selBone?.name || '选中骨'}」创建 2-Bone IK</button>
      `;
      this._el('orsCompensateChk')?.addEventListener('change', (e) => { this.compensate = Boolean(e.target.checked); this._syncToolbar(); });
      this._el('btnOrsMakeIK')?.addEventListener('click', () => this._triggerCreateIK());
    } else if (this.tool === 'weight') {
      const boundSet = new Set(sl?.mesh?.boundBoneIds || []);
      const bindChips = rig.bones.filter((b) => b.id !== 'root' && b.kind !== 'ik_target').slice(0, 12).map((b) => `
        <button type="button" class="onion-part-chip ${boundSet.has(b.id) ? 'active' : ''}" data-bind-bone="${b.id}" style="--chip-col:${b.color}">
          <span class="onion-part-dot"></span>${b.name}
        </button>
      `).join('');
      box.innerHTML = `
        <button type="button" class="orh-btn ${this.weightBrushMode === 'add' ? 'active' : ''}" data-wb-mode="add" style="height:24px;font-size:11px">+ 加权</button>
        <button type="button" class="orh-btn ${this.weightBrushMode === 'sub' ? 'active' : ''}" data-wb-mode="sub" style="height:24px;font-size:11px">- 减权</button>
        <button type="button" class="orh-btn ${this.weightBrushMode === 'smooth' ? 'active' : ''}" data-wb-mode="smooth" style="height:24px;font-size:11px">≈ 平滑</button>
        <button id="btnOrsAutoWeight" type="button" class="orh-btn accent" style="height:24px;font-size:11px">✨ 自动权重</button>
        <button id="btnOrsWeldSeam" type="button" class="orh-btn" style="height:24px;font-size:11px" title="将接触焊点附近顶点权重锁死到父骨防撕裂">🔗 焊接接缝</button>
        <button id="btnOrsRemesh" type="button" class="orh-btn" style="height:24px;font-size:11px">🕸️ 重建轮廓网</button>
        <span class="orh-part-label">绑定骨(点击勾/刷)：</span>
        ${bindChips}
      `;
      box.querySelectorAll('[data-wb-mode]').forEach((b) => {
        b.addEventListener('click', () => { this.weightBrushMode = b.dataset.wbMode; this._renderContextBar(); });
      });
      this._el('btnOrsAutoWeight')?.addEventListener('click', () => {
        const curSl = this._ensureCurrentLayerMesh();
        if (curSl?.mesh) {
          this._pushUndo('自动计算权重');
          computeAutoWeightsForMesh(rig, curSl.mesh, curSl.mesh.boundBoneIds);
          saveSpineRigMemory();
          this.requestRender();
          this.showToast('已按绑定骨骼重新计算平滑自动权重');
        }
      });
      this._el('btnOrsWeldSeam')?.addEventListener('click', () => {
        const item = this._currentItem();
        const curSl = this._ensureCurrentLayerMesh();
        const weld = item ? this.anchors?.weldMap?.get(item.layer.id) : null;
        if (curSl?.mesh && this.selectedBoneId && weld) {
          this._pushUndo('焊接接缝权重');
          const cnt = weldMeshSeamToBone(rig, curSl.mesh, this.selectedBoneId, weld.weldX, weld.weldY, Math.max(70, weld.weldRadius));
          saveSpineRigMemory();
          this.requestRender();
          this.showToast(`已将接触带 ${cnt} 个网格顶点焊死到「${getBoneById(rig, this.selectedBoneId)?.name}」`);
        } else {
          this.showToast('请先选中要焊向的目标父骨');
        }
      });
      this._el('btnOrsRemesh')?.addEventListener('click', () => {
        const item = this._currentItem();
        if (!item) return;
        this._pushUndo('重建轮廓网格');
        const curSl = this._ensureCurrentLayerMesh();
        const prevBound = curSl?.mesh?.boundBoneIds || [];
        curSl.mesh = generateContourMeshForLayer(item.srcImg, this.cw, this.ch, 'high');
        if (curSl.mesh) computeAutoWeightsForMesh(rig, curSl.mesh, prevBound);
        saveSpineRigMemory();
        this._renderAllUI();
        this.requestRender();
        this.showToast(`已重建高密轮廓网格（${curSl.mesh?.verts?.length || 0} 顶点）`);
      });
      box.querySelectorAll('[data-bind-bone]').forEach((chip) => {
        chip.addEventListener('click', () => {
          const bid = chip.dataset.bindBone;
          const curSl = this._ensureCurrentLayerMesh();
          if (!curSl?.mesh) return;
          if (!curSl.mesh.boundBoneIds.includes(bid)) curSl.mesh.boundBoneIds.push(bid);
          this.selectedBoneId = bid;
          this._renderAllUI();
          this.requestRender();
        });
      });
    } else if (this.tool === 'pose') {
      box.innerHTML = `
        <button id="btnOrsResetPose" type="button" class="orh-btn" style="height:24px;font-size:11.5px">↺ 复位姿势</button>
        <button id="btnOrsMakeIKPose" type="button" class="orh-btn accent" style="height:24px;font-size:11.5px">🎯 为「${selBone?.name || '选中骨'}」建 2-Bone IK</button>
        <span style="font-size:11px;color:#94a3b8">直接拖拽黄色 IK 靶心弯曲四肢，或拖动任意骨骼旋转检验权重是否撕裂</span>
      `;
      this._el('btnOrsResetPose')?.addEventListener('click', () => { this.poseDeltas = {}; this.requestRender(); });
      this._el('btnOrsMakeIKPose')?.addEventListener('click', () => this._triggerCreateIK());
    } else {
      box.innerHTML = `
        <button id="btnOrsMakeIKCreate" type="button" class="orh-btn accent" style="height:24px;font-size:11.5px">🎯 为「${selBone?.name || '选中骨'}」建 2-Bone IK</button>
        <button id="btnOrsBindCurSlot" type="button" class="orh-btn" style="height:24px;font-size:11.5px">🕸️ 为当前层生成网格并绑定选中骨</button>
        <span style="font-size:11px;color:#94a3b8">先在右侧树选父骨，再在画布按住拖建子骨；右键回退到上一级父骨</span>
      `;
      this._el('btnOrsMakeIKCreate')?.addEventListener('click', () => this._triggerCreateIK());
      this._el('btnOrsBindCurSlot')?.addEventListener('click', () => {
        const curSl = this._ensureCurrentLayerMesh();
        if (curSl?.mesh) {
          curSl.boneId = this.selectedBoneId || 'root';
          if (!curSl.mesh.boundBoneIds.includes(curSl.boneId)) curSl.mesh.boundBoneIds.push(curSl.boneId);
          computeAutoWeightsForMesh(rig, curSl.mesh, curSl.mesh.boundBoneIds);
          saveSpineRigMemory();
          this._renderAllUI();
          this.requestRender();
          this.showToast(`已将「${curSl.name}」网格绑定至「${getBoneById(rig, curSl.boneId)?.name}」`);
        }
      });
    }
  }

  _triggerCreateIK() {
    const rig = this._rig();
    this._pushUndo('创建 IK 约束');
    const res = createIKConstraintForBone(rig, this.selectedBoneId);
    if (!res) {
      this.undoStack.pop();
      this._syncUndoButtons();
      this.showToast('请先在右侧树或画布选中一根常规骨骼（如小臂/小腿/手掌），再点创建 IK');
      return;
    }
    this.selectedBoneId = res.targetBone.id;
    this.selectedBoneIds = new Set([res.targetBone.id]);
    this.tool = 'pose';
    saveSpineRigMemory();
    this._renderAllUI();
    this.requestRender();
    this.showToast(`已创建 IK 约束「${res.ik.name}」！直接拖拽黄色 🎯 靶心即可实时测试反向动力学弯曲`);
  }

  requestRender() {
    if (!this.active || this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._renderCanvas();
      if (this.active && this.animPlaying) this.requestRender();
    });
  }

  _renderCanvas() {
    if (!this.active || !this.ctx || !this.canvas) return;
    const ctx = this.ctx;
    const rig = this._rig();
    const cw = this.cw, ch = this.ch;
    const invZ = 1 / Math.max(0.15, this.zoom);

    const timeSec = this.animPlaying ? (performance.now() - this.animT0) * 0.001 : 0;
    const useLivePose = (this.tool === 'pose') || this.animPlaying;
    const evalRes = evaluateSpineRigPose(rig, {
      poseDeltas: useLivePose ? this.poseDeltas : {},
      timeSec,
      animate: this.animPlaying,
      bodyAmp: 1.0,
      ribbonAmp: 1.0,
    });

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.viewW, this.viewH);
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, this.viewW, this.viewH);

    ctx.save();
    ctx.translate(this.viewW * 0.5 + this.panX, this.viewH * 0.5 + this.panY);
    ctx.scale(this.zoom, this.zoom);
    ctx.translate(-cw * 0.5, -ch * 0.5);

    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, cw, ch);

    // 1. 渲染角色图层（Pose / 播放态走 WebGL2 真实多骨 LBS 蒙皮实时渲染！）
    const curItem = this._currentItem();
    if (this.soloCurrentSlot && !this.animPlaying && this.tool !== 'pose') {
      if (this.origBmp && this.ghostOpacity > 0.01) {
        ctx.save();
        ctx.globalAlpha = this.ghostOpacity;
        ctx.drawImage(this.origBmp, 0, 0, cw, ch);
        ctx.restore();
      }
      if (curItem?.srcImg) {
        ctx.drawImage(curItem.srcImg, 0, 0, cw, ch);
      }
    } else {
      const flatBottomUp = flattenTree(store.project?.tree || [])
        .filter((l) => l.exists && !l.is_original && !l.default_hidden)
        .reverse();
      if (useLivePose && live2dWebGL.supported) {
        const glFrame = live2dWebGL.beginFrame(cw, ch, 1600);
        for (const l of flatBottomUp) {
          const bmp = this.engine?.bitmaps?.get(l.id)?.bitmap;
          if (!bmp) continue;
          const sl = rig.slots?.[l.id];
          if (sl?.mesh?.verts?.length && sl.mesh.triangles?.length) {
            const skinned = skinMeshToFloat32(rig, sl.mesh, evalRes.skinMats);
            live2dWebGL.drawCustomMesh({
              layerId: l.id,
              srcImg: bmp,
              verts: skinned,
              triangles: sl.mesh.triangles,
              alpha: 1.0,
              blendMode: l.blend_mode || 'normal',
              wireframe: this.tool === 'weight' && curItem?.layer?.id === l.id,
            });
          } else {
            const m = evalRes.skinMats.get(sl?.boneId || 'root') || { c: 1, s: 0, tx: 0, ty: 0 };
            const qVerts = new Float32Array([
              0 * m.c - 0 * m.s + m.tx, 0 * m.s + 0 * m.c + m.ty, 0, 0,
              cw * m.c - 0 * m.s + m.tx, cw * m.s + 0 * m.c + m.ty, 1, 0,
              0 * m.c - ch * m.s + m.tx, 0 * m.s + ch * m.c + m.ty, 0, 1,
              cw * m.c - ch * m.s + m.tx, cw * m.s + ch * m.c + m.ty, 1, 1,
            ]);
            live2dWebGL.drawCustomMesh({
              layerId: l.id,
              srcImg: bmp,
              verts: qVerts,
              triangles: [0, 1, 3, 0, 3, 2],
              alpha: 1.0,
              blendMode: l.blend_mode || 'normal',
            });
          }
        }
        if (glFrame) {
          ctx.drawImage(live2dWebGL.canvas, 0, 0, cw, ch);
        }
      } else {
        for (const l of flatBottomUp) {
          const bmp = this.engine?.bitmaps?.get(l.id)?.bitmap;
          if (!bmp) continue;
          ctx.save();
          ctx.globalCompositeOperation = BLEND_TO_GCO[l.blend_mode || 'normal'] || 'source-over';
          ctx.drawImage(bmp, 0, 0, cw, ch);
          ctx.restore();
        }
      }
    }

    // 2. 在权重模式 (W) 下，绘制 Spine 同款「彩色扇形饼图权重网格」+ 笔刷圆圈！
    const curSlot = this._currentSlot();
    if (this.tool === 'weight' && curSlot?.mesh) {
      drawSpineMeshAndPieWeights(ctx, rig, curSlot.mesh, evalRes.skinMats, invZ, {
        showPieWeights: this.showPieWeights,
        highlightBoneId: this.selectedBoneId,
      });
      if (this.cursorArt) {
        ctx.save();
        ctx.strokeStyle = this.weightBrushMode === 'sub' ? '#f43f5e' : (this.weightBrushMode === 'smooth' ? '#38bdf8' : '#34d399');
        ctx.lineWidth = 2 * invZ;
        ctx.setLineDash([5 * invZ, 4 * invZ]);
        ctx.beginPath();
        ctx.arc(this.cursorArt.x, this.cursorArt.y, this.weightBrushRadius, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 3. 绘制全部真实 Spine 骨骼（支持多选高亮 + 独显时自动淡化无关层骨骼防干扰！）
    const curSlotLid = this._currentItem()?.layer?.id || null;
    const ownedSet = this._getSlotOwnedBoneIds(curSlotLid);
    const MASTER_KEEP = new Set(['bone_body', 'bone_turn', 'bone_neck', 'bone_head', 'bone_hair_root']);
    const shouldDimOthers = this.dimOtherSlotBones && this.soloCurrentSlot && !this.animPlaying && ownedSet.size > 0;

    for (const b of rig.bones) {
      if (b.id === 'root') continue;
      const p = evalRes.pose.get(b.id) || { wx: b.x, wy: b.y, wrot: b.rot };
      const isSel = this.selectedBoneIds.has(b.id) || b.id === this.selectedBoneId;
      const isHov = b.id === this.hoveredBoneId;
      const isDimmed = shouldDimOthers && !isSel && !isHov && !ownedSet.has(b.id) && !MASTER_KEEP.has(b.id);
      ctx.save();
      if (isDimmed) ctx.globalAlpha = 0.20;
      if (b.kind === 'ik_target' || b.kind === 'ctrl' || b.length <= 1) {
        drawSpineControlIcon(ctx, p.wx, p.wy, b.color || '#facc15', invZ, { isIK: b.kind === 'ik_target', selected: isSel || isHov });
      } else {
        const rad = (p.wrot * Math.PI) / 180;
        const x1 = p.wx + Math.cos(rad) * b.length;
        const y1 = p.wy + Math.sin(rad) * b.length;
        drawSpineBoneDiamond(ctx, p.wx, p.wy, x1, y1, b.color || '#00ff07', invZ, {
          selected: isSel,
          hovered: isHov,
          isRibbon: b.kind === 'ribbon',
        });
      }
      ctx.restore();
    }

    // 4. 正在画的新骨 / 飘带曲线 / 框选多选矩形预览
    if (this.drag?.kind === 'create_normal') {
      drawSpineBoneDiamond(ctx, this.drag.x0, this.drag.y0, this.drag.x1, this.drag.y1, '#fde047', invZ, { selected: true });
    } else if (this.drag?.kind === 'create_ribbon' && this.drag.pts?.length >= 2) {
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3.5 * invZ;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(this.drag.pts[0].x, this.drag.pts[0].y);
      for (let i = 1; i < this.drag.pts.length; i++) ctx.lineTo(this.drag.pts[i].x, this.drag.pts[i].y);
      ctx.stroke();
      ctx.restore();
    } else if (this.drag?.kind === 'marquee') {
      const rx = Math.min(this.drag.x0, this.drag.x1);
      const ry = Math.min(this.drag.y0, this.drag.y1);
      const rw = Math.abs(this.drag.x1 - this.drag.x0);
      const rh = Math.abs(this.drag.y1 - this.drag.y0);
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.8 * invZ;
      ctx.setLineDash([6 * invZ, 4 * invZ]);
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }

    ctx.restore();
    this._lastEvalPose = evalRes.pose;
  }

  /**
   * 精准画布拾骨：优先命中起点圆点、尖端圆点，再命中整根骨体菱形（点骨身任意位置即刻选中！）
   */
  _hitTestBone(artX, artY) {
    const rig = this._rig();
    const pose = this._lastEvalPose;
    const hitDotR = 16 / Math.max(0.15, this.zoom);
    const hitBodyR = 14 / Math.max(0.15, this.zoom);
    const ownedSet = this._getSlotOwnedBoneIds(this._currentItem()?.layer?.id || null);

    // 第一轮：精准命中起点或尖端控制点（优先当前层归属骨）
    let bestDot = null;
    for (let i = rig.bones.length - 1; i >= 0; i--) {
      const b = rig.bones[i];
      if (b.id === 'root') continue;
      const p = pose?.get(b.id) || { wx: b.x, wy: b.y, wrot: b.rot };
      const bonus = ownedSet.has(b.id) ? 0.65 : 1.0;
      const dOrig = Math.hypot(artX - p.wx, artY - p.wy);
      if (dOrig <= hitDotR) {
        const sc = dOrig * bonus;
        if (!bestDot || sc < bestDot.score) bestDot = { bone: b, handle: 'origin', pose: p, score: sc };
      }
      if (b.length > 8) {
        const rad = (p.wrot * Math.PI) / 180;
        const tx = p.wx + Math.cos(rad) * b.length;
        const ty = p.wy + Math.sin(rad) * b.length;
        const dTip = Math.hypot(artX - tx, artY - ty);
        if (dTip <= hitDotR) {
          const sc = dTip * bonus;
          if (!bestDot || sc < bestDot.score) bestDot = { bone: b, handle: 'tip', pose: p, score: sc };
        }
      }
    }
    if (bestDot) return bestDot;

    // 第二轮：命中整根骨骼的菱形骨体线段（点骨身任意处直接选中！）
    let bestBody = null;
    for (let i = rig.bones.length - 1; i >= 0; i--) {
      const b = rig.bones[i];
      if (b.id === 'root' || b.length <= 4) continue;
      const p = pose?.get(b.id) || { wx: b.x, wy: b.y, wrot: b.rot };
      const rad = (p.wrot * Math.PI) / 180;
      const bx = p.wx + Math.cos(rad) * b.length;
      const by = p.wy + Math.sin(rad) * b.length;
      const vx = bx - p.wx, vy = by - p.wy;
      const len2 = vx * vx + vy * vy;
      const t = len2 > 1e-4 ? Math.max(0, Math.min(1, ((artX - p.wx) * vx + (artY - p.wy) * vy) / len2)) : 0;
      const dist = Math.hypot(artX - (p.wx + t * vx), artY - (p.wy + t * vy));
      if (dist <= hitBodyR) {
        const sc = dist * (ownedSet.has(b.id) ? 0.65 : 1.0);
        if (!bestBody || sc < bestBody.score) bestBody = { bone: b, handle: 'body', pose: p, score: sc };
      }
    }
    return bestBody;
  }

  _bindCanvas() {
    if (!this.canvas) return;
    window.addEventListener('resize', () => { if (this.active) this._resizeCanvas(); });

    this.canvas.addEventListener('wheel', (ev) => {
      if (!this.active) return;
      ev.preventDefault();
      if (this.tool === 'weight' && ev.altKey) {
        this.weightBrushRadius = Math.max(18, Math.min(360, Math.round(this.weightBrushRadius * (ev.deltaY < 0 ? 1.12 : 0.89))));
        this.requestRender();
        return;
      }
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
      const before = this.screenToArtwork(sx, sy);
      this.zoom = Math.max(0.08, Math.min(6.0, this.zoom * (ev.deltaY < 0 ? 1.14 : 0.88)));
      const curScrX = this.viewW * 0.5 + this.panX + (before.x - this.cw * 0.5) * this.zoom;
      const curScrY = this.viewH * 0.5 + this.panY + (before.y - this.ch * 0.5) * this.zoom;
      this.panX += (sx - curScrX);
      this.panY += (sy - curScrY);
      this.requestRender();
    }, { passive: false });

    this.canvas.addEventListener('pointerdown', (ev) => {
      if (!this.active) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
      if (ev.button === 1 || this.spaceDown) {
        this.drag = { kind: 'pan', sx, sy, px0: this.panX, py0: this.panY };
        this.canvas.setPointerCapture(ev.pointerId);
        return;
      }
      if (ev.button !== 0) return;
      this._stopAutoTimer();
      const art = this.screenToArtwork(sx, sy);
      const rig = this._rig();
      const hit = this._hitTestBone(art.x, art.y);
      const isCtrl = ev.ctrlKey || ev.metaKey;
      const isShift = ev.shiftKey;

      // 官方 Spine 通用铁律：任意工具下 Ctrl+拖空处=框选多选，Ctrl+点骨骼=加减多选！
      if (isCtrl && !hit) {
        this.drag = { kind: 'marquee', x0: art.x, y0: art.y, x1: art.x, y1: art.y, additive: true };
        this.canvas.setPointerCapture(ev.pointerId);
        this.requestRender();
        return;
      }
      if (isCtrl && hit && this.tool !== 'weight') {
        this._selectBone(hit.bone.id, { ctrl: true, shift: false, scrollTree: true });
        return;
      }

      if (this.tool === 'select') {
        if (hit) {
          if (isShift) {
            this._selectBone(hit.bone.id, { ctrl: false, shift: true, scrollTree: true });
            return;
          }
          // 若点击的骨不在已多选集合里，切为单选；若已在多选集合里，保留多选准备一起拖动！
          if (!this.selectedBoneIds.has(hit.bone.id)) {
            this._selectBone(hit.bone.id, { ctrl: false, shift: false, scrollTree: true });
          } else {
            this.selectedBoneId = hit.bone.id;
            this._renderAllUI();
          }
          const multiIds = [...this.selectedBoneIds].filter((id) => id !== 'root' && getBoneById(rig, id));
          this.drag = {
            kind: (hit.handle === 'tip' && multiIds.length <= 1) ? 'edit_tip' : (multiIds.length > 1 ? 'multi_move' : 'edit_origin'),
            boneId: hit.bone.id,
            startArtX: art.x,
            startArtY: art.y,
            moved: false,
            undoPushed: false,
            initPos: multiIds.map((id) => { const b = getBoneById(rig, id); return { id, x: b.x, y: b.y }; }),
          };
          this.canvas.setPointerCapture(ev.pointerId);
        } else {
          // V 模式下拖拽空画布 = 矩形框选多选骨骼！
          this.drag = { kind: 'marquee', x0: art.x, y0: art.y, x1: art.x, y1: art.y, additive: isShift };
          this.canvas.setPointerCapture(ev.pointerId);
        }
      } else if (this.tool === 'create_normal') {
        if (hit && ev.altKey) {
          this._pushUndo(`修改「${hit.bone.name}」起点`);
          this._selectBone(hit.bone.id, { scrollTree: true });
          this.drag = { kind: 'edit_origin', boneId: hit.bone.id, undoPushed: true };
          this.canvas.setPointerCapture(ev.pointerId);
          return;
        }
        this.drag = { kind: 'create_normal', x0: art.x, y0: art.y, x1: art.x, y1: art.y, hitBoneId: hit?.bone?.id || null, isShift };
        this.canvas.setPointerCapture(ev.pointerId);
      } else if (this.tool === 'create_ribbon') {
        this.drag = { kind: 'create_ribbon', pts: [{ x: art.x, y: art.y }], hitBoneId: hit?.bone?.id || null, isShift };
        this.canvas.setPointerCapture(ev.pointerId);
      } else if (this.tool === 'edit') {
        if (hit) {
          this._selectBone(hit.bone.id, { ctrl: false, shift: isShift, scrollTree: true });
          this.drag = {
            kind: hit.handle === 'tip' ? 'edit_tip' : 'edit_origin',
            boneId: hit.bone.id,
            startArtX: art.x,
            startArtY: art.y,
            undoPushed: false,
          };
          this.canvas.setPointerCapture(ev.pointerId);
        }
      } else if (this.tool === 'weight') {
        const sl = this._ensureCurrentLayerMesh();
        if (sl?.mesh && this.selectedBoneId) {
          this._pushUndo('笔刷绘制权重');
          paintMeshWeights(rig, sl.mesh, {
            artX: art.x, artY: art.y,
            radiusPx: this.weightBrushRadius,
            boneId: this.selectedBoneId,
            mode: this.weightBrushMode,
            strength: this.weightBrushStrength,
          });
          this.drag = { kind: 'paint_weight' };
          this.canvas.setPointerCapture(ev.pointerId);
          this.requestRender();
        }
      } else if (this.tool === 'pose') {
        if (hit) {
          this._selectBone(hit.bone.id, { ctrl: false, shift: isShift, scrollTree: true });
          const prev = this.poseDeltas[hit.bone.id] || { dx: 0, dy: 0, drot: 0 };
          this.drag = {
            kind: (hit.bone.kind === 'ik_target' || hit.bone.kind === 'ctrl' || hit.handle === 'origin') ? 'pose_translate' : 'pose_rotate',
            boneId: hit.bone.id,
            startArtX: art.x,
            startArtY: art.y,
            originX: hit.pose.wx,
            originY: hit.pose.wy,
            startAng: Math.atan2(art.y - hit.pose.wy, art.x - hit.pose.wx),
            prevDx: prev.dx || 0,
            prevDy: prev.dy || 0,
            prevRot: prev.drot || 0,
          };
          this.canvas.setPointerCapture(ev.pointerId);
        }
      }
      this.requestRender();
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      if (!this.active) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
      const art = this.screenToArtwork(sx, sy);
      this.cursorArt = art;

      if (!this.drag) {
        const hit = this._hitTestBone(art.x, art.y);
        this.hoveredBoneId = hit?.bone?.id || null;
        this.hoveredHandle = hit?.handle || null;
        this.canvas.style.cursor = this.spaceDown ? 'grab' : (this.tool === 'weight' ? 'none' : (hit ? 'pointer' : (this.tool === 'select' ? 'default' : 'crosshair')));
        this.requestRender();
        return;
      }

      const rig = this._rig();
      if (this.drag.kind === 'pan') {
        this.panX = this.drag.px0 + (sx - this.drag.sx);
        this.panY = this.drag.py0 + (sy - this.drag.sy);
      } else if (this.drag.kind === 'marquee') {
        this.drag.x1 = art.x;
        this.drag.y1 = art.y;
      } else if (this.drag.kind === 'create_normal') {
        this.drag.x1 = art.x;
        this.drag.y1 = art.y;
      } else if (this.drag.kind === 'create_ribbon') {
        const last = this.drag.pts[this.drag.pts.length - 1];
        if (Math.hypot(art.x - last.x, art.y - last.y) >= 8) this.drag.pts.push({ x: art.x, y: art.y });
      } else if (this.drag.kind === 'edit_origin') {
        if (this.drag.startArtX == null || Math.hypot(art.x - this.drag.startArtX, art.y - this.drag.startArtY) >= 4) {
          if (!this.drag.undoPushed) { this._pushUndo('移动骨骼起点'); this.drag.undoPushed = true; }
          this.drag.moved = true;
          moveBoneOrigin(rig, this.drag.boneId, art.x, art.y, { compensate: this.compensate });
        }
      } else if (this.drag.kind === 'edit_tip') {
        if (this.drag.startArtX == null || Math.hypot(art.x - this.drag.startArtX, art.y - this.drag.startArtY) >= 4) {
          if (!this.drag.undoPushed) { this._pushUndo('调整骨骼长度与角度'); this.drag.undoPushed = true; }
          this.drag.moved = true;
          moveBoneTip(rig, this.drag.boneId, art.x, art.y);
        }
      } else if (this.drag.kind === 'multi_move') {
        const dx = art.x - this.drag.startArtX;
        const dy = art.y - this.drag.startArtY;
        if (Math.hypot(dx, dy) >= 4) {
          if (!this.drag.undoPushed) { this._pushUndo(`平移 ${this.drag.initPos.length} 根骨骼`); this.drag.undoPushed = true; }
          this.drag.moved = true;
          for (const it of this.drag.initPos) {
            const b = getBoneById(rig, it.id);
            if (b) { b.x = it.x + dx; b.y = it.y + dy; }
          }
        }
      } else if (this.drag.kind === 'paint_weight') {
        const sl = this._currentSlot();
        if (sl?.mesh && this.selectedBoneId) {
          paintMeshWeights(rig, sl.mesh, {
            artX: art.x, artY: art.y,
            radiusPx: this.weightBrushRadius,
            boneId: this.selectedBoneId,
            mode: this.weightBrushMode,
            strength: this.weightBrushStrength,
          });
        }
      } else if (this.drag.kind === 'pose_translate') {
        const prev = this.poseDeltas[this.drag.boneId] || { dx: 0, dy: 0, drot: 0 };
        this.poseDeltas[this.drag.boneId] = {
          ...prev,
          dx: this.drag.prevDx + (art.x - this.drag.startArtX),
          dy: this.drag.prevDy + (art.y - this.drag.startArtY),
        };
      } else if (this.drag.kind === 'pose_rotate') {
        const ang = Math.atan2(art.y - this.drag.originY, art.x - this.drag.originX);
        const degDelta = ((ang - this.drag.startAng) * 180) / Math.PI;
        const prev = this.poseDeltas[this.drag.boneId] || { dx: 0, dy: 0, drot: 0 };
        this.poseDeltas[this.drag.boneId] = { ...prev, drot: this.drag.prevRot + degDelta };
      }
      this.requestRender();
    });

    const endDrag = (ev) => {
      if (!this.drag) return;
      const fin = this.drag;
      this.drag = null;
      try { this.canvas.releasePointerCapture(ev.pointerId); } catch {}
      const rig = this._rig();

      if (fin.kind === 'marquee') {
        const minX = Math.min(fin.x0, fin.x1);
        const maxX = Math.max(fin.x0, fin.x1);
        const minY = Math.min(fin.y0, fin.y1);
        const maxY = Math.max(fin.y0, fin.y1);
        if (Math.hypot(maxX - minX, maxY - minY) >= 8) {
          const hitIds = [];
          for (const b of rig.bones) {
            if (b.id === 'root') continue;
            const p = this._lastEvalPose?.get(b.id) || { wx: b.x, wy: b.y, wrot: b.rot };
            const rad = ((p.wrot || 0) * Math.PI) / 180;
            const mx = p.wx + Math.cos(rad) * (b.length || 0) * 0.5;
            const my = p.wy + Math.sin(rad) * (b.length || 0) * 0.5;
            const inBox = (px, py) => px >= minX && px <= maxX && py >= minY && py <= maxY;
            if (inBox(p.wx, p.wy) || inBox(mx, my)) hitIds.push(b.id);
          }
          if (!fin.additive) this.selectedBoneIds.clear();
          else this.selectedBoneIds.delete('root');
          for (const id of hitIds) this.selectedBoneIds.add(id);
          if (!this.selectedBoneIds.size) this.selectedBoneIds.add('root');
          this.selectedBoneId = [...this.selectedBoneIds][this.selectedBoneIds.length - 1];
          this._renderAllUI();
          if (hitIds.length) {
            this._scrollTreeToBone(hitIds[0]);
            this.showToast(`已框选 ${this.selectedBoneIds.size} 根骨骼（支持 Del 批量删 / 批量 Bind / 拖放改父骨）`);
          }
        } else if (!fin.additive) {
          // 单击画布空处：回到 root
          this.selectedBoneId = 'root';
          this.selectedBoneIds = new Set(['root']);
          this._renderAllUI();
        }
      } else if (fin.kind === 'create_normal') {
        const dist = Math.hypot(fin.x1 - fin.x0, fin.y1 - fin.y0);
        if (dist >= 14) {
          this._pushUndo('新建常规长骨');
          const par = getBoneById(rig, this.selectedBoneId);
          const col = par && par.id !== 'root' ? par.color : BONE_PALETTE[rig.bones.length % BONE_PALETTE.length];
          const nb = addNormalBone(rig, {
            parentId: this.selectedBoneId || 'root',
            name: `骨骼_${rig.bones.length}`,
            x0: fin.x0, y0: fin.y0, x1: fin.x1, y1: fin.y1,
            color: col,
            kind: 'normal',
          });
          this.selectedBoneId = nb.id;
          this.selectedBoneIds = new Set([nb.id]);
          saveSpineRigMemory();
          this._renderAllUI();
          this._scrollTreeToBone(nb.id);
          this.showToast(`已创建常规骨「${nb.name}」（父骨：${par?.name || 'root'}）· 继续拖串联，右键回父骨`);
        } else if (fin.hitBoneId) {
          // 在 C 模式下轻点画布上的骨骼 = 立刻选中它为新父骨！
          this._selectBone(fin.hitBoneId, { shift: fin.isShift, scrollTree: true });
        }
      } else if (fin.kind === 'create_ribbon') {
        const span = fin.pts.length >= 2 ? Math.hypot(fin.pts[fin.pts.length - 1].x - fin.pts[0].x, fin.pts[fin.pts.length - 1].y - fin.pts[0].y) : 0;
        if (fin.pts.length >= 2 && span >= 16) {
          this._pushUndo('新建递减飘带物理链');
          const item = this._currentItem();
          const col = BONE_PALETTE[(rig.bones.length + 1) % BONE_PALETTE.length];
          const created = addTaperedRibbonChain(rig, {
            parentId: this.selectedBoneId || 'root',
            prefix: item ? `${item.layer.id}_飘带` : '飘带',
            strokePtsPx: fin.pts,
            count: this.ribbonSegCount,
            taperRatio: this.ribbonTaper,
            color: col,
          });
          if (created.length) {
            for (const cb of created) if (item) cb.autoLayerId = item.layer.id;
            const sl = this._ensureCurrentLayerMesh();
            if (sl?.mesh) {
              const parId = this.selectedBoneId || 'root';
              sl.boneId = created[0].id;
              const newIds = [parId, ...created.map((b) => b.id)];
              for (const id of newIds) if (!sl.mesh.boundBoneIds.includes(id)) sl.mesh.boundBoneIds.push(id);
              computeAutoWeightsForMesh(rig, sl.mesh, sl.mesh.boundBoneIds);
            }
            this.selectedBoneId = created[0].id;
            this.selectedBoneIds = new Set(created.map((b) => b.id));
            saveSpineRigMemory();
            this._renderAllUI();
            this._scrollTreeToBone(created[0].id);
            this.showToast(`已创建 ${created.length} 节递减飘带物理链（第1根最长不动 → 发梢最短最飘）`);
          }
        } else if (fin.hitBoneId) {
          this._selectBone(fin.hitBoneId, { shift: fin.isShift, scrollTree: true });
        }
      } else if (fin.kind === 'edit_origin' || fin.kind === 'edit_tip' || fin.kind === 'multi_move' || fin.kind === 'paint_weight') {
        if (fin.moved || fin.kind === 'paint_weight') {
          saveSpineRigMemory();
          this._renderSpineBoneTree();
        }
      }
      this.requestRender();
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);

    this.canvas.addEventListener('contextmenu', (ev) => {
      if (!this.active) return;
      ev.preventDefault();
      // 右键快捷回退到当前骨的父骨（Spine 建分支神技！）
      const cur = getBoneById(this._rig(), this.selectedBoneId);
      if (cur && cur.parent) {
        this.selectedBoneId = cur.parent;
        this._renderAllUI();
        this.requestRender();
        this.showToast(`已回退父骨至「${getBoneById(this._rig(), this.selectedBoneId)?.name}」，可直接拉新分支`);
      }
    });
  }

  _bindDom() {
    document.querySelectorAll('[data-spine-tool]').forEach((btn) => {
      btn.addEventListener('click', () => this._setTool(btn.dataset.spineTool));
    });
    this._el('btnOrsUndo')?.addEventListener('click', () => this._undo());
    this._el('btnOrsRedo')?.addEventListener('click', () => this._redo());
    const jumpSlot = (nextIdx) => {
      this._stopAutoTimer();
      this.index = Math.max(0, Math.min(this.queue.length - 1, nextIdx));
      const curIt = this._currentItem();
      const rig = this._rig();
      if (curIt && rig.slots?.[curIt.layer.id]?.boneId) {
        this.selectedBoneId = rig.slots[curIt.layer.id].boneId;
        this.selectedBoneIds = new Set([this.selectedBoneId]);
      }
      this._renderAllUI();
      if (curIt) this._scrollTreeToSlot(curIt.layer.id);
      this.requestRender();
    };
    this._el('btnOrsPrev')?.addEventListener('click', () => jumpSlot(this.index - 1));
    this._el('btnOrsNext')?.addEventListener('click', () => jumpSlot(this.index + 1));
    this._el('btnOrsAutoPlay')?.addEventListener('click', () => {
      if (this.autoPlaying) {
        this._stopAutoTimer();
        this.showToast('已暂停自动建骨，随时可切 V/C/B/E/W 修改当前层，改完再点继续');
      } else {
        this._pushUndo('剥洋葱自动建骨');
        this.soloCurrentSlot = true;
        this.animPlaying = false;
        this.autoPlaying = true;
        this._syncToolbar();
        this._stepAutoBuild();
      }
    });
    this._el('orsSpeedSel')?.addEventListener('change', (e) => { this.autoDelayMs = Math.max(360, Number(e.target.value || 950)); });
    this._el('btnOrsAutoLayer')?.addEventListener('click', () => {
      this._stopAutoTimer();
      const item = this._currentItem();
      if (!item) return;
      this._pushUndo(`自动建骨 ${item.layer.id}`);
      const sl = autoBuildSpineRigForLayer(this._rig(), item, this.anchors, this.cw, this.ch);
      if (sl?.boneId) {
        this.selectedBoneId = sl.boneId;
        this.selectedBoneIds = new Set([sl.boneId]);
      }
      saveSpineRigMemory();
      this._renderAllUI();
      this._scrollTreeToSlot(item.layer.id);
      this.requestRender();
      this.showToast(`已为「${item.layer.name}」生成轮廓网格与垂直分缕 Spine 骨骼`);
    });
    this._el('btnOrsPlayDemo')?.addEventListener('click', () => {
      this._stopAutoTimer();
      this.animPlaying = !this.animPlaying;
      if (this.animPlaying) {
        this.soloCurrentSlot = false;
        this.animT0 = performance.now();
      }
      this._syncToolbar();
      this.requestRender();
    });
    this._el('btnOrsClearAll')?.addEventListener('click', () => {
      this._stopAutoTimer();
      this._pushUndo('清空全部骨架');
      this.animPlaying = false;
      this.poseDeltas = {};
      store.spineRig = createEmptySpineRig(this.cw, this.ch);
      this.selectedBoneId = 'root';
      this.selectedBoneIds = new Set(['root']);
      this.index = 0;
      saveSpineRigMemory();
      this._renderAllUI();
      this.requestRender();
      this.showToast('已一键清空全部骨骼、网格、权重与 IK 约束（Ctrl+Z 可恢复）！');
    });
    this._el('btnOrsToggleLinks')?.addEventListener('click', () => {
      this.soloCurrentSlot = !this.soloCurrentSlot;
      this._syncToolbar();
      this.requestRender();
    });
    this._el('btnOrsFitView')?.addEventListener('click', () => this.fitView());
    this._el('orsSoloBonesChk')?.addEventListener('change', (e) => {
      this.dimOtherSlotBones = Boolean(e.target.checked);
      this.requestRender();
    });
    this._el('orsGhostSlider')?.addEventListener('input', (e) => {
      this.ghostOpacity = Math.max(0, Math.min(0.8, Number(e.target.value || 22) / 100));
      if (this._el('orsGhostVal')) this._el('orsGhostVal').textContent = `${Math.round(this.ghostOpacity * 100)}%`;
      this.requestRender();
    });
    this._el('btnOrsApplyPlay')?.addEventListener('click', () => this.close({ applyAndPlay: true }));
    this._el('btnOrsApplyPlayTop')?.addEventListener('click', () => this.close({ applyAndPlay: true }));
    this._el('btnOrsExit')?.addEventListener('click', () => this.close({ applyAndPlay: false }));
  }

  _bindKeys() {
    window.addEventListener('keydown', (ev) => {
      if (!this.active) return;
      const tag = (ev.target?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const k = ev.key.toLowerCase();
      if (ev.ctrlKey || ev.metaKey) {
        if (k === 'z' && !ev.shiftKey) { ev.preventDefault(); this._undo(); return; }
        if (k === 'y' || (k === 'z' && ev.shiftKey)) { ev.preventDefault(); this._redo(); return; }
        if (k === 'a') {
          ev.preventDefault();
          const allIds = this._rig().bones.filter((b) => b.id !== 'root').map((b) => b.id);
          if (allIds.length) {
            this.selectedBoneIds = new Set(allIds);
            this.selectedBoneId = allIds[0];
            this._renderAllUI();
            this.requestRender();
            this.showToast(`已全选 ${allIds.length} 根骨骼`);
          }
          return;
        }
        return;
      }
      if (ev.code === 'Space') { this.spaceDown = true; ev.preventDefault(); return; }
      if (k === 'v') this._setTool('select');
      else if (k === 'c') this._setTool('create_normal');
      else if (k === 'b') this._setTool('create_ribbon');
      else if (k === 'e') this._setTool('edit');
      else if (k === 'w') this._setTool('weight');
      else if (k === 'r') this._setTool('pose');
      else if (ev.key === 'Escape') this.close({ applyAndPlay: false });
      else if (ev.key === 'Delete' || ev.key === 'Backspace') {
        ev.preventDefault();
        this._deleteSelectedBones();
      }
    });
    window.addEventListener('keyup', (ev) => {
      if (ev.code === 'Space') this.spaceDown = false;
    });
  }
}
