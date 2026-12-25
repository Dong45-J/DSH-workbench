'use strict';
// 项目完成系统通知（T-20261225-002）
// 规则：看板 card 按 task.proj 分组；一个项目「完成」= 该项目下至少 1 张卡，且全部卡 state==='done' 且 verified_at 非空。
// 只在项目从「未完成」跨到「完成」时弹 1 次系统通知；同一完成状态（同一卡清单 + 各自 verified_at）只弹一次，重启不重复。
// 加卡 / 某张卡被退回重开后会重新武装，下次全部验收再弹一次。
// 无 proj 的卡不参与；空看板 / 解析失败不报错、不弹。
// 本模块不依赖 electron：notify 由调用方注入，便于用临时文件做自测。
const fs = require('fs');
const path = require('path');

const STATE_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 400;
const DEFAULT_POLL_MS = 2500;

function parseBoard(text) {
  const j = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  if (Array.isArray(j)) return j;
  if (j && Array.isArray(j.tasks)) return j.tasks;
  return [];
}

// 返回 { [proj]: { complete, count, signature } }
function computeProjectStatus(tasks) {
  const groups = new Map();
  for (const t of (Array.isArray(tasks) ? tasks : [])) {
    if (!t || typeof t !== 'object') continue;
    const proj = typeof t.proj === 'string' ? t.proj.trim() : '';
    if (!proj) continue;                      // 无 proj 的卡不属于任何项目
    let arr = groups.get(proj);
    if (!arr) { arr = []; groups.set(proj, arr); }
    arr.push(t);
  }
  const out = {};
  for (const [proj, cards] of groups) {
    cards.sort(function (a, b) { return String(a.id || '').localeCompare(String(b.id || '')); });
    const complete = cards.length > 0 && cards.every(function (c) {
      return c && c.state === 'done' && typeof c.verified_at === 'string' && c.verified_at.trim() !== '';
    });
    const signature = cards.map(function (c) {
      return String(c.id || '') + '@' + String(c.verified_at || '').trim();
    }).join('|');
    out[proj] = { complete: complete, count: cards.length, signature: signature };
  }
  return out;
}

function buildNotification(proj, count) {
  return { proj: proj, count: count, title: '工作台 · 项目完成', body: '项目「' + proj + '」全部 ' + count + ' 张卡已验收' };
}

// 状态迁移：state = { version, projects: { [proj]: { notified, signature, notifiedAt?, rearmedAt?, count? } } }
// 返回这次该弹的通知数组。
function applyProjectStatus(state, statusMap, nowIso) {
  if (!state || typeof state !== 'object') state = { version: STATE_VERSION, projects: {} };
  if (!state.projects || typeof state.projects !== 'object' || Array.isArray(state.projects)) state.projects = {};
  const events = [];
  for (const proj of Object.keys(statusMap)) {
    const st = statusMap[proj];
    const prev = state.projects[proj];
    if (!st.complete) {
      // 未完成 → 重新武装（只在状态真正变化时改写，避免每轮轮询都刷新时间戳写盘）
      if (!prev || prev.notified !== false) {
        state.projects[proj] = { notified: false, signature: '', rearmedAt: nowIso };
      }
      continue;
    }
    // 完成：同一完成状态（同签名）且已通知过 → 不重复弹
    if (prev && prev.notified === true && prev.signature === st.signature) continue;
    state.projects[proj] = { notified: true, signature: st.signature, notifiedAt: nowIso, count: st.count };
    events.push(Object.assign(buildNotification(proj, st.count), { signature: st.signature }));
  }
  return events;
}

function readState(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (j && typeof j === 'object' && j.projects && typeof j.projects === 'object' && !Array.isArray(j.projects)) {
      return { version: STATE_VERSION, projects: j.projects };
    }
  } catch (e) { /* 不存在或损坏：按空状态处理 */ }
  return { version: STATE_VERSION, projects: {} };
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, projects: state.projects || {} }, null, 1) + '\n', 'utf8');
  try { fs.renameSync(tmp, file); }
  catch (e) {
    try { fs.writeFileSync(file, JSON.stringify({ version: STATE_VERSION, projects: state.projects || {} }, null, 1) + '\n', 'utf8'); }
    finally { try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ } }
  }
}

