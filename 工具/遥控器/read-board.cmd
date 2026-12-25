@echo off
chcp 65001 >nul
cd /d "%~dp0..\.."
node "%~dp0..\看板.mjs" 看 --json
