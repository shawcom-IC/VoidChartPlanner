(function () {
  'use strict';

  const { VoidChartRules, STAR_CAP, PRIME_CAP, RULE_TITLES, RULE_DESCRIPTIONS, momentLabel, DEEP } = window.VCP.rules;
  const { ChartRenderer, TYPE_STYLE } = window.VCP.render;
  const { PlanStore, exportPayload, fileSafeName, cloneLoadout } = window.VCP.store;

/**
 * 虚空星图规划器 · 渲染进程主控（桌面版）
 *
 * 与浏览器原型的差异（全部为桌面交付要求）：
 *  - 数据集不走 fetch（file:// 下不可用），由 preload 白名单 IPC 读 app/data/dataset.json；
 *  - 方案持久化从 localStorage 改为 <exe 目录>/Plan/*.json（PlanStore + IPC）；
 *  - 无分享链接 / 无会员积分轨道；新增 F1 帮助、Ctrl+S / Ctrl+Shift+S / Ctrl+O / Ctrl+N / Ctrl+E；
 *  - 完全离线：CSP + 主进程 session 双重拦截任何 http(s) 请求。
 */




const $ = (id) => document.getElementById(id);
const MOMENTS = [1, 2, 3, 4, 5, 6, 7, 8, DEEP];
const SAVE_STATE_TEXT = { saved: '已保存', saving: '保存中…', error: '保存失败' };

let dataset = null;
let rules = null;
let store = null;
let renderer = null;
let alloc = new Set();
let available = new Set();
let currentGroup = -1;
let viewMode = 'grid';
let cardRefs = [];
let bootError = null;
let itemsData = null;
let itemMap = new Map();
let loadoutSlots = [];
let pickerState = null;
let unloadState = null;

const el = {};
function cacheEls() {
  for (const id of [
    'dataset-version', 'star-text', 'star-fill', 'star-sub', 'prime-text', 'prime-fill', 'prime-sub',
    'moment-select', 'btn-rules', 'btn-help', 'btn-perf', 'disclaimer', 'plan-select',
    'btn-new', 'btn-rename', 'btn-clone', 'btn-delete', 'btn-undo', 'btn-redo',
    'btn-save', 'btn-saveas', 'btn-open', 'btn-export', 'btn-import', 'btn-note', 'plan-meta', 'save-state',
    'note-dialog', 'note-text', 'note-ok', 'plan-diffs',
    'search-input', 'search-results', 'btn-view-toggle', 'group-grid', 'group-table-wrap',
    'group-table-body', 'btn-back', 'group-title', 'group-sub', 'group-stats', 'chart-wrap',
    'chart', 'group-hud', 'legend', 'lock-banner', 'tooltip', 'toasts', 'overview', 'group-view',
    'btn-clear-talents', 'btn-clear-group', 'clear-dialog', 'clear-list',
    'loadout-panel', 'loadout-slots', 'item-dialog', 'item-title', 'item-tabs', 'item-subtabs',
    'item-grid', 'item-tooltip', 'unload-pop', 'unload-name', 'unload-btn',
    'rules-dialog', 'rules-list', 'rules-validate', 'input-dialog', 'input-title', 'input-label',
    'input-value', 'input-form', 'input-ok', 'confirm-dialog', 'confirm-title', 'confirm-text',
    'open-dialog', 'open-list', 'open-refresh', 'hotkeys-dialog', 'perf', 'fatal',
    'btn-sync', 'sync-status',
  ]) {
    el[id.replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = $(id);
  }
}

// ------------------------------------------------------------------ 小工具
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(message, kind = 'info', code = '') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.innerHTML = `${code ? `<span class="toast-code">${escapeHtml(code)}</span>` : ''}${escapeHtml(message)}`;
  el.toasts.appendChild(node);
  const ttl = kind === 'error' || kind === 'warn' ? 6000 : 3800;
  setTimeout(() => {
    node.style.transition = 'opacity .25s, transform .25s';
    node.style.opacity = '0';
    node.style.transform = 'translateY(4px)';
    setTimeout(() => node.remove(), 260);
  }, ttl);
  while (el.toasts.children.length > 5) el.toasts.firstElementChild.remove();
}

function openModal(dialog) {
  if (!dialog.open) dialog.showModal();
}

/** 通用输入框（新建 / 重命名 / 另存为）。返回 Promise<string|null> */
function inputDialog(title, label, value) {
  return new Promise((resolve) => {
    el.inputTitle.textContent = title;
    el.inputLabel.textContent = label;
    el.inputValue.value = value || '';
    openModal(el.inputDialog);
    setTimeout(() => {
      el.inputValue.focus();
      el.inputValue.select();
    }, 30);
    const onClose = () => {
      el.inputDialog.removeEventListener('close', onClose);
      const v = el.inputDialog.returnValue === 'ok' ? el.inputValue.value.trim() : null;
      resolve(v || null);
    };
    el.inputDialog.addEventListener('close', onClose);
  });
}

/** 通用确认框。返回 Promise<boolean> */
function confirmDialog(title, text, okText = '确定') {
  return new Promise((resolve) => {
    el.confirmTitle.textContent = title;
    el.confirmText.innerHTML = text;
    const ok = el.confirmDialog.querySelector('button[value="ok"]');
    if (ok) ok.textContent = okText;
    openModal(el.confirmDialog);
    const onClose = () => {
      el.confirmDialog.removeEventListener('close', onClose);
      resolve(el.confirmDialog.returnValue === 'ok');
    };
    el.confirmDialog.addEventListener('close', onClose);
  });
}

// ------------------------------------------------------------------ 池 / 计划状态
function updatePools() {
  const pts = rules.points(alloc);
  el.starText.textContent = `${pts.starUsed} / ${STAR_CAP}`;
  el.starFill.style.width = `${pts.starPct}%`;
  el.starSub.textContent = `剩 ${pts.starLeft} 点 · 普通节点各 1 点（30014 额外 25）`;
  el.primeText.textContent = `${pts.primeUsed} / ${PRIME_CAP}`;
  el.primeFill.style.width = `${pts.primePct}%`;
  el.primeSub.textContent = `剩 ${pts.primeLeft} 点 · 主星节点各 1 点`;
  el.starText.parentElement.parentElement.classList.toggle('is-full', pts.starLeft === 0);
  el.primeText.parentElement.parentElement.classList.toggle('is-full', pts.primeLeft === 0);
  return pts;
}

function syncPoolsAndState() {
  const pts = updatePools();
  if (renderer) {
    const sel = renderer.selected;
    const keepSel = sel != null && (alloc.has(sel) || rules.nodeById(sel)?.type === 'start');
    renderer.setState({ alloc, available, moment: rules.moment, selected: keepSel ? sel : null });
  }
  updatePlanBar();
  updateUndoRedo();
  updateOverviewState();
  if (currentGroup >= 0) updateGroupView();
  renderLoadout();
  renderPlanTags();
  void pts;
}

function updateUndoRedo() {
  const plan = store?.active;
  if (!plan) return;
  el.btnUndo.disabled = !store.canUndo(plan.name);
  el.btnRedo.disabled = !store.canRedo(plan.name);
}

/** 方案栏附加状态：备注按钮高亮 + 可刷难度复选。 */
function renderPlanTags() {
  const plan = store && store.active;
  if (el.planDiffs) {
    const set = new Set((plan && plan.diffs) || []);
    for (const cb of el.planDiffs.querySelectorAll('input[type="checkbox"]')) cb.checked = set.has(cb.value);
  }
  if (el.btnNote) {
    const note = plan && plan.note ? plan.note.trim() : '';
    el.btnNote.classList.toggle('has-note', Boolean(note));
    el.btnNote.title = note ? `备注：${note.slice(0, 80)}${note.length > 80 ? '…' : ''}` : '编辑当前方案的文字备注';
  }
}

function openNoteDialog() {
  const plan = store.active;
  if (!plan) return;
  el.noteText.value = plan.note || '';
  openModal(el.noteDialog);
  setTimeout(() => {
    el.noteText.focus();
  }, 30);
}

function updatePlanBar() {
  const plan = store?.active;
  if (!plan) return;
  el.planSelect.innerHTML = '';
  for (const p of store.plans) {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.name;
    if (p.name === plan.name) opt.selected = true;
    el.planSelect.appendChild(opt);
  }
  const depth = store.historyDepth(plan.name);
  el.planMeta.textContent = `${alloc.size} 节点 · 撤销 ${depth.undo} 步 · ${momentLabel(plan.moment)}`;
  el.planMeta.title = `Plan 目录：${store.planDir || '（未知）'}`;
  el.saveState.textContent = SAVE_STATE_TEXT[store.saveState] || '—';
  el.saveState.className = `plan-meta save-state ${store.saveState}`;
  el.saveState.title = store.lastSavedPath
    ? `最近写入：${store.lastSavedPath}`
    : store.lastError || '尚未写入';
}

async function doSave(force = false) {
  if (!store.active) return { ok: false, error: '没有可用方案' };
  if (force) {
    // 同名覆盖写：重排一次写队（store 的 _persist 每次调用都会落盘）
    store._persist(store.active);
  }
  const res = await store.flush();
  if (res.state === 'error') {
    toast(`保存失败：${res.error}`, 'error', 'ERR');
    return { ok: false, error: res.error };
  }
  toast(`已保存到 Plan 目录：${res.path || store.active.name}`, 'ok', 'SAVE');
  updatePlanBar();
  return { ok: true, path: res.path };
}

function applyPlan(plan) {
  rules.setMoment(plan.moment);
  alloc = new Set(
    plan.alloc.filter((id) => {
      const n = rules.nodeById(id);
      return n && n.type !== 'start';
    }),
  );
  available = rules.availableSet(alloc);
  syncPoolsAndState();
  updateMomentSelect();
}

function onStoreChange() {
  const plan = store.active;
  if (!plan) return;
  // 方案切换 / 内容变更：整体从 store 重新同步（数据量 1569 节点，重算可加点表 <10ms）
  rules.setMoment(plan.moment);
  alloc = new Set(plan.alloc.filter((id) => {
    const n = rules.nodeById(id);
    return n && n.type !== 'start';
  }));
  available = rules.availableSet(alloc);
  syncPoolsAndState();
  updateMomentSelect();
  clearHoverPreview();
}
function updateMomentSelect() {
  const m = rules?.moment ?? DEEP;
  el.momentSelect.value = String(m);
  const unlocked = dataset.constellations.filter((_c, i) => rules.isUnlockedIndex(i)).length;
  el.momentSelect.title = `当前 ${momentLabel(m)}：已解锁 ${unlocked} / ${dataset.constellations.length} 个星群`;
}

function buildMomentSelect() {
  el.momentSelect.innerHTML = '';
  for (const m of MOMENTS) {
    const opt = document.createElement('option');
    opt.value = String(m);
    opt.textContent = momentLabel(m);
    el.momentSelect.appendChild(opt);
  }
}

function onMomentChange() {
  const raw = el.momentSelect.value;
  const m = raw === DEEP ? DEEP : Number(raw);
  const plan = store.active;
  rules.setMoment(m);
  store.setMoment(plan, m);
  alloc = new Set(plan.alloc);
  available = rules.availableSet(alloc);
  syncPoolsAndState();
  const total = dataset.constellations.length;
  const unlocked = dataset.constellations.filter((_c, i) => rules.isUnlockedIndex(i)).length;
  toast(`${momentLabel(m)}：${unlocked} / ${total} 个星群已解锁`, m === DEEP ? 'info' : 'warn', 'R4');
}

// ------------------------------------------------------------------ 总览
function groupCounts() {
  const used = new Array(dataset.constellations.length).fill(0);
  const total = new Array(dataset.constellations.length).fill(0);
  const avail = new Array(dataset.constellations.length).fill(0);
  for (const n of dataset.nodes) {
    if (n.type === 'start') continue;
    total[n.c] += 1;
    if (alloc.has(n.id)) used[n.c] += 1;
    else if (available.has(n.id)) avail[n.c] += 1;
  }
  return { used, total, avail };
}

function iconFallback(c) {
  const div = document.createElement('div');
  div.className = 'gc-icon gc-icon-empty';
  div.setAttribute('aria-hidden', 'true');
  div.textContent = (c.name_zh || '?').slice(0, 1);
  return div;
}

function buildOverview() {
  const { used, total, avail } = groupCounts();
  el.groupGrid.innerHTML = '';
  cardRefs = [];
  const frag = document.createDocumentFragment();
  dataset.constellations.forEach((c, i) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'group-card';
    card.dataset.index = String(i);
    const unlocked = rules.isUnlockedIndex(i);
    const prime = c.slug === 'Profound_Talent_Constellation';
    const iconSrc = c.icon ? `../${c.icon}` : '';
    card.innerHTML = `
      <div class="gc-icon-wrap">${iconSrc ? `<img class="gc-icon" src="${escapeHtml(iconSrc)}" alt="" aria-hidden="true" loading="lazy">` : ''}</div>
      <span class="gc-count ${used[i] === 0 ? 'zero' : ''}" title="本星群已加天赋点数">天赋 <b>${used[i]}</b></span>
      <div class="gc-top"><span class="gc-num">${String(i + 1).padStart(2, '0')}</span><span class="gc-name">${escapeHtml(c.name_zh)}</span></div>
      <div class="gc-chips">
        <span class="chip star">已用 ${used[i]} / ${total[i]}</span>
        <span class="chip">可加 ${avail[i]}</span>
        <span class="chip ${unlocked ? 'dim' : 'lock'}">${unlocked ? escapeHtml(rules.unlockLabel(c)) : '未解锁 · ' + escapeHtml(rules.unlockLabel(c))}</span>
        ${prime ? '<span class="chip prime">主星池</span>' : ''}
        ${c.declared_count !== total[i] ? `<span class="chip dim">声明 ${c.declared_count}</span>` : ''}
      </div>`;
    const img = card.querySelector('img.gc-icon');
    const wrap = card.querySelector('.gc-icon-wrap');
    if (iconSrc && img) {
      img.addEventListener('error', () => img.replaceWith(iconFallback(c)));
    } else {
      wrap.appendChild(iconFallback(c));
    }
    card.addEventListener('click', () => openGroup(i));
    frag.appendChild(card);
    cardRefs.push(card);
  });
  el.groupGrid.appendChild(frag);

  buildGroupTable();
}

function buildGroupTable() {
  const { used, total, avail } = groupCounts();
  el.groupTableBody.innerHTML = '';
  dataset.constellations.forEach((c, i) => {
    const tr = document.createElement('tr');
    const unlocked = rules.isUnlockedIndex(i);
    const iconSrc = c.icon ? `../${c.icon}` : '';
    tr.innerHTML = `
      <td class="num">${i + 1}</td>
      <td class="name"><span class="name-cell">${iconSrc ? `<img class="row-icon" src="${escapeHtml(iconSrc)}" alt="" aria-hidden="true" loading="lazy">` : ''}<span>${escapeHtml(c.name_zh)}</span></span>${c.slug === 'Profound_Talent_Constellation' ? ' <span class="chip prime">主星池</span>' : ''}</td>
      <td>${unlocked ? escapeHtml(rules.unlockLabel(c)) : `<span class="chip lock">未解锁 · ${escapeHtml(rules.unlockLabel(c))}</span>`}</td>
      <td class="num">${used[i]} / ${total[i]}（可加 ${avail[i]}）</td>
      <td class="num">${c.tree_node_count}</td>
      <td class="num">${c.edge_count}（${c.cross_edge_count}）</td>
      <td class="num">${c.max_depth}</td>
      <td><button type="button" class="btn">进入</button></td>`;
    const img = tr.querySelector('img.row-icon');
    if (img) img.addEventListener('error', () => img.remove());
    tr.addEventListener('click', () => openGroup(i));
    el.groupTableBody.appendChild(tr);
  });
}

function updateOverviewState() {
  const { used, total, avail } = groupCounts();
  cardRefs.forEach((card, i) => {
    const c = dataset.constellations[i];
    const unlocked = rules.isUnlockedIndex(i);
    card.classList.toggle('locked', !unlocked);
    card.classList.toggle('active-group', i === currentGroup);
    const chips = card.querySelectorAll('.gc-chips .chip');
    if (chips[0]) chips[0].textContent = `已用 ${used[i]} / ${total[i]}`;
    if (chips[1]) chips[1].textContent = `可加 ${avail[i]}`;
    if (chips[2]) {
      chips[2].className = `chip ${unlocked ? 'dim' : 'lock'}`;
      chips[2].textContent = unlocked ? rules.unlockLabel(c) : `未解锁 · ${rules.unlockLabel(c)}`;
    }
    const badge = card.querySelector('.gc-count');
    if (badge) {
      const num = badge.querySelector('b');
      if (num) num.textContent = String(used[i]);
      badge.classList.toggle('zero', used[i] === 0);
    }
  });
  if (el.btnClearTalents) el.btnClearTalents.disabled = used.every((v) => v === 0);
  if (!el.groupTableWrap.hidden) buildGroupTable();
}

function setViewMode(mode) {
  viewMode = mode;
  el.groupGrid.hidden = mode !== 'grid';
  el.groupTableWrap.hidden = mode !== 'table';
  el.btnViewToggle.textContent = mode === 'grid' ? '切换为列表' : '切换为卡片';
  if (mode === 'table') buildGroupTable();
}

// ------------------------------------------------------------------ 异界配置（探针 / 罗盘 / 星盘）
const LOADOUT_DEFS = [
  { kind: 'probe', index: -1, label: '探针' },
  { kind: 'compass', index: 0, label: '罗盘 1' },
  { kind: 'compass', index: 1, label: '罗盘 2' },
  { kind: 'compass', index: 2, label: '罗盘 3' },
  { kind: 'compass', index: 3, label: '罗盘 4' },
];

function qualityClass(quality) {
  return quality === 2 ? 'q2' : quality === 3 ? 'q3' : quality === 100 ? 'q100' : '';
}

function emptyLoadout() {
  return { probe: null, compass: [null, null, null, null] };
}

function currentLoadout() {
  const plan = store && store.active;
  return plan && plan.loadout ? plan.loadout : emptyLoadout();
}

function slotSlug(kind, index) {
  const l = currentLoadout();
  return kind === 'probe' ? l.probe || null : l.compass[index] || null;
}

function slotItem(kind, index) {
  const slug = slotSlug(kind, index);
  return slug ? itemMap.get(slug) || null : null;
}

function buildLoadoutPanel() {
  if (!el.loadoutSlots) return;
  loadoutSlots = [];
  el.loadoutSlots.innerHTML = '';
  if (!itemsData) {
    el.loadoutSlots.innerHTML = '<div class="lo-empty">物品数据缺失</div>';
    return;
  }
  for (const def of LOADOUT_DEFS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lo-slot';
    b.dataset.kind = def.kind;
    b.dataset.index = String(def.index);
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideItemTooltip();
      const item = slotItem(def.kind, def.index);
      if (item) openUnloadPopover(def.kind, def.index, b);
      else openItemPicker(def.kind, def.index);
    });
    b.addEventListener('mouseenter', (ev) => {
      const item = slotItem(def.kind, def.index);
      if (item) showItemTooltip(item, ev);
    });
    b.addEventListener('mousemove', (ev) => {
      if (el.itemTooltip && !el.itemTooltip.hidden) positionItemTooltip(ev);
    });
    b.addEventListener('mouseleave', hideItemTooltip);
    loadoutSlots.push({ ...def, el: b });
    el.loadoutSlots.appendChild(b);
  }
  renderLoadout();
}

