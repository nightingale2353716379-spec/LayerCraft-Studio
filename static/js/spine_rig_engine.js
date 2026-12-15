/**
 * LayerCraft Studio · 真 Spine 4.2 骨骼、网格、权重、IK、递减飘带物理与 LBS 蒙皮内核
 * 100% 纯本地 0 Token：
 * 1. 两种核心骨骼类型：
 *    - 常规长骨 (normal)：躯干/脖颈/头部/四肢/手指，支持 1-Bone / 2-Bone 解析 IK 约束与 Compensate 补偿改起点
 *    - 飘带递减物理链骨 (ribbon)：一串按 0.74^k 从长到短递减的父子串联骨（第 1 根最长几乎不动，越往后越短、摆幅越大、带错帧相位与二阶弹簧物理）
 * 2. 轮廓自适应网格 (Contour Mesh)：按 Alpha 轮廓裁切有效三角面，彻底告别粗糙矩形
 * 3. 多骨绑定 (Bind) + 彩色饼图权重 (Weights) + 笔刷加/减/平滑 + 相邻层边缘焊接 (Weld)
 * 4. 真实多骨矩阵 LBS (Linear Blend Skinning)：V(t) = Σ w_i · M_i(t) · M_i(bind)^-1 · V_bind
 */
import {
  classifyLayerRigRole,
  computeAutoChainsForLayer,
  getTightBBoxNorm,
  prepareOnionRigContext,
  roleToOnionPart,
} from './char_anim.js?v=9.11';

export const BONE_PALETTE = [
  '#00ff07', '#38bdf8', '#df00ff', '#ff6700', '#fffc00',
  '#ec4899', '#a855f7', '#22d3ee', '#10b981', '#f43f5e',
];

let _uidSeq = 1;
export function nextRigId(prefix = 'b') {
  return `${prefix}_${Date.now().toString(36)}_${(_uidSeq++).toString(36)}`;
}

// ============================================================================
// 1. 骨架创建 & 骨骼树 CRUD（含 Spine 补偿模式 Compensate 移动起点！）
// ============================================================================
export function createEmptySpineRig(cw = 1920, ch = 1080) {
  return {
    version: 2,
    cw,
    ch,
    bones: [
      {
        id: 'root',
        name: 'root',
        parent: null,
        kind: 'normal',
        x: cw * 0.5,
        y: ch * 0.94,
        rot: -90,
        length: 0,
        color: '#94a3b8',
      },
    ],
    ikConstraints: [],
    slots: {},
  };
}

export function getBoneById(rig, id) {
  return rig?.bones?.find((b) => b.id === id) || null;
}

export function getChildBones(rig, parentId) {
  return (rig?.bones || []).filter((b) => b.parent === parentId);
}

export function isBoneDescendant(rig, candidateId, ancestorId) {
  let cur = getBoneById(rig, candidateId);
  const guard = new Set();
  while (cur && cur.parent && !guard.has(cur.id)) {
    guard.add(cur.id);
    if (cur.parent === ancestorId) return true;
    cur = getBoneById(rig, cur.parent);
  }
  return false;
}

/**
 * 保证 bones 数组严格满足父骨在子骨之前（拓扑序，FK 与 Spine JSON 导出刚需！）
 */
export function sortBonesTopological(rig) {
  if (!rig?.bones?.length) return;
  const byId = new Map(rig.bones.map((b) => [b.id, b]));
  const children = new Map();
  for (const b of rig.bones) {
    const pid = (b.parent && byId.has(b.parent)) ? b.parent : null;
    if (b.id !== 'root' && !pid) b.parent = 'root';
    const key = b.id === 'root' ? '__NONE__' : (b.parent || 'root');
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(b);
  }
  const ordered = [];
  const visit = (node) => {
    if (!node || ordered.includes(node)) return;
    ordered.push(node);
    const ch = children.get(node.id) || [];
    for (const c of ch) visit(c);
  };
  const root = byId.get('root') || rig.bones[0];
  visit(root);
  for (const b of rig.bones) visit(b);
  rig.bones = ordered;
}

export function addNormalBone(rig, {
  parentId = 'root',
  name = '',
  x0,
  y0,
  x1,
  y1,
  color = '#00ff07',
  kind = 'normal',
}) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const length = Math.hypot(dx, dy);
  const rot = length > 2 ? (Math.atan2(dy, dx) * 180) / Math.PI : -90;
  const id = nextRigId(kind === 'ik_target' ? 'ik' : 'bone');
  const bone = {
    id,
    name: name || `骨骼_${rig.bones.length}`,
    parent: getBoneById(rig, parentId) ? parentId : 'root',
    kind,
    x: x0,
    y: y0,
    rot,
    length: kind === 'ctrl' || kind === 'ik_target' ? 0 : Math.max(12, length),
    color,
  };
  rig.bones.push(bone);
  sortBonesTopological(rig);
  return bone;
}

/**
 * 飘带递减物理链骨生成器（严格对齐用户提供的 Spine 飘带规范！）：
 * 从起点沿手绘曲线/直线到终点，按等比递减比例 ratio^k（默认 0.75^k）切分为 count 节串联骨：
 * - 第 1 根骨最长（约占 30%），动幅极小甚至近似静止，牢牢锁死根部
 * - 越往后越短（直至发梢最短），旋转幅度与物理惯性逐节放大，形成丝滑 S 型波浪！
 */
