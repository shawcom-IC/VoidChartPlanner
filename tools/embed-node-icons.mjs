#!/usr/bin/env node
/**
 * 把「节点 id → 游戏图标文件」映射写入数据集：dataset.nodes[].ic
 *
 * 数据来源（随包内置）：
 *   app/data/node-icons/<file>.webp         136 个 256×256 圆形节点图标（slidb 星群页 <image xlink:href> 本地化）
 *   app/data/node-icons-by-node.json        { byNode: { "<node id>": "<file>.webp" } }，含 27 个起始节点
 *   app/data/node-icons-manifest.json       文件大小 / sha256
 *
 * 用法：
 *   node app/tools/embed-node-icons.mjs [dataset.json]     # 独立修补一个数据集（幂等）
 * 也可被 build-app-dataset.mjs 调用（rebuild 后保留节点图标字段）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const MAP_FILE = path.resolve(APP_ROOT, 'data', 'node-icons-by-node.json');
const ICON_DIR = path.resolve(APP_ROOT, 'data', 'node-icons');
const ICON_PREFIX = 'data/node-icons/';

/** 读取映射（不存在时返回 null，便于源码重建场景降级） */
export function loadNodeIconMap(appRoot = APP_ROOT) {
  const file = path.resolve(appRoot, 'data', 'node-icons-by-node.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const byNode = raw && raw.byNode;
    if (!byNode || typeof byNode !== 'object') return null;
    return { byNode, generatedAt: raw.generated_at || null, count: Number(raw.count) || Object.keys(byNode).length };
  } catch {
    return null;
  }
}

/**
 * 给 dataset.nodes 写入 ic（幂等）。返回 { patched, mapped, missing, unknownIcons }。
 * 已存在且文件存在的 ic 会保留（允许同步数据集使用 data: URL）。
 */
export function embedNodeIcons(dataset, appRoot = APP_ROOT) {
  const map = loadNodeIconMap(appRoot);
  const result = { patched: 0, mapped: 0, missing: [], unknownIcons: [], hasMap: Boolean(map) };
  if (!map) return result;
  const iconDir = path.resolve(appRoot, 'data', 'node-icons');
  const fileExists = (f) => {
    try {
      return fs.statSync(path.join(iconDir, f)).isFile();
    } catch {
      return false;
    }
  };
  for (const node of dataset.nodes || []) {
    const file = map.byNode[node.id];
    if (!file) {
      result.missing.push(node.id);
      continue;
    }
    if (!fileExists(file)) {
      result.unknownIcons.push(file);
      continue;
    }
    result.mapped++;
    const ic = `${ICON_PREFIX}${file}`;
    if (node.ic !== ic) {
      node.ic = ic;
      result.patched++;
    }
  }
  const icons = dataset.meta && dataset.meta.icons;
  if (dataset.meta) {
    dataset.meta.icons = dataset.meta.icons || {};
    dataset.meta.icons.node_icons = {
      dir: 'data/node-icons',
      manifest: 'data/node-icons-manifest.json',
      by_node: 'data/node-icons-by-node.json',
      count: new Set(Object.values(map.byNode)).size,
      source: 'https://tlidb.com/cn/Void_Chart',
      note: '每个节点的圆形游戏图标（webp，随安装包内置，运行期不联网）；起始节点图标为星群 round 图标',
    };
  }
  void icons;
  return result;
}

/** 校验：每个节点都有可解析的 ic（本地相对路径文件存在，或 data: URL） */
export function verifyNodeIcons(dataset, appRoot = APP_ROOT) {
  const iconDir = path.resolve(appRoot, 'data', 'node-icons');
  const problems = [];
  for (const node of dataset.nodes || []) {
    const ic = node.ic;
    if (!ic || typeof ic !== 'string') {
      problems.push(`节点 ${node.id} 缺少 ic`);
      continue;
    }
    if (ic.startsWith('data:image/')) continue;
    if (!ic.startsWith(ICON_PREFIX)) {
      problems.push(`节点 ${node.id} 的 ic 前缀异常：${ic.slice(0, 60)}`);
      continue;
    }
    const file = path.join(iconDir, ic.slice(ICON_PREFIX.length));
    try {
      if (!fs.statSync(file).isFile()) problems.push(`节点 ${node.id} 图标文件不存在：${ic}`);
    } catch {
      problems.push(`节点 ${node.id} 图标文件不存在：${ic}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const file = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(APP_ROOT, 'data', 'dataset.json');
  const dataset = JSON.parse(fs.readFileSync(file, 'utf8'));
  const res = embedNodeIcons(dataset);
  if (!res.hasMap) {
    console.error(`[embed-node-icons] 找不到映射：${MAP_FILE}`);
    process.exit(1);
  }
  const check = verifyNodeIcons(dataset);
  if (!check.ok) {
    console.error(`[embed-node-icons] 校验失败（${check.problems.length} 项）：\n${check.problems.slice(0, 20).join('\n')}`);
    process.exit(1);
  }
  fs.writeFileSync(file, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8');
  console.log(`[embed-node-icons] ${file}`);
  console.log(`[embed-node-icons] 节点 ${dataset.nodes.length} / 写入 ${res.patched} / 命中映射 ${res.mapped} / 缺映射 ${res.missing.length}`);
  console.log(`[embed-node-icons] 校验通过：所有节点 ic 可解析到本地图标文件`);
}