function renderLoadout() {
  if (!loadoutSlots.length) return;
  const loadout = currentLoadout();
  for (const s of loadoutSlots) {
    const slug = s.kind === 'probe' ? loadout.probe : loadout.compass[s.index];
    const item = slug ? itemMap.get(slug) || null : null;
    s.el.classList.toggle('filled', Boolean(item));
    s.el.classList.remove('q2', 'q3', 'q100');
    if (item) {
      s.el.classList.add(qualityClass(item.quality));
      s.el.innerHTML = `<img class="lo-icon" src="${item.icon}" alt=""><span class="lo-name">${escapeHtml(item.name)}</span>`;
      s.el.title = '';
    } else {
      s.el.innerHTML = `<span class="lo-slot-label">${escapeHtml(s.label)}</span><span class="lo-slot-plus">＋</span>`;
      s.el.title = `点击选择${s.label}`;
    }
  }
}

function showItemTooltip(item, ev) {
  if (!el.itemTooltip) return;
  const rarity = item.rarity ? `<div class="it-rarity ${qualityClass(item.quality)}">${escapeHtml(item.rarity)}</div>` : '';
  const effects = item.effects && item.effects.length ? item.effects.join('\n') : '暂无词条文本';
  el.itemTooltip.innerHTML = `<h4>${escapeHtml(item.name)}</h4>${rarity}<div class="it-effects">${escapeHtml(effects)}</div>`;
  el.itemTooltip.hidden = false;
  positionItemTooltip(ev);
}