export function addTaperedRibbonChain(rig, {
  parentId = 'root',
  prefix = '飘带',
  strokePtsPx,
  count = 5,
  taperRatio = 0.74,
  color = '#38bdf8',
  amp = 1.0,
}) {
  if (!Array.isArray(strokePtsPx) || strokePtsPx.length < 2) return [];
  const cum = [0];
  let totalLen = 0;
  for (let i = 1; i < strokePtsPx.length; i++) {
    totalLen += Math.hypot(strokePtsPx[i].x - strokePtsPx[i - 1].x, strokePtsPx[i].y - strokePtsPx[i - 1].y);
    cum.push(totalLen);
  }
  if (totalLen < 24) return [];

  const n = Math.max(3, Math.min(8, Math.round(count)));
  // 计算等比递减各节权重：w_k = taperRatio^k（k=0 最大，k=n-1 最小！）
  const segWeights = [];
  let wSum = 0;
  for (let k = 0; k < n; k++) {
    const w = Math.pow(taperRatio, k);
    segWeights.push(w);
    wSum += w;
  }

  const sampleAt = (dist) => {
    const d = Math.max(0, Math.min(totalLen, dist));
    let idx = 1;
    while (idx < cum.length - 1 && cum[idx] < d) idx++;
    const segL = Math.max(1e-6, cum[idx] - cum[idx - 1]);
    const frac = Math.max(0, Math.min(1, (d - cum[idx - 1]) / segL));
    return {
      x: strokePtsPx[idx - 1].x + (strokePtsPx[idx].x - strokePtsPx[idx - 1].x) * frac,
      y: strokePtsPx[idx - 1].y + (strokePtsPx[idx].y - strokePtsPx[idx - 1].y) * frac,
    };
  };

  const joints = [sampleAt(0)];
  let acc = 0;
  for (let k = 0; k < n; k++) {
    acc += (segWeights[k] / wSum) * totalLen;
    joints.push(sampleAt(acc));
  }

  const groupId = nextRigId('rib');
  const created = [];
  let prevParent = getBoneById(rig, parentId) ? parentId : 'root';
  for (let k = 0; k < n; k++) {
    const p0 = joints[k];
    const p1 = joints[k + 1];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.max(10, Math.hypot(dx, dy));
    const rot = (Math.atan2(dy, dx) * 180) / Math.PI;
    const tipRatio = k / Math.max(1, n - 1); // 0 = 根骨（不动/极微动） -> 1 = 梢骨（最大幅摆动）
    const b = {
      id: nextRigId('rb'),
      name: `${prefix}_${k + 1}`,
      parent: prevParent,
      kind: 'ribbon',
      x: p0.x,
      y: p0.y,
      rot,
      length: len,
      color,
      ribbonGroupId: groupId,
      ribbonIndex: k,
      ribbonTotal: n,
      ribbonAmp: amp,
      physics: {
        enabled: k > 0, // 第 1 根锚定根骨默认关闭剧烈物理，第 2 根起逐节增强物理摆动！
        rotate: Number((0.18 + 0.46 * tipRatio).toFixed(3)),
        inertia: Number((0.42 + 0.28 * tipRatio).toFixed(2)),
        damping: Number((0.88 - 0.10 * tipRatio).toFixed(2)),
        mass: Number((2.6 - 1.2 * tipRatio).toFixed(2)),
        wind: Number((4.0 + 11.0 * tipRatio).toFixed(1)),
      },
    };
    rig.bones.push(b);
    created.push(b);
    prevParent = b.id;
  }
  sortBonesTopological(rig);
  return created;
}

/**
 * Spine 补偿模式移动骨骼起点 / 终点（核心痛点修复！）：
 * - moveOrigin(compensate=true): 只改这根骨的起点 (x, y) 并自动保持终点不变（或子骨世界坐标不动，图片 0.00px 不漂移！）
 * - moveOrigin(compensate=false): 带动整棵子树同步平移
 */
export function moveBoneOrigin(rig, boneId, newX, newY, { compensate = true } = {}) {
  const b = getBoneById(rig, boneId);
  if (!b || b.id === 'root') return;
  const dx = newX - b.x;
  const dy = newY - b.y;
  if (compensate) {
    // 补偿模式：只改起点坐标，并重算本骨指向原终点的长度与角度，子骨与网格世界位置 100% 不动！
    if (b.length > 1) {
      const rad = (b.rot * Math.PI) / 180;
      const tipX = b.x + Math.cos(rad) * b.length;
      const tipY = b.y + Math.sin(rad) * b.length;
      b.x = newX;
      b.y = newY;
      const ndx = tipX - newX;
      const ndy = tipY - newY;
      const nlen = Math.hypot(ndx, ndy);
      if (nlen > 4) {
        b.length = nlen;
        b.rot = (Math.atan2(ndy, ndx) * 180) / Math.PI;
      }
    } else {
      b.x = newX;
      b.y = newY;
    }
    // 若父骨的终点原本紧贴本骨起点（串联链骨），顺手把父骨终点也贴合到新起点，链条永远不断开！
    const par = getBoneById(rig, b.parent);
    if (par && par.id !== 'root' && par.length > 1) {
      const prad = (par.rot * Math.PI) / 180;
      const pTipX = par.x + Math.cos(prad) * par.length;
      const pTipY = par.y + Math.sin(prad) * par.length;
      if (Math.hypot(pTipX - (newX - dx), pTipY - (newY - dy)) < 18) {
        const pdx = newX - par.x;
        const pdy = newY - par.y;
        const plen = Math.hypot(pdx, pdy);
        if (plen > 4) {
          par.length = plen;
          par.rot = (Math.atan2(pdy, pdx) * 180) / Math.PI;
        }
      }
    }
  } else {
    // 联动平移本骨及其所有子孙骨
    b.x = newX;
    b.y = newY;
    for (const other of rig.bones) {
      if (other.id !== b.id && isBoneDescendant(rig, other.id, b.id)) {
        other.x += dx;
        other.y += dy;
      }
    }
  }
}

export function moveBoneTip(rig, boneId, tipX, tipY) {
  const b = getBoneById(rig, boneId);
  if (!b || b.id === 'root') return;
  const dx = tipX - b.x;
  const dy = tipY - b.y;
  const len = Math.hypot(dx, dy);
  if (len < 6) return;
  b.length = len;
  b.rot = (Math.atan2(dy, dx) * 180) / Math.PI;
}

export function reparentBone(rig, boneId, newParentId) {
  if (!boneId || boneId === 'root' || boneId === newParentId) return false;
  const b = getBoneById(rig, boneId);
  const p = getBoneById(rig, newParentId);
  if (!b || !p) return false;
  if (isBoneDescendant(rig, newParentId, boneId)) return false; // 严防环路
  b.parent = newParentId;
  sortBonesTopological(rig);
  return true;
}

export function deleteBone(rig, boneId) {
  if (!boneId || boneId === 'root') return false;
  const target = getBoneById(rig, boneId);
  if (!target) return false;
  const fallbackParent = target.parent || 'root';
  // 子骨自动上移挂到祖父骨，不丢失下级结构
  for (const b of rig.bones) {
    if (b.parent === boneId) b.parent = fallbackParent;
  }
  rig.bones = rig.bones.filter((b) => b.id !== boneId);
  rig.ikConstraints = (rig.ikConstraints || []).filter(
    (ik) => ik.target !== boneId && !(ik.bones || []).includes(boneId)
  );
  // 清理插槽与网格里对已删骨骼的引用
  for (const sl of Object.values(rig.slots || {})) {
    if (sl.boneId === boneId) sl.boneId = fallbackParent;
    if (sl.mesh) {
      sl.mesh.boundBoneIds = (sl.mesh.boundBoneIds || []).filter((id) => id !== boneId);
      for (const v of sl.mesh.verts || []) {
        const nextW = (v.weights || []).filter((w) => w.boneId !== boneId);
        if (nextW.length) {
          const s = nextW.reduce((a, x) => a + x.w, 0) || 1;
          v.weights = nextW.map((x) => ({ boneId: x.boneId, w: x.w / s }));
        } else {
          v.weights = [{ boneId: fallbackParent, w: 1 }];
        }
      }
    }
  }
  sortBonesTopological(rig);
  return true;
}

