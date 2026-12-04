#!/usr/bin/env node
/**
 * 从 prototype/data/dataset.json 生成桌面版数据集：
 *  - 只保留两池：星辰 92 + 主星 4（去掉会员积分池 / member_track）
 *  - 剔除源站遗留的 32 个「会员积分」节点（id 40101–40132，用户游戏内确认不存在）
 *  - 保留 27 星群 / 1569 树内节点 / 1560 边 / texts
 *
 * 用法：node app/tools/build-app-dataset.mjs [源文件] [目标文件]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { embedNodeIcons } from './embed-node-icons.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const SRC = process.argv[2] || path.resolve(APP_ROOT, '..', 'prototype', 'data', 'dataset.json');
const OUT = process.argv[3] || path.resolve(APP_ROOT, 'data', 'dataset.json');

const MEMBER_MIN = 40101;
const MEMBER_MAX = 40132;
const isLegacyMember = (n) => n && (n.type === 'member' || (n.id >= MEMBER_MIN && n.id <= MEMBER_MAX));

const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const removedNodes = raw.nodes.filter(isLegacyMember).map((n) => n.id);
const removedEdges = raw.edges.filter((e) => isLegacyMember({ id: e.a }) || isLegacyMember({ id: e.b })).length;

// 星群图标：主控已把 27 个游戏内 hex 图标本地化到 app/data/icons/<slug>.webp，
// 并生成 app/data/icons-manifest.json（含 sha256）。这里只把相对路径写进 constellation.icon，
// 渲染进程用 <img src="../data/icons/..."> 本地加载，运行期依旧零网络。
const ICONS_MANIFEST = path.resolve(APP_ROOT, 'data', 'icons-manifest.json');
let icons = null;
if (fs.existsSync(ICONS_MANIFEST)) {
  icons = JSON.parse(fs.readFileSync(ICONS_MANIFEST, 'utf8'));
  for (const c of raw.constellations) {
    const entry = icons[c.slug];
    if (entry && entry.file) c.icon = `data/icons/${entry.file}`;
    else delete c.icon;
  }
}

const dataset = {
  meta: {
    format: 'voidchart-planner-dataset',
    schema_version: 'desktop-slim-1',
    dataset_version: '1.0.0-desktop',
    season: 'SS14',
    generated_at: new Date().toISOString(),
    source: raw.meta.source,
    field_map: raw.meta.field_map,
    point_caps: { star: 92, prime: 4 },
    main_star_slug: 'Profound_Talent_Constellation',
    type_labels: { ...raw.meta.type_labels },
    stats: {
      constellation_count: raw.meta.stats.constellation_count,
      tree_node_count: raw.meta.stats.tree_node_count,
      start_node_count: raw.meta.stats.start_node_count,
      allocatable_node_count: raw.meta.stats.allocatable_node_count,
      edge_count: raw.meta.stats.edge_count,
      tree_edge_count: raw.meta.stats.tree_edge_count,
      cross_edge_count: raw.meta.stats.cross_edge_count,
      nodes_with_coordinates: raw.meta.stats.nodes_with_coordinates,
      text_count: raw.meta.stats.text_count,
      total_node_count: 0, // 下面回填
    },
    notes: [
      '两池口径：星辰天赋 92 + 主星天赋 4；两池互不换算，主星节点只吃主星池。',
      '已剔除源站遗留的 32 个「会员积分」节点（id 40101–40132，用户游戏内确认不存在），会员积分池与 member_track 一并删除。',
      'unique-only：1569 个树内节点（含 27 个起始节点），1560 条无向边（tree 1542 + cross 18）。',
      'effect_text 去重为 texts 表，节点用 e 下标引用。单群画布上的节点形状仍由 Canvas 几何绘制；27 群总览卡片改用游戏内建星群图标（app/data/icons，随安装包内置，非商业用途，运行期不联网）。',
    ],
  },
  constellations: raw.constellations,
  nodes: raw.nodes.filter((n) => !isLegacyMember(n)),
  edges: raw.edges.filter((e) => !isLegacyMember({ id: e.a }) && !isLegacyMember({ id: e.b })),
  texts: raw.texts,
};
delete dataset.meta.type_labels.member;
dataset.meta.stats.total_node_count = dataset.nodes.length;
dataset.meta.stats.member_node_count = 0;
dataset.meta.desktop = {
  season: 'SS14',
  season_name: '塔罗斯的困兽',
  filtered_member_nodes: removedNodes,
  filtered_member_edges: removedEdges,
  source_file: path.relative(APP_ROOT, SRC).replace(/\\/g, '/'),
  icons: icons
    ? { manifest: 'data/icons-manifest.json', dir: 'data/icons', count: raw.constellations.filter((c) => c.icon).length }
    : { manifest: null, dir: null, count: 0 },
};

const iconCount = dataset.constellations.filter((c) => c.icon).length;
if (icons && iconCount !== dataset.constellations.length) {
  console.warn(`[build-app-dataset] 警告：仅 ${iconCount} / ${dataset.constellations.length} 个星群拿到图标`);
}
const missingIcons = dataset.constellations
  .filter((c) => c.icon && !fs.existsSync(path.resolve(APP_ROOT, c.icon)))
  .map((c) => c.slug);
if (missingIcons.length) {
  console.error(`[build-app-dataset] 图标文件缺失：${missingIcons.join(', ')}`);
  process.exit(1);
}

if (removedNodes.length !== 32) {
  console.error(`[build-app-dataset] 预期剔除 32 个会员积分节点，实际 ${removedNodes.length}`);
  process.exit(1);
}

// v0.3.0：给每个节点写入游戏内圆形图标路径（data/node-icons/<file>.webp）。
// 映射来自 data/node-icons-by-node.json（由 tlidb 27 个星群页 SVG <image xlink:href> 生成）；
// 图标实体随包内置，运行期不联网。找不到映射时降级（节点仍可几何绘制）。
const iconResult = embedNodeIcons(dataset, APP_ROOT);
if (!iconResult.hasMap) {
  console.warn('[build-app-dataset] 警告：未找到 data/node-icons-by-node.json，节点图标字段未写入');
} else {
  console.log(`[build-app-dataset] 节点图标：命中 ${iconResult.mapped} / 写入 ${iconResult.patched} / 缺映射 ${iconResult.missing.length}`);
  if (iconResult.missing.length) {
    console.warn(`[build-app-dataset] 警告：${iconResult.missing.length} 个节点没有图标映射，例如 ${iconResult.missing.slice(0, 10).join(', ')}`);
  }
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(dataset, null, 2), 'utf8');
const bytes = fs.statSync(OUT).size;
console.log(`[build-app-dataset] 写入 ${OUT}`);
console.log(`[build-app-dataset] 27 群 / ${dataset.nodes.length} 节点（剔 ${removedNodes.length}）/ ${dataset.edges.length} 边 / ${dataset.texts.length} 文本 / ${bytes} B`);
console.log(`[build-app-dataset] 两池 ${JSON.stringify(dataset.meta.point_caps)}；member_track=${'member_track' in raw.meta ? '已剥离' : '源文件本无'}`);