function positionItemTooltip(ev) {
  if (!el.itemTooltip || el.itemTooltip.hidden) return;
  const pad = 16;
  const tt = el.itemTooltip;
  const w = tt.offsetWidth;
  const h = tt.offsetHeight;
  let x = ev.clientX + pad;
  let y = ev.clientY + pad;
  if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
  if (y + h > window.innerHeight - 8) y = ev.clientY - h - pad;
  tt.style.left = `${Math.max(8, x)}px`;
  tt.style.top = `${Math.max(8, y)}px`;
}

function hideItemTooltip() {
  if (el.itemTooltip) el.itemTooltip.hidden = true;
}

function hideUnloadPopover() {
  unloadState = null;
  if (el.unloadPop) el.unloadPop.hidden = true;
}

function openUnloadPopover(kind, index, slotEl) {
  const item = slotItem(kind, index);
  if (!item) return;
  unloadState = { kind, index };
  el.unloadName.textContent = item.name;
  el.unloadPop.hidden = false;
  const r = slotEl.getBoundingClientRect();
  const w = el.unloadPop.offsetWidth || 220;
  const h = el.unloadPop.offsetHeight || 42;
  let left = r.left - w - 8;
  if (left < 8) left = Math.min(window.innerWidth - w - 8, r.right + 8);
  const top = Math.min(window.innerHeight - h - 8, Math.max(8, r.top + r.height / 2 - h / 2));
  el.unloadPop.style.left = `${Math.max(8, left)}px`;
  el.unloadPop.style.top = `${top}px`;
}

function doUnloadSlot() {
  if (!unloadState) return;
  const { kind, index } = unloadState;
  const item = slotItem(kind, index);
  const next = cloneLoadout(currentLoadout());
  if (kind === 'probe') next.probe = null;
  else next.compass[index] = null;
  store.setLoadout(store.active, next);
  hideUnloadPopover();
  if (item) toast(`已卸下「${item.name}」`, 'info', '装备');
}

function openItemPicker(kind, index) {
  if (!itemsData) {
    toast('物品数据未加载，无法选择罗盘 / 探针', 'error', 'ERR');
    return;
  }
  pickerState = {
    kind,
    index,
    tab: kind === 'probe' ? 'profound' : 'compass',
    rarity: '魔法',
  };
  el.itemTitle.textContent = kind === 'probe' ? '选择探针' : '选择罗盘 / 星盘';
  hideItemTooltip();
  el.itemDialog.appendChild(el.itemTooltip); // 物品提示随弹窗进顶层，避免被 modal 遮挡
  renderItemPicker();
  openModal(el.itemDialog);
}

function renderItemPicker() {
  if (!pickerState) return;
  const isProbe = pickerState.kind === 'probe';
  const tabs = isProbe
    ? [{ key: 'profound', label: '幽邃探针' }, { key: 'deep', label: '深空探针' }]
    : [{ key: 'compass', label: '罗盘' }, { key: 'astrolabe', label: '星盘' }];
  el.itemTabs.innerHTML = '';
  for (const t of tabs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `item-tab${pickerState.tab === t.key ? ' on' : ''}`;
    b.textContent = t.label;
    b.addEventListener('click', () => {
      pickerState.tab = t.key;
      renderItemPicker();
    });
    el.itemTabs.appendChild(b);
  }

  const showRarity = !isProbe && pickerState.tab === 'compass';
  el.itemSubtabs.hidden = !showRarity;
  el.itemSubtabs.innerHTML = '';
  if (showRarity) {
    for (const rarity of ['魔法', '稀有', '传奇']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `item-tab${pickerState.rarity === rarity ? ' on' : ''}`;
      b.textContent = rarity;
      b.addEventListener('click', () => {
        pickerState.rarity = rarity;
        renderItemPicker();
      });
      el.itemSubtabs.appendChild(b);
    }
  }

  let list = [];
  if (isProbe) list = itemsData.items.filter((it) => it.kind === 'probe' && it.probeType === pickerState.tab);
  else if (pickerState.tab === 'astrolabe') list = itemsData.items.filter((it) => it.kind === 'astrolabe');
  else list = itemsData.items.filter((it) => it.kind === 'compass' && it.rarity === pickerState.rarity);

  const used = new Set((currentLoadout().compass || []).filter(Boolean));
  el.itemGrid.innerHTML = '';
  for (const item of list) {
    const usedIndex = pickerState.kind === 'compass' ? (currentLoadout().compass || []).indexOf(item.slug) : -1;
    const isUsed = used.has(item.slug) && usedIndex >= 0;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `item-cell ${qualityClass(item.quality)}${isUsed ? ' used' : ''}`;
    b.dataset.slug = item.slug;
    if (isUsed) b.disabled = true;
    const tag = isUsed ? `已放罗盘 ${usedIndex + 1}` : item.rarity || (item.kind === 'probe' ? (item.probeType === 'deep' ? '深空' : '幽邃') : '星盘');
    b.innerHTML = `<img class="item-icon" src="${item.icon}" alt="" loading="lazy"><span class="item-cell-name">${escapeHtml(item.name)}</span><span class="item-cell-tag">${escapeHtml(tag)}</span>`;
    b.addEventListener('mouseenter', (ev) => showItemTooltip(item, ev));
    b.addEventListener('mousemove', (ev) => positionItemTooltip(ev));
    b.addEventListener('mouseleave', hideItemTooltip);
    b.addEventListener('click', () => selectPickerItem(item));
    el.itemGrid.appendChild(b);
  }
}

function selectPickerItem(item) {
  if (!pickerState) return;
  const plan = store.active;
  const next = cloneLoadout(plan.loadout);
  if (pickerState.kind === 'probe') next.probe = item.slug;
  else next.compass[pickerState.index] = item.slug;
  store.setLoadout(plan, next);
  const where = pickerState.kind === 'probe' ? '探针' : `罗盘 ${pickerState.index + 1}`;
  toast(`已装备「${item.name}」到${where}`, 'ok', '装备');
  hideItemTooltip();
  pickerState = null;
  el.itemDialog.close();
}

// ------------------------------------------------------------------ 单群视图
function openGroup(i) {
  const c = dataset.constellations[i];
  if (!c) return;
  currentGroup = i;
  el.overview.hidden = true;
  el.groupView.hidden = false;
  clearHoverPreview();
  renderer.setGroup(i);
  renderer.setState({ alloc, available, moment: rules.moment, selected: null });
  updateGroupView();
  updateOverviewState();
  // 首帧后同步一次 HUD（尺寸依赖布局）
  requestAnimationFrame(updateHud);
}

function closeGroup() {
  if (currentGroup < 0) return;
  currentGroup = -1;
  clearHoverPreview();
  el.groupView.hidden = true;
  el.overview.hidden = false;
  el.tooltip.hidden = true;
  hoverTipId = null;
  updateOverviewState();
}

function updateGroupView() {
  if (currentGroup < 0) return;
  const i = currentGroup;
  const c = dataset.constellations[i];
  const nodes = dataset.nodes.filter((n) => n.c === i);
  const used = nodes.filter((n) => n.type !== 'start' && alloc.has(n.id)).length;
  const avail = nodes.filter((n) => available.has(n.id)).length;
  const unlocked = rules.isUnlockedIndex(i);
  el.groupTitle.textContent = c.name_zh;
  el.groupSub.textContent = `${c.slug} · ${c.type_label || '天赋星群'} · 解锁：${rules.unlockLabel(c)} · 根节点 ${c.root_node_id}`;
  el.groupStats.innerHTML = [
    `<span class="chip">节点 ${nodes.length}</span>`,
    `<span class="chip star">已用 ${used} / ${nodes.length - 1}</span>`,
    `<span class="chip">可加点 ${avail}</span>`,
    `<span class="chip dim">边 ${c.edge_count}（cross ${c.cross_edge_count}）</span>`,
    `<span class="chip dim">max_depth ${c.max_depth}</span>`,
  ].join('');
  if (!unlocked) {
    el.lockBanner.hidden = false;
    el.lockBanner.textContent = `当前为${momentLabel(rules.moment)}，本群需「${rules.unlockLabel(c)}」后解锁；切换顶部「当前时刻」可预览。`;
  } else {
    el.lockBanner.hidden = true;
  }
  if (el.btnClearGroup) el.btnClearGroup.disabled = used === 0;
  updateHud();
}

