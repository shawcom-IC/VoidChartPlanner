(function () {
  'use strict';

  const { STAR_CAP, PRIME_CAP } = window.VCP.rules;

/**
 * 虚空星图规划器 · 桌面版方案存储
 *
 * 与原型（localStorage）不同：方案落在 <exe 所在目录>/Plan/<方案名>.json，
 * 全靠 preload 暴露的 window.voidapi 白名单 IPC，渲染进程不碰 fs。
 *
 * 方案文件 v1 结构（UTF-8、缩进 2）：
 * {
 *   "version": 1,
 *   "season": "SS14",
 *   "name": "方案名",
 *   "nodes": [节点 id …],          // 已加点节点（不含起始节点，起始节点默认激活）
 *   "pools": { "star": 92, "prime": 4 },  // 两池上限（口径快照）
 *   "moment": "deep",              // 当前时刻 1–8 或 "deep"
 *   "createdAt": "ISO", "updatedAt": "ISO", "note": ""
 * }
 *
 * 额外兼容读取原型导出格式（alloc 字段）。导入一律先过规则引擎 validate。
 */


const HISTORY_LIMIT = 100; // ≥ 需求 50 步，留足余量
const SEASON = 'SS14';

function nowIso() {
  return new Date().toISOString();
}

function normalizeMoment(m) {
  if (m === 'deep') return 'deep';
  const n = Number(m);
  return n >= 1 && n <= 8 ? n : 'deep';
}

function normalizeAlloc(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    const id = Number(raw);
    if (!Number.isFinite(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.sort((a, b) => a - b);
}

/** 异界配置（探针 1 格 + 罗盘/星盘 4 格），物品用 slug 记录；同物品不可重复放。 */
function normalizeLoadout(value) {
  const src = value && typeof value === 'object' ? value : {};
  const probe = typeof src.probe === 'string' && src.probe ? src.probe : null;
  const rawCompass = Array.isArray(src.compass) ? src.compass : [];
  const compass = [null, null, null, null];
  const seen = new Set();
  for (let i = 0; i < 4; i++) {
    const slug = rawCompass[i];
    if (typeof slug !== 'string' || !slug || seen.has(slug)) continue;
    seen.add(slug);
    compass[i] = slug;
  }
  return { probe, compass };
}

function cloneLoadout(loadout) {
  const l = normalizeLoadout(loadout);
  return { probe: l.probe, compass: l.compass.slice() };
}

/** 策略可刷难度（多选，固定顺序） */
const DIFFS = ['K7', 'K8', 'U8', '白深空', '红深空'];
function normalizeDiffs(list) {
  const set = new Set(Array.isArray(list) ? list : []);
  return DIFFS.filter((d) => set.has(d));
}

/** 与主进程一致的方案名净化（只用于本地判重与提示） */
function fileSafeName(raw) {
  let name = String(raw == null ? '' : raw).trim();
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') return '未命名方案';
  return name.slice(0, 60);
}

/** 方案对象 -> v1 文件结构 */
function serializePlan(plan) {
  return {
    version: 1,
    season: SEASON,
    name: plan.name,
    nodes: normalizeAlloc(plan.alloc),
    pools: { star: STAR_CAP, prime: PRIME_CAP },
    moment: normalizeMoment(plan.moment),
    createdAt: plan.createdAt || nowIso(),
    updatedAt: plan.updatedAt || nowIso(),
    note: plan.note || '',
    loadout: normalizeLoadout(plan.loadout),
    diffs: normalizeDiffs(plan.diffs),
  };
}

/** 文件结构（v1 / 原型 alloc 格式）-> 内存方案对象 */
function parsePlanData(data, fallbackName) {
  if (!data || typeof data !== 'object') throw new Error('方案文件不是 JSON 对象');
  const nodes = Array.isArray(data.nodes) ? data.nodes : Array.isArray(data.alloc) ? data.alloc : null;
  if (!nodes) throw new Error('方案文件缺少 nodes / alloc 数组');
  const name = String(data.name || fallbackName || '未命名方案').slice(0, 60);
  return {
    name,
    moment: normalizeMoment(data.moment),
    alloc: normalizeAlloc(nodes),
    createdAt: data.createdAt || nowIso(),
    updatedAt: data.updatedAt || nowIso(),
    note: typeof data.note === 'string' ? data.note : '',
    loadout: normalizeLoadout(data.loadout),
    diffs: normalizeDiffs(data.diffs),
    error: null,
  };
}

/** 导出用结构（比方案文件多一个 exportedAt，便于外部识别） */
function exportPayload(plan) {
  return { ...serializePlan(plan), format: 'voidchart-planner-plan', exportedAt: nowIso() };
}

class PlanStore {
  constructor(api = globalThis.voidapi) {
    this.api = api;
    this.plans = [];
    this.activeName = null;
    this.history = new Map(); // name -> { undo: snapshot[], redo: snapshot[] }
    this.listeners = new Set();
    this.planDir = '';
    this.saveState = 'saved'; // saved | saving | error
    this.lastError = '';
    this._pending = 0;
    this._saveChain = Promise.resolve();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  _emit() {
    for (const fn of this.listeners) fn(this);
  }

  // ------------------------------------------------------------ 启动扫描
  async init() {
    const res = await this.api.listPlans();
    if (!res || !res.ok) throw new Error((res && res.error) || '扫描 Plan 目录失败');
    this.planDir = res.dir;
    const loaded = [];
    const broken = [];
    for (const entry of res.plans || []) {
      if (entry.error) {
        broken.push({ file: entry.file, error: entry.error });
        continue;
      }
      const fallback = String(entry.file).replace(/\.json$/i, '');
      try {
        loaded.push(parsePlanData(entry.data, fallback));
      } catch (err) {
        broken.push({ file: entry.file, error: String(err.message || err) });
      }
    }
    this.brokenFiles = broken;
    this.plans = loaded;
    if (!this.plans.length) {
      const p = this._makePlan('方案 1', 'deep', []);
      this.plans = [p];
      this.activeName = p.name;
      this._persist(p);
    }
    if (!this._find(this.activeName)) this.activeName = this.plans[0].name;
    this._emit();
  }

  _makePlan(name, moment = 'deep', alloc = [], loadout, diffs) {
    return {
      name,
      moment: normalizeMoment(moment),
      alloc: normalizeAlloc(alloc),
      loadout: normalizeLoadout(loadout),
      diffs: normalizeDiffs(diffs),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      note: '',
      error: null,
    };
  }

  _find(name) {
    return this.plans.find((p) => p.name === name || fileSafeName(p.name) === fileSafeName(name));
  }

  _uniqueName(base) {
    const root = fileSafeName(base) || '未命名方案';
    const taken = new Set(this.plans.map((p) => fileSafeName(p.name)));
    if (!taken.has(root)) return root;
    for (let i = 2; i < 999; i++) {
      const cand = `${root} ${i}`.slice(0, 60);
      if (!taken.has(cand)) return cand;
    }
    return `${root} ${Date.now().toString(36)}`.slice(0, 60);
  }

  get active() {
    return this._find(this.activeName) || this.plans[0];
  }

  setActive(name) {
    const p = this._find(name);
    if (!p) return false;
    this.activeName = p.name;
    this._emit();
    return true;
  }

  // ------------------------------------------------------------ 写盘（串行队列）
  _persist(plan) {
    if (!plan) return;
    plan.updatedAt = nowIso();
    const name = plan.name;
    const data = serializePlan(plan);
    this._pending += 1;
    this.saveState = 'saving';
    this._emit();
    this._saveChain = this._saveChain
      .then(async () => {
        const res = await this.api.savePlan(name, data);
        if (!res || !res.ok) {
          this.lastError = (res && res.error) || '写入方案文件失败';
          this.saveState = 'error';
          this.saveErrorName = name;
        } else {
          this.lastError = '';
          this.lastSavedPath = res.path;
        }
      })
      .catch((err) => {
        this.lastError = String((err && err.message) || err);
        this.saveState = 'error';
      })
      .finally(() => {
        this._pending -= 1;
        if (this._pending === 0 && this.saveState !== 'error') this.saveState = 'saved';
        this._emit();
      });
  }

  /** 等待队列清空（Ctrl+S / 退出前 / CDP 验证用） */
  async flush() {
    await this._saveChain;
    return { state: this.saveState, path: this.lastSavedPath || '', error: this.lastError };
  }

  // ------------------------------------------------------------ 方案管理
  create(name, moment = 'deep', alloc = [], loadout, diffs) {
    const p = this._makePlan(this._uniqueName(name || `方案 ${this.plans.length + 1}`), moment, alloc, loadout, diffs);
    this.plans.push(p);
    this.activeName = p.name;
    this._persist(p);
    this._emit();
    return p;
  }

  async rename(oldName, newName) {
    const p = this._find(oldName);
    if (!p) return { ok: false, error: '方案不存在' };
    const next = this._uniqueName(newName);
    if (fileSafeName(next) === fileSafeName(p.name)) return { ok: false, error: '方案名未变化' };
    const res = await this.api.renamePlan(p.name, next);
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || '重命名文件失败' };
    // 先刷掉队列里旧名的写入，再改内存名
    await this.flush();
    const hist = this.history.get(p.name);
    this.history.delete(p.name);
    p.name = next;
    p.updatedAt = nowIso();
    if (hist) this.history.set(next, hist);
    if (this.activeName === oldName) this.activeName = next;
    this._persist(p);
    this._emit();
    return { ok: true, plan: p };
  }

  async remove(name) {
    const p = this._find(name);
    if (!p) return { ok: false, error: '方案不存在' };
    if (this.plans.length <= 1) return { ok: false, error: '至少保留一个方案' };
    await this.flush();
    const res = await this.api.deletePlan(p.name);
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || '删除文件失败' };
    const i = this.plans.indexOf(p);
    this.plans.splice(i, 1);
    this.history.delete(p.name);
    if (this._find(this.activeName) === p) this.activeName = this.plans[Math.max(0, i - 1)].name;
    this._emit();
    return { ok: true };
  }

  duplicate(name) {
    const p = this._find(name);
    if (!p) return null;
    return this.create(`${p.name} 副本`, p.moment, p.alloc.slice(), cloneLoadout(p.loadout), p.diffs.slice());
  }

  // ------------------------------------------------------------ 撤销 / 重做
  _hist(name) {
    if (!this.history.has(name)) this.history.set(name, { undo: [], redo: [] });
    return this.history.get(name);
  }

  snapshot(plan) {
    return { alloc: plan.alloc.slice(), moment: plan.moment, loadout: cloneLoadout(plan.loadout), diffs: plan.diffs.slice() };
  }

  record(plan) {
    const h = this._hist(plan.name);
    h.undo.push(this.snapshot(plan));
    if (h.undo.length > HISTORY_LIMIT) h.undo.shift();
    h.redo.length = 0;
  }

  canUndo(name) {
    return this._hist(name).undo.length > 0;
  }
  canRedo(name) {
    return this._hist(name).redo.length > 0;
  }

  undo(plan) {
    const h = this._hist(plan.name);
    if (!h.undo.length) return null;
    h.redo.push(this.snapshot(plan));
    const snap = h.undo.pop();
    plan.alloc = snap.alloc;
    plan.moment = snap.moment;
    plan.loadout = cloneLoadout(snap.loadout);
    plan.diffs = snap.diffs.slice();
    this._persist(plan);
    this._emit();
    return snap;
  }

  redo(plan) {
    const h = this._hist(plan.name);
    if (!h.redo.length) return null;
    h.undo.push(this.snapshot(plan));
    const snap = h.redo.pop();
    plan.alloc = snap.alloc;
    plan.moment = snap.moment;
    plan.loadout = cloneLoadout(snap.loadout);
    plan.diffs = snap.diffs.slice();
    this._persist(plan);
    this._emit();
    return snap;
  }

  historyDepth(name) {
    const h = this._hist(name);
    return { undo: h.undo.length, redo: h.redo.length };
  }

  // ------------------------------------------------------------ 方案内容变更
  addNode(plan, id) {
    if (plan.alloc.includes(id)) return null;
    this.record(plan);
    plan.alloc = normalizeAlloc([...plan.alloc, id]);
    this._persist(plan);
    this._emit();
    return plan.alloc;
  }

  setAlloc(plan, alloc) {
    this.record(plan);
    plan.alloc = normalizeAlloc(alloc);
    this._persist(plan);
    this._emit();
    return plan.alloc;
  }

  setMoment(plan, moment) {
    const m = normalizeMoment(moment);
    if (plan.moment === m) return false;
    this.record(plan);
    plan.moment = m;
    this._persist(plan);
    this._emit();
    return true;
  }

  /** 更新异界配置（探针 / 4 个罗盘槽），一步撤销。 */
  setLoadout(plan, loadout) {
    const next = normalizeLoadout(loadout);
    const prev = normalizeLoadout(plan.loadout);
    if (prev.probe === next.probe && prev.compass.every((v, i) => v === next.compass[i])) return false;
    this.record(plan);
    plan.loadout = next;
    this._persist(plan);
    this._emit();
    return true;
  }

  setNote(plan, note) {
    plan.note = String(note || '').slice(0, 500);
    this._persist(plan);
    this._emit();
    return true;
  }

  /** 更新「可刷难度」多选（固定顺序），一步撤销。 */
  setDiffs(plan, diffs) {
    const next = normalizeDiffs(diffs);
    const prev = normalizeDiffs(plan.diffs);
    if (prev.join('|') === next.join('|')) return false;
    this.record(plan);
    plan.diffs = next;
    this._persist(plan);
    this._emit();
    return true;
  }

  // ------------------------------------------------------------ 导出 / 导入
  async exportActive() {
    const p = this.active;
    await this.flush();
    const text = `${JSON.stringify(exportPayload(p), null, 2)}\n`;
    return this.api.exportPlan(p.name, text);
  }

  async importFromDialog() {
    const res = await this.api.importPlan();
    if (!res || !res.ok) return { ok: false, canceled: Boolean(res && res.canceled), error: (res && res.error) || '未选择文件' };
    let data;
    try {
      data = JSON.parse(res.text);
    } catch {
      return { ok: false, error: '不是合法 JSON 文本' };
    }
    let parsed;
    try {
      parsed = parsePlanData(data, '导入方案');
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
    return { ok: true, plan: parsed, path: res.path };
  }

  /** 打开 Plan 目录里的方案文件（Ctrl+O）：重新扫描并载入指定文件 */
  async reloadFromDisk(fileName) {
    const res = await this.api.listPlans();
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || '扫描失败' };
    const entry = (res.plans || []).find((x) => x.file === fileName);
    if (!entry) return { ok: false, error: '文件已不存在' };
    if (entry.error) return { ok: false, error: entry.error };
    try {
      const parsed = parsePlanData(entry.data, String(entry.file).replace(/\.json$/i, ''));
      // 同名方案：覆盖内存中的副本（外部编辑后重新载入）
      const existing = this._find(parsed.name);
      if (existing) {
        existing.alloc = parsed.alloc;
        existing.moment = parsed.moment;
        existing.note = parsed.note;
        existing.loadout = parsed.loadout;
        existing.diffs = parsed.diffs;
        existing.createdAt = parsed.createdAt;
        existing.updatedAt = parsed.updatedAt;
        this.activeName = existing.name;
      } else {
        this.plans.push(parsed);
        this.activeName = parsed.name;
      }
      this._emit();
      return { ok: true, plan: this.active };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  }

  async listDiskFiles() {
    const res = await this.api.listPlans();
    if (!res || !res.ok) return [];
    return (res.plans || []).map((x) => ({ file: x.file, error: x.error || null }));
  }
}

  window.VCP = window.VCP || {};
  window.VCP.store = { HISTORY_LIMIT, SEASON, DIFFS, normalizeAlloc, normalizeLoadout, normalizeDiffs, cloneLoadout, fileSafeName, serializePlan, parsePlanData, exportPayload, PlanStore };
})();
