'use strict';
// 宿主日志/子进程/模型路由共用的小工具：不依赖 Electron，方便单测。
function redactSecrets(input) {
  let s = String(input == null ? '' : input);
  s = s.replace(/(\[token\]\s*captured\s*[:：]?\s*)[^\s"'<>]+/gi, '$1[redacted]');
  s = s.replace(/([?&](?:token|access_token|api[_-]?key|key|secret|password)=)[^&\s"'<>]+/gi, '$1[redacted]');
  s = s.replace(/(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
  s = s.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]');
  s = s.replace(/("?(?:token|apiKey|api_key|password|secret|authorization)"?\s*[:=]\s*"?)[^\s",}]+/gi, '$1[redacted]');
  return s;
}
// 子进程是否真的失败，以退出码/超时为准；stderr 里也可能只是“已做生命周期标记”之类的正常提示。
function classifyChildResult(code, signal, stdout, stderr, timedOut) {
  const out = String(stdout || ''), err = String(stderr || '').trim();
  if (timedOut) return { ok: false, kind: 'timeout', code: code == null ? -1 : code, detail: '超时', notices: err ? [err] : [] };
  if (code === 0) return { ok: true, kind: err ? 'ok-with-notice' : 'ok', code: 0, detail: '', notices: err ? [err] : [] };
  return { ok: false, kind: 'error', code: code == null ? -1 : code, signal: signal || '', detail: err || ('退出码 ' + code + '，没有 stderr'), notices: [] };
}
function classifyRouteError(err) {
  const s = String(err || '');
  if (/\bunauthorized\b|HTTP\s*401|\b401\b|未授权|未登录|登录.*(失效|过期)/i.test(s)) return 'auth';
  if (/Failed to fetch|network|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|timed?\s*out|超时|HTTP\s*(?:502|503|504)|no-engine-page/i.test(s)) return 'transient';
  return 'other';
}
module.exports = { redactSecrets, classifyChildResult, classifyRouteError };