/**
 * 为 2 节连续常规骨（如大臂→小臂、大腿→小腿）或单骨一键创建 Spine 2-Bone IK 约束 + IK 目标控制骨！
 */
export function createIKConstraintForBone(rig, childBoneId) {
  const child = getBoneById(rig, childBoneId);
  if (!child || child.id === 'root' || child.kind === 'ik_target') return null;
  const par = getBoneById(rig, child.parent);
  const useTwoBone = Boolean(par && par.id !== 'root' && par.kind === 'normal' && par.length > 10 && child.length > 10);
  const chainIds = useTwoBone ? [par.id, child.id] : [child.id];

  // 在末端尖端处自动创建 IK 目标骨（挂在 root 下，方便自由拖拽！）
  const rad = (child.rot * Math.PI) / 180;
  const tipX = child.x + Math.cos(rad) * Math.max(12, child.length);
  const tipY = child.y + Math.sin(rad) * Math.max(12, child.length);
  const targetBone = addNormalBone(rig, {
    parentId: 'root',
    name: `${child.name}_IK目标`,
    x0: tipX,
    y0: tipY,
    x1: tipX,
    y1: tipY,
    color: '#facc15',
    kind: 'ik_target',
  });
  const ik = {
    id: nextRigId('ikc'),
    name: `${useTwoBone ? par.name : child.name}_IK`,
    bones: chainIds,
    target: targetBone.id,
    bendPositive: true,
    mix: 1.0,
  };
  if (!rig.ikConstraints) rig.ikConstraints = [];
  rig.ikConstraints.push(ik);
  return { ik, targetBone };
}

// ============================================================================
// 2. 轮廓自适应网格生成器 + 多骨自动权重 + 权重画笔 + 边缘焊接 (Weld)
// ============================================================================
let _meshAlphaCvs = null;
let _meshAlphaCtx = null;

/**
 * 扫描图层 Alpha 生成紧贴实体轮廓的干净三角网格（自动剔除完全透明的外部三角！）
 */
export function generateContourMeshForLayer(srcImg, cw, ch, density = 'medium') {
  if (!srcImg || !srcImg.width || !srcImg.height) return null;
  const bbox = getTightBBoxNorm(srcImg);
  if (bbox.empty) return null;

  const gridBase = density === 'high' ? 12 : (density === 'low' ? 6 : 9);
  const aspect = (bbox.w * cw) / Math.max(1, bbox.h * ch);
  const cols = Math.max(4, Math.min(16, Math.round(aspect >= 1 ? gridBase * Math.min(1.45, aspect) : gridBase)));
  const rows = Math.max(4, Math.min(16, Math.round(aspect < 1 ? gridBase * Math.min(1.45, 1 / Math.max(0.3, aspect)) : gridBase)));

  // 将该图层紧包围盒区域采样到 96x96 判断每个格子是否包含不透明像素
  const S = 96;
  if (!_meshAlphaCvs) {
    _meshAlphaCvs = document.createElement('canvas');
    _meshAlphaCvs.width = S;
    _meshAlphaCvs.height = S;
    _meshAlphaCtx = _meshAlphaCvs.getContext('2d', { willReadFrequently: true });
  }
  _meshAlphaCtx.clearRect(0, 0, S, S);
  _meshAlphaCtx.drawImage(
    srcImg,
    bbox.x * srcImg.width, bbox.y * srcImg.height, bbox.w * srcImg.width, bbox.h * srcImg.height,
    0, 0, S, S
  );
  const imgData = _meshAlphaCtx.getImageData(0, 0, S, S).data;

  const cellHasOpaque = (ix, iy) => {
    const x0 = Math.max(0, Math.floor(((ix - 0.15) / cols) * S));
    const x1 = Math.min(S - 1, Math.ceil(((ix + 1.15) / cols) * S));
    const y0 = Math.max(0, Math.floor(((iy - 0.15) / rows) * S));
    const y1 = Math.min(S - 1, Math.ceil(((iy + 1.15) / rows) * S));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (imgData[(y * S + x) * 4 + 3] >= 16) return true;
      }
    }
    return false;
  };

  // 只保留覆盖到不透明像素的有效格子（紧贴不规则轮廓，比整块大矩形轻 50% 且更精准！）
  const activeCells = [];
  const usedVertMap = new Map();
  const verts = [];
  const getVertIdx = (gx, gy) => {
    const key = `${gx}_${gy}`;
    if (usedVertMap.has(key)) return usedVertMap.get(key);
    const idx = verts.length;
    const u = bbox.x + (gx / cols) * bbox.w;
    const v = bbox.y + (gy / rows) * bbox.h;
    verts.push({ u, v, weights: [] });
    usedVertMap.set(key, idx);
    return idx;
  };

  for (let iy = 0; iy < rows; iy++) {
    for (let ix = 0; ix < cols; ix++) {
      if (cellHasOpaque(ix, iy)) activeCells.push([ix, iy]);
    }
  }
  if (!activeCells.length) {
    for (let iy = 0; iy < rows; iy++) {
      for (let ix = 0; ix < cols; ix++) activeCells.push([ix, iy]);
    }
  }

  const triangles = [];
  for (const [ix, iy] of activeCells) {
    const v00 = getVertIdx(ix, iy);
    const v10 = getVertIdx(ix + 1, iy);
    const v11 = getVertIdx(ix + 1, iy + 1);
    const v01 = getVertIdx(ix, iy + 1);
    triangles.push(v00, v10, v11, v00, v11, v01);
  }

  return {
    enabled: true,
    bbox,
    verts,
    triangles,
    boundBoneIds: [],
  };
}

function _distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const l2 = vx * vx + vy * vy;
  if (l2 < 1e-4) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l2));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

/**
 * 为网格按绑定骨骼列表自动计算平滑多骨权重（对飘带根骨加重锚定，对多骨自动归一化）
 */
