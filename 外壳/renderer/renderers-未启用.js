// 渲染层 · 未启用渲染器归档（2026-12-23 搬出，搬不删）
// 这里的面板当前没有任何 场景 json 引用（已全仓扫描确认），也不被其它渲染层脚本调用。
// 要启用：把对应段整段贴回 renderers.js 里 `window.APP_RENDERERS = renderers;` 之前，再去场景 json 加面板。
// 依赖：renderers 对象、el() 等 renderers.js 顶层的工具函数（单独加载本文件不会生效，这是归档不是运行时文件）。
// 归档清单：dash / shell / log / combo / ctl / file / web / code-urls / neuron / reserved / site-folder / site-preview / site-about / site-media / site-projects / site-urls / app-window
//
// ⚠ 2026-12-23 私有化后的依赖变化（贴回前先看）：
//   · site-folder / site-preview / site-about / site-media / site-projects / site-urls / code-urls / file 依赖的
//     window.app.site（site:* IPC + preload site 命名空间 + 官网静态服务）已整套删除 —— 贴回前要先在 main.js / preload.js 恢复，
//     或把里面的 app.site.openFolder / openFile 改成 app.app.openPath（剪辑面板已经这么改过）。
//   · app-window 依赖的 app.appwin 仍在主进程与 preload 里（未删）。
//   · dash / shell / log / combo / ctl 依赖的 oa:* 仍是空桩（oaStore / oaSsh = __stubModule()），贴回也不会有真数据。

// ══════════ renderers['dash']（5.4KB，2026-12-23 搬出）══════════
// ============ dash：服务器状态（SSH 已连接 → 真实数据轮询；未连接 → oa-store 演示快照） ============
renderers.dash = (body, meta, head) => {
  oaSyncScenario(meta);   // 多公司模板：确保主进程用的是"本场景"的服务器配置
  const fallback = {
    host: 'prod-oa-01 (<内网IP>)',
    os: 'Ubuntu 22.04 LTS',
    uptime: '36 天 4 小时',
    cpu: 23, mem: 41, disk: 58,
    services: [
      { name: 'nginx', state: 'running', ok: true },
      { name: 'oa-app (gunicorn)', state: 'running', ok: true },
      { name: 'postgresql', state: 'running', ok: true },
      { name: 'redis', state: 'running', ok: true },
      { name: 'celery-worker', state: 'down', ok: false }
    ]
  };
  // 标题右侧连接徽标：🔴 实时 / 🟡 演示数据
  const badge = el('span', 'panel-sub dash-badge', '…');
  if (head) head.appendChild(badge);
  // 刷新周期小字：紧跟"实时"徽标（只显示秒数，省标题行空间）
  const refreshNote = el('span', 'stat-refresh', '20秒');
  if (head) head.appendChild(refreshNote); else body.appendChild(refreshNote);
  // 手动刷新按钮（放标题行最右）
  const dashRefresh = el('button', 'file-refresh', '🔄 刷新');
  dashRefresh.title = '立即采集服务器状态（不等自动周期）';
  dashRefresh.addEventListener('click', () => {
    dashRefresh.disabled = true;
    dashRefresh.textContent = '采集中…';
    tick(true, () => { dashRefresh.disabled = false; dashRefresh.textContent = '🔄 刷新'; });
  });
  if (head) {
    const acts = el('div', 'file-head-acts');
    acts.appendChild(dashRefresh);
    head.appendChild(acts);
  }
  // 运行时间一目了然，紧凑且保留分钟；天数很大时自动压缩防溢出：
  // 'up 1 week, 3 hours, 12 minutes' → '7天3时12分'；≥100 天 → 'N天N时'；超 1 年 → 'N年N天'
  const fmtUptime = (s) => {
    if (!s) return '--';
    const t = String(s);
    const grab = (re) => { const mm = t.match(re); return mm ? parseFloat(mm[1]) : 0; };
    const y = Math.floor(grab(/([\d.]+)\s*(?:years?|年)/));
    const mo = Math.floor(grab(/([\d.]+)\s*(?:months?|月)/));
    const d = Math.floor(grab(/([\d.]+)\s*(?:days?|天)/)) + Math.floor(grab(/([\d.]+)\s*(?:weeks?|周)/)) * 7;
    const h = Math.floor(grab(/([\d.]+)\s*(?:hours?|小时|时)/));
    let m = Math.floor(grab(/([\d.]+)\s*(?:minutes?|分钟|分)/));
    const sec = grab(/([\d.]+)\s*(?:secs?|秒)/);
    if (!y && !mo && !d && !h && !m && sec) m = Math.floor(sec / 60) || 1;
    if (y > 0) {
      const rd = mo * 30 + d;
      return rd ? y + '年' + rd + '天' : y + '年';
    }
    if (d >= 100) return d + '天' + (h ? h + '时' : '');
    if (d > 0) return d + '天' + (h ? h + '时' : '') + (m ? m + '分' : '');
    if (h > 0) return h + '时' + (m ? m + '分' : '');
    return m ? m + '分钟' : (sec ? sec + '秒' : t);
  };
  const paint = (s) => {
    body.innerHTML = '';
    const connected = !!(s && s.connected);
    badge.textContent = connected ? '🔴 实时' : '🟡 演示数据';
    badge.title = connected
      ? '已通过 SSH 连接真实服务器（每 20 秒自动刷新）'
      : '未连接真实服务器（配置 SSH 后自动切换实时）';
    // 顶部：主机 · 系统 · 端口
    const top = el('div', 'stat-top');
    const hostRaw = s.host || '未配置服务器';
    const hostEl = el('span', 'stat-host', oaMasked() ? oaMaskText(hostRaw) : hostRaw);
    const hostEye = el('button', 'stat-eye', '');
    hostEye.type = 'button';
    hostEye.innerHTML = oaEyeIcon(oaMasked());
    hostEye.title = oaMasked() ? '显示完整（当前已遮住）' : '遮住实例名/地址（录屏用）';
    hostEye.addEventListener('click', (ev) => {
      ev.stopPropagation();
      oaToggleMask(hostEye, () => { hostEl.textContent = oaMasked() ? oaMaskText(hostRaw) : hostRaw; });
    });
    top.appendChild(hostEl);
    top.appendChild(hostEye);
    top.appendChild(el('span', 'stat-os', s.os || ''));
    body.appendChild(top);
    // 指标卡片（带彩色占用进度条）
    const grid = el('div', 'stat-grid');
    const card = (label, val, pct) => {
      const c = el('div', 'stat-card');
      c.appendChild(el('div', 'stat-label', label));
      c.appendChild(el('div', 'stat-value', val));
      if (pct != null) {
        const bar = el('div', 'stat-bar');
        const fill = el('div', 'stat-bar-fill ' + (pct >= 80 ? 'hi' : pct >= 50 ? 'mid' : 'lo'));
        fill.style.width = Math.min(100, Math.max(0, pct)) + '%';
        bar.appendChild(fill);
        c.appendChild(bar);
      }
      return c;
    };
    grid.appendChild(card('CPU', (s.cpu != null ? s.cpu : '--') + '%', s.cpu));
    grid.appendChild(card('内存', (s.mem != null ? s.mem : '--') + '%', s.mem));
    grid.appendChild(card('磁盘', (s.disk != null ? s.disk : '--') + '%', s.disk));
    grid.appendChild(card('运行时间', fmtUptime(s.uptime)));
    body.appendChild(grid);
    // 服务状态
    const list = el('div', 'svc-list');
    (s.services || []).forEach(svc => {
      const row = el('div', 'svc-row');
      row.appendChild(el('span', 'svc-name', svc.name));
      row.appendChild(el('span', 'tag ' + (svc.ok ? 'ok' : 'err'), svc.state || (svc.ok ? 'running' : 'down')));
      list.appendChild(row);
    });
    body.appendChild(list);
    // 端口放内容最底部：录屏时不滚到底就看不到（2026-09-27 用户要求）
    if (connected && Array.isArray(s.ports) && s.ports.length) {
      body.appendChild(el('div', 'stat-foot', '端口 ' + s.ports.join(' · ')));
    }
    refreshNote.textContent = connected ? '20秒' : '';
  };
  const K = window.app && window.app.oa;
  if (!K) { paint(fallback); return; }
  let disposed = false;
  const tick = (force, done) => {
    K.status(force).then(s => { if (!disposed) paint(s || fallback); if (done) done(); })
      .catch(() => { if (!disposed) paint(fallback); if (done) done(); });
  };
  tick(false);
  // 自动轮询 20s（主进程 15s TTL 去重）；窗口不可见时暂停，回来自动补一次
  const stopPoll = oaPoll(20000, () => tick(false));
  // 场景隔离：切走场景后停止轮询
  return () => { disposed = true; stopPoll(); };
};

// ══════════ renderers['shell']（4.1KB，2026-12-23 搬出）══════════
// ============ shell：终端 / Python 数据脚本 ============
renderers.shell = (body, meta, head) => {
  oaSyncScenario(meta);
  // Python 数据脚本模式（股票场景 mk-script）：运行真实 akshare/baostock 脚本
  if (meta && meta.mode === 'python') return renderPythonShell(body);

  // 默认：OA 运维终端（命令经 oa:shell:exec 记录并返回结果；SSH 已连接则真实执行）
  const K = window.app && window.app.oa;
  // 连接状态提示：放在标题行（SSH 终端 之后），不占内容区
  const hint = el('div', 'term-hint', '🔌 检测连接状态…');
  const setHint = (raw) => {
    hint.dataset.raw = raw;
    hint.textContent = oaMasked() ? oaMaskIpHint(raw) : raw;
  };
  if (head) head.appendChild(hint); else body.appendChild(hint);
  // 眼睛：一键遮住标题里的主机地址（录屏用）
  const shellEye = el('button', 'stat-eye', '');
  shellEye.type = 'button';
  shellEye.innerHTML = oaEyeIcon(oaMasked());
  shellEye.title = oaMasked() ? '显示完整（当前已遮住）' : '遮住实例名/地址（录屏用）';
  shellEye.addEventListener('click', (ev) => {
    ev.stopPropagation();
    oaToggleMask(shellEye, () => { hint.textContent = oaMasked() ? oaMaskIpHint(hint.dataset.raw || '') : (hint.dataset.raw || ''); });
  });
  if (head) head.appendChild(shellEye); else body.appendChild(shellEye);
  if (K) {
    K.ssh.status().then(r => {
      if (r && r.ready) {
        setHint('🔌 已连接 ' + ((r.user || '') + '@' + (r.host || '') + (r.port ? ':' + r.port : '')) + ' · 命令将真实执行');
      } else if (r && r.host) {
        setHint('🔌 服务器 ' + r.host + ' 已配置，但未设密码（环境变量 SSH_PASS 或配置 ssh.credential）· 演示模式');
      } else {
        setHint('🔌 未配置服务器 · 演示模式');
      }
    }).catch(() => { setHint('🔌 连接状态未知'); });
  } else {
    setHint('🔌 演示模式');
  }

  const term = el('div', 'term');
  // 真实终端：不再写死假输出，只留一行状态提示（内容始终滚到最底部，随时可输入）
  term.appendChild(el('div', 'term-line term-welcome', '输入命令后回车执行（已连接则在服务器真实执行）'));
  const inputWrap = el('div', 'term-line term-input');
  inputWrap.appendChild(el('span', 'term-prompt', 'root@prod-oa-01:~$ '));
  const input = document.createElement('input');
  input.className = 'term-field';
  input.placeholder = '输入命令（SSH 已连接则真实执行）…';
  inputWrap.appendChild(input);
  term.appendChild(inputWrap);
  // 手动输入与助手注入共用同一执行路径（保证终端可见、操作日志可查）
  let shellBusy = false;
  let agentTimer = null;   // 助手命令轮询（2s），场景切换时清理
  const execAndShow = (cmd, mark, done) => {
    if (shellBusy || !cmd) return;
    shellBusy = true;
    term.insertBefore(el('div', 'term-line' + (mark ? ' agent' : ''), (mark ? '🤖 助手$ ' : '') + cmd), inputWrap);
    input.value = '';
    const finish = (r) => { shellBusy = false; if (done) done(r); };
    if (K) {
      K.shell.exec(cmd).then(r => {
        const out = (r && r.ok) ? (r.out || '') : ('执行失败: ' + ((r && r.err) || '未知错误'));
        String(out).split('\n').forEach(l => {
          if (l.trim()) term.insertBefore(el('div', 'term-line', l), inputWrap);
        });
        term.scrollTop = term.scrollHeight;
        finish(r);
      }).catch(() => {
        term.insertBefore(el('div', 'term-line', '（本地助手不可用，命令未执行）'), inputWrap);
        term.scrollTop = term.scrollHeight;
        finish({ ok: false, err: '本地助手不可用' });
      });
    } else {
      finish({ ok: false, err: '本地助手不可用' });
    }
    term.scrollTop = term.scrollHeight;
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && input.value.trim()) execAndShow(input.value.trim(), false, null);
  });
  // 助手命令通道：轮询 inbox，拾取后以 🤖 标记执行并回写结果
  const KA = K && K.agent;
  if (KA) {
    const pollAgent = () => {
      if (shellBusy) return;
      KA.dequeue().then(q => {
        if (!q || !q.cmd) return;
        execAndShow(q.cmd, true, (r) => {
          KA.ack({ seq: q.seq, ok: !!(r && r.ok), out: (r && r.out) || '', err: (r && r.err) || '' });
        });
      }).catch(() => { });
    };
    agentTimer = setInterval(pollAgent, 400);   // 2026-10-19 宿主：「工作好久才亮」⇒ 2000 → 400ms（上界 0.4s，仍远高于派单的 200ms 下限）
    pollAgent();
  }
  body.appendChild(term);
  // ★ 开面板/输出后都滚到最底部，保证输入行始终可见
  const toBottom = () => { try { term.scrollTop = term.scrollHeight; } catch (e) {} };
  toBottom();
  setTimeout(toBottom, 50);
  setTimeout(toBottom, 300);
  input.addEventListener('focus', toBottom);
  // 场景切换清理：停止助手命令轮询（避免切走后仍每 2s 打 IPC）
  return () => { if (agentTimer) clearInterval(agentTimer); };
};

// ══════════ renderers['log']（4.5KB，2026-12-23 搬出）══════════
// ============ log：真实日志（pm2 后端 / nginx / mysql，SSH 已连接则实时抓取；否则操作日志） ============
renderers.log = (body, meta, head) => {
  oaSyncScenario(meta);
  const K = window.app && window.app.oa;
  const FALLBACK = [
    ['10:23:11', 'info', '服务 oa-app 健康检查通过 (200 OK)'],
    ['10:22:47', 'info', 'nginx reload 完成'],
    ['10:22:40', 'warn', 'celery-worker 心跳超时，正在重启'],
    ['10:20:05', 'info', '部署 release-2025.09.06 成功'],
    ['10:18:32', 'info', 'git pull origin master (3 files changed)'],
    ['10:15:00', 'err', '<内网IP> 连续 3 次登录失败（已锁定）'],
    ['10:12:19', 'info', '备份 /data/postgres 完成 (1.2GB)']
  ];
  body.classList.add('log-panel');
  const SOURCES = [
    ['backend', '后端'], ['nginx', '站点访问'], ['nginx-error', '站点错误'], ['mysql', 'MySQL']
  ];

  const hint = el('div', 'term-hint', '…');
  if (head) head.appendChild(hint); else body.appendChild(hint);
  const tabs = el('div', 'log-tabs');
  body.appendChild(tabs);
  const view = el('div', 'log-view');
  body.appendChild(view);

  let active = 'backend';
  let connected = false;
  let last = {};
  let disposed = false;
  let tabBtns = {};

  const paintOpLog = (rows) => {
    view.innerHTML = '';
    (rows || []).forEach(([t, lv, msg]) => {
      const line = el('div', 'log-line');
      line.appendChild(el('span', 'log-time', t));
      line.appendChild(el('span', 'log-lv ' + lv, lv));
      line.appendChild(el('span', 'log-msg', msg));
      view.appendChild(line);
    });
  };
  // 真实日志行：尽力提取时间前缀（pm2 ISO / nginx [bracket]），其余原样显示
  const splitLine = (l) => {
    const s = String(l);
    let t = '', rest = s;
    let m = s.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z?)\s*(.*)$/);
    if (m) { t = (m[1] || '').slice(5, 16); rest = m[2] || ''; }
    else {
      m = s.match(/^\[([^\]]+)\]\s*(.*)$/);
      if (m) { t = (m[1] || '').replace(/^(\d{2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}).*/, '$1'); rest = m[2] || ''; }
    }
    return [t, rest];
  };
  const paintCurrent = () => {
    if (!connected) return;
    const lines = last[active] || [];
    view.innerHTML = '';
    if (!lines.length) {
      view.appendChild(el('div', 'log-empty', '（该来源暂无日志）'));
      return;
    }
    // 最新在最上：tail 是旧→新，反转后新→旧，并滚到顶部
    [...lines].reverse().forEach(l => {
      const [t, rest] = splitLine(l);
      const line = el('div', 'log-line real');
      line.appendChild(el('span', 'log-time', t));
      line.appendChild(el('span', 'log-msg', rest || l));
      view.appendChild(line);
    });
    view.scrollTop = 0;
  };
  const ensureTabs = () => {
    tabs.innerHTML = '';
    tabBtns = {};
    SOURCES.forEach(([key, label]) => {
      const has = !!(last[key] && last[key].length);
      const b = el('button', 'log-tab' + (key === active ? ' on' : '') + (has ? '' : ' empty'), label + (has ? '' : ' ·空'));
      b.addEventListener('click', () => { active = key; paintCurrent(); ensureTabs(); });
      tabBtns[key] = b;
      tabs.appendChild(b);
    });
  };
  const fetchReal = (force) => {
    if (!K || !K.logsReal) return;
    K.logsReal(['backend', 'nginx', 'nginx-error', 'mysql'], 100, !!force).then(r => {
      if (disposed) return;
      if (r && r.ok) {
        connected = true;
        last = r.sources || {};
        const now = new Date();
        const p2 = n => String(n).padStart(2, '0');
        hint.textContent = '10秒 · 采集于 ' + p2(now.getHours()) + ':' + p2(now.getMinutes()) + ':' + p2(now.getSeconds());
        ensureTabs();
        paintCurrent();
      } else if (r && r.demo) {
        connected = false;
        hint.textContent = '🟡 未连接服务器 · 显示本地操作记录';
        paintOpLog([...(r.rows || [])].reverse().map(x => [(x.ts || '').slice(11), x.level, x.msg]));
      } else {
        hint.textContent = '⚠️ ' + ((r && r.err) || '日志获取失败');
      }
    }).catch(() => { hint.textContent = '⚠️ 日志获取失败'; });
  };

  if (!K) { hint.textContent = '演示模式'; paintOpLog(FALLBACK); return; }
  fetchReal();
  // 日志 10s 轮询（主进程 8s TTL 去重）；不可见暂停
  const stopPoll = oaPoll(10000, () => { if (!disposed) fetchReal(false); });
  // 标题行「立即刷新」按钮（强制穿透缓存）
  const logRefresh = el('button', 'file-refresh', '🔄 刷新');
  logRefresh.title = '立即抓取最新日志（不等自动周期）';
  logRefresh.addEventListener('click', () => {
    logRefresh.disabled = true;
    logRefresh.textContent = '抓取中…';
    Promise.resolve(fetchReal(true)).then(() => { logRefresh.disabled = false; logRefresh.textContent = '🔄 刷新'; });
  });
  if (head) {
    const acts = el('div', 'file-head-acts');
    acts.appendChild(logRefresh);
    head.appendChild(acts);
  }
  return () => { disposed = true; stopPoll(); };
};

