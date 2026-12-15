# 在线考试系统 · Windows 单机版 .env 初始化
# 由 start.bat 调用：生成随机密钥、探测本机局域网 IP、维护 PUBLIC_BASE_URL。
# 已存在 .env 时只更新 PUBLIC_BASE_URL 并补齐缺失的 CSRF_SECRET，不覆盖既有密钥。

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$envPath = Join-Path $root '.env'

function New-HexSecret([int]$byteCount) {
  $buffer = New-Object byte[] $byteCount
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($buffer)
  } finally {
    $rng.Dispose()
  }
  return (($buffer | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Get-LanIPv4 {
  $addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
      $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and
      $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|Docker|Hyper-V' -and
      $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)'
    } |
    Sort-Object -Property @{
      Expression = {
        if ($_.IPAddress -like '192.168.*') { 0 }
        elseif ($_.IPAddress -like '10.*') { 1 }
        else { 2 }
      }
    }
  $first = $addresses | Select-Object -First 1
  if ($first) { return $first.IPAddress }
  return 'localhost'
}

$lanIp = Get-LanIPv4

# 数据卷是否已存在：用于判断是否需要首次写入演示数据
docker volume inspect exam-system-lite_storage *> $null
$dataVolumeExists = ($LASTEXITCODE -eq 0)

$envExists = Test-Path $envPath
$firstRun = '0'
$state = 'UPDATED'

if (-not $envExists -and $dataVolumeExists) {
  # 有数据但 .env 丢失：不能生成新密码，否则原数据库无法连接
  $state = 'MISSING_BUT_DATA'
} elseif (-not $envExists) {
  $lines = @(
    '# 在线考试系统 · Windows 单机版（由 deploy/windows/start.bat 自动生成）',
    '# 本文件包含数据库密码与密钥，请勿提交到 Git 或外发。',
    "PUBLIC_BASE_URL=http://$lanIp",
    "POSTGRES_PASSWORD=$(New-HexSecret 24)",
    "SESSION_SECRET=$(New-HexSecret 32)",
    "CSRF_SECRET=$(New-HexSecret 32)",
    "APP_ENCRYPTION_KEY=$(New-HexSecret 32)",
    "COOKIE_SECURE=false",
    'AI_PROVIDER=mock'
  )
  [System.IO.File]::WriteAllLines($envPath, $lines, (New-Object System.Text.UTF8Encoding($false)))
  $firstRun = '1'
  $state = 'CREATED'
} else {
  $text = [System.IO.File]::ReadAllText($envPath)
  if ($text -match '(?m)^\s*PUBLIC_BASE_URL\s*=') {
    $text = [regex]::Replace($text, '(?m)^\s*PUBLIC_BASE_URL\s*=.*$', "PUBLIC_BASE_URL=http://$lanIp")
  } else {
    $text = $text.TrimEnd() + "`r`nPUBLIC_BASE_URL=http://$lanIp`r`n"
  }
  if ($text -notmatch '(?m)^\s*CSRF_SECRET\s*=') {
    $text = $text.TrimEnd() + "`r`nCSRF_SECRET=$(New-HexSecret 32)`r`n"
  }
  [System.IO.File]::WriteAllText($envPath, $text, (New-Object System.Text.UTF8Encoding($false)))
  if (-not $dataVolumeExists) { $firstRun = '1' }
}

Write-Output "LAN_IP=$lanIp"
Write-Output "FIRST_RUN=$firstRun"
Write-Output "ENV_STATE=$state"
