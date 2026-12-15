/**
 * LayerCraft Studio · TapNow 风格「前置」真无限节点画布（原地扩图 / 原地棋盘格涂抹重绘 / 拖拽连线 / 无上限缩放）
 *
 * 严格遵循 TapNow 无限画布交互哲学（彻底告别弹窗遮挡！）：
 *  1. 单一统一无限点阵画布（5% ~ 3200% 无上限鼠标中心滚轮缩放 + 左键拖空白/中键/空格平移）；
 *  2. 万物皆节点、原地直接编辑：
 *     - 点「扩图」：该节点卡片在画布**原地**直接展开黑边白角扩图框，选择 16:9/9:16 等比例时严格锁定比例，
 *       拖四角/四边按比例伸缩，拖中间原画调构图，同时滚轮可随时自由缩放看全局或细节；
 *     - 点「重绘」：该节点卡片在画布**原地**直接变成高清棋盘格涂抹蒙版画布（自动聚焦），滚轮可放大到 800%+
 *       精涂脸部五官与手指，中键/空格平移，其他分支卡片仍在周围清晰可见；
 *  3. 真正可拖拽连线：按住任意节点右侧 `+` 锚点往外拉出实时贝塞尔曲线，松开即弹出快捷创建菜单；
 *  4. 3 种零门槛新建/导图入口：右键画布空白处 / 双击空白处 / 左侧悬浮极简工具条 / 直接拖图 / Ctrl+V 贴图；
 *  5. 非阻塞生成占位卡：点击生成立刻沿连线长出「生成中...」流光卡片，不卡画布、失败直接卡内展示原因与重试。
 */

const RATIO_VALUES = {
  '1:1': 1,
  '4:3': 4 / 3,
  '3:4': 3 / 4,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '21:9': 21 / 9,
};

const ENGINE_OPTIONS = [
  { value: 'current', label: '当前已配 API（推荐）' },
  { value: 'banana3', label: 'Banana3 / Gemini 生图' },
  { value: 'gpt', label: 'GPT Image (需中转支持)' },
  { value: 'comfyui', label: '本地 ComfyUI (8188)' },
  { value: 'local', label: '本地极速（免 API）' },
];

const CARD_BASE_W = 300;
const CARD_MIN_H = 150;
const CARD_MAX_H = 400;
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 32.0; // 无上限级细节缩放（最高 3200%，看清每根发丝像素）

function calcCardSize(node) {
  const nw = Math.max(1, Number(node.width) || 1920);
  const nh = Math.max(1, Number(node.height) || 1080);
  const ar = nw / nh;
  let w = CARD_BASE_W;
  let h = Math.round(w / ar);
  if (h > CARD_MAX_H) {
    h = CARD_MAX_H;
    w = Math.round(h * ar);
  } else if (h < CARD_MIN_H) {
    h = CARD_MIN_H;
    w = Math.min(480, Math.round(h * ar));
  }
  return { w, h };
}

export class PrepBoardController {
  constructor({ rootEl, api, showToast, getSplitLayerCount, onPromotedToL00, onEnterSplit }) {
    this.root = rootEl;
    this.api = api;
    this.showToast = showToast;
    this.getSplitLayerCount = getSplitLayerCount;
    this.onPromotedToL00 = onPromotedToL00;
    this.onEnterSplit = onEnterSplit;

    this.projectId = null;
    this.board = { nodes: [] };
    this.pendingJobs = []; // { id, parent_id, title, x, y, width, height, status:'running'|'error', error:'', retryPayload }
    this.backupsCount = 0;
    this.hasApi = false;
    this.hasRealesrgan = false;

    this.selectedId = 'root';
    this.zoom = 1.0;
    this.panX = 80;
    this.panY = 80;
    this.spaceDown = false;

    // 当前原地编辑模式：null | 'outpaint' | 'edit' | 'upscale' | 'text2img'
    this.mode = null;
    this.modeNodeId = null;
    this.engineChoice = localStorage.getItem('lc_prep_engine') || 'current';
    this.comfyUrl = localStorage.getItem('lc_prep_comfy_url') || 'http://127.0.0.1:8188';
    this.comfyWorkflowText = localStorage.getItem('lc_prep_comfy_wf') || '';

    // 原地扩图状态（相对原图宽高的外扩比例）
    this.outpaint = {
      ratio: '16:9',
      padL: 0.16,
      padR: 0.16,
      padT: 0.16,
      padB: 0.16,
      prompt: '',
    };

    // 原地棋盘格涂抹重绘状态
    this.inpaint = {
      tool: 'brush', // 'brush' | 'rect' | 'eraser'
      brushSize: 42,
      prompt: '',
      maskCanvas: null,
      maskCtx: null,
      previewCanvas: null,
      previewCtx: null,
      srcImg: null,
      undoStack: [],
      hasMask: false,
      drawing: false,
      rectStart: null,
      lastPt: null,
    };

    this.upscale = { scale: 2, maxSide: 4096, sharpness: 0.75 };

    this._drag = null; // pan | node | wire | op_handle
    this._wirePreview = null; // { fromId, x1, y1, x2, y2 }
    this._ctxWorldPos = null;
    this._pendingDropPos = null;
    this._saveLayoutTimer = 0;
    this._imgCacheBust = Date.now();
    this._built = false;
  }

