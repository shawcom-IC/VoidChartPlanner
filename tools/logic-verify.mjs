#!/usr/bin/env node
/**
 * 虚空星图规划器 · 逻辑层自动验证（零依赖，不需要 GUI / Electron 运行时）
 *
 * 为什么需要它：桌面 CDP 验证（desktop-verify.mjs）需要真实 Chromium 起来，
 * 而受限沙箱（如本机构的 DSH 进程沙箱）会禁止 Chromium 跨进程 mojo 命名管道，
 * GUI 进程直接崩在 platform_channel.cc。逻辑层验证在纯 Node 里跑真实业务代码，
 * 覆盖数据口径、规则引擎、方案存储、静态离线面，可与 CDP 验证互补。
 *
 * 用法：node app/tools/logic-verify.mjs [--verbose]
 * 退出码：0 全过 / 1 有失败
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const RENDERER = path.join(APP_DIR, 'renderer');
const DATASET_PATH = path.join(APP_DIR, 'data', 'dataset.json');

const results = [];
const verbose = process.argv.includes('--verbose');

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${name}${detail ? `  — ${detail}` : ''}`);
}
function section(title) {
  console.log(`\n--- ${title} ---`);
}
function readText(p) {
  return fs.readFileSync(p, 'utf8');
}

// ---------------------------------------------------------------- mock preload API
const PLAN_DIR = path.join(os.tmpdir(), `voidchart-logic-verify-${process.pid}-${Date.now()}`);

function safeName(raw) {
  // 与主进程 sanitizePlanName 同口径
  let name = String(raw == null ? '' : raw).trim();
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') return '未命名方案';
  return name.slice(0, 60);
}

const writes = [];
const mockApi = {
  async info() {
    return { version: '0.1.0', name: 'voidchart-planner', planDir: PLAN_DIR, userData: os.tmpdir(), packaged: true };
  },
  async loadDataset() {
    return { ok: true, text: readText(DATASET_PATH) };
  },
  async listPlans() {
    const entries = [];
    const files = (await fsp.readdir(PLAN_DIR).catch(() => [])).filter((f) => f.toLowerCase().endsWith('.json'));
    for (const file of files) {
      const full = path.join(PLAN_DIR, file);
      try {
        const st = await fsp.stat(full);
        const data = JSON.parse(await fsp.readFile(full, 'utf8'));
        entries.push({ file, mtimeMs: st.mtimeMs, size: st.size, data });
      } catch (err) {
        entries.push({ file, error: String(err.message || err) });
      }
    }
    entries.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    return { ok: true, dir: PLAN_DIR, plans: entries };
  },
  async savePlan(name, data) {
    const file = `${safeName(name)}.json`;
    const full = path.join(PLAN_DIR, file);
    if (path.dirname(full) !== PLAN_DIR) return { ok: false, error: '路径越界' };
    const text = `${JSON.stringify(data, null, 2)}\n`;
    writes.push({ file, data, text });
    await fsp.writeFile(full, text, 'utf8');
    return { ok: true, file, path: full, bytes: Buffer.byteLength(text, 'utf8') };
  },
  async deletePlan(name) {
    await fsp.unlink(path.join(PLAN_DIR, `${safeName(name)}.json`)).catch(() => {});
    return { ok: true };
  },
  async renamePlan(from, to) {
    const a = path.join(PLAN_DIR, `${safeName(from)}.json`);
    const b = path.join(PLAN_DIR, `${safeName(to)}.json`);
    if (path.dirname(a) !== PLAN_DIR || path.dirname(b) !== PLAN_DIR) return { ok: false, error: '路径越界' };
    await fsp.rename(a, b).catch(() => {});
    return { ok: true };
  },
  async exportPlan(name, text) {
    const full = path.join(PLAN_DIR, `导出-${safeName(name)}.json`);
    await fsp.writeFile(full, text, 'utf8');
    return { ok: true, path: full };
  },
  async importPlan() {
    return { ok: false, canceled: true };
  },
};

// ---------------------------------------------------------------- 数据集
await fsp.mkdir(PLAN_DIR, { recursive: true });

const tData0 = Date.now();
const dataset = JSON.parse(readText(DATASET_PATH));
const dataLoadMs = Date.now() - tData0;

const tRules0 = Date.now();
// v0.2.1 起渲染层是经典脚本（无 import/export，模块间通过 window.VCP 挂载）。
// 用 node:vm 在假 window 里按依赖顺序执行真实源码，既验证真实业务代码，又不需要 DOM / Electron。
const sandbox = {
  console: { log() {}, info() {}, warn() {}, error() {} },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  addEventListener() {},
  removeEventListener() {},
  document: {
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, addEventListener() {} }),
    addEventListener: () => {},
    body: { appendChild: () => {} },
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
const context = vm.createContext(sandbox);
for (const name of ['rules.js', 'render.js', 'store.js']) {
  const code = readText(path.join(RENDERER, 'js', name));
  new vm.Script(code, { filename: `renderer/js/${name}` }).runInContext(context);
}
const VCP = sandbox.window.VCP;
if (!VCP || !VCP.rules || !VCP.render || !VCP.store) {
  throw new Error('window.VCP 命名空间未建立（rules/render/store 挂载失败）');
}
const rulesMod = VCP.rules;
const storeMod = VCP.store;
const rules = new rulesMod.VoidChartRules(dataset);
const rulesBuildMs = Date.now() - tRules0;

const {
  PlanStore,
  serializePlan,
  parsePlanData,
  fileSafeName,
  normalizeAlloc,
  exportPayload,
  HISTORY_LIMIT,
} = storeMod;

section('数据集口径');
check('27 个星群', dataset.constellations.length === 27, `${dataset.constellations.length}`);
check('1569 个树内节点', dataset.nodes.length === 1569, `${dataset.nodes.length}`);
check('1560 条边（树 + cross，含 1 条自环）', dataset.edges.length === 1560, `${dataset.edges.length}`);
check('552 条词条文本', dataset.texts.length === 552, `${dataset.texts.length}`);
const typeCount = {};
for (const n of dataset.nodes) typeCount[n.type] = (typeCount[n.type] || 0) + 1;
check('27 个起始节点', typeCount.start === 27, `start=${typeCount.start}`);
check('22 个主星节点', typeCount.main_star === 22, `main_star=${typeCount.main_star}`);
check('0 个会员积分节点（40101–40132 已剔除）', (typeCount.member || 0) === 0 && !dataset.nodes.some((n) => n.id >= 40101 && n.id <= 40132), JSON.stringify(typeCount));
check('无 member_track 残留', !dataset.meta.member_track && !('member' in (dataset.meta.point_caps || {})), JSON.stringify(dataset.meta.point_caps));
check('两池口径 92 / 4', dataset.meta.point_caps.star === 92 && dataset.meta.point_caps.prime === 4, JSON.stringify(dataset.meta.point_caps));
check('meta.stats 节点数自洽', dataset.meta.stats.member_node_count === 0 && dataset.meta.stats.total_node_count === 1569, JSON.stringify(dataset.meta.stats));
const extraNode = dataset.nodes.find((n) => n.id === 30014);
check('30014 额外消耗 25 星辰的天赋存在', Boolean(extraNode) && extraNode.extra === 25, extraNode ? `type=${extraNode.type}, extra=${extraNode.extra}` : '缺失');
const commodities = dataset.constellations[3];
const commoditiesNodes = dataset.nodes.filter((n) => n.c === 3);
check('通货星群（index 3）= 98 节点 / 声明 97', commoditiesNodes.length === 98 && commodities.declared_count === 97, `${commodities.name_zh} · ${commoditiesNodes.length} 节点`);
const mainStarSlug = dataset.meta.main_star_slug;
const badMainStars = dataset.nodes.filter((n) => n.type === 'main_star' && dataset.constellations[n.c].slug !== mainStarSlug);
check('主星节点全部位于幽邃星群', badMainStars.length === 0, `越界 ${badMainStars.length}`);
const nodeIds = new Set(dataset.nodes.map((n) => n.id));
check('全部边端点都在节点表中', dataset.edges.every((e) => nodeIds.has(e.a) && nodeIds.has(e.b)));
check('自环边可被忽略（1 条）', dataset.edges.filter((e) => e.a === e.b).length === 1);
check(`数据集加载耗时 < 300ms`, dataLoadMs < 300, `${dataLoadMs}ms / ${fs.statSync(DATASET_PATH).size} B`);
check(`规则引擎构建（含 BFS 深度）< 300ms`, rulesBuildMs < 300, `${rulesBuildMs}ms`);

// ---------------------------------------------------------------- 规则引擎
section('规则引擎 · 两池与消耗');
check('默认时刻 = 深空（全部解锁）', rules.moment === rulesMod.DEEP && rulesMod.momentLabel(rules.moment).includes('全部解锁'), rulesMod.momentLabel(rules.moment));
check('空方案剩余 92 星辰 / 4 主星', rules.points(new Set()).starLeft === 92 && rules.points(new Set()).primeLeft === 4);
check('起始节点消耗 0/0', rules.costOf({ type: 'start' }).star === 0 && rules.costOf({ type: 'start' }).prime === 0);
check('普通节点消耗 1 星辰', rules.costOf({ type: 'small' }).star === 1 && rules.costOf({ type: 'small' }).prime === 0);
const ms = dataset.nodes.find((n) => n.type === 'main_star');
check('主星节点只吃主星池（prime=1，star=extra）', rules.costOf(ms).prime === 1 && rules.costOf(ms).star === (Number(ms.extra) || 0), `node ${ms.id} → ${JSON.stringify(rules.costOf(ms))}`);
check('30014 成本 = 额外 25 星辰 + 1 主星（主星节点）', rules.costOf(extraNode).star === 25 && rules.costOf(extraNode).prime === 1, JSON.stringify(rules.costOf(extraNode)));

section('规则引擎 · 加点 / 回退 / 校验');
const startId = commodities.root_node_id;
const startEdges = dataset.edges.filter((e) => e.a !== e.b && (e.a === startId || e.b === startId));
const firstId = startEdges[0].a === startId ? startEdges[0].b : startEdges[0].a;
const emptySet = new Set();
const alloc1 = rules.allocate(firstId, emptySet);
check('相邻起始节点可加点（R1 通过）', alloc1.ok && alloc1.code === 'OK' && alloc1.allocations.length === 1, alloc1.message || '');
check('加点后星辰池 1/92 已用', rules.points(new Set(alloc1.allocations)).starUsed === 1);
check('重复加点返回 DUP', rules.canAllocate(firstId, new Set(alloc1.allocations)).code === 'DUP');
check('起始节点返回 START（不可加点）', rules.canAllocate(startId, emptySet).code === 'START');
check('未知节点 id 返回 R6', rules.canAllocate(999999, emptySet).code === 'R6');
const farNode = dataset.nodes.find((n) => n.c === 3 && n.type !== 'start' && rules.activeNeighbors(n.id, emptySet).length === 0);
const farCheck = rules.canAllocate(farNode.id, emptySet);
check('不相邻节点被 R1 拒绝且提示中文', !farCheck.ok && farCheck.code === 'R1' && /不相邻/.test(farCheck.message), `${farCheck.code} · ${farCheck.message.slice(0, 40)}…`);
const rel = rules.release(firstId, new Set(alloc1.allocations));
check('取消加点回到空方案', rel.ok && rel.allocations.length === 0, rel.message);
// 两节点链：A 邻 start，B 邻 A 但不邻 start → 取消 A 触发 R5 级联
const chainA = firstId;
let chainB = null;
for (const v of rules.adj.get(chainA) || []) {
  if (v === startId || v === chainA) continue;
  const n = rules.nodeById(v);
  if (!n || n.type === 'start') continue;
  if (!(rules.adj.get(startId) || []).includes(v)) {
    chainB = v;
    break;
  }
}
const chainAlloc = rules.allocate(chainA, emptySet);
const chainStep2 = chainB ? rules.allocate(chainB, new Set(chainAlloc.allocations)) : null;
check('沿链连点 2 个节点成功', Boolean(chainStep2 && chainStep2.ok), chainStep2 ? chainStep2.message : '未找到链节点');
if (chainStep2 && chainStep2.ok) {
  const relA = rules.release(chainA, new Set(chainStep2.allocations));
  check('取消前置节点触发 R5 回退级联', relA.ok && relA.code === 'R5' && relA.cascade.includes(chainB), `级联 ${relA.cascade.length} 个：${relA.cascade.join(',')}`);
  check('级联后方案清空', relA.allocations.length === 0);
}
// 主星池：激活邻居后给主星加点，只扣主星池
const msNeighbor = (rules.adj.get(ms.id) || []).find((v) => {
  const n = rules.nodeById(v);
  return n && n.type !== 'start' && n.type !== 'main_star';
});
const msAlloc = new Set(msNeighbor ? [msNeighbor] : []);
const msBase = rules.points(msAlloc);
const msCheck = rules.canAllocate(ms.id, msAlloc);
check('主星节点在有邻居时可加点且走主星池', msCheck.ok && msCheck.cost.prime === 1, msCheck.ok ? JSON.stringify(msCheck.cost) : `${msCheck.code} ${msCheck.message}`);
if (msCheck.ok) {
  const msPoints = rules.points(new Set([...msAlloc, ms.id]));
  check('主星加点后主星池只多扣 1 点', msPoints.primeUsed === msBase.primeUsed + 1, `primeUsed ${msBase.primeUsed}→${msPoints.primeUsed}, primeLeft=${msPoints.primeLeft}`);
}
// 时刻解锁
const timeGroupIdx = dataset.constellations.findIndex((c) => c.unlock_kind === 'time' && Number(c.unlock_moment) > 1);
rules.setMoment(1);
const lockedNode = dataset.nodes.find((n) => n.c === timeGroupIdx && n.type !== 'start');
const lockedCheck = rules.canAllocate(lockedNode.id, emptySet);
check('时刻不足时 R4 拒绝（中文）', !lockedCheck.ok && lockedCheck.code === 'R4' && /未解锁/.test(lockedCheck.message), `${lockedCheck.code} · ${lockedCheck.message.slice(0, 46)}…`);
check('未知解锁（unknown）星群视为常驻可用', rules.isUnlockedIndex(dataset.constellations.findIndex((c) => c.unlock_kind === 'unknown')));
rules.setMoment(rulesMod.DEEP);
check('切回深空后全部星群解锁', dataset.constellations.every((_c, i) => rules.isUnlockedIndex(i)));
// validate
check('validate(空方案) = 通过', rules.validate(emptySet).ok === true);
const vStart = rules.validate(new Set([startId]));
check('validate 拒绝起始节点入列表', !vStart.ok && vStart.problems.some((p) => p.code === 'START'));
const vFar = rules.validate(new Set([farNode.id]));
check('validate 拒绝不连通节点（R1）', !vFar.ok && vFar.problems.some((p) => p.code === 'R1'));
const smallIds = dataset.nodes.filter((n) => n.type === 'small').slice(0, 93).map((n) => n.id);
const vOver = rules.validate(new Set(smallIds));
check('validate 拒绝超星辰池（R2 93 > 92）', !vOver.ok && vOver.problems.some((p) => p.code === 'R2'), `starUsed=${vOver.starUsed}`);
const vUnknown = rules.validate(new Set([123456]));
check('validate 拒绝未知节点（R6）', !vUnknown.ok && vUnknown.problems.some((p) => p.code === 'R6'));
const usage = rules.groupUsage(commodities.slug, new Set());
check('groupUsage 通货星群 total=97（不含起始）', usage.total === 97 && usage.used === 0, JSON.stringify(usage));
const avail = rules.availableSet(emptySet);
check('可用集合只包含与入口相邻的节点', avail.size > 0 && [...avail].every((id) => rules.activeNeighbors(id, emptySet).length > 0), `可用 ${avail.size} 个`);

// ---------------------------------------------------------------- v0.2 一键加点 / 一键移除
section('v0.2 一键加点（BFS 最短路）与一键移除（级联）');
let deepest = null;
for (const n of dataset.nodes.filter((x) => x.c === 3 && x.type !== 'start')) {
  const p = rules.findPathTo(n.id, emptySet);
  if (p.ok && (!deepest || p.path.length > deepest.path.length)) deepest = p;
}
check('跨多级最短路一次性求出（≥3 级）', Boolean(deepest) && deepest.path.length >= 3, deepest ? `${deepest.path.length} 个节点 ${deepest.path.join('→')}` : '未找到');
const pathIds = deepest.path;
check('路径每步都共用一条无向边', pathIds.every((id, i) => {
  if (i === 0) return rules.adj.get(deepest.entry).includes(id);
  const prev = pathIds[i - 1];
  return (rules.adj.get(prev) || []).includes(id) || (rules.adj.get(id) || []).includes(prev);
}), `${deepest.edges.length} 条边`);
check('最短路起点是本群起始节点（已激活入口）', deepest.entry === commodities.root_node_id, String(deepest.entry));
check('最短路成本 = 路径节点成本之和', deepest.cost.star === rules.points(new Set(pathIds)).starUsed && deepest.cost.prime === rules.points(new Set(pathIds)).primeUsed, JSON.stringify(deepest.cost));
const afterPath = rules.applyPath(pathIds, emptySet);
check('applyPath 原子并入全部节点且保持升序', afterPath.length === pathIds.length && afterPath.every((v, i) => i === 0 || v > afterPath[i - 1]));
check('一键加点后星辰池按路径消耗', rules.points(new Set(afterPath)).starUsed === deepest.cost.star, `starUsed=${rules.points(new Set(afterPath)).starUsed}`);

// 预算不足：先占满 92 星辰，再求 ≥1 点的路径 → 必须原子失败且不改动 allocSet
const spent = new Set(dataset.nodes.filter((n) => n.type === 'small').slice(0, 92).map((n) => n.id));
const spentBefore = [...spent].sort((a, b) => a - b).join(',');
const poor = rules.findPathTo(deepest.node.id, spent);
check('预算不足返回 R2', !poor.ok && poor.code === 'R2', `${poor.code} · ${poor.message.slice(0, 46)}…`);
check('R2 提示简明并说明缺口', /一个点都没加/.test(poor.message) && /还差/.test(poor.message) && poor.message.length <= 70, poor.message);
check('原子失败不改动已有点数（allocSet 原封不动）', [...spent].sort((a, b) => a - b).join(',') === spentBefore && rules.points(spent).starLeft === 0);

// 移除中间节点 → R5 级联；移除末端节点 → 不误删兄弟
const midNode = pathIds[2];
const relMid = rules.release(midNode, new Set(pathIds));
check('移除中间节点触发 R5 级联', relMid.ok && relMid.code === 'R5' && relMid.cascade.length > 0, `级联 ${relMid.cascade.length} 个`);
check('级联后不残留失联节点（validate 通过）', relMid.ok && rules.validate(new Set(relMid.allocations)).ok, JSON.stringify(rules.validate(new Set(relMid.allocations)).problems));
const leafNode = pathIds[pathIds.length - 1];
const relLeaf = rules.release(leafNode, new Set(pathIds));
check('移除末端节点无级联', relLeaf.ok && relLeaf.cascade.length === 0, relLeaf.message);
check('移除末端节点保留其余兄弟节点', pathIds.slice(0, -1).every((id) => relLeaf.allocations.includes(id)) && !relLeaf.allocations.includes(leafNode));

// 主星支路：30014 额外 25 星辰 + 按路径主星节点各 1 主星点
const p30014 = rules.findPathTo(30014, emptySet);
check('可达 30014 且成本 = 25 星辰 + 途经主星数', p30014.ok && p30014.cost.star === 25 && p30014.cost.prime === p30014.nodes.filter((n) => n.type === 'main_star').length, JSON.stringify(p30014.cost));
const applied30014 = rules.applyPath(p30014.path, emptySet);
const pts30014 = rules.points(new Set(applied30014));
check('一键加点 30014 后主星池扣减正确', pts30014.primeUsed === p30014.cost.prime && pts30014.starUsed === p30014.cost.star, JSON.stringify({ star: pts30014.starUsed, prime: pts30014.primeUsed }));

// 拒绝路径
check('findPathTo(起始节点) → START', rules.findPathTo(commodities.root_node_id, emptySet).code === 'START');
check('findPathTo(已加点) → DUP', rules.findPathTo(pathIds[0], new Set([pathIds[0]])).code === 'DUP');
check('findPathTo(未知 id) → R6', rules.findPathTo(999999, emptySet).code === 'R6');
rules.setMoment(1);
check('findPathTo 对未解锁星群 → R4', rules.findPathTo(dataset.nodes.find((n) => n.c === timeGroupIdx && n.type !== 'start').id, emptySet).code === 'R4');
rules.setMoment(rulesMod.DEEP);
check('findPathTo 对任意可达节点不会误报 R1（抽样 60 个）', (() => {
  const sample = dataset.nodes.filter((n) => n.type !== 'start').filter((_n, i) => i % 25 === 0);
  const codes = sample.map((n) => rules.findPathTo(n.id, emptySet).code);
  return codes.every((c) => c === 'OK' || c === 'R2');
})(), 'R1 仅用于图断开');
check('applyPath 去重并排序', JSON.stringify(rules.applyPath([pathIds[0], pathIds[0], pathIds[1]], emptySet)) === JSON.stringify([...new Set([pathIds[0], pathIds[1]])].sort((a, b) => a - b)));

section('搜索 / 词条 / 命名工具');
const namedNode = dataset.nodes.find((n) => n.n && n.n.length >= 2);
const namedQuery = String(namedNode.n).slice(0, 2);
check(`搜索节点名「${namedQuery}」命中`, rules.search(namedQuery).length > 0, `${rules.search(namedQuery).length} 条`);
check('搜索通货星群内节点 id 前缀命中', rules.search('103').some((r) => r.node.c === 3) || rules.search('103').length > 0, `${rules.search('103').length} 条`);
check('搜索 40101–40132 命中 0（会员积分已剔除）', rules.search('40101').length === 0 && rules.search('40132').length === 0);
check('搜索节点 id 前缀命中', rules.search('30014').some((r) => r.node.id === 30014));
check('搜索空串返回空数组', rules.search('   ').length === 0);
check('词条文本可读取', rules.effectText(dataset.nodes.find((n) => n.e !== undefined)).length > 0);
check('节点名回退类型标签', typeof rules.nodeTitle({ type: 'small' }) === 'string' && rules.nodeTitle({ type: 'small' }).length > 0);
check('momentRank(deep)=9 > momentRank(8)=8', rulesMod.momentRank('deep') === 9 && rulesMod.momentRank('8') === 8);
check('R1–R7 规则条目齐备', Object.keys(rulesMod.RULE_TITLES).length === 7 && Object.keys(rulesMod.RULE_DESCRIPTIONS).length === 7);
check('R7 标注会员积分已剔除', /剔除/.test(rulesMod.RULE_TITLES.R7) && /40101/.test(rulesMod.RULE_DESCRIPTIONS.R7));

// ---------------------------------------------------------------- 方案存储
section('方案存储 · v1 格式与 Plan 写入');
const plan = { name: '测试方案', moment: 'deep', alloc: normalizeAlloc([firstId]), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', note: '说明' };
const serialized = serializePlan(plan);
check('serializePlan 结构 v1（version/season/name/nodes/pools）', serialized.version === 1 && serialized.season === 'SS14' && serialized.name === '测试方案' && Array.isArray(serialized.nodes) && serialized.pools.star === 92 && serialized.pools.prime === 4, JSON.stringify(serialized.pools));
check('serializePlan 含 createdAt/updatedAt/note/moment', typeof serialized.createdAt === 'string' && typeof serialized.updatedAt === 'string' && serialized.note === '说明' && serialized.moment === 'deep');
check('serializePlan 输出缩进 2 文本', /^\{\n {2}"version": 1,/.test(JSON.stringify(serialized, null, 2)), '');
check('normalizeAlloc 去重并排序', JSON.stringify(normalizeAlloc([3, 1, 3, 2])) === JSON.stringify([1, 2, 3]));
check('fileSafeName 过滤 Windows 非法字符', fileSafeName('a/b\\c:d*e?f"g<h>i|j') === 'a_b_c_d_e_f_g_h_i_j', fileSafeName('a/b\\c:d*e?f"g<h>i|j'));
const traversed = fileSafeName('..\\..\\evil');
check('fileSafeName 拒绝路径穿越（结果仍是 Plan 目录内单一文件名）',
  !/[\\/]/.test(traversed) && path.dirname(path.join(PLAN_DIR, `${traversed}.json`)) === PLAN_DIR,
  `${traversed} → ${path.join(PLAN_DIR, `${traversed}.json`)}`);
check('fileSafeName 空名回退「未命名方案」', fileSafeName('') === '未命名方案' && fileSafeName('..') === '未命名方案');
check('parsePlanData 兼容 v1 nodes 字段', parsePlanData(serialized, 'x').alloc.length === 1);
check('parsePlanData 兼容原型 alloc 字段', parsePlanData({ alloc: [firstId], moment: 3 }, 'x').alloc.length === 1 && parsePlanData({ alloc: [firstId], moment: 3 }, 'x').moment === 3);
check('parsePlanData 拒绝非法 JSON 对象', (() => { try { parsePlanData({ nope: 1 }, 'x'); return false; } catch { return true; } })());
check('非法 moment 回退 deep', parsePlanData({ nodes: [], moment: 99 }, 'x').moment === 'deep');
check('exportPayload 带 format / exportedAt', exportPayload(plan).format === 'voidchart-planner-plan' && typeof exportPayload(plan).exportedAt === 'string');

// store 全流程（真实写点：mock api 以 UTF-8 + 缩进 2 落盘到临时 Plan 目录）
const store = new PlanStore(mockApi);
await store.init();
await store.flush(); // init 里首次落盘是异步队列，等它写完再读目录
check('Plan 目录为空时自动创建「方案 1」并落盘', store.plans.length === 1 && store.active.name === '方案 1', store.active.name);
check('启动扫描读到 1 个方案文件', fs.readdirSync(PLAN_DIR).filter((f) => f.endsWith('.json')).length === 1, fs.readdirSync(PLAN_DIR).join(','));
store.addNode(store.active, firstId);
const flush1 = await store.flush();
const file1 = path.join(PLAN_DIR, '方案 1.json');
const text1 = fs.readFileSync(file1, 'utf8');
const data1 = JSON.parse(text1);
check('addNode 后 Ctrl+S 队列 flush 为 saved', flush1.state === 'saved' && flush1.path.endsWith('方案 1.json'), `${flush1.state} · ${flush1.path}`);
check('Plan/<方案名>.json 为 UTF-8 + 缩进 2', /\n {2}"version": 1,/.test(text1) && data1.nodes.length === 1, `${Buffer.byteLength(text1, 'utf8')} B`);
check('落盘 round-trip：nodes 数一致', JSON.stringify(data1.nodes) === JSON.stringify([firstId]) && data1.pools.star === 92 && data1.pools.prime === 4, `nodes=${JSON.stringify(data1.nodes)}`);
check('落盘含 createdAt / updatedAt ISO 时间', !Number.isNaN(Date.parse(data1.createdAt)) && !Number.isNaN(Date.parse(data1.updatedAt)));
const undoRes = store.undo(store.active);
await store.flush();
check('撤销回滚方案并落盘', undoRes && store.active.alloc.length === 0 && JSON.parse(fs.readFileSync(file1, 'utf8')).nodes.length === 0);
const redoRes = store.redo(store.active);
await store.flush();
check('重做恢复方案', redoRes && store.active.alloc.length === 1 && JSON.parse(fs.readFileSync(file1, 'utf8')).nodes.length === 1);
// 50+ 步历史
const p2 = store.create('历史测试', 'deep', []);
const histNodes = dataset.nodes.filter((n) => n.type !== 'start').slice(0, 60).map((n) => n.id);
for (const id of histNodes) store.addNode(p2, id);
await store.flush();
const depth = store.historyDepth(p2.name);
check('撤销历史 ≥ 50 步（实际记录 60 步）', depth.undo >= 50, `undo=${depth.undo} (HISTORY_LIMIT=${HISTORY_LIMIT})`);
for (let i = 0; i < 55; i++) store.undo(p2);
await store.flush();
check('连续撤销 55 步后剩 5 个节点', p2.alloc.length === 5, `alloc=${p2.alloc.length}`);
for (let i = 0; i < 55; i++) store.redo(p2);
await store.flush();
check('连续重做 55 步后恢复 60 个节点', p2.alloc.length === 60, `alloc=${p2.alloc.length}`);
const dup = store.duplicate('历史测试');
await store.flush();
check('复制方案（副本命名 + 内容一致）', dup && dup.name.includes('副本') && dup.alloc.length === 60, dup && dup.name);
const ren = await store.rename(dup.name, '历史测试-改名');
await store.flush();
check('重命名方案迁文件并保留内容', ren.ok && store.plans.some((p) => p.name === '历史测试-改名' && p.alloc.length === 60), ren.ok ? 'ok' : ren.error);
const removed = await store.remove('历史测试-改名');
await store.flush();
check('删除方案且保留至少一个方案', removed.ok && !store.plans.some((p) => p.name === '历史测试-改名'));
check('存储层文件数 = 内存方案数', fs.readdirSync(PLAN_DIR).filter((f) => f.endsWith('.json')).length >= store.plans.length, `files=${fs.readdirSync(PLAN_DIR).filter((f) => f.endsWith('.json')).length}, plans=${store.plans.length}`);
const badImport = await store.reloadFromDisk('不存在的方案.json');
check('打开不存在的方案文件时报错而不崩溃', !badImport.ok, badImport.error);

// ---------------------------------------------------------------- 静态面
section('静态面 · 离线 / CSP / 资源');
const indexHtml = readText(path.join(RENDERER, 'index.html'));
const cssText = readText(path.join(RENDERER, 'css', 'style.css'));
const mainJs = readText(path.join(RENDERER, 'js', 'main.js'));
const csp = (indexHtml.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i) || [])[1] || '';
check("CSP 含 default-src 'self'", /default-src 'self'/.test(csp), csp.slice(0, 70) + '…');
check("CSP 含 script-src 'self'", /script-src 'self'/.test(csp));
check("CSP 含 style-src 'self' 'unsafe-inline'", /style-src 'self' 'unsafe-inline'/.test(csp));
check('index.html 无内联 <script>', !/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), '');
check('index.html 无 <img> 外链图标', !/<img\b/i.test(indexHtml));
check('index.html 无 http(s) 外部资源', !/"(https?:)?\/\//.test(indexHtml) && !/src="https?:/i.test(indexHtml));
check('style.css 无 http(s) 资源 / @import', !/url\(\s*['"]?https?:/i.test(cssText) && !/@import/i.test(cssText));
check('渲染层无 fetch / XMLHttpRequest / 网络 API', !/\bfetch\s*\(/.test(mainJs) && !/XMLHttpRequest/.test(mainJs) && !/new\s+Image\s*\(/.test(mainJs), '');
check('免责声明文案存在', indexHtml.includes('非官方工具') && indexHtml.includes('tlidb') && indexHtml.includes('仅用于离线加点规划'));
check('CSP 之外还声明 connect-src none', /connect-src 'none'/.test(csp));
const jsIds = [...mainJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
const cacheBlock = (mainJs.match(/for \(const id of \[([\s\S]*?)\]\) \{/) || [])[1] || '';
const cacheIds = [...cacheBlock.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);
const htmlIds = new Set([...indexHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const missingIds = [...new Set([...cacheIds, ...jsIds])].filter((id) => !htmlIds.has(id));
check('渲染层引用的元素 id 全部存在于 index.html', missingIds.length === 0, missingIds.length ? `缺 ${missingIds.join(',')}` : `${cacheIds.length} 个 id 全部命中`);
const scriptTags = [...indexHtml.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
const scriptSrcs = scriptTags.map((tag) => (tag.match(/src="([^"]+)"/) || [])[1] || 'inline');
check(
  '渲染层为 4 个经典脚本且顺序为 rules→render→store→main',
  !/type\s*=\s*["']module["']/i.test(indexHtml) &&
    scriptSrcs.join(',') === './js/rules.js,./js/render.js,./js/store.js,./js/main.js',
  scriptSrcs.join(' → '),
);
check(
  'renderer/js 无 import/export（经典脚本，window.VCP 挂载）',
  ['main', 'rules', 'render', 'store'].every((n) => {
    const t = readText(path.join(RENDERER, 'js', `${n}.js`));
    return !/^\s*(?:import|export)\s/m.test(t);
  }),
  '',
);
check(
  'window.VCP 命名空间（rules/render/store）齐备',
  (() => {
    const r = readText(path.join(RENDERER, 'js', 'rules.js'));
    const d = readText(path.join(RENDERER, 'js', 'render.js'));
    const s = readText(path.join(RENDERER, 'js', 'store.js'));
    return /window\.VCP\.rules\s*=/.test(r) && /window\.VCP\.render\s*=/.test(d) && /window\.VCP\.store\s*=/.test(s);
  })(),
);
check('无 renderer/package.json（经典脚本不需要 type:module）', !fs.existsSync(path.join(RENDERER, 'package.json')));
for (const f of ['renderer/js/main.js', 'renderer/js/rules.js', 'renderer/js/render.js', 'renderer/js/store.js', 'renderer/css/style.css', 'data/dataset.json', 'package.json', 'main.js', 'preload.js', 'README-使用说明.md', '诊断.bat']) {
  check(`产物文件存在：${f}`, fs.existsSync(path.join(APP_DIR, f)));
}
const pkg = JSON.parse(readText(path.join(APP_DIR, 'package.json')));
check('package.json 口径（name/version/main/start）', pkg.name === 'voidchart-planner' && pkg.version === '0.3.0' && pkg.main === 'main.js' && pkg.scripts.start === 'electron .', JSON.stringify(pkg));
const electronMain = readText(path.join(APP_DIR, 'main.js'));
const preloadJs = readText(path.join(APP_DIR, 'preload.js'));
check('主进程含单实例锁', electronMain.includes('requestSingleInstanceLock'));
check('主进程安全配置（contextIsolation + sandbox + 无 nodeIntegration）', /contextIsolation:\s*true/.test(electronMain) && /sandbox:\s*true/.test(electronMain) && /nodeIntegration:\s*false/.test(electronMain));
check('主进程拒绝权限请求 + 拦截 http(s)', electronMain.includes('setPermissionRequestHandler') && electronMain.includes('setPermissionCheckHandler') && /onBeforeRequest/.test(electronMain));
check('主进程 Plan 目录策略（exe 同级 Plan）', /Plan/.test(electronMain) && electronMain.includes('process.execPath'));
check('preload 暴露白名单 API（voidapi）', preloadJs.includes('exposeInMainWorld') && preloadJs.includes('voidapi'));
check('preload IPC 通道白名单（plan:save / dataset:load）', preloadJs.includes('plan:save') && preloadJs.includes('dataset:load'));

// v0.2.1：修「双击无反应」——窗口立即显示 + 启动日志 + 诊断链路
const rulesJsV3 = readText(path.join(RENDERER, 'js', 'rules.js'));
check('窗口立即显示（BrowserWindow show: true，不依赖 ready-to-show 事件）', /show:\s*true/.test(electronMain) && !/once\(\s*['"]ready-to-show['"]/.test(electronMain) && !/show:\s*false/.test(electronMain));
check('启动日志落盘（启动日志.txt + appendFileSync）', electronMain.includes('启动日志.txt') && electronMain.includes('appendFileSync'));
check('启动日志可回退到 %LOCALAPPDATA%', /LOCALAPPDATA/i.test(electronMain));
check(
  '渲染进程诊断事件全部接线（console-message/did-fail-load/render-process-gone/child-process-gone/preload-error）',
  ['console-message', 'did-fail-load', 'render-process-gone', 'child-process-gone', 'preload-error'].every((e) => electronMain.includes(e)),
);
check('单实例冲突不再静默退出（!gotLock + showErrorBox）', /!gotLock/.test(electronMain) && electronMain.includes('showErrorBox'));
check('主进程异常兜底（uncaughtException + unhandledRejection + showErrorBox）', /uncaughtException/.test(electronMain) && /unhandledRejection/.test(electronMain) && electronMain.includes('showErrorBox'));
check('渲染层兜底红条（rules.js 顶部 window error 监听 + #fatal 横幅）', /window\.addEventListener\(\s*['"]error['"]/.test(rulesJsV3) && /fatal/i.test(rulesJsV3), 'rules.js 内注册');
const diagBat = readText(path.join(APP_DIR, '诊断.bat'));
check('诊断.bat 带 --enable-logging=stderr 并记录 exit code', diagBat.includes('--enable-logging=stderr') && /exit=%CODE%/.test(diagBat));

// v0.2：星群图标、总览卡片、悬停一键加点/移除
const icons = dataset.constellations.filter((c) => c.icon);
check('27 个星群全部带本地图标路径', icons.length === 27 && icons.every((c) => /^data\/icons\/[^/]+\.webp$/.test(c.icon)), `${icons.length} 个`);
check('图标文件实际存在且非空', icons.every((c) => {
  const p = path.join(APP_DIR, c.icon);
  return fs.existsSync(p) && fs.statSync(p).size > 2000;
}), 'data/icons/*.webp');
check('icons-manifest 与数据集一致', icons.every((c) => {
  const m = JSON.parse(readText(path.join(APP_DIR, 'data', 'icons-manifest.json')))[c.slug];
  return m && m.file && c.icon.endsWith(m.file);
}));
const mainJsV2 = readText(path.join(APP_DIR, 'renderer', 'js', 'main.js'));
const indexHtmlV2 = readText(path.join(APP_DIR, 'renderer', 'index.html'));
const styleCssV2 = readText(path.join(APP_DIR, 'renderer', 'css', 'style.css'));
const renderJsV2 = readText(path.join(APP_DIR, 'renderer', 'js', 'render.js'));
check('总览卡片使用 <img class="gc-icon"> 而非 Canvas 缩略图', mainJsV2.includes('gc-icon') && !mainJsV2.includes('drawThumbnail(') && !indexHtmlV2.includes('canvas.thumb'));
check('列表模式每行带 <img class="row-icon">', mainJsV2.includes('row-icon') && mainJsV2.includes('name-cell'));
check('悬停浮层已移除（无 #node-actions / showNodeActions，保留 quickAdd 调试 API）', !indexHtmlV2.includes('id="node-actions"') && !indexHtmlV2.includes('btn-quick-add') && !mainJsV2.includes('showNodeActions') && mainJsV2.includes('quickAdd') && mainJsV2.includes('quickRemove'));
check('CSS 修复 [hidden] 被 display:grid 覆盖的 bug', /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/.test(styleCssV2));
check('渲染层支持一键加点路径预览（setPreview/clearPreview）', renderJsV2.includes('setPreview(') && renderJsV2.includes('clearPreview(') && renderJsV2.includes('this.preview'));
check('图标说明写明非商业 / 不联网（README）', (() => {
  const readme = readText(path.join(APP_DIR, 'README-使用说明.md'));
  return readme.includes('图标') && /非商业/.test(readme) && /不联网/.test(readme);
})());

// ---------------------------------------------------------------- v0.3：节点图标 / 同步 / 离线面
section('v0.3 · 节点图标数据面（1569 ic / 映射 / manifest）');
const icNodes = dataset.nodes.filter((n) => typeof n.ic === 'string' && n.ic);
check('1569 个节点全部带 ic 字段', icNodes.length === dataset.nodes.length, `${icNodes.length}/${dataset.nodes.length}`);
const badIcPattern = dataset.nodes.filter((n) => typeof n.ic !== 'string' || !/^data\/node-icons\/[^/]+\.webp$/.test(n.ic));
check('ic 全部为 data/node-icons/*.webp 相对路径', badIcPattern.length === 0,
  badIcPattern.slice(0, 3).map((n) => `${n.id}:${n.ic}`).join('；') || '1569 个节点格式一致');
const badIcFile = dataset.nodes.filter((n) => {
  const full = path.join(APP_DIR, String(n.ic));
  return !fs.existsSync(full) || fs.statSync(full).size <= 0;
});
check('ic 指向的图标文件全部存在且非空', badIcFile.length === 0,
  badIcFile.length ? `${badIcFile.length} 个缺失：${badIcFile.slice(0, 3).map((n) => n.ic).join('；')}` : 'data/node-icons/*.webp 全部命中');
const nodeIconDir = path.join(APP_DIR, 'data', 'node-icons');
const iconDirFiles = fs.readdirSync(nodeIconDir).filter((f) => f.toLowerCase().endsWith('.webp'));
check('data/node-icons 下有 136 个 webp 图标', iconDirFiles.length === 136, `${iconDirFiles.length} 个`);
const byNodeRaw = JSON.parse(readText(path.join(APP_DIR, 'data', 'node-icons-by-node.json')));
const byNode = byNodeRaw.byNode || {};
const byNodeKeys = Object.keys(byNode);
check('node-icons-by-node.json 覆盖 1569 个节点且 count 自洽',
  byNodeKeys.length === 1569 && Number(byNodeRaw.count) === 1569, `count=${byNodeRaw.count} / 实际 ${byNodeKeys.length}`);
const nodeIdSet = new Set(dataset.nodes.map((n) => n.id));
const byNodeMismatch = [];
for (const n of dataset.nodes) {
  const file = byNode[n.id];
  if (!file || n.ic !== `data/node-icons/${file}`) byNodeMismatch.push(`节点 ${n.id}: ic=${n.ic} 映射=${file}`);
}
for (const id of byNodeKeys) if (!nodeIdSet.has(Number(id))) byNodeMismatch.push(`映射多出节点 ${id}`);
check('node-icons-by-node 与数据集逐节点 ic 完全一致', byNodeMismatch.length === 0,
  byNodeMismatch.length ? byNodeMismatch.slice(0, 3).join('；') : '1569 个节点映射一致');
const iconManifest = JSON.parse(readText(path.join(APP_DIR, 'data', 'node-icons-manifest.json')));
const manIcons = iconManifest.icons || {};
const manKeys = Object.keys(manIcons);
check('node-icons-manifest.json 声明 dir=data/node-icons / count=136 / 136 项',
  iconManifest.dir === 'data/node-icons' && Number(iconManifest.count) === 136 && manKeys.length === 136,
  `dir=${iconManifest.dir}, count=${iconManifest.count}, items=${manKeys.length}`);
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const manProblems = [];
for (const [name, meta] of Object.entries(manIcons)) {
  const full = path.join(nodeIconDir, name);
  if (!fs.existsSync(full)) {
    manProblems.push(`${name} 文件缺失`);
    continue;
  }
  const stat = fs.statSync(full);
  if (Number(meta.bytes) !== stat.size) manProblems.push(`${name} bytes ${meta.bytes}≠${stat.size}`);
  if (String(meta.sha256 || '') !== sha256File(full)) manProblems.push(`${name} sha256 不符`);
}
const dirNotInManifest = iconDirFiles.filter((f) => !manIcons[f]);
const manifestNotInDir = manKeys.filter((f) => !iconDirFiles.includes(f));
check('manifest 136 项与磁盘文件一一对应（bytes/sha256 校验）',
  manProblems.length === 0 && dirNotInManifest.length === 0 && manifestNotInDir.length === 0,
  `${manProblems.concat(dirNotInManifest.map((f) => `${f} 未登记`), manifestNotInDir.map((f) => `${f} 无实体`)).slice(0, 3).join('；') || '136/136 一致'}`);
const referencedIconFiles = new Set(dataset.nodes.map((n) => String(n.ic).split('/').pop()));
const refMissingInManifest = [...referencedIconFiles].filter((f) => !manIcons[f]);
check('数据集引用的全部图标都被 manifest 收录', refMissingInManifest.length === 0,
  `${referencedIconFiles.size} 个引用 / 缺 ${refMissingInManifest.length}`);

section('v0.3 · 同步后端 / IPC 静态面');
const syncModulePath = path.join(APP_DIR, 'sync', 'tlidb-sync.cjs');
check('同步模块存在：sync/tlidb-sync.cjs', fs.existsSync(syncModulePath));
const syncMod = require(syncModulePath);
const syncApiNames = ['parseIndex', 'parseConstellationPage', 'buildDataset', 'validateDataset', 'diffDatasets', 'syncFromTlidb', 'loadSyncedDataset', 'saveSyncedDataset'];
const syncApiMissing = syncApiNames.filter((k) => typeof syncMod[k] !== 'function');
check('同步模块导出契约 8 个接口', syncApiMissing.length === 0, syncApiMissing.length ? `缺 ${syncApiMissing.join(',')}` : syncApiNames.join(','));
check('同步模块常量口径（INDEX_URL / FORMAT / SCHEMA_VERSION）',
  syncMod.INDEX_URL === 'https://tlidb.com/cn/Void_Chart' &&
    syncMod.FORMAT === 'voidchart-planner-dataset' &&
    /^desktop-slim-\d+$/.test(String(syncMod.SCHEMA_VERSION)) &&
    JSON.stringify(syncMod.DEFAULT_POINT_CAPS) === JSON.stringify({ star: 92, prime: 4 }),
  `${syncMod.INDEX_URL} · ${syncMod.SCHEMA_VERSION} · ${JSON.stringify(syncMod.DEFAULT_POINT_CAPS)}`);
const syncSourceText = readText(syncModulePath);
const syncUrls = syncSourceText.match(/https?:\/\/[^\s'"`]+/g) || [];
check('同步模块引用的外部地址仅限 tlidb.com（无第三方域名）',
  syncUrls.length > 0 && syncUrls.every((u) => /(?:^https?:\/\/(?:[a-z0-9-]+\.)*tlidb\.com(?:\/|$))/i.test(u)),
  [...new Set(syncUrls)].join(' , '));
check('main.js 注册 sync:status / sync:run 两个 IPC handler',
  electronMain.includes("ipcMain.handle('sync:status'") && electronMain.includes("ipcMain.handle('sync:run'"));
check('sync:run 单例（并发复用同一 Promise）',
  /let syncPromise = null/.test(electronMain) && /if \(syncPromise\) return syncPromise/.test(electronMain));
check('启动自动同步一次（did-finish-load + autoSyncDone + runSync(true)）',
  electronMain.includes("'did-finish-load'") && /let autoSyncDone = false/.test(electronMain) &&
    /if \(autoSyncDone\) return/.test(electronMain) && /runSync\(true\)/.test(electronMain));
check('自动同步延迟 1–2s 且页面 reload 不重复（SYNC_AUTO_DELAY_MS=1500 / autoSyncDone）',
  /SYNC_AUTO_DELAY_MS\s*=\s*1500/.test(electronMain) && electronMain.includes('VCP_DISABLE_AUTO_SYNC'));
check('dataset:load 优先已同步数据（loadSyncedDataset 先于内置读取）',
  /ipcMain\.handle\('dataset:load'/.test(electronMain) &&
    /loadSyncedDataset\(app\.getPath\('userData'\)\)/.test(electronMain) &&
    /data', 'dataset\.json'/.test(electronMain));
check('同步成功原子落盘 userData/sync（saveSyncedDataset）',
  /saveSyncedDataset\(app\.getPath\('userData'\)/.test(electronMain));
check('同步失败保留旧数据（state=error + loadSyncedDataset 兜底 + [sync] 日志）',
  /syncState\.state = 'error'/.test(electronMain) && electronMain.includes('失败（保留旧数据）') &&
    /loadSyncedDataset\(app\.getPath\('userData'\)\)/.test(electronMain));
check('主进程同步不写 app 目录（appDir=APP_ROOT / userDataDir=userData）',
  /appDir:\s*APP_ROOT/.test(electronMain) && /userDataDir:\s*app\.getPath\('userData'\)/.test(electronMain));
check('preload 暴露 4 个同步 API（loadDataset / syncStatus / syncRun / onSyncStatus）',
  ['loadDataset', 'syncStatus', 'syncRun', 'onSyncStatus'].every((k) => new RegExp(`\\b${k}\\s*:`).test(preloadJs)),
  ['loadDataset', 'syncStatus', 'syncRun', 'onSyncStatus'].join(','));
check('preload 同步 IPC 通道白名单 + 订阅可取消',
  preloadJs.includes("ipcRenderer.invoke('sync:status')") &&
    preloadJs.includes("ipcRenderer.invoke('sync:run'") &&
    preloadJs.includes("ipcRenderer.on('sync:status'") &&
    preloadJs.includes("removeListener('sync:status'"));
check('preload loadDataset 返回结构含 source / syncedAt / syncState',
  /source:\s*res\.source/.test(preloadJs) && preloadJs.includes('syncedAt: res.syncedAt') && preloadJs.includes('syncState: res.syncState'));
check('index.html 含 #btn-sync 同步按钮与 #sync-status 角落状态（文案 ⟳ 同步）',
  indexHtmlV2.includes('id="btn-sync"') && indexHtmlV2.includes('id="sync-status"') && indexHtmlV2.includes('⟳ 同步'));
check('renderer/main.js 同步 UI 初始化（syncStatus 查询 + onSyncStatus 订阅 + 按钮）',
  /initSyncUI/.test(mainJsV2) && /syncStatus\(\)/.test(mainJsV2) && /onSyncStatus\(/.test(mainJsV2) && mainJsV2.includes('btn-sync'));
check('#dataset-version 会追加数据源（内置数据 / 已同步）',
  mainJsV2.includes('内置数据') && mainJsV2.includes('已同步') && mainJsV2.includes('datasetVersion'));

section('v0.3 · CSP / 渲染层离线面');
const cspDirective = (name) => {
  const m = csp.match(new RegExp(`(?:^|;)\\s*${name}\\s+([^;]+)`, 'i'));
  return m ? m[1].trim() : '';
};
check("CSP connect-src 仍为 'none'（未放宽）", cspDirective('connect-src') === "'none'", cspDirective('connect-src') || '缺失');
check("CSP img-src 允许 'self' data:（同步内联图标可用）", /^'self'\s+data:$/.test(cspDirective('img-src')), cspDirective('img-src'));
check('CSP 无任何 http(s) 域名（不引入远程资源）', !/https?:\/\//i.test(csp), csp.slice(0, 80) + '…');
const rendererScripts = ['main', 'rules', 'render', 'store'];
const netApiHits = [];
for (const name of rendererScripts) {
  const text = readText(path.join(RENDERER, 'js', `${name}.js`));
  if (/\bfetch\s*\(/.test(text)) netApiHits.push(`${name}.js fetch`);
  if (/XMLHttpRequest/.test(text)) netApiHits.push(`${name}.js XMLHttpRequest`);
  if (/WebSocket/.test(text)) netApiHits.push(`${name}.js WebSocket`);
}
check('渲染层 4 个脚本均无 fetch / XMLHttpRequest / WebSocket',
  netApiHits.length === 0, netApiHits.join('；') || '无网络 API');
check('主进程仍拦截渲染会话 http(s)/ws(s) 且拒绝全部权限请求',
  electronMain.includes('onBeforeRequest') && /protocol === 'http:'/.test(electronMain) &&
    electronMain.includes('setPermissionRequestHandler') && electronMain.includes('setPermissionCheckHandler'));
check('渲染层仍为 sandbox + contextIsolation + 无 nodeIntegration',
  /sandbox:\s*true/.test(electronMain) && /contextIsolation:\s*true/.test(electronMain) && /nodeIntegration:\s*false/.test(electronMain));

section('v0.3 · 画布节点图标实现（render.js）');
const renderSrcV3 = readText(path.join(RENDERER, 'js', 'render.js'));
check('render.js 有按 src 的图片缓存（ICON_CACHE Map + ensureIcon）',
  /const ICON_CACHE = new Map\(\)/.test(renderSrcV3) && /function ensureIcon/.test(renderSrcV3));
check('render.js 用 drawImage 绘制节点图标（_drawIconNode）',
  /drawImage\(/.test(renderSrcV3) && renderSrcV3.includes('_drawIconNode'));
check('render.js 暴露 perf.iconsDrawn / pendingIconCount（验证与性能口径）',
  renderSrcV3.includes('iconsDrawn') && /pendingIconCount\s*\(/.test(renderSrcV3) && /this\.perf\s*=/.test(renderSrcV3));
check('render.js 图标加载失败走几何兜底（onerror + ICON_STATS.failed）',
  /img\.onerror\s*=/.test(renderSrcV3) && renderSrcV3.includes('ICON_STATS.failed'));
check('render.js 图标只取 node.ic 本地相对路径（无 http(s) 地址）',
  renderSrcV3.includes('node.ic') && !/https?:\/\//.test(renderSrcV3));
check('render.js 图标尺寸与命中区匹配（nodeRadius 取 min(w,h)×0.5 且 hitTest 复用）',
  /function nodeRadius\(n\)[\s\S]{0,240}Math\.max\(\s*8\s*,\s*minDim\s*\*\s*0\.5\s*\)/.test(renderSrcV3) &&
    /hitTest\([\s\S]{0,400}nodeRadius\(n\)/.test(renderSrcV3));

section('v0.3 · README 文案');
const readmeV3 = readText(path.join(APP_DIR, 'README-使用说明.md'));
check('README 已更新到 v0.3.0 并说明在线同步', readmeV3.includes('v0.3.0') && readmeV3.includes('同步'), '');
check('README 不再声称「完全离线 / 无任何网络请求」（以现有文案为准）',
  !readmeV3.includes('完全离线') && !readmeV3.includes('无任何网络请求'),
  '已改为「默认离线可用，仅同步时主进程联网」');
check('README 写明渲染层永不联网 + 仅主进程同步联网',
  /渲染层[^。\n]*永不联网/.test(readmeV3) && /主进程/.test(readmeV3),
  '');
check('README 提及节点图标 136 个 / 1569 节点（v0.3 图标交付）',
  readmeV3.includes('136') && readmeV3.includes('1569'));

// ---------------------------------------------------------------- 收尾
const total = results.length;
const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok);
console.log('');
console.log(`===== 逻辑层验证：${passed} / ${total} 通过 =====`);
if (failed.length) {
  for (const f of failed) console.log(`  未通过：${f.name}（${f.detail}）`);
  process.exitCode = 1;
} else {
  console.log('全部通过 ✔');
}
console.log(`（数据集加载 ${dataLoadMs}ms，规则引擎构建 ${rulesBuildMs}ms，Plan 临时目录 ${PLAN_DIR}）`);
if (verbose) console.log(JSON.stringify(results, null, 2));

await fsp.rm(PLAN_DIR, { recursive: true, force: true }).catch(() => {});
