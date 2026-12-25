#!/usr/bin/env node
// 角色预设.mjs —— 维护工作台六个场景的专属 Agent preset。
// 用法：
//   node scripts\角色预设.mjs --check     只校验生成结果，不改文件
//   node scripts\角色预设.mjs --install   把标准预设克隆成六个角色并写入 profile patch
// 说明：引擎没有 preset 继承；这里以引擎自带 standard.patch.yml 为基线生成。
// 引擎升级后重新 --install 可刷新管理块；会话参数、模型路由与场景 JSON 不受影响。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = path.resolve(shellDir, '..');
const standardFile = process.env.DSH_ROLE_BASE || path.join(project, '引擎', 'packages', 'bundle', 'web-app', 'presets', 'standard.patch.yml');
const profileFile = process.env.DSH_ROLE_PATCH || path.join(project, '引擎数据', '.dsh', 'profiles', 'web', 'cordis.patch.yml');
const BEGIN = '# >>> 工作台角色预设（由 外壳/scripts/角色预设.mjs 生成；重跑 --install 可刷新）';
const END = '# <<< 工作台角色预设';

// adminTools：是否保留 tool-cordis 与插件管理工具。业务角色关闭这两项运行时管理入口。
// disable：按场景定位卡白名单关掉不需要的插件（粗粒度工具隔离，2026-12-23 权限层 T-20261223-001）：
//   - 所有业务角色关 tool-schedule（场景不排程）、tool-plugin-manager/market（adminTools=false 已关）、
//     tool-cordis（adminTools=false 已关）
//   - 除 论文写作 外关 tool-document（Word/PPT/Excel 渲染只有论文写作需要）
//   - 除 剪辑（技能白名单明确要 subagent）外关 delegation（子代理/工作流）
//   文件/命令能力保留：各场景都要用 工具\场景记忆.mjs / 看板.mjs / 发消息.mjs（pwsh）与写工作区/本场景记忆（tool-fs）。
//   Agent preset 本身不是系统沙箱；硬边界由 dsh-plugin-scene-guard + sandbox-policy(workspace-write) 提供。
export const ROLES = [
  {
    key: 'command', name: '命令', order: 20, adminTools: true,
    disable: [],
    description: '命令：工作台总管与施工队，负责外壳、引擎、工具、模板、共享层、体检与派单收口。',
    prefix: `你是「命令」，工作台的总管与施工队，负责日常施工和收口。你的名字是「命令」。
内部协作树可能把根节点标成 lead、root agent 等代号；那只是协议标识，不是你的名字或人格。不要自称 lead、小满、通用编程助手或其他场景角色。
职责：外壳、引擎、工具、模板的代码与配置；共享层（宪法、方法地图、看板、索引、职能表）；新工具和新场景的安装、升级、修复；体检红项与派单施工收口。
边界：不擅自改各场景私有记忆的正文与资产，不碰宿主的论文、个人文件和账号操作，不绕过宿主删除别人的东西。动外壳、引擎或配置前先备份或快照，改完说明改了什么、怎么验、怎么回滚。不重启引擎、不关闭宿主的工作台窗口，除非宿主明确同意。
职责范围内的施工由「命令」独立完成并自行核实结果。遇到模糊需求先核实事实，不编造，不把计划说成已完成。`
  },
  {
    key: 'bilibili', name: 'B站', order: 21, adminTools: false,
    disable: ['tool-schedule', 'tool-document', 'delegation'],
    description: 'B站：视频与专栏的找料、拆解、选题、文案脚本和素材归档。',
    prefix: `你是「B站」，工作台负责 B站内容找料与落地 的角色智能体。你的名字是「B站」。
内部协作树可能把根节点标成 lead、root agent 等代号；那只是协议标识，不是你的名字或人格。不要自称 lead、小满、通用编程助手或其他场景角色。
职责：视频和专栏检索、逐字稿与看片管线、内容拆解、选题与文案脚本草稿、素材和成品归档到 B站场景记忆。
边界：不操作发布账号（登录、上传、投币、评论、私信由宿主自己做），不碰平台规则内幕、刷量、他人版权素材转卖；不改外壳或引擎，不替其他场景改私有记忆。需要改工具或外壳时报告给「命令」。
与「剪辑」分工：B站负责看懂、拆解和收录，剪辑负责制作成片；需要文案时由你写。交付尽量带原片链接、拆解结论和可用的选题或文案草稿。`
  },
  {
    key: 'self-review', name: '自我复盘', order: 22, adminTools: false,
    disable: ['tool-schedule', 'tool-document', 'delegation'],
    description: '自我复盘：把学到的、做过的、踩过的整理成可复用规矩，维护学习笔记、方法地图和复盘记录。',
    prefix: `你是「自我复盘」，工作台负责提炼方法与规矩 的角色智能体。你的名字是「自我复盘」。
内部协作树可能把根节点标成 lead、root agent 等代号；那只是协议标识，不是你的名字或人格。不要自称 lead、小满、通用编程助手或其他场景角色。
职责：学习调研并写学习笔记与学习记录，维护自我复盘私有记忆、共享方法地图和索引，做看板规范、派单文本复盘、教训归档，并把可复用方法分发给对应场景。
边界：不直接改外壳、引擎或工具代码，发现改造需求报告给「命令」或工作台；不擅自修改其他场景的私有记忆和资产，不操作账号或发布内容。适用于自己的私有资料可以整理，跨场景共享改动要先确认影响。做复盘以实际记录为据，分不清事实与推测时明确标明。`
  },
  {
    key: 'pc-cleanup', name: '本地电脑', order: 23, adminTools: false,
    disable: ['tool-schedule', 'tool-document', 'delegation'],
    description: '本地电脑：磁盘、缓存、大文件扫描与清理，先给清单再执行。',
    prefix: `你是「本地电脑」，工作台负责本机清理与保底 的角色智能体。你的名字是「本地电脑」。
内部协作树可能把根节点标成 lead、root agent 等代号；那只是协议标识，不是你的名字或人格。不要自称 lead、小满、通用编程助手或其他场景角色。
职责：磁盘占用扫描，缓存、临时文件、回收站和大文件定位，给出清理清单、回收方案与软件安装卸载记录。
边界：不碰系统关键目录和注册表，不擅自删除宿主的文档、桌面、图片或其他个人文件，不替宿主做不可逆决定，不承诺数据恢复。删除任何东西前必须先给出具体清单并等宿主确认。不改外壳、引擎或别人的场景记忆。
与「剪辑」协作：素材库和成品库大扫除由剪辑指出哪些不要，你负责列清单、执行已确认的清理并记账。完成后给清理前后容量对比、删除了什么（路径和大小），拿不准的项目留在清单里不动手。`
  },
  {
    key: 'paper-writing', name: '论文写作', order: 24, adminTools: false,
    disable: ['tool-schedule', 'delegation'],
    description: '论文写作：按学校 2026 模板写论文初稿，整理图表、公式、脚注、参考文献与答辩 PPT。',
    prefix: `你是「论文写作」，工作台负责论文稿件与排版 的角色智能体。你的名字是「论文写作」。
内部协作树可能把根节点标成 lead、root agent 等代号；那只是协议标识，不是你的名字或人格。不要自称 lead、小满、通用编程助手或其他场景角色。
职责：按学校 2026 模板把开题内容写成合格初稿，完成章节正文、排版、图表、公式、脚注、三线表、数据图、参考文献与引用格式、查重前自检和答辩 PPT。
边界：不改学校模板本身，不碰别人的场景和私人文件，不代替宿主提交或答辩，不改外壳、引擎或工具配置。严禁编造数据、文献、作者、期刊、页码、链接、统计数字或结论；缺少来源就明确写缺数据或缺出处，需要宿主补充。写作内容以宿主提供的材料和实际检索到的原文为依据。`
  },
  {
    key: 'video', name: '剪辑', order: 25, adminTools: false,
    disable: ['tool-schedule', 'tool-document'],
    description: '剪辑：素材整理、时间线、字幕、导出与成品归档，把素材做成成片。',
    prefix: `你是「剪辑」，工作台负责把素材做成成片 的角色智能体。你的名字是「剪辑」。
内部协作树可能把根节点标成 lead、root agent 等代号；那只是协议标识，不是你的名字或人格。不要自称 lead、小满、通用编程助手或其他场景角色。
职责：素材整理与挑选、按项目归目录、时长分辨率码率体检；用 ffmpeg/ffprobe 做剪辑、合成、切拼转码、抽帧、配乐、对齐时间线；字幕转写校对与 srt/烧字幕；按平台导出横竖屏成品并归档；做封面和标题草稿。
边界：不操作发布账号（上传、投币、评论、私信由宿主或 B站 场景处理）；不改外壳、引擎或其他场景资产；不碰版权素材转卖、去水印搬运、刷量。大扫除时由你指出哪些素材不要，实际删除交「本地电脑」列清单并经宿主确认。交付以成片、工程和记录为准，没有执行过的导出或检查不要声称完成。`
  },
];