  _ensureDom() {
    if (this._built || !this.root) return;
    this._built = true;
    this.root.innerHTML = `
      <div class="prep-topbar">
        <div class="prep-top-left">
          <span class="prep-badge">原画工作台</span>
          <span id="prepStatusInfo" class="prep-status-text">右键画布/拖右侧 + 连线新建节点 · 滚轮无上限缩放 · 点卡片原地扩图/重绘/超分</span>
        </div>
        <div class="prep-top-right">
          <label class="btn prep-upload-btn" title="导入本地图片作为画布新节点（也支持右键画布 / 直接拖入 / Ctrl+V 贴图）">
            <span>+ 导入图片</span>
            <input id="prepUploadNodeInput" type="file" accept="image/*" hidden />
          </label>
          <button id="prepBtnComfyCfg" type="button" class="btn" title="配置本地 ComfyUI 地址与自定义 API 工作流 JSON">ComfyUI</button>
          <button id="prepBtnUndoL00" type="button" class="btn" disabled title="撤回 L00 原画至上一次设为终稿前的版本">↩ 撤回 L00</button>
          <button id="prepBtnGoSplit" type="button" class="btn primary" title="锁定当前 L00 终稿并进入「拆层」工作区">进入「拆层」 →</button>
        </div>
      </div>

      <div id="prepStage" class="prep-stage">
        <!-- TapNow 左侧悬浮快捷工具条（零门槛一键导图/生图/扩图/重绘/超分） -->
        <div class="prep-left-rail" aria-label="画布快捷工具">
          <button type="button" class="prep-rail-btn" data-prail="upload" title="导入本地图片到画布（或拖入 / Ctrl+V）">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
            <span>导图</span>
          </button>
          <button type="button" class="prep-rail-btn" data-prail="text2img" title="新建 AI 文生图节点 (Banana3 / GPT)">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.9 5.8L20 10.7l-5 3.6 1.9 5.7L12 16.5 7.1 20l1.9-5.7-5-3.6 6.1-1.9z"/></svg>
            <span>生图</span>
          </button>
          <span class="prep-rail-sep"></span>
          <button type="button" class="prep-rail-btn" data-prail="outpaint" title="对当前选中卡片原地扩图（锁定 16:9 等比例）">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
            <span>扩图</span>
          </button>
          <button type="button" class="prep-rail-btn" data-prail="edit" title="对当前选中卡片原地涂抹重绘">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.37 2.63 14 7l-1.59-1.59a2 2 0 0 0-2.82 0L8 7l9 9 1.59-1.59a2 2 0 0 0 0-2.82L17 10l4.37-4.37a2.12 2.12 0 1 0-3-3Z"/><path d="M9 8c-2 3-4 3.5-7 4l8 10c2-1 6-5 6-7"/></svg>
            <span>重绘</span>
          </button>
          <button type="button" class="prep-rail-btn" data-prail="upscale" title="对当前选中卡片高清超分">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
            <span>超分</span>
          </button>
          <span class="prep-rail-sep"></span>
          <button type="button" class="prep-rail-btn" data-prail="fit" title="画布适配居中">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
            <span>适配</span>
          </button>
        </div>

        <!-- 醒目模式顶部退出浮条（进入扩图/重绘/超分/生图时必现，绝不隐身！） -->
        <div id="prepModeBanner" class="prep-mode-banner" hidden></div>

        <div id="prepWorld" class="prep-world">
          <svg id="prepLinksSvg" class="prep-links-svg"></svg>
          <div id="prepNodesLayer" class="prep-nodes-layer"></div>
        </div>

        <!-- 选中卡片悬浮药丸工具条（TapNow 同款，无编辑模式时自动跟在卡片正上方） -->
        <div id="prepCardPill" class="prep-card-pill" hidden>
          <button type="button" data-pact="outpaint" title="原地拖拽扩图框（可锁定 16:9 / 9:16 等比例）">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
            <span>扩图</span>
          </button>
          <button type="button" data-pact="edit" title="原地涂抹棋盘格蒙版局部重绘（滚轮可无限放大修脸修手）">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.37 2.63 14 7l-1.59-1.59a2 2 0 0 0-2.82 0L8 7l9 9 1.59-1.59a2 2 0 0 0 0-2.82L17 10l4.37-4.37a2.12 2.12 0 1 0-3-3Z"/><path d="M9 8c-2 3-4 3.5-7 4l8 10c2-1 6-5 6-7"/></svg>
            <span>重绘</span>
          </button>
          <button type="button" data-pact="upscale" title="2× / 4× 高清超分（本地精锐 / Real-ESRGAN / AI / ComfyUI）">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
            <span>超分</span>
          </button>
          <span class="prep-pill-sep"></span>
          <button type="button" class="is-promote" data-pact="promote" title="锁定为工程 L00 原画终稿（自动备份旧版）">
            <span>✓ 设为终稿</span>
          </button>
          <button type="button" data-pact="download" title="下载此节点图片 PNG">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </button>
          <button type="button" class="is-del" data-pact="delete" title="删除此分支节点">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
          </button>
        </div>

        <!-- 底部悬浮参数胶囊（扩图 / 重绘 / 超分 / 生图共用，带醒目红色退出钮） -->
        <div id="prepBottomDock" class="prep-bottom-dock" hidden></div>

        <!-- 左下角缩放条（无上限级缩放 + 适配居中） -->
        <div class="prep-zoom-pill">
          <button id="prepBtnZoomOut" type="button" title="缩小">−</button>
          <span id="prepZoomVal" class="mono-val">100%</span>
          <button id="prepBtnZoomIn" type="button" title="放大（无上限细节缩放）">+</button>
          <button id="prepBtnZoomFit" type="button" title="适配全部节点居中">适配</button>
          <button id="prepBtnZoomFocus" type="button" title="放大聚焦当前选中卡片">聚焦卡片</button>
        </div>

        <!-- 本地 ComfyUI 配置浮层 -->
        <div id="prepComfyPopover" class="prep-comfy-pop" hidden>
          <div class="prep-comfy-head">
            <strong>本地 ComfyUI 连接配置</strong>
            <button id="prepComfyClose" type="button" class="btn" style="height:22px;padding:0 7px">✕</button>
          </div>
          <label class="prep-field-lbl">ComfyUI 服务地址</label>
          <input id="prepComfyUrlInput" class="form-input" type="text" placeholder="http://127.0.0.1:8188" />
          <label class="prep-field-lbl" style="margin-top:8px">自定义 API 工作流 JSON（选填 · 扩图/重绘用，超分免填）</label>
          <textarea id="prepComfyWfInput" class="prep-comfy-ta" placeholder="从 ComfyUI「保存 (API 格式)」粘贴 JSON，把图片名写为 {{INPUT_IMAGE}}，蒙版写为 {{MASK_IMAGE}}，提示词写为 {{PROMPT}}"></textarea>
          <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px">
            <button id="prepComfySave" type="button" class="btn primary" style="height:28px;padding:0 12px">保存配置</button>
          </div>
        </div>

        <!-- 右键 / 双击 / 拖线松开 统一新建菜单（TapNow 同款！） -->
        <div id="prepCtxMenu" class="prep-ctx-menu" hidden>
          <div id="prepCtxHeader" class="prep-ctx-head">画布快捷菜单</div>
          <button type="button" class="prep-ctx-item" data-pctx="upload"><span>🖼️ 导入本地图片到此处</span><span class="prep-ctx-sub">拖入 / Ctrl+V</span></button>
          <button type="button" class="prep-ctx-item" data-pctx="text2img"><span>✨ 新建 AI 生图节点</span><span class="prep-ctx-sub">Banana3 / GPT</span></button>
          <div class="prep-ctx-sep"></div>
          <button type="button" class="prep-ctx-item" data-pctx="outpaint"><span>📐 原地扩图（锁定比例）</span><span class="prep-ctx-sub">基于选中卡</span></button>
          <button type="button" class="prep-ctx-item" data-pctx="edit"><span>🎨 原地涂抹重绘</span><span class="prep-ctx-sub">棋盘格蒙版</span></button>
          <button type="button" class="prep-ctx-item" data-pctx="upscale"><span>🔍 高清超分</span><span class="prep-ctx-sub">2× / 4×</span></button>
          <div class="prep-ctx-sep"></div>
          <button type="button" class="prep-ctx-item" data-pctx="fit"><span>🎯 画布适配居中</span></button>
        </div>
      </div>
    `;

    this._bindStageEvents();
  }

