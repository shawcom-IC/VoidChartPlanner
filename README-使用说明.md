# 虚空星图规划器 · 桌面版 v0.4.0（Windows 便携版）

《火炬之光：无限》国服 **SS14「塔罗斯的困兽」** 虚空星图加点规划器 —— Windows 桌面小工具（Electron 45.6.1 便携版，无需安装、不写注册表）。v0.3.0 起支持 **单群画布游戏内节点图标** 与 **火炬编年史（tlidb.com）星图在线同步**（顶栏「⟳ 同步」按钮 + 每次启动自动同步一次，窗口角落小字显示同步时间）。

> **非官方工具 · 数据来自 tlidb（SS14）· 仅用于加点规划 · 默认离线可用，仅同步时主进程联网**

---

## 1. 产物与启动

```
voidchart-planner/
├─ dist/
│  ├─ VoidChartPlanner-win32-x64/        ← 便携版目录（直接运行）
│  │  ├─ 虚空星图规划器.exe              ← 双击这个启动
│  │  ├─ 诊断.bat                        ← 打不开时先跑它（收集启动日志与 Chromium 日志）
│  │  ├─ resources/app/                  ← 应用源码（package.json / main.js / preload.js / renderer/ / data/）
│  │  ├─ resources/…、locales/、*.dll、*.pak、*.bin、*.dat   ← Electron 完整运行时
│  │  └─ Plan/                           ← 首次启动自动创建：方案文件目录
│  └─ 虚空星图规划器-v0.4.0-win64.zip     ← 解压后同上（整个文件夹解压，勿只拷 exe）
└─ app/                                  ← 源码工程（开发/构建入口）
```

- **启动**：双击 `dist\VoidChartPlanner-win32-x64\虚空星图规划器.exe`，或命令行
  `"D:\…\dist\VoidChartPlanner-win32-x64\虚空星图规划器.exe"`
- **Zip 版**：解压 zip 到任意目录（建议非系统盘），双击其中的 `虚空星图规划器.exe`。
- 首次启动会在 **exe 所在目录** 创建 `Plan\` 并写入初始方案 `方案 1.json`；发布包内已预置空 `Plan\` 目录，解压即用。
- **只读目录回退**：若 exe 放在不可写位置（如 `C:\Program Files`、只读 U 盘/光盘），创建 `Plan` 会失败，程序自动回退到 `%APPDATA%\voidchart-planner\Plan\`，并在启动时用黄色提示条告知实际保存位置；功能不受影响。
- 窗口默认 1440×900，记忆尺寸/位置到 `%APPDATA%\voidchart-planner\window.json`。
- 单实例锁：重复双击只会聚焦已有窗口。
- **联网说明（v0.3.0）**：程序默认离线可用；只有「同步星图」这一项功能会联网——点击顶栏「⟳ 同步」，或每次启动时后台自动同步一次，由**主进程**访问 `https://tlidb.com/cn/Void_Chart` 与 27 个星群页（渲染层永不联网）。同步结果缓存在 `%APPDATA%\voidchart-planner\sync\`，下次启动优先使用；网络不可用时自动同步失败不影响使用，角落会显示「失败（上次成功 …）」并沿用上次数据。

> 便携版没有安装器、不写注册表。除「同步」功能外不需要联网：整个 `VoidChartPlanner-win32-x64` 文件夹可随意拷到 U 盘离线使用；联网同步只是把最新星图数据缓存到本机，失败也不影响加点规划。

### 1.1 打不开 / 双击没反应？先跑诊断

v0.2.0 曾出现「双击 exe 选『仍要运行』后完全没有反应」。v0.2.1 已修复并**内置诊断能力**，出问题时按下面顺序排查：

1. **先跑 `诊断.bat`**（与 exe 同目录）：它会用 `--enable-logging=stderr --v=1` 启动程序，把 Chromium 日志写到 `electron-stderr.log`，并打印进程 exit code；程序自身的分阶段启动日志写在 exe 同目录的 **`启动日志.txt`**（该目录不可写时回退到 `%LOCALAPPDATA%\VoidChartPlanner\启动日志.txt`）。
2. 把 **`启动日志.txt`** 与 **`electron-stderr.log`** 两个文件发给开发者即可定位。
3. 常见原因与对策：
   - **杀毒/安全软件拦截**（Electron 便携版常见）：把整个 `VoidChartPlanner-win32-x64` 目录加入白名单后重试；
   - **只拷了 exe 没拷整个文件夹**：exe 依赖旁边的 `resources/`、`*.dll`、`*.pak`，必须整个目录一起拷贝/解压；
   - **提示「已有一个窗口在运行」**：v0.2.1 起单实例冲突不再静默退出，会在错误框里提示；到任务管理器结束「虚空星图规划器.exe」后重试（或直接切到已打开的窗口）；
   - **窗口出现但白屏/红条**：v0.2.1 起渲染层脚本出错会在页面顶部显示红色兜底横幅，把横幅文字截图即可；同时 `启动日志.txt` 会记录渲染进程的 `console-message` / `did-fail-load` / `render-process-gone`。
