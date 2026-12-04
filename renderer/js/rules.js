(function () {
  'use strict';

  // 兜底：任何脚本错误都在页面顶部显示红条（CSP 禁内联脚本，所以放在第一个经典脚本里）
  (function installErrorBanner() {
    function show(msg) {
      try {
        var el = document.getElementById('fatal');
        if (!el) {
          el = document.createElement('div');
          el.id = 'fatal';
          if (document.body) document.body.appendChild(el);
          else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(el); });
        }
        el.hidden = false;
        el.textContent = '启动错误：' + msg + '\n\n请把「启动日志.txt」与「诊断.bat」输出发给开发者。';
      } catch (_) { /* 忽略：横幅本身失败时只留控制台 */ }
    }
    window.addEventListener('error', function (ev) {
      var msg = (ev && (ev.message || (ev.error && ev.error.stack))) || '未知脚本错误';
      console.error('[VCP] uncaught error:', msg);
      show(msg);
    });
    window.addEventListener('unhandledrejection', function (ev) {
      var r = ev && ev.reason;
      var msg = String((r && (r.stack || r.message)) || r || '未处理的 Promise 拒绝');
      console.error('[VCP] unhandled rejection:', msg);
      show(msg);
    });
  })();

/**
 * 虚空星图 · 规则引擎（纯逻辑，无 DOM / 无浏览器 API）
 *
 * 桌面版口径（写进 README）：
 *  - 星辰池 92 点：除起始节点外所有节点各 1 点，extra_talent_cost 追加扣星辰（唯一：30014 = 25 星辰）。
 *  - 主星池 4 点：仅幽邃（Profound_Talent_Constellation）的 main_star 节点各 1 点，只吃主星池。
 *  - 起始节点（每群 1 个）默认已激活、0 点、不可点，作为该群的结构入口根。
 *  - 邻接：tree 边 + cross 边都算连通；星群是带环图，因此「起始节点 → 已激活节点」用无向邻接 BFS 判定，
 *    不能只沿 parent 链。
 *  - 回退：取消节点后，凡无法再从任意起始节点沿「已激活节点」走到的加点节点，级联取消（R5）。
 *  - 解锁：按 constellation.unlock_kind/unlock_moment 判定；unknown（通货/大亨）按未标注、推定常驻可用。
 *  - 会员积分轨道（32 个 id 40101–40132）经用户游戏内确认不存在，已从数据集中剔除；
 *    R7 保留为规则条目并标注「本产品不适用」。
 */
const STAR_CAP = 92;
const PRIME_CAP = 4;
const MAIN_STAR_SLUG = 'Profound_Talent_Constellation';
const DEEP = 'deep';

const RULE_TITLES = {
  R1: '相邻性',
  R2: '点数池',
  R3: '主星限定',
  R4: '星群解锁',
  R5: '回退级联',
  R6: '数据边界',
  R7: '会员积分（已剔除）',
};

const RULE_DESCRIPTIONS = {
  R1: '只能激活与「已激活节点」相连的节点（含 0 点起始节点），不能跳着点；星群为带环图，按无向邻接 BFS 从起始节点判连通。',
  R2: '星辰池 92 点 / 主星池 4 点，两池互不换算；extra_talent_cost 追加扣星辰点（30014 额外 25 星辰）。',
  R3: '主星节点只走主星池，且只存在于幽邃（Profound）星群。',
  R4: '按「当前异界时刻」判定：未达到解锁条件的星群整棵不可加点。',
  R5: '取消节点若使其他已激活节点失去与入口的连通，则级联取消；提示只给连带取消的数量与少量节点名，不刷一长串 id。',
  R6: '未知节点 id（不在数据集索引中）不可加点；导入一律拒绝。',
  R7: '会员积分轨道（32 个 id 40101–40132）经用户游戏内确认不存在，已从产品数据集剔除，本规则不再触发；仅作历史口径保留。',
};

function momentRank(m) {
  return m === DEEP ? 9 : Number(m);
}

function momentLabel(m) {
  return m === DEEP ? '深空（全部解锁）' : `时刻 ${m}`;
}

