/**
 * 虚空星图规划器 · tlidb 在线同步后端（v0.3.0）
 *
 * 纯 Node / CommonJS，主进程直接 require；所有函数可离线单测：
 *  - parseIndex(html)                    解析总览索引页（27 张星群卡片 + 双池总量）
 *  - parseConstellationPage(html,{slug}) 解析单个星群页（SVG 节点/边 + tooltip 文本 + 类型）
 *  - buildDataset({indexHtml,pages,now,sourceMeta}) 组装出与内置 app/data/dataset.json 同 schema 的数据集
 *  - validateDataset(dataset)            校验（format/27 群/节点数/双池/树边/连通性/member 剔除）
 *  - diffDatasets(prev,next,{compareIcons}) 语义 diff（按 id / slug / 边端点对齐，不含 generated_at）
 *  - syncFromTlidb(opts)                 同步主流程（fixtures 离线模式 / live 联网模式，超时+重试+并发）
 *  - loadSyncedDataset(userDataDir)      读取并校验 userData/sync/dataset.json
 *  - saveSyncedDataset(userDataDir,dataset,meta) 原子写 dataset.json + meta.json
 *
 * 安全约束：本模块只被主进程调用；渲染进程永不联网。默认用 Node 全局 fetch，
 * 也可注入 fetchImpl（单测）；无全局 fetch 时回退 node:https。
 *
 * 解析口径依据 _recon/contract.md §3.1：
 *  - SVG <g class="connections"> 的 <line data-link-id="A-B"> = 无向边，min-max 归一化去重；
 *  - SVG <g class="nodes"> 的 <image data-node-id x y width height xlink:href> 给出坐标与图标；
 *  - <image data-bs-title> = HTML 转义后的 tooltip，含 sp-node-name（节点名/类型）、
 *    map_modifier + function_modifier 词条（多行 \n 连接、空行丢弃）、额外消耗文案；
 *  - 类型：sp-node-name 是「起始/小型/中型/大型节点」时直接映射；是专名（如「愤慨-巨力」）时
 *    该节点为专名节点（内置数据中 67 个专名节点全部为 90×90 的 medium 节点，这里据此归入 medium），
 *    并写入 nodes[].n；主星天赋星群（type_label=主星天赋）内除起始节点外一律 main_star；
 *  - 边分类：从 root_node_id 做无向 BFS，首次发现新节点的边 = tree，其余 = cross；
 *  - member 节点（id 40101–40132 / type member）必须剔除，其边一并剔除。
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

// ------------------------------------------------------------------ 常量（与契约 / 内置 dataset 对齐）
const SITE = 'tlidb.com';
const INDEX_URL = 'https://tlidb.com/cn/Void_Chart';
const PAGE_BASE_URL = 'https://tlidb.com/cn/';
const CDN_ICON_BASE = 'https://cdn.tlidb.com/UI/Textures/Common/Icon/TalentPoint/128/';
const FORMAT = 'voidchart-planner-dataset';
const SCHEMA_VERSION = 'desktop-slim-1';
const DATASET_VERSION = '1.0.0-desktop';
const SEASON = 'SS14';
const SEASON_NAME = '塔罗斯的困兽';
const DEFAULT_POINT_CAPS = Object.freeze({ star: 92, prime: 4 });
const MAIN_STAR_SLUG = 'Profound_Talent_Constellation';
const NODE_ICON_DIR = 'data/node-icons';
const CONSTELLATION_ICON_DIR = 'data/icons';
const MEMBER_MIN = 40101;
const MEMBER_MAX = 40132;

const TYPE_LABELS = Object.freeze({
  start: '起始节点',
  small: '小型节点',
  medium: '中型节点',
  large: '大型节点',
  main_star: '主星节点',
});
const LABEL_TO_TYPE = Object.freeze({
  起始节点: 'start',
  小型节点: 'small',
  中型节点: 'medium',
  大型节点: 'large',
  主星节点: 'main_star',
});

/** meta.field_map 与内置数据集保持一致（纯说明字段，同步时原样复刻） */
const FIELD_MAP = Object.freeze({
  'constellations[]':
    'slug,name_zh,unlock_text,unlock_kind,unlock_moment,type_label,declared_count,root_node_id,tree_node_count,edge_count,cross_edge_count,max_depth',
  'nodes[].id': '节点 id（与原始集一致）',
  'nodes[].c': 'constellations 数组下标（= constellation_slug）',
  'nodes[].type': 'start/small/medium/large/main_star/member',
  'nodes[].x,y,w,h': 'SVG 图标左上角与宽高；中心点 = x+w/2, y+h/2（member 为确定性环形布局坐标）',
  'nodes[].e': 'texts 数组下标（effect_text 去重表）',
  'nodes[].n': '专名节点的中文名（仅 67 个 proper 节点有）',
  'nodes[].extra': 'extra_talent_cost（额外星辰点数），仅 30014 有，=25',
  'nodes[].m': '会员积分单价（仅 member 节点），从原始 cost_text「会员积分xN」解析',
  'edges[].a,b': '端点节点 id（无向）',
  'edges[].kind': 'tree=主树边 1542 / cross=额外边 18',
});

const NOTES = Object.freeze([
  '两池口径：星辰天赋 92 + 主星天赋 4；两池互不换算，主星节点只吃主星池。',
  '已剔除源站遗留的 32 个「会员积分」节点（id 40101–40132，用户游戏内确认不存在），会员积分池与 member_track 一并删除。',
  'unique-only：1569 个树内节点（含 27 个起始节点），1560 条无向边（tree 1542 + cross 18）。',
  'effect_text 去重为 texts 表，节点用 e 下标引用。单群画布上的节点形状仍由 Canvas 几何绘制；27 群总览卡片改用游戏内建星群图标（app/data/icons，随安装包内置，非商业用途，运行期不联网）。',
]);

const DEFAULT_TIMEOUT_MS = 25000;
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_RETRIES = 1;
const MIN_PAGE_BYTES = 500;
const USER_AGENT = 'voidchart-planner/0.3.0 (offline desktop sync; +https://tlidb.com/cn/Void_Chart)';

// ------------------------------------------------------------------ HTML / 文本小工具
function decodeEntities(input) {
  return String(input == null ? '' : input)
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return '';
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&ldquo;/g, '\u201c')
    .replace(/&rdquo;/g, '\u201d')
    .replace(/&lsquo;/g, '\u2018')
    .replace(/&rsquo;/g, '\u2019')
    .replace(/&hellip;/g, '\u2026')
    .replace(/&mdash;/g, '\u2014')
    .replace(/&ndash;/g, '\u2013')
    .replace(/&middot;/g, '\u00b7')
    .replace(/&times;/g, '\u00d7')
    .replace(/&le;/g, '\u2264')
    .replace(/&ge;/g, '\u2265')
    .replace(/&amp;/g, '&');
}

/** 去掉 HTML 标签（保留纯文本；<br> 由调用方先转成换行） */
function stripTags(html) {
  return String(html == null ? '' : html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '');
}

/** 解析标签属性串 → { name: value } */
function parseAttrs(attrText) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(String(attrText || '')))) {
    // 同名属性保留第一个（与浏览器行为接近，先到先得）
    if (!(m[1] in out)) out[m[1]] = decodeEntities(m[2]);
  }
  return out;
}

/** 从 html 的 openStart 处的 <div ...> 开始，返回配对的 </div> 之前的内部 HTML；未闭合返回 null */
function scanBalancedDiv(html, openStart, openLen) {
  const re = /<div\b[^>]*>|<\/div>/gi;
  re.lastIndex = openStart + openLen;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth -= 1;
      if (depth === 0) return html.slice(openStart + openLen, m.index);
    } else {
      depth += 1;
    }
  }
  return null;
}

/** 在 html 中找第一个满足 matcher(openTag) 的 <div ...>，返回其内部 HTML */
function findDivInner(html, matcher) {
  const re = /<div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (matcher(m[0])) return scanBalancedDiv(html, m.index, m[0].length);
  }
  return null;
}

/** 拆出 inner 中处于最外层的所有 <div>...</div> 子块（含最外层标签） */
function topLevelDivs(inner) {
  const out = [];
  const re = /<div\b[^>]*>|<\/div>/gi;
  let depth = 0;
  let start = -1;
  let m;
  while ((m = re.exec(String(inner || '')))) {
    if (m[0][1] === '/') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(inner.slice(start, m.index + m[0].length));
        start = -1;
      }
    } else {
      if (depth === 0) start = m.index;
      depth += 1;
    }
  }
  return out;
}

/** 把一个 div 块内的文本按行拆出：<br> → 换行，去标签，压缩连续空格、逐行 trim、丢弃空行 */
function divBlockLines(block) {
  const text = stripTags(String(block || '').replace(/<br\s*\/?>/gi, '\n'));
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean);
}

