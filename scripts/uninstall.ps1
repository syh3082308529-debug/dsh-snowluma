#Requires -Version 5.1
<#
.SYNOPSIS
    从 DSH desktop profile 卸载 dsh-snowluma。
#>
param(
    [string]$Profile = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop')
)

$ErrorActionPreference = 'Stop'
$PackageName = 'dsh-snowluma'

function Write-Step($message) { Write-Host "[uninstall] $message" -ForegroundColor Cyan }

if (-not (Test-Path (Join-Path $Profile 'package.json'))) {
    Write-Host "[uninstall] 找不到 profile: $Profile" -ForegroundColor Red
    exit 1
}

$runtimeRoot = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes'
$node = Get-ChildItem -Path $runtimeRoot -Recurse -Filter node.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match 'dependencies\\node\\' } | Select-Object -First 1
$pnpm = Get-ChildItem -Path $runtimeRoot -Recurse -Filter pnpm.mjs -ErrorAction SilentlyContinue |
    Select-Object -First 1

$pkgPath = Join-Path $Profile 'package.json'
Copy-Item $pkgPath "$pkgPath.bak" -Force

if ($node -and $pnpm) {
    Write-Step 'pnpm remove dsh-snowluma'
    Push-Location $Profile
    try {
        $env:CI = 'true'
        & $node.FullName $pnpm.FullName remove $PackageName
    } finally {
        Pop-Location
        Remove-Item Env:\CI -ErrorAction SilentlyContinue
    }
} else {
    Write-Step '未找到 DSH 自带的 pnpm，跳过依赖移除（可手动 pnpm remove）'
}

# 从 bundles 里摘掉
$pkg = Get-Content $pkgPath -Raw | ConvertFrom-Json
if ($pkg.dsh -and $pkg.dsh.profile -and $pkg.dsh.profile.bundles) {
    $pkg.dsh.profile.bundles = @($pkg.dsh.profile.bundles | Where-Object { $_ -ne $PackageName })
    $json = $pkg | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($pkgPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
    Write-Step '已从 dsh.profile.bundles 移除'
}
$null = Get-Content $pkgPath -Raw | ConvertFrom-Json
Write-Host '[uninstall] 完成，重启 DSH 桌面端生效。' -ForegroundColor Green
