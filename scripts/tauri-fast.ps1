#requires -Version 7.4
# Issue #307: fast iterative Tauri build without changing the distribution
# [profile.release] in src-tauri/Cargo.toml. Tauri CLI 2.13.1 has no --profile
# flag, so we override the release profile via Cargo env vars for this process
# only, then forward every argument to `npm run tauri build`.
Set-StrictMode -Version Latest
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
} finally {
  foreach ($k in $keys) {
    [Environment]::SetEnvironmentVariable($k, $backup[$k], "Process")
  }
}
exit $code
