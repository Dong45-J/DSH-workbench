# Mac 第一周 —— 让别人也能跑起来的工作台

这套东西是「工作台」的最小可运行版：**不装壳**（那个 Electron 桌面程序是 Windows 专用的），
只留三样——网页版内核（DSH）+ 一套场景记忆/工具/SKILL + 一个负责叫醒的常驻脚本。

七分钟能跑起来。跑起来之后你会得到：几个各管一摊的 AI 场景、一份能追踪的看板、
以及「A 场景给 B 场景派活、B 场景真能收到」的通道。

---

## 0. 准备（只查一次）

需要两样：**Node 24.9+** 和 **dsh 命令行**。

```bash
node -v                      # 要是 v24.9.0 以上
dsh --version                # 没装就下面这行
npm install -g @deepseek-ai/dsh
```

装完 `dsh` 如果提示 command not found，把 npm 的全局 bin 加进 PATH：

```bash
echo 'export PATH="$(npm prefix -g)/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
```

> 苹果芯片（M 系列）和 Intel 都行；node 用 24 的 LTS 最稳，nvm/fnm 装的那个也对。
> 不需要 Homebrew、不需要 Xcode、不需要 pnpm。

---

## 1. 装（一条命令）

```bash
cd 复刻包-Mac-v0
bash 安装.sh                     # 默认装到 ~/dsh-workbench
# 想换位置： bash 安装.sh --到 ~/Documents/my-wb
```

它会查环境、把白名单素材种进目录、打印下一步。种完看一眼：

```
~/dsh-workbench/
├── 工具/                     ← 发消息、看板、场景记忆…（12 个 .mjs，纯 node）
├── 文档/                     ← 宪法之外的方法/回滚/出包说明
├── 外壳/scenarios/           ← 场景配置（最小两份：命令、自我复盘）
├── 自我复盘/学习笔记/        ← 空目录，笔记往这放
└── 引擎数据/.dsh/
    ├── skills/               ← 7 份 SKILL
    └── 场景记忆/
        ├── _共享记忆/        ← 宪法、看板.json、叫醒映射.json…
        ├── 命令/、自我复盘/  ← 各自的私有记忆
```

---

## 2. 起网页版

```bash
cd ~/dsh-workbench
dsh web
```

终端会打一行 `dsh web: http://127.0.0.1:3083/?token=…`，浏览器自动打开。
**那串 token 记一下**，后面叫醒守护要用一次。

> 想让它用这个目录的数据：`DSH_HOME=$PWD/引擎数据/.dsh dsh web`。
> 不设也能跑，只是数据落在别处（默认 `~/.dsh`），工作台的记忆就不会被读到了——**建议设**。

**先把两个会话建出来**（网页版左边「新会话」）：

| 会话标题 | 干什么 |
|---|---|
| `命令` | 派活、验收、看板调度 |
| `自我复盘` | 学方法、写笔记、复盘 |

标题就叫这两个名字，叫醒守护能靠标题自动认出来（认不出再用映射表兜）。

---

## 3. 让叫醒跑起来

另开一个终端：

```bash
cd ~/dsh-workbench
node 叫醒守护.mjs --会话列表 --token <刚才那串>
```

它会打印网页版里所有会话和 sessionId：

```
__待填__-…  ● 在跑  命令
__待填__-…  ○ 空闲  自我复盘
```

把想要的 id 填进 `引擎数据/.dsh/场景记忆/_共享记忆/叫醒映射.json`：

```json
{ "命令": "__待填__-…", "自我复盘": "__待填__-…" }
```

然后常驻：

```bash
node 叫醒守护.mjs            # 每 1.5 秒扫一次队列，网页版没开还会自己拉起来
```

看到 `· 开始盯叫醒队列` 就是好了。按 `Ctrl+C` 停。

> 也可以双击 `启动.command`（先 `chmod +x 安装.sh 启动.command`）。
> 想让它在后台自己跑，见第 6 节。

---

## 4. 日常怎么用

**派活给人看**（同目录下）：

```bash
node 工具/看板.mjs 建 --to 命令 --title "把 X 做完" --dod "产物路径 + 自测"
node 工具/看板.mjs 看                     # 概览
node 工具/看板.mjs 看 --to 命令 --state doing
```

