import fs from 'node:fs'
import path from 'node:path'
const DIR = '引擎数据/.dsh/场景记忆/B站/项目记忆/无限进步AI系列-全文'
const OUT = '工作区/_引文候选.md'
const terms = process.argv.slice(2)
const files = fs.readdirSync(DIR).filter((f) => /^\d{2}-BV.*\.md$/.test(f)).sort()
const segs = []
for (const f of files) {
  const ep = f.slice(0, 2)
  const lines = fs.readFileSync(path.join(DIR, f), 'utf8').split('\n')
  for (const l of lines) {
    const m = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*(.+)$/.exec(l.trim())
    if (m) segs.push({ ep, t: m[1], s: m[2] })
  }
}
let out = '# 引文候选（自动检索，未校对）\n\n'
for (const term of terms) {
  out += '## ' + term + '\n\n'
  let n = 0
  for (const g of segs) {
    if (!g.s.includes(term)) continue
    out += `- 期${g.ep} [${g.t}] ${g.s.slice(0, 220)}\n`
    if (++n >= 3) break
  }
  if (!n) out += '- （没命中）\n'
  out += '\n'
}
fs.writeFileSync(OUT, out, 'utf8')
console.log('segs=' + segs.length + ' terms=' + terms.length + ' out=' + OUT)