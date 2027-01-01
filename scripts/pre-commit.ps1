#requires -Version 7.4
<#
.SYNOPSIS
    Repository pre-commit gate (issue #701) - the single target of .husky/pre-commit.

.DESCRIPTION
    Runs, in order:
      1. `npx lint-staged`            - oxlint / stylelint on staged files;
      2. `scripts/check-script-baseline.ps1` - Pwsh baseline gate (issue #711);
      3. staged churn warning         - when the staged diff exceeds 400 changed
         lines (added + deleted, binary files excluded) prints a split hint.
         Advisory only: the exit code stays 0 (C37 "提交规模告警").

    Registered environment switches:
      ADKM_SKIP_COMMIT_SIZE=1  skip only the churn warning (never skips 1/2).
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ChurnThreshold = 400
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    # 1. staged-file lint
    & npx lint-staged
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    # 2. Pwsh baseline gate (issue #711)
    & (Join-Path $PSScriptRoot 'check-script-baseline.ps1')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    # 3. staged churn advisory (issue #701)
    if ($env:ADKM_SKIP_COMMIT_SIZE -eq '1') {
        Write-Host 'pre-commit: ADKM_SKIP_COMMIT_SIZE=1 - commit size warning skipped' -ForegroundColor DarkYellow
        exit 0
    }
    $git = 'git'
    if ($null -eq (Get-Command git -ErrorAction SilentlyContinue) -and $IsWindows) {
        foreach ($candidate in @(
            (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
            (Join-Path $env:ProgramFiles 'Git\bin\git.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe')
        )) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $git = $candidate; break }
        }
    }
    $added = 0
    $deleted = 0
    $files = 0
    foreach ($line in @(& $git diff --cached --numstat)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line -split "`t"
        if ($parts.Length -lt 3) { continue }
        $files++
        if ($parts[0] -ne '-') { $added += [int]$parts[0] }
        if ($parts[1] -ne '-') { $deleted += [int]$parts[1] }
    }
    $churn = $added + $deleted
    if ($churn -gt $ChurnThreshold) {
        Write-Host "pre-commit: 暂存变更 $churn 行（+$added / -$deleted，$files 个文件）超过 $ChurnThreshold 行阈值——建议拆分为多个原子提交。" -ForegroundColor Yellow
        Write-Host 'pre-commit: 确属不可拆分的大改动时可设 ADKM_SKIP_COMMIT_SIZE=1 跳过本提示（不跳过 lint 与基线检查）。' -ForegroundColor DarkYellow
    }
    else {
        Write-Host "pre-commit: 暂存变更 $churn 行（+$added / -$deleted，$files 个文件），未超过 $ChurnThreshold 行阈值" -ForegroundColor DarkGray
    }
    exit 0
}
finally {
    Pop-Location
}
