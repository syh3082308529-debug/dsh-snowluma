#Requires -Version 5.1
<#
.SYNOPSIS
    把 dsh-snowluma 安装到本机 DSH desktop profile。

.DESCRIPTION
    1. 检查 dist/ 已构建；
    2. 用 DSH 自带的 pnpm 把本包以 file: 依赖装进 profile；
    3. 把包名写进 profile package.json 的 dsh.profile.bundles；
    4. 备份被改动的文件，失败时回滚。

.PARAMETER Source
    插件源码目录（默认是本脚本的上一级目录）。

.PARAMETER Profile
    DSH profile 目录（默认 %USERPROFILE%\.dsh\profiles\desktop）。

.EXAMPLE
    pwsh -File .\scripts\install.ps1
#>
param(
    [string]$Source = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [string]$Profile = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop')
)

$ErrorActionPreference = 'Stop'
$PackageName = 'dsh-snowluma'

function Write-Step($message) { Write-Host "[install] $message" -ForegroundColor Cyan }
function Write-Ok($message) { Write-Host "[install] $message" -ForegroundColor Green }
function Fail($message) { Write-Host "[install] $message" -ForegroundColor Red; exit 1 }

# ── 0. 基本检查 ────────────────────────────────────────────────
if (-not (Test-Path (Join-Path $Source 'dist\index.js'))) {
    Fail "找不到 $Source\dist\index.js，请先在插件目录执行 pnpm install && pnpm build"
}
if (-not (Test-Path (Join-Path $Profile 'package.json'))) {
    Fail "找不到 DSH profile: $Profile"
}

# ── 1. 找 DSH 自带的 node / pnpm ──────────────────────────────
$runtimeRoot = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes'
$node = Get-ChildItem -Path $runtimeRoot -Recurse -Filter node.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match 'dependencies\\node\\' } | Select-Object -First 1
$pnpm = Get-ChildItem -Path $runtimeRoot -Recurse -Filter pnpm.mjs -ErrorAction SilentlyContinue |
    Select-Object -First 1

if (-not $node -or -not $pnpm) {
    $fallbackNode = Get-Command node -ErrorAction SilentlyContinue
    $fallbackPnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if (-not $fallbackNode -or -not $fallbackPnpm) {
        Fail "找不到 node / pnpm：既没有 DSH 运行时，也不在 PATH 里"
    }
    $nodeExe = $fallbackNode.Source
    $pnpmArgs = @()
} else {
    $nodeExe = $node.FullName
    $pnpmArgs = @($pnpm.FullName)
}

function Invoke-Pnpm([string[]]$Arguments) {
    $all = $pnpmArgs + $Arguments
    & $nodeExe @all
    if ($LASTEXITCODE -ne 0) { Fail "pnpm 执行失败（exit=$LASTEXITCODE）：pnpm $($Arguments -join ' ')" }
}

# ── 2. 备份 ────────────────────────────────────────────────────
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$pkgPath = Join-Path $Profile 'package.json'
$patchPath = Join-Path $Profile 'cordis.patch.yml'
$backupDir = Join-Path $env:TEMP "dsh-snowluma-backup-$stamp"
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
Copy-Item $pkgPath (Join-Path $backupDir 'package.json') -Force
if (Test-Path $patchPath) { Copy-Item $patchPath (Join-Path $backupDir 'cordis.patch.yml') -Force }
Write-Step "已备份 profile 配置到 $backupDir"

try {
    # ── 3. pnpm add file: ──────────────────────────────────────
    $fileSpec = "file:$($Source -replace '\\','/')"
    Write-Step "pnpm add $fileSpec（在 $Profile）"
    Push-Location $Profile
    try {
        $env:CI = 'true'
        Invoke-Pnpm @('add', $fileSpec)
    } finally {
        Pop-Location
        Remove-Item Env:\CI -ErrorAction SilentlyContinue
    }

    # ── 4. 写入 dsh.profile.bundles ────────────────────────────
    $pkg = Get-Content $pkgPath -Raw | ConvertFrom-Json
    if (-not $pkg.dsh) { $pkg | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) }
    if (-not $pkg.dsh.profile) { $pkg.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) }
    if (-not $pkg.dsh.profile.bundles) {
        $pkg.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @()
    }
    $bundles = @($pkg.dsh.profile.bundles)
    if ($bundles -notcontains $PackageName) {
        $pkg.dsh.profile.bundles = @($bundles + $PackageName)
        $json = $pkg | ConvertTo-Json -Depth 20
        [System.IO.File]::WriteAllText($pkgPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
        Write-Step "已把 $PackageName 写入 dsh.profile.bundles"
    } else {
        Write-Step "dsh.profile.bundles 里已有 $PackageName，跳过"
    }

    # JSON 校验：解析失败就别留个坏文件给 DSH
    $null = Get-Content $pkgPath -Raw | ConvertFrom-Json

    Write-Ok '安装完成。'
    Write-Ok 'DSH 会监听 profile 配置，通常约 2 秒自动热加载；没生效再重启桌面端。'
    Write-Ok '下一步：'
    Write-Host '  1) 确认 SnowLuma 在运行、OneBot wsServers 已启用（默认 127.0.0.1:3001）；'
    Write-Host '  2) 把 SnowLuma 的 accessToken 填到 profile 的 cordis.patch.yml（dsh-snowluma 节点）；'
    Write-Host '  3) 日志里应出现 [dsh-snowluma] 插件已启动 / OneBot forward 已连接；'
    Write-Host '  4) 在 QQ 私聊发一句话验证。'
    Write-Host ''
    Write-Host "如需回滚：Copy-Item '$backupDir\package.json' '$pkgPath' -Force"
    Write-Host "卸载：pwsh -File .\scripts\uninstall.ps1"
} catch {
    Write-Host "[install] 出错：$($_.Exception.Message)" -ForegroundColor Red
    Copy-Item (Join-Path $backupDir 'package.json') $pkgPath -Force
    Write-Host "[install] 已回滚 profile/package.json" -ForegroundColor Yellow
    exit 1
}