/** @param {object} dataset prototype/data/dataset.json 的桌面过滤版 */
/** @param {{moment?: number|'deep'}} [options] */
class VoidChartRules {
  constructor(dataset, options = {}) {
    this.dataset = dataset;
    this.meta = dataset.meta;
    this.constellations = dataset.constellations;
    this.nodes = dataset.nodes;
    this.edges = dataset.edges;
    this.texts = dataset.texts;
    this.byId = new Map();
    this.adj = new Map();
    this.startIds = [];
    this.depth = new Map();
    this.parent = new Map();

    for (const n of this.nodes) {
      this.byId.set(n.id, n);
      this.adj.set(n.id, []);
    }
    for (const e of this.edges) {
      if (e.a === e.b) continue; // 数据里有一条自环 cross 边（12124-12124），忽略
      this.adj.get(e.a)?.push(e.b);
      this.adj.get(e.b)?.push(e.a);
    }
    for (const n of this.nodes) {
      if (n.type === 'start') this.startIds.push(n.id);
    }
    this._buildDepth();
    this.moment = options.moment ?? DEEP;
  }

  _buildDepth() {
    // 每个群是独立的树；从 root 沿 tree 边 BFS 求深度/父节点（用于 tooltip 与排序）
    const treeAdj = new Map();
    for (const n of this.nodes) treeAdj.set(n.id, []);
    for (const e of this.edges) {
      if (e.kind !== 'tree' || e.a === e.b) continue;
      treeAdj.get(e.a)?.push(e.b);
      treeAdj.get(e.b)?.push(e.a);
    }
    for (const c of this.constellations) {
      const root = c.root_node_id;
      if (!this.byId.has(root)) continue;
      this.depth.set(root, 0);
      const queue = [root];
      for (let i = 0; i < queue.length; i++) {
        const u = queue[i];
        for (const v of treeAdj.get(u) || []) {
          if (this.depth.has(v)) continue;
          this.depth.set(v, this.depth.get(u) + 1);
          this.parent.set(v, u);
          queue.push(v);
        }
      }
    }
  }

  setMoment(moment) {
    this.moment = moment;
  }

  nodeById(id) {
    return this.byId.get(Number(id));
  }

  isOrphan(id) {
    return !this.byId.has(Number(id));
  }

  isStart(node) {
    return !!node && node.type === 'start';
  }

  effectText(node) {
    if (!node || node.e === undefined) return '';
    return this.texts[node.e] || '';
  }

  nodeTitle(node) {
    if (!node) return '未知节点';
    return node.n || this.meta.type_labels[node.type] || node.type;
  }

  groupOf(node) {
    return this.constellations[node.c];
  }

  groupName(node) {
    return this.groupOf(node)?.name_zh || '未知星群';
  }

  unlockLabel(constellation) {
    switch (constellation.unlock_kind) {
      case 'time': return `时刻 ${constellation.unlock_moment}`;
      case 'deep': return '深空';
      default: return '未标注';
    }
  }

  isUnlockedIndex(cIndex) {
    const c = this.constellations[cIndex];
    if (!c) return false;
    switch (c.unlock_kind) {
      case 'time': return momentRank(this.moment) >= c.unlock_moment;
      case 'deep': return this.moment === DEEP;
      default: return true; // unknown：无时刻标注，推定常驻可用
    }
  }

  isUnlocked(node) {
    return this.isUnlockedIndex(node.c);
  }

  /** 节点消耗：主星 = 1 主星点 + extra 星辰；其它 = 1 星辰 + extra。起始 0。 */
  costOf(node) {
    if (!node) return { star: 0, prime: 0 };
    if (node.type === 'start') return { star: 0, prime: 0 };
    const extra = Number(node.extra) || 0;
    if (node.type === 'main_star') return { star: extra, prime: 1 };
    return { star: 1 + extra, prime: 0 };
  }

  /** @param {Set<number>|number[]} allocSet */
  points(allocSet) {
    let starUsed = 0;
    let primeUsed = 0;
    let count = 0;
    for (const id of allocSet) {
      const n = this.byId.get(id);
      if (!n) continue;
      const c = this.costOf(n);
      starUsed += c.star;
      primeUsed += c.prime;
      count += 1;
    }
    return {
      starUsed,
      primeUsed,
      count,
      starLeft: STAR_CAP - starUsed,
      primeLeft: PRIME_CAP - primeUsed,
      starPct: Math.min(100, (starUsed / STAR_CAP) * 100),
      primePct: Math.min(100, (primeUsed / PRIME_CAP) * 100),
    };
  }

  isActive(id, allocSet) {
    const n = this.byId.get(id);
    if (!n) return false;
    return n.type === 'start' || allocSet.has(id);
  }

  activeNeighbors(id, allocSet) {
    const out = [];
    for (const v of this.adj.get(id) || []) {
      if (this.isActive(v, allocSet)) out.push(v);
    }
    return out;
  }