**派活给别的场景**（这才用得上叫醒）：

```bash
node 工具/发消息.mjs --to 自我复盘 --from 命令 --回执 需要 \
  "把今天学的方法写成一页笔记，产物给我路径"
```

- `--回执 需要` 会自动建一张卡并把摘要投进叫醒队列；对面场景的下一个回合就会看到。
- 纯告知不想打扰：去掉 `--回执`，或加 `--no-叫醒`。
- **必须带卡号**（`--回执 需要` 或 `--task T-xxx`），否则脚本直接报错——这是故意的，防止「派了活没人追」。

**验收**：

```bash
node 工具/看板.mjs 完成 --id T-20261212-001 --note "自测：复跑 3 条命令都过"
```

`完成` 的 `--note` 要写清自测怎么过的，没写会被退回；跳过认领直接完成会记 `skippedClaim`。
顺手养成习惯：`node 工具/场景记忆.mjs check --场景 命令`——它告诉你记忆骨架缺什么。

---

## 5. 出问题怎么查

| 现象 | 先看这里 |
|---|---|
| 叫醒脚本说「没找到会话」 | `叫醒映射.json` 里没填，或会话标题不是场景名 → 加映射，或双击 `node 工具/场景记忆.mjs check --场景 命令` 看结构 |
| 群里收不到（对面没反应） | `引擎数据/.dsh/场景记忆/_共享记忆/叫醒审计.jsonl` 最后几行：`delivered` 就是送到了；`failed` 看 why；没有记录说明队列里没文件 |
| 队列里躺着 `.failed` / `.bad` | 打开看内容，`.bad` 是文件坏了（常见：从 Windows 拷过来带了 BOM），重新发一次 |
| 网页版起来但没数据 | 起的时候没带 `DSH_HOME=$PWD/引擎数据/.dsh` |
| `dsh: command not found` | PATH 没吃到 npm 全局 bin，见第 0 节 |
| 端口被占 | `node 叫醒守护.mjs --port 3084` + `dsh web --port 3084` 两边一致 |
| 叫醒守护自己挂掉 | 它没守护自己；用第 6 节的 launchd 让系统兜住 |

---

## 6. 想让它开机就跑（可选）

写一个 launchd 描述文件 `~/Library/LaunchAgents/me.dsh.wake.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>me.dsh.wake</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/node</string><string>/Users/你/dsh-workbench/叫醒守护.mjs</string></array>
  <key>WorkingDirectory</key><string>/Users/你/dsh-workbench</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/你/Library/Logs/dsh-wake.log</string>
  <key>StandardErrorPath</key><string>/Users/你/Library/Logs/dsh-wake.err.log</string>
</dict></plist>
```

```bash
launchctl load ~/Library/LaunchAgents/me.dsh.wake.plist
launchctl list | grep dsh.wake        # 看到它就跑起来了
```

- `node` 路径用 `which node` 的结果（Homebrew 是 `/opt/homebrew/bin/node`；nvm 是 `~/.nvm/versions/node/v24.x/bin/node`）。
- 停：`launchctl unload ~/Library/LaunchAgents/me.dsh.wake.plist`。
- 日志在 `~/Library/Logs/dsh-wake.log`。

---

## 7. 这里**没有**什么（别找）

- **没有桌面壳**：Windows 那个 Electron 程序、面板、右键菜单、B 站/剪辑面板一律没有。网页版就是全部界面。
- **没有历史**：原来的看板（两百多张卡）、叫醒审计、学习笔记、论文、聊天记录都没打包。
- **没有私人配置**：宿主偏好、方法地图、profiles/sessions/attachments 都换成了空模板或没给。
- **没有插件**：EXA 搜索、图片生成这些要你自己在网页版设置里配 key，默认全空。

要给这套东西加东西，改 `工具/` 和 `引擎数据/.dsh/skills/`，别改 `引擎/`（那是 DSH 自身，升级会被覆盖）。

---

## 8. 一句话记住三条规矩

1. **派单要带卡号**，验收要带自测——没有卡号的活等于没派。
2. **叫醒走队列**，别指望对面自己想起来；队列里的文件是唯一凭据（审计里查 delivered）。
3. **场景只干自己的活**，越界的活回一句「本场景干不了」，别硬接。