4. v0.2.1 的根因修复：v0.2.0 渲染层误用了 ES Module（`<script type="module">` + `import/export`），而 `loadFile()` 走 `file://` 协议时 Chromium **禁止加载模块脚本**（origin=null 触发 CORS/MIME 失败），导致渲染层一行不执行、窗口空白。现已改为 4 个**经典脚本**（`rules → render → store → main`，通过 `window.VCP` 命名空间共享对象），并让窗口 `show: true` 立即显示、不等 `ready-to-show`。

---

## 2. 数据口径（已核实）

| 项 | 值 |
| --- | --- |
| 赛季 | SS14「塔罗斯的困兽」（国服） |
| 天赋星群 | **27** 个（含幽邃 Profound） |
| 树内节点 | **1569** 个（含 27 个起始节点；可加点 1542） |
| 边 | 1560 条（树边 1542 + cross 边 18；数据中 1 条自环已忽略） |
| 玩家点数池 | **只有两池**：星辰天赋 **92** + 主星天赋 **4** |
| 主星节点 | 22 个，全部位于幽邃（Profound）星群，只吃主星池 |
| 额外消耗 | 仅节点 **30014**：额外 **25 星辰**（`extra_talent_cost`） |
| 会员积分轨道 | tlidb 的 32 个「会员积分」节点（id **40101–40132**）经用户游戏内确认**不存在**，属源站遗留数据，**已从产品中彻底剔除**（数据集与 UI 均无 member 节点/池/轨道；R7 仅作历史口径保留） |
| 节点图标（v0.3） | **1569 / 1569** 个节点都有游戏内圆形图标（`app/data/node-icons/` 共 **136** 个 webp，256×256，随包内置、运行期不联网；起始节点用星群 round 图标） |
| 在线同步（v0.3） | 源站 `https://tlidb.com/cn/Void_Chart`（索引页 + 27 个星群页，共 28 页）；校验后写 `%APPDATA%\voidchart-planner\sync\dataset.json`，启动/手动同步优先使用，失败自动回退到内置数据 |

`app/data/dataset.json` 由 `app/tools/build-app-dataset.mjs` 从 `prototype/data/dataset.json` 过滤生成：剥离 32 个 member 节点、`meta.member_track`、member 类型标签与池，`point_caps` 只保留 `{star:92, prime:4}`，`meta.stats.member_node_count=0`；再由 `app/tools/embed-node-icons.mjs` 按 `app/data/node-icons-by-node.json` 给每个节点写入 `ic` 图标路径。在线同步由 `app/sync/tlidb-sync.cjs` 解析同样的 28 个页面、复用同一 schema（含 `ic`），因此同步数据与内置数据等价（本机实测 diff 为 0 变更）。窗口标题栏不参与赌概率，所有数值以数据集为准。

---

## 3. 功能清单

