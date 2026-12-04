(function () {
  'use strict';

/**
 * 虚空星图规划器 · Canvas 渲染器（零依赖，原生 ES module）
 *
 * 设计约束（合规红线）：
 *  - 不引用任何远程图标/图片/外链资源；v0.3.0 起单群画布节点改用随包内置的游戏图标
 *    （dataset 每个 node 的 `ic` 字段，文件在 app/data/node-icons/*.webp，本地读取、不联网）。
 *  - 图标加载失败 / 节点没有 ic 时，回退到 v0.2.x 的几何图元（圆形/菱形/五角星），绝不白屏。
 *  - 类型 -> 颜色见 TYPE_STYLE；锁定/未相邻/已激活/可加点用不同透明度与描边区分。
 *  - 图标按 src 缓存在模块级 Map 中，加载完成后只做 drawImage + 描边，单群最多 82 节点，
 *    保证 benchmark 平均 < 8ms/帧。
 */
const TYPE_STYLE = {
  start: { fill: '#f6c445', ring: '#fff3c4', label: '起始节点', rMul: 0.30 },
  small: { fill: '#3fb6f0', ring: '#bfeaff', label: '小型节点', rMul: 0.26 },
  medium: { fill: '#8b8bf5', ring: '#dcd8ff', label: '中型节点', rMul: 0.26 },
  large: { fill: '#c084fc', ring: '#f0d9ff', label: '大型节点', rMul: 0.28 },
  main_star: { fill: '#ffcf4d', ring: '#fff0b8', label: '主星节点', rMul: 0.27 },
};

const FONT = '"Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif';

// ---------------------------------------------------------------- 节点图标
// 图标统一为 256×256、四角透明的圆形 webp（游戏内圆形图标：金属球 + 图案）。
// 这里做四件事：
//   ① ICON_CACHE 按 src 缓存已加载的 Image（同一图标 27 群共用，只加载一次）；
//   ② ICON_SPRITES 预渲染「圆形裁剪 + 边缘压暗」的离屏 canvas 精灵，每帧只 drawImage，
//      不再逐帧 clip（既快，也不会露出方形底色）；
//   ③ onload 时把活跃渲染器标脏重绘，onerror 记录失败并回退几何图元；
//   ④ setGroup 预取本群图标，首帧后再用 requestIdleCallback 空闲预加载全量 136 张。
const ICON_SPRITE_SIZE = 128; // 离屏精灵边长：节点最大 120px（起始节点），128 足够清晰
const ICON_CACHE = new Map(); // src -> HTMLImageElement（已加载）
const ICON_SPRITES = new Map(); // src -> HTMLCanvasElement（圆形裁剪后的精灵）
const ICON_LOADING = new Set(); // src -> 正在加载
const ICON_FAILED = new Set(); // src -> 加载失败（几何兜底，不再重试）
const ICON_RENDERERS = new Set(); // 活跃渲染器实例（图片就绪时统一标脏）
const ICON_STATS = { requested: 0, loaded: 0, failed: 0 };

// 有图标时的状态透明度：idle/locked 压暗但仍要能看清图标（用户核心诉求：不再是空白点）。
// 头像图标本身偏暗（金属球/深色图案），压得太狠在深色画布上就糊成黑点，故 idle/locked 比几何时代（0.34/0.2）更亮。
const ICON_ALPHA = { active: 1, available: 1, idle: 0.78, locked: 0.55 };

/** 节点图标地址：ic 以 data: 开头直接用（同步下载的新图标），否则相对 app 根目录 -> '../'+ic */
function iconSrc(node) {
  const ic = node && node.ic;
  if (typeof ic !== 'string' || !ic) return null;
  if (ic.startsWith('data:')) return ic;
  if (/^(?:[a-z]+:)?\/\//i.test(ic)) return null; // 禁止任何外链/网络资源，纯本地
  if (ic.startsWith('../')) return ic;
  return `../${ic.replace(/^\.\//, '')}`;
}

/** 把已加载的 Image 预渲染成圆形精灵：画布尺寸固定、圆形裁剪、边缘加一圈很淡的暗角 */
function makeIconSprite(img) {
  const natural = Math.max(1, img.naturalWidth || img.width || 0);
  const size = Math.max(16, Math.min(ICON_SPRITE_SIZE, Math.round(natural)));
  const cv = document.createElement('canvas');
  cv.width = size;
  cv.height = size;
  const g = cv.getContext('2d');
  g.clearRect(0, 0, size, size);
  g.save();
  g.beginPath();
  g.arc(size / 2, size / 2, size / 2 - 0.5, 0, Math.PI * 2);
  g.closePath();
  g.clip();
  g.drawImage(img, 0, 0, size, size);
  // 边缘暗角：圆形边界更干净，贴在深色画布上不显生硬
  const grad = g.createRadialGradient(size / 2, size / 2, size * 0.36, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(2,6,18,0)');
  grad.addColorStop(0.88, 'rgba(2,6,18,0.05)');
  grad.addColorStop(1, 'rgba(2,6,18,0.38)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  g.restore();
  return cv;
}

/** 把所有活跃渲染器标脏（图片加载完成/失败后重绘一帧） */
function markRenderersDirty() {
  for (const r of ICON_RENDERERS) {
    if (r && !r.destroyed) r.dirty = true;
  }
}

/** 确保某个 src 的图标已开始加载/已缓存；失败或加载中则什么都不做（幂等） */
function ensureIcon(src) {
  if (!src || ICON_CACHE.has(src) || ICON_LOADING.has(src) || ICON_FAILED.has(src)) return;
  if (typeof Image !== 'function') {
    ICON_FAILED.add(src);
    return;
  }
  ICON_LOADING.add(src);
  ICON_STATS.requested++;
  let img = null;
  try {
    img = new Image();
  } catch {
    ICON_LOADING.delete(src);
    ICON_FAILED.add(src);
    ICON_STATS.failed++;
    return;
  }
  try {
    img.decoding = 'async';
  } catch {
    /* 老内核忽略 */
  }
  img.onload = () => {
    ICON_LOADING.delete(src);
    try {
      ICON_CACHE.set(src, img);
      ICON_SPRITES.set(src, makeIconSprite(img));
      ICON_STATS.loaded++;
    } catch {
      ICON_FAILED.add(src);
      ICON_STATS.failed++;
    }
    markRenderersDirty();
  };
  img.onerror = () => {
    ICON_LOADING.delete(src);
    ICON_FAILED.add(src);
    ICON_STATS.failed++;
    markRenderersDirty();
  };
  try {
    img.src = src;
  } catch {
    ICON_LOADING.delete(src);
    ICON_FAILED.add(src);
    ICON_STATS.failed++;
  }
}

/** 预取一组节点的图标（不阻塞：只发起加载） */
function preloadNodeIcons(nodes) {
  if (!nodes || !nodes.length) return;
  for (const n of nodes) {
    const src = iconSrc(n);
    if (src) ensureIcon(src);
  }
}

/** 节点半径与图标直径（≈节点 w/h）对齐；环/命中区与图标同尺寸，不再出现「环比图标小」 */
function nodeRadius(n) {
  const minDim = Math.min(n.w || 60, n.h || 60);
  return Math.max(8, minDim * 0.5);
}

function nodeCenter(n) {
  return { x: n.x + (n.w || 0) / 2, y: n.y + (n.h || 0) / 2 };
}

/** 27 群缩略图：不联网，纯几何预览（总览卡片用的是 <img> 图标，不受这里影响） */
function drawThumbnail(canvas, rules, groupIndex, { highlight = false } = {}) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = canvas.clientWidth || 150;
  const cssH = canvas.clientHeight || 84;
  if (canvas.width !== Math.round(cssW * dpr)) canvas.width = Math.round(cssW * dpr);
  if (canvas.height !== Math.round(cssH * dpr)) canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const nodes = rules.dataset.nodes.filter((n) => n.c === groupIndex);
  if (!nodes.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const c = nodeCenter(n);
    minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x);
    minY = Math.min(minY, c.y); maxY = Math.max(maxY, c.y);
  }
  const pad = 8;
  const s = Math.min((cssW - pad * 2) / Math.max(1, maxX - minX), (cssH - pad * 2) / Math.max(1, maxY - minY));
  const ox = (cssW - (maxX - minX) * s) / 2 - minX * s;
  const oy = (cssH - (maxY - minY) * s) / 2 - minY * s;
  const px = (c) => c.x * s + ox;
  const py = (c) => c.y * s + oy;

  const unlocked = rules.isUnlockedIndex(groupIndex);
  const idx = new Map(nodes.map((n) => [n.id, n]));
  ctx.lineWidth = 1;
  ctx.strokeStyle = unlocked ? 'rgba(148,163,184,0.35)' : 'rgba(148,163,184,0.15)';
  ctx.beginPath();
  for (const e of rules.dataset.edges) {
    const a = idx.get(e.a), b = idx.get(e.b);
    if (!a || !b) continue;
    const ca = nodeCenter(a), cb = nodeCenter(b);
    if (ca.x === cb.x && ca.y === cb.y) continue;
    ctx.moveTo(px(ca), py(ca));
    ctx.lineTo(px(cb), py(cb));
  }
  ctx.stroke();

  for (const n of nodes) {
    const st = TYPE_STYLE[n.type] || TYPE_STYLE.small;
    const c = nodeCenter(n);
    const r = Math.max(1.6, nodeRadius(n) * s * 0.5);
    ctx.fillStyle = unlocked ? st.fill : 'rgba(148,163,184,0.55)';
    if (n.type === 'start') {
      ctx.beginPath();
      ctx.moveTo(px(c), py(c) - r * 1.5);
      ctx.lineTo(px(c) + r * 1.5, py(c));
      ctx.lineTo(px(c), py(c) + r * 1.5);
      ctx.lineTo(px(c) - r * 1.5, py(c));
      ctx.closePath();
      ctx.fill();
    } else if (n.type === 'main_star') {
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI) / 5;
        const rr = i % 2 === 0 ? r * 1.6 : r * 0.7;
        const x = px(c) + Math.cos(ang) * rr;
        const y = py(c) + Math.sin(ang) * rr;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(px(c), py(c), r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  if (highlight) {
    ctx.strokeStyle = 'rgba(246,196,69,0.9)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, cssW - 2, cssH - 2);
  }
}

class ChartRenderer {
  constructor(canvas, rules, handlers = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.rules = rules;
    this.handlers = handlers; // { onNodeClick(node, ev), onNodeContext(node, ev), onHover(node|null, ev), onViewChange() }
    this.groupIndex = -1;
    this.nodes = [];
    this.rootCenter = null;
    this.edges = [];
    this.byId = new Map();
    this.alloc = new Set();
    this.available = new Set();
    this.hovered = null;
    this.selected = null;
    this.moment = 'deep';
    this.preview = { nodes: new Set(), edges: [] };
    this.flash = null; // 单击一键补链后的短暂金色流光 { ids, edges, start, until }
    this.view = { scale: 1, tx: 0, ty: 0 };
    this.bounds = { minX: 0, minY: 0, maxX: 1, maxY: 1 };
    this.dirty = true;
    this.destroyed = false;
    this._iconWarmStarted = false;
    this._benchRunning = false;
    this.perf = { frames: 0, lastFrameMs: 0, samples: [], primitives: 0, groupNodes: 0, groupEdges: 0, iconsDrawn: 0, bench: null };
    this._pointer = null;
    ICON_RENDERERS.add(this);
    this._bind();
    this._resizeObserver = new ResizeObserver(() => {
      this._syncSize();
      this.dirty = true;
    });
    this._resizeObserver.observe(canvas.parentElement || canvas);
    this._loop = this._loop.bind(this);
    this._raf = requestAnimationFrame(this._loop);
  }

  destroy() {
    this.destroyed = true;
    ICON_RENDERERS.delete(this);
    cancelAnimationFrame(this._raf);
    this._resizeObserver.disconnect();
  }

  _bind() {
    const c = this.canvas;
    this._onWheel = (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const k = Math.exp(-e.deltaY * 0.0016);
      this._zoomAt(px, py, k);
    };
    this._onDown = (e) => {
      if (e.button === 2) return;
      c.setPointerCapture?.(e.pointerId);
      this._pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0, downX: e.clientX, downY: e.clientY };
    };
    this._onMove = (e) => {
      const rect = c.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      if (this._pointer && this._pointer.id === e.pointerId) {
        const dx = e.clientX - this._pointer.x;
        const dy = e.clientY - this._pointer.y;
        if (Math.abs(dx) + Math.abs(dy) > 0) {
          this._pointer.moved += Math.abs(dx) + Math.abs(dy);
          this.view.tx += dx;
          this.view.ty += dy;
          this._pointer.x = e.clientX;
          this._pointer.y = e.clientY;
          this.dirty = true;
          this.handlers.onViewChange?.();
        }
        return;
      }
      const node = this.hitTest(px, py);
      const id = node ? node.id : null;
      if (id !== (this.hovered ? this.hovered.id : null)) {
        this.hovered = node;
        this.handlers.onHover?.(node, e);
        this.dirty = true;
      } else if (node) {
        this.handlers.onHover?.(node, e);
      }
      c.style.cursor = node ? (this.rules.isActive(node.id, this.alloc) ? 'pointer' : 'crosshair') : 'grab';
    };
    this._onUp = (e) => {
      if (!this._pointer) return;
      const wasDrag = this._pointer.moved > 6;
      this._pointer = null;
      if (wasDrag) return;
      const rect = c.getBoundingClientRect();
      const node = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (node) this.handlers.onNodeClick?.(node, e);
    };
    this._onLeave = () => {
      this._pointer = null;
      if (this.hovered) {
        this.hovered = null;
        this.handlers.onHover?.(null);
        this.dirty = true;
      }
    };
    this._onCtx = (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const node = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (node) this.handlers.onNodeContext?.(node, e);
    };
    this._onDbl = (e) => {
      e.preventDefault();
      this.resetView();
    };
    c.addEventListener('wheel', this._onWheel, { passive: false });
    c.addEventListener('pointerdown', this._onDown);
    c.addEventListener('pointermove', this._onMove);
    c.addEventListener('pointerup', this._onUp);
    c.addEventListener('pointerleave', this._onLeave);
    c.addEventListener('contextmenu', this._onCtx);
    c.addEventListener('dblclick', this._onDbl);
  }

  _loop() {
    if (this.destroyed) return;
    if (this.flash) {
      if (performance.now() >= this.flash.until) this.flash = null;
      this.dirty = true; // 流光期间持续重绘，结束后再画一帧干净的
    }
    if (this.dirty && !this._benchRunning) {
      this.dirty = false;
      this.render();
    }
    this._raf = requestAnimationFrame(this._loop);
  }

  _syncSize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const parent = this.canvas.parentElement || this.canvas;
    const cssW = Math.max(1, parent.clientWidth);
    const cssH = Math.max(1, parent.clientHeight);
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this._css = { w: cssW, h: cssH };
    this._dpr = dpr;
  }

  setGroup(groupIndex) {
    this.groupIndex = groupIndex;
    const nodes = this.rules.dataset.nodes.filter((n) => n.c === groupIndex);
    const idSet = new Set(nodes.map((n) => n.id));
    this.nodes = nodes;
    const rootNode = this.rules.nodeById(this.rules.dataset.constellations[groupIndex]?.root_node_id);
    this.rootCenter = rootNode ? nodeCenter(rootNode) : null;
    this.edges = this.rules.dataset.edges.filter((e) => idSet.has(e.a) && idSet.has(e.b));
    this.byId = new Map(nodes.map((n) => [n.id, n]));
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x + n.w);
      minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y + n.h);
    }
    this.bounds = nodes.length ? { minX, minY, maxX, maxY } : { minX: 0, minY: 0, maxX: 1, maxY: 1 };
    this.hovered = null;
    this.selected = null;
    this.flash = null;
    // 本群图标预取：首帧可能先画几何兜底，图标 onload 后置 dirty 自动补上
    preloadNodeIcons(nodes);
    this._syncSize();
    this.resetView();
  }

  /** 当前群尚未加载完成的图标数（供截图/验证脚本等待图标就绪；失败的不计入，避免永远不归零） */
  pendingIconCount() {
    let n = 0;
    for (const node of this.nodes) {
      const src = iconSrc(node);
      if (!src) continue;
      if (!ICON_SPRITES.has(src) && !ICON_FAILED.has(src)) n++;
    }
    return n;
  }

  setState({ alloc, available, moment, selected }) {
    if (alloc) this.alloc = alloc;
    if (available) this.available = available;
    if (moment !== undefined) this.moment = moment;
    if (selected !== undefined) this.selected = selected;
    this.dirty = true;
  }

  /** 一键加点的悬停预览：半透明虚线描出待加路径（只画当前群内的节点/边）。 */
  setPreview(nodes, edges) {
    this.preview = {
      nodes: new Set(nodes || []),
      edges: (edges || []).filter(([a, b]) => this.byId.has(a) && this.byId.has(b)),
    };
    this.dirty = true;
  }

  clearPreview() {
    if (!this.preview.nodes.size && !this.preview.edges.length) return;
    this.preview = { nodes: new Set(), edges: [] };
    this.dirty = true;
  }

  /** 单击一键补链后的视觉反馈：让新加的整条链金色流光约 0.7 秒。 */
  flashPath(ids, edges, ms = 700) {
    const now = performance.now();
    this.flash = {
      ids: new Set(ids || []),
      edges: (edges || []).filter(([a, b]) => this.byId.has(a) && this.byId.has(b)),
      start: now,
      until: now + ms,
    };
    this.dirty = true;
  }

  _drawFlash(ctx, s) {
    const f = this.flash;
    const now = performance.now();
    const total = Math.max(1, f.until - f.start);
    const t = Math.min(1, (now - f.start) / total);
    const alpha = 1 - t;
    if (alpha <= 0.01) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (f.edges.length) {
      ctx.setLineDash([12 / s, 8 / s]);
      ctx.lineDashOffset = -((now - f.start) * 0.18) / s;
      ctx.strokeStyle = `rgba(255, 214, 96, ${0.95 * alpha})`;
      ctx.lineWidth = 7 / s;
      ctx.shadowColor = `rgba(255, 190, 60, ${0.85 * alpha})`;
      ctx.shadowBlur = 12;
      ctx.beginPath();
      for (const [aId, bId] of f.edges) {
        const a = this.byId.get(aId);
        const b = this.byId.get(bId);
        if (!a || !b) continue;
        const ca = nodeCenter(a);
        const cb = nodeCenter(b);
        ctx.moveTo(ca.x, ca.y);
        ctx.lineTo(cb.x, cb.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = `rgba(255, 236, 170, ${0.9 * alpha})`;
    ctx.lineWidth = 2.6 / s;
    ctx.shadowBlur = 10;
    for (const id of f.ids) {
      const n = this.byId.get(id);
      if (!n) continue;
      const c = nodeCenter(n);
      const r = nodeRadius(n) + 6 / s + (1 - t) * 7 / s;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  resetView() {
    const { minX, minY, maxX, maxY } = this.bounds;
    const pad = 40;
    const cw = (this._css?.w || 800) - pad * 2;
    const ch = (this._css?.h || 600) - pad * 2;
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);
    let scale = Math.min(cw / bw, ch / bh);
    scale = Math.max(0.15, Math.min(scale, 2.2));
    this.view.scale = scale;
    this.view.tx = (this._css?.w || 800) / 2 - ((minX + maxX) / 2) * scale;
    this.view.ty = (this._css?.h || 600) / 2 - ((minY + maxY) / 2) * scale;
    this.dirty = true;
    this.handlers.onViewChange?.();
  }

  /** 搜索定位：把节点移到视口中心，必要时放大 */
  focusNode(id) {
    const n = this.byId.get(Number(id));
    if (!n) return false;
    const c = nodeCenter(n);
    const w = this._css?.w || 800;
    const h = this._css?.h || 600;
    const scale = Math.max(this.view.scale, 0.9);
    this.view.scale = Math.min(4, scale);
    this.view.tx = w / 2 - c.x * this.view.scale;
    this.view.ty = h / 2 - c.y * this.view.scale;
    this.selected = Number(id);
    this.dirty = true;
    this.handlers.onViewChange?.();
    return true;
  }

  _zoomAt(px, py, k) {
    const s0 = this.view.scale;
    const s1 = Math.max(0.12, Math.min(4, s0 * k));
    const r = s1 / s0;
    this.view.tx = px - (px - this.view.tx) * r;
    this.view.ty = py - (py - this.view.ty) * r;
    this.view.scale = s1;
    this.dirty = true;
    this.handlers.onViewChange?.();
  }

  zoomBy(k) {
    this._zoomAt((this._css?.w || 800) / 2, (this._css?.h || 600) / 2, k);
  }

  hitTest(cssX, cssY) {
    const s = this.view.scale;
    let best = null, bestD = Infinity;
    for (const n of this.nodes) {
      const c = nodeCenter(n);
      const sx = c.x * s + this.view.tx;
      const sy = c.y * s + this.view.ty;
      const r = nodeRadius(n) * s + 4;
      const d = Math.hypot(sx - cssX, sy - cssY);
      if (d < r && d < bestD) {
        best = n;
        bestD = d;
      }
    }
    return best;
  }

  _stateOf(n) {
    if (this.rules.isActive(n.id, this.alloc)) return 'active';
    if (this.available.has(n.id)) return 'available';
    if (!this.rules.isUnlocked(n)) return 'locked';
    return 'idle';
  }

  /**
   * 首帧后空闲后台预加载全量图标（27 群共 136 张，约 1.3MB）：
   * 分片跑在 requestIdleCallback 里，不阻塞首帧与交互；没有 requestIdleCallback 时退化为 setTimeout。
   */
  _maybeWarmIcons() {
    if (this._iconWarmStarted) return;
    this._iconWarmStarted = true;
    const all = (this.rules.dataset && this.rules.dataset.nodes) || [];
    const seen = new Set();
    const srcs = [];
    for (const n of all) {
      const src = iconSrc(n);
      if (!src || seen.has(src)) continue;
      seen.add(src);
      srcs.push(src);
    }
    if (!srcs.length) return;
    const idle =
      typeof window.requestIdleCallback === 'function'
        ? (cb) => window.requestIdleCallback(cb, { timeout: 1500 })
        : (cb) => setTimeout(() => cb({ timeRemaining: () => 8 }), 180);
    let i = 0;
    const step = (deadline) => {
      if (this.destroyed || i >= srcs.length) return;
      const budget = Math.max(4, deadline && deadline.timeRemaining ? deadline.timeRemaining() : 8);
      const t0 = performance.now();
      while (i < srcs.length && (performance.now() - t0 < budget || i < 4)) ensureIcon(srcs[i++]);
      if (i < srcs.length) idle(step);
    };
    setTimeout(() => idle(step), 600);
  }

  render() {
    const t0 = performance.now();
    this._syncSize();
    const ctx = this.ctx;
    const dpr = this._dpr;
    const { w, h } = this._css;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const s = this.view.scale;
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * this.view.tx, dpr * this.view.ty);
    ctx.imageSmoothingEnabled = true;
    try {
      ctx.imageSmoothingQuality = 'high';
    } catch {
      /* 老内核忽略 */
    }

    // 注意：isUnlockedIndex() 接收的是星群下标（不是 constellation 对象）。
    // v0.2.x 这里误传了对象，导致 unlocked 判断恒为 false——整群永远套锁定遮罩、所有节点按 locked 压暗，
    // 正是「画布节点一片灰暗、看不清」的根因之一，v0.3.0 修正为传 groupIndex。
    const constellation = this.rules.dataset.constellations[this.groupIndex];
    const locked = Boolean(constellation) && !this.rules.isUnlockedIndex(this.groupIndex);
    const active = (id) => this.rules.isActive(id, this.alloc);
    let prim = 0;
    let iconsDrawn = 0;

    // 1) 连线（已激活两端 -> 金色高亮）
    for (const e of this.edges) {
      const a = this.byId.get(e.a), b = this.byId.get(e.b);
      if (!a || !b) continue;
      const ca = nodeCenter(a), cb = nodeCenter(b);
      if (ca.x === cb.x && ca.y === cb.y) continue; // 自环数据异常：不画
      const both = active(a.id) && active(b.id);
      const touch = active(a.id) || active(b.id);
      ctx.beginPath();
      ctx.moveTo(ca.x, ca.y);
      ctx.lineTo(cb.x, cb.y);
      if (both) {
        ctx.strokeStyle = 'rgba(246,196,69,0.55)';
        ctx.lineWidth = 2.4 / s;
      } else if (touch && !locked) {
        ctx.strokeStyle = e.kind === 'cross' ? 'rgba(96,165,250,0.35)' : 'rgba(148,163,184,0.30)';
        ctx.lineWidth = 1.4 / s;
      } else {
        ctx.strokeStyle = e.kind === 'cross' ? 'rgba(96,165,250,0.14)' : 'rgba(148,163,184,0.16)';
        ctx.lineWidth = 1.1 / s;
      }
      ctx.stroke();
      prim++;
    }

    // 1b) 一键加点悬停预览：金色虚线画出待加路径
    if (this.preview.edges.length) {
      ctx.setLineDash([6 / s, 5 / s]);
      ctx.strokeStyle = 'rgba(246, 196, 69, 0.85)';
      ctx.lineWidth = 2.2 / s;
      for (const [aId, bId] of this.preview.edges) {
        const a = this.byId.get(aId);
        const b = this.byId.get(bId);
        if (!a || !b) continue;
        const ca = nodeCenter(a);
        const cb = nodeCenter(b);
        ctx.beginPath();
        ctx.moveTo(ca.x, ca.y);
        ctx.lineTo(cb.x, cb.y);
        ctx.stroke();
        prim++;
      }
      ctx.setLineDash([]);
    }

    // 2) 节点：优先画游戏图标（圆形），无图标/加载失败时回退几何图元
    const labelScale = s;
    for (const n of this.nodes) {
      const st = TYPE_STYLE[n.type] || TYPE_STYLE.small;
      const c = nodeCenter(n);
      const r = nodeRadius(n);
      const state = locked ? 'locked' : this._stateOf(n);
      const isHover = this.hovered && this.hovered.id === n.id;
      const isSel = this.selected && this.selected === n.id;
      const src = iconSrc(n);
      const sprite = src ? ICON_SPRITES.get(src) : null;
      if (src && !sprite) ensureIcon(src); // 首帧兜底：懒加载，onload 后自动重绘

      if (sprite) {
        this._drawIconNode(ctx, n, c, r, st, state, s, dpr, sprite);
        iconsDrawn++;
      } else {
        this._drawGeometryNode(ctx, n, c, r, st, state, dpr);
      }

      // 状态环 / 高亮（画在图标之上，用细线，不遮挡图标主体）
      this._drawNodeRings(ctx, n, c, r, st, state, s, dpr, isHover, isSel);
      prim++;

      // 3) 标签：入口/专名/主星/已激活节点（缩放足够时）
      const showLabel = state === 'active' || n.type === 'start' || n.type === 'main_star' || Boolean(n.n);
      if (showLabel && labelScale > 0.42) {
        let text;
        if (n.type === 'start') text = n.n || '入口';
        else text = n.n || (n.type === 'main_star' ? '主星' : '');
        if (text) {
          ctx.save();
          ctx.font = `${Math.max(9, Math.min(13, 11)) / Math.max(0.6, s)}px ${FONT}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          // 深色投影：图标变大后标签更容易与相邻节点重叠，加深描边保证可读
          ctx.shadowColor = 'rgba(2,6,16,0.92)';
          ctx.shadowBlur = 4;
          ctx.fillStyle = state === 'active' ? 'rgba(255,244,214,0.95)' : 'rgba(203,213,225,0.82)';
          ctx.fillText(text, c.x, c.y + r + 3 / s);
          ctx.restore();
          prim++;
        }
      }
    }

    // 3b) 一键补链的短暂金色流光（点击后约 0.7s 淡出）
    if (this.flash) this._drawFlash(ctx, s);

    // 4) 锁定遮罩
    if (locked) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = 'rgba(8,12,22,0.45)';
      ctx.fillRect(0, 0, w, h);
      ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * this.view.tx, dpr * this.view.ty);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    const ms = performance.now() - t0;
    const p = this.perf;
    p.frames++;
    p.lastFrameMs = ms;
    p.primitives = prim;
    p.groupNodes = this.nodes.length;
    p.groupEdges = this.edges.length;
    p.iconsDrawn = iconsDrawn;
    if (!p.bench) {
      p.samples.push(ms);
      if (p.samples.length > 180) p.samples.shift();
    }
    // 首帧之后再空闲预加载全量图标（不阻塞首帧）
    if (p.frames === 1) this._maybeWarmIcons();
  }

  /** 画一个带图标的节点：光晕/压暗 + 图标本体 + 边缘细描边 */
  _drawIconNode(ctx, n, c, r, st, state, s, dpr, sprite) {
    const alpha = ICON_ALPHA[state] !== undefined ? ICON_ALPHA[state] : 1;
    const iw = Math.max(12, (n.w || 60) * 0.98);
    const ih = Math.max(12, (n.h || 60) * 0.98);

    // 起始节点：更强的金色光晕（游戏里入口最醒目）
    if (n.type === 'start') {
      ctx.save();
      ctx.globalAlpha = alpha;
      const halo = ctx.createRadialGradient(c.x, c.y, r * 0.55, c.x, c.y, r * 1.7);
      halo.addColorStop(0, 'rgba(246,196,69,0.32)');
      halo.addColorStop(0.55, 'rgba(246,196,69,0.14)');
      halo.addColorStop(1, 'rgba(246,196,69,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r * 1.7, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 图标本体（圆形精灵，已在离屏画布做过圆形裁剪）；带一点投影，让图标从深色底上「浮」起来
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.shadowColor = 'rgba(0,0,0,0.62)';
    ctx.shadowBlur = 9 * dpr;
    ctx.shadowOffsetY = 1.5 * dpr;
    ctx.drawImage(sprite, c.x - iw / 2, c.y - ih / 2, iw, ih);
    ctx.restore();

    // 已激活：图标外侧一圈金色光晕（画在图标之后，避免被图标/投影盖住；环形路径不覆盖图标本体）
    if (state === 'active') {
      const outerR = r * (n.type === 'start' ? 2.0 : 1.55);
      const glow = ctx.createRadialGradient(c.x, c.y, r * 0.92, c.x, c.y, outerR);
      glow.addColorStop(0, 'rgba(255,214,96,0.62)');
      glow.addColorStop(0.35, 'rgba(246,196,69,0.3)');
      glow.addColorStop(1, 'rgba(246,196,69,0)');
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(c.x, c.y, outerR, 0, Math.PI * 2, false);
      ctx.arc(c.x, c.y, r * 0.92, 0, Math.PI * 2, true);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    // 图标边缘描边：类型色 + 一圈冷色金属高光，圆形边界更清晰（与连线/背景分开）
    ctx.save();
    ctx.globalAlpha = Math.min(1, alpha * 0.85);
    ctx.strokeStyle = st.ring;
    ctx.lineWidth = 1.3 / s;
    ctx.beginPath();
    ctx.arc(c.x, c.y, r * 0.99, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = Math.min(1, alpha * 0.4);
    ctx.strokeStyle = 'rgba(203,225,255,0.9)';
    ctx.lineWidth = 0.9 / s;
    ctx.beginPath();
    ctx.arc(c.x, c.y, r * 0.93, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /** 无图标兜底：保留 v0.2.x 的几何图元与状态透明度（菱形/圆/五角星） */
  _drawGeometryNode(ctx, n, c, r, st, state, dpr) {
    let alpha = 1;
    if (state === 'idle') alpha = 0.34;
    else if (state === 'locked') alpha = 0.2;
    else if (state === 'available') alpha = 0.82;

    ctx.save();
    ctx.globalAlpha = alpha;
    if (state === 'active') {
      ctx.shadowColor = st.fill;
      ctx.shadowBlur = 10 * dpr;
    }
    ctx.fillStyle = st.fill;
    this._pathNode(ctx, n, c, r);
    ctx.fill();
    ctx.restore();
  }

  /** 状态环 / hover / selected / preview 高亮（图标路径与几何路径共用） */
  _drawNodeRings(ctx, n, c, r, st, state, s, dpr, isHover, isSel) {
    const isStart = n.type === 'start';
    const isPrime = n.type === 'main_star' || n.type === 'large';

    if (state === 'active') {
      // 金色发光亮环
      ctx.save();
      ctx.shadowColor = 'rgba(246,196,69,0.85)';
      ctx.shadowBlur = (isStart ? 16 : 10) * dpr;
      ctx.strokeStyle = isStart ? '#fff3c4' : st.ring;
      ctx.lineWidth = (isStart ? 2.6 : 2.1) / s;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 2 / s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      if (isStart) {
        // 起始节点双环 + 外侧短刻线：入口更醒目
        ctx.strokeStyle = 'rgba(246,196,69,0.7)';
        ctx.lineWidth = 1.3 / s;
        ctx.beginPath();
        ctx.arc(c.x, c.y, r + 6 / s, 0, Math.PI * 2);
        ctx.stroke();
        ctx.lineWidth = 2 / s;
        ctx.strokeStyle = 'rgba(255,243,196,0.85)';
        for (let i = 0; i < 4; i++) {
          const ang = -Math.PI / 2 + (i * Math.PI) / 2;
          const r0 = r + 7 / s;
          const r1 = r + 11 / s;
          ctx.beginPath();
          ctx.moveTo(c.x + Math.cos(ang) * r0, c.y + Math.sin(ang) * r0);
          ctx.lineTo(c.x + Math.cos(ang) * r1, c.y + Math.sin(ang) * r1);
          ctx.stroke();
        }
      }
      if (isPrime) {
        ctx.strokeStyle = 'rgba(246,196,69,0.6)';
        ctx.lineWidth = 1.4 / s;
        ctx.beginPath();
        ctx.arc(c.x, c.y, r + 4.5 / s, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (state === 'available') {
      // 可加点：浅蓝虚线环（比图标金属边再外扩一点）+ 淡青微光，深色底 / 低缩放下也醒目
      ctx.save();
      ctx.shadowColor = 'rgba(120,210,255,0.6)';
      ctx.shadowBlur = 6 * dpr;
      ctx.setLineDash([7 / s, 4.5 / s]);
      ctx.strokeStyle = 'rgba(203,240,255,0.98)';
      ctx.lineWidth = 2.4 / s;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 4.5 / s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      ctx.setLineDash([]);
    } else if (isPrime) {
      // 主星/大型节点未激活也保留金色外环，突出稀有节点
      ctx.strokeStyle = 'rgba(255,207,77,0.55)';
      ctx.lineWidth = 1.6 / s;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 2 / s, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (isHover) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 6 / s, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2 / s;
      ctx.stroke();
    }
    if (isSel) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 9 / s, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1.4 / s;
      ctx.setLineDash([3 / s, 3 / s]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.preview.nodes.has(n.id)) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, r + 7 / s, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(246, 196, 69, 0.95)';
      ctx.lineWidth = 2 / s;
      ctx.setLineDash([4 / s, 3 / s]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  _pathNode(ctx, n, c, r) {
    if (n.type === 'start') {
      const k = r;
      ctx.beginPath();
      ctx.moveTo(c.x, c.y - k);
      ctx.lineTo(c.x + k, c.y);
      ctx.lineTo(c.x, c.y + k);
      ctx.lineTo(c.x - k, c.y);
      ctx.closePath();
    } else if (n.type === 'main_star') {
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI) / 5;
        const rr = i % 2 === 0 ? r : r * 0.46;
        const x = c.x + Math.cos(ang) * rr;
        const y = c.y + Math.sin(ang) * rr;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.closePath();
    } else {
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    }
  }

  stats() {
    const s = this.perf.samples.slice().sort((a, b) => a - b);
    const pct = (q) => (s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : 0);
    const avg = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
    return {
      frames: this.perf.frames,
      lastFrameMs: +this.perf.lastFrameMs.toFixed(2),
      avgMs: +avg.toFixed(2),
      p50Ms: +pct(0.5).toFixed(2),
      p95Ms: +pct(0.95).toFixed(2),
      samples: s.length,
      primitives: this.perf.primitives,
      groupNodes: this.perf.groupNodes,
      groupEdges: this.perf.groupEdges,
      iconsDrawn: this.perf.iconsDrawn,
      iconLoaded: ICON_CACHE.size,
      iconFailed: ICON_STATS.failed,
      iconPending: typeof this.pendingIconCount === 'function' ? this.pendingIconCount() : 0,
      scale: +this.view.scale.toFixed(3),
      bench: this.perf.bench,
    };
  }

  /** 同步基准：连续 n 帧渲染（不含浏览器合成/光栅化）；可重复调用，且结束后渲染循环照常工作 */
  benchmark(n = 200) {
    const keep = this.perf.samples;
    this.perf.bench = null; // 先清空，render() 才会正常采集本次样本（重复 benchmark 也安全）
    this.perf.samples = [];
    this._benchRunning = true;
    const t0 = performance.now();
    try {
      for (let i = 0; i < n; i++) this.render();
    } finally {
      this._benchRunning = false;
    }
    const total = performance.now() - t0;
    const samples = this.perf.samples.slice().sort((a, b) => a - b);
    const bench = {
      frames: n,
      totalMs: +total.toFixed(1),
      avgMs: +(total / n).toFixed(2),
      p50Ms: +samples[Math.floor(samples.length * 0.5)].toFixed(2),
      p95Ms: +samples[Math.floor(samples.length * 0.95)].toFixed(2),
      fpsEquivalent: +(1000 / (total / n)).toFixed(1),
      primitives: this.perf.primitives,
      iconsDrawn: this.perf.iconsDrawn,
    };
    this.perf.bench = bench;
    this.perf.samples = keep;
    this.dirty = true; // 基准结束后补一帧正常画面
    return bench;
  }
}

  window.VCP = window.VCP || {};
  window.VCP.render = { TYPE_STYLE, nodeRadius, nodeCenter, drawThumbnail, ChartRenderer };
})();
