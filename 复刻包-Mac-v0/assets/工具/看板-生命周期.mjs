// 看板生命周期（T-20261210-096 · 方案-决策台-v1.md §三-2）
// 唯一会「自动改状态」的地方。幂等：同一张卡同一条件只动一次。
//   todo 超 48h 未认领 → 标黄（lag / lagWarned，供 看/决策台 提示，不叫醒免骚扰）
//   doing 超 72h 无 updated → 转 block（note 写「疑似僵尸」）
//   done 超 72h 未验收 → 退回 todo（note 写「验收超时」）
// 归档口径见 看板.mjs：done 必须已验收（verified_at）才归档。

export const VERIFY_AFTER_H = 72
export const TODO_LAG_H = 48
export const ZOMBIE_H = 72

const parseTs = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || ''))
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null
}
const mins = (since) => {
  const d = parseTs(since)
  return d ? Math.max(0, Math.round((Date.now() - d.getTime()) / 60000)) : -1
}
const ts = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/**
 * @param {{tasks: any[]}} db 看板库（会被就地修改，仅当 dry=false）
 * @param {{dry?: boolean}} [opts]
 * @returns {string[]} 本次做了/会做的事（每条形如 "T-… doing→block（原因）"）
 */
export function lifecycle(db, opts = {}) {
  const dry = !!opts.dry
  const acts = []
  const now = ts()
  const list = Array.isArray(db && db.tasks) ? db.tasks : []
  list.forEach((x) => {
    if (!x || !x.state) return
    if (x.state === 'doing' && mins(x.updated) >= ZOMBIE_H * 60) {
      acts.push(`${x.id} doing→block（doing 超 ${ZOMBIE_H}h 无更新）`)
      if (!dry) {
        x.state = 'block'
        x.note = (x.note ? String(x.note) + '；' : '') + '疑似僵尸：doing 超 72h 无更新，请确认'
        x.updated = now
        x.zombie = true
      }
      return
    }
    if (x.state === 'done' && !x.verified_at && mins(x.updated) >= VERIFY_AFTER_H * 60) {
      acts.push(`${x.id} done→todo（done 超 ${VERIFY_AFTER_H}h 未验收，退回）`)
      if (!dry) {
        x.state = 'todo'
        x.note = (x.note ? String(x.note) + '；' : '') + '验收超时 72h 未验收，退回执行方'
        x.updated = now
        x.verified_at = ''
        x.lagWarned = ''
      }
      return
    }
    if (x.state === 'todo' && !x.lagWarned && mins(x.created) >= TODO_LAG_H * 60) {
      acts.push(`${x.id} todo 超 ${TODO_LAG_H}h 未认领 → 标黄`)
      if (!dry) {
        x.lag = `超 ${TODO_LAG_H}h 未认领`
        x.lagWarned = now
      }
    }
  })
  return acts
}