// 创建监听器：fs.watch(看板所在目录) + 轮询兜底（默认 2.5s）+ 防抖（默认 400ms）。
// options: { boardFile, stateFile, notify(ev) => boolean|undefined, log(line), debounceMs, pollMs, now() }
function createProjectNotifier(options) {
  const opts = options || {};
  const boardFile = opts.boardFile;
  const stateFile = opts.stateFile;
  if (!boardFile || !stateFile) throw new Error('project-notify: boardFile/stateFile 必填');
  const notify = typeof opts.notify === 'function' ? opts.notify : function () { return true; };
  const log = typeof opts.log === 'function' ? opts.log : function () {};
  const debounceMs = Number.isFinite(opts.debounceMs) ? opts.debounceMs : DEFAULT_DEBOUNCE_MS;
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : DEFAULT_POLL_MS;
  const now = typeof opts.now === 'function' ? opts.now : function () { return new Date().toISOString(); };

  const state = readState(stateFile);
  let running = false;
  let watcher = null;
  let pollTimer = null;
  let debounceTimer = null;
  let checking = false;
  let lastErrLogAt = 0;

  function reportError(tag, err) {
    const ms = Date.now();
    if (ms - lastErrLogAt < 30000) return;   // 同样的错最多 30 秒记一条，避免刷日志
    lastErrLogAt = ms;
    log('[项目通知] ' + tag + ': ' + ((err && err.message) || err));
  }

  function persist() {
    try { saveState(stateFile, state); }
    catch (e) { reportError('写通知状态失败', e); }
  }

  function check() {
    if (checking) return;
    checking = true;
    try {
      let raw;
      try { raw = fs.readFileSync(boardFile, 'utf8'); }
      catch (e) {
        if (!e || e.code !== 'ENOENT') reportError('读看板失败', e);
        return;                              // 看板不存在/被归档：不报错，保留状态
      }
      let tasks;
      try { tasks = parseBoard(raw); }
      catch (e) { reportError('看板 JSON 解析失败（保留上次状态）', e); return; }

      const statusMap = computeProjectStatus(tasks);
      const before = JSON.stringify(state.projects);
      const events = applyProjectStatus(state, statusMap, now());
      if (JSON.stringify(state.projects) !== before) persist();   // 先落盘「已通知」，保证崩溃/重启后不重复

      let needPersist = false;
      for (const ev of events) {
        let ok = true;
        try {
          ok = notify({ title: ev.title, body: ev.body, proj: ev.proj, count: ev.count, signature: ev.signature }) !== false;
        } catch (e) { ok = false; reportError('弹出通知失败', e); }
        if (!ok) {
          const rec = state.projects[ev.proj];
          if (rec) rec.notified = false;      // 没发出去 → 下轮重试
          needPersist = true;
          reportError('通知未发出，待重试', '项目「' + ev.proj + '」');
        } else {
          log('[项目通知] 已通知：' + ev.body);
        }
      }
      if (needPersist) persist();
    } finally {
      checking = false;
    }
  }

  function scheduleCheck() {
    if (!running) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { debounceTimer = null; check(); }, debounceMs);
  }

  function start() {
    if (running) return;
    running = true;
    check();                                 // 启动先读一次：重启后靠状态文件去重
    try {
      const dir = path.dirname(boardFile);
      const base = path.basename(boardFile).toLowerCase();
      watcher = fs.watch(dir, function (evt, filename) {
        const name = filename ? String(filename).toLowerCase() : '';
        if (name && name !== base) return;
        scheduleCheck();
      });
      watcher.on('error', function (e) { reportError('看板监听出错（由轮询兜底）', e); });
    } catch (e) { reportError('启动看板监听失败（由轮询兜底）', e); }
    pollTimer = setInterval(check, pollMs);
  }

  function stop() {
    running = false;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (watcher) { try { watcher.close(); } catch (e) { /* ignore */ } watcher = null; }
  }

  return { start: start, stop: stop, check: check, getState: function () { return state; } };
}

module.exports = {
  parseBoard: parseBoard,
  computeProjectStatus: computeProjectStatus,
  applyProjectStatus: applyProjectStatus,
  readState: readState,
  saveState: saveState,
  createProjectNotifier: createProjectNotifier
};