- **单群节点图标（v0.3 新增，核心改进）**：27 个星群画布中的**每个节点**都画出游戏内圆形图标（`data/node-icons/*.webp`，起始节点为星群图标），不再是空白几何点；已激活金色发光、可加点虚线浅蓝环、未相邻压暗、未解锁更暗，悬停/选中高亮环保持不变，可读性显著提升。
- **星图在线同步（v0.3 新增）**：顶栏「⟳ 同步」按钮 + **每次启动自动同步一次**（后台跑，不阻塞启动）；从 tlidb 抓取索引页与 27 个星群页，解析出星群结构（节点坐标/连线/类型）、两池数值与全部词条，校验通过后写入本机缓存并在下次启动优先使用；窗口**右下角小字**实时显示「数据同步：YYYY-MM-DD HH:mm · 已是最新 / 发现更新 / 失败（上次成功 …）」，点击角落文字也可触发同步。同步发现差异时：若当前没有改动就自动刷新生效，否则提示「重启后生效」；网络失败保留上次可用数据，不阻断规划。
- **27 群总览**：卡片使用**游戏内星群图标**（`app/data/icons/<slug>.webp`，六边形图标，随安装包内置）+ 中文群名 + 右侧「天赋 N」计数（该星群已加点数，**没点也显示 0**，一屏可看完 27 个）；「切换为列表」可看每群的已用 / 总数、可加点数、解锁时刻与主星池标记。灰暗 = 当前时刻未解锁，点击卡片进入单群画布。
- **异界配置（罗盘 / 探针 / 星盘）**：总览右侧竖排 **1 个探针格 + 4 个罗盘格**。点击空格子打开选择器：探针按「幽邃 / 深空」分两页；罗盘一级标签「罗盘 / 星盘」，罗盘再按稀有度分「魔法 / 精英 / 稀有」，星盘平铺（12 个）。图标与词条均来自 tlidb 游戏素材（内嵌在 `app/data/items.json`，共 79 罗盘 + 12 星盘 + 15 探针）。**同一物品不能重复放**；点击已填格子出「卸下」按钮，点击即卸下、无二次确认；悬停格子可看物品词条。配置会写入当前方案、切换方案时恢复，可用 `Ctrl+Z` 撤销。
- **单群画布**：滚轮缩放 **0.12–4×**、拖拽平移、双击复位、`+/-/0` 键缩放；**鼠标在节点上停留即显示天赋效果**（紧凑提示：节点名 + 消耗 + 词条全文，跟随鼠标，不需要点击），移开自动消失。
- **单击一键补链（本版新增）**：单击任意未激活节点，会沿无向邻接图自动补齐「已激活区域 → 该节点」的**最短路径**，长支线（例如远处的大点）一次点亮；相邻节点仍然只加 1 个。点数不够时**整条链原子失败**（一个点都没加，提示还差多少）。
- **加点 / 取消**：左键点亮（连接）；再次左键或右键取消该节点（断开，可能按 R5 级联取消下游）。起始节点 0 点入口、不可取消。单击补链后会短暂金色流光约 0.7 秒，标出刚连上的整条链。
- **一键清除天赋**：单群画布右上角「清除本群天赋」一键清空该星群的全部加点；总览右上角「清除天赋…」弹出列表，只列出**当前有加点的星群**（例如巨力 / 迷城 / 塔罗），选哪个清哪个；列表底部还有「**全部星群**」一行，可一次清光所有已加点星群（会再次确认，仍然只占一步撤销）。每次清除前都会弹出确认，`Ctrl+Z` 可恢复。
- **悬停看效果**：鼠标停留任意节点即显示该天赋的词条全文与消耗（跟随鼠标的紧凑提示，无按钮、不判可否加点）；v0.2 的悬停「一键加点 / 移除」按钮与路径预览已移除，一键加点的规则能力保留在 `window.__app.quickAdd/quickRemove` 调试 API 中。
- **方案备注**：方案栏「备注」按钮打开弹窗，可写最多 500 字备注，保存到方案 JSON 的 `note` 字段；有备注时按钮高亮。
- **可刷难度（多选）**：方案栏「可刷」提供 K7 / K8 / U8 / 白深空 / 红深空 五个勾选，多选后写入方案，方便标记这套策略能刷哪些难度。
- **双池计数**：顶部实时显示 星辰池 `N/92`、主星池 `N/4`；主星节点只扣主星池；节点 30014 额外扣 25 星辰。
- **规则校验 R1–R7**（规则引擎 `renderer/js/rules.js`，中文提示）：
  - R1 相邻性：只能点亮与已激活节点相连的节点；星群是**带环图**，连通性用**无向邻接 BFS 从起始节点**判定（不是只沿 parent 链）。
  - R2 点数池：超池拒绝（星辰/主星分别报剩余）。
  - R3 主星限定：主星节点只投主星池且只在幽邃。
  - R4 星群解锁：按 `unlock_text` 的「时刻 N」/「深空」判定。
  - R5 回退级联：取消节点导致下游失联时级联取消，提示会给出连带取消的数量（已精简，不再刷一长串 id）。
  - R6 数据边界：未知节点 id 不可加点、导入拒绝。
  - R7 会员积分：轨道已剔除，不再触发（保留文案）。
