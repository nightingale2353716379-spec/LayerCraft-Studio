/**
 * LayerCraft Studio · 统一 REST API + SSE 实时事件流客户端
 */
async function parseJsonSafe(r) {
  const txt = await r.text();
  try {
    return JSON.parse(txt);
  } catch (_e) {
    const clean = txt.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
    return { ok: false, error: `HTTP ${r.status}${clean ? ` · ${clean}` : ''}` };
  }
}

export const API = {
  async getProjects() {
    const r = await fetch('/api/v1/projects');
    return parseJsonSafe(r);
  },

  async createProject(formData) {
    const r = await fetch('/api/v1/projects', { method: 'POST', body: formData });
    return parseJsonSafe(r);
  },

  async createDemoProject(force = false) {
    const r = await fetch('/api/v1/projects/create-demo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
    });
    return parseJsonSafe(r);
  },

  async deleteProject(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
    return parseJsonSafe(r);
  },

  async importPsd(formData) {
    const r = await fetch('/api/v1/projects/import-psd', { method: 'POST', body: formData });
    return parseJsonSafe(r);
  },

  async getLayerVersions(projectId, layerId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/versions`);
    return r.json();
  },

  async redrawLayer(projectId, layerId, payload) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/redraw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async rollbackLayer(projectId, layerId, versionId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version_id: versionId }),
    });
    return r.json();
  },

  async getProject(projectId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async getSettings() {
    const r = await fetch(`/api/v1/settings?_t=${Date.now()}`, { cache: 'no-store' });
    return r.json();
  },

  async saveSettings(patch) {
    const r = await fetch('/api/v1/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    return r.json();
  },

  async testApi(payload) {
    const r = await fetch('/api/v1/settings/test-api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return r.json();
  },

  async aiChat(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId || '_default')}/ai-chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return r.json();
  },

  async saveTree(projectId, tree) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/tree`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tree }),
    });
    return r.json();
  },

  async saveStyle(projectId, nodeId, { blend_mode, opacity }) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(nodeId)}/style`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blend_mode, opacity }),
    });
    return r.json();
  },

  async saveReview(projectId, layerId, { status, note }) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, note }),
    });
    return r.json();
  },

  async bakeOffset(projectId, layerId, dx, dy) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/offset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dx, dy }),
    });
    return r.json();
  },

  async applyBrush(projectId, layerId, strokes, selection = null) {
    const body = selection ? { strokes, selection } : { strokes };
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/brush`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return r.json();
  },

  async fillSelectionPixels(projectId, layerId, payload) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/fill-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return parseJsonSafe(r);
  },

  async adjustLayerColor(projectId, layerId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/layers/${encodeURIComponent(layerId)}/color-adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async exportFxSequence(projectId, layerId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/layers/${encodeURIComponent(layerId)}/export-fx-sequence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async extractSublayer(projectId, layerId, payload) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return parseJsonSafe(r);
  },

  async clearSelectionPixels(projectId, layerId, payload) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/clear-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return parseJsonSafe(r);
  },

  async duplicateLayer(projectId, layerId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/duplicate`, {
      method: 'POST',
    });
    return parseJsonSafe(r);
  },

  async mergeLayers(projectId, layerIds) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layers/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layer_ids: layerIds }),
    });
    return parseJsonSafe(r);
  },

  async antialiasLayer(projectId, layerId, { strength = 1.0, defringe = true } = {}) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/layer/${encodeURIComponent(layerId)}/antialias`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strength, defringe }),
    });
    return r.json();
  },

  async saveAnnotation(projectId, { layer_id, note, image_data_url }) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/annotate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layer_id, note, image_data_url }),
    });
    return r.json();
  },

  async autoSort(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/auto-sort`, { method: 'POST' });
    return r.json();
  },

  async scanDefects(projectId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/qc-scan`, { method: 'POST' });
    return r.json();
  },

  async autoFixDefects(projectId, issues) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/qc-fix`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issues }),
    });
    return r.json();
  },

  async getPlanTemplates() {
    const r = await fetch('/api/v1/presets/templates');
    return r.json();
  },

  async planLayers(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/plan-layers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async createLayer(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/layers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async updateLayerMeta(projectId, layerId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/layers/${encodeURIComponent(layerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async deleteLayerNode(projectId, layerId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/layers/${encodeURIComponent(layerId)}`, {
      method: 'DELETE',
    });
    return r.json();
  },

  async uploadLayerPng(projectId, layerId, file, extra = {}) {
    const fd = new FormData();
    fd.append('file', file);
    for (const [k, v] of Object.entries(extra)) {
      if (v != null && v !== '') fd.append(k, String(v));
    }
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/layers/${encodeURIComponent(layerId)}/upload`, {
      method: 'POST',
      body: fd,
    });
    return r.json();
  },

  async exportContractPrompt(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/export-prompt`);
    return r.json();
  },

  async runSplit(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/run-split`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async getSplitStatus(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/split-status`);
    return r.json();
  },

  async cancelSplit(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/split-cancel`, {
      method: 'POST',
    });
    return r.json();
  },

  layerImageUrl(projectId, layer, quality = '2k') {
    const q = String(quality || '2k');
    const fmt = q === 'full' ? '' : '&fmt=webp';
    if (layer.is_original) {
      return `/api/project/${encodeURIComponent(projectId)}/image/original?quality=${encodeURIComponent(q)}${fmt}&v=${Math.floor(layer.mtime || 0)}`;
    }
    return `/api/project/${encodeURIComponent(projectId)}/image/layer/${encodeURIComponent(layer.id)}?quality=${encodeURIComponent(q)}${fmt}&v=${Math.floor(layer.mtime || 0)}`;
  },

  async checkAppUpdate() {
    const r = await fetch('/api/v1/update/check');
    return r.json();
  },

  async startAppUpdate(downloadUrl, versionTag) {
    const r = await fetch('/api/v1/update/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ download_url: downloadUrl, version: versionTag }),
    });
    return r.json();
  },

  async getAppUpdateStatus() {
    const r = await fetch('/api/v1/update/status', { cache: 'no-store' });
    return r.json();
  },

  async getStorageInfo() {
    const r = await fetch('/api/v1/system/storage', { cache: 'no-store' });
    return r.json();
  },

  async saveStorageSettings(payload) {
    const r = await fetch('/api/v1/system/storage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  },

  async pickFolder(title = '选择文件夹') {
    const r = await fetch('/api/v1/system/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    return r.json();
  },

  async openFolder(kind = 'outputs', projectId = '') {
    const r = await fetch('/api/v1/system/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, project_id: projectId }),
    });
    return r.json();
  },

  async openOutputsDir() {
    return this.openFolder('outputs');
  },

  async renameProject(projectId, title) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    return r.json();
  },

  async clearPreviewCache() {
    const r = await fetch('/api/v1/system/clear-cache', { method: 'POST' });
    return r.json();
  },

  async getSystemMetrics() {
    const r = await fetch('/api/v1/system/metrics', { cache: 'no-store' });
    return r.json();
  },

  async listCheckpoints(projectId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/checkpoints`, { cache: 'no-store' });
    return r.json();
  },

  async createCheckpoint(projectId, label = '', opts = {}) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label,
        tag: opts.tag || 'manual',
        max_checkpoints: Number(opts.maxCheckpoints || 40),
      }),
    });
    return r.json();
  },

  async restoreCheckpoint(projectId, checkpointId) {
    const r = await fetch(`/api/project/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    return r.json();
  },

  thumbUrl(projectId, layer, opts = {}) {
    const clip = opts.clip === 'layer' ? 'layer' : 'document';
    const size = Number(opts.size) || (clip === 'layer' ? 128 : 96);
    return `/api/project/${encodeURIComponent(projectId)}/thumb/${encodeURIComponent(layer.id)}?fmt=webp&clip=${clip}&size=${size}&v=${Math.floor(layer.mtime || 0)}`;
  },

  subscribeEvents(onEvent) {
    let es = null;
    let closed = false;
    const eventTypes = ['layer_updated', 'progress_updated', 'review_changed', 'style_changed', 'tree_changed', 'project_created', 'settings_updated'];

    function connect() {
      if (closed) return;
      es = new EventSource('/api/v1/events');
      for (const t of eventTypes) {
        es.addEventListener(t, (ev) => {
          try {
            onEvent(t, JSON.parse(ev.data));
          } catch (e) {}
        });
      }
      es.onerror = () => {
        if (es) es.close();
        if (!closed) setTimeout(connect, 3000);
      };
    }
    connect();
    return () => {
      closed = true;
      if (es) es.close();
    };
  },

  // --- 「前置」无限节点画布 API（超分 / 扩图 / 局部重绘 / ComfyUI / 设为 L00） ---
  prepNodeImageUrl(projectId, nodeId, q = 'preview', v = 0) {
    return `/api/v1/projects/${encodeURIComponent(projectId)}/prep/node/${encodeURIComponent(nodeId)}/image?q=${encodeURIComponent(q)}&v=${v}`;
  },

  async prepGetBoard(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/board`);
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async prepSaveLayout(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/board/layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async prepUploadNode(projectId, file, parentId = 'root', pos = null) {
    const fd = new FormData();
    fd.append('file', file);
    if (parentId) fd.append('parent_id', parentId);
    if (pos?.standalone) fd.append('standalone', '1');
    if (pos && Number.isFinite(pos.x)) fd.append('x', String(pos.x));
    if (pos && Number.isFinite(pos.y)) fd.append('y', String(pos.y));
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/node/upload`, {
      method: 'POST',
      body: fd,
    });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async prepRunNode(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/node/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async prepOutpaintTemplate(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/outpaint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, mode: 'template' }),
    });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async prepPromoteNode(projectId, nodeId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/node/${encodeURIComponent(nodeId)}/promote`, {
      method: 'POST',
    });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async prepUndo(projectId) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/prep/undo`, {
      method: 'POST',
    });
    const d = await r.json();
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  },

  async getLocalEngines(comfyUrl = '') {
    const qs = comfyUrl ? `?comfy_url=${encodeURIComponent(comfyUrl)}` : '';
    const r = await fetch(`/api/v1/local-engines${qs}`, { cache: 'no-store' });
    return parseJsonSafe(r);
  },

  async pingComfyUI(url = 'http://127.0.0.1:8188') {
    const r = await fetch('/api/v1/local-engines/comfyui/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    return parseJsonSafe(r);
  },

  async runSeeThroughSplit(projectId, mode = 'nf4_1280') {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/run-seethrough`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    return parseJsonSafe(r);
  },

  async runComfyUiSplit(projectId, payload) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/run-comfyui-split`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return parseJsonSafe(r);
  },

  async saveLcproj(projectId, { pickDialog = true, targetPath = '' } = {}) {
    const r = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/save-lcproj`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pick_dialog: pickDialog, target_path: targetPath }),
    });
    return parseJsonSafe(r);
  },

  async openLcproj({ filePath = '' } = {}) {
    const r = await fetch('/api/v1/projects/open-lcproj', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: filePath }),
    });
    return parseJsonSafe(r);
  },

  async revealFile(path) {
    const r = await fetch('/api/v1/system/reveal-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    return parseJsonSafe(r);
  },
};
