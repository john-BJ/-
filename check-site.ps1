# 一键自检：服务是否活着 + 演示账号能否登录
# 用法：在 v4 目录执行  .\check-site.ps1
param([int]$Port = 8790)

$base = "http://127.0.0.1:$Port"
try {
  $health = Invoke-RestMethod "$base/api/health" -TimeoutSec 5
  Write-Host "健康检查 OK：mode=$($health.mode)  storage=$($health.storage)  users=$($health.users)" -ForegroundColor Green
} catch {
  Write-Host "健康检查失败：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host "→ 服务没启动，或端口不对。请在 v4 目录执行 .\start-site.ps1" -ForegroundColor Yellow
  exit 1
}

try {
  $body = @{ email = 'demo@cuoti.local'; password = 'demo1234' } | ConvertTo-Json
  $login = Invoke-RestMethod "$base/api/auth/login" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10
  Write-Host "演示账号登录 OK：$($login.user.email)" -ForegroundColor Green
} catch {
  Write-Host "演示账号登录失败：$($_.Exception.Message)" -ForegroundColor Red
  if ($_.ErrorDetails.Message) { Write-Host $_.ErrorDetails.Message }
  exit 1
}

Write-Host ""
Write-Host "一切正常，用浏览器打开 $base" -ForegroundColor Cyan
