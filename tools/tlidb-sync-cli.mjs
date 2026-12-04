#!/usr/bin/env node
/**
 * 虚空星图规划器 · tlidb 同步 CLI（v0.3.0）
 *
 * 用途：离线用抓取好的 fixture 复现同步解析，或联网（live）抓 tlidb 最新数据，
 *      打印统计与「与内置 dataset 的语义 diff」，供开发/验证脚本一键校验。
 *
 * 用法（在 workspace 根目录直接跑）：
 *   node APP/tools/tlidb-sync-cli.mjs --fixtures _recon/pages
 *   node APP/tools/tlidb-sync-cli.mjs --fixtures <绝对路径>
 *   node APP/tools/tlidb-sync-cli.mjs --live
 *   node APP/tools/tlidb-sync-cli.mjs --fixtures _recon/pages --out _dev/synced-dataset.json
 *
 * 退出码：0 = 通过（fixtures 模式要求解析结果与内置数据集语义完全一致；
 *                 live 模式要求同步成功且产物通过校验）；1 = 失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// APP = .../resources/app，向上一级 resources，再上 project，再上 workspace 根
const APP_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(APP_ROOT, '..', '..', '..');
const SYNC_MODULE = path.join(APP_ROOT, 'sync', 'tlidb-sync.cjs');
const BUNDLED_DATASET = path.join(APP_ROOT, 'data', 'dataset.json');

const argv = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) return true;
  return v;
}
function hasFlag(name) {
  return argv.includes(`--${name}`);
}

const LIVE = hasFlag('live');
const OUT = arg('out', null);
const COMPARE = path.resolve(process.cwd(), String(arg('compare', BUNDLED_DATASET)));
const FIXTURES_ARG = arg('fixtures', null);

function resolveFixtures(raw) {
  const candidates = [];
  if (raw && raw !== true) {
    candidates.push(path.resolve(process.cwd(), String(raw)));
    candidates.push(path.resolve(WORKSPACE_ROOT, String(raw)));
  } else {
    candidates.push(path.join(WORKSPACE_ROOT, '_recon', 'pages'));
    candidates.push(path.resolve(process.cwd(), '_recon', 'pages'));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

const SYNC = require(SYNC_MODULE);

function fail(msg) {
  console.error(`\n[sync-cli] 失败：${msg}`);
  process.exit(1);
}

function printCounts(dataset) {
  const caps = dataset.meta && dataset.meta.point_caps;
  const kinds = {};
  for (const e of dataset.edges) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  const types = {};
  for (const n of dataset.nodes) types[n.type] = (types[n.type] || 0) + 1;
  console.log(`  星群: ${dataset.constellations.length}`);
  console.log(`  节点: ${dataset.nodes.length}（起始 ${types.start || 0} / 小型 ${types.small || 0} / 中型 ${types.medium || 0} / 大型 ${types.large || 0} / 主星 ${types.main_star || 0}）`);
  console.log(`  边:   ${dataset.edges.length}（tree ${kinds.tree || 0} / cross ${kinds.cross || 0}）`);
  console.log(`  词条: ${dataset.texts.length}`);
  console.log(`  双池: 星辰天赋 ${caps && caps.star} + 主星天赋 ${caps && caps.prime}`);
  const withIc = dataset.nodes.filter((n) => typeof n.ic === 'string' && n.ic).length;
  console.log(`  图标: ${withIc}/${dataset.nodes.length} 节点有 ic 字段`);
}

function printDiff(diff) {
  const s = diff.summary || diff;
  console.log('  语义 diff（vs 内置 dataset）：');
  console.log(
    `    星群 +${s.constellations.added} / -${s.constellations.removed} / ~${s.constellations.changed}`,
  );
  console.log(`    节点 +${s.nodes.added} / -${s.nodes.removed} / ~${s.nodes.changed}`);
  console.log(`    边   +${s.edges.added} / -${s.edges.removed}`);
  console.log(`    词条 +${s.texts.added} / -${s.texts.removed}`);
  console.log(`    双池一致: ${s.pointCapsSame}；changed=${s.changed}`);
}

async function main() {
  console.log('[sync-cli] 虚空星图规划器 · tlidb 同步 CLI');
  console.log(`[sync-cli] APP=${APP_ROOT}`);
  console.log(`[sync-cli] 内置数据集=${COMPARE}`);
  const started = Date.now();

  let result;
  if (LIVE) {
    console.log('[sync-cli] 模式：live（联网抓取 tlidb.com，并发 5，单页 25s 超时 + 1 次重试）');
    result = await SYNC.syncFromTlidb({
      appDir: APP_ROOT,
      timeoutMs: 25000,
      retries: 1,
      concurrency: 5,
      logger: (msg) => console.log(`[sync-cli] ${msg}`),
    });
  } else {
    const fixtures = resolveFixtures(FIXTURES_ARG);
    console.log(`[sync-cli] 模式：fixtures（离线）目录=${fixtures}`);
    if (!fs.existsSync(path.join(fixtures, 'Void_Chart.html'))) {
      fail(`fixtures 目录缺少 Void_Chart.html：${fixtures}（可用 --fixtures 指定）`);
    }
    result = await SYNC.syncFromTlidb({
      fixtures,
      appDir: APP_ROOT,
      timeoutMs: 25000,
      retries: 1,
      concurrency: 5,
      logger: (msg) => console.log(`[sync-cli] ${msg}`),
    });
  }

  if (!result.ok) {
    fail(`同步失败：${result.error}`);
  }
  const dataset = result.dataset;
  console.log(`[sync-cli] 解析结果（耗时 ${result.elapsedMs}ms）：`);
  printCounts(dataset);
  if (result.icons) {
    console.log(
      `  图标物化: 本地命中 ${result.icons.localKept} / 下载 ${result.icons.downloaded} / 兜底 ${result.icons.fallback} / null ${result.icons.nulled} / 下载失败 ${result.icons.failed}`,
    );
  }
  const validation = SYNC.validateDataset(dataset);
  if (!validation.ok) fail(`解析结果未通过校验：${validation.errors.join('；')}`);
  for (const w of validation.warnings || []) console.log(`[sync-cli] 提示：${w}`);

  // 与内置数据集语义 diff
  let diff = null;
  let bundled = null;
  try {
    bundled = JSON.parse(fs.readFileSync(COMPARE, 'utf8'));
  } catch (err) {
    console.log(`[sync-cli] 提示：未读取到内置数据集（${err && err.message}），跳过 diff`);
  }
  if (bundled) {
    diff = SYNC.diffDatasets(bundled, dataset);
    printDiff(diff);
    // 逐节点/逐边补充校验（id 对齐）
    const bNodes = new Map(bundled.nodes.map((n) => [n.id, n]));
    const pNodes = new Map(dataset.nodes.map((n) => [n.id, n]));
    const missing = [...bNodes.keys()].filter((id) => !pNodes.has(id));
    const extra = [...pNodes.keys()].filter((id) => !bNodes.has(id));
    const fieldDiffs = [];
    for (const [id, b] of bNodes) {
      const p = pNodes.get(id);
      if (!p) continue;
      const bText = b.e == null ? null : bundled.texts[b.e];
      const pText = p.e == null ? null : dataset.texts[p.e];
      for (const f of ['x', 'y', 'w', 'h', 'type', 'n', 'extra', 'ic']) {
        if (JSON.stringify(b[f]) !== JSON.stringify(p[f])) fieldDiffs.push(`节点 ${id}.${f}: ${JSON.stringify(b[f])} → ${JSON.stringify(p[f])}`);
      }
      if (bText !== pText) fieldDiffs.push(`节点 ${id}.text: ${JSON.stringify(bText)} → ${JSON.stringify(pText)}`);
    }
    const bEdges = new Set(bundled.edges.map((e) => `${Math.min(e.a, e.b)}-${Math.max(e.a, e.b)}-${e.kind}`));
    const pEdges = new Set(dataset.edges.map((e) => `${Math.min(e.a, e.b)}-${Math.max(e.a, e.b)}-${e.kind}`));
    const edgeMissing = [...bEdges].filter((k) => !pEdges.has(k));
    const edgeExtra = [...pEdges].filter((k) => !bEdges.has(k));
    console.log(`  逐节点补充：缺失 ${missing.length} / 新增 ${extra.length} / 字段差异 ${fieldDiffs.length}`);
    console.log(`  逐边补充：缺失 ${edgeMissing.length} / 新增 ${edgeExtra.length}`);
    for (const line of fieldDiffs.slice(0, 10)) console.log(`    ${line}`);
    for (const k of edgeMissing.slice(0, 10)) console.log(`    缺失边 ${k}`);
    for (const k of edgeExtra.slice(0, 10)) console.log(`    新增边 ${k}`);
  }

  if (OUT) {
    const outPath = path.resolve(process.cwd(), String(OUT));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(dataset)}\n`, 'utf8');
    console.log(`[sync-cli] 已写出解析数据集：${outPath}（${fs.statSync(outPath).size} 字节）`);
  }

  const elapsed = Date.now() - started;
  if (!LIVE) {
    const ok = diff ? diff.changed === false : false;
    if (!ok) {
      console.error(`\n[sync-cli] 失败：fixtures 解析结果与内置数据集语义不一致（diff.changed=${diff ? diff.changed : 'n/a'}）`);
      process.exit(1);
    }
    console.log(`\n[sync-cli] 通过：fixtures 解析结果与内置数据集语义一致（diff.changed=false，${elapsed}ms）`);
    process.exit(0);
  }
  console.log(`\n[sync-cli] 通过：live 同步成功（${elapsed}ms）`);
  process.exit(0);
}

main().catch((err) => {
  console.error('[sync-cli] 未捕获异常：', (err && err.stack) || err);
  process.exit(1);
});
