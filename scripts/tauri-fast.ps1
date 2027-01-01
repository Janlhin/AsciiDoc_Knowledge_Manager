# Issue #307: fast iterative Tauri build without changing the distribution
# [profile.release] in src-tauri/Cargo.toml. Tauri CLI 2.13.1 has no --profile
# flag, so we override the release profile via Cargo env vars for this process
# only, then forward every argument to `npm run tauri build`.
$ErrorActionPreference = "Stop"

$keys = @(
  "CARGO_PROFILE_RELEASE_CODEGEN_UNITS",
  "CARGO_PROFILE_RELEASE_LTO",
  "CARGO_PROFILE_RELEASE_OPT_LEVEL"
)
$backup = @{}
foreach ($k in $keys) {
  $backup[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
}

$code = 1
try {
  $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = "16"
  $env:CARGO_PROFILE_RELEASE_LTO = "thin"
  $env:CARGO_PROFILE_RELEASE_OPT_LEVEL = "1"
  Write-Host "[tauri:fast] release overrides: codegen-units=16, lto=thin, opt-level=1"
  & npm run tauri build -- @args
  $code = $LASTEXITCODE
  if ($code -eq 0) {
    $exe = Join-Path $PSScriptRoot '..\src-tauri\target\release\adkm.exe'
    if (Test-Path -LiteralPath $exe -PathType Leaf) {
      $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
      $marker = [ordered]@{
        profile = 'fast'
        optLevel = '1'
        lto = 'thin'
        codegenUnits = 16
        exeSha256 = $hash
        builtAt = (Get-Date).ToString('o')
      }
      $markerPath = Join-Path (Split-Path -Parent $exe) 'adkm.build-profile.json'
      $marker | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $markerPath -Encoding utf8
      Write-Host "[tauri:fast] build profile marker written: $markerPath (SHA256 $hash)" -ForegroundColor DarkYellow
    }
  }
} finally {
  foreach ($k in $keys) {
    [Environment]::SetEnvironmentVariable($k, $backup[$k], "Process")
  }
}
exit $code