function updateHud() {
  if (currentGroup < 0 || !renderer) return;
  const i = currentGroup;
  const c = dataset.constellations[i];
  const nodes = dataset.nodes.filter((n) => n.c === i);
  const pts = rules.points(alloc);
  const v = renderer.stats();
  const problems = rules.validate(alloc, { checkUnlock: true }).problems;
  el.groupHud.textContent =
    `${c.name_zh} · 缩放 ${v.scale.toFixed(2)}× · 本群节点 ${nodes.length} · 边 ${renderer.edges.length}\n` +
    `已加 ${pts.count} 节点 · 星辰 ${pts.starUsed}/${STAR_CAP} · 主星 ${pts.primeUsed}/${PRIME_CAP} · ${momentLabel(rules.moment)}\n` +
    `结构校验：${problems.length ? `⚠ ${problems.length} 项（点「规则自检」查看）` : '✓ 通过'}`;
}

// ------------------------------------------------------------------ 加点交互
function tooltipHtml(node) {
  const group = rules.groupOf(node);
  const cost = rules.costOf(node);
  const isStart = node.type === 'start';
  const active = rules.isActive(node.id, alloc);
  const costText = isStart
    ? '0 点（入口，默认激活）'
    : node.type === 'main_star'
      ? `1 主星点${cost.star ? ` + ${cost.star} 星辰` : ''}`
      : `${cost.star} 星辰${node.extra ? `（含额外 ${node.extra}）` : ''}`;
  let stateLine = '';
  let stateClass = '';
  if (isStart) {
    stateLine = '起始节点：0 点入口，不可取消';
    stateClass = 'bad';
  } else if (active) {
    stateLine = '已激活 · 单击 / 右键取消（可能触发 R5 级联）';
  } else {
    const check = rules.canAllocate(node.id, alloc);
    if (check.ok) stateLine = '可加点：满足 R1 相邻 / R2 池 / R4 解锁';
    else {
      stateLine = check.message;
      stateClass = 'bad';
    }
  }
  const depth = rules.depth.get(node.id);
  return `<h4>${escapeHtml(rules.nodeTitle(node))}</h4>
    <div class="tt-meta">#${node.id} · ${escapeHtml(TYPE_STYLE[node.type]?.label || node.type)} · ${escapeHtml(group?.name_zh || '')}${depth != null ? ` · 深度 ${depth}` : ''}</div>
    <div class="tt-cost">消耗：${escapeHtml(costText)}</div>
    ${rules.effectText(node) ? `<div class="tt-effect">${escapeHtml(rules.effectText(node))}</div>` : ''}
    <div class="tt-state ${stateClass}">${escapeHtml(stateLine)}</div>`;
}

/** 悬停紧凑提示：只显示节点名、天赋效果与消耗（不弹按钮、不判可否加点）。 */
function hoverHtml(node) {
  const cost = rules.costOf(node);
  const isStart = node.type === 'start';
  const costText = isStart
    ? '0 点（入口）'
    : node.type === 'main_star'
      ? `主星 ${cost.prime}${cost.star ? ` + 星辰 ${cost.star}` : ''}`
      : `${cost.star} 星辰${node.extra ? `（含额外 ${node.extra}）` : ''}`;
  const effect = rules.effectText(node);
  return `<h4>${escapeHtml(rules.nodeTitle(node))}</h4>
    <div class="tt-cost">消耗：${escapeHtml(costText)}</div>
    ${effect ? `<div class="tt-effect">${escapeHtml(effect)}</div>` : '<div class="tt-effect tt-empty">暂无词条文本</div>'}`;
}

function positionTooltip(ev) {
  const pad = 14;
  const tt = el.tooltip;
  tt.hidden = false;
  const w = tt.offsetWidth;
  const h = tt.offsetHeight;
  let x = ev.clientX + pad;
  let y = ev.clientY + pad;
  if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
  if (y + h > window.innerHeight - 8) y = ev.clientY - h - pad;
  tt.style.left = `${Math.max(8, x)}px`;
  tt.style.top = `${Math.max(8, y)}px`;
}

function onNodeClick(node) {
  if (!node) return;
  if (node.type === 'start') {
    toast('起始节点已自动点亮，无需加点', 'info', 'START');
    return;
  }
  if (alloc.has(node.id)) {
    doRelease(node);
    return;
  }
  // 单击任意未激活节点：自动补齐「已激活区域 → 该节点」的最短路径（相邻节点即只加 1 个）
  const pathRes = rules.findPathTo(node.id, alloc);
  if (!pathRes.ok) {
    toast(pathRes.message, pathRes.code === 'R4' ? 'warn' : 'error', pathRes.code);
    return;
  }
  if (pathRes.path.length <= 1) {
    const res = rules.allocate(node.id, alloc);
    if (!res.ok) {
      toast(res.message, res.code === 'R4' ? 'warn' : 'error', res.code);
      return;
    }
    store.addNode(store.active, node.id);
    toast(res.message, 'ok', 'OK');
    return;
  }
  store.setAlloc(store.active, rules.applyPath(pathRes.path, alloc));
  renderer.flashPath(pathRes.path, pathRes.edges);
  toast(pathRes.message, 'ok', 'OK');
}

function doRelease(node) {
  const res = rules.release(node.id, alloc);
  if (!res.ok) {
    toast(res.message, res.code === 'NOOP' ? 'info' : 'warn', res.code);
    return;
  }
  store.setAlloc(store.active, res.allocations);
  if (res.cascade.length) toast(res.message, 'warn', 'R5');
  else toast(res.message, 'ok', 'OK');
}

// ------------------------------------------------------------------ 清除星群天赋
/** 清掉某个星群的全部已加点数（起始节点本来就不在 alloc 里）；返回清除的点数。 */
function clearGroupTalentPoints(i) {
  const remove = [];
  const keep = [];
  for (const id of alloc) {
    const n = rules.nodeById(id);
    if (n && n.c === i && n.type !== 'start') remove.push(id);
    else keep.push(id);
  }
  if (!remove.length) return 0;
  store.setAlloc(store.active, keep);
  return remove.length;
}

function confirmClearGroup(i, n) {
  const c = dataset.constellations[i];
  return confirmDialog(
    '清除星群天赋',
    `确定清除「${escapeHtml(c.name_zh)}」的 <b>${n}</b> 个天赋点吗？<br><span class="muted">清除后可以按 Ctrl+Z 撤销。</span>`,
    '清除',
  );
}

function renderClearList() {
  const { used } = groupCounts();
  const rows = [];
  used.forEach((n, i) => { if (n > 0) rows.push({ i, n }); });
  el.clearList.innerHTML = '';
  if (!rows.length) {
    el.clearList.innerHTML = '<div class="search-empty">当前方案没有已加点的星群。</div>';
    return false;
  }
  for (const { i, n } of rows) {
    const c = dataset.constellations[i];
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'open-row clear-row';
    row.innerHTML = `${c.icon ? `<img class="row-icon" src="../${escapeHtml(c.icon)}" alt="" loading="lazy">` : ''}<span class="cr-name">${escapeHtml(c.name_zh)}</span><span class="or-meta">${n} 点</span><span class="cr-action">清除</span>`;
    row.addEventListener('click', async () => {
      if (!(await confirmClearGroup(i, n))) return;
      const cleared = clearGroupTalentPoints(i);
      toast(`已清除「${c.name_zh}」的 ${cleared} 个天赋点`, 'ok', 'CLEAR');
      renderClearList();
      const now = groupCounts().used;
      if (now.every((v) => v === 0)) el.clearDialog.close();
    });
    el.clearList.appendChild(row);
  }
  const total = rows.reduce((sum, r) => sum + r.n, 0);
  const allRow = document.createElement('button');
  allRow.type = 'button';
  allRow.className = 'open-row clear-row clear-all';
  allRow.innerHTML = `<span class="cr-name">全部星群</span><span class="or-meta">${rows.length} 个星群 · 共 ${total} 点</span><span class="cr-action">全部清除</span>`;
  allRow.addEventListener('click', async () => {
    if (!(await confirmClearAll(total, rows.length))) return;
    store.setAlloc(store.active, []);
    toast(`已清除全部星群共 ${total} 个天赋点`, 'ok', 'CLEAR');
    el.clearDialog.close();
  });
  el.clearList.appendChild(allRow);
  return true;
}

function confirmClearAll(total, groups) {
  return confirmDialog(
    '清除全部星群天赋',
    `确定清除全部 <b>${groups}</b> 个星群、共 <b>${total}</b> 个天赋点吗？<br><span class="muted">清除后可以按 Ctrl+Z 撤销。</span>`,
    '全部清除',
  );
}

function openClearDialog() {
  if (!renderClearList()) {
    toast('当前方案还没有已加天赋点', 'info', 'CLEAR');
    return;
  }
  openModal(el.clearDialog);
}

async function onClearGroupClick() {
  if (currentGroup < 0) return;
  const c = dataset.constellations[currentGroup];
  const n = groupCounts().used[currentGroup] || 0;
  if (!n) {
    toast('本星群还没有已加天赋点', 'info', 'CLEAR');
    return;
  }
  if (!(await confirmClearGroup(currentGroup, n))) return;
  const cleared = clearGroupTalentPoints(currentGroup);
  toast(`已清除「${c.name_zh}」的 ${cleared} 个天赋点`, 'ok', 'CLEAR');
}

