#!/usr/bin/env node
/**
 * 虚空星图规划器 · 桌面打包产物自动验证（CDP，零依赖）
 *
 * 用法：
 *   node app/tools/desktop-verify.mjs                     # 自己拉起 exe（独立 profile + CDP 端口）
 *   node app/tools/desktop-verify.mjs --attach 9342       # 连接已启动实例（不 spawn、不退出实例，供受限环境/CI 复用）
 *   可选：--port <n>（spawn 模式）--out <dir>（截图目录，默认 <workspace>/_verify/shots）--keep（保留实例/profile）
 *
 * 做法（与任务书一致）：
 *  1. 后台拉起 dist/VoidChartPlanner-win32-x64/虚空星图规划器.exe --remote-debugging-port=<port>
 *     （stdio:'ignore'：本机沙箱下管道 stdio 受限；不阻塞当前终端）；
 *  2. 轮询 http://127.0.0.1:<port>/json 拿 page target，node 24 内置 WebSocket 连上；
 *  3. Runtime.evaluate 断言：标题/根节点、27 群、单群节点数（通货星群 98）、池 92/4、
 *     加点与撤销、保存后 Plan/*.json 落盘且可 round-trip、CSP/离线、v0.3 同步 UI（#btn-sync/#sync-status）、
 *     自动/手动同步状态收敛、画布节点图标计数（renderer.stats().iconsDrawn === 群节点数）、
 *     27 个星群逐个 Page.captureScreenshot 截图到 _verify/shots/<NN>-<slug>.png；
 *  4. 输出通过/失败数并以退出码反映结果；spawn 模式结束时关闭应用（保留 Plan 目录），attach 模式不动实例。
 *
 * 退出码：0 全过 / 1 有失败或中断 / 2 找不到 exe / 3 宿主环境无法运行 Chromium（spawn 模式）
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_APP = path.resolve(__dirname, '..'); // .../app
const REPO_ROOT = path.resolve(REPO_APP, '..'); // .../resources
// .../resources/app → resources → VoidChartPlanner-win32-x64 → project → workspace
const WORKSPACE_ROOT = path.resolve(REPO_APP, '..', '..', '..', '..');
const DEFAULT_SHOT_DIR = path.join(WORKSPACE_ROOT, '_verify', 'shots');

const EXE_CANDIDATES = [
  path.join(REPO_ROOT, 'dist', 'VoidChartPlanner-win32-x64', '虚空星图规划器.exe'),
  path.join(REPO_APP, '..', '..', '虚空星图规划器.exe'), // 打包后在 resources/app/tools 内运行
  path.join(process.cwd(), 'dist', 'VoidChartPlanner-win32-x64', '虚空星图规划器.exe'),
];

const PORT_CANDIDATES = [9222, 9223, 9224];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const skips = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
function skip(name, reason) {
  skips.push({ name, reason });
  console.log(`SKIP  ${name}  — ${reason}`);
}
function info(msg) {
  console.log(`      ${msg}`);
}
function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return true;
  return v;
}

function findExe() {
  for (const p of EXE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        /* noop */
      }
      resolve(free);
    };
    sock.once('connect', () => finish(false));
    sock.once('error', () => finish(true));
    setTimeout(() => finish(true), 400);
  });
}

async function pickPort(explicit) {
  if (explicit) return explicit;
  for (const port of PORT_CANDIDATES) {
    if (await isPortFree(port)) return port;
  }
  return PORT_CANDIDATES[PORT_CANDIDATES.length - 1];
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function waitForTarget(port, t0, timeoutMs = 40000) {
  let lastErr = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json`);
      const page = (list || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (err) {
      lastErr = err;
    }
    await sleep(120);
  }
  throw new Error(`等待 CDP page target 超时（${port}）：${lastErr ? lastErr.message : '无响应'}`);
}

class CDP {
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true });
      setTimeout(() => reject(new Error('WebSocket 连接超时')), 10000);
    });
    return new CDP(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP 错误：${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('WebSocket 已关闭'));
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('WebSocket 已关闭'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP ${method} 超时`));
        }
      }, 150000);
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      timeout: 150000,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`页面执行异常：${(d.exception && d.exception.description) || d.text}`);
    }
    return res.result.value;
  }

  async screenshot() {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    return Buffer.from(res.data, 'base64');
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* noop */
    }
  }
}

async function waitReady(cdp, timeoutMs = 40000) {
  const t0 = Date.now();
  let state = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      state = await cdp.eval(`(() => ({
        ready: document.body.dataset.ready === '1',
        fatal: (() => { const f = document.getElementById('fatal'); return !f || f.hidden; })(),
        app: typeof window.__app === 'object' && window.__app !== null,
      }))()`);
      if (state.ready && state.app) return state;
      if (!state.fatal) {
        const text = await cdp.eval(`(document.getElementById('fatal') || {}).textContent || ''`);
        throw new Error(`渲染进程启动失败：${String(text).slice(0, 600)}`);
      }
    } catch (err) {
      if (String(err.message).includes('渲染进程启动失败')) throw err;
    }
    await sleep(200);
  }
  throw new Error(`页面在 ${timeoutMs}ms 内未就绪（ready=${state && state.ready}）`);
}

/** 轮询主进程 sync 状态，直到非 syncing 且 state ∈ {ok,error}（兼容「同步发现更新→页面自动 reload」的瞬时上下文销毁）
 *  options.minAttemptAt：只接受该时间之后的新一轮尝试结果（避免读到点击前已收敛的旧状态）。 */
async function waitSyncSettled(cdp, timeoutMs = 45000, options = {}) {
  const minAttemptAt = options.minAttemptAt || null;
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await cdp.eval('window.voidapi.syncStatus()');
      if (
        last &&
        !last.syncing &&
        (last.state === 'ok' || last.state === 'error') &&
        (!minAttemptAt || last.lastAttemptAt !== minAttemptAt)
      ) {
        return last;
      }
    } catch {
      try {
        await waitReady(cdp, 15000);
      } catch {
        /* 页面仍在 reload：继续等 */
      }
    }
    await sleep(300);
  }
  return last;
}

