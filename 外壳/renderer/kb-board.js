// 外壳\renderer\kb-board.js —— 左下角「任务看板」胶囊（从 renderers-tail.js 摘出来的独立文件）
// 立因（2026-12-11 T-20261211-139）：胶囊原来长在 renderers-tail.js 里，tail 一被拆包/回退就整段丢，
//   宿主看到的是「看板胶囊连按钮一起没了」。摘成独立文件后，tail 再重建也丢不了它。
// 数据只读 <记忆库>\\_共享记忆\\看板.json；写走 工具\\看板.mjs（面板只发 IPC，不自己写库）。
// 单实例约定：本文件可被重复执行，旧实例 dispose 后重建，不会出现多个 #kun-board。
﻿// ==== [kun-board-capsule] 左下角任务看板悬浮卡 v3（2026-12-09 重写为单实例 + 2 秒轮询 + 三段计数 + 错误可见）
// ============================================================================
// 外壳级：左下角「任务看板」胶囊。数据只读 <记忆库>\_共享记忆\看板.json，写走 工具\看板.mjs。
// v3 立因：热更反复执行本文件 → 旧实例的 setInterval 不死 → 多个 #kun-board 抢同一个 id，
//   document.getElementById('kb-num') 永远更新到第一个（可能是已脱离文档的旧 root）⇒ 数字冻在 0。
//   所以：①旧实例必须 dispose；②所有查询都 root.querySelector，不查全局 id；③每 1 秒清掉非本实例的 #kun-board。
// ============================================================================
(function () {
  var AP = (typeof window !== 'undefined' && window.app) || {};
  var W = (typeof window !== 'undefined') ? window : {};

  // ---- 单实例：先拆旧（旧代码没有 dispose 时，至少把牌子摘掉，后面由 janitor 兜住）----
  try { if (W.__kunBoard && typeof W.__kunBoard.dispose === 'function') W.__kunBoard.dispose(); } catch (e) { /* ignore */ }
  try {
    var oldOnes = document.querySelectorAll('#kun-board');
    for (var oi = 0; oi < oldOnes.length; oi++) oldOnes[oi].remove();
  } catch (e) { /* ignore */ }

  var memRoot = (AP.paths && AP.paths.memRoot) || AP.memRoot || '';
  var JSON_PATH = memRoot ? (memRoot + '\\_共享记忆\\看板.json') : '';
  var LOG_PATH = memRoot ? (memRoot.replace(/\\场景记忆$/, '') + '\\kb-debug.log') : '';
  var KEY_OPEN = 'kun.board.open';
  var DOT = { todo: '🔵', doing: '🟡', wait: '🟠', block: '🔴', done: '✅', cancel: '⚪' };
  var NAME = { todo: '待办', doing: '进行中', wait: '等回执', block: '被卡住', done: '已完成', cancel: '已取消' };
  // 2026-12-10 宿主：「进行中形同摆设」⇒ doing 要有钟点
  function kbMins(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || ''));
    if (!m) return -1;
    var d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    return Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
  }
  function kbSpan(mm) {
    if (mm < 0) return '?';
    if (mm < 60) return mm + ' 分';
    if (mm < 1440) return (mm / 60).toFixed(mm < 600 ? 1 : 0) + ' 小时';
    return (mm / 1440).toFixed(1) + ' 天';
  }

  // ---- 日志：串行写，只留 200 行 ----
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hhmmss() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  var logQ = [], logBusy = false;
  function flushLog() {
    if (logBusy || !logQ.length || !LOG_PATH || !AP.file || !AP.file.write) return;
    logBusy = true;
    var batch = logQ.splice(0, 30).join('\n');
    Promise.resolve(AP.file.read(LOG_PATH)).then(function (r) {
      var old = (r && (r.text != null ? r.text : r.content)) || '';
      var lines = String(old).split(/\r?\n/).filter(Boolean).slice(-200);
      lines.push(batch);
      return AP.file.write(LOG_PATH, lines.join('\n') + '\n');
    }).catch(function () { /* 日志失败不能连环炸 */ }).then(function () {
      logBusy = false;
      if (logQ.length) flushLog();
    });
  }
  function dbg(msg) { if (!LOG_PATH) return; logQ.push(hhmmss() + ' ' + msg); flushLog(); }

  var data = null;      // 最近一次读成功的看板 JSON（读失败不清空，用于显示"最后一次已知"）
  var err = '';         // 非空 ⇒ 胶囊变红加 !
  var open = false;
  var selId = null;     // 当前展开详情的卡 id
  var lastSig = '';     // 数据 + 选中态指纹：没变就不重建 body，保住滚动和展开
  var root = null;
  var timers = [];

  try { open = localStorage.getItem(KEY_OPEN) === '1'; } catch (e) { /* ignore */ }
  if (W.__kunBoardOpen === true) open = true;

  function every(ms, fn) { var t = setInterval(fn, ms); timers.push(t); return t; }

  function css() {
    if (document.getElementById('kun-board-css')) return;
    var s = document.createElement('style');
    s.id = 'kun-board-css';
    s.textContent = [
      '#kun-board{position:fixed;left:12px;bottom:64px;z-index:900000;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;color:var(--text,#e6e6e6);user-select:none}',
      '#kun-board .kb-cap{cursor:grab}',
    '#kun-board .kb-cap.kb-drag{cursor:grabbing}',
    '#kun-board .kb-cap{display:flex;align-items:center;gap:6px;padding:6px 10px;border-radius:999px;',
      '  background:var(--bg-panel,#1f2430);border:1px solid var(--border,rgba(255,255,255,.14));cursor:pointer;',
      '  box-shadow:0 2px 10px rgba(0,0,0,.35);transition:border-color .2s,transform .2s}',
      '#kun-board .kb-cap:hover{border-color:var(--accent,#4c8dff)}',
      '#kun-board.kb-hot .kb-cap{border-color:#e0793a}',
      '#kun-board.kb-err .kb-cap{border-color:#e0524d}',
      '#kun-board .kb-cap.kb-flash{animation:kb-flash .6s ease 2}',
      '@keyframes kb-flash{0%,100%{transform:scale(1)}50%{transform:scale(1.06)}}',
      '#kun-board .kb-num,#kun-board .kb-doing,#kun-board .kb-block,#kun-board .kb-wait{font-weight:700}',
      '#kun-board .kb-num{color:var(--accent,#4c8dff)}',
      '#kun-board .kb-doing{color:#e0b64a}',
      '#kun-board .kb-block{color:#e0793a}',
'#kun-board .kb-wait{color:#5aa9e6}',
      '#kun-board .kb-sub{color:var(--text-dim,#9aa4b2)}',
      '#kun-board .kb-bang{color:#ff6b66;font-weight:700}',
      '#kun-board .kb-panel{display:none;position:absolute;left:0;bottom:40px;width:340px;max-height:60vh;overflow:auto;',
      '  background:var(--bg-panel,#1f2430);border:1px solid var(--border,rgba(255,255,255,.16));border-radius:10px;',
      '  box-shadow:0 8px 26px rgba(0,0,0,.45);padding:10px 12px}',
      '#kun-board.kb-open .kb-panel{display:block}',
      '#kun-board.kb-open .kb-cap{display:none}',
      '#kun-board .kb-head{display:flex;align-items:center;justify-content:space-between;font-weight:600;margin-bottom:6px;cursor:move}',
      '#kun-board .kb-x{cursor:pointer;color:var(--text-dim,#9aa4b2);padding:0 4px}',
      '#kun-board .kb-x:hover{color:var(--text,#fff)}',
      '#kun-board .kb-g{margin:8px 0 2px;color:var(--text-dim,#9aa4b2);font-size:12px}',
      '#kun-board .kb-row{padding:5px 6px;border-radius:6px;cursor:pointer;display:flex;gap:6px;align-items:flex-start}',
      '#kun-board .kb-row:hover{background:var(--bg-panel-hover,rgba(255,255,255,.07))}',
      '#kun-board .kb-t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#kun-board .kb-meta{color:var(--text-dim,#9aa4b2);font-size:12px;white-space:nowrap}',
      '#kun-board .kb-det{display:none;padding:6px 8px 8px 22px;color:var(--text-dim,#9aa4b2);font-size:12px;white-space:pre-wrap;word-break:break-all}',
      '#kun-board .kb-row.kb-sel+.kb-det{display:block}',
      '#kun-board .kb-empty{color:var(--text-dim,#9aa4b2);padding:6px 2px}',
      '#kun-board .kb-errline{color:#ff6b66;padding:6px 2px;white-space:pre-wrap}',
      '#kun-board .kb-open{color:var(--accent,#4c8dff);cursor:pointer;font-size:12px}',
    ].join('\n');
    document.head.appendChild(s);
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function mount() {
    if (root && !document.documentElement.contains(root)) root = null;
    if (root) return root;
    dbg('mount（open=' + open + '）');
    css();
    root = el('div');
    root.id = 'kun-board';
    var cap = el('div', 'kb-cap');
    cap.title = '任务看板（点开看全部）';
    cap.appendChild(el('span', '', '📋 '));
    // T-097 §五：胶囊只报「要我 X · 出事 Y」，不显示总计数；点开直达第一层（render 里先画等我三列）
    var line = el('span', 'kb-line');
    line.appendChild(el('span', 'kb-sub', '要我 ×'));
    var nTodo0 = el('span', 'kb-num', '0'); nTodo0.id = 'kb-num'; line.appendChild(nTodo0);
    line.appendChild(el('span', 'kb-sub', ' · 出事 ×'));
    var nBlock = el('span', 'kb-block', '0'); nBlock.id = 'kb-block'; line.appendChild(nBlock);
    line.appendChild(el('span', 'kb-sub', ' · 活卡 ×'));
    var nDoing = el('span', 'kb-doing', '0'); nDoing.id = 'kb-doing'; line.appendChild(nDoing);
    var nWait = el('span', 'kb-wait', '0'); nWait.id = 'kb-wait'; nWait.style.display = 'none'; line.appendChild(nWait);
    var doingSub = el('span', 'kb-sub kb-doing-sub', ''); line.appendChild(doingSub);
    cap.appendChild(line);
    var emptyTxt = el('span', 'kb-sub', '无活卡');
    emptyTxt.style.display = 'none';
    cap.appendChild(emptyTxt);
    var bang = el('span', 'kb-bang', '!');
    bang.style.display = 'none';
    cap.appendChild(bang);
    cap.addEventListener('click', function () { if (Date.now() - draggedAt < 300) return; setOpen(true); });
    root.appendChild(cap);

    var panel = el('div', 'kb-panel');
    var head = el('div', 'kb-head');
    head.appendChild(el('span', '', '📋 任务看板'));
    var x = el('span', 'kb-x', '✕ 收起');
    x.addEventListener('click', function (e) { e.stopPropagation(); setOpen(false); });
    head.appendChild(x);
    panel.appendChild(head);
    var body = el('div');
    body.id = 'kb-body';
    body.appendChild(el('div', 'kb-empty', 'loading…'));
    panel.appendChild(body);
    root.appendChild(panel);
    document.documentElement.appendChild(root);
    applyPos();
    bindDrag(cap);
    bindDrag(head);   // 2026-12-10 宿主：展开后也要能拖动
    try { window.addEventListener('resize', function () { applyPos(); }); } catch (e) { /* ignore */ }
    setOpen(open);
    return root;
  }

  // ---------- 拖动定位（宿主：浮窗别挡着别的东西）----------
  var KEY_POS = 'kun.board.pos';
  var draggedAt = 0;
  function clampPos(x, y) {
    var W = window.innerWidth, H = window.innerHeight;
    var w = (root && root.offsetWidth) || 170, h = (root && root.offsetHeight) || 34;
    return { x: Math.max(4, Math.min(W - w - 4, x)), y: Math.max(4, Math.min(H - h - 4, y)) };
  }
  function applyPos() {
    if (!root) return;
    var p = null;
    try { p = JSON.parse(localStorage.getItem(KEY_POS) || 'null'); } catch (e) { p = null; }
    if (p && typeof p.x === 'number' && typeof p.y === 'number') {
      var c = clampPos(p.x, p.y);
      root.style.left = c.x + 'px';
      root.style.top = c.y + 'px';
      root.style.bottom = 'auto';
    }
  }
  function savePos() {
    if (!root) return;
    var r = root.getBoundingClientRect();
    try { localStorage.setItem(KEY_POS, JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) })); } catch (e) { /* ignore */ }
  }
  function bindDrag(handle) {
    if (!handle || handle.__kbDrag) return;
    handle.__kbDrag = 1;
    var sx = 0, sy = 0, ox = 0, oy = 0, on = false, moved = 0;
    handle.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      var r = root.getBoundingClientRect();
      on = true; moved = 0;
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      root.style.left = r.left + 'px';
      root.style.top = r.top + 'px';
      root.style.bottom = 'auto';
      handle.classList.add('kb-drag');
      e.preventDefault();
    });
    document.addEventListener('mousemove', function (e) {
      if (!on) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
      var c = clampPos(ox + dx, oy + dy);
      root.style.left = c.x + 'px';
      root.style.top = c.y + 'px';
    });
    document.addEventListener('mouseup', function () {
      if (!on) return;
      on = false;
      handle.classList.remove('kb-drag');
      if (moved > 4) { draggedAt = Date.now(); savePos(); dbg('drag → ' + Math.round(root.getBoundingClientRect().left) + ',' + Math.round(root.getBoundingClientRect().top)); }
    });
  }

  function setOpen(v) {
    if (open !== !!v) dbg('setOpen(' + !!v + ')');
    open = !!v;
    try { W.__kunBoardOpen = open; } catch (e) { /* ignore */ }
    try { localStorage.setItem(KEY_OPEN, open ? '1' : '0'); } catch (e) { /* ignore */ }
    if (root) root.classList.toggle('kb-open', open);
    if (root) {
      var _pan = root.querySelector('.kb-panel');
      if (_pan) {
        if (open) {
          var _r = root.getBoundingClientRect();
          var _need = Math.min(window.innerHeight * 0.6, 380);
          if (_r.top < _need) { _pan.style.bottom = 'auto'; _pan.style.top = '40px'; }
          else { _pan.style.top = 'auto'; _pan.style.bottom = '40px'; }
        }
      }
    }
    lastSig = '';
    if (open) render();
  }

  // T-094：state 优先、兼容老字段 status（与派单台 taskState 同一套判定）
  function pst(t) {
    var s = String((t && (t.state || t.status)) || '').toLowerCase().trim();
    if (s === 'cancel' || s === 'cancelled' || s === 'canceled') return 'cancel';
    if (s === 'done' || s === 'todo' || s === 'doing' || s === 'wait' || s === 'block') return s;
    return 'other';
  }

  function tasks() { return ((data && data.tasks) || []).filter(function (t) { return t && pst(t) !== 'cancel'; }); }

  // T-097 §五：等我 = 拍板(ack=需要 且 todo) + 验收(done 且有回执) + 出事(block / doing 超 3 天没动)
  function needOf(t) {
    var s = pst(t);
    if (s === 'todo' && String(t.ack || '') === '需要') return 'decide';
    // 2026-12-10（命令复核）：验收过的 done 不进「要我验收」，与 `看板.mjs 决策台 --json`（!verified_at）保持一致
    if (s === 'done' && !t.verified_at) return 'review';
    if (s === 'block') return 'broken';
    if (s === 'doing' && kbMins(t.updated || t.claimed_at) >= 4320) return 'broken';
    return '';
  }
  function counts() {
    var live = tasks().filter(function (t) { return pst(t) === 'todo' || pst(t) === 'doing' || pst(t) === 'wait' || pst(t) === 'block'; });
    var c = { live: live, todo: 0, doing: 0, wait: 0, block: 0, stale: 0, worst: -1, need: { decide: [], review: [], broken: [] } };
    ((data && data.tasks) || []).forEach(function (t) { var k = needOf(t); if (k) c.need[k].push(t); });

    live.forEach(function (t) {
      if (pst(t) === 'todo') c.todo++;
      else if (pst(t) === 'doing') {
        c.doing++;
        var mm = kbMins(t.claimed_at);
        if (mm >= 0) { c.worst = Math.max(c.worst, mm); if (mm >= 240) c.stale++; }
      }
      else if (pst(t) === 'wait') c.wait++;        // 2026-12-10 宿主「那我没看到等待的」⇒ 等待单列，别并进阻塞
      else if (pst(t) === 'block') c.block++;      // 阻塞：卡死了
      else c.block++;
    });
    return c;
  }

  function render() {
    if (!root) return;
    var c = counts();
    var nTodo = root.querySelector('#kb-num');
    var nDoing = root.querySelector('#kb-doing');
    var nBlock = root.querySelector('#kb-block');
    var nWait = root.querySelector('#kb-wait');
    if (nTodo) nTodo.textContent = String(c.need.decide.length + c.need.review.length);
    if (nDoing) nDoing.textContent = String(c.doing);
    if (nWait) nWait.textContent = String(c.wait);
    var dSub = root.querySelector('.kb-doing-sub');
    if (dSub) {
      dSub.textContent = c.doing && c.worst >= 0 ? ('（' + (c.stale ? '⏳ ' : '') + kbSpan(c.worst) + '）') : '';
      dSub.style.color = c.stale ? '#e0793a' : '';
    }
    if (nBlock) nBlock.textContent = String(c.need.broken.length);
    var line = root.querySelector('.kb-line');
    var emptyTxt = root.querySelector('.kb-line + .kb-sub');
    var bang = root.querySelector('.kb-bang');
    if (line) line.style.display = c.live.length ? '' : 'none';
    if (emptyTxt) emptyTxt.style.display = c.live.length ? 'none' : '';
    if (bang) bang.style.display = err ? '' : 'none';
    root.classList.toggle('kb-hot', c.block > 0 || c.stale > 0);
    root.classList.toggle('kb-err', !!err);
    root.style.display = '';                       // 空板/读失败都不隐藏，改成"无活卡"/红! 让宿主看得见

    var body = root.querySelector('#kb-body');
    if (!body) return;
    var sig = JSON.stringify(c.live) + '|' + selId + '|' + err;
    if (sig === lastSig && body.childNodes.length) return;   // 没变 → 不重建，保住滚动与展开态
    lastSig = sig;
    var keepScroll = body.scrollTop;
    body.textContent = '';
    if (err) body.appendChild(el('div', 'kb-errline', '读看板出错：' + err));
    // 点开直达第一层（T-097 §五）：先把「等我」三列画在最上面，再列活卡
    (function paintNeed() {
      var DEF = [['decide', '要我拍板'], ['review', '要我验收'], ['broken', '出事了']];
      var any = false;
      DEF.forEach(function (d) {
        var arr = c.need[d[0]];
        if (!arr.length && d[0] !== 'broken') return;
        any = true;
        body.appendChild(el('div', 'kb-g kb-need-g', d[1] + ' (' + arr.length + ')'));
        if (!arr.length) body.appendChild(el('div', 'kb-empty', '今天没有需要你的'));
        arr.slice(0, 5).forEach(function (t) { body.appendChild(row(t)); });
        if (arr.length > 5) body.appendChild(el('div', 'kb-empty', '还有 ' + (arr.length - 5) + ' 张'));
      });
      if (any) body.appendChild(el('div', 'kb-g', '— 活卡 —'));
    })();
    if (nDoing) nDoing.textContent = String(c.live.length);
    if (!c.live.length) body.appendChild(el('div', 'kb-empty', '板上没有活卡。'));
    ['todo', 'doing', 'wait', 'block'].forEach(function (st) {
      var arr = c.live.filter(function (t) { return pst(t) === st; });
      if (!arr.length) return;
      body.appendChild(el('div', 'kb-g', (NAME[st] || st) + ' (' + arr.length + ')'));
      arr.forEach(function (t) {
        var frag = row(t);
        if (t.id && t.id === selId) {
          var first = frag.querySelector ? frag.querySelector('.kb-row') : null;
          if (first) first.classList.add('kb-sel');
        }
        body.appendChild(frag);
      });
    });
    if (keepScroll) body.scrollTop = keepScroll;
  }

  function row(t) {
    var wrap = document.createDocumentFragment();
    var r = el('div', 'kb-row');
    r.appendChild(el('span', '', DOT[pst(t)] || '·'));
    var tt = el('span', 'kb-t', String(t.title || '(无标题)'));
    tt.title = String(t.title || '');
    r.appendChild(tt);
    var metaTxt;
    if (pst(t) === 'doing') {
      var mm0 = kbMins(t.claimed_at);
      if (t.autoClaim) metaTxt = '待接单 · 派给 ' + toLabelOf(t) + ' · 已派 ' + kbSpan(mm0);
      else metaTxt = (t.by || '未署名') + ' · ' + (mm0 >= 240 ? '⏳ ' : '已跑 ') + kbSpan(mm0);
    } else metaTxt = t.due ? ('截止 ' + t.due) : String(t.updated || '').slice(11, 16);
    var metaEl = el('span', 'kb-meta', metaTxt);
    if (pst(t) === 'doing') metaEl.style.color = (kbMins(t.claimed_at) >= 240) ? '#e0793a' : '#c8a94a';
    r.appendChild(metaEl);
    var det = el('div', 'kb-det');
    var lines = [];
    lines.push('自 → 至：' + (t.from || '?') + ' → ' + toLabelOf(t));
    lines.push('状态：' + (NAME[pst(t)] || pst(t)) + '　ID：' + (t.id || ''));
    if (t.dod) lines.push('验收(DoD)：' + t.dod);
    if (t.due) lines.push('截止：' + t.due);
    if (t.claimed_at) {
      var mm1 = kbMins(t.claimed_at);
      if (pst(t) === 'doing' && t.autoClaim) {
        lines.push('派单：' + (t.from || '?') + ' 派给 ' + toLabelOf(t) + '　' + t.claimed_at + '（待接单，已等 ' + kbSpan(mm1) + (mm1 >= 120 ? '，⚠ 2 小时没人接' : '') + '）');
      } else {
        lines.push('认领：' + (t.by || '未署名') + '　' + t.claimed_at + (pst(t) === 'doing' ? '（已跑 ' + kbSpan(mm1) + (mm1 >= 240 ? '，⏳ 4 小时没回报，该说进展了' : '') + '）' : ''));
      }
      if (t.progress) lines.push('进展回报：' + t.progress + ' 次');
    } else if (pst(t) === 'done') lines.push('这张没走认领，直接完成的');
    if (t.note) lines.push('备注：' + t.note);
    if (t.artifacts && t.artifacts.length) lines.push('产物：' + t.artifacts.join('、'));
    det.textContent = lines.join('\n');
    var op = el('div', 'kb-open', '在场景里打开 →');
    op.addEventListener('click', function (e) { e.stopPropagation(); openScene(t.to, t.toPanel || t.toPanelName); });
    det.appendChild(op);
    r.addEventListener('click', function () {
      var was = r.classList.contains('kb-sel');
      var sibs = r.parentNode ? r.parentNode.querySelectorAll('.kb-sel') : [];
      for (var i = 0; i < sibs.length; i++) sibs[i].classList.remove('kb-sel');
      selId = (!was && t.id) ? t.id : null;
      lastSig = '';
      if (!was) r.classList.add('kb-sel');
    });
    wrap.appendChild(r);
    wrap.appendChild(det);
    return wrap;
  }

  // 2026-12-10：从看板跳到场景后，顺手把「待办处理下」填进那个场景的对话框（只填，不发送）
  var SUGGEST = '待办处理下';
  function toast(txt) {
    try {
      var t = document.createElement('div');
      t.textContent = txt;
      t.style.cssText = 'position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:2147483000;'
        + 'background:var(--bg-panel,#1b2230);border:1px solid var(--border,#33405a);color:var(--text,#e6edf7);'
        + 'font-size:12.5px;line-height:1.5;padding:8px 14px;border-radius:8px;max-width:70vw;pointer-events:none;'
        + 'box-shadow:0 6px 24px rgba(0,0,0,.35)';
      document.documentElement.appendChild(t);
      setTimeout(function () { try { t.remove(); } catch (e) { /* ignore */ } }, 3200);
    } catch (e) { /* ignore */ }
  }
  function harnessWvOf(full, panelId) {
    try {
      var hp = (((full || {}).panels) || []).filter(function (x) { return x && x.type === 'harness'; })[0];
      var wvs = [].slice.call(document.querySelectorAll('webview'));
      if (panelId) {   // 卡上指明了面板 ⇒ 就填那个面板的输入框，别填到隔壁
        var want = wvs.filter(function (w) { return String(w.getAttribute('partition') || '') === 'persist:harness-panel-' + panelId; })[0];
        if (want) return want;
      }
      if (hp && hp.id) {
        var hit = wvs.filter(function (w) { return String(w.getAttribute('partition') || '').indexOf(String(hp.id)) >= 0; })[0];
        if (hit) return hit;
      }
      return wvs.filter(function (w) { return String(w.getAttribute('partition') || '').indexOf('persist:harness-panel-') === 0; })[0] || null;
    } catch (e) { return null; }
  }
  function prefillChat(wv, text) {
    if (!wv || !wv.executeJavaScript) return Promise.resolve({ ok: false, err: '没有可用的会话窗口' });
    var js = '(function(){var txt=' + JSON.stringify(text) + ';'
      + 'var all=[].slice.call(document.querySelectorAll("textarea,input[type=text],[contenteditable=true]"));'
      + 'var vis=all.filter(function(n){var r=n.getBoundingClientRect();return r.width>80&&r.height>16&&n.offsetParent!==null;});'
      + 'var pref=vis.filter(function(n){var p=String(n.getAttribute("placeholder")||n.getAttribute("data-placeholder")||"");return /发消息|任务|提问|输入|说点/.test(p);});'
      + 'var ta=pref[0]||vis.sort(function(a,b){return b.getBoundingClientRect().height-a.getBoundingClientRect().height;})[0];'
      + 'if(!ta)return {ok:false,err:"没找到输入框（可见控件 "+vis.length+" 个）"};'
      + 'try{ta.focus();}catch(e){}'
      + 'if(ta.tagName==="TEXTAREA"||ta.tagName==="INPUT"){var proto=ta.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;'
      + 'var set=Object.getOwnPropertyDescriptor(proto,"value").set;set.call(ta,txt);'
      + 'ta.dispatchEvent(new Event("input",{bubbles:true}));ta.dispatchEvent(new Event("change",{bubbles:true}));}'
      + 'else{ta.textContent=txt;ta.dispatchEvent(new InputEvent("input",{bubbles:true,data:txt,inputType:"insertText"}));}'
      + 'try{ta.setSelectionRange(txt.length,txt.length);}catch(e){}'
      + 'var v=(ta.tagName==="TEXTAREA"||ta.tagName==="INPUT")?String(ta.value||""):String(ta.textContent||"");'
      + 'return {ok:v.replace(/\s+/g,"").indexOf(txt)>=0,tag:ta.tagName,val:v.slice(0,40)};})()';
    return Promise.resolve(wv.executeJavaScript(js, true)).then(function (r) { return r || { ok: false, err: '无返回' }; },
      function (e) { return { ok: false, err: '注入失败：' + String((e && e.message) || e) }; });
  }
  function fillWhenReady(name, full, text, tries, panelId) {
    var n = tries == null ? 6 : tries;
    return new Promise(function (res) { setTimeout(res, 420); }).then(function () {
      var wv = harnessWvOf(full, panelId);
      return prefillChat(wv, text).then(function (r) {
        if (r && r.ok) return r;
        if (n > 1) return fillWhenReady(name, full, text, n - 1, panelId);
        return r;
      });
    });
  }
  // 2026-12-10：场景跳转不再只认显示名 —— 宿主报「点『在场景里打开』toast 没找到场景「工作台」」，
  //   根因是 openScene 只做 s.name === name（卡片写的是旧名/别名/面板 id 就跳不过去）。
  //   现在按 场景 id → 显示名 → 别名表 → 面板 id/面板标题 → 包含关系 逐级认人；带面板时优先唤起那个面板。
