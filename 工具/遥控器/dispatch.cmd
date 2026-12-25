@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
node "%~dp0..\发消息.mjs" --from 命令 %*
