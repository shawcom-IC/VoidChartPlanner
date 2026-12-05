/**
 * 虚空星图规划器 · Electron 主进程
 *
 * 安全边界（离线桌面工具的硬约束）：
 *  - 渲染进程 sandbox + contextIsolation + nodeIntegration:false，只通过 preload 白名单 IPC 通信。
 *  - 文件写面只有「exe 同级 Plan 目录」；导出/导入走系统对话框（用户显式选位）。
 *  - 全部网络请求（http/https/ws/wss）在 session 层直接拒绝；权限请求一律 deny。
 *  - 禁用菜单栏（快捷键在渲染进程处理）；单实例锁；窗口尺寸记忆到 userData/window.json。
 */
'use strict';

const { app, BrowserWindow, ipcMain, dialog, session, screen, Menu } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const syncBackend = require('./sync/tlidb-sync.cjs');

const APP_ROOT = __dirname;
const APP_VERSION = require('./package.json').version;
const IS_PACKAGED = app.isPackaged;

// ------------------------------------------------------------------ 启动日志（诊断「双击无反应」的关键）
// 打包后写 <exe 所在目录>/启动日志.txt；该目录不可写（如 Program Files）时回退 %LOCALAPPDATA%/VoidChartPlanner。
const LOG_NAME = '启动日志.txt';
function resolveLogFile() {
  const candidates = [];
  try {
    candidates.push(path.join(path.dirname(process.execPath), LOG_NAME));
  } catch {
    /* 忽略 */
  }
  const fallbackDir = process.env.LOCALAPPDATA || path.join(os.tmpdir());
  candidates.push(path.join(fallbackDir, 'VoidChartPlanner', LOG_NAME));
  for (const file of candidates) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, '', 'utf8');
      return file;
    } catch {
      /* 换下一个候选 */
    }
  }
  return `${LOG_NAME}（不可写）`;
}
const LOG_FILE = resolveLogFile();

function logLine(...args) {
  const text = args
    .map((a) => {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return a.stack || a.message;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
  const line = `[${new Date().toISOString()}] ${text}`;
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
  } catch {
    /* 日志写失败不阻断启动 */
  }
  try {
    console.log(line);
  } catch {
    /* 忽略 */
  }
}

function showStartupError(title, detail) {
  try {
    dialog.showErrorBox(title, `${detail}\n\n诊断日志：${LOG_FILE}`);
  } catch (err) {
    logLine(`showErrorBox 失败：${err && err.message}`);
  }
}


/** 打包后 = <exe 所在目录>/Plan；开发态 = app/Plan（避免污染仓库其它目录） */
function resolvePlanDir() {
  if (IS_PACKAGED) return path.join(path.dirname(process.execPath), 'Plan');
  return path.join(APP_ROOT, 'Plan');
}
/** 可变：exe 目录只读（如 Program Files / 只读介质）时回退到 userData/Plan */
let PLAN_DIR = resolvePlanDir();
let planDirFallback = false;

const STATE_FILE = () => path.join(app.getPath('userData'), 'window.json');

let mainWindow = null;
let windowStateTimer = null;
/** 关闭握手：先让渲染进程 flush 未落盘的方案写入，再真正退出（900ms 兜底强关） */
let allowClose = false;

// ------------------------------------------------------------------ 工具
function safeInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 方案名净化：禁止路径分隔符 / 绝对路径 / `..` / 控制字符，限长 60 */
function sanitizePlanName(raw) {
  let name = String(raw == null ? '' : raw).trim();
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  name = name.replace(/[. ]+$/g, '');
  if (!name) throw new Error('方案名不能为空');
  if (name === '.' || name === '..' || name.includes('..')) throw new Error('方案名不能包含 ".."');
  if (path.isAbsolute(name)) throw new Error('方案名不能是绝对路径');
  name = name.slice(0, 60);
  const full = path.resolve(PLAN_DIR, `${name}.json`);
  if (path.dirname(full) !== path.resolve(PLAN_DIR)) throw new Error('方案路径越界（只允许 Plan 目录）');
  return { name, full };
}

async function readJsonFile(file) {
  const text = await fsp.readFile(file, 'utf8');
  return JSON.parse(text);
}

async function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, file);
}

