#requires -Version 7.4
<#
.SYNOPSIS
    Standard unsigned/verification desktop build (issue #607).

.DESCRIPTION
    `tauri.conf.json` has `createUpdaterArtifacts: true` and a checked-in
    updater public key, so a plain `npx tauri build` fails at the signing step
    when `TAURI_SIGNING_PRIVATE_KEY` is absent — even though the NSIS installer
    itself was produced. This entry explicitly disables updater artifacts so
    contributors and verification CI get a clean exit code on any machine,
    without touching the release configuration.

    Any extra arguments are forwarded to `npm run tauri build --`.
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

& npm run tauri build -- --config '{"bundle":{"createUpdaterArtifacts":false}}' @args
exit $LASTEXITCODE