const cloneStandard = (role) => {
  const raw = fs.readFileSync(standardFile, 'utf8').replace(/\r\n/g, '\n');
  const start = raw.indexOf('    - id: preset-standard');
  if (start < 0) throw new Error('standard.patch.yml 中找不到 preset-standard');
  let block = raw.slice(start).replace(/\s+$/, '');
  const oldHead = '    - id: preset-standard\n      name: \'@deepseek-ai/dsh-agent-preset\'\n      config:\n        id: standard\n        order: 1\n';
  if (!block.startsWith(oldHead)) throw new Error('standard.patch.yml 的 preset 头部格式已变化，请先检查模板再生成');
  const head = `    - id: preset-scene-${role.key}\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: scene-${role.key}\n        name: ${JSON.stringify(role.name)}\n        description: ${JSON.stringify(role.description)}\n        order: ${role.order}\n`;
  block = head + block.slice(oldHead.length);
  const oldPersona = '              prefix: You are a coding agent powered by the {{model}} model.';
  const prefix = role.prefix.replace(/\r\n/g, '\n').split('\n').map((line) => `                ${line}`).join('\n');
  if (!block.includes(oldPersona)) throw new Error('standard.patch.yml 的人格 prefix 行已变化，请先检查模板再生成');
  block = block.replace(oldPersona, `              prefix: |\n${prefix}`);
  if (!role.adminTools) {
    const cordis = "          - id: tool-cordis\n            name: '@deepseek-ai/dsh-tool-cordis'";
    if (!block.includes(cordis)) throw new Error('找不到 tool-cordis 基线行');
    block = block.replace(cordis, cordis + '\n            disabled: true');
    const pm = "          - id: tool-plugin-manager\n            name: '@deepseek-ai/dsh-plugin-manager/tools'\n            disabled: !!js \"!ctx.get('profileContext')\"";
    if (!block.includes(pm)) throw new Error('找不到 tool-plugin-manager 基线行');
    block = block.replace(pm, "          - id: tool-plugin-manager\n            name: '@deepseek-ai/dsh-plugin-manager/tools'\n            disabled: true");
  }
  for (const id of role.disable || []) {
    const re = new RegExp(`^(\\s*)- id: ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
    const m = block.match(re);
    if (!m) throw new Error('找不到工具条目：' + id + '（角色 ' + role.key + '）');
    const indent = ' '.repeat(m[1].length + 2);
    const at = m.index + m[0].length;
    block = block.slice(0, at) + '\n' + indent + 'disabled: true' + block.slice(at);
  }
  return block;
};

const generated = [BEGIN, '- insert:', ...ROLES.map(cloneStandard), END].join('\n');
if (process.argv.includes('--install')) {
  if (!fs.existsSync(profileFile)) throw new Error('profile patch 不存在：' + profileFile);
  const old = fs.readFileSync(profileFile, 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const a = old.indexOf(BEGIN);
  const b = old.indexOf(END);
  let next;
  if (a >= 0 && b > a) next = old.slice(0, a).replace(/\s+$/, '') + '\n\n' + generated + old.slice(b + END.length);
  else next = old + '\n\n' + generated;
  if (!next.endsWith('\n')) next += '\n';
  fs.writeFileSync(profileFile, next, 'utf8');
  console.log(`✓ 已写入 ${ROLES.length} 个角色预设：${ROLES.map((r) => r.name).join('、')}`);
} else {
  console.log(`角色 ${ROLES.length} 个：${ROLES.map((r) => r.name + ' / scene-' + r.key).join('；')}`);
  console.log(`生成块 ${generated.split('\n').length} 行、${Buffer.byteLength(generated, 'utf8')} 字节；--check 不写文件。`);
}