/** 悬停：显示节点名 + 天赋效果 + 消耗，跟随鼠标；不加点、不弹按钮。 */
let hoverTipId = null;
function onHover(node, ev) {
  if (!node) {
    hoverTipId = null;
    el.tooltip.hidden = true;
    el.chart.style.cursor = 'grab';
    return;
  }
  if (hoverTipId !== node.id) {
    el.tooltip.innerHTML = hoverHtml(node);
    hoverTipId = node.id;
  }
  positionTooltip(ev);
  el.chart.style.cursor = alloc.has(node.id) ? 'pointer' : 'crosshair';
}

function clearHoverPreview() {
  if (renderer) renderer.clearPreview();
}

/** 一键加点：BFS 最短缺失路径批量补点，预算不足则原子失败（不改动任何状态）。 */
function quickAdd(node) {
  if (!node) return;
  const res = rules.findPathTo(node.id, alloc);
  if (!res.ok) {
    if (res.nodes && res.nodes.length) renderer.setPreview(res.nodes.map((n) => n.id), res.edges);
    toast(res.message, res.code === 'R4' ? 'warn' : 'error', res.code);
    return;
  }
  store.setAlloc(store.active, rules.applyPath(res.path, alloc));
  clearHoverPreview();
  toast(res.message, 'ok', 'OK');
}

/** 一键移除：取消该节点并级联取消失去连通路径的下游节点（rules.release 已实现）。 */
function quickRemove(node) {
  if (!node) return;
  clearHoverPreview();
  doRelease(node);
}

// ------------------------------------------------------------------ 搜索
function renderSearch() {
  const q = el.searchInput.value.trim();
  if (!q) {
    el.searchResults.hidden = true;
    el.searchResults.innerHTML = '';
    return;
  }
  if (/^401(0[1-9]|[12][0-9]|3[0-2])$/.test(q)) {
    el.searchResults.hidden = false;
    el.searchResults.innerHTML = '<div class="search-empty">40101–40132 是已剔除的会员积分遗留节点，产品内不存在。</div>';
    return;
  }
  const hits = rules.search(q, 24);
  el.searchResults.hidden = false;
  if (!hits.length) {
    el.searchResults.innerHTML = '<div class="search-empty">没有匹配的节点名 / 节点 id / 词条。</div>';
    return;
  }
  el.searchResults.innerHTML = '';
  for (const { node, group } of hits) {
    const cost = rules.costOf(node);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'search-row';
    const costText = node.type === 'start' ? '入口' : node.type === 'main_star' ? `${cost.prime} 主星 + ${cost.star} 星辰` : `${cost.star} 星辰`;
    row.innerHTML = `<span>${escapeHtml(rules.nodeTitle(node))}</span><span class="sr-id">#${node.id}</span><span class="sr-cost">${costText}</span><span class="sr-group">${escapeHtml(group?.name_zh || '')}</span>`;
    row.addEventListener('click', () => {
      el.searchResults.hidden = true;
      el.searchInput.value = '';
      if (currentGroup !== node.c) openGroup(node.c);
      requestAnimationFrame(() => {
        renderer.focusNode(node.id);
        el.tooltip.innerHTML = tooltipHtml(node);
        hoverTipId = null;
        positionTooltip({ clientX: window.innerWidth / 2, clientY: window.innerHeight / 2 });
        setTimeout(() => {
          el.tooltip.hidden = true;
          hoverTipId = null;
        }, 2600);
        updateHud();
      });
    });
    el.searchResults.appendChild(row);
  }
}

// ------------------------------------------------------------------ 方案操作
async function doNew() {
  const name = await inputDialog('新建方案', '方案名', `方案 ${store.plans.length + 1}`);
  if (!name) return;
  const plan = store.create(name, rules.moment, []);
  toast(`已新建方案「${plan.name}」，写入 Plan 目录中`, 'ok', 'NEW');
}

async function doRename() {
  const plan = store.active;
  const name = await inputDialog('重命名方案', '新方案名', plan.name);
  if (!name) return;
  const res = await store.rename(plan.name, name);
  if (!res.ok) {
    toast(`重命名失败：${res.error}`, 'error', 'ERR');
    return;
  }
  toast(`已重命名为「${res.plan.name}」`, 'ok', 'RENAME');
}

function doClone() {
  const plan = store.duplicate(store.active.name);
  if (plan) toast(`已复制为「${plan.name}」（Plan 目录新增文件）`, 'ok', 'CLONE');
}

async function doDelete() {
  const plan = store.active;
  if (store.plans.length <= 1) {
    toast('至少保留一个方案，无法删除', 'warn', 'DEL');
    return;
  }
  const ok = await confirmDialog('删除方案', `确定删除方案「${escapeHtml(plan.name)}」？<br>同时会删除 <code>Plan/${escapeHtml(fileSafeName(plan.name))}.json</code>，不可恢复。`, '删除');
  if (!ok) return;
  const res = await store.remove(plan.name);
  if (!res.ok) {
    toast(`删除失败：${res.error}`, 'error', 'ERR');
    return;
  }
  toast(`已删除方案「${plan.name}」`, 'ok', 'DEL');
}

async function doExport() {
  const res = await store.exportActive();
  if (!res || res.canceled) return;
  if (!res.ok) {
    toast(`导出失败：${res.error}`, 'error', 'ERR');
    return;
  }
  toast(`已导出到 ${res.path}`, 'ok', 'EXPORT');
}

async function doImport() {
  const res = await store.importFromDialog();
  if (!res.ok) {
    if (!res.canceled) toast(`导入失败：${res.error}`, 'error', 'ERR');
    return;
  }
  const parsed = res.plan;
  const check = rules.validate(parsed.alloc, { checkUnlock: false });
  const hard = check.problems.filter((p) => p.code === 'R6' || p.code === 'START');
  if (hard.length) {
    const why = hard[0].code === 'START' ? '方案里包含起始节点' : '方案里有不存在的节点';
    toast(`导入被拒绝：${why}${hard.length > 1 ? ` 等 ${hard.length} 项` : ''}`, 'error', hard[0].code);
    return;
  }
  let ids = parsed.alloc.filter((id) => {
    const n = rules.nodeById(id);
    return n && n.type !== 'start';
  });
  const removed = rules.pruneUnreachable(new Set(ids));
  if (removed.length) ids = ids.filter((id) => !removed.includes(id));
  const plan = store.create(parsed.name, parsed.moment, ids, parsed.loadout, parsed.diffs);
  toast(`已导入「${plan.name}」：${ids.length} 节点${removed.length ? `，跳过 ${removed.length} 个不连通节点` : ''}`, 'ok', 'IMPORT');
}

async function doSaveAs() {
  const plan = store.active;
  const name = await inputDialog('另存为', '新方案名', `${plan.name} 副本`);
  if (!name) return;
  const p = store.create(name, plan.moment, plan.alloc.slice(), cloneLoadout(plan.loadout), plan.diffs.slice());
  const res = await store.flush();
  toast(res.state === 'error' ? `另存失败：${res.error}` : `已另存为「${p.name}」：${res.path}`, res.state === 'error' ? 'error' : 'ok', 'SAVEAS');
}

async function openPlanDialog() {
  const files = await store.listDiskFiles();
  el.openList.innerHTML = '';
  if (!files.length) {
    el.openList.innerHTML = '<div class="search-empty">Plan 目录为空。</div>';
  }
  for (const f of files) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `open-row ${f.error ? 'broken' : ''}`;
    row.innerHTML = `<span class="or-file">${escapeHtml(f.file)}</span><span class="or-meta">${f.error ? '损坏：' + escapeHtml(f.error) : '可载入'}</span>`;
    row.addEventListener('click', async () => {
      el.openDialog.close();
      const res = await store.reloadFromDisk(f.file);
      if (!res.ok) {
        toast(`打开失败：${res.error}`, 'error', 'ERR');
        return;
      }
      toast(`已载入「${res.plan.name}」（${res.plan.alloc.length} 节点）`, 'ok', 'OPEN');
    });
    el.openList.appendChild(row);
  }
  openModal(el.openDialog);
}

// ------------------------------------------------------------------ 撤销 / 重做
function doUndo() {
  const plan = store.active;
  if (!store.canUndo(plan.name)) return;
  store.undo(plan);
  toast('已撤销', 'info', 'UNDO');
}
function doRedo() {
  const plan = store.active;
  if (!store.canRedo(plan.name)) return;
  store.redo(plan);
  toast('已重做', 'info', 'REDO');
}

// ------------------------------------------------------------------ 规则对话框
function buildRulesDialog() {
  el.rulesList.innerHTML = '';
  for (const code of Object.keys(RULE_TITLES)) {
    const item = document.createElement('div');
    item.className = `rule-item ${code === 'R7' ? 'off' : ''}`;
    item.innerHTML = `<h4>${code} ${escapeHtml(RULE_TITLES[code])}</h4><p>${escapeHtml(RULE_DESCRIPTIONS[code])}</p>`;
    el.rulesList.appendChild(item);
  }
}

function renderRulesValidate() {
  const res = rules.validate(alloc, { checkUnlock: true });
  el.rulesValidate.className = `rules-validate ${res.ok ? '' : 'bad'}`;
  if (res.ok) {
    el.rulesValidate.textContent =
      `✓ 通过：${res.count} 个加点节点 · 星辰 ${res.starUsed}/${STAR_CAP} · 主星 ${res.primeUsed}/${PRIME_CAP} · 全部可达（无向邻接 BFS 从起始节点出发）。`;
  } else {
    el.rulesValidate.textContent = `✗ ${res.problems.length} 项问题：\n${res.problems.map((p) => `· [${p.code}] ${p.message}`).join('\n')}`;
  }
}

