// 叫醒短引子标题裁剪（共用）：发消息.mjs 与 看板.mjs 都用这一份，别各写一套
// 规则：标点优先断；成对符号（「」『』（）()《》“”【】）能就近补全就补全，否则退到开符号前；
// 补全后要**反复复查**（补了括号可能露出外层未闭合的【），最多 6 轮。
const PAIR = [['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['《', '》'], ['“', '”'], ['【', '】']]
const MARKS = ['，', '。', '、', '；', '：', '！', '？', ',', '.', ';', ':', '!', '?', ' ']

// 在 head 里找最靠后的「开了没关」的成对符号开符号下标（没有则 -1）
function lastOpen(head) {
  let best = -1
  for (let k = head.length - 1; k >= 0; k--) {
    for (const [L, R] of PAIR) {
      if (head[k] !== L) continue
      if (head.indexOf(R, k + 1) < 0 && k > best) best = k
    }
  }
  return best
}

export function clipTitle(s, n = 18) {
  const str = String(s || '').replace(/\s+/g, ' ').trim()
  if (str.length <= n) return str
  // 1) 标点优先断（离 n 不太远时）
  let at = n
  for (const m of MARKS) {
    const k = str.lastIndexOf(m, n)
    if (k >= Math.floor(n * 0.55)) { at = k; break }
  }
  let head = str.slice(0, at)
  // 2) 成对符号：反复补全 / 回退，直到没有「开了没关」的
  for (let round = 0; round < 6; round++) {
    const bad = lastOpen(head)
    if (bad < 0) break
    const [L, R] = PAIR.find((p) => p[0] === head[bad]) || []
    const closeAt = R ? str.indexOf(R, bad + 1) : -1
    if (closeAt > 0 && closeAt < n + 24) {
      head = str.slice(0, closeAt + 1) // 补全这一对（如「（T-076 实测）」）
    } else if (bad >= 6) {
      head = head.slice(0, bad) // 太远，退到开符号之前
    } else {
      // 开符号就在开头（如「【返工·…」），找 n 之后的第一个标点断
      let k = n
      while (k < str.length && !MARKS.includes(str[k])) k++
      head = str.slice(0, k > n ? k : n)
    }
  }
  head = head.replace(/[\s，。、；：！？,.;:!?]+$/, '')
  if (!head) head = str.slice(0, n)
  return head + '…'
}