#!/bin/bash
# 双击就能常驻的叫醒守护。第一次用先 chmod +x 启动.command
cd "$(dirname "$0")" || exit 1
echo "工作目录：$PWD"
echo "（Ctrl+C 停止）"
exec node 叫醒守护.mjs "$@"