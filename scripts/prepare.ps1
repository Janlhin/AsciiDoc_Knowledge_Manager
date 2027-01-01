#requires -Version 7.4
<#
.SYNOPSIS
    Thin PowerShell entry for `npm run prepare` (issue #657): install Husky
    hooks when a git checkout is present, no-op otherwise (e.g. npm pack).
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    if (Test-Path -LiteralPath (Join-Path $repoRoot '.git')) {
        & npx husky
        exit $LASTEXITCODE
    }
    Write-Host '[prepare] no .git directory — skipping husky' -ForegroundColor DarkGray
    exit 0
}
finally {
    Pop-Location
}
