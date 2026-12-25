// 工作台 — 渲染层主逻辑（多场景版）
// 场景 0：DSH 引擎（默认初始界面，webview 内嵌，带 token）
// 场景 1..N：本地场景（scenarios/*.json 配置 + renderers 分发）
// 顶层声明一律用 var：刷新按钮会带时间戳重复加载本文件，const/let 重复声明会直接报错导致热更新失效
'use strict';

var el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

// ---------- 多公司模板：把"当前场景 id"告知主进程（幂等，仅在变化时发 IPC）----------
// 场景 json 的 meta 可覆盖：ssh / svc / paths / mappings / logs / urls / pinTarget
// meta 缺省时主进程全部回落 oa.db 全局配置 → 原有场景行为不变

// ---------- 面板轮询助手（省流量：不可见即暂停，恢复可见立刻刷新一次）----------
// 背景：每个面板的采集都要新起 Python + SSH 连接（约 0.3s CPU + 一次握手）。
// 原间隔（dash 15s / logs 6s / files 20s / web 15s）合计约 1200 次 SSH/小时，属明显浪费。
// 现规则：间隔放大到 30~60s + 主进程 TTL 缓存 + 窗口不可见（最小化/切走）时完全停轮询。
// ---------- 工具 ----------
function mktColor(v) {
  if (v == null) return '';
  // 兼容 "+0.52%" / "-0.30%" / "-4.23" / 数值等格式
  const n = Number(String(v).replace(/[+%]/g, ''));
  if (n > 0) return '#e5484d';   // A股红涨
  if (n < 0) return '#2ebd85';   // A股绿跌
  return '';
}

// ---------- 面板渲染器（本地场景用） ----------
var renderers = {};

// ---------- 面板「展开到最高 / 收起」（AI 助手面板用）----------
// 需求：点标题栏中间的箭头 → 该面板高度直接占满整个场景（盖住其它面板），
//       其它面板位置**完全不动**；箭头翻转，再点收回原状。
// 关键点：面板本来是 grid item，直接改成 absolute 会让其余面板**回流跑位**，
//        所以展开前先在原位置插一个「占位格」（同 grid-column/grid-row），把版面钉住。
// 动效：以「原格子几何 → 满高几何」在 top/height 上做 CSS 过渡（320ms），配青色描边高亮、
//        自上而下的扫描光带、以及压暗其它面板的聚焦层。
//        ⚠ 刻意不用 transform 缩放：面板里是 <webview>，guest view 对祖先 transform 跟随不稳，
//          而展开时只有高度/纵向位置在变（宽度不变），top/height 过渡的重排成本很低。
// 展开中的面板（**可以同时展开多个**：2026-09-20 用户要求"两个 AI 窗口能同时展开"）。
// 顺序 = 展开先后，用来定 z-index（后展开的压住先展开的）和 ESC 的退栈顺序。
// 元素形如 { wrap, slot, btn, onResize, onKey, backdrop }
var panelExpandStates = [];
var panelExpandZ = 60;         // 展开面板的 z-index 基数，每展开一个 +1
var PANEL_ANIM_MS = 320;

function panelMotionOff() {
  try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
}

// 把面板从「当前几何」过渡到 toRect（fixed 定位下改 top/left/width/height），结束后回调 done
function animatePanelBox(wrap, toRect, done) {
  wrap.classList.add('panel-anim');
  void wrap.offsetWidth;   // 强制回流：保证起始帧先落地，过渡才会跑
  wrap.style.left = Math.round(toRect.left) + 'px';
  wrap.style.top = Math.round(toRect.top) + 'px';
  wrap.style.width = Math.round(toRect.width) + 'px';
  wrap.style.height = Math.round(toRect.height) + 'px';
  var finished = false;
  var finish = function () {
    if (finished) return;
    finished = true;
    try { wrap.classList.remove('panel-anim'); } catch (e) { /* ignore */ }
    wrap.removeEventListener('transitionend', onEnd);
    if (done) done();
  };
  var onEnd = function (e) { if (e.target === wrap && e.propertyName === 'height') finish(); };
  wrap.addEventListener('transitionend', onEnd);
  setTimeout(finish, PANEL_ANIM_MS + 140);   // 兜底：transitionend 偶发不触发
}

// 找到某个面板的展开状态（没展开 = null）
function expandedStateOf(wrap) {
  for (var i = 0; i < panelExpandStates.length; i++) {
    if (panelExpandStates[i].wrap === wrap) return panelExpandStates[i];
  }
  return null;
}

// 收起：`collapsePanel(wrap)` 只收这一个；`collapsePanel()` 不带参数 = 全收（切场景时 renderer.js 用的就是这种）。
function collapsePanel(wrap) {
  if (!panelExpandStates.length) return;
  var targets = wrap ? panelExpandStates.filter(function (s) { return s.wrap === wrap; })
                     : panelExpandStates.slice();
  if (!targets.length) return;
  // 逆序收（后展开的先收），动画重叠时视觉更像"退栈"
  for (var i = targets.length - 1; i >= 0; i--) collapseOne(targets[i]);
}

function collapseOne(st) {
  if (!st) return;
  var at = panelExpandStates.indexOf(st);
  if (at >= 0) panelExpandStates.splice(at, 1);
  try {
    const wrap = st.wrap;
    // 目标几何 = 占位格（原格子）；占位格在展开期间一直钉着，所以这里能直接量到
    let toRect = null;
    try { if (st.slot && st.slot.parentNode) toRect = st.slot.getBoundingClientRect(); } catch (e) { toRect = null; }
    if (st.btn) { st.btn.textContent = '▲'; st.btn.title = '展开到最高（再点一次收起）'; }
    window.removeEventListener('resize', st.onResize);
    document.removeEventListener('keydown', st.onKey, true);
    if (st.backdrop) {
      const b = st.backdrop;
      try { b.classList.remove('on'); } catch (e) { /* ignore */ }
      setTimeout(function () { try { if (b.parentNode) b.parentNode.removeChild(b); } catch (e) { /* ignore */ } }, PANEL_ANIM_MS + 60);
    }
    const reset = function () {
      try {
        wrap.classList.remove('panel-expanded');
        wrap.classList.remove('panel-anim');
        wrap.style.position = '';
        wrap.style.zIndex = '';
        wrap.style.left = '';
        wrap.style.top = '';
        wrap.style.width = '';
        wrap.style.height = '';
        if (st.slot && st.slot.parentNode) st.slot.parentNode.removeChild(st.slot);
      } catch (e) { /* ignore */ }
    };
    // 收起同理：贴底冻结 → 缩短动画 → 解冻（内容不会来回跳）
    if (toRect && wrap.isConnected && !panelMotionOff()) {
      const unfreeze = freezePanelWebviews(wrap);
      animatePanelBox(wrap, toRect, function () { try { unfreeze(); } catch (e) { /* ignore */ } reset(); });
    } else {
      reset();
    }
  } catch (e) { /* ignore */ }
}

// 展开/收起时把面板里的 <webview> **贴底冻结**（尺寸不变 + 底边钉住容器底边）。
//
// 为什么这么做：面板展开是「下边缘不动、上边缘往上长」。若让 webview 跟着逐帧长高，
// guest（DSH 对话页，独立进程）会每帧重排 → 内容抖。冻结后 guest 全程只重排 1 次。
//
// ⚠⚠ 必须用 absolute + bottom:0 钉底，**不能**用 flex 的 margin-top:auto：
//    收起时容器会变得比冻结高度更矮，flex 在「负剩余空间」下会把 auto 边距当 0，
//    元素被顶到上方、底部被裁 → 贴底的输入框整块消失，解冻后才跳回来（踩过的坑）。
//    绝对定位 + bottom:0 则始终以底边对齐容器底边，超出部分从**上方**被裁 →
//    输入框全程可见，展开/收起都不跳。
function freezePanelWebviews(wrap) {
  const list = [];
  try {
    wrap.querySelectorAll('webview').forEach(function (wv) {
      const h = Math.round(wv.getBoundingClientRect().height);
      if (!h) return;
      const body = wv.parentElement;
      let changedBodyPos = false;
      if (body) {
        try {
          if (getComputedStyle(body).position === 'static') { body.style.position = 'relative'; changedBodyPos = true; }
        } catch (e) { /* ignore */ }
      }
      list.push({ wv: wv, body: body, changedBodyPos: changedBodyPos });
      wv.style.position = 'absolute';
      wv.style.left = '0';
      wv.style.right = '0';
      wv.style.bottom = '0';
      wv.style.height = h + 'px';
      wv.style.flex = 'none';
    });
  } catch (e) { /* ignore */ }
  if (!list.length) return function () { };
  return function unfreeze() {
    list.forEach(function (it) {
      try {
        const wv = it.wv;
        wv.style.position = '';
        wv.style.left = '';
        wv.style.right = '';
        wv.style.bottom = '';
        wv.style.height = '';
        wv.style.flex = '';
        if (it.changedBodyPos && it.body) it.body.style.position = '';
      } catch (e) { /* ignore */ }
    });
  };
}

function expandPanel(wrap, btn) {
  const gridEl = wrap.parentElement;
  if (!gridEl) return;
  if (expandedStateOf(wrap)) return;   // 已经展开了，别重复插占位格
  // ★ 2026-09-20：**不再"同时只允许展开一个"**（原来这里有一句 collapsePanel()）。
  //   现在可以多个面板并排同时展开（用户要求：自我复盘的两个 AI 窗口都要能展开）。
  //   同一列/同一片区域的两个面板同时展开会互相盖住 —— 靠 z-index 定序：后展开的压在上面；
  //   ⚠ 被完全盖住的那个面板，标题行的 ▲ 会点不到，得先收掉上面那个（横向并排的场景没这个问题）。
  try {
    const from = wrap.getBoundingClientRect();   // ① 原格子几何
    // ② 占位：同坐标同跨度的空格子，保证其它面板不动
    const slot = el('div', 'panel-slot');
    slot.style.gridColumn = wrap.style.gridColumn;
    slot.style.gridRow = wrap.style.gridRow;
    gridEl.insertBefore(slot, wrap);
    // ③ 目标几何：横向保持原位置与原宽度（以占位格为准），高度占满整格。
    //    ⚠ 必须用 position:fixed + 视口坐标：
    //    带 grid-column/grid-row 的网格项改成 absolute 后，**包含块是它自己那一格网格区**
    //    而不是整个网格 —— 用"相对网格的偏移"会再叠加一次格子起点，导致面板右移/下移一格
    //    （现象：面板"脱离场景"、跑到别的列还超出底边）。
    const g = gridEl.getBoundingClientRect();
    const s = slot.getBoundingClientRect();
    const to = { left: s.left, top: g.top, width: s.width, height: g.height };
    // ④ 先落到「起点」：fixed + 原格子几何（此刻不动画）
    wrap.style.position = 'fixed';
    wrap.style.zIndex = String(++panelExpandZ);   // 后展开的压住先展开的
    wrap.style.left = Math.round(from.left) + 'px';
    wrap.style.top = Math.round(from.top) + 'px';
    wrap.style.width = Math.round(from.width) + 'px';
    wrap.style.height = Math.round(from.height) + 'px';
    wrap.classList.add('panel-expanded');
    // ⑤ 聚焦层（全屏压暗 + 青色渐变）**已按用户要求关闭**：
    //    "光效要围绕着窗口，不是全屏都有" → 现在只保留环绕面板的常驻光环（见 styles.css 的 .panel-expanded）。
    //    想恢复全屏压暗：把下面三行取消注释即可（.grid-backdrop 的 CSS 仍在）。
    // const backdrop = el('div', 'grid-backdrop');
    // gridEl.appendChild(backdrop);
    // requestAnimationFrame(function () { try { backdrop.classList.add('on'); } catch (e) { /* ignore */ } });
    const backdrop = null;
    // ⑥ 过渡到满高：动画期间**贴底冻结** webview（内容原地不动、只重排 1 次），
    //    动画结束解冻 → 新增高度全部出现在输入框上方，看起来就是"展开显示上面的信息"。
    if (panelMotionOff()) {
      wrap.style.left = Math.round(to.left) + 'px';
      wrap.style.top = Math.round(to.top) + 'px';
      wrap.style.width = Math.round(to.width) + 'px';
      wrap.style.height = Math.round(to.height) + 'px';
    } else {
      const unfreeze = freezePanelWebviews(wrap);
      animatePanelBox(wrap, to, unfreeze);
    }
    btn.textContent = '▼';
    btn.title = '收起（恢复原来的高度）';
    // ⑦ 窗口尺寸变化时重新贴合（不带动画）；ESC 收起**最上层那个**（连按 = 逐个退栈）；
    //    面板若已被移出文档则自动清理（只清自己，别把别的面板一起收了）
    const onResize = () => {
      if (!wrap.isConnected) { collapsePanel(wrap); return; }
      try {
        wrap.classList.remove('panel-anim');
        const g2 = gridEl.getBoundingClientRect();
        const s2 = slot.getBoundingClientRect();
        wrap.style.left = Math.round(s2.left) + 'px';
        wrap.style.top = Math.round(g2.top) + 'px';
        wrap.style.width = Math.round(s2.width) + 'px';
        wrap.style.height = Math.round(g2.height) + 'px';
      } catch (e) { /* ignore */ }
    };
    const onKey = (e) => {
      if (!wrap.isConnected) { collapsePanel(wrap); return; }
      // 多个面板同时展开时，ESC 只收最上层那个（= 最后展开的），再按一次收下一个
      if (e.key === 'Escape' && panelExpandStates[panelExpandStates.length - 1] === st) collapsePanel(wrap);
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('keydown', onKey, true);
    const st = { wrap, slot, btn, onResize, onKey, backdrop };
    panelExpandStates.push(st);
  } catch (e) { /* 展开失败就保持原状 */ }
}

function panelHead(title, sub) {
  const head = el('div', 'panel-head');
  head.appendChild(el('span', 'panel-title', title));
  if (sub) head.appendChild(el('span', 'panel-sub', sub));
  return head;
}

function makePanel(meta, idx) {
  const wrap = el('section', 'panel');
  // 面板元素上挂一份 meta：拖拽结束后的「排格 + 补洞」（packAutoGrid）要按它算坐标与跨度
  wrap.__meta = meta;
  // 显式坐标（meta.col/meta.row）+ 尺寸：合并成完整简写（如 "2 / span 3"）。
  // 注意：不能先设 gridRow="span N" 再覆盖 gridRowStart —— start 覆盖后 end 变 auto，高度会塌成 1 行。
  wrap.style.gridColumn = (meta.col ? meta.col + ' / span ' : 'span ') + (meta.w || 2);
  wrap.style.gridRow = (meta.row ? meta.row + ' / span ' : 'span ') + (meta.h || 2);
  wrap.dataset.panelId = meta.id;
  const head = panelHead(meta.title, meta.sub || '');
  // 面板序号徽标（方便用户指定要修改哪个窗口）——两位补零，配合 .panel-badge 科技感样式
  const badge = el('span', 'panel-badge', String(idx + 1).padStart(2, '0'));
  badge.title = '面板序号';
  head.insertBefore(badge, head.firstChild);
  // 「展开到最高 / 收起」三角：**所有场景面板默认都有**（2026-12-10 宿主要求：每个场景板块都要这个
  // 小三角和它的展开回收功能）。个别面板确实不能展开时，在场景 json 里写 "expand": false 关掉。
  // （放标题**右边**、不居中——居中会撞上右侧的重新加载按钮/引擎状态字，Blender 面板尤其明显）。
  // 展开逻辑与本按钮无关（expandPanel 是通用的：占位格 + position:fixed 撑满整个网格高度），
  // 所以 embed 这类面板一样能"向上展开"：动画期间 webview 贴底冻结，新增高度出现在内容上方。
  if (meta.expand !== false) {
    const exp = el('button', 'panel-expand', '▲');
    exp.type = 'button';
    exp.title = '展开到最高（再点一次收起）';
    exp.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (expandedStateOf(wrap)) collapsePanel(wrap);
      else expandPanel(wrap, exp);
    });
    const titleEl = head.querySelector('.panel-title');
    if (titleEl && titleEl.nextSibling) head.insertBefore(exp, titleEl.nextSibling);
    else head.appendChild(exp);
  }
  wrap.appendChild(head);
  const body = el('div', 'panel-body');
  body.dataset.kind = meta.type;
  wrap.appendChild(body);
  // 自由拖拽缩放已取消（用户要求固定布局）；attachResize 定义保留备用
  // if (!meta.fixed) attachResize(wrap, meta);
  return { wrap, body, head };
}

// ---------- 面板自由拖拽调大小（四边/四角，相邻上下左右可调） ----------
// 调节上限 = 整个工作区（#grid）大小：宽不超过总列数，高不超过网格总行数
var GRID_COLS = 4;   // 与 #grid 的 grid-template-columns 一致（总窗口列数；场景 json 可用 cols 覆写）

// 当前场景实际的网格列数：renderer.js 会按场景 json 的 cols 覆写 #grid 的内联 grid-template-columns。
function gridColsOf(gridEl) {
  try {
    const t = ((gridEl || document.getElementById('grid')).style.gridTemplateColumns || '');
    const m = /repeat\(\s*(\d+)/.exec(t);
    if (m) return Math.max(1, parseInt(m[1], 10));
  } catch (e) { /* ignore */ }
  return GRID_COLS;
}

// 网格总行数（所有面板 meta.row + meta.h 的最大值）。
function gridRowCount(gridEl) {
  const grid = gridEl || document.getElementById('grid');
  if (!grid) return 1;
  let rows = 1;
  Array.prototype.forEach.call(grid.children, function (p) {
    const m = p && p.__meta;
    if (!m || !m.row) return;
    rows = Math.max(rows, (Number(m.row) || 1) + (Number(m.h) || 2) - 1);
  });
  return Math.max(1, rows);
}

// 一格的实际像素宽度 / 高度：把鼠标位移换算成"格"。
// 优先按面板自身尺寸推算（最准）；面板还没排好时（clientWidth/Height 为 0）退回按网格实测算 ——
// 分母是 0 会让一次轻拖直接跨好几格（2026-09-26：独立窗口里 AI 面板被拖成整行宽就是这个坑）。
function gridCellW(panel) {
  try {
    const m = panel && panel.__meta;
    if (m && m.w && panel.clientWidth > 24) return panel.clientWidth / m.w;
  } catch (e) { /* ignore */ }
  const grid = document.getElementById('grid');
  if (!grid) return 200;
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 10;
  const cols = gridColsOf(grid);
  return Math.max(30, (grid.getBoundingClientRect().width - gap * (cols - 1)) / cols);
}

function gridCellH(panel) {
  try {
    const m = panel && panel.__meta;
    if (m && m.h && panel.clientHeight > 24) return panel.clientHeight / m.h;
  } catch (e) { /* ignore */ }
  const grid = document.getElementById('grid');
  if (!grid) return 100;
  const gap = parseFloat(getComputedStyle(grid).rowGap) || 10;
  const rows = gridRowCount(grid);
  return Math.max(24, (grid.getBoundingClientRect().height - gap * (rows - 1)) / rows);
}

// ---------- 纯自动流场景的排格器：紧凑首适配 + 拉伸补洞 ----------
// 背景（2026-09-26 用户截图）：json 里一个 col/row 都没写的场景（当前只有 oa-ops）原本交给 CSS 自动流排，
//   而 CSS 的规则是"这一排放不下就往下挪" —— 把 AI 面板拖成整行宽（4 列）后，第 3-4 行（列 1 被
//   「网址」这个 1 列 2 行的面板占着）放不下它 ⇒ AI 面板被挪到第 5-6 行，第 3-4 行列 2-4 空成一个大洞，
//   网格也从 4 行变 6 行 ⇒ 每行只剩 1/6 高，**所有面板一起被压扁、内容被裁**（服务器状态/操作日志/本地文件全截断）。
// 做法：自己按 DOM 顺序做紧凑首适配（等价 CSS 稀疏自动流），排完再把"每条行带右侧空出来的格子"
//   拉伸给该带上的面板 ⇒ 拖大拖小都不留空洞；拖拽期间面板按 meta.col 原地改大小，不再整场洗牌。
// 幂等：只处理"没有 col/row，或由本函数排过（__autoPacked）"的面板，每次从 meta.w/meta.h 重算；
//   拉伸出来的宽度**不写回 meta.w**（只影响本次显示），所以把面板拖回原样时布局能自己复原。
function packAutoGrid(grid) {
  grid = grid || document.getElementById('grid');
  if (!grid) return;
  // 顺手清掉残留的"展开占位格"：正常收起时就删了，热更新/异常时可能留下一个透明空格子（看不见但占着格子）
  Array.prototype.forEach.call(grid.querySelectorAll('.panel-slot'), function (s) {
    let owned = false;
    for (let i = 0; i < panelExpandStates.length; i++) if (panelExpandStates[i].slot === s) { owned = true; break; }
    if (!owned) { try { s.parentNode.removeChild(s); } catch (e) { /* ignore */ } }
  });
  const cols = gridColsOf(grid);
  const kids = Array.prototype.filter.call(grid.children, function (n) {
    return n && n.classList && n.classList.contains('panel') && n.__meta;
  });
  if (!kids.length) return;
  for (let i = 0; i < kids.length; i++) {
    const m = kids[i].__meta;
    if ((Number(m.col) || 0) > 0 && !m.__autoPacked) return;   // 有手写坐标 = 设计好的布局，一个字都别动
  }
  const occ = Object.create(null);
  const mark = function (r, c, w, h, v) {
    for (let i2 = r; i2 < r + h; i2++) for (let j = c; j < c + w; j++) occ[i2 + ',' + j] = v;
  };
  const free = function (r, c, w, h) {
    for (let i2 = r; i2 < r + h; i2++) for (let j = c; j < c + w; j++) if (occ[i2 + ',' + j]) return false;
    return true;
  };
  const placed = [];
  let cursor = 0;   // 线性游标（行主序）——等价 CSS 稀疏自动流：每块从"上一块的位置"接着找
  for (let i = 0; i < kids.length; i++) {
    const meta = kids[i].__meta;
    const w = Math.max(1, Math.min(cols, Number(meta.w) || 2));
    const h = Math.max(1, Number(meta.h) || 2);
    for (let idx = cursor, guard = 0; guard < 10000; idx++, guard++) {
      const r = Math.floor(idx / cols), c = idx % cols;
      if (c + w > cols) { cursor = (r + 1) * cols; idx = cursor - 1; continue; }
      if (free(r, c, w, h)) {
        mark(r, c, w, h, 1);
        placed.push({ el: kids[i], meta: meta, r: r, c: c, w: w, h: h });
        cursor = idx;
        break;
      }
    }
  }
  // 补洞：某面板右侧、在它自己跨的每一行里都空着 ⇒ 拉到最后一列（宽度只影响显示，不写回 meta.w）
  for (let q = 0; q < placed.length; q++) {
    const it = placed[q];
    let ok = true;
    for (let rr = it.r; rr < it.r + it.h && ok; rr++) {
      for (let cc = it.c + it.w; cc < cols; cc++) if (occ[rr + ',' + cc]) { ok = false; break; }
    }
    if (!ok) continue;
    const grow = cols - it.c;
    if (grow > it.w) { mark(it.r, it.c, it.w, it.h, 0); it.w = grow; mark(it.r, it.c, it.w, it.h, 1); }
  }
  for (let z = 0; z < placed.length; z++) {
    const it = placed[z];
    it.meta.col = it.c + 1; it.meta.row = it.r + 1; it.meta.__autoPacked = 1;
    it.el.style.gridColumn = (it.c + 1) + ' / span ' + it.w;
    it.el.style.gridRow = (it.r + 1) + ' / span ' + it.h;
  }
}
function attachResize(wrap, meta) {
  // 8 个方向手柄：n/s/e/w/ne/nw/se/sw（透明热区，无可见角标）
  const HANDLES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
  const handles = {};
  HANDLES.forEach(dir => {
    const h = el('div', 'panel-handle p-h-' + dir);
    h.title = '拖拽调整大小';
    wrap.appendChild(h);
    handles[dir] = h;
  });

  let drag = null;   // { dir, startX, startY, curW, curH, maxRows }

  // 当前网格总行数：所有面板占据的最大行范围（拖拽起点快照，作为高度上限）
  const gridRows = () => {
    const grid = document.getElementById('grid');
    if (!grid) return 1;
    const panels = grid.querySelectorAll('.panel');
    if (!panels.length) return 1;
    const rowH = panels[0].offsetHeight || 100;
    let maxBottom = 0;
    panels.forEach(p => { maxBottom = Math.max(maxBottom, p.offsetTop + p.offsetHeight); });
    return Math.max(1, Math.round(maxBottom / rowH));
  };

  const apply = (w, h) => {
    // ⚠ 必须保留显式锚点（meta.col/meta.row）：原来这里写死 `span N`，一拖就把面板变成"自动流"，
    //   整个场景重新洗牌（面板乱跳、留空洞、行数变多把所有面板压扁）——与 makePanel 里的写法保持一致。
    const col = Number(meta.col) || 0, row = Number(meta.row) || 0;
    // 宽度不能越过最后一列：越过会生出隐式列（按内容宽排）⇒ 整场比例全乱（renderer.js 里有同样的兜底告警）。
    const cols = gridColsOf(document.getElementById('grid'));
    const maxW = col ? Math.max(1, cols - col + 1) : cols;
    w = Math.max(1, Math.min(maxW, Math.round(w) || 1));
    h = Math.max(1, Math.round(h) || 1);
    wrap.style.gridColumn = (col ? col + ' / span ' : 'span ') + w;
    wrap.style.gridRow = (row ? row + ' / span ' : 'span ') + h;
    meta.w = w; meta.h = h;   // 记住，切换场景回来保持
  };

  const startDrag = (dir, e) => {
    e.preventDefault();
    e.stopPropagation();
    drag = {
      dir,
      startX: e.clientX,
      startY: e.clientY,
      curW: Math.min(meta.w || 2, GRID_COLS),
      curH: meta.h || 2,
      maxRows: gridRows()   // 快照总窗口行数，拖拽过程高度不超它
    };
    wrap.classList.add('resizing');
    // 对应方向的光标
    const cursors = {
      n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
      ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize'
    };
    document.body.style.cursor = cursors[dir] || 'default';
  };

  HANDLES.forEach(dir => {
    handles[dir].addEventListener('mousedown', (e) => startDrag(dir, e));
  });

  // rAF 节流：保证拖拽丝滑（60fps 跟随鼠标，不卡顿）
  let raf = null;
  window.addEventListener('mousemove', (e) => {
    if (!drag || raf) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      // 每列/每行像素：走 gridCellW/H（面板自身尺寸为 0 时自动退回按网格实测），
      // 避免"分母是 0 ⇒ 一次轻拖跨好几格"（独立窗口里 AI 面板被拖成整行宽的真凶）
      const cellW = gridCellW(wrap);
      const cellH = gridCellH(wrap);
      let nextW = drag.curW, nextH = drag.curH;
      const d = drag.dir;
      // 整数格步进（CSS grid span 只支持整数）+ rAF 节流保证跟手不卡顿
      if (d.includes('e')) nextW = Math.round(drag.curW + dx / Math.max(cellW, 1));
      if (d.includes('w')) nextW = Math.round(drag.curW - dx / Math.max(cellW, 1));
      if (d.includes('s')) nextH = Math.round(drag.curH + dy / Math.max(cellH, 1));
      if (d.includes('n')) nextH = Math.round(drag.curH - dy / Math.max(cellH, 1));
      // 上限 = 总窗口大小（宽 ≤ 总列数，高 ≤ 总行数）；下限 = 1 格
      nextW = Math.max(1, Math.min(GRID_COLS, nextW));
      nextH = Math.max(1, Math.min(drag.maxRows, nextH));
      if (nextW !== drag.curW || nextH !== drag.curH) {
        drag.curW = nextW; drag.curH = nextH;
        apply(nextW, nextH);
      }
    });
  });

  window.addEventListener('mouseup', () => {
    if (!drag) return;
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    drag = null;
    wrap.classList.remove('resizing');
    document.body.style.cursor = '';
    // 拖完立刻"整理"：这次改大小留下的空格子会被拉伸补掉（纯自动流场景，见 packAutoGrid）
    try { packAutoGrid(document.getElementById('grid')); } catch (e) { /* ignore */ }
  });
}

// ══ 演示遮挡（2026-09-27 用户要求）：录屏时实例名/公网地址不该露全，点「眼睛」一键遮住中间 ══
// ⚠ 这里**必须是一个函数，不能是顶层 `const OA_MASK_KEY = '…'`**（2026-09-27 多画布那批改的）：
//   本文件是热更新的 —— 点 ⟳ 会在**同一个全局上下文**里把整份脚本重新求值一次，
//   顶层 const/let（以及**同名** var）会和上一次那份留下的词法绑定撞车 ⇒
//   "Identifier 'OA_MASK_KEY' has already been declared" ⇒ 整份脚本不执行、⟳ **静默失效**
//   （Chromium 对"脚本解析失败"不发 script.onerror，壳那边连"渲染器热更新失败"都不会报，最坑的一种坏法）。
//   函数声明可以重复求值（var 语义），所以 key 走函数取；**改这一处前先看 check-gui 第 4 项与多画布探针 ⑩**。
/** 把 example.com → 47.108.•••.••• */

/** 把 iZ2vcc7tgt0vdwyopm11mtZ (example.com) → iZ2vcc••••1mtZ (47.108.•••.•••) */

/** 极简线性眼睛：睁开=当前完整，带斜杠=当前已遮住 */

/** 点眼睛：切换遮/显，立即应用，并写进 localStorage（另一个面板下次重绘会跟上） */

// [已搬走] renderers['log'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）
// ============ combo：组合窗（多个子面板合成一个窗口 + 顶栏切预览，交叉淡入淡出）============
// 谁要它： OA 运维场景（用户 2026-09-27 提的）——「SSH 终端 / 云端文件 / 操作日志」原本是**三个独立面板**，
//   三块之间横着 #grid 的 10px 行列缝（用户抱怨的"连接处留黑"就是它，缝里露的是 --bg 近黑底色）。
//   合成一个面板 ⇒ 一个窗口、一条黑缝都没有；顶栏正中一个按钮在「工位区」和「预览区」之间"丝滑切换"。
// 场景 json 面板字段（都在 meta 上）：
//   meta.subPanels          [{id,title,type,...}] 子面板数组；id/title/type 必给，其余字段**原样**透传给子渲染器
//   meta.previewPanelId     预览子面板 id（默认 meta.id + '-view'）；也是别的面板递给它的地址（场景 json 的 viewPanel）
//   meta.previewQuickLinks  选填，原样透传给 view 的 quickLinks
// 状态记忆：localStorage['app.combo.' + meta.id] = 'stage' | 'view'（默认 stage = 工位区）
//
// 六条硬约束（每条都对应一个踩过的坑）：
//   ① 子面板 id **原样透传**：embed / harness 的 localStorage 分区都认面板 id（persist:embed-<id> 等），
//      改了 = 丢登录态 / 丢绑定；所以这里只 Object.assign({}, sub, {scenario}) 补一个场景标记，不碰 id。
//   ② 每个 slot **自己造一个细条 header** 交给子渲染器：三个都塞面板自己的 head 的话，三家的
//      「连接状态 / 刷新 / 眼睛」按钮会全挤进同一个标题栏里。
//      ⚠ renderers.view 只收 (body, meta) 两个参数 —— 别给它第三个。
//   ③ 子渲染器返回的 cleanup **全部收集**，组合窗销毁时依次调用（不收集 = SSH 助手轮询、日志 10s 轮询泄漏）。
//   ④ 切换**只动 opacity / transform**（交叉淡入淡出），全程不碰 width/height/display/flex：
//      动画期间改尺寸会让 shell/view 里的内容逐帧重排而"抖"（技能 gui-workbench reference/布局与展开.md §二），
//      而且组合窗的格子一动，用户要的"场景稳定"（其它面板一格不动）就没了。
//      隐藏层用 opacity:0 + pointer-events:none（**不是 display:none**）：① 终端/webview 的尺寸测量不失真
//      ② 层还留在流里 ⇒ SSH 会话、滚动位置、日志后台照跑。
//   ⑤ 预览区**懒挂载**：第一次要它才渲染 view；挂上 → 等一帧 → 再淡入（第一帧不闪）。
//   ⑥ 预览层全程 transform:none（见 styles.css 同段注释）：view 里可能出现 <webview>（PDF / HTML），
//      而 guest view 对**祖先 transform** 跟随不稳（同一份 reference 里踩过），所以位移只给工位层。
// combo 工位区的**迷你网格排格**：语义与工作台 #grid 完全一致 ——
//   col/row = **起始格**（1 起算；不写就自动排）、w/h = **跨格**（缺省各算 1）。
// 返回 { cols, rows, at:[{col,row,w,h}] }，at 与传入的 subs 一一对应，直接喂给 grid-column / grid-row。
// 通用：1×2 / 2×2 / N 列都行，本场景（SSH 1×1 + 云端文件 1×1 + 日志 2×1）算出来就是 2 列 2 行。
// 三条规矩：
//   ① 列数 = max(最宽的格子, 显式 col 撑出来的列, ceil(sqrt(总格数)))：
//      最宽的格子永远放得下（这条是硬底线）；ceil(sqrt()) 只兜"全是 1×1"的情况 ——
//      两个 1×1 该并排两列，而不是叠成一竖列（不然 form 上永远排不出 1×2 的并排布局）。
//   ② 排格 = 行主序（左→右、上→下）找**第一个放得下**的空位（等价 #grid 的稀疏首适配自动流）；
//      有显式 col/row 的按坐标原样放，只给一半（只写 col 或只写 row）的就在那一列/那一行里找空位。
//   ③ 排完把右侧、底部**整列整行空着**的部分裁掉（单个 w:1 的格子不会白占半幅宽）。
// 为什么不是把 w/h 当装饰：用户原来的排法就是这三个数字说的（第一行两块并排、第二行日志通栏），
// 之前"flex 等高均分"把三格排成了三等分竖条 —— 用户截图里判定为「排列错了」。

// [已搬走] renderers['combo'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['ctl'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['reserved'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['app-window'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）
// ============ flow：流程画布（节点 + 连线，用来自建工作流） ============
// 首个用户：视频工作流场景的左下窗口（原来是「预留」位，2026-09-20 用户要求改成画布：
// "可以新建节点搭建流程图，为自己搭建工作流做准备"）。
// 这是**通用节点画布**，但每个节点都绑一个**真实文件**（用户 2026-09-20 第二轮定的规矩）：
//   节点 = { id, type, name, desc, path, x, y }，连线 = { id, from, to }
//   type   当前只有 'text'（文案）：一个 .md / .txt 文件，双击就摊在「预览面板」里改
//   name   节点名（默认「文案」，右键可改成「小猫视频文案」这样便于辨认）
//   desc   一句话说明（显示在节点第二行）
//   path   真实文件全路径（写到文件名）。填了就自动对接：双击节点 = 打开这个文件
// 为什么"节点 = 文件"：用户要的是"每个节点对应一个程序/一份东西，双击就把它调出来"，
//   而这份东西必须是**文件**——AI 认文件、人认文件、剪映/ComfyUI 也认文件，
//   画布存的只是"图和路径"，内容永远在磁盘上（文件才是长期记忆）。
//
// 节点类型**一次只加一个**（用户要求"一个个来"；2026-09-21 长到 **15 种**，并分成**四类**）：
//   加新类型 = 往 FLOW_TYPES 里加一行（**只要把 `cat` / `kind` / `sides` 写对**）；
//   分类的四处呈现（四个「＋ …节点 ▾」入口 / 卡片左侧的 2px 类色条 / 工具栏右边的小字统计 /
//   空白右键菜单的分组小标题）全部按 `cat` 现算 ⇒ **加类型只改 FLOW_TYPES，别的地方一个字都不用动**。
//
// 为什么自己写、不引 react-flow / litegraph：工作台是"零构建 + 单文件渲染器 + ⟳ 热更"，
// 引库要么联网要么加打包步骤，跟这套约定冲突；节点画布本身几百行就够，以后长成自己的也更顺。
//
// 交互（用户 2026-09-20 定）：单击 = 选中；**双击 = 把节点对应的东西摊到预览面板**；
//   **右键 = 编辑节点 / 删除**；空白拖动 = 平移；滚轮 = 缩放；双击空白 = 加节点；
//   拖节点右边 ● 到另一个节点 = 连线；选中 + Delete = 删。
//
// 图存哪儿：localStorage（键 app.flow.<面板id>，格式 {v:2,...}）——图是"视图"，不是内容；
//   内容在 path 指向的文件里。⟳ / 切场景 / 重启 GUI 图都还在；**别改面板 id**（换了 id = 换键 = 丢图）。
//   要给 AI 看：点「⧉ Markdown」复制，粘到 AI 面板让它落进项目信息。
   // v1 遗留（老图里有 kind 字段），新代码不用；保留空数组防止旧引用报错
// ---- 节点分类（2026-09-21 用户先定三类，同日再拍板加第四类「方式节点」）----
// 为什么分这四类（不是分着好看，是它们**在图里的角色**根本不同）：
//   内容节点 content =「做出来的东西」：文案 / 视频 / 图片 / 音频。双击摊到预览面板里看和改；
//                     它自己的字段（段落 / 起止秒 / 情节 / 用途）就是给 AI 会话看的"这份东西要长成什么样"。
//   方式节点 method  =「**怎么做**」：HTML 模板 / 固定流程预设。★注意：HTML 是"怎么做"，**不是产出物**★
//                     （2026-09-21 用户把它从内容类挪过来的）；它连上谁 = 告诉那个工具/会话按这份做法去做。
//   工具节点 tool    =「用啥干」：一个**能干活的东西**（本机服务 / 软件 / 免费的网页版 AI）。
//   看板节点 board   =「看状态用」：不产出东西，只把某个服务的现状摊出来（现在只有 ComfyUI 控制台）。
// 图的三条铁律（用户 2026-09-21 拍板的画法，跟三种线型一一对应）：
//   **横向 = 时间**（内容节点从左到右连成主线）·**纵向在下 = 产法**（工具/方式在下往上产出）·**上方 = 依据**（素材/参考供上来）。
// ⚠ 以后加新类型：**只往 FLOW_TYPES 里加一行、把 `cat` 写对**就行 ——「＋ …节点 ▾」入口、
//   卡片左侧那条 2px 类色条、工具栏右边的小字统计、空白右键菜单的分组小标题，四处全是按 cat 现算的，不会漏。
//   顺序 = 用户口述的顺序（内容 → 方式 → 工具 → 看板）：工具栏四个入口、统计小字、空白菜单分组**共用这一个顺序**，
//   免得"菜里一个序、统计里另一个序"（老版本 FLOW_CATS 与 FLOW_ADD_ORDER 故意不同序，本批统一了）。
var FLOW_CATS = [
  { id: 'content', name: '内容节点', color: '#4f8cff', hint: '做出来的东西（文案 / 视频 / 图片 / 音频）：双击摊到预览面板里看和改，字段里写清"要什么样"' },
  { id: 'method', name: '方式节点', color: '#c084fc', hint: '**怎么做**（HTML 模板 / 固定流程预设）：HTML 是"方式"不是产出物；连上谁 = 让谁按这份做法去做' },
  { id: 'tool', name: '工具节点', color: '#34c98f', hint: '能干活的东西（本机服务 / 软件 / 免费网页版 AI）：内容节点连到它 = 告诉 AI 会话用这个方式来' },
  { id: 'board', name: '看板节点', color: '#e5b355', hint: '看状态用的：不产出东西，只把某个服务的现状摊出来；以后还有别的看板再往里加' },
  // ★2026-09-26★ 用户点名："加一个文件夹节点叫『项目文件夹』，双击打开所在文件夹" —— 归这一类：
  //   一条工作流（素材 → 稿子 → 成片）**全放同一个文件夹**，接着干、查进度都只认它 ⇒ 它是"位置"，不是产出物。
  { id: 'place', name: '位置节点', color: '#e0b341', hint: '东西放在哪：双击**直接打开那个文件夹**（资源管理器）—— 一条工作流的全部产物都在同一个文件夹里，方便查看与继续' }
];
// 工具栏那四个「＋ …节点 ▾」入口从左到右的顺序（用户 2026-09-21 点的：内容 / 方式 / 工具 / 看板）。
// 与 FLOW_CATS 同序（本批统一，见上面那条注释）；以后加分类，两处都要看一眼（漏了这里 = 新分类在工具栏上没有入口）。
var FLOW_ADD_ORDER = ['content', 'method', 'tool', 'board', 'place'];   // ★2026-09-26★ 末尾加"位置节点"（放最后：前四个按钮的位置不动）
function flowCat(id) {
  for (var i = 0; i < FLOW_CATS.length; i++) if (FLOW_CATS[i].id === id) return FLOW_CATS[i];
  // 认不出来的一律当内容节点（内容节点是兜底语义，最不容易误导）。
  // ⚠ 这里**按 id 找**而不是取最后一个：FLOW_CATS 现在最后一项是"看板"，取最后一个就把兜底换人了。
  for (var j = 0; j < FLOW_CATS.length; j++) if (FLOW_CATS[j].id === 'content') return FLOW_CATS[j];
  return FLOW_CATS[0];
}
function flowCatOf(t) { return flowCat(t && t.cat); }
// 某一类里现在有哪些类型（顺序 = FLOW_TYPES 里的顺序）：四个添加入口和「用什么方式生成」下拉都靠它
function flowTypesOfCat(catId) {
  var out = [];
  for (var i = 0; i < FLOW_TYPES.length; i++) if (FLOW_TYPES[i].cat === catId) out.push(FLOW_TYPES[i]);
  return out;
}
// 「用什么方式生成」这个下拉的选项 = **所有工具节点的名字** + 一个「未定」。
// 为什么不写死一张列表（用户口述的那 8 个名字确实能写死）：以后往工具节点那类里再加一个类型，
//   下拉会自动多一项、和菜单里的分类天然一致 —— 少一处"加了类型忘了改下拉"的坑。
// ⚠ 2026-09-26 起**没有任何类型**用这个下拉了（video 的「用什么方式生成」改成认连线，见那个类型的注释），
//   函数留着当通用能力：真要再用，就在类型行里写 `pick: { key: '…', label: '…', from: 'tool' }`。
function flowMethodOptions() {
  var out = ['未定'];
  flowTypesOfCat('tool').forEach(function (t) { out.push(t.name); });
  return out;
}
// ---- 三种线型（2026-09-21 用户逐条点名的画法，★本批最关键的一块★）----
// 用户在画布上说的话：「主线用粗实线加箭头，方式线换个颜色不要用虚线加箭头，依据线用虚线加箭头，
//   这个箭头是从哪里指向哪里就在哪里」。三句话对应三件事：
//   ① 线宽：主线明显更粗（3px），另两种细（1.6~1.8）；② 方式线**实线 + 换颜色**（方式类的紫 #c084fc），
//      **不许虚线**（虚线是"依据"的记号，用了就分不出来）；③ 箭头**只画在被指向的那一端**。
// 数据：边上加 `kind` 字段（'seq' | 'how' | 'dep'）。老图没有这个字段 ⇒ 按两端分类**推断**（见 flowInferKind），
//   推断结果**只影响显示、绝不写回 localStorage** —— 老图必须能照原样开、拖、删，不能因为我们升级就被改写。
var FLOW_WIRES = [
  { id: 'seq', name: '主线', hint: '时间顺序：成片的段落按这条线往下走（从"开头"到"结尾"）' },
  { id: 'how', name: '方式', hint: '用这个把它做出来：工具/方式节点在下往上产出' },
  { id: 'dep', name: '依据', hint: '供给/依据：文案、分镜表、参考图、BGM 这一路' }
];
var FLOW_WIRE_STYLE = {
  seq: { w: 3, dash: '', color: '#7d8cb2' },        // 主线：粗实线
  how: { w: 1.8, dash: '', color: '#c084fc' },       // 方式：实线（换色，不虚线）
  dep: { w: 1.6, dash: '6 4', color: '#8b93a7' }     // 依据：虚线（中性灰）
};
function flowWireStyle(k) { return FLOW_WIRE_STYLE[k] || FLOW_WIRE_STYLE.dep; }
// 线型的名字（人话，用在提示语和右键菜单上）。认不出来的一律按"依据"算（跟 flowWireStyle 的兜底一致）。
function flowWireName(k) {
  for (var i = 0; i < FLOW_WIRES.length; i++) if (FLOW_WIRES[i].id === k) return FLOW_WIRES[i].name;
  return FLOW_WIRES[FLOW_WIRES.length - 1].name;
}
// 这条边现在算哪一型：**存了就以存的为准**（用户在气泡/右键里选过 = 用户说了算），没存才推断。
function flowWireKind(e, a, b) {
  return (e && FLOW_WIRE_STYLE[e.kind]) ? e.kind : flowInferKind(a, b);
}
// 老图（没有 kind 的边）怎么推断 —— 用户给的规则：到"内容"、来自"工具/方式" ⇒ how；内容→内容 ⇒ seq；其余 ⇒ dep。
// ⚠ 这是**纯显示层**的推断：不写回 localStorage（除非用户真的动手改过那一条线）。
function flowInferKind(a, b) {
  var ca = flowCatOf(flowType(a && a.type)).id, cb = flowCatOf(flowType(b && b.type)).id;
  if (cb === 'content' && (ca === 'tool' || ca === 'method')) return 'how';
  if (ca === 'content' && cb === 'content') return 'seq';
  return 'dep';
}
// 落点方位 → 线型（"方位自动判线型"那张表的唯一实现处）：
//   右口 ⇒ 主线（横向 = 时间）· 下口 ⇒ 方式（纵向在下 = 产法）· 上口 ⇒ 依据（上方 = 依据）。
//   左口用户没点名，按"主线从左边进来"算 seq（横向的入口，不是纵向）—— 这条是补的，报告里点出来了。
function flowKindFromSide(side) {
  return side === 'b' ? 'how' : (side === 't' ? 'dep' : 'seq');
}
// 箭头（★只画在指向端★）：尖端贴在被指向节点的端口锚点上、**朝节点里指**，尾巴朝线那一侧。
// 用一根自己算坐标的三角 path，不用 SVG <marker>：marker 的坐标在 jsdom 里读不出来，
//   而"箭头到底在哪一端"正是本批必须能被探针断言的东西（marker 会让这条断言变成"看代码猜"）。
function flowArrowD(p2, len, wid) {
  var dx = (p2.dx || 0), dy = (p2.dy || 0);              // 锚点法线朝外 = 线伸过来的那一侧
  // 底边落在**线的这一侧（节点外）**、尖端顶在锚点上朝节点里指 ⇒ 箭头方向 = 线的走向。
  // ★坑（2026-09-22 用户报「连线的箭头是反的」）：当初写成 -(p2.dx)，底边伸进节点里、
  //   尖端反而朝线尾 ⇒ 每根箭头都反着画。探针已加"底边与控制点同侧"的断言钉住。
  var n = Math.sqrt(dx * dx + dy * dy) || 1; dx /= n; dy /= n;
  var bx = p2.x + dx * len, by = p2.y + dy * len;        // 底边中点（在线的这一侧）
  var px = -dy, py = dx;                                 // 底边的垂直方向
  return 'M ' + p2.x + ' ' + p2.y
    + ' L ' + (bx + px * wid) + ' ' + (by + py * wid)
    + ' L ' + (bx - px * wid) + ' ' + (by - py * wid) + ' Z';
}
// ---- 图标位（2026-09-21 用户要求「网页ai的图标用官网图标」）----
// 有点的：类型表里有 `img`（官网图标，相对 renderer\ 的路径）就渲染 <img>；没有就渲染 `icon` 单字。
// 两个坑，都是"以后加图片图标时会踩的"：
//   ① render() 调得很勤（选中 / 拖动 / 探活 / 统计都会调）⇒ **不能每次都重建 <img>**，
//      否则图片被反复重载、图标一闪一闪。所以用 host.dataset.ico 记住"现在渲染的是什么"，没变就一个字都不动。
//   ② 图挂了（文件被挪走 / 路径写错）必须**退回单字**，而且要记住这次失败、不再重试 ——
//      否则每次 render 都会再拉一次坏图，还留一个空白图标位给人猜。
//      `icon` 单字就是为这一刻留的兜底，别删。
var flowIconFailed = {};
function flowIconKey(t) {
  return (t && t.img && !flowIconFailed[t.img]) ? 'img:' + t.img : 'txt:' + ((t && t.icon) || '');
}
function flowIconInto(host, t, cls) {
  if (!host) return;
  var want = flowIconKey(t);
  if (host.dataset.ico === want) return;
  host.dataset.ico = want;
  host.textContent = '';
  if (want.indexOf('img:') === 0) {
    var src = want.slice(4);
    var im = document.createElement('img');
    im.className = cls || 'flow-node-img';
    im.src = src;
    im.alt = '';                 // 装饰性图标：别让读屏念文件名
    im.draggable = false;        // 拖节点时别让浏览器变成"拖这张图"
    im.addEventListener('error', function () {
      flowIconFailed[src] = true;   // 这次 ⟳ 生命周期内不再试（⟳ 重跑本文件会清空，等于刷新后还给一次机会）
      host.dataset.ico = '';
      flowIconInto(host, t, cls);
    });
    host.appendChild(im);
  } else {
    host.textContent = (t && t.icon) || '';
  }
}
// 节点类型表（用户 2026-09-20 起一个一个加，2026-09-21 到 **15 种 / 四类**）。
// 每类几个关键字段，别的代码全靠它们分叉：
//   cat：  四分类之一（见上面的 FLOW_CATS）——只写这一个字段，界面上的四处分类呈现就自动跟上；
//   sides：这个节点的接线口开在哪几面（'lr' 左右 / 'tb' 上下 / 'lrtb' 四面）——
//          本批按"三条铁律"统一了：**内容类 'lrtb'**（左进右出=时间线、下口接方式、上口接依据）、
//          **工具/方式类 'tb'**（在下往上产出）、看板保持 'tb'（只跟下面的工作台连）。
//          ⚠ 工作台原来是四面（老用户要求"上下左右都要有连接"），本批按新铁律收成上下两面 —— 见 §五 追加那条。
//   kind： 双击这个节点会发生什么 ——
//          'file' 真实文件（摊到预览面板里改）／'url' 本机网页（摊到预览面板里操作）／
//          'app'  本机软件（直接打开，不做预览，只当流程里的一环）／
//          'webai' 顶栏那排图标背后的**免费网页版 AI 浮动窗口**（同一个登录态，不花 API token）／
//          'preset' 固定流程预设（没有文件，双击把它的步骤摊到预览面板：文字说明或一张静态小流程图）；
//   字段声明（弹框里长哪几栏、卡片副行印什么，全由类型表声明，加类型不用碰弹框代码）：
//     texts   = [{ key, label, rows, hint, value }]  多行文本；`value` = 建节点时的预设值（工具类的 duty 用它）
//     pick    = { key, label, from }                 下拉，选项**现算**（video 的 method = 所有工具节点的名字）
//     selects = [{ key, label, options, value }]     固定选项下拉（段落 / 用途 / 预览形式）；options 可以是
//                                                    '字符串' 或 { v, t }（值 + 给人看的字）
//     nums    = [{ key, label, hint }]               数字输入（起止秒；允许只填一个）
//     tpl     = { label, list:[{ name, steps, prompt }] }  内置模板下拉（选中就把 steps/prompt 填进去，之后还能手改）
//     subKeys = ['seg','secs', …]                    卡片副行印哪几个字段（'secs'/'stepCount' 是现算的复合值）
//     thumb   = 'image' | 'video'                    卡片上放真缩略图（图片=静态解码；视频=抽第一帧，有数量闸门）
// 工具节点都带"默认目标"（path 字段）：建出来就能双击用，想改再右键编辑。
//   控制台/工作台 = 本机地址；剪映/OBS = 桌面快捷方式（.lnk 走 ShellExecute，等于双击图标，
//   比直接写 exe 稳：工作目录/启动参数都按快捷方式里的来）。
// 「素材性质」两个模式值（2026-09-23 第七轮）：存盘的就是这段中文，别改字 —— 卡片副行 / 状态点 / 弹框都认它。
var FLOW_MODE_REF = '已有素材 · 参考';
var FLOW_MODE_GEN = '待生成 → 存到文件夹';
// ★「格式」下拉（2026-09-26 用户点名："所有内容节点都要有格式选择，文案默认是 md 格式，视频默认是可以录透明底流程图的格式"）★
//   格式值 → 文件扩展名：选了格式 ⇒「生成的文件名」自动补的后缀就按它（卡片副行 / 状态点会把全名写出来）。
var FLOW_FMT_EXT = { md: 'md', txt: 'txt', png: 'png', jpg: 'jpg', webp: 'webp', mp3: 'mp3', wav: 'wav', m4a: 'm4a', prores4444: 'mov', mp4: 'mp4' };
// 这个节点"生成出来会是什么后缀"：节点上选了 format 就用它；没选（老图）用类型的默认格式；再兜底类型的第一种扩展名。
function flowFmtExt(n, t) {
  var f = String((n && n.format) || '').trim();
  if (FLOW_FMT_EXT[f]) return FLOW_FMT_EXT[f];
  var fs = ((t && t.selects) || []).filter(function (x) { return x.key === 'format'; })[0];
  var dv = fs && fs.value != null ? String(fs.value) : '';
  if (FLOW_FMT_EXT[dv]) return FLOW_FMT_EXT[dv];
  return String(((t && t.exts) || [])[0] || '').replace(/^\./, '');
}
// 描述现在可以是**大文本框**（多行，2026-09-26）⇒ 卡片第二行 / Markdown 这些"一行"的地方要压成一行再显示。
function flowOneLine(s) { return String(s == null ? '' : s).replace(/[\s\u3000]+/g, ' ').trim(); }
// ★2026-09-26★ 「待生成」节点的**目标完整路径** = 存到文件夹 + 生成的文件名（按所选格式补后缀）。
//   文件名里自己带了扩展名就不重复补。返回 '' = 还没填全（这时候没什么可查的）。
//   用途：完成指示灯（见 flow 里的 checkGenDone）靠它去 stat"文件到底出来没有"。
// ★2026-09-27 用户定★ 项目文件夹继承（**写实**，不是只在内部派生）：
//   用户原话「填写项目文件夹之后，其他节点需要生成路径文件的**自动为项目文件夹**；也可以手动修改单个节点的文件夹路径」。
//   ⇒ 给「项目文件夹」填一次（或改一次）路径，就把这个路径**写进每个产物节点的「存到文件夹」字段本身**（卡片/编辑弹框里都看得见）；
//     某个节点的 dir 被手动改成**别的**路径 ⇒ 它是"自己的值"，以后项目文件夹再变也不动它。
//   为什么还要 flowDirOf：老图/手动清空的节点仍可能留空 ⇒ 内部派生兜底，保证"目标完整路径"永远算得对（见 flowGenFull）。
var FLOW_PROJ_DIR = '';                              // = 上一次同步过的项目文件夹路径（由 flowSyncProjDir 维护）
function flowProjDir() { return String(FLOW_PROJ_DIR || '').trim().replace(/[\\/]+$/, ''); }
function flowDirOf(n) {
  var d = String((n && n.dir) || '').trim().replace(/[\\/]+$/, '');
  return d || flowProjDir();
}
// 把「项目文件夹」写进各产物节点（返回 true = 真的改动了东西，调用方负责存盘）
function flowSyncProjDir(nodes, folderNode) {
  var nd = String((folderNode && folderNode.path) || '').trim().replace(/[\\/]+$/, '');
  var old = String(FLOW_PROJ_DIR || '').trim().replace(/[\\/]+$/, '');
  var changed = false;
  (nodes || []).forEach(function (n) {
    if (!n || n.dir === undefined) return;                       // 非产物节点（工具/方式/文件夹本身）不管
    var cur = String(n.dir || '').trim().replace(/[\\/]+$/, '');
    if (cur === '' && nd) { n.dir = nd; changed = true; return; } // 留空的 ⇒ 写实成项目文件夹
    if (old && cur === old && cur !== nd) { n.dir = nd; changed = true; }   // 上次跟着项目文件夹的 ⇒ 跟着变（手动改过的不动）
  });
  FLOW_PROJ_DIR = nd;
  return changed;
}
function flowGenFull(n) {
  var dir = flowDirOf(n);
  var f = String((n && n.fname) || '').trim();
  if (!dir || !f) return '';
  var ext = flowFmtExt(n, flowType(n.type));
  if (ext && !new RegExp('\\.' + ext + '$', 'i').test(f)) f += '.' + ext;
  return dir + '\\' + f;
}
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   现象段 1/2/3 那种"按文案分出来的段"是后面才加的，**不进模板**（用户原话：只保留一开始的任务流）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   ★2026-09-30 用户定★ 现象片段**按小段各一个节点**（n2a/n2b/n2c…）+ **具体物体先出参考图**（m3）都已经进模板；
//   段表里有几段就摆几个（加 ②-4 照 LAYOUT 那行加、步距照 COL）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   ★2026-09-30 用户定★ 现象片段**按小段各一个节点**（n2a/n2b/n2c…）+ **具体物体先出参考图**（m3）都已经进模板；
//   段表里有几段就摆几个（加 ②-4 照 LAYOUT 那行加、步距照 COL）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   ★2026-09-30 用户定★ 现象片段**按小段各一个节点**（n2a/n2b/n2c…）+ **具体物体先出参考图**（m3）都已经进模板；
//   段表里有几段就摆几个（加 ②-4 照 LAYOUT 那行加、步距照 COL）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   ★2026-09-30 用户定★ 现象片段**按小段各一个节点**（n2a/n2b/n2c…）+ **具体物体先出参考图**（m3）都已经进模板；
//   段表里有几段就摆几个（加 ②-4 照 LAYOUT 那行加、步距照 COL）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   ★2026-09-30 用户定★ 现象片段**按小段各一个节点**（n2a/n2b/n2c…）+ **具体物体先出参考图**（m3）都已经进模板；
//   段表里有几段就摆几个（加 ②-4 照 LAYOUT 那行加、步距照 COL）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
// ★2026-09-27 用户定★ 内置模板：「物理科普短视频」（画布工具栏那颗「▤ 物理科普短视频」按钮就用它）。
//   只含**最初的任务流**：项目文件夹 + ①文案/②现象/③原理/④成片 + 各自的工具节点 + 固定做法（m2）。
//   ★2026-09-30 用户定★ 现象片段**按小段各一个节点**（n2a/n2b/n2c…）+ **具体物体先出参考图**（m3）都已经进模板；
//   段表里有几段就摆几个（加 ②-4 照 LAYOUT 那行加、步距照 COL）。
//   路径一律留空 ⇒ 用户只要给「项目文件夹」填一次，其余节点靠 flowDirOf() 自动派生；
//   想单独改某个节点，就在那个节点里填「存到文件夹」（填了就以它为准 = 手动覆盖，见 flowGenFull 注释）。
//   注意：这份数据是从现役画布**导出**的，改模板请改这里（点一次 ⟳ 生效，不用重启 GUI）。
//   ★2026-09-27 布局（用户定）★ 第 1 行主流程横向（项目文件夹 → ①文案 → ②现象 → ③原理 → ④成片）、
//   第 2 行四个工具各自对在它服务的节点下方、第 3 行固定做法（m2）+ 方式节点（m1）、
//   右侧一列三个封面（同一 x、y 递增）。**改坐标只改 <临时目录> 的 LAYOUT 表**，
//   别手改这里（下一次跑生成器会把这一段整块覆盖）。
var FLOW_TPL_PHYSICS = {
  name: '空白画布',
  hint: '自己拖节点：想法 → 素材 → 草稿 → 产出 → 复盘',
  nodes: [],
  edges: []
};;
var FLOW_TPL_CODEVIDEO = {
  name: "代码视频",
  hint: "代码生成的短片：画面+音效本地跑（0 元 API），字幕与 BGM 交给剪映；跑哪一步哪个节点亮灯",
  nodes: [
    {"path":"","desc":"这部片子的全部产物：src / 渲染 / 声音 / 成片 / 封面 / 素材 / 记录。**双击在预览面板摊开**。⚠ 只填这一次 —— 其余节点「存到文件夹」留空就自动跟随这里。★ 根目录 `<视频工作流> 只放两样：`脚本\\`（流水线脚本，所有片子共用）与 `模板\\`（新片骨架）；**一部片子一个日期文件夹**。","id":"d1","type":"folder","name":"项目文件夹 · <项目>","x":20,"y":16},
    {"path":"","desc":"要什么样的文案：**真实、合情合理、不吹**；每句 ≤14 字（口播节奏）；**每句结尾不留标点**。写完把每句的秒数也定下来 —— 它就是②时间轴里 lines 的来源（台词合计必须等于镜头时长）。","id":"n1","type":"text","name":"① 文案 · 台词表","mode":"待生成 → 存到文件夹","format":"md","dir":"","fname":"文案","x":256,"y":16},
    {"path":"","desc":"**全片唯一真相**（JSON）：<N> 镜 · <秒>s · 镜头 t0/t1/tscale · 台词秒数 · 字幕 subs · 音效对位 sfx · 幕刻度 chapters。画面读它出帧、混音读它摆音效、字幕读它出 SRT/剪映字幕轨。**交付开关**：`meta.audio.bgm=false` 不要 BGM、`meta.audio.vo=false` 不要旁白、`meta.noSubs=true` 不烧字幕（字幕交剪映）。⚠ 台词秒数之和必须等于镜头时长（build.mjs 自检）。","id":"n2","type":"text","name":"② 时间轴 · 唯一真相","mode":"待生成 → 存到文件夹","format":"txt","dir":"","fname":"时间轴","x":492,"y":16},
    {"path":"","desc":"","id":"n3","type":"html","name":"③ 分镜代码 · <N> 镜","mode":"待生成 → 存到文件夹","format":"html","dir":"","fname":"大片","purpose":"单文件 HTML：把整条片子写成确定性页面，供无头 Edge 逐帧渲染（不录屏、可重渲、可分段）。骨架直接拷 `模板\\src\\`。","prompt":"硬要求：① `window.__DURATION_MS` + `window.__frame(tMs)`，同一个 t 必须渲染同一帧（禁 Date.now / 随机）；② `?noauto=1` 时不要自己跑 rAF；③ 坐标一律用 S.W/S.H 比例（草稿能降到 960×540 跑）；④ 底部 12% 留字幕安全区；⑤ 后处理只在半分辨率做（泛光/分级/暗角/颗粒/色散烘进\"大气层\"）。镜头 = 一个函数 `shotNN(ctx, S, PX)`，build 全量内联。","x":728,"y":16},
    {"path":"","desc":"","id":"n4","type":"video","name":"④ 出帧渲染 · N 段并行","mode":"待生成 → 存到文件夹","format":"mp4","seg":"自定义","t0":"0","t1":"<秒>","dir":"","fname":"J1","plot":"一条命令：`node 脚本\\render.mjs --proj <项目> --n 8 --detach`（按时长自动切片、各自独立 EDGE_PROFILE + 端口、脱离父进程所以会话重启也不丢）。★必须 `--jpg 95`★：4K 实测 PNG 2089ms/帧 vs JPEG 204ms/帧，而画面本身只要 193ms —— **编码器才是瓶颈**。⚠ 拼接前逐段 ffprobe 过闸门（没有 moov = 还没写完，拼了会得到\"能播、时长对、内容少一截\"的假成片）；⚠ **改完 src\\ 一定先 build 再出帧**，否则拿着旧 HTML 白渲一整轮。","x":964,"y":16},
    {"path":"","desc":"","id":"n5","type":"video","name":"⑤ 成片 · 画面 + 音效","mode":"待生成 → 存到文件夹","format":"mp4","seg":"自定义","t0":"0","t1":"<秒>","dir":"","fname":"<片名>-4K60","plot":"`node 脚本\\finish.mjs --proj <项目>`：闸门 → 拼接（-c copy）→（看 `meta.noSubs`，默认**不烧字幕**）合混音母版 → H.264 CRF19 + AAC + faststart。规格：3840×2160 · 60fps · 16:9 · <秒>s。**交付形态**：只要**画面 + 音效**；字幕与 BGM 都由剪映做。","x":1200,"y":16},
    {"path":"","desc":"","id":"n6","type":"video","name":"⑥ 剪映草稿","mode":"待生成 → 存到文件夹","format":"mp4","dir":"","fname":"剪映草稿","plot":"`node 脚本\\剪映草稿.mjs --proj <项目> [--go]`：把成片塞进主画面轨 + 按时间轴 subs 铺一条**字幕轨**（新青年体 / 字号 9 / `transform_y=-0.75` 即界面 y-900 / 默认描边），**不带 BGM 轨、不带配音轨**。铁律：先 dry_run 看清单（`成片\\_剪映清单.json`），确认无误再加 `--go`；发布后在剪映里刷新或重开才看得到草稿。","x":1436,"y":16},
    {"path":"","desc":"`node 脚本\\covers.mjs --proj <项目>`：16:9（2560×1440）/ 4:3（2304×1728）/ 3:4（1728×2304），标题《<片名>》+ 署名。★底图必须从**无字幕母版**（`渲染\\合并.mp4`）抽帧★ —— 从成片抽会把画面里的字带进封面。","id":"n7","type":"image","name":"⑦ 封面 · 三比例","mode":"待生成 → 存到文件夹","format":"png","use":"封面","dir":"","fname":"封面-16-9-成品","x":1672,"y":16},
    {"path":"","desc":"","id":"m1","type":"preset","name":"代码视频配方（一条命令链）","steps":"① node 脚本\\新建短片.mjs <项目名>     从 模板\\ 生成骨架 + 标准目录 + 时间轴\n② 改两个地方：<项目>\\时间轴.json 与 <项目>\\src\\（每镜一个 shotNN）\n③ node 脚本\\build.mjs --proj <项目>      自检 + 内联成 渲染\\大片.html\n④ node 脚本\\bench.mjs <html> <秒> 6 3840 2160   先量成本\n⑤ node 脚本\\sfx.mjs --proj <项目>        26 条程序化音效\n⑥ node 脚本\\mix.mjs --proj <项目>        混音母版 + 成片\\字幕.srt\n⑦ node 脚本\\render.mjs --proj <项目> --n 8 --detach   出帧（一条命令）\n⑧ node 脚本\\finish.mjs --proj <项目>     闸门 → 拼接 → 合音\n⑨ node 脚本\\剪映草稿.mjs --proj <项目> --go   出剪映草稿（字幕轨铺好）\n⑩ node 脚本\\covers.mjs --proj <项目>     三比例封面","prompt":"「代码视频」这条流水线的固定配方：**画面与音效由代码/本机生成，0 元 API；字幕与 BGM 交给剪映**。三条纪律：① 出帧必须 JPEG；② 后处理只在半分辨率；③ 时间轴是唯一真相（画面/声音/字幕三处都读它）。只重渲受影响的镜头（`--t0`）；**跑哪一步，画布上那个节点就会呼吸亮灯**。","x":20,"y":448},
    {"path":"","desc":"","id":"t1","type":"webai-deepseek","name":"网页版 AI（选题/文案 · 可选）","duty":"可选：把选题、文案初稿外包给免费网页版 AI（豆包/通义/DeepSeek/智谱/Kimi，0 元 API）。用户要求\"全由会话把关\"时就不用它 —— 线路留在图上是给以后的片子用的。","x":256,"y":232},
    {"path":"","desc":"`node 脚本\\sfx.mjs --proj <项目>`：正弦/噪声/包络现场合成（打字·心跳·whoosh·riser·impact·glitch·修复铃·数据扫频·机械嗡鸣·风扇…），**零采样零版权**。","id":"a1","type":"audio","name":"音效 · 26 条（全程序化）","mode":"待生成 → 存到文件夹","format":"wav","use":"音效","dir":"","fname":"sfx","x":20,"y":664},
    {"path":"","desc":"`node 脚本\\mix.mjs --proj <项目>`：按时间轴把音效逐条摆位（cue 是\"镜头内部毫秒\" ⇒ 要除以 tscale）+ 空间混响 + loudnorm 到 -14 LUFS。看时间轴开关：`bgm=false` 不做 BGM、`vo=false` 不做旁白 ⇒ **只出画面 + 音效**；同时另存 `成片\\字幕.srt` 给剪映导入。⚠ 配乐短于成片会 undefined→NaN 把整条母版变静音。","id":"a2","type":"audio","name":"混音母版（对位 + 混响）","mode":"待生成 → 存到文件夹","format":"wav","use":"音效","dir":"","fname":"混音母版","x":256,"y":664},
    {"path":"","desc":"**这一条不在这里生成** —— 按用户规矩：BGM 在剪映里**另起一条、用现成素材**（不自己合成），按内容挑。节点留在图上是让流程完整可见。","id":"a3","type":"audio","name":"BGM（剪映里加）","mode":"","format":"mp3","use":"BGM","dir":"","fname":"BGM","x":492,"y":664},
    {"path":"","desc":"**这一条也不在这里生成** —— 在剪映里用「朗读」生成（音色：真人新闻主播）。MCP 与 pyJianYingDraft 都没有 TTS 能力，这一步必须在剪映里点一次。","id":"a4","type":"audio","name":"配音（剪映朗读）","mode":"","format":"mp3","use":"配音","dir":"","fname":"配音","x":728,"y":664},
    {"path":"","desc":"由 ⑥ 剪映草稿脚本按时间轴 `subs` 铺成剪映的**字幕轨**（可改、可删、可重排）：新青年体 / 字号 9 / x0 y-0.75（＝界面 y-900）/ 默认描边。另有一份 `成片\\字幕.srt` 可直接导入剪映。**每句结尾不留标点**（生成时已 trimEnd）。","id":"s1","type":"text","name":"字幕（剪映字幕轨）","mode":"待生成 → 存到文件夹","format":"txt","dir":"","fname":"字幕","x":964,"y":664}
  ],
  edges: [
    {"id":"e1","from":"n1","to":"n2","kind":"seq"},
    {"id":"e2","from":"n2","to":"n3","kind":"seq"},
    {"id":"e3","from":"n3","to":"n4","kind":"seq"},
    {"id":"e4","from":"n4","to":"n5","kind":"seq"},
    {"id":"e5","from":"n5","to":"n6","kind":"seq"},
    {"id":"e6","from":"n5","to":"n7","kind":"seq"},
    {"id":"e7","from":"m1","to":"n2","kind":"how"},
    {"id":"e8","from":"m1","to":"n3","kind":"how"},
    {"id":"e9","from":"m1","to":"n4","kind":"how"},
    {"id":"e10","from":"m1","to":"n5","kind":"how"},
    {"id":"e11","from":"m1","to":"n6","kind":"how"},
    {"id":"e12","from":"m1","to":"n7","kind":"how"},
    {"id":"e13","from":"t1","to":"n1","kind":"how"},
    {"id":"e14","from":"a1","to":"a2","kind":"seq"},
    {"id":"e15","from":"a2","to":"n5","kind":"dep"},
    {"id":"e16","from":"a3","to":"n6","kind":"dep"},
    {"id":"e17","from":"a4","to":"n6","kind":"dep"},
    {"id":"e18","from":"s1","to":"n6","kind":"dep"},
    {"id":"e19","from":"d1","to":"n1","kind":"dep"},
    {"id":"e20","from":"d1","to":"n2","kind":"dep"},
    {"id":"e21","from":"d1","to":"n5","kind":"dep"},
    {"id":"e22","from":"d1","to":"n6","kind":"dep"}
  ]
};
var FLOW_TYPES = [
  {
  },

  {
    id: 'text', name: '文案', icon: '✎', color: '#4f8cff', cat: 'content',
    kind: 'file', sides: 'lrtb',
    exts: ['.md', '.txt', '.srt', '.csv'],
    newName: '文案',
    pathLabel: '路径', pathHint: '<视频工作流>',
    // ★描述就是"要求"那一栏（2026-09-26 用户点名："文案节点的描述窗口大一点，这个描述就是需要什么样的文案，我填写要求，比如 500 字的啥啥啥"）★
    //   ⇒ 内容节点的「描述」改成**大文本框**（`descRows` / `descHint`）：写"要 500 字、讲什么、什么口吻"正合适。
    descRows: 5,
    descHint: '需要什么样的文案？例：500 字，讲我为什么开始做视频工作流，口语化，结尾留个钩子',
    // ★素材性质 + 生成文件名 + 存到文件夹（2026-09-23 用户拍板 + 第十一轮修正）：
    //   mode 是第一栏（老图没有 ⇒ 当空串 ⇒ 卡片零变化）；「生成的文件名 + 存到文件夹」只在 mode=待生成时显示
    //   （第十一轮用户原话"待生成也要有个选择文件夹，参考素材是选择具体文件"⇒ 待生成 = fname+dir，
    //   参考素材 = 路径（选具体文件），两边互不显示）。
    // ★格式（2026-09-26 用户点名："所有内容节点都要有格式选择，文案默认是 md 格式"）★
    //   ⇒ 文案默认 md，也可以 txt（选中的格式决定「生成的文件名」自动补什么后缀）。
    selects: [{ key: 'mode', label: '素材性质', options: ['', FLOW_MODE_REF, FLOW_MODE_GEN] },
      { key: 'format', label: '格式', options: ['md', 'txt'], value: 'md' }],
    dirs: [
      { key: 'fname', label: '生成的文件名', hint: '例：小猫成片（不带扩展名，自动按所选「格式」补后缀）' },
      { key: 'dir', label: '存到文件夹', hint: '例：<视频工作流> 📁 选）' }
    ],
    subKeys: ['genDir'],
    note: '路径写真实文件（.md 为主，也可以 .txt）：填好后双击这个节点，内容就摊在预览面板里改、直接存盘。'
      + '口开在四面：右出主线、左入主线、下口接方式、上口接依据。',
    tip: '一个 .md / .txt 文件：双击在预览面板里摊开并直接改'
  },
  {
    id: 'video', name: '视频', icon: '🎬', color: '#ff7ab6', cat: 'content',
    kind: 'file', sides: 'lrtb',
    exts: ['.mp4', '.mov', '.mkv', '.webm', '.avi'],
    newName: '视频',
    pathLabel: '路径', pathHint: '<视频工作流>',
    // ★「用什么方式生成」不再是一栏（2026-09-26 用户点名改）★
    //   用户原话：「内容节点的视频节点为啥点击编辑会有'用什么方式生成'？那个是靠连线得到的」。
    //   ⇒ 方式**只认连线**：把工具节点用方式线（how）连到这一段上，卡片和导出就显示「→ 用 <工具>」。
    //   原来那个 method 下拉是**同一件事说两遍**（既选了工具 A、线又连到工具 B 时该算谁？）—— 已删。
    //   老图里存着的 method 字段不再被读、也不再被写（**不主动清**，免得动用户的数据）。
    //   段落 + 起止秒 = 这一段在成片里的位置（"顺序不靠眼睛数位置"：卡片角标 + 导出里的 ①②③ 都由它定）。
    // ★视频节点不要那个一行的「描述」（2026-09-26 用户点名："视频节点也是一样，只需要描述，描述窗口大一点
    //   然后标注一下情节提示词" ⇒ 用户选了"只留一个大框，标签就叫「情节 / 提示词」"）★
    //   ⇒ `noDesc: true`：编辑框里不再出现「描述」那一行（**字段本身还在**，卡片第二行仍用它的值，值不丢）。
    noDesc: true,
    //   「情节 / 提示词」就是那个唯一的**大框**（rows 4 → 7）：写具体情节提示词用。
    texts: [{ key: 'plot', label: '情节 / 提示词', rows: 7, hint: '这一段具体怎么拍/生成什么（例：冰块掉进玻璃杯后浮起来，特写，浅色台面，明亮自然光）。⚠ 四条纪律：① AI 画面里**不许有自带字幕/文字**（字幕一律剪映后期加）② 只要画面，**不要 BGM**（音效可以）③ **不许出现真人**（不要真人的手/真人脸/真实人物，需要人、手时用**动漫（二次元）形象**）④ **风格按内容定**：抽象概念（光/声/电/磁/波）走**科技感/特效感**，具体实物（冰块/水/沉浮）走**真实感/物理感**' },
      // ★2026-09-26★ 用户点名："每有一个视频片段就要有这个节点，这个节点下面对应相应的 AI 提示词文案
      //   以及对应的文案（也就是字幕和配音 —— 剪映操作，AI 画面里不能有自带字幕）" ⇒ 视频节点多这一栏：
      //   它就是该段的字幕与配音文本（剪映照它上字幕、配 TTS）；一行一段、和口播稿逐句对上。
      { key: 'line', label: '本段口播 / 字幕', rows: 3, hint: '这一段对应的解说词（剪映照它上字幕 + TTS 配音；画面提示词里要写明"不要任何文字/字幕"）' }],
    selects: [{ key: 'mode', label: '素材性质', options: ['', FLOW_MODE_REF, FLOW_MODE_GEN] },
      { key: 'seg', label: '段落', options: ['', '开头', '前半段', '后半段', '结尾', '自定义'] },
      // ★格式（2026-09-26 用户点名：所有内容节点都要有格式选择，视频默认=能录透明底流程图的格式）★
      //   prores4444 = MOV · ProRes 4444（带 alpha 的透明底，透明流程图流水线就是它，见技能 transparent-flow-video）；
      //   mp4 = 普通成片（不透明）。默认 prores4444。
      { key: 'format', label: '格式', options: [{ v: 'prores4444', t: 'MOV · ProRes 4444（透明底流程图）' }, { v: 'mp4', t: 'MP4（普通成片）' }], value: 'prores4444' }],
    dirs: [
      { key: 'fname', label: '生成的文件名', hint: '例：小猫成片（不带扩展名，自动按所选「格式」补后缀）' },
      { key: 'dir', label: '存到文件夹', hint: '例：<视频工作流> 📁 选）' }
    ],
    nums: [{ key: 't0', label: '起始秒', hint: '例：5' }, { key: 't1', label: '结束秒', hint: '例：15' }],
    subKeys: ['seg', 'secs', 'genDir'],
    thumb: 'video',   // ★卡片上抽第一帧当缩略图★（真要解码，所以有数量闸门：FLOW_VIDEO_THUMB_MAX）
    note: '成片文件（.mp4/.mov/.mkv/.webm/.avi）：双击在预览面板里直接放。'
      + '另几栏是给 AI 看的 —— 「段落 + 起止秒」定它在成片时间线上的位置、「情节」说明这一段要什么样；'
      + '**用什么做？把工具节点用「方式线」连到它身上**（卡片上会显示「→ 用 豆包」）。',
    tip: '成片：双击在预览面板里播放；「段落 / 起止秒 / 情节」是给 AI 会话看的；**方式看连线**（谁连到它）'
  },
  {
    id: 'image', name: '图片', icon: '🖼', color: '#2dd4bf', cat: 'content',
    kind: 'file', sides: 'lrtb',
    exts: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
    newName: '图片',
    pathLabel: '路径', pathHint: '<视频工作流>',
    // ★图片节点（2026-09-26 用户点名："图片节点也有有个参考或者是待生成，然后描述窗口大一点写具体生成的要求，
    //   **不需要备注窗口了**"）★ ⇒ ①「备注」那一栏**删掉**（`texts` 整个去掉、subKeys 里的 `note` 也去掉）；
    //   ②「描述」升级成大文本框（`descRows`）= 写"具体生成的要求"（例：白色背景、一只橘猫、16:9、留出标题区）。
    descRows: 5,
    descHint: '要生成什么样的图？例：16:9 白色背景，一只橘猫趴在键盘上，画面右上角留出标题位置',
    selects: [{ key: 'mode', label: '素材性质', options: ['', FLOW_MODE_REF, FLOW_MODE_GEN] },
      { key: 'use', label: '用途', options: ['', '参考图', '生成结果', '封面'] },
      { key: 'format', label: '格式', options: ['png', 'jpg', 'webp'], value: 'png' }],
    dirs: [
      { key: 'fname', label: '生成的文件名', hint: '例：封面主图（不带扩展名，自动按格式补 .png/.jpg/.webp）' },
      { key: 'dir', label: '存到文件夹', hint: '例：<视频工作流> 📁 选）' }
    ],
    subKeys: ['use', 'genDir'],
    thumb: 'image',   // ★卡片上显示真缩略图★（读不到文件就退回图标，见 updateThumb）
    note: '图片文件（.png/.jpg/.jpeg/.webp/.gif）：双击在预览面板里看大图；卡片上直接显示缩略图。'
      + '「描述」就是**具体生成的要求**（写清要什么样的图）；「用途」那栏是给 AI 看的 —— 这张图是参考图、生成结果还是封面；'
      + '「格式」定生成出来是 .png/.jpg/.webp（待生成时按它补后缀）。',
    tip: '一张图：双击在预览面板里看；卡片上带缩略图；「描述」= 生成要求、「用途」= 参考图/生成结果/封面'
  },
  {
    id: 'audio', name: '音频', icon: '🎙', color: '#f0a35e', cat: 'content',
    kind: 'file', sides: 'lrtb',
    exts: ['.mp3', '.wav', '.m4a', '.flac', '.aac'],
    newName: '音频',
    pathLabel: '路径', pathHint: '<视频工作流>',
    // ★（2026-09-26）内容节点统一：描述 = 大文本框（说清"要什么样的"）+ 格式下拉★
    descRows: 4,
    descHint: '要什么样的音频？例：30 秒轻快电子 BGM，不要鼓点，垫在口播下面',
    selects: [{ key: 'mode', label: '素材性质', options: ['', FLOW_MODE_REF, FLOW_MODE_GEN] },
      { key: 'use', label: '用途', options: ['', '配音', 'BGM', '音效'] },
      { key: 'format', label: '格式', options: ['mp3', 'wav', 'm4a'], value: 'mp3' }],
    dirs: [
      { key: 'fname', label: '生成的文件名', hint: '例：开场BGM（不带扩展名，自动按格式补 .mp3/.wav/.m4a）' },
      { key: 'dir', label: '存到文件夹', hint: '例：<视频工作流> 📁 选）' }
    ],
    texts: [
      { key: 'source', label: '谁念 / 来源', rows: 2, hint: '配音写"我的声音"/"TTS"；BGM/音效写来源（曲名 / 素材站 / 豆包生成）' },
      { key: 'note', label: '备注', rows: 2, hint: '还有啥要交代的（例：垫在 5-15s 那段下面，音量 -12dB）' }
    ],
    subKeys: ['use', 'source', 'genDir'],
    note: '音频文件（.mp3/.wav/.m4a/.flac/.aac）：双击在预览面板里播放、摊开。'
      + '⚠ **字幕不单独建类型**（用户定的：字幕默认归剪映）—— 剪映那个工具节点的「默认干什么」里写清了。',
    tip: '一段音频（配音 / BGM / 音效）：双击在预览面板里播放；字幕不建类型，默认归剪映'
  },
  {
    id: 'html', name: 'HTML', icon: '</>', color: '#c084fc', cat: 'method',
    kind: 'file', sides: 'tb',
    exts: ['.html', '.htm'],
    newName: 'HTML',
    pathLabel: '路径', pathHint: '<视频工作流>',
    // ★2026-09-26 用户点名：方式节点也要「素材性质（已有素材·参考 / 待生成）」+ 待生成时填「生成的文件名 / 存到文件夹」★
    //   为什么：这份 HTML 常常是**要 AI 现做一份**（待生成），而不是手头已有一份（参考）；
    //   用内容节点同一套语义 ⇒ 状态点「◎ 待生成 → 存到 …」、卡片副行、Markdown、📁 选文件夹按钮**全是白拿的**
    //   （那些代码一律按 `mode` / `t.dirs` 泛型走，没有按 `cat` 拦过 —— 加类型只写类型行）。
    selects: [{ key: 'mode', label: '素材性质', options: ['', FLOW_MODE_REF, FLOW_MODE_GEN] }],
    dirs: [
      { key: 'fname', label: '生成的文件名', hint: '例：流程图模板（不带扩展名，自动按类型补）' },
      { key: 'dir', label: '存到文件夹', hint: '例：<视频工作流> 📁 选）' }
    ],
    subKeys: ['genDir'],
    // ★语义（用户 2026-09-21 拍板）★ **HTML 是"怎么做"（方式），不是产出物** ⇒ 本批从内容类挪到方式类。
    //   这个节点连上谁，就是在告诉那个工具/会话：**用这份 HTML、按这段指令去做这件事**。
    // ★图标从 🧩 换成 `</>`★：🧩 撞了顶栏那个「插件」按钮（`renderer\index.html` 里 `#btn-plugins` 就是 🧩），
    //   图上和顶栏两个地方同一个图标、含义还不一样。`</>` 三个字符确实比 emoji 宽（12px 字号下约 21px vs 13px），
    //   但卡片头是 flex 行、标题自带省略号，挤掉的是标题的几个像素，不会溢出也不会换行 ⇒ 就用它（选型见报告）。
    texts: [
      { key: 'purpose', label: '要做什么', rows: 3, hint: '例：用 html 生成背景透明的流程图视频' },
      { key: 'prompt', label: '指令模板', rows: 4, hint: '给会话照做的那段话（复制给 AI 会话，让它按这个做）' }
    ],
    note: '网页文件（.html/.htm）：双击在预览面板里看（HTML 自带「👁 看效果 / ✎ 编辑源码」互切，不用另配）。'
      + '「素材性质」两选：**手头已有一份 = 已有素材 · 参考**（填路径，双击就能预览）；'
      + '**要 AI 现做一份 = 待生成 → 存到文件夹**（填生成的文件名 + 存到文件夹，生成完把路径填上照样双击预览）。'
      + '★HTML 是"方式"不是产出物★：「要做什么 + 指令模板」两栏是给 AI 看的 —— 这个节点连上谁，'
      + '就是在告诉那个工具/会话：用这份 HTML、按这段指令去做这件事。',
    tip: '一份 HTML（方式节点）：双击在预览面板里看效果或改源码；「要做什么 + 指令模板」是给 AI 会话照做的；'
      + '「素材性质」分参考（已有这份）与待生成（要 AI 现做，填文件名 + 文件夹）'
  },
  {
    id: 'preset', name: '固定流程预设', icon: '📋', color: '#a78bfa', cat: 'method',
    kind: 'preset', sides: 'tb',
    newName: '固定流程预设',
    // ★这个节点没有文件、也没有地址★：它的内容就是"一套固定做法"（步骤清单 + 指令模板），
    //   双击 = 把这份做法摊到预览面板（两种形式，见 tpl/preview 两栏）。
    texts: [
      { key: 'steps', label: '步骤清单（一行一步）', rows: 5, hint: '一行一步，例：\nHTML 模板\nEdge 无头逐帧导 α PNG\nffmpeg 合成 ProRes 4444' },
      { key: 'prompt', label: '指令模板', rows: 5, hint: '给会话照做的那段话（导出的 Markdown 里「## 指令」那一节就是它）' }
    ],
    // `ui:true` = 这一栏只是给人挑"怎么看"的，不是做法本身 ⇒ 不进卡片副行、也不进导出的 Markdown
    selects: [{ key: 'preview', label: '预览形式', ui: true, options: [{ v: 'text', t: '文字说明（默认）' }, { v: 'canvas', t: '流程图小图' }], value: 'text' }],
    // 内置模板：选中就把 steps/prompt 填进上面两栏（之后照样能手改）。
    // 为什么写死在这里而不是另存一个文件：模板要跟类型一起 ⟳ 热更，写文件就得引 IPC / 加读写路径，不划算。
    tpl: {
      label: '内置模板', hint: '选一个模板先把步骤和指令填好，再按自己的情况改',
      list: [
        {
          name: '① 透明流程图流水线（对得上技能 transparent-flow-video）',
          steps: '写 HTML 模板（16:9 流程图）\nEdge 无头 + CDP 逐帧导出带 alpha 的 PNG\nffmpeg 合成 ProRes 4444（透明背景）\n同时出一份预览 MP4',
          prompt: '用「透明流程图流水线」做：先写 HTML 版流程图，再用 Edge 无头 + CDP 逐帧导出带 alpha 的 PNG，'
            + '最后用 ffmpeg 合成 ProRes 4444（透明背景），并另出一份预览 MP4。技能：transparent-flow-video。'
        },
        {
          name: '② OBS 录屏成段（网页里的东西录下来当一段）',
          steps: 'DeepSeek 网页版出代码\n生成 HTML\n打开页面\nOBS 录屏\n得到这一段视频\n最后拼接',
          prompt: '这一段用录屏做：先让 DeepSeek 网页版写代码 → 生成 HTML → 打开页面 → 用 OBS 录屏 → 得到这一段视频；'
            + '所有段落最后用剪映拼接、加字幕。'
        }
      ]
    },
    subKeys: ['stepCount'],
    note: '固定流程预设（方式节点）：把"这一套固定做法"存成一个节点 —— 步骤清单 + 指令模板。'
      + '双击就把这份做法摊到预览面板（「预览形式」选文字说明或流程图小图）。'
      + '⚠ 预览那张小图是**只读的示意图**，不是可编辑画布（要改就右键编辑这个节点的步骤）。',
    tip: '一套固定做法（步骤清单 + 指令模板）：双击摊到预览面板看；导出的 Markdown 里「## 指令」就是它'
  },
  {
    id: 'cui-console', name: 'ComfyUI 控制台', icon: '🖥', color: '#e5b355', cat: 'board',
    kind: 'url', sides: 'tb',
    url: 'http://127.0.0.1:8189/', probe: { host: '127.0.0.1', port: 8189 },
    newName: 'ComfyUI 控制台',
    pathLabel: '地址', pathHint: 'http://127.0.0.1:8189/',
    note: '这个是"看状态用"的工具节点：双击在预览面板里打开控制台；口开在上下，一般只跟下面的工作台连。',
    tip: '看控制台状态：双击在预览面板里打开；口开在上下，一般只跟工作台连'
  },
  {
    id: 'cui-desk', name: 'ComfyUI 工作台', icon: '⚙', color: '#34c98f', cat: 'tool',
    kind: 'url', sides: 'tb',
    url: 'http://127.0.0.1:8188/', probe: { host: '127.0.0.1', port: 8188 },
    newName: 'ComfyUI 工作台',
    pathLabel: '地址', pathHint: 'http://127.0.0.1:8188/',
    // 「默认干什么」= 工具类的公共字段 duty（建节点时按这里的 value 预设好，右键编辑能改）。
    //   为什么要有它：会话拿到导出的 Markdown 时，光看"剪映"三个字还得猜这一步拿它干什么；
    //   写清"拼接 + 自动字幕"它就能直接照做（字幕不建类型，就是在这里交代的）。
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '生成（跑工作流出视频片段）', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '干活的主体：双击在预览面板里打开工作台（在预览面板里就能跑工作流）。'
      + '口开在上下两面（在下往上产出 = 方式线）；第三行的点是它的状态 —— 绿点=在跑，红点=没运作。',
    tip: '干活的主体：双击在预览面板里打开工作台；绿点=在跑 / 红点=没运作；口在上下面（往上产出）'
  },
  {
    id: 'jianying', name: '剪映', icon: '✂', color: '#ef5d6d', cat: 'tool',
    kind: 'app', sides: 'tb',
    path: '<桌面>\\剪映专业版.lnk',
    newName: '剪映',
    pathLabel: '程序', pathHint: '<桌面>\\剪映专业版.lnk',
    texts: [{ key: 'duty', label: '默认干什么', rows: 4, value: '拼接（按①的分段表顺序和秒数）+ 字幕 + 配音 + BGM + 导出 4:3\n字幕：新青年体 · 字号 9 · 位置 x0 / y-1200 · 默认描边\nAI 片段一律不带 BGM（可带音效）；BGM 另起一条、按内容挑\n配音：剪映「朗读」（TTS）', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '剪辑软件：双击直接打开剪映（不做预览，只当流程里的一环）。填桌面快捷方式（.lnk）最稳。'
      + '★字幕默认归它：用户定的"字幕不建类型"，所以自动字幕写在这个节点的「默认干什么」里。'
      + '★2026-09-27 用户定的**物理科普短视频默认样式**（就是这个默认值）：字幕新青年体/字号 9/位置 x0,y-1200/默认描边；'
      + 'AI 生成的画面片段一律**不带 BGM**（允许带音效），BGM 单独一条并按内容选；配音走剪映朗读。',
    tip: '剪辑软件：双击直接打开剪映；默认干"拼接 + 字幕（新青年体 9 号 x0 y-1200 描边）+ 配音 + BGM"'
  },
  {
    id: 'obs', name: 'OBS 录屏', icon: '⏺', color: '#8b93a7', cat: 'tool',
    kind: 'app', sides: 'tb',
    path: '<桌面>\\OBS Studio.lnk',
    newName: 'OBS 录屏',
    pathLabel: '程序', pathHint: '<桌面>\\OBS Studio.lnk',
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '录屏（把网页/操作录成一段视频）', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '录屏工具：双击直接打开 OBS（不做预览）。填桌面快捷方式（.lnk）最稳。',
    tip: '录屏工具：双击直接打开 OBS；默认干"把网页/操作录成一段视频"'
  },
  // ---- 5 个「网页版 AI」节点（都属于工具节点 cat:'tool'）----
  // 它们双击 = 打开**顶栏那排图标背后的同一个浮动窗口**（同一个站点、同一份 webview 分区 ⇒ 同一个登录态，
  // 也**不花 API token**）。画布这层只是把入口搬进图里，让人一眼看出"这一步用哪个免费网站做"。
  // ⚠ webaiKey **必须和本文件上面 WEB_AI 表里的 key 一字不差**（那边认 key 不认名字）——
  //   对不上时双击会在画布上直接说"没找到这个站点"，不会静默失败。
  // ⚠ 它们**没有真实文件路径**：不给文件状态点（第三行写"双击打开"），弹框里也没有第三个字段。
  //
  // ★这 5 个用**官网图标**（2026-09-21 用户要求「网页ai的图标用官网图标」）★：
  //   `img` = 图标文件相对 `renderer\` 的路径（`scripts\fetch-webai-icons.mjs` 从各家官网抓的 favicon，
  //   180×180 PNG，和顶栏那排图标**是同一份文件**，别拷贝、别改 `renderer\assets\webai\` 里的文件）；
  //   `icon` 单字**保留当兜底**：图片挂了（文件被挪走/路径写错）时 onerror 退回单字，不会留一个破图标位。
  //   其它类型继续用 emoji 单字：文案 ✎ / 视频 🎬 / 图片 🖼 / 音频 🎙 / 控制台 🖥 / 工作台 ⚙ / 剪映 ✂ / OBS ⏺ /
  //   固定流程预设 📋；**HTML 单独说一句**：本批把它的图标从 🧩 换成 `</>`（见那条里的注释）。
  {
    id: 'webai-doubao', name: '豆包', icon: '豆', img: 'assets/webai/doubao.png', color: '#3b82f6', cat: 'tool',
    kind: 'webai', sides: 'tb', webaiKey: 'doubao',
    newName: '豆包',
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '按站点强项：生图 / 生视频 / 写文案', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '双击打开顶栏那个同款免费网页版窗口（同一个登录态、不花 API token）：豆包擅长生图/生视频/写文案。'
      + '这个节点连到内容节点上，就是在告诉 AI 会话：这一步用豆包做。',
    tip: '免费网页版豆包（顶栏同款窗口，同一个登录态、不花 API token）：双击打开'
  },
  {
    id: 'webai-deepseek', name: 'DeepSeek', icon: '鲸', img: 'assets/webai/deepseek.png', color: '#4d6bfe', cat: 'tool',
    kind: 'webai', sides: 'tb', webaiKey: 'deepseek',
    newName: 'DeepSeek',
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '按站点强项：写代码 / 推理', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '双击打开顶栏那个同款免费网页版窗口（同一个登录态、不花 API token）：写代码/推理用它。'
      + '⚠ 这一站是"点开才加载"（不预热）⇒ **第一次点开会现加载几秒，这是正常的**。',
    tip: '免费网页版 DeepSeek（顶栏同款窗口，同一个登录态、不花 API token）：双击打开；第一次是现加载，慢几秒正常'
  },
  {
    id: 'webai-tongyi', name: '通义千问', icon: '通', img: 'assets/webai/tongyi.png', color: '#7c5cff', cat: 'tool',
    kind: 'webai', sides: 'tb', webaiKey: 'tongyi',
    newName: '通义千问',
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '按站点强项：写代码 / 长文', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '双击打开顶栏那个同款免费网页版窗口（同一个登录态、不花 API token）：长文/代码都能顶。'
      + '这个节点连到内容节点上，就是在告诉 AI 会话：这一步用通义做。',
    tip: '免费网页版通义千问（顶栏同款窗口，同一个登录态、不花 API token）：双击打开'
  },
  {
    id: 'webai-chatglm', name: '智谱清言', icon: '智', img: 'assets/webai/chatglm.png', color: '#2f6fed', cat: 'tool',
    kind: 'webai', sides: 'tb', webaiKey: 'chatglm',
    newName: '智谱清言',
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '按站点强项：代码 / 文档分析', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    note: '双击打开顶栏那个同款免费网页版窗口（同一个登录态、不花 API token）：代码/文档分析用它。'
      + '这个节点连到内容节点上，就是在告诉 AI 会话：这一步用智谱做。',
    tip: '免费网页版智谱清言（顶栏同款窗口，同一个登录态、不花 API token）：双击打开'
  },
  {
    id: 'webai-kimi', name: 'Kimi', icon: 'K', img: 'assets/webai/kimi.png', color: '#c3cad8', cat: 'tool',
    kind: 'webai', sides: 'tb', webaiKey: 'kimi',
    newName: 'Kimi',
    texts: [{ key: 'duty', label: '默认干什么', rows: 2, value: '按站点强项：长文 / 资料整理', hint: '这一步拿它干什么（会写进导出的 Markdown）' }],
    subKeys: ['duty'],
    // Kimi 的品牌色是黑，深色底上看不见 ⇒ 这条用浅石板灰（用户允许"自己挑一个深色底上能看清的"）
    note: '双击打开顶栏那个同款免费网页版窗口（同一个登录态、不花 API token）：长文/资料整理用它。'
      + '这个节点连到内容节点上，就是在告诉 AI 会话：这一步用 Kimi 做。',
    tip: '免费网页版 Kimi（顶栏同款窗口，同一个登录态、不花 API token）：双击打开'
  },
  // ★2026-09-26★ 「项目文件夹」（用户点名：加一个文件夹节点叫项目文件夹、双击打开所在文件夹；
  //   "一般情况下跑一整个工作流都在一个文件夹，方便任务查看以及继续"）。归类 = 位置节点（FLOW_CATS 的 place）。
  //   端口开在**上下**：它不参加主线时序（别跟 seq 混在一起），往下连到产物节点 = "这些东西都在这个文件夹里"。
  {
    id: 'folder', name: '项目文件夹', icon: '📁', color: '#e0b341', cat: 'place',
    kind: 'dir', sides: 'tb',
    newName: '项目文件夹',
    pathLabel: '文件夹路径', pathHint: '<资料库>',
    descRows: 3,
    descHint: '这个文件夹是干什么的？例：本项目全部产物都放这儿（口播稿 / 现象段 / 原理段 / 成片）',
    subKeys: ['desc'],
    note: '**双击 = 在预览面板里摊开这个文件夹**（图片/视频直接带缩略图，双击其中一个就在面板里看/播；'
      + '面板顶部还有「📂 用资源管理器打开」）。一条工作流从素材到成片都放同一个文件夹 ⇒ 下次接着干、查进度都只认这一个地方。'
      + '★**填了它就够了**：所有产物节点的「存到文件夹」会**自动跟随**这个文件夹（`flowSyncProjDir`，渲染时自动写入并存盘）；某个节点想放别处就单独改它的路径，改过的不再跟随。'
      + '口开在上下（不参加主线时序）：往下连到各个产物节点，表示"这些东西都在这个文件夹里"。',
    tip: '一个项目文件夹：双击在预览面板里摊开（里面的图片/视频可直接看/播）；一条工作流的全部产物都放里面'
  }
];
function flowType(id) {
  for (var i = 0; i < FLOW_TYPES.length; i++) if (FLOW_TYPES[i].id === id) return FLOW_TYPES[i];
  return FLOW_TYPES[0];
}
// 这个类开在哪儿几个面（顺序固定 l→r→t→b，画 DOM 和热点高亮都按这个顺序）
function flowSides(t) {
  var s = String((t && t.sides) || 'lr'), out = [];
  if (s.indexOf('l') >= 0) out.push('l');
  if (s.indexOf('r') >= 0) out.push('r');
  if (s.indexOf('t') >= 0) out.push('t');
  if (s.indexOf('b') >= 0) out.push('b');
  return out.length ? out : ['l', 'r'];
}
function flowClampN(v, a, b) { return v < a ? a : (v > b ? b : v); }
// 路径有没有写全（必须带盘符或 UNC，否则写了也打不开）
function flowPathOk(p) {
  var s = String(p || '').trim();
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s);
}
// 本机地址有没有写全（工具节点 kind==='url' 用；只有 http/https）
function flowUrlOk(p) {
  return /^https?:\/\/\S+$/i.test(String(p || '').trim());
}
// 从地址里抠出 host:port（探测状态要连的这个口）—— 抠不出来返回 null
function flowUrlPort(p) {
  var m = /^https?:\/\/([^\/:]+)(?::(\d+))?/i.exec(String(p || '').trim());
  if (!m) return null;
  return { host: m[1], port: Number(m[2] || (String(p).toLowerCase().indexOf('https:') === 0 ? 443 : 80)) };
}
// ---- 接线口几何（2026-09-20 加：工具节点的口不再只有左右两个面）----
// 为什么单独抽成一层：以前"出线"永远在右边、"入线"永远在左边，画线的锚点是写死的
// (a.x + w, a.y + h/2) → (b.x, b.y + h/2)。控制台要在上下、工作台四面都要，写死就不够了。
// 现在：边记两端各自的方位（fs/ts），锚点按方位取；没记方位的老图按相对位置猜，画出来照样对。
var FLOW_DIRS = { l: { dx: -1, dy: 0 }, r: { dx: 1, dy: 0 }, t: { dx: 0, dy: -1 }, b: { dx: 0, dy: 1 } };
function flowAnchor(n, s, side) {
  var d = FLOW_DIRS[side] || FLOW_DIRS.r;
  var x = d.dx < 0 ? n.x : (d.dx > 0 ? n.x + s.w : n.x + s.w / 2);
  var y = d.dy < 0 ? n.y : (d.dy > 0 ? n.y + s.h : n.y + s.h / 2);
  return { x: x, y: y, dx: d.dx, dy: d.dy };
}
// 自动判方位时，**只从"目标类型真有的那几个口"里挑**：挑最正对来源节点的那一面。
// 为什么要这一层：工具/方式类现在只有上下两个口，要是照老算法把线落到它的左口，
//   箭头会贴在一面根本没有接线口的边上（看着像坏了）。老图存在边上的 fs/ts 照旧不做改动。
function flowFacingSide(b, sb, ax, ay, allow) {
  var cx = b.x + sb.w / 2, cy = b.y + sb.h / 2;
  var vx = ax - cx, vy = ay - cy;
  var len = Math.sqrt(vx * vx + vy * vy) || 1;
  var best = allow[0], bestScore = -Infinity;
  allow.forEach(function (s) {
    var d = FLOW_DIRS[s];
    var sc = (vx * d.dx + vy * d.dy) / len;
    if (sc > bestScore) { bestScore = sc; best = s; }
  });
  return best;
}
function flowEdgeSides(a, sa, b, sb, tb) {
  var ax = a.x + sa.w / 2, ay = a.y + sa.h / 2, bx = b.x + sb.w / 2, by = b.y + sb.h / 2;
  var auto = (Math.abs(bx - ax) >= Math.abs(by - ay))
    ? (bx >= ax ? { fs: 'r', ts: 'l' } : { fs: 'l', ts: 'r' })
    : (by >= ay ? { fs: 'b', ts: 't' } : { fs: 't', ts: 'b' });
  if (tb) {
    var allow = flowSides(tb);
    if (allow.indexOf(auto.ts) < 0) auto.ts = flowFacingSide(b, sb, ax, ay, allow);
  }
  return auto;
}
function flowWireD(p1, p2) {
  var span = p1.dx ? Math.abs(p2.x - p1.x) : Math.abs(p2.y - p1.y);
  var k = Math.max(26, span * 0.45);
  return 'M ' + p1.x + ' ' + p1.y + ' C ' + (p1.x + p1.dx * k) + ' ' + (p1.y + p1.dy * k)
    + ', ' + (p2.x + p2.dx * k) + ' ' + (p2.y + p2.dy * k) + ', ' + p2.x + ' ' + p2.y;
}
function flowScreen(p, v) { return { x: p.x * v.k + v.x, y: p.y * v.k + v.y, dx: p.dx, dy: p.dy }; }
// 文件名 / 目录 拆开（节点第三行只显示文件名，完整路径进 tooltip）
function flowPathParts(p) {
  var s = String(p || '').trim();
  var i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return { file: i >= 0 ? s.slice(i + 1) : s, dir: i >= 0 ? s.slice(0, i) : '' };
}
// 卡片副行只印前 16 个字（再长就把卡片撑成一行字，完整内容在 tooltip / ⧉ Markdown 里）
// ⚠ 2026-09-27 起卡片上不再有"截 16 字"的副行（见 flowHintOf），这个函数留给别处复用（导出/旧调用）。

// ★2026-09-27 用户定（画布卡片改版 · 本批最重要的一处）★
// 卡片上那**唯一一行提示** = 这个节点「要求文字」的**第一句**，截到 ~40 字。
//   用户原话：「内容卡片只显示标题以及对应的图片视频或者音频以及提示，文案内容卡片只显示标题以及提示」——
//   以前那张卡是四行小字（描述 2 行 + 方式 + 前 16 字 + 段落秒数），字挤在一起就是用户说的"文字糊成一团"。
//   三件事都在这一处做完（别散到调用方，否则"提示行"的样子会各处不一样）：
//     ① 先按**换行**取第一段（要求文字常写成"第一行是要点、后面是细则"）⇒ 提示更像"一句话要点"；
//     ② 压成一行 + 去掉 markdown 记号（`**` / 反引号 / *斜体*）—— 卡片上不该看见星号；
//     ③ 按中文句读（。！？；）断第一句，仍超 40 字再截断加省略号。
function flowHintOf(s) {
  var lines = String(s == null ? '' : s).split('\n');
  var head = '';
  for (var i = 0; i < lines.length; i++) { if (flowOneLine(lines[i])) { head = lines[i]; break; } }
  if (!head) return '';
  var t = flowOneLine(head).replace(/\*\*/g, '').replace(/`/g, '').replace(/\*([^*]+)\*/g, '$1');
  var m = /^[^。！？!?；;]{1,60}/.exec(t);
  var first = (m ? m[0] : t).trim();
  if (first.length > 40) first = first.slice(0, 40) + '…';
  return first;
}
// 「要求文字」= 这个节点上"要什么 / 怎么做"的那一段（卡片提示行读它；没有它时那一行整行不显示）。
//   为什么按一张**优先级表**取而不是各类型写死：同一个节点上常常填了好几处（video = 情节 + 描述 + 字幕，
//   html = 要做什么 + 指令模板，preset = 步骤 + 指令）—— 卡片只印一处，就必须有唯一的裁决处，否则
//   "填了却看不见 / 两处打架"这类事会反复出现（这就是上一版 .flow-node-plot 只认第一个文本字段的毛病）。
//   顺序 = 越"这一段要什么"越靠前：情节 → 描述 → 要做什么 → 指令模板 → 默认干什么 → 来源/备注 → 步骤。
function flowReqText(n, t) {
  var order = ['plot', 'desc', 'purpose', 'prompt', 'duty', 'source', 'note', 'steps'];
  for (var i = 0; i < order.length; i++) {
    var v = n ? n[order[i]] : null;
    if (v == null) continue;
    if (Object.prototype.toString.call(v) === '[object Array]') v = (v || [])[0];   // steps 是数组（一行一步）
    var s = String(v).trim();
    if (s) return s;
  }
  return '';
}
// 内容节点的"给 AI 看的语义"（video 的 情节 + 用什么方式生成 / html 的 用途）拆成短句，
// 卡片副行和「⧉ Markdown」导出**共用这一份**（免得两处说法不一致）。
// 返回 [{ kind:'pick'|'text', key, label, text, raw }]，**空字段直接不出现** ⇒ 老图（没这些字段）一行都不会多。
// `key` = 节点上的字段名（导出时按它分节：情节/指令模板进「## 指令」，其余跟着节点走）—— 别省这一项。
function flowAiLines(n, t) {
  var out = [];
  if (t && t.pick) {
    // ⚠ 现在**没有任何类型**声明 pick 了（video 的「用什么方式生成」2026-09-26 已改成认连线，见该类型上的注释）。
    //   这一支是**通用能力**留着：以后哪个类型要"选项现算的下拉"（from:'tool'）直接写 pick 就行。
    var pv = String(n[t.pick.key] || '').trim();
    // 「未定」= 没选，等于空（下拉的默认项），不当成内容印出来
    if (pv && pv !== '未定') out.push({ kind: 'pick', key: t.pick.key, label: t.pick.label, text: '→ 用 ' + pv, raw: pv });
  }
  var texts = (t && t.texts) || [];
  texts.forEach(function (f) {
    var v = String(n[f.key] || '').replace(/\s+/g, ' ').trim();
    if (v) out.push({ kind: 'text', key: f.key, label: f.label, text: v, raw: v });
  });
  return out;
}
// 建节点时把类型表里声明的"预设值"抄到节点上（现在只有工具类的 `duty` 用得上）。
// 为什么放这儿而不是在 addNode 里写 if：以后加类型只要在类型行里写 `value: '…'`，建出来就带上了。
function flowTypeDefaults(t) {
  var out = {};
  ((t && t.texts) || []).forEach(function (f) { if (f.value != null) out[f.key] = f.value; });
  ((t && t.selects) || []).forEach(function (f) { if (f.value != null) out[f.key] = f.value; });
  return out;
}
// 卡片副行里"现算的复合值"（不是节点上的单个字段，得拼一下才能读）。
// 加类型时在类型行的 `subKeys` 里点名叫它们就行，不用改卡片代码。
var FLOW_SUB_FMT = {
  // 起止秒：两个数字都允许空（用户要求"允许只填一个"）—— 只填一个时写成"5s 起 / 到 15s"，别显示成 5-undefined
  secs: function (n) {
    var a = String(n.t0 == null ? '' : n.t0).trim(), b = String(n.t1 == null ? '' : n.t1).trim();
    if (!a && !b) return '';
    if (a && b) return a + '-' + b + 's';
    return a ? a + 's 起' : '到 ' + b + 's';
  },
  // 预设的步骤数（卡片上让人一眼看出这套做法有几步）
  stepCount: function (n) {
    var k = flowPresetSteps(n.steps).length;
    return k ? k + ' 步' : '';
  },
  // 素材性质（2026-09-23 第七轮 + 修正 + 第十一轮）：待生成 ⇒ "待生成 → 文件名"（没填文件名就用存到文件夹的末段）；
  // 已有素材 ⇒ "已有素材"；老图没有 mode ⇒ 空串 ⇒ 卡片副行零变化。
  genDir: function (n) {
    var m = String(n.mode || '').trim();
    if (m === FLOW_MODE_GEN) {
      var f = String(n.fname || '').trim();
      var seg = flowDirSeg(flowDirOf(n));
      var ext = flowFmtExt(n, flowType(n.type));
      var show = f ? (f + (ext ? '.' + ext : '')) : seg;
      return '待生成' + (show ? ' → ' + show : '');
    }
    if (m === FLOW_MODE_REF) return '已有素材';
    return '';
  }
};
// 卡片副行（第二/三行的"关键字段一句话"）：按类型表声明的 subKeys 顺序拼，空字段自动不出现。
function flowSubLine(n, t) {
  var keys = (t && t.subKeys) || [], out = [];
  keys.forEach(function (k) {
    var f = FLOW_SUB_FMT[k];
    var v = f ? f(n) : String(n[k] == null ? '' : n[k]).replace(/\s+/g, ' ').trim();
    if (v) out.push(v);
  });
  return out.join(' · ');
}
// 「⧉ Markdown」专用的字段清单 = 卡片那份 + 下拉/数字栏（卡片上放不下，但会话需要）。
// 跳过 `ui:true` 的纯界面栏（例：预设的"预览形式"是给人挑的，跟做法本身无关）。
function flowFieldLines(n, t) {
  var out = flowAiLines(n, t);
  ((t && t.selects) || []).forEach(function (f) {
    if (f.ui) return;
    var v = String(n[f.key] == null ? '' : n[f.key]).trim();
    if (v) out.push({ kind: 'sel', key: f.key, label: f.label, text: v, raw: v });
  });
  // 生成路径（dirs，2026-09-23 第七轮）：只打印"填了"的那一行（空着不进 Markdown）
  ((t && t.dirs) || []).forEach(function (f) {
    var v = String(n[f.key] == null ? '' : n[f.key]).trim();
    if (v) out.push({ kind: 'dir', key: f.key, label: f.label, text: v, raw: v });
  });
  ((t && t.nums) || []).forEach(function (f) {
    var v = String(n[f.key] == null ? '' : n[f.key]).trim();
    if (v) out.push({ kind: 'num', key: f.key, label: f.label, text: v, raw: v });
  });
  return out;
}
// 本地文件 → file:// 地址（卡片缩略图 / 首帧要用）。
// 为什么只认盘符开头的绝对路径：相对路径在这儿没有"当前目录"可言，拼出来必然是错的（不如不显示）。
function flowFileUrl(p) {
  var s = String(p || '').trim().replace(/\\/g, '/');
  if (!/^[A-Za-z]:\//.test(s)) return '';
  return 'file:///' + encodeURI(s).replace(/#/g, '%23').replace(/\?/g, '%3F');
}
// 文件夹路径的末段名（"<视频工作流>" → "成片"；空/不合法 → ''）—— 卡片副行/状态点显示"存到哪"用
function flowDirSeg(p) {
  var s = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return '';
  return s.split('/').pop() || '';
}
// 图上最多给几个**视频**节点抽首帧（超过就退回图标）。为什么要有这道闸门：
// 视频首帧 = 真要解码（不是读个文件头），一张卡一个 <video preload="metadata">，图上十几个就够让这台 16 GB 的机器发涩；
// 图片是静态解码、便宜，所以**不设限**。觉得卡就往下调这个数（调到 0 = 视频一律只显示图标）。
var FLOW_VIDEO_THUMB_MAX = 8;

// 预设的步骤清单：一行一步 —— 顺手把行首的 "1." / "1、" / "-" 这些序号剥掉（导出时我们自己编号，
// 剥掉才不会出现"1. 1. 写 HTML"这种双序号）。
function flowPresetSteps(s) {
  return String(s == null ? '' : s).split('\n')
    .map(function (x) { return x.replace(/^\s*(?:\d+\s*[.、)）]|[-*·])\s*/, '').trim(); })
    .filter(function (x) { return !!x; });
}
// 「成片时间线」的编号：沿**主线（seq）**把内容节点串起来，从"没有入边的头"往下走，按走的顺序 ① ② ③…
// 卡片右上角的角标和导出的 Markdown **共用这一份顺序** ⇒ 两处永远不会打架（这是用户要的"顺序不靠眼睛数位置"）。
// 环（有人连成圈）时也要能出结果：头找不到就从第一个有连线的节点起步，走不动就停。
function flowSeqOrder(g) {
  var byId = {}, out = {}, inn = {};
  (g.nodes || []).forEach(function (n) { byId[n.id] = n; });
  (g.edges || []).forEach(function (e) {
    var a = byId[e.from], b = byId[e.to];
    if (!a || !b || e.from === e.to) return;
    if (flowWireKind(e, a, b) !== 'seq') return;
    (out[e.from] = out[e.from] || []).push(e.to);
    (inn[e.to] = inn[e.to] || []).push(e.from);
  });
  var heads = (g.nodes || []).map(function (n) { return n.id; }).filter(function (id) { return out[id] && !inn[id]; });
  if (!heads.length) heads = (g.nodes || []).map(function (n) { return n.id; }).filter(function (id) { return out[id] || inn[id]; });
  var order = [], seen = {};
  heads.forEach(function (h) {
    var cur = h;
    while (cur && !seen[cur]) {
      seen[cur] = 1; order.push(cur);
      var nx = (out[cur] || []).filter(function (id) { return !seen[id]; });
      cur = nx.length ? nx[0] : null;
    }
  });
  // 图上**一条主线都没有**时（刚建的空图、或者用户只连了方式/依据线）：退回"按位置把内容节点从左到右排一遍"。
  //   为什么不干脆空着：角标和导出的「## 成片时间线」是同一份顺序，一起空掉的话用户看到的是"没反应"；
  //   退回按位置排之后，一旦连上第一条主线，两处会同时切成"按连线"的顺序（不需要任何额外操作）。
  if (!order.length) {
    (g.nodes || []).slice()
      .filter(function (n) { return flowCatOf(flowType(n.type)).id === 'content'; })
      .sort(function (a, b) { return (a.x - b.x) || (a.y - b.y); })
      .forEach(function (n) { order.push(n.id); });
  }
  return order;
}
var FLOW_NUMS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
function flowNum(i) { return FLOW_NUMS.charAt(i) || ('(' + (i + 1) + ')'); }
// 某个内容节点是"谁做出来的"：把落在它身上的**方式线**来源，再往上（依据线/方式线都算）追一层，
// 全按 x 从左到右排 —— 就是用户要的"方式链 A: ① … → ② … → ③ …"。返回节点数组（不含它自己）。
function flowHowChain(g, nodeId) {
  var byId = {}, seen = {}, chain = [];
  (g.nodes || []).forEach(function (n) { byId[n.id] = n; });
  var push = function (a) {
    if (!a || seen[a.id] || a.id === nodeId) return;
    seen[a.id] = 1; chain.push(a);
    (g.edges || []).forEach(function (e) {
      if (e.to !== a.id) return;
      var p = byId[e.from];
      if (p && !seen[p.id] && p.id !== nodeId) push(p);
    });
  };
  (g.edges || []).forEach(function (e) {
    if (e.to !== nodeId) return;
    var a = byId[e.from], b = byId[e.to];
    if (a && b && flowWireKind(e, a, b) === 'how') push(a);
  });
  chain.sort(function (a, b) { return (a.x - b.x) || (a.y - b.y); });
  return chain;
}
// 默认图 = 空画布上先摆一个「文案」节点（用户："先添加第一个节点 1.文案"）
function flowSeedGraph() {
  return {
    v: 2,
    nodes: [{ id: 'n1', type: 'text', name: '文案', desc: '', path: '', x: 24, y: 24 }],
    edges: []
  };
}
function flowLoadGraph(key) {
  try {
    var raw = localStorage.getItem(key);
    if (!raw) return null;
    var o = JSON.parse(raw);
    if (!o || o.v !== 2 || !Array.isArray(o.nodes)) return null;   // v1 的老示例图不再兼容：忽略，重新起一张
    o.nodes.forEach(function (n) {
      if (!n.type) n.type = 'text';
      if (n.name == null) n.name = flowType(n.type).newName;
      if (n.desc == null) n.desc = '';
      if (n.path == null) n.path = '';
    });
    if (!Array.isArray(o.edges)) o.edges = [];
    return o;
  } catch (e) { return null; }
}
// ---- 画布快照：把整张图落一份到磁盘（2026-09-23 第十二轮 · vw-ai 会话加）----
// 为什么：画布原先只有「⧉ Markdown 复制 → 人粘给 AI」这一条读法（见画布项目信息 §一），每读一次都要人动手；
//   右下「AI·视频工作流」的常驻会话想"按画布上的流程干活"，就得能自己读到图。
// 怎么配：场景 json 的面板里写 `"snapshotDir": "<盘根>:\\…\\画布快照"` ⇒ 该面板每次保存都写一份 JSON 快照；
//   **没配 = 一个字都不写**（别的场景 / 别的 flow 面板行为完全不变）。
// 写盘走宿主 IPC `app.file.write`（只认 D/E 盘、自动建目录、临时文件+改名原子落盘）；失败静默，绝不影响画布本身。
function flowSnapFile(key, dir, ext) {
  return String(dir).replace(/[\\/]+$/, '') + '\\' + String(key).replace(/[^A-Za-z0-9._-]/g, '_') + '.' + ext;
}
function flowSnapWrite(key, dir, ext, text) {
  try {
    const w = (typeof window !== 'undefined' && window.app && window.app.file && window.app.file.write) ? window.app.file.write : null;
    if (!dir || !w) return false;
    const p = w(flowSnapFile(key, dir, ext), String(text == null ? '' : text));
    if (p && typeof p.catch === 'function') p.catch(function () { /* 写不了就算了：画布不靠它 */ });
    return true;
  } catch (e) { return false; }
}
function flowSaveGraph(key, g, snapDir) {
  let ok = true;
  try { localStorage.setItem(key, JSON.stringify(g)); } catch (e) { ok = false; }
  // 快照 = 图原样在顶层（这份文件本身就是一张合法 v2 图，将来要导回去也认）+ 两个记账字段
  try {
    if (snapDir) {
      const snap = Object.assign({}, g, { savedAt: new Date().toISOString(), snapKey: key });
      flowSnapWrite(key, snapDir, 'json', JSON.stringify(snap, null, 2));
    }
  } catch (e) { /* ignore */ }
  return ok;
}
// ★2026-09-26★ 会话填画布（AI 反向填）：把「import 文件」装进 localStorage。
//   文件 = `<快照目录>\app.flow.<面板id>.import.json`，本身就是一张合法 v2 图（多带 savedAt 当版本号）。
//   force=true 忽略版本号强装（给手动按钮用）。返回 Promise<{ok, nodes, why}>；
//   画布 DOM 在挂载时就建好了 ⇒ 装完**只能重载界面**才算数，所以调用方拿到 ok 后自己调 flowRedrawUI()。
function flowImportLoad(key, snapDir, force) {
  return new Promise(function (resolve) {
    try {
      const w = window.app && window.app.file;
      if (!snapDir || !w || !w.read) { resolve({ ok: false, why: '没配快照目录（或没有读文件的能力）' }); return; }
      const stampKey = key + '.importedAt';
      w.read(flowSnapFile(key, snapDir, 'import.json')).then(function (res) {
        try {
          if (!res || !res.ok || !res.text) { resolve({ ok: false, why: '还没有 import 文件' }); return; }
          const o = JSON.parse(res.text);
          if (!o || o.v !== 2 || !Array.isArray(o.nodes)) { resolve({ ok: false, why: 'import 文件不是合法 v2 图' }); return; }
          const stamp = String(o.savedAt || '');
          if (!stamp) { resolve({ ok: false, why: 'import 文件缺 savedAt（没法判断新旧）' }); return; }
          if (!force && localStorage.getItem(stampKey) === stamp) { resolve({ ok: false, why: '这份图已经装过了' }); return; }
          localStorage.setItem(key, JSON.stringify(o));
          localStorage.setItem(stampKey, stamp);
          resolve({ ok: true, nodes: o.nodes.length });
        } catch (e) { resolve({ ok: false, why: '装不进去：' + String((e && e.message) || e) }); }
      }).catch(function () { resolve({ ok: false, why: '还没有 import 文件' }); });
    } catch (e) { resolve({ ok: false, why: String((e && e.message) || e) }); }
  });
}
// 重绘 = 走壳里的「⟳ 刷新当前场景」（热重载渲染层 + 重挂当前场景，**不重载页面**、不动 Harness 对话）。
//   ⛔ 不许用 location.reload()：整页重载会连所有 webview 面板、其它场景的临时状态一起刷掉，
//   而且 check-injected.mjs 有硬判据「location.reload() 必须恰好 1 处」（只留给那条带三道防护的直达通道）。
function flowRedrawUI() { try { const b = document.getElementById('btn-refresh'); if (b) b.click(); } catch (e) { /* ignore */ } }
// 看门狗：每 5 秒看一次 import 文件 —— **会话一有动作（写了新图），画布就自己刷**，不用人去点。
//   ⚠ 定时器必须建在**渲染器函数体内**：check-gui 第 4 项按"renderers.X 的行区间"数 setInterval(
//   （顶层函数会被算进上一个渲染器 reserved 的区间 ⇒ 误报"没返回 cleanup"），而 flow 末尾本来就有
//   `return () => {…}` 那个清理函数，在那儿把它 clearInterval 掉就合规。见本文件 flow 内的同名局部实现。
// 面板之间互相喊话：预览面板（renderers.view）把自己的小 API 注册到 window.__kunViews[面板id]，
// 别的面板（流程画布双击节点）靠它把"要看的文件"递过去。所有面板都在**同一个文档**里，
// 所以同文档直接调函数就够了 —— 这一层不需要任何新 IPC（跨进程的 AI 面板才需要走文件）。
function flowFindView(preferId) {
  var m = (typeof window !== 'undefined' && window.__kunViews) || {};
  if (preferId && m[preferId]) return m[preferId];
  var ks = Object.keys(m);
  return ks.length ? m[ks[0]] : null;
}
// 复制到剪贴板：navigator.clipboard 在 file:// 下不一定给权限（还要求文档聚焦），
// 所以用跟 srCopy 一样的 textarea + execCommand 老办法（这个在 Electron 渲染层一直好使）
function flowCopyText(text) {
  try {
    var ta = document.createElement('textarea');
    ta.value = String(text == null ? '' : text);
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    var ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}

// ============ 多画布（一个 flow 面板里放几张图，像浏览器标签栏）============
// ★AI 读取兼容契约（2026-09-27 定：会话侧按固定路径读画布，这几条一个字都不许变）★
//   第 1 张「默认画布」key = `app.flow.<面板id>` ⇒ 快照仍是 `app.flow.<面板id>.json` / `.import.json`
//     / `.running.json` / `.md`（`_看画布.mjs`、技能 `video-workflow-canvas`、`_工具\_标记运行.mjs` 等全按这个路径写死）
//   第 2/3 张 key = `app.flow.<面板id>.2` / `.3`（`flowSnapFile` 就是拼 key ⇒ 文件名自动成 `….2.json` 等）
//   清单文件 = `<快照目录>\app.flow.<面板id>.canvases.json`：
//     {"v":1,"active":1,"limit":3,"list":[{"n":1,"key":"app.flow.<面板id>","title":"默认画布"},…]}
//     **每次新建 / 切换 / 改名 / 删除都重写它**（这是会话侧"现在有几张画布、看的是第几张"的唯一入口）
//   ⚠ 本文件是**热更新**的（点 ⟳ 会在同一个全局上下文里把整份脚本重新求值一次）⇒ 模块级声明一律 var/function；
//     用 const/let 会 "Identifier has already been declared"（整份脚本直接不执行、面板全白）。函数体内的 const/let 不受影响。
var FLOW_CANVAS_LIMIT = 3;                       // 上限 3 张（用户 2026-09-27 点名）
function flowCanvasKeyOf(baseKey, n) { return (Number(n) || 1) <= 1 ? baseKey : baseKey + '.' + Number(n); }
function flowCanvasTitleOf(n) { return (Number(n) || 1) <= 1 ? '默认画布' : '画布 ' + Number(n); }
// 清单规整：编号只认 1..上限 内不重复的整数、key **一律由 baseKey 现推**（不认清单里写的 key，防手改串台）、
//   active 必须落在 list 里。坏数据就地修好再用 —— 会话侧只读不写，所以这里必须防"人把清单改坏"。
function flowCanvasNorm(baseKey, raw) {
  var out = { v: 1, active: 1, limit: FLOW_CANVAS_LIMIT, list: [] };
  var byN = {};
  try {
    if (raw && typeof raw === 'object' && Array.isArray(raw.list)) {
      raw.list.forEach(function (it) {
        var n = Math.floor(Number(it && it.n));
        if (!(n >= 1 && n <= FLOW_CANVAS_LIMIT) || byN[n]) return;
        var t = String((it && it.title) || '').trim();
        byN[n] = { n: n, key: flowCanvasKeyOf(baseKey, n), title: t ? t.slice(0, 20) : flowCanvasTitleOf(n) };
      });
    }
  } catch (e) { /* 坏清单 = 从头来 */ }
  if (!byN[1]) byN[1] = { n: 1, key: baseKey, title: flowCanvasTitleOf(1) };
  Object.keys(byN).map(Number).sort(function (a, b) { return a - b; }).forEach(function (n) { out.list.push(byN[n]); });
  var act = Math.floor(Number(raw && raw.active));
  out.active = out.list.some(function (x) { return x.n === act; }) ? act : 1;
  return out;
}
function flowCanvasLoad(baseKey) {
  var raw = null;
  try { raw = JSON.parse(localStorage.getItem(baseKey + '.canvases') || 'null'); } catch (e) { raw = null; }
  return flowCanvasNorm(baseKey, raw);
}

renderers.flow = (body, meta, head) => {
  const SVGNS = 'http://www.w3.org/2000/svg';
  const pid = String(meta.id || 'flow');
  // ★多画布（2026-09-27）★ baseKey = 第 1 张「默认画布」的 key（**契约：一个字符都不许变**，见本文件里那段说明）；
  //   storeKey = **当前显示的那张**（切标签就换它）—— 下面所有落盘/读盘/快照/看门狗/运行灯轮询一律按它走。
  const baseKey = 'app.flow.' + pid;
  const canvasesKey = baseKey + '.canvases';        // 清单在本机 localStorage 里那份（磁盘那份在快照目录：<baseKey>.canvases.json）
  const canvases = flowCanvasLoad(baseKey);         // 同步读清单（坏数据自动修好）；active 决定一进来显示哪张
  let storeKey = flowCanvasKeyOf(baseKey, canvases.active);
  const snapDir = String(meta.snapshotDir || '');   // 画布快照目录（场景 json 里配；没配就只走 localStorage，不落盘）
  body.classList.add('flow-panel');
  // 面板体本来就是 flex（.panel-body.flow-panel），标签栏要**横在最上面** ⇒ 这里改成"列"。
  //   ⚠ 只写在本面板这一个元素的内联样式上：不动外层 .panel-body 规则、不动 styles.css、更不动外壳。
  body.style.flexDirection = 'column';
  // 多画布标签栏：像浏览器标签 —— 当前那张高亮、每张显示标题、右侧「＋」（到上限置灰 + tip「上限 3 个」）、
  //   非默认那张标签上带 ×。位置 = flow 面板自己的 body 里、.flow-bar（浮在画布上那条工具栏）之上。
  //   ⛔ 不碰标题栏/外壳（main.js / renderer.js / index.html 一律没动）⇒ 点 ⟳ 就生效，不用重启 GUI。
  const ensureCanvasCss = () => {
    // 样式**注入在本文件里**（和"跑着灯"的 ensureRunCss 同一套做法）：只改 renderers.js，⟳ 即生效。
    //   版本判据必须有：点 ⟳ 只重新求值本文件、不重建 DOM ⇒ 旧 <style> 还在 head 里，同 id 直接 return 就没法更新。
    const VER = 'v1-tabs';
    const old = document.getElementById('kun-flow-canvas-css');
    if (old && old.getAttribute('data-ver') === VER) return;
    if (old && old.parentNode) old.parentNode.removeChild(old);
    const st = document.createElement('style');
    st.id = 'kun-flow-canvas-css';
    st.setAttribute('data-ver', VER);
    st.textContent = [
      // 标签栏本体：横在最上面一条，底色比画布深一点、下沿一条分隔线（看着就是"浏览器标签栏"）
      '.flow-tabs{flex:0 0 auto;display:flex;align-items:flex-end;gap:3px;padding:5px 8px 0;'
        + 'background:var(--bg-panel);border-bottom:1px solid var(--border);overflow:hidden;}',
      '.flow-tabs-list{display:flex;align-items:flex-end;gap:3px;min-width:0;overflow:hidden;}',
      // 单个标签：默认是"没选中的标签"（暗、贴底），选中的那张亮起来 + 顶部一条类别色高亮
      '.flow-tab{display:flex;align-items:center;gap:5px;max-width:190px;padding:4px 8px 5px;margin-bottom:-1px;'
        + 'border:1px solid var(--border);border-bottom:0;border-radius:7px 7px 0 0;'
        + 'background:var(--bg);color:var(--text-dim);font:11.5px/1.5 var(--sans);cursor:pointer;'
        + 'user-select:none;white-space:nowrap;}',
      '.flow-tab:hover{background:var(--bg-panel-hover);color:var(--text);}',
      '.flow-tab.on{background:var(--bg-panel);color:var(--text);font-weight:600;'
        + 'border-color:var(--accent);box-shadow:inset 0 2px 0 var(--accent);}',
      '.flow-tab-name{overflow:hidden;text-overflow:ellipsis;}',
      '.flow-tab-x{border:0;background:transparent;color:inherit;opacity:.5;font-size:13px;line-height:1;'
        + 'padding:0 2px;border-radius:4px;cursor:pointer;}',
      '.flow-tab-x:hover{opacity:1;background:rgba(255,90,90,.22);color:#ff8c8c;}',
      '.flow-tab-edit{width:108px;font:11.5px var(--sans);background:var(--bg);color:var(--text);'
        + 'border:1px solid var(--accent);border-radius:4px;padding:1px 4px;outline:none;}',
      '.flow-tab-add{border:1px solid var(--border);border-bottom:0;border-radius:7px 7px 0 0;background:var(--bg);'
        + 'color:var(--text-dim);font-size:13px;line-height:1;padding:5px 9px;margin-bottom:-1px;cursor:pointer;}',
      '.flow-tab-add:hover{background:var(--bg-panel-hover);color:var(--text);}',
      '.flow-tab-add:disabled,.flow-tab-add.off{opacity:.38;cursor:not-allowed;filter:grayscale(1);}',
      '.flow-tabs-hint{margin-left:auto;padding:0 0 6px 8px;font-size:10.5px;color:var(--text-dim);opacity:.75;white-space:nowrap;}',
    ].join('\n');
    (document.head || document.body).appendChild(st);
  };
  const tabBar = el('div', 'flow-tabs');
  tabBar.dataset.role = 'flow-canvas-tabs';
  const tabList = el('div', 'flow-tabs-list');
  const tabsInfo = el('span', 'flow-tabs-hint', '');
  const tabAdd = el('button', 'flow-tab-add', '＋');
  tabAdd.type = 'button';
  tabAdd.dataset.role = 'flow-canvas-add';
  tabAdd.addEventListener('click', () => { canvasAdd(); });
  tabBar.appendChild(tabList);
  tabBar.appendChild(tabAdd);
  tabBar.appendChild(tabsInfo);
  body.appendChild(tabBar);   // ⚠ 必须排在 viewport 之前 append：body 已是 flex 列，先来的在上面

  // ★2026-09-26★ AI 反向填画布（会话写图 → 面板自己装载，不用人点"导入"）：
  //   会话往快照目录写 `app.flow.<id>.import.json`（= 一张合法 v2 图，自带 savedAt 当版本号）；
  //   面板挂载时若它比"上次装过的那份"新 ⇒ 写进 localStorage 并重挂一次（图在挂载时就被读出来建 UI 了，
  //   所以装载只能发生在"下一次挂载"）。**绝不会盖掉用户之后的改动**：装完记下那份 savedAt，之后不再动作。
  //   ⚠ 重挂走壳里的「⟳ 刷新当前场景」（= 热重载渲染层 + 重挂当前场景），**不许再用 location.reload()**：
  //   那是整页重载，会把整个工作台连同所有 webview 面板一起刷掉（正在跑的会话、其它场景的临时状态全丢）；
  //   而且 check-injected.mjs 有硬判据「location.reload() 必须**恰好 1 处**（只留给带预算/键比对/时间戳三道
  //   防护的直达通道）」—— 这里多一处就红灯，两处都删同样是红灯。
  //   点 ⟳ 不会自刷成环：stampKey 已记下这份 savedAt，重挂后 flowImportOnce 一开始就 return。
  (function flowImportOnce() {
    try {
      const w = window.app && window.app.file;
      if (!snapDir || !w || !w.read) return;
      const impPath = flowSnapFile(storeKey, snapDir, 'import.json');
      const stampKey = storeKey + '.importedAt';
      w.read(impPath).then(function (res) {
        try {
          if (!res || !res.ok || !res.text) return;
          const o = JSON.parse(res.text);
          if (!o || o.v !== 2 || !Array.isArray(o.nodes)) return;
          const stamp = String(o.savedAt || '');
          if (!stamp || localStorage.getItem(stampKey) === stamp) return;
          localStorage.setItem(storeKey, JSON.stringify(o));
          localStorage.setItem(stampKey, stamp);
          setTimeout(function () {
            try {
              const btn = document.getElementById('btn-refresh');   // 壳里的「⟳ 刷新当前场景」
              if (btn) btn.click();   // 按钮不存在（异常壳）就只留 localStorage 那份，下次挂载自然读到
            } catch (e) { /* ignore */ }
          }, 150);
        } catch (e) { /* 装不了就当没这回事，画布照旧 */ }
      }).catch(function () { /* 文件不存在 = 常态，静默 */ });
    } catch (e) { /* ignore */ }
  })();
  // 挂载时先自动装一次（有新版才装），再挂上 5 秒一次的看门狗 —— 会话写完图，画布自己就刷新。
  flowImportLoad(storeKey, snapDir, false).then(function (r) { if (r && r.ok) setTimeout(flowRedrawUI, 150); });
  // 看门狗：每 5 秒看一次 import 文件 —— 会话一写新图，画布就自己刷（用户 2026-09-26 点名"有动作就主动刷画布"）。
  //   ⚠ 定时器就建在这里（**渲染器函数体内**）；末尾那个 `return () => {…}` 里 clearInterval 掉 ⇒ check-gui 第 4 项合规。
  //   ★多画布★ 定时器**按 key 建**：切标签时先 watchDetach(旧 key) 再 watchAttach(新 key)
  //   ⇒ 绝不留"指向旧画布"的定时器在后台对着旧 key 轮询（那是多画布最容易出的坑）。
  function watchAttach(key) {
    try {
      window.__kunFlowWatch = window.__kunFlowWatch || {};
      if (!window.__kunFlowWatch[key]) {
        window.__kunFlowWatch[key] = setInterval(function () {
          flowImportLoad(key, snapDir, false).then(function (r) { if (r && r.ok) flowRedrawUI(); });
        }, 5000);
      }
    } catch (e) { /* ignore */ }
  }
  function watchDetach(key) {
    try {
      if (window.__kunFlowWatch && window.__kunFlowWatch[key]) {
        clearInterval(window.__kunFlowWatch[key]);
        delete window.__kunFlowWatch[key];
      }
    } catch (e) { /* ignore */ }
  }
  watchAttach(storeKey);
  let g = flowLoadGraph(storeKey);
  // 🔍 挂载心跳（诊断用）：面板**每一次真正挂载**都写一次 —— 远程就能判断"画布到底有没有重建过新实例"。
  //   配合 pollRunning 里那份 beat.json：mount 有、beat 没有 ⇒ 实例在但轮询死了；两个都没有 ⇒ 实例根本没重建。
  try { flowSnapWrite(storeKey, snapDir, 'mount.json', new Date().toISOString()); } catch (e) { /* ignore */ }
  if (!g) g = flowSeedGraph();
  // 一进来就落一次（种子图 / 老图都算）：localStorage 照旧，配了快照目录就顺手把磁盘那份也刷新，
  // 这样"打开过画布"就等于"AI 会话立刻能读到图"，不用等人点一次 ⧉ Markdown。
  flowSaveGraph(storeKey, g, snapDir);
  let view = { x: 16, y: 44, k: 1 };
  let sel = null;                    // { type:'node'|'edge', id }
  let nodeEls = {};                  // id -> DOM
  let dragMove = null, dragPan = null, dragWire = null;
  let seq = 0;
  let pathStat = {};                 // path -> { exists, size }：节点第三行的 ✓/⚠（异步查，查完重画）
  let checking = false;              // 正在批量查路径状态（防重入）
  let checkAgain = false;            // 查的当中又存了新路径 ⇒ 这一轮收尾后再补一轮（见 checkPaths 末尾）
  let netStat = {};                  // 'host:port' -> { open, at, noApi }：控制台/工作台的状态点
  let netBusy = false;               // 正在探端口（防重入：一轮没探完不发下一轮）
  let thumbBudget = 0;               // 本帧还剩几个"视频首帧"名额（见 FLOW_VIDEO_THUMB_MAX，每帧在 render 开头重置）
  let bubbleEl = null;               // 落点判型的小气泡（同时只留一个，关的时候一起清）
  let bubbleTimer = null;            // 气泡的自动消失定时器（cleanup 里要清掉，不然面板销毁后还在响）
  const previewId = String(meta.viewPanel || '');   // 双击节点时把文件摊到哪个预览面板（场景 json 里配）

  const viewport = el('div', 'flow-viewport');
  viewport.tabIndex = 0;
  const world = el('div', 'flow-world');
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', 'flow-wires');
  const wireLayer = document.createElementNS(SVGNS, 'g');
  svg.appendChild(wireLayer);
  const tempWire = document.createElementNS(SVGNS, 'path');
  tempWire.setAttribute('class', 'flow-wire-temp');
  tempWire.style.display = 'none';
  svg.appendChild(tempWire);
  viewport.appendChild(world);
  viewport.appendChild(svg);
  body.appendChild(viewport);

  // ---- 左上工具条（浮在画布上，不占画布高度） ----
  // ★四个添加入口，一类一个★（用户 2026-09-21：「添加节点分一下类，内容、工具、看板节点都要有一个自己的添加节点」，
  //   同日再补第四类 **方式节点**）—— 以前是一个混着 12 个类型的「＋ 节点 ▾」，一摞到底；
  //   现在**按类拆成四个按钮、各带自己的分类色**，每个菜单里只有这一类的类型，还带一句 tip。
  //   四个菜单**天生互斥**：showMenu() 第一件事就是 closeMenu()，点第二个按钮时前一个自己就关了。
  //   顺序 = FLOW_ADD_ORDER（内容 / 方式 / 工具 / 看板），本批与 FLOW_CATS 统一成同一个顺序。
  //   ⚠ 不再保留"混在一起的第五个入口"（用户明说别留）。
  const bar = el('div', 'flow-bar');
  const mkBtn = (label, title) => {
    const b = el('button', 'file-refresh', label);
    b.type = 'button';
    b.title = title || '';
    return b;
  };
  const addBtns = {};
  FLOW_ADD_ORDER.forEach(cid => {
    const c = flowCat(cid);
    const b = mkBtn('＋ ' + c.name + ' ▾', '加一个' + c.name + '（只列这一类的类型）\n' + c.name + '：' + c.hint);
    b.dataset.cat = c.id;         // 让探针/自检认得出"哪个按钮是哪一类"
    b.style.color = c.color;      // 视觉上也用各分类自己的颜色（用户允许"小圆点或文字色即可"）
    b.addEventListener('click', () => openAddMenu(c, b));
    addBtns[c.id] = b;
    bar.appendChild(b);
  });
  const fitBtn = mkBtn('⤢ 适应', '缩放到能看见全部节点');
  const tidyBtn = mkBtn('⇥ 整理', '按连线顺序重新排成左→右的列');
  const chkBtn = mkBtn('⟳ 状态', '重新检查：节点的文件在不在（✓ 在 / ⚠ 找不到）、控制台/工作台的端口通不通（绿点/红点）');
  const mdBtn = mkBtn('⧉ Markdown', '把这张图复制成 Markdown 大纲（粘给 AI 看 / 落进项目信息）');
  const clrBtn = mkBtn('🗑 清空', '清空整张图（节点和连线都删掉）');
  [fitBtn, tidyBtn, chkBtn, mdBtn, clrBtn].forEach(x => bar.appendChild(x));
  // ★2026-09-27 用户定★ 「▤ 物理科普短视频」= 一键套用内置模板（就放在工具栏那四个「＋ …节点」入口后面）。
  //   用户原话：「目前这整个任务流是专门属于（物理科普短视频）你可以把这个模板保存下来放在视频群工作流标题栏后面」。
  //   套用只换**图**（节点 + 连线）：磁盘上的文件一个都不动（和「🗑 清空」同一套写法：g = {...}; sel = null; save(); render()）。
  //   路径一律留空 ⇒ 靠"项目文件夹继承"派生（见 flowDirOf / render 里那两行）；单个节点自己填了「存到文件夹」就以它为准。
  // ★2026-09-27 用户要求：模板改成**下拉**（「不然模板多了位置不够」）★
  //   原来是一模板一颗按钮 ⇒ 模板一多工具栏就挤爆。现在跟四个「＋ …节点 ▾」同一套：
  //   一颗「▤ 模板 ▾」，菜单里列模板（现在是 1 个：物理科普短视频），**以后加模板只往 FLOW_TEMPLATES 里加一项**。
  const FLOW_TEMPLATES = [FLOW_TPL_PHYSICS, FLOW_TPL_CODEVIDEO];
  const applyTemplate = (tpl) => {
    const cur = (g.nodes || []).length;
    if (cur && !window.confirm('套用「' + tpl.name + '」模板会**替换**当前画布上的 ' + cur + ' 个节点和连线。\n\n磁盘上的文件一个都不动，但画布现在的排列会没了 —— 建议先点「⧉ Markdown」留一份，或先「⟳ 刷新当前场景」存一次快照。\n\n确定套用吗？')) return;
    const cp = x => JSON.parse(JSON.stringify(x));
    g = { v: 2, nodes: tpl.nodes.map(cp), edges: tpl.edges.map(cp) };
    sel = null; save(); render();
    say('已套用「' + tpl.name + '」模板 —— 给「项目文件夹」填一次路径，其余节点自动派生；单个节点也能手改');
  };
  const tplBtn = mkBtn('▤ 模板 ▾', '内置模板：一键套用一条完整任务流（只载入最初的任务流；套用会替换当前画布，磁盘文件不动）'
    + '\n· 路径一律留空 ⇒ 给「项目文件夹」填一次，其余节点自动派生（单个节点填了就以它为准）'
    + '\n· 加模板只改 FLOW_TEMPLATES 一处');
  tplBtn.dataset.tpl = 'menu';
  tplBtn.addEventListener('click', () => {
    const r = tplBtn.getBoundingClientRect();
    showMenu(r.left, r.bottom + 6, FLOW_TEMPLATES.map(t => ({
      icon: '▤', label: t.name,
      tip: (t.hint || '') + '\n只载入最初的任务流；点一下套用（会替换当前画布，磁盘文件不动）',
      run: () => applyTemplate(t),
    })));
  });
  bar.appendChild(tplBtn);
  // 工具栏右边这行小字 = 分类统计（用户要的"让分类看得见"的第三处；另两处：＋菜单的小标题、卡片左侧 2px 色条）。
  // 数字是**按图里现在真有的节点**现数的（不是类型表的数量）⇒ 一眼看出这张图里内容/方式/工具/看板各几个。
  // 样式写 inline 而不是进 styles.css：本次只许动 renderers.js，这样点一次 ⟳ 就生效、不用重启 GUI。
  const catStat = el('span', 'flow-cat-stat', '');
  catStat.style.cssText = 'margin-left:2px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);'
    + 'font-size:10.5px;line-height:1.6;color:var(--text-dim);white-space:nowrap;cursor:default;';
  catStat.title = '这张图里四类节点各几个（按角色分，不是按类型）：'
    + FLOW_CATS.map(c => '\n· ' + c.name + '：' + c.hint).join('')
    + '\n\n卡片左侧那条 2px 色条 = 类别色（' + FLOW_CATS.map(c => c.name + ' ' + c.color).join(' / ') + '）'
    + '\n工具栏左边四个按钮就是按这四类分开的（' + FLOW_ADD_ORDER.map(id => '＋ ' + flowCat(id).name).join(' / ') + '），各自只列自己那一类'
    + '\n加新类型只改 FLOW_TYPES 里的 cat 字段。';
  bar.appendChild(catStat);
  viewport.appendChild(bar);
  const hint = el('div', 'flow-hint', '拖动空白=平移 · 滚轮=缩放 · 「＋ 内容/方式/工具/看板节点 ▾」=按类选类型 · 拖 ● =连线（看落点自动定线型：右口=主线 / 下口=方式 / 上口=依据） · 右键线=改线型·删线 · 双击节点=打开/摊到预览');
  const stat = el('div', 'flow-stat', '');
  const toast = el('div', 'flow-toast', '');
  viewport.appendChild(hint);
  viewport.appendChild(stat);
  viewport.appendChild(toast);

  let toastTimer = null;
  function say(msg) {
    toast.textContent = msg;
    toast.classList.add('on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.classList.remove('on'); toastTimer = null; }, 1600);
  }
  const save = () => flowSaveGraph(storeKey, g, snapDir);

  // ============ 多画布：清单 / 标签栏 / 切换 / 新建 / 改名 / 删除 ============
  // 契约与文件布局见本文件里"多画布"那段说明。三条铁律：
  //   ① 第 1 张（默认画布）key 永远是 baseKey，**不可删、不可改名**（会话侧就按它读快照）；
  //   ② 第 2/3 张 = baseKey + '.' + n，各自独立的 localStorage / 快照 / running 灯；
  //   ③ 清单**每次新建·切换·改名·删除**都重写两份（localStorage + 快照目录里那份 json）。
  const canvasViews = {};                              // 每张画布自己的平移缩放（切走时记下、切回来还原；不落盘）
  const canvasTabOf = (n) => canvases.list.filter((c) => c.n === n)[0] || null;
  // 标签栏重绘（标签最多 3 个 ⇒ 整条重建最省事；改名用的输入框只在 dblclick 期间存在，重建不会打断用户输入状态）
  function canvasTabsRender() {
    while (tabList.firstChild) tabList.removeChild(tabList.firstChild);
    canvases.list.forEach((c) => {
      const on = c.n === canvases.active;
      const t = el('div', 'flow-tab' + (on ? ' on' : ''));
      t.dataset.n = String(c.n);
      t.dataset.key = c.key;
      t.dataset.on = on ? '1' : '0';
      t.title = c.title + '（第 ' + c.n + ' 张）\n' + c.key
        + (on ? '\n★ 当前显示的就是这张' : '\n单击 = 切到这张（节点/连线/视图/运行灯都是它自己的）')
        + (c.n === 1 ? '\n默认画布：不可删、不可改名（会话侧按这个 key 读快照）' : '\n双击 = 改名 · 点 × = 删除');
      t.appendChild(el('span', 'flow-tab-name', c.title));
      if (c.n !== 1) {
        const x = el('button', 'flow-tab-x', '×');
        x.type = 'button';
        x.dataset.role = 'flow-canvas-del';
        x.title = '删除「' + c.title + '」（清掉 ' + c.key + ' 的 localStorage；磁盘快照留着，自己清）';
        x.addEventListener('mousedown', (ev) => ev.stopPropagation());
        x.addEventListener('click', (ev) => { ev.stopPropagation(); canvasRemove(c.n); });
        t.appendChild(x);
      }
      t.addEventListener('click', () => { if (c.n !== canvases.active) canvasActivate(c.n); });
      t.addEventListener('dblclick', (ev) => { ev.stopPropagation(); canvasRename(c.n); });
      tabList.appendChild(t);
    });
    const full = canvases.list.length >= FLOW_CANVAS_LIMIT;
    tabAdd.disabled = full;                            // 到上限：按钮禁用
    tabAdd.classList.toggle('off', full);
    tabAdd.dataset.full = full ? '1' : '0';
    tabAdd.title = full
      ? ('上限 ' + FLOW_CANVAS_LIMIT + ' 个：要新建就先删一张（非默认标签上的 ×）')
      : ('新建画布（现在 ' + canvases.list.length + '/' + FLOW_CANVAS_LIMIT + ' 张）：空图 + 一个「文案」种子节点'
        + '\n快捷键：标签双击改名 · 非默认标签有 × 可删');
    tabsInfo.textContent = '第 ' + canvases.active + ' / ' + canvases.list.length + ' 张（上限 ' + FLOW_CANVAS_LIMIT + '）';
  }
  // 清单落两份：localStorage（本机、同步、下次挂载先读它）+ 快照目录里的 json（会话侧唯一入口）。写完顺手重绘标签栏。
  function canvasManifestSave() {
    const json = JSON.stringify(canvases, null, 2);
    try { localStorage.setItem(canvasesKey, json); } catch (e) { /* 存不了也还能用，只是下次打开不记得 */ }
    try { flowSnapWrite(baseKey, snapDir, 'canvases.json', json); } catch (e) { /* ignore */ }
    canvasTabsRender();
  }
  // 切画布 / 新建 / 删掉当前那张 之后共用的"换图"动作：换 key → 读新图 → 停旧看门狗起新的 → 清 DOM → 重绘。
  //   ⚠ 顺序不能改：**先 save() 再换 storeKey**（否则这一张的改动会写进下一张的 key 里 = 串图）。
  function canvasSwapTo(n, viewInit) {
    storeKey = flowCanvasKeyOf(baseKey, n);
    g = flowLoadGraph(storeKey) || flowSeedGraph();
    const v = viewInit || canvasViews[n];
    view = v ? { x: v.x, y: v.y, k: v.k } : { x: 16, y: 44, k: 1 };
    sel = null;
    runIds = [];                                       // 旧那张的运行灯名单清掉（新那张由 pollRunning 按它的 running.json 重新点）
    nodeEls = {};
    while (world.firstChild) world.removeChild(world.firstChild);
    closeMenu(); closeBubble(); closeDialog();
    try { flowSnapWrite(storeKey, snapDir, 'mount.json', new Date().toISOString()); } catch (e) { /* ignore */ }
    save();
    applyView(); render();
    setTimeout(function () { if (!disposed) { checkPaths(); pollNet(); pollRunning(); } }, 0);
  }
  // 切到第 n 张：**保存当前这张 → 换 storeKey → 重新读图 + render()**（用户要的"切回来不丢"）
  function canvasActivate(n) {
    const to = canvasTabOf(n);
    if (!to || n === canvases.active) return;
    const prevKey = storeKey;
    canvasViews[canvases.active] = { x: view.x, y: view.y, k: view.k };   // 记下当前这张的平移缩放
    save();                                                               // 当前这张先落盘（localStorage + 快照），切回来不丢
    canvases.active = n;
    watchDetach(prevKey);                                // ⛔ 旧 key 的看门狗先停，再建新的
    watchAttach(flowCanvasKeyOf(baseKey, n));
    canvasSwapTo(n);
    canvasManifestSave();                                // 清单（active 变了）+ 标签高亮
    say('已切到「' + to.title + '」（' + g.nodes.length + ' 个节点 · ' + storeKey + '）');
  }
  // 新建：新标签 = 空图 + 一份种子（flowSeedGraph，跟第一次打开画布同一份）；到上限就不给新建
  function canvasAdd() {
    if (canvases.list.length >= FLOW_CANVAS_LIMIT) {     // 双保险：按钮已置灰，这里再挡一次（脚本/键盘也进不来）
      say('上限 ' + FLOW_CANVAS_LIMIT + ' 个画布：要新建就先删一张（非默认标签上的 ×）');
      return;
    }
    let n = 0;
    for (let i = 2; i <= FLOW_CANVAS_LIMIT; i++) if (!canvasTabOf(i)) { n = i; break; }
    if (!n) return;
    const prevKey = storeKey;
    canvasViews[canvases.active] = { x: view.x, y: view.y, k: view.k };
    save();
    canvases.list.push({ n: n, key: flowCanvasKeyOf(baseKey, n), title: flowCanvasTitleOf(n) });
    canvases.list.sort((a, b) => a.n - b.n);
    canvases.active = n;
    watchDetach(prevKey);
    watchAttach(flowCanvasKeyOf(baseKey, n));
    canvasSwapTo(n, { x: 16, y: 44, k: 1 });             // 新画布从默认视口开始（fit 不调：种子就一个节点，居中看即可）
    canvasManifestSave();
    say('已新建「' + canvasTabOf(n).title + '」（空图 + 一个「文案」种子节点 · ' + storeKey + '）');
  }
  // 删除：默认画布不可删；删之前 confirm；删了清掉它的 localStorage 并重写清单（磁盘快照留着，由用户自己清）
  function canvasRemove(n) {
    const c = canvasTabOf(n);
    if (!c) return;
    if (n === 1) { say('默认画布不能删（会话侧就按 ' + baseKey + ' 读快照）'); return; }
    const left = canvases.list.filter((x) => x.n !== n);
    const snap = snapDir ? flowSnapFile(c.key, snapDir, 'json') : '';
    if (!window.confirm('删除画布「' + c.title + '」？\n\n'
      + '· 它的 localStorage（' + c.key + '）会被清掉 —— 这张图就没了；另外 ' + left.length + ' 张不受影响\n'
      + '· 磁盘上的快照' + (snap ? '（' + snap + '）' : '') + '**不删**：要清自己删\n'
      + '· 默认画布（' + baseKey + '）不动\n\n确定删除吗？')) return;
    const wasActive = canvases.active === n;
    const prevKey = storeKey;
    try { localStorage.removeItem(c.key); localStorage.removeItem(c.key + '.importedAt'); } catch (e) { /* ignore */ }
    delete canvasViews[n];
    canvases.list = left;
    if (wasActive) {                                     // 删的是正在看的那张 ⇒ 切回第 1 张
      canvases.active = left[0].n;
      watchDetach(prevKey);
      watchAttach(flowCanvasKeyOf(baseKey, canvases.active));
      canvasSwapTo(canvases.active);
    }
    canvasManifestSave();
    say('已删除「' + c.title + '」' + (wasActive ? ('，已切回「' + canvasTabOf(canvases.active).title + '」') : ''));
  }
  // 改名（标签双击）：默认画布不许改（它的标题按契约就是「默认画布」）。
  //   ⚠ Electron 里 window.prompt 不可用 ⇒ 就地放一个 input（Enter 提交 / Esc 取消 / 失焦提交）。
  function canvasRename(n) {
    const c = canvasTabOf(n);
    if (!c) return;
    if (n === 1) { say('默认画布不可改名（第 1 张 = 会话侧读的那张，标题固定「默认画布」）'); return; }
    const tab = tabList.querySelector('.flow-tab[data-n="' + n + '"]');
    if (!tab || tab.querySelector('.flow-tab-edit')) return;   // 已经在改名了就别叠第二个输入框
    const nameEl = tab.querySelector('.flow-tab-name');
    const inp = document.createElement('input');
    inp.className = 'flow-tab-edit';
    inp.value = c.title;
    inp.maxLength = 20;
    if (nameEl) nameEl.style.display = 'none';
    tab.appendChild(inp);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const v = String(inp.value || '').trim();
      if (ok && v && v !== c.title) {
        c.title = v.slice(0, 20);
        canvasManifestSave();                            // 改名也重写清单（会话侧看的就是清单里的 title）
        say('已改名为「' + c.title + '」');
      } else canvasTabsRender();
    };
    inp.addEventListener('mousedown', (ev) => ev.stopPropagation());
    inp.addEventListener('dblclick', (ev) => ev.stopPropagation());
    inp.addEventListener('keydown', (ev) => {
      ev.stopPropagation();                              // 别让画布的 Delete/Backspace 快捷键顺手删节点
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
    setTimeout(() => { try { inp.focus(); inp.select(); } catch (e) { /* ignore */ } }, 0);
  }
  // 挂载时初始化标签栏：注入样式 + 写一份清单（**每次挂载都重写** ⇒ 会话侧随时读得到"有几张、看的是第几张"）
  function canvasInit() {
    ensureCanvasCss();
    canvasManifestSave();
  }
  const nodeById = (id) => {
    for (let i = 0; i < g.nodes.length; i++) if (g.nodes[i].id === id) return g.nodes[i];
    return null;
  };
  const nodeSize = (id) => {
    const d = nodeEls[id];
    return { w: d ? d.offsetWidth : 190, h: d ? d.offsetHeight : 74 };
  };
  function applyView() {
    world.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.k + ')';
    // 点阵背景不跟着 world 缩放（缩放的圆点会糊），改为手动对齐网格：位置随平移、间距随缩放
    const step = 20 * view.k;
    viewport.style.backgroundSize = step + 'px ' + step + 'px';
    viewport.style.backgroundPosition = (view.x % step) + 'px ' + (view.y % step) + 'px';
    drawWires();
  }
  // 画线（三种线型共用这一处，见 FLOW_WIRE_STYLE）：
  //   主线 = 粗实线 + 箭头 / 方式 = 细实线（紫，**不虚线**）+ 箭头 / 依据 = 虚线（中性灰）+ 箭头。
  // ★箭头只画在**被指向的那一端**★（用户原话"这个箭头是从哪里指向哪里就在哪里"）：尖端落在目标节点的
  //   端口锚点上、朝节点里指；起点端和线的中间一律不画（所以不用 SVG marker，见 flowArrowD 的注释）。
  function drawWires() {
    while (wireLayer.firstChild) wireLayer.removeChild(wireLayer.firstChild);
    g.edges.forEach(e => {
      const a = nodeById(e.from), b = nodeById(e.to);
      if (!a || !b || !nodeEls[e.from] || !nodeEls[e.to]) return;
      const sa = nodeSize(e.from), sb = nodeSize(e.to);
      // 世界坐标 → 屏幕坐标：连线这一层**不跟着 world 变换**（stroke 不会被缩放糊掉，
      // 也不用为了超出 world 的 0×0 盒子去做 overflow 命中测试），所以这里手动换算。
      const sd = (FLOW_DIRS[e.fs] && FLOW_DIRS[e.ts]) ? { fs: e.fs, ts: e.ts } : flowEdgeSides(a, sa, b, sb, flowType(b.type));
      const p1 = flowScreen(flowAnchor(a, sa, sd.fs), view);
      const p2 = flowScreen(flowAnchor(b, sb, sd.ts), view);
      const kind = flowWireKind(e, a, b);
      const st = flowWireStyle(kind);
      const on = !!(sel && sel.type === 'edge' && sel.id === e.id);
      // 颜色/线宽/虚线全部**写 inline**：一是探针能直接读到（styles.css 里那套老 .flow-wire 样式是黑历史），
      // 二是内联优先级最高、选中态（.on）改不了它们 ⇒ 选中改成"更粗 + 外发光"，颜色仍然一眼能认出是哪一型。
      const p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('class', 'flow-wire flow-wire-' + kind + (on ? ' on' : ''));
      p.setAttribute('d', flowWireD(p1, p2));
      p.setAttribute('stroke', on ? '#e9eefc' : st.color);
      p.setAttribute('stroke-width', String(st.w + (on ? 1.2 : 0)));
      if (st.dash) p.setAttribute('stroke-dasharray', st.dash);
      p.dataset.kind = kind;
      p.dataset.from = e.from; p.dataset.to = e.to;
      p.dataset.fs = sd.fs; p.dataset.ts = sd.ts;
      if (on) p.style.filter = 'drop-shadow(0 0 4px ' + st.color + ')';
      p.addEventListener('mousedown', (ev) => {
        ev.stopPropagation();
        sel = { type: 'edge', id: e.id };
        render();
      });
      // 右键一条线 = 改线型 / 删线（用户要的"右键连线可以改类型或删除"）。
      // 右键也顺手把它选中：菜单点完要重画时，人还看得见自己刚才动的是哪条。
      p.addEventListener('contextmenu', (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        sel = { type: 'edge', id: e.id };
        render();
        showMenu(ev.clientX, ev.clientY, edgeMenu(e, kind, a, b));
      });
      wireLayer.appendChild(p);
      // 箭头（只有在目标端这一个）：尺寸跟着线宽走（主线粗 ⇒ 箭头也大一号，远看一眼就能分清）
      const ar = document.createElementNS(SVGNS, 'path');
      ar.setAttribute('class', 'flow-arrow flow-arrow-' + kind);
      ar.setAttribute('d', flowArrowD(p2, 5 + st.w * 1.6, 3.2 + st.w * 0.7));
      ar.setAttribute('fill', on ? '#e9eefc' : st.color);
      ar.dataset.kind = kind;
      ar.dataset.to = e.to;            // ★箭头挂在谁身上★（探针就断言这一条：只出现在被指向的那一端）
      ar.dataset.side = sd.ts;
      ar.dataset.x = String(Math.round(p2.x)); ar.dataset.y = String(Math.round(p2.y));
      wireLayer.appendChild(ar);
      const dot = document.createElementNS(SVGNS, 'circle');
      dot.setAttribute('class', 'flow-wire-dot' + (on ? ' on' : ''));
      dot.setAttribute('cx', p2.x); dot.setAttribute('cy', p2.y); dot.setAttribute('r', 3.2);
      dot.setAttribute('fill', on ? '#e9eefc' : st.color);
      wireLayer.appendChild(dot);
    });
  }
  function makeNodeEl(n) {
    const d = el('div', 'flow-node');
    d.dataset.id = n.id;
    const head = el('div', 'flow-node-head');
    const ic = el('span', 'flow-node-icon', '');
    const ti = el('span', 'flow-node-title', '');
    head.appendChild(ic); head.appendChild(ti);
    // ★2026-09-27 卡片改版（用户原话：「内容卡片只显示标题以及对应的图片视频或者音频以及提示，
    //   文案内容卡片只显示标题以及提示。其他卡片也要美观」）★
    //   一张卡从上到下**只有这四行**：
    //     ① 标题行（图标 + 名字，12px/600，超出省略号）—— head
    //     ② 媒体位（video/image 有真文件 ⇒ 真缩略图/首帧；没有文件 ⇒ 一枚小而克制的类型徽标「视频 · MP4」）
    //        ⚠ 文案卡（type=text）与方式/工具/看板/文件夹卡**没有这一行**（整个不显示，卡片自然矮一截）
    //     ③ 提示行（**唯一一行**要求文字 = 第一句 ~40 字，见 flowHintOf；没有要求文字就整行不显示）
    //     ④ 状态行（状态点 + 文件/端口/待生成 —— 完成指示灯就长在这一行的点上，不能动）
    //   删掉的四行（.flow-node-note / -method / -plot / -seg）里的信息**一个都没丢**：
    //     · 描述 / 情节 / 要做什么 / 指令模板 / 默认干什么 —— 仍在右键「✎ 编辑节点」里，且整段进 d.title（悬停可见）；
    //     · 段落 / 起止秒 / 用途 / 格式 / 几步 —— 仍在 d.title 与「⧉ Markdown」导出里（导出走 flowFieldLines，没动）。
    //   为什么删：用户点名"卡片之间不要重复、同一个信息只出现一次"—— 旧卡片上"待生成"在副行和状态行各写了一遍，
    //     描述还占了 2 行 + 前 16 字一行（同一段话说三遍），卡片又高又糊。
    //   ⚠ 下面这些类名/属性**不许改**（改了就破既有能力）：`.flow-node-thumb`（updateThumb 按它找 + 视频首帧闸门）、
    //     `.flow-node-path/-dot/-file`（状态点 / 完成指示灯 / 端口探测）、`.flow-node-no`（主线角标）、
    //     `.flow-node-catbar`（左侧 2px 类色条）、`.flow-port-*`（四个接线口）、`data-id`（跑着灯的定位）。
    const md = el('div', 'flow-node-media', '');          // 媒体位（徽标宿主；有真图时让位给 .flow-node-thumb）
    md.style.cssText = 'display:none;margin:5px 0 0;line-height:0;';
    const bg = el('span', 'flow-node-badge', '');
    bg.style.cssText = 'display:inline-block;box-sizing:border-box;max-width:100%;padding:1px 7px;border-radius:999px;'
      + 'border:1px solid var(--border);background:rgba(127,140,170,.10);'
      + 'font-size:9.5px;line-height:15px;letter-spacing:.2px;color:var(--text-dim);'
      + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    md.appendChild(bg);
    // 真缩略图（图片类型 / 视频首帧）：用户要的"内容节点能预览"落到卡片上这一层。
    //   ⚠ 默认 display:none，只有 render() 确认"文件真的在 + 这个类型声明了 thumb"才显示并把图标换掉。
    const th = el('div', 'flow-node-thumb', '');
    th.style.cssText = 'display:none;margin:5px 0 1px;border-radius:4px;overflow:hidden;background:#0b0f18;'
      + 'line-height:0;pointer-events:none;';
    const hn = el('div', 'flow-node-hint', '');          // 提示行（一行；没有要求文字就整行不显示）
    hn.style.cssText = 'margin-top:3px;font-size:10.5px;line-height:1.35;color:var(--text-dim);'
      + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:none;';
    const pt = el('div', 'flow-node-path');              // 最后一行：文件名/端口状态 + 状态点
    const pd = el('span', 'flow-node-dot', '·');
    const pf = el('span', 'flow-node-file', '');
    pt.appendChild(pd); pt.appendChild(pf);
    d.appendChild(head); d.appendChild(md); d.appendChild(th); d.appendChild(hn); d.appendChild(pt);
    // 编号角标（右上角）：主线（seq 连线）串起来的顺序 ① ② ③ —— 和「⧉ Markdown」导出**同一份编号**。
    //   为什么非要有：用户"顺序不靠眼睛数位置" ⇒ 卡片上直接写死号码，导出和画面对得上。
    //   不在主线上的节点不显示（display:none），比如挂在旁边的依据/素材。
    const no = el('span', 'flow-node-no', '');
    no.style.cssText = 'position:absolute;top:-7px;right:-7px;min-width:16px;height:16px;padding:0 3px;'
      + 'border-radius:9px;font-size:10px;font-weight:700;line-height:16px;text-align:center;'
      + 'color:#0b0f18;display:none;pointer-events:none;box-shadow:0 0 0 2px var(--bg-panel,#141a26);';
    d.appendChild(no);
    // 类别标记（"让分类看得见"的第二处）：卡片**内侧**左边一条 2px 色条。
    // 为什么放内侧：卡片外层那 3px 左边框早就给了"类型自己的颜色"（那个观感要保留），
    //   绝对定位的 left:0 是相对 padding box ⇒ 类色条落在边框里面，两种颜色并排、谁也不盖谁。
    // 颜色在 render() 里按 cat 刷（这里只建元素，和别的字段一样"建一次、之后只改内容"）。
    const cb = el('span', 'flow-node-catbar', '');
    cb.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:2px;border-radius:2px 0 0 2px;'
      + 'pointer-events:none;';
    d.appendChild(cb);
    // 接线口：这个类开在哪儿几个面由类型的 sides 决定（左右=老样子 / 上下 / 四面都开）。
    // ⚠ 每个口**既能拖出线、也能被接线**（不用再分"这是输入口那是输出口"）：
    //    拖出去时记下从哪个面出发，接上时记下落在哪个面 → 边存 fs/ts，画线按面取锚点。
    flowSides(flowType(n.type)).forEach(side => {
      // 保留老的 in/out 类名只是为了让老 CSS（左口灰、右口蓝）继续生效，不影响行为
      const role = (side === 'l' || side === 't') ? ' flow-port-in' : ' flow-port-out';
      const sp = el('span', 'flow-port flow-port-' + side + role);
      sp.dataset.side = side;
      sp.title = side === 't' ? '上口：往上/往下连都行（控制台一般接在工作台上方）'
        : side === 'b' ? '下口：从这里拖出去就能连线'
          : side === 'l' ? '左口：别的节点连过来的地方'
            : '右口：从这里拖到下一个节点就能连线';
      sp.addEventListener('mousedown', (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation(); ev.preventDefault();
        dragWire = { from: n.id, side: side };
        tempWire.style.display = '';
        bindDrag();
      });
      d.appendChild(sp);
    });
    // 拖节点（按住节点任意处）= 移动；同时选中它
    d.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      sel = { type: 'node', id: n.id };
      render();
      d.classList.add('dragging');   // 拖动期间：过渡全停 + 悬浮那 2px 位移让位（见 styles.css 末尾追加段）
      dragMove = { n: n, mx: ev.clientX, my: ev.clientY, x0: n.x, y0: n.y, moved: false };
      bindDrag();
    });
    // 双击 = 把这个节点对应的东西摊到预览面板 / 打开软件 / 打开网页版窗口（四种 kind 都在这儿分叉，见 nodeTypeOpen）
    d.addEventListener('dblclick', (ev) => { ev.stopPropagation(); nodeTypeOpen(n); });
    // 右键 = 编辑 / 打开 / 删除（用户定的规矩：单击选中后再右击可以编辑节点）
    d.addEventListener('contextmenu', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      sel = { type: 'node', id: n.id };
      render();
      showMenu(ev.clientX, ev.clientY, nodeMenu(n));
    });
    return d;
  }
  // 卡片缩略图 / 视频首帧（用户要的"内容节点能预览"落到卡片这一层）。
  //   三件事决定"到底出不出图"：① 类型声明了 `thumb`（图片 'image' / 视频 'video'）；
  //   ② 路径写了、而且 pathStat 说文件真在（不在就别去拉图，省得留一个破图位）；
  //   ③ 视频还要过 FLOW_VIDEO_THUMB_MAX 这道数量闸门（首帧是真解码，图上十几个就够卡 —— 见那个常量的注释）。
  //   ⚠ 只在"路径变了"时才重建元素：拖动/选中会反复 render，每次重造 <video> 就会反复解码、画面直闪。
  function updateThumb(d, n, k) {
    const host = d.querySelector('.flow-node-thumb');
    const ic = d.querySelector('.flow-node-icon');
    if (!host) return;
    const st = pathStat[n.path];
    const okFile = !!(n.path && st && st.exists && !st.isDir);
    let mode = (k.thumb && okFile) ? k.thumb : '';
    if (mode === 'video') { if (thumbBudget <= 0) mode = ''; else thumbBudget--; }
    const key = mode ? (mode + '|' + n.path) : '';
    // ★2026-09-27 卡片改版★ 媒体位里的那枚**类型徽标**（"视频 · MP4"）：没有真图时占住媒体位 ——
    //   用户点名"没有文件就显示一个小而克制的类型徽标，不要一大片空白"。
    //   ⚠ 只给内容类**真有媒体位**的卡（video / image / audio）：文案卡按用户要求只有标题 + 提示。
    //   ⚠ 这两句必须排在下面那个 `dataset.tk === key` 的提前 return **之前** —— 徽标不随 key 变
    //     （它只在"有没有真图"之间切），放后面的话切图那一次徽标就会留在屏幕上或该出的时候不出。
    const cat = flowCatOf(k);
    const canSlot = !!(cat.id === 'content' && k.id !== 'text');
    const ext = flowFmtExt(n, k);
    const bTxt = canSlot ? (k.name + (ext ? ' · ' + String(ext).toUpperCase() : '')) : '';
    const slotEl = d.querySelector('.flow-node-media');
    const bdgEl = d.querySelector('.flow-node-badge');
    if (slotEl) slotEl.style.display = (bTxt && !mode) ? '' : 'none';
    if (bdgEl) bdgEl.textContent = bTxt;
    if (host.dataset.tk === key) return;          // 没变化，一个字都不动（这就是"不闪"的关键）
    host.dataset.tk = key;
    while (host.firstChild) host.removeChild(host.firstChild);
    if (ic) ic.style.display = mode ? 'none' : '';   // 有图就不摆图标（图标是"读不到图"时的兜底）
    if (!mode) { host.style.display = 'none'; return; }
    const url = flowFileUrl(n.path);
    // 图/首帧读不出来（文件坏了 / 编码浏览器不认 / 路径失效）时：藏掉媒体位、退回类型徽标
    //   —— ★用户点名的"不要一大片空白"★，这里是最容易漏的一条路：以前只把图标还原，媒体位是空的。
    const kill = () => {
      host.style.display = 'none'; host.dataset.tk = ''; if (ic) ic.style.display = '';
      if (slotEl && bTxt) slotEl.style.display = '';
    };
    if (mode === 'image') {
      const im = el('img', 'flow-node-thumb-img');
      im.alt = ''; im.loading = 'lazy';
      im.style.cssText = 'display:block;width:100%;height:84px;object-fit:cover;';
      im.onerror = kill;                          // 图坏了不留空位，退回图标
      im.src = url;                               // src 最后设：先挂 onerror 再给地址，免得瞬间失败接不住
      host.appendChild(im);
    } else {
      const vd = el('video', 'flow-node-thumb-video');
      vd.muted = true; vd.preload = 'metadata'; vd.playsInline = true;
      vd.style.cssText = 'display:block;width:100%;height:84px;object-fit:cover;background:#000;';
      // 只写 preload="metadata" 时常常只拿到时长、不出画面 ⇒ 元数据到了再跳到 0.1s，逼出第一帧
      vd.addEventListener('loadedmetadata', () => { try { vd.currentTime = 0.1; } catch (e) { /* ignore */ } });
      vd.onerror = kill;
      vd.src = url;
      host.appendChild(vd);
    }
    host.style.display = '';
  }
  // 卡片"活起来"的三样（用户要的"节点卡片要生动"）：① 鼠标悬浮 = 抬起来一点 + 描边换成类别色；
  //   ② 选中 = 同色发光（.flow-node.on 的发光在 styles.css 追加段里，用 --fc 变量取类别色）；
  //   ③ 拖节点时不加过渡（加了会跟手迟滞）⇒ 悬浮才挂 transition，离开就摘掉。
  function bindNodeHover(d) {
    if (d.dataset.hover === '1') return;          // 只挂一次（卡片是复用的）
    d.dataset.hover = '1';
    // 抬起来 = 在这份基础 transform（dataset.tf，现在是空串）后面追一句 translateY。
    //   ⚠ 这里**只许碰 transform**：位置在 left/top 上（见 render 的注释）——
    //   改前位置和动效共用 transform，拖完一移开鼠标就被 mouseleave 按旧值拉回拖动前的位置 = "乱跳"。
    //   为什么不写进 CSS 的 :hover：这串是内联的，CSS 里再写 transform 会被内联压掉。
    //   两个都要判 dragMove：拖动中让位（.dragging 还会把 transform 压成 none），别跟正在拖的卡片抢。
    d.addEventListener('mouseenter', () => { if (dragMove) return; d.style.transform = (d.dataset.tf || '') + ' translateY(-2px)'; d.classList.add('hover'); });
    d.addEventListener('mouseleave', () => { if (dragMove) return; d.classList.remove('hover'); d.style.transform = d.dataset.tf || ''; });
  }
  function render() {
    thumbBudget = FLOW_VIDEO_THUMB_MAX;           // 每帧重置视频首帧名额（谁先渲染谁先占）
    // ★2026-09-27★ 项目文件夹继承：每帧核一次 —— 「项目文件夹」填/改了，就把路径**写实**进各产物节点的「存到文件夹」
    //   （用户原话：填了项目文件夹，其他要生成路径文件的节点**自动为项目文件夹**；单个节点也能手改）。
    //   真的改动了才存盘（平时这一句零开销）；写盘走 flowSaveGraph 而不是 save()，免得依赖 const save 的初始化顺序。
    {
      const fdn = g.nodes.filter(x => x.type === 'folder')[0];
      if (flowSyncProjDir(g.nodes, fdn)) { try { flowSaveGraph(storeKey, g, snapDir); } catch (e) { /* 存不了也不影响这一帧 */ } }
    }
    // 主线编号：先按 seq 连线把顺序算出来（卡片的角标和「⧉ Markdown」导出共用这一份，见 flowSeqOrder）
    const seqOrder = flowSeqOrder(g);
    const seqNo = {};
    seqOrder.forEach((id, i) => { seqNo[id] = flowNum(i); });
    // 节点：先增改、再删（复用 DOM，拖动时不会重建）
    const seen = {};
    g.nodes.forEach(n => {
      seen[n.id] = true;
      let d = nodeEls[n.id];
      if (!d) { d = makeNodeEl(n); nodeEls[n.id] = d; world.appendChild(d); bindNodeHover(d); }
      const k = flowType(n.type);
      d.dataset.type = n.type;
      // ★位置只写 left/top（相对 .flow-world），transform 只留给悬浮动效★
      //   两件事写同一个属性 = "拖动乱跳"的真因（见 bindNodeHover / onDragMove 的注释，2026-09-21 修）。
      d.style.left = n.x + 'px';
      d.style.top = n.y + 'px';
      d.dataset.tf = '';                           // 悬浮"抬起来"叠在这串后面（位置已不在 transform 上 ⇒ 恒为空）
      d.dataset.id = n.id;                         // ★「正在跑」的闪烁靠它找节点（见 pollRunning）
      // ★2026-09-27 用户点名：「哪一步在执行，哪一步就要有信号」★
      //   以前只靠 pollRunning 每 2 秒贴 `.run` ⇒ 面板一重建/一 dispose（导入、切场景、热重载、另一个窗口的旧实例）
      //   灯就再也不亮。现在**重绘时也认一次**：图里存着 running 名单（`g.running`，由 _标记运行.mjs 同步写进快照）
      //   ⇒ 任何一次 render 都会把灯带上，跟轮询在不在跑无关。
      if (g && Array.isArray(g.running) && g.running.indexOf(String(n.id)) >= 0) d.classList.add('run');
      d.style.borderLeftColor = k.color;
      const cat = flowCatOf(k);
      d.style.setProperty('--fc', cat.color);      // 悬浮描边 / 选中发光都取这个类别色
      // 图标位：有官网图标（k.img）就放 <img>，没有就放单字；图挂了自动退回单字（见 flowIconInto）
      flowIconInto(d.querySelector('.flow-node-icon'), k);
      d.querySelector('.flow-node-title').textContent = n.name || k.newName;
      const nt = d.querySelector('.flow-node-note');
      if (nt) nt.style.display = 'none';           // 旧的多行正文（老实例/热重载残留）一律不显示
      // ★2026-09-27 卡片改版★ 卡片上只刷两样（标题上一行已经写了）：**提示行** + **状态行**。
      //   提示行 = 该节点「要求文字」的**第一句**（flowHintOf / flowReqText），全类型一套口径：
      //     内容卡 = 情节 / 描述；方式卡 = 要做什么 / 指令模板；工具卡 = 默认干什么；预设卡 = 指令模板。
      //     **文案卡（type=text）就只有标题 + 提示**（用户点名"正文一律不显示"）—— 所以这里没有按类型分叉。
      //     ⚠ 唯一的例外是「项目文件夹」：用户点名"文件夹=路径一行" ⇒ 不印提示（状态行里就是那条路径）。
      //   段落/起止秒/用途/格式/几步、以及方式（谁把它做出来）不再印在卡片上（用户要"同一个信息只出现一次"、
      //   卡片不许又高又糊）—— 它们全部留在 d.title（悬停看全文）和「⧉ Markdown」导出里，一个字都没丢。
      const reqTxt = (k.kind === 'dir') ? '' : flowReqText(n, k);
      const hintTxt = flowHintOf(reqTxt);
      const hn = d.querySelector('.flow-node-hint');
      hn.textContent = hintTxt;
      hn.style.display = hintTxt ? '' : 'none';
      hn.title = hintTxt ? ('要求（卡片只印第一句，全文见下）：\n' + String(reqTxt)) : '';
      // 最后一行：这个节点对应的"东西"现在什么样。三种问法（另有一种没有状态点，见 nodeStatus）：
      //   文件类（文案/视频/HTML/剪映/OBS）= 文件在不在：· 没填 / … 查中 / ✓ 在 / ⚠ 找不到
      //   网页类（控制台/工作台）= 端口通不通：● 绿=在跑 / ● 红=没运作（用户点名的"运行绿点、没运作红点"）
      //   网页版 AI（5 个免费站）= **不查**（它没有真实文件/地址），只写"双击打开"
      const st = nodeStatus(n, k);
      const dot = d.querySelector('.flow-node-dot');
      dot.textContent = st.dot;
      dot.className = 'flow-node-dot ' + st.cls + (st.live ? ' live' : '');
      const pf = d.querySelector('.flow-node-file');
      pf.textContent = st.text;
      pf.classList.toggle('none', !st.has);
      // 类别标记：色条按 cat 刷；颜色/说明都从 FLOW_CATS 现取（以后加类型不用动这里）
      d.querySelector('.flow-node-catbar').style.background = cat.color;
      // 方式链（★从连线现算★，2026-09-26 用户点名改：那个是靠连线得到的）：落在本节点上的**方式线（how）**
      //   来源 = 谁把它做出来（flowHowChain 按 x 从左到右排）。2026-09-27 起不再单独占卡片一行（用户要卡片清爽），
      //   改为进 d.title —— 连线本身在画布上看得见，文字版在这一处 + 导出里那份都还在。
      const howChain = flowHowChain(g, n.id);
      const howNm = x => (x.name || flowType(x.type).newName);
      const howTxt = howChain.length ? ('→ 用 ' + howChain.map(howNm).join(' → ')) : '';
      updateThumb(d, n, k);                        // 媒体位：真缩略图 / 视频首帧 / 没有文件时的类型徽标
      // 主线编号角标：不在主线上（seqOrder 里没有）就不显示
      const no = d.querySelector('.flow-node-no');
      const nn = seqNo[n.id] || '';
      no.textContent = nn;
      no.style.display = nn ? '' : 'none';
      no.style.background = cat.color;
      no.title = nn ? ('主线第 ' + nn + ' 段（按主线的顺序，和「⧉ Markdown」导出里那个号一致）') : '';
      // 悬停看全文（卡片上被"只印第一句 / 只印一行"省掉的东西，全在这儿找回来）：
      //   要求全文（描述/情节/要做什么/指令/默认干什么，一节一行）+ 关键字段一行（段落·秒数·用途·几步）+ 方式链。
      //   ⚠ 这一段就是"卡片变干净了但信息没丢"的兜底，别省。
      const subTxt = flowSubLine(n, k);
      const tlTxt = flowAiLines(n, k).map(x => x.label + '：' + x.text).join('\n');
      d.title = (n.name || k.newName)
        + (n.desc && flowAiLines(n, k).every(x => x.key !== 'desc') ? '\n' + String(n.desc) : '')
        + (tlTxt ? '\n' + tlTxt : '')
        + (subTxt ? '\n' + subTxt : '')
        + (howTxt ? '\n' + howTxt : '')
        + '\n' + st.tip
        + '\n分类：' + cat.name + '（' + cat.id + '）—— ' + cat.hint
        + '\n类型：' + k.name + '（' + k.id + '）'
        + '\n接线口：' + flowSides(k).map(s => ({ l: '左', r: '右', t: '上', b: '下' }[s])).join(' / ')
        + '（右=主线出 / 左=主线入 / 下=方式 / 上=依据）'
        + '\n双击：' + (k.kind === 'file' ? '在预览面板里打开这个文件'
          : k.kind === 'url' ? '在预览面板里打开这个页面'
            : k.kind === 'webai' ? '打开顶栏那个同款的免费网页版窗口（同一个登录态，不花 API token）'
              : k.kind === 'preset' ? '把这套做法摊到预览面板（步骤清单 + 指令模板，只读）'
                : '直接打开这个软件');
      d.classList.toggle('on', !!(sel && sel.type === 'node' && sel.id === n.id));
    });
    Object.keys(nodeEls).forEach(id => {
      if (!seen[id]) { try { world.removeChild(nodeEls[id]); } catch (e) { /* ignore */ } delete nodeEls[id]; }
    });
    drawWires();
    stat.textContent = '节点 ' + g.nodes.length + ' · 连线 ' + g.edges.length + ' · ' + Math.round(view.k * 100) + '%';
    renderCatStat();
  }
  // 工具栏右边那行分类统计：「内容 3 · 方式 2 · 工具 8 · 看板 1」（名字去掉"节点"二字，短；数字按图里现有节点数）
  function renderCatStat() {
    const cnt = {};
    g.nodes.forEach(n => {
      const c = flowCatOf(flowType(n.type)).id;
      cnt[c] = (cnt[c] || 0) + 1;
    });
    catStat.textContent = FLOW_CATS.map(c => c.name.replace('节点', '') + ' ' + (cnt[c.id] || 0)).join(' · ');
  }
  // 第三行 + 状态点的内容（按类型分几种问法，见 render 里的注释）
  function nodeStatus(n, k) {
    // 网页版 AI 节点：**没有真实文件/地址**（用户点名"不要给它文件状态点"）⇒
    // 状态点留空，第三行只写它是干什么的（不然那一行会是"未设路径（右键编辑）"，误导人）。
    if (k.kind === 'webai') {
      return {
        dot: '', cls: 'none', has: true,
        text: '免费网页版 · 双击打开',
        tip: '顶栏同款窗口（站点 key：' + (k.webaiKey || '？') + '）：同一个登录态、不花 API token'
      };
    }
    // 项目文件夹节点（kind:'dir'）：它自己**就是**一个文件夹 ⇒ 第三行写"双击打开"，**不做文件 stat**
    //   （拿目录去 stat 只会报"找不到"，反而误导人）。
    if (k.kind === 'dir') {
      const dp = String(n.path || '').trim();
      return {
        dot: dp ? '●' : '·', cls: dp ? 'ok' : 'none', has: true,
        text: dp ? ('双击打开 · ' + dp) : '还没填文件夹路径（右键「✎ 编辑节点」）',
        tip: dp ? ('双击用资源管理器打开：' + dp) : '把文件夹路径填上（写到文件夹本身，例：<资料库>'
      };
    }
    // 固定流程预设节点：也**没有文件/地址**（它的"内容"就是那几行步骤）⇒ 同 webai 的处理，
    // 第三行写"双击摊开这套做法 + 几步"，让人一眼知道它是什么、点下去会发生什么。
    if (k.kind === 'preset') {
      const cnt = flowPresetSteps(n.steps).length;
      return {
        dot: '', cls: 'none', has: true,
        text: '预设 · ' + (cnt ? cnt + ' 步' : '还没写步骤') + ' · 双击预览',
        tip: '固定流程预设：' + (cnt ? cnt + ' 步做法' : '还没写步骤（右键编辑）')
          + '\n预览形式：' + (String(n.preview || 'text') === 'canvas' ? '流程图小图' : '文字说明')
      };
    }
    const net = !!(k.kind === 'url' && k.probe);
    // ★素材性质=待生成（2026-09-23 第七轮 + 修正）：这个节点还没文件、也不该报"没填路径"红点 ——
    //   它的"目标"是生成一个文件，状态点改显示「◎ 待生成 → 存到 <文件名>」（文件名没填则提示补）。
    if (String(n.mode || '').trim() === FLOW_MODE_GEN) {
      const f = String(n.fname || '').trim();
      const seg = flowDirSeg(flowDirOf(n)) || f;
      return {
        dot: '◎', cls: 'gen', has: true,
        text: '待生成 → 存到 ' + (seg || '（还没填）'),
        tip: '素材性质：待生成 → 存到文件夹'
          + (String(flowDirOf(n)).trim() ? '\n存到文件夹：' + flowDirOf(n) + (String(n.dir || '').trim() ? '' : '（跟随项目文件夹）') : '')
          + (f ? '\n生成的文件名：' + f + (flowFmtExt(n, k) ? '.' + flowFmtExt(n, k) : '') + '（格式：' + (String(n.format || '').trim() || '默认') + '）' : '\n⚠ 还没填生成的文件名（右键编辑 → 「生成的文件名」）')
      };
    }
    // ★2026-09-27 卡片改版（顺手修的一处"卡片在说假话"）★
    //   节点自己没填路径时，**退回类型表里那个默认目标**（工具类都有：剪映/OBS=桌面快捷方式、控制台/工作台=本机地址）。
    //   为什么必须退回：① 建节点时 addNode 本来就把 `t.path || t.url` 抄到节点上了，老图/模板里常见是空的；
    //   ② 双击（nodeTypeOpen）走的**就是这个兜底** ⇒ 卡片写"未设程序"、双击却能打开，两处自相矛盾。
    //   ⚠ 只影响"节点空 + 类型有默认"的那几种（剪映/OBS/控制台/工作台）；产物节点没有类型级 path，行为一个没变。
    const nPath = String(n.path || '').trim() || String(k.path || k.url || '').trim();
    if (nPath === '') {
      return net
        ? { dot: '●', cls: 'err', live: true, has: true, text: '没填地址（右键编辑）', tip: '地址：' + (k.url || '（还没填）') }
        : { dot: '·', cls: 'none', has: false, text: k.kind === 'file' ? '未设路径（右键编辑）' : '未设程序（右键编辑）', tip: '目标：（还没填）' };
    }
    if (net) {
      // 探哪个口：优先按节点自己填的地址算（用户改了地址就得探新的），算不出来才用类型的默认口
      const pp = flowUrlPort(nPath) || k.probe;
      const s = netStat[pp.host + ':' + pp.port];
      if (!s) return { dot: '●', cls: 'wait', live: true, has: true, text: '正在看端口 ' + pp.port + '…', tip: '地址：' + nPath };
      if (s.noApi) return { dot: '●', cls: 'wait', live: true, has: true, text: '要重启一次 GUI 才能看状态', tip: '地址：' + nPath };
      return {
        dot: '●', cls: s.open ? 'ok' : 'err', live: true, has: true,
        text: (s.open ? '在跑' : '没运作') + '（端口 ' + pp.port + '）',
        tip: '地址：' + nPath + '\n端口 ' + pp.port + '：' + (s.open ? '通（在跑）' : '不通（没运作）')
      };
    }
    const stt = pathStat[nPath];
    return {
      dot: !stt ? '…' : (stt.exists && !stt.isDir ? '✓' : '⚠'),
      cls: !stt ? 'wait' : (stt.exists && !stt.isDir ? ' ok' : ' bad'),
      has: true,
      text: flowPathParts(nPath).file,
      tip: (k.kind === 'app' ? '程序：' : '文件：') + nPath
        + (String(n.path || '').trim() ? '' : '（节点没填，用的是类型默认目标）')
        + (stt ? (stt.exists ? (stt.isDir ? '\n⚠ 这是个文件夹' : '\n✓ 在，' + fmtSize(stt.size || 0)) : '\n⚠ 找不到') : '')
    };
  }
  const toWorld = (cx, cy) => {
    const r = viewport.getBoundingClientRect();
    return { x: (cx - r.left - view.x) / view.k, y: (cy - r.top - view.y) / view.k };
  };
  // 拖动期间才挂 window 监听（不拖动就一个监听都没有，避免长驻监听互相打架）
  function bindDrag() {
    window.addEventListener('mousemove', onDragMove);
    window.addEventListener('mouseup', onDragUp);
  }
  function unbindDrag() {
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onDragUp);
  }
  function onDragMove(ev) {
    if (dragMove) {
      const dx = (ev.clientX - dragMove.mx) / view.k, dy = (ev.clientY - dragMove.my) / view.k;
      if (!dragMove.moved && Math.abs(dx) + Math.abs(dy) < 1.5) return;   // 手抖不算拖动
      dragMove.moved = true;
      dragMove.n.x = Math.round(dragMove.x0 + dx);
      dragMove.n.y = Math.round(dragMove.y0 + dy);
      const d = nodeEls[dragMove.n.id];
      // 位移 = 起手记下的逻辑坐标 + 鼠标位移（统一除以画布缩放），**直接写 left/top**：
      //   跟 render() 同一个属性、同一个数据来源 ⇒ 谁后写都是同一个值，不会互相打架。
      //   ⚠ 这里绝不碰 transform（那是悬浮动效的地盘；改前两边一起写，松手/移开就会跳回去）。
      if (d) { d.style.left = dragMove.n.x + 'px'; d.style.top = dragMove.n.y + 'px'; }
      drawWires();
    } else if (dragPan) {
      view.x = dragPan.vx + (ev.clientX - dragPan.mx);
      view.y = dragPan.vy + (ev.clientY - dragPan.my);
      applyView();
    } else if (dragWire) {
      const a = nodeById(dragWire.from);
      const d = nodeEls[dragWire.from];
      if (!a || !d) return;
      const s = nodeSize(dragWire.from);
      // 拖着的那头：从这个节点的"出发面"长出去（从下口拖就从下面长）
      const p1 = flowScreen(flowAnchor(a, s, dragWire.side), view);
      const t = toWorld(ev.clientX, ev.clientY);
      // 另一头跟着鼠标：方向给 0，贝塞尔就自然收在指针上
      const p2 = { x: t.x * view.k + view.x, y: t.y * view.k + view.y, dx: 0, dy: 0 };
      tempWire.setAttribute('d', flowWireD(p1, p2));
      // 悬停高亮目标节点的接线口（四面都要亮，不再是只亮左口）
      const over = hitTest(ev.clientX, ev.clientY);
      Object.keys(nodeEls).forEach(id => {
        const hot = !!(over && over.id === id && id !== dragWire.from);
        nodeEls[id].querySelectorAll('.flow-port').forEach(sp => {
          sp.classList.toggle('hot', hot && (!over.side || sp.dataset.side === over.side));
        });
      });
    }
  }
  function onDragUp(ev) {
    if (dragMove) {
      // 收尾：摘 .dragging 的同时把"按住之前那一刻的悬浮抬起"也一起清掉。
      //   不清的话：mouseenter 早先写下的 translateY(-2px) 一直留在内联样式里，
      //   摘掉 .dragging 的一瞬间它会重新生效 ⇒ 松手时卡片弹起 2px（肉眼可见的小跳）。
      //   松手后卡片就平贴在拖到的位置；指针移开再悬停回来，悬浮动效照旧（见 bindNodeHover）。
      const d0 = nodeEls[dragMove.n.id];
      if (d0) { d0.classList.remove('dragging'); d0.classList.remove('hover'); d0.style.transform = d0.dataset.tf || ''; }
      if (dragMove.moved) save();
      dragMove = null;
    } else if (dragPan) {
      dragPan = null;
    } else if (dragWire) {
      const hit = hitTest(ev.clientX, ev.clientY);
      const from = dragWire.from, fSide = dragWire.side;
      dragWire = null;
      tempWire.style.display = 'none';
      Object.keys(nodeEls).forEach(id => {
        nodeEls[id].querySelectorAll('.flow-port').forEach(sp => sp.classList.remove('hot'));
      });
      const target = hit ? hit.id : null;
      if (target && target !== from) {
        const dup = g.edges.some(e => e.from === from && e.to === target);
        if (dup) say('这两个节点已经连过了');
        else {
          // 落在哪个口就从哪个口进；落在节点身上（没对准口）就按两边相对位置自动选面
          // ⚠ 自动选面只在"目标类型真有的口"里挑（flowEdgeSides 的第三个参数）——
          //   工具/方式类只有上下口，老算法会把线落到它的左边，箭头贴在一条没有口的边上，像坏了。
          const a = nodeById(from), b = nodeById(target);
          const auto = flowEdgeSides(a, nodeSize(from), b, nodeSize(target), flowType(b.type));
          const ts = hit.side || auto.ts;
          // ★落点自动定线型★（右口=主线 / 下口=方式 / 上口=依据）+ 把用户的这回手势**记进边**：
          //   这是"用户刚画的一条线"，不是对老图的推断 ⇒ 写进 localStorage 是应该的（推断才不许写回）。
          const kind = flowKindFromSide(ts);
          const e = { id: 'e' + Date.now().toString(36) + (seq++), from: from, to: target, fs: fSide || auto.fs, ts: ts, kind: kind };
          g.edges.push(e);
          save(); render();
          say('已连线 → ' + ((nodeById(target) || {}).name || '节点') + '（' + flowWireName(kind) + '线）');
          // 判完弹一个小气泡让人一键改成另两种（用户："判完弹一个小气泡让我一键改成另两种"）。
          //   气泡里点过 = 用户说了算 ⇒ 写进 e.kind；不点它就一直用落点判出来的那个。
          showKindBubble(ev.clientX, ev.clientY, e, b);
        }
      }
    }
    unbindDrag();
  }
  // 鼠标底下是哪个节点、压在哪个接线口上（压不到口就 side=''）
  function hitTest(cx, cy) {
    try {
      const e = document.elementFromPoint(cx, cy);
      if (!e || !e.closest) return null;
      const n = e.closest('.flow-node');
      if (!n) return null;
      const sp = e.classList && e.classList.contains('flow-port') ? e : e.closest('.flow-port');
      const m = sp ? /flow-port-([lrtb])\b/.exec(sp.className || '') : null;
      return { id: n.dataset.id, side: m ? m[1] : '' };
    } catch (err) { return null; }
  }
  function nodeUnder(cx, cy) {
    const h = hitTest(cx, cy);
    return h ? h.id : null;
  }
  // ---- 端口状态：控制台/工作台这类"本机网页"节点，定时看端口通不通 ----
  // 为什么要有它：用户点名"运行的时候加一个绿点表示状态，红点是未运作"。工作流在 ComfyUI 那边跑，
  // 宿主看不到它的内部状态，但"这个服务起没起"完全能看出来 —— 端口连得上就是绿的。
  // 一轮一个口最多探一次（去重），一轮没探完不发下一轮（netBusy），面板销毁时把定时器清掉。
  function netTargets() {
    const out = [];
    g.nodes.forEach(n => {
      const k = flowType(n.type);
      if (k.kind !== 'url' || !k.probe || !n.path) return;
      const pp = flowUrlPort(n.path) || k.probe;
      const key = pp.host + ':' + pp.port;
      if (out.indexOf(key) < 0) out.push(key);
    });
    return out;
  }
  async function pollNet() {
    const list = netTargets();
    if (!list.length || netBusy || disposed) return 0;
    const N = window.app && window.app.net;
    if (!N || !N.probe) {   // 主进程还是旧的（没重启过 GUI）：老实说，别假装是红的
      list.forEach(key => { netStat[key] = { open: false, noApi: true, at: Date.now() }; });
      render();
      return 0;
    }
    netBusy = true;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      const parts = list[i].split(':');
      let r = null;
      try { r = await N.probe(parts[0], Number(parts[1]), 1200); } catch (e) { r = null; }
      if (disposed) { netBusy = false; return n; }
      netStat[list[i]] = { open: !!(r && r.open), at: Date.now() };
      n++;
    }
    netBusy = false;
    if (!disposed) render();
    return n;
  }
  // ---- 节点对应的"真实东西"：双击 = 摊到预览面板 / 打开软件 ----
  const revealPath = (p) => {
    const A = window.app && window.app.app;
    if (A && A.revealPath) A.revealPath(p);
  };
  function launchApp(n, k) {
    const A = window.app && window.app.app;
    const p = String(n.path || k.path || '').trim();
    if (!p) { say('这个节点还没设程序路径 —— 右键「✎ 编辑节点」填一个'); openDialog(n); return; }
    if (!A || !A.openPath) { say('打不开：这台 GUI 还没重启过（宿主接口是新的）'); return; }
    A.openPath(p);
    say('已打开：' + flowPathParts(p).file + '（不做预览，它只是流程里的一环）');
  }
  // ---- 网页版 AI 节点（kind:'webai'）：双击 = 打开顶栏那排图标背后的同一个浮动窗口 ----
  // 为什么"复用顶栏那一个函数"而不是在画布这节另写一份：那个窗口连 webview 分区/登录态/释放内存
  // 都在顶栏那一节里管着，画布再建一份就是两套登录态、两份 guest 内存。所以顶栏那节在函数定义完
  // 之后**导出了一行** `window.__kunWebAiOpen`（见本文件 WEB_AI 那节末尾的注释），这里只调它。
  function openWebAi(n, k) {
    const key = String(k.webaiKey || '');
    const open = window.__kunWebAiOpen;
    if (typeof open !== 'function') {
      // 别静默失败：用户看到这句话就知道点一下标题栏的 ⟳ 就好（不需要重启 GUI）
      say('打不开：顶栏那套网页版窗口还没挂上（点一下标题栏的 ⟳ 重跑渲染器就好）');
      return;
    }
    let ok = false;
    try { ok = open(key, true) !== false; } catch (e) { ok = false; }
    if (!ok) { say('打不开：顶栏站点表里没有「' + key + '」这个 key（类型表里 webaiKey 要和 WEB_AI 一致）'); return; }
    // forceShow=true：已经开着就只是提到最前面，不会把它收起来（用户说的是"双击打开"）
    say('已打开「' + (n.name || k.name) + '」网页版窗口（同一个登录态，不花 API token）');
  }
  function nodeTypeOpen(n) {
    const k = flowType(n.type);
    if (k.kind === 'webai') { openWebAi(n, k); return; }   // 5 个免费网页版 AI：打开顶栏那个同款窗口
    if (k.kind === 'app') { launchApp(n, k); return; }     // 剪映 / OBS：直接开软件
    // ★2026-09-26★ 项目文件夹（kind:'dir'）：双击 = **直接用资源管理器打开这个文件夹**
    //   （不是"摊到预览面板"—— 文件夹在预览面板里没有意义）。排在下面那道"没填路径"检查**前面**，
    //   因为它要自己说清"这一栏该填文件夹、不是文件"。
    if (k.kind === 'dir') {
      const dp = String(n.path || '').trim();
      if (!dp) { say('这个项目文件夹节点还没填路径 —— 右键「✎ 编辑节点」填一个（写到**文件夹本身**，例：<资料库>'); openDialog(n); return; }
      // ★2026-09-26★ 用户点名："项目文件夹双击在预览里显示，内容文件视频和图片都要显示出来，
      //   然后双击具体的图片或者视频要播放展示" ⇒ **优先摊到预览面板**（列出文件夹内容、图片/视频带缩略图、
      //   双击就在面板里看/播）；这个场景没有预览面板时，才退回"直接用资源管理器打开"。
      const VP = flowFindView(previewId);
      if (VP) {
        VP.show({ kind: 'dir', path: dp, title: n.name || k.name, from: '流程画布' });
        say('预览面板里摊开这个文件夹：' + dp);
        return;
      }
      const A = window.app && window.app.app;
      if (A && A.openPath) { A.openPath(dp); say('这个场景没有预览面板 ⇒ 已用资源管理器打开：' + dp); return; }
      say('打不开：这个场景没有预览面板，宿主也没有打开能力');
      return;
    }
    // 固定流程预设**排在"没填路径"那道检查前面**：它本来就没有路径，
    //   放到后面就会先被"还没填文件路径"拦下来（这个顺序踩过一次，别再换回来）。
    if (k.kind === 'preset') {
      const VP = flowFindView(previewId);
      if (!VP) { say('这个场景里没有预览面板（场景 json 里给画布配 viewPanel 指过去）'); return; }
      openPreset(n, k, VP);
      return;
    }
    const p = String(n.path || '').trim();
    if (!p) {
      // ★2026-09-26：待生成的节点**故意**没有路径（要等生成出来才有）—— 别再说"还没填文件路径"（那句话是错的），
      //   直接说清楚"怎么才能预览到它"（用户点名要给 html 方式节点加"待生成"+可预览）。
      if (String(n.mode || '').trim() === FLOW_MODE_GEN) {
        say('这个节点是「待生成」：现在还没有文件可预览 —— 生成好之后把素材性质改回「' + FLOW_MODE_REF + '」并填上路径，就能双击预览');
        openDialog(n);
        return;
      }
      say(k.kind === 'url' ? '这个节点还没填地址 —— 右键「✎ 编辑节点」' : '这个节点还没填文件路径 —— 右键「✎ 编辑节点」填一个');
      openDialog(n);
      return;
    }
    const V = flowFindView(previewId);
    if (!V) { say('这个场景里没有预览面板（场景 json 里给画布配 viewPanel 指过去）'); return; }
    if (k.kind === 'url') {
      // 控制台 / 工作台：把网页摊到预览面板（在那儿看状态、跑工作流）
      pollNet();   // 顺手刷一下状态，双击后就该看到最新的点
      V.show({ url: p, title: n.name || k.name, kind: 'web', from: '流程画布' });
      say('预览面板里打开：' + (n.name || k.name));
      return;
    }
    V.show({ path: p, title: n.name || '', from: '流程画布' });
  }
  // 固定流程预设（kind:'preset'）：没有文件、没有地址，双击 = 把"这套做法"摊到预览面板。
  //   两种预览形式（节点上的 preview 字段，弹框里能选）：
  //     'text'   → **只读文字说明**（用 view 渲染器里最薄的那条"没有路径的 kind:'text'"支线）
  //     'canvas' → 一张**只读的静态小流程图**（renderers.view 里 kind:'preset' 那段，小方块 + 箭头）
  //   ⚠ 那张小图是预览、不是可编辑画布（要改就右键编辑这个节点的步骤）—— 用户明确要的是"看"。
  function openPreset(n, k, V) {
    const steps = flowPresetSteps(n.steps);
    const prompt = String(n.prompt || '').trim();
    const title = n.name || k.newName;
    if (String(n.preview || 'text') === 'canvas') {
      V.show({ kind: 'preset', steps: steps, prompt: prompt, title: title, from: '流程画布' });
    } else {
      const lines = [];
      steps.forEach((s, i) => lines.push((i + 1) + '. ' + s));
      if (prompt) { lines.push(''); lines.push('指令模板：'); lines.push(prompt); }
      if (!lines.length) lines.push('（这个预设还没写步骤 —— 右键「✎ 编辑节点」或在内置模板里挑一个）');
      V.show({
        kind: 'text', text: lines.join('\n'), title: title, from: '流程画布',
        note: '固定流程预设 · ' + steps.length + ' 步（只读：要改就右键编辑画布上这个节点）'
      });
    }
    say('预览面板里摊开：' + title + (steps.length ? '（' + steps.length + ' 步）' : ''));
  }
  // ---- 路径状态：异步查一遍（不阻塞画布），查完重画节点第三行 ----
  // 返回"这一轮真查了几个"：按钮点它好报一句实话（全都查过了就说没有要查的，别一直挂着"正在检查…"）
  async function checkPaths() {
    if (checking) { checkAgain = true; return -1; }
    const want = [];
    // 只查"文件类"的节点：控制台/工作台填的是网址（拿去 stat 一定报"找不到"），
    // 它们的状态走端口探测（netStat / pollNet）
    g.nodes.forEach(n => {
      const k = flowType(n.type);
      if (!n.path || k.kind === 'url' || pathStat[n.path] || want.indexOf(n.path) >= 0) return;
      want.push(n.path);
    });
    if (!want.length) return 0;
    checking = true;
    const F = window.app && window.app.file;
    if (!F || !F.stat) { want.forEach(p => { pathStat[p] = { exists: false, size: 0, noApi: true }; }); checking = false; render(); return want.length; }
    for (let i = 0; i < want.length; i++) {
      try {
        const r = await F.stat(want[i]);
        pathStat[want[i]] = { exists: !!r.exists, size: r.size || 0, isDir: !!r.isDir };
      } catch (e) { pathStat[want[i]] = { exists: false, size: 0 }; }
    }
    checking = false;
    if (!disposed) render();
    // 查的当儿又有人存了新路径（连着重填两个节点就会这样）⇒ 立刻补一轮。
    //   不补的话：后存的那个节点第三行永远是"…"、图片/视频也不出缩略图，用户只能去点 ⟳ 状态才看见
    //   —— 这正是本批"卡片要生动、状态要准"最容易被忽略的一环。
    if (checkAgain) {
      checkAgain = false;
      const more = await checkPaths();
      if (more > 0) return want.length + more;
    }
    return want.length;
  }
  // ★2026-09-26★ 待生成节点的**完成指示灯**（用户点名："每个节点带一个指示灯，完成好就是显示绿色、
  //   并改变内容为已有素材、然后自动定位文件"）：
  //   每 4 秒拿 `flowGenFull` 算出的目标路径去 stat 一次；文件一出现 ⇒ ① 切成「已有素材 · 参考」
  //   ② 把真实路径填进 path（双击就能预览/播放）③ 存盘 + 重画（灯自然变绿）④ 在画布上说一句。
  //   只在**真的出现**时才重画，平时完全不动界面（不会打扰拖动/连线）。
  async function checkGenDone() {
    const F = window.app && window.app.file;
    if (!F || !F.stat) return 0;
    let flipped = 0, names = [];
    for (const n of g.nodes) {
      if (String(n.mode || '').trim() !== FLOW_MODE_GEN) continue;
      const full = flowGenFull(n);
      if (!full) continue;
      let r = null;
      try { r = await F.stat(full); } catch (e) { r = null; }
      if (!r || !r.exists || r.isDir) continue;
      n.mode = FLOW_MODE_REF;      // 完成 ⇒ 素材性质自动改成「已有素材 · 参考」
      n.path = full;               // 完成 ⇒ 自动定位到这个真实文件
      flipped++;
      names.push(n.name || flowType(n.type).newName);
    }
    if (flipped) {
      save(); render(); checkPaths();
      say('✅ ' + names.join('、') + ' 已经生成 ⇒ 自动切成「' + FLOW_MODE_REF + '」并定位到文件（双击就能看/播）');
    }
    return flipped;
  }
  const genTimer = setInterval(() => { if (!disposed) checkGenDone(); }, 4000);
  // ★2026-09-26★ "正在跑"的闪烁指示（用户点名：豆包正在生成视频时，**豆包节点和那条视频节点都要闪**）。
  //   走**单独一个 running.json**（`{ids:["s1","t2"]}`），**绝不塞进 import.json** —— 那份一变就整页热重载，
  //   会把网页版窗口重挂、把正在跑的任务搞坏 ✗。这里只每 2 秒读一个小文件、给命中的节点加 `.run` 类，不动图、不重载。
  //   ★2026-09-27 改版（用户点名：「卡片左下角一个小灯 + 边框发亮就行，做得有科技感一点」）★
  //   旧那套是三处一起闪（第三行状态点闪 + 标题变黄 + 右上角一个「跑着」角标）⇒ 太吵、也不像"设备在跑"。
  //   现在只留两处**长在卡片自己身上**的表达：① 整圈边框青色呼吸发光；② 左下角一颗小灯（带一圈扩散光环 = 设备指示灯）。
  function ensureRunCss() {
    // 版本判据：点 ⟳ 只重新求值本文件、**不重建 DOM** ⇒ 旧那份 <style> 会留在 head 里；
    //   不比对版本的话，新样式永远加不进去（同 id 命中就 return 了）—— 这一步最容易漏，漏了就是"改了没变化"。
    //   ★2026-09-27 再改（用户反馈：「节点到哪里那里就闪烁，中间断了很多次」）★
    //   上一版给了三处**无限动画**（边框呼吸 + 小灯脉动 + 扩散光环）⇒ 在工作场景里看着就是"一直在闪"。
    //   现在**全部改成常亮**：灯亮着 = 在跑，靠颜色/外发光表达"科技感"，一点动画都不留（.run 类由 pollRunning 每 2 秒维持）。
    //   ★2026-09-27 三改（用户点名：「可以是呼吸闪烁」）★
    //   上一版全常亮 ⇒ 用户要"呼吸"：改成**一条 2.4 秒的平滑明暗脉动**（边框发光 + 小灯亮度/大小 + 光环扩散三处同一个节奏，
    //   ease-in-out 无限循环）。与最早那版"乱闪"的区别：**只有一个节奏、幅度收窄、绝不同步多个不同周期的动画**
    //   （那次 4 处不同周期一起动，看着就是"一直在闪、中间断了很多次"）。
    //   ⚠ `.run` 类仍由 pollRunning 每 2 秒无条件重贴 —— 重绘会重建节点 DOM、把类丢掉，这才是"灯灭掉"的真原因，跟动画无关。
    const VER = 'v4-lamp-breath';
    const old = document.getElementById('kun-flow-run-css');
    if (old && old.getAttribute('data-ver') === VER) return;
    if (old && old.parentNode) old.parentNode.removeChild(old);
    const st = document.createElement('style');
    st.id = 'kun-flow-run-css';
    st.setAttribute('data-ver', VER);
    st.textContent = [
      // 呼吸的关键帧：三处共用同一个 2.4s 节奏（只有明暗/大小在变，位置不动 ⇒ 不会"跳"）
      '@keyframes kunBreathGlow{'
        + '0%,100%{box-shadow:0 0 0 1px rgba(77,226,255,.55),0 0 10px rgba(77,226,255,.22),inset 0 0 12px rgba(77,226,255,.06),0 2px 10px rgba(0,0,0,.38);}'
        + '50%{box-shadow:0 0 0 1px rgba(77,226,255,.95),0 0 26px rgba(77,226,255,.55),inset 0 0 22px rgba(77,226,255,.16),0 2px 10px rgba(0,0,0,.38);}}',
      '@keyframes kunBreathLamp{0%,100%{opacity:.7;transform:scale(.9);}50%{opacity:1;transform:scale(1.08);}}',
      '@keyframes kunBreathRing{0%,100%{opacity:.22;transform:scale(.86);}50%{opacity:.62;transform:scale(1.14);}}',
      // 边框：青色呼吸发光（常亮的底色仍在 0% 帧里，所以"最暗的时候也是亮着的"，不会看着断掉）
      '.flow-node.run{border-color:#4de2ff !important;animation:kunBreathGlow 2.4s ease-in-out infinite;}',
      // 左下角小灯：径向渐变的灯芯（左上角高光）+ 双层外发光；半嵌在卡片角上（左/下各出框 4px），不占内容行的位置
      //   transform-origin 定在灯自己中心，缩放才像"呼吸"而不是"往右下长"
      '.flow-node.run::before{content:"";position:absolute;left:-4px;bottom:-4px;width:9px;height:9px;border-radius:50%;pointer-events:none;'
        + 'transform-origin:center;'
        + 'background:radial-gradient(circle at 35% 32%,#f2ffff 0 20%,#4de2ff 55%,#137fa6 100%);'
        + 'box-shadow:0 0 7px rgba(77,226,255,.95),0 0 16px rgba(77,226,255,.55);'
        + 'animation:kunBreathLamp 2.4s ease-in-out infinite;}',
      // 小灯外一圈细光环（设备指示灯的"灯罩"感）：跟着同一个节奏轻轻扩散/收拢
      '.flow-node.run::after{content:"";position:absolute;left:-7px;bottom:-7px;width:15px;height:15px;border-radius:50%;pointer-events:none;'
        + 'transform-origin:center;border:1px solid rgba(77,226,255,.45);'
        + 'animation:kunBreathRing 2.4s ease-in-out infinite;}',
      // 被选中的跑着节点：边框交回给"选中"那圈（--fc），只保留呼吸的青色外发光提示它还在跑
      '.flow-node.run.on{border-color:var(--fc) !important;'
        + 'animation:kunBreathGlowOn 2.4s ease-in-out infinite;}',
      '@keyframes kunBreathGlowOn{'
        + '0%,100%{box-shadow:0 0 0 1px var(--fc),0 6px 20px rgba(0,0,0,.5),0 0 10px rgba(77,226,255,.20);}'
        + '50%{box-shadow:0 0 0 1px var(--fc),0 6px 20px rgba(0,0,0,.5),0 0 20px rgba(77,226,255,.50);}}',
      // 系统里开了"减少动态效果"就退回常亮（无障碍 + 有人就是嫌动）
      '@media (prefers-reduced-motion: reduce){'
        + '.flow-node.run,.flow-node.run::before,.flow-node.run::after,.flow-node.run.on{animation:none !important;}}',
      // ---- 换步的"丝滑"收尾（★必须排在 .run 之后★：选择器权重相同，靠后者覆盖前者）----
      //   熄灭：`.run-out` 期间还在 `.run` 上，用一条 forwards 动画把三处一起淡掉（面板不上暗、只淡灯和光）
      '.flow-node.run-out{animation:kunGlowOut .4s ease-out forwards !important;}'
        + '.flow-node.run-out::before{animation:kunLampOut .4s ease-out forwards !important;}'
        + '.flow-node.run-out::after{animation:kunRingOut .4s ease-out forwards !important;}',
      '@keyframes kunGlowOut{to{box-shadow:0 0 0 1px rgba(77,226,255,0),0 0 0 rgba(77,226,255,0),inset 0 0 0 rgba(77,226,255,0),0 2px 10px rgba(0,0,0,.38);}}',
      '@keyframes kunLampOut{to{opacity:0;transform:scale(.55);}}',
      '@keyframes kunRingOut{to{opacity:0;transform:scale(1.5);}}',
    ].join('\n');
    (document.head || document.body).appendChild(st);
  }
  // ★多画布★ running.json 的路径**按当前 storeKey 现算**（以前是挂载时算死的 ⇒ 切了画布还会去读上一张的灯）。
  const runPathOf = (key) => (snapDir ? flowSnapFile(key, snapDir, 'running.json') : '');
  let runIds = [];
  async function pollRunning() {
    const F = window.app && window.app.file;
    const runPath = runPathOf(storeKey);
    if (!runPath || !F || !F.read) return;
    let ids = [];
    try {
      const r = await F.read(runPath);
      if (r && r.ok && r.text) { const o = JSON.parse(r.text); ids = (o && Array.isArray(o.ids)) ? o.ids.map(String) : []; }
    } catch (e) { ids = []; }
    // ⚠ 不能"ids 没变就 return"（2026-09-27 修）：画布重绘（导入 / 切面板 / 热重载）会把节点 DOM 重建一次，
    //   那一刻 `.run` 就没了，而 ids 没变 ⇒ 灯**再也不会亮回来**，用户看到的就是"断了很多次"。
    //   代价只是每 2 秒给十几个节点 toggle 一次 class，可忽略。
    runIds = ids;
    // 🔍 诊断心跳（临时）：轮询每次都会写这个小文件 —— 用来远程确认"这个画布实例的轮询到底跑没跑"。
    //   看到它一直在更新 = 轮询活着（那问题在贴类/样式）；一直不出现 = 轮询没跑（得换机制）。
    try { flowSnapWrite(storeKey, snapDir, 'beat.json', String(Date.now()) + ' ids=' + ids.join(',')); } catch (e) { /* ignore */ }
    // 名单也塞进图里（g.running）：这样下一次重绘（导入/切场景/热重载）能直接把灯带上，
    // 不依赖"这个面板实例的轮询还活着"（用户 2026-09-27：灯必须跟着执行步骤走）。
    try { g.running = ids; } catch (e) { /* ignore */ }
    ensureRunCss();
    // 样式到底进没进去 —— 决定要不要补一层静态内联发光（进去了就**纯 CSS 呼吸**，别用内联压住动画）
    const cssOk = !!document.getElementById('kun-flow-run-css');
    if (!ids.length) {
      // 全清：也走下面的渐隐，不要"啪一下全黑"
    }
    // ★2026-09-27 用户点名：「要实时对应，节点完成换节点要丝滑」★
    //   丝滑 = 旧节点**渐隐**、新节点**同时**接管，中间不许出现"两边都没灯"的空档。
    //   做法：熄灭不直接摘 `.run`，先挂 `.run-out`（CSS 里 400ms 渐隐，见 ensureRunCss），等它放完再摘；
    //   若这当中它又被点亮（下一轮 0.6s 内），立刻撤掉 `.run-out` 继续呼吸 ⇒ 连续换步看着是一口气交接。
    g.nodes.forEach((n) => {
      const el2 = document.querySelector('.flow-node[data-id="' + n.id + '"]');
      if (!el2) return;
      const on = ids.indexOf(String(n.id)) >= 0;
      const was = el2.classList.contains('run');
      if (on) {
        if (!was || el2.classList.contains('run-out')) { el2.classList.remove('run-out'); el2.classList.add('run'); }
        // ★简单 + 稳（用户 2026-09-27：「光效可以简单一点，保证稳定」）★
        //   只做一件事：给卡挂 `.run`，动画全在 CSS 里（呼吸）；**不再写内联样式** ——
        //   上一版内联 box-shadow 反而压住了动画，看着就是"只闪一下然后一直亮着"。
        //   唯一的兜底：万一样式没注入成功（cssOk=false），才补一层静态内联发光，保证"至少看得出哪步在跑"。
        if (!cssOk) {
          try {
            el2.style.borderColor = '#4de2ff';
            el2.style.boxShadow = '0 0 0 2px rgba(77,226,255,.85), 0 0 18px rgba(77,226,255,.45)';
          } catch (e) { /* ignore */ }
        } else if (el2.style.boxShadow) { el2.style.borderColor = ''; el2.style.boxShadow = ''; }
      } else if (was && !el2.classList.contains('run-out')) {
        el2.classList.add('run-out');
        el2.__runT = setTimeout(() => {
          try { el2.classList.remove('run', 'run-out'); el2.style.borderColor = ''; el2.style.boxShadow = ''; } catch (e) { /* ignore */ }
        }, 420);
      }
    });
  }
  // 0.6 秒一轮：用户要"实时对应"（原来是 2 秒 ⇒ 换步时肉眼能看出滞后）。
  //   代价 = 每秒不到两次小文件读，可忽略；DOM 只在**状态真变**时才动（上面那圈判断），所以不会把卡片刷花。
  const runTimer = setInterval(() => { if (!disposed) pollRunning(); }, 600);
  setTimeout(() => { if (!disposed) pollRunning(); }, 120);
  const fmtSize = (n) => (n < 1024 ? n + ' B' : (n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'));

  // ---- 右键菜单 / 「＋ …节点 ▾」下拉（同一套渲染，节点菜单、空白菜单、三类添加菜单都走它）----
  let menuEl = null;
  function closeMenu() { if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl); menuEl = null; }
  // 菜单项 = 图标（有官网图标就放图，否则单字）+ 名字 + 一句 tip（tip 直接取类型表的 `tip`，不另写一份）。
  // 结构：第一行「图标 名字」，tip 换行缩进在下面（flex-wrap + flex:0 0 100%）。
  function menuItem(it) {
    const b = el('button', 'flow-menu-item' + (it.danger ? ' danger' : '') + (it.off ? ' off' : ''), '');
    b.type = 'button';
    if (it.img || it.icon) {
      const ic = el('span', 'flow-menu-ic', '');
      flowIconInto(ic, { img: it.img, icon: it.icon }, 'flow-menu-img');
      b.appendChild(ic);
    }
    b.appendChild(el('span', 'flow-menu-text', it.label));
    if (it.tip) { b.appendChild(el('span', 'flow-menu-tip', it.tip)); b.title = it.tip; }
    if (it.off) b.disabled = true;
    else b.addEventListener('click', () => { closeMenu(); it.run(); });
    return b;
  }
  function showMenu(cx, cy, items) {
    closeMenu();
    const m = el('div', 'flow-menu');
    items.forEach(it => {
      if (it.sep) { m.appendChild(el('div', 'flow-menu-sep', '')); return; }
      // 分组小标题：不是按钮、点不动，只是给这一摞选项起个名（空白右键菜单按三类分组时用）。
      if (it.group) {
        const gi = el('div', 'flow-menu-group', it.group);
        gi.style.cssText = 'padding:5px 9px 2px;font-size:10px;font-weight:700;letter-spacing:.4px;'
          + 'color:var(--text-dim);opacity:.85;cursor:default;';
        if (it.title) gi.title = it.title;
        m.appendChild(gi);
        return;
      }
      m.appendChild(menuItem(it));
    });
    viewport.appendChild(m);
    // ★"能上下滑动 + 不能超出可视区"（用户 2026-09-21 点名的第二件事）★
    // ① 先定高度上限：46vh 与"面板本身多高"取小。8 项的工具菜单在矮面板里靠它**变成可滚动**，
    //    而不是把下面几项顶到 .flow-viewport 外面 —— 那一层是 overflow:hidden，溢出的项**既看不见也点不着**。
    // ② 再摆位：默认贴着触发点往下；**下方放不下就向上弹**（工具栏在面板最下面一行时也能完整操作）；
    //    上下都不够（面板很矮）就夹在视口里，并把高度收到真正可用的大小，剩下的交给滚动条。
    // 内联写 max-height/overflow-y（而不是只靠 styles.css）：这样"能不能滚""会不会出界"跟样式表加载无关，
    //   离屏自检读内联样式也能验证（styles.css 末尾另有一份同口径的规则，负责滚动条外观）。
    const r = viewport.getBoundingClientRect();
    const capH = Math.max(90, Math.min(Math.round((window.innerHeight || 800) * 0.46), Math.round(r.height - 8)));
    m.style.maxHeight = capH + 'px';
    m.style.overflowY = 'auto';
    m.style.overscrollBehavior = 'contain';   // 滚到菜单尽头别把画布/整页跟着滚
    let left = Math.max(4, Math.min(cx - r.left, r.width - m.offsetWidth - 6));
    let top = cy - r.top;
    const mh = m.offsetHeight;
    if (top + mh + 6 > r.height && top - mh - 2 >= 4) top = top - mh - 2;   // ← 向上弹
    if (top + mh + 6 > r.height) {                                          // 上下都不够：夹住 + 再收高度
      top = 4;
      m.style.maxHeight = Math.max(90, Math.round(r.height - 10)) + 'px';
    }
    top = Math.max(4, Math.min(top, Math.max(4, r.height - m.offsetHeight - 6)));
    m.style.left = Math.round(left) + 'px';
    m.style.top = Math.round(top) + 'px';
    menuEl = m;
  }
  function nodeMenu(n) {
    const t = flowType(n.type);
    const items = [{ label: '✎ 编辑节点…', run: () => openDialog(n) }];
    if (t.kind === 'webai') {
      // 网页版 AI 节点没有预览、也没有软件路径：右键只给"打开那个窗口"和"去顶栏那边找"
      items.push({ label: '🌐 打开网页版窗口', run: () => nodeTypeOpen(n) });
      items.push({ label: '⤴ 顶栏也有同一个图标', off: true, run: () => {} });
    } else if (t.kind === 'preset') {
      // 固定流程预设：也没有文件/地址 —— 右键只给"摊开这套做法"（双击同效）
      items.push({ label: '📋 摊开这套做法（预览）', run: () => nodeTypeOpen(n) });
      items.push({ label: '🧩 换一个内置模板…', run: () => openDialog(n) });
    } else if (t.kind === 'url') {
      items.push({ label: '🌐 在预览里打开', off: !n.path, run: () => nodeTypeOpen(n) });
      items.push({ label: '🔄 重新看状态', run: () => { pollNet(); say('正在看端口…'); } });
    } else if (t.kind === 'app') {
      items.push({ label: '🖥 打开软件', off: !n.path, run: () => nodeTypeOpen(n) });
      items.push({ label: '📂 定位到文件夹', off: !n.path, run: () => revealPath(n.path) });
    } else {
      items.push({ label: '📄 在预览里打开', off: !n.path, run: () => nodeTypeOpen(n) });
      items.push({ label: '📂 定位到文件夹', off: !n.path, run: () => revealPath(n.path) });
    }
    items.push({ sep: true });
    items.push({ label: '🗑 删除节点', danger: true, run: () => { sel = { type: 'node', id: n.id }; render(); removeSel(); } });
    return items;
  }
  // 一条线的右键菜单（用户要的"右键连线可以改类型或删除"）：
  //   三型各一项（当前那一型前面打 ✓），点一下就改 + 立刻存盘重画；下面是删除。
  //   为什么把当前型也列出来（而不是只列另两型）：一眼能看出"这条线现在算哪一型"，
  //   尤其是老图（没有 kind 字段）—— 那个型是推断出来的，菜单里直接写明白。
  function edgeMenu(e, kind, a, b) {
    const nm = (x) => (x && (x.name || flowType(x.type).name)) || '？';
    const items = [{
      group: '这条线：' + nm(a) + ' → ' + nm(b),
      title: '现在按「' + flowWireName(kind) + '」画' + (e.kind ? '' : '（老图没记线型，这是按两端节点推断的；点一下就会记下来）')
    }];
    FLOW_WIRES.forEach(w => {
      const cur = w.id === kind;
      items.push({
        label: (cur ? '✓ ' : '　') + w.name + '线',
        icon: w.id === 'seq' ? '━' : (w.id === 'how' ? '─' : '┄'),
        off: false,
        tip: w.hint + (cur ? '\n（现在就是这一型）' : '\n点一下 = 把这条线改成' + w.name + '线'),
        run: () => {
          e.kind = w.id;
          save(); render();
          say('这条线现在是「' + w.name + '」线');
        }
      });
    });
    items.push({ sep: true });
    items.push({
      label: '🗑 删除这条线', danger: true, icon: '✕',
      tip: nm(a) + ' → ' + nm(b),
      run: () => { g.edges = g.edges.filter(x => x !== e); if (sel && sel.type === 'edge' && sel.id === e.id) sel = null; save(); render(); say('删掉一条线'); }
    });
    return items;
  }
  // 刚连完一条线冒出来的小气泡（用户："判完弹一个小气泡让我一键改成另两种"）。
  //   三个键 = 三种线型（当前那一型高亮）；就地出现在松手的位置旁边（眼睛和手都还在那儿）。
  //   关掉的时机：点了某一型 / 点画布别处 / Esc / 8 秒没人理（免得一直挂在图上）。
  function closeBubble() {
    if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
    if (bubbleEl && bubbleEl.parentNode) bubbleEl.parentNode.removeChild(bubbleEl);
    bubbleEl = null;
  }
  function showKindBubble(cx, cy, e, b) {
    closeBubble();
    const box = el('div', 'flow-kind-bubble', '');
    box.style.cssText = 'position:absolute;z-index:7;display:flex;align-items:center;gap:4px;padding:4px 6px;'
      + 'border:1px solid var(--border);border-radius:8px;background:var(--bg-panel,#141a26);'
      + 'box-shadow:0 6px 18px rgba(0,0,0,.4);font-size:10.5px;color:var(--text-dim);white-space:nowrap;';
    const lb = el('span', '', '线型');
    lb.style.cssText = 'padding:0 2px;';
    box.appendChild(lb);
    FLOW_WIRES.forEach(w => {
      const cur = w.id === flowWireKind(e, nodeById(e.from), b);
      const bt = mkBtn(w.name, w.hint);
      bt.dataset.kind = w.id;                    // 探针/自检认得出的抓手
      bt.style.cssText = 'padding:2px 7px;font-size:10.5px;'
        + (cur ? 'border-color:' + flowWireStyle(w.id).color + ';color:' + flowWireStyle(w.id).color + ';font-weight:700;' : '');
      bt.addEventListener('click', () => {
        e.kind = w.id;
        save(); render(); closeBubble();
        say('这条线改成「' + w.name + '」线（右键任意一条线都能再改）');
      });
      box.appendChild(bt);
    });
    const x = el('button', 'file-refresh', '✕');
    x.type = 'button'; x.title = '就这样（不再改）';
    x.style.cssText = 'padding:2px 6px;font-size:10.5px;';
    x.addEventListener('click', closeBubble);
    box.appendChild(x);
    viewport.appendChild(box);
    // 摆位：默认贴在松手处右下，出界就翻到另一侧（跟菜单一个口径，别顶出可视区）
    const r = viewport.getBoundingClientRect();
    const bw = box.offsetWidth || 190, bh = box.offsetHeight || 24;
    let left = cx - r.left + 8, top = cy - r.top + 10;
    if (left + bw + 6 > r.width) left = Math.max(4, cx - r.left - bw - 8);
    if (top + bh + 6 > r.height) top = Math.max(4, cy - r.top - bh - 8);
    box.style.left = Math.round(Math.max(4, left)) + 'px';
    box.style.top = Math.round(Math.max(4, top)) + 'px';
    bubbleEl = box;
    bubbleTimer = setTimeout(() => { bubbleTimer = null; closeBubble(); }, 8000);
  }
  // 新节点落在哪儿：**不传坐标就用当前可视区的中间**（用户点的："点一下就按该类型在当前画布可视区域中间建节点"）。
  // 为什么要现算而不是在"打开菜单"那一刻算：菜单可能开着一会儿（用户还在挑），
  //   期间画布被平移/缩放了的话，按老坐标落点就跑到可视区外面去了。
  function addSpot(wx, wy) {
    if (wx != null && wy != null) return { x: wx, y: wy };
    const vp = viewport.getBoundingClientRect();
    return toWorld(vp.left + vp.width / 2 - 95, vp.top + vp.height / 2 - 30);   // 减半张卡片 ≈ 落在正中
  }
  // 某一类的类型清单（三个「＋ …节点 ▾」各用各的；空白右键菜单把三类拼在一起）。
  // 每项 = 图标（官网图标优先）+ 名字 + 一句 tip（tip 就是类型表里的 `tip`，不在菜单里另写一份说明）。
  function typeItems(c, wx, wy) {
    const mk = (t) => ({
      label: t.name + (t.kind === 'webai' ? '（免费网页版）' : ''),
      icon: t.icon, img: t.img, tip: t.tip,
      run: () => { const p = addSpot(wx, wy); addNode(t.id, p.x, p.y); }
    });
    const list = flowTypesOfCat(c.id);
    // 防御：万一某一类一个类型都没有（现在不可能），也别给一个空菜单 —— 按兜底类型（FLOW_TYPES[0]）建
    return list.length ? list.map(mk) : [mk(FLOW_TYPES[0])];
  }
  // 点「＋ X节点 ▾」= 在按钮正下方弹出**只有这一类**的清单（三个菜单互斥：showMenu 会先 closeMenu）
  function openAddMenu(c, btn) {
    const r = btn.getBoundingClientRect();
    if (!flowTypesOfCat(c.id).length) {
      const p = addSpot();
      addNode(FLOW_TYPES[0].id, p.x, p.y);
      say('「' + c.name + '」这一类暂时是空的 —— 按兜底类型「' + FLOW_TYPES[0].name + '」建了一个');
      return;
    }
    showMenu(r.left + 6, r.bottom + 2, typeItems(c));
  }
  // 空白右键的菜单：三类各起一个小标题（跟工具栏三个入口同一份数据、同一个分组顺序）
  function typeMenu(wx, wy) {
    const out = [];
    FLOW_CATS.forEach(c => {
      const list = flowTypesOfCat(c.id);
      if (!list.length) return;
      out.push({ group: c.name + '（' + list.length + '）', title: c.name + '：' + c.hint });
      typeItems(c, wx, wy).forEach(it => out.push(it));
    });
    return out;
  }
  function blankMenu(wx, wy) {
    return typeMenu(wx, wy).concat([
      { sep: true },
      { label: '⤢ 适应窗口', run: fit },
      { label: '⧉ 复制成 Markdown', run: () => exportText('md') }
    ]);
  }

  // ---- 编辑节点弹框（所有类型都有 名称 / 描述；"有真实目标"的再多一个 路径/地址/程序 栏；
  //      其余栏全由类型表声明：texts 多行 / pick 现算下拉 / selects 固定下拉 / nums 数字 / tpl 内置模板）----
  let dlgEl = null;
  function closeDialog() { if (dlgEl && dlgEl.parentNode) dlgEl.parentNode.removeChild(dlgEl); dlgEl = null; }
  function openDialog(n, isNew) {
    closeDialog();
    const t = flowType(n.type);
    const box = el('div', 'flow-dlg');
    const card = el('div', 'flow-dlg-box');
    card.appendChild(el('div', 'flow-dlg-title', '编辑节点 · ' + t.name + (isNew ? '（新）' : '')));
    const mkRow = (label, hint) => {
      const row = el('div', 'flow-dlg-row');
      row.appendChild(el('label', 'flow-dlg-label', label));
      const inp = el('input', 'flow-dlg-input');
      inp.type = 'text'; inp.placeholder = hint || ''; inp.spellcheck = false;
      row.appendChild(inp);
      return { row: row, inp: inp };
    };
    // 前两个字段（名称 / 描述）**所有类型都一样**；第三个字段只有"有真实目标"的类型才有：
    //   文件类=「路径」（写到文件名）／网页类=「地址」（http://…）／软件类=「程序」（.exe 或 .lnk）
    //   ⚠ 两类节点**没有第三个字段**（用户点名"没有真实文件路径"）：
    //     · 网页版 AI（webai）—— 双击就是开顶栏那个窗口，填路径毫无意义（填了还会长出个假状态点）；
    //     · 固定流程预设（preset）—— 它的"内容"是步骤清单 + 指令模板，本来就不对应磁盘上的任何东西。
    // 之后还可能多出几栏，全部由类型表声明（以后加类型只改 FLOW_TYPES）：
    //   t.texts   = [{ key, label, rows, hint }]         多行文本（video 的 plot / html 的要做什么 / 工具类的 duty）
    //   t.pick    = { key, label, from }                 下拉，选项现算（⚠ 2026-09-26 起没有类型用它了：
    //                                                    video 的「用什么方式生成」已改成认连线，机制留作通用能力）
    //   t.selects = [{ key, label, options, ui }]        固定选项下拉（段落 / 用途 / 预览形式）
    //   t.nums    = [{ key, label, hint }]               数字栏（起止秒，允许只填一个）
    //   t.tpl     = { label, list:[{name,steps,prompt}] } 内置模板下拉（选中就填进 steps/prompt，之后照样能手改）
    const isUrl = t.kind === 'url', isApp = t.kind === 'app';
    const isWebAi = t.kind === 'webai', isPreset = t.kind === 'preset';
    const texts = t.texts || [], pick = t.pick || null;
    const selects = t.selects || [], nums = t.nums || [];
    // ★「素材性质」（mode）是内容节点的第一定性栏：从 selects 里拆出来、渲染在路径栏后面第一个
    //   （先定"这个素材是参考还是待生成"，再往下填别的；老图没有 mode ⇒ 下拉值为空、保存照常）。
    const modeSel = selects.filter(f => f.key === 'mode')[0] || null;
    const restSelects = selects.filter(f => f.key !== 'mode');
    // 取消时判断"改没改"：新字段一起记下来（**老图里这些字段是 undefined ⇒ 当空串**，不会因为缺字段报错）
    const before = { name: n.name || '', desc: n.desc || '', path: n.path || '' };
    texts.forEach(f => { before[f.key] = n[f.key] || ''; });
    if (pick) before[pick.key] = n[pick.key] || '';
    selects.forEach(f => { before[f.key] = n[f.key] == null ? '' : String(n[f.key]); });
    nums.forEach(f => { before[f.key] = n[f.key] == null ? '' : String(n[f.key]); });
    (t.dirs || []).forEach(f => { before[f.key] = n[f.key] || ''; });
    const r1 = mkRow('名称', t.newName);
    // ★描述（2026-09-26 用户点名）：内容节点用**大文本框**（`t.descRows`，写"要求"那一栏）；
    //   video 连这栏都不要（`t.noDesc`）⇒ r2 = null，下面每处用到 r2 的地方都先判空。
    //   ⚠ 这里**不能调 mkCol**（它定义在后面、const 有 TDZ）⇒ 就地拼一个竖排行（样式与 mkCol 一致）。
    const descRows = Number(t.descRows || 0);
    let r2 = null;
    if (descRows > 1) {
      const dRow = el('div', 'flow-dlg-row');
      dRow.style.cssText = 'flex-direction:column;align-items:stretch;gap:3px;';
      const dLb = el('label', 'flow-dlg-label', t.descLabel || '描述');
      dLb.style.cssText = 'width:auto;';
      dRow.appendChild(dLb);
      const dTa = el('textarea', 'flow-dlg-input flow-dlg-desc');
      dTa.rows = descRows;
      dTa.placeholder = t.descHint || '';
      dTa.spellcheck = false;
      dTa.style.cssText = 'flex:0 0 auto;width:100%;height:' + (18 * descRows + 14) + 'px;resize:vertical;line-height:1.5;'
        + 'font-family:var(--sans);font-size:11.5px;';
      dRow.appendChild(dTa);
      r2 = { row: dRow, inp: dTa };
    } else if (!t.noDesc) {
      r2 = mkRow('描述', '一句话说明这一步做什么（显示在节点第二行）');
    }
    const r3 = (isWebAi || isPreset) ? null : mkRow(t.pathLabel || '路径', t.pathHint || '');
    r1.inp.value = before.name;
    if (r2) r2.inp.value = before.desc;
    if (r3) r3.inp.value = before.path;
    // ★路径栏带选择按钮（2026-09-23 第十轮 + 第十一轮修正；2026-09-29 修 folder 节点）：
    //   内容节点（参考素材）= **选具体文件**（app.pickFile）；
    //   ★folder 节点（FLOW_TYPES.folder 带 kind:'dir'，路径写的是"文件夹本身"）= **选文件夹**（app.pickFolder）★
    //   —— 2026-09-29 用户报：「修复项目文件夹节点，应该是选择文件夹不是选具体文件」（原来一律挂 app.pickFile，选不到文件夹）。
    //   选中后回填到路径栏；老宿主没有对应 IPC ⇒ 按钮不显示（不崩）。
    if (r3) {
      const isDirPath = String(t.kind || '') === 'dir';
      const pkBtn = el('button', 'file-refresh flow-dlg-pick', isDirPath ? '📁 选文件夹' : '📁 选文件');
      pkBtn.type = 'button';
      pkBtn.title = isDirPath
        ? '弹出系统文件夹选择器，选中文件夹后回填（写到文件夹本身，不带文件名）'
        : '弹出系统文件选择器，选中素材文件后回填到路径栏（真实路径，不用手打）';
      pkBtn.style.cssText = 'flex:0 0 auto;margin-left:6px;font-size:11px;padding:1px 6px;';
      pkBtn.addEventListener('click', async () => {
        try {
          if (isDirPath) {
            if (!(window.app && window.app.pickFolder)) return;
            const dir = await window.app.pickFolder();
            if (dir) { r3.inp.value = dir; r3.inp.focus(); }
          } else {
            if (!(window.app && window.app.pickFile)) return;
            const p = await window.app.pickFile();
            if (p) { r3.inp.value = p; r3.inp.focus(); }
          }
        } catch (e) { /* ignore */ }
      });
      const hasPicker = isDirPath ? !!(window.app && window.app.pickFolder) : !!(window.app && window.app.pickFile);
      if (hasPicker) r3.row.appendChild(pkBtn);
    }
    // 多出来的那几栏走**竖排**（标签在上、控件在下）：会出现「情节 / 提示词」「要做什么」
    // 这种长标签，老的横排（标签固定 34px）会把输入框挤没。样式 inline，理由同 catStat（只许动本文件）。
    const mkCol = (label) => {
      const row = el('div', 'flow-dlg-row');
      row.style.cssText = 'flex-direction:column;align-items:stretch;gap:3px;';
      const lb = el('label', 'flow-dlg-label', label);
      lb.style.cssText = 'width:auto;';
      row.appendChild(lb);
      return row;
    };
    const xrows = [];   // [{ key, el, row }]：保存时按 key 写进节点对象
    // 内置模板下拉（只有声明了 tpl 的类型有，现在 = 固定流程预设）：
    // 先建好、等下面两栏建完再挂 change（change 里按 key 找到那两个 textarea 填进去）。
    // ⚠ 它自己**不是一个节点字段**（"填表助手"，不是内容）⇒ 不进 xrows、不会被存进 localStorage。
    let tplRow = null, tplSel = null;
    if (t.tpl && (t.tpl.list || []).length) {
      tplRow = mkCol(t.tpl.label || '内置模板');
      tplSel = el('select', 'flow-dlg-input flow-dlg-tpl');
      tplSel.style.cssText = 'flex:0 0 auto;width:100%;font-family:var(--sans);font-size:11.5px;';
      const op0 = el('option', '', '（不用模板，自己写）');
      op0.value = '';
      tplSel.appendChild(op0);
      t.tpl.list.forEach((tp, i) => {
        const op = el('option', '', tp.name);
        op.value = String(i);
        tplSel.appendChild(op);
      });
      tplRow.appendChild(tplSel);
      if (t.tpl.hint) tplRow.appendChild(el('div', 'flow-dlg-note', t.tpl.hint));
    }
    texts.forEach(f => {
      const row = mkCol(f.label);
      const ta = el('textarea', 'flow-dlg-input');
      ta.rows = f.rows || 3;
      ta.placeholder = f.hint || '';
      ta.spellcheck = false;
      ta.style.cssText = 'flex:0 0 auto;width:100%;height:' + (18 * (f.rows || 3) + 14) + 'px;resize:vertical;line-height:1.5;'
        + 'font-family:var(--sans);font-size:11.5px;';
      ta.value = before[f.key];
      row.appendChild(ta);
      xrows.push({ key: f.key, el: ta, row: row });
    });
    if (pick) {
      const row = mkCol(pick.label);
      // ⚠ flex:0 0 auto 必须写：`.flow-dlg-input` 自带 `flex:1`（= 主轴撑满），
      //   在竖排的行里主轴是**高度** ⇒ 不覆盖的话这栏会被压成 0 高（styles.css 不许改，只能在这儿压回去）。
      const sel = el('select', 'flow-dlg-input');
      sel.style.cssText = 'flex:0 0 auto;width:100%;font-family:var(--sans);font-size:11.5px;';
      // 选项**现算**（所有工具节点的名字 + 「未定」），不写死列表：以后加工具节点，这里自己多一项
      flowMethodOptions().forEach(v => {
        const op = el('option', '', v);
        op.value = v;
        sel.appendChild(op);
      });
      sel.value = before[pick.key] || '未定';
      row.appendChild(sel);
      xrows.push({ key: pick.key, el: sel, row: row });
    }
    // 固定选项下拉（段落 / 用途 / 预览形式）：选项可以写 '字符串'，也可以写 { v, t }（值 + 给人看的字）
    // ⚠「素材性质」（mode）不在这里渲染 —— 它被 modeSel 拆出去、排在路径栏后面第一个（见下）。
    restSelects.forEach(f => {
      const row = mkCol(f.label);
      const sel = el('select', 'flow-dlg-input flow-dlg-sel');
      sel.style.cssText = 'flex:0 0 auto;width:100%;font-family:var(--sans);font-size:11.5px;';
      sel.dataset.key = f.key;
      (f.options || []).forEach(o => {
        const isObj = o && typeof o === 'object';
        const v = isObj ? String(o.v) : String(o);
        const op = el('option', '', isObj ? String(o.t) : (v || '（没定）'));
        op.value = v;
        sel.appendChild(op);
      });
      sel.value = before[f.key];
      row.appendChild(sel);
      xrows.push({ key: f.key, el: sel, row: row });
    });
    // 数字栏（起止秒）：允许只填一个 ⇒ 两栏各自独立，没有必填、也不做"起必须小于止"的校验
    //   （用户原话"两个数字，允许只填一个"；硬校验只会让人填不进去）
    nums.forEach(f => {
      const row = el('div', 'flow-dlg-row');
      row.appendChild(el('label', 'flow-dlg-label', f.label));
      const inp = el('input', 'flow-dlg-input flow-dlg-num');
      inp.type = 'number'; inp.min = '0'; inp.step = '0.1';
      inp.placeholder = f.hint || '';
      inp.style.cssText = 'flex:0 0 auto;width:110px;font-family:var(--sans);font-size:11.5px;';
      inp.value = before[f.key];
      inp.dataset.key = f.key;
      row.appendChild(inp);
      xrows.push({ key: f.key, el: inp, row: row });
    });
    // 「生成的文件名 + 存到文件夹」栏（dirs，2026-09-23 第七轮 + 修正 + 第十一轮）：只有"素材性质=待生成"才有意义 ⇒ 弹框里只在待生成时显示。
    //   第十一轮用户原话"待生成也要有个选择文件夹"⇒ dir 栏带「📁 选文件夹」按钮（app.pickFolder 真实选文件夹）。
    const dirRows = [];
    (t.dirs || []).forEach(f => {
      const row = mkCol(f.label);
      const inp = el('input', 'flow-dlg-input');
      inp.type = 'text'; inp.placeholder = f.hint || ''; inp.spellcheck = false;
      inp.style.cssText = 'width:100%;font-family:var(--sans);font-size:11.5px;';
      inp.value = before[f.key];
      inp.dataset.key = f.key;
      if (f.key === 'dir') {
        // 存到文件夹：input + 📁 选文件夹 按钮同一行（竖排行里再包一层横排容器）
        const line = el('div', '');
        line.style.cssText = 'display:flex;gap:4px;width:100%;align-items:center;';
        inp.style.cssText = 'flex:1 1 auto;min-width:0;font-family:var(--sans);font-size:11.5px;';
        line.appendChild(inp);
        const pkBtn = el('button', 'file-refresh flow-dlg-pick', '📁 选文件夹');
        pkBtn.type = 'button';
        pkBtn.title = '弹出系统文件夹选择器，选中生成文件存放的文件夹后回填（真实路径，不用手打）';
        pkBtn.style.cssText = 'flex:0 0 auto;font-size:11px;padding:1px 6px;';
        pkBtn.addEventListener('click', async () => {
          try {
            if (!(window.app && window.app.pickFolder)) return;
            const dir = await window.app.pickFolder();
            if (dir) { inp.value = dir; inp.focus(); }
          } catch (e) { /* ignore */ }
        });
        if (window.app && window.app.pickFolder) line.appendChild(pkBtn);
        row.appendChild(line);
      } else {
        row.appendChild(inp);
      }
      xrows.push({ key: f.key, el: inp, row: row });
      dirRows.push({ key: f.key, row: row });
    });
    // 素材性质=待生成 才显示生成文件名栏（别的模式藏起来，别让"生成文件名"出现在参考素材的框里）；
    // 反过来：**路径栏只有参考素材才有**（2026-09-23 第十轮，用户原话"选择已有素材参考才会有路径，
    // 选择待生成就不显示路径"）—— 待生成的东西还没有现成素材路径，路径栏整行藏掉（按钮跟着藏）。
    const applyDirVis = () => {
      const mx = xrows.filter(x => x.key === 'mode')[0];
      const mv = String(mx && mx.el ? mx.el.value : (before.mode || '')).trim();
      const isGen = (mv === FLOW_MODE_GEN);
      dirRows.forEach(r => { r.row.style.display = isGen ? '' : 'none'; });
      if (r3) r3.row.style.display = isGen ? 'none' : '';   // 待生成 ⇒ 路径栏藏（参考素材 ⇒ 显示）
    };
    // 模板下拉的 change：把选中模板的 steps / prompt 填进对应的多行栏（找不到那一栏就什么都不做）
    if (tplSel) {
      tplSel.addEventListener('change', () => {
        const i = Number(tplSel.value);
        const tp = (t.tpl.list || [])[i];
        if (!tp || tplSel.value === '') return;
        ['steps', 'prompt'].forEach(key => {
          const x = xrows.filter(y => y.key === key)[0];
          if (x && tp[key] != null) x.el.value = tp[key];
        });
        setStat('✓ 已把「' + tp.name + '」填进下面两栏 —— 还能接着手改（改完点保存）', 'ok');
      });
    }
    const pstat = el('div', 'flow-dlg-stat', '');
    const note = el('div', 'flow-dlg-note', t.note || '');
    const btns = el('div', 'flow-dlg-btns');
    const mk = (label, cls) => { const b = el('button', 'file-refresh' + (cls ? ' ' + cls : ''), label); b.type = 'button'; return b; };
    // 「📄 新建空文件」只对文件类有意义：工具节点填的是地址/程序，不是要新建的文件
    const newBtn = t.kind === 'file' ? mk('📄 新建空文件') : null;
    const cancel = mk('取消');
    const ok = mk('保存', 'primary');
    (newBtn ? [newBtn, cancel, ok] : [cancel, ok]).forEach(b => btns.appendChild(b));
    // ★素材性质下拉（mode）：单独建、放在路径栏后面第一个（"这个素材是参考还是待生成"先定下来）
    const modeRow = modeSel ? (() => {
      const row = mkCol(modeSel.label);
      const sel = el('select', 'flow-dlg-input flow-dlg-sel');
      sel.style.cssText = 'flex:0 0 auto;width:100%;font-family:var(--sans);font-size:11.5px;';
      sel.dataset.key = modeSel.key;
      (modeSel.options || []).forEach(o => {
        const isObj = o && typeof o === 'object';
        const v = isObj ? String(o.v) : String(o);
        const op = el('option', '', isObj ? String(o.t) : (v || '（没定）'));
        op.value = v;
        sel.appendChild(op);
      });
      sel.value = before[modeSel.key] == null ? '' : String(before[modeSel.key]);
      row.appendChild(sel);
      xrows.push({ key: modeSel.key, el: sel, row: row });
      sel.addEventListener('change', () => { applyDirVis(); refreshStat(); });   // 切待生成：露「生成的文件名」栏 + 状态行跟着换说法
      return row;
    })() : null;
    card.appendChild(r1.row); if (r2) card.appendChild(r2.row);
    if (r3) card.appendChild(r3.row);
    if (modeRow) card.appendChild(modeRow);
    applyDirVis();   // 开框时按老值定一次显隐（老图没有 mode ⇒ 栏藏起来，卡片零变化）
    if (tplRow) card.appendChild(tplRow);        // 模板下拉排在它要填的那两栏**前面**（读起来才顺）
    xrows.forEach(x => { if (x.row !== modeRow) card.appendChild(x.row); });
    card.appendChild(pstat); card.appendChild(note); card.appendChild(btns);
    box.appendChild(card);
    viewport.appendChild(box);
    dlgEl = box;   // ⚠ 必须记下来：不记的话 closeDialog() 永远找不到它 ⇒ 每开一次就多留一个弹框（探针逮到的）

    let statTimer = null;
    const setStat = (text, cls) => { pstat.textContent = text; pstat.className = 'flow-dlg-stat' + (cls ? ' ' + cls : ''); };
    async function refreshStat() {
      // 没有"目标"栏可查的两类节点：直接说清双击干什么（别显示"还没填路径"这种误导话）
      if (!r3) {
        setStat(isPreset
          ? '· 这个节点不用填文件/地址 —— 它的内容就是「步骤清单 + 指令模板」；双击它把这份做法摊到预览面板（只读，要改就回这儿改）'
          : '· 这个节点不用填文件/地址 —— 双击它就打开顶栏那个同款的免费网页版窗口（同一个登录态，不花 API token）', '');
        return;
      }
      const p = r3.inp.value.trim();
      if (newBtn) newBtn.style.display = 'none';
      if (!p) {
        // 待生成模式：路径栏藏起来了，状态行别再拿"还没填路径"吓人 —— 改提示填生成的文件名/文件夹
        const mx2 = xrows.filter(x => x.key === 'mode')[0];
        const mv2 = String(mx2 && mx2.el ? mx2.el.value : '').trim();
        if (mx2 && mv2 === FLOW_MODE_GEN) {
          setStat('（待生成 —— 填「生成的文件名」和「存到文件夹」就行，不用素材路径）', '');
          return;
        }
        setStat(isUrl ? '（还没填地址 —— 一般不用改，默认就是本机这个端口）'
          : isApp ? '（还没填程序 —— 把桌面快捷方式（.lnk）的路径粘进来最稳）'
            : '（还没填路径 —— 只填名称和描述也行，以后再补）', '');
        return;
      }
      if (isUrl) {
        // 网页类：只校验格式 + 顺手看端口通不通（状态点的同一个探测）
        if (!flowUrlOk(p)) { setStat('⚠ 地址要写完整：http://127.0.0.1:8188/', 'bad'); return; }
        const pp = flowUrlPort(p);
        if (!pp) { setStat('· 地址看着没问题（看不出端口，就没法看状态）', ''); return; }
        const N = window.app && window.app.net;
        if (!N || !N.probe) { setStat('（宿主还没重启过：重启一次 GUI 才能看端口状态）', 'warn'); return; }
        setStat('… 正在看端口 ' + pp.port, '');
        const r = await N.probe(pp.host, pp.port, 1200);
        if (disposed) return;
        netStat[pp.host + ':' + pp.port] = { open: !!(r && r.open), at: Date.now() };
        if (r && r.open) setStat('✓ 在跑（端口 ' + pp.port + ' 通）', 'ok');
        else setStat('● 没运作（端口 ' + pp.port + ' 不通 —— 双击这个节点打开看看起没起）', 'bad');
        render();
        return;
      }
      if (!flowPathOk(p)) { setStat('⚠ ' + (isApp ? '程序路径' : '路径') + '要写完整：盘符 + 目录 + ' + (isApp ? '程序名' : '文件名'), 'bad'); return; }
      const F = window.app && window.app.file;
      if (!F || !F.stat) { setStat('（宿主还没重启过：重启一次 GUI 才能读写文件）', 'warn'); return; }
      const r = await F.stat(p);
      pathStat[p] = { exists: !!r.exists, size: r.size || 0, isDir: !!r.isDir };
      if (r.exists && r.isDir) setStat('⚠ 这是个文件夹 —— 要写到' + (isApp ? '程序名' : '文件名'), 'bad');
      else if (r.exists) setStat((isApp ? '✓ 程序在，' : '✓ 文件在，') + fmtSize(r.size || 0), 'ok');
      else if (isApp) setStat('⚠ 找不到这个程序 —— 路径要指到 .exe 或桌面快捷方式（.lnk）', 'bad');
      else {
        setStat('· 文件还不存在 —— 保存后会连路径一起记住，第一次存盘时自动建；也可以现在点「新建空文件」', 'warn');
        if (newBtn) newBtn.style.display = '';
      }
      if (!disposed) render();
    }
    // 目标栏的输入监听：⚠ 网页版 AI 节点**没有这一栏**（r3 是 null），不判这一下会在开框时直接抛异常 ——
    // 抛了就轮不到下面的 refreshStat() 和按钮绑定，表现是"弹框里状态行空的、点取消也关不掉"（探针逮到的）。
    if (r3) r3.inp.addEventListener('input', () => { if (statTimer) clearTimeout(statTimer); statTimer = setTimeout(refreshStat, 350); });
    function commit() {
      const pth = r3 ? r3.inp.value.trim() : '';
      if (pth && isUrl && !flowUrlOk(pth)) { say('地址要写完整：http://…'); r3.inp.focus(); return; }
      if (pth && !isUrl && !flowPathOk(pth)) { say((isApp ? '程序路径' : '路径') + '要写完整（盘符 + 目录 + ' + (isApp ? '程序名' : '文件名') + '）'); r3.inp.focus(); return; }
      n.name = r1.inp.value.trim() || t.newName;
      if (r2) n.desc = String(r2.inp.value == null ? '' : r2.inp.value).trim();   // 大文本框留住换行（卡片/Markdown 显示时再压成一行）
      n.path = pth;   // webai 节点没有目标栏 ⇒ 一直是空串（它本来就没有真实文件路径）
      // 给 AI 看的那几栏：原样存（情节是给人/给 AI 读的多行文本，不折叠空白；卡片和 Markdown 会自己压成一行）
      xrows.forEach(x => { n[x.key] = String(x.el.value == null ? '' : x.el.value).trim(); });
      // 素材性质不是"待生成"时，「生成的文件名」栏是藏起来的 —— 存进去的必须是空
      // （别让一个"已有素材 · 参考"节点莫名其妙带个生成文件名；老图无 mode 也走这里清掉）
      const mx = xrows.filter(x => x.key === 'mode')[0];
      const mvNow = String(mx && mx.el ? mx.el.value : '').trim();
      if (mx && mvNow !== FLOW_MODE_GEN) {
        (t.dirs || []).forEach(f => { n[f.key] = ''; });
      }
      // 反过来（2026-09-23 第十轮）：待生成的节点**没有现成素材路径**，路径栏藏起来了 ⇒ 存进去的必须是空
      if (mx && mvNow === FLOW_MODE_GEN && r3) {
        n.path = '';
      }
      sel = { type: 'node', id: n.id };
      save(); closeDialog(); render();
      let msg = isPreset ? '已保存 —— 双击这个节点就把这套做法摊到预览面板'
        : isWebAi ? '已保存 —— 双击这个节点就打开顶栏那个同款的网页版窗口'
          : mx && mvNow === FLOW_MODE_GEN
            ? (String(n.fname || '').trim() || String(flowDirOf(n)).trim()
                ? '已保存 —— 待生成' + (String(n.fname || '').trim() ? '「' + String(n.fname).trim() + '」' : '（还没填文件名）')
                  + (String(flowDirOf(n)).trim() ? '，存到 ' + flowDirSeg(flowDirOf(n)) + (String(n.dir || '').trim() ? '' : '（跟随项目文件夹）') : '')
                : '已保存（还没填生成的文件名 —— 右键编辑 → 「生成的文件名」）')
            : !pth ? ('已保存（还没填' + (isUrl ? '地址' : isApp ? '程序' : '路径') + '）')
              : isUrl ? '已保存 —— 双击这个节点就在预览面板里打开它'
                : isApp ? '已保存 —— 双击这个节点就打开这个软件'
                  : '已保存 —— 双击这个节点就能打开';
      // 内容节点还填了"给 AI 看的栏"时补一句：这几栏是要给会话读的（⧉ Markdown 带上）
      const nAi = xrows.filter(x => {
        const v = String(x.el.value == null ? '' : x.el.value).trim();
        return v && v !== '未定';
      }).length;
      if (nAi) msg += '；给 AI 看的 ' + nAi + ' 栏也记下了（点 ⧉ Markdown 会带上）';
      say(msg);
      if (pth && isUrl) pollNet();          // 地址不是文件，别拿去查文件状态
      if (pth && !isUrl) checkPaths();
    }
    if (newBtn) newBtn.addEventListener('click', async () => {
      const p = r3 ? r3.inp.value.trim() : '';
      if (!flowPathOk(p)) { setStat('⚠ 先写完整路径再新建', 'bad'); return; }
      const F = window.app && window.app.file;
      if (!F || !F.write) { setStat('（宿主还没重启过：重启一次 GUI 才能写文件）', 'warn'); return; }
      const r = await F.write(p, '');
      if (r && r.ok) { pathStat[p] = { exists: true, size: 0 }; setStat('✓ 已新建：' + p, 'ok'); newBtn.style.display = 'none'; render(); }
      else setStat('⚠ ' + ((r && r.err) || '新建失败'), 'bad');
    });
    cancel.addEventListener('click', () => {
      // 新建出来的节点，如果用户一个字没改就取消了 —— 那就当没建过（免得画布上留一堆空节点）
      // 工具节点建出来就带默认目标（地址/快捷方式），所以判据是"所有字段都还等于打开时的值"
      // （含新加的那几栏：情节 / 用什么方式生成 / 用途）
      const changed = r1.inp.value.trim() !== before.name
        || (r2 ? r2.inp.value.trim() !== before.desc : false)
        || (r3 ? r3.inp.value.trim() !== before.path : false)
        || xrows.some(x => String(x.el.value == null ? '' : x.el.value).trim() !== String(before[x.key] || '').trim());
      if (isNew && !changed) {
        g.nodes = g.nodes.filter(x => x.id !== n.id);
        g.edges = g.edges.filter(e => e.from !== n.id && e.to !== n.id);
        sel = null; closeDialog(); save(); render(); say('没建（取消掉了）');
        return;
      }
      closeDialog();
    });
    ok.addEventListener('click', commit);
    box.addEventListener('mousedown', (ev) => { if (ev.target === box) closeDialog(); });
    // Enter = 保存 / Esc = 取消；并且把按键截在弹框里（别让画布的 Delete 抢走 Backspace）
    box.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      // ⚠ 多行文本框（情节 / 用途）里的回车是"换行"，不是"保存" ——
      //   不判这一下，情节刚敲一行就被保存关窗了（新加字段时最容易漏的一处）
      const inTextarea = !!(ev.target && ev.target.tagName === 'TEXTAREA');
      if (ev.key === 'Enter' && !inTextarea) { ev.preventDefault(); commit(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); closeDialog(); }
    });
    refreshStat();
    setTimeout(() => { try { r1.inp.focus(); r1.inp.select(); } catch (e) { /* ignore */ } }, 0);
  }
  // 新建节点的落点：同一个位置连着建好几个会叠成一摞（看着像只建了一个）。按 190×64 的格子
  // 依次试右 / 下 / 左 / 上 / 斜角，找第一个不压着已有节点的位置；用户想摆哪自己拖。
  const FLOW_SPOTS = [[0, 0], [212, 0], [0, 116], [-212, 0], [0, -116], [212, 116], [-212, 116], [212, -116], [-212, -116], [424, 0], [0, 232], [-424, 0], [0, -232]];
  function flowFreeSpot(wx, wy) {
    const busy = (x, y) => g.nodes.some(n => Math.abs(n.x - x) < 170 && Math.abs(n.y - y) < 60);
    for (const d of FLOW_SPOTS) {
      const x = Math.round(wx) + d[0], y = Math.round(wy) + d[1];
      if (!busy(x, y)) return { x: x, y: y };
    }
    return { x: Math.round(wx), y: Math.round(wy) };
  }
  function addNode(typeId, wx, wy) {
    const t = flowType(typeId);
    const spot = flowFreeSpot(wx, wy);
    const n = {
      id: 'n' + Date.now().toString(36) + (seq++),
      type: t.id, name: t.newName, desc: '',
      // 工具节点建出来就带"默认目标"：控制台/工作台=本机地址，剪映/OBS=桌面快捷方式。
      // 这样点一下「＋ 节点 ▾ → ComfyUI 工作台」就能直接双击用，想改再右键编辑。
      path: t.path || t.url || '',
      x: spot.x, y: spot.y
    };
    // 类型表里声明了默认值的栏（用途 / 段落 / 预览形式 / 默认干什么）在建节点时就落上去：
    //   这样卡片上立刻能看出"这是个什么节点"（用户要的"字段要精准"），而不是等用户编辑一遍才有字。
    //   全是老字段名（use / seg / preview / duty…），老图不受影响。
    const defs = flowTypeDefaults(t);
    Object.keys(defs).forEach(k => { if (n[k] == null) n[k] = defs[k]; });
    g.nodes.push(n);
    sel = { type: 'node', id: n.id };
    save(); render();
    openDialog(n, true);   // 新建后直接把编辑框打开：名称/描述/路径一次填完（以前是就地改标题）
  }
  function removeSel() {
    if (!sel) { say('先点一个节点或线选中它'); return; }
    if (sel.type === 'node') {
      const t = nodeById(sel.id);
      g.nodes = g.nodes.filter(n => n.id !== sel.id);
      g.edges = g.edges.filter(e => e.from !== sel.id && e.to !== sel.id);
      say('已删除节点：' + ((t || {}).name || ''));
    } else {
      g.edges = g.edges.filter(e => e.id !== sel.id);
      say('已删除连线');
    }
    sel = null;
    save(); render();
  }
  function fit() {
    const r = viewport.getBoundingClientRect();
    if (!g.nodes.length) { view = { x: 16, y: 44, k: 1 }; applyView(); render(); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    g.nodes.forEach(n => {
      const s = nodeSize(n.id);
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
      x1 = Math.max(x1, n.x + s.w); y1 = Math.max(y1, n.y + s.h);
    });
    const padT = 46, padB = 36, padX = 22;   // 上方留工具条、下方留提示行（留够，别让节点贴着提示行）
    const k = flowClampN(Math.min((r.width - padX * 2) / Math.max(1, x1 - x0), (r.height - padT - padB) / Math.max(1, y1 - y0)), 0.32, 1.3);
    view.k = k;
    view.x = Math.round((r.width - (x1 - x0) * k) / 2 - x0 * k);
    view.y = Math.round(padT + ((r.height - padT - padB) - (y1 - y0) * k) / 2 - y0 * k);
    applyView(); render();
  }
  // 整理成列：按连线做一次拓扑分层（深度 = 第几列），列内按当前 y 排 —— 图有环也能收敛
  function tidy() {
    const indeg = {}, adj = {};
    g.nodes.forEach(n => { indeg[n.id] = 0; adj[n.id] = []; });
    g.edges.forEach(e => {
      if (adj[e.from] && indeg[e.to] != null) { adj[e.from].push(e.to); indeg[e.to]++; }
    });
    const depth = {};
    const q = g.nodes.filter(n => !indeg[n.id]).map(n => n.id);
    q.forEach(id => { depth[id] = 0; });
    let maxD = 0;
    while (q.length) {
      const id = q.shift();
      adj[id].forEach(t => {
        depth[t] = Math.max(depth[t] == null ? 0 : depth[t], depth[id] + 1);
        maxD = Math.max(maxD, depth[t]);
        if (--indeg[t] === 0) q.push(t);
      });
    }
    const restCol = maxD + 1;   // 环里/孤立但没入度的节点统一放最后一列
    g.nodes.forEach(n => { if (depth[n.id] == null) depth[n.id] = restCol; });
    const rows = {};
    g.nodes
      .slice()
      .sort((a, b) => (depth[a.id] - depth[b.id]) || (a.y - b.y) || (a.x - b.x))
      .forEach(n => {
        const c = depth[n.id];
        rows[c] = rows[c] || 0;
        n.x = 20 + c * 208;
        n.y = 18 + rows[c] * 118;
        rows[c]++;
      });
    save(); fit();
    say('已按连线顺序排成 ' + (restCol + 1) + ' 列');
  }
  // ---- 「⧉ Markdown」：固定四节 + 附录（用户 2026-09-21 定的结构）----
  // 为什么是这四节、为什么顺序不能动：这份文本是**递给 AI 会话的活**（画布 → 会话的唯一通道），
  //   会话按「时间线 → 方式链 → 依据 → 指令」就能知道"成片有哪几段、每段怎么产出来、依据是什么、照哪段指令做"。
  //   哪一节没内容也得印出来（写「（空）」）—— 少一节，会话就以为那份信息"不存在"而不是"还没填"。
  // 附录那份节点清单（按画布上的先后编号）保留的是"逐个节点"的完整档案（路径、状态、接线口、每个字段），
  //   会话照着它才知道每个节点对应磁盘上哪个文件、那个文件现在在不在。
  function toMarkdown() {
    const idx = {};
    g.nodes.forEach((n, i) => { idx[n.id] = i + 1; });
    const outs = {}, inns = {};
    g.edges.forEach(e => {
      (outs[e.from] = outs[e.from] || []).push(e.to);
      (inns[e.to] = inns[e.to] || []).push(e.from);
    });
    const nm = (n, t) => (n.name || t.newName);
    const tag = (n, t) => flowCatOf(t).name.replace('节点', '') + ' · ' + t.name;
    // 主线顺序 = 卡片角标用的那一份（flowSeqOrder）⇒ 角标 ① 和这里的第一段永远是同一个节点
    const spine = flowSeqOrder(g).map(id => nodeById(id)).filter(Boolean);
    const spineNo = {};
    spine.forEach((n, i) => { spineNo[n.id] = flowNum(i); });
    const lines = ['# ' + (meta.title || pid), ''];   // 标题不再重复一遍图名（2026-09-26 用户："内容太多了"）
    // ── ① 成片时间线 ───────────────────────────────────────────────
    lines.push('## 成片时间线');
    if (!spine.length) lines.push('（空）');
    spine.forEach(n => {
      const t = flowType(n.type);
      const seg = String(n.seg || '').trim() || t.name;                 // 段定义（没填就用类型名兜底）
      const secs = FLOW_SUB_FMT.secs(n) || '秒数未填';                   // 秒数（允许只填一头，见 FLOW_SUB_FMT）
      // 产出方式**认连线**（2026-09-26 用户点名改：这个字段本来就是靠连线得到的，不该再问一遍）
      const hc = flowHowChain(g, n.id);
      const how = hc.length ? hc.map(x => (x.name || flowType(x.type).newName)).join(' → ') : '产出方式未填';
      // 一行说清这一段：编号 + 名字 + 类型 + 段落/秒数（**填了才写**）+ 产出方式（认连线）+ 定性栏（用途/来源…）
      //   ⚠ 上面 seg/secs/how 那几行现在用不上了，留着不动（少改多行注释）；下面自成一套 bits。
      const bits = [];
      if (String(n.seg || '').trim()) bits.push('段落：' + String(n.seg).trim());
      const secs2 = FLOW_SUB_FMT.secs(n);
      if (secs2) bits.push(secs2);
      const hc2 = flowHowChain(g, n.id);
      if (hc2.length) bits.push('产出方式：**' + hc2.map(x => (x.name || flowType(x.type).newName)).join(' → ') + '**');
      const inline = flowFieldLines(n, t).filter(x => x.raw && x.kind !== 'num'
        && ['plot', 'prompt', 'purpose', 'mode', 'fname', 'dir', 'format', 'seg'].indexOf(x.key) < 0);
      inline.forEach(x => bits.push(x.label + '：' + x.raw));
      lines.push('- ' + spineNo[n.id] + ' **' + nm(n, t) + '**（' + tag(n, t) + '）' + (bits.length ? ' — ' + bits.join(' · ') : ''));
      if (n.desc) lines.push('  - 要求：' + flowOneLine(n.desc));         // 描述 = 那栏"要求"（大文本框，可能多行）
      const prod = flowProdLine(n, t);                                    // 产物：待生成 ⇒ 一行完整路径（老版印四行）
      if (prod) lines.push('  - 产物：' + prod);
      const fl = flowFieldLines(n, t).filter(x => x.kind !== 'num');      // 秒数上面已经写过了，别再重复
      // 字段不再逐条印（2026-09-26 收敛成上面那一行的内联定性栏 + 「要求：/产物：」两行）
      // 路径并进上面那行「产物：」了（待生成会把 "文件夹 + 文件名 + 格式" 拼成一条完整路径）
    });
    lines.push('');
    // ── ② 方式链（一个主线节点一条链，链内从左到右 ①②③）────────────────
    // （「方式链」这一节 2026-09-26 已合并进「成片时间线」那行的「产出方式：」——用户："内容太多了"）
    let chainNo = 0, chainAny = false;
    spine.forEach(n => {
      const chain = flowHowChain(g, n.id);
      if (!chain.length) return;
      chainAny = true;
      const letter = String.fromCharCode(65 + (chainNo++));               // A / B / C…
      const parts = chain.map((x, i) => flowNum(i) + ' **' + nm(x, flowType(x.type)) + '**（'
        + flowCatOf(flowType(x.type)).name.replace('节点', '') + '）');
      parts.push(flowNum(chain.length) + ' **' + nm(n, flowType(n.type)) + '**（成片这一段）');
      // 方式链不再单独导出（同上：已并进时间线那一行）
    });
    void chainAny;
    lines.push('');
    // ── ③ 依据 / 素材 ───────────────────────────────────────────────
    // 「依据/素材」标题等内容收集完再印（空的时候只留一行「依据/素材：无」；⚠ 别写在 const depLines 前面 —— TDZ 会抛异常、整个导出变空）
    const depLines = [];
    g.edges.forEach(e => {
      const a = nodeById(e.from), b = nodeById(e.to);
      if (!a || !b) return;
      if (flowWireKind(e, a, b) !== 'dep') return;                       // 只有"依据线"进这一节
      depLines.push('- ' + (spineNo[b.id] ? spineNo[b.id] + ' ' : '') + '**' + nm(b, flowType(b.type)) + '** 的依据 → **'
        + nm(a, flowType(a.type)) + '**（' + tag(a, flowType(a.type)) + '）' + (a.path ? '：`' + a.path + '`' : ''));
    });
    // 没接进主线的素材也列出来（不然会话会以为"图里没有它"，而这些往往正是要用的料）
    const loose = g.nodes.filter(n => flowCatOf(flowType(n.type)).id === 'content' && !spineNo[n.id]);
    loose.forEach(n => depLines.push('- 不在主线上的内容节点：**' + nm(n, flowType(n.type)) + '**（'
      + tag(n, flowType(n.type)) + '）' + (n.desc ? ' — ' + flowOneLine(n.desc) : '') + (n.path ? '：`' + n.path + '`' : '')));
    lines.push(depLines.length ? '## 依据/素材' : '依据/素材：无');
    depLines.forEach(x => lines.push(x));
    lines.push('');
    // ── ④ 指令（会话照做的那几段话：情节/提示词、指令模板）────────────────
    // 「指令」标题**等内容收集完再印**（空的时候只留一行「指令：无」）
    const cmdKeys = ['plot', 'prompt', 'purpose'];   // purpose（HTML 的「要做什么」）也归"照做的东西"
    const cmdLines = [];
    spine.concat(g.nodes.filter(n => !spineNo[n.id])).forEach(n => {
      const t = flowType(n.type);
      flowFieldLines(n, t).forEach(x => {
        if (cmdKeys.indexOf(x.key) < 0 || !x.raw) return;
        const pre = spineNo[n.id] ? spineNo[n.id] + ' ' : '';
        cmdLines.push('- ' + pre + '**' + nm(n, t) + '** · ' + x.label + '：' + x.raw);
      });
      // 预设节点：步骤清单也属于"照做的东西"，跟在指令后面（一行一步，编号重排，不会出现双序号）
      if (t.kind === 'preset') {
        const st = flowPresetSteps(n.steps);
        if (st.length) {
          cmdLines.push('- **' + nm(n, t) + '** · 步骤清单：');
          st.forEach((s, i) => cmdLines.push('  ' + (i + 1) + '. ' + s));
        }
      }
    });
    lines.push(cmdLines.length ? '## 指令' : '指令：无');
    cmdLines.forEach(x => lines.push(x));
    lines.push('');
    // ── 附录：节点清单（逐个节点的完整档案 —— 老结构原样保留，只把字段换成新的那套）────
    // （附录「节点清单」已停用 ⇒ 改成末尾一行「工具：」+ 一行「其他节点：」）
    [].forEach((n, i) => {   // 2026-09-26：附录"逐节点档案"整块停用（时间线/依据/指令里已经交代过，重复）
      const to = (outs[n.id] || []).filter(t => idx[t]).map(t => idx[t] + '. ' + ((nodeById(t) || {}).name || '')).join('、');
      const t = flowType(n.type);
      const cat = flowCatOf(t);
      lines.push((i + 1) + '. **' + nm(n, t) + '**（' + cat.name + ' · ' + t.name + '）'
        + (n.desc ? ' — ' + flowOneLine(n.desc) : '') + (to ? '  → ' + to : ''));
      // 内容节点那几栏（情节 / 段落 / 用途 / 指令模板）**必须进 Markdown**：
      //   用户要的语义就是"这个节点连到哪个工具节点 = 告诉正在用工作流的 AI 会话用那个工具、按这份情节生成"，
      //   而画布把话递给会话的唯一通道就是这份 Markdown（⧉ 按钮）—— 不写进来，那几栏就等于只有人看得见。
      flowFieldLines(n, t).forEach(x => lines.push('   - ' + x.label + '：' + x.raw));
      // 目标按类型换称呼：文件类=文件 / 网页类=地址（带端口状态）/ 软件类=程序
      if (n.path) {
        const lab = t.kind === 'url' ? '地址' : t.kind === 'app' ? '程序' : '文件';
        lines.push('   - ' + lab + '：`' + n.path + '`' + pathMark(n, t));
      }
      // 口开在哪几面也写进去：AI 看这份 Markdown 才知道"控制台在上下、工作台上下都能接"
      const sd = flowSides(t).map(s => ({ l: '左', r: '右', t: '上', b: '下' }[s])).join('/');
      if (sd !== '左/右') lines.push('   - 接线口：' + sd);
      // 这个节点在主线上的话，把它的编号也交代一句（会话就能把附录和「成片时间线」对上）
      if (spineNo[n.id]) lines.push('   - 主线位置：第 ' + spineNo[n.id] + ' 段');
    });
    lines.push('');
    // ── 末尾只留两行"还有哪些节点"（2026-09-26 用户点名砍掉逐节点档案）──
    //   工具：写清"拿它干什么"（会话才知道豆包擅长什么）；其他节点：只剩**上面一个字都没提到**的（提醒别漏了它）。
    const toolNodes = g.nodes.filter(n => {
      const c = flowCatOf(flowType(n.type)).id;
      return (c === 'tool' || c === 'method') && String(n.duty || n.desc || '').trim();
    });
    if (toolNodes.length) {
      lines.push('工具：' + toolNodes.map(n => nm(n, flowType(n.type)) + '（' + flowOneLine(n.duty || n.desc) + '）').join('、'));
    }
    const restNodes = g.nodes.filter(n => {
      if (spineNo[n.id]) return false;
      if (toolNodes.indexOf(n) >= 0) return false;
      if (flowCatOf(flowType(n.type)).id === 'content') return false;
      return true;
    });
    if (restNodes.length) {
      lines.push('其他节点：' + restNodes.map(n => nm(n, flowType(n.type)) + '（' + tag(n, flowType(n.type)) + '）'
        + (n.path ? ' `' + n.path + '`' : '')).join('、'));
    }
    // （线型图例已砍：那是讲界面的；会话看"在哪一节"就知道是方式线还是依据线）
    return lines.join('\n');
  }
  // 路径后面那个状态记号（附录和「成片时间线」共用）：文件类看 pathStat，网页类看端口探测
  // 「产物」那一行（2026-09-26 用户点名收敛）：待生成 ⇒ 把 "文件夹 + 文件名 + 格式" 拼成**一条完整路径**（老版印四行）；
  //   已有素材/参考 ⇒ 一条路径 + 状态记号；两样都没有 ⇒ 空串（这一行不出现）。
  function flowProdLine(n, t) {
    if (String(n.mode || '').trim() === FLOW_MODE_GEN) {
      const f = String(n.fname || '').trim();
      const ext = flowFmtExt(n, t);
      const name = f ? (f + (ext ? '.' + ext : '')) : '';
      const dir = flowDirOf(n);   // ★跟随项目文件夹★：留空就是项目文件夹（见 flowDirOf 注释）
      const full = dir ? (name ? dir + '\\' + name : dir + '\\') : name;
      return '`' + (full || '（还没填生成的文件名/文件夹）') + '`（待生成'
        + (String(n.format || '').trim() ? ' · ' + String(n.format).trim() : '') + '）';
    }
    if (n.path) return '`' + n.path + '`' + pathMark(n, t);
    return '';
  }
  function pathMark(n, t) {
    if (!n.path) return '';
    if (t.kind === 'url') {
      const pp = flowUrlPort(n.path) || t.probe;
      const ns = pp ? netStat[pp.host + ':' + pp.port] : null;
      return !ns ? '' : (ns.open ? ' ✓ 在跑' : ' ● 没运作');
    }
    const st = pathStat[n.path];
    return st ? (st.exists ? (st.isDir ? ' ⚠ 是文件夹' : ' ✓') : ' ⚠ 找不到') : '';
  }
  // 兜底：两路剪贴板都失败（窗口没聚焦时 execCommand('copy') 会被拒）就把内容摆出来让人自己 Ctrl+C。
  // 2026-09-20 探针实测：隐藏窗口下 execCommand('copy') 返回 false —— 真 GUI 里通常没事，
  // 但不能让用户点了按钮"什么都没发生"，所以必须有这条兜底路径。
  function showManual(text) {
    let box = viewport.querySelector('.flow-export');
    if (!box) {
      box = el('div', 'flow-export');
      box.appendChild(el('div', 'flow-export-tip', '剪贴板用不了（窗口没聚焦）——下面全选好了，按 Ctrl+C 复制，或点关闭'));
      const ta = el('textarea', 'flow-export-ta');
      const close = el('button', 'file-refresh', '关闭');
      close.type = 'button';
      close.addEventListener('click', () => { if (box.parentNode) box.parentNode.removeChild(box); });
      box.appendChild(ta);
      box.appendChild(close);
      viewport.appendChild(box);
    }
    const ta = box.querySelector('.flow-export-ta');
    ta.value = text;
    ta.focus();
    try { ta.select(); } catch (e) { /* ignore */ }
    say('剪贴板不可用 → 已展开手动复制框');
  }
  function exportText(kind) {
    const text = kind === 'md' ? toMarkdown() : JSON.stringify(g, null, 2);
    // 顺手把「⧉ Markdown」那份四节大纲也落进快照目录（JSON 每次保存已自动写；这份带着主线 ①②③ 顺序，AI 读起来更省事）
    if (kind === 'md') flowSnapWrite(storeKey, snapDir, 'md', text);
    const ok = () => say(kind === 'md' ? '已复制 Markdown（粘给 AI 就能落进项目信息）' : '已复制 JSON');
    // 两条路都试：navigator.clipboard 是异步新接口（真 GUI 聚焦时最稳），
    // execCommand 是老办法（file:// 下也能用，但窗口未聚焦会被拒）。
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(ok, () => { if (flowCopyText(text)) ok(); else showManual(text); });
        return;
      }
    } catch (e) { /* ignore */ }
    if (flowCopyText(text)) ok(); else showManual(text);
  }

  // ---- 工具条动作 ----
  bar.addEventListener('mousedown', (ev) => ev.stopPropagation());   // 点工具条不当作平移画布
  bar.addEventListener('dblclick', (ev) => ev.stopPropagation());
  // 三个「＋ …节点 ▾」的点击行为已经在建按钮时挂好了（addEventListener('click', () => openAddMenu(c, b))），
  // ★「▶ 开始」：把这张画布当工单，**直接发进本场景的 AI 会话**（用户 2026-09-26 点名：
  //   「在视频全工作流标题框加一个开始按钮，点击之后就是相当于给你发信息开始跑工作流」）。
  //   以前只能手动点「⧉ Markdown」再粘过去 —— 现在一键就等于对会话说"按画布开始跑工作流"。
  //   通道：引擎 RPC `POST /api/session/prompt`（信封 `{type:'client-request',rpcId,method,payload:{args:{request}}}`，
  //   契约见 DSH `packages/api/session-controller/src/commands.ts` 的 `prompt()` 与 `types.ts` 的 SessionPromptRequest）。
  //   ⚠ 必须在**那个 harness webview 里**发：它带着 3080 的同源 cookie；渲染层自己 fetch 会被 CORS/凭据挡。
  //   发不出去（没绑会话 / 面板没加载 / 接口改版）⇒ 退回"复制到剪贴板"并**明说原因**，绝不静默失败。
  // 「你是哪条会话？」：**在那个 webview 里问它自己**，不走场景 json ——
  //   ① 主窗口 URL 不带 `?scene=`（只有分离窗口才有，见 panelPartition），靠场景 json 拿 sessionId 在真 GUI 里会取空；
  //   ② 面板真正"钉着哪条会话"只有它自己知道（注入脚本把绑定写进它自己的分区 localStorage）。
  //   三个来源挨个试：引擎壳的 `dsh.sessions.current` → 绑定键 `app_pin_bind*` → URL 里的 session-xxxx。
  const ASK_ID_JS = '(function(){var out={id:"",from:""};try{'
    + 'var v=localStorage.getItem("dsh.sessions.current");'
    + 'if(v){try{v=JSON.parse(v);}catch(e){}var t=(v&&typeof v==="object")?(v.sessionId||v.id||(v.value&&v.value.sessionId)):v;'
    + 'if(t){out.id=String(t);out.from="dsh.sessions.current";}}'
    + 'if(!out.id){for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(String(k).indexOf("app_pin_bind")!==0)continue;'
    + 'var m=String(localStorage.getItem(k)||"").match(/session-[0-9a-fA-F-]{8,}/);if(m){out.id=m[0];out.from=k;break;}}}'
    + 'if(!out.id){var m2=String(location.href+location.search).match(/session-[0-9a-fA-F-]{8,}/);if(m2){out.id=m2[0];out.from="url";}}'
    + '}catch(e){out.err=String(e);}return out;})()';
  // 本场景的对话窗口 = 分区名 `persist:harness-panel-*`（panelPartition 定的，见上面 harness 那节）。
  // ⚠ 一个场景挂多个 AI 面板时，取**第一个能读出会话 id** 的那个（要精确指定得给画布面板加个字段，先不做）。
  // ★2026-09-29 修（用户报：「▶ 开始」把工单发到场景的会话去了）★
  //   病根：这里原来是**问那个 webview 自己"你现在显示哪条会话"**，再往那条发 ——
  //   只要 AI 面板被切到过别的会话（实测切到了 OA 那条），工单就会**悄无声息地跑进别的场景**。
  //   现在改成：**目标会话只认本场景 json 里 AI 面板声明的 sessionId**（scenarios/<场景>.json 的 panels[].sessionId）。
  //   webview 只当**发请求的通道**（它带 3080 的同源 cookie）——面板当前显示哪条，不影响投递目标；
  //   两者不一致时**照样发进声明的会话**，并在提示里明说（别再让这种事无声无息）。
  async function flowSceneSession() {
    const scene = String((meta && meta.scenario) || '');
    if (!scene) return { err: '这个画布面板没带场景标记（meta.scenario 为空），没法确定该发给哪条会话' };
    let sc = null;
    try { sc = await window.app.getScenario(scene); } catch (e) { return { err: '读场景配置失败：' + String((e && e.message) || e) }; }
    const ai = (((sc || {}).panels) || []).filter(function (p) { return p && p.type === 'harness' && p.sessionId; });
    if (!ai.length) return { err: '场景「' + scene + '」里没有绑定会话的 AI 面板' };
    const want = String(ai[0].sessionId);
    const title = String(ai[0].title || ai[0].sessionTitle || 'AI');
    const wvs = [].slice.call(document.querySelectorAll('webview'));
    const partOf = function (w) { return String(w.getAttribute('partition') || ''); };
    const wv = wvs.filter(function (w) { return partOf(w) === 'persist:harness-panel-' + ai[0].id; })[0]        // ① 本场景那个 AI 面板
      || wvs.filter(function (w) { return partOf(w).indexOf('persist:harness-panel-') === 0; })[0]              // ② 别的 harness 面板（只当通道）
      || wvs.filter(function (w) { return partOf(w) === 'persist:harness'; })[0];                               // ③ 共用分区
    if (!wv) return { err: '本场景的 AI 面板还没加载出来（它是发消息的通道）' };
    let showing = '';
    try { const r0 = await wv.executeJavaScript(ASK_ID_JS, true); showing = String((r0 && r0.id) || ''); } catch (e) { /* 读不到就不提 */ }
    return { wv: wv, sessionId: want, title: title, showing: showing, mismatch: !!showing && showing !== want };
  }
  async function flowSendToSession(text) {
    const live = await flowSceneSession();
    if (live.err) return { ok: false, why: live.err };
    const rid = 'canvas-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const env = {
      type: 'client-request', rpcId: rid, method: 'session/prompt',
      payload: { args: { request: { requestId: rid, sessionId: live.sessionId, mode: 'queue', content: [{ type: 'text', text: text }] } } },
    };
    const js = '(function(){var b=' + JSON.stringify(env) + ';'
      + 'return fetch("/api/session/prompt",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify(b)})'
      + '.then(function(r){return r.text().then(function(t){return {status:r.status,body:String(t).slice(0,240)};});},'
      + 'function(e){return {err:String(e)};});})()';
    let res = null;
    try { res = await live.wv.executeJavaScript(js, true); }
    catch (e) { return { ok: false, why: '那个窗口里执行不了：' + String((e && e.message) || e) }; }
    if (!res || res.err) return { ok: false, why: '窗口内 fetch 没成：' + String((res && res.err) || '无返回') };
    if (res.status === 200 && /"accepted"\s*:\s*true/.test(String(res.body || ''))) return { ok: true, title: live.title, sessionId: live.sessionId, showing: live.showing, mismatch: live.mismatch, wv: live.wv };
    return { ok: false, why: 'HTTP ' + res.status + ' ' + String(res.body || '').slice(0, 150) };
  }
  // ★发完发现"面板显示的不是本场景会话"时，用它现成的「状态小字」入口解绑重找 ★
  //   （renderers.harness 里 diag 的点击 = 清 app_pin_bind_v2:<面板id> + reload ⇒ 面板按场景 json 重钉会话）
  //   不重复实现重绑逻辑，只复用那一个入口（一个功能只留一处实现）。
  function flowRebindPanel(wv) {
    try {
      let host = wv;
      for (let i = 0; i < 6 && host && host.parentElement; i++) {
        host = host.parentElement;
        const d = host.querySelector ? host.querySelector('.harness-diag') : null;
        if (d && d.click) { d.click(); return true; }
      }
    } catch (e) { /* ignore */ }
    return false;
  }
  const startBtn = mkBtn('▶ 开始', '把这张画布当工单，**直接发进本场景的 AI 会话** —— 等于对那个会话说"按画布开始跑工作流"');
  startBtn.dataset.act = 'start';
  startBtn.style.color = '#7ee0a1';
  startBtn.style.fontWeight = '600';
  startBtn.addEventListener('click', () => {
    const text = '按画布开始跑工作流（画布「' + (meta.title || pid) + '」）。下面是这张工单：\n\n' + toMarkdown();
    const label = startBtn.textContent;
    startBtn.disabled = true;
    startBtn.textContent = '⏳ 发送中…';
    const done = (msg) => { startBtn.disabled = false; startBtn.textContent = label; say(msg); };
    // 发不进去时的兜底：和「⧉ Markdown」同一套三条路（真剪贴板 → execCommand → 手动复制框）
    const fallbackCopy = (why) => {
      const hit = () => done('⚠ 没发进会话（' + why + '）→ 工单已复制，粘给会话即可');
      const miss = () => { const okc = flowCopyText(text); if (okc) hit(); else { showManual(text); done('⛔ 没发进会话（' + why + '），复制也没成 → 手动复制框已打开'); } };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(hit, miss); return; }
      } catch (e) { /* ignore */ }
      miss();
    };
    flowSendToSession(text).then(r => {
      if (r.ok) {
        const healed = (r.mismatch && r.wv) ? flowRebindPanel(r.wv) : false;
        done('✅ 已把工单发进本场景的会话「' + r.title + '」'
          + (r.mismatch ? '（⚠ 那个 AI 面板刚才显示的是另一条会话 …' + String(r.showing).slice(-8)
            + (healed ? '，已顺手让它重绑回本场景的会话' : '，工单照样发进了场景绑定的会话 —— 点它标题右侧状态小字可重绑') + '）' : '')
          + ' —— 它开工了，去那个面板看进度');
        return;
      }
      fallbackCopy(r.why);
    }, e => fallbackCopy(String((e && e.message) || e)));
  });
  // 放**面板标题框**里（用户点名「在视频全工作流标题框加一个开始按钮」）：head 就是那行标题，
  //   renderer.js 的 `fn(body, p, head)` 每个渲染器都收得到（harness 面板的「🔄 重新加载」也挂这儿）。
  //   探针/老壳没给 head 时退回工具栏最前面，保证按钮永远在。
  if (head && head.appendChild) head.appendChild(startBtn);
  else bar.insertBefore(startBtn, bar.firstChild);
  // ★「⟳ 刷新画布」（用户 2026-09-26 点名：加在「▶ 开始」右边）——手动重读画布图并重绘。
  //   会话刚写过新图时点它（不用等 5 秒看门狗）；没有新图就按当前图重画一遍。
  const refBtn = mkBtn('⟳ 刷新画布', '重新读一次画布图并重绘：会话刚写过新图时点它；没有新图就按当前图重画一遍');
  refBtn.dataset.act = 'refresh';
  refBtn.addEventListener('click', () => {
    const label = refBtn.textContent;
    refBtn.disabled = true;
    refBtn.textContent = '⏳ 刷新中…';
    flowImportLoad(storeKey, snapDir, false).then(function (r) {
      if (r && r.ok) { say('画布已装入会话写的新图（' + r.nodes + ' 个节点）⇒ 重绘'); flowRedrawUI(); return; }
      say('没有更新的画布图（' + String((r && r.why) || '') + '）⇒ 按当前图重画一遍');
      refBtn.disabled = false;
      refBtn.textContent = label;
      flowRedrawUI();
    }, function () { refBtn.disabled = false; refBtn.textContent = label; flowRedrawUI(); });
  });
  if (head && head.appendChild) head.appendChild(refBtn);
  else bar.insertBefore(refBtn, startBtn.nextSibling);
  // 这里不再有第四个"混在一起的添加入口"。
  fitBtn.addEventListener('click', fit);
  tidyBtn.addEventListener('click', () => { tidy(); });
  chkBtn.addEventListener('click', async () => {
    pathStat = {}; netStat = {}; render();
    const n = await checkPaths();
    // 端口那一轮可能正跑着（4 秒一轮 / 刚提交过）：等它收了再探，否则这次刷新会"什么都没探"、数字是 0
    for (let i = 0; i < 20 && netBusy; i++) await new Promise(r => setTimeout(r, 150));
    const m = await pollNet();
    if (disposed) return;
    if (n > 0 || m > 0) say('✓ 查完了：' + n + ' 个文件、' + m + ' 个端口（节点第三行就是状态）');
    else if (n === 0 && m === 0) say('没有要查的：节点还没填路径/地址（右键节点 → 编辑，或先加一个工具节点）');
    // n === -1：上一轮还没查完，什么都不说
  });
  mdBtn.addEventListener('click', () => exportText('md'));
  clrBtn.addEventListener('click', () => {
    if (!window.confirm('清空整张图？节点和连线都会删掉（磁盘上的文件不动，只是画布上不再显示）。')) return;
    g = { v: 2, nodes: [], edges: [] }; sel = null; save(); render();
    say('已清空（双击空白处就能加第一个节点）');
  });

  // ---- 画布：平移 / 缩放 / 新建 ----
  viewport.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    if (ev.target === viewport || ev.target === world || ev.target === svg) {
      closeMenu();
      closeBubble();          // 点画布别处 = 不打算再改这条线了，气泡收掉
      sel = null;
      render();
      dragPan = { mx: ev.clientX, my: ev.clientY, vx: view.x, vy: view.y };
      bindDrag();
      viewport.focus();
    }
  });
  viewport.addEventListener('wheel', (ev) => {
    // ⚠ 下拉菜单 / 编辑弹框自己会滚（类型菜单 8 项靠 overflow-y:auto 上下翻）——
    //   滚轮悬在它们上面时把事件还给它们（直接 return、不 preventDefault），
    //   别抢来缩放画布（否则 .flow-menu 的滚动条永远滚不动，用户 2026-09-23 报的）。
    if (ev.target && ev.target.closest && ev.target.closest('.flow-menu, .flow-dlg-box')) return;
    ev.preventDefault();
    const r = viewport.getBoundingClientRect();
    const mx = ev.clientX - r.left, my = ev.clientY - r.top;
    const old = view.k;
    const next = flowClampN(old * (ev.deltaY < 0 ? 1.12 : 1 / 1.12), 0.3, 2);
    if (next === old) return;
    // 以指针为锚点缩放：指针下的那个世界点保持不动
    view.x = mx - (mx - view.x) * (next / old);
    view.y = my - (my - view.y) * (next / old);
    view.k = next;
    applyView(); render();
  }, { passive: false });
  viewport.addEventListener('dblclick', (ev) => {
    if (ev.target !== viewport && ev.target !== world && ev.target !== svg) return;
    const c = toWorld(ev.clientX, ev.clientY);
    addNode(FLOW_TYPES[0].id, c.x - 84, c.y - 26);
  });
  // ---- 拖文件进画布 = 自动建"素材/参考"节点（2026-09-23 第七轮）----
  // 只收四类内容文件（文案/视频/图片/音频），按类型行的 exts 反向认扩展名；其它扩展名直接跳过并提示。
  // 建出来的节点：name=文件名去扩展名、path=完整路径、mode=已有素材·参考；图片自动用途=参考图。
  // 老壳没有 app.filePath（webUtils 是 Electron 新 API）⇒ 退回 File.path（老 Electron 里一样能拿到真实路径）。
  let dropDepth = 0;   // dragenter/dragleave 成对计数（鼠标从子元素上穿过会多出成对的 enter/leave）
  const dropExt = {};  // '.mp4' -> typeId（只收四类内容，html/预设/工具那些不收）
  FLOW_TYPES.forEach(t => {
    if (t.cat === 'content' && (t.exts || []).length) t.exts.forEach(e => { dropExt[e.toLowerCase()] = t.id; });
  });
  viewport.addEventListener('dragenter', (ev) => {
    ev.preventDefault();
    dropDepth++;
    viewport.classList.add('flow-drop-zone');
  });
  viewport.addEventListener('dragover', (ev) => {
    // ⚠ 不 preventDefault 就没有 drop 事件（拖放默认是"不许放"）
    ev.preventDefault();
    viewport.classList.add('flow-drop-zone');
  });
  viewport.addEventListener('dragleave', (ev) => {
    ev.preventDefault();
    if (--dropDepth <= 0) { dropDepth = 0; viewport.classList.remove('flow-drop-zone'); }
  });
  viewport.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dropDepth = 0;
    viewport.classList.remove('flow-drop-zone');
    if (dlgEl) return;   // 弹框开着 = 正在编辑，拖入先忽略
    const dt = ev.dataTransfer;
    // ★路径解析：素材管理窗口（renderers['file']）是系统级拖拽（主进程 startDrag）——
    //   拖回本窗口时 drop 里的形态可能不止一种，这里通吃：
    //   ① dataTransfer.files（真 File 对象，经 app.filePath / File.path 拿路径）；
    //   ② 拿不到 files 就从 text/uri-list / text/plain 里解析完整路径（兜底）。
    const paths = [];
    const files = (dt && dt.files) || [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const p = (window.app && window.app.filePath) ? window.app.filePath(f) : (f.path || '');
      paths.push({ name: String(f.name || ''), path: p || '' });
    }
    if (!paths.length && dt) {
      let raw = '';
      try { raw = dt.getData('text/uri-list') || dt.getData('text/plain') || ''; } catch (e) { /* ignore */ }
      String(raw).split(/\r?\n/).forEach(line => {
        const s = line.trim();
        if (!s) return;
        let p = s;
        if (/^file:\/\//i.test(s)) {
          try { p = decodeURIComponent(s.replace(/^file:\/\//i, '').replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\')); } catch (e) { /* ignore */ }
        }
        p = String(p).replace(/[\\/]+/g, '\\');
        if (p) paths.push({ name: p.split(/[\\/]/).pop() || '', path: p });
      });
    }
    if (!paths.length) return;
    const c = toWorld(ev.clientX, ev.clientY);
    let cx = c.x - 84, cy = c.y - 26;   // 让节点中心大致落在指针处（和双击加节点同一个习惯）
    const made = [], skipped = [];
    for (const it of paths) {
      const nm = String(it.name || '');
      const m = /\.([A-Za-z0-9]+)$/.exec(nm);
      const ext = m ? ('.' + m[1].toLowerCase()) : '';
      const tid = ext ? dropExt[ext] : null;
      if (!tid) { skipped.push(nm || '（没名字的文件）'); continue; }
      const t = flowType(tid);
      const spot = flowFreeSpot(cx, cy);
      const n = {
        id: 'n' + Date.now().toString(36) + (seq++),
        type: tid, name: nm.replace(/\.[^.]+$/, ''), desc: '',
        path: it.path, x: spot.x, y: spot.y,
        mode: FLOW_MODE_REF
      };
      if (tid === 'image') n.use = '参考图';   // 图片拖进来的默认用途（不弹框，直接给个合理的）
      g.nodes.push(n);
      made.push(n);
      cx = spot.x; cy = spot.y;               // 下一个文件从刚建的节点位置继续排开
    }
    if (made.length) {
      sel = { type: 'node', id: made[made.length - 1].id };
      save(); render();
      say('已拖入 ' + made.length + ' 个素材/参考节点'
        + (skipped.length ? '；跳过 ' + skipped.length + ' 个（' + skipped.slice(0, 2).join('、') + (skipped.length > 2 ? '…' : '') + '，只收 文案/视频/图片/音频）' : ''));
    } else if (skipped.length) {
      say('拖入的文件都不是画布收的类型（文案/视频/图片/音频）：' + skipped.slice(0, 3).join('、'));
    }
  });
  // 空白右键 = 画布菜单（节点自己的 contextmenu 已经 stopPropagation，不会走到这儿）
  viewport.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    if (dlgEl) return;
    const c = toWorld(ev.clientX, ev.clientY);
    showMenu(ev.clientX, ev.clientY, blankMenu(c.x, c.y));
  });
  viewport.addEventListener('keydown', (ev) => {
    const tag = (ev.target && ev.target.tagName) || '';
    // 弹框/输入框里的按键归它们自己（尤其 Backspace：不然在改名时会顺手把节点删了）
    if (ev.target && (ev.target.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) return;
    if (dlgEl) return;
    if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); removeSel(); }
    else if (ev.key === 'Escape') { closeMenu(); closeBubble(); sel = null; render(); }
  });

  let disposed = false;
  // 端口轮询：控制台/工作台的状态点（4 秒一轮；没有这类节点时 netTargets() 为空，等于什么都不做）
  const netTimer = setInterval(() => { if (!disposed) pollNet(); }, 4000);
  canvasInit();   // 多画布：注入标签栏样式 + 写一份清单（磁盘 <快照目录>\app.flow.<id>.canvases.json）
  render();
  // 注意：此刻面板还没被挂进 #grid（renderer.js 是「先调渲染器、再 appendChild」）——
  // 这时量到的尺寸全是 0，直接 fit() 会把缩放压到下限、位置算成负数。
  // 所以等首帧之后（元素已进 DOM、布局完成）再适配一次。
  setTimeout(() => { if (!disposed) { fit(); checkPaths(); pollNet(); } }, 0);
  return () => {   // 面板被销毁（切场景 / ⟳）时的清理：拖动中的 window 监听必须撤掉
    disposed = true;
    dragMove = dragPan = dragWire = null;
    unbindDrag();
    closeMenu(); closeDialog(); closeBubble();   // 气泡也一起收（它的定时器不清，面板销毁后还会响）
    if (toastTimer) clearTimeout(toastTimer);
    if (netTimer) clearInterval(netTimer);
    if (genTimer) clearInterval(genTimer);   // 待生成完成指示灯（4 秒一轮）也一起停
    if (runTimer) clearInterval(runTimer);   // "正在跑"闪烁（2 秒一轮）
    // 画布看门狗也一起停（不然切场景后它还在轮询 import 文件 —— check-gui 第 4 项要的就是这一句）。
    // ★多画布★ 走"当前 storeKey"这一份：切标签时旧 key 的那份已经当场 watchDetach 掉了，不会残留。
    watchDetach(storeKey);
  };
};

// ============ view：通用预览 / 编辑面板（视频工作流 窗口1 用）============
// 干什么：把"当前这一步要看的东西"摊在一个面板里 —— 文本(md/txt，**能直接改、能存盘**) / 图片 / 视频 / 音频 / 网页。
// 谁驱动它：别的面板把文件递过来（流程画布双击「文案」节点 ⇒ V.show({path})）。
//   面板都在**同一个文档**里 ⇒ 靠 window.__kunViews[面板id] 这个小注册表互相调函数，
//   **不需要新 IPC**（跨进程的 AI 面板才必须走文件）。
// 为什么把窗口1 从"内嵌 ComfyUI"改成它（用户 2026-09-20 定的）：窗口1 当**通用预览位** ——
//   以后每个节点（文案 / 动画 / 成片）双击都往这里摊，不用为每种东西各开一个面板。
//   ComfyUI 控制台没丢：配在 quickLinks 里，右上角一个按钮就能切过去看。
//
// 场景 json 可配（全选填）：
//   meta.quickLinks  [{ label, url, launchPath }]  右上角常驻入口；带 launchPath 的多一个「🖥 桌面启动」
//   meta.hint        空状态里的自定义说明
// 读文件靠宿主能力 app.file（2026-09-20 新加的 IPC）：没有它 = 主进程还是旧的（没重启过 GUI），
//   这时**图片/视频/网页照样能看**（让内核自己按 file:// 读），只有"文本内容"和"保存"要等重启一次。
// ★2026-10-13★ 收第三个参数 head（面板标题行）：用户要求「功能按键压到标题栏、跟标题共用一排，省内容空间」——
//   拿得到 head ⇒ 文件名 + 那排按键并进标题行，内容区第一行就是正文；
//   拿不到（内部复用调用，例如自我复盘 review-doc 把 view 挂进自己内容区）⇒ 退回原来的体内工具行，单独渲染也不会瞎。
renderers.view = (body, meta, head) => {
  body.classList.add('view-panel');
  const pid = String(meta.id || 'panel');
  const A = window.app && window.app.app;      // 宿主通用能力：开外链 / 定位路径
  const F = window.app && window.app.file;     // 文件读写（没有 = 需要重启一次 GUI）
  const HOME = '预览';
  const storeKey = 'app.view.' + pid;          // 记住上次看的是哪个文件（⟳ / 切场景回来还在）
  const quickLinks = (Array.isArray(meta.quickLinks) ? meta.quickLinks : [])
    .filter(q => q && typeof q === 'object' && (q.url || q.path || q.launchPath));
  let cur = { kind: 'empty', path: '', url: '', title: '', dirty: false, size: 0, mtime: 0 };
  let inner = null;        // 当前主体元素（textarea / img / video / webview / 卡片）
  let disposed = false;
  let readSeq = 0;         // 异步读盘令牌：切得快时，晚回来的那次结果直接丢掉
  let officeStone = 0;     // Office→PDF 转换令牌：转换是异步的（几秒），切走之后晚回来的结果不许抢屏
  let flash = { text: '', cls: '', until: 0 };
  let flashTimer = null;

  const EXT = {
    text: ['md', 'markdown', 'txt', 'json', 'jsonc', 'js', 'mjs', 'cjs', 'ts', 'css', 'py', 'bat', 'cmd', 'ps1', 'vbs',
      'ini', 'cfg', 'conf', 'log', 'csv', 'srt', 'ass', 'vtt', 'yaml', 'yml', 'xml', 'sql', 'toml', 'sh', 'env', 'gitignore'],
    image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'],
    video: ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi'],
    audio: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'],
    // 2026-09-26 加：PDF / Office（「设计杂活」场景要"什么都能预览"）
    pdf: ['pdf'],
    office: ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'odt', 'ods', 'odp', 'wps', 'et', 'dps']
  };
  const extOf = (p) => {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(p || '').trim());
    return m ? m[1].toLowerCase() : '';
  };
  const isHtml = (p) => /^(html?|htm)$/.test(extOf(p));
  // ★2026-10-13★ 用户要求「预览能预览更多类型、别双击就拉系统程序」：把"内核怎么都看不了"的封装 / 二进制类
  //   单列一类（清单跟自我复盘的 SR_EXT_OPAQUE 一致）⇒ 给一张说清楚的卡片 + 卡片里就能系统打开，
  //   而不是把它们当文本读出一屏乱码。认不出扩展名的，靠 openText 里的二进制嗅探兜底。
  const EXT_OPAQUE = ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'psd', 'ai', 'exe', 'dll', 'msi',
    'db', 'sqlite', 'bin', 'iso', 'apk', 'ttf', 'otf', 'woff', 'woff2'];
  function pickKind(p) {
    const e = extOf(p);
    if (isHtml(p)) return 'web';                          // html：先看渲染效果，按钮能切去改源码
    if (EXT.image.indexOf(e) >= 0) return 'image';
    if (EXT.video.indexOf(e) >= 0) return 'video';
    if (EXT.audio.indexOf(e) >= 0) return 'audio';
    if (EXT.pdf.indexOf(e) >= 0) return 'pdf';                 // PDF：交给内核自带的阅读器（webview）
    if (EXT.office.indexOf(e) >= 0) return 'office';           // Office/WPS：内核渲染不了 ⇒ 给一张"怎么打开"的卡片
    if (EXT_OPAQUE.indexOf(e) >= 0) return 'opaque';           // 压缩包/安装包/二进制 ⇒ 提示卡 + 系统打开（★2026-10-13）
    return 'text';                                        // 其余都按文本读；真二进制由 openText 的嗅探退回提示卡
  }
  function fileUrl(p) { return 'file:///' + encodeURI(String(p).replace(/\\/g, '/')).replace(/^\/+/, ''); }
  const fmtSize = (n) => (!n ? '0 B' : (n < 1024 ? n + ' B' : (n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB')));
  const fmtClock = (sec) => {
    if (!sec) return '';
    try {
      const d = new Date(sec * 1000);
      const p2 = (x) => (x < 10 ? '0' + x : '' + x);
      return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    } catch (e) { return ''; }
  };
  function remember(p) { try { if (p) localStorage.setItem(storeKey, p); else localStorage.removeItem(storeKey); } catch (e) { /* ignore */ } }

  // ---- DOM：一条工具行 + 主体 + 一条状态行 ----
  const HEADMODE = !!head;                 // 有标题行 ⇒ 按键并进标题行（见本渲染器顶部说明）
  const bar = el('div', 'view-bar');
  const what = el('div', 'view-what');
  const iconEl = el('span', 'view-icon', '👁');
  const nameEl = el('span', 'view-name', HOME);
  what.appendChild(iconEl); what.appendChild(nameEl);
  const acts = el('div', 'view-acts');
  bar.appendChild(what); bar.appendChild(acts);
  const bodyBox = el('div', 'view-body');
  const statusEl = el('div', 'view-status', '');
  // 2026-10-18（vw-ai 派单 · 可选）：状态行里那串路径也做成「单击即复制」，照自我复盘 fpath 的先例。
  statusEl.style.cursor = 'copy';
  statusEl.title = '点一下复制当前文件路径';
  statusEl.addEventListener('click', () => {
    const txt = String(cur.path || '').trim();
    if (!txt) return;
    const ok = () => say('✓ 已复制：' + txt);
    try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(txt).then(ok, () => { if (viewCopyText(txt)) ok(); }); return; } } catch (e) { /* 落下面 */ }
    if (viewCopyText(txt)) ok();
  });
  if (HEADMODE) {
    head.classList.add('view-head');
    body.classList.add('view-head-mode');            // 空状态行由 CSS :empty 收掉（不白占一行）
    acts.classList.add('view-head-acts');
    nameEl.classList.add('view-head-name');
    // ⚠ 必须插在**标题之后、副标题之前**：.panel-sub 是 flex:1 1 100% 独占一排，
    //   排在它后面的东西会被顶到第三排（自我复盘的窗口二踩过，见工作台项目信息 §23.5）。
    const titleEl = head.querySelector('.panel-title');
    if (titleEl) { head.insertBefore(nameEl, titleEl.nextSibling); head.insertBefore(acts, nameEl.nextSibling); }
    else { head.appendChild(nameEl); head.appendChild(acts); }
    // 标题行同时是拖拽把手 ⇒ 塞进去的东西必须阻断指针事件，否则点了没反应（公共工具，素材管理面板同一条）
    if (window.APP_RENDER_UTILS && window.APP_RENDER_UTILS.wireHeadNoDrag) {
      window.APP_RENDER_UTILS.wireHeadNoDrag(acts);
      window.APP_RENDER_UTILS.wireHeadNoDrag(nameEl);
    }
    // 2026-10-18（宿主实测反馈）：▲ 原来被 makePanel 插在 title 之后、又被这里的 nameEl/acts 挤到**✕ 关闭右边** ⇒
    //   容易误点关闭。现在把 ▲ 挪到**整排按钮最左边**（=「⟳ 重读」左边），并补一次 wireHeadNoDrag。
    const expBtn = head.querySelector('.panel-expand');
    if (expBtn) {
      head.insertBefore(expBtn, acts);
      if (window.APP_RENDER_UTILS && window.APP_RENDER_UTILS.wireHeadNoDrag) window.APP_RENDER_UTILS.wireHeadNoDrag(expBtn);
    }
    body.appendChild(bodyBox); body.appendChild(statusEl);
  } else {
    body.appendChild(bar); body.appendChild(bodyBox); body.appendChild(statusEl);
  }

  const B = {};
  function mkBtn(key, label, title, cls) {
    const b = el('button', 'file-refresh' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    if (title) b.title = title;
    B[key] = b;
    acts.appendChild(b);
    return b;
  }
  mkBtn('save', '💾 保存', '存盘（Ctrl+S）—— 只写 D: / E: 盘', 'primary');
  mkBtn('src', '✎ 编辑源码', '把 HTML 切回源码模式改');
  mkBtn('preview', '👁 看效果', '切回渲染效果（有改动会先存盘）');
  mkBtn('reread', '⟳ 重读', '从磁盘重新读一遍（丢掉没保存的手改）');
  mkBtn('sysopen', '🖥 系统打开', '用系统的默认程序打开这个文件');
  mkBtn('reveal', '📂 定位', '在资源管理器里选中它');
  // 2026-10-18（vw-ai 派单 · 宿主点名）：「宿主要能复制文件的具体路径」⇒ 专门一颗按钮。
  mkBtn('copypath', '⧉ 复制路径', '把这个文件的完整路径复制到剪贴板');
  mkBtn('close', '✕ 关闭', '回到空预览（文件不动）');
  // 常驻快捷入口（场景 json 配的）：视频工作流用它留住 ComfyUI 控制台
  quickLinks.forEach((q, i) => {
    const b = mkBtn('ql' + i, String(q.label || q.url || q.path), '切到这个页面：' + (q.url || q.path || q.launchPath));
    b.classList.add('view-quick');
    b.addEventListener('click', () => {
      if (q.url) open({ url: q.url, title: q.label || '' });
      else if (q.path) open({ path: q.path, title: q.label || q.kind || '' });
    });
    if (q.launchPath) {
      const d = mkBtn('qll' + i, '🖥', '桌面启动：' + q.launchPath);
      d.classList.add('view-quick');
      d.addEventListener('click', () => {
        if (A && A.openPath) A.openPath(q.launchPath);
        else say('没有宿主能力，打不开启动器', 'warn');
      });
    }
  });

  // 挂在 bodyBox 上的临时监听（换文件/⟳ 时统一摘掉，别攒着）——图片的滚轮缩放/拖动就挂这儿
  let bodyHooks = [];
  function clearBody() {
    officeStone++;                 // 任何一次"换内容"都让在飞的 Office 转换作废（否则它回来会抢屏）
    bodyHooks.forEach(h => { try { h(); } catch (e) { /* ignore */ } });
    bodyHooks = [];
    if (inner && inner.parentNode) inner.parentNode.removeChild(inner);
    inner = null;
  }
  function say(text, cls, ms) {
    flash = { text: text, cls: cls || '', until: Date.now() + (ms || 3500) };
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { if (!disposed) paintStatus(); }, (ms || 3500) + 30);
    paintStatus();
  }
  function paintStatus() {
    if (flash.until > Date.now() && flash.text) { statusEl.textContent = flash.text; statusEl.className = 'view-status ' + flash.cls; return; }
    statusEl.className = 'view-status';
    if (cur.kind === 'empty') { statusEl.textContent = F ? '' : '当前是旧主进程：文本读写要重启一次 GUI 才有（图片/视频/网页不受影响）'; return; }
    // 只读文档（画布双击「固定流程预设」摊出来的东西）：没有磁盘路径，状态行就印那句"这是什么、为什么不能改"
    if (cur.doc) { statusEl.textContent = cur.note || '只读预览'; return; }
    if (cur.url && !cur.path) { statusEl.textContent = cur.url; return; }
    if (cur.kind === 'dir') { statusEl.textContent = '文件夹 · ' + cur.path; return; }
    if (cur.kind === 'opaque') { statusEl.textContent = cur.path; return; }   // 二进制/封装类：只印路径，别写"已保存"（★2026-10-13）
    const bits = [cur.path];
    if (cur.size) bits.push(fmtSize(cur.size));
    if (cur.mtime) bits.push('改于 ' + fmtClock(cur.mtime));
    bits.push(cur.dirty ? '● 有改动没保存' : '已保存');
    statusEl.textContent = bits.join('  ·  ');
  }
  function paint() {
    const label = cur.title || (cur.path ? flowPathParts(cur.path).file : (cur.url || HOME));
    // 并进标题行时，空状态的「预览」跟面板标题重复 ⇒ 留空（标题行写的就是「预览」）
    nameEl.textContent = (HEADMODE && label === HOME) ? '' : label;
    nameEl.title = cur.path || cur.url || cur.note || '';
    if (cur.kind === 'dir') iconEl.textContent = '📁'; else iconEl.textContent = cur.kind === 'image' ? '🖼' : (cur.kind === 'video' ? '🎞' : (cur.kind === 'audio' ? '🔊'
      : (cur.kind === 'web' ? '🌐' : (cur.kind === 'preset' ? '📋' : (cur.kind === 'text' ? '✎' : (cur.kind === 'office' ? '📘' : (cur.kind === 'opaque' ? '📦' : '👁')))))));
    const isText = cur.kind === 'text' && !!cur.path;
    const webish = cur.kind === 'web';
    const isDir = cur.kind === 'dir';
    const htmlFile = isHtml(cur.path || '');
    // ★2026-09-26★ 按钮要**贴合场景**（用户点名）：目录视图自带「⟳ 刷新 / 📂 用资源管理器打开」，
    //   顶上那排通用的「重读 / 系统打开 / 定位」就是重复且语义不对 ⇒ 目录视图只留「✕ 关闭」。
    const on = {
      save: isText,
      src: webish && htmlFile,
      preview: isText && htmlFile,
      reread: !!(cur.path && cur.kind !== 'empty') && !isDir,
      sysopen: !!(cur.path || cur.url) && !isDir,
      reveal: !!cur.path && !isDir,
      copypath: !!(cur.path || cur.url) && !isDir,   // 2026-10-18：漏登记会导致永远 display:none（宿主实测「按钮没出现」）
      close: cur.kind !== 'empty'
    };
    Object.keys(B).forEach(k => { if (k.indexOf('ql') !== 0) B[k].style.display = on[k] ? '' : 'none'; });
    B.save.classList.toggle('dirty', !!cur.dirty);
    bodyBox.dataset.mode = cur.kind;
    paintStatus();
  }
  function shell(cls) { clearBody(); const d = el('div', cls || 'view-empty'); bodyBox.appendChild(d); inner = d; return d; }
  function card(icon, title, sub, pathText) {
    const d = shell();
    d.appendChild(el('div', 'view-empty-icon', icon));
    d.appendChild(el('div', 'view-empty-title', title));
    if (sub) d.appendChild(el('div', 'view-empty-sub', sub));
    if (pathText) d.appendChild(el('div', 'view-empty-path', pathText));
    return d;
  }
  // 2026-10-20（宿主：「本场景的文件预览默认显示最近打开的文件夹以及常用的文件夹」）
  //   配了 meta.home / meta.homeFolders 才出现；点一下 ⇒ 让 meta.filesPanel 指定的「文件管理」跳过去
  //   （file 面板对外挂了 window.__kunFiles[面板id].open(路径)，同文档直调，不用新 IPC）。
  function buildHome(host) {
    host.classList.add('has-home');     // 让空状态容器放宽（.view-empty 默认按内容收缩，网格会被挤成一列）
    const wrap = el('div', 'view-home');
    host.appendChild(wrap);
    const mkSection = (title) => {
      const box = el('div', 'view-home-sec');
      box.appendChild(el('div', 'view-home-h', title));
      const grid = el('div', 'view-home-grid');
      box.appendChild(grid); wrap.appendChild(box);
      return grid;
    };
    const nameOf = (p) => {
      const t = String(p || '').replace(/[\\/]+$/, '');
      const seg = t.split(/[\\/]/).filter(Boolean).pop();
      return seg || t || String(p || '');
    };
    const chip = (label, p) => {
      const b = el('button', 'view-home-chip');
      b.type = 'button';
      b.appendChild(el('span', 'ico', '📁'));
      const mid = el('span', 'mid');
      mid.appendChild(el('span', 'n', String(label || nameOf(p))));
      mid.appendChild(el('span', 'p', String(p)));
      b.appendChild(mid);
      b.title = p + '\n点击 ⇒ 让「文件管理」跳到这个文件夹';
      b.addEventListener('click', () => {
        const api = (window.__kunFiles || {})[String(meta.filesPanel || '')];
        if (api && api.open) { api.open(p); say('文件管理 → ' + p, 'ok'); }
        else if (A && A.openPath) A.openPath(p);
        else say('这个场景没有可跳转的文件管理面板', 'warn');
      });
      return b;
    };
    const favs = (Array.isArray(meta.homeFolders) ? meta.homeFolders : [])
      .map((x) => (x && typeof x === 'object')
        ? { label: x.label || '', path: String(x.path || x.launchPath || '') }
        : { label: '', path: String(x || '') })
      .filter((x) => !!x.path);
    if (favs.length) {
      const g1 = mkSection('常用文件夹');
      favs.forEach((x) => g1.appendChild(chip(x.label, x.path)));
    }
    const TB2 = window.app && window.app.topbar;
    if (TB2 && TB2.recentFolders) {
      Promise.resolve().then(() => TB2.recentFolders()).then((r) => {
        if (disposed) return;
        const rows = ((r && r.rows) || []).filter((x) => x && x.path);
        if (!rows.length) return;
        const g2 = mkSection('最近打开的文件夹');
        rows.slice(0, 6).forEach((x) => g2.appendChild(chip('', x.path)));
      }).catch(() => { /* 读不到最近记录就不显示这一节 */ });
    }
  }
  // 空状态：说明 + 手填路径打开（没有"选择文件"对话框这回事，直接让用户粘真实路径 —— 他就喜欢写路径）
  function showEmpty(msg) {
    cur = { kind: 'empty', path: '', url: '', title: '', dirty: false, size: 0, mtime: 0 };
    remember('');
    const d = card('👁', meta.hint ? String(meta.hint) : '这里是预览位',
      msg || (meta.emptyMsg != null ? String(meta.emptyMsg)
        : '流程画布上双击一个节点，它对应的文件就摊在这里（文本能直接改、能存盘）。也可以自己填个路径：'));
    if (meta.home || meta.homeFolders) buildHome(d);
    const row = el('div', 'view-open');
    const inp = el('input', 'view-open-input');
    inp.type = 'text';
    inp.placeholder = '<视频工作流>';
    inp.spellcheck = false;
    const go = el('button', 'file-refresh', '打开');
    go.type = 'button';
    const run = () => { const p = inp.value.trim().replace(/^"|"$/g, ''); if (p) open({ path: p }); };
    go.addEventListener('click', run);
    inp.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); run(); }
    });
    row.appendChild(inp); row.appendChild(go);
    d.appendChild(row);
    if (quickLinks.length) d.appendChild(el('div', 'view-empty-sub', '右上角的按钮是本场景的常驻入口，点一下就在这儿打开。'));
    paint();
  }
  function needRestart(p) {
    const d = card('🔒', '这个要重启一次 GUI 才能用', F ? '' : '宿主这次启动时还没有文件读写接口（app.file）。重启 GUI 后：文本能直接在这里改、Ctrl+S 存盘。图片/视频/网页不受影响。', p);
    const row = el('div', 'view-open');
    const mk = (label, fn) => { const b = el('button', 'file-refresh', label); b.type = 'button'; b.addEventListener('click', fn); row.appendChild(b); };
    mk('🖥 用系统程序打开', () => { if (A && A.openPath) A.openPath(p); });
    mk('📂 定位', () => { if (A && A.revealPath) A.revealPath(p); });
    d.appendChild(row);
  }

  // ★2026-10-13★ 「预览更多类型」：内核渲染不了、也转不出 PDF 的封装/二进制类（zip/rar/7z/psd/exe/msi/db/iso/apk…）
  //   单独归一类 ⇒ 给一张**说清楚**的卡片 + 卡片里就能「🖥 系统打开 / 📂 定位」，绝不白屏、不静默失败（照自我复盘那份做法）。
  //   ⚠ 它同时是"素材管理双击不再拉系统程序"的兜底：用户双击一个 zip，看到的是这张卡，不是一屏乱码。
  function openOpaque(p, why) {
    const d = card('📦', '这类文件内核看不了：' + flowPathParts(p).file,
      (why ? why + '。' : '') + '它属于压缩包 / 安装包 / 二进制这类格式（内核渲染不了，也转不出 PDF）。'
      + '看内容请用系统程序打开；要在这里看，请选文本、图片、视频、音频、PDF、Office 或 HTML。', p);
    const row = el('div', 'view-open');
    const mk = (label, fn) => { const b = el('button', 'file-refresh', label); b.type = 'button'; b.addEventListener('click', fn); row.appendChild(b); };
    mk('🖥 用系统程序打开', () => { if (A && A.openPath) A.openPath(p); else say('没有宿主能力，打不开', 'warn'); });
    mk('📂 定位', () => { if (A && A.revealPath) A.revealPath(p); });
    d.appendChild(row);
    remember(p);
  }

  async function flushDirty() {
    if (!(cur.dirty && cur.kind === 'text' && cur.path && inner && inner.tagName === 'TEXTAREA')) return;
    if (!F || !F.write) { cur.dirty = false; return; }
    const p = cur.path, text = inner.value;
    let r = null;
    try { r = await F.write(p, text); } catch (e) { r = { ok: false, err: String((e && e.message) || e) }; }
    cur.dirty = false;
    if (r && r.ok) { cur.size = r.size || cur.size; cur.mtime = r.mtime || cur.mtime; say('✓ 切走之前先自动存了：' + flowPathParts(p).file, 'ok'); }
    else say('⚠ 自动保存失败：' + ((r && r.err) || '未知'), 'bad');
  }
  async function saveText() {
    if (!(cur.kind === 'text' && cur.path && inner && inner.tagName === 'TEXTAREA')) return false;
    if (!F || !F.write) { say('宿主还没重启过：重启一次 GUI 才能写文件', 'warn'); return false; }
    const r = await F.write(cur.path, inner.value);
    if (r && r.ok) {
      cur.dirty = false; cur.size = r.size || 0; cur.mtime = r.mtime || 0;
      say('✓ 已保存 ' + fmtClock(r.mtime) + '  ·  ' + cur.path, 'ok');
    } else say('⚠ ' + ((r && r.err) || '保存失败'), 'bad');
    paint();
    return !!(r && r.ok);
  }

  async function openText(p) {
    const stone = ++readSeq;
    card('⏳', '正在读：' + flowPathParts(p).file, '', p);
    if (!F || !F.read) { needRestart(p); return; }
    let r = null;
    try { r = await F.read(p); } catch (e) { r = { ok: false, err: String((e && e.message) || e) }; }
    if (disposed || stone !== readSeq) return;
    if (!r || !r.ok) {
      const d = card('⚠', '打不开这个文件', (r && r.err) || '未知错误', p);
      const row = el('div', 'view-open');
      const mk = el('button', 'file-refresh', '📄 新建空文件');
      mk.type = 'button';
      mk.addEventListener('click', async () => {
        const w = await F.write(p, '');
        if (w && w.ok) openText(p); else say('新建失败：' + ((w && w.err) || ''), 'bad');
      });
      const mk2 = el('button', 'file-refresh', '🖥 系统打开');
      mk2.type = 'button';
      mk2.addEventListener('click', () => { if (A && A.openPath) A.openPath(p); });
      row.appendChild(mk); row.appendChild(mk2);
      d.appendChild(row);
      remember('');
      return;
    }
    cur.size = r.size || 0; cur.mtime = r.mtime || 0; cur.dirty = false;
    // ★2026-10-13★ 认不出扩展名、其实是二进制的文件（无后缀 / .sample 这类）：读回来出现 NUL 或大量坏字符
    //   （U+FFFD = utf8 解不开的字节）⇒ 退回"看不了"卡片，绝不把乱码糊在面板里（照自我复盘那份做法）。
    const rawTxt = r.text == null ? '' : String(r.text);
    if (rawTxt && (rawTxt.indexOf('\u0000') >= 0 || (rawTxt.match(/\uFFFD/g) || []).length > 8)) {
      cur.kind = 'opaque'; paint();
      return openOpaque(p, '这个文件其实是二进制');
    }
    clearBody();
    const ta = el('textarea', 'view-ta');
    ta.value = r.text == null ? '' : String(r.text);
    ta.spellcheck = false;
    ta.addEventListener('input', () => { if (!cur.dirty) { cur.dirty = true; paint(); } });
    ta.addEventListener('keydown', (ev) => {
      ev.stopPropagation();                                  // 别让快捷键跑到宿主/画布那边去
      if ((ev.ctrlKey || ev.metaKey) && (ev.key === 's' || ev.key === 'S')) { ev.preventDefault(); saveText(); }
      else if (ev.key === 'Tab') {                           // 改 HTML / 脚本时 Tab 缩进比切焦点有用
        ev.preventDefault();
        const s = ta.selectionStart, e2 = ta.selectionEnd;
        ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(e2);
        ta.selectionStart = ta.selectionEnd = s + 2;
        if (!cur.dirty) { cur.dirty = true; paint(); }
      }
    });
    bodyBox.appendChild(ta);
    inner = ta;
    remember(p);
    paint();
    try { ta.focus(); } catch (e) { /* ignore */ }
  }
  function openImage(p) {
    clearBody();
    const img = el('img', 'view-img');
    img.alt = flowPathParts(p).file;
    // ★ 本地图片**优先走宿主 IPC 读成 data: URL**（app.oa.image，上限 12MB）——跟文件面板的大图同一条路。
    //   为什么不让 file:// 先试：2026-09-26 用户实测"预览里本地图打不开"，而 data: 这条路一直是通的
    //   （data: 是 CSP 一直放行的源；file:// 在不同内核/CSP 组合下不一定通）。IPC 读不了（比如 >12MB）再退回 file://。
    const K = window.app && window.app.oa;
    let imgTriedFile = false;
    const useFile = () => {
      if (imgTriedFile || disposed) return;
      imgTriedFile = true;
      img.src = fileUrl(p);
      img.addEventListener('error', () => {
        if (disposed) return;
        say('图片没显示出来：文件不在、或者它其实不是图片'
          + '（名字以 ._ 开头的是 macOS 元数据文件，4KB 左右，不是图）', 'bad');
      }, { once: true });
    };
    if (K && K.image && p) {
      Promise.resolve(K.image(p)).then(r => {
        if (disposed) return;
        if (r && r.ok && r.dataUrl) img.src = r.dataUrl;
        else useFile();                                  // 读不到（例如超过 12MB）⇒ 退回 file://
      }).catch(useFile);
    } else {
      useFile();
    }
    bodyBox.appendChild(img); inner = img;
    // ★ 滚轮放大 / 拖动平移 / 双击复原（2026-09-26 用户要求："显示图片时可以滚轮放大缩小看细节"）
    //   做法：只动图片自己的 transform —— translate(tx,ty) scale(z)，原点固定 0 0（不动面板布局）。
    //   滚轮以**光标所在的那个点**为锚（缩放时它在屏幕上原地不动，否则一放大就跑偏，细节没法看）：
    //   锚点坐标要的是"没缩放时的矩形"，所以量之前先把 transform 摘掉再量，同一帧内改回去（不闪屏）。
    //   监听挂在 bodyBox 上（图片小的时候，边上的黑边也能滚），换文件时由 clearBody 统一摘掉。
    img.style.transformOrigin = '0 0';
    img.style.cursor = 'zoom-in';
    let z = 1, tx = 0, ty = 0, lastPct = 100, dragging = false, lx = 0, ly = 0;
    const applyT = () => { img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + z + ')'; };
    const baseRect = () => {
      const keep = img.style.transform;
      img.style.transform = 'none';
      const r = img.getBoundingClientRect();
      img.style.transform = keep;
      return r;
    };
    const onWheel = (e) => {
      if (!img.clientWidth) return;
      e.preventDefault();                                   // 别让面板/页面跟着滚
      const r = baseRect();
      const cx = e.clientX - r.left, cy = e.clientY - r.top;
      const nz = Math.min(20, Math.max(0.2, z * Math.exp(-e.deltaY * 0.0016)));
      if (nz === z) return;
      tx += cx * (z - nz);                                  // 光标那个点原地不动（推导见上）
      ty += cy * (z - nz);
      z = nz; applyT();
      img.style.cursor = z > 1.01 ? 'grab' : 'zoom-in';
      const pct = Math.round(z * 100);
      if (pct !== lastPct) {                                // 别每个滚轮事件都刷状态行
        lastPct = pct;
        say('缩放 ' + pct + '%' + (z > 1.01 ? ' · 按住拖动平移 · 双击复原' : ''), '', 1400);
      }
    };
    const onDown = (e) => {
      if (z <= 1.01 || e.button !== 0) return;              // 没放大 = 不拖动（保持原来的选中/拖拽行为）
      dragging = true; lx = e.clientX; ly = e.clientY;
      img.style.cursor = 'grabbing';
      try { bodyBox.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    };
    const onMove = (e) => {
      if (!dragging) return;
      tx += e.clientX - lx; ty += e.clientY - ly;
      lx = e.clientX; ly = e.clientY;
      applyT();
    };
    const onUp = () => { if (!dragging) return; dragging = false; img.style.cursor = z > 1.01 ? 'grab' : 'zoom-in'; };
    const onDbl = () => {
      z = 1; tx = 0; ty = 0; applyT(); lastPct = 100;
      img.style.cursor = 'zoom-in';
      say('已复原成适应窗口（滚轮放大，放大后按住拖动看细节）', '', 1600);
    };
    bodyBox.addEventListener('wheel', onWheel, { passive: false });
    bodyBox.addEventListener('pointerdown', onDown);
    bodyBox.addEventListener('pointermove', onMove);
    bodyBox.addEventListener('pointerup', onUp);
    bodyBox.addEventListener('pointercancel', onUp);
    bodyBox.addEventListener('dblclick', onDbl);
    bodyHooks.push(() => {
      bodyBox.removeEventListener('wheel', onWheel);
      bodyBox.removeEventListener('pointerdown', onDown);
      bodyBox.removeEventListener('pointermove', onMove);
      bodyBox.removeEventListener('pointerup', onUp);
      bodyBox.removeEventListener('pointercancel', onUp);
      bodyBox.removeEventListener('dblclick', onDbl);
    });
    remember(p);
    paint();
  }
  function openMedia(p, kind) {
    clearBody();
    const v = el(kind === 'audio' ? 'audio' : 'video', 'view-media-el');
    v.controls = true;
    v.src = fileUrl(p);
    bodyBox.appendChild(v); inner = v;
    remember(p);
    paint();
  }
  function openWeb(src) {
    clearBody();
    const wv = document.createElement('webview');
    wv.setAttribute('partition', 'persist:view-' + pid.replace(/[^A-Za-z0-9_-]/g, '_'));
    wv.setAttribute('allowpopups', '');
    wv.setAttribute('src', src);
    wv.className = 'view-web';
    bodyBox.appendChild(wv); inner = wv;
    if (cur.path) remember(cur.path);
    paint();
  }
  // ---- PDF：用内核自带的 PDF 阅读器（<webview> 载 file://）----
  // 为什么不自己解析：Electron 自带 Chromium 的 PDF 查看器，翻页 / 缩放 / 搜索 / 打印都是现成的。
  // 万一这台机器上没出图（少数情况），工具栏的「🖥 系统打开」是兜底。
  function openPdf(p) {
    clearBody();
    const wv = document.createElement('webview');
    wv.setAttribute('partition', 'persist:view-' + pid.replace(/[^A-Za-z0-9_-]/g, '_'));
    wv.setAttribute('src', fileUrl(p));
    wv.className = 'view-web';
    bodyBox.appendChild(wv); inner = wv;
    remember(p);
    paint();
    say('PDF：用页面自带的工具条翻页/缩放；没显示出来就点「🖥 系统打开」', '', 6000);
  }
  // ---- Office / WPS 文档（★2026-10-13 升级：从"只能说怎么打开"变成"真能看"）----
  // 旧版只摊一张说明卡。现在先让主进程借本机装的 Office 把它转成 PDF（按文件缓存），
  //   转成功就直接喂给内核自带 PDF 阅读器 ⇒ Word / Excel / PPT 在这里就能看，版式是 Office 自己排的。
  // 转不动（.wps/.et/.dps 这类 WPS 私有格式、本机没装 Office、或主进程还是旧的）才退回那张说明卡，
  //   并把**具体原因**印在卡上 —— 用户明确要求"不要白屏、不要静默失败"。
  function openOffice(p) {
    const api = (window.app && window.app.file) || null;
    if (!api || typeof api.toPdf !== 'function') {
      openOfficeCard(p, '当前主进程还是旧的（没有 doc→PDF 接口）—— 重启一次 GUI 就能在这里内嵌预览');
      return;
    }
    clearBody();
    const stone = ++officeStone;        // clearBody 之后再取号：此后任何一次换内容都会让它作废
    const wrap = el('div', 'view-doc');
    wrap.appendChild(el('pre', 'view-doc-pre',
      '正在把这份 .' + extOf(p) + ' 转成 PDF 预览…\n\n'
      + '· 借本机装的 Office 转一次；第一次大约几秒，转完按文件缓存，再打开就是秒开\n'
      + '· 版式由 Office 自己排，跟原文件一致（翻页/缩放/搜索都用 PDF 阅读器那套）\n'
      + '· 不想等：直接点工具栏「🖥 系统打开」'));
    bodyBox.appendChild(wrap); inner = wrap;
    if (cur.path) remember(cur.path);
    paint();
    say('转换中…', '', 0);
    Promise.resolve(api.toPdf(p)).then(function (r) {
      if (disposed || stone !== officeStone) return;        // 期间切到别的文件了 ⇒ 丢掉这次结果
      if (r && r.ok && r.pdf) {
        openPdf(r.pdf);
        // openPdf 会把"上次看的文件"记成 %TEMP% 里那份转换产物 —— 这里改回**原始文档**：
        // 否则下次开面板会去恢复一个临时 PDF（临时目录一清就找不到，还会让人以为在预览 PDF）。
        remember(p);
        say(r.cached ? 'PDF（缓存命中）· 翻页/缩放用页面自带工具条' : '已转成 PDF 预览 · 下次打开秒开', '', 5000);
        return;
      }
      openOfficeCard(p, String((r && r.err) || '转换成 PDF 失败'));
    }).catch(function (e) {
      if (disposed || stone !== officeStone) return;
      openOfficeCard(p, '转换异常：' + String((e && e.message) || e));
    });
  }
  // 兜底卡片（转不动时才用）：说清是什么格式、为什么看不了、下一步点哪儿
  function openOfficeCard(p, why) {
    clearBody();
    const wrap = el('div', 'view-doc');
    const e = extOf(p);
    wrap.appendChild(el('pre', 'view-doc-pre',
      '这种格式（.' + e + '）没法内嵌预览。\n\n'
      + (why ? '原因：' + why + '\n\n' : '')
      + '三种做法：\n'
      + '  · 点工具栏「🖥 系统打开」—— 用 Word / WPS / Office 打开它（最常用）\n'
      + '  · 先在 Office 里「另存为 PDF」，PDF 能在预览面板里直接看\n'
      + '  · 只是要看/改文字：把内容贴给我，我在 AI 面板里处理'));
    wrap.appendChild(el('div', 'view-preset-cap', '文件'));
    wrap.appendChild(el('pre', 'view-preset-prompt', String(p)));
    bodyBox.appendChild(wrap); inner = wrap;
    remember(p);
    paint();
  }
  // ---- 两类"没有文件"的只读预览（画布上双击「固定流程预设」摊到这儿的东西）----
  // 共同点：都不读盘、不能改、**不写 last（remember）** —— 它们不是"上次看的文件"，
  //   写了的话下次开面板会试图按路径打开一个空路径。要改内容 = 回画布右键那个节点。
  // ① 只读文档（预览形式 = 文字说明）：把步骤 + 指令模板整段摊出来。
  //    为什么不用 readonly 的 textarea：那看着像"能改但点不动"，反而让人反复试；pre 一眼就是"看的"。
  function openDoc(o) {
    cur = {
      kind: 'text', path: '', url: '', title: String(o.title || ''), dirty: false, size: 0, mtime: 0,
      doc: true, note: String(o.note || '只读预览（要改就回画布右键那个节点 → ✎ 编辑节点）')
    };
    clearBody();
    const wrap = el('div', 'view-doc');
    // 用 pre 而不是普通 div：步骤/指令里的换行、缩进都是内容的一部分，不能被 HTML 折叠掉
    wrap.appendChild(el('pre', 'view-doc-pre', String(o.text == null ? '' : o.text)));
    bodyBox.appendChild(wrap); inner = wrap;
    paint();
  }
  // ② 流程图小图（预览形式 = 流程图小图）：小方块 + 箭头，**纯 HTML/CSS 的静态示意图**。
  //    ⚠ 这里是预览，不是可编辑画布 ⚠ —— 不拖、不连、不存盘。为什么不复用画布那套 DOM/SVG 内核：
  //    那套是编辑器（几十个事件 + 缩放 + 平移 + localStorage），为了画几个方块引进来，
  //    既拖慢预览面板，又会让人以为"这儿能连线"（不能，改法只有一个：右键画布上那个节点）。
  function openPresetMini(o) {
    const steps = (Array.isArray(o.steps) ? o.steps : []).map(s => String(s == null ? '' : s).trim()).filter(s => !!s);
    cur = {
      kind: 'preset', path: '', url: '', title: String(o.title || ''), dirty: false, size: 0, mtime: 0,
      doc: true, note: '固定流程预设 · ' + steps.length + ' 步（只读的示意图 —— 要改步骤就右键画布上那个节点）'
    };
    clearBody();
    const wrap = el('div', 'view-preset');
    if (!steps.length) wrap.appendChild(el('div', 'view-preset-empty', '这个预设还没写步骤（右键画布上那个节点 → ✎ 编辑节点，或在内置模板里挑一个）'));
    steps.forEach((s, i) => {
      const bx = el('div', 'view-preset-step');
      bx.appendChild(el('span', 'view-preset-no', String(i + 1)));
      bx.appendChild(el('span', 'view-preset-txt', s));
      wrap.appendChild(bx);
      if (i < steps.length - 1) {
        const ar = el('div', 'view-preset-arrow', '↓');
        ar.title = '下一步';
        wrap.appendChild(ar);
      }
    });
    const prompt = String(o.prompt || '').trim();
    if (prompt) {
      wrap.appendChild(el('div', 'view-preset-cap', '指令模板'));
      wrap.appendChild(el('pre', 'view-preset-prompt', prompt));
    }
    wrap.appendChild(el('div', 'view-preset-tip', '⚠ 这里是预览、不是可编辑画布 —— 要改步骤或指令，右键画布上那个节点 → ✎ 编辑节点'));
    bodyBox.appendChild(wrap); inner = wrap;
    paint();
  }

  // ★2026-09-26★ 项目文件夹（画布上双击「项目文件夹」节点）= 在预览面板里**摊开这个文件夹**：
  //   图片、视频直接给缩略图（视频用 <video preload="metadata"> 出首帧），双击任意一项 = 在**这个面板里**
  //   看/播（图片大图、视频/音频带播放条、文本可改可存）；顶部两个按钮：⟳ 刷新、📂 用资源管理器打开。
  //   列目录借宿主现成的 `app.oa.filesLocal`（= `oa:files:local`，本来是给 OA 用的，其实是通用的本地列目录，
  //   **不用新 IPC、不用重启 GUI**）。找不到预览面板时画布那边会退回"直接用资源管理器打开"。
  // ★2026-09-26★ 目录视图的小样式：**就地注入一段 <style>**（不去动 styles.css —— 那份不一定跟着热重载，
  //   而这里注入的只作用于 .kun-dir-* 这几个类名；幂等：已经插过就不重复插）。
  function ensureDirCss() {
    // ★2026-09-27 用户反馈：「文件夹预览里面的 md 文件显示太差了，可以显示文件名和图标」★
    //   原来是"缩略图区里放一个 📄 emoji + 下面一行窄窄的文件名"，实际看着就是**一张几乎全黑的空卡片**。
    //   现在：非图片/视频的文件（md/txt/json/srt…）走 `.plain` 卡片 —— **扩展名徽标当图标 + 文件名占两行**。
    //   ⚠ 必须带版本判据：老写法只有 `if (已存在) return`，改了 CSS 也不生效（同 ensureRunCss 那条经验）。
    // ★2026-09-27 v3 ★ 「卡片被压成 21~50px 横条」那条 bug 的修复就在下面这几条规则里（根因与量到的数字
    //   写在 .kun-dir-grid 那段注释里）。**版本号必须跟着改**（v2-filecards → v3-rows-fixed），
    //   否则老的 <style> 已经在文档里、`data-ver` 一样就直接 return，改了的 CSS 一条都不生效 —— 这条经验踩过两次。
    const VER = 'v4-grid-scroll';
    const old = document.getElementById('kun-view-dir-css');
    if (old && old.getAttribute('data-ver') === VER) return;
    if (old && old.parentNode) old.parentNode.removeChild(old);
    const st = document.createElement('style');
    st.id = 'kun-view-dir-css';
    st.setAttribute('data-ver', VER);
    st.textContent = [
      '.kun-dir-bar{display:flex;align-items:center;gap:8px;padding:7px 9px;border-bottom:1px solid var(--border);}',
      '.kun-dir-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--mono);font-size:11px;color:var(--text-dim);}',
      '.kun-dir-btn{display:inline-flex;align-items:center;gap:5px;padding:4px 11px;border-radius:7px;cursor:pointer;font:inherit;font-size:11.5px;line-height:1.5;color:var(--text);background:rgba(255,255,255,.05);border:1px solid var(--border);transition:background .14s ease,border-color .14s ease,transform .1s ease;}',
      '.kun-dir-btn:hover{background:rgba(255,255,255,.11);border-color:var(--accent);}',
      '.kun-dir-btn:active{transform:translateY(1px);}',
      // ★2026-09-27 修「卡片被压成横条」★（用户截图：预览面板摊开项目文件夹，26 张卡每张只剩 ~21~50px 高的
      //   一条压扁/裁切的图片，文件名和大小全看不见）。
      //   根因：`.kun-dir-grid` 是 `flex:1` + `min-height:0` 的 flex item，而预览面板只占 2×2 格
      //   （scenarios\video-workflow.json 的 vw-view = col1,row4,w2,h2；主窗口 1558×913 ⇒ 面板体 ≈770×314
      //   ⇒ 网格只剩 ≈218px 高），grid 内容却要 ≈1008px ⇒ flex 把网格**压到内容高度以下**，
      //   grid-auto-rows 默认 auto 的行一起被压成 20.5px（真浏览器量到：卡 21px、行 20.5312px、
      //   而 .kun-dir-thumb 的 computed height 仍是 118px ⇒ 缩略图整个溢出卡片，
      //   被 `.kun-dir-card{overflow:hidden}` 裁掉下半 ⇒ 只剩一条图片横条，名字/大小全被吃掉）。
      //   修法（打不烂的写法）：① 网格**不再参与收缩**（flex:none）+ 行高不压缩（grid-auto-rows:max-content）
      //     ⇒ 网格永远按内容排满，装不下就自己滚动（wrap 有 min-height:0，滚动条落在网格内部）；
      //   ② 卡片一律 flex 列布局 + min-height:0，缩略图 flex:none 不被压；
      //   ③ JS 里再给 thumb/img/video/name/meta 写**内联兜底尺寸**（见 openDir），样式被别处覆盖也塌不了。
      // ★2026-09-27 再修（用户反馈"预览不全"）★：上一版写成 `flex:none`（不参与收缩）⇒ 网格按**内容高度**撑到 1000+px，
      //   超出面板的部分被裁掉、**下面那些项够不到**。正解 = **允许收缩到面板高度 + 内部滚动**（`flex:1 1 auto` + `min-height:0` + `overflow:auto`），
      //   同时保留 `grid-auto-rows:max-content` —— 那才是最初"卡片被压成横条"的真根因（行高被压扁）。
      '.kun-dir-grid{flex:1 1 auto;min-height:0;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));grid-auto-rows:max-content;gap:9px;padding:10px;align-content:start;}',
      '.kun-dir-card{display:flex;flex-direction:column;min-height:0;border:1px solid var(--border);border-radius:9px;overflow:hidden;cursor:pointer;background:var(--bg-panel);transition:border-color .14s ease,box-shadow .14s ease,transform .1s ease;}',
      '.kun-dir-card:hover{border-color:var(--accent);box-shadow:0 4px 14px rgba(0,0,0,.35);transform:translateY(-1px);}',
      '.kun-dir-thumb{height:118px;flex:none;display:flex;align-items:center;justify-content:center;background:#0d1424;font-size:34px;overflow:hidden;}',
      // ★媒体缩略图按**原始比例**铺满（object-fit:contain）——不加这条 <video> 会被拉变形/裁掉★（2026-09-27 用户："合适比例显示不要压缩"）
      '.kun-dir-thumb>img,.kun-dir-thumb>video{display:block;width:100%;height:100%;object-fit:contain;background:#0a1120;}',
      // 文件名/尺寸行：flex:none + 最多两行（媒体卡与徽标卡**同一条规则**，不再分叉；长文件名换行不裁字）
      '.kun-dir-name{flex:none;padding:6px 8px 2px;font-size:11px;line-height:1.35;color:var(--text);'
        + 'white-space:normal;word-break:break-all;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;}',
      '.kun-dir-meta{flex:none;padding:0 8px 7px;font-size:10px;color:var(--text-dim);font-family:var(--mono);white-space:nowrap;}',
      '.kun-dir-empty{grid-column:1/-1;padding:22px 10px;text-align:center;color:var(--text-dim);font-size:12px;}',
      // ---- 非媒体文件（md/txt/json/srt/csv…）：不用 emoji 兜底，直接"扩展名徽标 + 两行文件名" ----
      '.kun-dir-card.plain .kun-dir-thumb{height:auto;min-height:66px;background:transparent;padding:13px 8px 4px;font-size:0;}',
      '.kun-dir-ext{display:inline-flex;align-items:center;justify-content:center;min-width:46px;padding:7px 12px;border-radius:9px;'
        + 'font-family:var(--mono);font-size:14px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;'
        + 'color:#7fe3ff;background:rgba(77,226,255,.13);border:1px solid rgba(77,226,255,.34);}',
      // 文件夹也用徽标（emoji 在不同机器上不一定有）
      '.kun-dir-card.dir .kun-dir-thumb{height:auto;min-height:66px;background:transparent;font-size:0;padding:13px 8px 4px;}',
      '.kun-dir-badge{display:inline-flex;align-items:center;justify-content:center;min-width:46px;padding:7px 12px;border-radius:9px;'
        + 'font-size:17px;color:#ffd479;background:rgba(224,179,65,.14);border:1px solid rgba(224,179,65,.36);}',
    ].join('\n');
    (document.head || document.body).appendChild(st);
  }
  async function openDir(p) {
    // ⚠ 先把整个 body 清干净：`clearBody()` 只删 `inner` 那**一个**节点，而这个视图有"工具条 + 网格"两块 ⇒
    //   只清 inner 会留下旧工具条（实测：双击两次 ⇒ 两根工具条叠着、卡片还被后来的空状态顶掉 ✗）。
    while (bodyBox.firstChild) bodyBox.removeChild(bodyBox.firstChild);
    inner = null;
    ensureDirCss();
    const K = (window.app && window.app.oa) || null;
    // 工具条 + 网格**包在一个 wrap 里**，wrap 就是 inner ⇒ 以后任何 clearBody() 都能一次清掉整块
    const wrap = el('div', 'view-dirwrap');
    wrap.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;';
    bodyBox.appendChild(wrap); inner = wrap;
    const bar = el('div', 'kun-dir-bar');
    const t = el('div', 'kun-dir-path', p);
    t.title = p;
    const bRef = el('button', 'kun-dir-btn', '⟳ 刷新');
    const bOpen = el('button', 'kun-dir-btn', '📂 用资源管理器打开');
    bar.appendChild(t); bar.appendChild(bRef); bar.appendChild(bOpen);
    wrap.appendChild(bar);
    const grid = el('div', 'kun-dir-grid');
    wrap.appendChild(grid);
    // ★2026-09-27 用户要求：「合适比例显示不要压缩，加个滚轮」★
    //   Ctrl/⌘ + 滚轮 = 调缩略图大小（72~320px，同时改卡片宽度）；**普通滚轮照旧滚动列表**（不抢滚动）。
    //   只作用在媒体卡（图片/视频）上；.plain/.dir 那种徽标卡高度自适应，别被内联高度压住。
    let thumbH = 118;
    const applyThumbSize = () => {
      const h = Math.round(thumbH);
      grid.style.gridTemplateColumns = 'repeat(auto-fill,minmax(' + Math.round(thumbH * 1.27) + 'px,1fr))';
      grid.querySelectorAll('.kun-dir-card:not(.plain):not(.dir) .kun-dir-thumb').forEach((x) => {
        // ⚠ 三个一起写：只写 height 的话，别的规则里的 flex-shrink / max-height 还是能把它压扁
        //   （2026-09-27 那条"卡片压成横条"的 bug 就是被 flex 压的）⇒ height + min/max 全部钉死。
        x.style.height = h + 'px';
        x.style.minHeight = h + 'px';
        x.style.maxHeight = h + 'px';
        x.style.flex = '0 0 auto';
      });
    };
    grid.addEventListener('wheel', (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;                 // 普通滚轮 = 正常滚动
      ev.preventDefault();
      thumbH = Math.max(72, Math.min(320, thumbH * (ev.deltaY < 0 ? 1.12 : 0.9)));
      applyThumbSize();
      say('缩略图 ' + Math.round(thumbH) + 'px（Ctrl+滚轮 继续调；普通滚轮 = 滚动列表）', '', 1600);
    }, { passive: false });
    bRef.addEventListener('click', () => openDir(p));
    bOpen.addEventListener('click', () => { const A2 = window.app && window.app.app; if (A2 && A2.openPath) A2.openPath(p); else say('没有宿主打开能力', 'warn'); });
    if (!K || !K.filesLocal) {
      grid.appendChild(el('div', 'view-empty-s', '宿主没有列目录的能力（app.oa.filesLocal）—— 这台 GUI 版本旧了'));
      paint(); return;
    }
    const r = await K.filesLocal(p);
    if (disposed) return;
    if (!r || !r.ok) { grid.appendChild(el('div', 'view-empty-s', '读不了这个文件夹：' + ((r && r.err) || p))); paint(); return; }
    const rows = (r.rows || []).filter(x => !/^\./.test(x.name));
    if (!rows.length) { grid.appendChild(el('div', 'view-empty-s', '这个文件夹还是空的 —— 产物生成后会出现在这儿')); paint(); return; }
    const IMG = /\.(png|jpe?g|webp|gif|bmp)$/i, VID = /\.(mp4|mov|mkv|webm|avi|m4v)$/i, AUD = /\.(mp3|wav|m4a|flac|aac)$/i;
    const fmtSize = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');
    let nMedia = 0;
    // ★内联兜底尺寸（2026-09-27 修"卡片压成横条"那条 bug 的第二道防线）★
    //   为什么非要写内联：这次的根因是**容器被 flex 压缩**导致卡片只剩 21px，将来任何一条别的规则
    //   （新加的 .flow-node* 段、全局 img/div 规则、主题覆盖…）都可能再把它压一次。
    //   把每张卡的**骨架尺寸直接钉在元素 style 上**，样式表被谁盖了都塌不了：
    //     thumb 高（媒体卡）/ min-height（徽标卡）、img/video 充满且 contain、name 两行、meta 一行。
    const THUMB_FALLBACK = 'flex:0 0 auto;height:' + Math.round(thumbH) + 'px;min-height:' + Math.round(thumbH) + 'px;'
      + 'display:flex;align-items:center;justify-content:center;overflow:hidden;';
    const MEDIA_FALLBACK = 'display:block;width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;flex:0 0 auto;';
    const BADGE_FALLBACK = 'flex:0 0 auto;height:auto;min-height:66px;display:flex;align-items:center;justify-content:center;overflow:hidden;';
    const NAME_FALLBACK = 'flex:0 0 auto;min-height:15px;padding:6px 8px 2px;font-size:11px;line-height:1.35;overflow:hidden;'
      + 'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all;';
    const META_FALLBACK = 'flex:0 0 auto;padding:0 8px 7px;font-size:10px;line-height:1.3;white-space:nowrap;overflow:hidden;';
    rows.forEach(it => {
      const full = p.replace(/[\\/]+$/, '') + '\\' + it.name;
      const card = el('div', 'kun-dir-card');
      card.title = it.name + (it.isDir ? '\n双击进入这个子文件夹' : (IMG.test(it.name) ? '\n双击看大图' : ((VID.test(it.name) || AUD.test(it.name)) ? '\n双击播放' : '\n双击打开')));
      const thumb = el('div', 'kun-dir-thumb');
      // ★非图片/视频：给"扩展名徽标 + 两行文件名"的卡片（不再靠 emoji 兜底 —— 用户反馈那些 md 看着就是一张空卡）★
      const extOf = (n) => { const m = /\.([A-Za-z0-9]{1,5})$/.exec(n || ''); return m ? m[1].toLowerCase() : '文件'; };
      const isBadge = it.isDir || (!IMG.test(it.name) && !VID.test(it.name));
      thumb.style.cssText = isBadge
        ? (BADGE_FALLBACK + 'background:transparent;font-size:0;padding:13px 8px 4px;')
        : THUMB_FALLBACK;
      if (it.isDir) { card.classList.add('dir'); const b = el('span', 'kun-dir-badge', '📁'); b.textContent = '📁'; thumb.appendChild(b); }
      else if (IMG.test(it.name)) { const im = el('img', ''); im.src = fileUrl(full); im.loading = 'lazy'; im.style.cssText = MEDIA_FALLBACK; thumb.appendChild(im); nMedia++; }
      else if (VID.test(it.name)) { const vd = document.createElement('video'); vd.src = fileUrl(full); vd.preload = 'metadata'; vd.muted = true; vd.style.cssText = MEDIA_FALLBACK; thumb.appendChild(vd); nMedia++; }
      else if (AUD.test(it.name)) { card.classList.add('plain'); const b = el('span', 'kun-dir-ext', '♪ ' + extOf(it.name)); thumb.appendChild(b); }
      else { card.classList.add('plain'); const b = el('span', 'kun-dir-ext', extOf(it.name)); thumb.appendChild(b); }
      card.appendChild(thumb);
      const nm = el('div', 'kun-dir-name', it.name);
      nm.title = it.name; nm.style.cssText = NAME_FALLBACK;
      const mt = el('div', 'kun-dir-meta', it.isDir ? '文件夹' : fmtSize(it.size || 0));
      mt.style.cssText = META_FALLBACK;
      card.appendChild(nm); card.appendChild(mt);
      card.addEventListener('dblclick', () => { if (it.isDir) open({ kind: 'dir', path: full, title: it.name }); else open({ path: full, title: it.name }); });
      grid.appendChild(card);
    });
    applyThumbSize();          // 卡片都建好了，先按当前缩略图尺寸排一次（Ctrl+滚轮 就在这个基础上调）
    remember(p);
    say(rows.length + ' 项' + (nMedia ? '（' + nMedia + ' 个图片/视频）' : '') + ' · 双击就在这个面板里看/播');
    paint();
  }
  async function open(opt) {
    const o = opt || {};
    const p = String(o.path || '').trim();
    const url = String(o.url || '').trim();
    await flushDirty();                                   // 切走之前先把没存的手改存了（防丢）
    if (disposed) return;
    const kind = o.kind || (p ? pickKind(p) : 'web');
    // 画布上两类"没有文件"的东西走这两条支线（**必须排在 !p && !url 那道判空前面**，
    // 否则它们没有路径，会直接被当成"空预览"清屏 —— 用户点了个预设却什么都没发生）
    if (kind === 'preset') return openPresetMini(o);
    if (kind === 'text' && !p && !url) return openDoc(o);
    if (!p && !url) { showEmpty(); return; }
    cur = { kind: kind, path: p, url: url, title: String(o.title || ''), dirty: false, size: 0, mtime: 0 };
    paint();
    if (kind === 'text') return openText(p);
    if (kind === 'image') return openImage(p);
    if (kind === 'video' || kind === 'audio') return openMedia(p, kind);
    if (kind === 'dir') return openDir(p);                       // ★项目文件夹：摊开列出里面的东西（图片/视频带缩略图）
    if (kind === 'web') return openWeb(url || fileUrl(p));
    if (kind === 'pdf') return openPdf(p);                       // PDF：内核自带阅读器
    if (kind === 'office') return openOffice(p);                 // Office/WPS：先转 PDF 再内嵌显示（★2026-10-13）
    if (kind === 'opaque') return openOpaque(p);                 // 压缩包/安装包/二进制：提示卡 + 系统打开（★2026-10-13）
    showEmpty();
  }

  B.save.addEventListener('click', () => saveText());
  B.reread.addEventListener('click', () => {
    if (cur.kind === 'dir') { open({ kind: 'dir', path: cur.path, title: cur.title }); return; }   // 目录要按 dir 重开，否则会被当成文本
    if (cur.path) open({ path: cur.path, title: cur.title });
  });
  B.sysopen.addEventListener('click', () => {
    const t = cur.path || cur.url;
    if (!t) return;
    if (A && A.openPath) A.openPath(t); else say('没有宿主能力，打不开', 'warn');
  });
  B.reveal.addEventListener('click', () => { if (cur.path && A && A.revealPath) A.revealPath(cur.path); })
  // 2026-10-18（vw-ai 派单）：复制当前文件完整路径。web/url 态没有磁盘路径 ⇒ 退回复制 URL。
  //   两条兜底照本文件既有写法：navigator.clipboard 优先（真 GUI 聚焦时最稳），失败退 textarea+execCommand。
  const viewCopyText = (txt) => {
    try {
      const ta = document.createElement('textarea');
      ta.value = txt;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  };
  B.copypath.addEventListener('click', () => {
    const txt = String(cur.path || cur.url || '').trim();
    if (!txt) { say('还没打开文件，没路径可复制', 'warn'); return; }
    const ok = () => say('✓ 已复制：' + txt);
    const fb = () => { if (viewCopyText(txt)) ok(); else say('复制失败（窗口可能没聚焦）· 路径：' + txt, 'warn'); };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(txt).then(ok, fb); return; }
    } catch (e) { /* 落到 fb */ }
    fb();
  });;
  B.close.addEventListener('click', () => showEmpty());
  B.src.addEventListener('click', () => { cur.kind = 'text'; paint(); openText(cur.path); });
  B.preview.addEventListener('click', async () => {
    const p = cur.path;
    await flushDirty();
    if (disposed) return;
    cur.kind = 'web'; cur.dirty = false; paint();
    openWeb(fileUrl(p));
  });

  const api = {
    pid: pid,
    current: () => ({ kind: cur.kind, path: cur.path, url: cur.url, title: cur.title, dirty: !!cur.dirty }),
    show: (o) => open(o || {}),
    clear: () => showEmpty()
  };
  window.__kunViews = window.__kunViews || {};
  window.__kunViews[pid] = api;

  // 开场：先按上次看的文件恢复（有才开），否则空状态
  let last = '';
  try { last = localStorage.getItem(storeKey) || ''; } catch (e) { last = ''; }
  if (last) open({ path: last });
  else showEmpty();

  return () => {
    disposed = true;
    readSeq++;
    // 面板被销毁（切场景 / ⟳）前抢存一次手改 —— 不能让用户的心血随面板一起没
    if (cur.dirty && cur.kind === 'text' && cur.path && inner && inner.tagName === 'TEXTAREA' && F && F.write) {
      try { F.write(cur.path, inner.value); } catch (e) { /* ignore */ }
    }
    if (flashTimer) clearTimeout(flashTimer);
    if (window.__kunViews && window.__kunViews[pid] === api) delete window.__kunViews[pid];
    clearBody();
  };
};

// ============ embed：把"本机自带的网页工具"整页内嵌进面板（<webview>） ============
// 首个用户：视频工作流 窗口1 = ComfyUI 控制台（http://127.0.0.1:8189/，bridge.py 起的本地页面）。
// 为什么用 <webview> 而不是 iframe：与 harness / 官网预览一致，guest view 独立进程更稳，
// 且能带自己的 partition（一板一分区），不和引擎面板串味。
//
// 配置（都在场景 json 的面板对象里，全是选填、缺省即"没有这个按钮"）：
//   meta.url          必填，要内嵌的页面
//   meta.failHint     连不上时卡片里的一句话排查提示
//   meta.launchPath   桌面启动器的路径（快捷方式/exe）：点「🖥 桌面启动」就用宿主能力打开它
//   meta.launchLabel  桌面启动按钮文字（默认「🖥 桌面启动」）
//   meta.launchHint   点完桌面启动后卡片里显示的那句话
//   meta.embedToggle  false = 不显示「内置/取消内置」按钮（默认显示）
//   meta.offHint      「取消内置」后卡片里的说明（默认一句通用说明）
// 为什么桌面启动不用新开 IPC：宿主通用能力 app:open-path 走 shell.openPath（= ShellExecute），
// 传桌面 .lnk 就等价于双击快捷方式，所以这条路不用重启 GUI 就能加。
//
// 「内置 / 取消内置」（2026-09-20 加，用户要求"比较灵活"）：取消内置 = 把 <webview> 真的摘掉
// （不是隐藏）——不再有 guest 进程、也不会有第二份轮询；选择记在 localStorage，⟳/切场景都记得住。
// 内嵌页面的 UA：Electron 默认 UA 尾巴上挂着 "Electron/43.4.0"，有的站点一看就把页面盖成
// 「使用环境异常 / 建议使用我们的官方产品」弹窗（DeepSeek 网页版 2026-09-20 实测如此）。
// meta.userAgent 写 "chrome" ⇒ 换成一条**纯 Chrome UA**，Chrome 版本取当前 Electron 真实内核版本
// （process.versions.chrome，不写死、不撒谎）；也可以直接写完整 UA 字符串；不写 = 不动（用默认）。
// 为什么用函数声明而不是顶层 const/let：renderers.js 会被反复 ⟳ 重新求值，顶层 const 会重复声明报错。
function resolveEmbedUA(v) {
  if (!v) return '';
  if (v !== 'chrome' && v !== true) return String(v);
  var ver = '';
  try { ver = (typeof process !== 'undefined' && process.versions && process.versions.chrome) || ''; } catch (e) { ver = ''; }
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'
    + (ver || '<IP>') + ' Safari/537.36';
}

// ==========================================================================================
// 2026-10-19 22:5x（宿主：「左边点开视频，右边直接说『总结这个』就行」· dg-dsh 派单）
//   当前视频同步：只在 **B站场景的 embed 面板** 上，每 1.5s 看一次 webview 的 URL，
//   抽 BV 号 + document.title，写到 `引擎\场景项目信息\B站\当前视频.json`（AI 侧已约定读它）。
//   ⛔ 不动 src / 不 reload / 不往页面里注入；⛔ 只在内容变化时写盘；⛔ 只认 bilibili 场景。
//   ⛔ 失败一律静默（同步挂了绝不影响看视频）。
// ==========================================================================================
function startBiliTrack(wv, meta) {
  try {
    var scene = String((meta && meta.scenario) || '');
    if (scene !== 'bilibili') return;                        // 别的场景嵌网页一律不装
    if (window.__biliTrack && window.__biliTrack.stop) window.__biliTrack.stop();   // 幂等：只跑一个
    var OUT = ((window.app && window.app.paths && window.app.paths.memRoot) || '') + '\\B站\\当前视频.json';
    var last = '', timer = null, alive = true, seenInDoc = false;
    function iso() {
      var d = new Date();
      var off = -d.getTimezoneOffset(), oh = Math.floor(Math.abs(off) / 60), om = Math.abs(off) % 60;
      var p = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' +
        p(d.getMinutes()) + ':' + p(d.getSeconds()) + (off >= 0 ? '+' : '-') + p(oh) + ':' + p(om);
    }
    function write(bv, url, title) {
      if (!url) return;                                       // webview 还没就绪 ⇒ 不写（免得刷一堆空记录）
      // ⚠ 2026-10-19 自查修的 bug：原来拿**整个 JSON**（含 at）比 ⇒ 每轮都不同 ⇒ 一直在刷盘。
      //   现在只比 bv+url+title；at 只记"这次写入的时间"。
      var key = String(bv) + '|' + url + '|' + String(title || '');
      if (key === last) return;
      var txt = JSON.stringify({ bv: bv, url: url, title: String(title || ''), at: iso() });
      // （内容没变已在上面按 key 拦掉；这句保留只为兼容旧注释，不会命中）
      last = key;
      try {
        if (window.app && window.app.file && window.app.file.write) {
          Promise.resolve(window.app.file.write(OUT, txt + '\n')).catch(function () { /* 静默 */ });
        }
      } catch (e) { /* 静默 */ }
    }
    function stop() { alive = false; if (timer) { clearInterval(timer); timer = null; } window.__biliTrack = null; }
    function tick() {
      if (!alive) return;
      var inDoc = document.body.contains(wv);
      if (inDoc) seenInDoc = true;                                  // 挂上过一次才算“活过”
      else if (seenInDoc) { stop(); return; }                       // 曾经挂上 → 现在没了 ⇒ 面板销毁/场景切走
      else return;                                                 // 还没挂上 ⇒ 先等（别把自己判死）
      var url = '';
      try { url = (wv.getURL && wv.getURL()) || ''; } catch (e) { url = ''; }
      if (!url) return;
      var m = /\/video\/(BV[0-9A-Za-z]+)/.exec(url);
      var bv = m ? m[1] : null;
      var done = function (t) { if (alive) write(bv, url, t); };
      // 2026-10-19 自查修：原来首页直接 done('') 不取 title ⇒ 文件里 title 永远是空串。
      //   现在统一走下面的"取 title"路径（bv=null 也照样取，契约里两态都有 title）。
      try {
        Promise.resolve(wv.executeJavaScript('document.title')).then(function (t) { done(t); }).catch(function () { done(''); });
      } catch (e) { done(''); }
    }
    timer = setInterval(tick, 1500);
    window.__biliTrack = { stop: stop, at: Date.now(), out: OUT };
    // 2026-10-19 23:4x（宿主：打字/滚动/选中都行，就是点了不跳转）——**换方式**：不依赖弹窗策略，
    //   直接在页面里接管"新窗口链接"：点 a[target=_blank] ⇒ 当前页面打开（location.href）。幂等、失败静默。
    var LINKFIX = '(function(){try{if(window.__dshLinkFix)return "ok";window.__dshLinkFix=1;'
      + 'document.addEventListener("click",function(e){try{'
      + 'var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;'
      + 'var h=a.getAttribute("href")||"";'
      + 'if(!h||h==="#"||h.indexOf("javascript:")===0||h.indexOf("#")===0)return;'
      + 'if(a.target==="_blank"||!a.target){e.preventDefault();location.href=a.href;}'
      + '}catch(_){}},true);return "ok";}catch(e){return "err";}})()';
    function installLinkFix() {
      try { Promise.resolve(wv.executeJavaScript(LINKFIX)).catch(function () {}); } catch (e) { /* ignore */ }
    }
    try { wv.addEventListener('did-finish-load', function () { installLinkFix(); }); } catch (e) {}
    installLinkFix();
    tick();
    if (window.console) console.log('[biliTrack] 已启动 ⇒ ' + OUT);
  } catch (e) { /* 静默 */ }
}

// ==========================================================================================
// 2026-10-19 23:2x（宿主：启动动画要可选）—— 外壳侧"播放层"
//   ① 启动时读 <盘根>:\DSH\外壳\data\boot-animation.json 的 id ⇒ 给 #boot-overlay 加 data-anim
//      （文件不存在/坏了 ⇒ 一律回落 classic，⛔ 绝不让启动失败）
//   ② window.__bootPreview(id)：把 overlay 亮出来按 id 播一遍，1.8 秒后收起（给插件点选用）
//   ⛔ 不碰 boot 逻辑（__bootPaint / __bootFinish / 超时 / 重试全在 renderer.js，一个字没动）
// ==========================================================================================
(function bootAnimRegistry() {
  var CFG = ((window.app && window.app.paths && window.app.paths.bootCfg) || '');
  // 2026-10-20（宿主：把片头视频做成启动动画）—— 视频铺满 overlay（muted 自动播放才允许），
  //   其余（底部光带/百分比/立即进入）由 CSS 叠在上面；只在 id=video 时挂，别的动画会把它摘掉。
  function ensureBootVideo(id) {
    try {
      var ov = document.getElementById('boot-overlay');
      if (!ov) return;
      var v = ov.querySelector('.boot-video');
      // 2026-10-20：支持多个视频动画 —— 按 id 选文件（video=线条睁眼鲸鱼 3D · slogan=为理想奋斗）
      var VID_SRC = {
        video: '../renderer/assets/boot-video.mp4',
        slogan: '../renderer/assets/boot-video-slogan.mp4'
      };
      var want = VID_SRC[id] || '';
      if (!want) { if (v) v.remove(); return; }
      if (v && v.getAttribute('data-anim-src') === want) { try { v.currentTime = 0; v.play(); } catch (e) {} return; }
      if (v) { try { v.remove(); } catch (e) {} v = null; }
      var el2 = document.createElement('video');
      el2.className = 'boot-video';
      el2.setAttribute('data-anim-src', want);
      el2.src = want;
      el2.autoplay = true; el2.muted = true; el2.playsInline = true;
      el2.setAttribute('muted', '');
      el2.setAttribute('playsinline', '');
      ov.insertBefore(el2, ov.firstChild);
      try { el2.play(); } catch (e) { /* 自动播放被拒也没关系，画面会在下次交互开始 */ }
    } catch (e) { /* 静默 */ }
  }
  // 2026-10-21（宿主：ideal 只有一屏太单一）—— 新动画 ideal2「星火 · 钢铁 · 理想」三幕轮播。
  //   画在 overlay 上（不进 .boot-card，免得跟进度条的 flex 布局打架）；id 不是 ideal2 就把这块摘掉。
  var BA_HTML = [
    '<div class="ba-act ba1">',
    '  <div class="ba-emblem"></div>',
    '  <div class="ba-spark s1"></div><div class="ba-spark s2"></div><div class="ba-spark s3"></div>',
    '  <div class="ba-spark s4"></div><div class="ba-spark s5"></div><div class="ba-spark s6"></div>',
    '  <div class="ba-quote">为理想而奋斗</div>',
    '  <div class="ba-sub">星星之火，可以燎原</div>',
    '</div>',
    '<div class="ba-act ba2">',
    '  <div class="ba-cam">',
    '    <div class="ba-flagStage">',
    '      <div class="ba-flag">',
    '        <div class="ba-strips"></div>',
    '        <div class="ba-shade"></div>',
    '        <svg class="ba-sketch" viewBox="0 0 480 320" fill="none" stroke="#ffd9a9" stroke-width="2.6" stroke-linejoin="round" aria-hidden="true">',
    '          <rect class="ba-draw" x="2" y="2" width="476" height="316" stroke-dasharray="1590" stroke-dashoffset="1590"/>',
    '          <polygon class="ba-draw d2" points="80.0,32.0 90.8,65.2 125.7,65.2 97.4,85.7 108.2,118.8 80.0,98.3 51.8,118.8 62.6,85.7 34.3,65.2 69.2,65.2" stroke-dasharray="330" stroke-dashoffset="330"/>',
    '          <polygon class="ba-draw d3" points="146.3,40.2 153.9,31.5 147.9,21.5 158.6,26.0 166.3,17.3 165.2,28.9 175.9,33.4 164.6,36.0 163.6,47.6 157.6,37.6" stroke-dasharray="120" stroke-dashoffset="120"/>',
    '          <polygon class="ba-draw d3" points="176.2,66.3 186.6,61.1 185.0,49.6 193.0,58.0 203.5,52.9 198.1,63.1 206.1,71.5 194.7,69.5 189.3,79.8 187.6,68.3" stroke-dasharray="120" stroke-dashoffset="120"/>',
    '          <polygon class="ba-draw d3" points="176.6,107.6 188.2,107.2 191.4,96.0 195.4,106.9 207.0,106.5 197.9,113.7 201.9,124.6 192.2,118.1 183.1,125.3 186.3,114.1" stroke-dasharray="120" stroke-dashoffset="120"/>',
    '          <polygon class="ba-draw d3" points="147.5,134.0 158.4,138.1 165.6,129.0 165.1,140.6 176.0,144.7 164.8,147.8 164.2,159.4 157.8,149.7 146.6,152.8 153.9,143.7" stroke-dasharray="120" stroke-dashoffset="120"/>',
    '        </svg>',
    '      </div>',
    '    </div>',
    '  </div>',
    '  <div class="ba-call">中华人民共和国万岁</div>',
    '  <div class="ba-sub">一九四九年 · 十月一日</div>',
    '</div>'
  ].join('');
  // ⚠ 动画 DOM 有版本号：改了 BA_HTML 就把 ART_VER 一起改，⟳ 热更新时才能把**旧 DOM** 换掉。
  //   （踩过的坑：只加"有就跳过"的幂等判断 ⇒ 热更新后页面上还是上一版的三幕，新旧文案叠在一起。）
  var ART_VER = '2026-10-21-i';
  // 2026-10-21 宿主：「随风飘要做得像真的」—— 旗帜改成 **40 条竖条**，每条只做上下位移、
  //   相位依次错开、振幅从旗杆那头（1px）到旗尾（13px）递增 ⇒ 看起来像布料在风里行走的波。
  //   这里的 SVG 只用来给每条当背景图（480×320 的旗面），条纹靠 background-position 切。
  var BA_FLAG_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320">'
    + '<rect width="480" height="320" fill="#e21b1b"/>'
    + '<polygon points="80.0,32.0 90.8,65.2 125.7,65.2 97.4,85.7 108.2,118.8 80.0,98.3 51.8,118.8 62.6,85.7 34.3,65.2 69.2,65.2" fill="#ffde00"/>'
    + '<polygon points="146.3,40.2 153.9,31.5 147.9,21.5 158.6,26.0 166.3,17.3 165.2,28.9 175.9,33.4 164.6,36.0 163.6,47.6 157.6,37.6" fill="#ffde00"/>'
    + '<polygon points="176.2,66.3 186.6,61.1 185.0,49.6 193.0,58.0 203.5,52.9 198.1,63.1 206.1,71.5 194.7,69.5 189.3,79.8 187.6,68.3" fill="#ffde00"/>'
    + '<polygon points="176.6,107.6 188.2,107.2 191.4,96.0 195.4,106.9 207.0,106.5 197.9,113.7 201.9,124.6 192.2,118.1 183.1,125.3 186.3,114.1" fill="#ffde00"/>'
    + '<polygon points="147.5,134.0 158.4,138.1 165.6,129.0 165.1,140.6 176.0,144.7 164.8,147.8 164.2,159.4 157.8,149.7 146.6,152.8 153.9,143.7" fill="#ffde00"/>'
    + '</svg>';
  function buildFlagStrips(root) {
    try {
      var box = root && root.querySelector ? root.querySelector('.ba-strips') : null;
      if (!box || box.getAttribute('data-built') === '1') return;
      var uri = 'data:image/svg+xml;base64,' + btoa(BA_FLAG_SVG);   // 纯 ASCII，btoa 安全
      // 2026-10-21：旗面放大到 640×427 ⇒ 80 条 × 8px、振幅 1~17px（越靠旗尾甩得越大，才有"挥舞"感）
      var N = 80, STEP = 8, parts = [];
      for (var i = 0; i < N; i++) {
        var amp = (1 + 21 * i / (N - 1)).toFixed(1);
        parts.push('<div class="ba-strip" style="left:' + (i * STEP) + 'px;'
          // 竖条是 top:-20 / 高度 +40（上下留出位移余量）⇒ 背景也要往下补 20px，否则旗面整体上移 20px
          + "background-image:url('" + uri + "');background-position:-" + (i * STEP) + 'px 20px;'
          + '--amp:' + amp + ';animation-delay:-' + (i * 0.03).toFixed(2) + 's"></div>');
      }
      box.innerHTML = parts.join('');
      box.setAttribute('data-built', '1');
    } catch (e) { /* ignore */ }
  }
  function ensureBootArt(id) {
    try {
      var ov = document.getElementById('boot-overlay');
      if (!ov) return;
      var old = document.getElementById('boot-art');
      if (id !== 'ideal2') { if (old && old.parentNode) old.parentNode.removeChild(old); return; }
      if (old && old.getAttribute('data-ver') === ART_VER) return;   // 同版本：保留（重建会重启动画）
      if (old && old.parentNode) old.parentNode.removeChild(old);     // 旧版本：拆掉重建
      var d = document.createElement('div');
      d.id = 'boot-art';
      d.className = 'ba-stage';
      d.setAttribute('data-ver', ART_VER);
      d.innerHTML = BA_HTML;
      ov.appendChild(d);
      buildFlagStrips(d);
    } catch (e) { /* 静默 */ }
  }
  // 2026-10-22（宿主：切到别的场景后，启动动画预览就看不见了）——
  //   #boot-overlay 原本挂在 #harness-view 里面，一切场景那个 .view 就 display:none，遮罩跟着消失。
  //   这里把它**提到 body 上**（只提一次）并加 .lifted（position:fixed 盖满整窗）⇒ 任何页签下预览/启动进度都看得见。
  function liftOverlay() {
    var el = document.getElementById('boot-overlay');
    if (!el) return null;
    if (el.parentNode !== document.body) document.body.appendChild(el);
    el.classList.add('lifted');
    return el;
  }
  function apply(id) {
    try {
      var ov = liftOverlay();
      if (!ov) return false;
      ov.setAttribute('data-anim', String(id || 'classic'));
      ensureBootVideo(String(id || "classic"));
      ensureBootArt(String(id || 'classic'));
      return true;
    } catch (e) { return false; }
  }
  try {
    var F = window.app && window.app.file;
    if (F && F.read) {
      if (!window.__bpwTicks) window.__bpwTicks = 0; if (++window.__bpwTicks % 5 === 0) log('tick ' + window.__bpwTicks + ' hidden=' + document.hidden);
      Promise.resolve(F.read(CFG)).then(function (r) {
        var txt = (typeof r === 'string') ? r : ((r && (r.text || r.content)) || '');
        var id = 'classic';
        try { var j = JSON.parse(txt); if (j && j.id) id = String(j.id); } catch (e) { /* 坏文件 ⇒ classic */ }
        apply(id);
      }).catch(function () { apply('classic'); });
    }
  } catch (e) { /* 读配置失败 ⇒ 什么都不做 = classic */ }
  window.__bootPreview = function (id) {
    try {
      var ov = document.getElementById('boot-overlay');
      if (!ov) return false;
      var play = function (real) {
        var rid = String(real || 'classic');
        ov = liftOverlay() || ov;          // 预览也走"提 body"（切到别的场景同样看得见）
        ov.classList.remove('hide', 'err');
        ov.setAttribute('data-anim', rid);
        ensureBootVideo(rid);
        ensureBootArt(rid);
        window.__bootId = rid;
        if (window.__bootPaint) {
          window.__bootPaint({ stage: 'anim', pct: 42, text: '启动动画预览：' + rid, detail: '1.8 秒后自动收起' });
        }
        setTimeout(function () {
          try { if (window.__bootFinish) window.__bootFinish(); else ov.classList.add('hide'); } catch (e) { /* ignore */ }
        // 2026-10-21：视频 7.5s；三幕动画 ideal2 要 11s 才能看完三幕
        }, (rid === 'video') ? 7500 : ((rid === 'ideal2') ? 11000 : 1800));
      };
      if (id) { play(id); return true; }
      // 2026-10-19 23:5x（宿主：设置里改了但预览没变）—— 不传 id 时**现读一遍配置**：
      //   插件里刚点完卡片，菜单里的预览立刻就是新的（不用等下次启动）。
      var F = window.app && window.app.file;
      if (F && F.read) {
        Promise.resolve(F.read(CFG)).then(function (r) {
          var txt = (typeof r === 'string') ? r : ((r && (r.text || r.content)) || '');
          var cur = 'classic';
          try { var j2 = JSON.parse(txt); if (j2 && j2.id) cur = String(j2.id); } catch (e) { /* classic */ }
          play(cur);
        }).catch(function () { play(ov.getAttribute('data-anim') || 'classic'); });
      } else {
        play(ov.getAttribute('data-anim') || 'classic');
      }
      return true;
    } catch (e) { return false; }
  };
})();

// ==========================================================================================
// 2026-10-20（宿主：把常用网站的"智能抠图"做成**本地**工具）—— 场景「抠图」的主面板
//   引擎：本地 venv 里的 rembg（主进程 app.cut.run 起一次进程，算完就退，不常驻；图片不出本机）。
//   图片来源：① 左边「文件管理」里单击图片 ⇒ 走 window.__kunViews[面板id].show({path}) 送进来
//            ② 面板上的「选择图片…」(app.pickFile 系统对话框) ③ 直接把图片拖进来 (app.filePath)
//   输出：同目录 `<原名>_抠图.png`（带透明通道），旁边给 复制路径 / 定位 / 系统打开。
// ==========================================================================================
// 2026-10-20（宿主：「不要做成场景，做成一个小工具放在 CPU 左边，剪刀图标和其它图标风格一致」
//            + 「只有开始抠图吗，有没有橡皮或者扩选」）—— 顶栏「本地抠图」小工具
//   · 按钮：.titlebar-controls 里、负载胶囊（#tbs-load）**左边**；16px 线稿剪刀，与手机/月亮同一套 .tb-btn
//   · 弹层：居中（最宽 980、最高 88vh），左原图右结果 = 一块可精修的画布
//   · 引擎：<盘根>:\DSH\工具\抠图（rembg，离线）→ app.cut.run；读/存 PNG → app.cut.read / app.cut.write
//   · 精修（答宿主的问题：自动抠图只是第一步）：
//       橡皮擦 = 把不要的地方擦成透明；恢复笔 = 把擦掉/误抠的地方补回来（按自动结果的 alpha）
//       扩选 +N / 缩减 -N = 边缘整体外扩 / 内收 N 像素；羽化 N = 边缘过渡变软
//       撤销 / 重置（回到自动结果）/ 保存（覆盖 <原名>_抠图.png）/ 复制路径 / 定位
//   ⚠ 只有点过「✂ 自动抠图」之后才有画布可修；编辑全在本地 canvas，不联网。
// ==========================================================================================
/* 开源版：本地抠图入口已移除 */
// ==========================================================================================
// 2026-10-20（dg-dsh 派单）—— 顶栏「本地模型」开关（**只在主窗口**）
//   状态：app.localmodel.status() → {running,pid,vramFreeMb,modelReady}（亮=开 / 灰=关）
//   点击：app.localmodel.toggle()（脚本最多 90s：启动要等 /health + 真出字；启动中显示 loading）
//   悬停：本地 Qwen3-8B（GPU）· 显存空闲 N MB · 不用时关掉释放
//   失败：把脚本 stderr 最后一行弹出来（常见：显存不足 <5000MB）
//   ⛔ 不动引擎、不动 profile：只调 <盘根>:\DSH\工具\本地模型.mjs
// ==========================================================================================
(function localModelTopbar() {
  var LM = window.app && window.app.localmodel;
  // 只在主窗口（分离窗口是一窗一场景，别让这个开关重复出现）
  try { if (/[?&]solo=1/.test(location.search || '')) return; } catch (e) { return; }

  // ⟳ 重注入：把上一份按钮**全清掉**（可能不止一个：旧闭包的 place() 定时器会把摘下来的按钮再插回去）
  try {
    var olds = document.querySelectorAll('#btn-localmodel');
    for (var oi = 0; oi < olds.length; oi++) { if (olds[oi].parentNode) olds[oi].parentNode.removeChild(olds[oi]); }
  } catch (e) { /* ignore */ }
  window.__lmGen = (window.__lmGen || 0) + 1;
  var MY_GEN = window.__lmGen;

  var ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
    + '<rect x="2.7" y="2.7" width="10.6" height="10.6" rx="2.2" stroke="currentColor" stroke-width="1.25"/>'
    + '<rect x="5.5" y="5.5" width="5" height="5" rx="1.1" stroke="currentColor" stroke-width="1.25"/>'
    + '<path d="M6.4 2.7V1.3M9.6 2.7V1.3M6.4 14.7v-1.4M9.6 14.7v-1.4M2.7 6.4H1.3M2.7 9.6H1.3M14.7 6.4h-1.4M14.7 9.6h-1.4" stroke="currentColor" stroke-width="1.05" stroke-linecap="round"/>'
    + '</svg>';

  var st = { running: false, vram: null, modelReady: null, busy: false, err: '', at: 0 };
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tb-btn tb-tools lm-pill lm-off';
  btn.id = 'btn-localmodel';
  btn.innerHTML = ICON + '<span class="lm-txt">本地模型 关</span>';

  function toast(msg, bad) {
    try {
      var box = document.querySelector('.tbs-toasts');
      if (!box) { box = document.createElement('div'); box.className = 'tbs-toasts'; document.body.appendChild(box); }
      var t = document.createElement('div');
      t.className = 'tbs-toast' + (bad ? ' bad' : '');
      t.textContent = msg;
      box.appendChild(t);
      setTimeout(function () { t.classList.add('out'); setTimeout(function () { t.remove(); }, 320); }, 4600);
    } catch (e) { /* ignore */ }
  }

  function place() {
    if (window.__lmGen !== MY_GEN) return;     // 旧闭包（⟳ 之前那份）不再往 DOM 里插东西
    var controls = document.querySelector('#titlebar .titlebar-controls');
    if (!controls) return;
    if (btn.parentNode !== controls) {
      // 2026-10-20（宿主报"最小化没反应"后）—— 挪到 **⟳ 左边**：离窗口控制区（─ □ ✕）远一点，
      //   以后 pill 再变宽也碰不到最小化/最大化/关闭那三颗。
      var ref = document.getElementById('btn-refresh') || document.getElementById('btn-plugins')
        || document.getElementById('btn-theme') || null;
      if (ref && ref.parentNode === controls) controls.insertBefore(btn, ref);
      else controls.appendChild(btn);
    }
  }

  function paint() {
    var on = !!st.running;
    btn.classList.toggle('lm-on', on && !st.busy);
    btn.classList.toggle('lm-off', !on && !st.busy);
    btn.classList.toggle('lm-busy', !!st.busy);
    btn.disabled = false;
    // 带字：开=绿「本地模型 开」/ 关=灰「本地模型 关」/ 忙=琥珀「启动中…」「停止中…」
    var txt = btn.querySelector('.lm-txt');
    if (txt) {
      txt.textContent = st.busy
        ? ('本地模型 ' + (on ? '停止中…' : '启动中…'))
        : ('本地模型 ' + (on ? '开' : '关'));
    }
    var vr = (typeof st.vram === 'number') ? ('显存空闲 ' + st.vram + ' MB') : '显存空闲 —';
    var tip = '本地 Qwen3-8B（GPU）· ' + vr + ' · 不用时关掉释放';
    tip += on ? '\n（运行中 —— 点一下停掉，释放显存）' : '\n（点一下启动，约 10 秒）';
    if (st.busy) tip = '正在启动/停止本地模型…（最多 90 秒）';
    if (st.modelReady === false) tip += '\n⚠ 模型文件没找到（<模型目录>\\qwen3-8b）';
    if (st.err) tip += '\n⚠ ' + st.err;
    btn.title = tip;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function refresh() {
    if (!LM || !LM.status) { st.err = '这个 GUI 版本还没有本地模型通道（要重启一次工作台）'; paint(); return; }
    Promise.resolve(LM.status()).then(function (r) {
      if (!r) { st.err = '读不到状态'; paint(); return; }
      if (typeof r.vramFreeMb === 'number') st.vram = r.vramFreeMb;
      if (r.modelReady === false) st.modelReady = false; else st.modelReady = true;
      if (r.ok) { st.err = ''; st.running = !!r.running; st.at = Date.now(); }
      else st.err = r.err || '读不到状态';
      paint();
    }).catch(function (e) { st.err = (e && e.message) || String(e); paint(); });
  }

  function toggle() {
    if (st.busy) return;
    if (!LM || !LM.toggle) { st.err = '要重启一次工作台才有开关通道'; paint(); return; }
    st.busy = true; st.err = ''; paint();
    var t0 = Date.now();
    Promise.resolve(LM.toggle()).then(function (r) {
      st.busy = false;
      if (r && typeof r.vramFreeMb === 'number') st.vram = r.vramFreeMb;
      if (r && r.ok) {
        st.running = !!r.running;
        toast('本地模型：' + (st.running ? '已启动' : '已停止') + ' · ' + Math.round((Date.now() - t0) / 1000) + ' 秒', false);
      } else {
        if (r && typeof r.running === 'boolean') st.running = r.running;
        st.err = (r && r.err) || '切换失败';
        toast('本地模型切换失败：' + st.err, true);
      }
      paint();
    }).catch(function (e) {
      st.busy = false;
      st.err = (e && e.message) || String(e);
      toast('本地模型切换失败：' + st.err, true);
      paint();
    });
  }

  btn.addEventListener('click', function (ev) { ev.stopPropagation(); toggle(); });
  place();
  var tries = 0;
  var tm = setInterval(function () {
    place();
    if (++tries > 25) clearInterval(tm);
  }, 400);
  refresh();
  // 只在窗口有焦点时每 20 秒对一次状态（不额外养进程：脚本本身 0.2s 就跑完）
  setInterval(function () {
    if (document.hidden || !document.hasFocus()) return;
    if (st.busy) return;
    refresh();
  }, 20000);
  window.addEventListener('focus', function () { if (!st.busy) refresh(); });
  paint();
})();

renderers.embed = (body, meta, head) => {  body.classList.add('embed-panel');
  const url = String(meta.url || '');
  const A = window.app && window.app.app;   // app = 宿主通用能力（开外链/定位路径），不占任何场景命名空间
  const pid = String(meta.id || 'panel');
  const storeKey = 'app.embed.on.' + pid;
  const launchPaths = (Array.isArray(meta.launchPaths) ? meta.launchPaths : [meta.launchPath])
    .filter((p) => typeof p === 'string' && p);
  let wv = null;
  let disposed = false;
  let retryTimer = null;
  let retryLeft = 0;

  // 记住"内置还是没内置"：默认内置；用户点了取消内置就一直是取消状态，直到自己切回来
  let embedded = true;
  try { if (window.localStorage.getItem(storeKey) === '0') embedded = false; } catch (e) { /* 存储不可用就按默认 */ }
  const remember = (on) => { try { window.localStorage.setItem(storeKey, on ? '1' : '0'); } catch (e) { /* ignore */ } };

  const msg = el('div', 'embed-msg', '');
  body.appendChild(msg);
  const clearCards = () => {
    const c = body.querySelectorAll('.embed-fail, .embed-off');
    for (let i = 0; i < c.length; i++) c[i].remove();
  };
  const showMsg = (t) => { msg.textContent = t; msg.style.display = ''; };
  const hideMsg = () => { msg.style.display = 'none'; };

  // 桌面启动：按候选顺序试，第一个打开成功就停（用桌面快捷方式 = 等价双击）
  const needsRetry = () => (!wv || !!body.querySelector('.embed-fail'));   // 页面好好的就别去折腾它
  const launch = async (statusEl) => {
    if (!launchPaths.length) return false;
    let ok = false;
    for (let i = 0; i < launchPaths.length; i++) {
      const p = launchPaths[i];
      try {
        const r = A && A.openPath ? await A.openPath(p) : (window.open(p, '_blank'), { ok: true });
        if (r && r.ok) { ok = true; break; }
      } catch (e) { /* 试下一个 */ }
    }
    const failText = '桌面启动失败：没找到启动器（' + launchPaths.join(' / ') + '），请手动双击桌面快捷方式。';
    if (statusEl) statusEl.textContent = ok ? (meta.launchHint || '已调用桌面启动器，等它起来（本机约 1~2 秒），好会自动接上…') : failText;
    if (ok) { if (needsRetry()) autoRetry(); }
    else showMsg(failText);   // 标题行没有状态栏，失败就写到面板中间，别静默
    return ok;
  };

  // 点了桌面启动后：每 2 秒自己重试一次，最多 12 次（约 24 秒）；成功或超时就停，不留定时器
  const stopRetry = () => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } };
  const autoRetry = () => {
    if (disposed || !embedded || retryTimer) return;
    retryLeft = 12;
    const tick = () => {
      retryTimer = null;
      if (disposed || !embedded) return;
      if (retryLeft-- <= 0) { showMsg('等不到 ' + url + ' 起来，点「🔄 刷新」再试，或看桌面那个窗口是不是报错了。'); return; }
      clearCards();
      // 失败时 did-fail-load 会把 webview 摘掉，所以这里可能是"没有 wv"的状态 → 重新挂一个
      if (!wv) mount();
      else { try { wv.reload(); } catch (e) { try { wv.loadURL(url); } catch (e2) { /* ignore */ } } }
      retryTimer = setTimeout(tick, 2000);
    };
    retryTimer = setTimeout(tick, 2000);
  };

  const makeBtn = (label, title, cls) => {
    const b = el('button', cls || 'file-refresh', label);
    if (title) b.title = title;
    return b;
  };

  // 内嵌页面的滚动条：guest 是**另一个文档**，工作台的 ::-webkit-scrollbar 管不到它，
  // 默认那条白条在深色面板里特别扎眼 ⇒ 往 guest 里注一层同款深色细条（meta.scrollbar === false 可关）
  const SCROLL_CSS = '::-webkit-scrollbar{width:10px;height:10px}'
    + '::-webkit-scrollbar-track{background:transparent}'
    + '::-webkit-scrollbar-thumb{background:rgba(148,163,184,.42);border-radius:5px;border:2px solid transparent;background-clip:content-box}'
    + '::-webkit-scrollbar-thumb:hover{background:rgba(148,163,184,.62);background-clip:content-box}'
    + '::-webkit-scrollbar-corner{background:transparent}';
  const applyScrollCss = () => {
    if (meta.scrollbar === false || !wv) return;
    try {
      if (typeof wv.insertCSS === 'function') {
        const p = wv.insertCSS(SCROLL_CSS);
        if (p && p.catch) p.catch(() => { /* guest 已销毁 */ });
        return;
      }
      // 老 Electron 没有 insertCSS：退化成往 guest 里塞一个 <style>（带 id，重复注入只留一份）
      if (typeof wv.executeJavaScript === 'function') {
        const p = wv.executeJavaScript('(function(){if(document.getElementById("kun-scrollbar-css"))return;'
          + 'var s=document.createElement("style");s.id="kun-scrollbar-css";s.textContent=' + JSON.stringify(SCROLL_CSS)
          + ';(document.head||document.documentElement).appendChild(s);})()');
        if (p && p.catch) p.catch(() => { /* ignore */ });
      }
    } catch (e) { /* 注入失败不影响页面 */ }
  };

  // ---- 挂上 webview（内置模式）----
  const mount = () => {
    if (wv || !url) return;
    hideMsg();
    clearCards();
    wv = document.createElement('webview');
    wv.className = 'embed-wv';
    // partition 必须在首次导航前设好；面板 id 决定分区名，避免和 harness 的会话分区混用
    wv.setAttribute('partition', 'persist:embed-' + pid.replace(/[^A-Za-z0-9_-]/g, '_'));
    // UA 也必须在首次导航前设好（加载后再改要重载才生效）
    const ua = resolveEmbedUA(meta.userAgent);
    if (ua) wv.setAttribute('useragent', ua);
    // 2026-10-19（宿主：B站场景一点开就跳两个 Edge 窗口）——根因：embed 的 webview 开了 allowpopups，
    //   B站页面会 window.open 它自己的内部页（leader-election/iframe.html、Cross Origin Local Storage），
    //   而 main.js 的 setWindowOpenHandler 对非内部 URL 一律 openInSystemBrowser() ⇒ 跑到系统浏览器。
    //   现在**默认不给弹窗**（浏览器不会弹，也不会跳 Edge）；确实需要弹窗的面板，在场景 json 里写 "allowPopups": true。
    if (meta.allowPopups === true) wv.setAttribute('allowpopups', '');
    wv.addEventListener('dom-ready', applyScrollCss);
    startBiliTrack(wv, meta);   // 2026-10-19：B站场景「当前视频」同步（非 B站场景内部直接 return）
    wv.addEventListener('did-finish-load', () => { hideMsg(); clearCards(); stopRetry(); applyScrollCss(); });
    wv.addEventListener('did-fail-load', (e) => {
      // -3 = ERR_ABORTED：正常重载/跳转时的取消，不算故障
      if (e && e.errorCode === -3) return;
      if (wv) { try { wv.remove(); } catch (ex) { /* ignore */ } wv = null; }
      hideMsg();
      clearCards();
      showFail(e);
    });
    wv.setAttribute('src', url);
    body.appendChild(wv);
  };

  // ---- 摘掉 webview（取消内置模式）----
  const unmount = () => {
    stopRetry();
    if (wv) { try { wv.remove(); } catch (e) { /* ignore */ } wv = null; }
    clearCards();
    showMsg('已取消内置：这个面板不再加载 ' + url + '（省一份 guest 进程和轮询）。');
  };

  const showFail = (e) => {
    const box = el('div', 'embed-fail');
    box.appendChild(el('div', 'embed-fail-icon', '🔌'));
    box.appendChild(el('div', 'embed-fail-title', '连不上 ' + url));
    box.appendChild(el('div', 'embed-fail-sub', meta.failHint || '确认这个服务在本机跑着，再点「重试」。'));
    if (e && (e.errorDescription || e.errorCode)) {
      box.appendChild(el('div', 'embed-fail-err', String(e.errorDescription || e.errorCode)));
    }
    const status = el('div', 'embed-fail-status', '');
    const row = el('div', 'embed-actions');
    if (launchPaths.length) {
      const lb = makeBtn(meta.launchLabel || '🖥 桌面启动', '按场景 json 里配的启动器把桌面程序拉起来', 'file-refresh embed-btn');
      lb.addEventListener('click', () => launch(status));
      row.appendChild(lb);
    }
    const retry = makeBtn('🔄 重试', '再连一次', 'file-refresh embed-btn');
    retry.addEventListener('click', () => {
      hideMsg();
      clearCards();
      mount();
    });
    row.appendChild(retry);
    box.appendChild(row);
    box.appendChild(status);
    body.appendChild(box);
  };

  const showOff = () => {
    clearCards();
    hideMsg();
    const box = el('div', 'embed-off');
    box.appendChild(el('div', 'embed-off-icon', '⏏️'));
    box.appendChild(el('div', 'embed-off-title', '已取消内置'));
    box.appendChild(el('div', 'embed-off-sub', meta.offHint
      || '这个面板不再内嵌页面（省一份 guest 进程和它的轮询）。要在这里看就点「🔗 内置」切回来；桌面那个窗口不受影响。'));
    const status = el('div', 'embed-fail-status', '');
    const row = el('div', 'embed-actions');
    if (launchPaths.length) {
      const lb = makeBtn(meta.launchLabel || '🖥 桌面启动', '按场景 json 里配的启动器把桌面程序拉起来', 'file-refresh embed-btn');
      lb.addEventListener('click', () => launch(status));
      row.appendChild(lb);
    }
    const openBtn = makeBtn('🌐 浏览器打开', '在系统浏览器打开（要放大时用）', 'file-refresh embed-btn');
    openBtn.addEventListener('click', () => { if (A && A.openPath) A.openPath(url); else window.open(url, '_blank'); });
    row.appendChild(openBtn);
    const backBtn = makeBtn('🔗 内置', '把这个页面嵌回面板', 'file-refresh embed-btn');
    backBtn.addEventListener('click', () => setEmbedded(true));
    row.appendChild(backBtn);
    box.appendChild(row);
    box.appendChild(status);
    body.appendChild(box);
  };

  const setEmbedded = (on) => {
    embedded = !!on;
    remember(embedded);
    if (toggleBtn) {
      toggleBtn.textContent = embedded ? '⛔ 取消内置' : '🔗 内置';
      toggleBtn.title = embedded ? '不再把这个页面嵌在面板里（省资源，随时可切回）' : '把这个页面嵌回面板';
      toggleBtn.classList.toggle('embed-toggle-off', !embedded);
    }
    if (reloadBtn) reloadBtn.style.display = embedded ? '' : 'none';
    if (embedded) { hideMsg(); mount(); } else { unmount(); showOff(); }
  };

  // ---- 标题行按钮：桌面启动 · 内置开关 · 刷新 · 浏览器打开 ----
  let toggleBtn = null;
  let reloadBtn = null;
  if (head) {
    const acts = el('div', 'file-head-acts');
    if (launchPaths.length) {
      const launchBtn = makeBtn(meta.launchLabel || '🖥 桌面启动', '把桌面那个程序拉起来（等价双击桌面快捷方式）');
      launchBtn.addEventListener('click', () => launch(null));
      acts.appendChild(launchBtn);
    }
    if (meta.embedToggle !== false) {
      toggleBtn = makeBtn('⛔ 取消内置', '');
      toggleBtn.addEventListener('click', () => setEmbedded(!embedded));
      acts.appendChild(toggleBtn);
    }
    reloadBtn = makeBtn('🔄 刷新', '重新加载这个页面');
    reloadBtn.addEventListener('click', () => {
      if (!wv) { mount(); return; }
      retryLeft = 0;
      stopRetry();
      try { wv.reload(); } catch (e) { /* ignore */ }
    });
    acts.appendChild(reloadBtn);
    const openBtn = makeBtn('🌐 浏览器打开', '在系统浏览器打开（要放大、要登录时用）');
    openBtn.addEventListener('click', () => {
      if (A && A.openPath) A.openPath(url);
      else window.open(url, '_blank');
    });
    acts.appendChild(openBtn);
    head.appendChild(acts);
  }

  if (!url) { showMsg('这个面板没有配置 url。'); return () => { disposed = true; stopRetry(); }; }

  setEmbedded(embedded);   // 按记下来的状态进入：内置 or 取消内置

  return () => { disposed = true; stopRetry(); };
};

// ============ board：板块标准分类层（A股 / 美股 一一对应） ============
// 问题：A股 54 个板块（sector-data.js）与美股 54 个板块（us-sector-data.js）是两套**各写各的**名字，
//       同一个产业在两边叫法不同（A股「算力芯片」↔ 美股「AI算力·芯片」），用户无法对着看。
// 做法：给两边**共用一套分类骨架**（下面 15 个 CAT_DEFS，id 全局唯一、顺序固定）——
//       分类名按市场各用各的自然叫法（A股「信息技术·TMT」= 美股「科技·半导体」），
//       但**同一个 id 在两个市场里指的是同一件事**。切市场时分类位置一一对应。
// 口径：只做"归类 + 浏览"，**不改任何行情计算**——分类涨跌幅 = 其成员板块均值的再平均（未取到行情的板块自动剔除）。
// 细节：A股 54 / 美股 54 个板块，每个板块**只落进一个分类**，两个市场的 CAT_MAP 长度都必须 = 54（对不上会 console.warn）。
var CAT_DEFS = [
  { id: 'tech',    icon: '💻', label: '信息技术·TMT', labelUs: '科技·半导体', desc: '半导体全链（设计/制造/设备/材料/存储）、光通信、算力基础设施、软件与AI应用、云计算' },
  { id: 'digital', icon: '🌐', label: '数字新经济',    labelUs: '数字新经济',  desc: '数字货币、金融科技与支付、数据要素与AI平台' },
  { id: 'ce',      icon: '📱', label: '消费电子·终端', labelUs: '消费电子·硬件', desc: '消费电子与AI终端、精密传感器、硬件零部件' },
  { id: 'telecom', icon: '📡', label: '通信·电信',     labelUs: '通信·电信',    desc: '通信设备与光模块、电信运营商、宽带与5G/光纤基础设施' },
  { id: 'media',   icon: '🎬', label: '传媒游戏',      labelUs: '传媒·游戏',    desc: '游戏与发行、影视短剧、社交平台、流媒体、广告与娱乐平台' },
  { id: 'mfg',     icon: '⚙️', label: '高端制造·军工', labelUs: '高端制造·工业', desc: '工业母机、机器人自动化、国防军工、商业航天、低空经济' },
  { id: 'health',  icon: '💊', label: '医药健康',      labelUs: '医药健康',    desc: '创新药与CXO、医疗器械、医药商业与服务' },
  { id: 'fin',     icon: '🏦', label: '大金融',        labelUs: '金融',        desc: '银行、保险、券商与多元金融' },
  { id: 'estate',  icon: '🏗️', label: '地产建筑基建',  labelUs: '地产·建筑',    desc: '房地产开发、建材基建、一带一路出海工程、REITs' },
  { id: 'consume', icon: '🛒', label: '消费',          labelUs: '消费',        desc: '白酒食品饮料、家电家居、消费零售、文旅酒店与出行' },
  { id: 'agri',    icon: '🌾', label: '农业环保',      labelUs: '农业·环保',    desc: '农林牧渔、环保固废与再生' },
  { id: 'trans',   icon: '✈️', label: '交运物流',      labelUs: '交运物流',    desc: '交通运输、物流快递、航空机场' },
  { id: 'energy',  icon: '⛏️', label: '能源资源',      labelUs: '能源·资源',    desc: '石油天然气与油服、煤炭、有色金属、黄金贵金属、稀土小金属' },
  { id: 'power',   icon: '⚡', label: '公用电力·新能源', labelUs: '公用电力·新能源', desc: '火电水电核电与电网设备、光伏风电、储能与锂电池、氢能、新能源车' },
  { id: 'style',   icon: '💎', label: '风格·高股息',   labelUs: '风格·价值成长', desc: '红利高股息与价值股、成长股——不分行业，按"钱的偏好"归类' }
];;

// ---- 标题行里的按键：必须阻断指针事件 ----
// ★2026-10-13★ 面板标题行同时是**拖拽把手** ⇒ 塞进标题行的按钮不阻断 mousedown/pointerdown 的话，
//   事件会被把手吃掉，表现为"点了没反应"。原来只有素材管理面板里那份局部实现（wireHeadBtn），
//   现在提到公共工具（一处实现）：预览面板把功能按键并进标题行时也用它。
function wireHeadNoDrag(node) {
  if (!node) return node;
  ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'dblclick'].forEach(function (ev) {
    node.addEventListener(ev, function (e) { e.stopPropagation(); });
  });
  return node;
}

// ---- 暴露给外壳（renderer.js）的热更新接口 ----
// 面板渲染器与工具函数挂到 window 上；刷新场景时 renderer.js 会带时间戳重新加载本文件，
// 从而让 renderer 逻辑改动即时生效（不重载页面、不影响 harness webview 对话）。
// 2026-12-10（T-20261210-102 拆包）：initScenarioTabBar / decorateScenarioIcons 已随标签栏代码切到 renderers-tail.js，
// 本对象先导出主文件里的符号；tail 在自身末尾把二者 Object.assign 回来（它是对象里最后被读到的）。
window.APP_RENDER_UTILS = { el, mktColor, GRID_COLS, panelHead, makePanel, attachResize, packAutoGrid, gridColsOf, wireHeadNoDrag };
// ---------- 派单台（2026-12-09 P2-2 命令台 UI 化）----------
// 把「node 工具\发消息.mjs --to X "…" --回执 需要 / --完成 "关键字"」做成按钮：
//   上面 = 派单表单（目标场景 / 内容 / 需回执 / 派单）
//   下面 = 看板待办列表（每条一个「完成（划掉）」）
// 逻辑只有一份：这里 → window.app.dispatch → 主进程 kun:dispatch → 跑 发消息.mjs。
// 读看板用 app.file.read（只读文本），写一律走 IPC（不在渲染层拼文件）。
// ==================== 神经元面板 v12（T-20261210-105 / 数据端：工具\神经图.mjs） ====================
// 宿主 2026-12-10 18:38 拍板：v12 活体图，canvas 2D 自投影，不做 3D 引擎。
// 数据契约 {version,updatedAt,counts,scenes[],nodes[],links[]}，坐标 ∈[-1,1] 单位球。
// 事件驱动：每 3 秒跑一次 `神经图` 取数；某场景 lastEventAt 变新才脉冲（环亮 + 边跑光点 + 波纹）。
// 旧 renderers.neuron（读索引.json 的老实现）保留没删，回滚只需把 command.json 的 type 改回 "neuron"。
/* 神经元面板 v12 · 渲染引擎（T-20261210-105）
 * 数据：工具\神经图.mjs 的 stdout JSON
 *   {version,updatedAt,counts,scenes[{id,name,x,y,z,lastEventAt,hot}],nodes[{id,name,kind,scene,x,y,z}],links[[a,b]]}
 *   x/y/z ∈[-1,1] 单位球；前端自己投影（canvas 2D，无三方库）
 * 事件驱动：每 POLL 毫秒取数，某场景 lastEventAt 变新 → 该场景脉冲 1.2s（环亮 + 边跑光点 + 外扩波纹）
 * 禁止定时轮播冒充事件。骨架连线（中枢→7 场景）是纯展示推导，不写回数据。
 */
function createNeuron12(host, opts) {
  opts = opts || {};
  var POLL = opts.interval || 3000;
  var PULSE_MS = 1800;
  var COL = {
    '中枢': '#eaf4ff', '场景': '#7fd3ff', '任务': '#ffce7a', '笔记': '#9fd8ff',
    '文档': '#b8a2ff', '记忆': '#ff9fcb', '通知': '#6fe6c0',
    '技能': '#8fe3a0', '规范': '#d7c6ff', '归档': '#8fa6c9', '全文': '#7fc8ff',
    '脚本': '#ffa657', '配置': '#e7de8a'
  };

  host.innerHTML = '';
  var wrap = document.createElement('div');
  wrap.style.cssText = 'position:absolute;left:0;top:0;right:0;bottom:0;overflow:hidden;background:#03040a';
  var cv = document.createElement('canvas');
  cv.style.cssText = 'display:block';
  var tip = document.createElement('div');
  tip.style.cssText = 'position:absolute;pointer-events:none;background:rgba(6,10,20,.94);border:1px solid #2b4a7a;' +
    'color:#dce9ff;font-size:12px;padding:4px 8px;border-radius:8px;display:none;z-index:5;white-space:nowrap';
  var stat = document.createElement('div');
  stat.style.cssText = 'position:absolute;left:12px;bottom:8px;font:11px Consolas,monospace;color:rgba(140,180,230,.62);z-index:4';
  stat.textContent = '取数中…';
  spinBtn = document.createElement('button');
  spinBtn.type = 'button';
  spinBtn.style.cssText = 'position:absolute;right:14px;top:60px;z-index:6;font:11px Consolas,monospace;' +
    'padding:3px 10px;border-radius:10px;cursor:pointer;color:rgba(190,222,255,.86);' +
    'border:1px solid rgba(120,180,240,.38);background:rgba(8,14,26,.62)' ;
  function paintSpin() { spinBtn.textContent = autoSpin ? '自转：开' : '自转：关';
    spinBtn.style.borderColor = autoSpin ? 'rgba(127,227,255,.6)' : 'rgba(120,140,170,.35)';
    spinBtn.style.color = autoSpin ? 'rgba(190,235,255,.95)' : 'rgba(150,170,195,.6)'; }
  spinBtn.addEventListener('click', function (ev) {
    ev.stopPropagation();
    autoSpin = !autoSpin;
    try { localStorage.setItem(SPIN_KEY, autoSpin ? 'on' : 'off'); } catch (e) { /* ignore */ }
    paintSpin();
    if (standby) wakeUp();
  });
  paintSpin();
  wrap.appendChild(cv); wrap.appendChild(tip); wrap.appendChild(stat); wrap.appendChild(spinBtn);
  host.appendChild(wrap);

  var dpr = Math.min(2, window.devicePixelRatio || 1);
  var lastDpr = dpr;
  var SZ = 760, CX = 380, CY = 380, R0 = 304;
  var W = 760, H = 760;
  var ctx = cv.getContext('2d');
  var bg = null, vg = null, bgCan = null, starCan = null, vigCan = null, spriteCache = null;
  // 2026-12-17 帧率优化：边/节点的静态预计算 + 每帧临时表复用（不再每帧新建数组/对象）
  var edgeSiA = null, edgeSiB = null, edgeBend = null, coreIdx = -1;
  var sceneNames = [], sceneIdxMap = {};
  var fogGrad = null, fogKey = '';
  // 2026-12-17 帧率第三轮：边层离屏缓存（视角几乎没动时不重描 3153 条曲线）+ 分阶段耗时
  var edgeCan = null, edgeCtx = null, edgeTick = 0, eYaw = 1e9, ePitch = 0, eZoom = 0, ePanX = 0, ePanY = 0;
  var edgeDrawn = false;
  var pmBg = 0, pmEdge = 0, pmNode = 0, pmLab = 0;
  var bucketBack = [], bucketFront = [], hotBack = [], hotFront = [];
  var hotBatches = [];
  for (var hb0 = 0; hb0 < 15; hb0++) hotBatches.push([]);
  var HOT_CAP = 160;   // 每侧最多实时描 160 条热边（一个场景忙时上千条边全热会卡死栅格；120→160 补回脉冲表现）
  var lastHotSig = '';
  for (var bi0 = 0; bi0 < 5; bi0++) { bucketBack.push([]); bucketFront.push([]); }
  var zBins = [];
  for (var zb0 = 0; zb0 < 24; zb0++) zBins.push([]);

  var panX = 0, panY = 0, zoom = 1, userYaw = 0, userPitch = 0;
  var viewFit = 1;   // 数据不再夹边界后，按最远点自动缩放，保证簇不跑出画布
  var PIV = { x: 0, y: 0, z: 0 }; // 摄像头模型下不再用（保留字段避免别处引用报错）
  // 自转：默认开，右上角按钮可关（选择记在 localStorage）
  var SPIN_KEY = 'kun.neuron.spin';
  var autoSpin = true;
  try { if (localStorage.getItem(SPIN_KEY) === 'off') autoSpin = false; } catch (e) { /* ignore */ }
  var spinAcc = 0, lastSpinT = 0, spinBtn = null, spinVel = 0;
  // 阻尼转视角：鼠标改的是「目标角」，画面用缓动追过去，松手后带一点惯性再停
  var yawT = 0, pitchT = 0, yawV = 0, pitchV = 0;
  function resetView() { panX = 0; panY = 0; zoom = 1; userYaw = 0; userPitch = 0; yawT = 0; pitchT = 0; yawV = 0; pitchV = 0; PIV.x = 0; PIV.y = 0; PIV.z = 0; }
  var fitted = false;
  function fit() {
    var w = Math.max(320, Math.floor(host.clientWidth || 760));
    var h = Math.max(240, Math.floor(host.clientHeight || 760));
    // 2026-12-19 宿主：「怎么糊成这样了」——撤销像素预算降采样，恢复清晰度（dpr 仍封顶 2，4K/高 DPI 不至于 4 倍像素）
    var d = Math.min(2, window.devicePixelRatio || 1);
    d = Math.max(1, d);
    dpr = d;
    if (fitted && w === W && h === H && dpr === lastDpr) return;
    lastDpr = dpr;
    fitted = true;
    W = w; H = h; SZ = Math.min(W, H);
    CX = W / 2; CY = H / 2; R0 = SZ * 0.46;
    cv.width = Math.floor(W * dpr); cv.height = Math.floor(H * dpr);
    cv.style.width = '100%'; cv.style.height = '100%';
    buildCaches();
  }
  // —— 球体贴图：每种颜色烘一张（左上来光、右下暗、边缘一圈暗边 + 右下反光 + 镜面点）
  function sphereSprite(hex, dull) {
    var cv2 = document.createElement('canvas');
    var S = 96;
    cv2.width = S; cv2.height = S;
    var g2 = cv2.getContext('2d');
    var r = parseInt(hex.slice(1, 3), 16) || 200;
    var g = parseInt(hex.slice(3, 5), 16) || 210;
    var b = parseInt(hex.slice(5, 7), 16) || 255;
    function mix(c, k, w) { return Math.round(c + (w - c) * k); }
    function up(k) { return 'rgb(' + mix(r, k, 255) + ',' + mix(g, k, 255) + ',' + mix(b, k, 255) + ')'; }
    function dn(k) { return 'rgb(' + mix(r, k, 0) + ',' + mix(g, k, 0) + ',' + mix(b, k, 0) + ')'; }
    var gr = g2.createRadialGradient(S * 0.34, S * 0.30, S * 0.04, S * 0.52, S * 0.54, S * 0.54);
    gr.addColorStop(0, up(0.92));
    gr.addColorStop(0.20, up(0.52));
    gr.addColorStop(0.55, up(0.10));
    gr.addColorStop(0.80, dn(0.16));
    gr.addColorStop(0.94, dn(0.42));
    gr.addColorStop(1, dn(0.55));
    g2.fillStyle = gr;
    g2.beginPath(); g2.arc(S / 2, S / 2, S / 2 - 1, 0, 6.2832); g2.fill();
    // 右下反光（球面曲率读出来的关键）
    var rim = g2.createRadialGradient(S * 0.73, S * 0.75, S * 0.06, S * 0.73, S * 0.75, S * 0.34);
    rim.addColorStop(0, 'rgba(255,255,255,.22)');
    rim.addColorStop(1, 'rgba(255,255,255,0)');
    g2.globalCompositeOperation = 'source-atop';
    g2.fillStyle = rim;
    g2.beginPath(); g2.arc(S / 2, S / 2, S / 2 - 1, 0, 6.2832); g2.fill();
    // 镜面点
    g2.fillStyle = 'rgba(255,255,255,.88)';
    g2.beginPath(); g2.arc(S * 0.355, S * 0.315, S * 0.072, 0, 6.2832); g2.fill();
    if (dull) {                       // 远景球：压暗 + 偏冷，做空气透视
      g2.globalCompositeOperation = 'source-atop';
      g2.fillStyle = 'rgba(24,38,70,.46)';
      g2.beginPath(); g2.arc(S / 2, S / 2, S / 2, 0, 6.2832); g2.fill();
    }
    g2.globalCompositeOperation = 'source-over';
    return cv2;
  }

  function buildCaches() {
    var far = Math.hypot(W, H);
    bg = ctx.createRadialGradient(CX, CY, far * 0.04, CX, CY, far * 0.66);
    bg.addColorStop(0, 'rgba(9,16,34,.98)');
    bg.addColorStop(0.55, 'rgba(4,7,16,1)');
    bg.addColorStop(1, 'rgba(1,2,6,1)');
    vg = ctx.createRadialGradient(CX, CY, far * 0.22, CX, CY, far * 0.62);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,.52)');

    // —— 深空底图（离屏，整张只画一次）：底渐变 + 三团星云 + 一层静态星点
    bgCan = document.createElement('canvas');
    bgCan.width = Math.floor(W * dpr); bgCan.height = Math.floor(H * dpr);
    var bx = bgCan.getContext('2d');
    bx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var g0 = bx.createRadialGradient(CX, CY * 0.92, far * 0.03, CX, CY, far * 0.72);
    g0.addColorStop(0, 'rgba(16,26,54,1)');
    g0.addColorStop(0.34, 'rgba(8,13,30,1)');
    g0.addColorStop(0.72, 'rgba(3,6,14,1)');
    g0.addColorStop(1, 'rgba(1,2,5,1)');
    bx.fillStyle = g0; bx.fillRect(0, 0, W, H);

    // 星云：三团很淡的大光斑（青 / 靛 / 一点品红），打散在球体背后
    var neb = [
      [CX - W * 0.26, CY - H * 0.20, far * 0.42, '46,120,190,.11'],
      [CX + W * 0.30, CY + H * 0.16, far * 0.40, '96,74,196,.10'],
      [CX + W * 0.04, CY + H * 0.30, far * 0.34, '180,70,150,.055']
    ];
    for (var nb = 0; nb < neb.length; nb++) {
      var e = neb[nb];
      var gn = bx.createRadialGradient(e[0], e[1], 0, e[0], e[1], e[2]);
      gn.addColorStop(0, 'rgba(' + e[3] + ')');
      gn.addColorStop(0.55, 'rgba(' + e[3].replace(/,[\d.]+$/, ',.03') + ')');
      gn.addColorStop(1, 'rgba(0,0,0,0)');
      bx.fillStyle = gn; bx.fillRect(0, 0, W, H);
    }

    // 星点：单独一层（每帧按视角视差平铺）；固定种子；离边留 3px，平铺不出半颗星
    starCan = document.createElement('canvas');
    starCan.width = Math.floor(W * dpr); starCan.height = Math.floor(H * dpr);
    bx = starCan.getContext('2d');
    bx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var s0 = 20261211;
    var rnd0 = function () { s0 = (s0 * 16807) % 2147483647; return s0 / 2147483647; };
    var stars = Math.round(W * H / 5200);
    for (var i = 0; i < stars; i++) {
      var x = 3 + rnd0() * (W - 6), y = 3 + rnd0() * (H - 6);
      var m = rnd0();
      var rad = m > 0.985 ? 1.6 : m > 0.93 ? 1.05 : 0.62 + rnd0() * 0.35;
      var al = 0.10 + rnd0() * (m > 0.93 ? 0.55 : 0.26);
      bx.fillStyle = 'rgba(' + (m > 0.9 ? '210,228,255,' : '170,196,240,') + al.toFixed(2) + ')';
      bx.beginPath(); bx.arc(x, y, rad, 0, 6.2832); bx.fill();
      if (m > 0.992) {
        bx.strokeStyle = 'rgba(200,225,255,.18)'; bx.lineWidth = 0.6;
        bx.beginPath(); bx.moveTo(x - 4, y); bx.lineTo(x + 4, y); bx.moveTo(x, y - 4); bx.lineTo(x, y + 4); bx.stroke();
      }
    }
    // 渐晕单独一层，画在星点之上（星点会随视角偏移，渐晕不能跟着跑）
    vigCan = document.createElement('canvas');
    vigCan.width = Math.floor(W * dpr); vigCan.height = Math.floor(H * dpr);
    var vx2 = vigCan.getContext('2d');
    vx2.setTransform(dpr, 0, 0, dpr, 0, 0);
    var gv = vx2.createRadialGradient(CX, CY, far * 0.30, CX, CY, far * 0.66);
    gv.addColorStop(0, 'rgba(0,0,0,0)');
    gv.addColorStop(1, 'rgba(0,0,0,.42)');
    vx2.fillStyle = gv; vx2.fillRect(0, 0, W, H);

    // 2026-12-17 帧率第二轮：星点/渐晕/体积雾全部烘进同一张底图 ⇒ 每帧 1 次整屏 blit（原来 7 次整屏 pass）
    var bctx = bgCan.getContext('2d');
    if (starCan) bctx.drawImage(starCan, 0, 0, W, H);
    if (vigCan) bctx.drawImage(vigCan, 0, 0, W, H);
    var fRad0 = Math.max(W, H) * 0.52;
    var gb = bctx.createRadialGradient(CX, CY, fRad0 * 0.06, CX, CY, fRad0);
    gb.addColorStop(0, 'rgba(56,104,180,.085)');
    gb.addColorStop(0.45, 'rgba(34,64,124,.045)');
    gb.addColorStop(1, 'rgba(10,20,44,0)');
    bctx.fillStyle = gb;
    bctx.beginPath(); bctx.arc(CX, CY, fRad0, 0, 6.2832); bctx.fill();
    starCan = null; vigCan = null;

    // 每种颜色烘一个球
    spriteCache = {};
    for (var ck in COL) spriteCache[ck] = { near: sphereSprite(COL[ck], 0), far: sphereSprite(COL[ck], 1) };

    // 边层离屏画布（同一尺寸），视角微动时直接贴上一层
    edgeCan = document.createElement('canvas');
    edgeCan.width = Math.floor(W * dpr); edgeCan.height = Math.floor(H * dpr);
    edgeCtx = edgeCan.getContext('2d');
    eYaw = 1e9;
    edgeDrawn = false;
  }

  // —— 球壳参照线：极淡的 3 纬 + 2 经，跟着镜头转，用来读「这是个球」
  function shellFrame(yaw, pitch) {
    var cyw = Math.cos(yaw), syw = Math.sin(yaw), cpt = Math.cos(pitch), spt = Math.sin(pitch);
    var RR = 1.04;
    function P3(x, y, z) {
      var x1 = x * cyw - z * syw, z1 = x * syw + z * cyw, y1 = y;
      var y2 = y1 * cpt - z1 * spt, z2 = y1 * spt + z1 * cpt;
      var pp = 2.0 / (2.0 - z2 * 0.85);
      return { x: CX + panX + x1 * R0 * zoom * pp, y: CY + panY + y2 * R0 * zoom * pp };
    }
    ctx.lineWidth = 0.8;
    var lats = [0.66, 0.0, -0.66];
    for (var i = 0; i < lats.length; i++) {
      var y0 = lats[i], rr = Math.sqrt(Math.max(0, 1 - y0 * y0)) * RR;
      ctx.strokeStyle = 'rgba(96,150,225,.080)';
      ctx.beginPath();
      for (var a = 0; a <= 56; a++) {
        var ang = a / 56 * 6.2832;
        var q = P3(Math.cos(ang) * rr, y0 * RR, Math.sin(ang) * rr);
        if (a === 0) ctx.moveTo(q.x, q.y); else ctx.lineTo(q.x, q.y);
      }
      ctx.stroke();
    }
    for (var j = 0; j < 2; j++) {
      ctx.strokeStyle = 'rgba(96,150,225,.055)';
      ctx.beginPath();
      for (var b = 0; b <= 56; b++) {
        var ang2 = b / 56 * 6.2832;
        var q2 = j === 0
          ? P3(Math.cos(ang2) * RR, Math.sin(ang2) * RR, 0)
          : P3(0, Math.sin(ang2) * RR, Math.cos(ang2) * RR);
        if (b === 0) ctx.moveTo(q2.x, q2.y); else ctx.lineTo(q2.x, q2.y);
      }
      ctx.stroke();
    }
  }

  var data = null, nodes = [], edges = [], spokes = [], idx = new Map(), lastLabels = [];
  var lastPts = null, curYaw = 0, curPitch = -0.08;
  var prevAt = {}, scenePulse = {}, sceneBusy = {}, busyUntil = {};
  var sceneAge = {}, sceneRecent = {};   // 刚干过（12 秒～3 分钟内写过）
  var disposed = false, timer = null, raf = 0, t0 = performance.now();
  var lastPoll = 0, lastOk = 0, pollErr = '', fps = 0, busyAvg = 0, frames = 0;   // lastOk：最后一次成功 apply 的时刻
  var busySum = 0, busyN = 0, lastFpsAt = performance.now();
  var pmSumBg = 0, pmSumEdge = 0, pmSumNode = 0, pmSumLab = 0;
  // 2026-12-10 宿主「没智能体思考之后就关机」：无人思考 45 秒进待机 —— 停 rAF（不再画，CPU 归零），
  //   画面定格并标「待机 ▸ 无人思考」；任何活动（有场景开始思考 / 鼠标动、滚轮、按键 / 轮询到新 busy）立刻唤醒。
  var STANDBY_MS = 45000;
  var standby = false, lastActive = performance.now(), watchTimer = 0;

  function anyBusy(now) {
    if (!dataFresh()) return false;
    return Object.keys(sceneBusy).some(function (n) { return sceneBusy[n] || (busyUntil[n] || 0) > now; });
  }
  function wakeUp() {
    lastActive = performance.now();
    if (!standby) return;
    standby = false;
    if (watchTimer) { clearInterval(watchTimer); watchTimer = 0; }
    if (!raf && !disposed) raf = requestAnimationFrame(loop);
  }
  function enterStandby() {
    if (standby || disposed) return;
    standby = true;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (watchTimer) { clearInterval(watchTimer); watchTimer = 0; }
    try { draw(performance.now()); } catch (e) { /* ignore */ }   // 画最后一帧（带「待机」字样）后定格
    watchTimer = setInterval(function () {
      if (disposed) { if (watchTimer) { clearInterval(watchTimer); watchTimer = 0; } return; }
      if (anyBusy(performance.now()) || (drag && drag.mode)) wakeUp();
    }, 1000);
  }

  // 视角＝绕球心转：中枢（球心）永远在画面正中，外环跟着它，不会跑
  // 2026-12-17：数据不夹球/夹立方体（簇自然外溢）⇒ 按最远点在任意视角下的投影半径自动缩放
  function computeFit() {
    // 2026-12-17：取 95 分位而不是最远点 —— 簇自然外溢后最远点会把整团缩得太小
    var ds = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i], rr = Math.sqrt(n.x * n.x + n.y * n.y + n.z * n.z);
      if (!(rr > 0)) continue;
      var best = 0;
      for (var j = 0; j <= 16; j++) {
        var zz = (j / 8 - 1) * rr;
        var q = Math.sqrt(Math.max(0, rr * rr - zz * zz));
        var pz = 2.0 / (2.0 - zz * 0.85);
        var d = q * pz;
        if (d > best) best = d;
      }
      ds.push(best);
    }
    ds.sort(function (a, b) { return a - b; });
    var d95 = ds.length ? ds[Math.floor(0.95 * (ds.length - 1))] : 0;
    viewFit = d95 > 0.94 ? 0.94 / d95 : 1;
  }
  function proj(p, yaw, pitch) {
    var cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    var x = p.x * cy - p.z * sy, z = p.x * sy + p.z * cy, y = p.y;
    var y2 = y * cp - z * sp, z2 = y * sp + z * cp;
    var persp = 2.0 / (2.0 - z2 * 0.85);   // 宿主 2026-12-11：拉大近大远小，找回纵深
    var rr = R0 * zoom * viewFit * persp;
    return { x: CX + panX + x * rr, y: CY + panY + y2 * rr, z: z2, s: persp };
  }

  // —— 曲线边：每条边一个略不同的弓形（宿主 2026-12-11：直线太密，换曲线）
  function curveCtrl(a, b, seed) {
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.hypot(dx, dy) || 1;
    var bend = 0.10 + ((seed * 37) % 13) / 90;   // 0.10 ~ 0.245，同一条边固定
    var nx = -dy / len, ny = dx / len;
    return { x: (a.x + b.x) / 2 + nx * len * bend, y: (a.y + b.y) / 2 + ny * len * bend };
  }
  function curveTo(ctx, a, c, b) {
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(c.x, c.y, b.x, b.y);
  }
  function curveAt(a, c, b, u) {
    var iu = 1 - u;
    return {
      x: iu * iu * a.x + 2 * iu * u * c.x + u * u * b.x,
      y: iu * iu * a.y + 2 * iu * u * c.y + u * u * b.y
    };
  }

  function apply(json) {
    lastOk = Date.now();
    if (!json || !json.nodes) return;
    var first = !data;
    data = json;
    nodes = json.nodes;
    try {
      var pEl = host.closest && host.closest('.panel');
      var subEl = pEl && pEl.querySelector('.panel-sub');
      if (subEl) subEl.textContent = '中枢 + ' + nodes.filter(function (n) { return n.kind === '场景'; }).length + ' 场景 + ' + nodes.length + ' 节点 · 事件驱动脉冲（只读，不改任何文件）';
    } catch (e) { /* ignore */ }
    idx = new Map(nodes.map(function (n, i) { return [n.id, i]; }));
    edges = (json.links || []).map(function (e) { return [idx.get(e[0]), idx.get(e[1])]; })
      .filter(function (e) { return e[0] != null && e[1] != null; });
    // 骨架：中枢 → 每个场景（数据里没有这条边，纯展示，让球读起来是一个整体）
    var coreI = -1;
    for (var i = 0; i < nodes.length; i++) if (nodes[i].kind === '中枢') { coreI = i; break; }
    spokes = [];
    if (coreI >= 0) {
      for (var j = 0; j < nodes.length; j++) {
        if (nodes[j].kind === '场景') spokes.push([coreI, j, nodes[j].name]);
      }
    }
    // 2026-12-17 帧率优化：场景名→序号、节点/边的场景序号、边弯曲度都只算一次（原来每帧每条边做 String() + Map 查找）
    sceneNames = (json.scenes || []).map(function (s) { return s.name; });
    sceneIdxMap = {};
    sceneNames.forEach(function (nm, si) { sceneIdxMap[nm] = si; });
    coreIdx = coreI;
    for (var ni = 0; ni < nodes.length; ni++) {
      var sIdx = sceneIdxMap[nodes[ni].scene];
      nodes[ni]._si = (sIdx === undefined) ? -1 : sIdx;
    }
    edgeSiA = new Int16Array(edges.length);
    edgeSiB = new Int16Array(edges.length);
    edgeBend = new Float32Array(edges.length);
    for (var ei = 0; ei < edges.length; ei++) {
      var ea = nodes[edges[ei][0]], eb = nodes[edges[ei][1]];
      edgeSiA[ei] = ea ? ea._si : -1; edgeSiB[ei] = eb ? eb._si : -1;
      edgeBend[ei] = 0.10 + ((ei * 37) % 13) / 90;
    }
    computeFit();
    edgeDrawn = false;
    var now = performance.now();
    (json.scenes || []).forEach(function (s) {
      var at = String(s.lastEventAt || '');
      if (!first && prevAt[s.name] !== undefined && at && prevAt[s.name] !== at) scenePulse[s.name] = now;
      prevAt[s.name] = at;
      sceneAge[s.name] = (typeof s.busyAge === 'number') ? s.busyAge : -1;
      sceneRecent[s.name] = !!(s.busy || s.busyRecent);
      if (s.busy) { sceneBusy[s.name] = true; busyUntil[s.name] = now + 6000; lastActive = now; }        // 锁存 6 秒：数据端已改看 turn 开关（准），这里只防取数抖动
      else if (!((busyUntil[s.name] || 0) > now)) sceneBusy[s.name] = false;
    });
    pollErr = '';
    if (anyBusy(now)) wakeUp();
  }

  function fetchNow() {
    if (disposed) return;
    lastPoll = Date.now();
    var p;
    try { p = opts.fetch(); } catch (e) { pollErr = String((e && e.message) || e); return; }
    Promise.resolve(p).then(function (res) {
      if (disposed) return;
      var txt = typeof res === 'string' ? res : String((res && res.out) || '');
      if (!txt.trim()) throw new Error((res && res.err) ? String(res.err).slice(0, 120) : '取数为空');
      apply(JSON.parse(txt));
    }).catch(function (ex) {
      if (disposed) return;
      pollErr = String((ex && ex.message) || ex).slice(0, 120);
    });
  }

  function pulseOf(name, now) {
    var at = scenePulse[name];
    if (!at) return 0;
    var k = (now - at) / PULSE_MS;
    return k >= 0 && k <= 1 ? 1 - k : 0;
  }
  // —— 思考中（数据端 scenes[].busy）：不衰减的呼吸波形，只要会话还在写就一直动
  function phaseOf(name) {
    var h = 0, str = String(name || '');
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 977;
    return h / 977 * 6.2832;
  }
  function busyWave(name, now) {
    var ph = phaseOf(name);
    var a = 0.5 + 0.5 * Math.sin(now / 200 + ph);          // 快拍（约 1.26 秒一个来回）
    var b = 0.5 + 0.5 * Math.sin(now / 610 + ph * 1.7);    // 慢呼吸
    return 0.52 + 0.34 * a + 0.14 * b;                     // 0.52 ~ 1.0
  }
  function puOfName(name, now) {
    var v = pulseOf(name, now);
    if (name && (sceneBusy[name] || (busyUntil[name] || 0) > now)) { var w = busyWave(name, now); if (w > v) v = w; }
    return v;
  }
  // 超过 20 秒没拿到新数据：busy 状态过期作废（不能拿旧快照一直说「思考中」）
  function dataFresh() { return lastOk > 0 && Date.now() - lastOk < 20000; }
  function busyNames() {
    var out = [], now = performance.now();
    if (!dataFresh()) return out;
    Object.keys(sceneBusy).forEach(function (n) {
      if (sceneBusy[n] || (busyUntil[n] || 0) > now) out.push(n);
    });
    return out;
  }
  function fmtAge(sec) {
    if (!(sec >= 0)) return '';
    if (sec < 60) return sec + ' 秒前';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分前';
    return Math.floor(sec / 3600) + ' 小时前';
  }
  // 刚干过：3 分钟内写过、但现在不在思考中（长工具跑着时引擎不写事件）
  function recentNames() {
    var bun = {}, nowB = performance.now();
    Object.keys(sceneBusy).forEach(function (n) { if (sceneBusy[n] || (busyUntil[n] || 0) > nowB) bun[n] = 1; });
    var out = [];
    Object.keys(sceneRecent).forEach(function (n) {
      if (!sceneRecent[n] || bun[n]) return;
      var a = sceneAge[n];
      if (typeof a !== 'number' || a < 0) return;
      out.push([n, a]);
    });
    out.sort(function (x, y) { return x[1] - y[1]; });
    return out.slice(0, 4).map(function (p) { return p[0] + '（' + fmtAge(p[1]) + '）'; });
  }
  function activeName(now) {
    var best = '', v = 0.05;
    Object.keys(sceneBusy).forEach(function (n) {                 // 思考中的优先占「主角」
      if (!sceneBusy[n]) return;
      var p = puOfName(n, now);
      if (p > v) { v = p; best = n; }
    });
    if (best) return best;
    Object.keys(scenePulse).forEach(function (n) { var p = pulseOf(n, now); if (p > v) { v = p; best = n; } });
    return best;
  }

  function hud(yaw, pitch, now) {
    ctx.save();
    ctx.restore();
    var p = proj({ x: 0, y: 0, z: 0 }, yaw, pitch);
    var breath = 0.5 + 0.5 * Math.sin(now / 1000 * 0.15 * 6.2832);
    var k = SZ / 760 * zoom;
    // 中枢自转：只留贴着球面的两圈细虚线（宿主要求去掉外围大环，2026-12-10）
    var tt = now / 1000;
    ctx.setLineDash([5, 4]); ctx.lineDashOffset = -tt * 52;
    ctx.strokeStyle = 'rgba(160,225,255,.5)';
    ctx.beginPath(); ctx.arc(0, 0, 24 * k, 0, 6.2832); ctx.stroke();
    ctx.setLineDash([2, 6]); ctx.lineDashOffset = tt * 38;
    ctx.strokeStyle = 'rgba(200,240,255,.34)';
    ctx.beginPath(); ctx.arc(0, 0, 31 * k, 0, 6.2832); ctx.stroke();
    ctx.setLineDash([]); ctx.lineDashOffset = 0;
    ctx.restore();
    return p;
  }

  function draw(now) {
    var t = now - t0;
    var tmBg0 = performance.now();
    if (!drag || drag.mode !== 'orbit') {
      yawT += yawV; pitchT += pitchV;
      yawV *= 0.90; pitchV *= 0.90;
      if (Math.abs(yawV) < 0.00015) yawV = 0;
      if (Math.abs(pitchV) < 0.00015) pitchV = 0;
      pitchT = Math.max(-1.2, Math.min(1.2, pitchT));
    }
    userYaw += (yawT - userYaw) * 0.14;
    userPitch += (pitchT - userPitch) * 0.14;
    // 默认静止（位置只由数据决定，方便「10 分钟不漂移」核对）；opts.spin 给了正值才慢转。
    var spinRate = ((opts && opts.spin) || 1) * 0.000080;  // 弧度/毫秒 ⇒ 约 78 秒一圈（2026-12-11 宿主：加快一点点；原来是 0.000062≈100 秒）
    if (!lastSpinT) { lastSpinT = now; spinVel = autoSpin ? spinRate : 0; }
    var dtSpin = Math.min(80, now - lastSpinT); lastSpinT = now;
    // 开关自转都带缓动（不是硬停）：关→速度指数衰减到 0，停在哪就是哪；开→慢慢加速上来
    var wantSpin = autoSpin && !(drag && drag.mode === 'orbit');   // 自己拖视角时先让开，松手再续
    var targetVel = wantSpin ? spinRate : 0;
    spinVel += (targetVel - spinVel) * 0.035;
    if (Math.abs(targetVel - spinVel) < spinRate * 0.004) spinVel = targetVel;
    spinAcc += dtSpin * spinVel;
    var yaw = spinAcc + userYaw;
    var bobK = spinRate > 0 ? Math.max(0, Math.min(1, spinVel / spinRate)) : 0;   // 俯仰摆动的幅度也跟着缓入缓出
    var pitch = (-0.08 + Math.sin(t * 0.00013) * 0.16 * bobK) + userPitch;
    curYaw = yaw; curPitch = pitch;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (bgCan) ctx.drawImage(bgCan, 0, 0, W, H);
    else { ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H); }
    hud(yaw, pitch, now);
    if (!nodes.length) { tail(now); return; }

    if (!dataFresh() && Object.keys(sceneBusy).length) {   // 数据断了：别再拿旧快照当「思考中」
      sceneBusy = {};
      for (var bu in busyUntil) delete busyUntil[bu];
    }
    var act = activeName(now);
    var actIdx = act ? idx.get('scene:' + act) : -1;
    // 每帧只算一次场景脉冲，边/节点循环里直接查表（1957 节点 × 3151 边，逐边重算是帧率杀手）
    var PU = {};
    Object.keys(scenePulse).concat(Object.keys(sceneBusy)).forEach(function (sn) { PU[sn] = puOfName(sn, now); });
    var puArr = new Array(sceneNames.length);
    for (var spi = 0; spi < sceneNames.length; spi++) puArr[spi] = PU[sceneNames[spi]] || 0;
    var pts = new Array(nodes.length);
    for (var i = 0; i < nodes.length; i++) pts[i] = proj(nodes[i], yaw, pitch);
    lastPts = pts;

    shellFrame(yaw, pitch);
    pmBg = performance.now() - tmBg0; var tmEdge0 = performance.now();

    // —— 骨架：中枢 → 场景（细、暗，带一点呼吸）
    for (var s = 0; s < spokes.length; s++) {
      var a0 = pts[spokes[s][0]], b0 = pts[spokes[s][1]];
      var sn0 = spokes[s][2];
      var c0 = curveCtrl(a0, b0, s + 3);
      var pu0 = puOfName(sn0, now);
      var bz0 = !!sceneBusy[sn0];
      ctx.strokeStyle = 'rgba(110,180,255,' + (0.06 + pu0 * 0.42).toFixed(3) + ')';
      ctx.lineWidth = bz0 ? 1.9 : (pu0 > 0 ? 1.4 : 0.8);
      ctx.beginPath(); curveTo(ctx, a0, c0, b0); ctx.stroke();
      if (bz0 && pu0 > 0.35) {
        // 场景 → 中枢：一条光点往核心跑（像神经冲动往里传）
        var u0 = ((now / 1400) + phaseOf(sn0)) % 1;
        ctx.fillStyle = 'rgba(205,240,255,' + (0.35 + 0.6 * pu0).toFixed(2) + ')';
        ctx.beginPath();
        var q0 = curveAt(b0, c0, a0, u0);
        ctx.arc(q0.x, q0.y, 2.1, 0, 6.2832);
        ctx.fill();
      }
    }

    // —— 边：普通边实色（不每帧建渐变）；脉冲场景的边才渐变 + 跑光点
    // 按边中点深度分两趟：back 先画（会被节点挡住），front 等节点画完再补（压在节点上）
    // 边的分类每帧只做一遍：按中点深度分 back/front 5 档（普通边），脉冲热边另放（原来是两趟各扫一遍全部边）
    function classifyEdges() {
      for (var bj0 = 0; bj0 < 5; bj0++) { bucketBack[bj0].length = 0; bucketFront[bj0].length = 0; }
      hotBack.length = 0; hotFront.length = 0;
      for (var e = 0; e < edges.length; e++) {
        var a = pts[edges[e][0]], b = pts[edges[e][1]];
        var zm = (a.z + b.z) * 0.5;
        var isBack = zm < 0;
        var puA = puArr[edgeSiA[e]] || 0, puB = puArr[edgeSiB[e]] || 0;
        var pu = puA > puB ? puA : puB;
        if (pu > 0.06) {
          var hl = isBack ? hotBack : hotFront;
          if (hl.length < HOT_CAP * 2) { hl.push(e, pu); continue; }
        }
        var bi = Math.floor((zm + 1) * 2.5);
        if (bi < 0) bi = 0; else if (bi >= 5) bi = 4;
        (isBack ? bucketBack : bucketFront)[bi].push(e);
      }
    }
    // 把全部普通边重画进离屏层（后/前两趟合并，层画在节点之下）
    function redrawEdgesToLayer() {
      var ec = edgeCtx;
      ec.setTransform(dpr, 0, 0, dpr, 0, 0);
      ec.clearRect(0, 0, W, H);
      for (var passI = 0; passI < 2; passI++) {
        var buckets = passI === 0 ? bucketBack : bucketFront;
        for (var bj = 0; bj < 5; bj++) {
          var list = buckets[bj];
          if (!list.length) continue;
          var bmid = (bj + 0.5) / 5;
          ec.strokeStyle = 'rgba(120,165,235,' + (0.008 + Math.pow(bmid, 1.6) * 0.115).toFixed(3) + ')';
          ec.lineWidth = 0.45 + bmid * 0.55;
          ec.beginPath();
          for (var k = 0; k < list.length; k++) {
            var e2 = list[k], a2 = pts[edges[e2][0]], b2 = pts[edges[e2][1]];
            var bend = edgeBend[e2], dx = b2.x - a2.x, dy = b2.y - a2.y;
            ec.moveTo(a2.x, a2.y);
            ec.quadraticCurveTo((a2.x + b2.x) * 0.5 - dy * bend, (a2.y + b2.y) * 0.5 + dx * bend, b2.x, b2.y);
          }
          ec.stroke();
        }
      }
    }
    // 热边（脉冲场景的边 + 跑光点）：合批——不再每条边 createLinearGradient/beginPath/stroke
    // 2026-12-17「有脉冲的时候超级卡」：一个场景忙时上千条边同时热，逐条渐变+逐点 fill 直接卡死。
    // 现在按 pu 3 档 × 深度 5 档合批（≤15 次 stroke），光点全部合成 1~2 条路径一次 fill。
    function drawHot(back) {
      var hot = back ? hotBack : hotFront;
      if (!hot.length) return;
      for (var hb = 0; hb < 15; hb++) hotBatches[hb].length = 0;
      for (var h = 0; h < hot.length; h += 2) {
        var e3 = hot[h], pu3 = hot[h + 1];
        var a3 = pts[edges[e3][0]], b3 = pts[edges[e3][1]];
        var d01 = Math.max(0, Math.min(1, ((a3.z + b3.z) / 2 + 1) / 2));
        var pb = pu3 < 0.35 ? 0 : (pu3 < 0.65 ? 1 : 2);
        var db = Math.min(4, Math.floor(d01 * 5));
        hotBatches[pb * 5 + db].push(e3);
      }
      for (var bidx = 0; bidx < 15; bidx++) {
        var bl = hotBatches[bidx];
        if (!bl.length) continue;
        var pb2 = Math.floor(bidx / 5), db2 = bidx % 5;
        var dmid2 = (db2 + 0.5) / 5;
        var base2 = 0.008 + Math.pow(dmid2, 1.6) * 0.115;
        var alpha = base2 + (pb2 === 0 ? 0.14 : (pb2 === 1 ? 0.26 : 0.36));
        ctx.strokeStyle = 'rgba(110,180,245,' + Math.min(0.85, alpha).toFixed(3) + ')';
        ctx.lineWidth = 0.75 + dmid2 * 0.55;
        ctx.beginPath();
        for (var j = 0; j < bl.length; j++) {
          var e4 = bl[j], a4 = pts[edges[e4][0]], b4 = pts[edges[e4][1]];
          var bend4 = edgeBend[e4], dx4 = b4.x - a4.x, dy4 = b4.y - a4.y;
          ctx.moveTo(a4.x, a4.y);
          ctx.quadraticCurveTo((a4.x + b4.x) * 0.5 - dy4 * bend4, (a4.y + b4.y) * 0.5 + dx4 * bend4, b4.x, b4.y);
        }
        ctx.stroke();
      }
      for (var pass = 0; pass < 2; pass++) {
        ctx.fillStyle = pass ? 'rgba(225,245,255,.60)' : 'rgba(225,245,255,.92)';
        ctx.beginPath();
        var any = false;
        for (var h2 = 0; h2 < hot.length; h2 += 2) {
          var e5 = hot[h2], pu5 = hot[h2 + 1];
          if (pu5 <= 0.2) continue;
          var a5 = pts[edges[e5][0]], b5 = pts[edges[e5][1]];
          var sc5 = sceneNames[edgeSiA[e5]] || sceneNames[edgeSiB[e5]] || '';
          var bend5 = edgeBend[e5], dx5 = b5.x - a5.x, dy5 = b5.y - a5.y;
          var cx5 = (a5.x + b5.x) * 0.5 - dy5 * bend5, cy5 = (a5.y + b5.y) * 0.5 + dx5 * bend5;
          var u5 = ((now / (pass ? 1150 : 820)) + phaseOf(sc5) + pass * 0.5) % 1;
          var v5 = 1 - u5;
          var qx = v5 * v5 * a5.x + 2 * u5 * v5 * cx5 + u5 * u5 * b5.x;
          var qy = v5 * v5 * a5.y + 2 * u5 * v5 * cy5 + u5 * u5 * b5.y;
          var rd = pass ? 1.3 : 1.8;
          ctx.moveTo(qx + rd, qy);
          ctx.arc(qx, qy, rd, 0, 6.2832);
          any = true;
        }
        if (any) ctx.fill();
      }
    }
    classifyEdges();
    var hotSig = hotBack.length + '|' + hotFront.length;
    if (hotSig !== lastHotSig) { lastHotSig = hotSig; edgeDrawn = false; }
    edgeTick++;
    var movedE = Math.abs(yaw - eYaw) + Math.abs(pitch - ePitch) + Math.abs(zoom - eZoom) + Math.abs(panX - ePanX) + Math.abs(panY - ePanY);
    if (!edgeCtx || !edgeDrawn || movedE > 0.003) {
      redrawEdgesToLayer();
      edgeDrawn = true;
      eYaw = yaw; ePitch = pitch; eZoom = zoom; ePanX = panX; ePanY = panY;
    }
    if (edgeCan) ctx.drawImage(edgeCan, 0, 0, W, H);
    drawHot(true);
    pmEdge = performance.now() - tmEdge0; var tmNode0 = performance.now();

    // —— 节点：按 z 从后到前。深度排序改成 24 档桶（原来每帧建 1959 个 [z,i] 数组再 sort）
    for (var zb = 0; zb < 24; zb++) zBins[zb].length = 0;
    for (var z1 = 0; z1 < pts.length; z1++) {
      var zbI = Math.floor((pts[z1].z + 1.4) * 8.5714);
      if (zbI < 0) zbI = 0; else if (zbI >= 24) zbI = 23;
      zBins[zbI].push(z1);
    }
    var k = SZ / 760;
    for (var zb2 = 0; zb2 < 24; zb2++) {
    var blist = zBins[zb2];
    for (var o = 0; o < blist.length; o++) {
      var pi = blist[o], p = pts[pi], n = nodes[pi];
      var depth01 = Math.max(0, Math.min(1, (p.z + 1) / 2));
      var front = 0.20 + Math.pow(depth01, 0.85) * 1.05;   // 远淡近亮，差距拉开
      var isCore = (pi === coreIdx), isScene = n.kind === '场景', isAct = (pi === actIdx);
      var pu2 = isScene ? (PU[n.name] || 0) : (isAct ? pulseOf(act, now) : 0);
      var col = COL[n.kind] || '#cfe0ff';
      var dScale = 0.76 + depth01 * 0.56;   // 远 0.76 / 近 1.32：在透视之外再压一层大小差
      // 2026-12-17 宿主：神经元缩小点（整体放大间隔远点，不是点变大）⇒ 基础半径 ×0.72 左右
      var r = (isScene ? 4.2 : isCore ? 3.8 : n.kind === '任务' ? 2.6 : 1.8) * p.s * k * dScale;
      if (isAct) r *= 1.55;
      if (isCore || isAct) {
        var gg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, (isCore ? 10 : 7) * p.s * k);
        gg.addColorStop(0, 'rgba(255,255,255,.55)');
        gg.addColorStop(0.42, col + '70');
        gg.addColorStop(1, col + '00');
        ctx.fillStyle = gg;
        ctx.beginPath(); ctx.arc(p.x, p.y, (isCore ? 10 : 7) * p.s * k, 0, 6.2832); ctx.fill();
      }
      if (isScene) {
        var bz = !!sceneBusy[n.name];
        ctx.strokeStyle = isAct ? 'rgba(190,240,255,.95)' : (bz ? 'rgba(150,215,255,.45)' : 'rgba(120,170,235,.22)');
        ctx.lineWidth = isAct ? 1.6 : (bz ? 1.3 : 1);
        ctx.beginPath(); ctx.arc(p.x, p.y, r + 5 * k, 0, 6.2832); ctx.stroke();
        if (isAct && pu2 > 0) {
          ctx.strokeStyle = 'rgba(160,225,255,' + (pu2 * 0.55).toFixed(2) + ')';
          ctx.beginPath(); ctx.arc(p.x, p.y, r + 5 * k + (1 - pu2) * 22 * k, 0, 6.2832); ctx.stroke();
        }
        if (bz) {
          // 思考中：两层错相波纹（一直往外扩，不打烊）
          for (var wr = 0; wr < 2; wr++) {
            var uu = ((now / (1500 + wr * 520)) + phaseOf(n.name) + wr * 0.5) % 1;
            var aR = (1 - uu) * (0.55 - wr * 0.18);
            if (aR <= 0.02) continue;
            ctx.strokeStyle = 'rgba(150,225,255,' + aR.toFixed(2) + ')';
            ctx.lineWidth = 1.1;
            ctx.beginPath(); ctx.arc(p.x, p.y, r + 5 * k + uu * (34 + wr * 16) * k, 0, 6.2832); ctx.stroke();
          }
          // 轨道火星：绕着场景节点转一圈
          var oa = now / 900 + phaseOf(n.name) * 2;
          var orbR = r + 11 * k;
          ctx.fillStyle = 'rgba(230,250,255,.9)';
          ctx.beginPath();
          ctx.arc(p.x + Math.cos(oa) * orbR, p.y + Math.sin(oa) * orbR * 0.72, 1.9, 0, 6.2832);
          ctx.fill();
          // 中心亮芯
          var cc = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 2.6);
          cc.addColorStop(0, 'rgba(215,242,255,.55)');
          cc.addColorStop(1, 'rgba(150,220,255,0)');
          ctx.fillStyle = cc;
          ctx.beginPath(); ctx.arc(p.x, p.y, r * 2.6, 0, 6.2832); ctx.fill();
        }
      }
      // —— 球体：贴烘好的球体贴图（左上来光 / 右下暗 / 镜面点），不再画平圆
      var sp0 = spriteCache && (spriteCache[n.kind] || spriteCache['笔记']);
      var spr = sp0 ? (depth01 < 0.46 ? sp0.far : sp0.near) : null;
      ctx.globalAlpha = (isCore ? 0.98 : isAct ? 1 : 0.76) * front;
      if (spr) {
        ctx.drawImage(spr, p.x - r, p.y - r, r * 2, r * 2);
      } else {
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 6.2832); ctx.fill();
      }
      ctx.globalAlpha = 1;
      n._p = p;
    }
    }
    pmNode = performance.now() - tmNode0; var tmLab0 = performance.now();
    drawHot(false);

    // —— 标签：中枢 + 7 场景全标（不按 z 隐藏，只按远近调透明度）；沿「从球心向外」的方向摆，避开节点
    var coreP = coreIdx >= 0 ? nodes[coreIdx]._p : null;
    var orgX = coreP ? coreP.x : (CX + panX), orgY = coreP ? coreP.y : (CY + panY);
    var placed = [];
    // 候选方向：先「离球心最远的那一侧」（视觉上向外散发），再不济换 8 个方向
    var DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1], [0.7, 0.7], [0.7, -0.7], [-0.7, 0.7], [-0.7, -0.7]];
    function boxFree(lx, ly, tw) {
      if (lx < 4 || ly < 4 || lx + tw > W - 4 || ly + 22 > H - 4) return false;
      for (var q = 0; q < placed.length; q++) {
        var b = placed[q];
        if (Math.abs(b.x - lx) < (b.w + tw) / 2 - 2 && Math.abs(b.y - ly) < 19) return false;
      }
      if (coreP && Math.abs(coreP.x - (lx + tw / 2)) < (30 + tw) / 2 && Math.abs(coreP.y - (ly + 11)) < 22) return false;
      return true;
    }
    for (var w = 0; w < nodes.length; w++) {
      var nn = nodes[w], pp = nn._p;
      if (!pp) continue;
      if (nn.kind !== '中枢' && nn.kind !== '场景') continue;
      var isA = nn.kind === '场景' && nn.name === act;
      var hotL = nn.kind === '中枢' || isA;
      ctx.font = (hotL ? '600 ' : '500 ') + Math.round(12 * Math.max(0.9, Math.min(1.1, pp.s))) + 'px "Microsoft YaHei"';
      var tw = ctx.measureText(nn.name).width + 18;
      // 主方向 = 相对球心向外；把方向排在最前面，其余作备选
      var dx = pp.x - orgX, dy = pp.y - orgY, dl = Math.hypot(dx, dy);
      if (dl < 8) { dx = 0; dy = 1; dl = 1; }
      var ux = dx / dl, uy = dy / dl;
      var cand = [[ux, uy]].concat(DIRS.filter(function (d) { return Math.abs(d[0] - ux) > 0.12 || Math.abs(d[1] - uy) > 0.12; }));
      if (nn.name === '自我复盘') cand = [[0, 1], [1, 0], [-1, 0], [0, -1]];   // 中枢正下方优先
      var lx = 0, ly = 0, ok = false;
      for (var ci = 0; ci < cand.length && !ok; ci++) {
        var cxx = cand[ci][0], cyy = cand[ci][1];
        for (var rr = 0; rr < 2 && !ok; rr++) {
          var off = 24 + rr * 20;
          var bx = pp.x + cxx * off - tw / 2;
          var by = pp.y + cyy * off - 11;
          if (boxFree(bx, by, tw)) { lx = bx; ly = by; ok = true; }
        }
      }
      if (!ok) {  // 全冲突：放在节点正下方并接受重叠（至少还贴着节点）
        lx = pp.x - tw / 2; ly = pp.y + 14;
      }
      lx = Math.max(4, Math.min(W - tw - 4, lx));
      ly = Math.max(4, Math.min(H - 26, ly));
      placed.push({ x: lx, y: ly, w: tw });
      var zA = 0.42 + Math.max(0, Math.min(1, (pp.z + 1) / 2)) * 0.58;
      ctx.fillStyle = hotL ? 'rgba(6,11,22,.88)' : 'rgba(6,11,22,' + (0.5 * zA).toFixed(2) + ')';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(lx, ly, tw, 20, 6); else ctx.rect(lx, ly, tw, 20);
      ctx.fill();
      if (hotL) {
        ctx.strokeStyle = 'rgba(120,200,255,.26)'; ctx.lineWidth = 1; ctx.stroke();
      }
      ctx.fillStyle = hotL ? '#f2f8ff' : 'rgba(178,200,234,' + (0.5 + zA * 0.45).toFixed(2) + ')';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      // 引线：标签离节点远时补一段细线，视觉上钉在点上（不飘）
      var ccx = lx + tw / 2, ccy = ly + 11;
      if (Math.hypot(ccx - pp.x, ccy - pp.y) > 26) {
        ctx.strokeStyle = hotL ? 'rgba(130,205,255,.34)' : 'rgba(120,170,230,.16)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(pp.x, pp.y);
        ctx.lineTo(ccx + (pp.x - ccx) * 0.62, ccy + (pp.y - ccy) * 0.62);
        ctx.stroke();
      }
      ctx.fillText(nn.name, lx + tw / 2, ly + 10.5);
    }
    lastLabels = placed.slice();
    pmLab = performance.now() - tmLab0;
    tail(now, act);
  }

  function tail(now, act) {
    var k = SZ / 760;
    ctx.save();
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.font = '600 10px Consolas,monospace';
    ctx.fillStyle = 'rgba(120,200,255,.55)';
    ctx.fillText('记忆神经元 · V12', 20 * k, 18 * k);
    ctx.font = '10px Consolas,monospace'; ctx.fillStyle = 'rgba(120,160,220,.34)';
    ctx.fillText('节点 ' + nodes.length + ' · 连线 ' + edges.length + (spokes.length ? ' · 骨架 ' + spokes.length : ''), 20 * k, 34 * k);
    ctx.textAlign = 'right'; ctx.font = '600 10px Consolas,monospace'; ctx.fillStyle = 'rgba(120,200,255,.5)';
    var bzList = busyNames();
    if (bzList.length) {
      var bk = 0.62 + 0.38 * (0.5 + 0.5 * Math.sin(now / 260));
      ctx.fillStyle = 'rgba(150,232,255,' + bk.toFixed(2) + ')';
      ctx.fillText('思考中 ▸ ' + bzList.join('、'), W - 20 * k, 18 * k);
      } else if (standby) {
        ctx.fillStyle = 'rgba(120,155,195,.45)';
        ctx.fillText('待机 ▸ 无人思考（动一下唤醒）', W - 20 * k, 18 * k);
      } else {
      ctx.fillText(!dataFresh() ? '数据中断 ▸ 重试中' : (act ? ('动态 ▸ ' + act) : '动态 ▸ 空闲'), W - 20 * k, 18 * k);
    }
    ctx.font = '10px Consolas,monospace';
    var rnList = recentNames();
    if (rnList.length) {
      ctx.fillStyle = 'rgba(128,186,232,.40)';
      ctx.fillText('刚干过 ▸ ' + rnList.join('、'), W - 20 * k, 34 * k);
    } else {
      ctx.fillStyle = 'rgba(120,160,220,.32)';
      ctx.fillText('已扫描 ' + ((now - t0) / 1000).toFixed(1) + ' 秒', W - 20 * k, 34 * k);
    }
    ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(110,150,205,.30)';
    ctx.fillText('左键平移 · 滚轮缩放 · 右键拖 = 转镜头 · 双击复位', W - 20 * k, 52 * k);
    ctx.restore();
    // 渐晕已烘进底图（见 buildCaches），这里不再整屏叠一层
    if (now - lastFpsAt > 500) {
      fps = Math.round(frames * 1000 / Math.max(1, now - lastFpsAt));
      frames = 0; lastFpsAt = now;
    }
  }

  function loop(ts) {
    if (disposed) return;
    var t1 = performance.now();
    if (!standby && !anyBusy(t1) && !(drag && drag.mode) && t1 - lastActive > STANDBY_MS) { enterStandby(); return; }
    draw(ts || performance.now());
    busySum += performance.now() - t1; busyN++; frames++;
    pmSumBg += pmBg; pmSumEdge += pmEdge; pmSumNode += pmNode; pmSumLab += pmLab;
    if (busyN >= 60) {
      busyAvg = busySum / busyN; busySum = 0; busyN = 0;
      stat.textContent = '节点 ' + nodes.length + ' · 连线 ' + edges.length +
        (spokes.length ? '（含骨架 ' + spokes.length + '）' : '') + ' · ' + fps + ' 帧/秒 · 每帧 ' +
        busyAvg.toFixed(2) + ' 毫秒（背 ' + (pmSumBg / 60).toFixed(1) + ' 边 ' + (pmSumEdge / 60).toFixed(1) + ' 节 ' + (pmSumNode / 60).toFixed(1) + ' 标 ' + (pmSumLab / 60).toFixed(1) + '）' + (pollErr ? (' · ✗ ' + pollErr) : '') +
        (data && data.updatedAt ? (' · 数据 ' + String(data.updatedAt).slice(11, 19) + 'Z') : '');
      pmSumBg = 0; pmSumEdge = 0; pmSumNode = 0; pmSumLab = 0;
    }
    raf = requestAnimationFrame(loop);
  }

  var drag = null;
  function canvasXY(ev) {
    var r = cv.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top, r: r };
  }
  // 右键按下时定旋转支点：按在节点上就绕那个节点，按在空处就绕「镜头前那个点」
  function usePivotAt(sx, sy) {
    var best = -1, bd = 24;
    if (lastPts) {
      for (var i = 0; i < lastPts.length; i++) {
        var q = lastPts[i]; if (!q) continue;
        var d = Math.hypot(q.x - sx, q.y - sy);
        if (d < bd) { bd = d; best = i; }
      }
    }
    if (best >= 0) {
      var nb = nodes[best]; PIV.x = nb.x; PIV.y = nb.y; PIV.z = nb.z; return;
    }
    var rr = R0 * zoom; if (!rr) { PIV.x = 0; PIV.y = 0; PIV.z = 0; return; }
    var rx = (sx - CX - panX) / rr, ry = (sy - CY - panY) / rr;
    var cy = Math.cos(curYaw), sy2 = Math.sin(curYaw), cp = Math.cos(curPitch), sp = Math.sin(curPitch);
    var y1 = ry * cp, z1 = -ry * sp;
    var wx = rx * cy + z1 * sy2, wz = -rx * sy2 + z1 * cy;
    PIV.x = PIV.x + wx; PIV.y = PIV.y + y1; PIV.z = PIV.z + wz;
  }
  cv.style.cursor = 'grab';
  cv.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
  cv.addEventListener('mousedown', function (ev) {
    if (ev.button !== 0 && ev.button !== 2) return;
    var q = canvasXY(ev);
    drag = { mode: ev.button === 0 ? 'pan' : 'orbit', x: q.x, y: q.y };
    cv.style.cursor = ev.button === 0 ? 'grabbing' : 'move';
    try { cv.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    ev.preventDefault();
  });
  window.addEventListener('mousemove', function (ev) {
    if (!drag) return;
    var q = canvasXY(ev);
    var dx = q.x - drag.x, dy = q.y - drag.y;
    drag.x = q.x; drag.y = q.y;
    if (drag.mode === 'pan') { panX += dx; panY += dy; }
    else {
      // 反转（2026-12-11 宿主：右键拖动方向跟手更自然）：往右拖 ⇒ 球往右转
      yawT -= dx * 0.0032;
      pitchT = Math.max(-1.2, Math.min(1.2, pitchT - dy * 0.0026));
      yawV = -dx * 0.0032; pitchV = -dy * 0.0026;
    }
  });
  window.addEventListener('mouseup', function () {
    if (!drag) return;
    drag = null; cv.style.cursor = 'grab';
  });
  cv.addEventListener('wheel', function (ev) {
    ev.preventDefault();
    var q = canvasXY(ev);
    var f = Math.exp(-ev.deltaY * 0.0016);
    var next = Math.max(0.35, Math.min(3.5, zoom * f));
    f = next / zoom;
    panX = (q.x - CX) * (1 - f) + panX * f;
    panY = (q.y - CY) * (1 - f) + panY * f;
    zoom = next;
  }, { passive: false });
  cv.addEventListener('dblclick', function (ev) { ev.preventDefault(); resetView(); });
  // 待机中任何输入都唤醒（pointer 事件挂 canvas，按键挂 window）
  ;['pointermove', 'pointerdown', 'wheel'].forEach(function (evt) {
    cv.addEventListener(evt, function () { if (standby) wakeUp(); }, { passive: true });
  });
  window.addEventListener('keydown', function () { if (standby) wakeUp(); }, { passive: true });

  cv.addEventListener('mousemove', function (ev) {
    var r = cv.getBoundingClientRect();
    var mx = ev.clientX - r.left, my = ev.clientY - r.top;
    var best = null, bd = 16;
    for (var i = 0; i < nodes.length; i++) {
      var p = nodes[i]._p; if (!p) continue;
      var d = Math.hypot(p.x - mx, p.y - my);
      if (d < bd) { bd = d; best = nodes[i]; }
    }
    if (best) {
      tip.style.display = 'block';
      tip.textContent = best.name + ' · ' + best.kind;
      tip.style.left = (ev.clientX - r.left + 14) + 'px';
      tip.style.top = (ev.clientY - r.top + 10) + 'px';
    } else tip.style.display = 'none';
  });
  cv.addEventListener('mouseleave', function () { tip.style.display = 'none'; });

  fit();
  var ro = null;
  if (window.ResizeObserver) {
    ro = new ResizeObserver(function () { fit(); });
    try { ro.observe(host); } catch (e) { ro = null; }
  }

  fetchNow();
  timer = setInterval(fetchNow, POLL);
  raf = requestAnimationFrame(loop);

  return {
    destroy: function () {
      disposed = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (ro) { try { ro.disconnect(); } catch (e) { /* ignore */ } ro = null; }
      try { host.innerHTML = ''; } catch (e) { /* ignore */ }
    },
    stats: function () { return { nodes: nodes.length, edges: edges.length, spines: spokes.length, labels: lastLabels, fps: fps, busyMs: busyAvg, pollErr: pollErr, lastPoll: lastPoll, size: SZ }; },
    apply: apply
  };
}


renderers['neuron12'] = function (body, meta) {
  body.classList.add('kneu12');
  try { body.style.position = 'relative'; body.style.overflow = 'hidden'; } catch (e) { /* ignore */ }
  const AP = window.app || {};
  const fetchData = function () {
    if (!AP.film || !AP.film.run) return Promise.reject(new Error('没有 app.film.run（主进程那版没加载，重启工作台）'));
    return AP.film.run('神经图', []);
  };
  const api = createNeuron12(body, { fetch: fetchData, interval: 3000 });
  body.__neuron12 = api;
  return function () { try { api.destroy(); } catch (e) { /* ignore */ } };
};
// ══════════ 派单台 + 决策台（2026-12-23 从优化前备份恢复；后端 = 工具\派单台.mjs / 工具\看板.mjs）══════════
renderers['dispatch'] = function (body, meta) {
  var AP = window.app || {};
  var MEM = (AP.paths && AP.paths.memRoot) || '';
  var BOARD = MEM ? (MEM + '\\_共享记忆\\任务看板.md') : '';
  var SCENES = ['命令', '自我复盘', '本地电脑', 'B站', '论文写作', '剪辑'];   // 2026-12-23：按本机场景补全（正常走 listScenarios 动态取，这里只是兜底）
  var C_BG = 'var(--bg-panel)';
  var C_BG2 = 'var(--bg-panel-hover)';
  var C_BD = 'var(--border)';
  var C_TX = 'var(--text)';
  var C_AC = 'var(--accent)';

  body.classList.add('dispatch-body');
  var wrap = el('div', 'dispatch-wrap');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;height:100%;padding:4px 2px;font-size:12px;overflow:hidden;box-sizing:border-box;';
  body.appendChild(wrap);

// ---- 今日战报视图（T-20261211-167）----
  //   数据只走唯一来源：node 工具\看板.mjs 战报 --json（主进程 kun:tool:run 通道 = AP.film.run）。
  //   只读：不写卡、不写看板.json、不碰发消息.mjs。刷新 60 秒一次或手动点。
  var view = 'dispatch';
  var rptTimer = null;
  var rptData = null;
  var rptErr = '';
  var rptAt = '';

  var stEl = document.createElement('style');
  stEl.id = 'dispatch-report-css';
  stEl.textContent = '.dispatch-wrap.dispatch-report-on > *:not(.dispatch-viewbar):not(.dispatch-report){display:none!important}'
    + '.dispatch-report{overflow:auto;min-height:0;flex:1 1 auto}';
  document.head.appendChild(stEl);

  var viewBar = el('div', 'dispatch-viewbar');
  viewBar.style.cssText = 'display:flex;gap:6px;align-items:center;flex:0 0 auto;';
  function mkView(text, id) {
    var b = el('button', 'dispatch-view-btn', text);
    b.type = 'button';
    b.style.cssText = 'padding:3px 10px;border-radius:6px;border:1px solid ' + C_BD + ';background:' + C_BG + ';color:' + C_TX + ';font:inherit;font-size:12px;cursor:pointer;';
    b.addEventListener('click', function () { switchView(id); });
    return b;
  }
  var vBtnDispatch = mkView('派单', 'dispatch');
  var vBtnReport = mkView('今日战报', 'report');
  viewBar.appendChild(vBtnDispatch);
  viewBar.appendChild(vBtnReport);
  wrap.appendChild(viewBar);

  var reportBox = el('div', 'dispatch-report');
  reportBox.style.display = 'none';
  wrap.appendChild(reportBox);

  function paintViewBtns() {
    [vBtnDispatch, vBtnReport].forEach(function (b, i) {
      var on = (i === 0 ? view === 'dispatch' : view === 'report');
      b.style.background = on ? C_AC : C_BG;
      b.style.color = on ? '#fff' : C_TX;
      b.style.borderColor = on ? C_AC : C_BD;
    });
  }

  function switchView(v) {
    view = v;
    var on = (v === 'report');
    if (on) wrap.classList.add('dispatch-report-on'); else wrap.classList.remove('dispatch-report-on');
    reportBox.style.display = on ? '' : 'none';
    paintViewBtns();
    if (on) { renderReport(); loadReport(); }
  }

  function fmtN(n) { var x = Number(n); return isFinite(x) ? String(x) : '0'; }

  // 从工具输出里捞出第一个完整 JSON 对象（工具常在后头再打一行人看的摘要）。
  function pickJsonObject(text) {
    var s = String(text || '');
    var i = s.indexOf('{');
    if (i < 0) return null;
    var depth = 0, inStr = false, esc = false;
    for (var k = i; k < s.length; k++) {
      var c = s.charAt(k);
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(s.slice(i, k + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }

  function fetchReport() {
    if (!AP.film || !AP.film.run) {
      return Promise.resolve({ ok: false, err: '主进程还是旧的（没有 kun:tool:run 通道）：重启一次 GUI 才能读战报' });
    }
    return Promise.resolve(AP.film.run('看板', ['战报', '--json'])).then(function (r) {
      if (!r || r.ok === false) return { ok: false, err: String((r && (r.err || r.out)) || '看板.mjs 没回话') };
      var s = String((r && r.out) || '');
      // 看板.mjs 的 --json 后面还会跟一行「看板.md 已同步」⇒ 只切第一个完整的 {...}，别整段 parse。
      var picked = pickJsonObject(s);
      if (!picked) return { ok: false, err: '返回里没有能解析的 JSON：' + s.slice(0, 120) };
      return { ok: true, data: picked };
    }).catch(function (e) { return { ok: false, err: String((e && e.message) || e) }; });
  }

  function statCard(label, num, hint, color) {
    var c = el('div', 'dispatch-stat');
    c.style.cssText = 'flex:1 1 0;min-width:0;border:1px solid ' + C_BD + ';border-radius:8px;padding:8px 10px;background:' + C_BG + ';';
    var n = el('div', '', fmtN(num));
    n.style.cssText = 'font-size:24px;line-height:1.15;font-weight:600;color:' + (color || C_TX) + ';';
    var l = el('div', '', label);
    l.style.cssText = 'font-size:12px;color:' + C_TX + ';opacity:.85;margin-top:2px;';
    c.appendChild(n); c.appendChild(l);
    if (hint) {
      var h = el('div', '', hint);
      h.style.cssText = 'font-size:11px;opacity:.55;margin-top:2px;';
      c.appendChild(h);
    }
    return c;
  }

  function sectionTitle(text) {
    var t = el('div', '', text);
    t.style.cssText = 'font-size:12px;font-weight:600;color:' + C_TX + ';margin:10px 0 4px;opacity:.9;';
    return t;
  }

  function renderReport() {
    reportBox.innerHTML = '';
    var head = el('div', 'dispatch-report-head');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;flex:0 0 auto;margin-bottom:2px;';
    head.appendChild(el('span', '', '今日战报' + (rptData && rptData.day ? ' · ' + rptData.day : '')));
    head.lastChild.style.cssText = 'font-size:13px;font-weight:600;color:' + C_TX + ';';
    var spacer = el('span', '');
    spacer.style.cssText = 'flex:1 1 auto;';
    head.appendChild(spacer);
    var bR = el('button', 'dispatch-report-refresh', '⟳ 刷新');
    bR.type = 'button';
    bR.style.cssText = 'padding:2px 8px;border-radius:6px;border:1px solid ' + C_BD + ';background:' + C_BG + ';color:' + C_TX + ';font:inherit;font-size:12px;cursor:pointer;';
    bR.addEventListener('click', function () { bR.disabled = true; loadReport().then(function () { bR.disabled = false; }); });
    head.appendChild(bR);
    reportBox.appendChild(head);

    if (rptErr) {
      var e = el('div', '', '读战报失败：' + rptErr);
      e.style.cssText = 'color:#e0793a;padding:8px 0;';
      reportBox.appendChild(e);
      return;
    }
    var d = rptData;
    if (!d) {
      reportBox.appendChild(el('div', '', '正在读战报…'));
      return;
    }

    var created = Number(d.created || 0), done = Number(d.done || 0), cancel = Number(d.cancel || 0);
    var live = d.live || {};
    var doing = Number(live.doing || 0), wait = Number(live.wait || 0), block = Number(live.block || 0);
    var rank = d.rank || [];
    var rework = d.rework || [];

    var nums = el('div', 'dispatch-report-nums');
    nums.style.cssText = 'display:flex;gap:8px;flex:0 0 auto;';
    nums.appendChild(statCard('建', created, '', '#4c8dff'));
    nums.appendChild(statCard('完成', done, '', '#34c98f'));
    nums.appendChild(statCard('取消', cancel, '', '#8f9bad'));
    reportBox.appendChild(nums);

    var empty = (created + done + cancel === 0 && !rank.length && doing + wait + block === 0);
    if (empty) {
      var z = el('div', '', '今日无数据（今天还没有卡建立、完成或取消）');
      z.style.cssText = 'margin-top:10px;padding:10px;border:1px dashed ' + C_BD + ';border-radius:8px;text-align:center;opacity:.75;';
      reportBox.appendChild(z);
    }

    var lv = el('div', 'dispatch-report-live');
    lv.style.cssText = 'display:flex;gap:8px;flex:0 0 auto;';
    lv.appendChild(statCard('在办 doing', doing, '', doing ? '#e0b64a' : C_TX));
    lv.appendChild(statCard('等待 wait', wait, '', wait ? '#5aa9e6' : C_TX));
    lv.appendChild(statCard('阻塞 block', block, '', block ? '#e0793a' : C_TX));
    reportBox.appendChild(lv);

    reportBox.appendChild(sectionTitle('今日触发'));
    var trig = el('div', 'dispatch-report-trig');
    trig.style.cssText = 'display:flex;gap:8px;';
    trig.appendChild(statCard('触发次数', Number(d.fired || 0), '', Number(d.fired || 0) ? '#4c8dff' : C_TX));
    trig.appendChild(statCard('触发失败', Number(d.failed || 0), '', Number(d.failed || 0) ? '#e0793a' : C_TX));
    reportBox.appendChild(trig);

    reportBox.appendChild(sectionTitle('完成排名（按场景）'));
    if (!rank.length) {
      var nr = el('div', '', '今日无完成');
      nr.style.cssText = 'opacity:.6;padding:2px 0;';
      reportBox.appendChild(nr);
    } else {
      var maxDone = rank.reduce(function (m, x) { return Math.max(m, Number(x.done || 0)); }, 0) || 1;
      rank.forEach(function (x) {
        var row = el('div', 'dispatch-rank-row');
        row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:2px 0;';
        var name = el('span', '', String(x.scene || '?'));
        name.style.cssText = 'width:96px;flex:0 0 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        var barWrap = el('span', '');
        barWrap.style.cssText = 'flex:1 1 auto;height:8px;border-radius:4px;background:' + C_BG2 + ';overflow:hidden;';
        var bar = el('span', '');
        bar.style.cssText = 'display:block;height:100%;width:' + Math.round(Number(x.done || 0) / maxDone * 100) + '%;background:' + C_AC + ';';
        barWrap.appendChild(bar);
        var num = el('span', '', fmtN(x.done));
        num.style.cssText = 'width:28px;flex:0 0 auto;text-align:right;opacity:.85;';
        row.appendChild(name); row.appendChild(barWrap); row.appendChild(num);
        reportBox.appendChild(row);
      });
    }

    reportBox.appendChild(sectionTitle('返工（今日完成又被退回的卡）'));
    if (!rework.length) {
      var nw = el('div', '', '今日无返工');
      nw.style.cssText = 'opacity:.6;padding:2px 0;';
      reportBox.appendChild(nw);
    } else {
      rework.forEach(function (x) {
        var id = String((x && (x.id || x)) || '');
        var line = el('div', '', '· ' + id);
        line.style.cssText = 'padding:1px 0;color:#e0793a;';
        reportBox.appendChild(line);
      });
    }

    var foot = el('div', '', '数据来源 node 工具\\看板.mjs 战报 --json（只读）' + (rptAt ? ' · 读取于 ' + rptAt : '') + ' · 每 60 秒自动刷新');
    foot.style.cssText = 'margin-top:10px;font-size:11px;opacity:.5;';
    reportBox.appendChild(foot);
  }

  function loadReport() {
    rptErr = '';
    return fetchReport().then(function (r) {
      if (r && r.ok) { rptData = r.data || {}; rptErr = ''; }
      else { rptErr = String((r && r.err) || '未知错误'); }
      rptAt = stamp().slice(11);
      renderReport();
    });
  }

  function tickReport() {
    if (view !== 'report') return;
    loadReport();
  }
  rptTimer = setInterval(tickReport, 60000);
  paintViewBtns();
  function stamp() {
    var d = new Date();
    function p2(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }
  function slash(p) { return String(p || '').replace(/\\/g, '/'); }

  // ---- 派单台 v3（2026-12-19）：表单只进结构化派单后端；催办/改派/验收全部走 派单台.mjs，不再由前端拼唤醒词或直连会话。 ----
  var BOARD_JSON = MEM ? (MEM + '\\_共享记忆\\看板.json') : '';
  var C_DIM = 'var(--text-dim, #8b96a8)';
  var boardSig = '', boardErr = '', boardMtime = 0;
  var ST_CN = { todo: '待办', doing: '进行中', wait: '等待', block: '阻塞', done: '待验收', cancel: '已取消', other: '其他' };
  var ST_COLOR = { todo: '#4c8dff', doing: '#e0b64a', wait: '#5aa9e6', block: '#e0793a', done: '#3ecf8e', cancel: '#6b7280', other: '#a06bff' };
  var actors = [];

  function taskState(t) {
    var s = String((t && (t.state || t.status)) || '').toLowerCase().trim();
    if (s === 'pending') s = 'todo';
    if (s === 'cancel' || s === 'cancelled' || s === 'canceled') return 'cancel';
    if (['done', 'todo', 'doing', 'wait', 'block'].indexOf(s) >= 0) return s;
    return 'other';
  }
  function shortActor(s) { return String(s || '').trim().replace(/^AI[·•]/, '').replace(/智能体$/, '').trim(); }
  function makeBtn(text, primary, danger) {
    var b = el('button', 'dispatch-btn-sm', text);
    b.type = 'button';
    var col = danger ? '#e0793a' : (primary ? C_AC : C_TX);
    b.style.cssText = 'padding:2px 8px;border-radius:6px;border:1px solid ' + (primary ? C_AC : C_BD) + ';background:' + (primary ? C_BG2 : 'transparent') + ';color:' + col + ';cursor:pointer;font:inherit;font-size:11px;white-space:nowrap;';
    return b;
  }
  function humanError(res) {
    if (!res) return '没有返回';
    return String(res.err || res.error || res.out || '失败').replace(/\s+/g, ' ').slice(0, 280);
  }
  function call(payload) {
    var __disp = AP.dispatch || (AP.file && AP.file.dispatch) || null;   // 2026-12-23：接口在 app.file.dispatch，老壳在 app.dispatch，两边都认
    if (!__disp) return Promise.resolve({ ok: false, err: '主进程没有派单接口（app.file.dispatch）：重启工作台后再试' });
    try { return Promise.resolve(__disp(payload)).catch(function (e) { return { ok: false, err: String((e && e.message) || e) } }); }
    catch (e) { return Promise.resolve({ ok: false, err: String((e && e.message) || e) }); }
  }
  function inputCss(extra) { return 'width:100%;box-sizing:border-box;padding:5px 7px;border-radius:6px;border:1px solid ' + C_BD + ';background:' + C_BG + ';color:' + C_TX + ';font:inherit;font-size:12px;' + (extra || ''); }
  function fieldLine(labelText, control) {
    var box = el('div', 'dispatch-field');
    box.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0;';
    var lab = el('span', '', labelText);
    lab.style.cssText = 'font-size:11px;color:' + C_DIM + ';';
    box.appendChild(lab); box.appendChild(control); return box;
  }

  var form = el('div', 'dispatch-form');
  form.style.cssText = 'flex:0 0 auto;display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid ' + C_BD + ';border-radius:8px;background:rgba(128,128,128,.06);';
  var rowTo = el('div', 'dispatch-row');
  rowTo.style.cssText = 'display:flex;gap:6px;align-items:center;flex:0 0 auto;';
  rowTo.appendChild(el('span', 'dispatch-k', '派给'));
  var sel = el('select', 'dispatch-select');
  sel.style.cssText = 'flex:1;min-width:0;padding:3px 5px;border-radius:6px;border:1px solid ' + C_BD + ';background:' + C_BG + ';color:' + C_TX + ';font-size:12px;';
  rowTo.appendChild(sel);
  form.appendChild(rowTo);

  var inpTitle = el('input', 'dispatch-title');
  inpTitle.type = 'text'; inpTitle.maxLength = 160; inpTitle.placeholder = '标题：对象 + 要做的动作';
  inpTitle.style.cssText = inputCss();
  form.appendChild(inpTitle);
  var ta = el('textarea', 'dispatch-what');
  ta.placeholder = '做什么：背景、改哪里、边界'; ta.rows = 2;
  ta.style.cssText = inputCss('resize:vertical;min-height:44px;');
  form.appendChild(ta);
  var taAccept = el('textarea', 'dispatch-accept');
  taAccept.placeholder = '验收：怎么算完成，怎么自测'; taAccept.rows = 2;
  taAccept.style.cssText = inputCss('resize:vertical;min-height:44px;');
  form.appendChild(taAccept);

  var rowOpt = el('div', 'dispatch-row');
  rowOpt.style.cssText = 'display:flex;gap:8px;align-items:center;flex:0 0 auto;';
  var labWake = el('label', 'dispatch-lab');
  labWake.style.cssText = 'display:flex;gap:4px;align-items:center;cursor:pointer;user-select:none;font-size:12px;';
  var cbWake = document.createElement('input'); cbWake.type = 'checkbox'; cbWake.checked = true;
  cbWake.style.cssText = 'margin:0;accent-color:' + C_AC + ';';
  labWake.appendChild(cbWake); labWake.appendChild(el('span', '', '同时排队叫醒'));
  rowOpt.appendChild(labWake);
  var btn = el('button', 'dispatch-btn', '派单');
  btn.type = 'button';
  btn.style.cssText = 'margin-left:auto;padding:4px 14px;border-radius:6px;border:1px solid ' + C_AC + ';background:' + C_AC + ';color:#fff;cursor:pointer;font:inherit;font-size:12px;font-weight:600;';
  rowOpt.appendChild(btn);
  form.appendChild(rowOpt);
  wrap.appendChild(form);

  var msg = el('div', 'dispatch-msg');
  msg.style.cssText = 'flex:0 0 auto;min-height:14px;opacity:.9;white-space:pre-wrap;word-break:break-word;line-height:1.4;font-size:11px;';
  function say(t, color) { msg.textContent = t || ''; msg.style.color = color || C_TX; }
  wrap.appendChild(msg);

  var bhead = el('div', 'dispatch-row');
  bhead.style.cssText = 'display:flex;gap:6px;align-items:center;flex:0 0 auto;border-top:1px solid rgba(128,128,128,.35);padding-top:6px;';
  var btitle = el('span', 'dispatch-btitle', '看板');
  btitle.style.cssText = 'font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  bhead.appendChild(btitle);
  var bmeta = null;
  var rb = makeBtn('刷新', false, false);
  rb.style.marginLeft = 'auto';
  bhead.appendChild(rb);
  wrap.appendChild(bhead);
  var list = el('div', 'dispatch-list');
  list.style.cssText = 'flex:1 1 auto;overflow:auto;display:flex;flex-direction:column;gap:6px;min-height:0;';
  wrap.appendChild(list);

  function actorKey(a) { return a.sceneId + '::' + a.panelId; }
  function actorLabel(a) { return a.org + ' → ' + a.panelTitle; }
  function selectedActor() {
    var key = sel.value;
    return actors.filter(function (a) { return actorKey(a) === key; })[0] || null;
  }
  function loadActors() {
    if (!AP.listScenarios || !AP.getScenario) return Promise.resolve([]);
    return Promise.resolve(AP.listScenarios()).then(function (ls) {
      return Promise.all((ls || []).map(function (s) {
        return Promise.resolve(AP.getScenario(s.id)).then(function (full) { return { base: s, full: full || {} }; }, function () { return { base: s, full: {} }; });
      }));
    }).then(function (pairs) {
      var out = [], old = sel.value;
      pairs.forEach(function (pair) {
        var s = pair.base || {}, full = pair.full || {};
        var name = String(full.name || s.name || s.id || '');
        var sid = String(full.id || s.id || '');
        (full.panels || []).forEach(function (p) {
          if (!p || !(p.ai || p.type === 'harness')) return;
          var title = String(p.title || p.id || '');
          out.push({ sceneId: sid, sceneName: name, panelId: String(p.id), panelTitle: shortActor(title) || title, org: name, actor: sid + ':' + p.id });
        });
      });
      actors = out;
      sel.textContent = '';
      actors.forEach(function (a) {
        var o = document.createElement('option'); o.value = actorKey(a); o.textContent = actorLabel(a); sel.appendChild(o);
      });
      if (!actors.length) { say('没有找到可接单的角色面板', '#e0793a'); return actors; }
      var preferred = actors[0];
      sel.value = out.some(function (a) { return actorKey(a) === old; }) ? old : actorKey(preferred);
      return actors;
    }).catch(function (e) { say('读角色面板失败：' + String((e && e.message) || e), '#e0793a'); return actors; });
  }
  function wakeText(task) {
    var ws = String(task.wake_status || '');
    if (task.verified_at) return '已验收';
    if (ws === 'not_requested') return '未叫醒（仅进看板）';
    if (ws === 'queued') return '叫醒排队中';
    if (ws === 'sent') return '已叫醒 ' + String(task.woke_at || '').replace('T', ' ').slice(5, 16);
    if (ws === 'completed') return '已提交验收';
    if (ws === 'enqueue_failed' || ws === 'failed') return '叫醒失败：' + String(task.wake_error || '投递未成功').slice(0, 80);
    return ws || '叫醒状态未知';
  }
  function detail(row, labelText, value, color) {
    if (!value) return;
    var line = el('div', 'dispatch-detail');
    line.style.cssText = 'font-size:11px;line-height:1.45;color:' + (color || C_TX) + ';white-space:pre-wrap;word-break:break-word;';
    var k = el('span', '', labelText + '：'); k.style.cssText = 'color:' + C_DIM + ';';
    line.appendChild(k); line.appendChild(document.createTextNode(String(value)));
    row.appendChild(line);
  }
  function showBoardErr() {
    list.textContent = '';
    var box = el('div', ''); box.style.cssText = 'display:flex;gap:6px;align-items:center;padding:6px 8px;border:1px solid rgba(224,121,58,.55);border-radius:6px;background:rgba(224,121,58,.08);';
    var m = el('span', '', '读不到看板：' + boardErr); m.style.cssText = 'flex:1;min-width:0;color:#e0793a;font-size:12px;';
    var b = makeBtn('重试', true, false); b.addEventListener('click', function () { loadBoard(true); });
    box.appendChild(m); box.appendChild(b); list.appendChild(box);
  }

  function openComplete(item, task, statusEl) {
    var old = item.querySelector('.dispatch-inline'); if (old) old.remove();
    var box = el('div', 'dispatch-inline'); box.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:6px;border:1px solid ' + C_BD + ';border-radius:6px;background:' + C_BG + ';';
    var head = el('div', '', '提交验收 · ' + task.id); head.style.cssText = 'font-weight:600;font-size:11px;';
    box.appendChild(head);
    var r = el('textarea', 'dispatch-result'); r.placeholder = '交付结果：改了什么 / 交付了什么'; r.rows = 2; r.style.cssText = inputCss('resize:vertical;min-height:42px;');
    var t = el('textarea', 'dispatch-selftest'); t.placeholder = '自测：跑了什么，看到了什么结果'; t.rows = 2; t.style.cssText = inputCss('resize:vertical;min-height:42px;');
    box.appendChild(r); box.appendChild(t);
    var row = el('div', ''); row.style.cssText = 'display:flex;gap:6px;align-items:center;';
    var sub = makeBtn('提交验收', true, false); var cancel = makeBtn('取消', false, false);
    cancel.addEventListener('click', function () { box.remove(); });
    sub.addEventListener('click', function () {
      var rv = String(r.value || '').trim(), tv = String(t.value || '').trim();
      if (rv.length < 4 || tv.length < 4) { statusEl.textContent = '请写清交付结果和自测（各至少 4 个字）'; statusEl.style.color = '#e0793a'; return; }
      sub.disabled = true; sub.textContent = '提交中…';
      call({ action: 'complete', id: task.id, result: rv, test: tv }).then(function (res) {
        sub.disabled = false; sub.textContent = '提交验收';
        if (!res || !res.ok) { statusEl.textContent = '✗ ' + humanError(res); statusEl.style.color = '#e0793a'; return; }
        statusEl.textContent = '✓ ' + (res.message || '已提交，等待验收'); statusEl.style.color = '#3ecf8e'; loadBoard(true);
      });
    });
    row.appendChild(sub); row.appendChild(cancel); box.appendChild(row); item.appendChild(box);
  }
  function openReject(item, task, statusEl) {
    var old = item.querySelector('.dispatch-inline'); if (old) old.remove();
    var box = el('div', 'dispatch-inline'); box.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:6px;border:1px solid ' + C_BD + ';border-radius:6px;background:' + C_BG + ';';
    var head = el('div', '', '退回修改 · ' + task.id); head.style.cssText = 'font-weight:600;font-size:11px;';
    var r = el('textarea', 'dispatch-reject-reason'); r.placeholder = '写清哪里没通过、要怎么改'; r.rows = 2; r.style.cssText = inputCss('resize:vertical;min-height:42px;');
    var row = el('div', ''); row.style.cssText = 'display:flex;gap:6px;align-items:center;';
    var sub = makeBtn('确认退回', false, true); var cancel = makeBtn('取消', false, false);
    cancel.addEventListener('click', function () { box.remove(); });
    sub.addEventListener('click', function () {
      var rv = String(r.value || '').trim(); if (rv.length < 2) { statusEl.textContent = '请写清退回原因'; statusEl.style.color = '#e0793a'; return; }
      sub.disabled = true; sub.textContent = '退回中…';
      call({ action: 'reject', id: task.id, reason: rv }).then(function (res) {
        sub.disabled = false; sub.textContent = '确认退回';
        if (!res || !res.ok) { statusEl.textContent = '✗ ' + humanError(res); statusEl.style.color = '#e0793a'; return; }
        statusEl.textContent = '✓ 已退回并进入叫醒队列'; statusEl.style.color = '#3ecf8e'; loadBoard(true);
      });
    });
    row.appendChild(sub); row.appendChild(cancel); box.appendChild(head); box.appendChild(r); box.appendChild(row); item.appendChild(box);
  }

  function taskItem(task) {
    var st = taskState(task);
    var item = el('div', 'dispatch-item dispatch-item-' + st);
    item.style.cssText = 'border:1px solid ' + C_BD + ';border-left:3px solid ' + (ST_COLOR[st] || C_BD) + ';border-radius:6px;padding:6px 7px;display:flex;flex-direction:column;gap:3px;flex:0 0 auto;';
    var top = el('div', 'dispatch-item-top'); top.style.cssText = 'display:flex;gap:6px;align-items:baseline;flex-wrap:wrap;';
    var idEl = el('span', 'dispatch-id', String(task.id || '无编号')); idEl.style.cssText = 'font-family:monospace;font-size:10px;color:' + C_DIM + ';';
    var stEl = el('span', 'dispatch-state', ST_CN[st] || '其他'); stEl.style.cssText = 'font-size:10px;padding:0 5px;border-radius:8px;border:1px solid ' + (ST_COLOR[st] || C_BD) + ';color:' + (ST_COLOR[st] || C_TX) + ';white-space:nowrap;';
    var titleEl = el('span', 'dispatch-title-text', String(task.title || '（无标题）')); titleEl.style.cssText = 'font-weight:600;font-size:12px;flex:1 1 120px;min-width:0;word-break:break-word;';
    top.appendChild(idEl); top.appendChild(stEl); top.appendChild(titleEl); item.appendChild(top);

    var who = String(task.toLabel || ((task.to || '') + (task.toPanelName ? '·' + task.toPanelName : '')));
    var meta = el('div', 'dispatch-meta', '至 ' + who + ' · 叫醒：' + wakeText(task));
    meta.style.cssText = 'font-size:11px;color:' + C_DIM + ';';
    item.appendChild(meta);
    detail(item, '做什么', task.actionText || String(task.note || '').replace(/^做什么：/, ''));
    detail(item, '验收', task.dod || '');
    if (st === 'done' || st === 'cancel' || task.verified_at) {
      detail(item, '交付', task.result || '');
      if (task.selfTest) detail(item, '自测', typeof task.selfTest === 'string' ? task.selfTest : (task.selfTest.summary || ''), '#8fd9bb');
    }
    if (task.nudge_count) detail(item, '催办', '已催 ' + task.nudge_count + ' 次' + (task.reminders && task.reminders.length ? '，最近 ' + String(task.reminders[task.reminders.length - 1].at || '').slice(5, 16) : ''), C_DIM);
    if (task.verified_at) detail(item, '验收', '通过 · ' + String(task.verified_at).replace('T', ' ').slice(0, 16), '#3ecf8e');
    if (task.review && task.review.outcome === 'rejected' && task.review.reason) detail(item, '退回原因', task.review.reason, '#e0793a');
    if (task.attempts && task.attempts.length) detail(item, '返工', '已退回 ' + task.attempts.length + ' 次', C_DIM);

    if (st !== 'todo' && st !== 'doing' && st !== 'wait' && st !== 'block' && !(st === 'done' && !task.verified_at)) return item;

    var acts = el('div', 'dispatch-acts'); acts.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:1px;';
    var statusEl = el('div', 'dispatch-card-msg'); statusEl.style.cssText = 'font-size:11px;white-space:pre-wrap;color:' + C_TX + ';';
    item.appendChild(acts); item.appendChild(statusEl);

    function acceptResult(res, okText) {
      if (!res || !res.ok) { statusEl.textContent = '✗ ' + humanError(res); statusEl.style.color = '#e0793a'; return false; }
      var notes = Array.isArray(res.notices) ? res.notices.filter(Boolean) : [];
      statusEl.textContent = '✓ ' + okText + (notes.length ? ' · ' + notes.join('；') : ''); statusEl.style.color = '#3ecf8e'; loadBoard(true); return true;
    }

    if (st !== 'done') {
      var bNudge = makeBtn('催办', false, false);
      bNudge.addEventListener('click', function () {
        bNudge.disabled = true; bNudge.textContent = '入队中…';
        call({ action: 'nudge', id: task.id }).then(function (res) {
          bNudge.disabled = false; bNudge.textContent = '催办';
          if (!acceptResult(res, '催办已进入叫醒队列')) { /* 错误已显示在原卡操作区 */ }
        });
      });
      acts.appendChild(bNudge);

      if (st !== 'todo') {
        var sel2 = el('select', 'dispatch-reassign');
        sel2.style.cssText = 'padding:1px 4px;border-radius:6px;border:1px solid ' + C_BD + ';background:' + C_BG + ';color:' + C_TX + ';font-size:11px;height:22px;max-width:145px;';
        var o0 = document.createElement('option'); o0.value = ''; o0.textContent = '改派给…'; sel2.appendChild(o0);
        var others = actors.filter(function (a) { return String(a.actor) !== String(task.toActor || ''); });
        others.forEach(function (a) { var o = document.createElement('option'); o.value = actorKey(a); o.textContent = actorLabel(a); sel2.appendChild(o); });
        sel2.addEventListener('change', function () {
          var key = sel2.value; if (!key) return; var a = actors.filter(function (x) { return actorKey(x) === key; })[0]; if (!a) return;
          sel2.disabled = true; statusEl.textContent = '改派中…'; statusEl.style.color = C_TX;
          call({ action: 'reassign', id: task.id, to: a.sceneId, panel: a.panelId }).then(function (res) {
            sel2.disabled = false; sel2.value = '';
            acceptResult(res, '已改派给 ' + actorLabel(a) + '；原负责人收到收回通知，旧待发通知作废');
          });
        });
        acts.appendChild(sel2);

        var bDone = makeBtn('提交验收', true, false);
        bDone.addEventListener('click', function () { openComplete(item, task, statusEl); });
        acts.appendChild(bDone);
      }
    } else {
      var bOk = makeBtn('验收通过', true, false);
      bOk.addEventListener('click', function () {
        bOk.disabled = true; bOk.textContent = '验收中…';
        call({ action: 'verify', id: task.id }).then(function (res) { bOk.disabled = false; bOk.textContent = '验收通过'; acceptResult(res, '验收通过'); });
      });
      var bNo = makeBtn('退回修改', false, true);
      bNo.addEventListener('click', function () { openReject(item, task, statusEl); });
      acts.appendChild(bOk); acts.appendChild(bNo);
    }
    return item;
  }

  function buildBoard(json) {
    list.textContent = ''; boardErr = '';
    var all = (json && json.tasks) || [];
    var by = { todo: [], doing: [], wait: [], block: [], done: [], cancel: [], other: [] };
    all.forEach(function (x) { if (x) by[taskState(x)].push(x); });
    var pendingAccept = by.done.filter(function (x) { return !x.verified_at; });
    var accepted = by.done.filter(function (x) { return !!x.verified_at; });
    btitle.textContent = '看板 · 在办 ' + (by.todo.length + by.doing.length + by.wait.length + by.block.length) + ' · 待验收 ' + pendingAccept.length + ' · 阻塞 ' + by.block.length;
    var upd = String((json && (json.updated || json.mtime)) || '');
    if (!upd && boardMtime) { var dd = new Date(boardMtime * 1000); upd = String(dd.getHours()).padStart(2, '0') + ':' + String(dd.getMinutes()).padStart(2, '0'); }
    if (!upd) { var ts = all.map(function (x) { return String((x && (x.updated || x.created)) || ''); }).filter(Boolean).sort(); upd = ts.length ? ts[ts.length - 1] : ''; }
    var mtext = '数据来自 看板.json' + (upd ? ' · 最后更新 ' + upd : '') + ' · 共 ' + all.length + ' 条';
    if (!bmeta) { bmeta = el('div', 'dispatch-meta', mtext); bmeta.style.cssText = 'flex:0 0 auto;color:' + C_DIM + ';font-size:11px;padding:0 2px 2px;opacity:.85;'; if (bhead && bhead.parentNode) bhead.parentNode.insertBefore(bmeta, bhead.nextSibling); }
    else bmeta.textContent = mtext;
    if (!all.length) { list.appendChild(el('div', 'dispatch-empty', '看板里还没有任务')); return; }
    var liveN = by.todo.length + by.doing.length + by.wait.length + by.block.length + pendingAccept.length;
    if (!liveN) list.appendChild(el('div', 'dispatch-empty', '没有在办或待验收的卡'));
    ['doing', 'todo', 'wait', 'block'].forEach(function (st) {
      if (!by[st].length) return;
      var g = el('div', 'dispatch-group', ST_CN[st] + '（' + by[st].length + '）'); g.style.cssText = 'color:' + C_DIM + ';font-size:11px;padding:3px 2px 1px;';
      list.appendChild(g); by[st].forEach(function (t) { list.appendChild(taskItem(t)); });
    });
    if (pendingAccept.length) {
      var ga = el('div', 'dispatch-group', '待验收（' + pendingAccept.length + '）'); ga.style.cssText = 'color:#3ecf8e;font-size:11px;padding:3px 2px 1px;font-weight:600;';
      list.appendChild(ga); pendingAccept.forEach(function (t) { list.appendChild(taskItem(t)); });
    }
    var archN = accepted.length + by.cancel.length + by.other.length;
    if (!archN) return;
    var boxA = el('div', 'dispatch-arch'); boxA.style.cssText = 'flex:0 0 auto;border-top:1px solid rgba(128,128,128,.35);margin-top:2px;padding-top:4px;';
    var bodyA = el('div', ''); bodyA.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
    var hd = el('div', 'dispatch-group dispatch-arch-head', ''); hd.style.cssText = 'color:' + C_DIM + ';font-size:11px;padding:3px 2px;cursor:pointer;user-select:none;';
    function headTxt() { return '已验收 ' + accepted.length + ' · 已取消 ' + by.cancel.length + (by.other.length ? ' · 其他 ' + by.other.length : '') + '　' + (window.__dispatchArchOpen ? '收起 ▴' : '展开 ▾'); }
    hd.textContent = headTxt();
    hd.addEventListener('click', function () { window.__dispatchArchOpen = !window.__dispatchArchOpen; bodyA.style.display = window.__dispatchArchOpen ? 'flex' : 'none'; hd.textContent = headTxt(); });
    boxA.appendChild(hd); boxA.appendChild(bodyA); list.appendChild(boxA);
    // 延迟到 next tick 复制节点，避免在折叠头点击前就建出大量历史卡。
    function fillArch() {
      if (bodyA.childNodes.length) return;
      accepted.concat(by.cancel, by.other).forEach(function (t) { bodyA.appendChild(taskItem(t)); });
    }
    hd.addEventListener('click', fillArch);
    boxA.__fillArch = fillArch;
  }

  function loadBoard(force) {
    if (!BOARD_JSON) { boardErr = '拿不到场景记忆路径（app.paths.memRoot 为空）'; showBoardErr(); return Promise.resolve(); }
    if (!AP.file || !AP.file.read) { boardErr = '主进程没有文件读取接口'; showBoardErr(); return Promise.resolve(); }
    return Promise.resolve(AP.file.read(slash(BOARD_JSON))).then(function (r) {
      if (!r || !r.ok) { boardErr = (r && r.err) || '未知错误'; showBoardErr(); return; }
      if (r.mtime) boardMtime = Number(r.mtime) || 0;
      var sig = String(r.mtime || '') + ':' + String(r.size || '');
      if (!force && sig === boardSig && list.childNodes.length) return;
      boardSig = sig;
      var json = null;
      try { json = JSON.parse(String(r.text || '{}')); } catch (ex) { boardErr = 'JSON 解析失败：' + ((ex && ex.message) || ex); showBoardErr(); return; }
      buildBoard(json);
    }, function (ex) { boardErr = String((ex && ex.message) || ex || '读失败'); showBoardErr(); });
  }

  btn.addEventListener('click', function () {
    var a = selectedActor();
    if (!a) { say('请选择接单角色', '#e0793a'); return; }
    var title = String(inpTitle.value || '').trim(), what = String(ta.value || '').trim(), accept = String(taAccept.value || '').trim();
    if (title.length < 2 || what.length < 2 || accept.length < 2) { say('标题、做什么、验收都要写清（各至少 2 个字）', '#e0793a'); return; }
    btn.disabled = true; btn.textContent = '派单中…'; say('正在写入看板并排队叫醒…');
    call({ action: 'dispatch', to: a.sceneId, panel: a.panelId, title: title, what: what, accept: accept, wake: !!cbWake.checked }).then(function (res) {
      btn.disabled = false; btn.textContent = '派单';
      if (!res || !res.ok) { say('✗ ' + humanError(res), '#e0793a'); loadBoard(true); return; }
      var card = res.card || {}; var notes = Array.isArray(res.notices) ? res.notices.filter(Boolean) : [];
      say('✓ 已派给 ' + actorLabel(a) + '（' + (card.id || '新卡') + '）' + (cbWake.checked ? '，叫醒已排队' : '，仅进看板') + (notes.length ? '\n' + notes.join('；') : ''), '#3ecf8e');
      inpTitle.value = ''; ta.value = ''; taAccept.value = '';
      loadBoard(true);
    });
  });
  rb.addEventListener('click', function () { loadBoard(true); loadActors(); });

  if (window.__dispatchBoardTimer) { clearInterval(window.__dispatchBoardTimer); window.__dispatchBoardTimer = null; }
  window.__dispatchBoardTimer = setInterval(function () { if (!document.hidden) loadBoard(false); }, 3000);
  loadActors().then(function () { loadBoard(true); });

  return function () {
    if (window.__dispatchBoardTimer) { clearInterval(window.__dispatchBoardTimer); window.__dispatchBoardTimer = null; }
    if (rptTimer) { clearInterval(rptTimer); rptTimer = null; }
    try { if (stEl && stEl.parentNode) stEl.parentNode.removeChild(stEl); } catch (e) { /* 已移除 */ }
  };
};

renderers['decision'] = function (body, meta) {
  var AP = window.app || {};
  var MEM = (AP.paths && AP.paths.memRoot) || '';
  var BOARD = MEM ? (MEM + '\\_共享记忆\\看板.json') : '';
  var C_BD = 'var(--border)';
  var C_TX = 'var(--text)';
  var C_DIM = 'var(--text-dim)';

  body.classList.add('dc-body');
  var wrap = el('div', 'dc-wrap');
  body.appendChild(wrap);

  var statusEl = el('div', 'dc-status', '读看板…');
  wrap.appendChild(statusEl);
  var hintEl = el('div', 'dc-hint', '拍板 批准/驳回、验收 通过/退回 = 面板直接写 看板.json（走 看板.mjs）。');
  wrap.appendChild(hintEl);

  // ---- 今日战报（T-20261211-167 外核）：数据只走唯一来源 node 工具\\看板.mjs 战报 --json ----
  //   只读：不写卡、不写 看板.json；空数据也要出「0 与 今日无数据」，不许白屏。
  //   刷新 ≥60s 或手动；不自己读 看板.json 重算口径（口径只有 看板.mjs 一份）。
  var repEl = el('div', 'dc-rep');
  repEl.textContent = '今日战报：取数中…';
  wrap.appendChild(repEl);
  var repTimer = null, repBusy = false;

  var cols = el('div', 'dc-cols');
  wrap.appendChild(cols);
  var sec2 = el('div', 'dc-sec');
  wrap.appendChild(sec2);
  var sec3 = el('div', 'dc-sec');
  wrap.appendChild(sec3);

  var data = null, boardSig = '', lastOkAt = 0, lastErr = '', timer = null, openQ = false, openA = false;

  function slash(p) { return String(p || '').replace(/\\/g, '/'); }
  function clockOf(ms) { var d = new Date(ms); function p2(n) { return (n < 10 ? '0' : '') + n; } return p2(d.getHours()) + ':' + p2(d.getMinutes()); }
  function minsFrom(s) { var t = Date.parse(String(s || '').replace(/-/g, '/')); return isNaN(t) ? -1 : Math.max(0, Math.round((Date.now() - t) / 60000)); }
  function spanOf(m) { if (!(m >= 0)) return ''; if (m < 60) return m + ' 分'; if (m < 1440) return Math.floor(m / 60) + ' 时 ' + (m % 60) + ' 分'; return Math.floor(m / 1440) + ' 天'; }
  function agoOf(ms) { var s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? (s + 's 前') : (Math.floor(s / 60) + 'm 前'); }
  function st(t) {
    var s = String((t && (t.state || t.status)) || '').toLowerCase().trim();
    if (s === 'cancel' || s === 'cancelled' || s === 'canceled') return 'cancel';
    if (s === 'done' || s === 'todo' || s === 'doing' || s === 'wait' || s === 'block') return s;
    return 'other';
  }
  function todayStr() { var d = new Date(); function p2(n) { return (n < 10 ? '0' : '') + n; } return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }

  // 等我三列（契约 §二 第一层）：要我拍板 / 要我验收 / 出事了
  function needOf(t) {
    var s = st(t);
    if (s === 'todo' && String(t.ack || '') === '需要') return 'decide';
    // 2026-12-10（工作台内核复核）：验收过的 done 不进「要我验收」，与 `看板.mjs 决策台 --json`（!verified_at）保持一致
    if (s === 'done' && !t.verified_at) return 'review';
    if (s === 'block') return 'broken';
    if (s === 'doing' && minsFrom(t.updated || t.claimed_at) >= 4320) return 'broken';   // doing 超 3 天没动
    return '';
  }
  function needCounts() {
    var c = { decide: [], review: [], broken: [] };
    ((data && data.tasks) || []).forEach(function (t) { var k = needOf(t); if (k && c[k]) c[k].push(t); });
    return c;
  }

  // 2026-12-10（内核）：之前按钮全是 disabled 占位（等命令给写接口）；命令的 看板.mjs 已有「验收」，这里补「退回」。
  function dcBtn(text, note, onAct) {
    var b = el('button', 'dc-btn', text);
    b.type = 'button';
    if (onAct) { b.title = note || ''; b.classList.add('dc-btn-live'); b.addEventListener('click', function (ev) { ev.stopPropagation(); onAct(); }); }
    else { b.disabled = true; b.title = note || '待命令提供接口'; }
    return b;
  }
  // 2026-12-11（宿主报「按钮按了没效果」）：两个真毛病——
  //   ①「通过/批准/驳回」调 看板.mjs 时**没带 --by**，而 看板.mjs 自 T-151 起不再兜底成「命令」，
  //     于是 needWho() 直接 exit 1（✗ 不知道该记谁…），卡自然一动不动；退回没这毛病（它不要求署名）。
  //   ②结果只写进顶部 hint 一行，而 paintStatus() 每 3 秒覆盖它 ⇒ 报错 3 秒内自己消失，看着像「没反应」。
  // 现在：--by 由调用方给（验收/退回=派单人，拍板=宿主）；结果钉 30 秒不被打断；失败还在卡上留一行。
  var stickyMsg = '', stickyAt = 0;
  // 2026-12-11：卡片上的动作结果要活过重绘（load(true) 会把整列卡片重建），存这里，cardMini 再贴回去
  var cardNotes = {};
  function dcSay(txt, sticky) {
    hintEl.textContent = txt;
    if (sticky) { stickyMsg = txt; stickyAt = Date.now(); }
  }
  // 2026-12-11 20:5x（宿主报「决策台按钮按了没效果」，外核修）：
  //   实测根因不是按钮没接线——按钮确实发了命令；是 看板.mjs 的目录锁被占（多场景同时写 / 上个进程被杀没释放），
  //   看板.mjs 等 8 秒后 exit 3 打「✗ 看板被占用超过 8 秒（可能有别的场景正在写），稍后重试」，
  //   而面板只把这句话写进顶部 hint（滚动后在一屏外），人看着就是「按了没反应」。
  //   所以：①「被占用」自动退避重试 3 次（只在 exit 3 时重试——那时一个字都没写，重试安全）；
  //        ②进度与结果**钉在这张卡片上**，不再依赖顶部提示；③成功/失败都把按钮恢复，失败留在卡上写原因。
  function dcPush(id, verb, note, extra, by, cardEl) {
    var AP2 = window.app || {};
    var btns = cardEl ? Array.prototype.slice.call(cardEl.querySelectorAll('button.dc-btn-live')) : [];
    if (!AP2.film || !AP2.film.run) { dcSay('✗ 主进程还是旧的（没有 app.film.run）——重启一次工作台才能点', true); return; }
    var args = [verb, '--id', id, '--note', note].concat(extra || []);
    if (by) args = args.concat(['--by', by]);
    var msg = cardEl ? cardEl.querySelector('.dc-card-msg') : null;
    if (!msg && cardEl) { msg = el('div', 'dc-card-msg'); cardEl.appendChild(msg); }
    function say(txt, bad) {
      if (msg) { msg.textContent = txt; msg.className = 'dc-card-msg' + (bad ? ' dc-card-msg-bad' : ''); }
      cardNotes[id] = { txt: txt, bad: !!bad, at: Date.now() };
      dcSay(txt, true);
    }
    function lockIt() { btns.forEach(function (b) { b.disabled = true; b.classList.add('dc-btn-run'); }); }
    function unlockIt() { btns.forEach(function (b) { b.disabled = false; b.classList.remove('dc-btn-run'); }); }
    var TRIES = 3, n = 0;
    lockIt();
    function attempt() {
      n++;
      say('跑着呢…「' + verb + '」' + (n > 1 ? '（第 ' + n + '/' + TRIES + ' 次）' : ''), false);
      return AP2.film.run('看板', args).then(function (r) {
        var txt = String(((r && r.out) || '') + ((r && r.err) || '')).trim();
        var ok = !!(r && r.ok);
        var busy = !ok && /被占用超过|稍后重试/.test(txt);   // exit 3：锁没拿到，盘上什么都没动
        if (busy && n < TRIES) {
          say('看板正忙（别的场景正在写），' + (n + 1) + ' 秒后自动重试（第 ' + (n + 1) + '/' + TRIES + ' 次）', true);
          return new Promise(function (res) { setTimeout(res, 1000 + n * 600); }).then(attempt);
        }
        if (ok) say('✓ 已' + verb + '：' + (txt.split('\n')[0] || id).slice(0, 120), false);
        else say('✗ ' + verb + ' 没成功：' + (txt.slice(0, 160) || '看板.mjs 没输出'), true);
        unlockIt();
        load(true);
      }).catch(function (ex) {
        var t2 = String((ex && ex.message) || ex);
        if (n < TRIES) {
          say('调用出错，' + (n + 1) + ' 秒后重试：' + t2.slice(0, 60), true);
          return new Promise(function (res) { setTimeout(res, 1000 + n * 600); }).then(attempt);
        }
        say('✗ 调用出错：' + t2.slice(0, 160), true);
        unlockIt();
      });
    }
    attempt();
  }
  // 2026-12-10（内核）：验收卡不摆文件名——从回执 note 里抠「改了什么」一句，人话摘要
  function summaryOf(t) {
    var note = String((t && t.note) || '');
    var m2 = note.match(/改了什么[：:]\s*([^\n]+)/);
    var s = m2 ? m2[1] : (note.split('\n').filter(function (x) { return x.trim() && !/^[-*#]/.test(x.trim()); })[0] || '');
    s = s.replace(/^[-*\s]+/, '').replace(/`/g, '').trim();
    if (s.length > 64) s = s.slice(0, 62) + '…';
    if (!s && t && t.artifacts && t.artifacts.length) s = '改了 ' + t.artifacts.length + ' 个文件';
    return s || '（回执没写做了啥）';
  }
  function cardMini(t, kind) {
    var c = el('div', 'dc-card');
    var top = el('div', 'dc-card-top');
    top.appendChild(el('span', 'dc-card-id', String(t.id || '').replace('T-20261210-', 'T-')));
    var tt = el('span', 'dc-card-t', String(t.title || '(无标题)'));
    tt.title = String(t.title || '');
    top.appendChild(tt);
    c.appendChild(top);
    var m = el('div', 'dc-card-meta');
    if (kind === 'decide') m.textContent = '等 ' + spanOf(minsFrom(t.created || t.updated)) + ' · ack=需要';
    else if (kind === 'review') { m.classList.add('dc-wrap'); m.textContent = '做了：' + summaryOf(t); }
    else m.textContent = '原因：' + (t.state === 'block' ? (String(t.note || '').split('\n')[0] || '阻塞未写原因') : ('doing 已 ' + spanOf(minsFrom(t.updated || t.claimed_at)) + ' 没动'));
    c.appendChild(m);
    // 2026-12-10：谁发给谁（宿主要看来源）
    var fr = el('div', 'dc-card-from', (t.from || '?') + ' → ' + (t.to || '?') + (t.by ? ' · 署名 ' + t.by : ''));
    c.appendChild(fr);
    var det = el('div', 'dc-card-det');
    var n2 = String(t.note || '');
    var how2 = (n2.match(/怎么验的[：:]\s*([^\n]+)/) || [])[1] || '';
    det.textContent = [
      '做了：' + summaryOf(t),
      how2 ? ('怎么验：' + how2.slice(0, 120)) : '',
      t.dod ? ('DoD：' + String(t.dod).slice(0, 120)) : '',
      t.to ? ('负责：' + t.to + (t.toPanelName ? '·' + t.toPanelName : '')) : '',
    ].filter(Boolean).join('\n');
    det.style.display = 'none';
    c.appendChild(det);
    top.style.cursor = 'pointer';
    top.addEventListener('click', function () { det.style.display = det.style.display === 'none' ? 'block' : 'none'; });
    var acts = el('div', 'dc-card-acts');
    // 署名（T-151 之后 看板.mjs 不再猜场景）：验收/退回 记在**派单人**名下（谁派的谁验收），拍板记「宿主」。
    var vBy = String(t.from || t.to || '工作台');
    if (kind === 'decide') {
      acts.appendChild(dcBtn('批准', '批准这张卡（ack 清掉，照常开工）', function () { dcPush(t.id, '拍板', '面板批准', ['--准'], '宿主', c); }));
      acts.appendChild(dcBtn('驳回', '驳回这张卡（→ 取消）', function () { dcPush(t.id, '拍板', '面板驳回', ['--驳'], '宿主', c); }));
    } else if (kind === 'review') {
      acts.appendChild(dcBtn('通过', '验收这张卡（写 看板.json）', function () { dcPush(t.id, '验收', '面板通过', [], vBy, c); }));
      acts.appendChild(dcBtn('退回', '退回返工（done→doing）', function () { dcPush(t.id, '退回', '验收不通过，请返工', [], vBy, c); }));
    } else { acts.appendChild(el('span', 'dc-card-meta', '重派走派单台')); }
    acts.appendChild(dcBtn('看详情', '', function () { det.style.display = det.style.display === 'none' ? 'block' : 'none'; }));
    c.appendChild(acts);
    var cn = cardNotes[t.id];
    if (cn && Date.now() - cn.at < 120000) c.appendChild(el('div', 'dc-card-msg' + (cn.bad ? ' dc-card-msg-bad' : ''), cn.txt));
    return c;
  }

  function paintStatus() {
    var n = ((data && data.tasks) || []).length;
    var today = todayStr();
    var adv = ((data && data.tasks) || []).filter(function (t) { return st(t) === 'done' && String(t.updated || '').slice(0, 10) === today; }).length;
    var nc = needCounts();
    var head = '看板.json · ' + (lastErr ? ('不可读：' + lastErr + (lastOkAt ? '（最后成功 ' + clockOf(lastOkAt) + '）' : '')) : ('更新于 ' + (lastOkAt ? agoOf(lastOkAt) : '—'))) +
      ' · 今日推进 ' + adv + ' · 共 ' + n + ' 张';
    statusEl.textContent = head;
    statusEl.classList.toggle('dc-bad', !!lastErr);
    hintEl.textContent = (stickyMsg && Date.now() - stickyAt < 30000) ? stickyMsg : ('拍板 批准/驳回、验收 通过/退回 都直连 看板.mjs（面板写库，不用再等谁给接口）。　要我 ' +
      (nc.decide.length + nc.review.length) + ' · 出事 ' + nc.broken.length);
  }

  function paintCols() {
    cols.textContent = '';
    var nc = needCounts();
    var DEF = [
      { k: 'decide', t: '要我拍板', cls: 'dc-decide' },
      { k: 'review', t: '要我验收', cls: 'dc-review' },
      { k: 'broken', t: '出事了', cls: 'dc-broken' }
    ];
    DEF.forEach(function (d) {
      var arr = nc[d.k];
      var col = el('div', 'dc-col ' + d.cls);
      var h = el('div', 'dc-col-head', d.t + '（' + arr.length + '）');
      col.appendChild(h);
      if (!arr.length) col.appendChild(el('div', 'dc-empty', '今天没有需要你的'));
      else {
        arr.slice(0, 5).forEach(function (t) { col.appendChild(cardMini(t, d.k)); });
        if (arr.length > 5) col.appendChild(el('div', 'dc-more', '还有 ' + (arr.length - 5) + ' 张（去派单台看全部）'));
      }
      cols.appendChild(col);
    });
  }

  function paintLayer2() {
    sec2.textContent = '';
    var head = el('div', 'dc-sec-head');
    var live = ((data && data.tasks) || []).filter(function (t) { var s = st(t); return s === 'todo' || s === 'doing' || s === 'block'; });
    head.textContent = '场景队列 · 活卡 ' + live.length + ' 张　' + (openQ ? '收起 ▴' : '展开 ▾');
    head.addEventListener('click', function () { openQ = !openQ; paintLayer2(); });
    sec2.appendChild(head);
    if (!openQ) return;
    var by = {};
    live.forEach(function (t) { var k = String(t.to || '(没写场景)'); (by[k] = by[k] || []).push(t); });
    var keys = Object.keys(by).sort(function (a, b) { return by[b].length - by[a].length; });
    if (!keys.length) { sec2.appendChild(el('div', 'dc-empty', '没有活卡')); return; }
    keys.forEach(function (k) {
      var arr = by[k];
      var doingN = arr.filter(function (t) { return st(t) === 'doing'; }).length;
      var g = el('div', 'dc-grp' + (doingN >= 2 ? ' dc-warn' : ''));
      var gh = el('div', 'dc-grp-head', k + ' · ' + arr.length + ' 张' + (doingN >= 2 ? ('（进行 ' + doingN + '，先收口）') : ''));
      g.appendChild(gh);
      arr.forEach(function (t) {
        var row = el('div', 'dc-row');
        row.appendChild(el('span', 'dc-row-st', { todo: '待办', doing: '进行', block: '阻塞' }[st(t)] || st(t)));
        var tt = el('span', 'dc-row-t', String(t.title || '(无标题)'));
        tt.title = String(t.title || '');
        row.appendChild(tt);
        var m = minsFrom(t.claimed_at || t.created);
        row.appendChild(el('span', 'dc-row-m', (t.by || '未署名') + (m >= 0 ? ' · ' + spanOf(m) : '')));
        g.appendChild(row);
      });
      sec2.appendChild(g);
    });
  }

  function paintLayer3() {
    sec3.textContent = '';
    var all = (data && data.tasks) || [];
    var done = all.filter(function (t) { return st(t) === 'done'; }).length;
    var canc = all.filter(function (t) { return st(t) === 'cancel'; }).length;
    var head = el('div', 'dc-sec-head');
    head.textContent = '档案 · 已完成 ' + done + ' · 已取消 ' + canc + '　' + (openA ? '收起 ▴' : '展开 ▾');
    head.addEventListener('click', function () { openA = !openA; paintLayer3(); });
    sec3.appendChild(head);
    if (!openA) return;
    var arch = all.filter(function (t) { var s = st(t); return s === 'done' || s === 'cancel' || s === 'other'; })
      .sort(function (a, b) { return String(b.updated || '').localeCompare(String(a.updated || '')); });
    if (!arch.length) { sec3.appendChild(el('div', 'dc-empty', '档案空')); return; }
    arch.slice(0, 40).forEach(function (t) {
      var row = el('div', 'dc-row');
      row.appendChild(el('span', 'dc-row-st', st(t) === 'done' ? '已完成' : (st(t) === 'cancel' ? '已取消' : '其他')));
      var tt = el('span', 'dc-row-t', String(t.title || '(无标题)'));
      tt.title = String(t.title || '');
      row.appendChild(tt);
      row.appendChild(el('span', 'dc-row-m', String(t.updated || '').slice(5, 16)));
      sec3.appendChild(row);
    });
    sec3.appendChild(el('div', 'dc-more', '超 24h 的由 看板.mjs 归档 搬进 归档\\看板-YYYY-MM.md，不进本面板'));
  }

  // T-20261211-167：今日战报。唯一数据源 = 看板.mjs 战报 --json；本函数只渲染，不做统计。
  function repNum(n) { return (n === 0 || n) ? String(n) : '0'; }
  function paintReport() {
    var AP3 = window.app || {};
    if (!AP3.film || !AP3.film.run) { repEl.className = 'dc-rep dc-rep-bad'; repEl.textContent = '今日战报：主进程太旧（没有 app.film.run），重启工作台后再看'; return; }
    if (repBusy) return;
    repBusy = true;
    Promise.resolve(AP3.film.run('看板', ['战报', '--json'])).then(function (r) {
      repBusy = false;
      var txt = String((r && r.out) || '').trim();
      if (!r || !r.ok || !txt) { repEl.className = 'dc-rep dc-rep-bad'; repEl.textContent = '今日战报：取数失败（' + String((r && r.err) || '无输出').slice(0, 120) + '）'; return; }
      var d;
      try { d = JSON.parse(txt); } catch (e) { repEl.className = 'dc-rep dc-rep-bad'; repEl.textContent = '今日战报：返回不是 JSON（' + txt.slice(0, 80) + '）'; return; }
      paintReportDom(d);
    }, function (ex) {
      repBusy = false;
      repEl.className = 'dc-rep dc-rep-bad';
      repEl.textContent = '今日战报：✗ ' + String((ex && ex.message) || ex).slice(0, 120);
    });
  }
  function paintReportDom(d) {
    var rank = d.rank || [], rework = d.rework || [], live = d.live || {};
    var empty = !Number(d.created) && !Number(d.done) && !Number(d.cancel) && !rank.length && !Number(d.fired) && !rework.length;
    repEl.className = 'dc-rep' + (empty ? ' dc-rep-empty' : '');
    repEl.textContent = '';
    var hd = el('div', 'dc-rep-hd');
    hd.appendChild(el('span', 'dc-rep-t', '今日战报 ' + String(d.day || todayStr())));
    var rf = el('button', 'dc-rep-rf', '刷新');
    rf.type = 'button'; rf.title = '重跑 看板.mjs 战报 --json（只读，不动卡）';
    rf.addEventListener('click', function (ev) { ev.stopPropagation(); paintReport(); });
    hd.appendChild(rf);
    repEl.appendChild(hd);
    var tri = el('div', 'dc-rep-tri');
    [['建', d.created], ['完成', d.done], ['取消', d.cancel]].forEach(function (p) {
      var cell = el('div', 'dc-rep-cell');
      cell.appendChild(el('b', '', repNum(p[1])));
      cell.appendChild(el('span', '', p[0]));
      tri.appendChild(cell);
    });
    repEl.appendChild(tri);
    if (empty) { repEl.appendChild(el('div', 'dc-rep-line', '今日无数据')); return; }
    var l1 = el('div', 'dc-rep-line');
    l1.appendChild(el('span', '', '完成排名：'));
    if (rank.length) {
      rank.forEach(function (x, i) {
        if (i) l1.appendChild(el('span', 'dc-rep-sep', ' · '));
        l1.appendChild(el('b', '', String(x.scene || '(未填)')));
        l1.appendChild(el('span', 'dc-rep-sep', ' '));
        l1.appendChild(el('b', '', repNum(x.done)));
      });
    } else l1.appendChild(el('span', '', '无'));
    repEl.appendChild(l1);
    var l2 = el('div', 'dc-rep-line');
    l2.appendChild(el('span', '', '在办：'));
    l2.appendChild(el('b', '', 'doing ' + repNum(live.doing)));
    l2.appendChild(el('span', 'dc-rep-sep', ' · '));
    l2.appendChild(el('b', '', 'wait ' + repNum(live.wait)));
    l2.appendChild(el('span', 'dc-rep-sep', ' · '));
    l2.appendChild(el('b', '', 'block ' + repNum(live.block)));
    repEl.appendChild(l2);
    var l3 = el('div', 'dc-rep-line');
    l3.appendChild(el('span', '', '今日触发 '));
    l3.appendChild(el('b', '', repNum(d.fired)));
    l3.appendChild(el('span', '', ' 次'));
    if (Number(d.failed)) { l3.appendChild(el('span', '', '（失败 ')); l3.appendChild(el('b', '', repNum(d.failed))); l3.appendChild(el('span', '', '）')); }
    repEl.appendChild(l3);
    var l4 = el('div', 'dc-rep-line');
    l4.appendChild(el('span', '', '返工 '));
    l4.appendChild(el('b', '', repNum(rework.length)));
    l4.appendChild(el('span', '', ' 张'));
    if (rework.length) { l4.appendChild(el('span', '', '：')); l4.appendChild(el('span', 'dc-rep-ids', rework.join('、'))); }
    repEl.appendChild(l4);
  }

  function paintAll() { paintStatus(); paintCols(); paintLayer2(); paintLayer3(); }

  function load(force) {
    if (!BOARD || !AP.file || !AP.file.read) { lastErr = '没有 app.file.read（主进程太旧）'; paintStatus(); return; }
    Promise.resolve(AP.file.read(slash(BOARD))).then(function (r) {
      if (!r || !r.ok) { lastErr = String((r && r.err) || '读不到'); paintStatus(); return; }
      var sig = String(r.mtime || '') + ':' + String(r.size || '');
      lastOkAt = (Number(r.mtime) || 0) * 1000 || Date.now();
      if (!force && sig === boardSig && data) { paintStatus(); return; }   // 没变 → 只刷状态行的"N 秒前"
      boardSig = sig;
      try { data = JSON.parse(String(r.text || '{}')); } catch (ex) { lastErr = 'JSON 解析失败：' + ((ex && ex.message) || ex); paintStatus(); return; }
      lastErr = '';
      paintAll();
    }, function (ex) { lastErr = String((ex && ex.message) || ex || '读失败'); paintStatus(); });
  }

  paintStatus();
  load(true);
  paintReport();
  timer = setInterval(function () { if (!document.hidden) { paintStatus(); load(false); } }, 3000);
  repTimer = setInterval(function () { if (!document.hidden) paintReport(); }, 60000);   // T-167 ⑤：战报 ≥60s 刷一次

  // 面板卸载：清轮询（check-gui 要求有 setInterval 就必须 return cleanup）
  return function () { if (timer) { clearInterval(timer); timer = null; } if (repTimer) { clearInterval(repTimer); repTimer = null; } };
};

window.APP_RENDERERS = renderers;

// ============ 左上角品牌区：悬停显示版本信息卡 ============
// ★版本契约★：本壳是围绕引擎的"内部实现"做的（DOM 属性 / localStorage 键 / 会话行结构…见项目信息 §18），
// 上游一改这些，壳不会崩但会**静默降级**（面板藏不住侧栏、钉会话失效、状态小字乱报）。
// 所以这里记一份"已验证过的引擎版本"：引擎版号与它不一致 → 品牌区小点变琥珀色 + 悬停卡里明确写出，
// 并在 console 留一行提示。**只提示、不阻塞启动**（升级后功能多数仍然可用，不该把人挡在门外）。
var ADAPTED_ENGINE = '0.2.1-rc.3';   // 2026-10-26 升到 0.2.1-rc.3（HEAD 22ddee3792；engine-after 8 锚点全在 + 面板/钉会话/藏列实测通过）
var engineMismatch = '';
// 为什么放在这个文件（而不是 renderer.js）：renderers.js 是**可热更新**的（标题栏 ⟳ 会重新执行它），
// 把"品牌区装饰 + 版本卡"放这里，改完点 ⟳ 就生效，不用重启 GUI。
// 幂等：index.html 里已有 .brand-tip 就用现成的；没有就建一个（这样旧 index.html 也能有版本卡）。
// 数据：优先走主进程 app:version（preload 的 app.getVersion，含 引擎/GUI/Electron/Chromium/Node 版本）；
// 若主进程还没重启（没有这个接口）→ 先用 navigator.userAgent 能拿到的信息，并提示重启后显示引擎版本，
// 之后 30 秒内每 3 秒重试一次（用户中途重启了也能自动补全，不用再点 ⟳）。
var brandTipRetry = null;
function decorateBrand() {
  try {
    const brand = document.querySelector('.brand');
    if (!brand) return;
    let tip = document.getElementById('brand-tip');
    if (!tip) {
      tip = document.createElement('span');
      tip.id = 'brand-tip';
      tip.className = 'brand-tip';
      tip.setAttribute('role', 'tooltip');
      tip.innerHTML =
        '<span class="brand-tip-line brand-tip-title">DSH 引擎 <b id="ver-engine">—</b></span>' +
        '<span class="brand-tip-line">工作台 GUI <b id="ver-gui">—</b></span>' +
        '<span class="brand-tip-line" id="ver-runtime">运行时 —</span>' +
        '<span class="brand-tip-line brand-tip-dim" id="ver-dir">引擎目录 —</span>';
      brand.appendChild(tip);
    }
    const set = (id, text) => { const el = document.getElementById(id); if (el && text) el.textContent = text; };
    const ua = String(navigator.userAgent || '');
    const electron = (ua.match(/Electron\/([\d.]+)/) || [])[1];
    const chrome = (ua.match(/Chrome\/([\d.]+)/) || [])[1];
    const fill = (v) => {
      if (!v || !(v.engine || v.cli || v.gui || v.electron)) return false;
      const vv = (x) => (x ? 'v' + x : '（未知）');
      set('ver-engine', vv(v.engine || v.cli));
      set('ver-gui', vv(v.gui || v.app));
      const rt = [];
      if (v.electron) rt.push('Electron ' + v.electron);
      if (v.chrome) rt.push('Chromium ' + v.chrome);
      if (v.node) rt.push('Node ' + v.node);
      set('ver-runtime', rt.join(' · ') || '运行时（未知）');
      let dir = '引擎目录 ' + (v.engineDir || '（未知）');
      // 引擎与 CLI 版本不一致 = "看起来正常其实错配"，直接标出来
      if (v.engine && v.cli && v.engine !== v.cli) dir += ' ⚠ CLI ' + v.cli;
      set('ver-dir', dir);
      // ★版本契约核对★：引擎换了版本 → 明确写出来（不阻塞，只提示 + 变琥珀色）
      if (v.engine && ADAPTED_ENGINE && v.engine !== ADAPTED_ENGINE) {
        engineMismatch = v.engine;
        set('ver-runtime', (rt.join(' · ') || '运行时') + '\n⚠ 本壳适配的是 v' + ADAPTED_ENGINE + '，引擎已是 v' + v.engine +
          '：若面板藏不住侧栏 / 切不到会话，先跑 node scripts\\engine-after.mjs 核对上游实现');
        try { highlightEngineMismatch(true); } catch (e) { /* ignore */ }
        try { console.warn('[工作台] 引擎版本 ' + v.engine + ' ≠ 本壳适配版本 ' + ADAPTED_ENGINE + '，请跑 node scripts/engine-after.mjs 核对'); } catch (e) { /* ignore */ }
      } else {
        engineMismatch = '';
        try { highlightEngineMismatch(false); } catch (e) { /* ignore */ }
      }
      return true;
    };
    const tryFetch = () => {
      try {
        if (!window.app || typeof window.app.getVersion !== 'function') return false;
        window.app.getVersion().then(fill).catch(function () { });
        return true;
      } catch (e) { return false; }
    };
    if (!tryFetch()) {
      const rt = [];
      if (electron) rt.push('Electron ' + electron);
      if (chrome) rt.push('Chromium ' + chrome);
      set('ver-runtime', rt.join(' · ') || '运行时（未知）');
      set('ver-engine', '重启 GUI 后显示');
      set('ver-dir', '版本接口需重启一次 GUI（app:version）');
      // 有界重试（最多 10 次，每次 3 秒）：用户中途重启了 GUI 也能自动补上，不用再点 ⟳。
      // 用 setTimeout 递归而不是 setInterval：这是"启动期一次性补偿"，不是常驻定时器，
      // 也不会被 check-gui 的"渲染器定时器必须有 cleanup"规则误判（它不是面板定时器）。
      if (!brandTipRetry) {
        let n = 0;
        const retry = () => {
          if (tryFetch() || ++n > 10) { brandTipRetry = null; return; }
          brandTipRetry = setTimeout(retry, 3000);
        };
        brandTipRetry = setTimeout(retry, 3000);
      }
    }
  } catch (e) { /* 品牌区装饰失败绝不能影响工作台启动 */ }
}

// ===== 顶栏「网页版 AI」：五个官方小图标 + 点开的浮动窗口（2026-09-20 第四波 / 第五波补 DeepSeek）=====
// 把这四个网页版内置到 gui 窗口最顶上，工作台品牌字段后面，用一个个官方小图标
// 显示，点击就可以出来一个窗口，保证快速响应」。
//
// ★为什么整段都在这里、一行 index.html 都不改★
//   1) index.html 是外壳，改它要**重启 GUI**；本文件点「⟳」就重新执行 ⇒ 加顶栏元素必须放这儿；
//   2) 图标必须是**官方**的：`scripts\fetch-webai-icons.mjs` 从各家官网抓 favicon 落到
//      `renderer\assets\webai\`（不是手画 SVG），抓不到时按钮退回"名字首字"，不会出现破图；
//   3) ★快★ = **预热**：启动后错峰把网页各建一个 <webview> 先加载好（不显示），
//      点图标只是"把已经加载好的窗口挪出来" ⇒ 打开是瞬时的，不是每次重新联网。
//      代价是每个预热过的页面各占一份常驻内存；不想要就在各自窗口的工具栏里点「⏏ 释放」
//      （下次点开重新加载）。站点表里标了 `noWarm` 的站不进预热队列 —— 点开时才加载。
//
// 宿主侧没有任何配套改动（不开新 BrowserWindow、不加新 IPC）：webview 的 partition 不需要主进程
// 白名单，登录态默认落在各自的 `persist:webai-<key>` 分区里，互不串味、也不会污染对话那条链路。
// ★唯一的例外是 deepseek★：它在站点表里显式写了 `partition`，**和自我复盘场景左下角那个 DeepSeek
//   面板共用同一个分区**（`persist:embed-sr-site-bl`；embed 面板的分区规则 = `persist:embed-<面板id>`，
//   见本文件 renderers.embed）⇒ 两边同一份 cookie、同一个登录态，「联通」不是两套各登一次。
// ⚠ 已知限制（主进程的既有策略，不是本功能的 bug）：这几个站点里 `window.open` 弹出来的
//   第三方登录小窗会被统一丢给系统默认浏览器（main.js 的 setWindowOpenHandler）⇒ 扫码/授权类
//   登录建议直接在系统浏览器里登完，本窗口用账号密码登录没问题。
// 站点表字段：key/name/icon/fallback/url 必填；另有两个可选开关 ——
//   partition：覆盖默认的 `persist:webai-<key>`（**只在"要跟别的面板共用登录态"时才写**）；
//   noWarm   ：不参加启动预热（点开时才建 webview，省一份常驻 guest 内存）；
//   userAgent：'chrome' = 换成纯 Chrome UA（站点认 Electron 就会盖一层「使用环境异常」弹窗）。
// ⚠ deepseek 这一项**故意**用 `persist:embed-sr-site-bl`：它和自我复盘场景（scenarios\self-review.json）
//   左下角那个 DeepSeek 面板（面板 id `sr-site-bl`，同一个 chat.deepseek.com）**是同一个 webview 分区**
//   ⇒ 登录态/会话完全**联通**：在场景面板里登录过，顶栏点开就是登录好的，反过来也一样。
//   不是"两套各登一次"；也别把这个分区名改掉 —— 改了两边同时掉登录。
var WEB_AI = [
  { key: 'deepseek', name: 'DeepSeek', icon: 'assets/webai/deepseek.png', fallback: 'D',
    url: 'https://chat.deepseek.com/', partition: 'persist:embed-sr-site-bl',
    userAgent: 'chrome', noWarm: true,
    tip: '与自我复盘场景的 DeepSeek 面板共用登录态（同一个 webview 分区）' },
  { key: 'doubao', name: '豆包', icon: 'assets/webai/doubao.png', fallback: '豆',
    url: 'https://www.doubao.com/chat/' },
  { key: 'tongyi', name: '通义千问', icon: 'assets/webai/tongyi.png', fallback: '通',
    url: 'https://tongyi.aliyun.com/qianwen/' },
  { key: 'chatglm', name: '智谱清言', icon: 'assets/webai/chatglm.png', fallback: '智',
    url: 'https://chatglm.cn/main/alltoolsdetail' },
  { key: 'kimi', name: 'Kimi', icon: 'assets/webai/kimi.png', fallback: 'K',
    url: 'https://www.kimi.com/' },
];

// ★状态为什么挂在 window 上★ ⟳ 会**重新求值本文件**却**不重建 DOM**（同一个页面上下文）：
// 状态若只放在 `var webAiWins = {}` 里，点一次「⟳」就会被清空，而旧的窗口 div 与那只正在跑的
// webview 还留在页面上 ⇒ 再预热一遍就多出一整套窗口（两只会互相盖住，肉眼很难发现）。
// 所以状态存 window.__kunWebAi（和 __kunFixOn / __kunWideTimer 是同一个套路）。
var WEB_AI_ST = window.__kunWebAi || (window.__kunWebAi = { wins: {}, layer: null, z: 2400, warmed: false });
var webAiWins = WEB_AI_ST.wins;   // 别名：下面所有代码照旧用这个名字

// ⟳ 之后把页面上**已经存在**的窗口认领回来（不重建、不重复挂 webview）
function webAiAdopt() {
  try {
    const layer = document.querySelector('.webai-layer');
    if (layer) WEB_AI_ST.layer = layer;
    Array.prototype.forEach.call(document.querySelectorAll('.webai-win'), function (el) {
      const key = el.dataset.key;
      if (!key || WEB_AI_ST.wins[key]) return;
      const site = WEB_AI.filter(function (s) { return s.key === key; })[0];
      if (!site) return;
      WEB_AI_ST.wins[key] = {
        el: el, wv: el.querySelector('webview'), mask: el.querySelector('.webai-mask'),
        host: el.querySelector('.webai-host'), key: key, site: site,
      };
    });
  } catch (e) { /* ignore */ }
}

// 每个站点的窗口几何记在 localStorage：拖过/拉过大小，下次点开还在原地
function webAiGeom(key, idx) {
  try {
    const raw = localStorage.getItem('app.webai.geom.' + key);
    if (raw) {
      const g = JSON.parse(raw);
      if (g && g.w > 200 && g.h > 150) return g;
    }
  } catch (e) { /* ignore */ }
  const w = Math.min(980, Math.max(420, Math.round((window.innerWidth || 1400) * 0.56)));
  const h = Math.min(760, Math.max(360, Math.round((window.innerHeight || 900) * 0.78)));
  const x = Math.max(12, Math.round(((window.innerWidth || 1400) - w) / 2) + idx * 26);
  const y = Math.max(46, Math.round(((window.innerHeight || 900) - h) / 2) + idx * 22);
  return { x: x, y: y, w: w, h: h };
}
function webAiRecordGeometry(key) {
  const o = webAiWins[key];
  if (!o || !o.el) return;
  try {
    const r = o.el.getBoundingClientRect();
    if (r.width > 200) {
      localStorage.setItem('app.webai.geom.' + key, JSON.stringify({
        x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
      }));
    }
  } catch (e) { /* ignore */ }
}
function webAiSetStatus(key, st) {
  const o = webAiWins[key];
  if (o && o.btn) o.btn.dataset.st = st;
}

// 建（或复用）一个站点的窗口 + 它的 <webview>；mode: 'warm' 只加载不显示，'show' 顺带摊出来
function webAiEnsure(key, mode) {
  const site = WEB_AI.filter(function (s) { return s.key === key; })[0];
  if (!site) return null;
  let o = webAiWins[key];
  if (!o) webAiAdopt();
  o = webAiWins[key];
  if (!o) {
    if (!WEB_AI_ST.layer) {
      WEB_AI_ST.layer = document.createElement('div');
      WEB_AI_ST.layer.className = 'webai-layer';
      document.body.appendChild(WEB_AI_ST.layer);
    }
    const idx = WEB_AI.map(function (s) { return s.key; }).indexOf(key);
    const g = webAiGeom(key, idx);
    const el = document.createElement('div');
    el.className = 'webai-win warm';
    el.dataset.key = key;
    el.style.left = g.x + 'px';
    el.style.top = g.y + 'px';
    el.style.width = g.w + 'px';
    el.style.height = g.h + 'px';
    el.style.zIndex = String(++WEB_AI_ST.z);

    // 标题栏顺序 = 图标 · 名字 · 当前网址 · 空白 · 工具按钮（一次append到位，不做插入挪动）
    const head = document.createElement('div');
    head.className = 'webai-head';
    const ico = document.createElement('img');
    ico.src = site.icon; ico.alt = '';
    ico.onerror = function () { try { this.style.display = 'none'; } catch (e) {} };
    const title = document.createElement('span');
    title.className = 'webai-title'; title.textContent = site.name;
    const host = document.createElement('span');
    host.className = 'webai-host'; host.textContent = new URL(site.url).host;
    const spacer = document.createElement('span');
    spacer.className = 'webai-spacer';
    const mkTb = function (act, label, tip, cls) {
      const b = document.createElement('button');
      b.className = 'webai-tb' + (cls ? ' ' + cls : '');
      b.dataset.act = act;
      b.textContent = label;
      b.title = tip;
      b.setAttribute('aria-label', tip);
      return b;
    };
    const bBack = mkTb('back', '‹', '后退');
    const bFwd = mkTb('fwd', '›', '前进');
    const bRel = mkTb('reload', '⟳', '重新加载这个页面');
    // 「只留标题栏（▁）」按钮已按用户要求去掉（2026-09-23：留着没用还占位）。功能本体还在：
    // 7802 行 act==='mini' 的分支与 7864 行的 classList.remove('mini') 都保留 —— 万一有窗口停在 mini 态，
    // 重开该窗口会自动恢复成正常高度，不会卡死。
    const bFree = mkTb('free', '⏏', '释放内存：关掉网页本身，下次点开重新加载');
    const bOpen = mkTb('open', '↗', '用系统默认浏览器打开（登录/扫码建议走这里）');
    const bClose = mkTb('close', '✕', '关掉这个窗口（网页留着，下次点开秒开）', 'close');
    [ico, title, host, spacer, bBack, bFwd, bRel, bFree, bOpen, bClose].forEach(function (n) { head.appendChild(n); });

    const body = document.createElement('div');
    body.className = 'webai-body';
    const wv = document.createElement('webview');
    // 站点表给了 partition 就用它（deepseek 与自我复盘面板共用 ⇒ 登录态联通）；没给才按 key 各建一个
    wv.setAttribute('partition', site.partition || ('persist:webai-' + key));
    // UA 也必须在首次导航前设好（加载后再改要重载才生效）；没写 userAgent 的站点一个字都不动
    const ua = resolveEmbedUA(site.userAgent);
    if (ua) wv.setAttribute('useragent', ua);
    wv.setAttribute('allowpopups', '');
    // 2026-10-17 按 dg-dsh 派单：**不再关掉后台节流**（实测闲置 14 个隐藏面板全速跑 ≈1.12 核 / 5.2 GB）。
  //   删掉 backgroundThrottling=no ⇒ 交给 Electron 默认：前台那个不节流、隐藏的自动节流（定时器 1 Hz、不重绘）。
    wv.setAttribute('src', site.url);
    body.appendChild(wv);

    const mask = document.createElement('div');
    mask.className = 'webai-mask';
    mask.innerHTML = '<div class="webai-spin"></div><div class="webai-mask-t">正在加载 ' + site.name + ' …</div>';
    body.appendChild(mask);

    el.appendChild(head);
    el.appendChild(body);
    WEB_AI_ST.layer.appendChild(el);

    o = webAiWins[key] = { el: el, wv: wv, mask: mask, host: host, key: key, site: site };
    o.btn = document.querySelector('.webai-btn[data-key="' + key + '"]');
    webAiSetStatus(key, 'loading');
    webAiBindWindow(o);
    webAiBindWebview(o);      // ★必须绑★：状态点变绿、遮罩撤掉、加载失败出"重试"全靠这几个事件
  } else if (!o.wv) {
    // 释放过：重新挂一只 webview（同一分区 ⇒ 登录态还在）
    webAiRebuildGuest(o);
  }
  if (mode === 'show') webAiShow(key);
  return o;
}

// 释放后重建 guest（保留窗口外壳与几何）
function webAiRebuildGuest(o) {
  const wv = document.createElement('webview');
  // ★必须和首次创建用同一个表达式★：否则"⏏ 释放 → 再点开"会重建到另一个分区，deepseek 的登录态就丢了
  wv.setAttribute('partition', (o.site && o.site.partition) || ('persist:webai-' + o.key));
  const ua = resolveEmbedUA(o.site && o.site.userAgent);
  if (ua) wv.setAttribute('useragent', ua);
  wv.setAttribute('allowpopups', '');
  // 2026-10-17 按 dg-dsh 派单：**不再关掉后台节流**（实测闲置 14 个隐藏面板全速跑 ≈1.12 核 / 5.2 GB）。
  //   删掉 backgroundThrottling=no ⇒ 交给 Electron 默认：前台那个不节流、隐藏的自动节流（定时器 1 Hz、不重绘）。
  wv.setAttribute('src', o.site.url);
  o.wv = wv;
  o.el.querySelector('.webai-body').insertBefore(wv, o.mask);
  webAiBindWebview(o);
  webAiSetStatus(o.key, 'loading');
  o.mask.style.display = '';
  o.mask.innerHTML = '<div class="webai-spin"></div><div class="webai-mask-t">正在加载 ' + o.site.name + ' …</div>';
}

function webAiBindWebview(o) {
  const wv = o.wv;
  if (!wv || !wv.addEventListener) return;
  const done = function () {
    webAiSetStatus(o.key, 'ready');
    if (o.mask) o.mask.style.display = 'none';
    webAiSyncNav(o);
  };
  wv.addEventListener('did-stop-loading', done);
  wv.addEventListener('did-fail-load', function (e) {
    if (e && e.errorCode === -3) return;                 // -3 = ERR_ABORTED（同页跳转/被取消），不是失败
    webAiSetStatus(o.key, 'fail');
    if (o.mask) {
      o.mask.style.display = '';
      o.mask.innerHTML = '<div class="webai-err">打不开：' + String((e && (e.errorDescription || e.errorCode)) || '未知错误') +
        '</div><div class="webai-act" data-act="retry">点这里重试</div>' +
        '<div class="webai-act" data-act="open">改用系统浏览器打开</div>';
    }
  });
  wv.addEventListener('did-navigate', function (e) { if (e && e.url) webAiSetHost(o, e.url); });
  wv.addEventListener('did-navigate-in-page', function (e) { if (e && e.url) webAiSetHost(o, e.url); });
  wv.addEventListener('page-title-updated', function (e) {
    try { o.el.querySelector('.webai-title').textContent = o.site.name + (e && e.title ? ' · ' + String(e.title).slice(0, 28) : ''); } catch (err) {}
  });
  wv.addEventListener('did-start-loading', function () { webAiSetStatus(o.key, 'loading'); });
}
function webAiSetHost(o, url) {
  try { o.host.textContent = new URL(url).host; } catch (e) { /* ignore */ }
}
function webAiSyncNav(o) {
  try {
    const q = function (a) { return o.el.querySelector('.webai-tb[data-act="' + a + '"]'); };
    const bb = q('back'), bf = q('fwd');
    if (bb) bb.disabled = !(o.wv && o.wv.canGoBack && o.wv.canGoBack());
    if (bf) bf.disabled = !(o.wv && o.wv.canGoForward && o.wv.canGoForward());
  } catch (e) { /* ignore */ }
}

function webAiBindWindow(o) {
  const el = o.el;
  // ① 拖标题栏挪窗口（不能用 app-region: drag —— 那是拖**整个应用窗口**，不是拖这个 div）
  const head = el.querySelector('.webai-head');
  let drag = null;
  head.addEventListener('mousedown', function (e) {
    if (e.target.closest && e.target.closest('.webai-tb')) return;      // 点按钮不算拖
    const r = el.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height };
    webAiRaise(o);
    e.preventDefault();
  });
  window.addEventListener('mousemove', function (e) {
    if (!drag) return;
    const x = Math.min(Math.max(-drag.w + 120, e.clientX - drag.dx), window.innerWidth - 90);
    const y = Math.min(Math.max(0, e.clientY - drag.dy), window.innerHeight - 34);
    el.style.left = Math.round(x) + 'px';
    el.style.top = Math.round(y) + 'px';
  });
  window.addEventListener('mouseup', function () {
    if (!drag) return;
    drag = null;
    webAiRecordGeometry(o.key);
  });
  // ② 工具栏
  head.addEventListener('click', function (e) {
    const b = e.target.closest && e.target.closest('.webai-tb');
    if (!b) { webAiRaise(o); return; }
    const act = b.dataset.act;
    try {
      if (act === 'back') o.wv.goBack();
      else if (act === 'fwd') o.wv.goForward();
      else if (act === 'reload') { o.mask.style.display = ''; o.wv.reload(); webAiSetStatus(o.key, 'loading'); }
      else if (act === 'mini') { el.classList.toggle('mini'); b.textContent = el.classList.contains('mini') ? '▔' : '▁'; webAiRecordGeometry(o.key); }
      else if (act === 'free') webAiFree(o);
      else if (act === 'open') webAiOpenExternal(o.key);
      else if (act === 'close') webAiHide(o.key);
    } catch (err) { /* ignore */ }
  });
  // ③ 遮罩里的"重试 / 用浏览器打开"
  el.querySelector('.webai-body').addEventListener('click', function (e) {
    const a = e.target.closest && e.target.closest('.webai-act');
    if (!a) return;
    if (a.dataset.act === 'retry') {
      o.mask.style.display = '';
      o.mask.innerHTML = '<div class="webai-spin"></div><div class="webai-mask-t">正在加载 ' + o.site.name + ' …</div>';
      webAiSetStatus(o.key, 'loading');
      try { o.wv.loadURL ? o.wv.loadURL(o.site.url) : (o.wv.src = o.site.url); } catch (err) { o.wv.setAttribute('src', o.site.url); }
    } else if (a.dataset.act === 'open') webAiOpenExternal(o.key);
  });
  // ④ 鼠标按在窗口任何地方都把它抬到最前（多窗口叠着时符合直觉）
  el.addEventListener('mousedown', function () { webAiRaise(o); }, true);
  // ⑤ 拉过右下角大小 → 记下来（resize 是 CSS 的，没有事件，用 ResizeObserver）
  try {
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(function () { webAiRecordGeometry(o.key); });
      ro.observe(el);
      o.ro = ro;
    }
  } catch (e) { /* ignore */ }
}

function webAiRaise(o) {
  try {
    o.el.style.zIndex = String(++WEB_AI_ST.z);
    webAiMarkOn();
  } catch (e) { /* ignore */ }
}
function webAiOpenExternal(key) {
  const site = WEB_AI.filter(function (s) { return s.key === key; })[0];
  let url = site ? site.url : '';
  try { const o = webAiWins[key]; if (o && o.wv && o.wv.getURL) url = o.wv.getURL() || url; } catch (e) { /* ignore */ }
  try {
    if (window.app && typeof window.app.openExternal === 'function') { window.app.openExternal(url); return; }
  } catch (e) { /* ignore */ }
  try { window.open(url, '_blank'); } catch (e) { /* ignore */ }
}
function webAiFree(o) {
  try {
    if (o.ro) { o.ro.disconnect(); o.ro = null; }
    if (o.wv) {
      try { o.wv.stop(); } catch (e) {}
      try { o.wv.remove(); } catch (e) { const p = o.wv.parentNode; if (p) p.removeChild(o.wv); }
      o.wv = null;
    }
    webAiSetStatus(o.key, 'none');
    o.mask.style.display = '';
    o.mask.innerHTML = '<div class="webai-mask-t">已释放内存</div>' +
      '<div class="webai-act" data-act="retry">点这里重新加载</div>' +
      '<div class="webai-act" data-act="open">改用系统浏览器打开</div>';
  } catch (e) { /* ignore */ }
}
function webAiShow(key) {
  const o = webAiEnsure(key, '');
  if (!o) return;
  o.el.classList.remove('warm', 'mini');
  const mb = o.el.querySelector('.webai-tb[data-act="mini"]');
  if (mb) mb.textContent = '▁';
  webAiRaise(o);
  // 不做"开一个就收别的"：五个窗口互相独立（豆包和 Kimi 可以并排摆着看），
  // 每个图标只管自己那扇窗；要收就再点一次自己的图标，或点自己标题栏的 ✕。
  webAiMarkOn();
  try {
    if (o.wv && o.wv.focus) setTimeout(function () { try { o.wv.focus(); } catch (e) {} }, 0);
  } catch (e) { /* ignore */ }
}
function webAiHide(key) {
  const o = webAiWins[key];
  if (!o) return;
  o.el.classList.add('warm');
  webAiRecordGeometry(key);
  webAiMarkOn();
}
// 打开 / 收起一个站点的窗口 —— **顶栏图标和画布上的「网页版 AI 节点」共用这一个函数**
// （一个功能只留一处实现：另写一份就会出现两套窗口、两份登录态、两份 guest 内存）。
// forceShow=true 表示"只开不收"：画布上双击节点的语义是**打开**（用户原话"点击选中双击打开"），
//   窗口本来就开着的时候再双击，应该只是把它提到最前面，而不是把它收起来。
// 返回 true = 答应打开了；false = 顶栏站点表里没有这个 key（画布靠它决定要不要提示，不许静默失败）。
function webAiToggle(key, forceShow) {
  if (!WEB_AI.filter(function (s) { return s.key === key; })[0]) return false;
  const o = webAiWins[key];
  if (!forceShow && o && !o.el.classList.contains('warm')) { webAiHide(key); return true; }
  webAiShow(key);
  return true;
}
// ★导出一份给画布节点复用★（用它的地方：本文件上面 renderers.flow 里的 openWebAi）。
// 为什么多这一行：画布那节要的是"打开某个站点的窗口"，而站点表 / webview 分区 / 登录态 /
//   ⏏ 释放内存全在这一节里管着 —— 画布只认这个入口，不碰里面的细节。
// 为什么挂 window 而不是让画布直接调 webAiToggle：⟳ 会**重新求值整个文件**（页面上下文不变），
//   挂 window 上每次重跑都会被新函数覆盖、不会留旧闭包；画布那边取不到时**当场出提示**，不会静默失败。
window.__kunWebAiOpen = webAiToggle;
// ★给网页版 AI 桥的"确保挂载"入口（v3.17，2026-09-23）★
// 为什么需要：桥要往某个站的 <webview> 里打脚本，而**没挂到 DOM 上的 webview 拒绝执行**
//   （electron：`The WebView must be attached to the DOM`）⇒ 一问就 0 字失败，报错还看不懂。
//   挂载只有这一节能做（分区/遮罩/状态点都在这儿），所以给桥一个窄入口：只"显示"，不 toggle（绝不把开着的窗口关掉）。
//   桥那边只在检测到 wv.isConnected === false 时才调它。
window.__kunWebAiEnsure = function (key) {
  try {
    var o = webAiEnsure(String(key), '');
    if (!o) return false;
    if (!o.wv || o.wv.isConnected === false) webAiRebuildGuest(o);   // ⏏ 释放过 / 被卸掉 ⇒ 用同一分区重建
    webAiShow(key);
    return true;
  } catch (e) { return false; }
};
// ★2026-09-30★ 静默挂载（`__kunWebAiSilentMount`）：把窗口和 guest **建好但保持收起**（warm = opacity:0，
//   屏幕上不出现、不抢焦点、不 raise）。和上面 `__kunWebAiEnsure` 的唯一区别就是**不调 webAiShow**。
//   为什么需要它：用户当天明确要求「调用免费 AI 时不要打开新窗口」（他正在录屏，窗口自己蹦出来很恼人）；
//   但 `noWarm` 的站（deepseek）压根没建 webview ⇒ 完全不给入口就等于"必须用户手动点开"。
//   桥在"窗口没开 / guest 被释放 / 刚重载还没挂载"三种情形下改走这条 ⇒ 活照跑、屏幕上一个窗口都不多。
window.__kunWebAiSilentMount = function (key) {
  try {
    var o = webAiEnsure(String(key), 'warm');
    if (!o) return false;
    if (!o.wv || o.wv.isConnected === false) webAiRebuildGuest(o);
    return true;
  } catch (e) { return false; }
};
// 说明：没有 webAiHideOthers —— 五个窗口是互相独立的（见 webAiShow 里的注释），
// 唯一"会收起来"的动作是用户自己点：点图标切换、点 ✕、点 ⏏（释放内存）。
function webAiMarkOn() {
  try {
    Object.keys(webAiWins).forEach(function (k) {
      const btn = document.querySelector('.webai-btn[data-key="' + k + '"]');
      if (btn) btn.classList.toggle('on', !webAiWins[k].el.classList.contains('warm'));
    });
  } catch (e) { /* ignore */ }
}

// 顶栏网页版图标（插在「我的工作台」品牌字段后面；✕ 幂等：⟳ 重跑不会插第二排）
function decorateWebAi() {
  try {
    const drag = document.querySelector('#titlebar .titlebar-drag');
    const brand = document.querySelector('#titlebar .brand');
    if (!drag || !brand) return;
    webAiAdopt();                                    // ⟳ 之后先把旧窗口认领回来
    let strip = document.getElementById('webai-strip');
    if (!strip) {
      strip = document.createElement('span');
      strip.id = 'webai-strip';
      strip.className = 'webai-strip';
      strip.setAttribute('role', 'group');
      strip.setAttribute('aria-label', '网页版 AI');
      brand.parentNode.insertBefore(strip, brand.nextSibling);   // ★紧跟品牌字段之后
    }
    WEB_AI.forEach(function (site, i) {
      let btn = strip.querySelector('.webai-btn[data-key="' + site.key + '"]');
      if (!btn) {
        btn = document.createElement('button');
        btn.className = 'webai-btn';
        btn.dataset.key = site.key;
        btn.dataset.st = 'none';
        btn.dataset.fb = site.fallback;
        btn.title = site.name + '（点一下开一个窗口，再点收起）' + (site.tip ? '　·　' + site.tip : '');
        const img = document.createElement('img');
        img.src = site.icon;
        img.alt = site.name;
        img.draggable = false;
        img.onerror = function () { try { btn.classList.add('noimg'); this.remove(); } catch (e) {} };
        btn.appendChild(img);
        btn.addEventListener('click', function () {
          // 已开着 → 再点收起；否则打开。判定/动作都在 webAiToggle 里（画布节点走的是同一个函数）
          webAiToggle(site.key);
        });
        strip.appendChild(btn);
      }
    });
    // ★预热★ 只排一轮（按站点表下标错峰 700ms 一个，别在启动瞬间五个站点一起抢网络）。
    // 状态记在 WEB_AI_ST.warmed 上 ⇒ 点「⟳」重跑这个函数也不会再排第二轮、不会再建第二套窗口。
    // ★但必须先确认壳侧放行了这些站点的"自身跳转"（app.caps.webaiGuestFreeNav）：
    //   老壳（main.js 未换）会把站点自己的一次跳转/登录 SSO 丢给系统浏览器并取消导航 ⇒
    //   一开 GUI 就自动弹出豆包/智谱的网页，而且千问/智谱的登录框被掐掉。
    //   老壳下干脆不预热（点开时才加载），重启一次 GUI 后这个能力位出现，预热自动恢复。
    const warmOk = !!(window.app && window.app.caps && window.app.caps.webaiGuestFreeNav);
    if (!WEB_AI_ST.warmed && warmOk) {
      WEB_AI_ST.warmed = true;
      WEB_AI.forEach(function (s, k) {   // k 只是站点表下标、用来错峰（跳过 noWarm 的站会留个空档，无害）
        if (s.noWarm) return;             // 不预热的站：点开时才建 webview（省一份常驻 guest 内存）
        setTimeout(function () { try { webAiEnsure(s.key, 'warm'); } catch (e) { /* 单个站点失败不影响别的 */ } }, k * 700);
      });
    } else if (!WEB_AI_ST.warmed && !WEB_AI_ST.warmOff) {
      WEB_AI_ST.warmOff = true;
      if (window.console && console.info) {
        console.info('[webai] 壳还是旧策略（main.js/preload.js 需重启 GUI）→ 暂不预热，避免自动弹出系统浏览器');
      }
      const tip = '　·　重启一次 GUI 后自动开启"秒开预热"';
      WEB_AI.forEach(function (site) {
        const b = strip.querySelector('.webai-btn[data-key="' + site.key + '"]');
        if (b && b.title.indexOf('重启一次 GUI') < 0) b.title += tip;
      });
    }
    webAiMarkOn();
  } catch (e) { /* 装饰失败不影响工作台 */ }
}

// ============ 标题栏右上角：把 emoji 按钮换成"线性浅灰图标" ============
// 为什么也放这里：改 index.html 要重启 GUI，而这个文件点 ⟳ 就重新执行 → 换图标立刻生效。
// 风格对齐"技能"按钮（16×16 内联 SVG、currentColor 继承 .tb-btn 的浅灰、悬停变亮）。
// 图标取"精简有代表性"：外观=月牙（深/浅色）、插件=插头、模型与提供方=芯片。
var TOOLBAR_ICONS = {
  'btn-theme':
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
  'btn-plugins':
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M6 2.6v2.2M10 2.6v2.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>' +
    '<path d="M3.9 4.8h8.2v2.6a4.1 4.1 0 0 1-8.2 0V4.8Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
    '<path d="M8 11.5v1.9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  'btn-models':
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.4" stroke="currentColor" stroke-width="1.3"/>' +
    '<rect x="6.9" y="6.9" width="2.2" height="2.2" rx="0.6" stroke="currentColor" stroke-width="1.2"/>' +
    '<path d="M6.6 2.6v2M9.4 2.6v2M6.6 11.4v2M9.4 11.4v2M2.6 6.6h2M2.6 9.4h2M11.4 6.6h2M11.4 9.4h2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
};
function decorateToolbarIcons() {
  try {
    Object.keys(TOOLBAR_ICONS).forEach(function (id) {
      const btn = document.getElementById(id);
      if (!btn) return;
      if (btn.getAttribute('data-icon') === 'svg') return;   // 幂等：换过就不再动
      btn.innerHTML = TOOLBAR_ICONS[id];
      btn.setAttribute('data-icon', 'svg');
    });
  } catch (e) { /* 换图标失败不影响功能 */ }
}

// 引擎版本与"本壳适配版本"不一致时：小点转琥珀色（呼吸光效保留），一眼能看出"该核对一下了"
function highlightEngineMismatch(on) {
  try {
    const dot = document.getElementById('brand-dot');
    if (dot) dot.classList.toggle('brand-dot-warn', !!on);
    const brand = document.querySelector('.brand');
    if (brand) brand.title = on ? ('引擎版本与适配版本不一致：引擎 v' + engineMismatch + '，本壳适配 v' + ADAPTED_ENGINE) : '';
  } catch (e) { /* ignore */ }
}

// ── 场景标签图标（外壳 renderer.js 里 ICONS 的"热更新版"）────────────────────
// 为什么放这里：`renderer.js` 是外壳，改它要重启应用；本文件随标题栏「⟳ 刷新」重载并重建。
// 这里按场景 id 覆写标签图标 ⇒ 换图标立刻生效，不必重启，两边写法保持一致即可。
// oa-ops：服务器机柜（两片机架 + 绿色指示灯 + 插槽），比原来的云朵更贴合"OA 运维"。
var SCENARIO_ICONS = {
  // 自我复盘（self-review，2026-12-09 宿主要求）：大脑（复盘/思考）—— 与 renderer.js 的 BRAIN_SVG 同一份
  'self-review':
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="#8fb4ff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5M3.477 10.896a4 4 0 0 1 .585-.396M6 18a4 4 0 0 1-1.967-.516"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375M19.938 10.5a4 4 0 0 1 .585.396M19.967 17.484A4 4 0 0 1 18 18"/></svg>',
  // 论文写作（paper-writing，2026-12-09 新场景）：活页本 + 横线 + 琥珀笔尖 —— 与 renderer.js 的 NOTE_SVG 同一份
  'paper-writing':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3.1" y="2.2" width="8.9" height="11.6" rx="1.4" fill="#8fb4ff" opacity=".2"/><rect x="3.1" y="2.2" width="8.9" height="11.6" rx="1.4" stroke="#8fb4ff" stroke-width="1.1"/><rect x="1.9" y="3.7" width="1.3" height="1.8" rx=".5" fill="#8fb4ff"/><rect x="1.9" y="6.6" width="1.3" height="1.8" rx=".5" fill="#8fb4ff" opacity=".8"/><rect x="1.9" y="9.5" width="1.3" height="1.8" rx=".5" fill="#8fb4ff" opacity=".6"/><path d="M5.6 5.1h4.2M5.6 7.2h3.4M5.6 9.3h2.6" stroke="#8fb4ff" stroke-width=".9" stroke-linecap="round" opacity=".9"/><path d="M10.3 12.2l2.7-2.7.9.9-2.7 2.7-1.4.4z" fill="#f0a35e"/></svg>',
  // 命令（command，2026-10-26）：与 renderer.js 的 NEURON_SVG 同一份
  'command':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.7 4.5 8 2.9l4.4 1.7M3 8.4l.7-3.9M8 2.9l.4 5.2M12.4 4.6 8.4 8.1M8.4 8.1l3.8 3.4M8.4 8.1l-3.8 4.1M3 8.4l5.4-.3" stroke="#8fb4ff" stroke-width=".85" stroke-linecap="round" opacity=".6"/><circle cx="3.7" cy="4.5" r="1.45" fill="#8fb4ff"/><circle cx="8" cy="2.9" r="1.15" fill="#8fb4ff" opacity=".85"/><circle cx="12.4" cy="4.6" r="1.25" fill="#8fb4ff"/><circle cx="3" cy="8.4" r="1.05" fill="#8fb4ff" opacity=".8"/><circle cx="8.4" cy="8.1" r="1.85" fill="#f0a35e"/><circle cx="12.2" cy="11.5" r="1.15" fill="#8fb4ff" opacity=".85"/><circle cx="4.6" cy="12.2" r="1.05" fill="#8fb4ff" opacity=".8"/></svg>',
  // 剪辑（video，2026-12-10 新场景 · 宿主 14:58 亲选）：播放窗 + 蓝色播放三角 + 琥珀剪切线。
  // ⚠ 与 renderer.js 的 CUT_SVG 是同一份，改一处必须同步改另一处。
  'video':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="3.1" width="12.4" height="9.8" rx="1.6" fill="#8fb4ff" opacity=".16"/><rect x="1.8" y="3.1" width="12.4" height="9.8" rx="1.6" stroke="#8fb4ff" stroke-width="1.1"/><path d="M1.8 5.4h12.4" stroke="#8fb4ff" stroke-width=".9" opacity=".4"/><circle cx="3.5" cy="4.25" r=".45" fill="#8fb4ff" opacity=".8"/><path d="M6.5 6.9 9.3 8.9 6.5 10.9z" fill="#8fb4ff" opacity=".85"/><path d="M10.6 6.6 12.4 12.6" stroke="#f0a35e" stroke-width="1.2" stroke-linecap="round"/></svg>',
  // 调度台（dispatch-desk，2026-12-23 自我复盘设计）：左圆角面板=派单台（蓝箭头 →），右圆角面板=决策台（琥珀对勾 ✓）。
  // ⚠ 与 renderer.js 的 DESK_SVG 是同一份，改一处必须同步改另一处。
  'dispatch-desk':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="2.5" width="6" height="11" rx="1.5" fill="#8fb4ff" opacity=".16"/><rect x="1.5" y="2.5" width="6" height="11" rx="1.5" stroke="#8fb4ff" stroke-width="1.1"/><path d="M3.1 8h3.1M6.2 8 4.95 6.75M6.2 8 4.95 9.25" stroke="#8fb4ff" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/><rect x="8.5" y="2.5" width="6" height="11" rx="1.5" fill="#8fb4ff" opacity=".08"/><rect x="8.5" y="2.5" width="6" height="11" rx="1.5" stroke="#8fb4ff" stroke-width="1.1"/><path d="M9.95 8.1 11.35 9.5 13.5 6.7" stroke="#f0a35e" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  // 工作台定制（workbench-custom，2026-10-26）：与 renderer.js 的 WORKBENCH_SVG 同一份
  'workbench-custom':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.4" width="12" height="11.2" rx="1.9" fill="#8fb4ff"/><circle cx="4.05" cy="3.5" r=".48" fill="#0b1220" opacity=".45"/><circle cx="5.6" cy="3.5" r=".48" fill="#0b1220" opacity=".45"/><rect x="3.5" y="4.9" width="4" height="3.2" rx=".7" fill="#0b1220" opacity=".55"/><rect x="8.5" y="4.9" width="4" height="3.2" rx=".7" fill="#0b1220" opacity=".55"/><rect x="3.5" y="8.6" width="4" height="3.2" rx=".7" fill="#0b1220" opacity=".55"/><rect x="8.72" y="8.28" width="4" height="3.2" rx=".7" fill="#f0a35e"/></svg>',
  // 2026-10-19「B站」：这里的内容是 innerHTML 插入 ⇒ 要写 <img> 标签（不是路径）
  'bilibili': '<img src="assets/bilibili-icon.png" width="17" height="17" alt="" style="display:block">',
  // 2026-10-26「刷抖音」：抖音官方 favicon 转 PNG（32×32，去背白）
  'douyin': '<img src="assets/douyin-icon.png" width="17" height="17" alt="" style="display:block">',
  'oa-ops':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<rect x="2" y="2.6" width="12" height="4.7" rx="1.2" fill="currentColor"/>' +
    '<rect x="2" y="8.7" width="12" height="4.7" rx="1.2" fill="currentColor" opacity=".8"/>' +
    '<circle cx="4.4" cy="4.95" r="1" fill="#3ddc84"/>' +
    '<circle cx="4.4" cy="11.05" r="1" fill="#3ddc84"/>' +
    '<rect x="6.6" y="4.45" width="5.4" height="1" rx=".5" fill="#0b1220" opacity=".45"/>' +
    '<rect x="6.6" y="10.55" width="5.4" height="1" rx=".5" fill="#0b1220" opacity=".45"/></svg>',
  // video-workflow：胶片 + 播放三角（与 renderer.js 的 FILM_SVG 同一份，两边保持一致）
  'video-workflow':
    '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<rect x="2" y="2.4" width="12" height="11.2" rx="1.8" fill="#8fb4ff"/>' +
    '<circle cx="4.7" cy="4.9" r=".8" fill="#0b1220" opacity=".55"/>' +
    '<circle cx="8" cy="4.9" r=".8" fill="#0b1220" opacity=".55"/>' +
    '<circle cx="11.3" cy="4.9" r=".8" fill="#0b1220" opacity=".55"/>' +
    '<circle cx="4.7" cy="11.1" r=".8" fill="#0b1220" opacity=".55"/>' +
    '<circle cx="8" cy="11.1" r=".8" fill="#0b1220" opacity=".55"/>' +
    '<circle cx="11.3" cy="11.1" r=".8" fill="#0b1220" opacity=".55"/>' +
    '<path d="M6.6 6.7l3.8 2.3-3.8 2.3z" fill="#0b1220" opacity=".8"/></svg>',
  // design-misc（设计杂活，2026-09-26 新增）：钢笔笔尖 + 落笔曲线 —— "画/做设计"的意象（用户要"有设计感"，不要 emoji）。
  // 三个候选（贝塞尔控制点 / 三层图层 / 钢笔）出过 17px 对比图，钢笔这版在真标签尺寸下最好认。
  // 与 renderer.js 的 DESIGN_SVG 同一份，两边保持一致。
  'design-misc':
    '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M1.8 13.6c0-5 2.8-8.4 6.8-8.4 2.3 0 3.5 1.2 3.5 2.8 0 2-1.7 3.1-3.9 3.1-1.9 0-3.2.7-4.1 1.9" stroke="#8fb4ff" stroke-width="1.4" stroke-linecap="round"/>' +
    '<path d="M11.1 2.1 14 5l-3.3.9z" fill="#f0a35e"/>' +
    '<circle cx="1.9" cy="13.4" r="1.15" fill="#f0a35e"/></svg>',
  // code-dev（程序开发，2026-10-22 新增）：代码尖括号 + 斜杠；与 renderer.js 的 CODE_SVG 是同一份。
  'code-dev':
    '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M5.2 4.1 2 8l3.2 3.9" stroke="#8fb4ff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M10.8 4.1 14 8l-3.2 3.9" stroke="#8fb4ff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M9.2 2.8 6.8 13.2" stroke="#f0a35e" stroke-width="1.5" stroke-linecap="round"/></svg>',
    // pc-cleanup（电脑清理，2026-10-06 新增）：用量环 —— "分区占用"的意象；与 renderer.js 的 CLEAN_SVG 是同一份。
    'pc-cleanup':
      '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="5.4" stroke="#8fb4ff" stroke-width="1.7" opacity=".35"/>' +
      '<path d="M8 2.6a5.4 5.4 0 0 1 5.2 4" stroke="#f0a35e" stroke-width="1.7" stroke-linecap="round"/>' +
      '<circle cx="8" cy="8" r="1.7" fill="#8fb4ff"/></svg>',
};
// ============ 电脑清理场景：磁盘分区面板（C / D / E / F 四个分区的大小）============
// 数据：宿主 IPC app.sys.disks()（main.js 用 fs.statfsSync 只读算总量/剩余）。
// ⚠ 缺这个命名空间 = 主进程还是旧的（本次动的就是 main.js/preload.js）⇒ 要**重启一次 GUI** 才有实时读数；
//   没重启前面板显示提示而不是空白（面板代码本身是 ⟳ 热更新的）。
// 危险度配色：<70% 绿 · 70~89% 黄 · ≥90% 红 —— 一眼看出哪个盘该清。
// 2026-10-10 美化 + 占满：顶部总览条（总量/已用/剩余/最紧张）+ 四张"占比环"卡 + 底部图例，
//   网格改成 `auto 1fr 1fr auto` 撑满整格 —— 老版是 `align-content:start`，内容堆在顶上、下半格全空。
renderers['pc-drives'] = (body) => {
  body.classList.add('pc-drives-body');
  const K = window.app && window.app.sys;
  const wrap = el('div', 'pc-drives');
  body.appendChild(wrap);
  let disposed = false;
  const GB = 1073741824;
  const fmt = (b) => (b == null ? '--' : ((b / GB) >= 100 ? (b / GB).toFixed(0) : (b / GB).toFixed(1)) + ' GB');
  const fmtBig = (b) => { if (b == null) return '--'; const g = b / GB; return g >= 1024 ? (g / 1024).toFixed(2) + ' TB' : g.toFixed(0) + ' GB'; };
  const level = (p) => (p >= 90 ? 'bad' : (p >= 70 ? 'warn' : 'ok'));
  // 分区角色：用户 2026-10-10 明确的定位 —— D 主要存软件 / E 主要存文件 / F 是游戏盘
  const ROLE = { 'C:': '系统盘', 'D:': '软件盘', 'E:': '文件盘', 'F:': '游戏盘' };
  const RING_R = 33, RING_C = 2 * Math.PI * RING_R;

  // 占比环：SVG 描边 + 虚线偏移（矢量，缩放不糊；比进度条更像仪表盘）
  function ringOf(pct, lv) {
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (t) => document.createElementNS(NS, t);
    const svg = mk('svg');
    svg.setAttribute('viewBox', '0 0 80 80');
    svg.setAttribute('class', 'pc-ring');
    const bg = mk('circle');
    bg.setAttribute('cx', '40'); bg.setAttribute('cy', '40'); bg.setAttribute('r', String(RING_R));
    bg.setAttribute('class', 'pc-ring-bg');
    const fg = mk('circle');
    fg.setAttribute('cx', '40'); fg.setAttribute('cy', '40'); fg.setAttribute('r', String(RING_R));
    fg.setAttribute('class', 'pc-ring-fg ' + lv);
    fg.setAttribute('stroke-dasharray', RING_C.toFixed(2));
    const p = Math.max(0, Math.min(100, pct));
    fg.setAttribute('stroke-dashoffset', (RING_C * (1 - p / 100)).toFixed(2));
    fg.setAttribute('transform', 'rotate(-90 40 40)');   // 从 12 点方向起画
    svg.appendChild(bg); svg.appendChild(fg);
    const box = el('div', 'pc-ring-wrap');
    box.appendChild(svg);
    box.appendChild(el('span', 'pc-ring-txt ' + lv, Math.round(pct) + '%'));
    return box;
  }
  function kv(k, v) {
    const row = el('div', 'pc-drive-line');
    row.appendChild(el('span', 'pc-k', k));
    row.appendChild(el('span', 'pc-v', v));
    return row;
  }
  function paint(rows, note) {
    if (disposed) return;
    wrap.innerHTML = '';
    if (note) { wrap.appendChild(el('div', 'pc-drives-note', note)); return; }
    const list = (rows || []).filter(Boolean);
    const live = list.filter((d) => d.ok);
    // ① 顶部总览条
    const tot = live.reduce((a, d) => a + (d.total || 0), 0);
    const used = live.reduce((a, d) => a + (d.used || 0), 0);
    const free = live.reduce((a, d) => a + (d.free || 0), 0);
    const worst = live.slice().sort((a, b) => b.percent - a.percent)[0];
    const sum = el('div', 'pc-drives-sum');
    const item = (k, v, cls) => {
      const it = el('div', 'pc-sum-item');
      it.appendChild(el('span', 'pc-sum-k', k));
      it.appendChild(el('span', 'pc-sum-v' + (cls ? ' ' + cls : ''), v));
      return it;
    };
    sum.appendChild(item('总容量', fmtBig(tot)));
    sum.appendChild(item('已用', fmtBig(used)));
    sum.appendChild(item('剩余', fmtBig(free)));
    if (worst) sum.appendChild(item('最紧张', String(worst.drive) + ' ' + worst.percent.toFixed(1) + '%', level(worst.percent)));
    const hhmmss = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    sum.appendChild(el('span', 'pc-sum-hint', PC_SEL.drive ? ('已选 ' + PC_SEL.drive + ' → 右侧只看它') : '点分区卡 → 右侧看该盘大户'));
    sum.appendChild(el('span', 'pc-sum-time', hhmmss + ' 读数 · 每 10 秒自动刷新'));
    wrap.appendChild(sum);
    // ② 四张分区卡（可点：选中 ⇒ 右侧「磁盘大户排行」切成这个盘；再点一次取消）
    list.forEach((d) => {
      const lv = d.ok ? level(d.percent) : 'off';
      const sel = d.drive && PC_SEL.drive === d.drive;
      const card = el('div', 'pc-drive-card ' + lv + (sel ? ' sel' : ''));
      if (d.ok) {
        card.title = '点一下：右侧「磁盘大户排行」只看 ' + d.drive + (sel ? '（再点一次取消）' : '');
        card.addEventListener('click', () => pcSelectDrive(d.drive));
      }
      if (d.ok) card.appendChild(ringOf(d.percent, lv));
      const info = el('div', 'pc-drive-info');
      const top = el('div', 'pc-drive-top');
      top.appendChild(el('span', 'pc-drive-name', String(d.drive || '?')));
      if (ROLE[d.drive]) top.appendChild(el('span', 'pc-drive-role', ROLE[d.drive]));
      if (sel) top.appendChild(el('span', 'pc-drive-badge', '已选'));
      info.appendChild(top);
      if (d.ok) {
        info.appendChild(kv('已用', fmt(d.used)));
        info.appendChild(kv('剩余', fmt(d.free)));
        info.appendChild(kv('总量', fmt(d.total)));
      } else {
        info.appendChild(kv('状态', d.err === 'ENOENT' ? '无此分区' : '未就绪'));
      }
      card.appendChild(info);
      wrap.appendChild(card);
    });
    // ③ 底部图例（颜色含义 + 清理纪律一句）
    const lg = el('div', 'pc-drives-legend');
    [['ok', '＜70% 宽裕'], ['warn', '70~89% 该留意'], ['bad', '≥90% 该清']].forEach((p) => {
      const s = el('span', 'pc-lg ' + p[0]);
      s.appendChild(el('i', 'pc-lg-dot'));
      s.appendChild(el('span', null, p[1]));
      lg.appendChild(s);
    });
    lg.appendChild(el('span', 'pc-lg-note', '清理纪律：先列清单等你点头 → 直接删（无暂存，技能 pc-cleanup）'));
    wrap.appendChild(lg);
  }
  async function load() {
    if (disposed) return;
    if (!K || !K.disks) { paint([], '宿主还没重启：磁盘容量要重启一次 GUI 才会实时读数（面板已就位）。'); return; }
    try {
      const r = await K.disks();
      if (disposed) return;
      if (!r || !r.ok || !Array.isArray(r.drives)) { paint([], '读磁盘失败：' + ((r && r.err) || '未知')); return; }
      paint(r.drives, '');
    } catch (e) { paint([], '读磁盘异常：' + ((e && e.message) || e)); }
  }
  load();
  pcOnSelect(() => { if (!disposed) load(); });   // 点某个盘 ⇒ 立刻重画，把选中态亮出来
  const t = setInterval(load, 10000);
  return () => { disposed = true; clearInterval(t); };   // ★ cleanup：切场景/热更新时停掉，不泄漏
};

// ============ 电脑清理场景：三块数据面板（2026-10-10 立）============
//   ① pc-toplarge 磁盘大户排行   ② pc-stage 清理暂存   ③ pc-ledger 清理台账
// 数据来源：① ② 读 `data\pc-cleanup-scan.json`（由 scripts\pc-scan.mjs 产出）；
//          ③ 读 `data\pc-cleanup-log.json`（每清一次由 AI 追加一条）。
// ⛔ 面板**自己不能扫盘**：渲染层只有 app.file.read/write/stat，没有列目录 IPC ⇒ 数据必须由脚本产出。
//    也正因为纯读 JSON，这三块全是 ⟳ 热更新，不用重启 GUI。
var PC_DATA = {
  scan: ((window.app && window.app.paths && window.app.paths.dataDir) || '.') + '\\pc-cleanup-scan.json',
  log: ((window.app && window.app.paths && window.app.paths.dataDir) || '.') + '\\pc-cleanup-log.json',
};

// 跨面板联动：点磁盘分区面板里的某个盘 ⇒ 大户排行面板单独显示这个盘（再点一次取消，回到全盘）。
// 两块面板在同一个文档里，所以一个模块级变量 + 订阅就够，不用 IPC（也不惊动 main.js ⇒ 保持 ⟳ 热更新）。
var PC_SEL = { drive: '' };
var PC_SEL_SUBS = [];
function pcSelectDrive(d) {
  const next = String(d || '');
  PC_SEL.drive = (PC_SEL.drive === next) ? '' : next;   // 再点同一个 = 取消
  PC_SEL_SUBS.forEach((f) => { try { f(); } catch (e) { /* 单个订阅出错不影响别人 */ } });
}
function pcOnSelect(fn) { PC_SEL_SUBS.push(fn); }

// 读 JSON：文件不存在 = "还没扫过"（正常空态，不是错误）
function pcReadJson(file) {
  const F = window.app && window.app.file;
  if (!F || !F.read) return Promise.resolve({ err: '宿主还没重启：读文件要重启一次 GUI 才有 app.file。' });
  return F.read(file).then((res) => {
    if (!res || !res.ok) return { missing: true };
    try { return { data: JSON.parse(res.text), mtime: res.mtime }; }
    catch (e) { return { err: 'JSON 解析失败：' + ((e && e.message) || e) }; }
  }).catch((e) => ({ err: '读取异常：' + ((e && e.message) || e) }));
}
var pcGb = (n) => (n == null ? '--' : (n >= 1024 ? (n / 1024).toFixed(2) + ' TB' : (n >= 100 ? Number(n).toFixed(0) : Number(n).toFixed(1)) + ' GB'));
var pcBase = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;
var pcOpen = (fn, target) => {
  const A = window.app && window.app.app;
  if (!A || !A[fn]) return;
  try { A[fn](target); } catch (e) { /* 打不开就算了，不弹错 */ }
};
/** 面板骨架：定时重读 JSON —— 我重扫完你不用点 ⟳，十几秒内面板自己就变了。
 *  onReady(wrap, tick)：注册跨面板联动用（比如"点了某个盘就重画"）。 */
function pcPanel(body, cls, everyMs, render, onReady) {
  body.classList.add(cls);
  const wrap = el('div', 'pc-panel');
  body.appendChild(wrap);
  let disposed = false;
  const tick = () => { if (!disposed) render(wrap); };
  tick();
  if (onReady) { try { onReady(wrap, tick); } catch (e) { /* ignore */ } }
  const t = setInterval(tick, everyMs || 15000);
  return () => { disposed = true; clearInterval(t); };   // ★ cleanup
}
function pcEmpty(wrap, msg) { wrap.appendChild(el('div', 'pc-hint', msg)); }

// ① 磁盘大户排行：谁最占地方，点一行在资源管理器里定位。
// **联动**：点了磁盘分区面板里的某个盘 ⇒ 这里只显示那个盘（标题变成「C: 单盘排行」+ 显示全部按钮）；
// 默认（没选盘）= 全盘 Top N。数据分别是 byDrive[盘] / items。
function pcRenderTopLarge(wrap) {
  pcReadJson(PC_DATA.scan).then((r) => {
    wrap.innerHTML = '';
    if (r.missing) return pcEmpty(wrap, '还没扫过。让 AI 跑一次扫描（scripts\\pc-scan.mjs），这里就会列出最占地方的目录。');
    if (r.err) return pcEmpty(wrap, r.err);
    const d = r.data || {};
    const sel = PC_SEL.drive;
    const items = sel ? ((d.byDrive || {})[sel] || []) : (d.items || []);
    const when = d.scannedAt ? new Date(d.scannedAt).toLocaleString('zh-CN', { hour12: false }).slice(5) : '?';
    const head = el('div', 'pc-panel-head');
    if (sel) {
      head.appendChild(el('span', 'pc-sel-tag', sel + ' 单盘排行'));
      const back = el('button', 'pc-mini-btn', '显示全部');
      back.title = '回到全盘排行（也可以再点一次那个分区卡）';
      back.addEventListener('click', () => pcSelectDrive(''));
      head.appendChild(back);
    } else {
      head.appendChild(el('span', null, '全盘排行'));
    }
    head.appendChild(el('span', 'pc-panel-head-sub', '上次扫描 ' + when + ' · 用时 ' + (d.tookSec || '?') + 's'));
    wrap.appendChild(head);
    if (!items.length) {
      return pcEmpty(wrap, sel ? (sel + ' 上没有超过 ' + (d.minGb || 0.5) + ' GB 的目录。') : '扫描结果里没有超过 ' + (d.minGb || 0.5) + ' GB 的目录。');
    }
    const max = items[0].gb || 1;
    const list = el('div', 'pc-rank');
    items.forEach((it, i) => {
      const row = el('div', 'pc-rank-row');
      row.title = it.path + '\n（点击在资源管理器里定位）';
      const bar = el('i', 'pc-rank-bar');
      bar.style.width = Math.max(2, Math.round((it.gb / max) * 100)) + '%';
      row.appendChild(bar);
      row.appendChild(el('span', 'pc-rank-no', String(i + 1)));
      const nm = el('span', 'pc-rank-name');
      nm.appendChild(el('b', null, pcBase(it.path)));
      nm.appendChild(el('i', null, String(it.path).slice(0, String(it.path).length - pcBase(it.path).length - 1)));
      row.appendChild(nm);
      row.appendChild(el('span', 'pc-rank-gb', pcGb(it.gb)));
      row.addEventListener('click', () => pcOpen('revealPath', it.path));
      list.appendChild(row);
    });
    wrap.appendChild(list);
    if (!sel) wrap.appendChild(el('div', 'pc-foot', '点左边任意分区卡 → 这里只看那个盘'));
  });
}
renderers['pc-toplarge'] = (body) => {
  // ⚠ 显式 cleanup：check-gui 第 4 项按"本渲染器 → 下一个 renderers[...]"切片认这个形状
  const stop = pcPanel(body, 'pc-toplarge-body', 15000, pcRenderTopLarge, (wrap, tick) => pcOnSelect(tick));
  return () => stop();
};

// ② 可清理体检：常扫的缓存/临时位置逐项体积，一眼看出哪里又长回来了。
// ⚠ 2026-10-10 用户定：**清理直接删除，不要"清理暂存"这一步**（原来那块面板已废）。
renderers['pc-junk'] = (body) => {
  const stop = pcPanel(body, 'pc-junk-body', 20000, (wrap) => {
    pcReadJson(PC_DATA.scan).then((r) => {
      wrap.innerHTML = '';
      if (r.missing) return pcEmpty(wrap, '还没扫过。让 AI 跑一次扫描（scripts\\pc-scan.mjs），这里列出各处的缓存体积。');
      if (r.err) return pcEmpty(wrap, r.err);
      const d = r.data || {};
      const junk = d.junk || [];
      // ⚠ 必须显示扫描时刻：面板数据是快照，清理完不重扫的话这些数字是旧的（曾把已删的 7.36 GB 还列在上面）
      const when = d.scannedAt ? new Date(d.scannedAt).toLocaleString('zh-CN', { hour12: false }).slice(5) : '?';
      wrap.appendChild(el('div', 'pc-panel-head', '上次扫描 ' + when + ' · 点一行打开位置'));
      const big = el('div', 'pc-big');
      big.appendChild(el('b', 'pc-big-num', pcGb(d.junkTotalGb != null ? d.junkTotalGb : junk.reduce((a, j) => a + (j.gb || 0), 0))));
      big.appendChild(el('span', 'pc-big-k', '体检合计 · ' + junk.length + ' 项'));
      wrap.appendChild(big);
      if (!junk.length) return pcEmpty(wrap, '这次扫描没量到可清理项。');
      junk.slice(0, 6).forEach((j) => {
        const row = el('div', 'pc-line clickable');
        row.title = j.k + '\n' + (j.path || '') + (j.note ? '\n' + j.note : '') + '\n（点击打开所在位置）';
        row.appendChild(el('span', 'pc-line-m', j.k));
        row.appendChild(el('span', 'pc-line-v', pcGb(j.gb)));
        row.addEventListener('click', () => pcOpen('openPath', j.path));
        wrap.appendChild(row);
      });
      wrap.appendChild(el('div', 'pc-foot', '要我清就说一声 —— 按新规矩直接删，不留暂存'));
    });
  });
  return () => stop();
};

// ③ 清理台账：历次清了什么、释放多少、累计多少
// ⚠ 这里必须写成显式 `return () => stop()`：check-gui 第 4 项是按"本渲染器 → 下一个 renderers[...]"
//   切片去找 cleanup 形状的，而 pc-ledger 后面隔着几千行无关代码（里面有 setInterval），
//   简写形式会被误判成"用了定时器却不返回 cleanup"。
renderers['pc-ledger'] = (body) => {
  const stop = pcPanel(body, 'pc-ledger-body', 20000, (wrap) => {
    pcReadJson(PC_DATA.log).then((r) => {
      wrap.innerHTML = '';
      if (r.err) return pcEmpty(wrap, r.err);
      const es = (r.data && r.data.entries) || [];
      const total = es.reduce((a, e) => a + (Number(e.freed) || 0), 0);
      const big = el('div', 'pc-big');
      big.appendChild(el('b', 'pc-big-num', pcGb(total)));
      big.appendChild(el('span', 'pc-big-k', '累计释放 · ' + es.length + ' 次'));
      wrap.appendChild(big);
      if (!es.length) return pcEmpty(wrap, '还没有清理记录。清完一次我会往台账里追加一条。');
      es.slice().reverse().slice(0, 6).forEach((e) => {
        const row = el('div', 'pc-line');
        row.title = (e.what || '') + (e.note ? '\n' + e.note : '');
        row.appendChild(el('span', 'pc-line-k', String(e.date || '').slice(5)));
        row.appendChild(el('span', 'pc-line-m', e.what || ''));
        row.appendChild(el('span', 'pc-line-v accent', '+' + (Number(e.freed) || 0).toFixed(2)));
        wrap.appendChild(row);
      });
    });
  });
  return () => stop();
};

function decorateScenarioIcons() {
  try {
    Object.keys(SCENARIO_ICONS).forEach(function (id) {
      const ico = document.querySelector('#scenario-tabs .tab[data-sc-id="' + id + '"] .tab-ico');
      if (!ico) return;
      // 幂等靠"比对内容"：原来只记一个 'svg' 标记 ⇒ 同一个 id 换了新图标（新 SVG / 换成图片）后，
      // ⟳ 会被这个标记挡住、永远不更新（用户换了图标却看不见变化）。现在把上次写进去的内容存在
      // data-icon 里，内容变了才重写 —— 既幂等（重复调用不闪），又能跟着改。
      const html = SCENARIO_ICONS[id];
      if (ico.getAttribute('data-icon') === html) return;
      ico.innerHTML = html;
      ico.setAttribute('data-icon', html);
      ico.style.opacity = '1';   // emoji 那套 14px / opacity .85 的样式对 SVG/图片不适用
    });
  } catch (e) { /* 换图标失败不影响功能 */ }
}

// ── 场景标签栏：拖拽换位（浏览器标签页那种丝滑）+ 未激活标签收成图标 ─────────────────────
// 分工：标签 DOM 由外壳 renderer.js 建（改外壳要重启 GUI），**交互在这一层** ⇒ 随 ⟳ 重载，调手感不必重启。
// 外壳建完标签调一次 initScenarioTabBar({ nav, persist, pinnedIds }) 即可。
// 稳定性要点（几条都是"会真出事"的）：
//   ① 用**指针事件 + setPointerCapture**，不用 HTML5 DnD：幽灵图丑、落点时机不可控、和 click 抢事件；
//   ② 拖动超过阈值 ⇒ 这一次的 click 在 capture 阶段就被吞掉 ⇒ **拖标签绝不会误切场景**（老实现就有这毛病）；
//   ③ 落位用"占位格 + 其它标签 FLIP 位移"，被拖的标签脱流跟着指针走 ⇒ 视觉上就是浏览器标签在让位；
//   ④ 幂等：容器上记 data-tabbar 版本，⟳ 重复调用只重排状态、不叠加监听；
//   ⑤ 顺序**只报给外壳**（外壳交主进程存），这一层自己不存 —— 单一权威在 main.js，避免两份顺序打架。
var TABBAR_VERSION = 'tabs-2026-12-10.2';
var TAB_COLLAPSED_W = 33;   // 收起后只留图标：17px 图标 + 7px×2 内边距 + 2px 边框

function tabListOf(nav) {
  return Array.prototype.filter.call(nav.children, function (n) {
    return n && n.classList && n.classList.contains('tab');
  });
}

/** 落点 → 目标下标（**纯函数**，只吃 rect 数字 ⇒ 好单测）。
 *  规则与浏览器一致：从左往右，第一个"中心点在指针右侧"的标签就是插入点；都不满足则插到末尾。 */
/** 固定组规则（场景 json 里 "first": true，如 Blender）：它们永远排在最前 ——
 *  拖固定标签 ⇒ 只能在自己那一组内换位；拖别的标签 ⇒ 插不到固定组前面。
 *  纯函数，好单测；这条就是"顺序不会乱"的关键。 */
function tabClampTarget(target, dragIsPinned, fixedCount) {
  if (dragIsPinned) return Math.min(target, fixedCount);
  return Math.max(target, fixedCount);
}

/** 其它标签要平移时用 FLIP 补动画：先记位置 → 改 → 用 transform 抵消跳变 → 下一帧放开。 */
/** 收起 / 展开：激活的、鼠标悬停的、正在拖的**始终展开**，其余只留图标。 */
function applyTabCollapse(nav, keepOpen) {
  tabListOf(nav).forEach(function (t) {
    var open = t === keepOpen || t.classList.contains('active') || t.classList.contains('tab-dragging');
    t.classList.toggle('tab-collapsed', !open);
  });
}

/** 量"展开时的自然宽度"与"文字宽度"，存成 CSS 变量 —— 两端都是 px，width / max-width 才可过渡
 *（悬停展开之所以丝滑，靠的就是这个：上游标签宽度在动画，后面的标签每帧跟着重排，不需要 JS 逐帧）。 */
function measureTabWidths(nav) {
  var tabs = tabListOf(nav);
  tabs.forEach(function (t) {
    t.classList.remove('tab-collapsed');
    t.style.removeProperty('--tab-w');
    t.style.removeProperty('--label-w');
  });
  tabs.forEach(function (t) {
    var w = Math.ceil(t.getBoundingClientRect().width);
    if (w > 0) t.style.setProperty('--tab-w', (w + 1) + 'px');
    var lab = t.querySelector('.tab-label');
    if (lab) {
      var lw = Math.ceil(lab.scrollWidth);
      if (lw > 0) t.style.setProperty('--label-w', lw + 'px');
    }
    t.style.setProperty('--tab-cw', TAB_COLLAPSED_W + 'px');
  });
}

function initScenarioTabBar(opts) {
  opts = opts || {};
  var nav = opts.nav || document.getElementById('scenario-tabs');
  if (!nav) return null;
  if (nav.getAttribute('data-tabbar') === TABBAR_VERSION) {   // 幂等：⟳ 只重排状态，不叠加监听
    measureTabWidths(nav);
    applyTabCollapse(nav);
    return null;
  }
  nav.setAttribute('data-tabbar', TABBAR_VERSION);
  measureTabWidths(nav);

  var pinnedIds = opts.pinnedIds || [];
  var isPinned = function (t) { return pinnedIds.indexOf(t.dataset.scId) >= 0; };
  var pinnedCountExcept = function (t) {
    return tabListOf(nav).filter(function (x) { return x !== t && isPinned(x); }).length;
  };
  var drag = null, suppressClick = false, suppressTimer = null;

  // ---- 悬停丝滑展开（事件委托：标签重建也不用重绑）----
  nav.addEventListener('mouseover', function (e) {
    if (nav.classList.contains('tabs-dragging')) return;      // 拖动中锁住宽度
    var t = e.target && e.target.closest ? e.target.closest('.tab') : null;
    if (t && t.parentNode === nav) applyTabCollapse(nav, t);
  });
  nav.addEventListener('mouseout', function (e) {
    if (nav.classList.contains('tabs-dragging')) return;
    var t = e.target && e.target.closest ? e.target.closest('.tab') : null;
    if (!t || t.parentNode !== nav) return;
    var to = e.relatedTarget;
    if (to && t.contains(to)) return;      // 在标签内部挪动不算移出
    applyTabCollapse(nav);
  });

  // ---- 拖动换位（2026-12-10 宿主反馈「松手会弹回 / 位置不对」后重写）----
  // 旧实现把标签脱流 + 占位格 + 其它标签 FLIP：拖动中 hover 折叠让标签宽度一直在变，
  //   占位格的 offsetLeft 与松手时 insertBefore 的依据对不上 ⇒ 看着弹回，或落点差一格。
  // 新实现更笨但稳：**标签始终留在流里**，拖动只用 transform 跟手；指针越过谁的中线就立刻把它
  //   在 DOM 里挪过去（DOM 顺序本身就是落点），松手只做三件事：清 transform、重算宽度、报顺序。
  var grabDx = 0;   // 按下点距标签左边缘的横向像素（内容坐标）⇒ 拖起来不跳

  var contentX = function (clientX) {
    var nr = nav.getBoundingClientRect();
    return clientX - (nr.left + nav.clientLeft) + nav.scrollLeft;   // 内容坐标（含横向滚动）
  };
  var othersOf = function (t) {
    return tabListOf(nav).filter(function (x) { return x !== t; });
  };
  // offsetLeft / offsetWidth 不吃 transform ⇒ 拖动中量到的永远是"真实流位置"，不会自激抖动
  var centerOf = function (t) { return t.offsetLeft + t.offsetWidth / 2; };
  var isPinnedTab = function (t) { return pinnedIds.indexOf(t.dataset.scId) >= 0; };

  /** 指针落在谁前面 ⇒ "在其它标签里的插入下标"（0..others.length）。 */
  var insertIndexFor = function (tab, clientX) {
    var others = othersOf(tab);
    var px = contentX(clientX);
    for (var i = 0; i < others.length; i++) {
      if (px < centerOf(others[i])) return i;
    }
    return others.length;
  };

  var beginDrag = function (e) {
    var t = drag.tab;
    drag.started = true;
    grabDx = contentX(e.clientX) - t.offsetLeft;
    t.classList.add('tab-dragging');
    nav.classList.add('tabs-dragging');   // 拖动期间必须禁止 hover 折叠，宽度稳定才不抖
    applyTabCollapse(nav, t);
  };

  var follow = function (e) {
    var t = drag.tab;
    var others = othersOf(t);
    var fixedCount = others.filter(isPinnedTab).length;       // 固定在最前的那组（场景 json 的 first:true）
    var idx = tabClampTarget(insertIndexFor(t, e.clientX), isPinnedTab(t), fixedCount);
    var cur = tabListOf(nav).indexOf(t);
    if (idx !== cur) {                                        // DOM 顺序就是落点：越线就挪，不用占位格
      if (idx >= others.length) nav.appendChild(t);
      else nav.insertBefore(t, others[idx]);
    }
    // 挪完再跟手：左边缘应该出现在"指针 - 抓取偏移"处（transform 只影响视觉，不影响 offsetLeft）
    var want = contentX(e.clientX) - grabDx;
    t.style.transform = 'translateX(' + (want - t.offsetLeft) + 'px) scale(1.03)';
  };

  var endDrag = function () {
    if (!drag) return false;
    var t = drag.tab, started = drag.started;
    drag = null;
    t.style.removeProperty('transform');
    t.classList.remove('tab-dragging');
    nav.classList.remove('tabs-dragging');
    measureTabWidths(nav);
    applyTabCollapse(nav);
    if (!started) return false;                               // 只是点了一下 ⇒ 放行 click，正常切场景
    // 拖动过的那一次 click 要吞掉：click 紧跟 pointerup，必须立刻标记，不能等动画
    suppressClick = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(function () { suppressClick = false; }, 400);
    if (typeof opts.persist === 'function') {
      try { opts.persist(tabListOf(nav).map(function (x) { return x.dataset.scId; }).filter(Boolean)); }
      catch (err) { /* 存档失败不影响已经换好的位置 */ }
    }
    return true;
  };

  var onDown = function (e) {
    if (e.button !== 0) return;
    var t = e.target && e.target.closest ? e.target.closest('.tab') : null;
    if (!t || t.parentNode !== nav) return;
    if (e.target.closest('.tab-detach')) return;              // ⧉ 有自己的逻辑
    if (t.dataset.movable !== '1') return;                    // 场景 0（Harness）常驻最前，不参与拖拽
    if (nav.classList.contains('tabs-dragging')) return;      // 上一次还没落手
    drag = { tab: t, id: e.pointerId, startX: e.clientX, startY: e.clientY, started: false };
    try { t.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  };

  var onMove = function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.started) {
      if (Math.abs(e.clientX - drag.startX) < 3 && Math.abs(e.clientY - drag.startY) < 3) return;  // 3px 内算点击
      beginDrag(e);
    }
    if (e.cancelable) e.preventDefault();
    follow(e);
  };

  var onUp = function (e) {
    if (!drag) return;
    if (e && e.pointerId !== undefined && e.pointerId !== drag.id) return;
    endDrag();
  };

  // 拖动过的那一次点击要吞掉（capture 阶段抢在外壳的 click 处理之前），否则"拖标签 = 顺带切场景"
  nav.addEventListener('click', function (e) {
    if (!suppressClick) return;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  nav.addEventListener('pointerdown', onDown);
  nav.addEventListener('pointermove', onMove);
  nav.addEventListener('pointerup', onUp);
  nav.addEventListener('pointercancel', onUp);
  // 让"能拖"这件事自己说出来：可拖标签补一句 title（外壳没给过 title 时才补，不覆盖它的说明）
  tabListOf(nav).forEach(function (t) {
    if (t.dataset.movable === '1' && !t.getAttribute('title')) {
      t.setAttribute('title', '按住拖动可调整顺序（松手即保存）');
    }
  });
  applyTabCollapse(nav);
  return { version: TABBAR_VERSION, refresh: function () { measureTabWidths(nav); applyTabCollapse(nav); } };
}

// ---------- 会话列「铺满窗口」（场景 0 与各场景面板共用，2026-09-20 第三波）----------
// 需求原文：「现在会话又变窄了，修改一下自适应窗口的宽度，包括每个场景窗口里的 ai 会话」。
//
// ★真因（隐藏探针 `_排查脚本存档\probe-chat-width` 实测，别再靠猜）★
//   引擎 0.1.6 这条链是：会话列 = `[data-chat-flow]`（class 形如 `Rpcr1W_column`，
//   `max-width: var(--dsh-chat-content-width)`）；输入卡 = `[data-composer-card]`
//   （`max-width: var(--dsh-composer-card-max-width)`）。
//   两个变量都是**就地算**的 calc：clamp(680px, **声明它的那个元素自己的宽度** × 64%, 920px)。
//   实测 1666 宽窗口：框架内联 grid = `280px minmax(0px, 1fr) 0px` ⇒ 中列 1386 ⇒ 会话列 1386×0.64 = 887px、
//   输入卡 919px——两边各空 250px，正是用户截图里那条"又变窄了"。
//   ⚠ 老办法「把 --dsh-chat-content-width 写在 [data-phase] 上」在本版**必然失效**，两个原因：
//     ① 变量是就地算的：写在别的元素上，算出来的百分比不是会话列自己的宽度；
//     ② 本版 `[data-phase]` **不是**会话相位容器（实测全页只有 2 个，是连接状态小圆点按钮）；
//        会话列真正的锚点是 `[data-chat-flow]`。老代码拿 [data-phase] 兼作"中心列探测器"，
//        靠 `||` 兜底才没一起崩，但宽度那条早就空转了。
//     ③ 变量在**声明它的元素**上求值一次就定死 ⇒ 只改框架层，列自己那层（.embeddedBody）声明会盖掉它。
//
// 做法：三重，任何一条单独生效都能铺满，互不冲突（都是幂等的）：
//   ① 直接盖 `max-width`（不依赖任何变量，最稳）：列与输入卡都写成「父层内容盒 − 16px」——
//     父层内边距不同（会话列 32px / 输入卡 16px），于是自动得到"输入卡比列宽 32px"这个引擎原设计比例，
//     两侧留白也从实测的 250px 收到 20~40px（见下面两个常量的注释：数字是量出来的，别凭感觉改）。
//   ② 从列/输入卡一路往上（含 html/body）**逐层**内联 !important 写这两个变量 ⇒ 消息气泡、
//      markdown、审批面板等"读变量"的地方一起铺开，并压过更上层（:root/.body/.embeddedBody）的声明；
//   ③ CSS 里再写一份同样的规则，作为 JS 没跑起来时的兜底。
// 想更宽/更窄只改下面两个字符串；想彻底还原就把 HARNESS_WIDE_CSS / HARNESS_WIDE_PIN_JS 从两处链路里摘掉。
// ⚠ 这两个数是**实测调出来的**（probe-chat-width 的 before/after）：
//   会话列 `.column` 的父层自己带 32px 内边距，输入卡的父层（composer root）只带 16px ——
//   所以两边同写 `calc(100% - 16px)` 时，恰好得到「输入卡比会话列宽 32px」＝引擎原设计的关系
//   （原设计 887 / 919 就是差 32），同时各自还留 ≥8px 兜底留白（父层没内边距时也不会贴边）。
//   一开始给列写 32px 时是这个结果：列 1560 / 卡 1608，两侧留白 48 vs 24 不对称 —— 别改回去。
var HARNESS_WIDE_COL = 'calc(100% - 16px)';    // 会话列：父层内容盒 − 16px
var HARNESS_WIDE_CARD = 'calc(100% - 16px)';   // 输入卡：父层内容盒 − 16px（父层内边距更小 ⇒ 卡比列宽 32px）
var HARNESS_WIDE_CSS = [
  '[data-chat-flow] { max-width: ' + HARNESS_WIDE_COL + ' !important; }',
  '[data-composer-card] { max-width: ' + HARNESS_WIDE_CARD + ' !important; }',
  // 兜底：万一某版把这两个变量声明在别的层上，也一起压掉。CSS module 的类名 = 哈希_局部名（实测
  // `Rpcr1W_column` / `nrbKnG_card`），所以 `[class*=...]` 这种子串匹配是可靠的。
  '[class*="embeddedBody"], [class*="column"] { --dsh-chat-content-width: ' + HARNESS_WIDE_COL +
  ' !important; --dsh-composer-card-max-width: ' + HARNESS_WIDE_CARD + ' !important; }'
].join('\n');
// ②的 JS 版：列/输入卡自身 + 祖先链逐层写变量，并**自维持**（宿主只投几次，页面重渲染后自己纠回来）。
// 返回给宿主看的实测小字：「1列 1576/1592px」= 铺满了几列 · 列宽 / 可用宽。
// 判读：两者只差十几像素（正是我们留的那 16px）= 已铺满；还差几百像素 = 没铺上（多半引擎换版、锚点没了）。
// ⚠ 自维持定时器带 window 级守卫：宿主每 1.5 秒重注入一次（连续 30 秒），不守卫就会攒出几十个循环。
var HARNESS_WIDE_PIN_JS = `(() => {
  var COL = ${JSON.stringify(HARNESS_WIDE_COL)}, CARD = ${JSON.stringify(HARNESS_WIDE_CARD)};
  var pinOnce = function () {
    var layers = 0;
    var pin = function (el) {
      while (el && el.nodeType === 1) {
        try {
          el.style.setProperty('--dsh-chat-content-width', COL, 'important');
          el.style.setProperty('--dsh-composer-card-max-width', CARD, 'important');
        } catch (e) {}
        layers++; el = el.parentElement;
      }
    };
    var cols = document.querySelectorAll('[data-chat-flow]');
    for (var i = 0; i < cols.length; i++) { try { cols[i].style.setProperty('max-width', COL, 'important'); } catch (e) {} pin(cols[i]); }
    var cards = document.querySelectorAll('[data-composer-card]');
    for (var j = 0; j < cards.length; j++) { try { cards[j].style.setProperty('max-width', CARD, 'important'); } catch (e) {} pin(cards[j]); }
    var c0 = cols[0], pw = 0, w = 0;
    // ⚠ 分母必须是"可用宽"＝父层**内容盒**（clientWidth 去掉左右内边距），不能用父层 border box：
    //    max-width 里的 % 就是对这个内容盒算的。实测父层 border box 1656 / 内容盒 1592 / 列 1576 ⇒ 只差 16px。
    if (c0) {
      try {
        w = c0.getBoundingClientRect().width;
        var p = c0.parentElement || c0, cs = null;
        try { cs = getComputedStyle(p); } catch (e2) {}
        pw = p.clientWidth - ((cs && parseFloat(cs.paddingLeft)) || 0) - ((cs && parseFloat(cs.paddingRight)) || 0);
      } catch (e) {}
    }
    return { cols: cols.length, cards: cards.length, layers: layers, w: Math.round(w), pw: Math.round(pw) };
  };
  var r = pinOnce();
  try { if (!window.__kunWideTimer) window.__kunWideTimer = setInterval(pinOnce, 2000); } catch (e) {}
  return r.cols + '列 ' + r.w + '/' + r.pw + 'px';
})()`;
// 场景 0 = index.html 里的 #harness-webview：**引擎原生界面，设计上不做任何精简注入**（不隐藏侧栏/顶栏），
// 所以这里只投"铺满"这一件事（CSS 兜底 + JS 逐层压变量），别的布局一律不动。
// ⚠ 只作用于 #harness-webview；各场景面板（bl-ai / oa-ai / site-ai / mk-chat）走的是本文件里的
//   HARNESS_CHAT_CSS + HARNESS_FIX_JS 那条独立链路，两条链路共用上面这组常量，但互不干扰。
var HARNESS_MAIN_WIDE_CSS = HARNESS_WIDE_CSS;
function widenMainHarnessView() {
  try {
    var wv = document.getElementById('harness-webview');
    if (!wv) return;
    var apply = function () {
      try {
        var p = wv.insertCSS(HARNESS_MAIN_WIDE_CSS);
      
        if (p && p.catch) p.catch(function () { /* 页面还没就绪，后面还有补投 */ });
      } catch (e) { /* 同上 */ }
      // JS 那一半：既压变量又量宽度；页面没就绪时 executeJavaScript 会 reject，忽略即可。
      try {
        var q = wv.executeJavaScript(HARNESS_WIDE_PIN_JS);
        if (q && q.catch) q.catch(function () { /* 同上 */ });
      } catch (e) { /* 同上 */ }
    };
    apply();
    if (wv.getAttribute('data-wide-hook') !== '1') {
      wv.setAttribute('data-wide-hook', '1');
      // 冷启动时引擎要十几秒才渲染完，靠这两个事件在页面真正加载时补投
      try { wv.addEventListener('dom-ready', apply); } catch (e) { /* ignore */ }
      try { wv.addEventListener('did-finish-load', apply); } catch (e) { /* ignore */ }
    }
    // SPA 渲染晚于 did-finish-load：再补两次（重复插入同一条 CSS 无害）
    setTimeout(apply, 1500);
    setTimeout(apply, 4000);
  } catch (e) { /* 加宽失败不影响功能 */ }
}

// ── 底部菜单栏收进顶栏（2026-09-20，用户要求）──────────────────────────────
// 需求原文：「把场景下面的菜单 有个序号开关移到最顶的菜单栏，下面的菜单栏不要了以便于节省空间，
//            最下面的窗口下边框向下扩展占满原来的下部菜单」。
// 底部那条 `#scenario-footer`（「菜单」+「序号：开/关」）里只有一个开关，却占了一整条 40px 的横条；
// 把开关搬到顶栏、底栏整个删掉，`#grid` 是 `flex: 1; min-height: 0`，底栏一走它自动向下撑满
// （`#scenario-view` 的 10px 内边距保留，和左右上一致）→ 最下排面板的下边框就落到原底栏的位置。
//
// 为什么放 renderers.js（而不是改 index.html / renderer.js）：本文件随标题栏「⟳」重载 ⇒ **点 ⟳ 就生效，
// 不必重启 GUI**；改 `index.html` / `renderer.js` 是外壳，必须重启。与上面 decorateBrand /
// decorateScenarioIcons 同一个理由（renderer.js 里的注释也写着这条）。
// ⚠ 只**搬节点**、不新建按钮：renderer.js 里 `#sf-badges` 的 click 监听绑在按钮本体上，
//   `applyBadges()` 也是按 id 找它写文字（『序号：开/关』）——同一个节点搬过去，监听与文字更新都跟着走，
//   renderer.js 一行都不用改（改它就等于要重启）。幂等：重复执行只是再确认一次位置。
function moveSceneToggleToTopbar() {
  try {
    const btn = document.getElementById('sf-badges');
    if (btn) {
      const controls = document.querySelector('#titlebar .titlebar-controls');
      if (controls && !controls.contains(btn)) {
        btn.classList.remove('sf-btn');                       // 底栏的样式换成顶栏按钮的样式
        btn.classList.add('tb-btn', 'tb-tools', 'tb-badges');
        btn.title = '显示/隐藏窗口序号徽标（原底部菜单，已收进顶栏）';
        const ref = document.getElementById('btn-refresh');   // 排在「⟳ 刷新当前场景」右边（同为场景级操作）
        if (ref && ref.parentNode === controls) controls.insertBefore(btn, ref.nextSibling);
        else controls.insertBefore(btn, controls.firstChild);
        // 亮不亮跟着文字走（renderer.js 的 applyBadges 只改文字，不给状态）：开=高亮，关=普通
        const sync = function () {
          try { btn.dataset.on = /开/.test(btn.textContent) ? '1' : '0'; } catch (e) { /* ignore */ }
        };
        sync();
        btn.addEventListener('click', function () { setTimeout(sync, 0); });
      }
    }
    const footer = document.getElementById('scenario-footer');   // 底栏整个不要了
    if (footer && footer.parentNode) footer.parentNode.removeChild(footer);
  } catch (e) { /* 收纳失败不影响功能（最坏情况 = 还是原来那条底栏） */ }
}

/**
 * 2026-10-24（宿主：「把序号外观远程控制 放在⋯里」）——
 * 把这三个顶栏按钮藏起来（**只加 class，不删节点**）：
 *   ① renderer.js 的点击监听、`applyBadges()` 的文字同步都绑在节点本身上 ⇒ 节点必须留着；
 *   ② ⋯ 菜单里那三行就是替宿主 .click() 这个隐藏按钮 ⇒ 点一次走的是原来同一套逻辑，零改动；
 *   ③ 幂等：反复调用只是再确认一次 class。id 找不到（老外壳）就安静跳过。
 */
function hideMovedTopbarButtons() {
  try {
    ['btn-remote', 'btn-theme', 'sf-badges'].forEach(function (id) {
      var b = document.getElementById(id);
      if (!b) return;
      b.classList.add('tb-moved');
      b.setAttribute('data-moved-to', 'more-menu');
    });
  } catch (e) { /* 藏不掉就还是留在顶栏，不影响功能 */ }
}

/**
 * 自动装标签栏交互（不需要外壳配合）。
 * 为什么要这一段：外壳 renderer.js 里那次调用要**重启 GUI** 才生效，而热更新只重跑本文件。
 * 于是这里自己兜底：
 *   ① 把老外壳给标签设的 HTML5 `draggable` 摘掉 —— 它的 dragstart/drop 监听还在，但 draggable=false
 *      之后 dragstart 永远不会触发 ⇒ 老 DnD 自动失效，不会和新指针拖拽抢事件；
 *   ② 顺序照样能存：新外壳走主进程（setSceneOrder），老外壳退回 localStorage 的老 key
 *      （老外壳开机就读这个 key，所以**重启也不会复位**）。
 * 开机时标签可能还没建出来（外壳 init 是异步的）⇒ 由下面的轻量轮询补上，装好即停。
 */
// ===== 场景标签「正在工作」光效（2026-09-29 立；用户要求：场景的 AI 在跑要发光，它派子代理时也要亮）=====
// 数据源（不用动 main.js / preload.js，纯读文件）：
//   <DSH_HOME>\storages\session_projcache\sessions\<会话id>.json —— 引擎**按会话**实时写的状态缓存（明文 JSON）。
//   判定字段：record.rows.sessionStats.val.openStep（有值 = 有一步正开着 = 真在跑）+ pendingCalls（有在飞的工具调用）。
//   为什么不用"日志文件时间"：一次 LLM 步可能好几分钟不落盘，时间法会闪；openStep 全程为真。
//   （2026-09-29 实测：全机唯一在跑的会话 openStep={"turn":24,"step":13,…}，其余 171 条全是 null。）
//   子代理：父会话在等子代理时 openStep 一直开着 ⇒ **父场景标签照样亮** —— 正是用户要的"派出去也要有光效"。
//   子代理（2026-09-29 补齐）：父会话自己的记录里 `subagentCatalog.val.head.values[].childId` 就是它派出去的子会话 id
//     （引擎侧真身是会话 header 的 `parentSession`，但会话文件是 zstd 压缩的读不了；这个投影是明文，可直接读）
//     ⇒ 顺着它递归查子孙会话的在跑状态（最多两层）⇒ **父回合已结束、子代理还在跑时，父场景标签也亮** ✓
// 标签定位：#scenario-tabs .tab[data-sc-id="<场景id>"]；场景→面板 sessionId 用 app.listScenarios/getScenario 取，
//   60 秒刷一次映射（面板换了会话也能自动跟上）。
// ⚠ 幂等：⟳ 是热更新（本文件会被重新加载、DOM 不重载）⇒ 状态与计时器挂在 window.__dshSceneGlow 上，
//   每次重载只把 S.tick 指到新函数，**永远只有一个计时器**。
var GLOW_TICK_MS = 2500;
// 引擎用户数据目录（DSH_HOME）：**空 = 运行时从 app.getVersion().dataDir 取**（换电脑/换盘符都不用改这行），
// dataDir 由 main.js 的 app:version 返回（跟随 DSH_CUSTOMER_HOME，指 引擎数据\.dsh）；
// 老宿主没有 dataDir 时退回 engineDir + '\.dsh'，再没有就退回下面这个兜底值。2026-10-12 为"拷给别人/换机开箱即用"改。
var GLOW_HOME = window.__dshGlowHome || '';
var GLOW_HOME_FALLBACK = '<工作台>\\引擎数据\\.dsh';   // 2026-12-23 换机适配：占位符换成真实路径
async function glowHome() {
  if (GLOW_HOME) return GLOW_HOME;
  try {
    var v = (window.app && window.app.getVersion) ? await window.app.getVersion() : null;
    if (v && v.dataDir) { GLOW_HOME = v.dataDir; return GLOW_HOME; }
    if (v && v.engineDir) { GLOW_HOME = v.engineDir + '\\.dsh'; return GLOW_HOME; }
  } catch (e) { /* ignore */ }
  return GLOW_HOME_FALLBACK;
}
var GLOW_READ_WINDOW_S = 900;   // 状态文件 15 分钟没动过的会话连读都不读（一步不可能开 15 分钟）

function glowTabEl(sceneId) {
  var bar = document.getElementById('scenario-tabs');
  if (!bar) return null;
  return bar.querySelector('.tab[data-sc-id="' + sceneId + '"]');
}
async function glowMapRefresh(S) {
  if (Date.now() - (S.mapAt || 0) < 60000 && Object.keys(S.sidByScene || {}).length) return;
  if (!(window.app && window.app.listScenarios && window.app.getScenario)) return;
  var list = [];
  try { list = (await window.app.listScenarios()) || []; } catch (e) { return; }
  var map = {};
  for (var i = 0; i < list.length; i++) {
    var id = list[i] && list[i].id;
    if (!id) continue;
    try {
      var sc = await window.app.getScenario(id);
      map[id] = ((sc && sc.panels) || []).filter(function (p) { return p && p.sessionId; })
        .map(function (p) { return p.sessionId; });
    } catch (e) { /* ignore */ }
  }
  if (Object.keys(map).length) { S.sidByScene = map; S.mapAt = Date.now(); }
}
// 读一条会话的状态文件 ⇒ {busy, kids}
//   busy：openStep 非空（有一步开着）/ pendingCalls 非空（工具在飞）；**只有文件够新时才认**
//   子代理兜底：它自己是子代理（rows.subagent.identity 有值）且状态文件 ≤20 秒前刚写过 ⇒ 也算在跑
//     （子代理两步之间的缝隙可能既没 openStep 也没 pendingCalls，纯靠上面两条会闪）
//   kids：父会话记录里 subagentCatalog.val.head.values[].childId = 它派出去的子会话 id
//     ⚠ 即使父会话文件已经"不新"也要采 catalog —— 子代理长时间在跑时父会话自己是不写盘的
async function glowReadState(sid, wantCatalog) {
  var out = { busy: false, kids: [] };
  if (!(window.app && window.app.file && window.app.file.stat)) return out;
  var p = (await glowHome()) + '\\storages\\session_projcache\\sessions\\' + sid + '.json';
  var ageS = Infinity;
  try {
    var st = await window.app.file.stat(p);
    if (!st || !st.exists) return out;
    ageS = Date.now() / 1000 - (Number(st.mtime) || 0);
  } catch (e) { return out; }
  if (ageS > GLOW_READ_WINDOW_S && !wantCatalog) return out;
  try {
    var res = await window.app.file.read(p);
    var txt = (typeof res === 'string') ? res : (res && (res.text || res.data || res.content || res.body));
    if (!txt) return out;
    var rows = JSON.parse(txt).record.rows;
    var ss = rows && rows.sessionStats && rows.sessionStats.val;
    var isChild = !!(rows && rows.subagent && rows.subagent.val && rows.subagent.val.identity);
    if (ageS <= GLOW_READ_WINDOW_S && ss) {
      out.busy = !!(ss.openStep || (ss.pendingCalls && Object.keys(ss.pendingCalls).length));
      if (!out.busy && isChild && ageS <= 20) out.busy = true;
    }
    var cat = wantCatalog && rows && rows.subagentCatalog && rows.subagentCatalog.val;
    var vals = cat && cat.head && cat.head.values;
    if (Array.isArray(vals)) out.kids = vals.map(function (v) { return v && v.childId; }).filter(Boolean);
  } catch (e) { /* ignore */ }
  return out;
}
// 场景在跑 = 它自己的会话在跑 **或** 它派出去的子孙会话在跑（子代理干活时父场景标签也亮）
async function glowTick() {
  var S = window.__dshSceneGlow;
  if (!S) return;
  await glowMapRefresh(S);
  if (!S.kids) S.kids = {};
  // 每 60 秒重采一次"父会话 → 子会话"清单（顺带把子会话的子会话也收进来，最多两层）
  if (!S.watch || Date.now() - (S.watchAt || 0) > 60000) {
    var watch = [];
    Object.keys(S.sidByScene || {}).forEach(function (sc) { watch = watch.concat(S.sidByScene[sc] || []); });
    for (var pass = 0; pass < 2; pass++) {
      for (var w = 0; w < watch.length; w++) {
        var st = await glowReadState(watch[w], true);
        if (st.kids.length) {
          S.kids[watch[w]] = st.kids;
          st.kids.forEach(function (k) { if (watch.indexOf(k) < 0) watch.push(k); });
        }
      }
    }
    S.watch = watch; S.watchAt = Date.now();
  }
  var cache = {};
  async function busyOf(sid, seen) {
    if (sid in cache) return cache[sid];
    if (seen[sid]) return false;
    seen[sid] = 1;
    var st = await glowReadState(sid, false), busy = st.busy;
    var kids = S.kids[sid] || [];
    for (var i = 0; i < kids.length && !busy; i++) busy = await busyOf(kids[i], seen);
    cache[sid] = busy;
    return busy;
  }
  var ids = Object.keys(S.sidByScene || {});
  for (var n = 0; n < ids.length; n++) {
    var sids = S.sidByScene[ids[n]] || [], busy = false;
    for (var k = 0; k < sids.length && !busy; k++) busy = await busyOf(sids[k], {});
    var tab = glowTabEl(ids[n]);
    if (!tab) continue;                                    // 标签还没建出来 / 独立窗口里没有它
    if (busy === tab.classList.contains('tab-working')) continue;
    tab.classList.toggle('tab-working', busy);             // 只有状态变了才写 DOM，平时零开销
  }
}
// 幂等启动：状态与计时器挂 window.__dshSceneGlow ⇒ ⟳ 热更新后旧计时器跑的是新代码，永远只有一个计时器
function ensureSceneGlow() {
  var S = window.__dshSceneGlow = window.__dshSceneGlow || { sidByScene: {}, mapAt: 0 };
  S.tick = glowTick;
  if (!S.timer) {
    S.timer = setInterval(function () {
      try { (window.__dshSceneGlow && window.__dshSceneGlow.tick ? window.__dshSceneGlow.tick : function () {})(); }
      catch (e) { /* ignore */ }
    }, GLOW_TICK_MS);
  }
  try { S.tick(); } catch (e) { /* ignore */ }
}

function autoInitScenarioTabBar() {
  var nav = document.getElementById('scenario-tabs');
  if (!nav || !nav.querySelector('.tab')) return false;
  if (nav.getAttribute('data-tabbar') === TABBAR_VERSION) return true;   // 已装过（外壳那次也会命中这里）
  tabListOf(nav).forEach(function (t) { t.draggable = false; t.removeAttribute('draggable'); });
  var persist = function (ids) {
    try {
      if (window.app && window.app.setSceneOrder) window.app.setSceneOrder(ids);     // 新外壳：主进程是权威
      else localStorage.setItem('scenarioTabOrder', JSON.stringify(ids));            // 老外壳：老 key，重启能被读走
    } catch (e) { /* 存档失败不影响已经换好的位置 */ }
  };
  Promise.resolve(window.app && window.app.listScenarios ? window.app.listScenarios() : [])
    .then(function (list) {
      // 固定组（"first": true）从场景表里现取，跟外壳那次用同一份数据 ⇒ 规则一致
      var pinned = (list || []).filter(function (s) { return s && s.first; })
        .map(function (s) { return s.id; });
      initScenarioTabBar({ nav: nav, persist: persist, pinnedIds: pinned });
    })
    .catch(function () { initScenarioTabBar({ nav: nav, persist: persist, pinnedIds: [] }); });
  return true;
}
// 轮询只在"还没装上"时活着，装上就停；用 window 旗标防止 ⟳ 反复重载攒出多个定时器
function ensureScenarioTabBar() {
  if (autoInitScenarioTabBar()) return;
  if (window.__kunTabBarRetry) return;
  var tries = 0;
  window.__kunTabBarRetry = setInterval(function () {
    if (autoInitScenarioTabBar() || ++tries > 40) {   // 最多 ~12 秒，够外壳把标签建出来
      clearInterval(window.__kunTabBarRetry);
      window.__kunTabBarRetry = null;
    }
  }, 300);
}
function decorateShell() {
  // 标签栏放**最前**：上面这些装饰函数任何一个抛错都会截断本函数，而标签栏交互不能因此装不上。
  try { ensureScenarioTabBar(); } catch (e) { /* 装不上就是"老样子"，不影响别的功能 */ }
  try { ensureSceneGlow(); } catch (e) { /* 光效装不上就只是没有光效，不影响别的功能 */ }
  decorateBrand();
  decorateToolbarIcons();
  decorateScenarioIcons();
  decorateWebAi();          // 顶栏五个网页版 AI 图标 + 预热（⟳ 重跑幂等）
  moveSceneToggleToTopbar();
  hideMovedTopbarButtons(); // 2026-10-24：序号 / 外观 / 远程控制 已收进 ⋯ ⇒ 顶栏这三个按钮藏起来
  widenMainHarnessView();
}
// 脚本在 </body> 前加载 → DOM 已就绪；万一以后挪进 head，这里也能补上
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', decorateShell, { once: true });
} else {
  decorateShell();
}
// 场景分离窗口（主进程 loadFile 时带 ?solo=1&scene=<id>）里的引擎界面分区。
// ⚠ 2026-09-19 三次定稿：AI 面板**不再**共用这个分区了，一律走 panelPartition（见下）。
// 这个函数现在只服务"没带 sessionId 的面板"：主窗口退回 persist:harness，
// 分离窗口必须"一窗一分区"（否则两个窗口互相改写 localStorage['dsh.sessions.current']，
// 引擎用它记住"上次会话"，会把对方带到别的会话去）。
function soloHarnessPartition() {
  try {
    var q = new URLSearchParams(location.search);
    if (!q.get('solo')) return 'persist:harness';
    var sid = String(q.get('scene') || 'x').replace(/[^a-zA-Z0-9_-]/g, '');
    return 'persist:harness-solo-' + (sid || 'x');
  } catch (e) { return 'persist:harness'; }
}

// ★每个 AI 面板用哪个分区★ 2026-09-19 三次定稿（这一次是探针实测定的，别再往回合）：
// 引擎事实：面板显示哪个会话，取决于应用启动时从 localStorage['dsh.sessions.current'] 恢复的那一个
// （packages/api/session-controller/src/client/sessions/service.ts 的 persist 名），
// 而**一个分区里只有这一个键**——它不区分标签、不区分面板。
//   结论一：两个面板**共用**一个分区 ⇒ 那个键只能表示"最后动过的那个面板" ⇒ 谁也没法被稳定钉住
//     （用户实感：「切过来是别的会话」「左右两个窗口都变成同一个会话」）。
//   结论二（2026-09-19 探针实测，**推翻**旧结论）：全新分区里"写好这个键 + reload"是**能直接进会话的**——
//     隐藏 Electron + 真引擎实测（<盘根>:\DSH\工具\probe-seed\）：写入目标 sessionId 后 reload，
//     1.4 秒后 document.title 就变成目标会话、正文 231 → 23031 字符、不再停欢迎页。
//     旧注释里"新分区只能停在欢迎页"是**看太早**造成的误判（那次快照在 reload 后 1 秒内就下了结论）。
//   ✓ 所以最终方案：**一板一分区**（panelPartition）＋ 每个面板往**自己的**键里写目标 id、reload 一次。
//     分区私有 ⇒ 两边写的是两个不同的 localStorage ⇒ 互抢/互刷在结构上不可能（"每隔一会跳一下刷新"不会再有）。
//   ✓ 代价：每个面板**第一次**打开会先闪一下欢迎页（约 1–2 秒）再 reload 到位；之后键里已经是目标 ⇒ 直接进、不再 reload。
function panelPartition(meta) {
  try {
    var solo = false, sid = '';
    try {
      var q = new URLSearchParams(location.search);
      solo = !!q.get('solo');
      sid = String(q.get('scene') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    } catch (e) { solo = false; sid = ''; }
    var key = String((meta && meta.id) || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (meta && meta.sessionId && key) {
      // ① 带 sessionId（scenarios/*.json 里所有 AI 面板都必须带，见 scripts\sessions.mjs --check）：
      //    一板一分区；分离窗口再带上场景名，避免"同场景开两个窗口"时两个窗口共用一个分区。
      return solo ? ('persist:harness-panel-' + (sid || 'x') + '-' + key) : ('persist:harness-panel-' + key);
    }
    // ② 没带 sessionId：主窗口共用 persist:harness；分离窗口退回一窗一分区。
    return soloHarnessPartition();
  } catch (e) { return 'persist:harness'; }
}   // ★2026-10-15 从 data\stock\ 搬进 scripts\（进得了 backup 快照）
// ---- 买不了的板（2026-10-14 用户要求）：创业板 300/301、科创板 688/689 ----
// 这些票**只当板块参考**：不进机会池、不进机会事件、不弹窗，也不进「波段启动 / 超跌反弹」候选清单。
// （行情榜单快照照旧全收，方便复盘和看板块；情绪/涨停池是全市场口径，也不受影响。）
// 2026-10-14 追加：**北交所 43/83/87/88/920** 一并屏蔽 —— 权限门槛 50 万（创业板 10 万），
// 默认屏蔽这三类（门槛高、涨跌幅大）；要放开就把 noBuy 里的对应代码段删掉。
// 若哪天开了权限，从这里删掉对应前缀即可，**记得同步仓库侧 warehouse.py 的 NOBUY**。
var MK_NOBUY = ['300', '301', '688', '689', '43', '83', '87', '88', '920'];
var noBuy = function (code) {
  var c = String(code == null ? '' : code).replace(/^(sh|sz|bj)/i, '');
  return MK_NOBUY.some(function (p) { return c.indexOf(p) === 0; });
};

renderers.harness = (body, meta, head) => {
  body.classList.add('harness-panel');

  // 标题栏（标题行）加「重新加载」按钮 + 精简模式状态
  let wv = null;
  let hostTimer = null;   // 加载后 30s 注入兜底窗口
  let pinTimer = null;    // 常驻钉住重注入（5s）
  let disposed = false;   // 场景切换后停止一切注入
  let offReady = null;    // 引擎就绪事件订阅（引擎慢时不卡在"尚未就绪"）
  let readyHooked = false;
  const reloadBtn = el('button', 'file-refresh', '🔄 重新加载');
  reloadBtn.title = '重新加载对话窗口';
  reloadBtn.addEventListener('click', () => {
    if (wv) wv.setAttribute('src', wv.getAttribute('src') || '');
    else load();
  });
  const diag = el('span', 'harness-diag', '精简模式：注入中…');
  // 状态小字可点击 = 人工兜底：清掉本面板记住的会话 id，重新按会话名匹配一次。
  // 用途：万一绑错了会话（例如会话改名后被别处占用），用户点一下即可解绑重找，
  // 不用改代码、不用重启 GUI。（鼠标悬停有完整说明，见 injectFix 里的 diag.title）
  diag.style.cursor = 'pointer';
  diag.addEventListener('click', () => {
    try {
      if (!wv || !wv.executeJavaScript) return;
      // 只清本面板的绑定（键名带面板 id），别把其它 AI 面板的记忆一起清掉
      const js = "try{localStorage.removeItem('app_pin_bind_v2:" + PANEL_KEY + "')}catch(e){}; 'ok'";
      wv.executeJavaScript(js)
        .then(() => { try { wv.reload(); } catch (e) { /* ignore */ } })
        .catch(() => { /* ignore */ });
    } catch (e) { /* ignore */ }
  });
  if (head) {
    head.classList.add('file-head');
    const acts = el('div', 'file-head-acts ai-head-acts');
    // 顺序：按钮在左、状态小字在右。窄面板（如 Blender 的 1 列宽 AI 面板）下，
    // 长状态文字不再把按钮挤到换行/裁切；小字自身用省略号收尾（CSS .harness-diag）。
    acts.appendChild(reloadBtn);
    acts.appendChild(diag);
    head.appendChild(acts);
  }

  const msg = el('div', 'harness-loading', '正在加载对话窗口…');
  body.appendChild(msg);

  // 内嵌窗口只显示聊天框：隐藏左侧菜单栏、右侧详情列、对话区顶部标题栏、对话轨迹 turn rail、宽度拖条。
  // 主策略 = CSS 优先（不依赖 JS）：应用框架带内联 grid-template-columns 且含 minmax(0,1fr) 中列，
  // 用 !important 强制成 0 / 1fr / 0；标题栏 data-phase>header、拖条 data-width-handle、手柄 data-side 稳定属性。
  // 兜底 = JS 常驻（MutationObserver + 定时器）纠正 React 重渲染。
  const HARNESS_CHAT_CSS = [
    '[style*="grid-template-columns"][style*="minmax(0"]:not(:has(> [class*="_centerCol"])) { grid-template-columns: minmax(0, 1fr) !important; }',
    '[style*="grid-template-columns"][style*="minmax(0"]:has(> [class*="_centerCol"]) { grid-template-columns: 0px minmax(0, 1fr) 0px !important; }',
    '[style*="grid-template-columns"][style*="minmax(0"] [data-side="sidebar"], [style*="grid-template-columns"][style*="minmax(0"] [data-side="details"] { display: none !important; }',
    '[style*="grid-template-columns"][style*="minmax(0"] [data-phase] > header { display: none !important; }',
    '[style*="grid-template-columns"][style*="minmax(0"] [data-width-handle] { display: none !important; }',
    // 文字铺满：老写法 `[data-phase] { --dsh-chat-content-width: 100% !important }` 在引擎 0.1.6 上
    // **整条空转**（[data-phase] 不是会话相位容器、变量也不是在别处算的）——详见文件上方
    // 「会话列铺满」那段实测说明。现在改成盖 max-width + 沿祖先链压变量，与场景 0 共用同一组常量。
    HARNESS_WIDE_CSS
  ].join('\n');
  // 钉住脚本（幂等：已装则不再重复装定时器；webview 内部重载后 window 重置，可重新注入）
  // pinTarget 支持「会话名」或「会话名数组」：多候选按顺序匹配——① 标题完全相等 ② 包含匹配，
  // **匹配时忽略大小写与空格**（兼容「oa系统运维」↔「oa系统运维」↔「 OA 系统运维」）。
  // sessionTitle（可选）= 该会话的**完整真实标题**（从引擎会话索引里查到的原文），优先级最高、要求完全相等。
  // 每次注入都会刷新 window.__pinDiag（诊断），宿主面板会把结果写到标题行小字，便于排查。
  // 没写 pinTarget = 「不钉」（下面 clickItem 会直接什么都不做，交给用户自己选会话）。
  // 别再给缺省值塞历史默认「oa系统运维」：那会让主标签的「工作台」对话面板跑去找 OA 会话、
  // 甚至点到别的会话上去（2026-09-19 去掉这个默认值）。
  const rawPin = (meta && meta.pinTarget) || '';
  const pinTargets = (Array.isArray(rawPin) ? rawPin : [rawPin])
    .map(t => String(t == null ? '' : t).trim()).filter(Boolean);
  const PIN_TARGETS_JS = JSON.stringify(pinTargets);
  const PIN_SESSION_JS = JSON.stringify(String((meta && meta.sessionTitle) || '').trim());
  // ★会话 id = 身份校验（不再是"直达通道"）★ 2026-09-19 二次修正：
  //   场景 json 的 sessionId 是引擎真实 id（如 session-XXXXXXXX-…），面板拿它来**核对**
  //   「画面上这条会话是不是我要的那条」——因为会话行 DOM 里没有 id，只有标题，而本机真的
  //   存在过只差一个空格的孪生会话（`DSH 改造` / `DSH改造`），光凭标题会认错人。
  //   ⚠ 早先"写 dsh.sessions.current + reload 直达"的做法一度**删除**过（共用分区下两个面板互抢）；
  //     2026-09-19 三次定稿后**已按新前提重新启用**（一板一分区 ⇒ 各写各的键，见下方 ⓪）。
  //   ⚠ 早先"这些面板里侧栏压根不在 DOM 里、点行不可靠"的说法（2026-09-14）也已作废：
  //     2026-09-19 探针实测：侧栏会话行**加载后 1 秒内就在 DOM 里**（[role="treeitem"] 有 7~8 行），点行有效。
  const PIN_SESSION_ID_JS = JSON.stringify(String((meta && meta.sessionId) || '').trim());
  // 面板身份：分区现在是**一板一分区**（见 panelPartition 与 webview 处的说明），但"记住的会话标题"
  // 仍然按面板分键存 —— 面板重建、场景里换了会话 id 时它还要用，换分区不影响这个键的用途。
  const PANEL_KEY = String((meta && meta.id) || (meta && meta.scenario) || 'ai').replace(/[^A-Za-z0-9_-]/g, '') || 'ai';
  const PIN_PANEL_JS = JSON.stringify(PANEL_KEY);
  // ★拖文件进对话窗口（2026-09-23 用户要求）：webview 内部页面收 drop，把文件路径插进输入框
  //   （只插入、不自动发送，用户手动回车）。幂等：window.__kunDropGen 装过一次就不再装；
  //   webview 内部真重载时 window 重置 ⇒ 按新页面重新装一遍。
  //   路径链：guest 页面的 webUtils（引擎一般没暴露）→ File.path（老 Electron）→ text/uri-list / text/plain 兜底
  //   （系统文件拖拽 / 素材管理窗口 startDrag 拖回，dataTransfer 里都带 uri-list，能稳定拿到完整路径）。
  //   输入框 = 引擎 Composer 的 contenteditable（data-composer-input，Lexical 宿主），用 execCommand 插入
  //   会触发标准 InputEvent，Lexical 正常感知（只插文本、不拼文件名以外的任何东西）。
  const HARNESS_DROP_JS = `(() => {
    const GEN = 'kun-drop-v1';
    if (window.__kunDropGen === GEN) return;
    window.__kunDropGen = GEN;
    document.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer) return;
      try { ev.preventDefault(); } catch (e) { }
    });
    document.addEventListener('drop', (ev) => {
      if (!ev.dataTransfer) return;
      try { ev.preventDefault(); } catch (e) { }
      try { ev.stopPropagation(); } catch (e) { }
      const paths = [];
      const files = ev.dataTransfer.files || [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        let p = '';
        try { if (window.webUtils && window.webUtils.getPathForFile) p = window.webUtils.getPathForFile(f); } catch (e) { }
        if (!p) p = (f && f.path) || '';
        if (p) paths.push(p);
      }
      if (!paths.length) {
        let raw = '';
        try { raw = ev.dataTransfer.getData('text/uri-list') || ev.dataTransfer.getData('text/plain') || ''; } catch (e) { }
        String(raw).split(/\\r?\\n/).forEach((line) => {
          const s = line.trim();
          if (!s) return;
          let p = s;
          if (/^file:\\/\\//i.test(s)) {
            try { p = decodeURIComponent(s.replace(/^file:\\/\\//i, '').replace(/^\\/([A-Za-z]:)/, '$1').replace(/\\//g, '\\\\')); } catch (e) { }
          }
          if (p) paths.push(p);
        });
      }
      if (!paths.length) return;
      const el = document.querySelector('[data-composer-input]');
      if (!el) return;
      el.focus();
      try { document.execCommand('insertText', false, paths.join('\\n')); } catch (e) { }
    });
  })()`;
  const HARNESS_PIN_JS = `(() => {
    const TARGETS = ${PIN_TARGETS_JS};
    const SESSION_TITLE = ${PIN_SESSION_JS};
    const SESSION_ID = ${PIN_SESSION_ID_JS};
    const PANEL = ${PIN_PANEL_JS};
    // ⚠ 侧栏真实 DOM 结构（依据引擎源码 packages/client/ui-workspace/src/client/rows/Rows.tsx）：
    //   · 会话行  = div[role="treeitem"][aria-selected]  —— 没有 data-session-id 之类的 id 属性，
    //     标题在一个 <span class*="title"> 里，行内还有状态点/相对时间/菜单按钮（所以整行 textContent
    //     带着"3天前"这种尾巴，**不能拿整行文本做完全相等判断**）。
    //   · 分组头  = div[role="treeitem"][aria-expanded]（项目/工作区分组，点了只展开分组、不换会话）。
    //   因此：① 只认会话行，永不点分组头；② 只用"标题节点"的文本比对；③ 分组头只用来展开分组。
    // ⚠ 键里带上本面板"当前的钉会话配置"：改了场景（换会话 / 删掉绑定）就一定换键 ⇒
    //   旧记忆立刻失效。否则会出现"场景 json 里已经删了 id，面板还按记住的标题去点旧会话"的鬼绑定。
    const PIN_SIG = (SESSION_ID || SESSION_TITLE || (TARGETS || []).join('|') || 'none');
    const BIND_KEY = 'app_pin_bind_v2:' + PANEL + ':' + PIN_SIG;
    // ★幂等守卫（2026-09-19 三次定稿补）★：宿主每 5 秒会"轻量重注入"一次本脚本（好让 webview 内部
    //   重载后钉住仍生效），而下面装的是 setInterval ⇒ 每次注入都新装一轮，几分钟就能攒出几十个 4 秒循环，
    //   表现为面板状态小字周期性乱跳、空转扫 DOM（用户实感「每隔一会跳一下」）。
    //   同一份配置（GEN 里含面板名 + 钉会话签名）只装一次；重复注入只做一次轻量 tick（点一次 + 刷诊断）。
    //   webview 内部真重载时 window 重置 ⇒ GEN 自然失效 ⇒ 重新按新页面装一遍，语义不变。
    const GEN = 'pin_v3:' + BIND_KEY;
    if (window.__pinGen === GEN) { try { window.__pinTick && window.__pinTick(); } catch (e) { } return; }
    // 绑定 = 本面板上次钉成功的那条会话行的**精确标题**（DOM 里拿不到会话 id，标题就是最可靠的钥匙）；
    // 键名带面板 id，所以多个 AI 面板共用同一个浏览器分区也不会互相串。
    const readBind = () => { try { const s = localStorage.getItem(BIND_KEY); return s ? JSON.parse(s) : null; } catch (e) { return null; } };
    const saveBind = (title) => {
      try { if (title) localStorage.setItem(BIND_KEY, JSON.stringify({ title: String(title) })); } catch (e) { }
    };
    // ── localStorage['dsh.sessions.current'] 的读写（引擎用它记住"上次会话"）──
    // ★2026-09-19 三次定稿：写键 + reload 的"直达通道"**已按新前提重新启用**（见下方 ⓪）。
    //   前提变了：每个带 sessionId 的面板现在有**自己的分区**，本面板写的键只有本面板读得到，
    //   所以不会再出现"共用分区时代"的 8 秒级互抢 ⇒ 这条通道是本面板的首选钉法。
    //   （readSel 也重新可以当"本面板状态"用：它现在就是本面板自己分区里的值。）
    const SEL_KEY = 'dsh.sessions.current';
    const readSel = () => { try { return JSON.parse(localStorage.getItem(SEL_KEY) || 'null'); } catch (e) { return null; } };
    const writeSel = (id) => {
      try {
        const cur = readSel() || {};
        localStorage.setItem(SEL_KEY, JSON.stringify(Object.assign({}, cur, { sessionId: String(id) })));
        return true;
      } catch (e) { return false; }
    };
    // 重载次数记在 sessionStorage（**跨 reload 存活**，localStorage 会被应用改写、不适合计数）
    const RELOAD_KEY = 'app_pin_reloads';
    const readReloads = () => { try { return Number(sessionStorage.getItem(RELOAD_KEY) || 0) || 0; } catch (e) { return 0; } };
    const bumpReloads = () => { try { sessionStorage.setItem(RELOAD_KEY, String(readReloads() + 1)); } catch (e) { } };
    const clearReloads = () => { try { sessionStorage.removeItem(RELOAD_KEY); } catch (e) { } };
    // 「这个目标 id 已经自动 reload 过一次了」的标记（sessionStorage，跨 reload 存活，关掉 webview 就清）
    const AUTOKEY = 'app_pin_autoload_for';
    // ★ 节流时间戳也必须跨 reload 存活（2026-09-19 修）：原先记在 window.__pinReloadAt 上，
    //   reload 之后归零 ⇒ "两次之间至少隔 8 秒"实际失效 ⇒ 一个场景挂两个 AI 面板时，两边会
    //   连续互抢同一个当前会话键，抢输的一方重载次数很快用光，最终停在"选择工作区开始"的
    //   新建会话页（症状：切过来偶尔就是新画面）。
    const RELOAD_AT_KEY = 'app_pin_reload_at';
    const readReloadAt = () => { try { return Number(sessionStorage.getItem(RELOAD_AT_KEY) || 0) || 0; } catch (e) { return 0; } };
    const markReloadAt = () => { try { sessionStorage.setItem(RELOAD_AT_KEY, String(Date.now())); } catch (e) { } };
    // ── 跨面板「改键 + 重载」令牌：**一板一分区之后已无必要**，代码保留仅作诊断（refreshDiag 会显示它）。
    //    历史：共用分区（主窗口 persist:harness）里 dsh.sessions.current 只有一个值，同一时刻只允许
    //    一个面板改它，才需要这个令牌；现在各面板写各面板分区里的键 ⇒ 令牌恒为空、claimFree() 恒真。
    const CLAIM_KEY = 'app_pin_claim_v1';
    const CLAIM_TTL = 20000;
    const readClaim = () => { try { return JSON.parse(localStorage.getItem(CLAIM_KEY) || 'null'); } catch (e) { return null; } };
    const claimFree = () => {
      const c = readClaim();
      if (!c || !c.panel) return true;
      if (String(c.panel) === String(PANEL)) return true;
      return (Date.now() - Number(c.at || 0)) > CLAIM_TTL;
    };
    const takeClaim = () => { try { localStorage.setItem(CLAIM_KEY, JSON.stringify({ panel: String(PANEL), at: Date.now() })); } catch (e) { } };
    const dropClaim = () => {
      try { const c = readClaim(); if (c && String(c.panel) === String(PANEL)) localStorage.removeItem(CLAIM_KEY); } catch (e) { }
    };
    // 重载预算（只在本面板**自己分区**的 sessionStorage 里计数，不会被对侧清零）：
    // 前 3 次间隔 ≥8 秒（正常情况下第一次就到位），第 4~5 次转慢车道 ≥25 秒（目标 id 失效时别狂刷），
    // 用完就只走 ① 点侧栏会话行，不会再无休止重载。
    const RELOAD_MAX = 5;
    const reloadGap = () => (readReloads() >= 3 ? 25000 : 8000);
    // ⚠ 归一化**必须保留空格**（只把连续空白压成一个空格）：2026-09-19 实测本机存在"长得一样"的孪生会话
    //   （「DSH 改造」与「DSH改造」、「GUI 页面改造」与「GUI页面改造」），早先这里把空白**全部删掉**（只留字母），
    //   全删了 ⇒ 孪生会话的标题**完全相等** ⇒ 面板把"另一个几乎空白的同名会话"当成目标、还报"✓ 已钉绑定"
    //   ⇒ 用户看到的就是"切过来是空的新画面"（而存储里指向的确实是另一个会话 id）。
    const norm = (x) => String(x == null ? '' : x).toLowerCase().replace(/\\s+/g, ' ').trim();
    // ⚠ 教训（2026-09-14 当天踩过一次，别再犯）：**不要把搜索范围限制在某个"看起来像侧栏"的容器里**。
    //   实测 [data-side="sidebar"] 挂在拖拽手柄上、不是会话列表容器 → 限定范围后候选恒为空 →
    //   一个会话都点不到，面板就停在"新会话/欢迎页"（表现为"每个场景都切不进去"）。
    //   正确做法：全文档找，但 ① 排除聊天内容区（避免点到聊天记录里的同名字样）
    //            ② 绝不点分组头（[aria-expanded]，点了只展开分组）③ 会话行优先。
    const inChat = (e) => {
      try { return !!(e.closest && e.closest('[data-chat-flow],[data-phase]')); } catch (err) { return false; }
    };
    const clickTarget = (e) => (e.closest && e.closest('button,[role="button"],[role="option"],[role="treeitem"],a,li,[aria-selected]')) || e;
    const isRowLike = (e) => !!(e.closest && e.closest('[aria-selected],[data-session-id]'));
    const isGroupHead = (e) => {
      try { return !!(e.hasAttribute && e.hasAttribute('aria-expanded')); } catch (err) { return false; }
    };
    // 元素文本：会话行优先取行内标题节点（整行文本带"3天前"尾巴），其余用自身文本
    const readText = (e) => {
      try {
        if (e.querySelector) {
          const t = e.querySelector('[class*="title"]');
          if (t && t.textContent && t.textContent.trim()) return t.textContent.trim();
        }
      } catch (err) { /* ignore */ }
      return String((e && e.textContent) || '').replace(/\\s+/g, ' ').trim();
    };
    // 一行会话的"标题文本"（给诊断/记忆用）：标题节点 ＞ 按钮 aria-label 里的「标题」＞ 整行文本
    const rowTitle = (row) => {
      try {
        if (!row) return '';
        const t = row.querySelector ? row.querySelector('[class*="title"]') : null;
        if (t && t.textContent && t.textContent.trim()) return t.textContent.trim();
        const b = row.querySelector ? row.querySelector('[aria-label]') : null;
        if (b) {
          const m = String(b.getAttribute('aria-label') || '').match(/[「『"“]([^」』"”]{1,80})[」』"”]/);
          if (m && m[1].trim()) return m[1].trim();
        }
        return String(row.textContent || '').replace(/\\s+/g, ' ').trim();
      } catch (e) { return ''; }
    };
    // 页面标题 =「<会话名> — DSH 本地构建」：去掉后缀就是会话名（应用自己写的，最权威）
    const stripSuffix = (s) => String(s == null ? '' : s).replace(/\s*[—–\-]\s*DSH.*$/, '').trim();
    // 纯页签名（聊天区顶栏里第一个文本常常只是页签名"对话"），不能当成会话名
    const isTabLabel = (s) => /^(对话|chat|新视图|new view)$/i.test(String(s || '').trim());
    // 当前**已打开**的会话名。⚠ 顺序很重要（2026-09-14 修）：
    //   ① document.title —— 应用把会话名写在这里，最可靠（日志实证："oa系统运维 — DSH 本地构建"）
    //   ② 侧栏高亮行标题（侧栏多半没渲染，聊胜于无）
    //   ③ 聊天区顶栏文字 —— **放最后**：顶栏第一个文本往往是页签名「对话」，优先用它就会误报
    //      "未切到 · 对话"（状态小字显示错误，功能其实是好的）。
    // 都读不到时返回 ''（例如停在"新会话/欢迎页"）。
    const titleOf = () => {
      const dt = stripSuffix(document.title);
      if (dt && dt !== 'DSH 本地构建') return dt;
      try {
        const sel = document.querySelector('[aria-selected="true"]');
        const st = rowTitle(sel);
        if (st && st.length <= 60 && !isTabLabel(st)) return st;
      } catch (e) { /* ignore */ }
      try {
        const h = document.querySelector('[data-phase] > header');
        const ht = h ? String(h.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        if (ht && ht.length <= 60 && !isTabLabel(ht)) return ht;
      } catch (e) { /* ignore */ }
      return '';
    };
    // 这个会话名是从哪儿读来的（只用于诊断显示，便于判断状态小字是否可信）
    const titleSrc = () => {
      const dt = stripSuffix(document.title);
      if (dt && dt !== 'DSH 本地构建') return '页面标题';
      try {
        const st = rowTitle(document.querySelector('[aria-selected="true"]'));
        if (st && st.length <= 60 && !isTabLabel(st)) return '侧栏高亮行';
      } catch (e) { /* ignore */ }
      try {
        const h = document.querySelector('[data-phase] > header');
        const ht = h ? String(h.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        if (ht && ht.length <= 60 && !isTabLabel(ht)) return '聊天区顶栏';
      } catch (e) { /* ignore */ }
      return '读不到';
    };
    const findBest = (relaxed) => {
      // 全文档候选（排除聊天内容区；含"可点/可读"的常见节点）
      // relaxed=true 时不再排除聊天区：只在"严格找一遍没找到"时才用，保证绝不出现"一个都找不到"
      let all;
      try {
        all = document.querySelectorAll('div,button,span,a,li,p,[role="option"],[role="button"],[role="treeitem"],[aria-selected],[data-session-id]');
      } catch (e) { return null; }
      const cand = [];
      for (let i = 0; i < all.length; i++) {
        const e = all[i];
        try {
          const rowLike = isRowLike(e) || isRowLike(clickTarget(e));
          if (!relaxed && !rowLike && inChat(e)) continue;   // 聊天内容区：默认不点
          const raw = readText(e);
          if (!raw || raw.length > 160) continue;
          const n = norm(raw);
          if (!n) continue;
          const target = clickTarget(e);
          if (isGroupHead(target)) continue;            // 分组头：只用于展开分组，不当作会话
          cand.push({ el: e, t: raw, n: n, rank: rowLike ? 0 : 1 });
        } catch (err) { /* ignore */ }
      }
      if (!cand.length) return null;
      // ① 绑定标题 → ② 场景指定标题 → ③ 候选名；同一目标里"会话行优先、完全相等优先、文本越短越像行"
      const bind = readBind();
      const want = [];
      if (bind && bind.title) want.push({ n: norm(bind.title), by: '绑定标题:' + bind.title, exactOnly: true });
      if (SESSION_TITLE) want.push({ n: norm(SESSION_TITLE), by: '指定标题:' + SESSION_TITLE, exactOnly: true });
      for (let ti = 0; ti < TARGETS.length; ti++) want.push({ n: norm(TARGETS[ti]), by: '候选名:' + TARGETS[ti], exactOnly: false });
      for (let w = 0; w < want.length; w++) {
        const W = want[w];
        if (!W.n) continue;
        let best = null, bestKey = Infinity;
        for (let i = 0; i < cand.length; i++) {
          const c = cand[i];
          const exact = (c.n === W.n);
          if (!exact) {
            if (W.exactOnly) continue;
            if (c.n.indexOf(W.n) < 0 || c.n.length > 240) continue;
          }
          const key = c.rank * 1e6 + (exact ? 0 : 1e5) + c.n.length;
          if (key < bestKey) { bestKey = key; best = c; }
        }
        if (best) return { el: best.el, by: (best.n === W.n ? '完全相等 · ' : '包含 · ') + W.by };
      }
      return null;
    };
    const brief = (e) => String((e && (rowTitle(e) || e.textContent)) || '').replace(/\\s+/g, ' ').trim().slice(0, 36);
    const listCands = () => {
      const seen = {}, out = [];
      try {
        const els = document.querySelectorAll('[aria-selected],[data-session-id],[role="treeitem"],div,li,button');
        for (let i = 0; i < els.length && out.length < 12; i++) {
          const e = els[i];
          if (inChat(e)) continue;
          if (isGroupHead(e)) continue;
          const t = rowTitle(e);
          if (!t || t.length > 40) continue;
          if (seen[t]) continue;
          seen[t] = 1; out.push(t);
        }
      } catch (err) { /* ignore */ }
      return out;
    };
    const refreshDiag = (hit) => {
      const h = hit || findBest(false) || findBest(true);   // 与实际点击同一套判据（严格→放宽）
      window.__pinDiag = {
        targets: TARGETS,
        sessionTitle: SESSION_TITLE,
        sessionId: SESSION_ID,
        stored: (() => { const s = readSel(); return (s && s.sessionId) ? String(s.sessionId) : ''; })(),
        reloads: readReloads(),
        reloadMax: RELOAD_MAX,
        claim: (() => {
          const c = readClaim();
          return c ? (String(c.panel) + ' · ' + Math.round((Date.now() - Number(c.at || 0)) / 1000) + ' 秒前') : '';
        })(),
        claimFree: claimFree(),
        title: titleOf(),
        titleSrc: titleSrc(),
        matched: h ? brief(h.el) : '',
        by: h ? h.by : '',
        bound: readBind(),
        rows: (() => { try { return document.querySelectorAll('[aria-selected],[data-session-id],[role="treeitem"]').length; } catch (e) { return -1; } })(),
        clicked: !!window.__pinClickedAt,
        clickedAt: window.__pinClickedAt || 0,
        cands: listCands()
      };
    };
    refreshDiag(null);
    // 用渲染层独立标记（不能复用 __pinSet：主进程注入会先设它，会把这里的新逻辑顶掉）
    if (window.__pinSetR) return;
    window.__pinSetR = true;
    // 双保险：顺手占住 main.js 旧版脚本的标记位，让那份"扫全文档模糊点击"的老逻辑直接 return
    try { window.__pinSet = true; } catch (e) { /* ignore */ }
    let last = 0;
    const reveal = (el) => {
      const hidden = [];
      let n = el.parentElement;
      while (n) {
        if (n.style && n.style.display === 'none') { hidden.push(n); n.style.display = ''; }
        n = n.parentElement;
      }
      return hidden;
    };
    const fire = (el) => {
      const o = { bubbles: true, cancelable: true, view: window };
      try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (_) { }
      try { el.dispatchEvent(new MouseEvent('mousedown', o)); } catch (_) { }
      try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (_) { }
      try { el.dispatchEvent(new MouseEvent('mouseup', o)); } catch (_) { }
      try { el.dispatchEvent(new MouseEvent('click', o)); } catch (_) { }
    };
    const doClick = (hit) => {
      const c = hit.el.closest('button,[role="button"],[role="option"],[role="treeitem"],a,li') || hit.el;
      const hidden = reveal(c);
      fire(c);
      last = Date.now();
      window.__pinClickedAt = last;
      window.__pinLastHitTitle = rowTitle(c) || rowTitle(hit.el) || '';
      refreshDiag({ el: c, by: hit.by });
      hidden.forEach(function (h) { h.style.display = 'none'; });
    };
    // 兜底：会话列表若被折叠/隐藏，虚拟列表可能因容器 0 尺寸而不渲染任何列表项（DOM 里找不到）
    // 处理：临时注入样式强制显示侧栏 → 等 React 渲染 → 点击 → 立刻恢复隐藏（用户看不到闪动）。
    // ⚠ 这条规则是实测有效的版本（display:flex + min-width:0）。上一版改成 position:fixed/visibility:hidden
    //   后虚拟列表不再渲染列表项 → 反而"一个会话都切不进去"，已回退，别再改。
    let forceTimes = 0, forceStyle = null;
    const forceShow = () => {
      if (forceStyle) return;
      try {
        forceStyle = document.createElement('style');
        forceStyle.textContent = '[data-side="sidebar"]{display:flex!important;min-width:0!important}';
        document.head.appendChild(forceStyle);
      } catch (e) { forceStyle = null; }
    };
    const forceHide = () => { try { if (forceStyle) { forceStyle.remove(); } } catch (e) { /* ignore */ } forceStyle = null; };
    // 是否已经钉住：按"侧栏高亮行标题"判断（权威），命中绑定标题/指定标题/候选名都算到位
    // 画面证据：标题对 ≠ 画面已打开。2026-09-19 探针实测（全新分区 + 只写当前会话键）：
    //   document.title 已经是目标会话名、存储里也指向目标，但**画面仍是「探索未至之境 / 选择一个工作区开始」**
    //   （路由停在 / 没进会话）⇒ 旧判据会认为"已钉住"从而**永不修复**。所以必须再要一条画面证据。
    const hasFlow = () => { try { return !!document.querySelector('[data-chat-flow],[data-phase]'); } catch (e) { return false; } };
    const welcomeish = () => {
      try {
        const b = (document.body && document.body.innerText) || '';
        return b.indexOf('探索未至之境') >= 0 || b.indexOf('选择一个工作区开始') >= 0;
      } catch (e) { return false; }
    };
    const titlePinned = () => {
      const t = norm(titleOf());
      if (!t) return false;
      let ok = false;
      const bind = readBind();
      if (bind && bind.title && t === norm(bind.title)) ok = true;
      if (!ok && SESSION_TITLE && t === norm(SESSION_TITLE)) ok = true;
      if (!ok) {
        for (let i = 0; i < TARGETS.length; i++) {
          const T = norm(TARGETS[i]);
          if (T && t.indexOf(T) >= 0) { ok = true; break; }
        }
      }
      if (!ok) return false;
      // 标题对上之后再看一眼画面：没有对话流、且还在欢迎/选工作区页 ⇒ 不算钉住（交给侧栏点击那条路）
      if (!hasFlow() && welcomeish()) return false;
      return true;
    };
    // 侧栏只渲染「当前会话所属工作区分组」的行，其他分组的行不在 DOM 里 →
    // 必须先把折叠的分组展开，目标会话行才会出现（这是「切场景钉不住」的根因）
    let expandedByUs = [];
    const collapsedGroups = () => {
      const out = [];
      const gs = document.querySelectorAll('[role="treeitem"][aria-expanded]');
      for (let i = 0; i < gs.length; i++) {
        if (gs[i].getAttribute('aria-expanded') === 'false' && expandedByUs.indexOf(gs[i]) < 0) out.push(gs[i]);
      }
      return out;
    };
    let tries = 0;
    const clickItem = () => {
      // 解绑状态（场景里没给 id / 标题 / 候选名，也没有记住的绑定）→ 什么都不做：
      // 不点侧栏、不展开分组、不强制显隐，面板就停在当前会话，由用户自己选。
      if (!SESSION_ID && !SESSION_TITLE && !(TARGETS && TARGETS.length)) {
        const bU = readBind();
        if (!bU || !bU.title) { refreshDiag(null); return; }
      }
      // 「已钉住」只看**本面板画面**这一条证据（2026-09-19 三次定稿）。
      //   ⚠ 判"成没成"不能用存储值：一板一分区之后 dsh.sessions.current 确实是本面板自己的了，
      //   但"键写对了"不等于"应用已经切过去"（reload 尚未发生时两者必然不一致）⇒ 画面才是唯一判据。
      //   标题证据本身也有死角（应用停在空会话/欢迎页时 document.title 可能还没改），所以 titlePinned() 里
      //   额外要求「有对话流」或「不在欢迎页」——两条合起来才判到位。
      //   下面这个存储值只用于状态小字；写键之前要跟它比一次（见 ⓪）。
      const storedNow = (() => { try { const s = readSel(); return (s && s.sessionId) ? String(s.sessionId) : ''; } catch (e) { return ''; } })();
      if (titlePinned()) {            // 已在这个会话上 → 不再点击、不再折腾侧栏
        // 到位后把"这次钉住的精确标题"记下来（DOM 里没有会话 id，标题就是钥匙）：
        // 以后先按这条标题找，会话列表顺序/分组折叠变化都不会再找错。
        try {
          const b0 = readBind();
          const exact = (window.__pinLastHitTitle || '').trim();
          const cur = (titleOf() || '').trim();
          const remember = cur || exact;
          if (remember && (!b0 || b0.title !== remember)) saveBind(remember);
        } catch (e) { }
        clearReloads();               // 到位即清零本面板的重载预算（本分区只有本面板，清零不会让对侧无限刷）
        dropClaim();                  // ★ 到位即让位：让另一个 AI 面板去改当前会话键（两边各一次就都到位）
        last = Date.now();
        refreshDiag(null);
        return;
      }
      if (Date.now() - last < 1500) return;
      // ⓪ 直达通道（写**本面板自己分区**的 dsh.sessions.current + reload 一次）★2026-09-19 三次定稿·重新启用★
      //   早先删掉它，是因为"两个面板共用 persist:harness、键只有一个值"⇒ 互抢 + 8 秒级对刷
      //   （用户实感「每隔一会跳一下刷新、一打字就断」）。
      //   现在每个带 sessionId 的面板有**自己的分区**（webview 的 panelPartition(meta)）⇒
      //   本面板写的键只有本面板读得到 ⇒ 互抢在结构上不可能 ⇒ 这条通道重新成为**首选**钉法。
      //   探针实测（<盘根>:\DSH\工具\probe-seed\，全新分区）：写目标 id + reload ⇒ 1.4 秒落在目标会话。
      //   预算：最多 RELOAD_MAX 次、两次之间隔 reloadGap()（sessionStorage 计数，跨 reload 存活，
      //   而且只在**本分区本面板**里，不会再被对侧清零）。用完就退回 ① 点侧栏会话行，不会无休止重载。
      //   ⚠ 判"到没到位"仍然只看本面板画面（titlePinned）—— 那是唯一可信的本面板状态；
      //     这里读键只用于判断"要不要写"，不用于判断"成没成"。
      // 2026-11-01 宿主反馈「每 3 秒自动刷新」⇒ 这里不再自动整页 reload：
      //   只给「未钉上」提示条，用户点它才刷新（手动 ⟳），避免面板自己不停重刷。
      const showPinNeedRefresh = () => {
        try {
          let tip = body.querySelector('.pin-need-refresh');
          if (!tip) {
            tip = document.createElement('div');
            tip.className = 'pin-need-refresh';
            tip.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9999;max-width:420px;padding:10px 14px;' +
              'border:1px solid rgba(251,191,36,.65);background:rgba(32,24,8,.96);color:#fde68a;border-radius:10px;' +
              'font:13px/1.55 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.45);cursor:pointer';
            tip.textContent = '⚠ 会话还没钉上（目标已写入，需刷新一次生效）· 点这里手动刷新';
            tip.title = '不会再自动刷新；点一下才刷新';
            tip.addEventListener('click', () => { try { location.reload(); } catch (e) { } });
            body.appendChild(tip);
          }
        } catch (e) { /* ignore */ }
      };
      if (SESSION_ID) {
        const curSel = (() => { try { const s = readSel(); return (s && s.sessionId) ? String(s.sessionId) : ''; } catch (e) { return ''; } })();
        if (curSel !== String(SESSION_ID) && readReloads() < RELOAD_MAX && (Date.now() - readReloadAt()) > reloadGap()) {
          // ★2026-12-11 宿主反馈「把场景换成新会话 id，重启工作台也不进新会话」：
          //   11-01 的策略是"写键 + 只亮提示条，等用户点⟳"，宿主只会看到旧会话，以为没生效。
          //   改成：**同一个目标只自动 reload 一次**（记在 sessionStorage 的 AUTOKEY 里），
          //   第二次还不对就退回提示条 ⇒ 既不会像 9 月那样每分钟自刷，也不用宿主手点。
          const autoTried = (() => { try { return String(sessionStorage.getItem(AUTOKEY) || ''); } catch (e) { return ''; } })();
          bumpReloads();
          markReloadAt();
          if (writeSel(SESSION_ID)) {
            refreshDiag(null);
            if (autoTried !== String(SESSION_ID)) {
              try { sessionStorage.setItem(AUTOKEY, String(SESSION_ID)); } catch (e) { }
              try { location.reload(); } catch (e) { showPinNeedRefresh(); }
              return;                                // reload 后脚本会重跑：那时键已是目标，应用直接进会话
            }
            showPinNeedRefresh();                    // 自动换过一次还没到位 ⇒ 交给用户手点
            return;
          }
        }
      }
      // 说明：走到这里只有一种情形 —— 标题还不像目标：可能应用还在加载（下一轮就好）、
      //   会话行还没渲染（下面会展开分组 / 临时显示侧栏）、或该会话 id 已失效（被归档/删除）。
      // ① 兜底：按标题在会话行里精确匹配（找不到时放宽再找一遍）
      let hit = findBest(false) || findBest(true);
      if (hit) { doClick(hit); forceHide(); return; }
      // 找不到会话行：逐个展开折叠的工作区分组（每轮展开一个，等 React 渲染下轮再找）
      const collapsed = collapsedGroups();
      if (collapsed.length) {
        expandedByUs.push(collapsed[0]);
        fire(collapsed[0]);
        refreshDiag(null);
        return;
      }
      // 分组都展开了仍找不到：侧栏被精简模式隐藏时虚拟列表可能整个不渲染 →
      // 临时让侧栏"有尺寸但不可见"，等渲染完再找（随后立刻恢复隐藏）。最多重试 6 轮。
      if (forceTimes < 6) {
        forceTimes++;
        forceShow();
        refreshDiag(null);
        setTimeout(() => {
          const h2 = findBest();
          if (h2) doClick(h2);
          forceHide();
        }, 900);
        return;
      }
      refreshDiag(null);
    };
    setTimeout(clickItem, 1000);
    // 切场景后先用 1.5s 快节奏重试 20 次（尽快到位），之后 4s 常驻守着
    const fastTimer = setInterval(() => {
      clickItem();
      if (++tries >= 20) clearInterval(fastTimer);
    }, 1500);
    setInterval(clickItem, 4000);
    setInterval(() => refreshDiag(null), 4000);
    // 幂等标记 + 轻量 tick：宿主每 5 秒的重注入只会调 __pinTick（点一次 + 刷一次诊断），
    // 不再新装定时器 —— 见脚本开头的守卫。webview 内部重载后 window 重置，这里会重新执行。
    window.__pinGen = GEN;
    window.__pinTick = () => { try { clickItem(); refreshDiag(null); } catch (e) { } };

    // ---- 聊天滚动锚定：面板展开/收起（webview 视口变大变小）时稳住聊天内容 ----
    // 目的：展开瞬间不要"内容乱跳"。规则：原本贴底 → 展开后仍贴底；否则保持原阅读位置。
    (() => {
      if (window.__expandAnchor) return;
      window.__expandAnchor = true;
      const findScroller = () => {
        let n = document.querySelector('[data-chat-flow]') || document.querySelector('[data-phase]');
        while (n && n !== document.body) {
          try {
            const cs = getComputedStyle(n);
            if (n.scrollHeight - n.clientHeight > 40 && /(auto|scroll)/.test(cs.overflowY)) return n;
          } catch (e) { /* ignore */ }
          n = n.parentElement;
        }
        return document.scrollingElement || document.documentElement;
      };
      window.addEventListener('resize', () => {
        const el = findScroller();
        if (!el) return;
        const wasBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 48;
        const prevTop = el.scrollTop;
        requestAnimationFrame(() => {
          try {
            if (wasBottom) el.scrollTop = el.scrollHeight;   // 原来贴底 → 继续贴底
            else el.scrollTop = prevTop;                     // 否则维持原来的阅读位置
          } catch (e) { /* ignore */ }
        });
      }, { passive: true });
    })();
  })();`;
  const HARNESS_FIX_JS = `(() => {
    const pick = () => {
      // 页面唯一带内联 grid-template-columns 且含 minmax( 的元素就是应用框架（已实测 grids=1）。
      const all = document.querySelectorAll('[style*="grid-template-columns"]');
      for (let i = 0; i < all.length; i++) {
        const v = all[i].style.gridTemplateColumns || '';
        if (v.indexOf('minmax(') >= 0) return all[i];
      }
      return null;
    };
    let WIDE = '';   // 铺满诊断（「1列 1354/1386px」），每次 fix 刷新
    const fix = () => {
      const f = pick();
      if (!f) return false;
      // 会话列铺满（三重法的 ①+②，见文件上方「会话列铺满」那段实测说明）：每次 fix 都重算一次，
      // React 重渲染把 max-width 顶回去也能在一秒内纠回来；顺带把实测宽度留给下面的诊断。
      try { WIDE = ${HARNESS_WIDE_PIN_JS}; } catch (e) { /* ignore */ }
      // 单轨道：配合下方结构隐藏，仅剩的中心列占满整个框架；0.3.0 起框架给中心列写了 grid-column:2，
      // 必须保留三轨 0/1fr/0 才能让中心列站满；单轨会把中心列挤进隐式第二列，对话只占右半边。
      f.style.setProperty('grid-template-columns', f.querySelector(':scope > [class*="_centerCol"]') ? '0px minmax(0, 1fr) 0px' : 'minmax(0, 1fr)', 'important');
      // 结构法：定位中心列（含聊天流/会话），隐藏框架其余非定位子元素（侧栏列/详情列）
      let center = null;
      const flow = f.querySelector('[data-chat-flow]') || f.querySelector('[data-phase]');
      if (flow) {
        let n = flow;
        while (n && n.parentElement && n.parentElement !== f) n = n.parentElement;
        if (n && n.parentElement === f) center = n;
      }
      // 保护：中心列未定位到就不做结构隐藏，避免整面板空白
      if (center) {
        const kids = f.children;
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i];
          if (c === center) continue;
          let pos = 'static';
          try { pos = getComputedStyle(c).position; } catch (e) { /* ignore */ }
          if (pos === 'absolute') continue;
          c.style.setProperty('display', 'none', 'important');
        }
      }
      f.querySelectorAll('[data-side="sidebar"], [data-side="details"], [data-width-handle]').forEach(function (h) {
        h.style.setProperty('display', 'none', 'important');
      });
      f.querySelectorAll('[data-phase]').forEach(function (r) {
        // ⚠ 这里以前还有一行「r.style.setProperty('--dsh-chat-content-width','100%','important')」，
        //   2026-09-20 第三波删掉：本版 [data-phase] 是连接状态小圆点按钮，不是会话相位容器，
        //   写在上面的宽度变量压根到不了会话列（实测列仍被 clamp 到 887px）。宽度改由
        //   文件上方 HARNESS_WIDE_PIN_JS 直接盖 [data-chat-flow] / [data-composer-card] 的 max-width
        //   并沿祖先链压变量——**不再依赖 [data-phase] 这个会跟着版本漂移的锚点**。
        // 隐藏不含聊天流的子元素（即会话顶栏；body 含 [data-chat-flow]，保留）
        const kids = r.children;
        let hasFlow = false;
        for (let j = 0; j < kids.length; j++) {
          if (kids[j].querySelector('[data-chat-flow]')) { hasFlow = true; break; }
        }
        if (!hasFlow) return;
        for (let j = 0; j < kids.length; j++) {
          const c = kids[j];
          if (c.querySelector('[data-chat-flow]')) continue;
          c.style.setProperty('display', 'none', 'important');
        }
      });
      if (flow) {
        const sc = flow.parentElement;
        if (sc && sc.firstElementChild && sc.firstElementChild !== flow) {
          sc.firstElementChild.style.setProperty('display', 'none', 'important');
        }
      }
      return true;
    };
    fix();
    // ★幂等守卫（2026-09-20 第三波补）★：宿主会 dom-ready/did-finish-load 各投一次、之后连续 30 秒
    //   每 1.5 秒再投一次，不守卫就会攒出几十个 MutationObserver + 1 秒循环空转（pin_v3 那边踩过同一个坑，
    //   表现为面板小字周期乱跳 + 白扫 DOM）。现在：注入一次就 fix 一次（上面那行在守卫外），定时器只装一轮。
    if (!window.__kunFixOn) {
      window.__kunFixOn = 1;
      try { new MutationObserver(fix).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] }); } catch (e) {}
      setInterval(fix, 1000);
    }
    const all = document.querySelectorAll('[style*="grid-template-columns"]');
    const f2 = pick();
    const vals = [];
    for (let i = 0; i < all.length && i < 5; i++) vals.push(all[i].style.gridTemplateColumns);
    const rootEl = document.getElementById('root') || document.body;
    return JSON.stringify({
      found: !!f2,
      grid: f2 ? f2.style.gridTemplateColumns : '',
      grids: all.length,
      vals: vals,
      iframes: document.querySelectorAll('iframe').length,
      hasPhase: document.querySelectorAll('[data-phase]').length,
      hasChatFlow: document.querySelectorAll('[data-chat-flow]').length,
      wide: WIDE,   // 铺满实测：「1列 1576/1592px」= 铺满几列 · 列宽/可用宽（宿主把它显示在面板标题行）
      rootKids: rootEl ? rootEl.children.length : -1,
      title: document.title,
      url: location.href
    });
  })();
  // ---- 钉住「oa系统运维」会话：面板固定显示该会话，主窗口切换会话不跟随 ----
  ${HARNESS_PIN_JS}
  `;

  const injectFix = async () => {
    try { await wv.insertCSS(HARNESS_CHAT_CSS); } catch (e) { /* ignore */ }
    // 拖文件进对话窗口（幂等脚本，装上监听后重复执行只返回）
    try { await wv.executeJavaScript(HARNESS_DROP_JS); } catch (e) { /* ignore */ }
    let simplify = '';
    let wideTxt = '';
    try {
      const r = await wv.executeJavaScript(HARNESS_FIX_JS);
      let info = null;
      try { info = JSON.parse(r); } catch (e) { /* ignore */ }
      if (info && info.found) simplify = '精简 ✓';
      else if (info) simplify = '等界面…';
      // 铺满实测（例 `铺满 1列 1576/1592px`）：两者只差十几像素（我们留的那 16px）就是铺开了；
      // 还差几百像素说明页面里没有 [data-chat-flow]（引擎换版了）——见文件上方「会话列铺满」。
      if (info && info.wide) { simplify += (simplify ? ' · ' : '') + '铺满 ' + info.wide; wideTxt = info.wide; }
    } catch (e) { /* ignore */ }
    // 钉会话诊断：HARNESS_PIN_JS 每次注入都会刷新 window.__pinDiag，这里读回来显示在面板标题行
    let pinTxt = '钉会话: 检测中…';
    try {
      const d = await wv.executeJavaScript('window.__pinDiag || null');
      if (d && d.targets) {
        const want = [String(d.sessionTitle || '')].filter(Boolean).concat(d.targets || []).join(' / ');
        const nz = (s) => String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();   // ⚠ 保留空格：别把 'DSH 改造' 和 'DSH改造' 混成一个（同名孪生会话）
        // 面板当前显示的会话名（取自侧栏高亮行标题，权威）作为最终判据
        const live = String(d.title || '');
        const liveN = nz(live);
        const okName = (!!d.sessionTitle && liveN === nz(d.sessionTitle)) ||
          (d.targets || []).some(t => { const tn = nz(t); return tn && liveN.indexOf(tn) >= 0; });
        const boundOk = !!(d.bound && d.bound.title && liveN === nz(d.bound.title));
        const ok = boundOk || okName;
        const unbound = !d.sessionId && !d.sessionTitle && !(d.targets || []).length && !(d.bound && d.bound.title);
        pinTxt = unbound ? '○ 未绑定 · 面板自由选会话'
          : (boundOk ? '✓ 已钉绑定' : (ok ? '✓ 已钉' : ('未切到 · ' + (live || '读不到当前会话'))));
        if (unbound) diag.title = '该面板未绑定任何会话（场景 json 里没写 sessionTitle / sessionId / pinTarget）\n' +
          '面板停在它当前显示的会话上，不会被自动切换，也不再去找侧栏。\n' +
          '要重新绑定：给该面板补 sessionTitle + sessionId，再切一次场景即可（改了就会立刻生效）。';
        else diag.title = '该面板应对应的会话：' + want +
          '\n指定会话 id：' + (d.sessionId || '（未指定 · 靠标题匹配）') +
          '\n应用存储里的当前会话：' + (d.stored || '（空）') + (String(d.stored) === String(d.sessionId) && d.sessionId ? ' ✓ 一致' : '') +
          (d.reloads ? ('\n直达通道残留计数 ' + d.reloads + ' 次（该通道已停用）') : '') +
          '\n面板当前显示的会话：' + (live || '（读不到）') + (d.titleSrc ? ('（来源：' + d.titleSrc + '）') : '') +
          (d.bound && d.bound.title ? ('\n已记住的会话标题：' + d.bound.title) : '\n已记住的会话标题：（无 · 首次按名字找）') +
          '\n界面可识别会话行/选中行数：' + (d.rows == null ? '未知' : d.rows) +
          (d.matched ? ('\n已定位到会话行：' + d.matched + '（' + d.by + '）') : '\n未定位到目标会话行（分组折叠或列表未渲染）') +
          (d.cands && d.cands.length ? ('\n界面里能看到的会话/行：' + d.cands.join(' ｜ ')) : '\n界面里能看到的会话/行：（读不到）') +
          (wideTxt ? ('\n会话列铺满：' + wideTxt + '（列宽 / 可用宽；只差十几像素＝已铺满，差几百＝没铺上，多半引擎换版了）') : '') +
          '\n\n点击此处 = 忘掉记住的标题，重新按会话名匹配';
      }
    } catch (e) { /* ignore */ }
    diag.textContent = (simplify ? simplify + ' · ' : '') + pinTxt;
  };
  // 主进程通道注入（更可靠）：轮询 webview 的 webContentsId，让 main 直接注入并写日志
  // ⚠ 注意：main.js 注入脚本里**旧版**还带一套"扫全文档模糊匹配后点击"的钉会话循环
  //   （每 4s 点一次），它会和渲染层的新逻辑打架 —— 渲染层刚钉对，它又把面板点到
  //   聊天记录里含同名字样的随便一个元素上，于是"切场景后会话错乱/切不过去"。
  //   这里固定传一个**绝不可能匹配到任何元素**的哨兵目标（NUL 字符不会出现在任何 textContent 里），
  //   于是 main 侧只保留"注入布局修复 + 截图 + 日志"，点击权完全交给本文件的 HARNESS_PIN_JS。
  const mainInject = () => {
    try {
      if (!wv || !wv.getWebContentsId) return;
      const id = wv.getWebContentsId();
      if (id === -1 || typeof window.app.injectHarnessPanel !== 'function') return;
      window.app.injectHarnessPanel(id, '\u0000no-pin\u0000');
    } catch (e) { /* ignore */ }
  };

  const load = async () => {
    if (disposed) return;
    try {
      const ready = await window.app.isHarnessReady();
      if (!ready) {
        msg.textContent = 'Harness 引擎尚未就绪。请稍候或点击「重试」。';
        const retry = el('button', 'file-refresh', '🔄 重试');
        retry.addEventListener('click', () => { msg.textContent = '正在加载对话窗口…'; load(); });
        msg.appendChild(retry);
        // 引擎就绪事件一到就自动重新 load（只在还没订阅时挂一次；切场景时由 dispose 退订）
        if (!readyHooked && typeof window.app.onHarnessReady === 'function') {
          readyHooked = true;
          try {
            offReady = window.app.onHarnessReady(() => {
              if (disposed) return;
              msg.textContent = '引擎已就绪，正在加载对话窗口…';
              load();
            });
          } catch (e) { readyHooked = false; offReady = null; }
        }
        return;
      }
      const url = await window.app.getHarnessUrl();
      body.innerHTML = '';
      wv = document.createElement('webview');
      wv.className = 'harness-wv';
      // ⚠ 分区策略（2026-09-19 三次定稿·探针实测）：**带 sessionId 的面板一板一分区**（panelPartition）。
      //   探针证据（<盘根>:\DSH\工具\probe-seed\，隐藏 Electron + 真引擎 + 全新分区）：
      //   写入 dsh.sessions.current = 目标 id 后 reload ⇒ 1.4 秒即落在目标会话（标题、正文全对）。
      //   旧注释"独立分区会卡在欢迎页"是误判（当时快照取太早）；但旧注释另一半是对的：
      //   共用分区时"写键 + reload"必然互抢 ⇒ 那才是 2026-09-19「每隔一会跳一下刷新」的真因。
      //   ⇒ 现在两者合起来用：分区私有 + 各自写自己的键，既确定又不互抢。
      //   没带 sessionId 的面板仍然退回 soloHarnessPartition()（主窗口 = persist:harness，与主标签同分区）。
      wv.setAttribute('partition', panelPartition(meta));
      wv.setAttribute('allowpopups', '');
      wv.addEventListener('dom-ready', injectFix);
      wv.addEventListener('did-finish-load', injectFix);
      // 主进程通道 + 宿主定时兜底：加载后前 30 秒每 1.5 秒重注入
      hostTimer = setInterval(() => {
        if (disposed) return;
        if (!wv || !wv.getWebContentsId) return;
        if (wv.getWebContentsId() === -1) return;
        mainInject();
        injectFix();
      }, 1500);
      setTimeout(() => { if (hostTimer) clearInterval(hostTimer); }, 30000);
      // 常驻钉住：每 5 秒轻量重注入一次（webview 内部重载后钉住仍生效；脚本自身幂等）
      pinTimer = setInterval(() => {
        if (disposed) return;
        try { if (wv && wv.executeJavaScript) wv.executeJavaScript(HARNESS_PIN_JS + '\n' + HARNESS_DROP_JS).catch(function () { }); } catch (e) { /* ignore */ }
      }, 5000);
      wv.setAttribute('src', url);
      body.appendChild(wv);
    } catch (e) {
      msg.textContent = '加载失败：' + (e && e.message || e);
    }
  };
  load();
  // 场景切换清理：停止注入定时器（webview DOM 由 loadScenario 统一移除）
  return () => {
    disposed = true;
    if (hostTimer) clearInterval(hostTimer);
    if (pinTimer) clearInterval(pinTimer);
    if (offReady) { try { offReady(); } catch (e) { /* ignore */ } offReady = null; readyHooked = false; }
  };
};
// [已搬走] renderers['site-folder'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['site-preview'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['site-about'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['site-media'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['site-projects'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['site-urls'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// [已搬走] renderers['code-urls'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）
// ============ Blender 场景（blender）：实时画面 / 本地文件 ============
// 场景独立性：只走 window.app.blender 这一套 IPC，不读 OA 的任何数据。
// 画面来自主进程的抓帧进程（PrintWindow 抓 Blender 窗口 → JPEG），由本地静态服务直出，
// 渲染层只负责带时间戳轮询同一张图，所以帧数据不经过 IPC。

// Blender 实时画面（大窗口）
renderers['bl-live'] = (body, meta, head) => {
  const K = window.app && window.app.blender;
  body.classList.add('bl-live');
  let disposed = false, running = false;
  let stateTimer = null;

  const dot = el('span', 'bl-dot');
  const note = el('span', 'bl-note', '检测中…');
  let launchBtn = null, reembedBtn = null, closeBtn = null;
  if (head) {
    head.classList.add('file-head');
    const acts = el('div', 'file-head-acts');
    acts.appendChild(dot);
    acts.appendChild(note);
    launchBtn = el('button', 'file-refresh', '▶ 启动');
    launchBtn.title = '启动 Blender（自动开启 MCP 服务器，省去手点 N 面板）';
    closeBtn = el('button', 'file-refresh', '✕ 关闭');
    closeBtn.title = '关闭 Blender：先解除内置再退出；有未保存改动时它会自己弹保存提示';
    reembedBtn = el('button', 'file-refresh', '⧉ 重新内置');
    reembedBtn.title = '先把 Blender 放回桌面，再重新嵌进面板（画面异常时点这个）';
    acts.appendChild(launchBtn);
    acts.appendChild(closeBtn);
    acts.appendChild(reembedBtn);
    head.appendChild(acts);
  }

  const stage = el('div', 'bl-stage');
  const blank = el('div', 'bl-blank');
  const ico = document.createElement('img');
  ico.className = 'bl-blank-ico';
  ico.src = 'assets/blender-icon.png';
  ico.alt = 'Blender';
  blank.appendChild(ico);
  const blankTitle = el('div', 'bl-blank-t', 'Blender 未运行');
  const blankDesc = el('div', 'bl-blank-d', '点「启动」打开 Blender，它会自动嵌进这个面板，可以直接在里面建模改参数');
  const blankBtn = el('button', 'bl-blank-btn', '▶ 启动 Blender');
  blank.appendChild(blankTitle);
  blank.appendChild(blankDesc);
  blank.appendChild(blankBtn);
  stage.appendChild(blank);
  body.appendChild(stage);

  const doLaunch = async () => {
    if (!K) return;
    note.textContent = '正在启动 Blender…';
    blankDesc.textContent = '正在启动 Blender，请稍候（首次启动约 10 秒）…';
    const r = await K.launch();
    if (r && !r.ok) { note.textContent = '启动失败'; blankDesc.textContent = r.err || '启动失败'; return; }
    triedForRun = false;
    setTimeout(() => { refreshState(); }, 3000);
  };
  if (launchBtn) launchBtn.addEventListener('click', doLaunch);
  blankBtn.addEventListener('click', doLaunch);
  // ---------- 只内置模式 ----------
  // 面板不再做截图预览：直接把 Blender 主窗口 SetParent 进来，在里面直接操作。
  // 主进程侧保险：面板切走、GUI 关闭、GUI 崩溃都会把 Blender 释放回桌面。
  let embedded = false, embedBusy = false, embedRO = null, moveTimer = null, triedForRun = false;

  // 只回 CSS px（视口坐标）；主进程负责加上窗口内容区位置并换算成屏幕物理像素
  function panelRect() {
    const r = stage.getBoundingClientRect();
    return {
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height)
    };
  }
  function pushMove() {
    if (!embedded || !K || !K.embedMove) return;
    if (moveTimer) clearTimeout(moveTimer);
    moveTimer = setTimeout(() => { try { K.embedMove(panelRect()); } catch (e) { /* ignore */ } }, 120);
  }
  async function releaseEmbed() {
    if (embedRO) { try { embedRO.disconnect(); } catch (e) { /* ignore */ } embedRO = null; }
    window.removeEventListener('resize', pushMove);
    if (!embedded) return;
    embedded = false;
    stage.classList.remove('embedded');
    try { if (K && K.embed) await K.embed(false, null); } catch (e) { /* ignore */ }
  }
  async function embedNow() {
    if (!K || !K.embed || embedBusy || disposed || embedded) return;
    const rc = panelRect();
    if (rc.w < 80 || rc.h < 80) {          // 布局还没稳，等一拍再来，别用退化矩形去内置
      setTimeout(() => { if (!disposed) embedNow(); }, 350);
      return;
    }
    embedBusy = true;
    try {
      setDot('warn', '正在内置…');
      const r = await K.embed(true, panelRect());
      if (disposed) return;
      if (r && r.ok) {
        embedded = true;
        stage.classList.add('embedded');
        setDot('ok', '已内置 · 直接操作');
        if (window.ResizeObserver) { embedRO = new ResizeObserver(pushMove); embedRO.observe(stage); }
        window.addEventListener('resize', pushMove);
      } else {
        setDot('err', '内置失败：' + ((r && r.err) || '未知'));
      }
    } catch (e) {
      setDot('err', '内置异常');
    } finally {
      embedBusy = false;
    }
  }

  const setDot = (cls, text) => {
    dot.className = 'bl-dot ' + cls;
    note.textContent = text;
  };

  async function refreshState() {
    if (disposed || !K) return;
    let s = null;
    try { s = await K.state({ capture: false }); } catch (e) { s = null; }
    if (disposed) return;
    if (!s) { setDot('err', '状态未知'); return; }
    running = !!s.running;
    if (!running) {
      triedForRun = false;
      if (embedded) await releaseEmbed();
      setDot('off', '未运行');
      return;
    }
    if (embedded) { setDot('ok', '已内置 · 直接操作'); return; }
    if (!triedForRun && !embedBusy) { triedForRun = true; embedNow(); }
  }

  if (reembedBtn) reembedBtn.addEventListener('click', async () => {
    if (embedBusy) return;
    await releaseEmbed();
    triedForRun = false;
    await refreshState();
  });

  // ---------- 关闭 Blender ----------
  // 默认优雅关闭（Blender 自己会弹保存提示）。只有确认框里点了「确定」才强杀。
  const doClose = async () => {
    if (!K || !K.close || embedBusy) return;
    embedBusy = true;
    if (closeBtn) closeBtn.disabled = true;
    try {
      setDot('warn', '正在关闭 Blender…');
      let r = null;
      try { r = await K.close(); } catch (e) { r = null; }

      // 本地状态复位：窗口已经还给桌面了
      embedded = false;
      stage.classList.remove('embedded');
      if (embedRO) { try { embedRO.disconnect(); } catch (e) { /* ignore */ } embedRO = null; }
      window.removeEventListener('resize', pushMove);
      triedForRun = true;   // 关掉之后别自动又把它内置回来

      if (r && r.already) {
        setDot('off', '未运行');
      } else if (r && r.closed) {
        setDot('off', '已关闭');
      } else {
        setDot('warn', '已发送关闭请求');
        const force = window.confirm(
          'Blender 还没有退出。\n\n' +
          '通常是因为弹出了「是否保存」对话框，或者它正忙。\n\n' +
          '要强制结束 Blender 吗？未保存的内容会丢失。');
        if (force) {
          setDot('warn', '正在强制结束…');
          try { await K.close({ force: true }); } catch (e) { /* ignore */ }
        }
      }
    } finally {
      embedBusy = false;
      if (closeBtn) closeBtn.disabled = false;
    }
    setTimeout(refreshState, 900);
  };
  if (closeBtn) closeBtn.addEventListener('click', doClose);

  // 只内置模式：不再需要抓帧进程，进来就停掉它
  try { if (K && K.capture) K.capture(false); } catch (e) { /* ignore */ }

  stateTimer = setInterval(refreshState, 4000);
  refreshState();

  return () => {
    disposed = true;
    if (stateTimer) clearInterval(stateTimer);
    if (moveTimer) clearTimeout(moveTimer);
    if (embedRO) { try { embedRO.disconnect(); } catch (e) { /* ignore */ } embedRO = null; }
    window.removeEventListener('resize', pushMove);
    // 面板要没了 —— 必须把 Blender 还回桌面，否则窗口会跟着这个面板一起消失
    if (embedded) { try { if (K && K.embed) K.embed(false, null); } catch (e) { /* ignore */ } }
  };
};

// Blender 本地文件（工作区浏览：<盘根>:\blender\blender控制）
renderers['bl-folder'] = (body, meta, head) => {
  const K = window.app && window.app.blender;
  body.classList.add('bl-folder');
  let disposed = false, rel = '';

  const crumbs = el('div', 'file-crumbs', '加载中…');
  if (head) {
    head.classList.add('file-head');
    const acts = el('div', 'file-head-acts');
    acts.appendChild(crumbs);
    const openBtn = el('button', 'file-refresh', '📂');
    openBtn.title = '在资源管理器打开当前目录';
    openBtn.addEventListener('click', () => { if (K) K.open(rel ? rootPath + '\\' + rel.replace(/\//g, '\\') : rootPath); });
    acts.appendChild(openBtn);
    const upBtn = el('button', 'file-refresh', '⬆');
    upBtn.title = '返回上级';
    upBtn.addEventListener('click', () => { const i = rel.lastIndexOf('/'); load(i > 0 ? rel.slice(0, i) : ''); });
    acts.appendChild(upBtn);
    head.appendChild(acts);
  }
  const list = el('div', 'file-list');
  body.appendChild(list);
  let rootPath = '';

  const fmtSize = (n) => {
    if (n == null) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  };
  const fmtTime = (t) => {
    if (!t) return '—';
    const d = new Date(t * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  const icon = (name, isDir) => {
    if (isDir) return '📁';
    const n = String(name).toLowerCase();
    if (/\.blend\d?$/.test(n)) return '🟠';
    if (/\.(png|jpe?g|webp|exr|hdr)$/.test(n)) return '🖼️';
    if (/\.(mp4|mov|avi|mkv)$/.test(n)) return '🎬';
    if (/\.(obj|fbx|glb|gltf|stl|ply|abc|usd)$/.test(n)) return '🧊';
    if (/\.py$/.test(n)) return '🐍';
    if (/\.(zip|7z|rar)$/.test(n)) return '🗜️';
    return '📄';
  };

  async function load(nextRel) {
    if (disposed || !K) return;
    rel = nextRel || '';
    crumbs.textContent = rel ? rel.replace(/\//g, ' \\ ') : '加载中…';
    list.innerHTML = '';
    list.appendChild(el('div', 'file-empty', '加载中…'));
    let res = null;
    try { res = await K.files(rel); } catch (e) { res = null; }
    if (disposed) return;
    list.innerHTML = '';
    if (!res || !res.ok) {
      list.appendChild(el('div', 'file-empty', '无法读取：' + ((res && res.err) || '未知错误')));
      return;
    }
    rootPath = res.root || rootPath;
    crumbs.textContent = res.rel ? res.rel.replace(/\//g, ' \\ ') : 'Blender 工作区';
    crumbs.title = res.root + (res.rel ? '\\' + res.rel.replace(/\//g, '\\') : '');
    if (!res.rows.length) { list.appendChild(el('div', 'file-empty', '（空目录）')); return; }
    res.rows.forEach((it) => {
      const row = el('div', 'file-row' + (it.isDir ? ' dir' : ''));
      row.appendChild(el('span', 'bl-file-ico', icon(it.name, it.isDir)));
      row.appendChild(el('span', 'file-name', it.name));
      row.appendChild(el('span', 'file-meta', it.isDir ? '目录' : fmtSize(it.size) + ' · ' + fmtTime(it.mtime)));
      // 右键：在资源管理器里定位
      row.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        if (K) K.reveal(rel ? rel + '/' + it.name : it.name);
      });
      row.addEventListener('click', () => {
        if (it.isDir) load(rel ? rel + '/' + it.name : it.name);
        else if (K) K.open(rootPath + '\\' + (rel ? rel.replace(/\//g, '\\') + '\\' : '') + it.name);
      });
      list.appendChild(row);
    });
  }
  load('');
  const timer = setInterval(() => { if (!disposed) load(rel); }, 20000);
  return () => { disposed = true; clearInterval(timer); };
};
// [已搬走] renderers['file'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）
// =====================================================================================
// 场景「自我复盘」（self-review）：右上角浏览 <盘根>:\DSH\自我复盘（md 镜像，只读）
//                                 左上角大窗「单击即预览」（渲染 md + 跟读目录内相对链接）
// -------------------------------------------------------------------------------------
// 为什么另写一对面板，不复用现成的 file / site-folder：
//   1) file 面板单击 = 交给系统程序打开，且只认图/视频；md 是纯文本，这里要的是"单击 = 在左窗渲染"；
//   2) site-folder 的路径夹死在 SITE_DIR，预览走静态服务器（md 会被当纯文本吐出来）→ 不满足"渲染 md"；
//   3) 本场景就这两个面板互相配合：桥接用一个挂在 window 上的小对象 __SR + 两个自定义事件即可，
//      不碰别的场景，也不改 HARNESS_PIN_JS / styles 里任何既有规则。
// 数据来源：主进程 app.review（根＝REVIEW_DIR，路径夹在该目录内，只读，无写接口）。
// =====================================================================================
var SR_LABEL = ((window.app && window.app.paths && window.app.paths.reviewDir) || '自我复盘');
// ★2026-12-09★ 场景隔离（用户：「论文写作的预览窗口和知识库窗口不要和自我复盘的窗口串联」）：
//   以前 __SR 桥、sr-pick / sr-goto 事件、last 缓存键都是**全局唯一**的 ⇒ 同一个窗口里两个场景
//   都有 review-doc / review-files 面板时，点一边的文件会把另一边也带着换（就是那个「串联」）。
//   现在桥、事件、last 缓存全按场景 id 分区：同场景的两个面板照样互通，跨场景互不干扰。
var SR_SCENE = 'self-review';                    // 当前挂载的 review 面板属于哪个场景（各渲染器进来先设）
var SR_ROOTS = window.__SR_ROOTS || (window.__SR_ROOTS = {});   // 场景 → 浏览根（json 的 root 字段，缺省 = 复盘根）
function srSceneOf(meta) { return String((meta && meta.scenario) || 'self-review'); }
function srLastKey(scene) { return 'sr:' + String(scene || 'self-review') + ':last'; }
function srBridgeOf(scene) {
  var m = window.__SRMAP || (window.__SRMAP = {});
  var k = String(scene || 'self-review');
  if (!m[k]) m[k] = { scene: k };
  return m[k];
}
function srEvtOf(name, scene) { return name + ':' + String(scene || 'self-review'); }
function srRootOf(scene) { return SR_ROOTS[String(scene || 'self-review')] || ''; }

// ---------- 小工具（都带 sr 前缀，避免和工作台里的同名函数打架）----------
function srEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// 行内元素：`code` / **粗** / *斜* / ~~删~~ / [文字](链接)
function srInline(s) {
  var t = srEsc(s);
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  t = t.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  return t;
}
// 迷你 Markdown → HTML：标题 / 粗斜删 / 行内码 / 围栏码 / 有序无序表 / 复选框 / 表格 / 引用 / 分割线 / 链接
// （够用即止：档案与知识库这几篇就是标题 + 列表 + 表格 + 引用，不为它引入第三方库）
// 思维导图卡片（2026-12-10 宿主：笔记顶部的导图要「一块一块、有颜色、好看」）
//   围栏 ```mindmap，内容 {"title":"…","sections":[{"t":"一、…","items":["…","…"]}]}
//   渲染成网格卡片：每节一张卡，左侧色条 + 圆点 + 2–4 条要点；纯 CSS，无新依赖。
function srMindMap(mm) {
  if (!mm || !mm.sections || !mm.sections.length) return '';
  var PAL = ['#5b9dff', '#22c39b', '#f5a623', '#c084fc', '#f472b6', '#38bdf8', '#a3e635', '#fb923c'];
  var cards = mm.sections.map(function (s, i) {
    var c = PAL[i % PAL.length];
    var items = (s.items || []).slice(0, 4).map(function (t) { return '<li>' + srEsc(t) + '</li>'; }).join('');
    return '<div class="mm-card" style="--mm-c:' + c + '">' +
      '<div class="mm-t"><i></i>' + srEsc(s.t || '') + '</div>' +
      (items ? '<ul>' + items + '</ul>' : '') + '</div>';
  }).join('');
  return '<div class="mm"><div class="mm-hd">🗺 这张笔记讲了什么</div><div class="mm-grid">' + cards + '</div></div>';
}
function srMd(src) {
  var lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
  var html = [], i = 0, listOpen = false, para = [];
  function flushPara() {
    if (para.length) { html.push('<p>' + srInline(para.join(' ')) + '</p>'); para = []; }
  }
  function closeList() { if (listOpen) { html.push('</ul>'); listOpen = false; } }
  function cells(s) {
    return s.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); });
  }
  while (i < lines.length) {
    var ln = lines[i];
    // 思维导图卡片块（必须在通用围栏之前判断）
    if (/^\s*```mindmap\s*$/.test(ln)) {
      flushPara(); closeList();
      var mb = [], mj = i + 1;
      while (mj < lines.length && !/^\s*```\s*$/.test(lines[mj])) { mb.push(lines[mj]); mj++; }
      var mm = null;
      try { mm = JSON.parse(mb.join('\n')); } catch (e0) { mm = null; }
      html.push(srMindMap(mm));
      i = mj + 1; continue;
    }
    // 围栏代码块
    if (/^\s*(```|~~~)/.test(ln)) {
      flushPara(); closeList();
      var body = [], j = i + 1;
      while (j < lines.length && !/^\s*(```|~~~)\s*$/.test(lines[j])) { body.push(lines[j]); j++; }
      html.push('<pre class="sr-code"><code>' + srEsc(body.join('\n')) + '</code></pre>');
      i = j + 1; continue;
    }
    // HTML 注释（如导图块的 <!-- 导图:start --> 标记）不显示
    if (/^\s*<!--.*-->\s*$/.test(ln)) { flushPara(); closeList(); i++; continue; }
    // 表格：本行含 | 且下一行是 |---| 分隔行
    if (ln.indexOf('|') >= 0 && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*\|/.test(lines[i + 1])) {
      flushPara(); closeList();
      var head2 = cells(ln), trs = [], k = i + 2;
      while (k < lines.length && lines[k].trim() && lines[k].indexOf('|') >= 0) { trs.push(cells(lines[k])); k++; }
      html.push('<table class="sr-tb"><thead><tr>' + head2.map(function (c) { return '<th>' + srInline(c) + '</th>'; }).join('') +
        '</tr></thead><tbody>' + trs.map(function (r) {
          return '<tr>' + r.map(function (c) { return '<td>' + srInline(c) + '</td>'; }).join('') + '</tr>';
        }).join('') + '</tbody></table>');
      i = k; continue;
    }
    var h = ln.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flushPara(); closeList(); html.push('<' + 'h' + h[1].length + '>' + srInline(h[2]) + '</h' + h[1].length + '>'); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(ln)) { flushPara(); closeList(); html.push('<hr>'); i++; continue; }
    if (/^\s*>/.test(ln)) {
      flushPara(); closeList();
      var qb = [], m = i;
      while (m < lines.length && /^\s*>/.test(lines[m])) { qb.push(lines[m].replace(/^\s*>\s?/, '')); m++; }
      html.push('<blockquote>' + srMd(qb.join('\n')) + '</blockquote>');
      i = m; continue;
    }
    var li = ln.match(/^\s*[-*+]\s+(.*)$/);
    if (li) {
      flushPara();
      if (!listOpen) { html.push('<ul>'); listOpen = true; }
      var t = li[1], box = '', cb = t.match(/^\[( |x|X)\]\s+(.*)$/);
      if (cb) { box = '<span class="sr-cb">' + (cb[1].toLowerCase() === 'x' ? '☑' : '☐') + '</span> '; t = cb[2]; }
      html.push('<li>' + box + srInline(t) + '</li>');
      i++; continue;
    }
    var oli = ln.match(/^\s*\d+[.)]\s+(.*)$/);
    if (oli) {
      flushPara();
      if (!listOpen) { html.push('<ul class="sr-ol">'); listOpen = true; }
      html.push('<li>' + srInline(oli[1]) + '</li>');
      i++; continue;
    }
    if (!ln.trim()) { flushPara(); closeList(); i++; continue; }
    para.push(ln.trim()); i++;
  }
  flushPara(); closeList();
  return html.join('\n');
}
// 相对路径解析：支持 ./ 与 ../（文档里的相对链接、目录名都用它）
function srJoin(dir, p) {
  var s = String(p == null ? '' : p).replace(/\\/g, '/');
  try { s = decodeURIComponent(s); } catch (e) { /* 没转义就算了 */ }
  if (/^[a-zA-Z]:/.test(s)) return s.replace(/^[a-zA-Z]:[\\/]*/, '').replace(/\\/g, '/');   // 绝对路径 → 归一到"相对根"
  s = s.replace(/^\.\//, '');
  var parts = String(dir || '').split('/').filter(Boolean);
  s.split('/').forEach(function (seg) {
    if (!seg || seg === '.') return;
    if (seg === '..') parts.pop(); else parts.push(seg);
  });
  return parts.join('/');
}
function srParent(rel) {
  var p = String(rel || '').split('/').filter(Boolean);
  p.pop();
  return p.join('/');
}
function srSize(n) {
  var v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1048576) return (v / 1024).toFixed(v < 10240 ? 1 : 0) + ' KB';
  return (v / 1048576).toFixed(1) + ' MB';
}
function srTime(t) {
  var n = Number(t) || 0;
  if (!n) return '';
  var d = new Date(n * 1000), p = function (x) { return (x < 10 ? '0' : '') + x; };
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
// 主进程里"用系统程序打开 / 在资源管理器里显示"的接口名按存在性探测，避免写错名字静默失效
function srOpenPath(p) {
  var k = window.app || {}, a = k.app || {}, o = k.oa || {};
  var fn = a.openPath || o.openPath;
  if (typeof fn !== 'function') return false;
  try { fn(p); return true; } catch (e) { return false; }
}
function srRevealPath(p) {
  var k = window.app || {}, a = k.app || {}, o = k.oa || {};
  var fn = a.revealPath || o.openFolder;
  if (typeof fn !== 'function') return false;
  try { fn(p); return true; } catch (e) { return false; }
}
function srCopy(text) {
  try {
    var ta = document.createElement('textarea');
    ta.value = String(text == null ? '' : text);
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    var ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}
function srFull(rel, scene) {
  var root = srRootOf(scene || SR_SCENE);
  var p = String(rel || '').replace(/\//g, '\\');
  // ★2026-12-10 绝对根（盘符开头）⇒ 不再前缀 SR_LABEL，路径就是盘上的真地址（剪辑场景「工作区\剪辑」）
  if (/^[A-Za-z]:[\\/]/.test(String(root || ''))) {
    var absRoot = String(root).replace(/\//g, '\\');
    return p ? absRoot + '\\' + p : absRoot;
  }
  var full = root ? String(root).replace(/\//g, '\\') + (p ? '\\' + p : '') : p;
  return full ? SR_LABEL + '\\' + full : SR_LABEL;
}
// 复盘镜像的**绝对路径**：根目录就是 SR_LABEL 本身（不带结尾反斜杠），窗口二标题行 / ⧉ 都用它
function srAbs(rel, scene) { return srFull(rel, scene); }
// 操作提示（「✓ 已复制…」）并进**标题行**（用户要求）：原来挂在内容区底部，空着时也占一排（21px），
// 看着就像一条很粗的下边框、正文永远碰不到下沿。拿不到标题行时才退回内容区。
function srTipIn(head, body, before) {
  var t = el('span', 'sr-tip sr-head-tip');
  if (head) { if (before && before.parentNode === head) head.insertBefore(t, before); else head.appendChild(t); }
  else body.appendChild(t);
  var timer = 0;
  return function (msg, ms) {
    t.textContent = msg || '';
    t.title = msg || '';
    if (timer) clearTimeout(timer);
    if (msg && ms) timer = setTimeout(function () { t.textContent = ''; t.title = ''; }, ms);
  };
}

// ---------- 左上「文档预览」的文件分流（★2026-10-11★ 用户要求：预览能力从"只能看 md"扩到"能预览的全部文件"）----------
// 判据只看**扩展名**，并且判在渲染层（不在主进程）：
//   ① 主进程的 review:read 对**任何**文件都会回 utf8 正文（它只是额外标了个 text 标志），
//      "该不该按文本读"必须在这儿先判断 —— 否则 PDF / 图片会被当文本读成一屏乱码；
//   ② 判在渲染层 = 不用动 main.js = 改完 ⟳ 就生效，不用重启 GUI。
// 四类去处：
//   md / text        → 左窗自己渲染（md 走 srMd；txt/json/js/csv/log… 按原文 <pre> 显示）
//   image/video/audio/pdf/html → **整块交给通用预览渲染器**（renderers.view）：
//                      滚轮缩放、播放条、内核 PDF 阅读器、HTML 内嵌渲染都在它那儿，本场景一行都不重复写
//   opaque（docx/xlsx/pptx/zip/psd…）→ 内核渲染不了 ⇒ 明确提示卡 + 「用系统默认程序打开」按钮（不白屏、不静默失败）
//   认不出扩展名的    → 先按文本读，正文里出现 NUL/大量坏字符再退回"打不开"卡片（无后缀、.sample 这类）
var SR_EXT_TEXT = ['md', 'markdown', 'mdx', 'txt', 'text', 'json', 'jsonl', 'jsonc', 'ndjson', 'csv', 'tsv', 'log',
  'ini', 'cfg', 'conf', 'env', 'yaml', 'yml', 'toml', 'xml', 'srt', 'ass', 'vtt',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'css', 'scss', 'less', 'sql', 'py', 'ps1', 'psm1', 'bat', 'cmd',
  'sh', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'lua', 'typ', 'sample'];
var SR_EXT_HTML = ['html', 'htm', 'xhtml'];
var SR_EXT_IMAGE = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'];
var SR_EXT_VIDEO = ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi'];
var SR_EXT_AUDIO = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'];
// ★2026-10-13★ Office / WPS 文档单独成一类（以前算 opaque、只给提示卡）：
//   现在交给通用预览渲染器 → 主进程借本机 Office 转成 PDF → 内核 PDF 阅读器内嵌显示。
//   留在 SR_EXT_OPAQUE 里的只剩"真的没法在面板里看"的：压缩包、PSD、可执行文件、数据库、镜像、APK。
var SR_EXT_OFFICE = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'odt', 'ods', 'odp', 'wps', 'et', 'dps'];
var SR_EXT_OPAQUE = ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'psd', 'ai', 'exe', 'dll', 'msi', 'db', 'sqlite', 'bin', 'iso', 'apk'];
function srExtOf(p) {
  var m = /\.([A-Za-z0-9]+)$/.exec(String(p || '').trim());
  return m ? m[1].toLowerCase() : '';
}
function srKindOf(p) {
  var e = srExtOf(p);
  if (!e) return 'maybe-text';                       // 无后缀：先按文本试
  if (e === 'md' || e === 'markdown' || e === 'mdx') return 'md';
  if (SR_EXT_HTML.indexOf(e) >= 0) return 'html';    // HTML：看渲染效果（不是当源码看）
  if (SR_EXT_IMAGE.indexOf(e) >= 0) return 'image';
  if (SR_EXT_VIDEO.indexOf(e) >= 0) return 'video';
  if (SR_EXT_AUDIO.indexOf(e) >= 0) return 'audio';
  if (e === 'pdf') return 'pdf';
  if (SR_EXT_OFFICE.indexOf(e) >= 0) return 'office';   // Word/Excel/PPT：转 PDF 后内嵌显示
  if (SR_EXT_TEXT.indexOf(e) >= 0) return 'text';
  if (SR_EXT_OPAQUE.indexOf(e) >= 0) return 'opaque';
  return 'maybe-text';
}
// 二进制嗅探（只给"认不出扩展名"的文件用）：NUL 字节 = 一定是二进制；坏字符（U+FFFD，utf8 解不开的字节）
// 占比超过 5% 也算。真文本（哪怕是 GBK 的老笔记变成坏字符）不会满屏 NUL。
function srLooksBinary(text) {
  var s = String(text == null ? '' : text);
  if (!s) return false;
  if (s.indexOf('\u0000') >= 0) return true;
  var bad = (s.match(/\uFFFD/g) || []).length;
  return bad > 0 && bad / s.length > 0.05;
}
// 文件树里的小图标：一眼分清"点了会出图 / 会播 / 会渲染 / 打不开"
function srRowIcon(name) {
  var k = srKindOf(name);
  if (k === 'md') return '📄';
  if (k === 'image') return '🖼';
  if (k === 'video') return '🎞';
  if (k === 'audio') return '🔊';
  if (k === 'pdf') return '📕';
  if (k === 'office') return '📘';                   // Word/Excel/PPT：点开会在预览里转成 PDF
  if (k === 'html') return '🌐';
  if (k === 'text' || k === 'maybe-text') return '📃';
  return '🧩';                                       // opaque：要交给系统程序打开
}

// ---------- 右上角：文档树（目录＝单击进入，文件＝单击交给左窗预览，双击＝系统程序打开）----------
// ---- 剪辑工作流面板（2026-12-10 外核 T-052）----
//  契约（文档\剪辑场景-工作流缺口-v1.md §三 / §四.4）：
//   · 数据**只读** 剪辑库\视频工作流\<项目>\project.json + story/shotlist/assets/jobs/timeline；
//   · **所有写操作都调 工具\剪辑\剪辑.mjs**（校验/确认/推进/导出/清单），渲染层一个字节都不写；
//   · 六块：项目列表 / 阶段车（P0–P5 + 当前门）/ 分镜检查表 / 资产卡 / 时间线预演 / 导出。
//  为什么做成「一块面板六个页签」而不是六块面板：剪辑是**一条流水线**，页签顺序就是阶段顺序；
//  六块平铺会把 30 秒样片挤成六个小窗，反而看不出「现在卡在哪一步」。
renderers.film = function (body, meta, head) {
  var API = (window.app && window.app.film) || null;
  var FR = (window.app && window.app.file) || null;
  var ROOT = String((meta && meta.root) || '').replace(/[\\/]+$/, '');
  if (!ROOT) ROOT = '<工作台>/剪辑库/视频工作流';
  ROOT = ROOT.replace(/\\/g, '/');

  var STAGES = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
  var STAGE_NAME = { P0: '想法', P1: '故事', P2: '分镜', P3: '资产', P4: '生成', P5: '时间线', DONE: '已交付' };
  var TABS = [
    { id: 'list', label: '项目' },
    { id: 'stage', label: '阶段车' },
    { id: 'shots', label: '分镜检查表' },
    { id: 'assets', label: '资产卡' },
    { id: 'timeline', label: '时间线预演' },
    { id: 'export', label: '导出' }
  ];

  body.classList.add('film-wrap');
  var disposed = false, busy = false;
  var state = { projects: [], slug: '', tab: 'stage', cache: {}, lastOut: '', lastErr: '' };

  var elx = function (tag, cls, txt) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt !== undefined && txt !== null) n.textContent = String(txt);
    return n;
  };
  var pj = function (p) { return ROOT + '/' + p; };          // 项目内相对路径 → 绝对
  var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
  var fmtTime = function (sec) {
    sec = Number(sec) || 0;
    var m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return m + ':' + pad2(s);
  };
  var short = function (s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };

  // ---------- 工具条 ----------
  var bar = elx('div', 'film-bar');
  var sel = elx('select', 'film-sel');
  sel.title = '选一个工程（剪辑库\\视频工作流\\<项目>\\）';
  var bRe = elx('button', 'film-btn', '⟳'); bRe.title = '重新读盘'; bRe.type = 'button';
  var bCheck = elx('button', 'film-btn', '校验'); bCheck.title = '剪辑.mjs 校验 --项目 <名>'; bCheck.type = 'button';
  var bGate = elx('button', 'film-btn', '门放行'); bGate.title = '剪辑.mjs 推进 --项目 <名> --确认'; bGate.type = 'button';
  var bExp = elx('button', 'film-btn', '导出'); bExp.title = '剪辑.mjs 导出 --项目 <名>（写 ffmpeg 命令 + srt，不代跑）'; bExp.type = 'button';
  var bList = elx('button', 'film-btn', '清单'); bList.title = '剪辑.mjs 清单 --项目 <名>'; bList.type = 'button';
  var stat = elx('span', 'film-stat', '');
  bar.appendChild(sel); bar.appendChild(bRe);
  var sep = elx('span', 'film-sep', ''); bar.appendChild(sep);
  bar.appendChild(bCheck); bar.appendChild(bGate); bar.appendChild(bExp); bar.appendChild(bList);
  bar.appendChild(stat);
  body.appendChild(bar);

  // ---------- 页签 ----------
  var tabsRow = elx('div', 'film-tabs');
  var tabBtns = {};
  TABS.forEach(function (tb) {
    var b = elx('button', 'film-tab', tb.label);
    b.type = 'button'; b.dataset.tab = tb.id;
    b.addEventListener('click', function () { state.tab = tb.id; paintTabs(); paintBody(); });
    tabBtns[tb.id] = b;
    tabsRow.appendChild(b);
  });
  body.appendChild(tabsRow);

  var pane = elx('div', 'film-pane');
  body.appendChild(pane);

  // ---------- 输出条（校验/导出的 stdout 原文）----------
  var outBox = elx('div', 'film-out');
  outBox.style.display = 'none';
  body.appendChild(outBox);

  if (head) {
    var sub = head.querySelector('.panel-sub');
    if (sub) sub.textContent = '项目 / 阶段门 / 分镜 / 资产 / 时间线 / 导出 —— 只读 JSON，写操作全走 剪辑.mjs';
  }

  function paintTabs() {
    Object.keys(tabBtns).forEach(function (k) { tabBtns[k].classList.toggle('film-tab-on', k === state.tab); });
  }
  function setStat(txt, kind) {
    stat.textContent = txt || '';
    stat.className = 'film-stat' + (kind ? ' film-' + kind : '');
  }
  function showOut(text, isErr) {
    state.lastOut = text || '';
    outBox.textContent = text || '';
    outBox.className = 'film-out' + (isErr ? ' film-out-err' : '');
    outBox.style.display = text ? 'block' : 'none';
  }

  // ---------- 读盘 ----------
  function readText(abs) {
    if (!FR || !FR.read) return Promise.reject(new Error('没有 app.file.read'));
    return FR.read(abs).then(function (r) {
      if (!r || !r.ok) throw new Error((r && r.err) || ('读不到 ' + abs));
      return r.text;
    });
  }
  function readJson(abs) {
    return readText(abs).then(function (t) { return JSON.parse(t); }).catch(function () { return null; });
  }
  function listDir(abs) {
    if (!API || !API.list) return Promise.resolve([]);
    return API.list(abs).then(function (r) { return (r && r.ok && r.entries) ? r.entries : []; });
  }
  function runTool(args) {
    if (!API || !API.run) { setStat('没有 app.film.run（主进程没更新？）', 'bad'); return Promise.resolve(null); }
    busy = true; setButtons();
    setStat('跑 剪辑.mjs ' + args.join(' ') + ' …', 'busy');
    return API.run('剪辑', args).then(function (r) {
      busy = false; setButtons();
      if (!r) { setStat('没拿到返回', 'bad'); return null; }
      var text = ((r.out || '') + (r.err ? (r.err.charAt(0) === '\n' ? '' : '\n') + r.err : '')).trim();
      showOut(text, !r.ok);
      setStat(r.ok ? ('剪辑.mjs ' + args[0] + ' 完成') : ('剪辑.mjs ' + args[0] + ' 失败'), r.ok ? 'ok' : 'bad');
      return r;
    }).catch(function (ex) {
      busy = false; setButtons();
      setStat('调用失败：' + ((ex && ex.message) || ex), 'bad');
      return null;
    });
  }
  function setButtons() {
    [bCheck, bGate, bExp, bList, bRe].forEach(function (b) { b.disabled = busy || !state.slug; });
    sel.disabled = busy;
  }

  function loadProjects() {
    setStat('读工程目录…', 'busy');
    return listDir(ROOT).then(function (ents) {
      var dirs = ents.filter(function (e) { return e.isDir; }).map(function (e) { return e.name; });
      return Promise.all(dirs.map(function (name) {
        return readJson(pj(name + '/project.json')).then(function (j) {
          return { slug: name, project: j || {} };
        });
      }));
    }).then(function (list) {
      list.sort(function (a, b) {
        var ta = (a.project && a.project.updated) || '';
        var tb2 = (b.project && b.project.updated) || '';
        return String(tb2).localeCompare(String(ta));
      });
      state.projects = list;
      fillSelect();
      setStat(list.length + ' 个工程', list.length ? 'ok' : 'bad');
      return list;
    });
  }
  function fillSelect() {
    sel.innerHTML = '';
    if (!state.projects.length) {
      var o0 = document.createElement('option'); o0.textContent = '（剪辑库\\视频工作流 下还没有工程）'; o0.value = '';
      sel.appendChild(o0); return;
    }
    state.projects.forEach(function (p) {
      var o = document.createElement('option');
      o.value = p.slug;
      var st = (p.project && p.project.status) || '';
      o.textContent = p.slug + '　' + ((p.project && p.project.stage) || '-') + (st ? ' · ' + st : '');
      sel.appendChild(o);
    });
    if (!state.slug || !state.projects.some(function (p) { return p.slug === state.slug; })) state.slug = state.projects[0].slug;
    sel.value = state.slug;
  }

  function loadProject(slug) {
    state.slug = slug;
    var c = { project: null, story: null, shotlist: null, assets: null, jobs: null, timeline: null, files: [] };
    state.cache = c;
    var base = pj(slug);
    return Promise.all([
      readJson(base + '/project.json').then(function (x) { c.project = x; }),
      readJson(base + '/story.json').then(function (x) { c.story = x; }),
      readJson(base + '/shotlist.json').then(function (x) { c.shotlist = x; }),
      readJson(base + '/assets.json').then(function (x) { c.assets = x; }),
      readJson(base + '/jobs.json').then(function (x) { c.jobs = x; }),
      readJson(base + '/timeline.json').then(function (x) { c.timeline = x; }),
      listDir(base + '/工程').then(function (e) { c.files = e; })
    ]).then(function () {
      setButtons();
      paintBody();
    });
  }

  // ---------- 各页签 ----------
  function paintBody() {
    pane.innerHTML = '';
    if (state.tab === 'list') return paintList();
    if (!state.slug) { pane.appendChild(elx('div', 'film-empty', '剪辑库里还没有工程：先用 `node 工具\\剪辑\\剪辑.mjs init --项目 <名>` 建一个。')); return; }
    if (state.tab === 'stage') return paintStage();
    if (state.tab === 'shots') return paintShots();
    if (state.tab === 'assets') return paintAssets();
    if (state.tab === 'timeline') return paintTimeline();
    if (state.tab === 'export') return paintExport();
  }

  function paintList() {
    var wrap = elx('div', 'film-list');
    if (!state.projects.length) { wrap.appendChild(elx('div', 'film-empty', '剪辑库\\视频工作流 下还没有工程。')); pane.appendChild(wrap); return; }
    state.projects.forEach(function (p) {
      var card = elx('button', 'film-card' + (p.slug === state.slug ? ' film-card-on' : ''));
      card.type = 'button';
      var tt = elx('div', 'film-card-t', (p.project && p.project.title) || p.slug);
      var mm = elx('div', 'film-card-m');
      mm.appendChild(elx('span', 'film-chip film-chip-stage', (p.project && p.project.stage) || '-'));
      mm.appendChild(elx('span', 'film-chip', (p.project && p.project.status) || '未初始化'));
      mm.appendChild(elx('span', 'film-card-k', (p.project && p.project.target_duration_sec ? p.project.target_duration_sec + ' 秒' : '')));
      card.appendChild(tt); card.appendChild(mm);
      card.addEventListener('click', function () { if (state.tab === 'list') { state.tab = 'stage'; paintTabs(); } loadProject(p.slug); });
      wrap.appendChild(card);
    });
    pane.appendChild(wrap);
  }

  function paintStage() {
    var p = state.cache.project || {};
    var cur = String(p.stage || 'P0');
    var st = String(p.status || '');
    var wrap = elx('div', 'film-stage');

    // 阶段车：P0..P5 一字排开，走过的高亮、当前的一圈光
    var car = elx('div', 'film-car');
    var curIdx = STAGES.indexOf(cur);
    STAGES.forEach(function (s, i) {
      var chip = elx('div', 'film-stop');
      if (i < curIdx || cur === 'DONE') chip.classList.add('film-stop-done');
      if (s === cur) chip.classList.add('film-stop-cur');
      chip.appendChild(elx('div', 'film-stop-code', s));
      chip.appendChild(elx('div', 'film-stop-name', STAGE_NAME[s] || ''));
      car.appendChild(chip);
      if (i < STAGES.length - 1) car.appendChild(elx('div', 'film-rail'));
    });
    wrap.appendChild(car);

    // 当前门
    var gate = elx('div', 'film-gate');
    gate.appendChild(elx('span', 'film-gate-k', '当前阶段'));
    gate.appendChild(elx('span', 'film-gate-v', cur + (STAGE_NAME[cur] ? ' · ' + STAGE_NAME[cur] : '')));
    gate.appendChild(elx('span', 'film-gate-k', '状态'));
    var badge = elx('span', 'film-badge ' + (st === 'WAITING_CONFIRM' ? 'film-badge-wait' : (st === 'COMPLETED' || st === 'DONE' ? 'film-badge-ok' : 'film-badge-run')), st || '—');
    gate.appendChild(badge);
    if (p.target_duration_sec) {
      gate.appendChild(elx('span', 'film-gate-k', '目标'));
      gate.appendChild(elx('span', 'film-gate-v', p.target_duration_sec + ' 秒 · ' + (p.aspect_ratio || '') + ' · ' + (p.style || '')));
    }
    wrap.appendChild(gate);

    // 门的含义写清楚：确认门就是要宿主点头
    var hint = elx('div', 'film-hint');
    hint.textContent = st === 'WAITING_CONFIRM'
      ? 'P1/P2/P3 产出后必须等宿主确认：看一眼这一阶段的内容，[门放行] 才会推进到下一阶段。'
      : '推进前先 [校验]：校验不过不许推进（JSON 可解析 / 必备字段 / ID 唯一 / 引用存在 / 时长合计 ±5% / prompt 含 visual_anchor）。';
    wrap.appendChild(hint);

    // 历史（断点续跑的凭据）
    var hist = elx('div', 'film-hist');
    hist.appendChild(elx('div', 'film-sub-h', '阶段历史（project.json · history[]）'));
    var rows = (p.history || []).slice(-8);
    if (!rows.length) hist.appendChild(elx('div', 'film-empty', '还没有历史记录。'));
    rows.forEach(function (h) {
      var row = elx('div', 'film-hist-row');
      row.appendChild(elx('span', 'film-hist-t', String(h.ts || '').replace('T', ' ').slice(0, 19)));
      row.appendChild(elx('span', 'film-hist-s', (h.from || '—') + ' → ' + (h.to || '—')));
      row.appendChild(elx('span', 'film-hist-by', h.by || ''));
      row.appendChild(elx('span', 'film-hist-n', h.note || ''));
      hist.appendChild(row);
    });
    wrap.appendChild(hist);

    // 下一步：推进到哪个阶段（按钮文案按当前阶段算）
    var next = cur === 'DONE' ? '' : (STAGES[Math.min(curIdx + 1, STAGES.length - 1)] || '');
    var acts = elx('div', 'film-acts');
    if (next && next !== cur) {
      var bNext = elx('button', 'film-btn film-btn-primary', '推进 → ' + next + ' · ' + (STAGE_NAME[next] || ''));
      bNext.type = 'button';
      bNext.title = '剪辑.mjs 推进 --项目 ' + state.slug + ' --阶段 ' + next;
      bNext.addEventListener('click', function () {
        runTool(['推进', '--项目', state.slug, '--阶段', next]).then(function (r) { if (r) refresh(); });
      });
      acts.appendChild(bNext);
    }
    var bV = elx('button', 'film-btn', '先校验一下');
    bV.type = 'button';
    bV.addEventListener('click', function () { runTool(['校验', '--项目', state.slug]); });
    acts.appendChild(bV);
    wrap.appendChild(acts);

    pane.appendChild(wrap);
  }

  function paintShots() {
    var sl = state.cache.shotlist || {};
    var shots = sl.shots || [];
    var p = state.cache.project || {};
    var wrap = elx('div', 'film-shots');
    var sum = shots.reduce(function (a, s) { return a + (Number(s.duration) || 0); }, 0);
    var target = Number(p.target_duration_sec) || 0;
    var head2 = elx('div', 'film-shots-head');
    head2.appendChild(elx('span', 'film-sub-h', '分镜检查表（shotlist.json · ' + shots.length + ' 镜）'));
    var sumTxt = '合计 ' + sum + ' 秒';
    if (target) {
      var dev = Math.abs(sum - target) / target * 100;
      sumTxt += ' / 目标 ' + target + ' 秒（偏差 ' + dev.toFixed(1) + '%，>5% 校验不过）';
    }
    head2.appendChild(elx('span', 'film-sum ' + (target && Math.abs(sum - target) / target > 0.05 ? 'film-sum-bad' : 'film-sum-ok'), sumTxt));
    wrap.appendChild(head2);

    if (!shots.length) { wrap.appendChild(elx('div', 'film-empty', 'shotlist.json 里还没有镜头。')); pane.appendChild(wrap); return; }

    var tb = elx('table', 'film-table');
    var thead = elx('tr');
    ['镜号', '景别/机位', '时长', '台词', '画面要点', '锚点'].forEach(function (h) { thead.appendChild(elx('th', '', h)); });
    tb.appendChild(thead);
    shots.forEach(function (s) {
      var tr = elx('tr');
      tr.appendChild(elx('td', 'film-td-id', s.shot_id || ''));
      tr.appendChild(elx('td', '', (s.shot_size || '') + (s.angle ? ' / ' + s.angle : '')));
      tr.appendChild(elx('td', 'film-td-dur', String(s.duration || '') + 's'));
      tr.appendChild(elx('td', 'film-td-dlg', short(s.dialogue || s.subtitle || '—', 18)));
      var td = elx('td', 'film-td-act', short(s.action || s.subject || '', 46));
      td.title = '动作：' + (s.action || '') + '\n环境：' + (s.env || '') + '\n光线：' + (s.lighting || '');
      tr.appendChild(td);
      // 锚点列：prompt 里有没有 visual_anchor 原文（校验项之一，直接在表里能看出来）
      var anchorOk = !!(s.image_prompt && String(s.image_prompt).length > 20);
      var tdA = elx('td', 'film-td-anchor ' + (anchorOk ? 'film-ok' : 'film-bad'), anchorOk ? '✓' : '缺');
      tdA.title = s.image_prompt || '（没有 image_prompt）';
      tr.appendChild(tdA);
      tb.appendChild(tr);
    });
    wrap.appendChild(tb);

    var foot = elx('div', 'film-shots-foot');
    var missing = shots.filter(function (s) { return !s.image_prompt || String(s.image_prompt).length < 20; }).length;
    foot.textContent = missing ? ('有 ' + missing + ' 镜缺 prompt/锚点 —— 校验会报出来。') : '六镜都带 prompt 与连续性备注。';
    wrap.appendChild(foot);
    pane.appendChild(wrap);
  }

  function paintAssets() {
    var a = state.cache.assets || {};
    var wrap = elx('div', 'film-assets');
    var groups = [
      { key: 'characters', label: '角色', idKey: 'id' },
      { key: 'locations', label: '场景', idKey: 'id' },
      { key: 'props', label: '道具', idKey: 'id' }
    ];
    var any = false;
    groups.forEach(function (g) {
      var arr = a[g.key] || [];
      if (!arr.length) return;
      any = true;
      wrap.appendChild(elx('div', 'film-sub-h', g.label + '（' + arr.length + '）'));
      var grid = elx('div', 'film-asset-grid');
      arr.forEach(function (it) {
        var card = elx('div', 'film-asset');
        var hd = elx('div', 'film-asset-h');
        hd.appendChild(elx('span', 'film-asset-id', it.id || it.asset_id || ''));
        hd.appendChild(elx('span', 'film-asset-name', it.name || ''));
        card.appendChild(hd);
        card.appendChild(elx('div', 'film-asset-anchor', '锚点：' + (it.visual_anchor || '—')));
        if (it.consistency_prompt) card.appendChild(elx('div', 'film-asset-p', short(it.consistency_prompt, 90)));
        var flags = [];
        if (it.reference_images_needed) flags.push('需参考图');
        if (it.negative_prompt) flags.push('有负向词');
        if (flags.length) card.appendChild(elx('div', 'film-asset-f', flags.join(' · ')));
        grid.appendChild(card);
      });
      wrap.appendChild(grid);
    });
    if (!any) wrap.appendChild(elx('div', 'film-empty', 'assets.json 里还没有角色/场景/道具卡。'));
    var map = a.shot_asset_map || {};
    var mapKeys = Object.keys(map);
    if (mapKeys.length) {
      wrap.appendChild(elx('div', 'film-sub-h', '镜头 → 资产（shot_asset_map）'));
      var rows = elx('div', 'film-map');
      mapKeys.forEach(function (k) {
        rows.appendChild(elx('span', 'film-map-k', k));
        rows.appendChild(elx('span', 'film-map-v', Array.isArray(map[k]) ? map[k].join(' / ') : String(map[k])));
      });
      wrap.appendChild(rows);
    }
    pane.appendChild(wrap);
  }

  function paintTimeline() {
    var tl = state.cache.timeline || {};
    var tracks = tl.tracks || {};
    var wrap = elx('div', 'film-tl');
    var video = tracks.video || [];
    var total = 0;
    video.forEach(function (c) { total = Math.max(total, (Number(c.start) || 0) + (Number(c.out) || 0) - (Number(c["in"]) || 0)); });
    var p = state.cache.project || {};
    var target = Number(p.target_duration_sec) || 0;
    var span = Math.max(total, target, 1);

    var head3 = elx('div', 'film-shots-head');
    head3.appendChild(elx('span', 'film-sub-h', '时间线预演（timeline.json）'));
    head3.appendChild(elx('span', 'film-sum ' + (target && Math.abs(total - target) / target > 0.05 ? 'film-sum-bad' : 'film-sum-ok'),
      '成片 ' + fmtTime(total) + (target ? ' / 目标 ' + fmtTime(target) : '')));
    wrap.appendChild(head3);

    var laneNames = { video: '画面', overlay: '叠层', audio: '音频', subtitle: '字幕' };
    ['video', 'overlay', 'audio', 'subtitle'].forEach(function (k) {
      var clips = tracks[k] || [];
      var lane = elx('div', 'film-lane');
      lane.appendChild(elx('div', 'film-lane-k', laneNames[k] || k));
      var track = elx('div', 'film-track');
      if (!clips.length) {
        track.appendChild(elx('span', 'film-lane-empty', '空轨'));
      } else {
        clips.forEach(function (c, i) {
          var start = Number(c.start) || 0;
          var dur = c["out"] !== undefined ? (Number(c["out"]) - (Number(c["in"]) || 0)) : (Number(c.end) || 0) - start;
          if (!(dur > 0)) dur = 2;
          var box = elx('div', 'film-clip film-clip-' + k);
          box.style.left = ((start / span) * 100).toFixed(2) + '%';
          box.style.width = Math.max(1.2, (dur / span) * 100).toFixed(2) + '%';
          box.textContent = k === 'subtitle' ? short(c.text || '', 12) : (c.clip_id || c.source_shot_id || ('#' + (i + 1)));
          box.title = (c.clip_id || c.source_shot_id || '') + '\n' + (c.source || '') + '\n' + (start) + 's → ' + (start + dur) + 's';
          track.appendChild(box);
        });
      }
      lane.appendChild(track);
      wrap.appendChild(lane);
    });

    // 刻度
    var ruler = elx('div', 'film-ruler');
    [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
      ruler.appendChild(elx('span', 'film-tick', fmtTime(Math.round(span * f))));
    });
    wrap.appendChild(ruler);

    if (tl.preview_notes) wrap.appendChild(elx('div', 'film-note', '预演说明：' + tl.preview_notes));
    var miss = tl.missing_assets || [];
    if (miss.length) {
      wrap.appendChild(elx('div', 'film-sub-h', '缺什么（missing_assets）'));
      var ul = elx('ul', 'film-missing');
      miss.forEach(function (m) { ul.appendChild(elx('li', '', m)); });
      wrap.appendChild(ul);
    }
    var rs = tl.render_settings || {};
    if (Object.keys(rs).length) {
      var rsEl = elx('div', 'film-note', '渲染设置：草稿 ' + (rs.draft || '—') + ' ｜ 终版 ' + (rs.final || '—') + ' ｜ ' + (rs.aspect_ratio || '') + ' ' + (rs.fps || '') + 'fps');
      wrap.appendChild(rsEl);
    }
    pane.appendChild(wrap);
  }

  function paintExport() {
    var c = state.cache;
    var wrap = elx('div', 'film-exp');
    wrap.appendChild(elx('div', 'film-sub-h', '导出（剪辑.mjs 只写命令和字幕，不代跑）'));
    var b1 = elx('button', 'film-btn film-btn-primary', '生成 ffmpeg 命令 + srt');
    b1.type = 'button';
    b1.addEventListener('click', function () {
      runTool(['导出', '--项目', state.slug]).then(function (r) { if (r) { loadProject(state.slug).then(function () { state.tab = 'export'; paintBody(); }); } });
    });
    wrap.appendChild(b1);

    var b2 = elx('button', 'film-btn', '打开工程文件夹');
    b2.type = 'button';
    b2.addEventListener('click', function () {
      var d = pj(state.slug + '/工程');
      if (window.app && window.app.app && window.app.app.openPath) window.app.app.openPath(d);
      else setStat('没有 app.app.openPath（重启一次工作台）', 'bad');
    });
    wrap.appendChild(b2);

    var files = (c.files || []).filter(function (f) { return !f.isDir; });
    if (!files.length) { wrap.appendChild(elx('div', 'film-empty', '工程\\ 里还没有导出产物（先点上面的按钮）。')); pane.appendChild(wrap); return; }
    var tb = elx('table', 'film-table film-table-files');
    var th = elx('tr'); ['工程\\ 里的文件', '大小', '时间'].forEach(function (h) { th.appendChild(elx('th', '', h)); });
    tb.appendChild(th);
    files.sort(function (a, b) { return (b.mtime || 0) - (a.mtime || 0); });
    files.forEach(function (f) {
      var tr = elx('tr');
      var td = elx('td', 'film-td-file', f.name);
      td.title = '双击打开';
      td.addEventListener('dblclick', function () {
        var abs = pj(state.slug + '/工程/' + f.name);
        if (window.app && window.app.app && window.app.app.openPath) window.app.app.openPath(abs);
      });
      tr.appendChild(td);
      tr.appendChild(elx('td', 'film-td-size', f.size > 1024 ? (f.size / 1024).toFixed(1) + ' KB' : f.size + ' B'));
      tr.appendChild(elx('td', 'film-td-time', f.mtime ? new Date(f.mtime * 1000).toLocaleString() : ''));
      tb.appendChild(tr);
    });
    wrap.appendChild(tb);
    wrap.appendChild(elx('div', 'film-note', '双击文件名用系统程序打开（ffmpeg 命令是 .txt/.bat，字幕在 成品库\\字幕\\）。'));
    pane.appendChild(wrap);
  }

  function refresh() {
    return loadProjects().then(function () { return loadProject(state.slug); });
  }

  // ---------- 事件 ----------
  sel.addEventListener('change', function () { if (state.tab === 'list') { state.tab = 'stage'; paintTabs(); } loadProject(sel.value); });
  bRe.addEventListener('click', function () { refresh(); });
  bCheck.addEventListener('click', function () { if (state.slug) runTool(['校验', '--项目', state.slug]); });
  bGate.addEventListener('click', function () { if (state.slug) runTool(['推进', '--项目', state.slug, '--确认']).then(function (r) { if (r) refresh(); }); });
  bExp.addEventListener('click', function () { if (state.slug) runTool(['导出', '--项目', state.slug]).then(function (r) { if (r) refresh(); }); });
  bList.addEventListener('click', function () { if (state.slug) runTool(['清单', '--项目', state.slug]); });

  paintTabs();
  setButtons();
  loadProjects().then(function (list) {
    if (disposed) return;
    if (list.length) loadProject(state.slug);
    else paintBody();
  });

  return function () { disposed = true; };
};
renderers['review-files'] = function (body, meta, head) {
  var K = (window.app && window.app.review) || null;
var SCENE = srSceneOf(meta); SR_SCENE = SCENE;
var ROOT = String((meta && meta.root) || ''); SR_ROOTS[SCENE] = ROOT;
var LASTKEY = srLastKey(SCENE);
var EV_PICK = srEvtOf('sr-pick', SCENE), EV_GOTO = srEvtOf('sr-goto', SCENE), EV_CLEAR = srEvtOf('sr-clear-pick', SCENE);
var F = function (x) { return srFull(x, SCENE); };
var A = function (x) { return srAbs(x, SCENE); };
var fq = function (x) { x = String(x || ''); return ROOT ? ROOT + '/' + x : x; };
var br = srBridgeOf(SCENE);
  body.classList.add('sr-wrap');

  var curRel = '', rowsCache = [], picked = '', disposed = false, seq = 0;

  // 功能按键（⌂ ↑ ⟳ ⧉）+ 面包屑全部并进**标题行**，排在标题「自我复盘 · 文档」后面 —— 三排压成一排：
  // 第二排的根路径与标题重复、面包屑根段「自我复盘」也重复（用户要求「重复的不显示」），
  // 「只读」徽标同样去掉了。拿不到标题行时退回内容区顶部（.sr-bar），保证单独渲染也能用。
  var bRoot = el('button', 'sr-btn', '⌂'); bRoot.type = 'button'; bRoot.title = '回到根目录';
  var bUp = el('button', 'sr-btn', '↑'); bUp.type = 'button'; bUp.title = '上一级';
  var bRe = el('button', 'sr-btn', '⟳'); bRe.type = 'button'; bRe.title = '重新读取目录';
  var bCp = el('button', 'sr-btn', '⧉'); bCp.type = 'button'; bCp.title = '复制当前文件夹的完整路径';
  var RO_NOTE = /^[A-Za-z]:[\\/]/.test(ROOT) ? '这里是盘上的真实目录（不是复盘镜像），预览只读、改文件用「🖥 系统打开」。' : '这里是「个人档案 / 我的知识库」的复盘镜像：只读。要改档案去 <盘根>:\\学习和自己\\个人档案 与 我的知识库，再同步过来。';
  // 当前文件夹的**完整路径**：并进标题行显示，可拖选、也可单击复制（用户要求）。
  var fpath = el('span', 'sr-fpath');
  fpath.title = '当前文件夹的完整路径（单击复制）';
  if (head) {
    head.classList.add('sr-head', 'sr-head-files');
    var acts = el('div', 'file-head-acts sr-head-acts');
    acts.appendChild(bRoot); acts.appendChild(bUp); acts.appendChild(bRe); acts.appendChild(bCp);
    // 副标题（镜像根路径）与标题行上的完整路径重复 —— 整条收掉，否则它 flex:1 1 100% 会硬占第二排
    var headSub = head.querySelector('.panel-sub');
    if (headSub) { headSub.textContent = ''; headSub.style.display = 'none'; }
    // 插到**标题之后**（同 makePanel 里 AI 面板「展开」箭头的写法）：徽标 → 标题 → 路径 → 提示 → 按键
    var titleEl = head.querySelector('.panel-title');
    if (titleEl) { head.insertBefore(fpath, titleEl.nextSibling); head.insertBefore(acts, fpath.nextSibling); }
    else { head.appendChild(fpath); head.appendChild(acts); }
  } else {
    var bar = el('div', 'sr-bar');
    bar.appendChild(bRoot); bar.appendChild(bUp); bar.appendChild(bRe); bar.appendChild(bCp);
    body.appendChild(bar);
    body.appendChild(fpath);
  }

  var list = el('div', 'sr-list');
  list.title = RO_NOTE;
  body.appendChild(list);

  var tip = srTipIn(head, body, acts);

  // 路径文字 = 当前文件夹的绝对路径（根目录不带结尾反斜杠）。不再印面包屑：路径本身就是"具体位置"，
  // 窄面板里两套并排也放不下；回根 / 上一级仍有 ⌂ ↑。
  function paintPath() {
    var abs = A(curRel);
    fpath.textContent = abs;
    fpath.title = abs + '　（单击复制）';
  }

  function rowOf(r) {
    var rel = curRel ? curRel + '/' + r.name : r.name;
    var ic = r.isDir ? '📁' : srRowIcon(r.name);
    var row = el('div', 'sr-row' + (rel === picked ? ' on' : ''));
    row.appendChild(el('span', 'sr-ic', ic));
    row.appendChild(el('span', 'sr-name', r.name));
    row.appendChild(el('span', 'sr-meta', r.isDir ? '' : srSize(r.size)));
    row.title = r.isDir ? (rel + '　单击进入') : (rel + '　单击＝在左边预览');
    // ★2026-10-11★ 单击 = **一律**送到左边预览（用户要求"右边库点击直接预览"）。
    //   以前这里有个 `r.text` 条件：图片/视频/PDF 这些非文本会被判成"预览不了"直接丢给系统程序打开，
    //   于是"单击"在不同类型上行为不一致。现在一律预览，能不能内嵌由左边那块的分类来决定
    //   （打不开的格式它会给出提示 + 「用系统默认程序打开」按钮，不会白屏）。
    // ★2026-10-13★ 用户又要求：**单击、双击、怎么点都只在左边预览**，别再拿系统程序打开。
    //   原来双击那条 `dblclick` 会直接 shell.openPath 拉起 Word/图片查看器 —— 单击已经预览了，
    //   双击再弹一个外部窗口纯属碍事。⇒ 删掉 dblclick，只留 click 一条路：
    //   双击本来就会先触发两次 click，效果一样是"在左边预览"，行为彻底统一。
    //   「用系统默认程序打开」现在只有**左边预览面板工具栏上那一个入口**（🖥），不会误触。
    function pick() {
      if (r.isDir) { load(rel); return; }
      picked = rel;
      paintRows();
      if (br && typeof br.open === 'function') { br.open(rel, r.name, r.size, r.mtime); return; }
      // 预览面板不在（理论上不会发生）：退回"用系统程序打开"，不静默什么都不做
      tip('预览面板不在，已交给系统程序打开：' + r.name, 3500);
      if (!srOpenPath(F(rel))) tip('打不开：主进程没有 openPath', 4000);
    }
    row.addEventListener('click', pick);
    return row;
  }

  function paintRows() {
    list.innerHTML = '';
    var rows = rowsCache;
    if (curRel) {
      var up = el('div', 'sr-row sr-up');
      up.appendChild(el('span', 'sr-ic', '↰'));
      up.appendChild(el('span', 'sr-name', '..'));
      up.title = '上一级';
      up.addEventListener('click', function () { load(srParent(curRel)); });
      list.appendChild(up);
    }
    if (!rows.length) { list.appendChild(el('div', 'sr-empty', '（空目录）')); return; }
    rows.forEach(function (r) { list.appendChild(rowOf(r)); });
  }

  function load(rel) {
    if (!K) {
      list.innerHTML = '';
      list.appendChild(el('div', 'sr-empty', '主进程接口 app.review 未就绪（需要重启 GUI）'));
      return;
    }
    curRel = String(rel || '');
    paintPath();
    var my = ++seq;
    list.innerHTML = '';
    list.appendChild(el('div', 'sr-empty', '读取中…'));
    Promise.resolve(K.files(fq(curRel))).then(function (res) {
      if (disposed || my !== seq) return;
      if (!res || !res.ok) { list.innerHTML = ''; list.appendChild(el('div', 'sr-empty', (res && res.err) || '读取失败')); return; }
      rowsCache = res.rows || [];
      picked = (br && br.cur) || picked;
      paintRows();
    }).catch(function (e) {
      if (disposed || my !== seq) return;
      list.innerHTML = '';
      list.appendChild(el('div', 'sr-empty', '读取异常：' + e.message));
    });
  }

  // 预览面板切换文档 → 高亮（必要时跟着跳目录）；它在空状态点目录 → 这里跳过去
  function onPick(ev) {
    var rel = ev && ev.detail && ev.detail.rel;
    if (!rel) return;
    picked = rel;
    var dir = rel.indexOf('/') >= 0 ? rel.replace(/[^/]*$/, '').replace(/\/$/, '') : '';
    if (dir !== curRel) load(dir); else paintRows();
  }
  function onGoto(ev) {
    var rel = ev && ev.detail && typeof ev.detail.rel === 'string' ? ev.detail.rel : '';
    load(rel);
  }
  window.addEventListener(EV_PICK, onPick);
  window.addEventListener(EV_GOTO, onGoto);
  // ★2026-10-13★ 预览面板点了「✕ 关闭」⇒ 这里只**取消高亮**，不跟着跳目录
  //   （不能用 sr-goto：那会把文件库整个导航回根目录，用户正翻到深目录时会很烦）
  function onClearPick() { picked = ''; paintRows(); }
  window.addEventListener(EV_CLEAR, onClearPick);

  bRoot.addEventListener('click', function () { load(''); });
  bUp.addEventListener('click', function () { load(srParent(curRel)); });
  bRe.addEventListener('click', function () { load(curRel); });
  // ⧉ 与标题行上的路径文字是同一件事：复制**当前文件夹**的绝对路径（跟左上角预览面板的 ⧉ 同一套
  // srCopy：textarea + execCommand，因为这里是 file:// 页面，navigator.clipboard 不一定可用）。
  function copyAbs() {
    var abs = A(curRel);
    tip(srCopy(abs) ? '✓ 已复制路径：' + abs : '复制失败，可手动选中复制：' + abs, 3200);
  }
  bCp.addEventListener('click', copyAbs);
  fpath.addEventListener('click', copyAbs);

  load('');
  return function () {
    disposed = true;
    window.removeEventListener(EV_PICK, onPick);
    window.removeEventListener(EV_GOTO, onGoto);
    window.removeEventListener(EV_CLEAR, onClearPick);
  };
};

// ---------- 左上角：文档预览（渲染 md；单击右上文档即在此打开；文档内相对链接原地跟读）----------
renderers['review-doc'] = function (body, meta, head) {
  var K = (window.app && window.app.review) || null;
var SCENE = srSceneOf(meta); SR_SCENE = SCENE;
var ROOT = String((meta && meta.root) || ''); SR_ROOTS[SCENE] = ROOT;
var LASTKEY = srLastKey(SCENE);
var EV_PICK = srEvtOf('sr-pick', SCENE), EV_GOTO = srEvtOf('sr-goto', SCENE), EV_CLEAR = srEvtOf('sr-clear-pick', SCENE);
var F = function (x) { return srFull(x, SCENE); };
var A = function (x) { return srAbs(x, SCENE); };
var fq = function (x) { x = String(x || ''); return ROOT ? ROOT + '/' + x : x; };
  body.classList.add('sr-wrap', 'sr-doc');

  var curRel = '', disposed = false, seq = 0;

  // 场景内桥：右上角面板单击 → 这里打开（面板渲染顺序里本面板在前，桥一定先就位）
  var br = srBridgeOf(SCENE);
  // ★2026-10-11★ 桥多收两个参数（size / mtime）：右栏单击时顺手把大小、时间带过来 —— 图片/视频/PDF
  //   这类媒体就不用为了"显示大小"先把整个文件读一遍（PDF 动辄几十 MB，读进内存纯属浪费）。
  var mine = function (rel, name, size, mtime) { openDoc(rel, name, size, mtime); };
  br.open = mine;
  br.cur = '';

  var fname = el('div', 'sr-doc-name', '（未选择文档）');
  var fmeta = el('div', 'sr-doc-meta', '');
  var acts = el('div', 'sr-doc-acts');
  var bRe = el('button', 'sr-btn', '⟳'); bRe.type = 'button'; bRe.title = '重新读取这个文件';
  var bOut = el('button', 'sr-btn', '🖥'); bOut.type = 'button'; bOut.title = '用系统默认程序打开';
  var bRev = el('button', 'sr-btn', '📂'); bRev.type = 'button'; bRev.title = '在资源管理器里显示';
  var bCp = el('button', 'sr-btn', '⧉'); bCp.type = 'button'; bCp.title = '复制完整路径';
  // ★2026-10-13★ 「✕ 关闭当前预览」（用户要求：加在「复制」右边）——此前只有"换一个文件"、没有"合上"，
  //   看完想收工只能去点别的文件，面板一直占着一份正文。
  //   行为＝回到「未选择文档」空状态 ＋ **顺手忘掉"上次看的文件"**（否则下次开面板它又自己回来了）。
  var bClose = el('button', 'sr-btn sr-btn-close', '✕'); bClose.type = 'button';
  bClose.title = '关闭当前预览（回到「未选择文档」；下次开面板不会自动恢复这个文件）';
  acts.appendChild(bRe); acts.appendChild(bOut); acts.appendChild(bRev); acts.appendChild(bCp); acts.appendChild(bClose);

  // 功能按键并进面板标题行（跟窗口二 .sr-head-acts 同一套做法）：标题「文档预览」→ 文件名 → 靠右的按键，
  // 全在一排；「完整路径 · 大小 · 时间」走标题行下面那行副标题（原来面板的那句提示语只在没打开文档时显示）。
  // 这样内容区只剩 md 正文，不再被横条吃掉一行。拿不到 head 时退回旧横条（.sr-doc-bar），单独渲染也不会瞎。
  var headSub = head ? head.querySelector('.panel-sub') : null;
  var SUB_HINT = '单击右上的文件即可在此预览（要改就用这排的 🖥 打开系统程序）';
  function subText(t) { if (headSub) headSub.textContent = t; else if (fmeta) fmeta.textContent = (t === SUB_HINT ? '' : t); }
  if (head) {
    // sr-head-doc：窗口一专用类 —— 文件名 + 路径·大小·时间 + 按键全部挤进标题这一排（见 styles.css）
    head.classList.add('sr-head', 'sr-head-doc');
    acts.classList.add('sr-head-acts');
    if (!headSub) { headSub = el('span', 'panel-sub', ''); head.appendChild(headSub); }
    // 必须插在**标题之后、副标题之前**：副标题是 flex:1 1 100% 独占一排，
    // 排到它后面的东西会被顶到第三排（窗口二已经踩过一次，见项目信息 §23.5）。
    var titleEl = head.querySelector('.panel-title');
    if (titleEl) { head.insertBefore(fname, titleEl.nextSibling); head.insertBefore(acts, fname.nextSibling); }
    else { head.appendChild(fname); head.appendChild(acts); }
  } else {
    var bar = el('div', 'sr-doc-bar');
    bar.appendChild(fname); bar.appendChild(fmeta); bar.appendChild(acts);
    body.appendChild(bar);
  }

  var md = el('div', 'sr-md');
  body.appendChild(md);

  var tip = srTipIn(head, body, acts);

  // ---------- 非文本类：整块交给通用预览渲染器（复用，不重写）----------
  // ★2026-10-11★ 用户要求「预览能预览的全部文件」。图片（滚轮缩放）、视频/音频（播放条）、
  //   PDF（内核自带阅读器）、HTML（内嵌渲染）这四类**一行渲染代码都不在这儿写** ——
  //   直接把通用预览渲染器 renderers.view 挂进内容区，用它的 window.__kunViews[面板id] 把文件递过去
  //   （跟「设计杂活」预览面板、流程画布双击节点同一条路）。以后 view 那边的图片缩放 / PDF 兜底 /
  //   播放器修好了，这里跟着一起好。
  //   ⚠ 它是往 md 里塞 .view-bar / .view-body / .view-status 的**列式**布局 ⇒ 需要 styles.css 的
  //     `.sr-md.sr-media` 那条规则（收掉正文内边距/滚动，并收掉与面板标题行重复的那条 view 工具行）。
  var MEDIA_ID = 'sr-doc-media';
  var mediaCleanup = null, mediaApi = null;
  function dropMedia() {
    if (mediaCleanup) { try { mediaCleanup(); } catch (e) { /* ignore */ } }
    mediaCleanup = null;
    mediaApi = null;
    md.classList.remove('sr-media');
    if (md.firstChild) md.innerHTML = '';
  }
  function showMedia(kind, rel, name) {
    if (!mediaApi) {
      // ★ 第一次挂通用预览渲染器之前必须先把内容区清干净：上一个文件若是**文本**，
      //   它的 <pre> 是直接写在 md 里的（不属于 view 的 bodyBox，view 的 clearBody 清不掉它），
      //   留着就会把 .view-body 挤成 0 高 —— 表现为"标题栏换成了图片名，正文还是上一篇的文字，
      //   图/PDF 其实已经加载了却看不见"（2026-10-11 探针实测抓到的真 bug）。
      if (md.firstChild) md.innerHTML = '';
      md.classList.add('sr-media');
      mediaCleanup = renderers.view(md, { id: MEDIA_ID });     // ← 复用：它自己往 md 里建「工具行/主体/状态行」
      mediaApi = (window.__kunViews || {})[MEDIA_ID] || null;
    } else {
      md.classList.add('sr-media');
    }
    if (!mediaApi) { showOpaque(rel, name); return; }          // 极端情况（注册表没拿到）⇒ 退回提示卡，绝不白屏
    mediaApi.show({ path: F(rel), title: name || '', kind: kind });
  }
  // 「内核渲染不了」的格式（docx/xlsx/pptx/zip/psd…）：说清是什么格式、为什么看不了，并给一个
  // **写在卡片里**的「用系统默认程序打开」按钮 —— 用户明确要求"不要白屏、不要静默失败"。
  function showOpaque(rel, name) {
    dropMedia();
    var box = el('div', 'sr-raw');
    var e = srExtOf(rel);
    box.appendChild(el('div', 'sr-raw-ic', '🧩'));
    box.appendChild(el('div', 'sr-raw-t', (name || rel.split('/').pop() || rel) + (e ? '（.' + e + '）' : '')));
    box.appendChild(el('div', 'sr-raw-s', '这种格式没法在面板里内嵌预览（Word / Excel / PPT / WPS 文档、压缩包、PSD 这类"打包格式"都算）。'
      + '用系统里默认的程序打开它就能看 —— 预览面板不会白屏，也不会默默什么都不做。'));
    var row = el('div', 'sr-raw-acts');
    var b1 = el('button', 'sr-qbtn sr-qopen', '🖥 用系统默认程序打开');
    b1.type = 'button';
    b1.addEventListener('click', function () { if (!srOpenPath(F(rel))) tip('打不开：主进程没有 openPath', 4000); });
    var b2 = el('button', 'sr-qbtn', '📂 在资源管理器里显示');
    b2.type = 'button';
    b2.addEventListener('click', function () { if (!srRevealPath(F(rel))) tip('打不开：主进程没有 revealPath', 4000); });
    row.appendChild(b1); row.appendChild(b2);
    box.appendChild(row);
    box.appendChild(el('div', 'sr-raw-path', F(rel)));
    md.appendChild(box);
  }
  // 打开过一次就记一次（下次 ⟳ / 切场景回来恢复），并让右栏跟着高亮 —— 两条都是原来散在成功分支里的
  function markPicked(rel) {
    try { localStorage.setItem(LASTKEY, rel); } catch (e) { /* ignore */ }
    try { window.dispatchEvent(new CustomEvent(EV_PICK, { detail: { rel: rel } })); } catch (e) { /* ignore */ }
  }
  // 非 md 的文本（txt / json / 代码 / csv / log…）：**按原文显示**，不丢换行。
  //   （以前所有文本都被丢进 Markdown 渲染器 ⇒ json / 代码会被并成一整段，看着就像坏了）
  function showPlainText(text) {
    dropMedia();
    md.appendChild(el('pre', 'sr-pre', String(text == null ? '' : text)));
    md.scrollTop = 0;
  }
  function showMarkdown(text) {
    dropMedia();
    md.innerHTML = srMd(text);
    md.scrollTop = 0;
  }

  async function openDoc(rel, name, size, mtime) {
    rel = String(rel || '');
    if (!rel) return;
    if (!K) {
      dropMedia();
      md.appendChild(el('div', 'sr-empty', '主进程接口 app.review 未就绪（需要重启 GUI）'));
      return;
    }
    curRel = rel;
    br.cur = rel;
    syncClose();                                  // 有文件了 ⇒ ✕ 可用（2026-10-13）
    fname.textContent = name || rel.split('/').pop() || rel;
    fname.title = F(rel);
    var kind = srKindOf(rel);
    var title = F(rel) + (size ? '　·　' + srSize(size) : '') + (mtime ? '　·　' + srTime(mtime) : '');
    var my = ++seq;
    // ① 媒体类（图片/视频/音频/PDF/HTML/Office）：**不读盘**，直接交给通用预览渲染器
    //    ★2026-10-13★ office 也走这条：通用预览渲染器那边会先让主进程转成 PDF，再用内核 PDF 阅读器显示
    if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf' || kind === 'html' || kind === 'office') {
      subText(title);
      showMedia(kind === 'html' ? 'web' : kind, rel, name);
      markPicked(rel);
      return;
    }
    // ② 打包类（zip/rar/7z/psd/exe/db/iso/apk…）：内核渲染不了、也转不出 PDF ⇒ 提示卡 + 系统打开按钮
    if (kind === 'opaque') {
      subText(title);
      showOpaque(rel, name);
      markPicked(rel);
      return;
    }
    // ③ 文本类（md / 源码 / 数据 / 配置 / 认不出扩展名的）：读 utf8 正文
    subText('读取中…');
    dropMedia();
    md.innerHTML = '<div class="sr-empty">读取中…</div>';
    let res = null;
    try { res = await K.read(fq(rel)); } catch (e) { res = { ok: false, err: '读取异常：' + ((e && e.message) || e) }; }
    if (disposed || my !== seq) return;
    if (!res || !res.ok) {
      // ★2026-10-11★ 文件不在了（ENOENT：stat/readFile 失败，多见于档案里删过/改过名）⇒ 说人话 + 忘掉这个路径 + 回根，
      //   绝不把内核的 "ENOENT: no such file or directory, stat '…'" 原文糊在面板上。其它错误（越界/目录/权限/编码）照旧原样显示。
      if (/ENOENT|no such file or directory/i.test(String((res && res.err) || ''))) {
        emptyState('上次看的文件不在了（可能已改名或移动）　·　原路径：' + F(rel) + '　·　已回到档案根目录');
        try { localStorage.removeItem(LASTKEY); } catch (e) { /* ignore */ }
        try { window.dispatchEvent(new CustomEvent(EV_GOTO, { detail: { rel: '' } })); } catch (e) { /* ignore */ }
        return;
      }
      dropMedia();
      md.appendChild(el('div', 'sr-empty', (res && res.err) || '读取失败'));
      subText('');
      return;
    }
    var txt = String(res.content == null ? '' : res.content);
    // 认不出扩展名的文件（无后缀 / .sample 这类）：正文里出现 NUL（或大量坏字符）= 其实是二进制
    //   ⇒ 退回"打不开"卡片，绝不把乱码糊在面板里（不静默失败）
    if (kind === 'maybe-text' && srLooksBinary(txt)) {
      subText(F(rel) + '　·　' + srSize(res.size) + '　·　' + srTime(res.mtime));
      showOpaque(rel, name);
      markPicked(rel);
      return;
    }
    subText(F(rel) + '　·　' + srSize(res.size) + '　·　' + srTime(res.mtime));
    if (kind === 'md') showMarkdown(txt); else showPlainText(txt);
    if (res.cut) md.insertBefore(el('div', 'sr-cut', '⚠ 文件超过 4 MB，这里只渲染了前 4 MB'), md.firstChild);
    markPicked(rel);
  }

  // 文档里的链接：站内相对链接 → 原地跟读（_索引.md 里那一堆链接直接点就行）；外链 → 交给系统浏览器
  md.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    ev.preventDefault();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(href)) { srOpenPath(href); return; }
    if (href.charAt(0) === '#') return;
    // ★2026-10-13★ Markdown 里的目标路径必须允许**百分号编码**：文件名带半角空格或半角括号时
    //   （例：`中国鸟类图鉴(1).pdf`、`中国毒蛇及蛇伤救治 (蓝海，陈远聪).pdf`），
    //   裸写会被 Markdown 语法截断（`)` 提前结束目标），所以档案索引里统一写成 `%28`/`%20`
    //   —— 浏览器会自动解码，但这里是自己的渲染器，不解码就点不开（表现为"链接是死的"）。
    //   实测：自我复盘 `关系复盘\_索引.md`、`我的知识库\...\_索引.md` 里共 14 条这类链接。
    if (href.indexOf('%') >= 0) { try { href = decodeURI(href); } catch (e) { /* 不是合法编码就按原样用 */ } }
    var dir = curRel.indexOf('/') >= 0 ? curRel.replace(/[^/]*$/, '') : '';
    openDoc(srJoin(dir, href), null);
  });

  // 空状态：一段说明 + 根目录里的文档/目录快捷入口
  function emptyState(notice) {
    dropMedia();
    fname.textContent = '（未选择文档）';
    subText(SUB_HINT);
    var box = el('div', 'sr-empty sr-empty-big');
    box.appendChild(el('div', 'sr-empty-t', (ROOT || SR_LABEL) + ' · 文件预览'));
    if (notice) box.appendChild(el('div', 'sr-empty-s', notice));   // ★2026-10-11★ 回根原因（上次看的文件不在了），说人话
    box.appendChild(el('div', 'sr-empty-s', '在右上角「库」里单击一个文件，这里就会预览它（目录单击＝进入）。'
      + '单击、双击、怎么点都只在这里预览，只有这排的 🖥 才会拉起外部程序。'
      + '能预览的：md / txt / 代码 / json / csv 这些文本、图片（可滚轮缩放）、视频、音频、PDF、HTML、'
      + 'Word / Excel / PPT（自动转成 PDF 内嵌）；压缩包这类真的看不了的，会给一张提示卡 + 一键「用系统默认程序打开」。'
      + '看完点 ✕ 就能合上。'));
    md.appendChild(box);
    syncClose();                                  // 空状态 ⇒ ✕ 置灰（2026-10-13）
    if (!K) return;
    Promise.resolve(K.files(fq(''))).then(function (res) {
      if (disposed || !res || !res.ok) return;
      var quick = el('div', 'sr-quick');
      (res.rows || []).filter(function (r) { return r.isDir; }).forEach(function (r) {
        var b = el('button', 'sr-qbtn sr-qdir', '📁 ' + r.name);
        b.type = 'button';
        b.title = '在右上面板里进入这个目录';
        b.addEventListener('click', function () {
          try { window.dispatchEvent(new CustomEvent(EV_GOTO, { detail: { rel: r.name } })); } catch (e) { /* ignore */ }
        });
        quick.appendChild(b);
      });
      (res.rows || []).filter(function (r) { return !r.isDir; }).slice(0, 6).forEach(function (r) {
        var b = el('button', 'sr-qbtn', r.name);
        b.type = 'button';
        b.addEventListener('click', function () { openDoc(r.name, r.name); });
        quick.appendChild(b);
      });
      if (quick.childNodes.length) md.appendChild(quick);
      var rec = srLS('sr.recent', []), hot = srLS('sr.hot', {});
      function addList(t2, rels) {
        if (!rels || !rels.length) return;
        var h = el('div', 'sr-empty-s', t2);
        h.style.cssText = 'margin:16px 0 6px;font-weight:600;opacity:.85';
        md.appendChild(h);
        var wrap2 = el('div', 'sr-quick');
        rels.forEach(function (r) {
          var b = el('button', 'sr-qbtn', String(r).split(/[\\/]/).pop());
          b.type = 'button'; b.title = r;
          b.addEventListener('click', function () { openDoc(r, null); });
          wrap2.appendChild(b);
        });
        md.appendChild(wrap2);
      }
      addList('🕘 最近打开', rec.slice(0, 8));
      addList('🔥 热度榜', Object.keys(hot).sort(function (a, b) { return hot[b] - hot[a]; }).slice(0, 8));
    }).catch(function () { /* ignore */ });
  }

  bRe.addEventListener('click', function () { if (curRel) openDoc(curRel, null); });
  bOut.addEventListener('click', function () { if (curRel && !srOpenPath(F(curRel))) tip('打不开：主进程没有 openPath', 4000); });
  bRev.addEventListener('click', function () { if (curRel && !srRevealPath(F(curRel))) tip('打不开：主进程没有 revealPath / openFolder', 4000); });
  bCp.addEventListener('click', function () { if (curRel) tip(srCopy(F(curRel)) ? '✓ 已复制完整路径' : '复制失败', 2200); });

  // ---- ✕ 关闭当前预览（2026-10-13 加）----
  // 没打开任何文件时置灰（不然点了没反应，像坏了）。
  function syncClose() { bClose.disabled = !curRel; }
  function closeDoc() {
    if (!curRel) return;
    dropMedia();                                  // 图片/视频/PDF/HTML 这类挂在预览区的要一起销毁
    seq++;                                        // 还在路上的读取结果作废
    curRel = ''; br.cur = '';
    // 忘掉"上次看的文件"：不清的话下次开面板（或点 ⟳）它又自己恢复了，跟"我关掉了"矛盾
    try { localStorage.removeItem(LASTKEY); } catch (e) { /* ignore */ }
    emptyState('已关闭预览　·　再点右上角「库」里的文件名就能重新打开');
    syncClose();
    // 右上角文件库把高亮也去掉（只清高亮，不跳目录 —— 他可能正翻在很深的目录里）
    try { window.dispatchEvent(new CustomEvent(EV_CLEAR)); } catch (e) { /* ignore */ }
    tip('已关闭预览', 1600);
  }
  bClose.addEventListener('click', closeDoc);

  // ---- 最近打开 / 热度榜（只记路径，不记内容；空状态里展示，点一下直接开）----
  function srLS(k, d) {
    try { var v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; }
  }
  function srTrack(rel) {
    if (!rel) return;
    try {
      var rec = srLS('sr.recent', []);
      if (!Array.isArray(rec)) rec = [];
      rec = [rel].concat(rec.filter(function (x) { return x !== rel; })).slice(0, 10);
      localStorage.setItem('sr.recent', JSON.stringify(rec));
      var hot = srLS('sr.hot', {});
      if (!hot || typeof hot !== 'object' || Array.isArray(hot)) hot = {};
      hot[rel] = (hot[rel] || 0) + 1;
      localStorage.setItem('sr.hot', JSON.stringify(hot));
    } catch (e) { /* ignore */ }
  }
  var srOpenOrig = openDoc;
  openDoc = function (rel, name) { try { srTrack(rel); } catch (e) { /* ignore */ } return srOpenOrig(rel, name); };

  var last = '';
  try { last = localStorage.getItem(LASTKEY) || ''; } catch (e) { last = ''; }
  if (last) openDoc(last, null); else emptyState();

  return function () {
    disposed = true;
    seq++;                     // 还在路上的读取结果一律作废
    dropMedia();               // 挂在这儿的通用预览渲染器（图/视频/PDF/HTML）要一起销毁，别留下监听与 webview
    if (br.open === mine) br.open = null;
    if (br.cur === curRel) br.cur = '';
  };
};

// ============ 右上角「MCP」开关面板（2026-09-21）============
// 面板本体在同目录 mcp-panel.js：本文件每次点 ⟳ 都会重新执行，所以这里用带版本号的
// 动态 <script> 把面板也一起重载（删旧的再加新的）—— 改面板只需点 ⟳，不必重启 GUI。
(function () {
  try {
    var old = document.getElementById('mcp-panel-script');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var s = document.createElement('script');
    s.id = 'mcp-panel-script';
    s.src = 'mcp-panel.js?v=' + Date.now();
    (document.body || document.documentElement).appendChild(s);
  } catch (e) { if (window.console) console.warn('[mcp] 面板加载失败', e); }
})();

// ---- 网页版 AI 桥（renderer\webai-bridge.js）----
// 让任何会话/脚本能问顶栏那 5 个免费网页版（入口：scripts\webai.mjs）。
// 靠 window.__kunWebAiBridge 幂等：⟳ 重跑只是换一次回调，监听不叠（preload 侧只有一个分发器）。
(function () {
  var old = document.getElementById('webai-bridge-script');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var s = document.createElement('script');
  s.id = 'webai-bridge-script';
  s.src = 'webai-bridge.js?v=' + Date.now();
  (document.body || document.documentElement).appendChild(s);
})();

// ============ 面板对话框「焦点自愈」（2026-09-21）============
// 症状（用户实测原话）：对准面板窗口打字，字不进对话输入框、聊天框不显示，切到别的软件再切回来才好。
// 病因：宿主（<webview> 的 embedder）与 guest 的焦点不同步 —— guest 里的 composer 本来记得焦点，
//       但系统焦点没交给 guest，键盘事件就落在宿主那层（字跑到左上角那块），对话输入框自然不动。
// 修法：只在「guest 内部没有任何可编辑元素持有焦点」时，把焦点交回 guest **最靠下**的可编辑元素
//       （DSH 的 composer 就在页面底部）。用户正在打字时它已经持有焦点 ⇒ 这条分支不会走 ⇒ 绝不打断输入。
// 三道护栏（都是实测会踩到的场景）：
//   ① 宿主自己在输入（重命名节点、画布输入框等）⇒ 不抢；
//   ② 用户正待在别的 <webview> 里（顶栏网页版 AI 窗口、另一个面板）⇒ 不抢；
//   ③ 同一个位置 300ms 内只做一次（focus / transition 会连成一串）。
// 触发点＝用户手动的那个动作：窗口重新拿到系统焦点（alt-tab 回来）／页面重新可见／面板动画结束。
// 生效：改本文件 → 点顶栏 **⟳**（renderer 热更新），**不用重启**。排查用：控制台 `__kunFocusHealNow()`。
(function () {
  if (window.__kunFocusHeal) return;          // ⟳ 重跑只是重新执行本文件 ⇒ 装一次就够
  window.__kunFocusHeal = true;
  var HEAL = '(function(){try{' +
    'function ok(el){return !!el&&(el.tagName==="TEXTAREA"||el.tagName==="INPUT"||el.isContentEditable===true);}' +
    'var a=document.activeElement;' +
    'if(ok(a)){var ra=a.getBoundingClientRect();if(ra.width>40&&ra.height>8)return "keep:"+a.tagName;}' +
    'var n=document.querySelectorAll("textarea,[contenteditable=true]"),best=null,bestTop=-1e9;' +
    'for(var i=0;i<n.length;i++){var e=n[i],r=e.getBoundingClientRect(),s=getComputedStyle(e);' +
    'if(r.width<40||r.height<8||s.display==="none"||s.visibility==="hidden"||s.pointerEvents==="none")continue;' +
    'if(r.top>bestTop){bestTop=r.top;best=e;}}' +
    'if(best){try{best.focus();}catch(e2){}return "fix:"+best.tagName;}' +
    'return "none";}catch(e){return "err";}})()';
  function panelWv() {                        // 正在显示的那个对话面板 webview（有面积 = 在显示）
    var list = document.querySelectorAll('#harness-webview, webview.harness-wv'), best = null, area = 0;
    for (var i = 0; i < list.length; i++) {
      var wv = list[i], r;
      try { r = wv.getBoundingClientRect(); } catch (e) { continue; }
      if (r.width < 120 || r.height < 120) continue;
      var s = getComputedStyle(wv);
      if (s.display === 'none' || s.visibility === 'hidden') continue;
      if (r.width * r.height > area) { area = r.width * r.height; best = wv; }
    }
    return best;
  }
  var last = 0;
  // 留痕：每次自愈都往 data\focus-heal.log 追一行（只留最后 300 行）——
  // 这样"到底有没有再犯"不用靠用户开控制台，看文件就知道（走 app.file 通道，只允许 <盘根>:/E: 盘）。
  var LOG = '<工作台>\\外壳\\data\\focus-heal.log';   // 2026-12-23：占位符换成真实路径
  function logHeal(why, r) {
    try {
      if (!window.app || !window.app.file || !window.app.file.write) return;
      window.app.file.read(LOG).then(function (res) {
        var old = (res && res.ok && res.text) ? res.text.split('\n') : [];
        var d = new Date();
        var stamp = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) +
          ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
        old.push(stamp + '  ' + why + ' → ' + r);
        var keep = old.filter(function (x) { return x !== ''; }).slice(-300);
        return window.app.file.write(LOG, keep.join('\n') + '\n');
      }).catch(function () { });
    } catch (e) { /* ignore */ }
  }
  function heal(why) {
    var wv = panelWv();
    if (!wv || !wv.focus) return;
    var ae = document.activeElement;                                   // ①② 两道护栏
    if (ae && ae !== document.body) {
      if (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable) return;
      if (ae.tagName === 'WEBVIEW' && ae !== wv) return;
    }
    try { wv.focus(); } catch (e) { }
    try {
      wv.executeJavaScript(HEAL).then(function (r) {
        logHeal(why, r);
        if (window.console && r && r.indexOf('fix') === 0) console.log('[focus-heal] ' + why + ' → ' + r);
      }).catch(function () { });
    } catch (e) { }
  }
  function healSoon(why) {
    var t = Date.now(); if (t - last < 300) return; last = t;           // ③ 防抖
    setTimeout(function () { heal(why); }, 60);
  }
  window.addEventListener('focus', function () { healSoon('win-focus'); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) healSoon('visible'); });
  document.addEventListener('transitionend', function (e) {
    var c = e.target && e.target.classList;
    if (c && (c.contains('panel-body') || c.contains('view-body') || c.contains('webai-body'))) healSoon('anim');
  }, true);
  window.__kunFocusHealNow = function () { heal('manual'); return 'ok'; };   // 手动触发（排查用）
})();

// ================= 独立窗口「置顶」（2026-09-23 第十一轮；第十二轮修"刷新多一个" + 换线性图钉）=================
// 场景分离窗口（?solo=1，主进程 createWindow({scene}) 打开的独立窗口）顶部菜单栏加一个置顶按钮：
// 点它 = 主进程 win.setAlwaysOnTop 开关 ⇒ 置顶后窗口浮在最上层，缩小独立窗口也能
// 「一边看独立窗口、一边看主窗口」，点主窗口/其它页面不会被遮挡。再点取消。
// 放 renderers.js（⟳ 即见）；切置顶走 app.setAlwaysOnTop（preload/main 暴露，重启 GUI 后可用；
// 老宿主没有它 ⇒ 按钮不显示，不崩）。
// ⚠ **必须幂等**：⟳ 是**热更新**（renderer.js 的 hotReloadRenderers() 重新加载本文件、DOM 不重载）
//   ⇒ 这段 IIFE 每点一次 ⟳ 就重跑一遍。原来无条件 insertBefore，点几次就插几个按钮（用户实测报的 bug）。
//   现在：先摘掉旧的 #btn-flow-pin 再重建 —— 旧的 click 监听随节点一起丢掉，**不会**出现"两个监听
//   各切一次 = 点了没反应"；置顶状态记在 data-on 上（DOM 不重载 ⇒ 刷新后状态不丢，接着显示"已置顶"）。
// 图标：与顶栏其它线性图标（手机/技能）同款 —— 16×16、currentColor、stroke-width 1.3 的**图钉**，
//   不再是 📌 emoji（emoji 大小/配色跟着系统字体走，跟顶栏不搭）。
(function () {
  if (!/[?&]solo=1/.test(window.location.search || '')) return;   // 只在独立窗口显示
  var bar = document.querySelector('.titlebar-controls');
  var minBtn = document.getElementById('btn-min');
  if (!bar || !minBtn) return;
  if (!(window.app && window.app.setAlwaysOnTop)) return;         // 老宿主没有这个 IPC ⇒ 干脆不显示按钮

  var PIN_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
    + '<path d="M6.15 1.85h3.7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>'
    + '<path d="M7.05 1.85v3.3L4.85 7.6v1.25h6.3V7.6L8.95 5.15v-3.3" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>'
    + '<path d="M8 8.85v5.3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>'
    + '</svg>';

  var prevs = document.querySelectorAll('#btn-flow-pin');        // ⚠ 老版本可能已经插了**好几个**（同 id 重复），getElementById 只拿得到第一个 ⇒ 用 querySelectorAll 全摘
  var on = prevs.length ? prevs[prevs.length - 1].getAttribute('data-on') === '1' : false;
  prevs.forEach(function (b) { b.remove(); });                   // 连旧的 click 监听一起丢掉（避免双触发）
  var btn = el('button', 'tb-btn tb-tools');
  btn.type = 'button';
  btn.id = 'btn-flow-pin';
  btn.innerHTML = PIN_SVG;
  function paint() {
    btn.classList.toggle('on', on);
    btn.setAttribute('data-on', on ? '1' : '0');
    btn.title = on
      ? '已置顶（点我取消：窗口回到普通层，会被其它窗口挡住）'
      : '置顶显示：窗口浮在最上层，缩小后一边看独立窗口一边看主窗口';
  }
  btn.addEventListener('click', async function () {
    var want = !on;
    on = want; paint();                     // 先乐观切换（IPC 回来前界面不卡）
    try {
      var r = await window.app.setAlwaysOnTop(want);
      if (!r || !r.ok) { on = !want; paint(); }
    } catch (e) { on = !want; paint(); }
  });
  paint();
  bar.insertBefore(btn, minBtn);            // 排在 ─ □ ✕ 那组前面，紧挨窗口控制按钮
})();

// ==========================================================================================
// 2026-10-19（宿主：「看着没变化」）—— styles.css 热重载
//   根因：刷新面板只重载 webview + 重跑页面脚本，**不会重新拉 styles.css** ⇒ 改 CSS 以前必须整页刷新。
//   做法：每 2 秒 stat 一次 styles.css 的 mtime，变了就给 <link> 换个查询串 ⇒ 浏览器重新拉文件。
//   纯渲染层（不碰 main/preload）；幂等：计时器挂在 window.__dshCssHot 上，⟳ 多次也只跑一个。
// ==========================================================================================
(function cssHotReload() {
  try {
    if (window.__dshCssHot) return;
    var F = window.app && window.app.file;
    if (!F || !F.stat) return;                       // 老宿主没有 stat ⇒ 静默跳过
    var link = document.querySelector('link[rel="stylesheet"][href*="styles.css"]');
    if (!link) return;
    var winPath = decodeURIComponent(location.pathname).replace(/^\//, '').replace(/\//g, '\\');
    var cssPath = winPath.replace(/[^\\]+$/, 'styles.css');
    window.__dshCssHot = { at: 0, path: cssPath, link: link, n: 0 };
    var last = 0;
    function tick() {
      Promise.resolve().then(function () { return F.stat(cssPath); }).then(function (st) {
        if (!st || !st.exists) return;
        var t = Number(st.mtime) || 0;
        if (!t) return;
        if (last && t !== last) {
          link.href = 'styles.css?v=' + t;
          window.__dshCssHot.n++;
          window.__dshCssHot.at = Date.now();
          if (window.console) console.log('[cssHot] styles.css 变了 ⇒ 重新加载（第 ' + window.__dshCssHot.n + ' 次）');
        }
        last = t;
      }).catch(function () { /* 读不到就算了 */ });
      window.__dshCssHot.at = window.__dshCssHot.at || Date.now();
      window.__dshCssHot.at = window.__dshCssHot.at || Date.now();
    }
    tick();
    setInterval(tick, 2000);
  } catch (e) { /* 装饰失败不影响主流程 */ }
})();

// ==========================================================================================
// 2026-10-19 22:4x（宿主：「打开工作台时 B站场景的网页也露出来」· dg-dsh 定位）
//   机制：切视图只切 .active 类 ⇒ #scenario-view 变 display:none，但 Electron 的 <webview> 是独立 guest view，
//         **不跟着 display:none 隐藏** ⇒ 残影露出来（harness 视图里也能看到 B站网页）。
//   做法：用本仓既有先例（renderers.js L1412：隐藏层用 opacity:0 + pointer-events:none，**不用 display:none**，
//         否则终端/webview 的尺寸测量会失真）——
//     · #scenario-view 失去 .active ⇒ 把里面所有 webview 设 opacity:0 / pointer-events:none（保留尺寸与运行状态）
//     · 重新拿到 .active ⇒ 还原
//     · ⛔ 绝不动 src / 不 reload（B站登录态与页面进度都要保住）
//     · ⚠ 只管 #scenario-view 里的 webview，**不碰 harness 自己的 #harness-webview**
//   场景 A⇄B 互切：grid 会被重建、旧 guest 可能残留一帧 ⇒ 点场景标签时先 park，400ms 后按 .active 状态复位。
// ==========================================================================================
(function parkScenarioWebviews() {
  try {
    if (window.__dshParkWv) return;                       // 幂等：⟳ 多次只装一次
    var host = document.getElementById('scenario-view');
    if (!host) return;
    window.__dshParkWv = true;

    function each(fn) {
      var list = host.querySelectorAll('webview');
      for (var i = 0; i < list.length; i++) fn(list[i]);
    }
    function park(hide) {
      each(function (w) {
        if (hide) {
          if (!w.__dshParked) {
            w.__dshParked = { opacity: w.style.opacity, pe: w.style.pointerEvents };
          }
          w.style.opacity = '0';
          // 2026-10-19 宿主「B站内容操作不了」：这里原来越权设了 pointer-events:none，
          //   一旦某次 sync 没跑（页面重建时序）就会把可见的 webview 钉成不可点。
          //   其实隐藏时父级是 display:none，本来就点不到 ⇒ 这行不需要。
        } else if (w.__dshParked) {
          w.style.opacity = w.__dshParked.opacity || '';
          w.style.pointerEvents = '';   // 无条件清掉：宁可多点穿透，也不能让页面点不动
          delete w.__dshParked;
        }
      });
    }
    function sync() { park(!host.classList.contains('active')); }

    // ① 视图切换：盯 #scenario-view 的 class
    new MutationObserver(sync).observe(host, { attributes: true, attributeFilter: ['class'] });
    sync();

    // ② 场景 A⇄B：点标签时先压住，等重建完（400ms）再按当前可见性复位
    // 2026-10-19 宿主「B站内容操作不了」：原来点场景标签会先 park(true) 再 400ms 复位 ⇒ 时序一乱就把页面钉成不可点。
    //   这里整段撤掉：A⇄B 的残帧最多闪一下，但绝不会让人点不动（可点优先于好看）。
    // ③ 兜底：grid 内容变化时（场景重建）也让新加入的 webview 跟随当前可见性
    var grid = document.getElementById('grid');
    if (grid) {
      new MutationObserver(function () { if (!host.classList.contains('active')) park(true); })
        .observe(grid, { childList: true });
    }
    // 2026-10-19 兜底看门狗：每 2s 检查一次 —— 场景视图激活时，任何被 park 过的 webview 立即还原。
    //   （宁可多跑一个很轻的定时器，也不允许"页面看得见却点不动"）
    setInterval(function () { if (host.classList.contains('active')) park(false); }, 2000);
    // 2026-10-19 23:2x（bv-ai：也许输入没路由到 guest）—— 场景激活时给 webview 补一次 focus（无损）。
    //   ⚠ `重新 append` 那条我先**不启用**：移动 <webview> 可能让 guest 重载（B站会丢页面进度），
    //   等探针 `_点击探针.json` 里的 clicks / hostTop 出来再决定（clicks=0 且 hostTop=webview 才用）。
    new MutationObserver(function () {
      try {
        if (!host.classList.contains('active')) return;
        var ws = host.querySelectorAll('webview');
        for (var i = 0; i < ws.length; i++) {
          var w = ws[i];
          // 2026-10-19 23:3x：探针实测 clicks=0 且 hostTop=webview（没有遮挡、自身也没 pointer-events）
          //   ⇒ 就是 guest 的输入没路由。按 bv-ai 建议：**可见后重新挂一次**（同父容器内 append 回去），
          //   强制 guest 重新计算输入区域。每个 webview 只做一次（避免每次切场景都重挂）。
          if (w && !w.__dshRemounted) {
            w.__dshRemounted = 1;
            try { var pp = w.parentNode; if (pp) pp.appendChild(w); } catch (e) { /* ignore */ }
          }
          try { if (w && w.focus) w.focus(); } catch (e) {}
        }
      } catch (e) { /* ignore */ }
    }).observe(host, { attributes: true, attributeFilter: ['class'] });
    if (window.console) console.log('[park] 场景 webview 停车机制已装（opacity 方案，不动 src）');
  } catch (e) { /* 装饰失败不影响功能 */ }
})();

// ==========================================================================================
// 2026-10-21（宿主：顶栏 ⟳ 刷不到「原始对话面板」，而且它有时会空白）
//   ⟳ 原来只做两件事：热更新渲染器 + 重建**本地场景**；Harness（场景 0，内嵌 webview）根本不碰
//   ⇒ 所以刷不到。这里补一层（放 renderers.js，可热重载、不用重启工作台）：
//     ① Harness 页签下点 ⟳ ⇒ 真 reload 那个 webview（会话/布局都在引擎侧，刷新不丢）
//     ② 刷完 2.5s 自检：还空白 ⇒ 重新取一次带 token 的地址强刷
//     ③ 自愈：guest 进程崩了 / did-fail-load ⇒ 自动重载（最多 3 次，间隔递增，60s 冷却）
//     ④ 窗口获得焦点时，若当前就在 Harness 页且是空白 ⇒ 自动恢复（同样带冷却）
// ==========================================================================================
(function harnessRefreshHook() {
  var wv = document.getElementById('harness-webview');
  var btn = document.getElementById('btn-refresh');
  var view = document.getElementById('harness-view');
  if (!wv || !btn || !view) return;

  // 2026-10-21（宿主改口径）：**把"刷新"拆开** —— 顶栏 ⟳ 只刷场景，不再碰对话；
  //   对话面板单独一颗按钮，放在场景栏右侧「余额」旁边（宿主原话："到余额旁边专门刷新对话的"）。
  //   ⚠ 这一段必须放在"是否已挂监听"的判断**之前**：hotReload 重跑本文件时它每次都要重新插一次按钮。
  window.__mountChatReload = function () {
    try {
      var right = document.querySelector('.scenebar-right');
      if (!right) return;
      var olds = document.querySelectorAll('#btn-chat-reload');
      for (var i = 0; i < olds.length; i++) { if (olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]); }
      var b = document.createElement('button');
      b.type = 'button';
      b.id = 'btn-chat-reload';
      b.className = 'sb-reload';
      b.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M13.25 8a5.25 5.25 0 1 1-1.62-3.79" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>'
        + '<path d="M13.45 2.35v3.5H9.95" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>'
        + '</svg><span>刷新对话</span>';
      b.title = '只重载 DSH 引擎 的对话面板（场景不变、会话不丢；面板空白时点它就能救回来）';
      b.addEventListener('click', function (ev) { ev.stopPropagation(); reloadHarness(); });
      var chip = document.getElementById('balance-chip');
      if (chip && chip.parentNode === right) right.insertBefore(b, chip);   // 紧挨「余额」左边
      else right.insertBefore(b, right.firstChild);
    } catch (e) { /* ignore */ }
  };
  window.__mountChatReload();

  if (window.__harnessRefreshHooked) {        // ⟳ 重注入：别挂第二份监听
    window.__harnessWv = wv;
    return;
  }
  window.__harnessRefreshHooked = true;
  window.__harnessWv = wv;

  var BLANK_PROBE = '(() => { try {'
    + ' var r = document.getElementById("root"); if (!r || r.children.length === 0) return false;'
    + ' if (document.querySelector(\'[data-side="sidebar"]\') || document.querySelector("[data-chat-flow]") || document.querySelector("[data-phase]")) return true;'
    + ' return (r.innerText || "").trim().length > 20;'
    + ' } catch (e) { return false; } })()';

  function toast(msg, bad) {
    try {
      var box = document.querySelector('.tbs-toasts');
      if (!box) { box = document.createElement('div'); box.className = 'tbs-toasts'; document.body.appendChild(box); }
      var t = document.createElement('div');
      t.className = 'tbs-toast' + (bad ? ' bad' : '');
      t.textContent = msg;
      box.appendChild(t);
      setTimeout(function () { t.classList.add('out'); setTimeout(function () { t.remove(); }, 320); }, 3600);
    } catch (e) { /* ignore */ }
  }
  function isActive() { try { return view.classList.contains('active'); } catch (e) { return false; } }
  var lastAuto = 0;
  function canAuto() { var now = Date.now(); if (now - lastAuto < 60000) return false; lastAuto = now; return true; }

  function reloadHarness(why, quiet) {
    try {
      var src = wv.getAttribute('src') || '';
      if (!src) {
        // 还没拿到地址（引擎刚起）⇒ 交给 renderer.js 的 loadHarness
        if (typeof window.loadHarness === 'function') window.loadHarness();
        if (!quiet) toast('对话面板还没加载，已让它重新加载');
        return;
      }
      try { wv.reload(); } catch (e) { /* ignore */ }
      if (!quiet) toast('已刷新对话界面' + (why ? '（' + why + '）' : ''));
      setTimeout(verify, 2500);
    } catch (e) { if (!quiet) toast('刷新失败：' + ((e && e.message) || e), true); }
  }

  // 刷完自检：还是空白 ⇒ 重新取一次带 token 的地址，强刷一遍
  function verify() {
    var p;
    try { p = wv.executeJavaScript(BLANK_PROBE); } catch (e) { return; }
    if (!p || !p.then) return;
    p.then(function (ok) {
      if (ok) return;
      try {
        if (!(window.app && window.app.getHarnessUrl)) return;
        window.app.getHarnessUrl().then(function (url) {
          if (!url) return;
          try { wv.setAttribute('src', 'about:blank'); } catch (e) { /* ignore */ }
          setTimeout(function () { try { wv.setAttribute('src', url); } catch (e) { /* ignore */ } }, 80);
          toast('界面仍是空白 ⇒ 已重新取地址强刷（多半是引擎 token 换过了）', true);
        }).catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
    }).catch(function () { /* 执行不了 = 还在加载 */ });
  }

  // 自愈 ①：guest 进程崩了
  var autoTries = 0;
  try {
    wv.addEventListener('render-process-gone', function () {
      if (autoTries >= 3) return;
      autoTries++;
      setTimeout(function () { reloadHarness('渲染进程崩了，自动恢复', true); }, 800 * autoTries);
    });
    wv.addEventListener('crashed', function () {
      if (autoTries >= 3) return;
      autoTries++;
      setTimeout(function () { reloadHarness('渲染进程崩了，自动恢复', true); }, 800 * autoTries);
    });
    // 自愈 ②：加载失败（-3 = 主动取消，不算）
    wv.addEventListener('did-fail-load', function (e) {
      if (e && e.errorCode === -3) return;
      if (autoTries >= 3) return;
      autoTries++;
      setTimeout(function () { reloadHarness('加载失败，自动恢复', true); }, 1200 * autoTries);
    });
    wv.addEventListener('did-finish-load', function () { autoTries = 0; });
  } catch (e) { /* ignore */ }

  // 自愈 ③：窗口回到前台、且当前就在 Harness 页 → 探一次空白（60s 冷却）
  window.addEventListener('focus', function () {
    if (!isActive()) return;
    if (!canAuto()) return;
    var p;
    try { p = wv.executeJavaScript(BLANK_PROBE); } catch (e) { return; }
    if (!p || !p.then) return;
    p.then(function (ok) {
      try { if (!ok && !wv.isLoading()) reloadHarness('检测到空白，自动恢复', true); } catch (e) { /* ignore */ }
    }).catch(function () { /* ignore */ });
  });
})();

// ==========================================================================================
// 2026-10-21（宿主：「把这四个用一个大胶囊扩住，他们是一类」）
//   这四个 = 插件 🧩 / 技能 ✨ / MCP 🔌 / 工具 🛠 —— 都是"扩展类"入口，
//   原来散在顶栏里跟 ⟳、序号、模型、窗口按钮混在一起。这里给它们套一个圆角大胶囊（.tb-group）。
//   ⚠ btn-mcp 是 mcp-panel.js **后来才插**的 ⇒ 用 MutationObserver + 前 12 秒补几次，
//      保证它一出现就被收进同一个胶囊；⟳ 重注入也幂等（有 #tb-group-ext 就只校正顺序）。
// ==========================================================================================
(function extGroupTopbar() {
  var IDS = ['btn-plugins', 'btn-skills', 'btn-mcp', 'btn-tools'];
  function ensure() {
    try {
      var controls = document.querySelector('#titlebar .titlebar-controls');
      var first = document.getElementById('btn-plugins');
      if (!controls || !first) return;
      var group = document.getElementById('tb-group-ext');
      if (!group) {
        group = document.createElement('div');
        group.className = 'tb-group';
        group.id = 'tb-group-ext';
        group.title = '扩展：插件 / 技能 / MCP / 工具';
        controls.insertBefore(group, first);
      }
      var want = [];
      for (var i = 0; i < IDS.length; i++) {
        var b = document.getElementById(IDS[i]);
        if (b) want.push(b);
      }
      var now = Array.prototype.slice.call(group.children);
      var same = want.length === now.length && want.every(function (b, k) { return now[k] === b; });
      if (!same) { for (var j = 0; j < want.length; j++) group.appendChild(want[j]); }
    } catch (e) { /* ignore */ }
  }
  ensure();
  var tries = 0;
  var t = setInterval(function () { ensure(); if (++tries > 20) clearInterval(t); }, 600);
  try {
    var c = document.querySelector('#titlebar .titlebar-controls');
    if (c && window.MutationObserver) {
      var mo = new MutationObserver(function () { ensure(); });
      mo.observe(c, { childList: true });
    }
  } catch (e) { /* ignore */ }
  window.addEventListener('focus', ensure);
})();

// 2026-10-22（宿主：分离窗口拖不动、要"左上角标题能拖"）——
//   .brand 从 no-drag 改成 drag（整块标题都能拖窗口），代价是 :hover 不投递事件 ⇒ 版本卡出不来。
//   补法：只有那颗小圆点还留 no-drag（能收鼠标事件），悬停它时给 .brand 挂 .is-tip，CSS 负责显示版本卡。
//   放 renderers.js ⇒ ⟳ 即生效，不用重启。
(function brandTipOnDot() {
  try {
    var brand = document.querySelector('#titlebar .brand');
    var dot = document.getElementById('brand-dot');
    if (!brand || !dot || dot.__tipBound) return;
    dot.__tipBound = true;
    dot.addEventListener('mouseenter', function () { brand.classList.add('is-tip'); });
    dot.addEventListener('mouseleave', function () { brand.classList.remove('is-tip'); });
  } catch (e) { /* ignore */ }
})();

// 2026-10-22（宿主：预览统一收到「设置 → 启动动画」插件页）——
//   外壳只负责"被叫醒"：插件写 外壳\data\boot-preview.json  {"id":"<动画id>","at":<毫秒>}
//   这里每 1.2 秒看一眼；at 比上次处理过的更大就 __bootPreview(id) 播一遍。
//   · at 记在 localStorage（app.bpw.at）⇒ 页面重载/重启不会把同一条指令再播一次
//   · 每次热注入重挂 interval（先 clear），避免旧实例被页面重载带走后变哑巴
//   · 只读文件，不写不删
(function bootPreviewWatch() {
  try {
    var F = window.app && window.app.file;
    if (!F || !F.read) return;
    if (window.__bpwTimer) { clearInterval(window.__bpwTimer); window.__bpwTimer = null; }
    var CFG = ((window.app && window.app.paths && window.app.paths.dataDir) || '.') + '\\boot-preview.json';
    var KEY = 'app.bpw.at';
    var lastAt = 0;
    try { lastAt = Number(localStorage.getItem(KEY)) || 0; } catch (e) { /* ignore */ }
    window.__bpwTimer = setInterval(function () {
      if (document.hidden) return;
      Promise.resolve(F.read(CFG)).then(function (r) {
        var txt = (typeof r === 'string') ? r : ((r && (r.text || r.content)) || '');
        if (!txt) return;
        var j = null;
        try { j = JSON.parse(txt); } catch (e) { return; }
        var at = Number(j && j.at) || 0;
        if (!at || at <= lastAt) return;
        lastAt = at;
        try { localStorage.setItem(KEY, String(at)); } catch (e) { /* ignore */ }
        var id = j && j.id ? String(j.id) : '';
        if (window.__bootPreview) window.__bootPreview(id || undefined);
      }).catch(function () { /* 读不到安静跳过 */ });
    }, 1200);
  } catch (e) { /* ignore */ }
})();
// [已搬走] renderers['neuron'] → 外壳\renderer\renderers-未启用.js（无场景引用；要用把那段贴回本文件）

// 写：只走 kun:tool:run（preload 里叫 app.film.run，历史命名）→ 工具\会议\会议.mjs

// 2026-12-11：会议面板渲染器已整段删除（能力 2026-12-10 撤掉，这里只是没人注销的残留；
//   要恢复请看 备份\删除-会议-20261210\。