// ------------------------------------------------------------------ 性能面板
async function runPerfBench() {
  el.perf.hidden = false;
  if (currentGroup < 0) {
    el.perf.textContent = '性能基准：请先进入任意星群画布再运行（当前在 27 群总览）。\n' +
      `渲染统计：frames=${renderer.stats().frames}`;
    return;
  }
  const s = renderer.stats();
  const bench = renderer.benchmark(240);
  el.perf.textContent = [
    'Canvas 渲染基准（同步 240 帧，不含浏览器合成）',
    `群：${dataset.constellations[currentGroup].name_zh}`,
    `节点 ${s.groupNodes} · 边 ${s.groupEdges} · 图元 ${bench.primitives}`,
    `平均 ${bench.avgMs} ms/帧 · p50 ${bench.p50Ms} ms · p95 ${bench.p95Ms} ms · 等效 ${bench.fpsEquivalent} FPS`,
    `总耗时 ${bench.totalMs} ms`,
    `运行统计：frames ${s.frames} · avg ${s.avgMs} ms · p95 ${s.p95Ms} ms · 缩放 ${s.scale}×`,
  ].join('\n');
}

// ------------------------------------------------------------------ 星图在线同步 UI（v0.3.0，契约 §4 / §5）
const SYNC_SOURCE_URL = 'https://tlidb.com/cn/Void_Chart';
const SYNC_RELOAD_GUARD = 'vcp.sync.reloaded';
const SYNC_STATES = ['idle', 'syncing', 'ok', 'error'];

const syncUI = {
  status: null, // 最近一次生效的 SyncStatus
  dataset: { source: 'bundled', syncedAt: null, syncState: null, error: null }, // loadDataset 返回的“当前生效数据集”来源
  manualBusy: false,
  unavailable: false,
  handledChangeKey: null,
  reloadScheduled: false,
  offPush: null,
};

let datasetVersionBase = '';
let bootBaseline = null; // 启动时的方案基线：用于判断“本会话是否有用户改动”

/** 本地时间 YYYY-MM-DD HH:mm（同步时间的展示口径） */
function formatSyncTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function sameSyncMoment(a, b) {
  if (!a || !b) return false;
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  if (Number.isNaN(ta) || Number.isNaN(tb)) return String(a) === String(b);
  return Math.abs(ta - tb) < 1000;
}