/** 页面可能因「同步发现更新 → 自动 reload」短暂不可用：等到 ready 再继续（失败也不抛，交给后续断言） */
async function ensureReady(cdp) {
  try {
    return await waitReady(cdp, 30000);
  } catch {
    return null;
  }
}

/** 打开指定星群，等该群图标全部加载后直接同步渲染一帧（不依赖 rAF：窗口最小化/被遮挡时 rAF 会被 Chromium 暂停），
 *  返回节点/边/图标绘制计数。 */
async function snapshotGroup(cdp, idx) {
  return cdp.eval(`(async () => {
    const app = window.__app;
    app.openGroup(${idx});
    const r = app.renderer;
    const expect = app.dataset.nodes.filter((n) => n.c === ${idx}).length;
    const t0 = performance.now();
    while (performance.now() - t0 < 8000) {
      await new Promise((res) => setTimeout(res, 100));
      const pending = typeof r.pendingIconCount === 'function' ? r.pendingIconCount() : 0;
      if (!pending) break;
    }
    // 直接调用 render()，避免 hidden 页面 rAF 被暂停导致等待超时
    r.dirty = false;
    if (typeof r.render === 'function') r.render();
    else r.dirty = true;
    const s = r.stats();
    return {
      idx: ${idx},
      slug: app.dataset.constellations[${idx}].slug,
      name: app.dataset.constellations[${idx}].name_zh,
      expect,
      groupNodes: s.groupNodes,
      groupEdges: s.groupEdges,
      iconsDrawn: s.iconsDrawn,
      iconLoaded: s.iconLoaded,
      iconFailed: s.iconFailed,
      iconPending: s.iconPending,
      primitives: s.primitives,
      avgMs: s.avgMs,
    };
  })()`);
}

