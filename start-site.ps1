# 启动正式站点（固定 8790 + data 目录，避免连到测试实例）
# 用法：在 v4 目录执行  .\start-site.ps1    （Ctrl+C 停止）
param([int]$Port = 8790)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$env:PROVIDER_MODE = 'live'
$env:PORT = "$Port"
$env:DATA_DIR = 'data'

Write-Host "启动错题本：http://127.0.0.1:$Port" -ForegroundColor Cyan
Write-Host "关闭窗口或 Ctrl+C 即停止服务" -ForegroundColor DarkGray
pnpm start -w apps/server
