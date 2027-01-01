#requires -Version 7.4
<#
.SYNOPSIS
    Single PowerShell entry for `npm run verify` (issue #657).

.DESCRIPTION
    Fast-to-slow ordered gate chain. Each step is checked via $LASTEXITCODE
    and aborts immediately on failure. Duplicates from the old inline `&&`
    chain are merged: the test suite runs once (with coverage thresholds
    enforced) and TypeScript is checked once before the production build.
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    $steps = @(
        'lint',
        'lint:styles',
        'typecheck',
        'typecheck:scripts',
        'verify:commands',
        'verify:doc-links',
        'verify:format-libs',
        'verify:json-schemas',
        'verify:import-boundaries',
        'verify:orphan-modules',
        'verify:class-styles',
        'verify:coverage-ratchet',
        'verify:frame-budget',
        'test:coverage'
    )
    foreach ($step in $steps) {
        Write-Host "[verify] npm run $step" -ForegroundColor DarkGray
        & npm run $step
        if ($LASTEXITCODE -ne 0) {
            Write-Host "[verify] FAILED at $step (exit $LASTEXITCODE)" -ForegroundColor Red
            exit $LASTEXITCODE
        }
    }
    # Production build without re-running tsc (already passed as `typecheck`).
    Write-Host '[verify] vp build' -ForegroundColor DarkGray
    & npx vp build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Write-Host '[verify] check-worker-assets' -ForegroundColor DarkGray
    & node scripts/check-worker-assets.mjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Write-Host '[verify] OK' -ForegroundColor Green
    exit 0
}
finally {
    Pop-Location
}
