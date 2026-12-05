/**
 * 虚空星图规划器 · preload（contextIsolation + sandbox）
 *
 * 渲染进程没有任何 Node / fs 能力，只能调用这里白名单化的 IPC。
 * Plan 目录之外的读写一律不存在于 API 表面。
 *
 * v0.3.0 新增「星图在线同步」相关 API（契约见 _recon/contract.md §4）：
 *  - loadDataset() 返回结构升级为 { ok, text, source, syncedAt, syncState, error }（保留 text 以兼容旧逻辑）；
 *  - syncStatus()  查询主进程同步状态；
 *  - syncRun(opts) 手动 / 自动触发一次同步（主进程单例）；
 *  - onSyncStatus(cb) 订阅主进程 'sync:status' 推送，返回取消订阅函数。
 * 渲染层仍然完全不联网：网络只发生在主进程同步模块。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/** 把主进程 dataset:load 的返回值规范成契约结构（兼容 v0.2.1 只返回 { ok, text } 的旧 handler） */
function normalizeDatasetResult(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, error: '数据集响应异常（主进程未返回对象）' };
  }
  const out = {
    ok: Boolean(res.ok),
    source: res.source === 'synced' ? 'synced' : 'bundled',
    syncedAt: res.syncedAt || null,
    syncState: res.syncState || null,
  };
  if (typeof res.text === 'string') out.text = res.text;
  if (res.error) out.error = String(res.error);
  return out;
}

contextBridge.exposeInMainWorld('voidapi', {
  /** 应用信息：版本、Plan 目录绝对路径、Electron 版本 */
  info: () => ipcRenderer.invoke('app:info'),

  /**
   * 读取「生效数据集」（已同步数据优先，否则内置 app/data/dataset.json）。
   * 返回 { ok, text?, source, syncedAt, syncState, error? }；text 为 JSON 文本，保留以兼容旧渲染逻辑。
   */
  loadDataset: async () => {
    try {
      return normalizeDatasetResult(await ipcRenderer.invoke('dataset:load'));
    } catch (err) {
      return { ok: false, error: `读取数据集失败：${(err && err.message) || err}` };
    }
  },

  /** 异界物品数据（罗盘/星盘/探针，静态内置，图标为内嵌 data URL） */
  loadItems: async () => {
    try {
      const res = await ipcRenderer.invoke('items:load');
      if (!res || typeof res !== 'object') return { ok: false, error: '物品数据响应异常' };
      return res;
    } catch (err) {
      return { ok: false, error: `读取物品数据失败：${(err && err.message) || err}` };
    }
  },

  /** 查询同步状态（SyncStatus，字段见契约 §4） */
  syncStatus: () => ipcRenderer.invoke('sync:status'),

  /** 触发一次同步：{ auto?: boolean }，主进程单例（并发调用复用同一 Promise） */
  syncRun: (opts) => ipcRenderer.invoke('sync:run', { auto: Boolean(opts && opts.auto) }),

  /** 订阅主进程 'sync:status' 推送；返回取消订阅函数（供页面卸载 / 重载前清理） */
  onSyncStatus: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, payload) => {
      try {
        cb(payload);
      } catch (err) {
        console.error('[preload] sync:status 回调异常：', err);
      }
    };
    ipcRenderer.on('sync:status', listener);
    return () => {
      try {
        ipcRenderer.removeListener('sync:status', listener);
      } catch {
        /* noop：window 卸载阶段可能不可用 */
      }
    };
  },

  /** 方案文件：Plan/<方案名>.json（UTF-8、缩进 2） */
  listPlans: () => ipcRenderer.invoke('plans:list'),
  savePlan: (name, data) => ipcRenderer.invoke('plan:save', { name, data }),
  deletePlan: (name) => ipcRenderer.invoke('plan:delete', { name }),
  renamePlan: (from, to) => ipcRenderer.invoke('plan:rename', { from, to }),

  /** 导出 / 导入（均弹系统对话框，由用户选择位置） */
  exportPlan: (name, text) => ipcRenderer.invoke('plan:export', { name, text }),
  importPlan: () => ipcRenderer.invoke('plan:import'),

  /** 关闭握手：主进程拦下窗口关闭 → 渲染进程 flush 方案写入 → quit() 放行 */
  onCloseRequest: (cb) => {
    ipcRenderer.on('app:close-request', () => cb());
  },
  quit: () => ipcRenderer.invoke('app:quit'),
});
