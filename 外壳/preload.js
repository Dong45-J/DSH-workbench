// 工作台 preload — 安全暴露 IPC 给渲染层
const { contextBridge, ipcRenderer, webUtils } = require('electron');
// 网页版 AI 桥：任务回调（渲染层注册，见下面 webai.onTask 的说明）
let webAiTaskCb = null;


const __wbHome = (process.env.DSH_CUSTOMER_HOME || '');
const __wbPaths = {
  dataDir: (process.env.DSH_SHELL_DIR || '') + '\\data',
  reviewDir: (process.env.DSH_SHELL_DIR || '') ? ((process.env.DSH_SHELL_DIR || '').replace(/[\\/]外壳$/, '') + '\\自我复盘') : '',
  bootCfg: process.env.DSH_SHELL_DIR ? (process.env.DSH_SHELL_DIR + '\\data\\boot-animation.json') : '',
  memRoot: __wbHome ? (__wbHome + '\\场景记忆') : '',
  skillDir: __wbHome ? (__wbHome + '\\skills') : '',
  projectRoots: [],
};

contextBridge.exposeInMainWorld('app', {
  paths: __wbPaths,
  // ---- 原生浏览器侧栏（官方能力搬迁 ③ · 2026-09-26）----
  // 主进程实现：scripts\sidebar.js（WebContentsView 贴到主窗口 contentView，官方 platform-view.ts 同款）。
  // 渲染层面板类型还没做；先给 API，等做面板时直接调。未调用时对工作台零影响。
  browserSidebar: {
    attach: () => ipcRenderer.invoke('browser-sidebar:attach'),
    detach: () => ipcRenderer.invoke('browser-sidebar:detach'),
    setBounds: (b) => ipcRenderer.invoke('browser-sidebar:setBounds', b),
    navigate: (url) => ipcRenderer.invoke('browser-sidebar:navigate', url),
    back: () => ipcRenderer.invoke('browser-sidebar:back'),
    forward: () => ipcRenderer.invoke('browser-sidebar:forward'),
    state: () => ipcRenderer.invoke('browser-sidebar:state'),
  },
  getHarnessUrl: () => ipcRenderer.invoke('harness:url'),
  isHarnessReady: () => ipcRenderer.invoke('harness:ready'),
  // 版本信息（左上角品牌区悬停显示）：GUI / 引擎 / Electron·Chromium·Node
  getVersion: () => ipcRenderer.invoke('app:version'),
  // ---- 壳侧能力位（渲染层据此决定"敢不敢用"某个新策略）----
  // ★webaiGuestFreeNav：main.js 的 web-contents-created 是否已对
  //   partition="persist:webai-<key>" 的内置网页版 AI 放行"站点自身跳转/登录 SSO"。
  //   老壳没有这一位 ⇒ 渲染层不预热（否则一开 GUI，站点自己一跳就把系统浏览器弹出来）。
  //   改这里要重启 GUI 才生效，所以它天然是"新壳"的标志。
  //   ★sceneTabOrder：main.js 里 listScenarios() 会按 data\scene-tab-order.json 排好序返回，
  //   并且有 'scenes:order:set' 通道可以回报拖拽结果。老壳没有这一位 ⇒ 渲染层退回去用 localStorage，
  //   绝不"报了顺序却没人接"（那会表现为拖完重启就复位）。
  //   改这里要重启 GUI 才生效，所以它天然是"新壳"的标志。
  caps: { webaiGuestFreeNav: true, sceneTabOrder: true, modelGuard: true },
  // 场景标签拖拽换位：把新顺序交给主进程（唯一权威，见 main.js 的 SCENE_ORDER_FILE）
  setSceneOrder: (ids) => ipcRenderer.invoke('scenes:order:set', ids),
  // 主进程有没有存过顺序（渲染层据此决定要不要把老版本的 localStorage 顺序迁移过去）
  getSceneOrder: () => ipcRenderer.invoke('scenes:order:get'),
  injectHarnessPanel: (webContentsId, pinTarget) => ipcRenderer.invoke('harness:wv:inject', webContentsId, pinTarget),
  listScenarios: () => ipcRenderer.invoke('scenarios:list'),
  getScenario: (id) => ipcRenderer.invoke('scenario:get', id),
  // ---- 场景级模型路由（T-20261211-139）：顶栏显示 provider/model · resolvedBy ----
  routing: {
    // 渲染层加载后补取一次（applySceneRouting 可能早于渲染层就绪）
    get: (sceneId) => ipcRenderer.invoke('scene:routing:get', sceneId),
    apply: (sceneId) => ipcRenderer.invoke('scene:routing:apply', sceneId),
    onUpdate: (cb) => { ipcRenderer.on('scene:routing', (e, v) => cb(v)); }
  },
  // ---- 模型配置守卫：只读状态给顶栏显示（校验/自动回滚在主进程执行）----
  modelGuard: {
    get: () => ipcRenderer.invoke('model-guard:get'),
    onUpdate: (cb) => { ipcRenderer.on('model-guard:status', (e, v) => cb(v)); }
  },
  // ---- 设置：读取 / 打开 Harness 配置文件 ----
  settings: {
    list: () => ipcRenderer.invoke('settings:list'),
    open: (which) => ipcRenderer.invoke('settings:open', which)
  },
  // ---- 余额实时显示（DeepSeek 平台，密钥只在主进程）----
  balance: {
    get: () => ipcRenderer.invoke('balance:get'),
    refresh: () => ipcRenderer.invoke('balance:refresh'),
    open: () => ipcRenderer.invoke('balance:open'),
    onUpdate: (cb) => { ipcRenderer.on('balance:update', (e, v) => cb(v)); }
  },
  // ---- 手机远程访问（dsh-plugin-remote-access 插件）----
  remoteAccess: {
    status: () => ipcRenderer.invoke('remoteAccess:status'),
    qr: () => ipcRenderer.invoke('remoteAccess:qr'),
    guideImage: () => ipcRenderer.invoke('remoteAccess:guideImage'),
    action: (a) => ipcRenderer.invoke('remoteAccess:action', a)
  },
  // ---- 外观：同步窗口底色（浅色主题避免闪黑）----
  theme: {
    setWindowBg: (color) => ipcRenderer.invoke('theme:set-window-bg', color)
  },
  // ---- 宿主通用能力（不属于任何场景，任何场景都可调用）----
  app: {
    openPath: (target) => ipcRenderer.invoke('app:open-path', target),
    revealPath: (target) => ipcRenderer.invoke('app:reveal-path', target)
  },
  // ---- 宿主通用能力：读写文本文件（预览面板 / 流程画布节点用）----
  // 缺这个命名空间 = 主进程还是旧的（2026-09-20 之前启动的），要重启一次 GUI 才有。
  file: {
    read: (p) => ipcRenderer.invoke('kun:file:read', p),
    write: (p, text) => ipcRenderer.invoke('kun:file:write', p, text),
    stat: (p) => ipcRenderer.invoke('kun:file:stat', p),
    // Office/WPS 文档 → PDF（2026-10-13 加）：主进程借本机 Office 的 COM 转一次，缓存到 %TEMP%，
    // 渲染层拿回来的 pdf 路径喂给内核 PDF 阅读器 ⇒ Word / Excel / PPT 也能在预览面板里看。
    // 缺这个 = 主进程还是旧的 ⇒ 要重启一次 GUI（预览层会退回"用系统默认程序打开"的卡片，不会白屏）。
    toPdf: (p) => ipcRenderer.invoke('kun:file:toPdf', p),
    // 派单台（2026-12-09 P2-2）：主进程跑 工具\发消息.mjs，返回 { ok, code, out }
    dispatch: (payload) => ipcRenderer.invoke('kun:dispatch', payload),
    // 叫醒并派话（2026-12-09 P2-3）：把一句话真发给该场景的智能体，并切到它的标签。
    // 缺这个 = 主进程还是旧的 ⇒ 重启一次 GUI（面板会提示「主进程还是旧的」，不会白屏）。
    scenePrompt: (payload) => ipcRenderer.invoke('kun:scene-prompt', payload),
  },
  // ---- 工具调用（历史命名 film）：面板 → 主进程 kun:tool:run / kun:dir:list ----
  // 记忆神经元 / 派单台 / 决策台都靠它跑 工具\神经图.mjs、工具\看板.mjs。
  // 缺这个命名空间 = preload 还是旧的 ⇒ 重启一次工作台才有。
  film: {
    run: (name, args) => ipcRenderer.invoke('kun:tool:run', { name, args: Array.isArray(args) ? args : [] }),
    list: (dir) => ipcRenderer.invoke('kun:dir:list', dir)
  },
    // ---- 本机系统信息（2026-10-06 新增；本地电脑场景（原名电脑清理）用）：磁盘分区容量 ----
    // 缺这个命名空间 = 主进程还是旧的 ⇒ 要重启一次 GUI 才有（面板会先显示提示，不会白屏）。
    sys: {
      disks: () => ipcRenderer.invoke('kun:sys:disks'),
      load: () => ipcRenderer.invoke('kun:sys:load')
    },
    // ---- 本地抠图（2026-10-20 宿主：「智能抠图做成本地工具」）----
    // 引擎 = <工作台>\工具\抠图\venv 里的 rembg（离线，图片不出本机）；status 看引擎/模型在不在。
    // 缺这个命名空间 = 主进程还是旧的 ⇒ 要重启一次工作台才有。
    // ---- 本地模型开关（2026-10-20 dg-dsh 派单）----
    // 状态/切换都转发给 <工作台>\工具\本地模型.mjs（离线 llama.cpp + Qwen3-8B，127.0.0.1:8080）。
    // 缺这个命名空间 = 主进程还是旧的 ⇒ 重启一次工作台。
  // ---- 拖文件进画布 / 选生成路径 / 选具体文件 / 窗口置顶（2026-09-23 第七轮 + 第十一轮）----
  // filePath：拖进画布的文件 → 真实路径（webUtils.getPathForFile 是 Electron 新 API；
  //   老壳没有它 ⇒ 渲染层退回 File.path，照样能用）。pickFolder：选文件夹（待生成的存到哪）；
  //   pickFile：选具体文件（参考素材的路径）；setAlwaysOnTop：独立窗口置顶开关。
  filePath: (file) => { try { return webUtils.getPathForFile(file); } catch (e) { return ''; } },
  pickFolder: () => ipcRenderer.invoke('kun:pick-folder'),
  pickFile: () => ipcRenderer.invoke('kun:pick-file'),
  setAlwaysOnTop: (on) => ipcRenderer.invoke('kun:set-always-on-top', !!on),
  // ---- 宿主通用能力：探测本机端口在不在（流程画布「ComfyUI 控制台 / 工作台」节点的状态点）----
  // 同样：缺这个命名空间 = 主进程还是旧的，要重启一次 GUI 才有（面板里会降级成"要重启一次 GUI"）。
  net: {
    probe: (host, port, timeoutMs) => ipcRenderer.invoke('kun:net:probe', host, port, timeoutMs)
  },
  // ---- 技能（Skill）：清单 / 打开技能目录或正文 ----
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    open: (target) => ipcRenderer.invoke('skills:open', target)
  },
  // ---- Blender 场景（独立命名空间）：实时画面 / 启动 / 关闭 / 工作区文件 / 窗口内置 ----
  blender: {
    state: (opts) => ipcRenderer.invoke('blender:state', opts),
    launch: () => ipcRenderer.invoke('blender:launch'),
    // 默认发 WM_CLOSE 优雅退出（有未保存改动会弹 Blender 自己的保存提示）；opts.force=true 才强杀
    close: (opts) => ipcRenderer.invoke('blender:close', opts),
    capture: (on) => ipcRenderer.invoke('blender:capture', on),
    files: (relPath) => ipcRenderer.invoke('blender:files', relPath),
    open: (target) => ipcRenderer.invoke('blender:open', target),
    reveal: (relPath) => ipcRenderer.invoke('blender:reveal', relPath),
    // on=false 释放回桌面；on=true 时 rect 为面板可视区的 CSS 像素矩形
    embed: (on, rect) => ipcRenderer.invoke('blender:embed', on, rect),
    embedMove: (rect) => ipcRenderer.invoke('blender:embedMove', rect),
    embedStatus: () => ipcRenderer.invoke('blender:embedStatus')
  },
  // 2026-10-28 本机：把工业软件窗口内置成面板（owner-overlay，与 Blender 同一套）
  appwin: {
    status: (proc) => ipcRenderer.invoke('appwin:status', proc),
    launch: (exe, args) => ipcRenderer.invoke('appwin:launch', exe, args),
    embed: (proc, rect) => ipcRenderer.invoke('appwin:embed', proc, rect),
    move: (rect) => ipcRenderer.invoke('appwin:move', rect),
    release: () => ipcRenderer.invoke('appwin:release')
  },
  onHarnessReady: (cb) => {
    const h = () => cb();
    ipcRenderer.on('harness:ready', h);
    return () => { try { ipcRenderer.removeListener('harness:ready', h); } catch (e) { /* ignore */ } };
  },
  // ---- 启动加载页：进度订阅 / 快照 / 失败重试 ----
  onBootProgress: (cb) => { ipcRenderer.on('boot:progress', (e, v) => cb(v)); },
  bootState: () => ipcRenderer.invoke('boot:state'),
  bootRetry: () => ipcRenderer.invoke('boot:retry'),
  // ---- 程序开发场景：把项目 H5 用手机尺寸窗口打开（400×830，独立持久会话记住登录）----
  code: {
    phoneWindow: (url, title) => ipcRenderer.invoke('code:phone-window', url, title)
  },
  // ---- 自我复盘场景：本地 md 文档树（只读；根＝<工作台>\自我复盘，路径由主进程夹在本目录内）----
  review: {
    root: () => ipcRenderer.invoke('review:root'),
    files: (rel) => ipcRenderer.invoke('review:files', rel),
    read: (rel) => ipcRenderer.invoke('review:read', rel)
  },
  // ---- OA 运维场景（已停用：oaStore / oaSsh 是空桩，OA 面板已归档到 renderers-未启用.js）----
  oa: {
    status: (force) => ipcRenderer.invoke('oa:status', force),
    logs: (limit) => ipcRenderer.invoke('oa:logs', limit),
    logsReal: (kinds, lines, force) => ipcRenderer.invoke('oa:logs:real', kinds, lines, force),
    files: (base, force) => ipcRenderer.invoke('oa:files', base, force),
    filesLocal: (p) => ipcRenderer.invoke('oa:files:local', p),
    upload: (localPath, remoteDir) => ipcRenderer.invoke('oa:upload', localPath, remoteDir),
    dragStart: (filePath) => ipcRenderer.send('oa:dragstart', filePath),
    openFolder: (dir) => ipcRenderer.invoke('oa:openFolder', dir),
    openPath: (p) => ipcRenderer.invoke('oa:openPath', p),
    image: (p) => ipcRenderer.invoke('oa:image', p),
    download: (remotePath, localDir) => ipcRenderer.invoke('oa:download', remotePath, localDir),
    paths: () => ipcRenderer.invoke('oa:paths'),
    sync: {
      status: (force) => ipcRenderer.invoke('oa:sync:status', force),
      push: (key, via) => ipcRenderer.invoke('oa:sync:push', key, via),
      pull: (key, via) => ipcRenderer.invoke('oa:sync:pull', key, via)
    },
    perms: {
      get: () => ipcRenderer.invoke('oa:ai:perms'),
      set: (p) => ipcRenderer.invoke('oa:ai:perms:set', p)
    },
    web: {
      list: () => ipcRenderer.invoke('oa:web:list'),
      check: (urls, force) => ipcRenderer.invoke('oa:web:check', urls, force),
      open: (url) => ipcRenderer.invoke('oa:open', url),
      // 「手机预览」= 400×830 独立窗口 + 独立配置目录（记住登录），配方同 界面预览\打开*.bat
      appWindow: (which) => ipcRenderer.invoke('oa:appWindow', which),
      // ★ 2026-09-23 预览窗口「置顶」开关：置顶后始终浮在最上层（边聊天边看预览）
      appWindowPin: (which, on) => ipcRenderer.invoke('oa:appWindow:pin', which, on),
      appWindowPinState: (which) => ipcRenderer.invoke('oa:appWindow:pinState', which)
    },
    urls: () => ipcRenderer.invoke('oa:urls'),
    setScenario: (sid) => ipcRenderer.invoke('oa:set-scenario', sid),
    backups: (limit) => ipcRenderer.invoke('oa:backups', limit),
    action: {
      list: () => ipcRenderer.invoke('oa:action:list'),
      run: (id) => ipcRenderer.invoke('oa:action:run', id)
    },
    shell: {
      exec: (cmd) => ipcRenderer.invoke('oa:shell:exec', cmd),
      history: (limit) => ipcRenderer.invoke('oa:shell:history', limit)
    },
    agent: {
      dequeue: () => ipcRenderer.invoke('oa:agent:dequeue'),
      ack: (r) => ipcRenderer.invoke('oa:agent:ack', r)
    },
    config: {
      get: (key) => ipcRenderer.invoke('oa:config:get', key),
      set: (key, value) => ipcRenderer.invoke('oa:config:set', key, value)
    },
    ssh: {
      status: () => ipcRenderer.invoke('oa:ssh:status')
    },
    code: {
      read: (rel) => ipcRenderer.invoke('oa:code:read', rel),
      write: (rel, content) => ipcRenderer.invoke('oa:code:write', rel, content)
    },
  },
  // 插件 / 模型 面板（只读，数据来自项目文件夹）
  plugins: {
    list: () => ipcRenderer.invoke('plugins:list')
  },
  models: {
    list: () => ipcRenderer.invoke('models:list')
  },
  // 顶栏状态区（2026-10-16 新增，只给 renderer\topbar-status.js 用；老宿主没这组 IPC 时那边自动不显示）
  topbar: {
    pressure: () => ipcRenderer.invoke('topbar:pressure'),
    pending: () => ipcRenderer.invoke('topbar:pending'),
    snapshots: () => ipcRenderer.invoke('topbar:snapshots'),
    snapshot: () => ipcRenderer.invoke('topbar:snapshot'),
    restore: (name) => ipcRenderer.invoke('topbar:restore', name),
    engineStatus: () => ipcRenderer.invoke('topbar:engine-status'),
    engineSnapshot: () => ipcRenderer.invoke('topbar:engine-snapshot'),
    engineRestore: () => ipcRenderer.invoke('topbar:engine-restore'),
    // 2026-10-24：引擎回退也留 5 代、可挑任意一代回（工具侧 --list / --restore-gen）
    engineGens: () => ipcRenderer.invoke('topbar:engine-gens'),
    engineRestoreGen: (gen) => ipcRenderer.invoke('topbar:engine-restore-gen', gen),
    // 主进程主动推的提示（升级/崩溃保险自动回退后用它告诉用户）
    onToast: (cb) => { ipcRenderer.on('topbar:toast', (e, v) => cb(v)); },
    open: (p) => ipcRenderer.invoke('topbar:open', p),
    // 最近打开的文件夹（读 Windows「最近使用」记录，只读；2026-10-16 加）
    recentFolders: () => ipcRenderer.invoke('topbar:recent-folders'),
    // 换会话按钮（2026-12-23）：list 只读；go 真换（yes=true = 用户已二次确认放行风险）
    rotateList: () => ipcRenderer.invoke('topbar:rotate-list'),
    rotateGo: (payload) => ipcRenderer.invoke('topbar:rotate-go', payload)
  },
  // 工具清单（2026-10-21）：顶栏 🛠 面板读 data\工具清单.json
  toolsCatalog: () => ipcRenderer.invoke('tools:catalog'),
  // ---- 内置网页版 AI 桥（2026-09-21 第 10 轮）：把任务派给顶栏那 5 个免费网页版 ----
  // 会话侧入口：HTTP 127.0.0.1:31239/webai/ask，或 node scripts\webai.mjs ask <key> "问题"
  // onTask 只**替换回调**：真正的 ipcRenderer 监听在文件末尾只注册一次 ⇒ 渲染层被「⟳」重跑多少遍，
  // 都不会出现"同一个任务被处理两次"（旧闭包自然作废）。
  webai: {
    ask: (key, text, opts) => ipcRenderer.invoke('webai:ask', key, text, opts),
    claim: (id) => ipcRenderer.invoke('webai:claim', id),
    done: (id, r) => ipcRenderer.invoke('webai:done', id, r),
    state: () => ipcRenderer.invoke('webai:state'),
    // v3.17：窗口加载完就申报自己那份桥的版本。主进程只把活派给"版本相等"的窗口 ——
    // 这样分屏/分离窗口里那份**旧桥**永远抢不到活（它不会申报，也不会抢到单）。
    bridge: (ver) => ipcRenderer.invoke('webai:bridge', ver),
    who: () => ipcRenderer.invoke('webai:who'),
    onTask: (cb) => { webAiTaskCb = (typeof cb === 'function') ? cb : null; }
  },
  // 窗口控制（自定义标题栏）
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  close: () => ipcRenderer.invoke('window:close'),
  // 多窗口（场景分离）：我是谁 / 把场景弹出成独立窗口 / 哪些场景已分离
  win: {
    info: () => ipcRenderer.invoke('window:info'),
    scenes: () => ipcRenderer.invoke('window:scenes'),
    openScene: (sceneId) => ipcRenderer.invoke('window:open-scene', sceneId),
    closeSelf: () => ipcRenderer.invoke('window:close-self'),
    onChanged: (cb) => { ipcRenderer.on('windows:changed', (e, v) => cb(v)); }
  }
});

// 网页版 AI 桥：**单分发器**（整个 preload 生命周期只注册这一个监听）
ipcRenderer.on('webai:task', (e, t) => {
  if (typeof webAiTaskCb === 'function') {
    try { webAiTaskCb(t); } catch (err) { console.error('[webai] 任务处理异常', err); }
  } else {
    console.warn('[webai] 收到任务但渲染层还没注册回调（renderer\\webai-bridge.js 没加载？）', t && t.id);
  }
});
