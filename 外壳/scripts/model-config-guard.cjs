'use strict';
// 模型配置守卫：只读校验 + 保留上一份已验证快照。不会擅自修改 provider 配置。
const fs = require('node:fs');
const path = require('node:path');
const SHELL = path.resolve(__dirname, '..');
const ROOT = path.resolve(SHELL, '..');
const DEFAULTS = Object.freeze({
  modelId: 'qwen4-35b-a3b-ud-iq4_xs',
localScenes: [],
  retiredModels: ['qwen4-35b-a3b-compact', 'qwen4-35b-a3b-ud-iq3_xs'],
});
function defaults() {
  return {
    patchFile: process.env.DSH_MODEL_PATCH || path.join(ROOT, '引擎数据', '.dsh', 'profiles', 'web', 'cordis.patch.yml'),
    routingFile: process.env.DSH_MODEL_ROUTING || path.join(SHELL, 'scenes', 'model-routing.json'),
    snapshotDir: process.env.DSH_MODEL_SNAPSHOT_DIR || path.join(SHELL, 'data', 'model-config-snapshots', 'latest-valid'),
    ...DEFAULTS,
  };
}
function esc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function yamlBlock(text, id) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp('^-\\s+id:\\s*' + esc(id) + '\\s*$').test(l));
  if (start < 0) return '';
  let end = start + 1;
  while (end < lines.length && !/^-\s/.test(lines[end])) end++;
  return lines.slice(start, end).map((l) => l.replace(/\s+#.*$/, '')).filter((l) => !/^\s*#/.test(l)).join('\n');
}
// 取某个 YAML 键下面更深缩进的子块（例如 llm-pi-ai 插件里的 providers.local）。
function childBlock(text, key) {
  const lines = String(text).split(/\r?\n/);
  const idx = lines.findIndex((l) => new RegExp('^(\\s+)' + esc(key) + ':\\s*$').test(l));
  if (idx < 0) return '';
  const indent = lines[idx].match(/^(\s+)/)[1].length;
  const out = [lines[idx]];
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && (l.match(/^(\s*)/)[1].length <= indent)) break;
    out.push(l);
  }
  return out.join('\n');
}
function validate(opts) {
  const o = { ...defaults(), ...(opts || {}) };
  const errors = [], warnings = [];
  let patch = '', routing = null;
  try { patch = fs.readFileSync(o.patchFile, 'utf8').replace(/^\uFEFF/, ''); }
  catch (e) { errors.push('读不到模型配置：' + ((e && e.code) || e)); }
  try { routing = JSON.parse(fs.readFileSync(o.routingFile, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { errors.push('读不到或无法解析模型路由：' + ((e && e.message) || e)); }

  if (patch) {
    const plugin = yamlBlock(patch, 'llm-pi-ai');
    const local = plugin ? childBlock(childBlock(plugin, 'providers'), 'local') : '';
    if (!plugin) errors.push('缺少 llm-pi-ai 模型提供方插件配置');
    else if (!local) errors.push('llm-pi-ai.providers 缺少 local 提供方配置');
    else {
      if (!new RegExp('^\\s*-\\s+id:\\s*' + esc(o.modelId) + '\\s*$', 'm').test(local)) {
        errors.push('local 模型目录缺少 ' + o.modelId);
      }
      for (const old of o.retiredModels) if (local.includes(old)) errors.push('local 目录仍含已下线模型：' + old);
      const need = [
        [/thinkingFormat:\s*chat-template/m, '缺少 thinkingFormat: chat-template'],
        [/enable_thinking:\s*\r?\n\s*\$var:\s*thinking\.enabled/m, '思考开关没有绑定 thinking.enabled'],
        [/preserve_thinking:\s*false\s*$/m, 'preserve_thinking 必须为 false'],
        [/reasoning_effort:\s*\r?\n\s*\$var:\s*thinking\.effort/m, 'reasoning_effort 没有绑定 thinking.effort'],
        [/omitWhenOff:\s*true\s*$/m, 'reasoning_effort 缺少 omitWhenOff: true'],
      ];
      for (const [re, msg] of need) if (!re.test(local)) errors.push('本地模型思考模板：' + msg);
    }
    const compact = yamlBlock(patch, 'compaction-basic');
    if (!compact) errors.push('缺少 compaction-basic 配置（原生自动压缩可能被重新启用）');
    else {
      if (!/^\s+auto:\s*false\s*$/m.test(compact)) errors.push('compaction-basic.auto 被改掉了：必须显式保持 false');
      if (/^\s+auto:\s*true\s*$/m.test(compact)) errors.push('compaction-basic.auto 为 true，会与 billion-context 冲突');
    }
  }

  if (routing) {
    if (!routing.default || !routing.default.provider || !routing.default.model) errors.push('路由 default 缺少 provider/model');
    const allowed = new Set(['off', 'low', 'high', 'max']);
    const checkSel = (label, sel) => {
      if (!sel || !sel.provider || !sel.model) { errors.push(label + ' 缺少 provider/model'); return; }
      if (sel.reasoningEffort && !allowed.has(String(sel.reasoningEffort))) errors.push(label + ' reasoningEffort 非法：' + sel.reasoningEffort);
      if (o.retiredModels.includes(String(sel.model))) errors.push(label + ' 仍指向已下线模型：' + sel.model);
    };
    checkSel('default', routing.default);
    const scenes = routing.scenes && typeof routing.scenes === 'object' ? routing.scenes : {};
    for (const [name, sel] of Object.entries(scenes)) checkSel('场景「' + name + '」', sel);
    for (const name of o.localScenes) {
      const sel = scenes[name];
      if (!sel || sel.provider !== 'local' || sel.model !== o.modelId) errors.push('场景「' + name + '」必须指向 local/' + o.modelId);
    }
  }
  return {
    ok: errors.length === 0, errors, warnings,
    summary: { modelId: o.modelId, localScenes: o.localScenes.slice(), checkedAt: new Date().toISOString(), patchFile: o.patchFile, routingFile: o.routingFile },
  };
}
function copyVerified(o) {
  const dir = path.join(o.snapshotDir);
  const metaFile = path.join(dir, 'meta.json');
  const a = fs.readFileSync(o.patchFile), b = fs.readFileSync(o.routingFile);
  let same = false;
  try { same = fs.readFileSync(path.join(dir, 'cordis.patch.yml')).equals(a) && fs.readFileSync(path.join(dir, 'model-routing.json')).equals(b); } catch (e) { /* first snapshot */ }
  if (!same) {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), a);
    fs.writeFileSync(path.join(dir, 'model-routing.json'), b);
    fs.writeFileSync(metaFile, JSON.stringify({ savedAt: new Date().toISOString(), stamp, sources: { patch: o.patchFile, routing: o.routingFile } }, null, 2) + '\n', 'utf8');
  }
  return { dir, changed: !same };
}
function snapshotValid(opts) {
  const o = { ...defaults(), ...(opts || {}) };
  const r = validate(o);
  if (!r.ok) return { ok: false, saved: false, errors: r.errors, snapshotDir: o.snapshotDir };
  try { const s = copyVerified(o); return { ok: true, saved: true, changed: s.changed, snapshotDir: s.dir, errors: [] }; }
  catch (e) { return { ok: false, saved: false, errors: ['写配置快照失败：' + ((e && e.message) || e)], snapshotDir: o.snapshotDir }; }
}
function restoreLastGood(opts) {
  const o = { ...defaults(), ...(opts || {}) };
  const snapPatch = path.join(o.snapshotDir, 'cordis.patch.yml');
  const snapRouting = path.join(o.snapshotDir, 'model-routing.json');
  if (!fs.existsSync(snapPatch) || !fs.existsSync(snapRouting)) return { ok: false, err: '还没有已验证快照：' + o.snapshotDir };
  // 先用快照自身跑守卫，避免把坏快照恢复回去。
  const check = validate({ ...o, patchFile: snapPatch, routingFile: snapRouting });
  if (!check.ok) return { ok: false, err: '快照未通过校验：' + check.errors.join('；') };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const saved = [];
  for (const [src, target, name] of [[snapPatch, o.patchFile, 'cordis.patch.yml'], [snapRouting, o.routingFile, 'model-routing.json']]) {
    try { if (fs.existsSync(target)) { const before = target + '.before-restore-' + stamp; fs.copyFileSync(target, before); saved.push(before); } fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(src, target); }
    catch (e) { return { ok: false, err: '恢复 ' + name + ' 失败：' + ((e && e.message) || e), saved }; }
  }
  return { ok: true, snapshotDir: o.snapshotDir, saved };
}
function watch(onChange, opts) {
  const o = { ...defaults(), ...(opts || {}) };
  const state = { ok: false, errors: [], snapshotDir: o.snapshotDir, checkedAt: '' };
  let lastKey = '';
  const check = (reason) => {
    const r = validate(o);
    let saved = null;
    if (r.ok) saved = snapshotValid(o);
    state.ok = r.ok && !!saved.ok; state.errors = r.errors.concat(saved && saved.errors || []); state.checkedAt = new Date().toISOString();
    const key = state.ok ? state.checkedAt.slice(0, 16) : JSON.stringify(state.errors);
    if (reason === 'change' || key !== lastKey) {
      lastKey = key;
      try { if (typeof onChange === 'function') onChange({ ...state, snapshotDir: o.snapshotDir, changed: reason === 'change' }); } catch (e) { /* ignore */ }
    }
    return state;
  };
  check('startup');
  const changed = () => { clearTimeout(t); t = setTimeout(() => check('change'), 300); };
  let t = null;
  try { fs.watchFile(o.patchFile, { interval: 1500, persistent: false }, changed); } catch (e) { /* ignore */ }
  try { fs.watchFile(o.routingFile, { interval: 1500, persistent: false }, changed); } catch (e) { /* ignore */ }
  return { check, state, stop() { clearTimeout(t); try { fs.unwatchFile(o.patchFile, changed); fs.unwatchFile(o.routingFile, changed); } catch (e) { /* ignore */ } } };
}
function format(r) { return r.ok ? '✓ 模型配置正常：' + r.summary.modelId : '✗ 模型配置检查未通过：\n- ' + r.errors.join('\n- '); }
if (require.main === module) {
  const arg = process.argv[2] || '--check';
  if (arg === '--restore') { const r = restoreLastGood(); console.log(r.ok ? '✓ 已从最近验证快照恢复；请重启工作台。原文件备份：' + (r.saved || []).join('、') : '✗ ' + r.err); process.exitCode = r.ok ? 0 : 1; }
  else if (arg === '--snapshot') { const r = snapshotValid(); console.log(r.ok ? (r.changed ? '✓ 已更新已验证快照：' : '✓ 配置未变，快照已是最新：') + r.snapshotDir : '✗ ' + r.errors.join('；')); process.exitCode = r.ok ? 0 : 1; }
  else { const r = validate(); console.log(format(r)); console.log('已验证快照目录：' + defaults().snapshotDir); process.exitCode = r.ok ? 0 : 1; }
}
module.exports = { DEFAULTS, defaults, yamlBlock, validate, snapshotValid, restoreLastGood, watch, format };