  /**
   * 加点校验。返回 { ok, code, message, node, cost }。
   * code: OK / START / DUP / R1 / R2 / R3 / R4 / R6
   */
  canAllocate(id, allocSet) {
    id = Number(id);
    const node = this.byId.get(id);
    if (!node) {
      return this._fail('R6', `数据不存在：节点 ${id} 不在星图数据中`, node);
    }
    if (node.type === 'start') {
      return this._fail('START', '起始节点已自动点亮，无需加点', node);
    }
    if (allocSet.has(id)) {
      return this._fail('DUP', '该节点已点亮；再点一次即可取消', node);
    }
    const r3 = this.checkMainStarGroup(node);
    if (r3) return r3;
    if (!this.isUnlocked(node)) {
      const c = this.groupOf(node);
      return this._fail(
        'R4',
        `未解锁：「${c.name_zh}」需 ${this.unlockLabel(c)}（当前 ${momentLabel(this.moment)}）`,
        node,
      );
    }
    const cost = this.costOf(node);
    const pts = this.points(allocSet);
    if (cost.star > pts.starLeft || cost.prime > pts.primeLeft) {
      const parts = [];
      if (cost.star > pts.starLeft) parts.push(`星辰需 ${cost.star}、剩 ${pts.starLeft}`);
      if (cost.prime > pts.primeLeft) parts.push(`主星需 ${cost.prime}、剩 ${pts.primeLeft}`);
      return this._fail('R2', `点不够：${parts.join('；')}`, node, cost);
    }
    const neighbors = this.activeNeighbors(id, allocSet);
    if (neighbors.length === 0) {
      return this._fail('R1', '不相邻：先点亮与它相连的节点', node, cost);
    }
    const extraNote = node.extra ? `（额外 +${node.extra} 星辰）` : '';
    return {
      ok: true,
      code: 'OK',
      node,
      cost,
      neighbors,
      message: `已点亮「${this.nodeTitle(node)}」${extraNote}`,
    };
  }

  /** 防御性 R3：main_star 必须位于幽邃。数据中 22 个全在幽邃，规则用于拦截未来数据/导入。 */
  checkMainStarGroup(node) {
    if (node.type !== 'main_star') return null;
    const c = this.groupOf(node);
    if (!c || c.slug !== MAIN_STAR_SLUG) {
      return this._fail(
        'R3',
        `主星节点只能放在幽邃星群（该节点属于「${c?.name_zh || '未知'}」）`,
        node,
      );
    }
    return null;
  }

  _fail(code, message, node, cost) {
    return { ok: false, code, message, node, cost };
  }

  /** 加点：返回新 allocations（已排序数组）。不修改入参。 */
  allocate(id, allocSet) {
    const check = this.canAllocate(id, allocSet);
    if (!check.ok) return { ...check, allocations: [...allocSet].sort((a, b) => a - b) };
    const next = new Set(allocSet);
    next.add(Number(id));
    return {
      ok: true,
      code: 'OK',
      message: check.message,
      node: check.node,
      cost: check.cost,
      allocations: [...next].sort((a, b) => a - b),
      cascade: [],
    };
  }

  /** 取消加点：级联取消失去入口连通的下游节点（R5）。 */
  release(id, allocSet) {
    id = Number(id);
    const node = this.byId.get(id);
    if (!node) {
      return this._fail('R6', `数据不存在：节点 ${id} 不在星图数据中`, node);
    }
    if (node.type === 'start') {
      return this._fail('START', '起始节点是入口，不能取消', node);
    }
    if (!allocSet.has(id)) {
      return this._fail('NOOP', '该节点未点亮，无需取消', node);
    }
    const next = new Set(allocSet);
    next.delete(id);
    const cascade = this.pruneUnreachable(next);
    for (const cid of cascade) next.delete(cid);
    const allocations = [...next].sort((a, b) => a - b);
    let message;
    if (cascade.length) {
      const names = cascade.slice(0, 3).map((cid) => `「${this.nodeTitle(this.byId.get(cid))}」`).join('');
      message = `连带取消 ${cascade.length} 个下游节点${names ? `：${names}${cascade.length > 3 ? '…' : ''}` : ''}`;
    } else {
      message = `已取消「${this.nodeTitle(node)}」`;
    }
    return { ok: true, code: cascade.length ? 'R5' : 'OK', node, cascade, allocations, message };
  }