- **时刻解锁**：顶部「当前时刻」可选 1–8 或 **深空（全部解锁，默认）**；未解锁星群在总览标灰、画布显示锁定横幅，点未解锁节点给 R4 提示。
- **撤销 / 重做**：每方案独立历史，**≥50 步**（实际上限 100 步），`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 与按钮同步。
- **搜索节点**：顶部搜索框支持节点名 / 节点 id 前缀 / 词条文本，命中后跳到对应星群并居中定位。
- **多方案**：新建 / 重命名 / 复制 / 删除；启动扫描 `Plan/` 全部方案并列出；同名保存覆盖。
- **默认离线可用**：渲染进程**永不联网**（CSP `connect-src 'none'`、无 `fetch/XHR`），主进程 `session` 仍拒绝渲染层的 http(s)/ws(s) 与全部权限请求；只有同步模块由主进程用 Node `fetch` 访问 tlidb.com（用户点同步或启动自动同步时）。所有图标（27 群 + 136 个节点图标）随包内置、不热链；星图数据同步结果缓存在本机，断网依旧可用。
- **免责声明**：顶部固定一行「非官方工具 · 数据来自 tlidb（SS14）· 仅用于离线加点规划」。

---

## 4. 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+S` | 保存当前方案（同名覆盖到 `Plan\<方案名>.json`） |
| `Ctrl+Shift+S` | 另存为（新方案名写入 Plan） |
| `Ctrl+O` | 打开 Plan 目录中的方案（对话框，可刷新列表） |
| `Ctrl+N` | 新建方案 |
| `Ctrl+E` | 导出 JSON 到自选位置（系统保存对话框） |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | 撤销 / 重做 |
| `F1` | 快捷键与使用说明 |
| `Esc` | 返回 27 群总览 |
| 滚轮 / 拖拽 / 双击 | 缩放 / 平移 / 复位视图 |
| 悬停节点 | 显示节点名、天赋效果（词条全文）与消耗，不需要点击；移开消失 |
| 左键 / 右键 | 单击任意节点：自动补齐到它的最短路径并点亮（连接）；再次单击 / 右键取消（断开，可能触发 R5 级联） |
| `+` / `-` / `0` | 画布放大 / 缩小 / 复位 |

---

## 5. 方案文件（Plan v1）

位置：**exe 所在目录** `Plan\<方案名>.json`，UTF-8、缩进 2。

```json
{
  "version": 1,
  "season": "SS14",
  "name": "通货开荒示例",
  "nodes": [10301, 10313, 10320],
  "pools": { "star": 92, "prime": 4 },
  "moment": "deep",
  "loadout": { "probe": "Flourishing_Deep_Space_Probe", "compass": ["Novel_Compass", null, null, null] },
  "diffs": ["K8", "白深空"],
  "createdAt": "2026-12-04T03:00:00.000Z",
  "updatedAt": "2026-12-04T03:05:00.000Z",
  "note": "示例：通货星群（起始节点 10300）往下的 3 个相邻小节点"
}
```

> 上例节点 id 均真实存在：`10300` 是通货天赋星群起始节点（默认激活、不写进 `nodes`），`10301` / `10313` / `10320` 都与它相邻，可连续点亮。把上面的内容存成 `Plan/我的方案.json` 后，用 `Ctrl+O` 打开即会出现在方案列表里。

- `nodes` 为已加点节点 id（不含起始节点，起始节点默认激活）；`pools` 是两池上限口径快照；`moment` 为当前时刻（`1`–`8` 或 `"deep"`）。
- `loadout` 为异界配置：`probe` 是探针物品 slug，`compass` 是 4 个罗盘 / 星盘槽（未放为 `null`）；同一物品不可重复。旧方案没有该字段时按全空处理，保存后自动补齐。
- `diffs` 为可刷难度多选，取值 `K7` / `K8` / `U8` / `白深空` / `红深空`，固定顺序保存；`note` 为方案备注（≤500 字）。旧方案缺省为空。
- 兼容导入原型浏览器版的 `alloc` 字段；导入时校验 R6/R1，未知节点直接拒绝，不连通节点自动剪除并提示。
- **写入边界**：主进程只允许读写 `Plan` 目录，方案名净化（禁止 `\/:*?"<>|`、控制字符、`..`、绝对路径、尾部点/空格，限 60 字），`path.resolve` 后再校验目录，越界直接拒绝。导出/导入是用户显式在系统对话框选位。
- 损坏的方案文件不会阻断启动：启动时登记并提示，其余方案照常可用。

---

## 6. 安全 / 离线实现

| 项 | 实现 |
| --- | --- |
| 渲染进程 | `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，无 Node/fs 能力 |
| IPC | preload 白名单：`app:info`、`dataset:load`、`items:load`、`plans:list`、`plan:save/delete/rename/export/import`、`app:quit`；渲染进程拿不到任意路径读写 |
| 网络 | `session.setPermissionRequestHandler` / `setPermissionCheckHandler` 一律 `false`；`webRequest.onBeforeRequest` 取消渲染会话所有 `http: https: ws: wss:` |
| 同步联网（v0.3） | 仅**主进程同步模块**用 Node `fetch` 访问 `https://tlidb.com/cn/Void_Chart` + 27 个星群页（28 页，并发 4–6、25s 超时 + 1 次重试）；渲染层 CSP `connect-src 'none'` 不变，session 层拦截照旧，渲染层拿不到联网能力 |
| 权限 | 摄像头/麦克风/通知/剪贴板等全部拒绝 |
| CSP | `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'; …">`，无内联脚本 |
| 导航 | `setWindowOpenHandler` 拒绝新窗口；非 `file://` 导航拦截；`will-attach-webview` 拒绝 |
| 关闭 | 主进程拦截关闭 → 渲染进程 flush 方案写入队列 → `app:quit` 放行（900ms 兜底强关） |
| 单实例 | `app.requestSingleInstanceLock()`，第二实例聚焦首窗口 |
| 窗口记忆 | `app.getPath('userData')/window.json`（含显示器可见性校验，防越界丢失） |

