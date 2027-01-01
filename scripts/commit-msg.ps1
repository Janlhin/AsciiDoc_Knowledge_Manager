#requires -Version 7.4
<#
.SYNOPSIS
    Repository commit-msg gate (issue #658) - the single target of .husky/commit-msg.

.DESCRIPTION
    Thin forwarding shell: runs `npx commitlint --edit <message-file>` against the
    message file Git passes to the hook, so the hook itself stays a one-liner and
    all business logic lives in scripts/*.ps1.

.PARAMETER MessageFile
    Path to the commit message file (`.git/COMMIT_EDITMSG` or the hook's $1).
#>
param(
    [Parameter(Position = 0)]
    [string]$MessageFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($MessageFile)) {
    Write-Host 'commit-msg: missing message file argument (usage: commit-msg.ps1 <path>)' -ForegroundColor Red
    exit 1
}
if (-not (Test-Path -LiteralPath $MessageFile -PathType Leaf)) {
    Write-Host "commit-msg: message file not found: $MessageFile" -ForegroundColor Red
    exit 1
}

& npx commitlint --edit $MessageFile
exit $LASTEXITCODE