  /** 返回无法从任意起始节点沿已激活节点走到的加点节点（不含 start）。 */
  pruneUnreachable(allocSet) {
    const reachable = new Set(this.startIds);
    const queue = [...this.startIds];
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      for (const v of this.adj.get(u) || []) {
        if (reachable.has(v)) continue;
        if (this.byId.get(v)?.type === 'start' || allocSet.has(v)) {
          reachable.add(v);
          queue.push(v);
        }
      }
    }
    const removed = [];
    for (const id of allocSet) {
      if (!reachable.has(id)) removed.push(id);
    }
    removed.sort((a, b) => a - b);
    return removed;
  }

  /** 结构校验（导入用）：闭包 + 双池 + 主星群 + 未知 id。opts.checkUnlock 默认 false。 */
  validate(allocSet, opts = {}) {
    const problems = [];
    const seen = new Set();
    const ids = [];
    for (const raw of allocSet) {
      const id = Number(raw);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      const node = this.byId.get(id);
      if (!node) {
        problems.push({ code: 'R6', message: `R6 数据边界：节点 ${id} 不在数据集索引中` });
        continue;
      }
      if (node.type === 'start') {
        problems.push({ code: 'START', message: `起始节点 ${id} 默认已激活，不应出现在加点列表里` });
        continue;
      }
      const r3 = this.checkMainStarGroup(node);
      if (r3) problems.push({ code: 'R3', message: r3.message });
      if (opts.checkUnlock !== false && !this.isUnlocked(node)) {
        const c = this.groupOf(node);
        problems.push({
          code: 'R4',
          message: `R4 星群未解锁：节点 ${id} 属于「${c.name_zh}」（需${this.unlockLabel(c)}）`,
        });
      }
    }
    const set = new Set(ids.filter((id) => this.byId.has(id) && this.byId.get(id).type !== 'start'));
    const pts = this.points(set);
    if (pts.starUsed > STAR_CAP) {
      problems.push({ code: 'R2', message: `R2 点数池超限：星辰池用 ${pts.starUsed} / 上限 ${STAR_CAP}` });
    }
    if (pts.primeUsed > PRIME_CAP) {
      problems.push({ code: 'R2', message: `R2 点数池超限：主星池用 ${pts.primeUsed} / 上限 ${PRIME_CAP}` });
    }
    const unreachable = this.pruneUnreachable(set);
    if (unreachable.length) {
      problems.push({
        code: 'R1',
        message: `R1 相邻性：有 ${unreachable.length} 个节点与入口不连通（缺少前置链）：${unreachable.slice(0, 12).join(', ')}${unreachable.length > 12 ? ' …' : ''}`,
        ids: unreachable,
      });
    }
    return { ok: problems.length === 0, problems, starUsed: pts.starUsed, primeUsed: pts.primeUsed, count: set.size };
  }

  /** 供 UI/自检使用的快速可用集合 */
  availableSet(allocSet) {
    const out = new Set();
    for (const n of this.nodes) {
      if (n.type === 'start' || allocSet.has(n.id)) continue;
      const check = this.canAllocate(n.id, allocSet);
      if (check.ok) out.add(n.id);
    }
    return out;
  }

  /** 某群「已用 / 声明总数」统计（declared_count 不含起始节点） */
  groupUsage(slug, allocSet) {
    let used = 0;
    let total = 0;
    let starUsed = 0;
    let primeUsed = 0;
    for (const n of this.nodes) {
      const c = this.constellations[n.c];
      if (c.slug !== slug) continue;
      if (n.type === 'start') continue;
      total += 1;
      if (allocSet.has(n.id)) {
        used += 1;
        const cost = this.costOf(n);
        starUsed += cost.star;
        primeUsed += cost.prime;
      }
    }
    return { used, total, starUsed, primeUsed };
  }

  /** 节点名 / id 搜索（返回 [{node, group}]） */
  search(query, limit = 30) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const out = [];
    const isNum = /^\d+$/.test(q);
    for (const n of this.nodes) {
      const name = (n.n || '').toLowerCase();
      const id = String(n.id);
      const effect = (this.effectText(n) || '').toLowerCase();
      if ((name && name.includes(q)) || (isNum && id.startsWith(q)) || effect.includes(q)) {
        out.push({ node: n, group: this.constellations[n.c] });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ 一键加点（BFS 最短路）
  /**
   * 从「所有已激活节点（含 27 个起始节点）」做多源 BFS，求到 target 的最短缺失路径。
   * 只经过：已激活节点 / 当前时刻已解锁 / 非起始 / 主星群合法(R3) 的节点。
   * 返回 { ok, code, path:[id…], nodes:[node…], edges:[[a,b]…], entry, cost, pts, message }
   * 预算不足时 ok=false（原子失败，不修改任何状态），code='R2'。
   * @param {number} id 目标节点
   * @param {Set<number>|number[]} allocSet 已加点集合
   */
  findPathTo(id, allocSet) {
    const targetId = Number(id);
    const target = this.byId.get(targetId);
    if (!target) {
      return this._fail('R6', `数据不存在：节点 ${targetId} 不在星图数据中`, target);
    }
    if (target.type === 'start') {
      return this._fail('START', '起始节点已自动点亮', target);
    }
    if (allocSet.has(targetId)) {
      return this._fail('DUP', '该节点已点亮；再点一次即可取消', target);
    }
    const r3 = this.checkMainStarGroup(target);
    if (r3) return { ...r3, path: [], nodes: [], edges: [], cost: { star: 0, prime: 0 } };
    if (!this.isUnlocked(target)) {
      const c = this.groupOf(target);
      return {
        ok: false,
        code: 'R4',
        node: target,
        path: [],
        nodes: [],
        edges: [],
        cost: { star: 0, prime: 0 },
        message: `未解锁：「${c.name_zh}」需 ${this.unlockLabel(c)}（当前 ${momentLabel(this.moment)}）`,
      };
    }

    const prev = new Map();
    const visited = new Set();
    const queue = [];
    for (const n of this.nodes) {
      if (this.isActive(n.id, allocSet)) {
        visited.add(n.id);
        queue.push(n.id);
      }
    }
    let found = false;
    for (let qi = 0; qi < queue.length && !found; qi++) {
      const u = queue[qi];
      for (const v of this.adj.get(u) || []) {
        if (visited.has(v)) continue;
        const vn = this.byId.get(v);
        if (!vn) continue;
        if (!this.isActive(v, allocSet)) {
          // 只能把「能合法点上」的节点当作路径中转：未解锁 / 主星群越界都跳过
          if (!this.isUnlocked(vn)) continue;
          if (this.checkMainStarGroup(vn)) continue;
        }
        visited.add(v);
        prev.set(v, u);
        if (v === targetId) {
          found = true;
          break;
        }
        queue.push(v);
      }
    }
    if (!found) {
      return {
        ok: false,
        code: 'R1',
        node: target,
        path: [],
        nodes: [],
        edges: [],
        cost: { star: 0, prime: 0 },
        message: `没有通路：先点亮靠近它的节点`,
      };
    }

    // 回溯：从目标一路回退到最近的已激活节点
    const path = [];
    let cur = targetId;
    let entry;
    const guard = new Set();
    while (cur !== undefined && !guard.has(cur)) {
      guard.add(cur);
      if (this.isActive(cur, allocSet)) {
        entry = cur;
        break;
      }
      path.push(cur);
      cur = prev.get(cur);
    }
    path.reverse();

    const nodes = path.map((pid) => this.byId.get(pid));
    const edges = [];
    if (entry !== undefined && path.length) edges.push([entry, path[0]]);
    for (let i = 1; i < path.length; i++) edges.push([path[i - 1], path[i]]);
    const cost = { star: 0, prime: 0 };
    for (const n of nodes) {
      const c = this.costOf(n);
      cost.star += c.star;
      cost.prime += c.prime;
    }
    const pts = this.points(allocSet);
    if (cost.star > pts.starLeft || cost.prime > pts.primeLeft) {
      const needStar = Math.max(0, cost.star - pts.starLeft);
      const needPrime = Math.max(0, cost.prime - pts.primeLeft);
      const lack = [];
      if (needStar) lack.push(`星辰 ${needStar}`);
      if (needPrime) lack.push(`主星 ${needPrime}`);
      return {
        ok: false,
        code: 'R2',
        node: target,
        path,
        nodes,
        edges,
        entry,
        cost,
        pts,
        message: `点不够：这条链需 星辰 ${cost.star}${cost.prime ? `、主星 ${cost.prime}` : ''}；还差 ${lack.join('、')}（一个点都没加）`,
      };
    }
    const head = nodes[0];
    return {
      ok: true,
      code: 'OK',
      node: target,
      path,
      nodes,
      edges,
      entry,
      cost,
      pts,
      message: `已一键补齐 ${path.length} 个节点（星辰 +${cost.star}${cost.prime ? `、主星 +${cost.prime}` : ''}），终点「${this.nodeTitle(target)}」`,
      head,
    };
  }

  /** 原子批量加点：把 path 内节点一次性并入 allocSet（findPathTo 已做过全部校验）。 */
  applyPath(path, allocSet) {
    const next = new Set(allocSet);
    for (const id of path) next.add(Number(id));
    return [...next].sort((a, b) => a - b);
  }
}

  window.VCP = window.VCP || {};
  window.VCP.rules = { STAR_CAP, PRIME_CAP, MAIN_STAR_SLUG, DEEP, RULE_TITLES, RULE_DESCRIPTIONS, momentRank, momentLabel, VoidChartRules };
})();