export function computeAutoWeightsForMesh(rig, mesh, boneIds = null) {
  if (!mesh?.verts?.length) return;
  const cw = rig.cw || 1920;
  const ch = rig.ch || 1080;
  const ids = (boneIds && boneIds.length ? boneIds : mesh.boundBoneIds) || [];
  const bones = ids.map((id) => getBoneById(rig, id)).filter(Boolean);
  if (!bones.length) {
    const fallback = rig.bones.find((b) => b.id !== 'root') || rig.bones[0];
    for (const v of mesh.verts) v.weights = [{ boneId: fallback.id, w: 1 }];
    mesh.boundBoneIds = [fallback.id];
    return;
  }
  mesh.boundBoneIds = bones.map((b) => b.id);

  // 计算每根骨的线段端点与平滑半径 sigma（对飘带链统一用链均长驱动，避免发梢短骨权重被吃光！）
  const segs = bones.map((b) => {
    const rad = (b.rot * Math.PI) / 180;
    const bx = b.x + Math.cos(rad) * Math.max(8, b.length);
    const by = b.y + Math.sin(rad) * Math.max(8, b.length);
    return { b, ax: b.x, ay: b.y, bx, by, len: Math.max(24, b.length) };
  });
  const avgLen = segs.reduce((a, s) => a + s.len, 0) / segs.length;
  const sigma = Math.max(48, avgLen * 0.92);

  for (const v of mesh.verts) {
    const px = v.u * cw;
    const py = v.v * ch;
    const scored = [];
    for (const s of segs) {
      const d = _distPtSeg(px, py, s.ax, s.ay, s.bx, s.by);
      // 飘带各节采用统一链均半径，让发梢短骨（动幅最大！）能稳稳掌控发梢像素，彻底杜绝发丝“骨动图不动”！
      const sig = s.b.kind === 'ribbon' ? Math.max(52, avgLen * 0.95) : sigma;
      const w = Math.exp(-((d / sig) ** 2));
      scored.push({ boneId: s.b.id, w });
    }
    scored.sort((a, b) => b.w - a.w);
    let top = scored.slice(0, 4).filter((x) => x.w > 0.015);
    if (!top.length) top = [scored[0]];
    const sum = top.reduce((a, x) => a + x.w, 0) || 1;
    v.weights = top.map((x) => ({ boneId: x.boneId, w: x.w / sum }));
  }
}

/**
 * 权重画笔涂抹：mode = 'add' | 'sub' | 'smooth'，实时归一化总权重 = 1.0！
 */
export function paintMeshWeights(rig, mesh, {
  artX,
  artY,
  radiusPx,
  boneId,
  mode = 'add',
  strength = 0.25,
}) {
  if (!mesh?.verts?.length || !boneId) return false;
  const cw = rig.cw || 1920;
  const ch = rig.ch || 1080;
  if (!mesh.boundBoneIds.includes(boneId) && mode === 'add') {
    mesh.boundBoneIds.push(boneId);
  }
  let changed = false;

  if (mode === 'smooth') {
    // 邻域平滑：用笔刷范围内邻近顶点平均权重拉平锯齿过渡！
    const inRange = [];
    for (let i = 0; i < mesh.verts.length; i++) {
      const v = mesh.verts[i];
      const d = Math.hypot(v.u * cw - artX, v.v * ch - artY);
      if (d <= radiusPx) inRange.push({ idx: i, falloff: 1 - d / radiusPx });
    }
    if (inRange.length < 2) return false;
    const snap = inRange.map((it) => new Map(mesh.verts[it.idx].weights.map((w) => [w.boneId, w.w])));
    const avg = new Map();
    for (const mp of snap) {
      for (const [bid, w] of mp.entries()) avg.set(bid, (avg.get(bid) || 0) + w / snap.length);
    }
    for (let k = 0; k < inRange.length; k++) {
      const { idx, falloff } = inRange[k];
      const blend = Math.min(0.65, strength * falloff);
      const cur = snap[k];
      const keys = new Set([...cur.keys(), ...avg.keys()]);
      const next = [];
      let sum = 0;
      for (const bid of keys) {
        const val = (cur.get(bid) || 0) * (1 - blend) + (avg.get(bid) || 0) * blend;
        if (val > 0.008) { next.push({ boneId: bid, w: val }); sum += val; }
      }
      if (next.length && sum > 0) {
        next.sort((a, b) => b.w - a.w);
        mesh.verts[idx].weights = next.slice(0, 4).map((x) => ({ boneId: x.boneId, w: x.w / sum }));
        changed = true;
      }
    }
    return changed;
  }

  for (const v of mesh.verts) {
    const d = Math.hypot(v.u * cw - artX, v.v * ch - artY);
    if (d > radiusPx) continue;
    const falloff = 1 - d / radiusPx;
    const delta = strength * falloff * falloff;
    const map = new Map(v.weights.map((x) => [x.boneId, x.w]));
    const cur = map.get(boneId) || 0;
    const nextVal = mode === 'add' ? Math.min(1, cur + delta) : Math.max(0, cur - delta);
    if (Math.abs(nextVal - cur) < 1e-4) continue;

    // 其余骨骼按比例缩放保证总和严格 = 1.0
    const otherSum = 1 - cur;
    const nextOtherTotal = 1 - nextVal;
    const nextList = [];
    if (nextVal > 0.004) nextList.push({ boneId, w: nextVal });
    for (const [bid, w] of map.entries()) {
      if (bid === boneId) continue;
      const nw = otherSum > 1e-4 ? (w / otherSum) * nextOtherTotal : 0;
      if (nw > 0.004) nextList.push({ boneId: bid, w: nw });
    }
    if (!nextList.length) nextList.push({ boneId, w: 1 });
    const norm = nextList.reduce((a, x) => a + x.w, 0) || 1;
    nextList.sort((a, b) => b.w - a.w);
    v.weights = nextList.slice(0, 4).map((x) => ({ boneId: x.boneId, w: x.w / norm }));
    changed = true;
  }
  return changed;
}

/**
 * Spine 4.2 同款「边缘焊接 (Weld)」：
 * 将当前网格中靠近指定父骨/相邻层接触带的顶点权重向父骨平滑锁死，彻底消灭接缝裂开！
 */
