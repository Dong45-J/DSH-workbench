# 看板 schema（唯一契约 · v2）

> 真源：`引擎数据\.dsh\场景记忆\_共享记忆\看板.json`；视图：同目录 `任务看板.md`（由 `看板.mjs 渲染` 生成，别手改）。
> UI（胶囊 / 外核面板）**只读 json**，不要再解析 md；改字段先改这里，再改 UI。

## 顶层

| 字段 | 类型 | 说明 |
|---|---|---|
| `version` | number | 契约版本，当前 **2**（v1 用 `status`；v2 改 `state` 并加面板/派单字段） |
| `seq` | number | 卡号自增序号 |
| `tasks` | array | 卡片数组，见下 |

## 卡片字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | ✓ | `T-YYYYMMDD-NNN` |
| `state` | enum | ✓ | `todo` 待办 / `doing` 进行中 / `wait` 等待 / `block` 阻塞 / `done` 已完成 / `cancel` 已取消（**v1 的 `status` 已废弃**） |
| `from` | string | ✓ | 派单人场景名 |
| `to` | string | ✓ | 收件场景名 |
| `title` | string | ✓ | 标题（一句话）；`dod` 验收标准（`--无dod` 可空） |
| `toPanel` | string | | 多 AI 面板场景的面板 id；空 = 场景级/全员 |
| `toPanelName` | string | | 面板显示名（内核 / 外核 / 全员） |
| `by` | string | | 实际认领人（doing 必须有） |
| `created` / `updated` | string | ✓ | `YYYY-MM-DD HH:MM` |
| `claimed_at` | string | | 派单/认领时刻（doing 必须有；跑时从派单算起） |
| `dispatched_at` | string | | 派给别人的时刻 |
| `accepted_at` | string | | 收件人真正接单的时刻 |
| `autoClaim` | bool | | true = 已派单待接单（UI 显示「待接单」，等 `认领` 清掉） |
| `ack` | string | | `需要` / `不需要` 回执 |
| `note` | string | | 进展 / 结论（done 必须有） |
| `artifacts` | array | | 产出路径 |
| `wait_on` | string | | 等待谁/什么（`wait` 用） |
| `spent` | number | | 实际耗时（分钟，done 后写） |
| `skippedClaim` | bool | | 没认领就完成（体检统计用） |
| `verified_at` | string | | 验收时刻（决策台「要我验收」通过才写；**没验收的 done 不会被归档**） |
| `verified_by` | string | | 验收人 |
| `lag` | string | | todo 超 48h 未认领的标黄原因（自动写） |
| `lagWarned` | string | | 标黄时刻（幂等：同一张只标一次；重新认领/退回会清空） |
| `zombie` | bool | | 自动转 block 的标记（doing 超 72h 无更新） |

## 状态机

```
todo ──认领──▶ doing ──完成──▶ done ──24h──▶ 归档
  │              │  ▲
  │              └──┘ 等待 / 阻塞 回来
  └─取消─▶ cancel ──24h──▶ 归档
派给别人的卡建出来就是 doing + autoClaim（待接单）；收件人 认领 后 autoClaim=false
```

## 决策台（T-20261210-096 · 方案-决策台-v1.md §四）

```text
node 工具\看板.mjs 决策台 [--json]    # 三层视图数据（只读，不改卡）
node 工具\看板.mjs 验收 --id T-… [--by 谁] [--note "…"]   # 验收 done 卡（verified_at）
node 工具\看板.mjs 归档 [--dry-run]   # 只归档「超 24h 的 cancel」与「超 24h 且已验收的 done」
node 工具\看板.mjs 健康 [--json]      # 供 体检/场景体检 调用：json / counts / archive / wip
node 工具\看板.mjs 今日               # 三问，追加 看板-日报.md（同一天不重复）
```

`决策台 --json` 结构（面板只准吃这个，不准自己解析 md）：

```json
{ "version": 2, "updated": "YYYY-MM-DD HH:MM",
  "counts": {"todo":0,"doing":6,"wait":0,"block":0,"done":2,"cancel":0},
  "waiting": { "decide":[…], "review":[…], "broken":[…] },
  "queues": { "命令": { "doing":[…], "todo":[…], "wait":[…], "block":[…] } },
  "archive": { "done": 18, "cancel": 11, "lastArchived": "YYYY-MM-DD HH:MM" } }
```