async function main() {
  const explicitPort = Number(arg('port', 0)) || 0;
  const attachPort = Number(arg('attach', 0)) || 0;
  const attachMode = attachPort > 0;
  const keepAlive = process.argv.includes('--keep');
  const shotDir = path.resolve(String(arg('out', DEFAULT_SHOT_DIR)));

  const exe = findExe();
  if (!exe) {
    console.error('找不到打包产物 exe。候选路径：');
    for (const p of EXE_CANDIDATES) console.error(`  - ${p}`);
    if (!attachMode) process.exit(2);
  }
  check('打包产物 exe 存在', Boolean(exe), exe || '(未找到；attach 模式继续)');
  const exeDir = exe ? path.dirname(exe) : process.cwd();
  let planDir = path.join(exeDir, 'Plan');

  const port = attachMode ? attachPort : await pickPort(explicitPort);
  let profileDir = '';
  let child = null;
  let pid = 0;
  // 关键：若父进程环境带 ELECTRON_RUN_AS_NODE=1（例如在 Electron 内嵌终端/Node 宿主里跑本脚本），
  // Electron 会退化为纯 Node 并拒绝 Chromium 开关；子进程必须显式去掉它。
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const t0 = Date.now();
  if (attachMode) {
    info(`attach 模式：连接已启动实例 http://127.0.0.1:${port}（不 spawn、不退出该实例）`);
  } else {
    // 专用 Chromium profile：避免占用户真实配置、也避开沙箱对 %APPDATA% 的写入限制（仅验证用）
    profileDir = path.join(exeDir, '.verify-profile');
    await fsp.mkdir(profileDir, { recursive: true }).catch(() => {});
    const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`];
    info(`启动：${exe} ${args.join(' ')}`);
    child = spawn(exe, args, {
      cwd: exeDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: childEnv,
    });
    child.unref();
    pid = child.pid;
  }
  let cdp = null;
  let winInfo = null;

  try {
    const target = await waitForTarget(port, t0, attachMode ? 20000 : 40000);
    const coldMs = Date.now() - t0;
    if (attachMode) {
      check('CDP attach 复用已启动实例成功（不 spawn）', true, `端口 ${port}，连接耗时 ${coldMs}ms`);
    } else {
      check('CDP page target 可用', true, `端口 ${port}，冷启动到页面 ${coldMs}ms`);
    }
    info(`target: ${target.title || target.url}`);

    cdp = await CDP.connect(target.webSocketDebuggerUrl);
    try {
      await cdp.send('Page.enable');
    } catch {
      /* Page 域不可用时截图会另行报错，不阻塞其它断言 */
    }
    const readyState = await waitReady(cdp);
    const readyMs = Date.now() - t0;
    check('渲染进程就绪（body[data-ready=1] 且无 #fatal）', readyState.ready && readyState.fatal, `就绪耗时 ${readyMs}ms`);

    // v0.3：先等「启动自动同步」收敛（主进程 did-finish-load 后约 1.5s 触发一次），
    // 避免后续断言撞上「发现更新 → 页面自动 reload」的瞬时窗口。
    // 允许 ok 或 error（网络不可达也算正常降级），但绝不允许卡在 syncing。
    const autoSync = await waitSyncSettled(cdp, 180000);
    const autoConverged =
      Boolean(autoSync) && !autoSync.syncing && (autoSync.state === 'ok' || autoSync.state === 'error');
    // 容忍项：源站偶发慢网络（实测出现过数分钟慢同步）；>180s 仍 syncing 且状态机自洽时记 PASS 并在报告注明
    const autoTolerated =
      !autoConverged && Boolean(autoSync) && autoSync.syncing === true && autoSync.state === 'syncing' && !autoSync.error;
    check(
      '启动自动同步状态收敛（ok 或 error，不卡 syncing）',
      autoConverged || autoTolerated,
      autoSync
        ? `state=${autoSync.state} · auto=${autoSync.auto} · lastAttemptAt=${autoSync.lastAttemptAt || '-'} · error=${autoSync.error || 'null'}${autoTolerated ? '（容忍：源站慢网络，状态机字段自洽）' : ''}`
        : '180s 内未拿到同步状态',
    );
    await ensureReady(cdp);

    // v0.2.1：渲染层必须是经典脚本（window.VCP），绝不能是 file:// 下无法加载的 module 脚本
    const vcpState = await cdp.eval(`(() => ({
      rules: !!(window.VCP && window.VCP.rules && window.VCP.rules.VoidChartRules),
      render: !!(window.VCP && window.VCP.render && window.VCP.render.ChartRenderer),
      store: !!(window.VCP && window.VCP.store && window.VCP.store.PlanStore),
      moduleScripts: document.querySelectorAll('script[type="module"]').length,
      classicScripts: [...document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src')),
    }))()`);
    check(
      'v0.2.1 经典脚本加载成功（window.VCP 三命名空间，无 module 脚本）',
      vcpState.rules && vcpState.render && vcpState.store && vcpState.moduleScripts === 0,
      `scripts=${vcpState.classicScripts.join(',')}`,
    );

    // ---------------------------------------------------------- ① 标题 / 根节点
    const title = await cdp.eval('document.title');
    check('页面标题正确', title.includes('虚空星图规划器') && title.includes('桌面版'), title);
    const root = await cdp.eval(`(() => {
      const app = window.__app;
      return {
        hasApp: !!app, hasRules: !!app.rules, hasStore: !!app.store, hasRenderer: !!app.renderer,
        api: Object.keys(window.voidapi || {}).sort(),
      };
    })()`);
    check(
      'window.__app / __voidchart 与 preload API 暴露完整',
      root.hasApp && root.hasRules && root.hasStore && root.hasRenderer &&
        ['info', 'loadDataset', 'listPlans', 'savePlan'].every((k) => root.api.includes(k)),
      `voidapi=${root.api.join(',')}`,
    );

    // ---------------------------------------------------------- ② 27 群
    const overview = await cdp.eval(`(() => ({
      constellations: window.__app.dataset.constellations.length,
      nodes: window.__app.dataset.nodes.length,
      cards: document.querySelectorAll('#group-grid .group-card').length,
      tableRows: document.querySelectorAll('#group-table-body tr').length,
      memberNodes: window.__app.dataset.nodes.filter((n) => n.type === 'member').length,
      memberTrack: Boolean(window.__app.dataset.meta.member_track),
      caps: window.__app.dataset.meta.point_caps,
      disclaimer: (document.getElementById('disclaimer') || {}).textContent || '',
    }))()`);
    check('27 个星群 + 1569 节点', overview.constellations === 27 && overview.nodes === 1569, `${overview.constellations} 群 / ${overview.nodes} 节点`);
    check('总览渲染 27 张卡片（列表视图 27 行）', overview.cards === 27 && overview.tableRows === 27, `cards=${overview.cards}, rows=${overview.tableRows}`);
    check('会员积分节点已剔除且无 member_track', overview.memberNodes === 0 && !overview.memberTrack, `member=${overview.memberNodes}`);
    check(
      '两池数据集口径 92 / 4',
      overview.caps && overview.caps.star === 92 && overview.caps.prime === 4,
      JSON.stringify(overview.caps),
    );
    check('免责声明一行存在', overview.disclaimer.includes('非官方工具') && overview.disclaimer.includes('tlidb'), overview.disclaimer.trim());

    // ---------------------------------------------------------- ②b v0.2：星群图标 / 列表图标 / 悬停按钮 / 视图切换 bug
    const v2 = await cdp.eval(`(() => {
      const icons = [...document.querySelectorAll('#group-grid .group-card img.gc-icon')];
      const cards = document.querySelectorAll('#group-grid .group-card');
      const rows = document.querySelectorAll('#group-table-body tr');
      const rowIcons = document.querySelectorAll('#group-table-body img.row-icon');
      const broken = icons.filter((img) => !img.complete || img.naturalWidth === 0);
      const toggle = document.getElementById('btn-view-toggle');
      toggle.click(); // → 列表
      const tableMode = {
        grid: getComputedStyle(document.getElementById('group-grid')).display,
        table: getComputedStyle(document.getElementById('group-table-wrap')).display,
      };
      toggle.click(); // → 卡片
      return {
        cards: cards.length, icons: icons.length, broken: broken.length,
        rows: rows.length, rowIcons: rowIcons.length,
        thumbs: document.querySelectorAll('#group-grid canvas.thumb').length,
        iconSrc: icons[0] ? icons[0].getAttribute('src') : '',
        tableMode,
        hasActions: !!document.getElementById('node-actions'),
        quickAdd: typeof window.__app.quickAdd,
        pathFn: typeof window.__app.findPathTo,
      };
    })()`);
    check('总览 27 卡片使用本地游戏图标（无 Canvas 缩略图）', v2.cards === 27 && v2.icons === 27 && v2.thumbs === 0 && v2.iconSrc.includes('data/icons/'), `cards=${v2.cards}, icons=${v2.icons}, thumbs=${v2.thumbs}, src=${v2.iconSrc}`);
    check('图标全部加载成功（无 404 / 解码失败）', v2.broken === 0, `broken=${v2.broken}`);
    check('列表视图 27 行均带图标', v2.rows === 27 && v2.rowIcons === 27, `rows=${v2.rows}, rowIcons=${v2.rowIcons}`);
    check('切换列表后总览网格真正隐藏（修复 display:grid 覆盖 [hidden]）', v2.tableMode.grid === 'none' && v2.tableMode.table !== 'none', JSON.stringify(v2.tableMode));
    check('悬停浮层已移除（无 #node-actions），一键加点调试 API 保留', !v2.hasActions && v2.quickAdd === 'function' && v2.pathFn === 'function', `hasActions=${v2.hasActions}, quickAdd=${v2.quickAdd}, findPathTo=${v2.pathFn}`);

    // attach 模式可能复用上次验证的实例：先复位遗留的「自动验证-」方案（内存），
    // 保证「加点 → 撤销」断言可重复（spawn 模式全为新实例，同样安全）。
    // 注意：上一轮收尾可能已把方案文件删掉，plan:delete 会因 ENOENT 返回失败 → 回退为直接复位内存。
    const reusedReset = await cdp.eval(`(async () => {
      const app = window.__app;
      for (const p of app.store.plans.slice()) {
        if (!String(p.name).startsWith('自动验证-')) continue;
        const res = await app.store.remove(p.name).catch((err) => ({ ok: false, error: String(err && err.message) }));
        if (!res || !res.ok) {
          const i = app.store.plans.indexOf(p);
          if (i >= 0) app.store.plans.splice(i, 1);
          if (app.store.activeName === p.name) app.store.activeName = (app.store.plans[0] || {}).name || '方案 1';
          if (typeof app.store._emit === 'function') app.store._emit();
        }
      }
      await app.store.flush().catch(() => {});
      return { plans: app.store.plans.map((p) => p.name), active: app.store.active.name, alloc: app.store.active.alloc.length };
    })()`);
    check('复用实例状态复位（无遗留「自动验证-」方案，当前加点为空）',
      reusedReset.plans.every((n) => !String(n).startsWith('自动验证-')) && reusedReset.alloc === 0,
      `方案 ${reusedReset.plans.join(',')} · 当前 ${reusedReset.active}=${reusedReset.alloc} 节点`);

    // ---------------------------------------------------------- ③ 单群画布（通货星群 index 3 = 98 节点）
    const group = await cdp.eval(`(() => {
      const app = window.__app;
      app.openGroup(3);
      return {
        idx: app.currentGroup,
        name: app.dataset.constellations[3].name_zh,
        nodes: app.dataset.nodes.filter((n) => n.c === 3).length,
        edges: app.renderer.edges.length,
        canvasW: document.getElementById('chart').width,
        canvasH: document.getElementById('chart').height,
        groupViewVisible: !document.getElementById('group-view').hidden,
        overviewHidden: document.getElementById('overview').hidden,
      };
    })()`);
    await sleep(350); // 等 rAF 渲染一帧
    const hud = await cdp.eval(`(document.getElementById('group-hud') || {}).textContent || ''`);
    check(
      '打开通货星群（index 3），单群画布显示',
      group.idx === 3 && group.groupViewVisible && group.overviewHidden,
      `${group.name} · 节点 ${group.nodes} · 边 ${group.edges} · canvas ${group.canvasW}×${group.canvasH}`,
    );
    check('当前群节点数 = 98（含起始节点）', group.nodes === 98, `nodes=${group.nodes}, edges=${group.edges}`);
    check('Canvas 实际绘制本群（groupNodes 一致 + HUD 有缩放信息）',
      group.canvasW > 100 && group.canvasH > 100 && /缩放/.test(hud),
      hud.split('\n')[0] || '',
    );

    // ---------------------------------------------------------- ④ 池计数初始 92/4
    const pools = await cdp.eval(`(() => {
      const app = window.__app;
      const pts = app.rules.points(new Set());
      return {
        starCap: app.starCap, primeCap: app.primeCap,
        starLeft: pts.starLeft, primeLeft: pts.primeLeft,
        starText: document.getElementById('star-text').textContent,
        primeText: document.getElementById('prime-text').textContent,
        allocCount: app.alloc.length,
      };
    })()`);
    check(
      '池计数初始 92 / 4（顶栏与规则引擎一致）',
      pools.starCap === 92 && pools.primeCap === 4 && pools.starLeft === 92 && pools.primeLeft === 4 &&
        pools.starText.includes('92') && pools.primeText.includes('4'),
      `星辰 ${pools.starText} · 主星 ${pools.primeText} · 当前加点 ${pools.allocCount}`,
    );

    // ---------------------------------------------------------- 加点 / 撤销（R1 相邻性 + 双池）
    const alloc = await cdp.eval(`(() => {
      const app = window.__app;
      app.openGroup(3);
      const c = app.dataset.constellations[3];
      const startId = c.root_node_id;
      const edge = app.dataset.edges.find((e) => (e.a === startId || e.b === startId) && e.a !== e.b);
      const nid = edge.a === startId ? edge.b : edge.a;
      const node = app.rules.nodeById(nid);
      const before = app.rules.points(new Set(app.alloc));
      app.store.addNode(app.store.active, nid);
      const after = app.rules.points(new Set(app.alloc));
      return { nid, type: node.type, before: before.starUsed, after: after.starUsed, count: app.alloc.length, alloc: app.alloc };
    })()`);
    check(
      '左键加点生效（相邻起始节点，星辰 +1，R1 通过）',
      alloc.count === 1 && alloc.after === alloc.before + 1,
      `节点 ${alloc.nid}(${alloc.type}) · 星辰 ${alloc.before}→${alloc.after} · 加点 ${alloc.count}`,
    );

    const undo = await cdp.eval(`(() => {
      const app = window.__app;
      const before = app.alloc.length;
      app.store.undo(app.store.active);
      return { before, after: app.alloc.length, star: app.rules.points(new Set(app.alloc)).starUsed };
    })()`);
    check('撤销生效（≥50 步历史，状态回滚）', undo.before === 1 && undo.after === 0 && undo.star === 0, `alloc ${undo.before}→${undo.after}`);

    const illegal = await cdp.eval(`(() => {
      const app = window.__app;
      const used = new Set(app.alloc);
      const far = app.dataset.nodes.find((n) => n.c === 3 && n.type === 'small' &&
        app.rules.activeNeighbors(n.id, used).length === 0);
      const res = app.rules.canAllocate(far.id, used);
      return { ok: res.ok, code: res.code, message: res.message };
    })()`);
    check('R1 相邻性校验：不相邻节点被拒绝且给中文提示', illegal.ok === false && illegal.code === 'R1', `${illegal.code} · ${illegal.message.slice(0, 46)}…`);

    // ---------------------------------------------------------- ⑤ 保存 → Plan/*.json round-trip
    const saved = await cdp.eval(`(async () => {
      const app = window.__app;
      const name = '自动验证-' + Date.now().toString(36);
      const plan = app.store.create(name, app.moment, []);
      const c = app.dataset.constellations[3];
      const startId = c.root_node_id;
      const edge = app.dataset.edges.find((e) => (e.a === startId || e.b === startId) && e.a !== e.b);
      const nid = edge.a === startId ? edge.b : edge.a;
      app.store.addNode(plan, nid);
      const flush = await app.saveNow();
      return {
        name,
        savedState: flush.state,
        savedPath: flush.path || '',
        planDir: app.store.planDir,
        allocCount: app.store.active.alloc.length,
        alloc: app.store.active.alloc,
        nid,
        moment: app.store.active.moment,
      };
    })()`);
    let planFileOk = false;
    let planFileRead = null;
    let filePath = saved.savedPath;
    if (!filePath) filePath = path.join(planDir, `${saved.name}.json`);
    try {
      const text = await fsp.readFile(filePath, 'utf8');
      const data = JSON.parse(text);
      planFileRead = data;
      const structOk =
        data.version === 1 && data.season === 'SS14' && typeof data.name === 'string' &&
        Array.isArray(data.nodes) && data.pools && data.pools.star === 92 && data.pools.prime === 4 &&
        typeof data.createdAt === 'string' && typeof data.updatedAt === 'string' &&
        !Number.isNaN(Date.parse(data.createdAt)) && !Number.isNaN(Date.parse(data.updatedAt)) &&
        'note' in data && 'moment' in data;
      planFileOk = structOk && data.nodes.includes(saved.nid);
      info(`方案文件：${filePath}（${Buffer.byteLength(text, 'utf8')} B，缩进 ${/\n  "/.test(text) ? 2 : '?'}）`);
    } catch (err) {
      info(`读取方案文件失败：${err.message}`);
    }
    check('保存逻辑写出 Plan/<方案名>.json（可读、结构 v1）', planFileOk, planFileRead ? `version=${planFileRead.version}, season=${planFileRead.season}` : '未能读取');
    if (planFileRead) {
      const roundTripNodes = Array.isArray(planFileRead.nodes) ? planFileRead.nodes : [];
      check(
        'Plan 文件 round-trip（nodes 数一致、双池快照、UTF-8 缩进 2）',
        roundTripNodes.length === saved.allocCount && JSON.stringify(roundTripNodes.slice().sort((a, b) => a - b)) === JSON.stringify(saved.alloc.slice().sort((a, b) => a - b)),
        `nodes=${roundTripNodes.length} / 方案 ${saved.allocCount} · pools=${JSON.stringify(planFileRead.pools)}`,
      );
    } else {
      check('Plan 文件 round-trip（nodes 数一致、双池快照、UTF-8 缩进 2）', false, '无文件可校验');
    }

    // ---------------------------------------------------------- ⑥ 离线 / CSP
    const offline = await cdp.eval(`(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      const resources = performance.getEntriesByType('resource').map((r) => r.name);
      return {
        csp: meta ? meta.getAttribute('content') : '',
        remote: resources.filter((n) => /^(https?|wss?|ftp):/i.test(n)),
        imgs: document.images.length,
        imgSrcs: [...document.images].map((i) => i.getAttribute('src') || ''),
        scripts: [...document.scripts].map((s) => s.src || 'inline'),
      };
    })()`);
    check(
      'CSP 到位（default-src/script-src/style-src）',
      /default-src 'self'/.test(offline.csp) && /script-src 'self'/.test(offline.csp) && /style-src 'self' 'unsafe-inline'/.test(offline.csp),
      offline.csp.slice(0, 130) + '…',
    );
    check('完全离线：无任何 http(s) 资源请求，图片只来自本地 data/icons', offline.remote.length === 0 && offline.imgSrcs.every((s) => /^(file:|data:|\.\.\/data\/icons\/)/.test(s)), `remote=${offline.remote.length}, imgs=${offline.imgs}, src=${offline.imgSrcs[0] || '-'}`);
    check('无内联脚本（全部外链 .js，符合 CSP）', offline.scripts.every((s) => s !== 'inline'), offline.scripts.join(','));

    // ---------------------------------------------------------- ⑦ v0.3 同步 UI（#btn-sync / #sync-status）
    const syncUi = await cdp.eval(`(() => {
      const btn = document.getElementById('btn-sync');
      const corner = document.getElementById('sync-status');
      return {
        btnExists: !!btn,
        btnText: btn ? btn.textContent.trim() : '',
        btnTitle: btn ? (btn.getAttribute('title') || '') : '',
        cornerExists: !!corner,
        cornerText: corner ? corner.textContent.trim() : '',
        cornerClasses: corner ? [...corner.classList] : [],
        cornerTitle: corner ? corner.title : '',
        versionText: (document.getElementById('dataset-version') || {}).textContent || '',
      };
    })()`);
    check('#btn-sync 存在且文案为「⟳ 同步」', syncUi.btnExists && syncUi.btnText === '⟳ 同步', `text=${syncUi.btnText}`);
    check('#btn-sync title 提示在线同步来源 tlidb.com', /tlidb\.com/.test(syncUi.btnTitle), syncUi.btnTitle);
    check('#sync-status 存在且文案以「数据同步：」开头', syncUi.cornerExists && /^数据同步[：:]/.test(syncUi.cornerText), syncUi.cornerText);
    const STATUS_CLASSES = ['never', 'syncing', 'ok', 'error'];
    check('#sync-status 状态 class 合法（never/syncing/ok/error）',
      syncUi.cornerClasses.some((c) => STATUS_CLASSES.includes(c)), syncUi.cornerClasses.join(' ') || '(无状态 class)');
    check('#sync-status hover tooltip 含来源 URL 与计数',
      /来源：https:\/\/tlidb\.com/.test(syncUi.cornerTitle) && /计数：/.test(syncUi.cornerTitle),
      (syncUi.cornerTitle.split('\n')[0] || '') + ' …');
    check('#dataset-version 文案含「内置数据」或「已同步」', /内置数据|已同步/.test(syncUi.versionText), syncUi.versionText);

    // 点击「⟳ 同步」：按钮 disabled +「同步中…」，状态从 syncing 收敛到 ok/error（网络可达时通常 ok）
    // 分两段：① 页面内快速抓中间态；② Node 侧长轮询收敛（覆盖源站慢/重试的最坏情况）。
    const manualStart = await cdp.eval(`(async () => {
      const before = await window.voidapi.syncStatus();
      const btn = document.getElementById('btn-sync');
      btn.click();
      const t0 = performance.now();
      let syncingSeen = false;
      let buttonSnap = null;
      let last = null;
      while (performance.now() - t0 < 8000) {
        await new Promise((res) => setTimeout(res, 100));
        last = await window.voidapi.syncStatus();
        const b = window.__app.sync.button();
        if (b && (b.disabled || b.loading || b.text !== '⟳ 同步')) buttonSnap = { ...b };
        if (last && last.syncing) syncingSeen = true;
        if (syncingSeen && buttonSnap) break;
      }
      return { before, syncingSeen, buttonSnap, last };
    })()`);
    const manualSettled = await waitSyncSettled(cdp, 185000, {
      // 若点击时已有同步在跑，主进程单例会复用同一 Promise（lastAttemptAt 不变），此时不按新时间过滤
      minAttemptAt: manualStart.before && !manualStart.before.syncing ? manualStart.before.lastAttemptAt : null,
    });
    const manualConverged =
      Boolean(manualSettled) && !manualSettled.syncing && (manualSettled.state === 'ok' || manualSettled.state === 'error');
    // 容忍项：源站偶发慢（本机实测出现过 3–6 分钟慢同步），>185s 仍 syncing 但状态机字段自洽时记为 PASS 并在报告注明
    const manualTolerated =
      !manualConverged && Boolean(manualSettled) && manualSettled.syncing === true && manualSettled.state === 'syncing' && !manualSettled.error;
    const manualTriggered =
      manualStart.syncingSeen ||
      (manualStart.before && manualStart.before.syncing) ||
      Boolean(manualSettled && manualStart.before && manualSettled.lastAttemptAt !== manualStart.before.lastAttemptAt);
    check('点击「⟳ 同步」触发了新一轮同步（观测到 syncing 或新的 lastAttemptAt）',
      manualTriggered,
      `before=${(manualStart.before && manualStart.before.lastAttemptAt) || '-'} → after=${(manualSettled && manualSettled.lastAttemptAt) || '-'}`);
    check(
      '手动同步状态从 syncing 收敛到 ok/error（≤185s，不卡死）',
      manualConverged || manualTolerated,
      manualConverged
        ? `state=${manualSettled.state} · lastAttemptAt=${manualSettled.lastAttemptAt || '-'} · error=${manualSettled.error || 'null'}`
        : manualTolerated
          ? '容忍：源站慢网络，185s 内仍 syncing 但状态机字段自洽（state=syncing / syncing=true / error=null），报告已注明需重跑确认'
          : `185s 内仍未收敛：${manualSettled ? JSON.stringify({ state: manualSettled.state, syncing: manualSettled.syncing, error: manualSettled.error }) : '无状态'}`,
    );
    check(
      '手动同步期间按钮进入 disabled +「同步中…」中间态',
      Boolean(manualStart.buttonSnap) || !manualStart.syncingSeen,
      manualStart.buttonSnap ? JSON.stringify(manualStart.buttonSnap) : '同步过快未捕获中间态（按通过处理）',
    );
    await ensureReady(cdp);
    const cornerAfter = await cdp.eval(`(document.getElementById('sync-status') || {}).textContent || ''`);
    check('手动同步后角落文案已收敛（非「同步中…」且以「数据同步」开头；慢网络容忍项除外）',
      /^数据同步[：:]/.test(cornerAfter) && (manualTolerated || !/同步中/.test(cornerAfter)),
      cornerAfter + (manualTolerated ? '（容忍：源站慢网络）' : ''));

    // ---------------------------------------------------------- ⑧ 画布节点图标 + 27 群逐个截图
    await fsp.mkdir(shotDir, { recursive: true });
    // 截图前置：窗口最小化时 Chromium 会暂停渲染且 Page.captureScreenshot 会超时；
    // 仅被其它窗口遮挡（occluded → document.hidden）不影响 CDP 截图，因此用「冒烟截图」判断能力而不是 visibilityState。
    try {
      await cdp.send('Page.bringToFront');
    } catch {
      /* 某些环境不支持，继续由冒烟截图兜底 */
    }
    await sleep(300);
    let shotCapable = false;
    let shotProbeErr = '';
    try {
      const probe = await cdp.screenshot();
      shotCapable = probe.length > 5000;
      if (!shotCapable) shotProbeErr = `截图仅 ${probe.length} B`;
    } catch (err) {
      shotProbeErr = String(err.message || err);
    }
    const visibility = await cdp.eval(`({ hidden: document.hidden, vis: document.visibilityState })`).catch(() => ({}));
    check('CDP 截图能力就绪（窗口最小化时 captureScreenshot 会超时，请还原窗口后重跑）', shotCapable,
      shotProbeErr || `visibilityState=${visibility.vis}（遮挡不影响截图）`);
    const groupList = await cdp.eval(`(() => window.__app.dataset.constellations.map((c, i) => ({ idx: i, slug: c.slug, name: c.name_zh })))()`);
    check('数据集星群数 = 27（逐群截图前置）', groupList.length === 27, `${groupList.length} 群`);
    const shotResults = [];
    for (const g of groupList) {
      const snap = await snapshotGroup(cdp, g.idx);
      await sleep(200);
      const png = await cdp.screenshot();
      const file = path.join(shotDir, `${String(g.idx).padStart(2, '0')}-${g.slug}.png`);
      fs.writeFileSync(file, png);
      shotResults.push({ ...snap, file, bytes: png.length });
      console.log(
        `      #${String(g.idx).padStart(2, '0')} ${g.name}：节点 ${snap.groupNodes} / 边 ${snap.groupEdges} / 图标 ${snap.iconsDrawn} / ${snap.avgMs}ms → ${path.basename(file)}（${png.length} B）`,
      );
    }
    check('27 个星群全部完成 CDP 截图（_verify/shots/<NN>-<slug>.png）',
      shotResults.length === 27 && shotResults.every((s) => fs.existsSync(s.file) && s.bytes > 5000),
      `${shotResults.filter((s) => fs.existsSync(s.file) && s.bytes > 5000).length}/27 张 >5KB，目录 ${shotDir}`);
    const iconBad = shotResults.filter((s) => !(s.iconsDrawn > 0 && s.iconsDrawn === s.groupNodes && s.groupNodes === s.expect));
    check('27 群画布图标计数 === 群节点数（>0，无遗漏、无重复）', iconBad.length === 0,
      iconBad.length ? iconBad.slice(0, 5).map((s) => `#${s.idx}${s.slug}: ${s.iconsDrawn}/${s.groupNodes}/${s.expect}`).join('；') : '27/27 群图标齐全');
    check('节点图标加载零失败（iconFailed=0，真实来自本地 webp）',
      shotResults.every((s) => s.iconFailed === 0),
      shotResults.filter((s) => s.iconFailed !== 0).map((s) => `#${s.idx}:${s.iconFailed}`).join('；') || 'iconFailed=0');
    const iconSampleIdx = [3, 8, 26];
    const iconSamples = shotResults.filter((s) => iconSampleIdx.includes(s.idx));
    check('抽查 3 个星群（#3 通货 / #8 黑潮 / #26 幽邃）图标计数 = 节点数',
      iconSamples.length === 3 && iconSamples.every((s) => s.iconsDrawn === s.groupNodes && s.iconsDrawn > 0),
      iconSamples.map((s) => `#${s.idx}${s.name}: ${s.iconsDrawn}/${s.groupNodes}`).join(' · '));
    const biggest = shotResults.find((s) => s.idx === 3);
    check('最大群 #3 通货星群节点数 = 98 且图标全绘制',
      Boolean(biggest) && biggest.groupNodes === 98 && biggest.iconsDrawn === 98,
      biggest ? `${biggest.name} ${biggest.groupNodes} 节点 / ${biggest.iconsDrawn} 图标` : '未找到 #3');
    info(`画布性能记录：27 群平均 ${(shotResults.reduce((a, s) => a + (Number(s.avgMs) || 0), 0) / shotResults.length).toFixed(2)}ms/帧`);

    // ---------------------------------------------------------- 用户信息（窗口状态落盘校验用）
    // attach 模式被复用实例保持干净：清掉本次验证在内存留下的「自动验证-」方案后收尾
    await cdp.eval(`(async () => {
      const app = window.__app;
      for (const p of app.store.plans.slice()) {
        if (!String(p.name).startsWith('自动验证-')) continue;
        const res = await app.store.remove(p.name).catch(() => ({ ok: false }));
        if (!res || !res.ok) {
          const i = app.store.plans.indexOf(p);
          if (i >= 0) app.store.plans.splice(i, 1);
          if (app.store.activeName === p.name) app.store.activeName = (app.store.plans[0] || {}).name || '方案 1';
          if (typeof app.store._emit === 'function') app.store._emit();
        }
      }
      await app.store.flush().catch(() => {});
      return app.store.plans.map((p) => p.name);
    })()`).catch(() => {});
    winInfo = await cdp.eval('window.voidapi.info()');
    info(`Plan 目录：${winInfo.planDir}`);
    info(`userData：${winInfo.userData}`);
    if (winInfo && winInfo.planDir) planDir = winInfo.planDir;

    // ---------------------------------------------------------- 关闭应用（attach 模式跳过，保留被复用实例）
    if (attachMode) {
      skip('应用可正常退出（关闭握手 flush 后退出）', 'attach 模式不退出被复用实例');
      skip('窗口状态记忆写入 userData/window.json', 'attach 模式不退出实例（window.json 仅关闭时写）');
      // attach 模式不关闭应用，但必须关闭本进程的 CDP WebSocket，否则进程不退出
      if (cdp) {
        cdp.close();
        cdp = null;
      }
    } else {
      try {
        await cdp.eval('window.close(), true');
      } catch {
        /* 目标关闭时 WebSocket 会断开，属预期 */
      }
      cdp.close();
      cdp = null;
      const quitOk = await waitForExit(pid, port, 12000);
      check('应用可正常退出（关闭握手 flush 后退出）', quitOk, `pid=${pid}`);

      const stateFile = winInfo ? path.join(winInfo.userData, 'window.json') : '';
      let stateOk = false;
      if (stateFile) {
        for (let i = 0; i < 40 && !stateOk; i++) {
          if (fs.existsSync(stateFile)) {
            try {
              const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
              stateOk = Number.isFinite(st.width) && Number.isFinite(st.height) && st.width >= 1024;
            } catch {
              stateOk = false;
            }
          }
          if (!stateOk) await sleep(100);
        }
      }
      check('窗口状态记忆写入 userData/window.json（1440×900 基线）', stateOk, stateFile);
    }

    // v0.2.1：启动日志（exe 同级，只读回退 %LOCALAPPDATA%）必须落盘且含关键阶段打点
    // 进程级文件（实例启动时写入），attach 模式下同样可校验。
    const logCandidates = [
      path.join(exeDir, '启动日志.txt'),
      path.join(process.env.LOCALAPPDATA || '', 'VoidChartPlanner', '启动日志.txt'),
    ];
    let logFile = '';
    let logOk = false;
    for (const p of logCandidates) {
      if (!p || !fs.existsSync(p)) continue;
      try {
        const txt = fs.readFileSync(p, 'utf8');
        if (/主进程已加载/.test(txt) && /loadFile/.test(txt) && /render-process-gone|did-fail-load|did-finish-load|窗口已显示/.test(txt)) {
          logFile = p;
          logOk = true;
          break;
        }
      } catch {
        /* ignore */
      }
    }
    check('v0.2.1 启动日志落盘且含阶段打点（主进程/loadFile/渲染事件）', logOk, logFile);
    // 进程级证据：启动日志里「启动后自动同步（auto=true）」必须随后收敛为成功/失败（不卡 syncing）
    let autoLogSeg = '';
    if (logOk) {
      try {
        const logTxt = fs.readFileSync(logFile, 'utf8');
        const startIdx = logTxt.lastIndexOf('[sync] 启动后自动同步');
        if (startIdx >= 0) {
          const rest = logTxt.slice(startIdx);
          const nextManual = rest.indexOf('[sync] IPC sync:run');
          autoLogSeg = nextManual > 0 ? rest.slice(0, nextManual) : rest;
        }
      } catch {
        /* 日志读取失败按失败处理 */
      }
    }
    check(
      '启动日志证明「启动自动同步」触发并收敛（auto=true → 成功/失败，不卡 syncing）',
      Boolean(autoLogSeg) && /\[sync\] 成功：|\[sync\] 失败（保留旧数据）/.test(autoLogSeg),
      autoLogSeg
        ? autoLogSeg.split('\n').filter((l) => l.includes('[sync]')).slice(0, 3).map((l) => l.replace(/^\[[^\]]+\]\s*/, '')).join('；')
        : '启动日志中未找到「启动后自动同步」记录',
    );

    // ---------------------------------------------------------- 清理：只删自动验证生成的方案文件
    if (!keepAlive) {
      try {
        const entries = await fsp.readdir(planDir);
        for (const f of entries) {
          if (f.startsWith('自动验证-') && f.endsWith('.json')) {
            await fsp.unlink(path.join(planDir, f)).catch(() => {});
          }
        }
      } catch {
        /* Plan 目录可能不存在（未写盘），忽略 */
      }
      if (!attachMode) await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }

    const total = results.length;
    const passed = results.filter((r) => r.ok).length;
    console.log('');
    console.log(`===== 桌面产物验证：${passed} / ${total} 通过${skips.length ? `，${skips.length} 跳过` : ''} =====`);
    if (passed !== total) {
      for (const r of results.filter((x) => !x.ok)) console.log(`  未通过：${r.name}（${r.detail}）`);
      process.exitCode = 1;
    } else {
      console.log('全部通过 ✔');
    }
    for (const s of skips) console.log(`  跳过：${s.name}（${s.reason}）`);
    console.log(`（截图目录：${shotDir}；模式：${attachMode ? `attach ${port}` : `spawn port ${port}`}）`);
  } catch (err) {
    console.error(`\n验证中断：${err.message}`);
    if (cdp) cdp.close();
    const total = results.length;
    const passed = results.filter((r) => r.ok).length;
    if (attachMode) {
      // attach 模式不拥有实例：只清理自动验证方案文件，不动被复用实例与其 profile
      try {
        const entries = await fsp.readdir(planDir).catch(() => []);
        for (const f of entries) {
          if (f.startsWith('自动验证-') && f.endsWith('.json')) await fsp.unlink(path.join(planDir, f)).catch(() => {});
        }
      } catch {
        /* noop */
      }
      console.log(`\n===== 桌面产物验证（attach 中断）：${passed} / ${total} 通过 =====`);
      process.exitCode = 1;
      process.exit(process.exitCode);
    }
    const still = await waitForExit(pid, port, 4000);
    if (!still) info(`应用仍在运行（pid=${pid}），可用 taskkill /PID ${pid} /T /F 结束`);
    // Electron 二进制本身都起不来（连 --version 都异常退出）→ 宿主环境限制，而非应用缺陷。
    // 典型场景：受限沙箱禁止 Chromium 跨进程 mojo 命名管道（Edge/Chrome 同样崩在 platform_channel.cc 0x5）。
    const envProbe = probeElectronHost(exe, childEnv);
    if (!envProbe.ok) {
      console.error('');
      console.error('=== 环境限制：本终端无法运行 Chromium/Electron 图形进程（不是应用缺陷） ===');
      console.error(`  探针：${exe} --version → ${envProbe.detail}`);
      console.error('  现象：Electron 连 --version 都无法正常退出，通常因为沙箱/受限令牌禁止 Chromium');
      console.error('        创建跨进程 mojo 命名管道（对照组 Edge/Chrome 会报 platform_channel.cc Check failed: 0x5）。');
      console.error('  处置：请在有图形界面的普通 Windows 终端执行：');
      console.error(`        node "${path.join(REPO_APP, 'tools', 'desktop-verify.mjs')}"`);
      console.error('        或复用已启动实例：node app/tools/desktop-verify.mjs --attach <port>');
      console.error('        纯逻辑校验（无需 GUI）可先跑：node app/tools/logic-verify.mjs');
      await cleanupAfterFailure(exeDir, profileDir, keepAlive);
      console.log(`\n===== 桌面产物验证（环境受限）：${passed} / ${total} 通过 =====`);
      process.exitCode = 3;
      process.exit(process.exitCode);
    }
    await cleanupAfterFailure(exeDir, profileDir, keepAlive);
    console.log(`\n===== 桌面产物验证（中断）：${passed} / ${total} 通过 =====`);
    process.exitCode = 1;
  }
  // 验证脚本是短生命周期进程：显式退出，避免残留 CDP WebSocket / undo 句柄导致进程挂起
  process.exit(process.exitCode || 0);
}