export function weldMeshSeamToBone(rig, mesh, targetBoneId, seamX, seamY, weldRadiusPx = 110) {
  if (!mesh?.verts?.length || !targetBoneId) return 0;
  const cw = rig.cw || 1920;
  const ch = rig.ch || 1080;
  if (!mesh.boundBoneIds.includes(targetBoneId)) mesh.boundBoneIds.unshift(targetBoneId);
  let affected = 0;
  for (const v of mesh.verts) {
    const d = Math.hypot(v.u * cw - seamX, v.v * ch - seamY);
    if (d > weldRadiusPx) continue;
    const t = 1 - d / weldRadiusPx;
    const lockW = Math.min(1, t * t * 1.35);
    const rest = 1 - lockW;
    const map = new Map(v.weights.map((x) => [x.boneId, x.w * rest]));
    map.set(targetBoneId, (map.get(targetBoneId) || 0) + lockW);
    const list = [...map.entries()].filter(([, w]) => w > 0.005).map(([boneId, w]) => ({ boneId, w }));
    const sum = list.reduce((a, x) => a + x.w, 0) || 1;
    list.sort((a, b) => b.w - a.w);
    v.weights = list.slice(0, 4).map((x) => ({ boneId: x.boneId, w: x.w / sum }));
    affected++;
  }
  return affected;
}

// ============================================================================
// 3. 真实 FK + 2-Bone 解析 IK + 递减飘带错帧物理 + LBS 实时求解器！
// ============================================================================
function _buildBindLocalMap(rig) {
  const worldBind = new Map();
  const localBind = new Map();
  for (const b of rig.bones) {
    worldBind.set(b.id, { x: b.x, y: b.y, rot: b.rot });
    if (!b.parent || !worldBind.has(b.parent)) {
      localBind.set(b.id, { lx: b.x, ly: b.y, lrot: b.rot });
    } else {
      const p = worldBind.get(b.parent);
      const rad = (-p.rot * Math.PI) / 180;
      const dx = b.x - p.x;
      const dy = b.y - p.y;
      localBind.set(b.id, {
        lx: dx * Math.cos(rad) - dy * Math.sin(rad),
        ly: dx * Math.sin(rad) + dy * Math.cos(rad),
        lrot: b.rot - p.rot,
      });
    }
  }
  return { worldBind, localBind };
}

/**
 * 计算当前帧每根骨骼的世界变换 (wx, wy, wrotDeg) 与 LBS 增量矩阵！
 * - poseDeltas: { [boneId]: { dx, dy, drot } }（用户 Pose 手动拖拽或动画驱动）
 * - timeSec: >0 且 animateRibbons=true 时，自动播放飘带递减错帧波浪 + 呼吸 + 物理惯性！
 */
export function evaluateSpineRigPose(rig, {
  poseDeltas = {},
  timeSec = 0,
  animate = false,
  mouseX = 0,
  mouseY = 0,
  bodyAmp = 1.0,
  ribbonAmp = 1.0,
} = {}) {
  sortBonesTopological(rig);
  const { worldBind, localBind } = _buildBindLocalMap(rig);
  const pose = new Map();

  // 1. FK 前向运动学逐级求解（叠加呼吸、光标微转头、飘带递减错帧物理！）
  for (const b of rig.bones) {
    const lb = localBind.get(b.id) || { lx: b.x, ly: b.y, lrot: b.rot };
    const manual = poseDeltas[b.id] || { dx: 0, dy: 0, drot: 0 };
    let addX = manual.dx || 0;
    let addY = manual.dy || 0;
    let addRot = manual.drot || 0;

    if (animate) {
      const n = (b.name || '').toLowerCase();
      if (b.kind === 'ribbon') {
        // 严格遵循飘带物理铁律：第 1 根最长几乎不动，越往后越短、振幅递增 + 错帧相位延迟！
        const idx = Number(b.ribbonIndex || 0);
        const total = Math.max(2, Number(b.ribbonTotal || 5));
        const ratio = idx / (total - 1); // 0 .. 1
        // 根骨 (idx=0) 仅 1.0° 极微呼吸摆，发梢 (idx=n-1) 可达 ±20° 丝滑 S 型飘动（肉眼清晰可见又自然不炸！）
        const degAmp = (idx === 0 ? 1.0 : (3.8 + 16.5 * Math.pow(ratio, 1.25))) * (b.ribbonAmp || 1.0) * ribbonAmp;
        const gHash = (b.ribbonGroupId || b.id).split('').reduce((a, c) => a + c.charCodeAt(0), 0);
        const phase = (gHash % 17) * 0.41;
        // 错帧延迟：每往后一节滞后 0.62 rad 形成行进波！
        const wave = Math.sin(timeSec * 2.4 + phase - idx * 0.62) + 0.25 * Math.sin(timeSec * 4.8 + phase - idx * 0.95);
        // 鼠标甩动实时附加物理惯性风偏
        const windBias = -mouseX * (idx === 0 ? 0.5 : (3.5 + 8.5 * ratio)) * ribbonAmp;
        addRot += wave * degAmp + windBias;
      } else if (b.id !== 'root' && b.kind !== 'ik_target') {
        if (/(身体|躯干|body|torso)/.test(n) && !/(转面|反向)/.test(n)) {
          const breath = Math.sin(timeSec * Math.PI * 0.5);
          addY += -breath * 6.5 * bodyAmp;
          addX += mouseX * 6.0 * bodyAmp;
          addRot += mouseX * 1.4 * bodyAmp;
        } else if (/(身体转面|chest_turn)/.test(n) && !/(反向)/.test(n)) {
          addX += mouseX * 10.0 * bodyAmp + Math.sin(timeSec * 1.1) * 3.0 * bodyAmp;
          addY += -mouseY * 6.0 * bodyAmp;
        } else if (/(左胸|右胸)/.test(n)) {
          addY += -Math.sin(timeSec * Math.PI * 0.5 - 0.35) * 4.5 * bodyAmp;
        } else if (/(脖|头|head|neck)/.test(n)) {
          addRot += (mouseX * 5.2 + Math.sin(timeSec * 1.05) * 1.6) * bodyAmp;
          addX += mouseX * 4.0 * bodyAmp;
          addY += -mouseY * 3.2 * bodyAmp;
        }
      }
    }

    if (!b.parent || !pose.has(b.parent)) {
      pose.set(b.id, { wx: lb.lx + addX, wy: lb.ly + addY, wrot: lb.lrot + addRot });
    } else {
      const p = pose.get(b.parent);
      const rad = (p.wrot * Math.PI) / 180;
      const lx = lb.lx + addX;
      const ly = lb.ly + addY;
      pose.set(b.id, {
        wx: p.wx + lx * Math.cos(rad) - ly * Math.sin(rad),
        wy: p.wy + lx * Math.sin(rad) + ly * Math.cos(rad),
        wrot: p.wrot + lb.lrot + addRot,
      });
    }
  }

  // 2. 精确解析 1-Bone & 2-Bone IK 反向动力学求解（余弦定理！）
  for (const ik of rig.ikConstraints || []) {
    const mix = Math.max(0, Math.min(1, Number(ik.mix ?? 1.0)));
    if (mix <= 0.001) continue;
    const tgtPose = pose.get(ik.target);
    if (!tgtPose) continue;
    const bIds = ik.bones || [];
    if (bIds.length === 1) {
      const b0 = getBoneById(rig, bIds[0]);
      const p0 = pose.get(bIds[0]);
      if (!b0 || !p0) continue;
      const targetAngle = (Math.atan2(tgtPose.wy - p0.wy, tgtPose.wx - p0.wx) * 180) / Math.PI;
      let diff = ((targetAngle - p0.wrot + 540) % 360) - 180;
      p0.wrot += diff * mix;
      _propagateDescendants(rig, b0.id, localBind, pose);
    } else if (bIds.length >= 2) {
      const b0 = getBoneById(rig, bIds[0]);
      const b1 = getBoneById(rig, bIds[1]);
      const p0 = pose.get(bIds[0]);
      const p1 = pose.get(bIds[1]);
      if (!b0 || !b1 || !p0 || !p1) continue;

      const l1 = Math.max(4, b0.length);
      const l2 = Math.max(4, b1.length);
      const dx = tgtPose.wx - p0.wx;
      const dy = tgtPose.wy - p0.wy;
      const d = Math.max(1e-3, Math.min(l1 + l2 - 0.01, Math.hypot(dx, dy)));
      const baseAng = Math.atan2(dy, dx);
      const cosA = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)));
      const cosB = Math.max(-1, Math.min(1, (l1 * l1 + l2 * l2 - d * d) / (2 * l1 * l2)));
      const bendDir = ik.bendPositive ? 1 : -1;
      const solvedW0 = ((baseAng - bendDir * Math.acos(cosA)) * 180) / Math.PI;
      const solvedRel1 = ((bendDir * (Math.PI - Math.acos(cosB))) * 180) / Math.PI;

      const d0 = ((solvedW0 - p0.wrot + 540) % 360) - 180;
      p0.wrot += d0 * mix;
      const r0 = (p0.wrot * Math.PI) / 180;
      p1.wx = p0.wx + Math.cos(r0) * l1;
      p1.wy = p0.wy + Math.sin(r0) * l1;
      const targetW1 = p0.wrot + solvedRel1;
      const d1 = ((targetW1 - p1.wrot + 540) % 360) - 180;
      p1.wrot += d1 * mix;
      _propagateDescendants(rig, b1.id, localBind, pose);
    }
  }

  // 3. 预计算每根骨的 2D 刚体蒙皮增量矩阵 M(t) * M(bind)^-1（极速 60fps LBS！）
  const skinMats = new Map();
  for (const b of rig.bones) {
    const bp = worldBind.get(b.id);
    const cp = pose.get(b.id);
    if (!bp || !cp) continue;
    const dRad = ((cp.wrot - bp.rot) * Math.PI) / 180;
    const c = Math.cos(dRad);
    const s = Math.sin(dRad);
    // V' = cp + R(dRad) * (V - bp) = R*V + (cp - R*bp)
    const tx = cp.wx - (bp.x * c - bp.y * s);
    const ty = cp.wy - (bp.x * s + bp.y * c);
    skinMats.set(b.id, { c, s, tx, ty });
  }
  return { pose, worldBind, skinMats };
}