卡行字段：`id / state / title / from / to / toPanelName / by / due / created / claimed_at / updated / note / dod / artifacts / elapsedMin(doing) / waitMin / reason(broken)`。

## 生命周期自动化（唯一会自动改状态的地方）

| 条件 | 动作 | 幂等键 |
|---|---|---|
| `todo` 创建超 48h 未认领 | 写 `lag` 标黄（不叫醒，避免骚扰） | `lagWarned` |
| `doing` 超 72h 无 `updated` | 转 `block`，`note` 追「疑似僵尸」 | 状态已变 |
| `done` 超 72h 未 `verified_at` | 退回 `todo`，`note` 追「验收超时」 | 状态已变 |
| `cancel` 超 24h / `done` 已验收超 24h | 归档出 `tasks` | 已不在 tasks |

实现在 `工具\看板-生命周期.mjs`，由 `看板.mjs` 的 `load()` 每次读取时执行（`persistRaw` 落盘），任何命令都会触发，所以不会因为“没人跑归档”而积压。

## v2 变更影响面（2026-12-10）

- **渲染层**：只读 `state`（不再有 `status`）；读 `决策台 --json` 的 `waiting/queues/archive`；胶囊只显示「要我 X · 出事 Y」。
- **面板**：`done/cancel` 不进主视图；`doing ≥ 2` 的场景组标红「先收口」。
- **归档口径变了**：未验收的 `done` 不会被 `归档`/自动归档扫掉（以前会），所以面板的「档案计数」在验收前不会增长——这是有意的。
- **体检**：`工具\体检.mjs` 的「看板健康」一行、`工具\场景体检.mjs` 的「看板健康·json/counts/archive/wip」都改为调用 `看板.mjs 健康 --json`，口径唯一。
- **新增命令**：`决策台` / `验收` / `健康` / `今日`；`归档` 加 `--dry-run`。
- **新增字段**：`verified_at / verified_by / lag / lagWarned / zombie`（都是可有可无的附加字段，老卡不用补）。

## 变更记录

- **v2.1**（2026-12-10 T-096）：加 `验收` 与生命周期（48h/72h/72h）、归档只收已验收、`决策台/健康/今日` 三个命令、体检口径统一。
- **v2**（2026-12-10）：`status` → `state`；新增 `toPanel` / `toPanelName` / `autoClaim` / `by` / `dispatched_at` / `accepted_at` / `skippedClaim`。多面板场景不写面板默认「全员」。
- **v1**（2026-12-09）：json 真源初版，字段 `status`。

- **v2.1 兼容**（2026-12-10 17:46）：save() 同时写 status = state 兼容别名（旧面板/胶囊仍读 status，T-094 改完 UI 后删）；现有 json 已回填。

## 相关

- 写：`node 工具\看板.mjs 建|认领|进度|完成|等待|阻塞|取消|归档|渲染`
- 读：`node 工具\看板.mjs 看 --json`（给 UI 用，含 `stateLabel` / `elapsedMin` / `counts`）
- 体检：`node 工具\体检.mjs` 的「看板健康」一行

## 触发链字段（T-20261211-157，2026-12-11）

```jsonc
{
  "triggers": [                    // 这张卡完成/取消时自动派出的下游（≤3；手写或按 外壳/data/触发规则.json 推断）
    { "to": "场景名", "panel": "可选面板id", "title": "下游标题", "dod": "下游验收",
      "due": "可选截止", "ack": "需要", "note": "可选说明", "on": "done" }  // on: done | cancel
  ],
  "triggersFired": [0],            // 已触发过的下标（幂等：崩溃重试不会重复建）
  "triggersFailed": { "1": "原因" }, // 某条失败的原因（不挡上游收口，不挡其他条）
  "corr": "T-上游#0",              // 下游卡上的「来源指纹」，重复建卡时用它挡
  "triggeredBy": { "card": "T-上游", "index": 0 },
  "stallNudge": { "count": 1, "last": "2026-12-11 16:40:00" }  // 停滞提醒计数（最多 2 次）
}
```

- 下游卡建出来直接 `state: "doing"`、`autoClaim: true`、`claimed_at`=现在（宿主拍板：自动开工）。
- 审计：每触发/失败/跳过记一行到 `_共享记忆/触发审计.jsonl`；停滞提醒记到 `_共享记忆/停滞扫描.log`。
- 健康检查第 6 项 `triggers`：超限、链深>6、done 卡该触发却没触发。
