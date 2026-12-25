@echo off
rem 计划任务入口（避免 schtasks 里写死 node 路径的坑）：纯 ASCII 行，参数原样透传
node "%~dp0停滞扫描.mjs" %*