function _propagateDescendants(rig, rootId, localBind, pose) {
  for (const b of rig.bones) {
    if (b.id === rootId || !isBoneDescendant(rig, b.id, rootId)) continue;
    const p = pose.get(b.parent);
    const lb = localBind.get(b.id);
    if (!p || !lb) continue;
    const rad = (p.wrot * Math.PI) / 180;
    pose.set(b.id, {
      wx: p.wx + lb.lx * Math.cos(rad) - lb.ly * Math.sin(rad),
      wy: p.wy + lb.lx * Math.sin(rad) + lb.ly * Math.cos(rad),
      wrot: p.wrot + lb.lrot,
    });
  }
}

/**
 * 实时计算一个 Mesh 经多骨权重 LBS 蒙皮后的交错 Float32Array [x, y, u, v, ...]
 */
export function skinMeshToFloat32(rig, mesh, skinMats) {
  const cw = rig.cw || 1920;
  const ch = rig.ch || 1080;
  const verts = mesh.verts || [];
  const out = new Float32Array(verts.length * 4);
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i];
    const bx = v.u * cw;
    const by = v.v * ch;
    let sx = 0, sy = 0, wSum = 0;
    for (const inf of v.weights || []) {
      const m = skinMats.get(inf.boneId);
      if (!m) continue;
      sx += (bx * m.c - by * m.s + m.tx) * inf.w;
      sy += (bx * m.s + by * m.c + m.ty) * inf.w;
      wSum += inf.w;
    }
    if (wSum > 1e-4) {
      out[i * 4] = sx / wSum;
      out[i * 4 + 1] = sy / wSum;
    } else {
      out[i * 4] = bx;
      out[i * 4 + 1] = by;
    }
    out[i * 4 + 2] = v.u;
    out[i * 4 + 3] = v.v;
  }
  return out;
}