// ══════════ renderers['combo']（7.4KB，2026-12-23 搬出）══════════
renderers.combo = (body, meta, head) => {
  body.classList.add('combo-body');
  const subs = (Array.isArray(meta.subPanels) ? meta.subPanels : []).filter((s) => s && s.id && s.type);
  const viewId = String(meta.previewPanelId || ((meta.id || 'combo') + '-view'));
  const stateKey = 'app.combo.' + String(meta.id || 'combo');

  // ---- DOM：一个**尺寸全程不变**的盒子 + 两层（工位区 / 预览区），两层都是 position:absolute; inset:0 ----
  const wrap = el('div', 'combo-wrap');
  const stage = el('div', 'combo-stage combo-layer');
  // 预览层复用一个 .panel-body 的尺寸规则（view 自己会再加 .view-panel）——不重写任何预览能力
  const viewEl = el('div', 'panel-body combo-view combo-layer');
  wrap.appendChild(stage);
  wrap.appendChild(viewEl);
  body.appendChild(wrap);

  const cleanups = [];        // 子渲染器 + 预览的 cleanup
  let disposed = false;
  let mode = '';              // '' 未定 | 'stage' 工位区 | 'view' 预览区
  let viewMounted = false;
  let viewApi = null;
  let fadeTimer = null, mountTimer = null, bootTimer = null;
  let btn = null;

  const setLayer = (elm, on) => {
    if (!elm) return;
    if (on) { elm.classList.remove('combo-off'); elm.removeAttribute('aria-hidden'); }
    else { elm.classList.add('combo-off'); elm.setAttribute('aria-hidden', 'true'); }
  };

  // ---- 工位区：按 subPanels 的 w/h 排出来的**迷你网格**（gap:0 = 零黑缝；行列都 1fr = 各占一半）----
  //   列数/行数是算出来的，写在内联 grid-template-* 上；slot 用 grid-column/grid-row 落到"起始格 + 跨格"。
  //   本场景 oa-ops：SSH(1×1) 云端文件(1×1) 日志(2×1) ⇒ 2 列 2 行 —— 第一行两块并排各半，第二行日志通栏。
  const plan = planComboGrid(subs);
  stage.style.gridTemplateColumns = 'repeat(' + plan.cols + ', minmax(0, 1fr))';
  stage.style.gridTemplateRows = 'repeat(' + plan.rows + ', minmax(0, 1fr))';
  subs.forEach((sub, si) => {
    const slot = el('div', 'combo-slot');
    const g = plan.at[si] || { col: 1, row: 1, w: 1, h: 1 };
    slot.style.gridColumn = g.col + ' / span ' + g.w;
    slot.style.gridRow = g.row + ' / span ' + g.h;
    // 分隔线按**真实格位**加（第 2 行起上边线、第 2 列起左边线）：1px 极淡，不是空隙
    if (g.row > 1) slot.classList.add('combo-slot-sep-t');
    if (g.col > 1) slot.classList.add('combo-slot-sep-l');
    slot.dataset.pid = sub.id;      // 定位用：这块是谁（id 就是原来那个，没改）
    const sh = panelHead(sub.title || sub.id, sub.sub || '');
    sh.classList.add('combo-slot-head');
    const sb = el('div', 'panel-body combo-slot-body');
    slot.appendChild(sh);
    slot.appendChild(sb);
    stage.appendChild(slot);
    const fn = renderers[sub.type];
    if (typeof fn !== 'function') { sb.appendChild(el('div', 'stat-sub', '未知子面板类型: ' + sub.type)); return; }
    try {
      const subMeta = Object.assign({}, sub, { scenario: meta.scenario });   // id/title/type 原样，只补场景标记
      const ret = (sub.type === 'view') ? fn(sb, subMeta) : fn(sb, subMeta, sh);
      if (typeof ret === 'function') cleanups.push(ret);
    } catch (err) {
      // 一个子面板挂了不能拖垮整个组合窗：其余格子照常可用，错误就写在这一格里
      sb.appendChild(el('div', 'stat-sub', '子面板渲染失败: ' + ((err && err.message) || err)));
    }
  });

  // ---- 预览代理：view 是**懒挂载**的，但「本地文件」单击就要往这儿递文件 ----
  //   别的面板靠 window.__kunViews[预览id]（renderers['file'] 的 viewPanel / flowFindView）找预览面板，
  //   懒挂载的话第一次点文件时 view 还没注册 ⇒ 点了没反应。所以先注册一个**只转发**的代理占住这个 id：
  //   真被用到时它顺手把 view 挂上、切到预览，再转给真的 API（md 源码视图 / 图片滚轮缩放全是 view 自己的，这里不复制）。
  const proxy = {
    pid: viewId,
    __comboProxy: true,
    current: () => (viewApi ? viewApi.current() : { kind: 'empty', path: '', url: '', title: '', dirty: false }),
    show: (o) => { applyMode('view', true); if (viewApi) viewApi.show(o || {}); },
    clear: () => { if (viewApi) viewApi.clear(); }
  };
  try { window.__kunViews = window.__kunViews || {}; window.__kunViews[viewId] = proxy; } catch (e) { /* ignore */ }

  function ensureView() {
    if (viewMounted || disposed) return false;
    viewMounted = true;
    // 挂载时这层已经是 inset:0 的整块盒子（wrap 的尺寸全程不变）⇒ view 量到的就是真实宽高
    try {
      const ret = renderers.view(viewEl, {
        id: viewId, type: 'view', title: '预览',
        quickLinks: meta.previewQuickLinks || [], scenario: meta.scenario
      });
      if (typeof ret === 'function') cleanups.push(ret);
    } catch (err) {
      viewEl.appendChild(el('div', 'stat-sub', '预览面板渲染失败: ' + ((err && err.message) || err)));
    }
    const reg = (window.__kunViews && window.__kunViews[viewId]) || null;
    viewApi = (reg && reg !== proxy) ? reg : null;   // view 没注册成功（报错）⇒ 别把代理当 API，否则无限递归
    return true;
  }

  // 交叉淡入淡出：只改 .combo-off 这一个类 ⇒ CSS 里只有 opacity + transform，**没有任何尺寸属性**。
  // 尺寸刷新：盒子尺寸全程没变，"补一次 resize"是给终端/预览贴合留的保险（幂等、极便宜）。
  function fadeTo(next) {
    const showEl = next === 'view' ? viewEl : stage;
    const hideEl = next === 'view' ? stage : viewEl;
    if (!panelMotionOff()) {
      showEl.classList.add('combo-off');
      void showEl.offsetWidth;   // 强制回流：让"起始帧"先落地，再撤类过渡才会跑（同 animatePanelBox 手法）
    }
    setLayer(hideEl, false);
    setLayer(showEl, true);
    if (fadeTimer) clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      fadeTimer = null;
      if (disposed) return;
      try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignore */ }
    }, 0);
  }

  function applyMode(next, persist) {
    if (disposed || next === mode) return;   // 幂等：反复点按钮 / 重复递文件都不会再叠一次动画或监听器
    const first = !mode;
    mode = next;
    if (next === 'view') {
      const justMounted = ensureView();
      if (justMounted && !panelMotionOff()) {
        // 懒挂载：这层这会儿还是隐藏的，先让 view 把内容铺好，**下一帧**再淡入（避免第一帧闪）
        if (mountTimer) clearTimeout(mountTimer);
        mountTimer = setTimeout(() => {
          mountTimer = null;
          if (!disposed && mode === 'view') fadeTo('view');
        }, 0);
      } else fadeTo('view');
    } else if (first) {
      setLayer(stage, true); setLayer(viewEl, false);   // 开场默认工位：首帧不淡入（一进场景别先闪一次）
    } else fadeTo('stage');
    if (btn) {
      btn.textContent = mode === 'view' ? '🖥 工位' : '⧉ 预览';
      btn.title = mode === 'view'
        ? '切回工位区（SSH 终端 / 云端文件 / 操作日志 —— 一直在后台跑着）'
        : '切到预览区（md / txt / 图片 / 视频；图片可滚轮缩放）';
    }
    if (persist) { try { localStorage.setItem(stateKey, mode); } catch (e) { /* ignore */ } }
  }

  // ---- 顶栏正中的切换按钮（绝对定位居中，不动标题栏的 flex 布局）----
  btn = el('button', 'combo-switch', '⧉ 预览');
  btn.type = 'button';
  btn.title = '切到预览区（md / txt / 图片 / 视频；图片可滚轮缩放）';
  const onSwitch = (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    applyMode(mode === 'view' ? 'stage' : 'view', true);
  };
  btn.addEventListener('click', onSwitch);
  if (head && head.appendChild) head.appendChild(btn);

  // ---- 开场：默认工位；记忆里是预览就等一帧再切（那时面板已挂进 #grid，view 才量得到真实宽高）----
  setLayer(stage, true);
  setLayer(viewEl, false);
  let start = 'stage';
  try { if (localStorage.getItem(stateKey) === 'view') start = 'view'; } catch (e) { start = 'stage'; }
  if (start === 'view') bootTimer = setTimeout(() => { bootTimer = null; if (!disposed) applyMode('view', false); }, 0);
  else applyMode('stage', false);

  return () => {
    disposed = true;
    if (fadeTimer) clearTimeout(fadeTimer);
    if (mountTimer) clearTimeout(mountTimer);
    if (bootTimer) clearTimeout(bootTimer);
    fadeTimer = mountTimer = bootTimer = null;
    if (btn) btn.removeEventListener('click', onSwitch);
    // 子渲染器 + 预览的 cleanup **全部**依次调用（一个抛错不影响后面）
    for (let i = 0; i < cleanups.length; i++) { try { cleanups[i](); } catch (e) { /* ignore */ } }
    cleanups.length = 0;
    try { if (window.__kunViews && window.__kunViews[viewId] === proxy) delete window.__kunViews[viewId]; } catch (e) { /* ignore */ }
  };
};

// ══════════ renderers['ctl']（0.9KB，2026-12-23 搬出）══════════
// ============ ctl：一键操作 ============
renderers.ctl = (body) => {
  const actions = [
    { name: '重启 oa-app', desc: 'systemctl restart oa-app' },
    { name: '重载 nginx', desc: 'nginx -s reload' },
    { name: '拉取最新代码', desc: 'git pull origin master' },
    { name: '执行数据库备份', desc: 'pg_dump → /data/backups' },
    { name: '清理日志 (>7d)', desc: 'logrotate -f /etc/logrotate.d/oa' }
  ];
  const list = el('div', 'act-list');
  actions.forEach(a => {
    const b = el('button', 'act-btn', a.name);
    b.title = a.desc;
    b.addEventListener('click', () => {
      b.classList.add('spinning');
      setTimeout(() => {
        b.classList.remove('spinning');
        b.textContent = '✓ ' + a.name;
        setTimeout(() => (b.textContent = a.name), 1200);
      }, 900);
    });
    list.appendChild(b);
  });
  body.appendChild(list);
  body.appendChild(el('div', 'stat-sub', '演示模式：按钮仅展示交互，不实际执行命令。'));
};

// ══════════ renderers['reserved']（0.3KB，2026-12-23 搬出）══════════
// ============ reserved：预留占位面板 ============
renderers.reserved = (body, meta) => {
  const box = el('div', 'reserved-box');
  box.appendChild(el('div', 'reserved-icon', '🕐'));
  box.appendChild(el('div', 'reserved-title', '预留'));
  box.appendChild(el('div', 'reserved-sub', meta.reserveNote || '待规划功能，敬请期待。'));
  body.appendChild(box);
};

// ══════════ renderers['app-window']（4.2KB，2026-12-23 搬出）══════════
// ============ app-window：把外部工业软件窗口内置成面板（2026-10-28 · 客户「<客户>」）============
// meta.app = { label, exe, match:{process,titleHas}, launchArgs, mode:'overlay'|'capture', chrome:'strip'|'keep', keepRatio, closeWithPanel }
// 机制：主进程 owner-overlay（scripts\app-embed-agent.ps1）——软件保持一级窗口，GUI 当它的 owner，再按屏幕坐标贴到面板上。
// 失败/未启动时只显示提示与按钮，不报错；切场景/销毁时按 closeWithPanel 释放 owner。
renderers['app-window'] = (body, meta, head) => {
  const A = (window.app && window.app.appwin) || null;
  const CFG = (meta && meta.app) || {};
  const PROC = String((CFG.match && CFG.match.process) || '').trim();
  const EXE = String(CFG.exe || '').trim();
  const ARGS = Array.isArray(CFG.launchArgs) ? CFG.launchArgs : [];
  const CLOSE_WITH_PANEL = !!CFG.closeWithPanel;
  body.classList.add('aw-body');
  const wrap = el('div', 'aw');
  const stage = el('div', 'aw-stage');
  const note = el('div', 'aw-note', '未连接 · 点上面的「启动」或「重连」');
  stage.appendChild(note);
  wrap.appendChild(stage);
  body.appendChild(wrap);
  let gone = false, embedded = false, timer = null, moveT = null, minimized = false;

  if (head) {
    head.classList.add('file-head');
    const acts = el('div', 'file-head-acts');
    const bLaunch = el('button', 'kneu-btn', '▶ 启动');
    const bRe = el('button', 'kneu-btn', '⟲ 重连');
    const bRel = el('button', 'kneu-btn', '⤢ 释放');
    [bLaunch, bRe, bRel].forEach(function (b) { b.type = 'button'; acts.appendChild(b); });
    head.appendChild(acts);
    bLaunch.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (!A) { say('这个外壳版本没有窗口嵌入能力（app.appwin）'); return; }
      if (!EXE) { say('没有配置 exe 路径：请在场景 json 的 app.exe 里填上（客户机上可能不在一处）'); return; }
      say('正在启动 ' + (CFG.label || PROC) + ' …');
      Promise.resolve(A.launch(EXE, ARGS)).then(function (r) {
        if (r && r.ok) { say('已启动，正在找窗口…'); setTimeout(connect, 2500); }
        else say('启动失败：' + ((r && (r.err || r.path)) || '未知'));
      });
    });
    bRe.addEventListener('click', function (ev) { ev.stopPropagation(); connect(); });
    bRel.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (!A) return;
      Promise.resolve(A.release()).then(function () { embedded = false; say('已释放（软件回到普通窗口）'); });
    });
  }

  function say(t) { note.textContent = t; }
  function rect() {
    const r = stage.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  }
  function connect() {
    if (gone || !A) { if (!A) say('这个外壳版本没有窗口嵌入能力（app.appwin）'); return; }
    if (!PROC) { say('场景 json 没配 app.match.process（进程名）'); return; }
    say('正在找 ' + PROC + ' 的窗口…');
    Promise.resolve(A.status(PROC)).then(function (st) {
      if (gone) return;
      minimized = !!(st && st.minimized);
      if (!st || !st.ok || !st.found) { embedded = false; say('没找到 ' + PROC + ' 的窗口 —— 先「启动」它，或确认进程名对不对'); return; }
      Promise.resolve(A.embed(PROC, rect())).then(function (r) {
        if (gone) return;
        if (r && r.ok) {
          embedded = true;
          say(minimized ? '窗口是**最小化**的：已保留上一帧，点「重连」恢复窗口' : '已内置（拖动分隔条会自动贴合）');
        } else {
          embedded = false;
          say('内置失败：' + ((r && r.err) || '未知') + '（可先用「启动」把软件打开）');
        }
      });
    });
  }
  function follow() {
    if (!embedded || gone || !A) return;
    if (moveT) clearTimeout(moveT);
    moveT = setTimeout(function () { if (!gone) Promise.resolve(A.move(rect())).catch(function () { return null; }); }, 200);
  }
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(follow);
    ro.observe(stage);
    window.addEventListener('resize', follow);
    // 清理
    var cleanup = function () {
      try { ro.disconnect(); } catch (e) { /* ignore */ }
      window.removeEventListener('resize', follow);
    };
    setTimeout(connect, 400);
    timer = setInterval(function () { if (!gone && !embedded) connect(); }, 6000);
    return function () {
      gone = true;
      cleanup();
      if (timer) clearInterval(timer);
      if (moveT) clearTimeout(moveT);
      if (embedded && CLOSE_WITH_PANEL && A) Promise.resolve(A.release()).catch(function () { return null; });
    };
  }
  // 老壳（没有 ResizeObserver）：只连一次
  setTimeout(connect, 400);
  timer = setInterval(function () { if (!gone && !embedded) connect(); }, 6000);
  return function () {
    gone = true;
    if (timer) clearInterval(timer);
    if (moveT) clearTimeout(moveT);
    if (embedded && CLOSE_WITH_PANEL && A) Promise.resolve(A.release()).catch(function () { return null; });
  };
};

