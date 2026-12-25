'use strict';
// project-notify.cjs 自测（T-20261225-002）：只用工作区临时目录，不碰真实看板。
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const pn = require('./project-notify.cjs');

const tmpRoot = path.join(path.resolve(__dirname, '..', '..', '工作区'), '_tmp', 'project-notify-selftest');
function freshDir() {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  fs.mkdirSync(tmpRoot, { recursive: true });
  return tmpRoot;
}
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
const card = function (id, state, verified_at, proj) { return { id: id, state: state, verified_at: verified_at || '', proj: proj || '' }; };
let passCount = 0;
function ok(name, cond, detail) {
  if (!cond) throw new Error('FAIL ' + name + (detail ? ' :: ' + detail : ''));
  passCount++;
  console.log('PASS ' + name);
}

(async function main() {
  const dir = freshDir();
  const board = path.join(dir, '看板.json');
  const stateFile = path.join(dir, '看板-通知状态.json');
  const sent = [];
  const logs = [];
  const writeBoard = function (tasks) { fs.writeFileSync(board, JSON.stringify({ tasks: tasks }, null, 1), 'utf8'); };
  const mk = function (extra) {
    return pn.createProjectNotifier(Object.assign({
      boardFile: board, stateFile: stateFile,
      log: function (l) { logs.push(l); },
      notify: function (ev) { sent.push(ev); return true; }
    }, extra || {}));
  };

  // ① 无 proj 的卡 done+verified 不参与
  writeBoard([card('T1', 'done', '2026-12-25T10:00:00+08:00', '')]);
  let n = mk(); n.check();
  ok('无 proj 的卡不参与（不弹）', sent.length === 0);
  n.stop();

  // ② 项目 2 张卡只有 1 张验收 → 不弹
  writeBoard([
    card('T-a', 'done', '2026-12-25T10:00:00+08:00', '毕业论文'),
    card('T-b', 'doing', '', '毕业论文')
  ]);
  n = mk(); n.check();
  ok('项目未全部验收不弹', sent.length === 0);

  // ③ 第 2 张也 done+verified → 弹 1 次
  writeBoard([
    card('T-a', 'done', '2026-12-25T10:00:00+08:00', '毕业论文'),
    card('T-b', 'done', '2026-12-25T10:05:00+08:00', '毕业论文')
  ]);
  n.check();
  ok('全部验收弹 1 次', sent.length === 1, JSON.stringify(sent));
  ok('标题/正文正确', sent[0].title === '工作台 · 项目完成' && sent[0].body === '项目「毕业论文」全部 2 张卡已验收', JSON.stringify(sent[0]));
  ok('状态文件已落盘', fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).projects['毕业论文'].notified === true);

  // ④ 再跑 check 不重复
  n.check(); n.check();
  ok('同一完成状态不重复弹', sent.length === 1);
  n.stop();

  // ⑤ 模拟重启（新实例读同一状态文件）→ 不重复弹
  const n2 = mk(); n2.check();
  ok('重启后同状态不重复弹', sent.length === 1);
  n2.stop();

  // ⑥ 加一张未验收的卡 → 重新武装，后续全部验收再弹一次
  writeBoard([
    card('T-a', 'done', '2026-12-25T10:00:00+08:00', '毕业论文'),
    card('T-b', 'done', '2026-12-25T10:05:00+08:00', '毕业论文'),
    card('T-c', 'todo', '', '毕业论文')
  ]);
  n.check();
  ok('加卡后未验收不弹', sent.length === 1);
  ok('加卡后状态重新武装', n.getState().projects['毕业论文'].notified === false);
  writeBoard([
    card('T-a', 'done', '2026-12-25T10:00:00+08:00', '毕业论文'),
    card('T-b', 'done', '2026-12-25T10:05:00+08:00', '毕业论文'),
    card('T-c', 'done', '2026-12-25T10:20:00+08:00', '毕业论文')
  ]);
  n.check();
  ok('加卡后再次全部验收再弹一次', sent.length === 2 && sent[1].body === '项目「毕业论文」全部 3 张卡已验收', JSON.stringify(sent));

  // ⑦ 退回一张（state 回 doing、清 verified_at）→ 重新武装；重新验收后再弹
  writeBoard([
    card('T-a', 'doing', '', '毕业论文'),
    card('T-b', 'done', '2026-12-25T10:05:00+08:00', '毕业论文'),
    card('T-c', 'done', '2026-12-25T10:20:00+08:00', '毕业论文')
  ]);
  n.check();
  ok('退回后不弹', sent.length === 2);
  ok('退回后已重新武装', n.getState().projects['毕业论文'].notified === false);
  writeBoard([
    card('T-a', 'done', '2026-12-25T11:00:00+08:00', '毕业论文'),
    card('T-b', 'done', '2026-12-25T10:05:00+08:00', '毕业论文'),
    card('T-c', 'done', '2026-12-25T10:20:00+08:00', '毕业论文')
  ]);
  n.check();
  ok('退回重验收后再弹一次', sent.length === 3);

  // ⑧ done 但没有 verified_at 不算完成；补上 verified_at 才弹
  writeBoard([card('P1', 'done', '', '单卡项目')]);
  n.check();
  ok('done 但未验收不弹', sent.length === 3);
  writeBoard([card('P1', 'done', '2026-12-25T12:00:00+08:00', '单卡项目')]);
  n.check();
  ok('单卡项目验收后才弹（项目完成定义：≥1 张卡全部验收）', sent.length === 4 && sent[3].body === '项目「单卡项目」全部 1 张卡已验收');

  // ⑨ 全部 done 但缺一张 verified_at → 不弹；verified_at 有值但 state 非 done → 不弹
  writeBoard([
    card('Q1', 'done', '2026-12-25T12:00:00+08:00', 'Q'),
    card('Q2', 'done', '', 'Q')
  ]);
  n.check();
  ok('全 done 但有一张无 verified_at 不弹', sent.length === 4);
  writeBoard([
    card('Q1', 'done', '2026-12-25T12:00:00+08:00', 'Q'),
    card('Q2', 'doing', '2026-12-25T12:00:00+08:00', 'Q')
  ]);
  n.check();
  ok('有 verified_at 但 state 非 done 不弹', sent.length === 4);

  // ⑩ 看板 JSON 损坏 → 不崩溃、保留状态、不解雇已通知
  writeBoard([
    card('T-a', 'done', '2026-12-25T11:00:00+08:00', '毕业论文'),
    card('T-b', 'done', '2026-12-25T10:05:00+08:00', '毕业论文'),
    card('T-c', 'done', '2026-12-25T10:20:00+08:00', '毕业论文')
  ]);
  n.check();
  ok('同签名（已通知过的完成状态）不重复弹', sent.length === 4, 'sent=' + sent.length);
  const before = sent.length;
  fs.writeFileSync(board, '{坏掉的 json', 'utf8');
  let crashed = false;
  try { n.check(); } catch (e) { crashed = true; }
  ok('损坏的看板 JSON 不崩溃', crashed === false && sent.length === before);
  fs.unlinkSync(board);
  crashed = false;
  try { n.check(); } catch (e) { crashed = true; }
  ok('看板不存在不崩溃', crashed === false && sent.length === before);
  writeBoard([]);
  crashed = false;
  try { n.check(); } catch (e) { crashed = true; }
  ok('空看板不崩溃不弹', crashed === false && sent.length === before);

  // ⑪ notify 返回 false → 回滚为未通知，下轮重试
  let failNext = true;
  const retrySent = [];
  const dir2 = path.join(dir, 'retry');
  fs.mkdirSync(dir2, { recursive: true });
  const b2 = path.join(dir2, '看板.json'), s2 = path.join(dir2, '状态.json');
  fs.writeFileSync(b2, JSON.stringify({ tasks: [card('R1', 'done', '2026-12-25T13:00:00+08:00', 'R')] }), 'utf8');
  const nr = pn.createProjectNotifier({
    boardFile: b2, stateFile: s2,
    notify: function (ev) { retrySent.push(ev); if (failNext) { failNext = false; return false; } return true; }
  });
  nr.check();
  ok('发送失败时状态回滚待重试', retrySent.length === 1 && nr.getState().projects['R'].notified === false);
  nr.check();
  ok('下轮重试成功只弹一次', retrySent.length === 2 && nr.getState().projects['R'].notified === true);
  nr.check();
  ok('重试成功后不再弹', retrySent.length === 2);
  nr.stop();
  n.stop();

  // ⑫ 真实监听：fs.watch + 轮询兜底（临时目录）
  const dir3 = path.join(dir, 'watch');
  fs.mkdirSync(dir3, { recursive: true });
  const b3 = path.join(dir3, '看板.json'), s3 = path.join(dir3, '状态.json');
  fs.writeFileSync(b3, JSON.stringify({ tasks: [card('W1', 'doing', '', 'W项目')] }), 'utf8');
  const wSent = [];
  const nw = pn.createProjectNotifier({
    boardFile: b3, stateFile: s3, debounceMs: 60, pollMs: 300,
    notify: function (ev) { wSent.push(ev); return true; }
  });
  nw.start();
  await sleep(200);
  fs.writeFileSync(b3, JSON.stringify({ tasks: [card('W1', 'done', '2026-12-25T14:00:00+08:00', 'W项目')] }), 'utf8');
  await sleep(1200);
  ok('监听文件变化自动触发一次', wSent.length === 1, JSON.stringify(wSent));
  fs.writeFileSync(b3, JSON.stringify({ tasks: [card('W1', 'done', '2026-12-25T14:00:00+08:00', 'W项目'), card('W2', 'todo', '', 'W项目')] }), 'utf8');
  await sleep(900);
  ok('加卡后不弹', wSent.length === 1);
  fs.writeFileSync(b3, JSON.stringify({ tasks: [card('W1', 'done', '2026-12-25T14:00:00+08:00', 'W项目'), card('W2', 'done', '2026-12-25T14:10:00+08:00', 'W项目')] }), 'utf8');
  await sleep(1200);
  ok('监听下加卡重完成再弹一次', wSent.length === 2, JSON.stringify(wSent));
  nw.stop();

  console.log('全部 ' + passCount + ' 项通过');
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
})().catch(function (e) {
  console.error(e && e.stack || String(e));
  process.exit(1);
});