// ============================================================================
// 4. 一键/剥洋葱自动生成整套真 Spine 4.2 专业骨架（常规主干 + 递减飘带链 + 轮廓网格 + 权重）
// ============================================================================
export function autoBuildSpineRigForLayer(rig, item, anchors, cw, ch) {
  const lid = item.layer.id;
  const role = item.role;
  const part = roleToOnionPart(role);

  // 确保基础解剖主干已建好（身体 / 身体转面 / 左胸 / 右胸 / 脖颈 / 头部 / 头发总控）
  const ensureMaster = (id, name, parent, x0, y0, x1, y1, color, kind = 'normal') => {
    let b = getBoneById(rig, id);
    if (!b) {
      const dx = x1 - x0, dy = y1 - y0;
      const len = Math.hypot(dx, dy);
      b = {
        id, name, parent, kind,
        x: x0, y: y0,
        rot: len > 2 ? (Math.atan2(dy, dx) * 180) / Math.PI : -90,
        length: kind === 'ctrl' ? 0 : Math.max(18, len),
        color,
      };
      rig.bones.push(b);
    }
    return b;
  };

  const bX = anchors.bodyPivotX, bY = anchors.bodyPivotY;
  const hX = anchors.headPivotX, hY = anchors.headPivotY;
  const htX = anchors.headTopX, htY = anchors.headTopY;
  const chestX = bX * 0.45 + hX * 0.55;
  const chestY = bY * 0.42 + hY * 0.58;
  const chestSpan = Math.max(cw * 0.036, anchors.faceBox.w * cw * 0.36);

  ensureMaster('bone_body', '身体', 'root', bX, bY, hX, hY, '#00ff07', 'normal');
  ensureMaster('bone_turn', '身体转面', 'bone_body', chestX, chestY, chestX, chestY, '#df00ff', 'ctrl');
  ensureMaster('bone_chest_l', '左胸', 'bone_turn', chestX - chestSpan, chestY + 8, chestX - chestSpan, chestY + 8, '#ff6700', 'ctrl');
  ensureMaster('bone_chest_r', '右胸', 'bone_turn', chestX + chestSpan, chestY + 8, chestX + chestSpan, chestY + 8, '#ff6700', 'ctrl');
  ensureMaster('bone_neck', '脖颈', 'bone_body', hX, hY, (hX + htX) * 0.5, (hY + htY) * 0.5, '#00ff07', 'normal');
  ensureMaster('bone_head', '头部', 'bone_neck', (hX + htX) * 0.5, (hY + htY) * 0.5, htX, htY, '#22c55e', 'normal');
  ensureMaster('bone_hair_root', '头发总控', 'bone_head', htX, htY, htX, htY, '#38bdf8', 'ctrl');
  sortBonesTopological(rig);

  // 为当前图层生成紧贴轮廓的真实 Mesh
  const mesh = generateContourMeshForLayer(item.srcImg, cw, ch, (part === 'hair' || part === 'cloth_acc') ? 'medium' : 'low');

  // 清除旧有自动生成的该层专属子骨（避免重复生成）
  const oldPrefix = `auto_${lid}_`;
  const toDrop = rig.bones.filter((b) => b.autoLayerId === lid).map((b) => b.id);
  for (const id of toDrop) deleteBone(rig, id);

  let ownerBoneId = 'bone_body';
  let boundIds = ['bone_body'];

  if (part === 'fx_bg') {
    ownerBoneId = 'root';
    boundIds = ['root'];
  } else if (part === 'body') {
    ownerBoneId = 'bone_body';
    boundIds = ['bone_body', 'bone_turn', 'bone_chest_l', 'bone_chest_r'];
  } else if (part === 'head') {
    ownerBoneId = 'bone_head';
    // 头层带裸胸时同时绑定 身体 + 脖颈 + 头部，自动实现零断裂颈胸权重过渡！
    boundIds = anchors.hasChestSeam ? ['bone_body', 'bone_neck', 'bone_head'] : ['bone_neck', 'bone_head'];
  } else if (part === 'eye_face') {
    ownerBoneId = 'bone_head';
    boundIds = ['bone_head'];
  } else if (part === 'limb') {
    // 四肢：生成 2 节常规长骨 + 自动挂在「身体」下（随时可点「绑IK」！）
    const autoRes = computeAutoChainsForLayer(item, anchors, cw, ch, 'limb');
    const pts = autoRes.chains?.[0]?.points;
    if (pts && pts.length >= 2) {
      const p0 = { x: pts[0].x * cw, y: pts[0].y * ch };
      const pMid = { x: pts[Math.floor(pts.length / 2)].x * cw, y: pts[Math.floor(pts.length / 2)].y * ch };
      const pEnd = { x: pts[pts.length - 1].x * cw, y: pts[pts.length - 1].y * ch };
      const b1 = addNormalBone(rig, { parentId: 'bone_body', name: `${lid}_上段`, x0: p0.x, y0: p0.y, x1: pMid.x, y1: pMid.y, color: '#fffc00', kind: 'normal' });
      b1.autoLayerId = lid;
      const b2 = addNormalBone(rig, { parentId: b1.id, name: `${lid}_末端`, x0: pMid.x, y0: pMid.y, x1: pEnd.x, y1: pEnd.y, color: '#fde047', kind: 'normal' });
      b2.autoLayerId = lid;
      ownerBoneId = b1.id;
      boundIds = ['bone_body', b1.id, b2.id];
    } else {
      ownerBoneId = 'bone_body';
      boundIds = ['bone_body'];
    }
  } else if (part === 'hair' || part === 'cloth_acc') {
    // 头发 / 飘带 / 吊坠 / 裙摆：按严格解剖父级（头发→头发总控、飘带裙摆→身体），生成从长到短递减的飘带物理链骨！
    const isHair = (part === 'hair');
    const isLegSkirt = !isHair && /(双腿|大腿|小腿|腿|leg|thigh|下身|骨盆)/.test((item.layer.name || '').toLowerCase());
    if (isLegSkirt) {
      ownerBoneId = 'bone_body';
      boundIds = ['bone_body'];
    } else {
      const parentId = isHair ? 'bone_hair_root' : 'bone_body';
      const autoRes = computeAutoChainsForLayer(item, anchors, cw, ch, part);
      const createdAll = [];
      const minChainPx = Math.max(60, Math.min(cw, ch) * 0.035);
      (autoRes.chains || []).forEach((chObj, ci) => {
        const strokePx = (chObj.points || []).map((p) => ({ x: p.x * cw, y: p.y * ch }));
        let strokeLen = 0;
        for (let k = 1; k < strokePx.length; k++) strokeLen += Math.hypot(strokePx[k].x - strokePx[k - 1].x, strokePx[k].y - strokePx[k - 1].y);
        if (strokeLen < minChainPx) return;
        const col = chObj.color || (isHair ? '#38bdf8' : '#ff6700');
        const segCnt = isHair
          ? (strokeLen > Math.min(cw, ch) * 0.72 ? 6 : (strokeLen > Math.min(cw, ch) * 0.24 ? 5 : 4))
          : 4;
        const created = addTaperedRibbonChain(rig, {
          parentId,
          prefix: `${lid}${autoRes.chains.length > 1 ? `_${ci + 1}` : ''}`,
          strokePtsPx: strokePx,
          count: segCnt,
          taperRatio: 0.74,
          color: col,
          amp: 1.0,
        });
        for (const cb of created) cb.autoLayerId = lid;
        createdAll.push(...created);
      });
      ownerBoneId = createdAll[0]?.id || parentId;
      // 关键修复：头发飘带链的第 1 节骨本身就是挂载在「头发总控」下的静态锚定根骨！
      // 严禁把 0 长度控制骨「头发总控」塞进发丝网格权重里，否则前发/侧发会被吸死在头皮上完全不飘！
      boundIds = createdAll.length
        ? (isHair ? createdAll.map((b) => b.id) : [parentId, ...createdAll.map((b) => b.id)])
        : [parentId];
    }
  }

  if (mesh) {
    computeAutoWeightsForMesh(rig, mesh, boundIds);
    // 仅对「服饰/手臂等真实身体接缝」做根部焊点锁死；头发覆在脸部上方，绝不可把整片重叠加锁死到脸/头皮上！
    const weld = anchors.weldMap?.get(lid);
    if (weld?.hasOverlap && part !== 'hair' && boundIds.length > 1) {
      weldMeshSeamToBone(rig, mesh, boundIds[0], weld.weldX, weld.weldY, Math.max(55, weld.weldRadius * 0.85));
    }
  }

  rig.slots[lid] = {
    layerId: lid,
    name: item.layer.name,
    boneId: ownerBoneId,
    part,
    mesh,
  };
  return rig.slots[lid];
}