function isLegacyMemberNode(node) {
  if (!node) return false;
  if (node.type === 'member') return true;
  const id = Number(node.id);
  return Number.isFinite(id) && id >= MEMBER_MIN && id <= MEMBER_MAX;
}

// ------------------------------------------------------------------ 索引页解析
function matchPoolCount(html, label) {
  const m = String(html).match(new RegExp(`${label}\\s*[:：]\\s*(\\d+)`));
  return m ? Number(m[1]) : null;
}

function parseUnlock(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return { unlock_text: '', unlock_kind: 'unknown', unlock_moment: null };
  const m = raw.match(/异界达到时刻\s*(\d+)\s*后解锁/);
  if (m) return { unlock_text: raw, unlock_kind: 'time', unlock_moment: Number(m[1]) };
  if (raw.includes('深空')) return { unlock_text: raw, unlock_kind: 'deep', unlock_moment: null };
  return { unlock_text: raw, unlock_kind: 'unknown', unlock_moment: null };
}

/**
 * 解析总览索引页 Void_Chart.html。
 * 返回：
 * {
 *   site, index_url, point_caps:{star,prime},
 *   constellations:[{slug,name_zh,unlock_text,unlock_kind,unlock_moment,
 *                    type_label,declared_count,icon_href,icon_file}],
 *   main_star_slug, nodes_tab:[{id,label,name}], member_ids:[...], node_count_label
 * }
 */
