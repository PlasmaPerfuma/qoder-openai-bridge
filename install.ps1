<#
  qoder-bridge 安装脚本（Windows / PowerShell 5.1+）

  做四件事：
    1. 找到 node.exe（PATH 优先，其次 DSH runtime 自带）
    2. 按本机路径渲染 templates/*.vbs.tpl -> start-bridge-silent.vbs / start-watchdog-silent.vbs
    3. 登记开机自启（HKCU Run：QoderBridge / QoderBridgeWatchdog）
    4. 起桥 + 起守护，并打一次 /healthz 验证

  用法：
    powershell -ExecutionPolicy Bypass -File install.ps1
    powershell -ExecutionPolicy Bypass -File install.ps1 -Root D:\qoder-bridge -Node C:\nodejs\node.exe -Port 8788
    powershell -ExecutionPolicy Bypass -File install.ps1 -NoAutostart
#>
param(
  [string]$Root = $PSScriptRoot,
  [string]$Node = "",
  [int]$Port = 8788,
  [switch]$NoAutostart
)

$ErrorActionPreference = 'Stop'
if (-not $Root) { $Root = (Get-Location).Path }
$Root = (Resolve-Path -LiteralPath $Root).Path

# ---- 1. node ----
if (-not $Node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $Node = $cmd.Source }
  else {
    $cand = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path -LiteralPath $cand) { $Node = $cand }
  }
}
if (-not $Node -or -not (Test-Path -LiteralPath $Node)) {
  throw '找不到 node.exe。请装 Node >= 22.13，或用 -Node C:\path\to\node.exe 指定。'
}
$ver = & $Node --version
Write-Host "[info] node : $Node ($ver)"
if ([int](($ver -replace '^v','').Split('.')[0]) -lt 22) {
  Write-Warning "Node $ver 偏旧，桥按 >= 22.13 开发和验证。"
}

# ---- 2. Qoder CLI 预检（不阻断） ----
$cli = Join-Path $env:LOCALAPPDATA 'Programs\Qoder CN\Qoder CN.exe'
if (-not (Test-Path -LiteralPath $cli)) {
  Write-Warning "没找到 Qoder CN CLI：$cli"
  Write-Warning '桥靠它干活，请先安装并登录 Qoder CN。也可用 QODER_CLI 或 data/config.json 指定。'
}

foreach ($d in @('logs','data')) {
  New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null
}

# ---- 3. 渲染静默启动器 ----
$map = @{ '@BASE@' = $Root; '@NODE@' = $Node; '@PORT@' = [string]$Port }
foreach ($pair in @(@('start-bridge-silent.vbs.tpl','start-bridge-silent.vbs'), @('start-watchdog-silent.vbs.tpl','start-watchdog-silent.vbs'))) {
  $tpl = Join-Path $Root ('templates\' + $pair[0])
  if (-not (Test-Path -LiteralPath $tpl)) { throw "缺模板：$tpl" }
  $text = Get-Content -LiteralPath $tpl -Raw -Encoding UTF8
  foreach ($k in $map.Keys) { $text = $text.Replace($k, $map[$k]) }
  $out = Join-Path $Root $pair[1]
  [System.IO.File]::WriteAllText($out, $text, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "[info] 渲染 $($pair[1])"
}

# ---- 4. 语法自检 ----
& $Node --check (Join-Path $Root 'bridge.cjs')
if ($LASTEXITCODE -ne 0) { throw 'bridge.cjs 语法检查失败' }

# ---- 5. 开机自启 ----
if (-not $NoAutostart) {
  $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  New-Item -Path $run -Force | Out-Null
  Set-ItemProperty -Path $run -Name 'QoderBridge' -Value ('wscript.exe "' + (Join-Path $Root 'start-bridge-silent.vbs') + '"')
  Set-ItemProperty -Path $run -Name 'QoderBridgeWatchdog' -Value ('wscript.exe "' + (Join-Path $Root 'start-watchdog-silent.vbs') + '"')
  Write-Host '[info] 已登记开机自启：QoderBridge / QoderBridgeWatchdog'
} else {
  Write-Host '[info] 跳过开机自启'
}

# ---- 6. 起桥 + 验证 ----
$probe = "http://127.0.0.1:$Port/healthz"
function Test-Bridge {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $probe -TimeoutSec 3 -ErrorAction Stop
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if (Test-Bridge) {
  Write-Host "[info] 端口 $Port 上已有桥在跑，跳过启动（换代码请先停旧进程）"
} else {
  Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + (Join-Path $Root 'start-bridge-silent.vbs') + '"') | Out-Null
  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 1500
    if (Test-Bridge) { $ok = $true; break }
  }
  if ($ok) { Write-Host "[ok] 桥已启动：$probe" }
  else { Write-Warning "60s 内没起来，看 $Root\logs\bridge-stdout.log" }
}

# ---- 7. 起守护（自带 pid 单实例保护） ----
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + (Join-Path $Root 'start-watchdog-silent.vbs') + '"') | Out-Null
Write-Host "[ok] 守护已启动，日志 $Root\logs\watchdog.log"
Write-Host '[done] 接 DSH 的 provider 配置见 README「接到 DSH」。'