// ══════════ renderers['web']（12.1KB，2026-12-23 搬出）══════════
// ============ web（oa-ops 窗口6「网址 · 快捷监控」）：管理后台/教师端/家长端网址的实时状态监控（点击用系统浏览器打开） ============
renderers.web = (body, meta, head) => {
  oaSyncScenario(meta);
  const K = window.app && window.app.oa;
  body.classList.add('web-panel');

  // 探测按钮 + 周期小字：都放在标题行（小字紧跟标题，只显示秒数；按钮靠右）
  const refreshBtn = el('button', 'file-refresh', '🔄 探测');
  refreshBtn.title = '立即重新探测所有网址状态';
  // 在线数汇总：一眼看出有没有异常（红字提示）
  const summary = el('span', 'stat-refresh web-summary', '');
  // 演示遮挡：网址显示成遮罩版（⚠ 必须在 if (head) 块**外面**——card()/subLine() 在块外用它）
  const oaUrl = (u) => (oaMasked() ? oaMaskIpHint(String(u)) : String(u));
  if (head) {
    // 标题行专属类：CSS 靠它把这一行压成一行（见 styles.css 的 .kun-web-head）。
    // 不能靠 .web-panel 后代选择器——.web-panel 在 body 上，head 是 body 的兄弟节点。
    head.classList.add('kun-web-head');
    head.appendChild(el('span', 'stat-refresh', '30秒'));
    head.appendChild(summary);
    // 演示遮挡（2026-09-27 用户要求）：这一排末尾的空白处放一个眼睛，点一下遮住卡片网址的中间段。
    // 只遮「屏幕上显示的字」，点击打开 / 复制按钮拿到的仍是真网址。
    const webEye = el('button', 'stat-eye', '');
    webEye.type = 'button';
    webEye.innerHTML = oaEyeIcon(oaMasked());
    webEye.title = oaMasked() ? '显示完整网址（当前已遮住）' : '遮住网址中间（录屏用）';
    webEye.addEventListener('click', (ev) => {
      ev.stopPropagation();
      oaToggleMask(webEye, () => paint());   // paint 在本函数后面定义，点的时候早已就绪
    });
    head.appendChild(webEye);
    const acts = el('div', 'file-head-acts');
    // 「手机预览」：把线上站点开成 400×830 的手机窗口（配方同 界面预览\打开*.bat）。
    // 与卡片点击的区别：卡片走系统默认浏览器（普通标签页、不记登录）；
    // 这两个按钮用独立配置目录，登录状态记住，看界面不用反复登录。
    // 图标 + 文字拆成两个 span：面板窄时 CSS 只藏 .lb 保图标，
    // 不用 font-size:0 / ::first-letter 那套（emoji 不是"字母"，::first-letter 在 Chrome 里
    // 对 emoji 开头的文本不一定命中，会白折腾）。
    // ★ 2026-09-23 置顶按钮**不在面板上**了：挪进预览窗口内部（包装页右上角，挨着缩小/放大/关闭），面板保持干净。
    [['parent', '家长端'], ['teacher', '教师端'], ['jiaowu', '教务端']].forEach(([which, label]) => {
      const b = el('button', 'file-refresh web-preview-btn');
      b.type = 'button';
      const ico = el('span', 'ico', '📱');
      const lb = el('span', 'lb', label);
      b.appendChild(ico);
      b.appendChild(lb);
      b.title = '用手机尺寸独立窗口打开线上' + label + '（记住登录，不用反复登录）';
      b.addEventListener('click', () => {
        // 反馈只改文字部分，别把图标冲掉
        const old = lb.textContent;
        const back = (txt) => { lb.textContent = txt; setTimeout(() => { lb.textContent = old; }, 1600); };
        if (!(K && K.web && K.web.appWindow)) { back('不可用'); return; }
        Promise.resolve(K.web.appWindow(which)).then((r) => {
          if (r && r.ok) back('已打开');
          else back((r && r.err) || '打不开');
        }).catch(() => back('打不开'));
      });
      acts.appendChild(b);
    });
    acts.appendChild(refreshBtn);
    head.appendChild(acts);
  } else {
    body.appendChild(refreshBtn);
  }

  const grid = el('div', 'web-grid');
  body.appendChild(grid);

  // 常驻网址：即使主进程清单里没有，也自动补上（2026-09-11 官网下载中心 + 全部备用 + APK 下载）
  const ALWAYS_URLS = [
    {
      name: '<客户>官网', url: 'http://example.com:8084',
      links: [
        { label: '备用1', url: 'http://example.com:8081/site/' },
        { label: '备用2', url: 'http://example.com:8082/site/' },
        { label: '备用3', url: 'http://example.com:8083/site/' }
      ]
    },
    {
      name: 'APK 下载', url: 'http://example.com:8081/apk/teacher.apk',
      links: [
        { label: '教师端', url: 'http://example.com:8081/apk/teacher.apk' },
        { label: '家长端', url: 'http://example.com:8082/apk/parent.apk' },
        // ★ 2026-09-29 新增教务端 APK（`:8083/apk/admin.apk`，已上架并实测 HEAD 200 / 28,723,338 字节）
        { label: '教务端', url: 'http://example.com:8083/apk/admin.apk' }
      ]
    },
    // ★ 2026-09-29：教务端（手机版 H5）。主进程那份标题是「教务端·手机版」，用户要求去掉后缀 ⇒
    //   这里带 name，合并时就地改名（⟳ 即生效，不用等重启 GUI）；顺带保底：主进程清单丢了这项时自动补上。
    { name: '教务端', url: 'http://example.com:8083/m/' }
  ];
  const withAlways = (list) => {
    const out = (list || []).slice();
    // ★ 2026-09-29 修 bug：原来只给 u.url 去尾斜杠、x.url 没去 ⇒ **带尾斜杠的 URL 永远匹配不上**
    //   （官网/APK 没尾斜杠所以没暴露；教务端 `:8083/m/` 就中招：改不了名还多出一条重复卡）。两边一起归一化。
    const norm = (s) => String(s == null ? '' : s).replace(/\/+$/, '');
    ALWAYS_URLS.forEach(x => {
      const hit = out.find(u => norm(u.url) === norm(x.url));
      if (hit) {
        // 主进程清单已有该项 → 补上缺失的备用地址 / 附加链接
        // ★ 2026-09-29：名称以渲染层为准（用于「教务端·手机版」→「教务端」这类改名，⟳ 即生效）
        if (x.name) hit.name = x.name;
        if (!hit.backup && x.backup) hit.backup = x.backup;
        // ★ 2026-09-29：links 改成**取并集**（原来只在"主进程没有 links"时才补 ⇒
        //   主进程那份少了教务端时，渲染层加了也白加，非得重启 GUI 才看得到）。
        //   现在渲染层有、主进程没有的链接会按 URL 去重后追加；主进程那份（重启后生效）仍是权威来源。
        if (x.links && x.links.length) {
          hit.links = (hit.links || []).slice();
          x.links.forEach(l => {
            if (!hit.links.some(e => String(e.url) === String(l.url))) hit.links.push(l);
          });
        }
      } else {
        out.push(Object.assign({}, x));
      }
    });
    return out;
  };

  let urls = [], disposed = false, lastOk = false;

  // 复制地址：优先 Clipboard API，失败回退 execCommand（Electron file:// 环境双保险）
  const fallbackCopy = (txt) => {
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
      return ok;
    } catch (e) { return false; }
  };
  const copyText = (txt, btn) => {
    const feedback = (ok) => {
      btn.textContent = ok ? '✓' : '✕';
      if (ok) btn.classList.add('ok'); else btn.classList.remove('ok');
      btn.title = ok ? '已复制' : '复制失败（可手动选中复制）';
      setTimeout(() => { btn.textContent = '⧉'; btn.classList.remove('ok'); btn.title = '复制地址'; }, 1100);
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(() => feedback(true)).catch(() => feedback(fallbackCopy(txt)));
        return;
      }
    } catch (e) { /* ignore */ }
    feedback(fallbackCopy(txt));
  };
  const copyBtn = (url) => {
    const b = el('button', 'web-copy', '⧉');
    b.type = 'button';
    b.title = '复制地址';
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      copyText(url, b);
    });
    return b;
  };

  // 附加链接行（备用地址 / APK 等）：点这一行单独跳转，不触发卡片主跳转
  const subLine = (label, url, okState) => {
    const line = el('div', 'web-url-backup');
    line.title = '点击打开：' + oaUrl(url);
    line.appendChild(el('span', 'web-backup-tag', label));
    line.appendChild(el('span', 'web-backup-url', oaUrl(url)));
    line.appendChild(copyBtn(url));
    const ok = okState === true;
    const known = okState !== undefined && okState !== null;
    line.appendChild(el('span', 'web-dot ' + (ok ? 'ok' : 'down'), known ? (ok ? '● 在线' : '● 离线') : '● 待探测'));
    line.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (K && K.web && K.web.open) K.web.open(url);
    });
    return line;
  };

  const card = (u) => {
    const c = el('div', 'web-card ' + (u.ok ? 'up' : 'down'));
    const top = el('div', 'web-card-top');
    top.appendChild(el('span', 'web-name', u.name || u.url));
    const dot = el('span', 'web-dot ' + (u.ok ? 'ok' : 'down'), u.ok ? '● 在线' : '● 离线');
    top.appendChild(dot);
    c.appendChild(top);
    const hasLinks = Array.isArray(u.links) && u.links.length > 0;
    // 附加行里若有与主地址相同的项（如 APK 卡片的教师端）→ 不再重复显示主地址行
    const norm = (x) => String(x || '').replace(/\/+$/, '');
    const dupMain = hasLinks && u.links.some(lk => norm(lk.url) === norm(u.url));
    if (!dupMain) {
      const row = el('div', 'web-url-row');
      row.appendChild(el('span', 'web-url', oaUrl(u.url)));
      row.appendChild(copyBtn(u.url));
      c.appendChild(row);
    }
    // 备用地址（点这一行走备用，点卡片其余区域走主地址）
    if (u.backup) c.appendChild(subLine('备用', u.backup, u.backupOk));
    // 附加链接（官网全部备用入口 / APK 下载等，共用一个卡片）
    if (hasLinks) u.links.forEach(lk => c.appendChild(subLine(lk.label || '链接', lk.url, lk.ok)));
    const metaLine = el('div', 'web-meta',
      u.ok ? ('HTTP ' + (u.code != null ? u.code : '--') + ' · ' + (u.ms != null ? u.ms + 'ms' : '')) : ((u.err || '无法连接') + (u.ms != null ? ' · ' + u.ms + 'ms' : '')));
    c.appendChild(metaLine);
    c.appendChild(el('div', 'web-open', '点击在浏览器中打开 ↗'));
    // 点击 → 系统默认浏览器打开
    c.addEventListener('click', () => {
      if (K && K.web && K.web.open) K.web.open(u.url);
    });
    return c;
  };

  const paint = () => {
    grid.innerHTML = '';
    if (!urls.length) {
      grid.appendChild(el('div', 'web-empty', '未获取到网址（需接入 OA 场景）。'));
      return;
    }
    urls.forEach(u => grid.appendChild(card(u)));
    // 汇总在线情况（有异常时红字，方便一眼发现；未探测完不误报）
    const total = urls.length;
    const up = urls.filter(u => u.ok === true).length;
    const down = urls.filter(u => u.ok === false).length;
    const pending = total - up - down;
    if (summary) {
      if (down > 0) {
        summary.textContent = up + '/' + total + ' · ' + down + '异常';
        summary.style.color = 'var(--err)';
        summary.title = '异常：' + urls.filter(u => u.ok === false).map(u => u.name || u.url).join('、');
      } else if (pending === total) {
        summary.textContent = '探测中…';
        summary.style.color = '';
        summary.title = '';
      } else {
        summary.textContent = up + '/' + total;   // 2026-09-27 用户要求：去掉「· N待探」
        summary.style.color = '';
        summary.title = '全部网址状态正常';
      }
    }
  };

  let probeTick = 0;
  const probe = (all) => {
    if (!K || !K.web || !K.web.check) return;
    refreshBtn.disabled = true;
    refreshBtn.textContent = '探测中…';
    const payload = probePayload(all);
    probeTick++;
    if (!payload.length) { refreshBtn.disabled = false; refreshBtn.textContent = '🔄 探测'; return; }
    K.web.check(payload, !!all).then(res => {
      refreshBtn.disabled = false;
      refreshBtn.textContent = '🔄 探测';
      if (res && Array.isArray(res)) {
        // 新版主进程会回传 backupOk/links 状态 → 说明它只取响应头、不会下载整包
        if (res.some(r => r.backupOk !== undefined)) linksSupported = true;
        const byUrl = {};
        res.forEach(r => { byUrl[String(r.url)] = r; });
        // 合并状态（保留本轮未探测的卡片，如尚未支持探测的 APK）
        urls = urls.map(u => (byUrl[String(u.url)] ? Object.assign({}, u, byUrl[String(u.url)]) : u));
        paint();
      }
    }).catch(() => {
      refreshBtn.disabled = false;
      refreshBtn.textContent = '🔄 探测';
    });
  };

  // 探测负载：主进程未确认"只取响应头"前，不把 .apk 等大文件交给它
  // （旧版主进程 httpProbe 会 drain 正文 → 探测 31MB 的 APK 会真的下载整包）
  // 现主进程用 HEAD（服务器发送 0 字节）+ keep-alive，故每轮都探全部地址（含备用/APK），保证及时发现故障
  let linksSupported = false;
  const HEAVY_URL = /\.apk(\?|$)/i;
  const probePayload = () => urls
    .filter(u => linksSupported || !HEAVY_URL.test(u.url))
    .map(u => Object.assign({}, u, { links: linksSupported ? u.links : [] }));

  if (!K || !K.urls) {
    urls = [
      { name: '管理后台', url: 'http://example.com:8083' },
      { name: '教师端', url: 'http://example.com:8081' },
      { name: '家长端', url: 'http://example.com:8082' }
    ];
    urls = withAlways(urls).map(u => Object.assign(u, {
      ok: true, code: 200, ms: 0,
      backupOk: u.backup ? true : undefined,
      links: u.links ? u.links.map(lk => Object.assign({}, lk, { ok: true, code: 200, ms: 0 })) : undefined
    }));
    paint();
    return;
  }

  K.urls().then(us => {
    urls = withAlways(us);
    // 先用上次回写的状态填充（oa.db web_sites），随后立即探测刷新
    // ⚠ 2026-09-27：paint() 必须单独 try —— 渲染出错若冒泡到下面的数据 catch，
    //   那个 catch 会把 urls 清空 ⇒ 面板显示"未获取到网址"，真实原因被彻底藏起来。
    try {
      paint();
    } catch (e) {
      grid.appendChild(el('div', 'web-empty', '卡片渲染出错：' + ((e && e.message) || e)));
    }
    probe(true);   // 首次全量探测（含备用/APK）
  }).catch(() => {
    // 数据真取不到时，至少把常驻网址（官网/APK）画出来，不再给一个空面板
    urls = withAlways([]);
    paint();
  });
  refreshBtn.addEventListener('click', () => probe(true));   // 手动探测 = 全量
  const stopPoll = oaPoll(30000, () => { if (!disposed) probe(false); });
  return () => { disposed = true; stopPoll(); };
};

