#requires -Version 7.4
<#
.SYNOPSIS
    Permanently remove build outputs / caches and record before/after usage (issue #709).

.DESCRIPTION
    Build outputs and caches must be deleted from the command line (permanent
    deletion), never sent to the Recycle Bin. This script:

      - removes only the known artifact directories listed in $Artifacts;
      - uses `Remove-Item -LiteralPath ... -Recurse -Force` (no Recycle Bin);
      - measures total bytes of those directories before and after, plus the
        Windows Recycle Bin footprint when readable, and fails if any artifact
        directory remains non-empty;
      - writes a JSON audit record (default: temp dir) so repeated runs can be
        compared and the Recycle Bin footprint can be checked for growth.

.PARAMETER Out
    Path of the JSON audit record. Default: $env:TEMP/adkm-cleanup-last.json.
#>
param(
    [string]$Out = (Join-Path $env:TEMP 'adkm-cleanup-last.json')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$artifacts = @(
    'dist',
    'src-tauri/target',
    'node_modules/.cache',
    'coverage',
    '.vite'
)

function Get-DirBytes([string]$path) {
    if (-not (Test-Path -LiteralPath $path -PathType Container)) { return 0 }
    $sum = 0L
    foreach ($item in @(Get-ChildItem -LiteralPath $path -File -Recurse -Force -ErrorAction SilentlyContinue)) {
        $sum += $item.Length
    }
    return $sum
}

function Get-RecycleBinBytes {
    if (-not $IsWindows) { return $null }
    try {
        # Recycle Bin root is protected on some Windows setups; report $null if unreadable.
        $sum = 0L
        foreach ($item in @(Get-ChildItem -LiteralPath 'C:/$Recycle.Bin' -File -Recurse -Force -ErrorAction Stop)) {
            $sum += $item.Length
        }
        return $sum
    } catch {
        return $null
    }
}

Push-Location $repoRoot
try {
    $before = [ordered]@{}
    $beforeTotal = 0L
    foreach ($rel in $artifacts) {
        $bytes = Get-DirBytes $rel
        $before[$rel] = $bytes
        $beforeTotal += $bytes
    }
    $recycleBefore = Get-RecycleBinBytes

    foreach ($rel in $artifacts) {
        if (Test-Path -LiteralPath $rel) {
            Remove-Item -LiteralPath $rel -Recurse -Force
        }
    }

    $after = [ordered]@{}
    $afterTotal = 0L
    $leftover = [System.Collections.Generic.List[string]]::new()
    foreach ($rel in $artifacts) {
        $bytes = Get-DirBytes $rel
        $after[$rel] = $bytes
        $afterTotal += $bytes
        if ($bytes -gt 0) { $leftover.Add($rel) }
    }
    $recycleAfter = Get-RecycleBinBytes

    $record = [ordered]@{
        at = (Get-Date).ToString('o')
        mode = 'permanent-commandline-delete'
        artifacts = $artifacts
        beforeBytes = $before
        afterBytes = $after
        beforeTotal = $beforeTotal
        afterTotal = $afterTotal
        recycleBinBytesBefore = $recycleBefore
        recycleBinBytesAfter = $recycleAfter
        recycleBinUnchanged = ($null -eq $recycleBefore -or $null -eq $recycleAfter -or $recycleAfter -le $recycleBefore)
    }
    $record | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $Out -Encoding utf8
    Write-Host "clean-build-artifacts: $beforeTotal -> $afterTotal bytes (record: $Out)" -ForegroundColor DarkGray
    Write-Host "clean-build-artifacts: recycle bin $recycleBefore -> $recycleAfter bytes (permanent delete, no recycle bin writes)" -ForegroundColor DarkGray

    if ($leftover.Count -gt 0) {
        Write-Host "clean-build-artifacts: leftover non-empty artifacts: $($leftover -join ', ')" -ForegroundColor Red
        exit 1
    }
    if ($record.recycleBinUnchanged -eq $false) {
        Write-Host 'clean-build-artifacts: recycle bin footprint grew during cleanup (unexpected)' -ForegroundColor Yellow
        exit 1
    }
    Write-Host 'OK: build artifacts permanently removed; recycle bin footprint did not grow' -ForegroundColor Green
    exit 0
}
finally {
    Pop-Location
}