function ensurePlanDirSync() {
  try {
    fs.mkdirSync(PLAN_DIR, { recursive: true });
    // 目录存在但不可写（只读介质/受控目录）时同样回退
    fs.accessSync(PLAN_DIR, fs.constants.W_OK);
    return PLAN_DIR;
  } catch (err) {
    if (planDirFallback) throw err;
    planDirFallback = true;
    PLAN_DIR = path.join(app.getPath('userData'), 'Plan');
    console.warn(`[plan-dir] 原目录不可写，回退到 ${PLAN_DIR}：`, err && err.message);
    fs.mkdirSync(PLAN_DIR, { recursive: true });
    fs.accessSync(PLAN_DIR, fs.constants.W_OK);
    return PLAN_DIR;
  }
}

// ------------------------------------------------------------------ 窗口状态
function defaultBounds() {
  return { width: 1440, height: 900 };
}

function loadWindowState() {
  const base = defaultBounds();
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
    const width = safeInt(st.width, base.width, 1024, 10000);
    const height = safeInt(st.height, base.height, 640, 10000);
    const out = { width, height };
    if (Number.isFinite(st.x) && Number.isFinite(st.y)) {
      const displays = screen.getAllDisplays();
      const visible = displays.some((d) => {
        const a = d.workArea;
        return st.x < a.x + a.width - 80 && st.x + width > a.x + 80 && st.y >= a.y - 20 && st.y < a.y + a.height - 60;
      });
      if (visible) {
        out.x = Math.round(st.x);
        out.y = Math.round(st.y);
      }
    }
    return out;
  } catch {
    return base;
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
  try {
    const b = win.getBounds();
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(STATE_FILE(), JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height }, null, 2), 'utf8');
  } catch (err) {
    console.warn('[window-state] 保存失败：', err && err.message);
  }
}

function scheduleSaveWindowState(win) {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => saveWindowState(win), 400);
}

// ------------------------------------------------------------------ 安全策略
function hardenSession() {
  const ses = session.defaultSession;
  // 权限：一律拒绝（无麦克风/摄像头/通知/地理位置/剪贴板读取等需求）
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  // 网络：任何 http/https/ws/wss 请求直接 cancel（完全离线）
  ses.webRequest.onBeforeRequest((details, callback) => {
    let protocol = '';
    try {
      protocol = new URL(details.url).protocol;
    } catch {
      protocol = '';
    }
    const blocked = protocol === 'http:' || protocol === 'https:' || protocol === 'ws:' || protocol === 'wss:';
    callback({ cancel: blocked });
  });
}

// ------------------------------------------------------------------ 星图在线同步（v0.3.0）
// 网络只出现在主进程：同步走 Node fetch（不经过 session），渲染进程仍被 session 层完全断网。
const SYNC_SOURCE_URL = syncBackend.INDEX_URL;
const SYNC_AUTO_DELAY_MS = 1500;
let syncPromise = null; // 单例：并发 sync:run 复用同一个 Promise
let syncRunning = false; // 同步执行中标志（含同步开始瞬间，syncPromise 尚未赋值时也准确）
let autoSyncDone = false; // 每次进程启动只自动同步一次（页面 reload 不重复）
const syncState = {
  state: 'idle', // idle | syncing | ok | error
  syncedAt: null, // 当前生效数据集的同步时间（ISO）
  lastSuccessAt: null, // 最近一次成功同步时间（持久化在 meta.json）
  lastAttemptAt: null,
  source: 'bundled', // bundled | synced
  error: null,
  auto: false,
  summary: null,
};

function syncDir() {
  return path.join(app.getPath('userData'), 'sync');
}

/** 组装契约 §4 的 SyncStatus（字段齐全稳定） */
function buildSyncStatus() {
  const syncing = syncRunning || Boolean(syncPromise);
  const state = syncing ? 'syncing' : syncState.state;
  return {
    ok: state === 'ok',
    state,
    syncing,
    syncedAt: syncState.source === 'synced' ? syncState.syncedAt : null,
    lastSuccessAt: syncState.lastSuccessAt,
    lastAttemptAt: syncState.lastAttemptAt,
    source: syncState.source,
    sourceUrl: SYNC_SOURCE_URL,
    error: syncState.error,
    auto: syncState.auto,
    summary: syncState.summary,
  };
}

/** loadDataset 返回的 syncState 只允许 'ok'|'error'|null（contract §4） */
function syncStateForLoad() {
  const state = buildSyncStatus().state;
  return state === 'ok' || state === 'error' ? state : null;
}

