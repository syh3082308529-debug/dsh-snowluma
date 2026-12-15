#Requires -Version 5.1
<#
.SYNOPSIS
    重新构建后，把 dist 同步到 DSH profile 里已安装的 dsh-snowluma 副本。

.DESCRIPTION
    profile 用 pnpm 以 file: 依赖安装本包时，pnpm 会把文件硬链接/复制进
    node_modules/dsh-snowluma。**新增**的文件（比如新加的 bridge/proactive.js）
    不会自动出现在那边，插件加载时会报模块找不到。本脚本负责把 dist 覆盖过去，
    然后由你改一下 profile 的 cordis.patch.yml（任意配置值）触发 DSH 热重载。

.EXAMPLE
    pwsh -File .\scripts\sync-dist.ps1
#>
param(
    [string]$Source = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [string]$Profile = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop')
)

$ErrorActionPreference = 'Stop'
$installed = Join-Path $Profile 'node_modules\dsh-snowluma'

if (-not (Test-Path (Join-Path $Source 'dist\index.js'))) {
    Write-Host "[sync] 先执行 pnpm build" -ForegroundColor Red
    exit 1
}
if (-not (Test-Path $installed)) {
    Write-Host "[sync] profile 里没装 dsh-snowluma：$installed" -ForegroundColor Red
    exit 1
}

Remove-Item (Join-Path $installed 'dist') -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $Source 'dist') (Join-Path $installed 'dist') -Recurse -Force
# 新增的自带资源（表情包）也要同步，否则运行时会找不到文件
if (Test-Path (Join-Path $Source 'assets')) {
    Remove-Item (Join-Path $installed 'assets') -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Item (Join-Path $Source 'assets') (Join-Path $installed 'assets') -Recurse -Force
}
Copy-Item (Join-Path $Source 'cordis.patch.yml') (Join-Path $installed 'cordis.patch.yml') -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $Source 'README.md') (Join-Path $installed 'README.md') -Force -ErrorAction SilentlyContinue

Write-Host "[sync] dist 已同步到 $installed" -ForegroundColor Green
Write-Host '[sync] 改一下 profile 的 cordis.patch.yml（任一配置值）即可触发热重载。'
