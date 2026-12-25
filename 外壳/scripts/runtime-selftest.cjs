'use strict';
// 无需启动 Electron 的自检：node scripts/runtime-selftest.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { redactSecrets, classifyChildResult, classifyRouteError } = require('./runtime-utils.cjs');
const guard = require('./model-config-guard.cjs');
const { deriveView } = require('../renderer/model-health.js');
let passed = 0;
function ok(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }

ok('日志打码：查询参数、Bearer、JSON 字段都不留原值', () => {
  const secret = 'unit_test_secret_token_0123456789';
  const out = redactSecrets('[token] captured: ' + secret + '\nws://127.0.0.1:3083/?token=' + secret + ' Authorization: Bearer ' + secret + ' {"token":"' + secret + '","apiKey":"' + secret + '"}');
  assert.equal(out.includes(secret), false);
  assert.equal((out.match(/\[redacted\]/g) || []).length >= 5, true);
  assert.equal(redactSecrets('普通一行 [route] 命令 → ok').includes('命令'), true);
});
ok('子进程：仅 stderr 提示但退出 0 不算失败', () => {
  const r = classifyChildResult(0, null, '{"acts":[]}', '生命周期标记已写');
  assert.equal(r.ok, true); assert.equal(r.kind, 'ok-with-notice'); assert.deepEqual(r.notices, ['生命周期标记已写']);
});
ok('子进程：非零退出才算失败，能区分超时', () => {
  const r = classifyChildResult(2, null, '', '真正的错误'); assert.equal(r.ok, false); assert.equal(r.kind, 'error'); assert.equal(r.code, 2);
  const t = classifyChildResult(null, 'SIGTERM', '', '', true); assert.equal(t.ok, false); assert.equal(t.kind, 'timeout');
});
ok('路由错误分类', () => {
  assert.equal(classifyRouteError('unauthorized'), 'auth'); assert.equal(classifyRouteError('HTTP 401'), 'auth');
  assert.equal(classifyRouteError('调用失败：Failed to fetch'), 'transient'); assert.equal(classifyRouteError('HTTP 503'), 'transient');
  assert.equal(classifyRouteError('MODEL_NOT_FOUND / 没有这个模型'), 'other');
});
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-selftest-'));
try {
  const d = guard.defaults();
  const patch = path.join(tmp, 'cordis.patch.yml'), routing = path.join(tmp, 'model-routing.json'), snap = path.join(tmp, 'latest-valid');
  const originalPatch = fs.readFileSync(d.patchFile), originalRouting = fs.readFileSync(d.routingFile);
  fs.copyFileSync(d.patchFile, patch); fs.copyFileSync(d.routingFile, routing);
  const opts = { patchFile: patch, routingFile: routing, snapshotDir: snap };
  ok('当前真实配置副本通过校验', () => assert.equal(guard.validate(opts).ok, true));
  ok('首次快照保存完整字节', () => { assert.equal(guard.snapshotValid(opts).ok, true); assert.deepEqual(fs.readFileSync(path.join(snap, 'cordis.patch.yml')), originalPatch); assert.deepEqual(fs.readFileSync(path.join(snap, 'model-routing.json')), originalRouting); });
  ok('路由被改回旧模型 → 拒绝并指出问题', () => {
    const j = JSON.parse(originalRouting.toString('utf8')); const k = Object.keys(j.scenes || {})[0]; if (!k) throw new Error('测试前提：路由需有至少一个场景');
    j.scenes[k].model = 'qwen4-35b-a3b-compact'; fs.writeFileSync(routing, JSON.stringify(j));
    const r = guard.validate(opts); assert.equal(r.ok, false); assert.equal(r.errors.some(e => e.includes('已下线模型')), true);
  });
  ok('坏路由自动回滚 + 保留坏文件备份', () => {
    const before = fs.readdirSync(tmp).filter(n => n.startsWith('model-routing.json.before-restore-'));
    const rr = guard.restoreLastGood(opts); assert.equal(rr.ok, true); assert.deepEqual(fs.readFileSync(routing), originalRouting);
    const after = fs.readdirSync(tmp).filter(n => n.startsWith('model-routing.json.before-restore-')); assert.equal(after.length, before.length + 1);
  });
  ok('原生自动压缩被改回 true → 拒绝并自动回滚', () => {
    fs.writeFileSync(patch, originalPatch.toString('utf8').replace(/(\n\s+auto:\s*)false/, '$1true'));
    const r = guard.validate(opts); assert.equal(r.ok, false); assert.equal(r.errors.some(e => e.includes('compaction-basic.auto')), true);
    assert.equal(guard.restoreLastGood(opts).ok, true); assert.deepEqual(fs.readFileSync(patch), originalPatch);
  });
  ok('目标模型被改名 → 拒绝且快照仍保持原版', () => {
    const changed = originalPatch.toString('utf8').replace('- id: qwen4-35b-a3b-ud-iq4_xs', '- id: qwen4-35b-a3b-ud-iq4_wrong');
    assert.notEqual(changed, originalPatch.toString('utf8')); fs.writeFileSync(patch, changed);
    assert.equal(guard.validate(opts).ok, false); assert.equal(guard.snapshotValid(opts).ok, false); assert.deepEqual(fs.readFileSync(path.join(snap, 'cordis.patch.yml')), originalPatch);
  });
  ok('损坏的 JSON 不会覆盖旧快照', () => { fs.writeFileSync(routing, '{broken'); assert.equal(guard.validate(opts).ok, false); assert.equal(guard.snapshotValid(opts).ok, false); assert.equal(guard.restoreLastGood(opts).ok, true); assert.deepEqual(fs.readFileSync(path.join(snap, 'model-routing.json')), originalRouting); });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
ok('顶栏状态：配置异常/回滚/路由失败都有明确文案', () => {
  const bad = deriveView({ ok: false, errors: ['旧模型仍在'], checkedAt: 't' }, null); assert.equal(bad.cls, 'err'); assert.equal(bad.label, '模型配置 · 异常');
  const fixed = deriveView({ ok: true, restored: true, checkedAt: 't', initialErrors: ['旧模型仍在'] }, { scene: '命令', sceneId: 'command', primary: { provider: 'local', model: 'm', status: 'ok', resolvedBy: 'L1', attempts: 1 } });
  assert.equal(fixed.cls, 'warn'); assert.equal(fixed.label, '模型配置 · 已回滚');
  const failed = deriveView({ ok: true, checkedAt: 't' }, { scene: '命令', sceneId: 'command', primary: { provider: 'local', model: 'm', status: 'failed', resolvedBy: 'L1', reason: 'network: timeout', attempts: 3 } });
  assert.equal(failed.cls, 'err'); assert.equal(failed.label, '本地模型 · 异常'); assert.equal(failed.lines.some(l => l.text.includes('network: timeout')), true);
  const pending = deriveView({ ok: true, checkedAt: 't' }, { pending: true, scene: '命令', sceneId: 'command' }); assert.equal(pending.label, '模型路由 · 切换中…');
});
console.log('\nSELFTEST OK — ' + passed + ' 项通过');