function parseIndex(html) {
  const text = String(html == null ? '' : html);
  if (text.length < 1000) throw new Error('索引页内容异常（过短）');

  const star = matchPoolCount(text, '星辰天赋');
  const prime = matchPoolCount(text, '主星天赋');
  const point_caps = {
    star: star == null ? DEFAULT_POINT_CAPS.star : star,
    prime: prime == null ? DEFAULT_POINT_CAPS.prime : prime,
  };

  const cardRe =
    /<img\s+src="([^"]+)"[^>]*><\/div><div class="flex-grow-1 mx-2 my-1"><div><a href="([^"]+)">([^<]*)<\/a><\/div><div>([^<]*)<\/div><div>([^<]*)<\/div>/g;
  const bySlug = new Map();
  let m;
  while ((m = cardRe.exec(text))) {
    const iconHref = decodeEntities(m[1]);
    const slug = decodeEntities(m[2]).trim();
    const name = decodeEntities(m[3]).trim();
    const unlockText = decodeEntities(m[4]).trim();
    const poolText = decodeEntities(m[5]).trim();
    if (!/_Talent_Constellation$/.test(slug)) continue;
    if (bySlug.has(slug)) continue;
    const pm = poolText.match(/^(星辰天赋|主星天赋)\s*[:：]\s*(\d+)/);
    const type_label = pm ? pm[1] : '星辰天赋';
    const declared_count = pm ? Number(pm[2]) : 0;
    const unlock = parseUnlock(unlockText);
    bySlug.set(slug, {
      slug,
      name_zh: name,
      unlock_text: unlock.unlock_text,
      unlock_kind: unlock.unlock_kind,
      unlock_moment: unlock.unlock_moment,
      type_label,
      declared_count,
      icon_href: /^https?:/i.test(iconHref) ? iconHref : '',
      icon_file: iconHref ? iconHref.split('/').pop() : '',
    });
  }
  const constellations = [...bySlug.values()];
  if (!constellations.length) throw new Error('索引页未解析到任何星群卡片（页面结构可能已变更）');

  // 页内 Nodes 列表（1574 行 = 1542 可分配节点 + 32 个遗留会员积分节点；不含起始节点）
  const nodes_tab = [];
  const tabRe = /<div data-node-id="(\d+)" class="sp-node-name">([^<]*)<\/div>/g;
  while ((m = tabRe.exec(text))) {
    const id = Number(m[1]);
    const label = decodeEntities(m[2]).trim();
    if (!Number.isFinite(id)) continue;
    nodes_tab.push({ id, label, name: LABEL_TO_TYPE[label] ? '' : label });
  }
  const member_ids = [...new Set(nodes_tab.filter(isLegacyMemberNode).map((n) => n.id))];

  const countM = text.match(/Nodes\s*\/\s*(\d+)/);
  const mainStar = constellations.find((c) => c.type_label === '主星天赋');

  return {
    site: SITE,
    index_url: INDEX_URL,
    point_caps,
    constellations,
    main_star_slug: mainStar ? mainStar.slug : MAIN_STAR_SLUG,
    nodes_tab,
    member_ids,
    node_count_label: countM ? Number(countM[1]) : nodes_tab.length,
  };
}

// ------------------------------------------------------------------ 星群页解析
/** 解析 data-bs-title（HTML 转义后的 tooltip）→ { name, type, n, texts, extra } */
function parseTooltip(rawTitle) {
  const html = decodeEntities(String(rawTitle == null ? '' : rawTitle));
  const result = { name: '', type: 'small', n: '', texts: [], extra: null };
  const nameM = html.match(/class="sp-node-name[^"]*"[^>]*>([\s\S]*?)<\/div>/);
  if (nameM) result.name = stripTags(nameM[1]).replace(/\u00a0/g, ' ').trim();

  const lines = [];
  for (const src of ['map_modifier', 'function_modifier']) {
    const block = findDivInner(html, (tag) => new RegExp(`data-src="${src}"`).test(tag));
    if (!block) continue;
    for (const child of topLevelDivs(block)) {
      for (const line of divBlockLines(child)) lines.push(line);
    }
  }
  result.texts = lines;

  if (LABEL_TO_TYPE[result.name]) {
    result.type = LABEL_TO_TYPE[result.name];
    result.n = '';
  } else if (result.name) {
    // sp-node-name 是专名（如「愤慨-巨力」）：内置数据中 67 个专名节点全部为 90×90 的 medium 节点
    result.type = 'medium';
    result.n = result.name;
  } else {
    result.type = 'small';
  }

  const joined = lines.join('\n');
  const em = joined.match(/激活该节点需要额外消耗\s*(\d+)\s*个星辰天赋/);
  if (em) result.extra = Number(em[1]);
  return result;
}

/**
 * 解析单个星群页。
 * 返回 { slug, root_node_id, nodes:[{id,x,y,w,h,type,n,texts,extra,icon_href,icon_file}],
 *        edges:[{a,b}], node_list_rows:[{id,label}], type_counts }
 */
function parseConstellationPage(html, opts) {
  const slug = (opts && (opts.slug || opts.constellation)) || '';
  const text = String(html == null ? '' : html);
  if (!slug) throw new Error('parseConstellationPage 缺少 slug');
  if (text.length < 1000) throw new Error(`星群页 ${slug} 内容异常（过短，可能抓取失败）`);
  if (text.indexOf('passive_skill_tree') < 0) throw new Error(`星群页 ${slug} 缺少 passive_skill_tree（页面结构异常）`);

  const svgStart = text.indexOf('<svg id="passive_skill_tree"');
  if (svgStart < 0) throw new Error(`星群页 ${slug} 缺少 <svg id="passive_skill_tree">`);
  const svgEnd = text.indexOf('</svg>', svgStart);
  if (svgEnd < 0) throw new Error(`星群页 ${slug} 不完整（缺少 </svg>，疑似截断）`);
  const svg = text.slice(svgStart, svgEnd);

  // 1) 边：<line data-link-id="A-B">，min-max 归一化去重（同一对端点可能正反各画一次）
  const edgeKeys = new Set();
  const edges = [];
  const lineRe = /<line\b([^>]*?)\/?>/g;
  let lm;
  while ((lm = lineRe.exec(svg))) {
    const attrs = parseAttrs(lm[1]);
    const linkId = attrs['data-link-id'];
    if (!linkId) continue;
    const mm = String(linkId).match(/^(\d+)\s*[-_]\s*(\d+)$/);
    if (!mm) continue;
    const n1 = Number(mm[1]);
    const n2 = Number(mm[2]);
    // 注意：源站存在自环线（如 Overrealm 的 12124-12124），内置数据集也原样保留（归为 cross），这里不剔除
    const a = Math.min(n1, n2);
    const b = Math.max(n1, n2);
    const key = `${a}-${b}`;
    if (edgeKeys.has(key)) continue;
    edgeKeys.add(key);
    edges.push({ a, b });
  }

  // 2) 节点：<image data-node-id x y width height xlink:href data-bs-title>
  const nodes = [];
  const nodeSeen = new Set();
  const imgRe = /<image\b([^>]*?)\/?>/g;
  let im;
  while ((im = imgRe.exec(svg))) {
    const attrs = parseAttrs(im[1]);
    const id = Number(attrs['data-node-id']);
    if (!Number.isFinite(id) || nodeSeen.has(id)) continue;
    const href = attrs['xlink:href'] || attrs.href || '';
    if (!href || !attrs['data-bs-title']) continue;
    const tip = parseTooltip(attrs['data-bs-title']);
    const x = Number(attrs.x);
    const y = Number(attrs.y);
    const w = Number(attrs.width);
    const h = Number(attrs.height);
    if (![x, y, w, h].every((n) => Number.isFinite(n))) continue;
    nodeSeen.add(id);
    nodes.push({
      id,
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(w),
      h: Math.round(h),
      type: tip.type,
      n: tip.n,
      texts: tip.texts,
      extra: tip.extra,
      icon_href: href,
      icon_file: String(href).split('/').pop().split('?')[0],
    });
  }

  if (nodes.length < 2) throw new Error(`星群页 ${slug} 未解析到有效节点（疑似截断或结构变更）`);
  if (edges.length < 1) throw new Error(`星群页 ${slug} 未解析到有效连线`);

  const roots = nodes.filter((n) => n.type === 'start');
  if (roots.length !== 1) {
    throw new Error(`星群页 ${slug} 起始节点数量异常（${roots.length}，应为 1）`);
  }

  // 3) 页内 Nodes 列表（第二来源，主要用于交叉校验文本/图标，这里记录 id→label）
  const node_list_rows = [];
  const listRe = /<div data-node-id="(\d+)" class="sp-node-name">([^<]*)<\/div>/g;
  let nm;
  while ((nm = listRe.exec(text))) {
    const id = Number(nm[1]);
    if (!Number.isFinite(id)) continue;
    node_list_rows.push({ id, label: decodeEntities(nm[2]).trim() });
  }

  const type_counts = {};
  for (const n of nodes) type_counts[n.type] = (type_counts[n.type] || 0) + 1;

  return {
    slug,
    root_node_id: roots[0].id,
    nodes,
    edges,
    node_list_rows,
    type_counts,
  };
}

// ------------------------------------------------------------------ 建图 / 边分类
/**
 * 从 root 做无向 BFS：首次发现新节点的边 = tree，其余 = cross。
 * 返回 { edges:[{a,b,kind}], max_depth, tree_edge_count, cross_edge_count, depths }
 */
function classifyEdges(rootId, nodes, edges) {
  const idSet = new Set(nodes.map((n) => n.id));
  const adj = new Map();
  for (const id of idSet) adj.set(id, []);
  const pairs = [];
  for (const e of edges) {
    if (!idSet.has(e.a) || !idSet.has(e.b)) continue;
    const a = Math.min(e.a, e.b);
    const b = Math.max(e.a, e.b);
    pairs.push({ a, b });
    adj.get(a).push(b);
    adj.get(b).push(a);
  }

  const treeKeys = new Set();
  const depths = new Map();
  if (idSet.has(rootId)) {
    const queue = [rootId];
    depths.set(rootId, 0);
    for (let qi = 0; qi < queue.length; qi += 1) {
      const u = queue[qi];
      for (const v of adj.get(u) || []) {
        if (depths.has(v)) continue;
        depths.set(v, depths.get(u) + 1);
        treeKeys.add(`${Math.min(u, v)}-${Math.max(u, v)}`);
        queue.push(v);
      }
    }
  }

  let maxDepth = 0;
  for (const d of depths.values()) maxDepth = Math.max(maxDepth, d);

  const out = pairs.map((p) => ({
    a: p.a,
    b: p.b,
    kind: treeKeys.has(`${p.a}-${p.b}`) ? 'tree' : 'cross',
  }));
  return {
    edges: out,
    max_depth: maxDepth,
    tree_edge_count: out.filter((e) => e.kind === 'tree').length,
    cross_edge_count: out.filter((e) => e.kind === 'cross').length,
    depths,
  };
}

// ------------------------------------------------------------------ 数据集组装
function normalizePages(pages) {
  const out = new Map();
  if (!pages) return out;
  if (pages instanceof Map) {
    for (const [slug, value] of pages) {
      if (typeof value === 'string' && slug) out.set(String(slug), value);
      else if (value && typeof value.html === 'string') out.set(String(slug), value.html);
    }
    return out;
  }
  if (Array.isArray(pages)) {
    for (const item of pages) {
      if (!item) continue;
      if (typeof item === 'string') continue;
      const slug = item.slug || item.constellation;
      const html = item.html != null ? item.html : item.text;
      if (slug && typeof html === 'string') out.set(slug, html);
    }
    return out;
  }
  if (typeof pages === 'object') {
    for (const [slug, value] of Object.entries(pages)) {
      if (typeof value === 'string') out.set(slug, value);
      else if (value && typeof value.html === 'string') out.set(slug, value.html);
      else if (value && typeof value.text === 'string') out.set(slug, value.text);
    }
  }
  return out;
}

function defaultSourceMeta() {
  return {
    site: SITE,
    index_url: INDEX_URL,
    license_note: '游戏数据版权归 XD Inc.；本文件仅用于个人规划器原型，不热链图标/外链资源。',
  };
}

/**
 * 组装数据集。
 * 入参：{ indexHtml, pages, now, sourceMeta, opts? }
 *   pages: { [slug]: html } 或 [{slug, html}]
 *   opts: { iconBase, constellationIconBase, localNodeIconCount }
 * 返回 dataset（schema 与内置 dataset 一致）。
 * 附加非枚举字段 _iconHrefs（nodeId→远程图标 URL）、_constellationIconHrefs（slug→URL），
 * 不参与 JSON 序列化，供 syncFromTlidb 做图标下载/回退。
 */
function buildDataset(input) {
  const o = input || {};
  if (typeof o.indexHtml !== 'string') throw new Error('buildDataset 缺少 indexHtml');
  const pages = normalizePages(o.pages);
  const nowDate = o.now instanceof Date ? o.now : o.now ? new Date(o.now) : new Date();
  const nowIso = Number.isNaN(nowDate.getTime()) ? new Date().toISOString() : nowDate.toISOString();
  const sourceMeta = o.sourceMeta || defaultSourceMeta();
  const opts = o.opts || {};
  const iconBase = String(opts.iconBase || o.iconBase || NODE_ICON_DIR).replace(/\/+$/, '');
  const constellationIconBase = String(
    opts.constellationIconBase || o.constellationIconBase || CONSTELLATION_ICON_DIR,
  ).replace(/\/+$/, '');

  const index = o.parsedIndex || parseIndex(o.indexHtml);
  const cards = index.constellations;
  if (!cards.length) throw new Error('索引页没有可用星群卡片');

  const constellations = [];
  const nodes = [];
  const edges = [];
  const texts = [];
  const textIndex = new Map();
  const iconHrefs = new Map();
  const constellationIconHrefs = new Map();
  const seenNodeIds = new Set();

  cards.forEach((card, ci) => {
    const html = pages.get(card.slug);
    if (typeof html !== 'string' || !html) throw new Error(`缺少星群页：${card.slug}`);
    const parsed = parseConstellationPage(html, { slug: card.slug });
    const nodeIds = new Set(parsed.nodes.map((n) => n.id));
    if (!nodeIds.has(parsed.root_node_id)) throw new Error(`${card.slug} 起始节点不在节点表中`);

    const cls = classifyEdges(parsed.root_node_id, parsed.nodes, parsed.edges);
    const isMainStarPool = card.type_label === '主星天赋';

    const startNodes = parsed.nodes.filter((n) => n.type === 'start');
    const nonStart = parsed.nodes.length - startNodes.length;
    if (card.declared_count > 0 && nonStart !== card.declared_count) {
      throw new Error(
        `${card.slug} 节点数与索引页声明不一致（页面 ${nonStart}，索引声明 ${card.declared_count}）`,
      );
    }

    for (const pn of parsed.nodes) {
      if (!nodeIds.has(pn.id)) continue;
      if (isLegacyMemberNode(pn)) continue;
      if (seenNodeIds.has(pn.id)) continue;
      seenNodeIds.add(pn.id);

      let type = pn.type;
      if (isMainStarPool && type !== 'start') type = 'main_star';

      const node = {
        id: pn.id,
        c: ci,
        type,
        x: pn.x,
        y: pn.y,
        w: pn.w,
        h: pn.h,
      };
      if (pn.texts && pn.texts.length) {
        const joined = pn.texts.join('\n');
        let ei = textIndex.get(joined);
        if (ei === undefined) {
          ei = texts.length;
          texts.push(joined);
          textIndex.set(joined, ei);
        }
        node.e = ei;
      }
      if (pn.n) node.n = pn.n;
      if (pn.extra != null) node.extra = pn.extra;
      node.ic = `${iconBase}/${pn.icon_file}`;
      nodes.push(node);
      if (pn.icon_href) iconHrefs.set(pn.id, pn.icon_href);
    }

    // 边：剔除指向 member / 未知节点的引用
    for (const e of cls.edges) {
      if (!nodeIds.has(e.a) || !nodeIds.has(e.b)) continue;
      edges.push({ a: e.a, b: e.b, kind: e.kind });
    }

    constellations.push({
      slug: card.slug,
      name_zh: card.name_zh,
      unlock_text: card.unlock_text,
      unlock_kind: card.unlock_kind,
      unlock_moment: card.unlock_moment,
      type_label: card.type_label,
      declared_count: card.declared_count,
      root_node_id: parsed.root_node_id,
      tree_node_count: parsed.nodes.length,
      edge_count: cls.edges.length,
      cross_edge_count: cls.cross_edge_count,
      max_depth: cls.max_depth,
      icon: `${constellationIconBase}/${card.slug}.webp`,
    });
    if (card.icon_href) constellationIconHrefs.set(card.slug, card.icon_href);
  });

  const startCount = nodes.filter((n) => n.type === 'start').length;
  const treeEdgeCount = edges.filter((e) => e.kind === 'tree').length;
  const crossEdgeCount = edges.length - treeEdgeCount;
  const localNodeIconCountRaw = Number(opts.localNodeIconCount);
  // 未显式提供本地图标文件数时，用「实际引用到的不同图标文件数」兜底（内置基线正好 136）
  const distinctNodeIconCount = new Set(
    nodes.map((n) => String(n.ic || '').split('/').pop()).filter(Boolean),
  ).size;
  const localNodeIconCount = Number.isFinite(localNodeIconCountRaw) ? localNodeIconCountRaw : distinctNodeIconCount;

  const stats = {
    constellation_count: constellations.length,
    tree_node_count: nodes.length,
    start_node_count: startCount,
    allocatable_node_count: nodes.length - startCount,
    edge_count: edges.length,
    tree_edge_count: treeEdgeCount,
    cross_edge_count: crossEdgeCount,
    nodes_with_coordinates: nodes.filter((n) => [n.x, n.y, n.w, n.h].every((v) => Number.isFinite(v))).length,
    text_count: texts.length,
    total_node_count: nodes.length,
    member_node_count: 0,
  };

  const nodeIconsMeta = {
    dir: NODE_ICON_DIR,
    manifest: 'data/node-icons-manifest.json',
    by_node: 'data/node-icons-by-node.json',
    count: localNodeIconCount,
    source: 'https://tlidb.com/cn/Void_Chart',
    note: '每个节点的圆形游戏图标（webp，随安装包内置，运行期不联网）；起始节点图标为星群 round 图标',
  };

  const dataset = {
    meta: {
      format: FORMAT,
      schema_version: SCHEMA_VERSION,
      dataset_version: DATASET_VERSION,
      season: SEASON,
      generated_at: nowIso,
      source: sourceMeta,
      field_map: { ...FIELD_MAP },
      point_caps: { ...index.point_caps },
      main_star_slug: index.main_star_slug || MAIN_STAR_SLUG,
      type_labels: { ...TYPE_LABELS },
      stats,
      notes: [...NOTES],
      icons: { node_icons: { ...nodeIconsMeta } },
      desktop: {
        season: SEASON,
        season_name: SEASON_NAME,
        filtered_member_nodes: (index.member_ids || []).slice(),
        filtered_member_edges: 0,
        source_file: 'tlidb.com/cn/Void_Chart（在线同步）',
        icons: {
          manifest: 'data/icons-manifest.json',
          dir: CONSTELLATION_ICON_DIR,
          count: constellations.filter((c) => c.icon).length,
        },
        node_icons: {
          dir: NODE_ICON_DIR,
          count: localNodeIconCount,
          covered_nodes: nodes.length,
          source: 'tlidb Void_Chart 27 个星群页 SVG <image xlink:href>',
        },
      },
    },
    constellations,
    nodes,
    edges,
    texts,
  };

  // 非枚举附加信息（不进 JSON / 不影响 diff）
  Object.defineProperty(dataset, '_iconHrefs', { value: iconHrefs, enumerable: false });
  Object.defineProperty(dataset, '_constellationIconHrefs', { value: constellationIconHrefs, enumerable: false });
  return dataset;
}

// ------------------------------------------------------------------ 校验
function countBy(list, fn) {
  const out = {};
  for (const item of list || []) {
    const key = fn(item);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

/**
 * 校验数据集（main 的 dataset:load 与同步落盘前都会调用）。
 * opts: { strict=true } strict=true 时要求 27 群 / 每群完整（declared_count 对齐）/ 树边连通
 * 返回 { ok, errors:[], warnings:[] }
 */
function validateDataset(dataset, opts) {
  const strict = !opts || opts.strict !== false;
  const errors = [];
  const warnings = [];
  const push = (msg) => errors.push(msg);

  if (!dataset || typeof dataset !== 'object') {
    return { ok: false, errors: ['数据集不是对象'], warnings };
  }
  const meta = dataset.meta;
  if (!meta || typeof meta !== 'object') push('缺少 meta');
  else if (meta.format !== FORMAT) push(`meta.format 不是 ${FORMAT}（实际 ${meta && meta.format}）`);

  const constellations = Array.isArray(dataset.constellations) ? dataset.constellations : [];
  const nodes = Array.isArray(dataset.nodes) ? dataset.nodes : [];
  const edges = Array.isArray(dataset.edges) ? dataset.edges : [];
  const texts = Array.isArray(dataset.texts) ? dataset.texts : [];
  if (!constellations.length) push('constellations 为空');
  if (!nodes.length) push('nodes 为空');
  if (strict && constellations.length !== 27) push(`constellations 数量应为 27，实际 ${constellations.length}`);
  if (strict && nodes.length < 1500) push(`nodes 数量应 ≥1500，实际 ${nodes.length}`);

  const caps = (meta && meta.point_caps) || {};
  if (Number(caps.star) !== DEFAULT_POINT_CAPS.star || Number(caps.prime) !== DEFAULT_POINT_CAPS.prime) {
    push(`point_caps 应为 92/4，实际 ${JSON.stringify(caps)}`);
  }

  // 节点基础字段与 id 唯一
  const nodeById = new Map();
  const seen = new Set();
  for (const n of nodes) {
    if (!n || typeof n !== 'object') {
      push('nodes 中存在非法条目');
      continue;
    }
    const id = Number(n.id);
    if (!Number.isFinite(id)) {
      push(`节点 id 非法：${JSON.stringify(n.id)}`);
      continue;
    }
    if (seen.has(id)) push(`节点 id 重复：${id}`);
    seen.add(id);
    nodeById.set(id, n);
    if (!Number.isInteger(n.c) || n.c < 0 || n.c >= constellations.length) push(`节点 ${id} 的 c 越界（${n.c}）`);
    if (!['start', 'small', 'medium', 'large', 'main_star'].includes(n.type)) push(`节点 ${id} 类型非法：${n.type}`);
    if (![n.x, n.y, n.w, n.h].every((v) => Number.isFinite(Number(v)))) push(`节点 ${id} 坐标非法`);
    if (!('ic' in n)) push(`节点 ${id} 缺少 ic 字段`);
    else if (n.ic != null && typeof n.ic !== 'string') push(`节点 ${id} 的 ic 非法：${typeof n.ic}`);
    if (n.e != null && (!Number.isInteger(n.e) || n.e < 0 || n.e >= texts.length)) push(`节点 ${id} 的 e 越界`);
    if (isLegacyMemberNode(n)) push(`节点 ${id} 属于应剔除的会员积分节点`);
  }

  // 词条表
  if (texts.some((t) => typeof t !== 'string' || !t.length)) push('texts 中存在空/非字符串词条');

  // 星群字段与逐群完整性
  let totalTree = 0;
  let totalCross = 0;
  const startIds = new Set();
  constellations.forEach((c, ci) => {
    if (!c || typeof c !== 'object') {
      push(`constellations[${ci}] 非法`);
      return;
    }
    if (!c.slug) push(`constellations[${ci}] 缺少 slug`);
    if (!c.name_zh) push(`constellations[${ci}] 缺少 name_zh`);
    if (!['time', 'deep', 'unknown'].includes(c.unlock_kind)) push(`${c.slug} unlock_kind 非法：${c.unlock_kind}`);
    if (!['星辰天赋', '主星天赋'].includes(c.type_label)) push(`${c.slug} type_label 非法：${c.type_label}`);
    const root = nodeById.get(Number(c.root_node_id));
    if (!root) push(`${c.slug} 的 root_node_id=${c.root_node_id} 不在 nodes 中`);
    else {
      if (root.type !== 'start') push(`${c.slug} 的起始节点 ${c.root_node_id} 类型不是 start`);
      if (root.c !== ci) push(`${c.slug} 的起始节点 c 不等于群下标`);
      startIds.add(root.id);
    }
    const own = nodes.filter((n) => n.c === ci);
    const ownNonStart = own.filter((n) => n.type !== 'start').length;
    const ownStarts = own.length - ownNonStart;
    const ownEdges = edges.filter((e) => nodeById.get(Number(e.a)) && nodeById.get(Number(e.a)).c === ci);
    const ownTree = ownEdges.filter((e) => e.kind === 'tree').length;
    const ownCross = ownEdges.filter((e) => e.kind === 'cross').length;
    totalTree += ownTree;
    totalCross += ownCross;
    if (strict) {
      if (ownStarts !== 1) push(`${c.slug} 起始节点数量 ${ownStarts}（应为 1）`);
      if (own.length !== Number(c.tree_node_count)) {
        push(`${c.slug} tree_node_count 不一致（字段 ${c.tree_node_count}，实际 ${own.length}）`);
      }
      if (ownNonStart !== Number(c.declared_count)) {
        push(`${c.slug} declared_count 不一致（字段 ${c.declared_count}，实际可分配 ${ownNonStart}）`);
      }
      if (ownEdges.length !== Number(c.edge_count)) {
        push(`${c.slug} edge_count 不一致（字段 ${c.edge_count}，实际 ${ownEdges.length}）`);
      }
      if (ownCross !== Number(c.cross_edge_count)) {
        push(`${c.slug} cross_edge_count 不一致（字段 ${c.cross_edge_count}，实际 ${ownCross}）`);
      }
      if (own.length > 0 && ownTree !== own.length - 1) {
        push(`${c.slug} 树边 ${ownTree} ≠ 节点数-1（${own.length - 1}），星群可能不连通或页面截断`);
      }
    }
  });

  // 边合法性
  const edgeKeys = new Set();
  for (const e of edges) {
    if (!e || typeof e !== 'object') {
      push('edges 中存在非法条目');
      continue;
    }
    const a = Number(e.a);
    const b = Number(e.b);
    if (!nodeById.has(a) || !nodeById.has(b)) {
      push(`边 ${e.a}-${e.b} 端点不在 nodes 中`);
      continue;
    }
    // 源站存在自环线（12124-12124），内置数据保留为 cross，这里不作非法处理
    if (!['tree', 'cross'].includes(e.kind)) push(`边 ${e.a}-${e.b} kind 非法：${e.kind}`);
    const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
    if (edgeKeys.has(key)) push(`边重复：${key}`);
    edgeKeys.add(key);
  }

  if (strict) {
    const expectTree = nodes.length - constellations.length;
    if (totalTree !== expectTree) push(`tree 边总数应为 ${expectTree}，实际 ${totalTree}`);
    if (startIds.size !== constellations.length) push(`起始节点总数 ${startIds.size}（应为 ${constellations.length}）`);
    if (meta && meta.stats) {
      const st = meta.stats;
      if (Number(st.tree_node_count) !== nodes.length) push('meta.stats.tree_node_count 与 nodes 数量不一致');
      if (Number(st.edge_count) !== edges.length) push('meta.stats.edge_count 与 edges 数量不一致');
      if (Number(st.text_count) !== texts.length) push('meta.stats.text_count 与 texts 数量不一致');
      if (Number(st.constellation_count) !== constellations.length) push('meta.stats.constellation_count 不一致');
    }
  }

  if (!errors.length && nodes.length !== 1569) {
    warnings.push(`节点总数 ${nodes.length}（本次内置基线为 1569）`);
  }
  if (!errors.length && edges.length !== 1560) {
    warnings.push(`边总数 ${edges.length}（本次内置基线为 1560）`);
  }
  if (!errors.length && texts.length !== 552) {
    warnings.push(`词条总数 ${texts.length}（本次内置基线为 552）`);
  }

  return { ok: errors.length === 0, errors, warnings };
}

// ------------------------------------------------------------------ 语义 diff
function resolvedText(dataset, node) {
  if (!node || node.e == null) return '';
  const arr = (dataset && dataset.texts) || [];
  const idx = Number(node.e);
  return Number.isInteger(idx) && idx >= 0 && idx < arr.length ? String(arr[idx]) : '';
}

function constellationSlugAt(dataset, cIndex) {
  const arr = (dataset && dataset.constellations) || [];
  const c = Number(cIndex);
  if (!Number.isInteger(c) || c < 0 || c >= arr.length) return '';
  return String((arr[c] && arr[c].slug) || '');
}

function edgeKey(e) {
  const a = Math.min(Number(e.a), Number(e.b));
  const b = Math.max(Number(e.a), Number(e.b));
  return `${a}-${b}-${e.kind}`;
}

function textSet(dataset) {
  const out = new Set();
  for (const t of (dataset && dataset.texts) || []) out.add(String(t));
  return out;
}

/**
 * 语义 diff：按 constellations[].slug / nodes[].id / 边端点（min-max+kind）对齐，
 * 词条按文本去重集合比较；不比较 generated_at。compareIcons=true 时把节点 ic / 星群 icon 也纳入。
 * 返回 { changed, constellations{added,removed,changed}, nodes{...}, edges{added,removed},
 *        texts{added,removed}, pointCapsSame, counts }
 * 同时返回 summary 字段（=上述结构副本），兼容契约 §7 的 diff.dataset.summary.changed 写法。
 */
function diffDatasets(prev, next, options) {
  const compareIcons = Boolean(options && options.compareIcons);
  const prevDs = prev && typeof prev === 'object' ? prev : { constellations: [], nodes: [], edges: [], texts: [] };
  const nextDs = next && typeof next === 'object' ? next : { constellations: [], nodes: [], edges: [], texts: [] };

  const summary = {
    changed: false,
    constellations: { added: 0, removed: 0, changed: 0 },
    nodes: { added: 0, removed: 0, changed: 0 },
    edges: { added: 0, removed: 0 },
    texts: { added: 0, removed: 0 },
    pointCapsSame: true,
    counts: {
      constellations: (nextDs.constellations || []).length,
      nodes: (nextDs.nodes || []).length,
      edges: (nextDs.edges || []).length,
      texts: (nextDs.texts || []).length,
    },
  };

  // 星群
  const prevConsts = new Map((prevDs.constellations || []).map((c) => [String(c.slug), c]));
  const nextConsts = new Map((nextDs.constellations || []).map((c) => [String(c.slug), c]));
  for (const [slug, c] of nextConsts) {
    const old = prevConsts.get(slug);
    if (!old) {
      summary.constellations.added += 1;
      continue;
    }
    const fields = [
      'name_zh',
      'unlock_text',
      'unlock_kind',
      'unlock_moment',
      'type_label',
      'declared_count',
      'root_node_id',
      'tree_node_count',
      'edge_count',
      'cross_edge_count',
      'max_depth',
    ];
    let changed = fields.some((f) => JSON.stringify(old[f]) !== JSON.stringify(c[f]));
    if (compareIcons && String(old.icon || '') !== String(c.icon || '')) changed = true;
    if (changed) summary.constellations.changed += 1;
  }
  for (const slug of prevConsts.keys()) {
    if (!nextConsts.has(slug)) summary.constellations.removed += 1;
  }

  // 节点
  const prevNodes = new Map((prevDs.nodes || []).map((n) => [Number(n.id), n]));
  const nextNodes = new Map((nextDs.nodes || []).map((n) => [Number(n.id), n]));
  for (const [id, n] of nextNodes) {
    const old = prevNodes.get(id);
    if (!old) {
      summary.nodes.added += 1;
      continue;
    }
    let changed = false;
    for (const f of ['x', 'y', 'w', 'h', 'type', 'n', 'extra']) {
      if (JSON.stringify(old[f]) !== JSON.stringify(n[f])) {
        changed = true;
        break;
      }
    }
    if (!changed && constellationSlugAt(prevDs, old.c) !== constellationSlugAt(nextDs, n.c)) changed = true;
    if (!changed && resolvedText(prevDs, old) !== resolvedText(nextDs, n)) changed = true;
    if (!changed && compareIcons && String(old.ic || '') !== String(n.ic || '')) changed = true;
    if (changed) summary.nodes.changed += 1;
  }
  for (const id of prevNodes.keys()) {
    if (!nextNodes.has(id)) summary.nodes.removed += 1;
  }

  // 边（按无向端点 + 分类）
  const prevEdges = new Set((prevDs.edges || []).map(edgeKey));
  const nextEdges = new Set((nextDs.edges || []).map(edgeKey));
  for (const key of nextEdges) if (!prevEdges.has(key)) summary.edges.added += 1;
  for (const key of prevEdges) if (!nextEdges.has(key)) summary.edges.removed += 1;

  // 词条
  const prevTexts = textSet(prevDs);
  const nextTexts = textSet(nextDs);
  for (const t of nextTexts) if (!prevTexts.has(t)) summary.texts.added += 1;
  for (const t of prevTexts) if (!nextTexts.has(t)) summary.texts.removed += 1;

  // 双池
  const oldCaps = (prevDs.meta && prevDs.meta.point_caps) || {};
  const newCaps = (nextDs.meta && nextDs.meta.point_caps) || {};
  summary.pointCapsSame =
    Number(oldCaps.star) === Number(newCaps.star) && Number(oldCaps.prime) === Number(newCaps.prime);

  summary.changed =
    summary.constellations.added +
      summary.constellations.removed +
      summary.constellations.changed +
      summary.nodes.added +
      summary.nodes.removed +
      summary.nodes.changed +
      summary.edges.added +
      summary.edges.removed +
      summary.texts.added +
      summary.texts.removed >
      0 || !summary.pointCapsSame;

  const plainSummary = JSON.parse(JSON.stringify(summary));
  return { ...summary, summary: plainSummary };
}

// ------------------------------------------------------------------ 落盘
function syncPaths(userDataDir) {
  const base = path.join(String(userDataDir || ''), 'sync');
  return {
    base,
    datasetPath: path.join(base, 'dataset.json'),
    metaPath: path.join(base, 'meta.json'),
    iconsDir: path.join(base, 'icons'),
  };
}

async function atomicWriteFile(file, data) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  // data 可为 string（utf8）或 Buffer（二进制图标）
  await fsp.writeFile(tmp, data);
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    try {
      await fsp.unlink(tmp);
    } catch {
      /* 忽略 */
    }
    throw err;
  }
}

/**
 * 读取并校验 userData/sync/dataset.json。
 * 返回 { ok, dataset?, text?, meta?, syncedAt?, path?, error? }
 */
function loadSyncedDataset(userDataDir) {
  const p = syncPaths(userDataDir);
  try {
    const text = fs.readFileSync(p.datasetPath, 'utf8');
    let dataset;
    try {
      dataset = JSON.parse(text);
    } catch (err) {
      return { ok: false, path: p.datasetPath, error: `同步数据集 JSON 解析失败：${err && err.message}` };
    }
    const validation = validateDataset(dataset);
    if (!validation.ok) {
      return { ok: false, path: p.datasetPath, error: `同步数据集校验失败：${validation.errors.join('；')}` };
    }
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(p.metaPath, 'utf8'));
    } catch {
      meta = null;
    }
    return {
      ok: true,
      dataset,
      text,
      meta,
      syncedAt: (meta && (meta.synced_at || meta.syncedAt)) || dataset.meta.generated_at || null,
      path: p.datasetPath,
    };
  } catch (err) {
    return { ok: false, path: p.datasetPath, error: String((err && err.message) || err) };
  }
}

