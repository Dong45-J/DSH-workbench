// 遥控器 CLI 入口（人工/红队测试用；模型侧走 MCP 同名工具）
// 用法：node 执行器.mjs <短名> [参数...]
//       node 执行器.mjs --list
import { run, TOOLS } from './核心.mjs'

const argv = process.argv.slice(2)

if (!argv.length || argv[0] === '--list' || argv[0] === '-h' || argv[0] === '--help') {
  console.log('可用短名：' + Object.keys(TOOLS).join(' / '))
  for (const [k, v] of Object.entries(TOOLS)) console.log(`  ${k}  ${v.desc}`)
  process.exit(0)
}

const tool = argv[0]
const args = argv.slice(1)

const r = await run(tool, args, { from: 'cli' })
console.log(`[${r.ok ? 'OK' : (r.refused ? '拒绝' : '失败')}] ${r.text}`)
process.exit(r.ok ? 0 : 3)