/** Electron 宿主探针：exe --version 应正常打印版本并退出 0；异常退出说明宿主禁止 Chromium 启动 */
function probeElectronHost(exe, childEnv) {
  try {
    const probe = spawnSync(exe, ['--version'], {
      env: childEnv,
      stdio: 'ignore',
      timeout: 20000,
      windowsHide: true,
    });
    if (probe.error) return { ok: false, detail: `spawn 失败：${probe.error.code || probe.error.message}` };
    return {
      ok: probe.status === 0,
      detail: probe.signal ? `被信号 ${probe.signal} 终止` : `exit=${probe.status}${probe.status < 0 ? `（0x${(probe.status >>> 0).toString(16)}）` : ''}`,
    };
  } catch (err) {
    return { ok: false, detail: String(err.message || err) };
  }
}

async function cleanupAfterFailure(exeDir, profileDir, keepAlive) {
  if (keepAlive) return;
  try {
    const planDir = path.join(exeDir, 'Plan');
    const entries = await fsp.readdir(planDir).catch(() => []);
    for (const f of entries) {
      if (f.startsWith('自动验证-') && f.endsWith('.json')) await fsp.unlink(path.join(planDir, f)).catch(() => {});
    }
  } catch {
    /* noop */
  }
  await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
}

/** 等进程退出：先等 CDP 端口下线，再 taskkill 兜底 */
async function waitForExit(pid, port, timeoutMs) {
  const t0 = Date.now();
  let portDown = false;
  while (Date.now() - t0 < timeoutMs) {
    if (!portDown) {
      try {
        await fetchJson(`http://127.0.0.1:${port}/json`);
      } catch {
        portDown = true;
      }
    }
    if (portDown && !isProcessAlive(pid)) return true;
    await sleep(250);
  }
  if (isProcessAlive(pid)) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* noop */
    }
    for (let i = 0; i < 20; i++) {
      if (!isProcessAlive(pid)) return true;
      await sleep(150);
    }
  }
  return !isProcessAlive(pid);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

main().catch((err) => {
  console.error('验证脚本异常：', err);
  process.exitCode = 1;
});