/**
 * 原子写 userData/sync/dataset.json + userData/sync/meta.json。
 * 返回 { ok, datasetPath, metaPath, bytes, metaBytes, error? }
 */
async function saveSyncedDataset(userDataDir, dataset, meta) {
  const p = syncPaths(userDataDir);
  try {
    if (!dataset || typeof dataset !== 'object') throw new Error('dataset 不是对象');
    const validation = validateDataset(dataset);
    if (!validation.ok) throw new Error(`拒绝写入未通过校验的数据集：${validation.errors.join('；')}`);
    const counts = {
      constellations: (dataset.constellations || []).length,
      nodes: (dataset.nodes || []).length,
      edges: (dataset.edges || []).length,
      texts: (dataset.texts || []).length,
    };
    const metaOut = {
      synced_at: (meta && meta.synced_at) || new Date().toISOString(),
      source_url: (meta && meta.source_url) || INDEX_URL,
      source_counts: (meta && meta.source_counts) || counts,
      dataset_version: (meta && meta.dataset_version) || (dataset.meta && dataset.meta.dataset_version) || DATASET_VERSION,
      source_hashes: (meta && meta.source_hashes) || {},
      format: FORMAT,
      schema_version: (dataset.meta && dataset.meta.schema_version) || SCHEMA_VERSION,
    };
    // dataset 用紧凑 JSON（可能含 data: base64 图标），meta 用缩进便于诊断
    const datasetText = JSON.stringify(dataset);
    const metaText = `${JSON.stringify(metaOut, null, 2)}\n`;
    // dataset 先写 tmp 再 rename；随后写 meta（meta 更新意味着一次完整成功落盘）
    await atomicWriteFile(p.datasetPath, datasetText);
    await atomicWriteFile(p.metaPath, metaText);
    return {
      ok: true,
      datasetPath: p.datasetPath,
      metaPath: p.metaPath,
      bytes: Buffer.byteLength(datasetText, 'utf8'),
      metaBytes: Buffer.byteLength(metaText, 'utf8'),
      counts,
      meta: metaOut,
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err), datasetPath: p.datasetPath, metaPath: p.metaPath };
  }
}