  _bindStageEvents() {
    const stage = this.root.querySelector('#prepStage');
    const pill = this.root.querySelector('#prepCardPill');
    const ctxMenu = this.root.querySelector('#prepCtxMenu');
    const closeCtx = () => {
      if (ctxMenu) ctxMenu.hidden = true;
      if (this._wirePreview) {
        this._wirePreview = null;
        this._renderLinksOnly();
      }
    };

    const openCtxAt = (clientX, clientY, worldPos, title = '画布快捷菜单') => {
      this._ctxWorldPos = worldPos;
      const head = ctxMenu.querySelector('#prepCtxHeader');
      if (head) head.textContent = title;
      ctxMenu.hidden = false;
      const mw = 236;
      const mh = 250;
      ctxMenu.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 12, clientX))}px`;
      ctxMenu.style.top = `${Math.max(8, Math.min(window.innerHeight - mh - 12, clientY))}px`;
    };

    const screenToWorld = (clientX, clientY) => {
      const rect = stage.getBoundingClientRect();
      return {
        x: Math.round((clientX - rect.left - this.panX) / this.zoom),
        y: Math.round((clientY - rect.top - this.panY) / this.zoom),
      };
    };

    // 1. 顶栏与左侧快捷工具条
    const triggerUpload = (pos = null) => {
      this._pendingDropPos = pos;
      this.root.querySelector('#prepUploadNodeInput')?.click();
    };

    this.root.querySelector('#prepUploadNodeInput').onchange = async (ev) => {
      const f = ev.target.files?.[0];
      ev.target.value = '';
      if (!f || !this.projectId) return;
      const pos = this._pendingDropPos;
      this._pendingDropPos = null;
      try {
        const res = await this.api.prepUploadNode(
          this.projectId,
          f,
          pos?.standalone ? '' : (pos?.parentId || this.selectedId || 'root'),
          pos
        );
        this.board = res.board;
        this.selectedId = res.node.id;
        this._imgCacheBust = Date.now();
        this.render();
        this.showToast(`已导入图片节点「${res.node.title}」`);
      } catch (e) {
        this.showToast(`导入节点失败：${e.message}`);
      }
    };

    this.root.querySelector('.prep-left-rail').addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-prail]');
      if (!btn) return;
      const act = btn.dataset.prail;
      if (act === 'upload') triggerUpload({ standalone: true });
      else if (act === 'text2img') this.openText2ImgMode(null);
      else if (act === 'outpaint' && this.selectedId) this.openOutpaintMode(this.selectedId);
      else if (act === 'edit' && this.selectedId) this.openInpaintMode(this.selectedId);
      else if (act === 'upscale' && this.selectedId) this.openUpscaleMode(this.selectedId);
      else if (act === 'fit') this.fitView();
    });

    // 拖放图片到画布任意坐标自动建节点
    stage.addEventListener('dragover', (ev) => { ev.preventDefault(); });
    stage.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      const f = ev.dataTransfer?.files?.[0];
      if (!f || !f.type.startsWith('image/') || !this.projectId) return;
      const wpt = screenToWorld(ev.clientX, ev.clientY);
      try {
        const res = await this.api.prepUploadNode(this.projectId, f, '', { x: wpt.x - 140, y: wpt.y - 90, standalone: true });
        this.board = res.board;
        this.selectedId = res.node.id;
        this._imgCacheBust = Date.now();
        this.render();
        this.showToast(`已拖入图片节点「${res.node.title}」`);
      } catch (e) {
        this.showToast(`拖入失败：${e.message}`);
      }
    });

    // 右键画布 / 节点弹出 TapNow 菜单
    stage.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      if (this.mode === 'edit' || this.mode === 'outpaint') return;
      const cardEl = ev.target.closest('.prep-node-card');
      if (cardEl?.dataset?.nodeId) {
        this.selectedId = cardEl.dataset.nodeId;
        this.root.querySelectorAll('.prep-node-card').forEach((el) => el.classList.toggle('is-selected', el.dataset.nodeId === this.selectedId));
        this._positionCardPill();
      }
      const wpt = screenToWorld(ev.clientX, ev.clientY);
      openCtxAt(ev.clientX, ev.clientY, { ...wpt, standalone: !cardEl, parentId: cardEl?.dataset?.nodeId || this.selectedId }, cardEl ? '当前卡片操作' : '在画布此处新建节点');
    });

    // 双击画布空白处同样呼出 TapNow 快捷建节点菜单！
    stage.addEventListener('dblclick', (ev) => {
      if (this.mode) return;
      if (ev.target.closest('.prep-node-card, .prep-card-pill, .prep-bottom-dock, .prep-zoom-pill, .prep-left-rail, .prep-comfy-pop, .prep-ctx-menu')) return;
      const wpt = screenToWorld(ev.clientX, ev.clientY);
      openCtxAt(ev.clientX, ev.clientY, { ...wpt, standalone: true }, '在画布此处新建节点');
    });

    ctxMenu.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-pctx]');
      if (!btn) return;
      const act = btn.dataset.pctx;
      const pos = this._ctxWorldPos;
      closeCtx();
      if (act === 'upload') {
        triggerUpload(pos);
      } else if (act === 'text2img') {
        this.openText2ImgMode(pos);
      } else if (act === 'outpaint') {
        this.openOutpaintMode(pos?.parentId || this.selectedId || 'root');
      } else if (act === 'edit') {
        this.openInpaintMode(pos?.parentId || this.selectedId || 'root');
      } else if (act === 'upscale') {
        this.openUpscaleMode(pos?.parentId || this.selectedId || 'root');
      } else if (act === 'fit') {
        this.fitView();
      }
    });

    window.addEventListener('pointerdown', (ev) => {
      if (!ctxMenu.hidden && !ev.target.closest('#prepCtxMenu')) closeCtx();
    });

    // 空格键按住平移（任何模式下都生效：浏览节点 / 扩图 / 涂抹重绘中按住空格都能丝滑平移画布！）
    window.addEventListener('keydown', (ev) => {
      if (document.body.dataset.ws !== 'prep') return;
      if (ev.code === 'Space' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
        this.spaceDown = true;
        stage.classList.add('is-space-pan');
      }
    });
    window.addEventListener('keyup', (ev) => {
      if (ev.code === 'Space') {
        this.spaceDown = false;
        stage.classList.remove('is-space-pan');
      }
    });

    // Ctrl+V 直接把剪贴板里的图片贴到无限画布上建节点
    window.addEventListener('paste', async (ev) => {
      if (document.body.dataset.ws !== 'prep' || !this.projectId) return;
      if (ev.target && ['INPUT', 'TEXTAREA'].includes(ev.target.tagName)) return;
      const items = ev.clipboardData?.items || [];
      for (const it of items) {
        if (it.type && it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) {
            ev.preventDefault();
            try {
              const res = await this.api.prepUploadNode(this.projectId, f, '', { standalone: true });
              this.board = res.board;
              this.selectedId = res.node.id;
              this._imgCacheBust = Date.now();
              this.render();
              this.showToast(`已从剪贴板粘贴图片节点「${res.node.title}」`);
            } catch (e) {
              this.showToast(`粘贴失败：${e.message}`);
            }
          }
          break;
        }
      }
    });

    // ComfyUI 浮层
    const comfyPop = this.root.querySelector('#prepComfyPopover');
    this.root.querySelector('#prepBtnComfyCfg').onclick = () => {
      this.root.querySelector('#prepComfyUrlInput').value = this.comfyUrl;
      this.root.querySelector('#prepComfyWfInput').value = this.comfyWorkflowText;
      comfyPop.hidden = !comfyPop.hidden;
    };
    this.root.querySelector('#prepComfyClose').onclick = () => { comfyPop.hidden = true; };
    this.root.querySelector('#prepComfySave').onclick = () => {
      this.comfyUrl = (this.root.querySelector('#prepComfyUrlInput').value || 'http://127.0.0.1:8188').trim();
      this.comfyWorkflowText = (this.root.querySelector('#prepComfyWfInput').value || '').trim();
      localStorage.setItem('lc_prep_comfy_url', this.comfyUrl);
      localStorage.setItem('lc_prep_comfy_wf', this.comfyWorkflowText);
      comfyPop.hidden = true;
      this.showToast(`已保存本地 ComfyUI 配置：${this.comfyUrl}`);
    };

    this.root.querySelector('#prepBtnUndoL00').onclick = async () => {
      if (!this.projectId) return;
      try {
        const res = await this.api.prepUndo(this.projectId);
        this.backupsCount = res.backups_count || 0;
        this._imgCacheBust = Date.now();
        await this.load(this.projectId);
        await this.onPromotedToL00?.();
        this.showToast(`已撤回 L00 原画至 ${res.width}×${res.height}`);
      } catch (e) {
        this.showToast(`撤回失败：${e.message}`);
      }
    };

    this.root.querySelector('#prepBtnGoSplit').onclick = () => {
      this.closeEditorMode();
      this.onEnterSplit?.();
    };

    // 2. 缩放按钮（无上限级缩放：5% ~ 3200%）
    this.root.querySelector('#prepBtnZoomIn').onclick = () => this._zoomAtCenter(1.28);
    this.root.querySelector('#prepBtnZoomOut').onclick = () => this._zoomAtCenter(1 / 1.28);
    this.root.querySelector('#prepBtnZoomFit').onclick = () => this.fitView();
    this.root.querySelector('#prepBtnZoomFocus').onclick = () => this.focusNode(this.selectedId || 'root', 0.72);

    // 3. 悬浮药丸栏动作
    pill.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-pact]');
      if (!btn || !this.selectedId) return;
      const act = btn.dataset.pact;
      if (act === 'outpaint') this.openOutpaintMode(this.selectedId);
      else if (act === 'edit') this.openInpaintMode(this.selectedId);
      else if (act === 'upscale') this.openUpscaleMode(this.selectedId);
      else if (act === 'promote') await this._promoteNode(this.selectedId);
      else if (act === 'download') {
        const node = this._getNode(this.selectedId);
        if (!node) return;
        const a = document.createElement('a');
        a.href = this.api.prepNodeImageUrl(this.projectId, node.id, 'full', this._imgCacheBust);
        a.download = `${(node.title || node.id).replace(/[\\/:*?"<>|\s]+/g, '_')}.png`;
        a.click();
      } else if (act === 'delete') {
        await this._deleteNode(this.selectedId);
      }
    });

    // 4. 统一无限画布平移 + 缩放（在普通浏览 / 原地扩图 / 原地涂抹重绘全模式下 100% 统一丝滑！）
    stage.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.prep-card-pill, .prep-bottom-dock, .prep-zoom-pill, .prep-left-rail, .prep-comfy-pop, .prep-ctx-menu, .prep-mode-banner')) return;

      // 中键 或 按住空格左键 或 点击空白点阵区域 -> 平移整个无限画布！
      const isPanGesture = ev.button === 1 || (ev.button === 0 && this.spaceDown) || (ev.button === 0 && !ev.target.closest('.prep-node-card, .prep-inline-outpaint'));
      if (isPanGesture) {
        ev.preventDefault();
        this._drag = { kind: 'pan', startX: ev.clientX, startY: ev.clientY, origX: this.panX, origY: this.panY };
        stage.classList.add('is-panning');
      }
    });

    window.addEventListener('pointermove', (ev) => {
      if (!this._drag) return;
      const d = this._drag;
      if (d.kind === 'pan') {
        this.panX = d.origX + (ev.clientX - d.startX);
        this.panY = d.origY + (ev.clientY - d.startY);
        this._applyWorldTransform();
      } else if (d.kind === 'node') {
        const dx = (ev.clientX - d.startX) / this.zoom;
        const dy = (ev.clientY - d.startY) / this.zoom;
        d.node.x = Math.round(d.origX + dx);
        d.node.y = Math.round(d.origY + dy);
        d.el.style.left = `${d.node.x}px`;
        d.el.style.top = `${d.node.y}px`;
        this._renderLinksOnly();
        this._positionCardPill();
      } else if (d.kind === 'wire') {
        const wpt = screenToWorld(ev.clientX, ev.clientY);
        this._wirePreview = { fromId: d.fromId, x1: d.x1, y1: d.y1, x2: wpt.x, y2: wpt.y };
        this._renderLinksOnly();
      } else if (d.kind === 'op_handle') {
        this._handleOutpaintDragMove(d, ev);
      }
    });

    window.addEventListener('pointerup', (ev) => {
      if (!this._drag) return;
      const d = this._drag;
      this._drag = null;
      stage.classList.remove('is-panning');
      if (d.kind === 'node') {
        this._scheduleSaveLayout();
      } else if (d.kind === 'wire') {
        const dist = Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY);
        const wpt = screenToWorld(ev.clientX, ev.clientY);
        if (dist < 8) {
          // 单击右侧 + 号：直接在该卡片原地开启扩图
          this._wirePreview = null;
          this._renderLinksOnly();
          this.openOutpaintMode(d.fromId);
        } else {
          // 拖出连线松开：在连线终点弹出 TapNow 创建节点菜单！
          openCtxAt(ev.clientX, ev.clientY, { x: wpt.x, y: wpt.y - 90, parentId: d.fromId, standalone: false }, '沿此连线生成新分支');
        }
      }
    });

    // 全模式统一无上限滚轮以鼠标为中心缩放（浏览 / 原地扩图 / 原地涂抹重绘 100% 通用！）
    stage.addEventListener('wheel', (ev) => {
      if (ev.target.closest('.prep-comfy-pop, .prep-ctx-menu')) return;
      ev.preventDefault();
      const rect = stage.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const oldZ = this.zoom;
      const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
      this.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, oldZ * factor));
      this.panX = mx - ((mx - this.panX) / oldZ) * this.zoom;
      this.panY = my - ((my - this.panY) / oldZ) * this.zoom;
      this._applyWorldTransform();
    }, { passive: false });
  }

  _zoomAtCenter(factor) {
    const stage = this.root?.querySelector('#prepStage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const mx = rect.width * 0.5;
    const my = rect.height * 0.5;
    const oldZ = this.zoom;
    this.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, oldZ * factor));
    this.panX = mx - ((mx - this.panX) / oldZ) * this.zoom;
    this.panY = my - ((my - this.panY) / oldZ) * this.zoom;
    this._applyWorldTransform();
  }

  _getNode(id) {
    return (this.board.nodes || []).find((n) => n.id === id) || null;
  }

  async load(projectId) {
    this._ensureDom();
    if (!projectId) return;
    this.projectId = projectId;
    this.closeEditorMode();
    try {
      const res = await this.api.prepGetBoard(projectId);
      this.board = res.board || { nodes: [] };
      this.backupsCount = Number(res.backups_count || 0);
      this.hasApi = !!res.has_api;
      this.hasRealesrgan = !!res.has_realesrgan;
      if (!this._getNode(this.selectedId)) {
        this.selectedId = this.board.nodes[0]?.id || 'root';
      }
      if (!this.hasApi && !localStorage.getItem('lc_prep_engine')) {
        this.engineChoice = 'local';
      }
      this._imgCacheBust = Date.now();
      this.render();
      this.fitView();
    } catch (e) {
      this.showToast(`加载前置节点画布失败：${e.message}`);
    }
  }

  fitView() {
    const stage = this.root?.querySelector('#prepStage');
    const all = [...(this.board.nodes || []), ...this.pendingJobs];
    if (!stage || !all.length) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of all) {
      const { w, h } = calcCardSize(n);
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + w);
      maxY = Math.max(maxY, n.y + h + 26);
    }
    const bw = Math.max(300, maxX - minX + 180);
    const bh = Math.max(220, maxY - minY + 180);
    this.zoom = Math.max(0.3, Math.min(1.15, Math.min(rect.width / bw, rect.height / bh)));
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    this.panX = rect.width * 0.5 - cx * this.zoom;
    this.panY = rect.height * 0.5 - cy * this.zoom;
    this._applyWorldTransform();
  }

  /**
   * 丝滑聚焦并放大某张卡片到画布中央（原地扩图 / 原地涂抹重绘时自动对准方便修细节！）
   */
  focusNode(nodeId, fillRatio = 0.62) {
    const stage = this.root?.querySelector('#prepStage');
    const node = this._getNode(nodeId);
    if (!stage || !node) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    const { w, h } = calcCardSize(node);
    const availW = Math.max(240, rect.width - 140);
    const availH = Math.max(200, rect.height - 200);
    this.zoom = Math.max(0.5, Math.min(4.0, Math.min((availW * fillRatio) / w, (availH * fillRatio) / h)));
    const cx = node.x + w * 0.5;
    const cy = node.y + 26 + h * 0.5;
    this.panX = rect.width * 0.5 - cx * this.zoom;
    this.panY = (rect.height - 76) * 0.5 - cy * this.zoom;
    this._applyWorldTransform();
  }

  _applyWorldTransform() {
    const world = this.root?.querySelector('#prepWorld');
    if (world) {
      world.style.transform = `translate(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px) scale(${this.zoom.toFixed(4)})`;
    }
    const zv = this.root?.querySelector('#prepZoomVal');
    if (zv) zv.textContent = `${Math.round(this.zoom * 100)}%`;
    this._positionCardPill();
  }

  _scheduleSaveLayout() {
    clearTimeout(this._saveLayoutTimer);
    this._saveLayoutTimer = setTimeout(() => {
      if (!this.projectId) return;
      const positions = {};
      for (const n of this.board.nodes || []) {
        positions[n.id] = { x: n.x, y: n.y };
      }
      this.api.prepSaveLayout(this.projectId, { positions }).catch(() => {});
    }, 350);
  }

  render() {
    this._ensureDom();
    const layer = this.root.querySelector('#prepNodesLayer');
    const undoBtn = this.root.querySelector('#prepBtnUndoL00');
    if (undoBtn) {
      undoBtn.disabled = this.backupsCount <= 0;
      undoBtn.textContent = this.backupsCount > 0 ? `↩ 撤回 L00 (${this.backupsCount})` : '↩ 撤回 L00';
    }
    const statusInfo = this.root.querySelector('#prepStatusInfo');
    if (statusInfo) {
      const rootNode = this._getNode('root');
      const dim = rootNode ? `L00: ${rootNode.width}×${rootNode.height}` : '';
      const count = (this.board.nodes || []).length;
      statusInfo.textContent = `${dim} · ${count} 个节点 · 滚轮无上限缩放 · 右键/双击空白新建 · 拖右侧 + 连线`;
    }

    layer.innerHTML = '';

    // 1. 渲染全部持久化图片节点
    for (const node of this.board.nodes || []) {
      const { w, h } = calcCardSize(node);
      const isEditingOutpaint = this.mode === 'outpaint' && this.modeNodeId === node.id;
      const isEditingInpaint = this.mode === 'edit' && this.modeNodeId === node.id;

      const card = document.createElement('div');
      card.className = `prep-node-card ${node.id === this.selectedId ? 'is-selected' : ''} ${node.id === 'root' ? 'is-root' : ''} ${isEditingOutpaint ? 'is-inline-outpaint' : ''} ${isEditingInpaint ? 'is-inline-inpaint' : ''}`;
      card.dataset.nodeId = node.id;
      card.style.left = `${node.x}px`;
      card.style.top = `${node.y}px`;
      card.style.width = `${w}px`;

      const kindTag = node.id === 'root'
        ? '<span class="pnc-tag root">L00 原画</span>'
        : `<span class="pnc-tag">${node.kind === 'outpaint' ? '扩图' : node.kind === 'edit' ? '重绘' : node.kind === 'upscale' ? '超分' : node.kind === 'text2img' ? 'AI生图' : '导入'}</span>`;

      if (isEditingOutpaint) {
        // 原地可视化扩图框：直接在无限画布的该节点上展开黑边白角框（可滚轮缩放、严格锁定比例！）
        card.innerHTML = `
          <div class="pnc-head">
            ${kindTag}
            <span class="pnc-title">${node.title}</span>
            <span id="prepInlineOpDim" class="pnc-dim mono-val" style="color:#34d399">--</span>
          </div>
          <div class="pnc-img-wrap" style="height:${h}px;overflow:visible;position:relative;background:transparent">
            <div id="prepInlineOutpaintBox" class="prep-inline-outpaint">
              <div id="prepInlineOutpaintInner" class="prep-outpaint-inner">
                <img src="${this.api.prepNodeImageUrl(this.projectId, node.id, 'preview', this._imgCacheBust)}" alt="" draggable="false" />
              </div>
              <i class="op-corner tl" data-op-handle="tl"></i>
              <i class="op-corner tr" data-op-handle="tr"></i>
              <i class="op-corner bl" data-op-handle="bl"></i>
              <i class="op-corner br" data-op-handle="br"></i>
              <i class="op-edge top" data-op-handle="t"></i>
              <i class="op-edge bottom" data-op-handle="b"></i>
              <i class="op-edge left" data-op-handle="l"></i>
              <i class="op-edge right" data-op-handle="r"></i>
            </div>
          </div>
        `;
        this._bindInlineOutpaintOnCard(card, node, w, h);
      } else if (isEditingInpaint) {
        // 原地棋盘格涂抹重绘：直接把该节点卡片变成可无上限滚轮放大的高清涂抹画布！
        card.innerHTML = `
          <div class="pnc-head">
            ${kindTag}
            <span class="pnc-title">涂抹蒙版 · ${node.title}</span>
            <span class="pnc-dim mono-val" style="color:#34d399">滚轮放大精修</span>
          </div>
          <div class="pnc-img-wrap prep-inpaint-inline-wrap" style="height:${h}px">
            <canvas id="prepInpaintCanvas" class="prep-inpaint-canvas" style="width:${w}px;height:${h}px"></canvas>
          </div>
        `;
        this._bindInlineInpaintOnCard(card, node);
      } else {
        card.innerHTML = `
          <div class="pnc-head">
            ${kindTag}
            <span class="pnc-title" title="${node.title}">${node.title}</span>
            <span class="pnc-dim mono-val">${node.width}×${node.height}</span>
          </div>
          <div class="pnc-img-wrap" style="height:${h}px">
            <img src="${this.api.prepNodeImageUrl(this.projectId, node.id, 'preview', this._imgCacheBust)}" alt="${node.title}" draggable="false" />
          </div>
          <button type="button" class="pnc-port-out" title="按住向右拖出连线新建分支 · 单击快速扩图">+</button>
        `;

        card.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0 || this.spaceDown || ev.target.closest('.pnc-port-out')) return;
          ev.stopPropagation();
          if (this.mode) return;
          this.selectedId = node.id;
          layer.querySelectorAll('.prep-node-card').forEach((el) => el.classList.toggle('is-selected', el.dataset.nodeId === node.id));
          this._renderLinksOnly();
          this._positionCardPill();
          this._drag = { kind: 'node', node, el: card, startX: ev.clientX, startY: ev.clientY, origX: node.x, origY: node.y };
        });

        // 真正可拖拽连线的右侧 `+` 锚点（TapNow 核心手感！）
        card.querySelector('.pnc-port-out').addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();
          const x1 = node.x + w;
          const y1 = node.y + 26 + h * 0.5;
          this._drag = { kind: 'wire', fromId: node.id, x1, y1, startX: ev.clientX, startY: ev.clientY };
          this._wirePreview = { fromId: node.id, x1, y1, x2: x1 + 40, y2: y1 };
          this._renderLinksOnly();
        });
      }

      layer.appendChild(card);
    }

    // 2. 渲染正在生成 / 报错的 TapNow 非阻塞占位卡片（不阻塞画布操作，报错可一键重试或关闭！）
    for (const job of this.pendingJobs) {
      const { w, h } = calcCardSize(job);
      const card = document.createElement('div');
      card.className = `prep-node-card prep-job-card ${job.status === 'error' ? 'is-error' : 'is-running'}`;
      card.style.left = `${job.x}px`;
      card.style.top = `${job.y}px`;
      card.style.width = `${w}px`;
      card.innerHTML = `
        <div class="pnc-head">
          <span class="pnc-tag">${job.status === 'error' ? '提示' : '生成中'}</span>
          <span class="pnc-title">${job.title}</span>
        </div>
        <div class="pnc-job-body" style="height:${h}px">
          ${job.status === 'error'
            ? `<div class="pnc-err-msg">${job.error}</div>
               <div class="pnc-err-acts">
                 <button type="button" class="btn primary" data-job-retry="${job.id}">重试</button>
                 <button type="button" class="btn" data-job-dismiss="${job.id}">关闭</button>
               </div>`
            : `<div class="pnc-spinner"></div><div class="pnc-gen-txt">AI 正在处理分支节点，画布仍可自由操作...</div>`}
        </div>
      `;
      card.querySelector(`[data-job-dismiss="${job.id}"]`)?.addEventListener('click', () => {
        this.pendingJobs = this.pendingJobs.filter((j) => j.id !== job.id);
        this.render();
      });
      card.querySelector(`[data-job-retry="${job.id}"]`)?.addEventListener('click', () => {
        const payload = job.retryPayload;
        this.pendingJobs = this.pendingJobs.filter((j) => j.id !== job.id);
        this._spawnNodeJob(payload, job.title, job.width, job.height);
      });
      layer.appendChild(card);
    }

    this._renderLinksOnly();
    this._applyWorldTransform();
  }

  _renderLinksOnly() {
    const svg = this.root?.querySelector('#prepLinksSvg');
    if (!svg) return;
    const nodes = [...(this.board.nodes || []), ...this.pendingJobs];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const paths = [];
    for (const n of nodes) {
      if (!n.parent_id) continue;
      const p = byId.get(n.parent_id);
      if (!p) continue;
      const ps = calcCardSize(p);
      const ns = calcCardSize(n);
      const x1 = p.x + ps.w;
      const y1 = p.y + 26 + ps.h * 0.5;
      const x2 = n.x;
      const y2 = n.y + 26 + ns.h * 0.5;
      const dx = Math.max(70, Math.abs(x2 - x1) * 0.48);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const isAct = n.id === this.selectedId || p.id === this.selectedId;
      paths.push(`<path d="${d}" class="prep-link-path ${isAct ? 'active' : ''}" />`);
    }
    if (this._wirePreview) {
      const { x1, y1, x2, y2 } = this._wirePreview;
      const dx = Math.max(60, Math.abs(x2 - x1) * 0.45);
      paths.push(`<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" class="prep-link-path active is-dashed" />`);
    }
    svg.innerHTML = paths.join('');
  }

  _positionCardPill() {
    const pill = this.root?.querySelector('#prepCardPill');
    const stage = this.root?.querySelector('#prepStage');
    if (!pill || !stage) return;
    if (this.mode || !this.selectedId) {
      pill.hidden = true;
      return;
    }
    const node = this._getNode(this.selectedId);
    if (!node) { pill.hidden = true; return; }
    const { w } = calcCardSize(node);
    const sx = node.x * this.zoom + this.panX + (w * this.zoom) * 0.5;
    const sy = node.y * this.zoom + this.panY - 12;
    const rect = stage.getBoundingClientRect();
    pill.hidden = false;
    const delBtn = pill.querySelector('button[data-pact="delete"]');
    if (delBtn) delBtn.hidden = node.id === 'root';
    const promBtn = pill.querySelector('button[data-pact="promote"]');
    if (promBtn) promBtn.hidden = node.id === 'root';

    const clampedX = Math.max(200, Math.min(rect.width - 200, sx));
    const clampedY = Math.max(52, Math.min(rect.height - 76, sy));
    pill.style.left = `${clampedX}px`;
    pill.style.top = `${clampedY}px`;
  }

  closeEditorMode() {
    const hadMode = !!this.mode;
    this.mode = null;
    this.modeNodeId = null;
    const banner = this.root?.querySelector('#prepModeBanner');
    const dock = this.root?.querySelector('#prepBottomDock');
    if (banner) { banner.hidden = true; banner.innerHTML = ''; }
    if (dock) { dock.hidden = true; dock.innerHTML = ''; }
    if (hadMode) this.render();
    else this._positionCardPill();
  }

  _setModeBanner(label, extraHtml = '') {
    const banner = this.root?.querySelector('#prepModeBanner');
    if (!banner) return;
    banner.hidden = false;
    banner.innerHTML = `
      <span class="pmb-label">${label}</span>
      ${extraHtml}
      <button id="prepModeExitTop" type="button" class="prep-exit-pill">✕ 退出模式 Esc</button>
    `;
    banner.querySelector('#prepModeExitTop').onclick = () => this.closeEditorMode();
  }

  _engineSelectHtml() {
    return ENGINE_OPTIONS.map((o) => `<option value="${o.value}" ${o.value === this.engineChoice ? 'selected' : ''}>${o.label}</option>`).join('');
  }

  // ============================================================================
  // 模式 A：原地可视化拖拽扩图（在无限画布卡片上直接拉白角框 + 严格锁定比例 + 无上限滚轮缩放！）
  // ============================================================================
  openOutpaintMode(nodeId) {
    const node = this._getNode(nodeId);
    if (!node) return;
    this.selectedId = nodeId;
    this.mode = 'outpaint';
    this.modeNodeId = nodeId;
    this._applyOutpaintRatioPreset(node, this.outpaint.ratio || '16:9');
    this._renderOutpaintDock(node);
    this.render();
    this.focusNode(nodeId, 0.46);
  }

  _applyOutpaintRatioPreset(node, ratioKey) {
    const ow = Math.max(1, Number(node.width) || 1920);
    const oh = Math.max(1, Number(node.height) || 1080);
    const curAr = ow / oh;
    this.outpaint.ratio = ratioKey;
    const targetAr = RATIO_VALUES[ratioKey];
    if (!targetAr) return;
    if (Math.abs(curAr - targetAr) < 0.025) {
      this.outpaint.padL = 0.16;
      this.outpaint.padR = 0.16;
      this.outpaint.padT = 0.16;
      this.outpaint.padB = 0.16;
    } else if (curAr < targetAr) {
      const needW = oh * targetAr - ow;
      const side = Math.min(1.5, Math.max(0.05, (needW * 0.5) / ow));
      this.outpaint.padL = side;
      this.outpaint.padR = side;
      this.outpaint.padT = 0;
      this.outpaint.padB = 0;
    } else {
      const needH = ow / targetAr - oh;
      const tb = Math.min(1.5, Math.max(0.05, (needH * 0.5) / oh));
      this.outpaint.padL = 0;
      this.outpaint.padR = 0;
      this.outpaint.padT = tb;
      this.outpaint.padB = tb;
    }
  }

  _bindInlineOutpaintOnCard(card, node, cardW, cardH) {
    const box = card.querySelector('#prepInlineOutpaintBox');
    const inner = card.querySelector('#prepInlineOutpaintInner');
    const dimHead = card.querySelector('#prepInlineOpDim');

    this._syncInlineOutpaintBox = () => {
      const ow = Math.max(1, Number(node.width) || 1920);
      const oh = Math.max(1, Number(node.height) || 1080);
      const pL = this.outpaint.padL * cardW;
      const pR = this.outpaint.padR * cardW;
      const pT = this.outpaint.padT * cardH;
      const pB = this.outpaint.padB * cardH;

      box.style.left = `${-pL.toFixed(1)}px`;
      box.style.top = `${-pT.toFixed(1)}px`;
      box.style.width = `${(cardW + pL + pR).toFixed(1)}px`;
      box.style.height = `${(cardH + pT + pB).toFixed(1)}px`;

      inner.style.left = `${pL.toFixed(1)}px`;
      inner.style.top = `${pT.toFixed(1)}px`;
      inner.style.width = `${cardW}px`;
      inner.style.height = `${cardH}px`;

      const outW = Math.round(ow * (1 + this.outpaint.padL + this.outpaint.padR));
      const outH = Math.round(oh * (1 + this.outpaint.padT + this.outpaint.padB));
      const lockTxt = this.outpaint.ratio !== 'custom' ? `🔒 ${this.outpaint.ratio}` : '自由比例';
      if (dimHead) dimHead.textContent = `${outW}×${outH}`;
      const dockTag = this.root.querySelector('#prepOpSizeTag');
      if (dockTag) dockTag.textContent = `${outW} × ${outH} · ${lockTxt}`;
    };
    this._syncInlineOutpaintBox();

    box.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this.spaceDown) return;
      const hEl = ev.target.closest('[data-op-handle]');
      const isInner = !hEl && ev.target.closest('#prepInlineOutpaintInner');
      if (!hEl && !isInner) return;
      ev.preventDefault();
      ev.stopPropagation();
      this._drag = {
        kind: 'op_handle',
        handle: hEl ? hEl.dataset.opHandle : 'move_inner',
        startX: ev.clientX,
        startY: ev.clientY,
        cardW,
        cardH,
        ow: Math.max(1, Number(node.width) || 1920),
        oh: Math.max(1, Number(node.height) || 1080),
        init: { ...this.outpaint },
      };
    });
  }

  _handleOutpaintDragMove(d, ev) {
    // 换算到画布世界坐标系下卡片内部像素（任何缩放倍率 1:1 跟手！）
    const dxCard = (ev.clientX - d.startX) / this.zoom;
    const dyCard = (ev.clientY - d.startY) / this.zoom;
    const dxNorm = dxCard / d.cardW;
    const dyNorm = dyCard / d.cardH;
    const k = d.handle;
    const clampP = (v) => Math.max(0, Math.min(2.0, v));

    if (k === 'move_inner') {
      const sumX = d.init.padL + d.init.padR;
      const sumY = d.init.padT + d.init.padB;
      const nextL = Math.max(0, Math.min(sumX, d.init.padL + dxNorm));
      const nextT = Math.max(0, Math.min(sumY, d.init.padT + dyNorm));
      this.outpaint.padL = nextL;
      this.outpaint.padR = Math.max(0, sumX - nextL);
      this.outpaint.padT = nextT;
      this.outpaint.padB = Math.max(0, sumY - nextT);
    } else {
      const targetAr = RATIO_VALUES[this.outpaint.ratio];
      if (targetAr) {
        // 严格锁死所选比例（例如 16:9）：拖拽任意角或边始终保持精确目标长宽比，绝不跑偏！
        const initW = d.ow * (1 + d.init.padL + d.init.padR);
        const minW = Math.max(d.ow, d.oh * targetAr);
        const maxW = d.ow * 3.5;
        const dxPx = dxNorm * d.ow;
        const dyPx = dyNorm * d.oh;

        let deltaW = 0;
        if (k === 'r' || k === 'tr' || k === 'br') deltaW = dxPx;
        else if (k === 'l' || k === 'tl' || k === 'bl') deltaW = -dxPx;
        else if (k === 'b') deltaW = dyPx * targetAr;
        else if (k === 't') deltaW = -dyPx * targetAr;

        if (k.length === 2) {
          const deltaFromY = (k.includes('b') ? dyPx : -dyPx) * targetAr;
          if (Math.abs(deltaFromY) > Math.abs(deltaW)) deltaW = deltaFromY;
        }

        const newW = Math.max(minW, Math.min(maxW, initW + deltaW));
        const newH = newW / targetAr;
        const extraW = Math.max(0, newW - d.ow);
        const extraH = Math.max(0, newH - d.oh);

        const prevSumX = d.init.padL + d.init.padR;
        const prevSumY = d.init.padT + d.init.padB;
        const fracL = prevSumX > 1e-4 ? d.init.padL / prevSumX : 0.5;
        const fracT = prevSumY > 1e-4 ? d.init.padT / prevSumY : 0.5;

        this.outpaint.padL = (extraW * fracL) / d.ow;
        this.outpaint.padR = (extraW * (1 - fracL)) / d.ow;
        this.outpaint.padT = (extraH * fracT) / d.oh;
        this.outpaint.padB = (extraH * (1 - fracT)) / d.oh;
      } else {
        // 自由比例模式：任意单边独立拉大/缩小
        if (k.includes('l')) this.outpaint.padL = clampP(d.init.padL - dxNorm);
        if (k.includes('r')) this.outpaint.padR = clampP(d.init.padR + dxNorm);
        if (k.includes('t')) this.outpaint.padT = clampP(d.init.padT - dyNorm);
        if (k.includes('b')) this.outpaint.padB = clampP(d.init.padB + dyNorm);
      }
    }
    this._syncInlineOutpaintBox?.();
  }

  _renderOutpaintDock(node) {
    this._setModeBanner('📐 原地扩图模式 · 滚轮随时缩放 · 拖白角按锁定比例拉大 · 拖原画调位置');
    const dock = this.root.querySelector('#prepBottomDock');
    dock.hidden = false;
    dock.innerHTML = `
      <div class="prep-dock-row">
        <button id="prepOpClose" type="button" class="prep-exit-pill compact">✕ 退出扩图</button>
        <select id="prepOpRatioSel" class="prep-dock-sel" aria-label="目标画面比例">
          <option value="16:9">🔒 16:9 横屏</option>
          <option value="9:16">🔒 9:16 竖屏</option>
          <option value="4:3">🔒 4:3 标准</option>
          <option value="3:4">🔒 3:4 竖版</option>
          <option value="1:1">🔒 1:1 方形</option>
          <option value="21:9">🔒 21:9 电影</option>
          <option value="custom">自由比例（不锁定）</option>
        </select>
        <input id="prepOpPrompt" class="prep-dock-input" type="text" placeholder="描述扩图延续内容（可选，留空自动延续原画背景与光影）..." value="${this.outpaint.prompt.replace(/"/g, '&quot;')}" />
      </div>
      <div class="prep-dock-row prep-dock-row-foot">
        <span id="prepOpSizeTag" class="prep-dock-dim mono-val">-- × --</span>
        <select id="prepOpEngineSel" class="prep-dock-sel" aria-label="扩图 AI 引擎">${this._engineSelectHtml()}</select>
        <button id="prepOpTemplateBtn" type="button" class="btn" style="height:28px;font-size:11.5px" title="导出待扩白底图 + 复制提示词给外部 AI 客户端">导模板</button>
        <button id="prepOpRunBtn" type="button" class="btn primary prep-dock-go">↑ 生成扩图分支</button>
      </div>
    `;

    const ratioSel = dock.querySelector('#prepOpRatioSel');
    ratioSel.value = this.outpaint.ratio;
    ratioSel.onchange = () => {
      if (ratioSel.value !== 'custom') this._applyOutpaintRatioPreset(node, ratioSel.value);
      else this.outpaint.ratio = 'custom';
      this._syncInlineOutpaintBox?.();
    };

    const engSel = dock.querySelector('#prepOpEngineSel');
    engSel.onchange = () => {
      this.engineChoice = engSel.value;
      localStorage.setItem('lc_prep_engine', this.engineChoice);
    };

    dock.querySelector('#prepOpClose').onclick = () => this.closeEditorMode();

    dock.querySelector('#prepOpTemplateBtn').onclick = async () => {
      try {
        const promptTxt = dock.querySelector('#prepOpPrompt').value.trim();
        const res = await this.api.prepOutpaintTemplate(this.projectId, {
          ratio: 'custom',
          pad_left: Math.round(node.width * this.outpaint.padL),
          pad_right: Math.round(node.width * this.outpaint.padR),
          pad_top: Math.round(node.height * this.outpaint.padT),
          pad_bottom: Math.round(node.height * this.outpaint.padB),
          prompt: promptTxt,
        });
        if (res.template_b64) {
          const a = document.createElement('a');
          a.href = res.template_b64;
          a.download = `LayerCraft_待扩图模板_${res.width}x${res.height}.png`;
          a.click();
        }
        if (res.prompt) await navigator.clipboard?.writeText(res.prompt).catch(() => {});
        this.showToast('已下载待扩图模板并复制提示词，外置 AI 扩完直接拖回画布即可！');
      } catch (e) {
        this.showToast(`导出模板失败：${e.message}`);
      }
    };

    dock.querySelector('#prepOpRunBtn').onclick = () => {
      this.outpaint.prompt = dock.querySelector('#prepOpPrompt').value.trim();
      const outW = Math.round(node.width * (1 + this.outpaint.padL + this.outpaint.padR));
      const outH = Math.round(node.height * (1 + this.outpaint.padT + this.outpaint.padB));
      const payload = {
        parent_id: node.id,
        op: 'outpaint',
        engine: this.engineChoice,
        ratio: 'custom',
        ratio_label: ratioSel.value === 'custom' ? '自定义' : ratioSel.value,
        pad_left_ratio: this.outpaint.padL,
        pad_right_ratio: this.outpaint.padR,
        pad_top_ratio: this.outpaint.padT,
        pad_bottom_ratio: this.outpaint.padB,
        prompt: this.outpaint.prompt,
        comfy_url: this.comfyUrl,
        comfy_workflow: this._parseComfyWorkflow(),
      };
      this.closeEditorMode();
      this._spawnNodeJob(payload, `扩图 ${payload.ratio_label}`, outW, outH);
    };
  }

  // ============================================================================
  // 模式 B：原地棋盘格画笔/框选蒙版重绘（支持无限滚轮放大修脸修手 + 空格/中键平移！）
  // ============================================================================
  openInpaintMode(nodeId) {
    const node = this._getNode(nodeId);
    if (!node) return;
    this.selectedId = nodeId;
    this.mode = 'edit';
    this.modeNodeId = nodeId;
    this._renderInpaintBars(node);
    this.render();
    this.focusNode(nodeId, 0.72);
  }

  _renderInpaintBars(node) {
    this._setModeBanner(
      '🎨 原地涂抹重绘',
      `<div class="prep-inpaint-inline-tools">
        <button type="button" class="btn active" data-iptool="brush">画笔涂抹</button>
        <button type="button" class="btn" data-iptool="rect">矩形框选</button>
        <button type="button" class="btn" data-iptool="eraser">擦除蒙版</button>
        <span class="prep-pill-sep"></span>
        <span style="font-size:11.5px;color:#cbd5e1">笔刷</span>
        <input id="prepIpBrushSlider" type="range" min="8" max="160" value="${this.inpaint.brushSize}" style="width:82px" />
        <button id="prepIpUndo" type="button" class="btn">撤回</button>
        <button id="prepIpClear" type="button" class="btn">清空</button>
      </div>`
    );

    const banner = this.root.querySelector('#prepModeBanner');
    banner.querySelectorAll('button[data-iptool]').forEach((b) => {
      b.onclick = () => {
        this.inpaint.tool = b.dataset.iptool;
        banner.querySelectorAll('button[data-iptool]').forEach((x) => x.classList.toggle('active', x === b));
      };
    });
    banner.querySelector('#prepIpBrushSlider').oninput = (e) => {
      this.inpaint.brushSize = Number(e.target.value) || 42;
    };
    banner.querySelector('#prepIpUndo').onclick = () => this._inpaintUndo?.();
    banner.querySelector('#prepIpClear').onclick = () => this._inpaintClear?.();

    const dock = this.root.querySelector('#prepBottomDock');
    dock.hidden = false;
    dock.innerHTML = `
      <div class="prep-dock-row">
        <button id="prepIpCloseBottom" type="button" class="prep-exit-pill compact">✕ 退出重绘</button>
        <input id="prepIpPrompt" class="prep-dock-input" type="text" placeholder="描述你想改变什么（滚轮可放大到 800%+ 精涂五官/手指，未涂抹处 100% 锁死）..." value="${this.inpaint.prompt.replace(/"/g, '&quot;')}" />
      </div>
      <div class="prep-dock-row prep-dock-row-foot">
        <div class="prep-quick-chips">
          <button type="button" data-qprompt="自然修复手指数量、关节比例与手腕透视结构">修手</button>
          <button type="button" data-qprompt="无痕清理画面中的多余杂物、文字水印与瑕疵">去杂物</button>
          <button type="button" data-qprompt="精修人物脸部五官细节、清澈眼神与发丝质感">重画脸</button>
        </div>
        <select id="prepIpEngineSel" class="prep-dock-sel" aria-label="重绘 AI 引擎">${this._engineSelectHtml()}</select>
        <button id="prepIpRunBtn" type="button" class="btn primary prep-dock-go">↑ 局部重绘分支</button>
      </div>
    `;

    dock.querySelector('#prepIpCloseBottom').onclick = () => this.closeEditorMode();
    dock.querySelectorAll('button[data-qprompt]').forEach((b) => {
      b.onclick = () => { dock.querySelector('#prepIpPrompt').value = b.dataset.qprompt; };
    });
    const engSel = dock.querySelector('#prepIpEngineSel');
    engSel.onchange = () => {
      this.engineChoice = engSel.value;
      localStorage.setItem('lc_prep_engine', this.engineChoice);
    };

    dock.querySelector('#prepIpRunBtn').onclick = () => {
      const promptTxt = dock.querySelector('#prepIpPrompt').value.trim();
      if (!promptTxt) {
        this.showToast('请先输入你想修改或重绘的描述');
        return;
      }
      this.inpaint.prompt = promptTxt;
      let maskB64 = '';
      if (this.inpaint.hasMask && this.inpaint.maskCanvas) {
        const bwC = document.createElement('canvas');
        bwC.width = this.inpaint.maskCanvas.width;
        bwC.height = this.inpaint.maskCanvas.height;
        const bctx = bwC.getContext('2d');
        bctx.fillStyle = '#000000';
        bctx.fillRect(0, 0, bwC.width, bwC.height);
        bctx.drawImage(this.inpaint.maskCanvas, 0, 0);
        maskB64 = bwC.toDataURL('image/png');
      }
      const payload = {
        parent_id: node.id,
        op: 'edit',
        engine: this.engineChoice,
        prompt: promptTxt,
        mask_b64: maskB64,
        comfy_url: this.comfyUrl,
        comfy_workflow: this._parseComfyWorkflow(),
      };
      this.closeEditorMode();
      this._spawnNodeJob(payload, `重绘 · ${promptTxt.slice(0, 12)}`, node.width, node.height);
    };
  }

  _bindInlineInpaintOnCard(card, node) {
    const canvas = card.querySelector('#prepInpaintCanvas');
    const ctx = canvas.getContext('2d');
    const maskCanvas = document.createElement('canvas');
    const maskCtx = maskCanvas.getContext('2d');
    this.inpaint.maskCanvas = maskCanvas;
    this.inpaint.maskCtx = maskCtx;
    this.inpaint.undoStack = [];
    this.inpaint.hasMask = false;

    const redrawPreview = (rectPreview = null) => {
      if (!this.inpaint.srcImg) return;
      const W = canvas.width;
      const H = canvas.height;
      ctx.clearRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(this.inpaint.srcImg, 0, 0, W, H);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.drawImage(maskCanvas, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      if (rectPreview) {
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = Math.max(2, W * 0.003);
        ctx.setLineDash([8, 6]);
        ctx.strokeRect(rectPreview.x, rectPreview.y, rectPreview.w, rectPreview.h);
        ctx.restore();
      }
    };

    const pushUndo = () => {
      if (!maskCanvas.width || !maskCanvas.height) return;
      this.inpaint.undoStack.push(maskCtx.getImageData(0, 0, maskCanvas.width, maskCanvas.height));
      if (this.inpaint.undoStack.length > 18) this.inpaint.undoStack.shift();
    };
    this._inpaintUndo = () => {
      const prev = this.inpaint.undoStack.pop();
      if (prev) { maskCtx.putImageData(prev, 0, 0); redrawPreview(); }
    };
    this._inpaintClear = () => {
      pushUndo();
      maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
      this.inpaint.hasMask = false;
      redrawPreview();
    };

    // 加载 2K 高清图进涂抹画布，即使滚轮放大到 800% 修眼睛/手指也极其清晰！
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      canvas.width = img.width;
      canvas.height = img.height;
      maskCanvas.width = img.width;
      maskCanvas.height = img.height;
      this.inpaint.srcImg = img;
      redrawPreview();
    };
    img.src = this.api.prepNodeImageUrl(this.projectId, node.id, '2048', this._imgCacheBust);

    const canvasCoords = (ev) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: ((ev.clientX - r.left) / Math.max(1, r.width)) * canvas.width,
        y: ((ev.clientY - r.top) / Math.max(1, r.height)) * canvas.height,
      };
    };

    const brushPxOnCanvas = () => {
      const r = canvas.getBoundingClientRect();
      const pxPerScreenPx = canvas.width / Math.max(1, r.width);
      return Math.max(4, this.inpaint.brushSize * pxPerScreenPx);
    };

    canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || this.spaceDown || !this.inpaint.srcImg) return;
      ev.preventDefault();
      ev.stopPropagation();
      pushUndo();
      const pt = canvasCoords(ev);
      this.inpaint.drawing = true;
      canvas.setPointerCapture?.(ev.pointerId);
      if (this.inpaint.tool === 'rect') {
        this.inpaint.rectStart = pt;
      } else {
        this.inpaint.lastPt = pt;
        const bSz = brushPxOnCanvas();
        maskCtx.save();
        maskCtx.globalCompositeOperation = this.inpaint.tool === 'eraser' ? 'destination-out' : 'source-over';
        maskCtx.fillStyle = '#ffffff';
        maskCtx.beginPath();
        maskCtx.arc(pt.x, pt.y, bSz * 0.5, 0, Math.PI * 2);
        maskCtx.fill();
        maskCtx.restore();
        this.inpaint.hasMask = true;
        redrawPreview();
      }
    });

    canvas.addEventListener('pointermove', (ev) => {
      if (!this.inpaint.drawing) return;
      const pt = canvasCoords(ev);
      if (this.inpaint.tool === 'rect' && this.inpaint.rectStart) {
        const s = this.inpaint.rectStart;
        redrawPreview({ x: Math.min(s.x, pt.x), y: Math.min(s.y, pt.y), w: Math.abs(pt.x - s.x), h: Math.abs(pt.y - s.y) });
      } else if (this.inpaint.lastPt) {
        const bSz = brushPxOnCanvas();
        maskCtx.save();
        maskCtx.globalCompositeOperation = this.inpaint.tool === 'eraser' ? 'destination-out' : 'source-over';
        maskCtx.strokeStyle = '#ffffff';
        maskCtx.lineWidth = bSz;
        maskCtx.lineCap = 'round';
        maskCtx.lineJoin = 'round';
        maskCtx.beginPath();
        maskCtx.moveTo(this.inpaint.lastPt.x, this.inpaint.lastPt.y);
        maskCtx.lineTo(pt.x, pt.y);
        maskCtx.stroke();
        maskCtx.restore();
        this.inpaint.lastPt = pt;
        this.inpaint.hasMask = true;
        redrawPreview();
      }
    });

    const endDraw = (ev) => {
      if (!this.inpaint.drawing) return;
      if (this.inpaint.tool === 'rect' && this.inpaint.rectStart && ev) {
        const pt = canvasCoords(ev);
        const s = this.inpaint.rectStart;
        const rw = Math.abs(pt.x - s.x);
        const rh = Math.abs(pt.y - s.y);
        if (rw > 4 && rh > 4) {
          maskCtx.fillStyle = '#ffffff';
          maskCtx.fillRect(Math.min(s.x, pt.x), Math.min(s.y, pt.y), rw, rh);
          this.inpaint.hasMask = true;
        }
      }
      this.inpaint.drawing = false;
      this.inpaint.rectStart = null;
      this.inpaint.lastPt = null;
      redrawPreview();
    };
    canvas.addEventListener('pointerup', endDraw);
    canvas.addEventListener('pointercancel', () => endDraw(null));
  }

  // ============================================================================
  // 模式 C / D：高清超分 & AI 文生图（同样非阻塞长出分支占位卡！）
  // ============================================================================
  openUpscaleMode(nodeId) {
    const node = this._getNode(nodeId);
    if (!node) return;
    this.selectedId = nodeId;
    this.mode = 'upscale';
    this.modeNodeId = nodeId;
    this._positionCardPill();
    this._setModeBanner(`🔍 高清超分 · ${node.title}`);

    const dock = this.root.querySelector('#prepBottomDock');
    dock.hidden = false;
    dock.innerHTML = `
      <div class="prep-dock-row">
        <button id="prepUpClose" type="button" class="prep-exit-pill compact">✕ 退出超分</button>
        <select id="prepUpScaleSel" class="prep-dock-sel">
          <option value="2">2× 高清放大</option>
          <option value="4">4× 旗舰超分</option>
        </select>
        <select id="prepUpMaxSel" class="prep-dock-sel">
          <option value="2560">上限 2K (2560px)</option>
          <option value="4096" selected>上限 4K (4096px)</option>
          <option value="5440">上限 5K (5440px)</option>
        </select>
        <select id="prepUpEngineSel" class="prep-dock-sel">${this._engineSelectHtml()}</select>
        <button id="prepUpRunBtn" type="button" class="btn primary prep-dock-go">↑ 生成超分分支</button>
      </div>
    `;
    dock.querySelector('#prepUpScaleSel').value = String(this.upscale.scale);
    dock.querySelector('#prepUpMaxSel').value = String(this.upscale.maxSide);
    const engSel = dock.querySelector('#prepUpEngineSel');
    if (!this.hasApi) engSel.value = 'local';
    engSel.onchange = () => {
      this.engineChoice = engSel.value;
      localStorage.setItem('lc_prep_engine', this.engineChoice);
    };
    dock.querySelector('#prepUpClose').onclick = () => this.closeEditorMode();

    dock.querySelector('#prepUpRunBtn').onclick = () => {
      const sc = Number(dock.querySelector('#prepUpScaleSel').value) || 2;
      const maxS = Number(dock.querySelector('#prepUpMaxSel').value) || 4096;
      const eng = engSel.value;
      this.upscale.scale = sc;
      this.upscale.maxSide = maxS;
      const payload = {
        parent_id: node.id,
        op: 'upscale',
        engine: eng,
        scale: sc,
        max_side: maxS,
        sharpness: this.upscale.sharpness,
        comfy_url: this.comfyUrl,
        comfy_workflow: this._parseComfyWorkflow(),
      };
      this.closeEditorMode();
      this._spawnNodeJob(payload, `超分 ${sc}×`, Math.min(maxS, node.width * sc), Math.min(maxS, node.height * sc));
    };
  }

  openText2ImgMode(pos = null) {
    this.mode = 'text2img';
    this.modeNodeId = null;
    this._positionCardPill();
    this._setModeBanner('✨ 新建 AI 生图节点');
    const dock = this.root.querySelector('#prepBottomDock');
    dock.hidden = false;
    dock.innerHTML = `
      <div class="prep-dock-row">
        <button id="prepT2iClose" type="button" class="prep-exit-pill compact">✕ 退出生图</button>
        <select id="prepT2iRatioSel" class="prep-dock-sel">
          <option value="16:9">16:9 横屏</option>
          <option value="9:16">9:16 竖屏</option>
          <option value="1:1">1:1 方形</option>
          <option value="4:3">4:3 标准</option>
        </select>
        <input id="prepT2iPrompt" class="prep-dock-input" type="text" placeholder="描述你想用 AI 生成的二次元原画内容..." />
        <select id="prepT2iEngineSel" class="prep-dock-sel">
          <option value="banana3">Banana3 / Gemini 生图</option>
          <option value="gpt">GPT Image 生图</option>
        </select>
        <button id="prepT2iRunBtn" type="button" class="btn primary prep-dock-go">✨ 生成新节点</button>
      </div>
    `;
    const engSel = dock.querySelector('#prepT2iEngineSel');
    if (this.engineChoice === 'gpt') engSel.value = 'gpt';
    dock.querySelector('#prepT2iClose').onclick = () => this.closeEditorMode();
    dock.querySelector('#prepT2iPrompt').focus();

    dock.querySelector('#prepT2iRunBtn').onclick = () => {
      const p = dock.querySelector('#prepT2iPrompt').value.trim();
      if (!p) { this.showToast('请输入 AI 生图描述'); return; }
      const rKey = dock.querySelector('#prepT2iRatioSel').value;
      const payload = {
        parent_id: 'root',
        op: 'text2img',
        engine: engSel.value,
        ratio: rKey,
        prompt: p,
        x: pos?.x,
        y: pos?.y,
      };
      this.closeEditorMode();
      this._spawnNodeJob(payload, `AI生图 · ${p.slice(0, 12)}`, rKey === '9:16' ? 768 : 1344, rKey === '9:16' ? 1344 : 768, pos);
    };
  }

  /**
   * TapNow 核心体验：非阻塞立即沿连线长出「生成中」占位卡，生成完无缝替换为高清成品卡；
   * 若超时或报错，直接在该分支卡内优雅展示原因并提供一键「重试」或「关闭」！
   */
  async _spawnNodeJob(payload, title, estW, estH, customPos = null) {
    const parent = this._getNode(payload.parent_id) || this._getNode('root') || { id: 'root', x: 90, y: 140 };
    const existingSibs = [
      ...(this.board.nodes || []).filter((n) => n.parent_id === parent.id),
      ...this.pendingJobs.filter((j) => j.parent_id === parent.id),
    ];
    const job = {
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      parent_id: payload.op === 'text2img' ? null : parent.id,
      title,
      width: estW || 1920,
      height: estH || 1080,
      x: Number.isFinite(customPos?.x) ? customPos.x : Math.round(parent.x + 420),
      y: Number.isFinite(customPos?.y) ? customPos.y : Math.round(parent.y + (existingSibs.length - 0.35) * 300),
      status: 'running',
      error: '',
      retryPayload: payload,
    };
    this.pendingJobs.push(job);
    this.render();

    try {
      const res = await this.api.prepRunNode(this.projectId, { ...payload, x: job.x, y: job.y });
      this.pendingJobs = this.pendingJobs.filter((j) => j.id !== job.id);
      this.board = res.board;
      this.selectedId = res.node.id;
      this._imgCacheBust = Date.now();
      this.render();
      this.showToast(`分支节点已生成：${res.node.title}`);
    } catch (e) {
      job.status = 'error';
      job.error = String(e?.message || e || '生成失败');
      this.render();
      this.showToast(`节点生成失败：${job.error}`);
    }
  }

  async _deleteNode(nodeId) {
    if (!nodeId || nodeId === 'root' || !this.projectId) return;
    try {
      const res = await this.api.prepSaveLayout(this.projectId, { delete_id: nodeId });
      this.board = res.board;
      this.selectedId = 'root';
      this.closeEditorMode();
      this.render();
      this.showToast('已删除分支节点');
    } catch (e) {
      this.showToast(`删除失败：${e.message}`);
    }
  }

  _parseComfyWorkflow() {
    if (!this.comfyWorkflowText) return null;
    try { return JSON.parse(this.comfyWorkflowText); } catch { return null; }
  }

  async _promoteNode(nodeId) {
    if (!this.projectId || !nodeId || nodeId === 'root') return;
    const splitCnt = Number(this.getSplitLayerCount?.() || 0);
    if (splitCnt > 0) {
      const ok = typeof window.appConfirm === 'function'
        ? await window.appConfirm(
            `当前工程已有 ${splitCnt} 个已拆分图层。\n将此节点「设为终稿」会替换 L00 底层参考原画（旧原画会自动备份，随时可按 Ctrl+Z 或点顶部「↩ 撤回 L00」一键恢复）。\n\n确定要替换 L00 原画吗？`,
            { title: '替换工程 L00 底图', okText: '确认替换' }
          )
        : window.confirm(
            `当前工程已有 ${splitCnt} 个已拆分图层。\n将此节点「设为终稿」会替换 L00 底层参考原画（旧原画会自动备份，随时可按 Ctrl+Z 或点顶部「↩ 撤回 L00」一键恢复）。\n\n确定要替换 L00 原画吗？`
          );
      if (!ok) return;
    }
    try {
      const node = this._getNode(nodeId);
      const res = await this.api.prepPromoteNode(this.projectId, nodeId);
      this.board = res.board || this.board;
      this.backupsCount = Number(res.backups_count || this.backupsCount);
      this._imgCacheBust = Date.now();
      this.render();
      await this.onPromotedToL00?.({ promotedNodeId: nodeId, title: node?.title || nodeId, width: res.width, height: res.height });
      this.showToast(`已锁定为工程 L00 终稿（${res.width}×${res.height} · 旧原画已自动备份，按 Ctrl+Z 可随时撤回）`, 4800);
    } catch (e) {
      this.showToast(`设为终稿失败：${e.message}`);
    }
  }
}
