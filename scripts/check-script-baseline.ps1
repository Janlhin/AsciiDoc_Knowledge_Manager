#requires -Version 7.4
<#
.SYNOPSIS
    Mechanical gate for the PowerShell script baseline (issue #711).

.DESCRIPTION
    Runs against the git index (tracked files only) and reports every violation:

      1. PowerShell header baseline - each tracked *.ps1 must
         - start with `#requires -Version 7.4` on line 1,
         - contain `Set-StrictMode -Version Latest`,
         - contain `$ErrorActionPreference = 'Stop'`,
         - be saved as UTF-8 without BOM.
      2. Batch ban - zero tracked *.cmd / *.bat files.
      3. Pwsh entry coverage - every package.json script that delegates to a
         *.ps1 must call it as `pwsh -NoProfile -File <target>.ps1` and the
         target must exist in the repository.

    Exit code 0 when clean, 1 when any violation is found. No external
    dependencies beyond git and PowerShell 7.4+.

.EXAMPLE
    pwsh -NoProfile -File scripts/check-script-baseline.ps1
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    $violations = [System.Collections.Generic.List[string]]::new()

    # Resolve git: rely on PATH first, then the standard Windows install locations
    # (hooks launched from GUI clients do not always inherit the shell PATH).
    $git = 'git'
    if ($null -eq (Get-Command git -ErrorAction SilentlyContinue) -and $IsWindows) {
        $candidates = @(
            (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
            (Join-Path $env:ProgramFiles 'Git\bin\git.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe')
        )
        foreach ($candidate in $candidates) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $git = $candidate; break }
        }
    }
    $tracked = @(& $git ls-files)
    if ($LASTEXITCODE -ne 0) {
        throw 'git ls-files failed - run this check inside a git working tree'
    }

    # 1. *.ps1 header baseline
    $ps1Files = @($tracked | Where-Object { $_ -like '*.ps1' })
    foreach ($rel in $ps1Files) {
        $full = Join-Path $repoRoot $rel
        $bytes = [System.IO.File]::ReadAllBytes($full)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
            $violations.Add("$rel : UTF-8 BOM present (must be BOM-less)")
        }
        $text = [System.Text.Encoding]::UTF8.GetString($bytes)
        $lines = $text -split "\r?\n"
        $firstLine = if ($lines.Length -gt 0) { $lines[0].Trim() } else { '' }
        if ($firstLine -notmatch '^#requires\s+-Version\s+7\.4$') {
            $violations.Add("$rel : line 1 must be '#requires -Version 7.4'")
        }
        if ($text -notmatch '(?m)^\s*Set-StrictMode\s+-Version\s+Latest\s*$') {
            $violations.Add("$rel : missing 'Set-StrictMode -Version Latest'")
        }
        if ($text -notmatch '(?m)^\s*\$ErrorActionPreference\s*=\s*[''"]Stop[''"]\s*$') {
            $violations.Add("$rel : missing `$ErrorActionPreference = 'Stop'")
        }
    }

    # 2. no tracked batch scripts
    $batchFiles = @($tracked | Where-Object { $_ -like '*.cmd' -or $_ -like '*.bat' })
    foreach ($rel in $batchFiles) {
        $violations.Add("$rel : tracked .cmd/.bat script is forbidden (use PowerShell 7.4+)")
    }

    # 3. package.json scripts that delegate to *.ps1 go through pwsh -NoProfile -File
    $pkgPath = Join-Path $repoRoot 'package.json'
    $pkg = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
    $pwshEntries = 0
    foreach ($prop in $pkg.scripts.PSObject.Properties) {
        $name = $prop.Name
        $value = [string]$prop.Value
        if ($value -notmatch '\.ps1') { continue }
        $pwshEntries++
        if ($value -notmatch '^pwsh\s+-NoProfile\s+-File\s+(?<target>\S+\.ps1)$') {
            $violations.Add("package.json scripts.$name : .ps1 entry must be invoked via 'pwsh -NoProfile -File <path>'")
            continue
        }
        $target = $Matches['target']
        if (-not (Test-Path -LiteralPath (Join-Path $repoRoot $target) -PathType Leaf)) {
            $violations.Add("package.json scripts.$name : target not found: $target")
        }
    }

    if ($violations.Count -gt 0) {
        Write-Host "check-script-baseline: $($violations.Count) violation(s)" -ForegroundColor Red
        foreach ($v in $violations) { Write-Host "  - $v" -ForegroundColor Red }
        exit 1
    }

    Write-Host "OK: $($ps1Files.Count) .ps1 baseline head(s) clean, 0 .cmd/.bat tracked, $pwshEntries pwsh npm entr(ies) valid"
    exit 0
}
finally {
    Pop-Location
}