// ------------------------------------------------------------------ 网络
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 无全局 fetch 时的 node:https/http 回退实现 */
function nodeHttpGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let mod;
    try {
      mod = /^https:/i.test(url) ? require('https') : require('http');
    } catch (err) {
      reject(err);
      return;
    }
    let req;
    try {
      req = mod.get(url, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      });
    } catch (err) {
      reject(err);
      return;
    }
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      try {
        req.destroy(new Error(`请求超时（${timeoutMs}ms）`));
      } catch {
        /* 忽略 */
      }
    });
  });
}

async function normalizeFetchResult(raw) {
  if (raw == null) throw new Error('网络响应为空');
  if (typeof raw === 'string') return { ok: true, status: 200, text: raw };
  if (typeof raw.text === 'function') {
    const text = await raw.text();
    const status = Number(raw.status) || 200;
    return { ok: raw.ok !== false && status >= 200 && status < 300, status, text: String(text == null ? '' : text) };
  }
  if (typeof raw.body === 'string') {
    const status = Number(raw.status) || 200;
    return { ok: raw.ok !== false && status >= 200 && status < 300, status, text: raw.body };
  }
  if (typeof raw.text === 'string') {
    const status = Number(raw.status) || 200;
    return { ok: raw.ok !== false && status >= 200 && status < 300, status, text: raw.text };
  }
  throw new Error('网络响应格式不支持（需 Response / {ok,status,text} / string）');
}

