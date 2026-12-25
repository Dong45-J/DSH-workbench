#!/usr/bin/env node
// 升级检查.mjs —— 工作台/引擎升级固定体检清单（2026-12-16 起用）
// 用法：<工作台>\外壳\node24\node.exe 工具\升级检查.mjs [--full]
// 只读体检，不改任何文件；--full 时会实际跑 pnpm install / 构建 / forge 测试（耗时几分钟）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');                 // 12-源码照搬
const ENGINE = path.join(ROOT, '引擎');
const SHELL = path.join(ROOT, '外壳');
const PROFILE = path.join(ROOT, '引擎数据', '.dsh', 'profiles', 'web');
const NODE24 = path.join(SHELL, 'node24', 'node.exe');
const FULL = process.argv.includes('--full');

let pass = 0, fail = 0, warn = 0;
const ok = (s) => { pass++; console.log('  [通过] ' + s); };
const bad = (s) => { fail++; console.log('  [失败] ' + s); };
const wr = (s) => { warn++; console.log('  [注意] ' + s); };

function run(file, args, cwd) {
  try {
    const r = spawnSync(file, args, { cwd: cwd || ROOT, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), error: r.error };
  } catch (e) { return { code: -1, out: '', err: '', error: e }; }
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; } }
function tailText(p, maxLines) {
  try { const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/); return lines.slice(-maxLines).join('\n'); } catch (e) { return ''; }
}

console.log('=== 工作台升级检查 ' + new Date().toLocaleString('zh-CN') + ' ===');

// 1) 版本
console.log('\n一、版本');
if (fs.existsSync(NODE24)) { const r = run(NODE24, ['--version']); r.code === 0 ? ok('node24: ' + r.out) : bad('node24 跑不起来: ' + (r.err || r.error)); }
else wr('没有 外壳\node24\node.exe（旧版外壳可能用别的 node）');
const git = run('git', ['describe', '--tags', '--always', '--dirty'], ENGINE);
if (git.code === 0) ok('引擎 git: ' + git.out.split('\n')[0]); else wr('引擎目录不是 git 仓库或 git 不在 PATH');
const engPkg = readJson(path.join(ENGINE, 'package.json'));
if (engPkg) ok('引擎版本: ' + engPkg.version); else bad('读不到 引擎\package.json');
const pnpmBin = path.join(ENGINE, 'node_modules', '.bin', 'pnpm.cmd');
if (fs.existsSync(pnpmBin)) ok('pnpm: ' + path.join('引擎', 'node_modules', '.bin', 'pnpm.cmd')); else wr('引擎下没有 pnpm.cmd（先 pnpm install）');

// 2) 关键补丁是否还在（升级覆盖源码后最容易丢）
console.log('\n二、关键补丁在位（升级/合并后必查）');
const patches = [
  [path.join(ENGINE, 'packages', 'experimental', 'forge-github', 'src', 'gh.ts'), /replace\(\/\[\\r\\n\]\+\/g, ' '\)/, 'gh.ts: GraphQL query 换行压空格（代码评审 Windows 修复）'],
  [path.join(ENGINE, 'packages', 'experimental', 'forge-github', 'lib', 'index.js'), /replace\(\/\[\\r\\n\]\+\/g, " "\)/, 'forge-github/lib/index.js: 已重打包带上修复'],
  [path.join(SHELL, 'main.js'), /if \(await probe\(\) && harnessToken\)/, 'main.js: 引擎就绪判断带 harnessToken（0.3.0 启动竞态修复）'],
  [path.join(SHELL, 'main.js'), /injectNoiseState/, 'main.js: wv:inject 降噪（15 秒节流 + diag 去重）'],
  [path.join(SHELL, 'main.js'), /webview 首帧/, 'main.js: 启动打点 webview 首帧'],
  [path.join(SHELL, 'renderer', 'renderers.js'), /onHarnessReady/, 'renderers.js: 引擎慢时自动重载面板（P0-1）'],
  [path.join(SHELL, 'preload.js'), /removeListener\('harness:ready'/, 'preload.js: onHarnessReady 可退订'],
  [path.join(ROOT, '启动.vbs'), /env\.Remove "ELECTRON_RUN_AS_NODE"/, '启动.vbs: 删掉 ELECTRON_RUN_AS_NODE'],
  [path.join(ROOT, '启动.vbs'), /Programs\\glab/, '启动.vbs: 补 glab / gh 的 PATH'],
  [path.join(PROFILE, 'cordis.patch.yml'), /id: ui-cua/, 'profile cordis.patch.yml: 停用 ui-cua（P0-2）'],
  [path.join(PROFILE, 'cordis.patch.yml'), /id: experimental-inspector/, 'profile cordis.patch.yml: 停用 experimental-inspector（P0-2）'],
  [path.join(PROFILE, 'cordis.patch.yml'), /id: llm-deepseek/, 'profile cordis.patch.yml: 停用残留 API key 的 llm-deepseek（P0-2）'],
];
for (const [file, re, label] of patches) {
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { txt = ''; }
  if (txt && re.test(txt)) ok(label); else bad(label + ' —— 没找到（' + file + '）');
}

// 3) 插件 engines 兼容
console.log('\n三、插件 engines 兼容（对照引擎 ' + (engPkg ? engPkg.version : '?') + '）');
let semver = null;
try { semver = createRequire(path.join(ENGINE, 'package.json'))('semver'); } catch (e) { warn++; console.log('  [注意] 引擎 node_modules 里没有 semver，跳过范围判断，只列版本'); }
const profPkg = readJson(path.join(PROFILE, 'package.json'));
if (profPkg && profPkg.dependencies) {
  for (const [name, range] of Object.entries(profPkg.dependencies)) {
    const pj = readJson(path.join(PROFILE, 'node_modules', name, 'package.json'));
    if (!pj) { wr('插件 ' + name + ' 没装到 profile\node_modules'); continue; }
    const want = pj.engines && pj.engines.dsh;
    const declared = pj.version === range || range.startsWith('link:') || range.startsWith('github:') ? '' : '（声明 ' + range + '）';
    if (want && semver && engPkg) {
      const fits = semver.satisfies(engPkg.version, want, { includePrerelease: true });
      if (fits) ok(name + '@' + pj.version + ' engines.dsh=' + want + ' ' + declared); else bad(name + '@' + pj.version + ' 要求 engines.dsh=' + want + '，当前引擎 ' + engPkg.version + ' 不满足 ' + declared);
    } else if (want) wr(name + '@' + pj.version + ' engines.dsh=' + want + ' ' + declared);
    else wr(name + '@' + pj.version + ' 没声明 engines.dsh ' + declared);
  }
} else bad('读不到 profile 的 package.json');

// 4) server.log 关键字
console.log('\n四、server.log 关键字（最后 1200 行）');
const logPath = path.join(SHELL, 'server.log');
let logText = tailText(logPath, 1200);
try {
  // 只看本次启动后的日志（server.log 一直追加，旧启动的 401/未激活记录会残留）
  const allLines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
  let start = -1;
  for (let i = allLines.length - 1; i >= 0; i--) { if (/^\[boot\] direct/.test(allLines[i])) { start = i; break; } }
  if (start >= 0) logText = allLines.slice(start).join('\n');
} catch (e) { console.error("[降级] 工具/升级检查.mjs:99：" + ((e && e.message) || e)) }
if (!logText) wr('没有 server.log');
else {
  const badPat = [
    [/did not activate/, '有条目没激活（did not activate）'],
    [/HTTP 401/, '有 401（多半是残留 API key）'],
    [/startServer failed/, '引擎启动失败'],
    [/wv:inject\] js 失败/, '注入脚本执行失败'],
    [/\[out\]\s*\[host\]/i, '（提示）host 段日志'],
    [/\[route\].*(failed|失败|no-engine-page)/, '有场景路由失败'],
  ];
  for (const [re, label] of badPat) { if (re.test(logText)) bad(label); else ok('无：' + label); }
  const ready = logText.match(/engine ready in ([0-9.]+)s/g);
  if (ready) ok('最近就绪耗时: ' + ready.slice(-3).join(' / ')); else wr('日志里没看到 engine ready in');
}