---

## 7. 构建方式（本仓库复现）

不使用 `@electron/packager`（避免联网与 AppData 缓存写入风险）。Electron 运行时来自 `app-build/node_modules/electron/dist`：

```powershell
cd D:\Applications\harnessWorkspade\1\voidchart-planner
# 1) 数据：原型数据集 → 桌面数据集（剔除会员积分 + 星群图标路径）→ 逐节点嵌入游戏图标
node app/tools/build-app-dataset.mjs                 # 生成 app/data/dataset.json 并自动调用 embed-node-icons
node app/tools/embed-node-icons.mjs                  # 可选：单独重嵌 data/node-icons-by-node.json 的节点图标（幂等）
node app/tools/tlidb-sync-cli.mjs --fixtures <fixtures>   # 可选：离线校验同步解析与内置数据集语义一致
# 2) 组装便携版
robocopy app-build\node_modules\electron\dist dist\VoidChartPlanner-win32-x64 /E
Copy-Item dist\VoidChartPlanner-win32-x64\electron.exe dist\VoidChartPlanner-win32-x64\虚空星图规划器.exe
Remove-Item dist\VoidChartPlanner-win32-x64\electron.exe        # 只留改名后的 exe（省 250 MB）
robocopy app dist\VoidChartPlanner-win32-x64\resources\app /E /XD Plan   # data/icons/ 27 群图标 + data/node-icons/ 136 节点图标 + sync/ 一并带入
Copy-Item app\诊断.bat dist\VoidChartPlanner-win32-x64\诊断.bat              # 启动诊断脚本（与 exe 同级）
New-Item -ItemType Directory dist\VoidChartPlanner-win32-x64\Plan -Force   # 预置空 Plan 目录
Remove-Item dist\VoidChartPlanner-win32-x64\resources\default_app.asar
Compress-Archive -Path dist\VoidChartPlanner-win32-x64 -DestinationPath dist\虚空星图规划器-v0.4.0-win64.zip -CompressionLevel Optimal
```