async function callFetch(fetchImpl, url, timeoutMs) {
  if (typeof fetchImpl === 'function') {
    const raw = await withTimeout(Promise.resolve(fetchImpl(url)), timeoutMs, `抓取 ${url}`);
    return normalizeFetchResult(raw);
  }
  if (typeof globalThis.fetch === 'function') {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const doFetch = globalThis.fetch(url, {
      signal: ctrl ? ctrl.signal : undefined,
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*' },
    });
    try {
      const raw = await withTimeout(doFetch, timeoutMs, `抓取 ${url}`);
      return await normalizeFetchResult(raw);
    } finally {
      if (ctrl) {
        try {
          ctrl.abort();
        } catch {
          /* 忽略 */
        }
      }
    }
  }
  const raw = await nodeHttpGet(url, timeoutMs);
  return normalizeFetchResult(raw);
}

/** 无全局 fetch 时的 node:https/http 二进制回退实现（图标用） */
function nodeHttpGetBuffer(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let mod;
    try {
      mod = /^https:/i.test(url) ? require('https') : require('http');
    } catch (err) {
      reject(err);
      return;
    }
    let req;
    try {
      req = mod.get(url, { headers: { 'user-agent': USER_AGENT, accept: 'image/webp,image/*,*/*' } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, buffer: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      });
    } catch (err) {
      reject(err);
      return;
    }
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      try {
        req.destroy(new Error(`请求超时（${timeoutMs}ms）`));
      } catch {
        /* 忽略 */
      }
    });
  });
}

/** 二进制响应归一化 → Buffer（支持 Response / {ok,status,body:Buffer|Uint8Array} / Buffer / base64 string） */
async function normalizeBinaryResult(raw) {
  if (raw == null) throw new Error('图标响应为空');
  if (Buffer.isBuffer(raw)) return { ok: true, status: 200, buffer: raw };
  if (raw instanceof Uint8Array) return { ok: true, status: 200, buffer: Buffer.from(raw) };
  if (raw instanceof ArrayBuffer) return { ok: true, status: 200, buffer: Buffer.from(new Uint8Array(raw)) };
  const status = Number(raw.status) || 200;
  const ok = raw.ok !== false && status >= 200 && status < 300;
  if (typeof raw.arrayBuffer === 'function') {
    const ab = await raw.arrayBuffer();
    return { ok, status, buffer: Buffer.from(new Uint8Array(ab)) };
  }
  if (raw.body != null) {
    if (Buffer.isBuffer(raw.body)) return { ok, status, buffer: raw.body };
    if (raw.body instanceof Uint8Array) return { ok, status, buffer: Buffer.from(raw.body) };
    if (typeof raw.body === 'string') return { ok, status, buffer: Buffer.from(raw.body, 'base64') };
  }
  if (typeof raw.text === 'string') return { ok, status, buffer: Buffer.from(raw.text, 'base64') };
  throw new Error('图标响应格式不支持（需 Response / Buffer / base64 文本）');
}