// 5) 场景路由冒烟 + 关键文件
console.log('\n五、7 场景路由（看最近日志有没有 ok 记录）');
const sceneNames = [
  ['command', '命令'], ['pc-cleanup', '本地电脑'], ['self-review', '自我复盘'],
  ['bilibili', 'B站'], ['video', '剪辑'], ['paper-writing', '论文写作'],
];
for (const [id, label] of sceneNames) {
  const jp = path.join(SHELL, 'scenarios', id + '.json');
  if (!fs.existsSync(jp)) { bad('缺场景配置: ' + id + '.json'); continue; }
  const re = new RegExp('\\[route\\]\\s*' + label + '[^\\n]*ok');
  if (re.test(logText)) ok('场景 ' + label + ' 路由 ok');
  else wr('场景 ' + label + ' 最近日志没有路由 ok 记录（本轮没切到也算正常）');
}
for (const f of ['启动.vbs', '外壳\\main.js', '外壳\\preload.js', '外壳\\renderer\\renderers.js']) {
  fs.existsSync(path.join(ROOT, f)) ? ok('文件在: ' + f) : bad('缺文件: ' + f);
}

// 6) 重型步骤（打印命令，--full 才实际跑）
console.log('\n六、升级时重型步骤');
const heavy = [
  ['pnpm install（引擎依赖）', [pnpmBin, 'install'], ENGINE],
  ['pnpm build（引擎构建）', [pnpmBin, 'run', 'build'], ENGINE],
  ['forge-github 单包重打包（改了 gh.ts 后）', [path.join(ENGINE, 'node_modules', '.bin', 'tsdown.cmd'), '--config', 'tsdown.single.config.mjs'], path.join(ENGINE, 'packages', 'experimental', 'forge-github')],
  ['forge-github 测试', [NODE24, path.join(ENGINE, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'packages/experimental/forge-github/tests'], ENGINE],
  ['5 个第三方插件升级兼容版', [pnpmBin, 'install'], PROFILE],
];
for (const [label, cmd, cwd] of heavy) console.log('  · ' + label + '\n    cd "' + cwd + '"\n    ' + cmd.map((x) => /\s/.test(x) ? '"' + x + '"' : x).join(' '));
if (FULL) {
  console.log('\n（--full）实际执行重型步骤...');
  for (const [label, cmd, cwd] of heavy) {
    console.log('  > ' + label);
    const r = run(cmd[0], cmd.slice(1), cwd);
    if (r.code === 0) ok(label + ' 成功'); else bad(label + ' 失败: ' + (r.err || r.out).slice(-400));
  }
} else console.log('  （未实际执行；要全跑就加 --full）');

console.log('\n=== 结果：通过 ' + pass + ' / 失败 ' + fail + ' / 注意 ' + warn + ' ===');
process.exit(fail ? 1 : 0);