var SC_ALIAS = { '剪辑': 'video' };
  function pickScene(list, name) {
    var n = String(name == null ? '' : name).trim();
    if (!n) return null;
    var arr = [].slice.call(list || []);
    var id = SC_ALIAS[n] || n;
    var by = function (fn) { for (var i = 0; i < arr.length; i++) { if (arr[i] && fn(arr[i])) return arr[i]; } return null; };
    return by(function (s) { return s.id === id; })
      || by(function (s) { return s.name === n; })
      || by(function (s) { return (s.panels || []).some(function (p) { return p && (p.id === n || String(p.title || '').indexOf(n) >= 0); }); })
      || by(function (s) { return String(s.name || '').indexOf(n) >= 0 || (n.indexOf(String(s.name || '')) >= 0 && String(s.name || '').length >= 2); });
  }
  function panelOfScene(hit, word) {
    var w = String(word == null ? '' : word).trim();
    if (!w) return null;
    return (((hit || {}).panels) || []).filter(function (p) {
      return p && (p.id === w || String(p.title || '').indexOf(w) >= 0 || String(p.sessionTitle || '').indexOf(w) >= 0);
    })[0] || null;
  }
  function panelShort(p) {
    if (!p) return '';
    return String(p.title || p.id || '').replace(/^AI[·•]\s*/, '').replace(/智能体$/, '').trim();
  }
  // 看板卡片的「至」显示：场景名 + 面板短名
  function toLabelOf(t) {
    var base = String((t && t.to) || '?');
    var pn = String((t && (t.toPanelName || t.toPanel)) || '').replace(/^AI[·•]\s*/, '').replace(/智能体$/, '').trim();
    return pn ? (base + ' · ' + pn) : base;
  }

  function openScene(name, panelWord) {
    try {
      return Promise.resolve(AP.listScenarios ? AP.listScenarios() : []).then(function (list) {
        var hit = pickScene(list, name);
        if (!hit) { toast('没找到场景「' + name + '」'); return; }
        var pn = panelOfScene(hit, panelWord);
        var label = hit.name + (pn ? ' · ' + panelShort(pn) : '');
        var tab = document.querySelector('#scenario-tabs .tab[data-sc-id="' + hit.id + '"]');
        if (tab) tab.click(); else toast('场景标签没找到（' + label + '）');
        setOpen(false);
        return Promise.resolve(AP.getScenario ? AP.getScenario(hit.id) : null).then(function (full) {
          return fillWhenReady(label, full, SUGGEST, 6, pn ? pn.id : '').then(function (r) {
            if (r && r.ok) {
              toast('已跳到「' + label + '」，输入框填好「' + SUGGEST + '」——发不发你定');
              dbg('prefill ok ' + label + ' ' + JSON.stringify(r));
            } else {
              toast('跳到「' + label + '」了，但没填进输入框：' + ((r && r.err) || '未知'));
              dbg('prefill fail ' + label + ' ' + JSON.stringify(r));
            }
          });
        });
      });
    } catch (e) { /* ignore */ }
  }

  function fail(msg) {
    err = String(msg || '未知错误');
    api.err = err;
    dbg('ERR ' + err);
    mount();
    render();
  }

  function refresh() {
    api.tick++;
    if (!JSON_PATH) { fail('memRoot 为空（window.app.paths.memRoot 没拿到）'); return; }
    if (api.tick % 30 === 1) dbg('tick#' + api.tick + ' 读 ' + JSON_PATH);
    return Promise.resolve(AP.file && AP.file.read ? AP.file.read(JSON_PATH) : null).then(function (r) {
      if (!r) { fail('AP.file.read 不可用'); return; }
      if (r.ok === false) { fail('读文件失败：' + (r.error || r.message || 'ok=false')); return; }
      var txt = (r.text != null ? r.text : r.content);
      if (txt == null || txt === '') { data = { tasks: [] }; err = ''; api.data = data; api.err = ''; api.at = hhmmss(); mount(); render(); return; }
      var j = null;
      try { j = JSON.parse(txt); } catch (e) { fail('JSON 解析失败：' + ((e && e.message) || e)); return; }
      if (!j || !Array.isArray(j.tasks)) { fail('看板.json 结构不对（缺少 tasks 数组）'); return; }
      var before = data ? counts().todo : null;
      data = j; err = '';
      api.data = j; api.err = ''; api.at = hhmmss(); api.path = JSON_PATH;
      mount();
      render();
      var now = counts().todo;
      if (before != null && now > before && root) {
        root.classList.add('kb-flash');
        setTimeout(function () { if (root) root.classList.remove('kb-flash'); }, 1400);
      }
      if (before !== now) dbg('计数 ' + before + ' → ' + now + '（todo/doing/block = ' + counts().todo + '/' + counts().doing + '/' + counts().block + '）');
    }, function (e) { fail('读失败：' + String((e && e.message) || e)); });
  }

  var api = {
    tick: 0, data: null, err: '', at: '', path: JSON_PATH,
    dispose: function () {
      for (var i = 0; i < timers.length; i++) clearInterval(timers[i]);
      timers = [];
      try { if (root) root.remove(); } catch (e) { /* ignore */ }
      try { var c = document.getElementById('kun-board-css'); if (c) c.remove(); } catch (e) { /* ignore */ }
      if (W.__kunBoard === api) W.__kunBoard = null;
    }
  };

  function boot() {
    if (!document.body) return setTimeout(boot, 300);
    W.__kb = api;
    W.__kunBoard = api;
    mount();
    refresh();
    every(2000, refresh);          // 2 秒：新卡 2 秒内出现
    // janitor：热更残留的旧实例（v2 没有 dispose，定时器不死、还会被看门狗补挂）会一直抢同一个位置。
    //   摘掉它的 root，并计数：短时间内反复复活 ⇒ 仅靠摘节点治不住，整页 reload 一次把旧闭包全清掉。
    var kills = 0;
    every(500, function () {
      var all = document.querySelectorAll('#kun-board');
      var killed = false;
      for (var i = 0; i < all.length; i++) {
        if (all[i] !== root) { try { all[i].remove(); } catch (e) { /* ignore */ } killed = true; }
      }
      if (killed) { kills++; dbg('janitor 摘掉旧胶囊 #' + kills); }
      if (kills >= 3) {
        kills = -9999;   // 只 reload 一次，别循环
        try { dbg('旧实例反复复活，整页 reload 清理闭合定时器'); } catch (e) { /* ignore */ }
        try { location.reload(); } catch (e) { /* ignore */ }
      }
      if (root && !document.documentElement.contains(root)) { root = null; mount(); render(); }
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && open) setOpen(false); });
    dbg('boot#1 v3 单实例，2 秒轮询，path=' + JSON_PATH);
  }
  boot();
})();
// ==== [kun-board-capsule] end ====
