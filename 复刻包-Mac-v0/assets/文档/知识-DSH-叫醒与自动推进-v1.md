# 知识：DSH 的叫醒机制与自动推进 v1

> 目的：弄明白**引擎自己**怎么把一条会话叫起来、怎么让它一轮接一轮自己往下跑，
> 以及我们自研的「叫醒队列」（`文档\方案-叫醒链路-v1.md`）和它是什么关系、什么时候该用哪个。
> 读的是源码，不是猜的：`引擎\packages\` 下 schedule / goal / api\session-controller。
> 2026-12-11 内核（工作台）整理。

## 〇 一句话

引擎里有三条**互不替代**的通道，我们自研的是第四条：

| # | 通道 | 谁触发 | 跨会话 | 重启后 | 干什么 |
|---|---|---|---|---|---|
| 1 | `schedule` 定时提醒 | 到点 | ✗ 只在本会话 | ✓ 任务落盘，启动重扫 | 「几点几分提醒我做某事」 |
| 2 | `goal` 自动推进 | 上一轮结束、agent 空闲 | ✗ 只在本会话 | ✗ 重启即失效（disarmed） | 「一直干到目标达成」 |
| 3 | `session/prompt` RPC | 外部调用 | ✓ 任意 sessionId | ✓ | 「把一句话塞进某条会话并跑起来」 |
| 4 | 我们的叫醒队列（文件） | 发消息/看板写文件 | ✓ 任意面板 | ✓ 文件留队 | 派单后让目标面板自己开工 |

前三条是引擎原生；第 4 条是壳在引擎外面补的（因为 Node 侧拿不到 httpOnly cookie）。

## 一 通道 1：`schedule`（durable 定时提醒）

**归属**：`引擎\packages\schedule\schedule\src\{index.ts,runtime.ts,domain.ts}`，工具面 `packages\schedule\tool-schedule`。

**真源**：Host 侧 storage domain（`scheduleDomain`），每条 task 带原始 Session id + 全局唯一 id；**只有显式删除才消失**。读到/删除不会激活会话。

**调度模型**（`runtime.ts`，一个类管所有任务）：
- 只维护**一个** `setTimeout`（`:20-24`），每次重算近的到期点；延迟上限 `MAX_TIMER_DELAY_MS = 2_147_483_647`（`:17`），更远的先定到上限。
- `requestDrive()`（`:44`）= 置 `requested` + 清旧的 timer + 串行跑；`dispose()` 先停再**排空已接收的投递**（`:73-78`）—— 关引擎不会投一半。
- `drive()`（`:85`）扫 `status==='active' && scheduledAt <= now`（`:90`）；**recurring 任务按 Session 分组只投一条合并消息**（`:94-97`、`:114-118`）。

**投递 = 一次交作业**（`:99-142`），顺序固定：
1. `ctx.sessionController.resolveAgent(task.sessionId)`（`:101`）—— 会话冷着就先恢复成活的 Agent（**这一步就是「叫醒」的实质**）。
2. 恢复可能耗时，跨越时钟回拨时重新过滤 `scheduledAt <= now`（`:105-108`）。
3. `createUserMessage({ content, source:{ kind:'schedule' } })` + `agent.followup(message)`（`:119-123`）—— 进 nextTurn 队列，等当前轮结束就跑。
4. `ctx.sessions.flush(agent.session)`（`:124`）；返回 false 就抛 `Session persistence did not acknowledge`（`:125`）。
5. 落盘：一次性任务 `status='inactive'` + 记 delivery（`:127-133`）；recurring 任务推下次 `scheduledAt`，没有下次就 inactive（`:134-142`）。

**失败与重放语义**：
- 投递失败**不自动重试**：进 `failed` 集合，这次不参与下次定时（`:143-152`、`:155`），任务仍在盘上；下次 startup/durable change 再试。
- 重启后只补**recurring 的最近一次**错过点（工具面描述：`tool-schedule\src\index.ts:183-187`）。
- 崩溃可能造成**重复投递**（投递与 status 落盘不是原子操作，官方明说不当原子事务处理）。

**限制/常量**：
- `every_seconds` 最小 60（`domain.ts:37 MIN_EVERY_INTERVAL_SECONDS`）。
- `title` ≤ 120 字符（`domain.ts:41 MAX_TITLE_LENGTH`）；title 里只写核心动作+对象，不带频率/时间。
- 投递历史：默认保留 30 天、最多 200 条（`index.ts` 的 `DEFAULT_DELIVERY_HISTORY_DAYS/RECORDS`）。
- **子代理会话收不到提醒**（`index.ts:410 reminderTargetRefusal` → `code:'subagent_session'`）。
- 时区：`daily/weekly` 要显式 IANA；不存在的本地时刻跳过，重复时刻只取较早一次。

**用法**：会话内 `schedule_create`（工具名按 GUI 显示）/RPC；管理面 `list/update/delete`，删已排队消息不撤回。

## 二 通道 2：`goal` 自动推进（同一会话的 continue-rounds）

**归属**：`packages\goal\goal`（状态机）+ `packages\goal\goal-round-driver`（驱动器）+ `packages\goal\tool-goal`（模型面 create_goal/update_goal）。

**两个维度要分清**（`goal\src\domain.ts` / `index.ts`）：
- **phase（落盘、跨重启）**：`active | paused | blocked | complete`。
- **activation（进程内、不落盘）**：`armed | disarmed` —— 只有 `armed` 才会自动推下一轮。

**arming 规则**（`index.ts`）：
- `create` → active+armed（`:315`）；`resume` → active+armed（`:364`），但**轮数用尽则拒绝 resume**（`:375-377`）。
- `pause/complete/block` → disarmed（`:352/:398/:422`）。
- **`agent/created` 一律 disarmed**（`:255-257`）；重放 `goal/change` 时只有对应 `pendingActivation.offset` 命中才继承，否则 disarmed（`:259-267`）。
  ⇒ **会话重启/重新打开后，goal 还是 active，但不会自己再推进**，得人来 `update_goal action resume` 重新武装。
- `maxGoalRounds` 默认 **256**（`:244`）。

**驱动器什么时候推**（`goal-round-driver\src\index.ts`）：
- 触发点：`agent/status` 变 idle（`:274-300`）、`goal/changed`（`:302-313`）、`agent/created`。
- 可推条件 `drivable`：`phase==='active' && activation==='armed'`（`:106-108`）；`readyToDrive`：fiber ACTIVE、agent 还是那个实例、`status==='idle'`、且没有别的排队消息（`:111-117`）。
- 每次都先进 `ctx.sessions.flush()` 做一个持久化检查点（`:150-162`），再决定推下一轮。
- **子代理没跑完先等**（`:177-181 subagents.waitForChildren`）—— 否则推出来的轮只会干等。
- 轮数到顶 → `goals.block(code:'round-limit')`（`:182-188`）。
- 新一轮消息：`createUserMessage({ source:{ kind:'goal', goalId, revision, round } })` + `followup`（`:190-208`）。

**护栏（这是能放心用的关键）**：
- 每一轮进模型前，`agent/pre-step` 校验「这条消息还对应活的 goal/revision/round」，不对就 `{kind:'reject'}` 并回收其它被夹带的消息（`:380-445`）。
- `agent/error` → 立刻 disarm（`:262-265`），不会错上加错。
- 宿主 pause 时若 agent 正在跑，直接 `agent.cancel({kind:'user'},{keepInbox:true})` 中止本轮（`:302-311`）；模型自己 `update_goal pause` 则跑完这一轮自然停。
- `turn/end` 因 `max-tokens` 或莫名 `aborted` → disarm（`:348-358`），不空转。
- 插件卸载时把所有活着的 agent 都 disarm（`:449-452`、`:456-475`）。

**模型面语义**（宿主那套 tool 描述，和我们收到的一致）：
- `create_goal`：只给 objective + max_goal_rounds；一次会话同时只有一个 goal。
- `update_goal`：`edit / pause / resume / complete / blocked`；**`complete` 只能在真达成时用**，`blocked` 要写 concrete condition 且要连续 3 轮满足最低轮数门槛。

## 三 通道 3：`session/prompt`（外部叫醒任意会话）

`packages\api\session-controller\src\index.ts:455-486`：
- 注释就写着「Admit one prompt after **explicitly resuming** its Session」—— 冷会话会被先恢复。
- 请求：`{ requestId, sessionId, mode, content:[{type:'text',text}], clientTimeZone }`；`mode:'queue'` = 排在当前轮之后。
- source 记为 `kind:'user'`（带 rpcId/timezone/principal），**看起来和真人发消息一样**。
- 成功判据：`{ok:true, value:{accepted:true}}`。

这条是我们壳用的那条（见下一节），也是**唯一能跨面板/跨场景投话**的原生接口。

## 四 通道 4：我们的叫醒队列（自研，外壳侧）

- 写入：`工具\发消息.mjs`、`工具\看板.mjs`（完成时的 `wakeReceipt`，`看板.mjs:244-281`）→ `引擎数据\.dsh\场景记忆\_共享记忆\_叫醒队列\<场景>[-面板]-<ms>-<rand>.json`，字段 `{at,from,to,scene,panel,corr,needAck,text}`。
- 消费：`外壳\main.js:1582-1700` 每 **1.5s** 扫一遍：
  - `wakeResolveSession(scene,panel)`（`:1630`）三层匹配：面板 id 精确 → 场景名/`sessionTitle` → 标题前缀。
  - `wakeSend`（`:1686`）在**任一引擎 webview 里同源 fetch** `/api/session/prompt`（`mode:'queue'`，带 `Asia/Shanghai`），因为 Node 侧造不出 httpOnly cookie。
  - 成功即删文件；失败保留、30s 起退避、最多 6 次后改 `.failed`（`:1584-1587`；`方案-叫醒链路-v1.md` 里写的「3 次」是旧口径，以实现为准）。
- 留痕：`叫醒审计.jsonl`（enqueue/delivered/failed）+ 事件流 `_共享记忆\事件\事件-YYYY-MM-DD.jsonl`（`wakeEvent`，`:1594-1623`）。
- 与引擎的关系：我们只是**替外部"按一下 session/prompt"**，投进去的消息在引擎眼里就是一条用户消息；没有走 schedule，也没建 goal。

## 五 怎么选（实操结论）

1. **「到点叫我」** → 用引擎 `schedule`（会话内 `schedule_create`）。理由：durable、重启重扫、有 delivery 历史；别用 Windows 计划任务或看板轮询硬凑。
2. **「这条长活一直干到达标」** → `create_goal` + `max_goal_rounds`，让 round-driver 推。重启后**必须 `update_goal resume` 重新武装**，否则静默不动（这是最容易被当成"卡住"的坑）。
3. **「让别人（另一个面板/场景）开工」** → 走我们的叫醒队列（`发消息.mjs`）。别指望 goal：goal 不跨会话。
4. **一次性的、明确的「继续」** → 直接 `session/prompt`（壳那条链路），不用建卡也不用 goal。
5. **不要叠用**：给同一件事同时建卡 + 建 goal + 定 schedule，会变成三次投递（用户体验=被刷屏），并且 goal 的 arm/disarm 与看板状态会互相打脸。

## 六 三个坑（都踩过/核过源码）

1. **`goal` 重启即静默**：`agent/created` 一律 disarmed（`goal\src\index.ts:255-257`）。看到「goal 还 active 但不动」先查 activation，不是查网络。
2. **`schedule` 不重试**：投递失败只 log，任务留盘等下个触发点；排查要看 `schedule: reminders [...] were not acknowledged:` 日志，而不是等它自己好。
3. **叫醒队列的 1.5s 轮询 ≠ 会话在跑**：文件删了只代表"已经塞进会话"，不代表模型开始回；要确认得看目标会话有没有 `begin`/`turn/end`，或看板卡有没有变 doing。

## 七 验证方法（自查用）

- schedule 是否真投递：看引擎日志 `schedule: reminders [...] were not acknowledged:`（失败）/ 会话里是否出现一条 `source.kind==='schedule'` 的用户消息（文案由 `renderReminderFraming` / `renderRecurringReminderBatchFraming` 生成）。
- goal 是否在推：会话内可见 `goal` 源消息；`update_goal` 返回的 revision 每轮变化。
- 我们队列是否真送达：`Get-Content 引擎数据\.dsh\场景记忆\_共享记忆\叫醒审计.jsonl -Tail 5` 找 `delivered`；失败找 `failed` + `.failed` 文件。