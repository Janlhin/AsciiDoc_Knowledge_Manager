#requires -Version 7.4
<#
.SYNOPSIS
    Single PowerShell entry for `npm run build` (issue #657).

.DESCRIPTION
    Typecheck + production frontend build + worker asset check, in order.
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    & npm run typecheck
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & npx vp build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    & node scripts/check-worker-assets.mjs
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