// ══════════ renderers['site-folder']（6.6KB，2026-12-23 搬出）══════════
// 官网/项目本地文件夹（2026-10-22：浏览根由主进程 SITE_BROWSE_DIR 决定，默认 <工作台>
renderers['site-folder'] = (body, meta, head) => {
  body.classList.add('site-folder');
  const K = window.app && window.app.site;
  let ROOT_LABEL = '工作台';   // 2026-12-23：占位符换成显示名
  // 标题栏右侧：当前路径（带背景栏）——路径只显示此处，内容区保持清爽
  const crumbs = el('div', 'file-crumbs', '加载中…');
  if (head) {
    head.classList.add('file-head');
    const acts = el('div', 'file-head-acts');
    acts.appendChild(crumbs);
    head.appendChild(acts);
  }
  // 2026-10-22：路径可点/右键复制（换渲染器时丢过一次这功能）
  let curRel = '';
  const absOf = (rel) => {
    const r = String(rel || '').replace(/\//g, '\\');
    return r ? (ROOT_LABEL.replace(/\\+$/, '') + '\\' + r) : ROOT_LABEL;
  };
  const flashCrumb = (msg) => {
    const back = crumbs.textContent;
    crumbs.textContent = msg;
    setTimeout(function () { if (crumbs.textContent === msg) crumbs.textContent = back; }, 1200);
  };
  const copyPath = (rel) => {
    const p = absOf(rel);
    let ok = false;
    try { ok = (typeof flowCopyText === 'function') ? flowCopyText(p) : false; } catch (e) { ok = false; }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = p; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        ok = document.execCommand('copy'); ta.remove();
      } catch (e2) { ok = false; }
    }
    flashCrumb(ok ? '已复制 ✓' : '复制失败');
  };
  crumbs.style.cursor = 'pointer';
  crumbs.title = '点击复制当前路径（条目上右键＝复制那个文件的路径）';
  crumbs.addEventListener('click', function () { copyPath(curRel); });
  const list = el('div', 'file-list');
  body.appendChild(list);

  // 内容可拖动：按住列表任意处上下/左右拖动即可平移浏览（像拖画布），松手停住。
  // 拖动超过 4px 阈值后抑制这一次 click，避免拖动时误进目录/误开文件。
  let dragOn = false, dragMoved = false, dragX = 0, dragY = 0, dragTop = 0, dragLeft = 0;
  list.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    // 条目上按住＝拖出文件（交给原生拖动），只有空白处才启动平移
    if (ev.target && ev.target.closest && ev.target.closest('.file-row')) return;
    dragOn = true; dragMoved = false;
    dragX = ev.clientX; dragY = ev.clientY;
    dragTop = list.scrollTop; dragLeft = list.scrollLeft;
  });
  window.addEventListener('mousemove', (ev) => {
    if (!dragOn) return;
    const dx = ev.clientX - dragX, dy = ev.clientY - dragY;
    if (!dragMoved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      dragMoved = true;
      list.classList.add('dragging');
    }
    if (!dragMoved) return;
    list.scrollTop = dragTop - dy;
    list.scrollLeft = dragLeft - dx;
    ev.preventDefault();
  });
  window.addEventListener('mouseup', () => {
    if (!dragOn) return;
    dragOn = false;
    list.classList.remove('dragging');
  });
  // 捕获阶段吃掉“拖动结束”的那一次 click（否则松手会误打开目录/文件）
  list.addEventListener('click', (ev) => {
    if (!dragMoved) return;
    dragMoved = false;
    ev.stopPropagation();
    ev.preventDefault();
  }, true);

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
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  const joinRel = (r, name) => r ? r + '/' + name : name;
  const parentRel = (r) => {
    const i = r.lastIndexOf('/');
    return i > 0 ? r.slice(0, i) : '';
  };
  const urlOf = (rel) => {
    // 相对路径逐段编码（目录名可能含中文/空格），经主进程静态服务打开
    return (base || '') + '/' + rel.split('/').map(encodeURIComponent).join('/');
  };
  let base = '';
  const mkRow = (ic, name, metaText, isDir, onOpen, relPath) => {
    const r = el('div', 'file-row');
    r.appendChild(el('span', 'ic', ic));
    r.appendChild(el('span', 'grow', name));
    r.appendChild(el('span', 'meta', metaText));
    if (isDir) r.style.cursor = 'pointer';
    if (onOpen) r.addEventListener('click', onOpen);
    // 可拖出：按住条目拖到资源管理器＝复制一份；拖到浏览器/编辑器等窗口＝把文件直接交给它。
    // 走 Electron 原生拖动（主进程 startDrag），所以 dragstart 里先 preventDefault，再由主进程接管。
    if (relPath && K && K.startDrag) {
      r.setAttribute('draggable', 'true');
      r.title = (isDir ? '点击进入' : '点击打开') + '\n按住拖出去：拖到资源管理器＝复制一份，拖到其他窗口＝直接给它';
      r.addEventListener('dragstart', (ev) => {
        ev.preventDefault();
        K.startDrag(relPath);
        r.classList.add('dragging-out');
        setTimeout(() => { r.classList.remove('dragging-out'); }, 1500);
      });
    } else if (isDir) {
      r.title = '点击进入';
    }
    // 右键＝复制这个条目的完整路径
    if (relPath) {
      r.addEventListener('contextmenu', function (ev) { ev.preventDefault(); copyPath(relPath); });
    }
    return r;
  };
  const load = (rel) => {
    list.innerHTML = '';
    list.appendChild(el('div', 'file-empty', '加载中…'));
    if (!K || !K.files) {
      crumbs.textContent = ROOT_LABEL + '（无本地文件服务）';
      list.innerHTML = '';
      list.appendChild(el('div', 'file-empty', '（本地文件服务不可用）'));
      return;
    }
    K.files(rel).then(res => {
      if (!res || !res.ok) {
        list.innerHTML = '';
        list.appendChild(el('div', 'file-empty', '无法读取：' + ((res && res.err) || '未知')));
        return;
      }
      base = res.base;
      if (res.root) ROOT_LABEL = res.root;
      const cur = res.rel || '';
      curRel = cur;
      crumbs.textContent = cur ? (ROOT_LABEL + '\\' + cur.replace(/\//g, '\\')) : ROOT_LABEL;
      crumbs.title = crumbs.textContent;
      list.innerHTML = '';
      if (cur) {
        list.appendChild(mkRow('↩️', '..', '上级目录', true, () => load(parentRel(cur))));
      }
      (res.rows || []).forEach(it => {
        const relChild = joinRel(cur, it.name);
        list.appendChild(mkRow(it.isDir ? '📁' : '📄', it.name,
          it.isDir ? '目录' : fmtSize(it.size) + ' · ' + fmtTime(it.mtime),
          it.isDir, () => {
            if (it.isDir) { load(relChild); }
            else if (K && K.openFile) {
              // 2026-10-22：官网目录内的文件走静态服务（原预览行为），其它项目文件交给系统默认程序
              K.openFile(relChild);
            }
            else {
              const url = urlOf(relChild);
              if (window.app && window.app.site && window.app.site.open) window.app.site.open(url);
              else window.open(url);
            }
          }, relChild));
      });
      if (!res.rows || !res.rows.length) list.appendChild(el('div', 'file-empty', '（空目录）'));
    }).catch(() => {
      list.innerHTML = '';
      list.appendChild(el('div', 'file-empty', '读取失败'));
    });
  };
  load('');
};

// ══════════ renderers['site-preview']（5.5KB，2026-12-23 搬出）══════════
// 官网预览：webview 内嵌 <工作台>
renderers['site-preview'] = (body, meta, head) => {
  body.classList.add('site-preview-panel');
  const msg = el('div', 'site-msg', '正在加载官网预览…');
  body.appendChild(msg);
  let wv = null;          // 当前内嵌的 webview（「刷新网页」按钮要操作它）
  // 2026-10-22：两个预览源（官网 / DSH 社区），选择记在 localStorage，按面板 id 区分
  let srcKey = 'app.site.preview.src' + (meta && meta.id ? '.' + meta.id : '');
  let current = (localStorage.getItem(srcKey) === 'community') ? 'community' : 'site';
  const urls = { site: '', community: '' };
  let commOk = true;
  let btnSite = null, btnComm = null;
  function paintSwitch() {
    if (!btnSite || !btnComm) return;
    btnSite.classList.toggle('on', current === 'site');
    btnComm.classList.toggle('on', current === 'community');
    btnComm.title = commOk ? '预览 DSH 社区站（<工作台>' : 'DSH 社区目录不存在：<工作台>';
  }
  function switchTo(k) {
    if (k === current) return;
    current = k;
    try { localStorage.setItem(srcKey, k); } catch (e) { /* ignore */ }
    paintSwitch();
    if (k === 'community' && !commOk) { msg.textContent = 'DSH 社区目录不存在：<工作台>'; return; }
    const target = urls[k];
    if (wv && target) { msg.textContent = ''; wv.setAttribute('src', target); }
    else { load(); }
  }
  if (head) {
    const acts = el('div', 'file-head-acts');
    // ── 预览源切换：官网 / DSH 社区（2026-10-22 加）──
    if (!document.getElementById('site-switch-css')) {
      const swStyle = document.createElement('style');
      swStyle.id = 'site-switch-css';
      swStyle.textContent = [
        '.site-switch{display:flex;gap:3px;margin-right:8px;padding:2px;border-radius:8px;background:rgba(255,255,255,.06)}',
        '.site-switch-btn{border:0;background:transparent;color:#9aa4b2;font-size:12px;line-height:1;padding:4px 10px;border-radius:6px;cursor:pointer;white-space:nowrap}',
        '.site-switch-btn:hover{color:#fff}',
        '.site-switch-btn.on{background:#2f6feb;color:#fff}'
      ].join('\n');
      document.head.appendChild(swStyle);
    }
    const sw = el('div', 'site-switch');
    btnSite = el('button', 'site-switch-btn', '官网');
    btnComm = el('button', 'site-switch-btn', 'DSH 社区');
    btnSite.onclick = function () { switchTo('site'); };
    btnComm.onclick = function () { switchTo('community'); };
    sw.appendChild(btnSite);
    sw.appendChild(btnComm);
    acts.appendChild(sw);
    paintSwitch();
    // 🔄 刷新网页：改完本地 index.html / 素材后不用重启工作台，点一下就能看到新效果
    // 用 reloadIgnoringCache()：静态服务对同一个 URL 可能走缓存，普通 reload() 会看到旧页面
    const reloadBtn = el('button', 'file-refresh', '🔄 刷新网页');
    reloadBtn.title = '重新载入本地网页（跳过缓存）—— 改完 index.html 点这里立刻看效果';
    reloadBtn.addEventListener('click', function () {
      if (wv && typeof wv.reloadIgnoringCache === 'function') {
        wv.reloadIgnoringCache();
      } else if (wv && typeof wv.reload === 'function') {
        wv.reload();
      } else {
        load();                 // 还没加载出来 / 上次加载失败 → 整个重来一遍
        return;
      }
      reloadBtn.textContent = '🔄 刷新中…';
      setTimeout(function () { reloadBtn.textContent = '🔄 刷新网页'; }, 800);
    });
    acts.appendChild(reloadBtn);
    const openBtn = el('button', 'file-refresh', '🌐 浏览器打开');
    openBtn.title = '在系统浏览器打开当前预览的站点';
    openBtn.addEventListener('click', function () {
      const u = urls[current] || urls.site;
      if (u) {
        if (window.app && window.app.site && window.app.site.open) window.app.site.open(u);
        else window.open(u);
        return;
      }
      siteBase().then(function (base) {
        const url = base ? base + '/index.html' : '<工作台>';
        if (window.app && window.app.site && window.app.site.open) window.app.site.open(url);
        else window.open(url);
      });
    });
    acts.appendChild(openBtn);
    head.appendChild(acts);
  }
  const load = async () => {
    try {
      const r = (window.app && window.app.site && window.app.site.preview)
        ? await window.app.site.preview()
        : null;
      if (!r) {
        msg.textContent = '预览服务不可用（主进程未就绪）。';
        return;
      }
      SITE_BASE = r.base;
      urls.site = r.url || '';
      urls.community = r.communityUrl || '';
      commOk = (r.communityOk !== false) && !!urls.community;
      if (current === 'community' && !commOk) { current = 'site'; }
      paintSwitch();
      if (current === 'community' && !commOk) {
        msg.textContent = 'DSH 社区目录不可用：<工作台>';
      }
      body.innerHTML = '';
      wv = document.createElement('webview');
      wv.className = 'site-wv';
      wv.setAttribute('partition', 'persist:site');   // 个人站独立会话，不与 Harness 冲突
      // 官网是浅色主题，默认滚动条偏白刺眼：注入暗色科技风滚动条（青色高亮）
      const SITE_SCROLL_CSS = [
        '::-webkit-scrollbar { width: 9px; height: 9px; }',
        '::-webkit-scrollbar-track { background: rgba(10,14,20,.25); }',
        '::-webkit-scrollbar-thumb { background: rgba(6,231,233,.38); border-radius: 5px; border: 2px solid rgba(10,14,20,.3); }',
        '::-webkit-scrollbar-thumb:hover { background: rgba(6,231,233,.68); }',
        '::-webkit-scrollbar-corner { background: transparent; }'
      ].join('\n');
      const injectScroll = function () {
        try { wv.insertCSS(SITE_SCROLL_CSS); } catch (e) { /* ignore */ }
      };
      wv.addEventListener('dom-ready', injectScroll);
      wv.addEventListener('did-finish-load', injectScroll);
      wv.setAttribute('src', urls[current] || urls.site);
      body.appendChild(wv);
    } catch (e) {
      msg.textContent = '加载失败：' + (e && e.message || e);
    }
  };
  load();
};

// ══════════ renderers['site-about']（1.3KB，2026-12-23 搬出）══════════
// 关于<机主>：头像 + 简介 + 标签 + 时间线
renderers['site-about'] = (body, meta, head) => {
  body.classList.add('site-about');
  siteBase().then(function (base) {
    const card = el('div', 'site-about-card');
    const avatar = document.createElement('img');
    avatar.className = 'site-avatar';
    avatar.src = base + '/头像/<机主>头像像素画.webp';
    avatar.alt = '<机主>';
    card.appendChild(avatar);
    card.appendChild(el('div', 'site-name', '<机主>'));
    card.appendChild(el('div', 'site-slogan', '梦想是优雅地淋一场雨'));
    const tags = ['像素画', '前端', 'AI 工具', '独立开发者', 'UP主'];
    const tagRow = el('div', 'site-tags');
    tags.forEach(function (t) { tagRow.appendChild(el('span', 'site-tag', t)); });
    card.appendChild(tagRow);
    card.appendChild(el('div', 'site-desc',
      '「<机主> · 个人站」作者：像素风 + 下雨背景的个人网站，上架小工具，分享创作内容。'));
    const tl = el('div', 'site-tl');
    [
      ['2026 · 建站', '个人官网「<机主>」上线（像素风 · 下雨主题）'],
      ['2026 · 工具', '「上班盯盘助手」上架 Cloudflare Pages'],
      ['2026 · 内容', 'B站 / 抖音 / 小红书 持续更新像素画与创作']
    ].forEach(function (it) {
      const row = el('div', 'site-tl-row');
      row.appendChild(el('span', 'site-tl-t', it[0]));
      row.appendChild(el('span', 'site-tl-d', it[1]));
      tl.appendChild(row);
    });
    card.appendChild(tl);
    body.appendChild(card);
  });
};

// ══════════ renderers['site-media']（1.2KB，2026-12-23 搬出）══════════
// 自媒体账号：B站 / 抖音 / 小红书 卡片（打开主页 + 二维码弹层）
renderers['site-media'] = (body, meta, head) => {
  body.classList.add('site-media');
  const MEDIA = [
    { name: '哔哩哔哩', handle: '@<机主>', emoji: '📺', url: 'https://<你的B站主页>', qr: '/账号二维码/哔哩哔哩.jpg' },
    { name: '抖音', handle: '@<你的抖音账号>', emoji: '🎵', url: 'https://<你的抖音主页>', qr: '/账号二维码/抖音.png' },
    { name: '小红书', handle: '@<机主>', emoji: '📕', url: 'https://<你的小红书主页>', qr: '/账号二维码/小红书.png' }
  ];
  siteBase().then(function (base) {
    const grid = el('div', 'site-media-grid');
    MEDIA.forEach(function (m) {
      const c = el('div', 'site-media-card');
      c.appendChild(el('div', 'site-media-emoji', m.emoji));
      c.appendChild(el('div', 'site-media-name', m.name));
      c.appendChild(el('div', 'site-media-handle', m.handle));
      const btns = el('div', 'site-media-btns');
      const open = el('button', 'site-btn', '打开主页 ↗');
      open.addEventListener('click', function () { window.open(m.url); });
      const qr = el('button', 'site-btn', '二维码');
      qr.addEventListener('click', function () { showQr(base + m.qr, m.name + ' · ' + m.handle); });
      btns.appendChild(open); btns.appendChild(qr);
      c.appendChild(btns);
      grid.appendChild(c);
    });
    body.appendChild(grid);
  });
};

// ══════════ renderers['site-projects']（2.0KB，2026-12-23 搬出）══════════
// 项目管理：项目卡片列表（图标 + 名字 + 状态 + 描述 + 本地路径 + 操作）
renderers['site-projects'] = (body, meta, head) => {
  body.classList.add('site-projects');
  // 项目数据：以后管理就在这里增删改
  const PROJECTS = [
    {
      icon: '/小工具/上班盯盘助手图标.png',
      name: '上班盯盘助手',
      status: '已上线',
      desc: '股票摸鱼小工具 · 像素风',
      path: '<工作台>',
      url: 'https://<你的工具站>/'
    }
  ];
  siteBase().then(function (base) {
    const list = el('div', 'site-projects-list');
    PROJECTS.forEach(function (p) {
      const card = el('div', 'site-project-card');
      // 头部：图标 + 名字 + 状态
      const top = el('div', 'site-project-top');
      const img = document.createElement('img');
      img.className = 'site-project-icon';
      img.src = base + p.icon;
      img.alt = p.name;
      top.appendChild(img);
      const info = el('div', 'site-project-info');
      // 「已上线」很小的字，放在名字上面（不增加卡片高度）
      const st = el('span', 'site-project-status-mini', p.status);
      if (String(p.status || '').indexOf('已') === 0) st.classList.add('ok');
      info.appendChild(st);
      const nameRow = el('div', 'site-project-name-row');
      nameRow.appendChild(el('div', 'site-project-name', p.name));
      // 描述并入名字行（不单独占一行）
      if (p.desc) nameRow.appendChild(el('span', 'site-project-desc-inline', '· ' + p.desc));
      info.appendChild(nameRow);
      top.appendChild(info);
      // 右上角：路径小字 + 打开文件夹按钮（同一行，路径在前按钮在后，紧凑）
      if (p.path) {
        const pathRow = el('div', 'site-project-path', p.path);
        pathRow.title = '本地项目目录（可选中复制）';
        top.appendChild(pathRow);
      }
      const openDir = el('button', 'site-project-open', '📁 打开');
      openDir.title = '在资源管理器打开 ' + p.path;
      openDir.addEventListener('click', function () {
        if (window.app && window.app.site && window.app.site.openFolder) window.app.site.openFolder(p.path);
      });
      top.appendChild(openDir);
      card.appendChild(top);
      list.appendChild(card);
    });
    if (!PROJECTS.length) list.appendChild(el('div', 'file-empty', '（暂无项目，内容预留）'));
    body.appendChild(list);
  });
};

// ══════════ renderers['site-urls']（5.1KB，2026-12-23 搬出）══════════
// 我的网址：一条一条的列表（图标 + 名字 + 网址标签 + 在线状态，点击在浏览器打开）
// 个人站为置顶网站（下方横栏分隔）；其余为个人站内容的相关链接；每 1 分钟自动探测一次在线状态
renderers['site-urls'] = (body, meta, head) => {
  body.classList.add('site-media');
  let disposed = false;
  // 网址数据：以后管理就在这里增删改（icon 为官网目录内相对路径；links 支持多条并标注；pinned 标记置顶）
  const URLS = [
    {
      icon: '/头像/<机主>头像像素画.webp', name: '个人站', pinned: true,
      links: [{ label: 'Pages', url: 'https://<你的站点>/' }]
    },
    {
      icon: '/小工具/上班盯盘助手官网大图.webp', name: '上班盯盘助手',
      links: [
        { label: 'GitHub', url: 'https://<你的GitHub账号>.github.io/shangban-dingpan/#donate' },
        { label: 'Pages', url: 'https://<你的工具站>/' }
      ]
    },
    // ── DSH 集市（三个地址一张卡：点卡片走第一链接，其余在下面）──
    {
      icon: '/img/panel/dsh-market.png', name: 'DSH 集市',
      links: [
        { label: 'www', url: 'https://www.mydsh.xyz/' },
        { label: '根域', url: 'https://mydsh.xyz/' },
        { label: 'Pages', url: 'https://<你的站点>/' }
      ]
    },
    // ── 两个公开仓库（各自的 GitHub 卡片）──
    {
      icon: '/img/panel/workbench.png', name: '我的工作台',
      links: [{ label: 'GitHub', url: 'https://github.com/<你的GitHub账号>/<仓库名>' }]
    },
    {
      icon: '/img/panel/dsh-repo.png', name: '<机主>的DSH',
      links: [{ label: 'GitHub', url: 'https://github.com/<你的GitHub账号>/<仓库名>' }]
    }
  ];
  const openUrl = function (url) {
    if (window.app && window.app.site && window.app.site.open) window.app.site.open(url);
    else window.open(url);
  };
  const K = window.app && window.app.site;
  // 标题栏：探测说明小字 + 探测按钮
  if (head) {
    head.classList.add('file-head');
    const acts = el('div', 'file-head-acts');
    const note = el('span', 'site-probe-note', '⏱ 打开时探测一次，可手动重探');
    acts.appendChild(note);
    const probeBtn = el('button', 'file-refresh', '🔍 探测');
    probeBtn.title = '立即探测所有网址状态';
    acts.appendChild(probeBtn);
    head.appendChild(acts);
  }
  siteBase().then(function (base) {
    const grid = el('div', 'site-media-grid');
    // 状态管理：卡片级（该卡片所有链接全部失败才算离线）
    const rows = [];
    const statusEls = [];
    URLS.forEach(function (it) {
      const row = el('div', 'site-url-row' + (it.pinned ? ' pinned' : ''));
      const img = document.createElement('img');
      img.className = 'site-url-icon';
      img.src = base + it.icon;
      img.alt = it.name;
      row.appendChild(img);
      const info = el('div', 'site-url-info');
      const nameRow = el('div', 'site-url-name-row');
      nameRow.appendChild(el('div', 'site-url-name', it.name));
      info.appendChild(nameRow);
      const links = el('div', 'site-url-links');
      it.links.forEach(function (l) {
        const chip = el('a', 'site-url-chip');
        chip.title = '在浏览器打开 ' + l.url;
        if (l.label) chip.appendChild(el('span', 'site-url-chip-label', l.label));
        chip.appendChild(el('span', 'site-url-chip-url', String(l.url).replace(/^https?:\/\//, '')));
        chip.addEventListener('click', function (ev) {
          ev.stopPropagation();
          openUrl(l.url);
        });
        links.appendChild(chip);
      });
      info.appendChild(links);
      row.appendChild(info);
      // 右侧：网站状态
      const st = el('span', 'site-url-status', '…探测中');
      st.title = '网站在线状态';
      row.appendChild(st);
      row.title = '打开 ' + (it.links[0] ? it.links[0].url : '');
      row.addEventListener('click', function () {
        if (it.links.length) openUrl(it.links[0].url);
      });
      grid.appendChild(row);
      rows.push(row);
      statusEls.push({ it: it, el: st });
      // 置顶卡片之后插入横栏：其余均为个人站内容的相关链接
      if (it.pinned) {
        const bar = el('div', 'site-url-bar');
        bar.appendChild(el('span', 'site-url-bar-l', '个人站 · 置顶网站'));
        bar.appendChild(el('span', 'site-url-bar-r', '以下为个人站内容的相关链接'));
        grid.appendChild(bar);
      }
    });
    // 状态探测：全部卡片并发出探测；每 1 分钟自动一次
    const probe = function () {
      statusEls.forEach(function (se) {
        if (!se.it.links.length) { se.el.textContent = '—'; return; }
        se.el.textContent = '…探测中';
        se.el.className = 'site-url-status pending';
        let doneN = 0, okN = 0, failN = 0;
        se.it.links.forEach(function (l) {
          const p = (K && K.probe) ? K.probe(l.url) : Promise.resolve({ ok: false });
          p.then(function (r) {
            doneN++;
            if (r && r.ok) okN++; else failN++;
            if (doneN === se.it.links.length) {
              if (okN > 0) { se.el.textContent = '● 在线'; se.el.className = 'site-url-status on'; }
              else { se.el.textContent = '● 离线'; se.el.className = 'site-url-status off'; }
            }
          }).catch(function () {
            doneN++;
            if (doneN === se.it.links.length) {
              se.el.textContent = '● 离线'; se.el.className = 'site-url-status off';
            }
          });
        });
      });
    };
    probe();   // 打开面板时探测一次；之后只有手动点「探测」才查（不再每分钟轮询，省内存）
    // 探测按钮：手动立即探测
    if (head) {
      const btn = head.querySelector('.file-refresh');
      if (btn) btn.addEventListener('click', probe);
    }
    if (!URLS.length) grid.appendChild(el('div', 'file-empty', '（暂无网址，内容预留）'));
    body.appendChild(grid);
  });
  // 场景切换清理：目前没有定时器，只做 disposed 标记
  return () => { disposed = true; };
};

// ══════════ renderers['code-urls']（5.5KB，2026-12-23 搬出）══════════
// ============ code-urls（程序开发场景「网址」）：项目相关网址的实时状态（点击用系统浏览器打开）============
// 数据来自场景 json：meta.urls = [{ name, url, note? }] —— 换项目只改 json，不动渲染器。
// 只用宿主通用能力：app.site.probe（主进程发 HTTP，绕开渲染器跨域限制）/ app.site.open（系统浏览器打开）。
// 首个用户：code-dev 场景「网址」窗口（取代原来那个空的「项目管理」预留位）。
renderers['code-urls'] = (body, meta, head) => {
  body.classList.add('web-panel');
  const K = window.app && window.app.site;
  const items = (Array.isArray(meta.urls) ? meta.urls : [])
    .filter((u) => u && u.url)
    .map((u) => ({
      name: String(u.name || u.url),
      url: String(u.url),
      note: String(u.note || ''),
      phone: !!u.phone,   // true = 标题栏出现 📱 按钮，用手机尺寸窗口打开
      ok: null,      // null=未探测 true=在线 false=离线
      code: 0,
      ms: null
    }));
  let timer = null;
  let disposed = false;

  const summary = el('span', 'stat-refresh web-summary', '');
  const probeBtn = el('button', 'file-refresh', '🔄 探测');
  probeBtn.title = '立即重新探测所有网址状态';
  if (head) {
    // 与<客户>「网址」面板同一套窄排样式（.kun-web-head）
    head.classList.add('kun-web-head');
    head.appendChild(el('span', 'stat-refresh', '30秒'));
    head.appendChild(summary);
    const acts = el('div', 'file-head-acts');
    // 📱 手机预览：条目带 "phone": true 才有（用户端 / 师傅端 H5）；点击开 400×830 独立窗口
    const phoneApi = window.app && window.app.code;
    items.filter((it) => it.phone).forEach((it) => {
      const pb = el('button', 'file-refresh web-preview-btn');
      pb.type = 'button';
      pb.title = '用手机尺寸窗口打开「' + it.name + '」（400×830，独立会话记住登录）';
      pb.appendChild(el('span', 'ico', '📱'));
      pb.appendChild(el('span', 'lb', it.name.replace(/\s*H5\s*$/i, '')));
      pb.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (!phoneApi || !phoneApi.phoneWindow) {
          if (summary) summary.textContent = '手机预览需重启一次工作台';
          return;
        }
        Promise.resolve(phoneApi.phoneWindow(it.url, it.name)).then((r) => {
          if (r && r.ok === false && summary) summary.textContent = '打不开：' + (r.err || '未知');
        }).catch(() => {
          if (summary) summary.textContent = '手机预览打不开';
        });
      });
      acts.appendChild(pb);
    });
    acts.appendChild(probeBtn);
    head.appendChild(acts);
  } else {
    body.appendChild(probeBtn);
  }

  const grid = el('div', 'web-grid');
  body.appendChild(grid);

  const openUrl = (url) => {
    if (K && K.open) K.open(url);
    else if (window.app && window.app.openExternal) window.app.openExternal(url);
    else window.open(url);
  };
  const copyUrl = (url, btn) => {
    const done = (pass) => {
      btn.textContent = pass ? '✓' : '✕';
      setTimeout(() => { btn.textContent = '⧉'; }, 1100);
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => done(true)).catch(() => done(false));
        return;
      }
    } catch (e) { /* ignore */ }
    done(false);
  };
  const card = (u) => {
    const c = el('div', 'web-card ' + (u.ok === false ? 'is-off' : 'is-ok'));
    const top = el('div', 'web-card-top');
    top.appendChild(el('span', 'web-name', u.name));
    top.appendChild(el('span', 'web-dot ' + (u.ok === true ? 'ok' : (u.ok === false ? 'down' : '')),
      u.ok === true ? '● 在线' : (u.ok === false ? '● 离线' : '● 待探测')));
    c.appendChild(top);
    const row = el('div', 'web-url-row');
    row.appendChild(el('span', 'web-url', u.url.replace(/^https?:\/\//, '')));
    const cb = el('button', 'web-copy', '⧉');
    cb.type = 'button';
    cb.title = '复制地址';
    cb.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      copyUrl(u.url, cb);
    });
    row.appendChild(cb);
    c.appendChild(row);
    if (u.note) c.appendChild(el('div', 'web-meta', u.note));
    const state = u.ok === true
      ? 'HTTP ' + (u.code || '--') + ' · ' + (u.ms != null ? u.ms + 'ms' : '')
      : (u.ok === false ? '无法连接' + (u.ms != null ? ' · ' + u.ms + 'ms' : '') : '探测中…');
    c.appendChild(el('div', 'web-meta', state));
    c.appendChild(el('div', 'web-open', '点击在浏览器中打开 ↗'));
    c.addEventListener('click', () => openUrl(u.url));
    return c;
  };
  const paint = () => {
    grid.innerHTML = '';
    if (!items.length) {
      grid.appendChild(el('div', 'web-empty', '（未配置网址：在场景 json 的 urls 里加）'));
      return;
    }
    items.forEach((u) => grid.appendChild(card(u)));
    if (!summary) return;
    const up = items.filter((u) => u.ok === true).length;
    const down = items.filter((u) => u.ok === false).length;
    if (down > 0) {
      summary.textContent = up + '/' + items.length + ' · ' + down + '异常';
      summary.style.color = 'var(--err)';
      summary.title = '离线：' + items.filter((u) => u.ok === false).map((u) => u.name).join('、');
    } else if (up === 0) {
      summary.textContent = '探测中…';
      summary.style.color = '';
      summary.title = '';
    } else {
      summary.textContent = up + '/' + items.length;
      summary.style.color = '';
      summary.title = '全部在线';
    }
  };
  const probe = () => {
    if (!K || !K.probe) { paint(); return; }
    probeBtn.disabled = true;
    Promise.all(items.map((u) => {
      const t0 = Date.now();
      return Promise.resolve(K.probe(u.url)).then((r) => {
        u.ok = !!(r && r.ok);
        u.code = (r && r.status) || 0;
        u.ms = Date.now() - t0;
      }).catch(() => {
        u.ok = false;
        u.code = 0;
        u.ms = Date.now() - t0;
      });
    })).then(() => {
      probeBtn.disabled = false;
      if (!disposed) paint();
    });
  };
  paint();
  probe();
  probeBtn.addEventListener('click', probe);
  timer = setInterval(() => { if (!disposed) probe(); }, 30000);
  return () => { disposed = true; if (timer) clearInterval(timer); };
};

// ══════════ renderers['file']（29.4KB，2026-12-23 搬出）══════════
/* ══════════════════════════════════════════════════════════════════
   OA 运维场景 · 文件面板（type = "file"）
   meta.mode = 'local' → 只显本地；'cloud' → 只显云端；缺省 → 左右双栏
   每个面板自带【工具条 + 列表】，互不串线
   ══════════════════════════════════════════════════════════════════ */
renderers['file'] = (body, meta, head) => {
  var K = (window.app && window.app.oa) || {};   /* ★ 只用 oa 命名空间（场景隔离要求） */
  var ONLY = (meta && meta.mode) || '';
  var disposed = false;
  // ★ 根目录可由场景 json 指定：面板写 "root": "<盘根>:\\" 就是 E 盘根（「视频工作流」场景的素材管理）；
  //   不写 = <客户> OA 工程目录（老场景原样不变）。真正的 LOCAL_ROOT 在下面 normWin 之后算（要用到它）。
  // ★ 归一化 + 当前目录显示（绿色路径标签跟着窗口走；路径太长就压中间、保留首尾）
  var normWin = function (p) { return String(p || '').replace(/[\\/]+/g, '\\').replace(/\\+$/, ''); };
  var shortPath = function (full, root, maxTail) {
    var f = normWin(full), r = normWin(root);
    var tail = f;
    if (r.length && f.toLowerCase().indexOf(r.toLowerCase()) === 0) {
      tail = f.slice(r.length).replace(/^\\+/, '');
    }
    if (!tail) return '';   /* 空 = 就是项目根（或根之外，由调用方另行处理） */
    var mt = maxTail || 28;
    if (tail.length <= mt) return tail;
    /* ★ 压中间：按"从尾部往前数"切，避免把中文/宽字符切出半截造成乱码感 */
    return '…\\' + tail.slice(tail.length - (mt - 1));
  };
  var IMG_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;
  var VID_RE = /\.(mp4|mov|mkv|webm|m4v|avi|flv|wmv|mpe?g|ts)$/i;
  // ★ 根目录（面板级配置）：默认<客户> OA 工程目录，场景 json 里 "root" 可换根
  var DISP_ROOT = String((meta && meta.root) || '<资料库>');
  var LOCAL_ROOT = normWin(DISP_ROOT) || DISP_ROOT;
  // ★ 2026-10-20（宿主：「文件管理默认 C/D/E/F 盘」）—— 场景 json 写 "drives": ["C","D","E","F"]（或 true）
  //   ⇒ 面板一开始停在「此电脑」：列这几个盘（带可用/总量，读 app.sys.disks 零子进程），双击进盘；
  //     进盘后「↑ 上级」先回盘根、再回「此电脑」。
  //   ⛔ 不写 drives 的场景（<客户> OA / 视频工作流 / 设计杂活）行为一个字不变。
  var DRIVES = (function () {
    var d = meta && meta.drives;
    if (!d) return null;
    var arr = (d === true) ? ['C', 'D', 'E', 'F'] : (Array.isArray(d) ? d : null);
    if (!arr) return null;
    var out = arr.map(function (x) {
      var m = /^([A-Za-z])/.exec(String(x || '').trim());
      return m ? m[1].toUpperCase() : '';
    }).filter(function (x) { return !!x; });
    return out.length ? out : null;
  })();
  // 从任意路径取"它所在的盘根"（<盘根>:\）；取不到返回 ''
  var driveRootOf = function (p) {
    var m = /^([A-Za-z]):[\\/]/.exec(String(p || ''));
    return m ? m[1].toUpperCase() + ':\\' : '';
  };
  var isImg = function (n) { return IMG_RE.test(String(n || '')); };
  var isVid = function (n) { return VID_RE.test(String(n || '')); };
  // ★ 本地媒体直接交给浏览器解码（file:// 子资源实测可用）：不经过 IPC 传 base64，
  //   大图 / 视频也能秒开（原来的 IPC 读图有 12MB 上限，E 盘素材动辄几十 MB）。
  //   路径按段 encodeURIComponent，中文、空格、# 都不会出问题。
  // ⚠ 别再用 encodeURIComponent 逐段编码（老 bug，2026-09-26 修）：那会把盘符的冒号也编成 %3A
  //   ⇒ file:///E%3A/… 这种地址浏览器认不出盘符，本地缩略图/大图一律"破图"。
  //   encodeURI 会保留 : 和 /，只编码中文/空格等；文件名里可能出现的 # ? 单独转义（跟 flow 渲染器那份写法一致）。
  var fileUrl = function (p) {
    var s = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return 'file:///' + encodeURI(s).replace(/#/g, '%23').replace(/\?/g, '%3F');
  };
  // 显示 / 复制用的好看路径：盘根补一个反斜杠（E: → <盘根>:\）
  var nicePath = function (p) { var s = normWin(p); return /^[A-Za-z]:$/.test(s) ? s + '\\' : s; };
  // ★ 单击文件 ⇒ 送到本场景的「预览」面板（2026-09-26 加，「设计杂活」场景要求"单击就能预览"）。
  //   预览面板（renderers.view）把自己的 API 注册在 window.__kunViews[面板id]，
  //   面板都在同一个文档里 ⇒ 直接调函数即可，**不需要任何新 IPC**（跟流程画布双击节点同一条路）。
  //   场景 json 里给本面板写 "viewPanel": "<预览面板id>" 指定送给谁；没写 = 送第一个注册的预览面板；
  //   场景里根本没有预览面板 ⇒ 静默跳过，单击仍然只是"选中"（跟以前一样，不会报错）。
  var previewTo = function (full, title) {
    try {
      var VP = (typeof flowFindView === 'function') ? flowFindView(meta && meta.viewPanel) : null;
      if (VP && typeof VP.show === 'function') { VP.show({ path: full, title: String(title || '') }); return true; }
    } catch (e) { /* 预览面板不在（或它自己出错）= 什么都不做 */ }
    return false;
  };

  var mk = function (tag, cls, txt) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  };
  // ★ 标题栏里的按钮：阻断 mousedown/mouseup（否则会被面板拖拽把手吃掉，点了没反应）
  //   ★2026-10-13★ 实现提到公共工具 APP_RENDER_UTILS.wireHeadNoDrag（一处实现，预览面板共用）
  var wireHeadBtn = function (node) {
    var U = window.APP_RENDER_UTILS;
    return (U && U.wireHeadNoDrag) ? U.wireHeadNoDrag(node) : node;
  };
  var fmtSize = function (n) {
    if (n == null || n === 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  };
  var fmtTime = function (t) {
    if (!t) return '';
    var d = new Date(t * 1000), p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  var showTip = function (txt, ms) {
    if (!tip) return;
    tip.textContent = txt || '';
    tip.style.display = txt ? '' : 'none';
    if (ms && txt) setTimeout(function () { if (!disposed && tip.textContent === txt) { tip.textContent = ''; tip.style.display = 'none'; } }, ms);
  };

  body.classList.add('oa-file');
  var tip = mk('div', 'oa-file-tip', '');
  tip.style.display = 'none';
  var wrap = mk('div', 'oa-file-wrap');
  body.appendChild(tip);
  body.appendChild(wrap);

  // 图片大图浮层（fallbackFull：file:// 加载失败时退回 IPC 读图，双保险）
  function bigImage(src, title, fallbackFull) {
    var ov = mk('div', 'oa-img-overlay');
    var bar = mk('div', 'oa-img-bar');
    var close = mk('span', 'oa-img-x', '关闭 ✕');
    close.addEventListener('click', function () { ov.remove(); });
    bar.appendChild(mk('span', null, title));
    bar.appendChild(close);
    var im = document.createElement('img');
    im.src = src; im.className = 'oa-img-big';
    if (fallbackFull) {
      var tried = false;
      im.addEventListener('error', function () {
        if (tried || disposed || !K.image) return;
        tried = true;
        Promise.resolve(K.image(fallbackFull)).then(function (res) {
          if (disposed) return;
          if (res && res.ok) im.src = res.dataUrl;
          else showTip('图片读取失败：' + ((res && res.err) || ''), 5000);
        }).catch(function () {});
      });
    }
    im.addEventListener('click', function (ev) { if (ev.target === im) ov.remove(); });
    ov.appendChild(bar); ov.appendChild(im);
    body.appendChild(ov);
  }

  // 视频播放浮层：面板里直接播（素材挑片不用来回切播放器），也能一键丢给系统播放器
  function bigVideo(src, title, fullPath) {
    var ov = mk('div', 'oa-img-overlay');
    var bar = mk('div', 'oa-img-bar');
    var play = mk('span', 'oa-img-btn', '用系统播放器打开');
    play.title = nicePath(fullPath);
    play.addEventListener('click', function (e) {
      e.stopPropagation();
      try { if (K.openPath) K.openPath(nicePath(fullPath)); } catch (err) {}
    });
    var close = mk('span', 'oa-img-x', '关闭 ✕');
    close.addEventListener('click', function () {
      var v = ov.querySelector('video');
      try { if (v) v.pause(); } catch (e2) {}
      ov.remove();
    });
    bar.appendChild(mk('span', null, title));
    bar.appendChild(play);
    bar.appendChild(close);
    var vd = document.createElement('video');
    vd.src = src; vd.className = 'oa-img-big';
    vd.controls = true; vd.autoplay = true; vd.playsInline = true;
    ov.appendChild(bar); ov.appendChild(vd);
    body.appendChild(ov);
  }

  // 单个面板（本地或云端），互相独立
  function makePane(side) {
    var isLocal = (side === 'local');
    var pane = mk('div', 'oa-file-pane oa-file-' + side);
    var bar = mk('div', 'oa-file-pane-hd');
    bar.style.display = 'none';   // 工具条已移到面板标题栏，内容区只留列表
    var list = mk('div', 'file-list oa-file-list');
    pane.appendChild(bar); pane.appendChild(list);
    wrap.appendChild(pane);
    var state = { root: '', atDrives: false };   // atDrives：drives 模式下停在「此电脑」盘符列表

    // —— 工具条内容 ——
    if (isLocal) {
      var pathTag = mk('span', 'oa-file-rootpath', DISP_ROOT);
      // ★ 这个后添加的 span 承载"当前目录那段"；整条标签文字 = 根目录 + 它
      //   （进了子目录 → 它是 '\backend\src'；跳出根目录 → 它直接覆盖成完整路径）
      var pathTagExt = mk('span', 'oa-file-rootpath-ext', '');
      pathTag.appendChild(pathTagExt);
      pathTag.title = '点击复制当前文件夹路径：' + DISP_ROOT;
      // 当前文件夹的绝对路径（本地栏未就绪时就是根目录）
      var curDir = function () { return normWin(state.root) || LOCAL_ROOT; };
      pathTag.addEventListener('click', function (e) {
        e.stopPropagation();
        if (state.atDrives) { showTip('现在停在「此电脑」（C / D / E / F），双击进入一个盘再复制路径', 2600); return; }
        var full = nicePath(curDir());
        try { navigator.clipboard.writeText(full); } catch (err) {}
        showTip('✓ 已复制当前路径：' + full, 2200);
        pathTag.classList.add('copied-flash');
        setTimeout(function () { pathTag.classList.remove('copied-flash'); }, 420);
      });
      var sub = mk('span', 'oa-file-subpath', '');
      var barHost = head || bar;            // ★ 挂到面板标题栏
      barHost.appendChild(wireHeadBtn(pathTag));
      // 2026-10-20（宿主：这条路径已经有一份了，重复）—— 绿色路径标签里已经带当前子目录（pathTagExt），
      //   再挂一条 "\项目工程\产物、素材…" 就是同一份路径写两遍 ⇒ 不挂。sub 仍保留给内部判断用。
      // barHost.appendChild(sub);
      var openBtn = mk('span', 'oa-file-headbtn', '打开');
      openBtn.title = '用资源管理器打开当前文件夹';
      openBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (state.atDrives) { showTip('先双击进入一个盘（这里没有"整台电脑"的文件夹）', 2600); return; }
        try { if (K.openFolder) K.openFolder(nicePath(curDir())); } catch (err) {}
      });
      var upBtn = mk('span', 'oa-file-headbtn', '↑ 上级');
      upBtn.title = '回到上级目录（不会超过场景根目录）';
      upBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (state.atDrives) return;
        var cur = String(state.root || '').replace(/[\\/]+$/, '');
        var nr = function (x) { return String(x || '').replace(/[\\/]+/g, '\\').toLowerCase(); };
        // ★ drives 模式：盘根 ⇒ 回「此电脑」（不然会一路退到盘外，显示成怪路径）
        if (DRIVES && /^[A-Za-z]:$/.test(cur)) { showDrives(); return; }
        if (!cur || nr(cur) === nr(LOCAL_ROOT)) return;
        var i = Math.max(cur.lastIndexOf('\\'), cur.lastIndexOf('/'));
        if (i <= 0) return;
        var nx = cur.slice(0, i);
        if (nr(nx).indexOf(nr(LOCAL_ROOT)) !== 0) {
          if (DRIVES) { showDrives(); return; }        // drives 模式的根 = 盘根，不越界
          nx = DISP_ROOT;
        }
        if (/^[A-Za-z]:$/.test(nx)) nx += '\\';   // 盘根要写成 "<盘根>:\"（"E:" 是盘符当前目录的相对形式）
        load(nx);
      });
      barHost.appendChild(wireHeadBtn(openBtn));
      barHost.appendChild(wireHeadBtn(upBtn));
    } else {
      var TAGS = [['代码', '/opt/langchen_oa'], ['数据库', '/root/backup'],
                  ['备份', '/opt/langchen_oa_backups'], ['日志', '/var/log/nginx']];
      var barHost2 = head || bar;           // ★ 挂到面板标题栏
      TAGS.forEach(function (tg) {
        var b = mk('span', 'oa-file-root', tg[0]);
        b.title = '跳转：' + tg[1];
        b.addEventListener('click', function (e) { e.stopPropagation(); load(tg[1]); });
        barHost2.appendChild(wireHeadBtn(b));
      });
      var cpath = mk('span', 'oa-file-headpath', '');
      barHost2.appendChild(cpath);
      state.cpath = cpath;
    }

    function rows(list2, onOpen, onEnter) {
      list.innerHTML = '';
      if (!list2 || !list2.length) { list.appendChild(mk('div', 'oa-file-empty', '（空目录）')); return; }

      // ★ 素材预览：图片 + 视频，一排两个（缩略图网格）
      //   本地：直接 file:// 出图 / 出首帧（大素材、几十 MB 的贴图也不卡；失败自动退回 IPC 读图）
      //   云端：图片仍走 IPC 读图（SSH 取回 base64）；视频不能直出，照旧当普通文件列在下边
      var med = (list2 || []).filter(function (x) { return !x.isDir && (isImg(x.name) || isVid(x.name)); });
      var medShow = isLocal ? med : med.filter(function (x) { return isImg(x.name); });
      var medGrid = medShow.slice(0, 60);                       // 预览上限 60 张，多出来的仍按文件列在下面
      var rest = (list2 || []).filter(function (x) { return x.isDir || medShow.indexOf(x) < 0; })
                              .concat(medShow.slice(60));
      if (medGrid.length) {
        var grid = mk('div', 'oa-thumb-grid');
        medGrid.forEach(function (it) {
          var full = isLocal ? (state.root || '').replace(/[\\/]+$/, '') + '\\' + it.name
                             : (state.root || '').replace(/\/+$/, '') + '/' + it.name;
          var isVideo = isVid(it.name);
          var card = mk('div', 'oa-thumb');
          var box = mk('div', 'oa-thumb-box');
          var ph = mk('div', 'oa-thumb-ph', isVideo ? '🎬' : '🖼');
          box.appendChild(ph);
          var cap = mk('div', 'oa-thumb-cap');
          cap.appendChild(mk('div', 'oa-thumb-name', it.name));
          var sizeTxt = mk('div', 'oa-thumb-size', (isVideo ? '🎬 ' : '🖼 ') + fmtSize(it.size));
          cap.appendChild(sizeTxt);
          card.appendChild(box); card.appendChild(cap);
          card.title = it.name + (isVideo ? '\n双击在面板里播放' : '\n双击看大图');
          // 懒加载缩略图 / 首帧（只给看得见的卡片取）
          var load1 = function () {
            if (disposed) return;
            if (isVideo) {
              if (!isLocal) return;                       // 云端视频不预览
              var vd = document.createElement('video');
              vd.className = 'oa-thumb-img'; vd.src = fileUrl(full);
              vd.preload = 'metadata'; vd.muted = true; vd.playsInline = true;
              vd.addEventListener('loadedmetadata', function () {
                if (disposed) return;
                // 抓一小段当封面（黑帧起头的素材也能看到画面）
                try { vd.currentTime = Math.min(0.3, (vd.duration || 0) / 2); } catch (e) {}
                var d = vd.duration || 0;
                if (d) {
                  sizeTxt.textContent = '🎬 ' + Math.floor(d / 60) + ':' +
                    String(Math.floor(d % 60)).padStart(2, '0') + ' · ' + fmtSize(it.size);
                }
              });
              vd.addEventListener('error', function () {
                box.innerHTML = ''; box.appendChild(mk('div', 'oa-thumb-ph', '🎬'));
              });
              box.innerHTML = ''; box.appendChild(vd);
              box.appendChild(mk('div', 'oa-thumb-play', '▶'));
            } else if (isLocal) {
              var im = document.createElement('img');
              im.className = 'oa-thumb-img'; im.loading = 'lazy'; im.src = fileUrl(full);
              im.addEventListener('error', function () {     // file:// 万一被拦 → 退回 IPC 读图
                if (disposed || !K.image) { box.innerHTML = ''; box.appendChild(mk('div', 'oa-thumb-ph', '⚠')); return; }
                Promise.resolve(K.image(full)).then(function (res) {
                  if (disposed) return;
                  if (res && res.ok) im.src = res.dataUrl;
                  else { box.innerHTML = ''; box.appendChild(mk('div', 'oa-thumb-ph', '⚠')); }
                }).catch(function () { box.innerHTML = ''; box.appendChild(mk('div', 'oa-thumb-ph', '⚠')); });
              });
              box.innerHTML = ''; box.appendChild(im);
            } else if (K.image) {
              Promise.resolve(K.image(full)).then(function (res) {
                if (disposed) return;
                if (res && res.ok) {
                  var im2 = document.createElement('img');
                  im2.src = res.dataUrl; im2.className = 'oa-thumb-img'; im2.loading = 'lazy';
                  box.innerHTML = ''; box.appendChild(im2);
                } else box.replaceChild(mk('div', 'oa-thumb-ph', '⚠'), ph);
              }).catch(function () {});
            }
          };
          if (window.IntersectionObserver) {
            var io2 = new IntersectionObserver(function (ents) {
              ents.forEach(function (en) { if (en.isIntersecting) { io2.disconnect(); load1(); } });
            });
            io2.observe(card);
          } else load1();
          card.addEventListener('click', function () {
            Array.prototype.forEach.call(list.querySelectorAll('.oa-thumb.sel'), function (r) { r.classList.remove('sel'); });
            card.classList.add('sel');
            if (isLocal) previewTo(full, it.name);          // ★ 单击缩略图 ⇒ 预览面板里摊开（图片/视频）
          });
          card.addEventListener('dblclick', function () {
            if (isVideo) {
              if (isLocal) bigVideo(fileUrl(full), it.name, full);   // 面板里直接播
              else onOpen(it);                                       // 云端：照旧下载 / 打开
              return;
            }
            if (isLocal) { bigImage(fileUrl(full), it.name, full); return; }
            if (K.image) {
              Promise.resolve(K.image(full)).then(function (res) {
                if (disposed) return;
                if (res && res.ok) bigImage(res.dataUrl, it.name);
                else showTip('图片读取失败：' + ((res && res.err) || ''), 5000);
              }).catch(function () {});
            }
          });
          grid.appendChild(card);
        });
        list.appendChild(grid);
      }
      if (!rest.length && medGrid.length) return;

      rest.forEach(function (it) {
        var row = mk('div', 'file-row oa-file-row');
        row.appendChild(mk('span', 'oa-file-ic', it.isDir ? '📁' : '📄'));
        row.appendChild(mk('span', 'oa-file-name', it.name));
        row.appendChild(mk('span', 'oa-file-size', it.isDir ? '' : fmtSize(it.size)));
        row.appendChild(mk('span', 'oa-file-time', fmtTime(it.mtime)));
        // ★2026-10-13★ 用户要求：**双击不再拿系统程序打开** —— 预览面板那排已经有「🖥 系统打开」，
        //   所以本地盘只提示"双击仍在预览里看"；云端（<客户> OA 没有预览面板）还是老话术。
        row.title = it.name + (it.isDir ? '\n双击进入'
          : (isLocal ? '\n双击仍在预览面板里看（要外部程序：用预览面板那排的 🖥）' : '\n双击打开 / 可拖到别的窗口'));
        if (!it.isDir && isLocal) {
          row.draggable = true;
          row.addEventListener('dragstart', function (ev) {
            // ★★ 必须先 preventDefault 再调主进程 startDrag ★★
            // 少了这一行，浏览器原生拖拽会和 Electron 的 webContents.startDrag 同时启动，
            // 原生层冲突会直接把整个工作台干掉（无堆栈、无日志，表现为"一拖就闪退"）。
            // 参照 site-folder 面板的正确写法。
            try { ev.preventDefault(); } catch (e) {}
            try { if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'copyMove'; } catch (e) {}
            var full = (state.root || '').replace(/[\\/]+$/, '') + '\\' + it.name;
            try {
              if (K && typeof K.dragStart === 'function') K.dragStart(full);
              else showTip('拖拽需重启一次工作台后生效', 4000);
            } catch (err) {}
          });
          row.addEventListener('dragend', function () { setTimeout(function () { try { window.focus(); } catch (e) {} }, 30); });
        }
        row.addEventListener('click', function () {
          Array.prototype.forEach.call(list.querySelectorAll('.oa-file-row.sel'), function (r) { r.classList.remove('sel'); });
          row.classList.add('sel');
          // ★ 单击文件（目录不算）⇒ 送到预览面板：图片 / 视频 / 各种文档 / PDF 都能看
          if (!it.isDir && isLocal) {
            previewTo((state.root || '').replace(/[\\/]+$/, '') + '\\' + it.name, it.name);
          }
        });
        row.addEventListener('dblclick', function () {
          if (it.isDir) { onEnter(it); return; }
          if (IMG_RE.test(it.name) && K.image) {
            var full = isLocal ? (state.root || '').replace(/[\\/]+$/, '') + '\\' + it.name
                               : (state.root || '').replace(/\/+$/, '') + '/' + it.name;
            if (isLocal) {
              bigImage(fileUrl(full), it.name, full);          // 本地直出（失败自动退回 IPC 读图）
            } else {
              // 2026-10-21：临时缓存统一收到 <临时目录> 盘只剩临时/Junction，核心已迁 <盘根>:\DSH）
              var tmp = '<临时目录>';
              Promise.resolve(K.download ? K.download(full, tmp) : null).then(function (dd) {
                if (dd && dd.ok && K.image) {
                  Promise.resolve(K.image(dd.local)).then(function (res) {
                    if (res && res.ok) bigImage(res.dataUrl, it.name + '（云端已缓存本地）'); else showTip('图片读取失败', 5000);
                  });
                } else showTip('云端图片下载失败：' + ((dd && dd.err) || ''), 5000);
              });
            }
            return;
          }
          // ★2026-10-13★ 双击**不许再拉起系统程序**（用户原话：不需要双击用系统打开了，因为预览面板有系统打开了）：
          //   本地盘上单击已经把文件递到预览面板（见上面的 click）⇒ 双击只是"再确认一次预览"，什么都不做；
          //   场景里没有预览面板、或不是本地盘（<客户> OA 只有 file 面板）⇒ previewTo 返回 false，照旧 onOpen。
          if (isLocal && previewTo((state.root || '').replace(/[\\/]+$/, '') + '\\' + it.name, it.name)) return;
          onOpen(it);
        });
        list.appendChild(row);
      });
    }

    // ★ drives 模式：「此电脑」盘符列表（C / D / E / F）—— 只有场景 json 配了 drives 时才会走到这儿
    function setRootLabel(txt) {
      try {
        if (pathTag.childNodes && pathTag.childNodes.length && pathTag.childNodes[0].nodeType === 3) {
          pathTag.childNodes[0].nodeValue = String(txt);
        } else {
          pathTag.insertBefore(document.createTextNode(String(txt)), pathTag.firstChild || null);
        }
      } catch (e) { /* ignore */ }
    }
    function showDrives() {
      if (!DRIVES) return;
      state.atDrives = true; state.root = '';
      setRootLabel('此电脑');
      pathTagExt.textContent = ''; pathTagExt.style.display = 'none';
      pathTag.classList.remove('deep'); pathTag.style.maxWidth = '';
      pathTag.title = 'C / D / E / F 盘（双击进入某个盘）';
      pathTagExt.title = pathTag.title;
      if (sub) sub.textContent = '';
      var items = DRIVES.map(function (L) { return { name: L + ':', isDir: true, __drive: L }; });
      rows(items, function () { /* 盘符不是文件，单击只选中 */ }, function (it) { load(it.__drive + ':\\'); });
      // 容量：主进程 statfs 只读数字（零子进程）⇒ 异步补到每行右边
      try {
        var S = window.app && window.app.sys;
        if (S && S.disks) Promise.resolve(S.disks()).then(function (r) {
          if (disposed || !state.atDrives || !r || !Array.isArray(r.drives)) return;
          var map = {};
          r.drives.forEach(function (d) { map[String(d.drive || '').toUpperCase()] = d; });
          var gbOf = function (n) {
            if (!n) return '0';
            return (n >= 1073741824) ? (Math.round(n / 1073741824) + ' GB') : (Math.round(n / 1048576) + ' MB');
          };
          Array.prototype.forEach.call(list.querySelectorAll('.oa-file-row'), function (rowEl) {
            var nm = rowEl.querySelector('.oa-file-name');
            var sz = rowEl.querySelector('.oa-file-size');
            if (!nm || !sz) return;
            var d = map[String(nm.textContent || '').toUpperCase()];
            if (!d) return;
            if (d.ok) {
              var tm = rowEl.querySelector('.oa-file-time');
              var tip = '已用 ' + d.percent + '% · 可用 ' + gbOf(d.free) + ' / 总量 ' + gbOf(d.total);
              // 62px 的"大小"格装不下两句 ⇒ 只留「可用」，总量塞进 96px 的"时间"格（都 nowrap，别三行折行）
              sz.textContent = gbOf(d.free) + ' 可用';
              sz.style.whiteSpace = 'nowrap'; sz.title = tip;
              if (tm) { tm.textContent = '共 ' + gbOf(d.total); tm.style.whiteSpace = 'nowrap'; tm.title = tip; }
            } else { sz.textContent = '不可用'; sz.style.whiteSpace = 'nowrap'; sz.title = String(d.err || ''); }
          });
        }).catch(function () { /* 读不到容量不影响浏览 */ });
      } catch (e) { /* ignore */ }
    }

    function load(p) {
      if (isLocal) {
        // ★ drives 模式：p 空 / '::drives' ⇒ 停在「此电脑」；进盘 ⇒ 把"根"换成该盘盘根（↑ 上级到盘根再回此电脑）
        if (DRIVES && (!p || p === '::drives')) { showDrives(); return; }
        if (DRIVES) { var drPre = driveRootOf(p); if (drPre) LOCAL_ROOT = drPre; }
        Promise.resolve(K.filesLocal ? K.filesLocal(p) : null).then(function (r) {
          if (disposed) return;
          if (!r || r.ok === false) { list.innerHTML = ''; list.appendChild(mk('div', 'oa-file-empty', '无法读取：' + ((r && r.err) || ''))); return; }
          state.root = r.base || p || '';
          state.atDrives = false;
          if (DRIVES) { var drNow = driveRootOf(state.root); if (drNow) { LOCAL_ROOT = drNow; setRootLabel(drNow.slice(0, 2)); } }
          // ★ 绿色路径标签 = 当前文件夹（相对项目根显示；太长压中间）+ 子路径小字保留完整相对路径
          var ROOTN = normWin(LOCAL_ROOT);
          var curFull = normWin(state.root) || LOCAL_ROOT;
          var inRoot = (curFull.toLowerCase() === ROOTN.toLowerCase())
                    || (curFull.toLowerCase().indexOf(ROOTN.toLowerCase() + '\\') === 0);
          if (inRoot && curFull.length > ROOTN.length) {
            pathTagExt.textContent = '\\' + shortPath(curFull, LOCAL_ROOT, 30);
            pathTagExt.style.display = '';
            pathTag.style.maxWidth = '76%';
            pathTag.classList.add('deep');
            pathTag.title = '当前文件夹：' + curFull + '\n点击复制这个路径';
            pathTagExt.title = pathTag.title;
            if (sub) sub.textContent = '\\ ' + curFull.slice(ROOTN.length).replace(/^[\\/]+/, '');
          } else if (inRoot) {
            pathTagExt.textContent = '';
            pathTagExt.style.display = 'none';
            pathTag.style.maxWidth = '';
            pathTag.classList.remove('deep');
            pathTag.title = (DRIVES ? '当前盘根：' + curFull : '场景根目录：' + DISP_ROOT) + '\n点击复制';
            if (sub) sub.textContent = '';
          } else {
            /* 跑到项目根之外（本地栏理论上进不去，兜底别显示错路径） */
            pathTagExt.textContent = curFull;      /* 直接覆盖整条标签文字 */
            pathTagExt.style.display = '';
            pathTag.style.maxWidth = '76%';
            pathTag.classList.remove('deep');
            pathTag.title = '当前文件夹（不在项目根内）：' + curFull + '\n点击复制这个路径';
            pathTagExt.title = pathTag.title;
            if (sub) sub.textContent = '';
          }
          // ★ 藏掉 macOS / Windows 的元数据垃圾（2026-09-26 用户实测踩到）：
          //   `._xxx.png` = AppleDouble（**正好 4096B、名字像图其实不是图**，点了预览必然"破图"，害人误判成面板坏了）；
          //   `.DS_Store` / `Thumbs.db` / `desktop.ini` 同理。别的点开头的文件（.env / .gitignore）照样显示。
          var JUNK_META = /^(\._|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;
          var rsLocal = (r.rows || []).filter(function (it) { return !JUNK_META.test(it.name); });
          rows(rsLocal, function (it) {
            var full = state.root.replace(/[\\/]+$/, '') + '\\' + it.name;
            try { if (K.openPath) K.openPath(full); } catch (err) {}
          }, function (it) { load(state.root.replace(/[\\/]+$/, '') + '\\' + it.name); });
        }).catch(function (e) { showTip('读取异常：' + e.message, 5000); });
      } else {
        Promise.resolve(K.files ? K.files(p) : null).then(function (r) {
          if (disposed) return;
          if (!r || r.ok === false) { list.innerHTML = ''; list.appendChild(mk('div', 'oa-file-empty', '无法读取：' + ((r && r.err) || ''))); return; }
          state.root = r.base || p || '';
          if (state.cpath) state.cpath.textContent = state.root + (r.real ? '' : '（缓存）');
          var rs = (r.rows || []).slice();
          var parts = String(state.root).replace(/\/+$/, '').split('/').filter(Boolean);
          if (parts.length) rs = [{ name: '..', isDir: true, size: 0, mtime: 0, __up: true }].concat(rs);
          rows(rs, function (it) {
            var full = state.root.replace(/\/+$/, '') + '/' + it.name;
            var isText = /\.(txt|log|json|md|js|css|html|vue|sh|conf|yml|yaml|sql|env)$/i.test(it.name);
            if (isText && K.code && K.code.read) {
              Promise.resolve(K.code.read(full)).then(function (c) {
                var txt = (c && (c.content || c.text)) || (typeof c === 'string' ? c : '');
                if (!txt) { showTip('无法预览：' + full, 5000); return; }
                var box = mk('div', 'oa-file-preview');
                var b2 = mk('div', 'oa-file-preview-hd');
                var cl = mk('span', 'oa-file-preview-x', '关闭 ✕');
                cl.addEventListener('click', function () { box.remove(); });
                b2.appendChild(mk('span', null, full)); b2.appendChild(cl);
                box.appendChild(b2); box.appendChild(mk('pre', null, String(txt).slice(0, 20000)));
                pane.appendChild(box);
              });
            } else if (K.download) {
              var dir = '<资料库>';
              showTip('下载中：' + full);
              Promise.resolve(K.download(full, dir)).then(function (res) {
                if (res && res.ok) { showTip('✓ 已下载：' + res.local, 4000); try { if (K.openPath) K.openPath(res.local); } catch (err) {} }
                else showTip('✗ 下载失败：' + ((res && res.err) || ''), 6000);
              });
            } else showTip('无法处理：' + full, 4000);
          }, function (it) {
            if (it.__up) {
              var cp = String(state.root).replace(/\/+$/, '');
              var j = cp.lastIndexOf('/');
              load(j > 0 ? cp.slice(0, j) : '/');
              return;
            }
            load(state.root.replace(/\/+$/, '') + '/' + it.name);
          });
        }).catch(function (e) { showTip('读取异常：' + e.message, 5000); });
      }
    }
    return { side: side, load: load };
  }

  var panes = [];
  if (ONLY !== 'cloud') panes.push(makePane('local'));
  if (ONLY !== 'local') panes.push(makePane('cloud'));
  // （原先这里误建了一个本地栏且未隐藏，导致云端面板出现两个窗口 —— 已删除）

  // 初始化
  setTimeout(function () {
    if (disposed) return;
    panes.forEach(function (p) {
      if (p.side === 'local') p.load(DRIVES ? '::drives' : DISP_ROOT);   // ★ drives 模式先停在「此电脑」（C/D/E/F）
      else p.load('/opt/langchen_oa');
    });
  }, 10);

  // 2026-10-20（宿主：预览首页点文件夹 ⇒ 让这块文件管理跳过去）—— 对外挂一个极小的 API：
  //   预览面板（view）用 window.__kunFiles[面板id].open(路径) 调；同一个文档里，不需要新 IPC。
  //   ⚠ 面板重建（⟳）必须把旧的那份删掉，否则预览会调到已经 dispose 的旧闭包。
  try {
    var myId = String((meta && meta.id) || '');
    window.__kunFiles = window.__kunFiles || {};
    window.__kunFiles[myId] = {
      open: function (p) {
        if (disposed || !p) return false;
        var lp = panes.filter(function (x) { return x.side === 'local'; })[0];
        if (!lp) return false;
        lp.load(p); return true;
      }
    };
  } catch (e) { /* ignore */ }

  return function () {
    disposed = true;
    try {
      var id2 = String((meta && meta.id) || '');
      if (window.__kunFiles && window.__kunFiles[id2]) delete window.__kunFiles[id2];
    } catch (e) { /* ignore */ }
  };
};