/** 状态推送（手动/自动同步开始与结束都广播一次） */
function broadcastSyncStatus() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('sync:status', buildSyncStatus());
  } catch {
    /* 渲染进程可能已销毁：忽略 */
  }
}

/** 启动时从 userData/sync 恢复同步状态（失败静默，视为内置数据） */
function initSyncState() {
  try {
    const loaded = syncBackend.loadSyncedDataset(app.getPath('userData'));
    if (loaded.ok) {
      syncState.source = 'synced';
      syncState.syncedAt = loaded.syncedAt || null;
      syncState.lastSuccessAt = (loaded.meta && loaded.meta.synced_at) || loaded.syncedAt || null;
      syncState.state = 'ok';
      logLine(`[sync] 已加载本地同步数据集：${loaded.path}（syncedAt=${syncState.syncedAt}）`);
    } else if (fs.existsSync(syncBackend.syncPaths(app.getPath('userData')).datasetPath)) {
      logLine(`[sync] 本地同步数据集不可用，回退内置：${loaded.error}`);
    }
  } catch (err) {
    logLine(`[sync] 初始化同步状态失败（使用内置）：${(err && err.message) || err}`);
  }
}

function readBundledDatasetForDiff() {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'data', 'dataset.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 执行一次同步（单例）。auto=true 表示启动自动同步。
 * 成功：原子写 userData/sync/dataset.json + meta.json，更新状态并广播；
 * 失败：保留旧数据、不抛异常，只记录状态与 [sync] 日志。
 */
function runSync(auto) {
  if (syncPromise) return syncPromise;
  syncRunning = true;
  syncPromise = (async () => {
    syncState.state = 'syncing';
    syncState.auto = Boolean(auto);
    syncState.error = null;
    syncState.lastAttemptAt = new Date().toISOString();
    logLine(`[sync] 开始同步（auto=${Boolean(auto)}）源=${SYNC_SOURCE_URL}`);
    broadcastSyncStatus();
    try {
      const result = await syncBackend.syncFromTlidb({
        appDir: APP_ROOT,
        userDataDir: app.getPath('userData'),
        iconsDir: path.join(syncDir(), 'icons'),
        timeoutMs: 25000,
        retries: 1,
        concurrency: 5,
        logger: (msg) => logLine(`[sync] ${msg}`),
      });
      if (!result.ok) throw new Error(result.error || '同步失败');
      const validation = syncBackend.validateDataset(result.dataset);
      if (!validation.ok) throw new Error(`同步数据校验失败：${validation.errors.slice(0, 5).join('；')}`);
      let summary = result.summary;
      if (!summary) {
        const bundled = readBundledDatasetForDiff();
        summary = bundled ? syncBackend.diffDatasets(bundled, result.dataset).summary : null;
      }
      const saved = await syncBackend.saveSyncedDataset(app.getPath('userData'), result.dataset, {
        synced_at: result.syncedAt,
        source_url: SYNC_SOURCE_URL,
        source_counts: result.counts,
        dataset_version: result.dataset.meta.dataset_version,
        source_hashes: result.source_hashes,
      });
      if (!saved.ok) throw new Error(`写入同步数据失败：${saved.error}`);
      syncState.state = 'ok';
      syncState.source = 'synced';
      syncState.syncedAt = result.syncedAt;
      syncState.lastSuccessAt = result.syncedAt;
      syncState.summary = summary;
      syncState.error = null;
      const iconTips = result.icons
        ? `；图标 下载 ${result.icons.downloaded} / 兜底 ${result.icons.fallback} / null ${result.icons.nulled}`
        : '';
      logLine(
        `[sync] 成功：${result.counts.constellations} 群 / ${result.counts.nodes} 节点 / ${result.counts.edges} 边 / ${result.counts.texts} 词条；` +
          `changed=${summary ? summary.changed : 'n/a'}${iconTips}；落盘 ${saved.datasetPath}（${saved.bytes} B，${result.elapsedMs}ms）`,
      );
    } catch (err) {
      syncState.state = 'error';
      syncState.error = String((err && err.message) || err);
      // 失败保留上次成功数据：本地同步数据集仍有效则继续作为生效数据集
      try {
        const loaded = syncBackend.loadSyncedDataset(app.getPath('userData'));
        if (loaded.ok) {
          syncState.source = 'synced';
          syncState.syncedAt = loaded.syncedAt || syncState.syncedAt;
          if (loaded.meta && loaded.meta.synced_at) syncState.lastSuccessAt = loaded.meta.synced_at;
        } else {
          syncState.source = 'bundled';
          syncState.syncedAt = null;
        }
      } catch {
        syncState.source = 'bundled';
        syncState.syncedAt = null;
      }
      logLine(`[sync] 失败（保留旧数据）：${syncState.error}`);
    }
    syncPromise = null;
    syncRunning = false;
    const payload = buildSyncStatus();
    broadcastSyncStatus();
    return payload;
  })();
  return syncPromise;
}

// ------------------------------------------------------------------ 窗口
function createWindow() {
  const bounds = loadWindowState();
  logLine(`创建窗口：${bounds.width}×${bounds.height}${Number.isFinite(bounds.x) ? ` @ ${bounds.x},${bounds.y}` : ''}；Plan 目录：${PLAN_DIR}；planDirFallback=${planDirFallback}`);
  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 1024,
    minHeight: 640,
    title: '虚空星图规划器',
    backgroundColor: '#0b1020',
    autoHideMenuBar: true,
    // 立即显示：即使渲染层出错也能看到窗口 + #fatal 红条 / console 错误，
    // 不再依赖 ready-to-show（v0.2.0 双击无反应时正是卡在这里看不到任何界面）。
    show: true,
    webPreferences: {
      preload: path.join(APP_ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  mainWindow = win;
  win.once('show', () => logLine('窗口已显示（shown）'));

  const htmlPath = path.join(APP_ROOT, 'renderer', 'index.html');
  logLine(`loadFile：${htmlPath}`);
  win.loadFile(htmlPath).catch((err) => logLine(`loadFile 失败：${err && err.message}`));

  // 渲染进程诊断：加载结果 / 崩溃 / preload 报错 / console 全部进启动日志
  win.webContents.on('did-finish-load', () => {
    logLine('did-finish-load：页面加载完成');
    // 启动自动同步：窗口先显示，约 1.5s 后后台同步一次；每次进程启动只一次（reload 不重复）。
    if (autoSyncDone) return;
    autoSyncDone = true;
    if (process.env.VCP_DISABLE_AUTO_SYNC === '1') {
      logLine('[sync] 自动同步已禁用（VCP_DISABLE_AUTO_SYNC=1）');
      return;
    }
    setTimeout(() => {
      logLine('[sync] 启动后自动同步（1.5s 触发，auto=true）');
      runSync(true).catch((err) => logLine(`[sync] 自动同步异常：${(err && err.message) || err}`));
    }, SYNC_AUTO_DELAY_MS);
  });
  win.webContents.on('did-fail-load', (_evt, code, desc, url, isMainFrame) => {
    logLine(`did-fail-load：code=${code} desc=${desc} url=${url} mainFrame=${isMainFrame}`);
  });
  win.webContents.on('render-process-gone', (_evt, details) => {
    logLine(`render-process-gone：${JSON.stringify(details)}`);
  });
  win.webContents.on('preload-error', (_evt, preloadPath, error) => {
    logLine(`preload-error：${preloadPath} → ${(error && error.stack) || error}`);
  });
  win.webContents.on('console-message', (...args) => {
    // Electron 新版传 (event, details)，旧版传 (event, level, message, line, sourceId)，两种都兼容
    let level = '';
    let message = '';
    let line = 0;
    let sourceId = '';
    const second = args[1];
    const first = args[0];
    if (second && typeof second === 'object') {
      ({ level, message, lineNumber: line, sourceId } = second);
    } else if (first && typeof first === 'object' && 'message' in first) {
      ({ level, message, lineNumber: line, sourceId } = first);
    } else {
      [, level, message, line, sourceId] = args;
    }
    if (message) logLine(`[渲染进程 ${level}] ${message}${sourceId ? ` (${sourceId}:${line})` : ''}`);
  });

  // 防外链 / 防弹窗
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());


  for (const evt of ['resize', 'move']) win.on(evt, () => scheduleSaveWindowState(win));
  win.on('close', (event) => {
    saveWindowState(win);
    if (allowClose) return;
    // 第一次关闭：拦下，通知渲染进程 flush 队列后调用 app:quit
    event.preventDefault();
    try {
      win.webContents.send('app:close-request');
    } catch {
      /* 渲染进程已不可用：走下面的兜底 */
    }
    setTimeout(() => {
      allowClose = true;
      if (!win.isDestroyed()) win.close();
    }, 900);
  });
  win.on('closed', () => {
    mainWindow = null;
  });
}

// ------------------------------------------------------------------ 单实例
logLine(`主进程已加载：虚空星图规划器 v${APP_VERSION}（Electron ${process.versions.electron} / Chrome ${process.versions.chrome}，packaged=${IS_PACKAGED}）`);
logLine(`启动日志：${LOG_FILE}`);
logLine(`exe 路径：${process.execPath}`);

process.on('uncaughtException', (err) => {
  logLine(`uncaughtException：${(err && err.stack) || err}`);
  showStartupError('主进程异常', String((err && (err.stack || err.message)) || err));
});
process.on('unhandledRejection', (reason) => {
  logLine(`unhandledRejection：${(reason && (reason.stack || reason.message)) || reason}`);
  showStartupError('未处理的 Promise 拒绝', String((reason && (reason.stack || reason.message)) || reason));
});

const gotLock = app.requestSingleInstanceLock();
logLine(`单实例锁：${gotLock ? '获取成功' : '已被其它实例占用'}`);
if (!gotLock) {
  // 不再静默退出：告诉用户「已有一个窗口在运行」，并留下日志
  logLine('已有实例在运行，本实例退出（若用户看不到窗口，请在任务管理器结束「虚空星图规划器.exe」后重试）');
  showStartupError(
    '已有一个窗口在运行',
    '虚空星图规划器已经在运行。若您看不到它的窗口，请先在任务管理器中结束「虚空星图规划器.exe」，再重新双击启动。',
  );
  app.quit();
} else {
  app.on('second-instance', () => {
    logLine('收到 second-instance：聚焦已有窗口');
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.on('child-process-gone', (_evt, details) => {
    logLine(`child-process-gone：${JSON.stringify(details)}`);
  });

  app.whenReady().then(() => {
    logLine('app.whenReady 完成');
    try {
      const dir = ensurePlanDirSync();
      logLine(`Plan 目录就绪：${dir}（fallback=${planDirFallback}）`);
    } catch (err) {
      logLine(`Plan 目录创建失败：${(err && err.stack) || err}`);
      showStartupError('无法创建 Plan 目录', `方案将无法保存：${(err && err.message) || err}`);
    }
    try {
      hardenSession();
      logLine('session 安全策略已应用');
    } catch (err) {
      logLine(`hardenSession 失败：${(err && err.message) || err}`);
    }
    initSyncState();
    Menu.setApplicationMenu(null);
    registerIpc();
    logLine('IPC 白名单已注册');
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

// ------------------------------------------------------------------ IPC 白名单
function registerIpc() {
  ipcMain.handle('app:info', () => ({
    ok: true,
    version: APP_VERSION,
    name: '虚空星图规划器',
    planDir: PLAN_DIR,
    planDirFallback,
    userData: app.getPath('userData'),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    packaged: IS_PACKAGED,
    exeDir: path.dirname(process.execPath),
  }));

  ipcMain.handle('dataset:load', async () => {
    // 优先「已同步数据集」：校验 format/27 群/nodes≥1500/双池 92+4 通过才用，否则回退内置
    try {
      const loaded = syncBackend.loadSyncedDataset(app.getPath('userData'));
      if (loaded.ok) {
        syncState.source = 'synced';
        syncState.syncedAt = loaded.syncedAt || null;
        if (loaded.meta && loaded.meta.synced_at) syncState.lastSuccessAt = loaded.meta.synced_at;
        if (!syncPromise && syncState.state !== 'error') syncState.state = 'ok';
        logLine(`[sync] dataset:load → synced（syncedAt=${syncState.syncedAt}）`);
        return {
          ok: true,
          text: loaded.text,
          source: 'synced',
          syncedAt: syncState.syncedAt,
          syncState: syncStateForLoad(),
        };
      }
      if (fs.existsSync(syncBackend.syncPaths(app.getPath('userData')).datasetPath)) {
        logLine(`[sync] dataset:load 本地同步数据集不可用，回退内置：${loaded.error}`);
      }
    } catch (err) {
      logLine(`[sync] dataset:load 读取同步数据集异常，回退内置：${(err && err.message) || err}`);
    }
    try {
      const file = path.join(APP_ROOT, 'data', 'dataset.json');
      const text = await fsp.readFile(file, 'utf8');
      syncState.source = 'bundled';
      syncState.syncedAt = null;
      logLine('[sync] dataset:load → bundled（内置数据）');
      return { ok: true, text, source: 'bundled', syncedAt: null, syncState: syncStateForLoad() };
    } catch (err) {
      return { ok: false, error: `读取数据集失败：${err && err.message}` };
    }
  });

  // 异界物品静态数据（罗盘/星盘/探针，图标已内嵌 base64；与在线同步数据集相互独立）
  ipcMain.handle('items:load', async () => {
    try {
      const text = await fsp.readFile(path.join(APP_ROOT, 'data', 'items.json'), 'utf8');
      return { ok: true, text };
    } catch (err) {
      return { ok: false, error: `读取物品数据失败：${(err && err.message) || err}` };
    }
  });

  // 同步状态查询（契约 §4 SyncStatus，字段齐全稳定）
  ipcMain.handle('sync:status', () => buildSyncStatus());

  // 手动/自动同步：主进程单例，并发调用复用同一个 Promise
  ipcMain.handle('sync:run', (_event, payload) => {
    const auto = Boolean(payload && payload.auto);
    logLine(`[sync] IPC sync:run（auto=${auto}）`);
    return runSync(auto);
  });

  ipcMain.handle('plan:dir', () => ({ ok: true, path: PLAN_DIR }));

  // 关闭握手：渲染进程 flush 完成后调用
  ipcMain.handle('app:quit', () => {
    allowClose = true;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    return { ok: true };
  });

  ipcMain.handle('plans:list', async () => {
    try {
      const entries = await fsp.readdir(PLAN_DIR, { withFileTypes: true });
      const plans = [];
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
        const full = path.join(PLAN_DIR, ent.name);
        try {
          const data = await readJsonFile(full);
          const stat = await fsp.stat(full);
          plans.push({ file: ent.name, mtimeMs: stat.mtimeMs, size: stat.size, data });
        } catch (err) {
          // 损坏的方案文件不应阻断启动：登记为坏文件，由 UI 提示
          plans.push({ file: ent.name, mtimeMs: 0, size: 0, error: String((err && err.message) || err) });
        }
      }
      plans.sort((a, b) => String(a.file).localeCompare(String(b.file), 'zh-Hans-CN'));
      return { ok: true, dir: PLAN_DIR, plans };
    } catch (err) {
      return { ok: false, error: `扫描 Plan 目录失败：${err && err.message}` };
    }
  });

  ipcMain.handle('plan:save', async (_evt, payload) => {
    try {
      const { name, full } = sanitizePlanName(payload && payload.name);
      const data = payload && payload.data;
      if (!data || typeof data !== 'object') throw new Error('方案内容必须是对象');
      ensurePlanDirSync();
      const text = `${JSON.stringify(data, null, 2)}\n`;
      await atomicWrite(full, text);
      return { ok: true, name, path: full, bytes: Buffer.byteLength(text, 'utf8') };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('plan:delete', async (_evt, payload) => {
    try {
      const { name, full } = sanitizePlanName(payload && payload.name);
      await fsp.unlink(full);
      return { ok: true, name };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('plan:rename', async (_evt, payload) => {
    try {
      const from = sanitizePlanName(payload && payload.from);
      const to = sanitizePlanName(payload && payload.to);
      if (from.full === to.full) return { ok: true, same: true, name: to.name };
      try {
        await fsp.access(to.full);
        return { ok: false, error: `已存在同名方案「${to.name}」` };
      } catch {
        /* 目标不存在，可改名 */
      }
      await fsp.rename(from.full, to.full);
      return { ok: true, name: to.name };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('plan:export', async (event, payload) => {
    try {
      const rawName = String((payload && payload.name) || '未命名方案').slice(0, 60);
      const safe = rawName.replace(/[\\/:*?"<>|\s]+/g, '_') || 'plan';
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      const res = await dialog.showSaveDialog(win, {
        title: '导出方案 JSON',
        defaultPath: path.join(app.getPath('documents'), `虚空星图方案-${safe}.json`),
        filters: [{ name: 'JSON 方案文件', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      await atomicWrite(res.filePath, String((payload && payload.text) || ''));
      return { ok: true, path: res.filePath };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('plan:import', async (event) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      const res = await dialog.showOpenDialog(win, {
        title: '导入方案 JSON',
        defaultPath: PLAN_DIR,
        properties: ['openFile'],
        filters: [{ name: 'JSON 方案文件', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
      const text = await fsp.readFile(res.filePaths[0], 'utf8');
      return { ok: true, path: res.filePaths[0], text };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
}
