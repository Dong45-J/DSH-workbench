/* model-health.js —— 顶栏本地模型状态（配置守卫 + 本次场景路由结果）。只展示主进程给的事实，不自己探测/猜测。 */
(function () {
  'use strict';
  let guardState = null;
  let routeInfo = null;

  function deriveView(g, info) {
    const lines = [];
    if (!g) {
      return { cls: 'warn', label: '模型检查中…', title: '等待主进程返回模型配置检查结果', lines: [{ cls: 'mh-dim', text: '模型配置检查中…' }] };
    }
    if (!g.ok) {
      lines.push({ cls: 'mh-err', text: '✗ 模型配置校验未通过' });
      (g.errors || []).forEach(e => lines.push({ cls: 'mh-err', text: '· ' + e }));
      if (g.restoreError) lines.push({ cls: 'mh-err', text: '自动回滚失败：' + g.restoreError });
      lines.push({ cls: 'mh-dim', text: '检查时间：' + (g.checkedAt || '未知') });
      return { cls: 'err', label: '模型配置 · 异常', title: '本地模型配置异常，点击查看详情', lines };
    }
    if (g.restored) {
      lines.push({ cls: 'mh-warn', text: '↩ 刚才的配置未通过校验，已自动恢复最近一次有效配置。' });
      if (g.restoredAt) lines.push({ cls: 'mh-dim', text: '回滚时间：' + g.restoredAt });
      if (g.initialErrors && g.initialErrors.length) lines.push({ cls: 'mh-dim', text: '当时发现：' + g.initialErrors.join('；') });
    } else {
      lines.push({ cls: 'mh-ok', text: '✓ 模型配置校验通过，已验证快照已保存。' });
    }
    if (info && info.mode === 'manual') {
      lines.push({ cls: 'mh-dim', text: '模型跟随每个会话里你自己的选择；切换场景或重开场景都不会自动改写。' });
      return { cls: g.restored ? 'warn' : 'ok', label: g.restored ? '模型配置 · 已回滚' : '模型 · 跟随会话选择', title: '使用你在会话里选定的模型，点击查看配置检查结果', lines: lines };
    }
    if (info && info.pending) {
      lines.push({ cls: 'mh-warn', text: '正在为场景「' + (info.scene || info.sceneId || '') + '」确认模型路由，AI 面板会等结果再渲染…' });
      return { cls: 'warn', label: '模型路由 · 切换中…', title: '正在确认模型，点击查看详情', lines: lines };
    }
    if (info && info.timedOut) {
      const why = info.timeoutConfirmed
        ? '等待超过 32 秒仍没有收到切换回执'
        : '这次切换请求没有正常返回回执';
      lines.push({ cls: 'mh-warn', text: '场景「' + (info.scene || info.sceneId || '') + '」' + why + '；只表示尚未确认，后台可能仍在有限重试或有旧挂起调用，结果到了会自动刷新这里。配置校验已通过，当前会话显示的是最近一次已保存的选择。' });
      return { cls: 'warn', label: '模型路由 · 待确认', title: '尚未收到模型切换回执，点击查看详情', lines: lines };
    }
    const p = info && info.primary;
    let cls = g.restored ? 'warn' : 'ok';
    let label = g.restored ? '模型配置 · 已回滚' : '模型配置 · 正常';
    if (p) {
      const isLocal = p.provider === 'local';
      lines.push({ cls: p.status === 'ok' ? 'mh-ok' : (p.status === 'fallback' ? 'mh-warn' : 'mh-err'), text: '场景「' + (info.scene || p.scene || '') + '」本次路由：' + p.status });
      lines.push({ cls: '', text: '模型：' + p.provider + '/' + p.model + (p.reasoningEffort ? '  · 思考 ' + p.reasoningEffort : '') });
      lines.push({ cls: 'mh-dim', text: '来源：' + p.resolvedBy + ' · 尝试 ' + (p.attempts || 1) + ' 次' + (p.latencyMs != null ? ' · ' + p.latencyMs + ' ms' : '') });
      if (p.reason) lines.push({ cls: p.status === 'ok' ? 'mh-dim' : 'mh-err', text: '说明：' + p.reason });
      if (p.status && p.status !== 'ok') {
        if (p.status === 'fallback') { cls = 'warn'; label = isLocal ? '本地模型 · 已降级' : '模型路由 · 已降级'; }
        else { cls = 'err'; label = isLocal ? '本地模型 · 异常' : '模型路由 · 异常'; }
      } else if (!g.restored) {
        label = isLocal ? '本地模型 · 正常' : '云端模型 · 正常';
      }
    } else if (info && info.sceneId) {
      lines.push({ cls: 'mh-dim', text: '场景「' + info.scene + '」没有需要切换模型的 AI 面板。' });
    } else {
      lines.push({ cls: 'mh-dim', text: '配置目标：' + ((g.summary && g.summary.modelId) || '见路由配置') });
    }
    lines.push({ cls: 'mh-dim', text: '配置检查：' + (g.checkedAt || '未知') });
    if (g.snapshotDir) lines.push({ cls: 'mh-dim', text: '有效快照：' + g.snapshotDir });
    return { cls: cls, label: label, title: '本地模型状态（点击查看依据）', lines: lines };
  }

  function render() {
    const chip = document.getElementById('model-health-chip');
    const pop = document.getElementById('model-health-pop');
    if (!chip || !pop) return;
    const v = deriveView(guardState, routeInfo);
    chip.hidden = false;
    chip.className = 'model-health-chip ' + v.cls;
    chip.textContent = v.label;
    chip.title = v.title;
    chip.setAttribute('aria-expanded', pop.hidden ? 'false' : 'true');
    pop.textContent = '';
    v.lines.forEach(function (ln) { const d = document.createElement('div'); if (ln.cls) d.className = ln.cls; d.textContent = ln.text; pop.appendChild(d); });
  }

  function init() {
    const chip = document.getElementById('model-health-chip');
    const pop = document.getElementById('model-health-pop');
    if (!chip || !pop) return;
    chip.addEventListener('click', function (ev) { ev.stopPropagation(); pop.hidden = !pop.hidden; render(); });
    pop.addEventListener('click', function (ev) { ev.stopPropagation(); });
    document.addEventListener('click', function () { if (!pop.hidden) { pop.hidden = true; render(); } });
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && !pop.hidden) { pop.hidden = true; render(); } });
    const mg = window.app && window.app.modelGuard;
    if (mg) {
      if (mg.onUpdate) mg.onUpdate(function (st) { guardState = st; render(); });
      if (mg.get) Promise.resolve(mg.get()).then(function (st) { if (st) { guardState = st; render(); } }).catch(function () { /* 保持“检查中”，不假报正常 */ });
    }
    const rt = window.app && window.app.routing;
    if (rt && rt.onUpdate) rt.onUpdate(function (info) { if (info) { routeInfo = info; render(); } });
    render();
  }

  if (typeof window !== 'undefined') {
    window.ModelHealth = {
      deriveView: deriveView,
      setGuard: function (s) { guardState = s; render(); },
      beginRoute: function (sceneId, scene) { routeInfo = { pending: true, sceneId: sceneId, scene: scene }; render(); },
      routeTimeout: function (sceneId, scene, timeoutConfirmed) { routeInfo = { timedOut: true, sceneId: sceneId, scene: scene || sceneId, timeoutConfirmed: !!timeoutConfirmed }; render(); },
      applyRoute: function (info) { if (info) { routeInfo = info; render(); } }
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { deriveView: deriveView };
  if (typeof window !== 'undefined' && typeof document !== 'undefined') { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init(); }
})();