async function callFetchBinary(fetchImpl, url, timeoutMs) {
  if (typeof fetchImpl === 'function') {
    const raw = await withTimeout(Promise.resolve(fetchImpl(url)), timeoutMs, `下载 ${url}`);
    return normalizeBinaryResult(raw);
  }
  if (typeof globalThis.fetch === 'function') {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const doFetch = globalThis.fetch(url, {
      signal: ctrl ? ctrl.signal : undefined,
      headers: { 'user-agent': USER_AGENT, accept: 'image/webp,image/*,*/*' },
    });
    try {
      const raw = await withTimeout(doFetch, timeoutMs, `下载 ${url}`);
      return await normalizeBinaryResult(raw);
    } finally {
      if (ctrl) {
        try {
          ctrl.abort();
        } catch {
          /* 忽略 */
        }
      }
    }
  }
  const raw = await nodeHttpGetBuffer(url, timeoutMs);
  return normalizeBinaryResult(raw);
}

async function fetchText(url, options) {
  const opts = options || {};
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const retries = Number.isFinite(opts.retries) ? Math.max(0, Number(opts.retries)) : DEFAULT_RETRIES;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};
  const minBytes = Number.isFinite(opts.minBytes) ? opts.minBytes : MIN_PAGE_BYTES;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await callFetch(opts.fetchImpl, url, timeoutMs);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = String(res.text || '');
      if (text.length < minBytes) throw new Error(`响应内容过短（${text.length} 字节）`);
      return { ok: true, url, text, status: res.status };
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        logger(`抓取失败（第 ${attempt + 1} 次）：${url} ${err && err.message}；400ms 后重试`);
        await sleep(400 * (attempt + 1));
      }
    }
  }
  return { ok: false, url, error: String((lastErr && lastErr.message) || lastErr) };
}

