// 一次性转换脚本：把 renderer/js 的 ES Module 改为经典脚本 + window.VCP 命名空间。
// 背景：Electron loadFile() 走 file://，Chromium 禁止从 file:// 加载 module 脚本（origin=null），
// 导致渲染层一行不执行、窗口无内容 —— v0.2.0「双击无反应」的根因。v0.2.1 改为经典脚本。
// 用法：node app/tools/_convert-classic.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JS_DIR = path.resolve(__dirname, '..', 'renderer', 'js');
const FILES = [
  { file: 'rules.js', ns: 'rules' },
  { file: 'render.js', ns: 'render' },
  { file: 'store.js', ns: 'store' },
  { file: 'main.js', ns: 'main' },
];

const NS_OF = { './rules.js': 'rules', './render.js': 'render', './store.js': 'store' };

const ERROR_BANNER = `  // 兜底：任何脚本错误都在页面顶部显示红条（CSP 禁内联脚本，所以放在第一个经典脚本里）
  (function installErrorBanner() {
    function show(msg) {
      try {
        var el = document.getElementById('fatal');
        if (!el) {
          el = document.createElement('div');
          el.id = 'fatal';
          if (document.body) document.body.appendChild(el);
          else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(el); });
        }
        el.hidden = false;
        el.textContent = '启动错误：' + msg + '\\n\\n请把「启动日志.txt」与「诊断.bat」输出发给开发者。';
      } catch (_) { /* 忽略：横幅本身失败时只留控制台 */ }
    }
    window.addEventListener('error', function (ev) {
      var msg = (ev && (ev.message || (ev.error && ev.error.stack))) || '未知脚本错误';
      console.error('[VCP] uncaught error:', msg);
      show(msg);
    });
    window.addEventListener('unhandledrejection', function (ev) {
      var r = ev && ev.reason;
      var msg = String((r && (r.stack || r.message)) || r || '未处理的 Promise 拒绝');
      console.error('[VCP] unhandled rejection:', msg);
      show(msg);
    });
  })();
`;

let failures = 0;
for (const { file, ns } of FILES) {
  const full = path.join(JS_DIR, file);
  let text = fs.readFileSync(full, 'utf8');

  // 1) 收集并移除 import { ... } from '...';
  const deps = [];
  text = text.replace(/import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?/g, (_m, names, from) => {
    deps.push({ names: names.split(',').map((s) => s.trim()).filter(Boolean), from });
    return '';
  });

  // 2) 去掉 export 前缀并收集导出名
  const exported = [];
  text = text.replace(/^export\s+(const|let|var|function|class)\s+([A-Za-z0-9_$]+)/gm, (_m, kind, name) => {
    exported.push(name);
    return `${kind} ${name}`;
  });
  const leftoverExport = /^\s*export[\s{*]/m.test(text) || /^\s*import\s/m.test(text);
  if (leftoverExport) {
    console.error(`[convert] ${file}: 仍有 import/export 残留，需人工检查`);
    failures += 1;
  }
  if (!exported.length && ns !== 'main') {
    console.error(`[convert] ${file}: 未收集到导出名`);
    failures += 1;
  }

  const depLines = deps
    .filter((d) => NS_OF[d.from])
    .map((d) => `  const { ${d.names.join(', ')} } = window.VCP.${NS_OF[d.from]};`);
  const unknownDep = deps.find((d) => !NS_OF[d.from]);
  if (unknownDep) {
    console.error(`[convert] ${file}: 未知依赖 ${unknownDep.from}`);
    failures += 1;
  }

  const parts = [];
  parts.push('(function () {');
  parts.push("  'use strict';");
  parts.push('');
  if (file === 'rules.js') parts.push(ERROR_BANNER);
  for (const line of depLines) parts.push(line);
  if (depLines.length) parts.push('');
  parts.push(text.replace(/^\uFEFF/, '').trimEnd());
  parts.push('');
  parts.push('  window.VCP = window.VCP || {};');
  if (exported.length) parts.push(`  window.VCP.${ns} = { ${exported.join(', ')} };`);
  parts.push('})();');
  parts.push('');

  fs.writeFileSync(full, parts.join('\n'), 'utf8');
  console.log(`[convert] ${file}: 经典脚本化完成（依赖 ${deps.length}，导出 ${exported.length}: ${exported.join(', ')}）`);
}

if (failures) {
  console.error(`[convert] 有 ${failures} 处需要人工复核`);
  process.exitCode = 1;
}