> 若构建机无法联网抓 tlidb 页面，可先用 `app/tools/tlidb-sync-cli.mjs --live` 抓一次并保存页面快照，再离线用 `--fixtures` 校验；节点图标已随包内置，不需要联网。
> 打包版 `app.isPackaged=true`：Plan 目录 = `path.dirname(process.execPath)/Plan`；同步缓存固定在 `app.getPath('userData')/sync/`（`%APPDATA%\voidchart-planner\sync\`），与安装目录是否可写无关。

> 打包版 `app.isPackaged=true`：Plan 目录 = `path.dirname(process.execPath)/Plan`；开发态运行 `app-build\node_modules\electron\dist\electron.exe app` 时 Plan 目录回退为 `app/Plan`（不污染安装目录）。
> 改名后的 exe 与 electron.exe 二进制等价；如果某些安全软件按文件名拦截，可自行保留 `electron.exe` 再双击（README 说明即可，主程序不依赖自身文件名）。

---

## 8. 自动化验证

分三层，互不依赖（v0.4.0 构建机实测：**197 / 38 / 49 全部通过，退出码均为 0**）：

**① 逻辑层（纯 Node，无需 GUI / Electron 运行时，任何环境都可跑）**

```powershell
node app/tools/logic-verify.mjs          # 退出码 0 = 全过
```

**本机构建环境实测：`197 / 197 通过`（exit 0）** —— 用 `node:vm` 在假 `window` 中**按经典脚本顺序真实执行** `app/renderer/js/{rules,render,store,main}.js`（经典脚本，无 ESM），并加载 `app/data/dataset.json`，覆盖：

- 数据集口径：27 群 / 1569 节点 / 1560 边 / 552 词条 / 27 起始 / 22 主星 / member=0 / `member_track` 已剥离 / 两池 `{92,4}` / 30014 额外 25 星辰 / 主星全在幽邃 / **27 个星群图标路径与 `data/icons/*.webp` 实体一致**；
- **v0.3 图标数据面（9 项）**：1569 个节点全部带 `ic` 且文件存在、`node-icons-manifest` / `node-icons-by-node` 与实体一致、起始节点图标=星群 round 图标；
- 规则引擎：默认深空全解锁、`costOf` 主星只吃主星池、相邻加点、DUP / START / R6 / R1 中文拒绝、R5 回退级联、R4 时刻解锁、`validate`（超池 R2、不连通 R1）、`groupUsage`、`availableSet`、搜索；
- **v0.2 一键加点 / 移除（规则层）**：多级 BFS 最短路一次补齐（路径每步同一条无向边、成本=各节点成本之和）、**预算不足 R2 原子失败且不改动已有点数**、移除中间节点触发 R5 级联且级联后 `validate` 通过、移除末端节点不误删兄弟、30014 主星支路（25 星辰 + 途经主星数）、START/DUP/R6/R4 拒绝、`applyPath` 去重排序；单击版已把一键加点接到单击操作（点任意节点自动补齐最短路径），规则与 `window.__app.quickAdd/quickRemove` 调试 API 保留；
- 方案存储：v1 结构（`version/season/name/nodes/pools/moment/createdAt/updatedAt/note`）、UTF-8 + 缩进 2 落盘、round-trip nodes 数一致、撤销/重做 **60 步**、新建/复制/重命名/删除、`fileSafeName` 防路径穿越；
- **v0.3 同步面（18 项）**：`main.js` 有 `sync:status` / `sync:run` IPC、启动自动同步（`did-finish-load` 后 1.5s、单次、可 `VCP_DISABLE_AUTO_SYNC=1` 关闭）、`dataset:load` 优先同步缓存、同步产物原子落盘、`preload` 暴露 `syncStatus/syncRun/onSyncStatus`；
- **v0.3 同步 UI 面**：`#btn-sync` / `#sync-status` 存在、角落五分支文案、按钮 disabled/loading、changed+无改动才 reload、数据源标注；
- **v0.3 图标渲染面（6 项）**：`render.js` 有图片缓存/预加载/`drawImage`/`iconsDrawn`/`pendingIconCount`、无图标几何兜底；
- 静态离线面（6 项）：CSP 三指令、`connect-src 'none'` 未放宽、无内联脚本、**渲染层为 4 个经典脚本（rules→render→store→main，无 `type="module"`、无 `import/export`、`window.VCP` 三命名空间齐备）**、渲染层无 `fetch`/`XHR`、`<img>` 只引用本地资源；
- **v0.2.1「双击无反应」修复面（16 项静态断言）**：窗口 `show: true` 且不依赖 `ready-to-show`、启动日志 `启动日志.txt`（`appendFileSync` + `%LOCALAPPDATA%` 回退）、渲染进程诊断事件（`console-message` / `did-fail-load` / `render-process-gone` / `child-process-gone` / `preload-error`）、单实例冲突 `!gotLock` + `showErrorBox`、主进程 `uncaughtException`/`unhandledRejection` 兜底、渲染层顶部红条兜底（`window.addEventListener('error')` + `#fatal`）、`诊断.bat` 带 `--enable-logging=stderr` 与 exit code、无 `renderer/package.json`。

**② 同步层（纯 Node 离线 fixtures，无需联网）**

```powershell
node app/tools/sync-verify.mjs --fixtures _recon/pages   # 退出码 0 = 全过
```

**本机构建环境实测：`38 / 38 通过`（exit 0）** —— 用 `app/sync/tlidb-sync.cjs` 解析 28 个页面快照，断言：27 群 / 1569 节点 / 1560 边 / 552 词条 / 双池 92+4 / 27 起始 / 22 主星 / large=1 / member=0；逐节点（id 对齐）`x/y/w/h/type/n/extra/词条/ic` 与内置数据集 **0 差异**、边集合与 27 群×13 字段全等、`diffDatasets(...).changed=false`；仿真「+1 节点 / 改 1 条词条 / 删 1 条边」diff 计数正确；截断页与 `fetchImpl` 抛错均 `ok:false` 且零写盘；save/load 原子写 round-trip。

**③ 桌面 GUI（CDP 实测，需图形界面）**

```powershell
node app/tools/desktop-verify.mjs                 # 自己拉起 exe（默认 9222 起，占用则依次回退）
node app/tools/desktop-verify.mjs --attach 9342   # 或连接已启动实例（调试/受限环境复用）
```

**本机构建环境实测：`49 / 49 通过，2 跳过`（exit 0，attach 模式）** —— 脚本行为：拉起或连接 `虚空星图规划器.exe --remote-debugging-port=<port>`（独立 Chromium profile，避免碰用户配置）→ 轮询 `/json` 取 page target → Node 24 内置 `WebSocket` 连 CDP → `Runtime.evaluate` 逐项断言 → 截图 + 关闭应用并清理自动验证方案。

断言覆盖（在原 23 项基础上新增 v0.3 项）：
1. 打包 exe 存在、CDP target 可用（冷启动计时）；渲染进程就绪（`body[data-ready=1]`、无 `#fatal`）；
2. `window.__app` / `voidapi` 暴露完整；27 群 / 1569 节点的数据集口径、两池 92/4、member=0、免责声明；
3. 总览 27 卡片 / 列表 27 行使用本地游戏图标且全部加载成功；悬停浮层已移除（无 `#node-actions`），一键加点调试 API 保留；
4. 打开通货星群（index 3）节点数 = **98**；Canvas 实际绘制；相邻加点 + 撤销回滚；R1 中文拒绝；
5. 保存写出 `Plan/<方案名>.json`（v1 结构、`pools{92,4}`、round-trip、缩进 2）；
6. CSP 到位、无 `http(s)` 资源请求、无内联脚本；经典脚本 + `window.VCP` 三命名空间、`script[type=module]` 为 0；启动日志含阶段打点；
7. **v0.3** `#btn-sync` 文案「⟳ 同步」、`#sync-status` 以「数据同步：」开头且 class/状态机合法、hover tooltip 含来源 URL 与计数；
8. **v0.3** 启动自动同步从 `syncing` 收敛到 `ok`/`error`（不卡死）；点击「⟳ 同步」进入 disabled+「同步中…」中间态并最终收敛；`#dataset-version` 含「内置数据 / 已同步」；
9. **v0.3** 打开全部 **27 个星群**逐个截图（`_verify/shots/<NN>-<slug>.png`），每群断言 `iconsDrawn === 该群节点数 > 0`、`iconFailed=0`（#3 通货 98/98、#8 黑潮 67/67、#26 幽邃 23/23）；画布平均约 **1.0 ms/帧**。

> **环境说明**：验证脚本本身在受限沙箱里启动 Chromium 会被宿主的命名管道限制拒绝（`platform_channel.cc: Check failed / 0x5`），这是运行环境限制、不是应用缺陷；`desktop-verify.mjs` 遇到这种环境会打印诊断并以专用退出码 **3** 结束，不会误报。本机构建会话改用「宿主启动实例 + `--attach <port>`」完成 49 项 GUI 断言（27 群截图全出）；如需在普通桌面补齐「应用正常退出 / window.json 落盘」两条进程级断言，直接 `node app/tools/desktop-verify.mjs`（spawn 模式）即可。
>
> 端口被占用时自动换端口；如需保留现场加 `--keep`（不删自动验证方案与临时 profile）。

---

## 9. 已知限制

1. **未代码签名**：首次运行 Windows SmartScreen / 杀软可能提示「未知发布者」，点「更多信息 → 仍要运行」即可；便携版不含安装器。
2. **时刻解锁以数据为准**：`unlock_kind=unknown`（通货/大亨等）无时刻标注，推定常驻可用；若游戏内更新解锁规则，需重新构建数据集。
3. **深空=全部解锁**：默认时刻为「深空（全部解锁）」，方便先规划；想按真实进度看锁定状态请在顶部切换「时刻 1–8」。
4. **规模上限与版本更新**：1569 节点 / 27 群为 SS14 数据；后续数据变化可点顶栏「同步」在线更新（或按 §7 重建内置数据集）。同步采用严格校验（27 群、逐群节点数、树连通、双池口径），源站若发生结构性改版会拒绝落盘并保留旧数据。
5. **方案文件明文 JSON**：便于手工检查/备份；不含签名，导入会做 R6/R1 校验，但无法证明方案由本工具生成。
6. **体积**：便携版目录约 **360 MB**（其中改名的 `虚空星图规划器.exe` 250,806,784 B + Electron 运行时），zip 包约 **152 MB**；v0.4.0 相比上一版增加 136 个节点图标 webp（约 1.3 MB）与同步模块。这是 Electron 便携版的常态，无法进一步裁剪而不破坏运行时。
7. 快捷键在应用内生效（已禁用菜单栏），不支持系统级全局热键。
8. **GUI 自动验证**：v0.4.0 在构建会话中用 CDP 实测通过——`desktop-verify.mjs` 连接真实 Electron 进程完成 27 个星群的逐个截图与断言（本环境走 `--attach <port>` 连接已启动实例；普通桌面环境可直接运行由脚本自己拉起 exe）。若真机双击后无反应，请按 §1.1 运行 `诊断.bat` 并把 `启动日志.txt` + `electron-stderr.log` 发回。
9. **图标为游戏内素材**：27 个星群图标 + 136 个节点图标取自游戏内 UI 素材/星群页，仅作本地识别用途（非商业、随版本内置、运行期不联网）；若版权方有异议，可删 `app/data/icons/`、`app/data/node-icons/` 后重跑构建脚本，界面会自动回退为几何占位，不影响加点功能。
10. **同步依赖源站可用性**：自动同步与手动同步都需要能访问 `tlidb.com`；网络不通时功能完全不受影响（沿用内置/上次缓存数据），角落显示「失败（上次成功 …）」。若想强制回到内置数据，删除 `%APPDATA%\voidchart-planner\sync\` 目录后重启即可。
11. **同步缓存优先于内置数据**：启动时若存在通过校验的同步缓存，会优先使用（`#dataset-version` 会标「已同步 <时间>」）；这保证你能用到最新结构，但也意味着内置数据更新后需等一次成功同步才会切换口径。

---

## 10. 目录速查

| 路径 | 说明 |
| --- | --- |
| `app/package.json` | `name: voidchart-planner`、`version: 0.4.0`、`main: main.js`、`scripts.start: electron .` |
| `app/main.js` | 主进程：窗口/单实例/启动日志/Plan 目录/IPC 白名单/安全加固/关闭握手 + **同步 IPC（sync:status、sync:run）、启动自动同步、dataset:load 优先同步缓存** |
| `app/sync/tlidb-sync.cjs` | 同步后端：索引页 + 27 星群页解析、校验、tree/cross 边分类、diff、userData 原子落盘、图标物化 |
| `app/诊断.bat` | 启动诊断脚本：`--enable-logging=stderr` 启动 + 收集 `启动日志.txt` / `electron-stderr.log` / exit code |
| `app/preload.js` | `contextBridge` 暴露 `window.voidapi`（仅白名单 IPC） |
| `app/renderer/index.html` | CSP + 页面骨架（无内联脚本） |
| `app/renderer/js/main.js` | UI 主控：总览/画布/加点/搜索/方案管理/快捷键/**同步 UI（#btn-sync、#sync-status、自动同步状态与刷新）**/`window.__app` 调试面 |
| `app/renderer/js/rules.js` | 规则引擎 R1–R7、两池、costOf、无向 BFS 连通性、validate、search |
| `app/renderer/js/render.js` | Canvas 渲染器：**游戏内节点图标（缓存/预加载/状态发光与描边）**、缩放/平移、节点状态与选中高亮、基准 |
| `app/renderer/js/store.js` | PlanStore：Plan 文件读写、方案 CRUD、撤销重做、导出导入 |
| `app/renderer/css/style.css` | 暗色主题样式 + 右下角同步状态小字（纯本地，无外链字体/图标） |
| `app/data/dataset.json` | 桌面数据集（约 533 KB；27 群 / 1569 节点 / 两池 / 星群图标路径 / 每节点 `ic` 游戏图标；会员积分已剔除） |
| `app/data/icons/` | 27 个星群图标（webp，游戏内素材，非商业、随包内置、不联网） |
| `app/data/icons-manifest.json` | 星群图标清单（文件名 + 字节数 + sha256 + 中文群名） |
| `app/data/node-icons/` | **136 个节点圆形图标（webp 256×256，游戏内素材，随包内置、不联网）** |
| `app/data/node-icons-by-node.json` | 节点 id → 图标文件名映射（1569 个节点，含 27 个起始节点） |
| `app/data/node-icons-manifest.json` | 节点图标清单（文件名 + 字节数 + sha256） |
| `app/data/items.json` | 异界物品静态数据（79 罗盘 + 12 星盘 + 15 探针；名称/稀有度/词条/图标内嵌 data URL；来源 tlidb `Compass` / `Probe` 页） |
| `app/tools/build-app-dataset.mjs` | 从原型数据集生成桌面数据集（剔除会员积分 + 星群图标路径 + 调用 embed-node-icons） |
| `app/tools/embed-node-icons.mjs` | 按 node-icons-by-node.json 给数据集逐节点写入 `ic`（幂等，可独立运行） |
| `app/tools/tlidb-sync-cli.mjs` | 同步解析 CLI：`--fixtures` 离线校验 / `--live` 联网抓取 / `--out` 输出，退出码 0=与内置语义一致 |
| `app/tools/desktop-verify.mjs` | CDP 自动化验证（node 24，零依赖；支持 `--attach <port>`；含 27 群截图） |
| `app/tools/sync-verify.mjs` | 同步解析离线一致性回归（fixtures → dataset，逐节点/逐边/逐群对拍） |
| `app/tools/logic-verify.mjs` | 逻辑层验证（纯 Node + `node:vm` 假 window，无需 GUI） |

---

*本工具为玩家自制规划器，与游戏官方无关；数据版权归 tlidb 与原数据源所有。默认离线可用，仅「同步星图」功能会由主进程访问 tlidb.com 获取最新数据。*