function num(v) {
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

/** 兜底 SyncStatus（主进程 handler 缺失 / 推送异常时使用），保证 UI 永不白屏 */
function defaultSyncStatus() {
  return {
    ok: false,
    state: 'idle',
    syncing: false,
    syncedAt: null,
    lastSuccessAt: null,
    lastAttemptAt: null,
    source: syncUI.dataset.source || 'bundled',
    sourceUrl: SYNC_SOURCE_URL,
    error: null,
    auto: false,
    summary: null,
  };
}

/** 把主进程返回值规范成契约 §4 的 SyncStatus 结构（字段缺失时给安全默认值） */
function normalizeSyncStatus(raw) {
  const base = defaultSyncStatus();
  if (!raw || typeof raw !== 'object') return base;
  const syncing = raw.syncing === true || raw.state === 'syncing';
  return {
    ok: raw.ok === true,
    state: SYNC_STATES.includes(raw.state) ? raw.state : syncing ? 'syncing' : 'idle',
    syncing,
    syncedAt: raw.syncedAt || null,
    lastSuccessAt: raw.lastSuccessAt || null,
    lastAttemptAt: raw.lastAttemptAt || null,
    source: raw.source === 'synced' || raw.source === 'bundled' ? raw.source : base.source,
    sourceUrl: raw.sourceUrl || SYNC_SOURCE_URL,
    error: raw.error ? String(raw.error) : null,
    auto: raw.auto === true,
    summary: raw.summary && typeof raw.summary === 'object' ? raw.summary : null,
  };
}

/** 角落小字文案（严格按契约 §5）；返回 { text, cls } */
function syncCornerView(st) {
  const s = st || defaultSyncStatus();
  const at = formatSyncTime(s.syncedAt || s.lastSuccessAt || syncUI.dataset.syncedAt);
  if (s.syncing) return { text: '数据同步：同步中…', cls: 'syncing' };
  if (s.state === 'error') {
    return {
      text: at ? `数据同步失败（上次成功 ${at}）` : '数据同步失败（点击重试）',
      cls: 'error',
    };
  }
  if (s.ok && s.state === 'ok') {
    const changed = !!(s.summary && s.summary.changed === true);
    if (!at) return { text: '数据同步：已是最新', cls: 'ok' };
    return {
      text: changed ? `数据同步：${at} · 发现更新` : `数据同步：${at} · 已是最新`,
      cls: 'ok',
    };
  }
  if (at) return { text: `数据同步：${at} · 已是最新`, cls: 'ok' };
  return { text: '数据同步：内置数据（点击同步）', cls: 'never' };
}

/** 角落小字 tooltip：来源 URL、计数、尝试/成功时间、变更摘要、错误详情 */
function syncCornerTitle(st) {
  const s = st || defaultSyncStatus();
  const lines = [`来源：${s.sourceUrl || SYNC_SOURCE_URL}`];
  const effective = syncUI.dataset.source === 'synced'
    ? `已同步${syncUI.dataset.syncedAt ? ` ${formatSyncTime(syncUI.dataset.syncedAt)}` : ''}`
    : '内置数据';
  lines.push(`当前生效数据集：${effective}`);
  const c = (s.summary && s.summary.counts) || (dataset
    ? {
      constellations: dataset.constellations.length,
      nodes: dataset.nodes.length,
      edges: dataset.edges.length,
      texts: dataset.texts ? dataset.texts.length : 0,
    }
    : null);
  if (c) lines.push(`计数：${num(c.constellations)} 群 / ${num(c.nodes)} 节点 / ${num(c.edges)} 边 / ${num(c.texts)} 词条`);
  if (s.lastAttemptAt) lines.push(`上次尝试：${formatSyncTime(s.lastAttemptAt)}${s.auto ? '（启动自动）' : '（手动）'}`);
  if (s.lastSuccessAt) lines.push(`上次成功：${formatSyncTime(s.lastSuccessAt)}`);
  if (s.summary && s.summary.changed === true) {
    const n = s.summary.nodes || {};
    const e = s.summary.edges || {};
    lines.push(`发现更新：节点 +${num(n.added)} / -${num(n.removed)} / 改 ${num(n.changed)} · 边 +${num(e.added)} / -${num(e.removed)}`);
  }
  if (s.error) lines.push(`错误：${s.error}`);
  lines.push(s.syncing ? '正在与 tlidb.com 同步…' : '点击可立即同步（主进程联网，渲染层不联网）');
  return lines.join('\n');
}

function renderSyncCorner(st) {
  if (!el.syncStatus) return;
  const view = syncCornerView(st || syncUI.status);
  el.syncStatus.textContent = view.text;
  el.syncStatus.className = `sync-corner ${view.cls}`;
  el.syncStatus.title = syncCornerTitle(st || syncUI.status);
}

function renderSyncButton() {
  if (!el.btnSync) return;
  const syncing = syncUI.manualBusy || !!(syncUI.status && syncUI.status.syncing);
  el.btnSync.disabled = syncing;
  el.btnSync.classList.toggle('loading', syncing);
  el.btnSync.textContent = syncing ? '同步中…' : '⟳ 同步';
  el.btnSync.title = syncUI.unavailable
    ? '同步功能不可用：主进程未提供同步接口'
    : syncing
      ? '正在从 tlidb.com 同步星图数据…'
      : '与火炬编年史 tlidb.com 在线同步星图结构与数值';
}

/** #dataset-version 文案/title 追加数据源（内置数据 / 已同步 <时间>） */
function updateDatasetVersion() {
  if (!el.datasetVersion || !dataset) return;
  const base = datasetVersionBase || `${dataset.meta.dataset_version || '1.0.0'} · SS14 · ${dataset.nodes.length} 节点 / ${dataset.constellations.length} 星群`;
  const sourceText = syncUI.dataset.source === 'synced'
    ? `已同步${syncUI.dataset.syncedAt ? ` ${formatSyncTime(syncUI.dataset.syncedAt)}` : ''}`
    : '内置数据';
  el.datasetVersion.textContent = `${base} · ${sourceText}`;
  const metaSource = dataset.meta.source || {};
  el.datasetVersion.title = [
    `数据集 ${dataset.meta.dataset_version || ''}（schema ${dataset.meta.schema_version || ''}）`,
    `来源 ${metaSource.site || 'tlidb'}${metaSource.index_url ? ` · ${metaSource.index_url}` : ''}`,
    `生效数据：${sourceText}`,
    `已剔除会员积分节点 ${(dataset.meta.desktop && dataset.meta.desktop.filtered_member_nodes) || 32} 个`,
    `两池：星辰 ${STAR_CAP} / 主星 ${PRIME_CAP}`,
  ].join('\n');
}

/** 启动时记录方案基线：与当前内存状态比较即可判断本会话是否有用户改动（无需 hook store 内部方法） */
function captureBootBaseline() {
  if (!store) return;
  bootBaseline = new Map();
  for (const p of store.plans) {
    bootBaseline.set(p.name, { alloc: p.alloc.join(','), moment: String(p.moment) });
  }
}

/** 本会话是否有用户改动：undo/redo 历史、方案增删、分配/时刻变更、保存异常或仍在写盘 */
function hasUserChangesSinceBoot() {
  if (!store) return true;
  if (store.saveState === 'saving' || store.saveState === 'error' || (store._pending || 0) > 0) return true;
  for (const p of store.plans) {
    const h = store.historyDepth(p.name);
    if (h.undo > 0 || h.redo > 0) return true;
  }
  if (!bootBaseline) return true;
  if (store.plans.length !== bootBaseline.size) return true;
  for (const p of store.plans) {
    const snap = bootBaseline.get(p.name);
    if (!snap) return true;
    if (snap.alloc !== p.alloc.join(',') || snap.moment !== String(p.moment)) return true;
  }
  return false;
}

/** 一次性 reload guard：sessionStorage 优先，file:// 下不可用时回退 window.name（同标签页跨 reload 保留） */
function reloadGuardHit() {
  try {
    if (sessionStorage.getItem(SYNC_RELOAD_GUARD) === '1') return true;
  } catch {
    /* file:// 下个别场景禁用 sessionStorage，忽略 */
  }
  return String(window.name || '').indexOf('vcpSyncReloaded') >= 0;
}

function markReloadGuard() {
  try {
    sessionStorage.setItem(SYNC_RELOAD_GUARD, '1');
  } catch {
    /* 同上，交给 window.name 兜底 */
  }
  if (String(window.name || '').indexOf('vcpSyncReloaded') < 0) {
    window.name = `${window.name || ''}vcpSyncReloaded`;
  }
}

/** 当前生效数据集是否就是该状态对应的同步数据（reload 生效后不必再提示“重启后生效”） */
function isSyncedDatasetEffective(st) {
  return (
    syncUI.dataset.source === 'synced' &&
    !!syncUI.dataset.syncedAt &&
    !!st.syncedAt &&
    sameSyncMoment(syncUI.dataset.syncedAt, st.syncedAt)
  );
}

/** 统一处理同步状态（boot 查询 / 主进程推送 / 手动同步返回值都走这里）；返回 { status, changedHandled } */
function handleSyncStatus(raw, opts = {}) {
  const st = normalizeSyncStatus(raw);
  syncUI.status = st;
  renderSyncCorner(st);
  renderSyncButton(st);
  updateDatasetVersion();

  let changedHandled = false;
  const changed = st.state === 'ok' && st.ok && !st.syncing && !!(st.summary && st.summary.changed === true);
  if (changed && !syncUI.reloadScheduled) {
    const key = `${st.syncedAt || ''}|${st.lastAttemptAt || ''}|changed`;
    if (key !== syncUI.handledChangeKey) {
      syncUI.handledChangeKey = key;
      changedHandled = true;
      if (isSyncedDatasetEffective(st)) {
        // 新数据集已经生效（刚 reload 过或主进程直接返回已同步数据），无需再提示
      } else if (hasUserChangesSinceBoot()) {
        toast('已同步最新数据，重启后生效', 'warn', 'SYNC');
      } else if (reloadGuardHit()) {
        toast('已同步最新数据，重启后生效（本次启动已自动重载过一次）', 'warn', 'SYNC');
      } else {
        markReloadGuard();
        syncUI.reloadScheduled = true;
        toast('发现星图数据更新，正在载入新数据…', 'info', 'SYNC');
        setTimeout(() => {
          try {
            window.location.reload();
          } catch {
            /* noop：极少数情况下 reload 被拒绝，角落仍会提示自动同步状态 */
          }
        }, 240);
      }
    }
  }
  return { status: st, changedHandled };
}

/** 手动同步按钮/角落点击：期间 disabled + 「同步中…」，完成后 toast 摘要 */
async function runSyncManual() {
  if (syncUI.manualBusy || syncUI.reloadScheduled) return;
  const api = window.voidapi || {};
  if (typeof api.syncRun !== 'function') {
    toast('同步功能不可用：主进程未提供同步接口（请确认使用完整的 v0.3.0 安装包）', 'warn', 'SYNC');
    return;
  }
  syncUI.manualBusy = true;
  renderSyncButton();
  let raw = null;
  let failure = null;
  try {
    raw = await api.syncRun({ auto: false });
  } catch (err) {
    failure = err;
  } finally {
    syncUI.manualBusy = false;
  }
  if (failure) {
    const msg = (failure && failure.message) || String(failure);
    toast(`同步失败：${msg}`, 'error', 'SYNC');
    renderSyncButton();
    return;
  }
  const st = normalizeSyncStatus(raw);
  const res = handleSyncStatus(st, { origin: 'manual' });
  renderSyncButton();
  if (!res.changedHandled) {
    if (st.state === 'syncing') {
      toast('同步已开始，完成后右下角会显示结果', 'info', 'SYNC');
    } else if (st.ok && st.state === 'ok') {
      toast(syncSummaryText(st), 'ok', 'SYNC');
    } else {
      toast(`同步失败：${st.error || '未知错误'}`, 'error', 'SYNC');
    }
  }
}

/** 同步完成 toast 摘要：与内置一致 / 发现更新 +N 节点 +M 边 */
function syncSummaryText(st) {
  const s = st && st.summary;
  if (!s) return '同步完成：已是最新数据';
  if (s.changed === true) {
    const n = s.nodes || {};
    const e = s.edges || {};
    return `同步完成：发现更新 +${num(n.added)} 节点 / +${num(e.added)} 边`;
  }
  const c = s.counts || {};
  const parts = [];
  if (c.constellations != null) parts.push(`${num(c.constellations)} 群`);
  if (c.nodes != null) parts.push(`${num(c.nodes)} 节点`);
  if (c.edges != null) parts.push(`${num(c.edges)} 边`);
  return `同步完成：${parts.length ? parts.join(' / ') : '数据集校验通过'}（与内置一致）`;
}

/** 启动后初始化同步 UI：先渲染兜底文案，再查一次状态，最后订阅主进程推送（避免白屏 / 不留监听） */
async function initSyncUI() {
  // 先画兜底，保证即使下面的 IPC 全部失败也有可读文案（主进程 handler 缺失时 UI 不白屏）
  renderSyncCorner(defaultSyncStatus());
  renderSyncButton();
  const api = window.voidapi || {};
  if (typeof api.syncStatus !== 'function' || typeof api.onSyncStatus !== 'function') {
    syncUI.unavailable = true;
    renderSyncButton();
    renderSyncCorner(defaultSyncStatus());
    return;
  }
  try {
    const st = await api.syncStatus();
    handleSyncStatus(st, { origin: 'boot' });
  } catch (err) {
    syncUI.unavailable = true;
    renderSyncCorner(defaultSyncStatus());
    console.warn('[sync] 查询同步状态失败：', err);
  }
  try {
    syncUI.offPush = api.onSyncStatus((payload) => {
      handleSyncStatus(payload, { origin: 'push' });
    });
  } catch (err) {
    console.warn('[sync] 订阅同步状态失败：', err);
  }
  renderSyncButton();
}

// ------------------------------------------------------------------ 事件绑定
function bindEvents() {
  // 顶栏
  el.momentSelect.addEventListener('change', onMomentChange);
  el.btnRules.addEventListener('click', () => {
    renderRulesValidate();
    openModal(el.rulesDialog);
  });
  el.btnHelp.addEventListener('click', () => openModal(el.hotkeysDialog));
  el.btnPerf.addEventListener('click', () => {
    if (el.perf.hidden) runPerfBench();
    else el.perf.hidden = true;
  });

  // 星图在线同步（顶栏按钮 + 右下角状态小字均可触发）
  if (el.btnSync) el.btnSync.addEventListener('click', runSyncManual);
  if (el.syncStatus) {
    el.syncStatus.addEventListener('click', runSyncManual);
    el.syncStatus.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        runSyncManual();
      }
    });
  }

  // 方案栏
  el.planSelect.addEventListener('change', () => {
    store.setActive(el.planSelect.value);
    toast(`已切换到方案「${store.active.name}」`, 'info', 'PLAN');
  });
  el.btnNew.addEventListener('click', doNew);
  el.btnRename.addEventListener('click', doRename);
  el.btnClone.addEventListener('click', doClone);
  el.btnDelete.addEventListener('click', doDelete);
  el.btnUndo.addEventListener('click', doUndo);
  el.btnRedo.addEventListener('click', doRedo);
  el.btnSave.addEventListener('click', () => doSave(true));
  el.btnSaveas.addEventListener('click', doSaveAs);
  el.btnOpen.addEventListener('click', openPlanDialog);
  el.btnExport.addEventListener('click', doExport);
  el.btnImport.addEventListener('click', doImport);
  el.btnNote.addEventListener('click', openNoteDialog);
  el.noteOk.addEventListener('click', () => {
    store.setNote(store.active, el.noteText.value);
    toast('备注已保存', 'ok', '备注');
  });
  el.planDiffs.addEventListener('change', (e) => {
    const input = e.target;
    if (!input || input.type !== 'checkbox') return;
    const checked = [...el.planDiffs.querySelectorAll('input[type="checkbox"]:checked')].map((x) => x.value);
    store.setDiffs(store.active, checked);
  });
  el.btnViewToggle.addEventListener('click', () => setViewMode(viewMode === 'grid' ? 'table' : 'grid'));

  // 搜索
  el.searchInput.addEventListener('input', renderSearch);
  el.searchInput.addEventListener('focus', () => {
    if (el.searchInput.value.trim()) renderSearch();
  });
  document.addEventListener('click', (e) => {
    if (!el.searchResults.hidden && !el.searchResults.contains(e.target) && e.target !== el.searchInput) {
      el.searchResults.hidden = true;
    }
  });

  // 单群
  el.btnBack.addEventListener('click', closeGroup);
  el.btnClearGroup.addEventListener('click', onClearGroupClick);
  el.btnClearTalents.addEventListener('click', openClearDialog);
  el.unloadBtn.addEventListener('click', doUnloadSlot);
  el.itemDialog.addEventListener('close', () => {
    pickerState = null;
    hideItemTooltip();
    if (el.itemTooltip.parentElement !== document.body) document.body.appendChild(el.itemTooltip);
  });
  document.addEventListener('click', (e) => {
    if (el.unloadPop.hidden) return;
    const slot = e.target.closest ? e.target.closest('.lo-slot') : null;
    if (slot || el.unloadPop.contains(e.target)) return;
    hideUnloadPopover();
  });
  window.addEventListener('resize', () => {
    hideUnloadPopover();
    hideItemTooltip();
  });
  // 拖拽平移从节点上开始时，别让悬停提示停在原地
  el.chart.addEventListener('pointerdown', () => {
    el.tooltip.hidden = true;
    hoverTipId = null;
  });

  // 对话框按钮
  el.inputValue.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el.inputOk.click();
    }
  });
  el.openRefresh.addEventListener('click', async (e) => {
    e.preventDefault();
    const prev = el.openDialog.returnValue;
    el.openDialog.close('refresh');
    await openPlanDialog();
    void prev;
  });

  // 键盘
  document.addEventListener('keydown', onKeydown);

  // 初始视图
  setViewMode('grid');

  // 退出前 flush（主进程会先发 close-request，这里再兜底一次）
  window.voidapi.onCloseRequest ? window.voidapi.onCloseRequest(async () => {
    try {
      await store.flush();
    } finally {
      window.voidapi.quit();
    }
  }) : null;
  window.addEventListener('beforeunload', () => {
    try {
      store.flush();
    } catch {
      /* noop */
    }
  });
}