async function runPool(items, worker, concurrency) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  if (!list.length) return out;
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  let cursor = 0;
  const runners = [];
  for (let i = 0; i < limit; i += 1) {
    runners.push(
      (async () => {
        for (;;) {
          const idx = cursor;
          cursor += 1;
          if (idx >= list.length) return;
          out[idx] = await worker(list[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return out;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text || '', 'utf8').digest('hex');
}

function isRemoteUrl(url) {
  return typeof url === 'string' && /^https?:/i.test(url);
}

// ------------------------------------------------------------------ 图标落盘 / 回退
function readLocalIconSet(appDir) {
  if (!appDir) return new Set();
  try {
    return new Set(fs.readdirSync(path.join(appDir, NODE_ICON_DIR)));
  } catch {
    return new Set();
  }
}

function iconFileName(ic) {
  if (typeof ic !== 'string' || !ic) return '';
  if (ic.startsWith('data:')) return '';
  return ic.split('/').pop().split('?')[0];
}

function buildFallbackFinder(dataset) {
  // 同群同类型 → 同群 → 任意 已有本地图标
  const byGroupType = new Map();
  const byGroup = new Map();
  let anyIcon = null;
  for (const n of dataset.nodes || []) {
    if (n.ic && iconFileName(n.ic)) {
      const key = `${n.c}|${n.type}`;
      if (!byGroupType.has(key)) byGroupType.set(key, n.ic);
      if (!byGroup.has(n.c)) byGroup.set(n.c, n.ic);
      if (!anyIcon) anyIcon = n.ic;
    }
  }
  return (node) => byGroupType.get(`${node.c}|${node.type}`) || byGroup.get(node.c) || anyIcon || null;
}

async function downloadIconBuffer(href, options) {
  const opts = options || {};
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const res = await callFetchBinary(opts.fetchImpl, href, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!res.buffer || !res.buffer.length) throw new Error('图标响应为空');
  return res.buffer;
}

/**
 * 物化节点图标：本地 app/data/node-icons 已有 → 保留相对路径；
 * 缺失 → 下载到 userData/sync/icons/<file>，并把节点 ic 换成 data:image/webp;base64,...；
 * 下载失败 → 同群同类型已有图标兜底，再缺 → null。
 * fixtures 模式不联网，缺失的一律走兜底。
 * 星群 icon 同理（本地 data/icons/<slug>.webp，缺失时下载并内联）。
 */
async function materializeIcons(dataset, options) {
  const opts = options || {};
  const appDir = opts.appDir || null;
  const iconsDir = opts.iconsDir || null;
  const offline = Boolean(opts.offline || opts.fixtures);
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};
  const stats = { localKept: 0, downloaded: 0, fallback: 0, nulled: 0, failed: 0, constellationDownloaded: 0, constellationFallback: 0 };
  if (!appDir) {
    // 没有 appDir 就无法判断本地是否已有图标：保留 buildDataset 给出的 data/node-icons/<file> 路径原样
    logger('未提供 appDir，跳过图标物化（保留 data/node-icons/<file> 路径）');
    return stats;
  }
  const localIcons = readLocalIconSet(appDir);
  const fallbackFor = buildFallbackFinder(dataset);
  const hrefs = dataset._iconHrefs instanceof Map ? dataset._iconHrefs : new Map();

  if (appDir) {
    // 本地 data/icons/<slug>.webp 是否齐全（不齐全时尽量下载）
    for (const c of dataset.constellations || []) {
      const localPath = path.join(appDir, CONSTELLATION_ICON_DIR, `${c.slug}.webp`);
      if (fs.existsSync(localPath)) continue;
      const href =
        (dataset._constellationIconHrefs instanceof Map && dataset._constellationIconHrefs.get(c.slug)) ||
        (isRemoteUrl(c.icon) ? c.icon : '');
      if (!offline && isRemoteUrl(href) && iconsDir) {
        try {
          await fsp.mkdir(iconsDir, { recursive: true });
          const buf = await downloadIconBuffer(href, opts);
          const iconPath = path.join(iconsDir, `${c.slug}.webp`);
          await atomicWriteFile(iconPath, buf);
          c.icon = `data:image/webp;base64,${buf.toString('base64')}`;
          stats.constellationDownloaded += 1;
          continue;
        } catch (err) {
          logger(`星群图标下载失败：${c.slug} ${err && err.message}`);
        }
      }
      c.icon = null;
      stats.constellationFallback += 1;
    }
  }

  // 缺失图标按文件名分组（多个节点常共用同一图标文件）
  const missingByFile = new Map();
  for (const n of dataset.nodes || []) {
    const file = iconFileName(n.ic);
    if (file && localIcons.has(file)) {
      n.ic = `${NODE_ICON_DIR}/${file}`;
      stats.localKept += 1;
      continue;
    }
    if (!file && typeof n.ic === 'string' && n.ic.startsWith('data:')) {
      stats.localKept += 1; // 已是内联图标
      continue;
    }
    if (file) {
      if (!missingByFile.has(file)) missingByFile.set(file, []);
      missingByFile.get(file).push(n);
    } else {
      const fb = fallbackFor(n);
      n.ic = fb;
      if (fb) stats.fallback += 1;
      else stats.nulled += 1;
    }
  }

  // 下载缺失图标（同一文件只下一次）
  for (const [file, nodeList] of missingByFile) {
    const sampleId = nodeList[0].id;
    const href = hrefs.get(sampleId) || `${CDN_ICON_BASE}${file}`;
    if (!offline && iconsDir && isRemoteUrl(href)) {
      try {
        await fsp.mkdir(iconsDir, { recursive: true });
        const buf = await downloadIconBuffer(href, opts);
        const target = path.join(iconsDir, file);
        await atomicWriteFile(target, buf);
        const dataUrl = `data:image/webp;base64,${buf.toString('base64')}`;
        for (const n of nodeList) n.ic = dataUrl;
        stats.downloaded += nodeList.length;
        continue;
      } catch (err) {
        stats.failed += 1;
        logger(`节点图标下载失败：${file}（${err && err.message}），改用兜底图标`);
      }
    }
    for (const n of nodeList) {
      const fb = fallbackFor(n);
      n.ic = fb;
      if (fb) stats.fallback += 1;
      else stats.nulled += 1;
    }
  }

  // 星群图标：本地缺失时尽力下载为内联 data URL；仍失败则置 null 让渲染层走几何兜底（契约允许）
  return stats;
}

// ------------------------------------------------------------------ 同步主流程
function readBundleDataset(appDir) {
  if (!appDir) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(appDir, 'data', 'dataset.json'), 'utf8'));
  } catch {
    return null;
  }
}

function resolveNow(now) {
  if (now instanceof Date) return new Date(now.getTime());
  if (typeof now === 'function') return new Date(now());
  if (now) {
    const d = new Date(now);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

/**
 * 同步主流程。
 * opts:
 *  - fixtures: 目录（离线模式，必含 Void_Chart.html + 27 个 <slug>.html）
 *  - fetchImpl: 注入的 fetch（默认 Node 全局 fetch / node:https 回退）
 *  - appDir: resources/app 绝对路径（用于读取本地图标、内置 dataset 做 diff）
 *  - userDataDir / iconsDir: 图标下载缓存目录（默认 <userDataDir>/sync/icons）
 *  - timeoutMs=25000, retries=1, concurrency=5
 *  - indexUrl, pageBaseUrl, sourceMeta, now, logger
 * 返回 { ok, dataset?, summary?, syncedAt?, source_hashes?, counts?, icons?, elapsedMs?, error? }
 * 失败绝不抛异常、不写 dataset（由调用方在成功后落盘）。
 */
async function syncFromTlidb(opts) {
  const options = opts || {};
  const startedAt = Date.now();
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const nowDate = resolveNow(options.now);
  const syncedAt = nowDate.toISOString();
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const retries = Number.isFinite(options.retries) ? Math.max(0, Number(options.retries)) : DEFAULT_RETRIES;
  const concurrency = Math.max(1, Math.min(Number(options.concurrency) || DEFAULT_CONCURRENCY, 6));
  // 兼容多种调用别名（验证脚本 / 主进程可能用不同命名）
  const fetchImpl = options.fetchImpl || options.fetch || options.fetchFn || null;
  const fixtures =
    options.fixtures || options.fixturesDir
      ? path.resolve(String(options.fixtures || options.fixturesDir))
      : null;
  const appDir = options.appDir || options.appRoot ? path.resolve(String(options.appDir || options.appRoot)) : null;
  const userDataDir = options.userDataDir || options.userData || null;
  const pageBaseUrl = String(options.pageBaseUrl || PAGE_BASE_URL).replace(/\/+$/, '') + '/';
  const indexUrl = String(options.indexUrl || INDEX_URL);
  const iconsDir = options.iconsDir
    ? path.resolve(String(options.iconsDir))
    : userDataDir
      ? syncPaths(userDataDir).iconsDir
      : appDir
        ? path.join(appDir, 'sync-icons-cache')
        : null;

  const sourceHashes = {};
  const pages = new Map();
  let indexHtml = '';

  try {
    // 1) 索引页
    if (fixtures) {
      const indexFile = path.join(fixtures, 'Void_Chart.html');
      if (!fs.existsSync(indexFile)) throw new Error(`fixtures 目录缺少 Void_Chart.html：${indexFile}`);
      indexHtml = fs.readFileSync(indexFile, 'utf8');
      sourceHashes.index = sha256(indexHtml);
      logger(`[fixtures] 读取索引页 ${indexFile}`);
    } else {
      const res = await fetchText(indexUrl, { fetchImpl: fetchImpl, timeoutMs, retries, logger });
      if (!res.ok) throw new Error(`抓取索引页失败：${res.error}`);
      indexHtml = res.text;
      sourceHashes.index = sha256(indexHtml);
      logger(`抓取索引页成功（${indexHtml.length} 字节）`);
    }

    const index = parseIndex(indexHtml);
    if (!index.constellations.length) throw new Error('索引页未解析到星群卡片');
    logger(`索引页解析：${index.constellations.length} 群，双池 ${index.point_caps.star}+${index.point_caps.prime}`);

    // 2) 星群页
    const cards = index.constellations;
    if (fixtures) {
      for (const card of cards) {
        const file = path.join(fixtures, `${card.slug}.html`);
        if (!fs.existsSync(file)) throw new Error(`fixtures 目录缺少星群页：${file}`);
        const html = fs.readFileSync(file, 'utf8');
        pages.set(card.slug, html);
        sourceHashes[card.slug] = sha256(html);
      }
      logger(`[fixtures] 读取 ${pages.size} 个星群页`);
    } else {
      const results = await runPool(
        cards,
        async (card) => {
          const url = `${pageBaseUrl}${encodeURIComponent(card.slug)}`;
          const res = await fetchText(url, { fetchImpl: fetchImpl, timeoutMs, retries, logger });
          return { slug: card.slug, res, url };
        },
        concurrency,
      );
      const failures = [];
      for (const r of results) {
        if (!r || !r.res.ok) {
          failures.push(`${r && r.slug ? r.slug : '?'}：${(r && r.res && r.res.error) || '未知错误'}`);
          continue;
        }
        pages.set(r.slug, r.res.text);
        sourceHashes[r.slug] = sha256(r.res.text);
      }
      if (failures.length) throw new Error(`抓取星群页失败（${failures.length} 个）：${failures.join('；')}`);
      logger(`抓取 ${pages.size} 个星群页成功`);
    }

    // 3) 组装 + 校验
    const localNodeIconCount = appDir ? readLocalIconSet(appDir).size : undefined;
    const dataset = buildDataset({
      indexHtml,
      pages,
      now: nowDate,
      sourceMeta: options.sourceMeta,
      opts: { iconBase: NODE_ICON_DIR, constellationIconBase: CONSTELLATION_ICON_DIR, localNodeIconCount },
    });
    const counts = {
      constellations: dataset.constellations.length,
      nodes: dataset.nodes.length,
      edges: dataset.edges.length,
      texts: dataset.texts.length,
    };
    logger(
      `解析结果：${counts.constellations} 群 / ${counts.nodes} 节点 / ${counts.edges} 边 / ${counts.texts} 词条，双池 ${JSON.stringify(dataset.meta.point_caps)}`,
    );

    let validation = validateDataset(dataset);
    if (!validation.ok) throw new Error(`解析结果校验失败：${validation.errors.slice(0, 8).join('；')}`);

    // 4) 与内置数据集语义 diff（供 UI 显示「已是最新 / 发现更新」）
    let summary = null;
    try {
      const bundled = readBundleDataset(appDir);
      if (bundled) {
        const diff = diffDatasets(bundled, dataset);
        summary = diff.summary;
      }
    } catch (err) {
      logger(`与内置数据集 diff 失败（忽略）：${err && err.message}`);
    }

    // 5) 图标物化（下载/兜底）；失败不影响主流程
    let icons = null;
    try {
      icons = await materializeIcons(dataset, {
        appDir,
        iconsDir,
        fixtures: Boolean(fixtures),
        fetchImpl: fetchImpl,
        timeoutMs: Math.min(timeoutMs, 20000),
        logger,
      });
    } catch (err) {
      logger(`图标物化失败（忽略）：${err && err.message}`);
      icons = { localKept: 0, downloaded: 0, fallback: 0, nulled: 0, failed: 1, error: String(err && err.message) };
    }

    // 图标替换后再校验一次（字段仍合法）
    validation = validateDataset(dataset);
    if (!validation.ok) throw new Error(`图标物化后校验失败：${validation.errors.slice(0, 8).join('；')}`);

    return {
      ok: true,
      dataset,
      summary,
      syncedAt,
      source_hashes: sourceHashes,
      counts,
      icons,
      warnings: validation.warnings,
      elapsedMs: Date.now() - startedAt,
      meta: {
        synced_at: syncedAt,
        source_url: indexUrl,
        source_counts: counts,
        dataset_version: dataset.meta.dataset_version,
        source_hashes: sourceHashes,
      },
    };
  } catch (err) {
    const message = String((err && err.message) || err);
    logger(`同步失败：${message}`);
    return {
      ok: false,
      error: message,
      elapsedMs: Date.now() - startedAt,
      source_hashes: sourceHashes,
    };
  }
}

// ------------------------------------------------------------------ 导出
module.exports = {
  // 契约要求的 8 个接口
  parseIndex,
  parseConstellationPage,
  buildDataset,
  validateDataset,
  diffDatasets,
  syncFromTlidb,
  loadSyncedDataset,
  saveSyncedDataset,
  // 常量 / 工具（main 与验证脚本会用到）
  INDEX_URL,
  PAGE_BASE_URL,
  SITE,
  FORMAT,
  SCHEMA_VERSION,
  DATASET_VERSION,
  TYPE_LABELS,
  DEFAULT_POINT_CAPS,
  NODE_ICON_DIR,
  CONSTELLATION_ICON_DIR,
  MEMBER_MIN,
  MEMBER_MAX,
  classifyEdges,
  isLegacyMemberNode,
  syncPaths,
  sha256,
};