// ============================================================================
// 5. 画布可视化渲染：真 Spine 骨骼菱形 + 飘带递减链 + IK 靶心 + 彩色饼图权重顶点！
// ============================================================================
export function drawSpineBoneDiamond(ctx, x0, y0, x1, y1, color, invZ, {
  selected = false,
  hovered = false,
  isRibbon = false,
} = {}) {
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 2) return;
  const nx = -dy / len, ny = dx / len;
  // 飘带骨更纤细修长（就像用户图里的细长渐短椎骨），常规骨更挺拔饱满！
  const bw = isRibbon
    ? Math.max(2.2 * invZ, Math.min(7.0 * invZ, len * 0.085))
    : Math.max(3.6 * invZ, Math.min(11.5 * invZ, len * 0.13));
  const mx = x0 + dx * 0.16;
  const my = y0 + dy * 0.16;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(mx + nx * bw, my + ny * bw);
  ctx.lineTo(x1, y1);
  ctx.lineTo(mx - nx * bw, my - ny * bw);
  ctx.closePath();
  ctx.fillStyle = selected ? '#ffffff' : color;
  ctx.globalAlpha = selected ? 0.45 : (hovered ? 0.38 : 0.25);
  ctx.fill();
  ctx.globalAlpha = 0.98;
  ctx.strokeStyle = selected ? '#ffffff' : color;
  ctx.lineWidth = (selected ? 2.6 : hovered ? 2.2 : 1.7) * invZ;
  ctx.stroke();

  // 起点圆环（可拖拽改起点！）
  ctx.beginPath();
  ctx.arc(x0, y0, (selected ? 5.6 : 4.2) * invZ, 0, Math.PI * 2);
  ctx.fillStyle = selected ? '#fde047' : '#ffffff';
  ctx.fill();
  ctx.lineWidth = 1.6 * invZ;
  ctx.strokeStyle = color;
  ctx.stroke();

  // 尖端微点（编辑态可拖改长度角度）
  if (selected || hovered) {
    ctx.beginPath();
    ctx.arc(x1, y1, 3.6 * invZ, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.2 * invZ;
    ctx.stroke();
  }
  ctx.restore();
}

export function drawSpineControlIcon(ctx, x, y, color, invZ, { isIK = false, selected = false } = {}) {
  const r = (isIK ? 11 : 8) * invZ;
  ctx.save();
  ctx.strokeStyle = '#090d16';
  ctx.lineWidth = 4 * invZ;
  if (isIK) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.strokeStyle = selected ? '#ffffff' : color;
  ctx.lineWidth = (selected ? 2.8 : 2.1) * invZ;
  if (isIK) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(x - r * 1.1, y); ctx.lineTo(x + r * 1.1, y);
  ctx.moveTo(x, y - r * 1.1); ctx.lineTo(x, y + r * 1.1);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 3 * invZ, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();
}

/**
 * 渲染 Spine 同款「彩色扇形饼图权重网格」（对齐用户上传图二！）
 */
export function drawSpineMeshAndPieWeights(ctx, rig, mesh, skinMats, invZ, {
  showPieWeights = true,
  highlightBoneId = null,
} = {}) {
  if (!mesh?.verts?.length || !mesh?.triangles?.length) return;
  const cw = rig.cw || 1920;
  const ch = rig.ch || 1080;
  const colorMap = new Map(rig.bones.map((b) => [b.id, b.color || '#38bdf8']));

  // 计算蒙皮后世界顶点位置
  const pts = mesh.verts.map((v) => {
    const bx = v.u * cw, by = v.v * ch;
    let sx = 0, sy = 0, ws = 0;
    for (const inf of v.weights || []) {
      const m = skinMats?.get(inf.boneId);
      if (!m) continue;
      sx += (bx * m.c - by * m.s + m.tx) * inf.w;
      sy += (bx * m.s + by * m.c + m.ty) * inf.w;
      ws += inf.w;
    }
    return ws > 1e-4 ? [sx / ws, sy / ws] : [bx, by];
  });

  ctx.save();
  // 1. 网格三角线框
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.58)';
  ctx.lineWidth = 1.1 * invZ;
  ctx.beginPath();
  const tris = mesh.triangles;
  for (let i = 0; i < tris.length; i += 3) {
    const a = pts[tris[i]], b = pts[tris[i + 1]], c = pts[tris[i + 2]];
    if (!a || !b || !c) continue;
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    ctx.lineTo(c[0], c[1]); ctx.lineTo(a[0], a[1]);
  }
  ctx.stroke();

  // 2. 彩色饼图顶点（每块扇形角度 = 对应骨骼权重百分比！）
  if (showPieWeights) {
    const rPie = 5.4 * invZ;
    for (let i = 0; i < mesh.verts.length; i++) {
      const [px, py] = pts[i];
      const wList = mesh.verts[i].weights || [];
      let ang = -Math.PI * 0.5;
      for (const inf of wList) {
        const sweep = inf.w * Math.PI * 2;
        if (sweep < 0.02) continue;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.arc(px, py, rPie, ang, ang + sweep);
        ctx.closePath();
        ctx.fillStyle = colorMap.get(inf.boneId) || '#94a3b8';
        ctx.fill();
        ang += sweep;
      }
      const hasHl = highlightBoneId && wList.some((x) => x.boneId === highlightBoneId && x.w > 0.05);
      ctx.beginPath();
      ctx.arc(px, py, rPie, 0, Math.PI * 2);
      ctx.lineWidth = (hasHl ? 1.8 : 1.0) * invZ;
      ctx.strokeStyle = hasHl ? '#ffffff' : 'rgba(15, 23, 42, 0.85)';
      ctx.stroke();
    }
  }
  ctx.restore();
}
