#requires -Version 7.4
<#
.SYNOPSIS
    Desktop end-to-end performance benchmark (release executable + WebView2 + real disk vault).

.DESCRIPTION
    Thin PowerShell entry point around scripts/perf-e2e.mjs. All measurements come
    from a real executable and a real vault; unavailable probes are recorded as
    not_run with a reason. The structured JSON report is written to -Out.
    Unbound --key=value arguments are also accepted for npm script forwarding.

.EXAMPLE
    ./scripts/perf-e2e.ps1 -Vault "D:\vaults\corpus-1000" -ColdVault "D:\vaults\empty" -AllowVaultWrite

.EXAMPLE
    npm run perf:e2e -- --vault="D:\vaults\corpus-1000" --cold-vault="D:\vaults\empty"
#>
param(
    [string]$Exe,
    [string]$Vault,
    [string]$ColdVault,
    [string]$Out,
    [int]$Port = 9446,
    [switch]$Attach,
    [int]$Rounds = 3,
    [switch]$AllowVaultWrite,
    [string]$IncrementalTarget,
    [int]$Timeout = 30000
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'perf-e2e.mjs'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) {
    throw "Benchmark runner not found: $runner"
}

# PowerShell -File binds `--out=D:/path` as -Out "D:" and leaves `/path` in $args.
$driveBound = @(
    @{ Name = 'Exe'; Value = $Exe },
    @{ Name = 'Vault'; Value = $Vault },
    @{ Name = 'ColdVault'; Value = $ColdVault },
    @{ Name = 'Out'; Value = $Out },
    @{ Name = 'IncrementalTarget'; Value = $IncrementalTarget }
) | Where-Object { $_.Value -match '^[A-Za-z]:$' } | Select-Object -First 1

$extraArgs = @($args)
$pending = $null
for ($i = 0; $i -lt $extraArgs.Count; $i++) {
    $extra = [string]$extraArgs[$i]
    if ($pending -ne $null) {
        $key = $pending.Key
        $val = $pending.Value + $extra
        $pending = $null
    } elseif ($extra -match '^--([a-z-]+)=([A-Za-z])$') {
        # PowerShell -File splits `--out=D:/path` into `--out=D` and `/path`.
        $pending = @{ Key = $Matches[1]; Value = $Matches[2] + ':' }
        continue
    } elseif ($extra -match '^--([a-z-]+)=(.*)$') {
        $key = $Matches[1]
        $val = $Matches[2]
    } elseif ($extra -eq '--attach') {
        $Attach = $true
        continue
    } elseif ($extra -eq '--allow-vault-write') {
        $AllowVaultWrite = $true
        continue
    } elseif ($driveBound -ne $null -and $extra.StartsWith('/')) {
        switch ($driveBound.Name) {
            'Exe' { $Exe = $Exe + $extra }
            'Vault' { $Vault = $Vault + $extra }
            'ColdVault' { $ColdVault = $ColdVault + $extra }
            'Out' { $Out = $Out + $extra }
            'IncrementalTarget' { $IncrementalTarget = $IncrementalTarget + $extra }
        }
        $driveBound = $null
        continue
    } else {
        throw "Unknown argument: $extra"
    }
    switch ($key) {
        'exe' { $Exe = $val }
        'vault' { $Vault = $val }
        'cold-vault' { $ColdVault = $val }
        'out' { $Out = $val }
        'port' { $Port = [int]$val }
        'rounds' { $Rounds = [int]$val }
        'timeout' { $Timeout = [int]$val }
        'incremental-target' { $IncrementalTarget = $val }
        default { throw "Unknown option: --$key" }
    }
}
if ($pending -ne $null) { throw "Incomplete option: --$($pending.Key)=$($pending.Value)" }

$nodeArgs = @($runner)
if ($Exe) { $nodeArgs += "--exe=$Exe" }
if ($Vault) { $nodeArgs += "--vault=$Vault" }
if ($ColdVault) { $nodeArgs += "--cold-vault=$ColdVault" }
if ($Out) { $nodeArgs += "--out=$Out" }
$nodeArgs += "--port=$Port"
$nodeArgs += "--rounds=$Rounds"
$nodeArgs += "--timeout=$Timeout"
if ($Attach) { $nodeArgs += '--attach' }
if ($AllowVaultWrite) { $nodeArgs += '--allow-vault-write' }
if ($IncrementalTarget) { $nodeArgs += "--incremental-target=$IncrementalTarget" }

$root = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $root
try {
    & node @nodeArgs
    $code = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $code