// ══════════ renderers['neuron']（12.3KB，2026-12-23 搬出）══════════
// ==========================================================================================
// 2026-10-26（宿主）：新场景「命令」——左边大窗口把记忆系统做成 3D 神经元网络（节点=场景/技能/记忆文档，
//   连线=所有权与依赖），右边窄条 = AI 会话。本渲染器只读共享记忆与技能目录，不改任何文件。
//   · 3D 用 canvas 2D 自己投影（不引三方库，CSP script-src 'self' 也引不进来）
//   · 数据源：_共享记忆\索引.json + areas\*.md + 冲突.md + _待办.md + _跨场景通知.md + 技能 SKILL.md
//   · 交互：拖拽旋转 / 滚轮缩放 / 悬停高亮邻居 / 点击看详情（可定位文件）/ 搜索过滤 / 自转开关
// ==========================================================================================
// ==========================================================================================
// 2026-12-10（内核，接 T-20261210-105）：「命令」场景 → 神经元 v12 活体图
//   数据：_共享记忆\神经图.json（命令的 工具\神经图.mjs 生成，只读，不改）
//   画法：工作区\原型\神经球-v12.tpl.html（canvas 2D，760 逻辑坐标，DPR 自适应）
//   事件驱动：每 2.5s 重读 json，updatedAt 变了才动；scenes[].hot 的场景环亮 1.2s + 边跑光点 + 波纹
//   ⚠ 不做定时轮播冒充事件、不做 3D 引擎、不做点击展开（宿主已否决）
// ==========================================================================================
renderers.neuron = function (body, meta, head) {
  body.classList.add('kneu-wrap');
  body.innerHTML = '';

  const F = (window.app && window.app.file) || null;
  const P = (window.app && window.app.paths) || {};
  const MEM_ROOT = P.memRoot || '';
  const JSONP = MEM_ROOT + '\\_共享记忆\\神经图.json';
  const COL = { 中枢: '#eaf4ff', 场景: '#7fd3ff', 任务: '#ffce7a', 笔记: '#9fd8ff', 文档: '#b8a2ff', 记忆: '#ff9fcb', 通知: '#6fe6c0' };
  const SZ = 760, CX = SZ / 2, CY = SZ / 2, R0 = SZ * 0.40;
  const HOT_MS = 1200;
  const POLL_MS = 2500;

  // ---- DOM ----
  const wrap = document.createElement('div');
  wrap.className = 'neur-wrap';
  const cv = document.createElement('canvas');
  cv.className = 'neur-canvas';
  Object.assign(cv.style, { width: '100%', maxWidth: '900px', aspectRatio: '1/1', display: 'block', margin: '0 auto', borderRadius: '14px' });
  const tip = document.createElement('div');
  tip.className = 'neur-tip';
  wrap.appendChild(cv);
  wrap.appendChild(tip);
  body.appendChild(wrap);
  const ctx = cv.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = SZ * dpr; cv.height = SZ * dpr;

  // ---- state ----
  let data = null;
  const prevHot = new Map();          // name -> lastEventAt（上一轮）
  const hotUntil = new Map();         // name -> 到期时间戳（1.2s 点亮）
  const hotStart = new Map();
  let hover = null;
  let disposed = false;
  let lastDrawAt = 0, fpsAcc = 0, fpsN = 0, fps = 0;
  let t0 = performance.now();

  function dispName(n) { return n; }
  function proj(p, yaw, pitch) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const x = p.x * cy - p.z * sy, z = p.x * sy + p.z * cy, y = p.y;
    const y2 = y * cp - z * sp, z2 = y * sp + z * cp;
    const persp = 2.1 / (2.1 - z2 * 0.6);
    return { x: CX + x * R0 * persp, y: CY + y2 * R0 * persp, z: z2, s: persp };
  }
  function isHotNow(name, now) { const u = hotUntil.get(name); return u && now < u ? (u - now) / HOT_MS : 0; }

  function drawHud(t, yaw, dt) {
    ctx.save();
    ctx.strokeStyle = 'rgba(70,130,210,.10)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, CY + 120); ctx.lineTo(SZ, CY + 120); ctx.stroke();
    for (let i = 1; i <= 6; i++) {
      const y = CY + 120 + i * i * 8;
      ctx.globalAlpha = Math.max(0, 0.10 - i * 0.014);
      ctx.strokeStyle = 'rgba(70,140,220,.5)';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(SZ, y); ctx.stroke();
    }
    ctx.restore();
    const p = proj({ x: 0, y: 0, z: 0 }, yaw, 0);
    const breath = 0.5 + 0.5 * Math.sin(t * 0.001 * 2 * Math.PI * 0.15); // 0.15Hz 呼吸
    ctx.save();
    ctx.strokeStyle = 'rgba(120,200,255,' + (0.10 + breath * 0.10).toFixed(3) + ')'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(p.x, p.y, 52, 0, 7); ctx.stroke();
    ctx.setLineDash([2, 7]); ctx.strokeStyle = 'rgba(140,220,255,.34)';
    ctx.beginPath(); ctx.arc(p.x, p.y, 62, t * 0.0002, t * 0.0002 + 6.283); ctx.stroke();
    ctx.setLineDash([]);
    for (let i = 0; i < 48; i++) {
      const a = i / 48 * 6.283, r1 = 68, r2 = (i % 4 === 0) ? 74 : 71;
      ctx.strokeStyle = (i % 4 === 0) ? 'rgba(150,220,255,.30)' : 'rgba(120,180,240,.12)';
      ctx.beginPath(); ctx.moveTo(p.x + Math.cos(a) * r1, p.y + Math.sin(a) * r1); ctx.lineTo(p.x + Math.cos(a) * r2, p.y + Math.sin(a) * r2); ctx.stroke();
    }
    ctx.restore();
  }

  function draw(t) {
    if (disposed) return;
    const yaw = t * 0.00010, pitch = Math.sin(t * 0.00013) * 0.16 - 0.08;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bg = ctx.createRadialGradient(CX, CY, 60, CX, CY, SZ * 0.78);
    bg.addColorStop(0, 'rgba(8,14,30,.98)'); bg.addColorStop(0.55, 'rgba(4,7,16,1)'); bg.addColorStop(1, 'rgba(1,2,6,1)');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, SZ, SZ);
    drawHud(t, yaw);
    if (!data) { requestAnimationFrame(draw); return; }
    const NODES = data.nodes, IDX = new Map(NODES.map((n, i) => [n.id, i]));
    const EDS = data.links.map(([a, b]) => [IDX.get(a), IDX.get(b)]).filter(([a, b]) => a != null && b != null);
    const pts = NODES.map((p) => proj(p, yaw, pitch));
    const now = performance.now();

    // 边
    const hoverIdx = hover ? hover.i : -1;
    for (let e = 0; e < EDS.length; e++) {
      const [i, j] = EDS[e], a = pts[i], b = pts[j];
      const sa = NODES[i].kind === '场景' ? NODES[i].name : '', sb = NODES[j].kind === '场景' ? NODES[j].name : '';
      const ha = sa ? isHotNow(sa, now) : 0, hb = sb ? isHotNow(sb, now) : 0;
      const hit = Math.max(ha, hb);
      const near = (i === hoverIdx || j === hoverIdx) ? 0.18 : 0;
      const base = 0.016 + Math.max(0, (a.z + b.z) / 2) * 0.045 + near;
      const g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      g.addColorStop(0, 'rgba(90,190,255,' + (base + hit * 0.28).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(170,130,255,' + (base + hit * 0.22).toFixed(3) + ')');
      ctx.strokeStyle = g; ctx.lineWidth = 0.7;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      if (hit > 0.28) {
        const u = ((now - (hotStart.get(sa) || hotStart.get(sb) || now)) / 600) % 1;
        const x = a.x + (b.x - a.x) * u, y = a.y + (b.y - a.y) * u;
        ctx.fillStyle = 'rgba(225,245,255,' + (hit * 0.95).toFixed(2) + ')';
        ctx.beginPath(); ctx.arc(x, y, 1.7, 0, 7); ctx.fill();
      }
    }

    // 节点（按 z 排序）
    const order = pts.map((p, i) => [p.z, i]).sort((a, b) => a[0] - b[0]);
    for (const [z, i] of order) {
      const p = pts[i], n = NODES[i];
      const front = 0.34 + Math.max(0, z + 1) / 2 * 0.88;
      const isCore = n.kind === '中枢', isScene = n.kind === '场景';
      const name = isScene ? n.name : '';
      const hot = name ? isHotNow(name, now) : 0;
      const isActive = hot > 0.05;
      const col = COL[n.kind] || '#cfe0ff';
      let r = (isScene ? 2.6 : isCore ? 4.6 : n.kind === '任务' ? 1.8 : 1.2) * p.s;
      let alpha = isCore ? 0.95 : (isActive ? 1 : 0.5) * front;
      if (isActive) r *= 1.55;
      if (isCore || isActive) {
        const gg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, (isCore ? 17 : 12) * p.s);
        gg.addColorStop(0, 'rgba(255,255,255,.92)'); gg.addColorStop(0.38, col + 'aa'); gg.addColorStop(1, col + '00');
        ctx.fillStyle = gg; ctx.beginPath(); ctx.arc(p.x, p.y, (isCore ? 17 : 12) * p.s, 0, 7); ctx.fill();
      }
      if (isScene) {
        ctx.strokeStyle = isActive ? 'rgba(190,240,255,.95)' : 'rgba(120,170,235,.22)';
        ctx.lineWidth = isActive ? 1.6 : 1;
        ctx.beginPath(); ctx.arc(p.x, p.y, r + 5, 0, 7); ctx.stroke();
        if (isActive) {
          ctx.strokeStyle = 'rgba(160,225,255,' + (hot * 0.55).toFixed(2) + ')'; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(p.x, p.y, r + 5 + (1 - hot) * 22, 0, 7); ctx.stroke();
        }
      }
      ctx.globalAlpha = alpha; ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 7); ctx.fill(); ctx.globalAlpha = 1;
      n._p = p;
    }

    // 标签：只场景/中枢；自我复盘放中枢下方，避免压字
    // ⚠ 场景标签不按 z 藏（宿主验收：7 场景全可见，含左边缘的 工作台）；只把背后的调暗
    // ⚠ 标签互斥：谁先放谁占位，后来的撞上就往下挪（宿主验收：标签不许重叠）
    const placed = [];
    for (const n of NODES) {
      const p = n._p; if (!p) continue;
      if (!(n.kind === '中枢' || n.kind === '场景')) continue;
      const back = p.z < -0.2;
      const nm = n.kind === '场景' ? dispName(n.name) : n.name;
      const hot = isHotNow(n.name, now) > 0.05 || n.kind === '中枢';
      ctx.font = (hot ? '600' : '400') + ' 12px "Microsoft YaHei"';
      const w = ctx.measureText(nm).width + 18;
      let below = n.kind === '中枢' ? 24 : (n.name === '自我复盘' ? 66 : 17);
      let y = p.y + below, x = p.x - w / 2;
      for (let guard = 0; guard < 6; guard++) {
        const hit = placed.some((b) => x < b.x + b.w && x + w > b.x && y < b.y + 20 && y + 20 > b.y);
        if (!hit) break;
        y += 23;
      }
      if (y + 20 > SZ - 6) y = SZ - 26;
      placed.push({ x: x, y: y, w: w });
      ctx.globalAlpha = back ? 0.55 : 1;
      ctx.fillStyle = hot ? 'rgba(4,8,16,.85)' : 'rgba(4,8,16,.45)';
      ctx.beginPath(); ctx.roundRect(x, y, w, 20, 6); ctx.fill();
      if (hot) { ctx.strokeStyle = 'rgba(120,200,255,.25)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.roundRect(x, y, w, 20, 6); ctx.stroke(); }
      ctx.fillStyle = hot ? '#f2f8ff' : 'rgba(175,198,232,.62)';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(nm, p.x, y + 10.5);
      ctx.globalAlpha = 1;
    }

    // 角标
    ctx.save(); ctx.font = '600 10px Consolas,monospace'; ctx.fillStyle = 'rgba(120,200,255,.55)';
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText('NEURAL CORE // SELF-REFLECTION', 22, 20);
    ctx.fillStyle = 'rgba(120,160,220,.35)'; ctx.font = '10px Consolas,monospace';
    const c = (data.counts) || {};
    ctx.fillText('NODES ' + NODES.length + '   EDGES ' + EDS.length + '   DPR ' + dpr + '   ' + Math.round(fps) + 'fps', 22, 36);
    ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(120,200,255,.5)'; ctx.font = '600 10px Consolas,monospace';
    const burning = [];
    hotUntil.forEach((u, k) => { if (now < u) burning.push(dispName(k)); });
    ctx.fillText(burning.length ? ('LIVE ▸ ' + burning.slice(0, 3).join(' / ')) : 'LIVE ▸ 静默', SZ - 22, 20);
    ctx.fillStyle = 'rgba(120,160,220,.32)'; ctx.font = '10px Consolas,monospace';
    ctx.fillText('UPD ' + String(data.updatedAt || '').replace('T', ' ').slice(0, 19), SZ - 22, 36);
    ctx.restore();
    const vg = ctx.createRadialGradient(CX, CY, SZ * 0.30, CX, CY, SZ * 0.72);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,.55)');
    ctx.fillStyle = vg; ctx.fillRect(0, 0, SZ, SZ);

    // fps 统计
    if (lastDrawAt) { fpsAcc += 1000 / Math.max(1, now - lastDrawAt); fpsN++; if (fpsN >= 20) { fps = fpsAcc / fpsN; fpsAcc = 0; fpsN = 0; } }
    lastDrawAt = now;

    requestAnimationFrame(draw);
  }

  // ---- 取数：只认 updatedAt，变了才动 ----
  async function poll(first) {
    if (disposed) return;
    try {
      if (cv.width === 0) { cv.width = SZ * dpr; cv.height = SZ * dpr; }
      // 取数：优先现跑 工具\神经图.mjs 拿 stdout（数据端脚本，只读文件）；拿不到再读 json 文件
      const AP = window.app || {};
      let j = null;
      if (AP.film && AP.film.run) {
        try {
          const r = await AP.film.run('神经图');
          if (r && r.ok && r.out) j = JSON.parse(String(r.out).replace(/^\uFEFF/, ''));
        } catch (e) { /* 回落读文件 */ }
      }
      if (!j) {
        if (!F) return;
        const txt = await F.read(JSONP);
        j = JSON.parse(String(txt || '').replace(/^\uFEFF/, ''));
      }
      if (!j || !j.nodes) return;
      const changed = !data || j.updatedAt !== data.updatedAt;
      if (!changed) return;
      // 事件驱动：hot=true 且（首次不闪 / lastEventAt 变了 / 新出现的 hot）→ 点亮 1.2s
      const scenes = j.scenes || [];
      if (data) {
        const now = performance.now();
        for (const sc of scenes) {
          const prevAt = prevHot.get(sc.name);
          const isNew = sc.hot && (prevAt === undefined ? true : prevAt !== sc.lastEventAt);
          if (isNew) { hotUntil.set(sc.name, now + HOT_MS); hotStart.set(sc.name, now); }
        }
      }
      prevHot.clear();
      for (const sc of scenes) prevHot.set(sc.name, sc.lastEventAt);
      data = j;
    } catch (e) { /* 读不到就保持上一帧 */ }
  }

  // ---- 交互：悬停高亮 + 提示 ----
  cv.addEventListener('mousemove', (e) => {
    if (!data) return;
    const r = cv.getBoundingClientRect();
    const mx = (e.clientX - r.left) * SZ / r.width, my = (e.clientY - r.top) * SZ / r.height;
    hover = null; let bd = 16;
    for (let i = 0; i < data.nodes.length; i++) {
      const n = data.nodes[i], p = n._p;
      if (!p || p.z < -0.2) continue;
      const d = Math.hypot(p.x - mx, p.y - my);
      if (d < bd) { bd = d; hover = { i, n: n }; }
    }
    if (hover) {
      tip.style.display = 'block';
      tip.textContent = (hover.n.kind === '场景' ? dispName(hover.n.name) : hover.n.name) + ' · ' + hover.n.kind;
      tip.style.left = (e.clientX - r.left + 14) + 'px';
      tip.style.top = (e.clientY - r.top + 10) + 'px';
    } else tip.style.display = 'none';
  });
  cv.addEventListener('mouseleave', () => { tip.style.display = 'none'; hover = null; });

  poll(true);
  const pollTimer = setInterval(() => poll(false), POLL_MS);
  requestAnimationFrame(draw);

  return () => {
    disposed = true;
    clearInterval(pollTimer);
    try { tip.remove(); } catch (e) { /* ignore */ }
  };
};
