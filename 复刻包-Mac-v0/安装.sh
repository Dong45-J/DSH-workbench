#!/usr/bin/env bash
# 安装.sh —— Mac 上把工作台搭起来（一条命令查环境 + 出目录 + 出启动脚本）
#
# 用法：
#   bash 安装.sh                    # 装到 ~/dsh-workbench
#   bash 安装.sh --到 ~/my-wb       # 指定目录
#
# 只做三件事：查环境（node/dsh）→ 跑 播种.mjs 出目录 → 打印下一步。
# 不动系统、不 sudo、不装守护进程；要开机自启再看 README 里的 launchd 那节。
set -u
DIR_DEFAULT="$HOME/dsh-workbench"
TARGET="$DIR_DEFAULT"
while [ $# -gt 0 ]; do
  case "$1" in
    --到) TARGET="$2"; shift 2 ;;
    --到=*) TARGET="${1#*=}"; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "未知参数：$1"; exit 2 ;;
  esac
done
HERE="$(cd "$(dirname "$0")" && pwd)"

say() { printf '%s\n' "$*"; }
ok()  { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$*"; }
warn(){ printf '  \033[33m!\033[0m %s\n' "$*"; }

say ""
say "=== 1/3 查环境 ==="
if [ "$(uname -s)" != "Darwin" ]; then
  warn "不是 macOS（$(uname -s)）——脚本仍可跑，但叫醒/路径是按 Mac 写的，Windows 请用原来的壳"
fi

NODE_OK=1
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v)"
  # dsh 要求 node >= 24.9（22.x 也认，但 24 LTS 最稳）
  MAJOR="$(echo "$NODE_VER" | sed 's/^v//' | cut -d. -f1)"
  MINOR="$(echo "$NODE_VER" | sed 's/^v//' | cut -d. -f2)"
  if [ "$MAJOR" -gt 24 ] || { [ "$MAJOR" -eq 24 ] && [ "$MINOR" -ge 9 ]; }; then
    ok "node $NODE_VER"
  else
    bad "node $NODE_VER —— 太旧，需要 24.9 以上"; NODE_OK=0
  fi
else
  bad "没有 node"; NODE_OK=0
fi
if [ "$NODE_OK" = "0" ]; then
  say ""
  say "  装 node（任选一种）："
  say "    brew install node                 # 有 Homebrew 时最省事"
  say "    curl -fsSL https://fnm.vercel.app/install | bash && fnm install 24"
  say "  装完重开终端，再跑一次这个脚本。"
fi

if command -v dsh >/dev/null 2>&1; then
  ok "dsh $(dsh --version 2>/dev/null | head -1)"
else
  bad "没有 dsh"
  say ""
  say "  装 DSH（网页版内核）："
  say "    npm install -g @deepseek-ai/dsh"
  say "  装完执行 dsh --version 确认；npm 全局目录没进 PATH 时，把"
  say "    export PATH=\"\$(npm prefix -g)/bin:\$PATH\""
  say "  加进 ~/.zshrc 再重开终端。"
  say ""
  say "  （本脚本会继续出目录，但叫醒守护要等 dsh 装好才能测）"
fi

if [ "$NODE_OK" = "1" ]; then
  say ""
  say "=== 2/3 出工作台目录：$TARGET ==="
  node "$HERE/播种.mjs" --到 "$TARGET" || { bad "播种失败，看上面的报错"; exit 1; }
else
  say ""
  say "=== 2/3 跳过播种（node 没装好）==="
  exit 1
fi

say ""
say "=== 3/3 下一步（照做就行）==="
say "  cd \"$TARGET\""
say "  open .                       # 先看一眼目录：引擎数据/ 工具/ skills/ 外壳/"
say "  dsh web                      # 起网页版，浏览器会自动开；先把地址栏那串 ?token=… 留着"
say "  node 叫醒守护.mjs --会话列表  # 另开一个终端，列出会话 id（要贴 token 就加 --token 那串）"
say "  # 把想叫的场景 id 填进 引擎数据/.dsh/场景记忆/_共享记忆/叫醒映射.json"
say "  node 叫醒守护.mjs            # 常驻：会自己开网页版 + 每 1.5 秒扫叫醒队列"
say ""
say "  详细说明（含开机自启、出问题怎么查）看同目录的 README-第一周.md"
say ""