function onKeydown(e) {
  const tag = (e.target && e.target.tagName) || '';
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  const key = String(e.key || '').toLowerCase();
  if (e.key === 'Escape') {
    if (!el.unloadPop.hidden) {
      hideUnloadPopover();
      return;
    }
    if (el.searchResults && !el.searchResults.hidden) {
      el.searchResults.hidden = true;
      return;
    }
    if (typing) return;
    closeGroup();
    return;
  }
  if (e.key === 'F1') {
    e.preventDefault();
    openModal(el.hotkeysDialog);
    return;
  }
  if (mod && key === 's') {
    e.preventDefault();
    if (e.shiftKey) doSaveAs();
    else doSave(true);
    return;
  }
  if (typing) return;
  if (mod) {
    if (key === 'o') {
      e.preventDefault();
      openPlanDialog();
      return;
    }
    if (key === 'n') {
      e.preventDefault();
      doNew();
      return;
    }
    if (key === 'e') {
      e.preventDefault();
      doExport();
      return;
    }
    if (key === 'z') {
      e.preventDefault();
      if (e.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (key === 'y') {
      e.preventDefault();
      doRedo();
      return;
    }
  }
  if (currentGroup < 0) return;
  if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    renderer.zoomBy(1.15);
    updateHud();
  } else if (e.key === '-' || e.key === '_') {
    e.preventDefault();
    renderer.zoomBy(1 / 1.15);
    updateHud();
  } else if (e.key === '0') {
    e.preventDefault();
    renderer.resetView();
    updateHud();
  }
}

// ------------------------------------------------------------------ 启动
function makeRenderer() {
  renderer = new ChartRenderer(el.chart, rules, {
    onNodeClick: (node) => onNodeClick(node),
    onNodeContext: (node) => {
      if (!node) return;
      if (alloc.has(node.id)) doRelease(node);
      else onNodeClick(node);
    },
    onHover: (node, ev) => onHover(node, ev),
    onViewChange: () => updateHud(),
  });
}

function exposeDebugApi() {
  const api = {
    dataset,
    rules,
    store,
    renderer,
    TYPE_STYLE,
    starCap: STAR_CAP,
    primeCap: PRIME_CAP,
    items: () => itemsData,
    itemBySlug: (slug) => itemMap.get(slug) || null,
    get loadout() {
      return cloneLoadout(currentLoadout());
    },
    openGroup,
    closeGroup,
    toast,
    runPerfBench,
    quickAdd: (idOrNode) => quickAdd(typeof idOrNode === 'number' ? rules.nodeById(idOrNode) : idOrNode),
    quickRemove: (idOrNode) => quickRemove(typeof idOrNode === 'number' ? rules.nodeById(idOrNode) : idOrNode),
    findPathTo: (id) => rules.findPathTo(id, alloc),
    get currentGroup() {
      return currentGroup;
    },
    get alloc() {
      return [...alloc];
    },
    get available() {
      return [...available];
    },
    get moment() {
      return rules.moment;
    },
    /** CDP / 自动化验证用：强制同名覆盖写并等待落盘 */
    async saveNow() {
      await doSave(true);
      await store.flush();
      return { path: store.lastSavedPath, state: store.saveState, error: store.lastError };
    },
    /** 供自动化新建一个临时方案（避免污染用户方案文件） */
    async createPlan(name, nodeIds = []) {
      const plan = store.create(name, rules.moment, nodeIds);
      await store.flush();
      return { name: plan.name, path: store.lastSavedPath };
    },
    /** 同步 UI 调试/验证入口（desktop-verify / CDP 使用） */
    sync: {
      get status() {
        return syncUI.status;
      },
      get datasetSource() {
        return { ...syncUI.dataset };
      },
      get busy() {
        return syncUI.manualBusy;
      },
      cornerText: () => (el.syncStatus ? el.syncStatus.textContent : ''),
      cornerTitle: () => (el.syncStatus ? el.syncStatus.title : ''),
      button: () => (el.btnSync
        ? { text: el.btnSync.textContent, disabled: el.btnSync.disabled, loading: el.btnSync.classList.contains('loading') }
        : null),
      datasetVersionText: () => (el.datasetVersion ? el.datasetVersion.textContent : ''),
      run: () => runSyncManual(),
      async refreshStatus() {
        try {
          const st = await window.voidapi.syncStatus();
          handleSyncStatus(st, { origin: 'debug' });
          return syncUI.status;
        } catch (err) {
          return { ok: false, error: String((err && err.message) || err) };
        }
      },
    },
  };
  window.__voidchart = api;
  window.__app = api;
}

function fatal(err) {
  bootError = err;
  const text = err && err.stack ? err.stack : String(err);
  el.fatal.hidden = false;
  el.fatal.textContent = `启动失败：\n${text}\n\n请检查 app/renderer 与 app/data/dataset.json 是否完整；如为打包版，检查 resources/app 目录。`;
  console.error('[renderer] fatal:', err);
}

async function boot() {
  cacheEls();
  buildMomentSelect();

  const info = await window.voidapi.info();
  if (!info || !info.ok) throw new Error((info && info.error) || '获取应用信息失败');

  const dsRes = await window.voidapi.loadDataset();
  if (!dsRes || !dsRes.ok) throw new Error((dsRes && dsRes.error) || '读取数据集失败');
  if (typeof dsRes.text !== 'string') throw new Error('数据集文本缺失');
  dataset = JSON.parse(dsRes.text);
  if (!dataset.constellations || !dataset.nodes) throw new Error('数据集结构异常：缺少 constellations / nodes');
  // loadDataset 新结构：来源 / 同步时间（兼容 v0.2.1 旧 handler：缺省视为内置数据）
  syncUI.dataset = {
    source: dsRes.source === 'synced' ? 'synced' : 'bundled',
    syncedAt: dsRes.syncedAt || null,
    syncState: dsRes.syncState || null,
    error: dsRes.error || null,
  };
  rules = new VoidChartRules(dataset, { moment: DEEP });

  store = new PlanStore();
  await store.init();
  store.onChange(onStoreChange);

  // 异界物品数据（罗盘/星盘/探针）：静态内置，与在线同步数据集互不影响
  let itemsError = '';
  try {
    const itemsRes = await window.voidapi.loadItems();
    if (itemsRes && itemsRes.ok && typeof itemsRes.text === 'string') {
      const parsed = JSON.parse(itemsRes.text);
      if (parsed && Array.isArray(parsed.items)) {
        itemsData = parsed;
        itemMap = new Map(parsed.items.map((it) => [it.slug, it]));
      } else {
        itemsError = '物品数据结构异常';
      }
    } else {
      itemsError = (itemsRes && itemsRes.error) || '未返回物品数据';
    }
  } catch (err) {
    itemsError = String((err && err.message) || err);
  }

  datasetVersionBase = `${dataset.meta.dataset_version || '1.0.0'} · SS14 · ${dataset.nodes.length} 节点 / ${dataset.constellations.length} 星群`;
  updateDatasetVersion();

  buildOverview();
  buildLoadoutPanel();
  setViewMode('grid');
  makeRenderer();
  bindEvents();
  buildRulesDialog();

  applyPlan(store.active);
  captureBootBaseline();
  exposeDebugApi();

  // 坏文件提示
  if (store.brokenFiles && store.brokenFiles.length) {
    toast(`Plan 目录有 ${store.brokenFiles.length} 个方案文件无法解析：${store.brokenFiles.map((b) => b.file).join('、')}`, 'warn', 'PLAN');
  }
  if (itemsError) toast(`异界物品数据加载失败：${itemsError}`, 'warn', '装备');
  if (!store.planDir) toast('未能获取 Plan 目录路径，保存可能失败', 'error', 'ERR');
  if (info.planDirFallback) {
    toast(`exe 所在目录不可写，方案已回退保存到：${store.planDir}`, 'warn', 'PLAN');
  }

  // 同步状态：查询一次 + 订阅主进程推送（自动同步由主进程负责，渲染层不重复触发；失败只降级不阻断启动）
  try {
    await initSyncUI();
  } catch (err) {
    console.warn('[sync] 同步 UI 初始化失败（已降级）：', err);
    syncUI.unavailable = true;
    renderSyncCorner(defaultSyncStatus());
    renderSyncButton();
  }

  document.body.dataset.ready = '1';
  console.info('[voidchart] ready：', dataset.nodes.length, '节点 /', dataset.constellations.length, '星群；Plan 目录：', store.planDir,
    '；数据源：', syncUI.dataset.source === 'synced' ? '已同步' : '内置');
}

window.addEventListener('error', (e) => {
  if (!bootError) fatal(e.error || e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  if (!bootError) fatal(e.reason || 'unhandled rejection');
});

boot().catch(fatal);

  window.VCP = window.VCP || {};
})();
