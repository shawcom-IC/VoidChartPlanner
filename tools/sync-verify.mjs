#!/usr/bin/env node
/**
 * 虚空星图规划器 · 同步层离线验证（v0.3.0，纯 Node，零依赖）
 *
 * 目的（对应 _recon/contract.md §7 / task-4）：
 *   1. 用 app/sync/tlidb-sync.cjs 离线解析 _recon/pages 下 28 个 fixture 页 → dataset；
 *   2. 断言解析结果与内置 app/data/dataset.json 语义完全一致（逐群/逐节点/逐边/词条/图标）；
 *   3. 用人工注入的「新增 1 节点 / 修改 1 条词条 / 删除 1 条边」验证 diffDatasets 的计数准确；
 *   4. 失败路径（截断页 / 网络异常）必须返回 ok:false 且不写盘。
 *
 * 用法：
 *   node APP/tools/sync-verify.mjs [--fixtures _recon/pages] [--verbose]
 * 默认 fixtures：<workspace>/_recon/pages（也可相对当前目录或 APP 目录解析）。
 * 退出码：0 = 全部通过；1 = 有失败；2 = 参数 / 环境问题。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
// .../resources/app → resources → VoidChartPlanner-win32-x64 → project → workspace
const WORKSPACE_ROOT = path.resolve(APP_DIR, '..', '..', '..', '..');
const SYNC = require(path.join(APP_DIR, 'sync', 'tlidb-sync.cjs'));
const BUNDLED_DATASET = path.join(APP_DIR, 'data', 'dataset.json');
const ICON_DIR = path.join(APP_DIR, 'data', 'node-icons');
const MAX_DETAIL_DIFFS = 6;

const argv = process.argv.slice(2);
const verbose = argv.includes('--verbose');
function arg(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) return true;
  return v;
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
function section(title) {
  console.log(`\n--- ${title} ---`);
}
function fail(msg) {
  console.error(`\n[sync-verify] ${msg}`);
  process.exit(2);
}
function resolveFixtures(raw) {
  const candidates = [];
  if (raw && raw !== true) {
    candidates.push(path.resolve(process.cwd(), String(raw)));
    candidates.push(path.resolve(WORKSPACE_ROOT, String(raw)));
    candidates.push(path.resolve(APP_DIR, String(raw)));
  } else {
    candidates.push(path.join(WORKSPACE_ROOT, '_recon', 'pages'));
    candidates.push(path.resolve(process.cwd(), '_recon', 'pages'));
    candidates.push(path.join(APP_DIR, '_recon', 'pages'));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}
function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}
function resolvedText(dataset, node) {
  if (!node || node.e == null || !Number.isInteger(Number(node.e))) return null;
  const idx = Number(node.e);
  return idx >= 0 && idx < dataset.texts.length ? dataset.texts[idx] : null;
}
function edgeKey(edge) {
  return `${Math.min(Number(edge.a), Number(edge.b))}-${Math.max(Number(edge.a), Number(edge.b))}-${edge.kind}`;
}
function typeCounts(dataset) {
  const out = {};
  for (const n of dataset.nodes) out[n.type] = (out[n.type] || 0) + 1;
  return out;
}
function edgeKinds(dataset) {
  const out = {};
  for (const e of dataset.edges) out[e.kind] = (out[e.kind] || 0) + 1;
  return out;
}
function firstDiffs(lines) {
  return lines.slice(0, MAX_DETAIL_DIFFS).join('；') + (lines.length > MAX_DETAIL_DIFFS ? `；…共 ${lines.length} 处` : '');
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-sync-verify-'));

try {
  // ---------------------------------------------------------------- 0. 环境
  section('环境与 fixture');
  const fixtures = resolveFixtures(arg('fixtures', null));
  if (!fixtures) {
    fail(`找不到 fixtures 目录（可用 --fixtures 指定；默认 ${path.join(WORKSPACE_ROOT, '_recon', 'pages')}）`);
  }
  check('fixtures 目录存在', true, fixtures);
  const htmlFiles = fs.readdirSync(fixtures).filter((f) => f.toLowerCase().endsWith('.html'));
  check('fixtures 含 28 个 HTML 页面（索引 + 27 星群）', htmlFiles.length === 28, `${htmlFiles.length} 个`);
  check('其中含索引页 Void_Chart.html', fs.existsSync(path.join(fixtures, 'Void_Chart.html')));

  const bundled = JSON.parse(fs.readFileSync(BUNDLED_DATASET, 'utf8'));
  check(
    '内置数据集基线可读（27 群 / 1569 节点 / 1560 边 / 552 词条）',
    bundled.constellations.length === 27 && bundled.nodes.length === 1569 && bundled.edges.length === 1560 && bundled.texts.length === 552,
    `${bundled.constellations.length} 群 / ${bundled.nodes.length} 节点 / ${bundled.edges.length} 边 / ${bundled.texts.length} 词条`,
  );

  // ---------------------------------------------------------------- 1. fixtures 离线解析
  section('fixtures 离线解析（syncFromTlidb）');
  const t0 = Date.now();
  const result = await SYNC.syncFromTlidb({
    fixtures,
    appDir: APP_DIR,
    userDataDir: path.join(tmpRoot, 'userData-ok'),
    timeoutMs: 25000,
    retries: 1,
    concurrency: 5,
    logger: verbose ? (msg) => console.log(`      ${msg}`) : undefined,
  });
  const elapsedMs = Date.now() - t0;
  check('syncFromTlidb(fixtures) 返回 ok:true', result.ok === true, result.ok ? `解析耗时 ${elapsedMs}ms` : result.error);
  if (!result.ok) throw new Error(`fixtures 同步失败：${result.error}`);

  const parsed = result.dataset;
  const counts = {
    constellations: parsed.constellations.length,
    nodes: parsed.nodes.length,
    edges: parsed.edges.length,
    texts: parsed.texts.length,
  };
  const tCounts = typeCounts(parsed);
  const kinds = edgeKinds(parsed);
  const caps = parsed.meta.point_caps || {};

  check('27 个星群', counts.constellations === 27, `${counts.constellations}`);
  check('1569 个节点', counts.nodes === 1569, `${counts.nodes}`);
  check('1560 条边', counts.edges === 1560, `${counts.edges}`);
  check('552 条词条', counts.texts === 552, `${counts.texts}`);
  check('双池口径 92 + 4', Number(caps.star) === 92 && Number(caps.prime) === 4, JSON.stringify(caps));
  check('27 个起始节点（start）', tCounts.start === 27, `start=${tCounts.start}`);
  check('22 个主星节点（main_star）', tCounts.main_star === 22, `main_star=${tCounts.main_star}`);
  check('1 个大型节点（large）', tCounts.large === 1, `large=${tCounts.large}`);
  check('0 个会员积分节点（member / 40101–40132 已剔除）',
    (tCounts.member || 0) === 0 && !parsed.nodes.some((n) => Number(n.id) >= 40101 && Number(n.id) <= 40132),
    JSON.stringify(tCounts));
  check('树边 1542 / 交叉边 18', kinds.tree === 1542 && kinds.cross === 18, JSON.stringify(kinds));
  const validation = SYNC.validateDataset(parsed);
  check('validateDataset(解析结果) 通过', validation.ok === true, validation.ok ? (validation.warnings || []).join('；') : validation.errors.slice(0, 5).join('；'));
  check('解析词条表内部去重（texts 无重复）', new Set(parsed.texts).size === parsed.texts.length, `unique=${new Set(parsed.texts).size}`);
  check('图标物化全部命中本地文件（不联网下载）',
    result.icons && result.icons.localKept === parsed.nodes.length && result.icons.downloaded === 0 && result.icons.failed === 0,
    JSON.stringify(result.icons));

  // ---------------------------------------------------------------- 2. 逐节点对齐
  section('逐节点对齐（按 node.id）');
  const bundledById = new Map(bundled.nodes.map((n) => [Number(n.id), n]));
  const parsedById = new Map(parsed.nodes.map((n) => [Number(n.id), n]));
  const missingIds = [...bundledById.keys()].filter((id) => !parsedById.has(id));
  const extraIds = [...parsedById.keys()].filter((id) => !bundledById.has(id));
  check('节点 id 集合完全一致（无缺失 / 无新增）', missingIds.length === 0 && extraIds.length === 0,
    `缺失 ${missingIds.length} / 新增 ${extraIds.length}${missingIds.length + extraIds.length ? `：${firstDiffs([...missingIds, ...extraIds].map(String))}` : ''}`);

  const fieldDiffs = [];
  const textDiffs = [];
  const icDiffs = [];
  const groupDiffs = [];
  for (const [id, b] of bundledById) {
    const p = parsedById.get(id);
    if (!p) continue;
    for (const f of ['x', 'y', 'w', 'h', 'type', 'n', 'extra']) {
      if (JSON.stringify(b[f]) !== JSON.stringify(p[f])) fieldDiffs.push(`节点 ${id}.${f}: ${JSON.stringify(b[f])} → ${JSON.stringify(p[f])}`);
    }
    const bText = resolvedText(bundled, b);
    const pText = resolvedText(parsed, p);
    if (JSON.stringify(bText) !== JSON.stringify(pText)) textDiffs.push(`节点 ${id}.text`);
    if (JSON.stringify(b.ic) !== JSON.stringify(p.ic)) icDiffs.push(`节点 ${id}.ic: ${JSON.stringify(b.ic)} → ${JSON.stringify(p.ic)}`);
    const bSlug = (bundled.constellations[b.c] || {}).slug;
    const pSlug = (parsed.constellations[p.c] || {}).slug;
    if (bSlug !== pSlug) groupDiffs.push(`节点 ${id}.c: ${bSlug} → ${pSlug}`);
  }
  check('逐节点 x/y/w/h/type/n/extra 与内置完全一致', fieldDiffs.length === 0, firstDiffs(fieldDiffs) || `对齐 ${bundledById.size} 个节点`);
  check('逐节点词条文本（按 e 解析）与内置完全一致', textDiffs.length === 0, firstDiffs(textDiffs) || `对齐 ${bundledById.size} 个节点`);
  check('逐节点 ic 图标路径与内置完全一致', icDiffs.length === 0, firstDiffs(icDiffs) || `对齐 ${bundledById.size} 个节点`);
  check('逐节点所属星群（按 slug）与内置完全一致', groupDiffs.length === 0, firstDiffs(groupDiffs) || `对齐 ${bundledById.size} 个节点`);

  const badIc = [];
  for (const n of parsed.nodes) {
    const ic = n.ic;
    if (typeof ic !== 'string' || !ic) {
      badIc.push(`节点 ${n.id} 缺少 ic`);
      continue;
    }
    if (ic.startsWith('data:')) {
      if (!/^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(ic)) badIc.push(`节点 ${n.id} data URL 非法`);
      continue;
    }
    const full = path.join(APP_DIR, ic);
    if (!/^data\/node-icons\/[^/]+\.webp$/.test(ic)) badIc.push(`节点 ${n.id} ic 路径非法：${ic}`);
    else if (!fs.existsSync(full)) badIc.push(`节点 ${n.id} 图标文件不存在：${ic}`);
    else if (fs.statSync(full).size <= 0) badIc.push(`节点 ${n.id} 图标文件为空：${ic}`);
  }
  check('1569 个节点的 ic 全部可解析（本地文件存在或 data: URL）', badIc.length === 0, firstDiffs(badIc) || `${parsed.nodes.length} 个节点全部命中`);

  // ---------------------------------------------------------------- 3. 逐边 / 逐群
  section('逐边 / 逐群对齐');
  const bundledEdges = new Set(bundled.edges.map(edgeKey));
  const parsedEdges = new Set(parsed.edges.map(edgeKey));
  const missingEdges = [...bundledEdges].filter((k) => !parsedEdges.has(k));
  const extraEdges = [...parsedEdges].filter((k) => !bundledEdges.has(k));
  check('边集合（无向端点 + tree/cross 分类）完全一致', missingEdges.length === 0 && extraEdges.length === 0,
    `缺失 ${missingEdges.length} / 新增 ${extraEdges.length}${missingEdges.length + extraEdges.length ? `：${firstDiffs([...missingEdges, ...extraEdges])}` : ''}`);

  const CONST_FIELDS = [
    'slug', 'name_zh', 'unlock_text', 'unlock_kind', 'unlock_moment', 'type_label',
    'declared_count', 'root_node_id', 'tree_node_count', 'edge_count', 'cross_edge_count', 'max_depth', 'icon',
  ];
  const bundledConsts = new Map(bundled.constellations.map((c) => [String(c.slug), c]));
  const constDiffs = [];
  let constCompared = 0;
  for (const p of parsed.constellations) {
    const b = bundledConsts.get(String(p.slug));
    if (!b) {
      constDiffs.push(`星群 ${p.slug} 不在内置数据中`);
      continue;
    }
    constCompared += 1;
    for (const f of CONST_FIELDS) {
      if (JSON.stringify(b[f]) !== JSON.stringify(p[f])) constDiffs.push(`${p.slug}.${f}: ${JSON.stringify(b[f])} → ${JSON.stringify(p[f])}`);
    }
  }
  check('27 个星群 × 13 字段与内置完全一致', constDiffs.length === 0 && constCompared === 27,
    firstDiffs(constDiffs) || `对齐 ${constCompared} 群 × ${CONST_FIELDS.length} 字段`);

  // ---------------------------------------------------------------- 4. 语义 diff
  section('语义 diff（内置 vs 解析结果）');
  const diff = SYNC.diffDatasets(bundled, parsed);
  const ds = diff.summary || diff;
  check('diffDatasets(内置, 解析).summary.changed === false', ds.changed === false,
    `changed=${ds.changed}；节点 +${ds.nodes.added}/-${ds.nodes.removed}/~${ds.nodes.changed}，边 +${ds.edges.added}/-${ds.edges.removed}，词条 +${ds.texts.added}/-${ds.texts.removed}`);
  check('diff 各分项计数全为 0 且双池一致',
    ds.constellations.added + ds.constellations.removed + ds.constellations.changed === 0 &&
    ds.nodes.added + ds.nodes.removed + ds.nodes.changed === 0 &&
    ds.edges.added + ds.edges.removed === 0 &&
    ds.texts.added + ds.texts.removed === 0 &&
    ds.pointCapsSame === true,
    JSON.stringify({ constellations: ds.constellations, nodes: ds.nodes, edges: ds.edges, texts: ds.texts, pointCapsSame: ds.pointCapsSame }));
  check('syncFromTlidb 返回的 summary.changed === false（UI「已是最新」口径）',
    Boolean(result.summary) && result.summary.changed === false, JSON.stringify(result.summary && result.summary.counts));
  check('diff.counts 与解析结果一致',
    ds.counts && ds.counts.constellations === 27 && ds.counts.nodes === 1569 && ds.counts.edges === 1560 && ds.counts.texts === 552,
    JSON.stringify(ds.counts));

  // ---------------------------------------------------------------- 5. diff 仿真
  section('diff 仿真（新增节点 / 修改词条 / 删除边）');
  const cloneDataset = (ds0) => JSON.parse(JSON.stringify(ds0));

  const simAddNode = cloneDataset(parsed);
  const sampleIc = parsed.nodes[0].ic;
  simAddNode.nodes.push({ id: 999001, c: 0, type: 'small', x: 1, y: 2, w: 60, h: 60, ic: sampleIc });
  const dAddNode = SYNC.diffDatasets(parsed, simAddNode).summary;
  check('仿真新增 1 个节点 → nodes.added=1 且 changed=true',
    dAddNode.nodes.added === 1 && dAddNode.nodes.removed === 0 && dAddNode.changed === true,
    `nodes +${dAddNode.nodes.added}/-${dAddNode.nodes.removed}/~${dAddNode.nodes.changed}`);

  const simChangeText = cloneDataset(parsed);
  const oldText = simChangeText.texts[0];
  simChangeText.texts[0] = `${oldText}（同步验证仿真改写）`;
  const dChangeText = SYNC.diffDatasets(parsed, simChangeText).summary;
  check('仿真修改 1 条词条 → texts.added=1 / texts.removed=1 且 changed=true',
    dChangeText.texts.added === 1 && dChangeText.texts.removed === 1 && dChangeText.changed === true,
    `texts +${dChangeText.texts.added}/-${dChangeText.texts.removed}，nodes ~${dChangeText.nodes.changed}`);

  const simRemoveEdge = cloneDataset(parsed);
  const crossIdx = simRemoveEdge.edges.findIndex((e) => e.kind === 'cross');
  const removedEdge = simRemoveEdge.edges.splice(crossIdx >= 0 ? crossIdx : 0, 1)[0];
  const dRemoveEdge = SYNC.diffDatasets(parsed, simRemoveEdge).summary;
  check('仿真删除 1 条边 → edges.removed=1 且 changed=true',
    dRemoveEdge.edges.removed === 1 && dRemoveEdge.edges.added === 0 && dRemoveEdge.changed === true,
    `删除边 ${removedEdge.a}-${removedEdge.b}(${removedEdge.kind})；edges +${dRemoveEdge.edges.added}/-${dRemoveEdge.edges.removed}`);

  // ---------------------------------------------------------------- 6. 失败路径
  section('失败路径（不写盘）');
  // 6.1 截断星群页：复制 fixture → 把第一群页面截断到 1/3 → 必须 ok:false
  const truncatedDir = path.join(tmpRoot, 'fixtures-truncated');
  await fsp.cp(fixtures, truncatedDir, { recursive: true });
  const victimSlug = parsed.constellations[0].slug;
  const victimFile = path.join(truncatedDir, `${victimSlug}.html`);
  const victimOrig = await fsp.readFile(victimFile, 'utf8');
  await fsp.writeFile(victimFile, victimOrig.slice(0, Math.floor(victimOrig.length / 3)), 'utf8');
  const truncatedUserData = path.join(tmpRoot, 'userData-truncated');
  const truncatedRes = await SYNC.syncFromTlidb({ fixtures: truncatedDir, appDir: APP_DIR, userDataDir: truncatedUserData });
  check('截断星群页 → syncFromTlidb 返回 ok:false 且无 dataset',
    truncatedRes.ok === false && !truncatedRes.dataset,
    truncatedRes.ok ? '意外成功' : truncatedRes.error);
  const truncatedFiles = listFilesRecursive(truncatedUserData);
  check('截断页失败时未写盘（userData/sync 无任何产物）', truncatedFiles.length === 0,
    truncatedFiles.length ? truncatedFiles.slice(0, 5).join('；') : '无文件');

  // 6.2 网络异常：注入抛错的 fetchImpl（无 fixtures → 走联网分支）
  const netUserData = path.join(tmpRoot, 'userData-network-error');
  const netRes = await SYNC.syncFromTlidb({
    appDir: APP_DIR,
    userDataDir: netUserData,
    fetchImpl: () => {
      throw new Error('simulated network down (ENOTFOUND tlidb.com)');
    },
    timeoutMs: 3000,
    retries: 0,
  });
  check('注入 fetch 抛错（网络异常）→ syncFromTlidb 返回 ok:false 且无 dataset',
    netRes.ok === false && !netRes.dataset && /simulated network down|ENOTFOUND|抓取索引页失败/.test(String(netRes.error || '')),
    netRes.ok ? '意外成功' : netRes.error);
  const netFiles = listFilesRecursive(netUserData);
  check('网络异常时未写盘（userData/sync 无任何产物）', netFiles.length === 0,
    netFiles.length ? netFiles.slice(0, 5).join('；') : '无文件');

  // 6.3 落盘 / 读取 round-trip（成功路径）
  const roundTripUserData = path.join(tmpRoot, 'userData-roundtrip');
  const saved = await SYNC.saveSyncedDataset(roundTripUserData, parsed, {
    synced_at: result.syncedAt,
    source_counts: counts,
    source_hashes: result.source_hashes,
  });
  const loaded = SYNC.loadSyncedDataset(roundTripUserData);
  check('saveSyncedDataset + loadSyncedDataset round-trip（原子写 + 校验通过）',
    saved.ok === true && loaded.ok === true && loaded.dataset.nodes.length === 1569 &&
      loaded.dataset.constellations.length === 27 && Boolean(loaded.syncedAt),
    `dataset.json ${saved.bytes}B / meta.json ${saved.metaBytes}B / syncedAt=${loaded.syncedAt}`);

  // ---------------------------------------------------------------- 汇总
  const total = results.length;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`===== 同步层验证：${passed} / ${total} 通过 =====`);
  if (failed.length) {
    for (const f of failed) console.log(`  未通过：${f.name}（${f.detail}）`);
    process.exitCode = 1;
  } else {
    console.log('全部通过 ✔');
  }
  console.log(`（fixtures=${fixtures}，解析 ${elapsedMs}ms，临时目录 ${tmpRoot}）`);
  if (verbose) console.log(JSON.stringify(results, null, 2));
} catch (err) {
  console.error(`\n[sync-verify] 验证中断：${(err && err.stack) || err}`);
  process.exitCode = 1;
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
