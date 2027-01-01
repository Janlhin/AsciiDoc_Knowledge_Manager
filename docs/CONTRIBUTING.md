# Contributing to ADKM

Thanks for taking the time to improve ADKM.

ADKM is still in active alpha, so the best contributions are focused, well-scoped changes that preserve the local-first AsciiDoc + Markdown vault contract.

## Good first contribution areas

- Documentation fixes
- Reproducible bug reports
- Small UI fidelity improvements
- Focused Obsidian compatibility fixes
- Tests for existing behavior
- Performance probes that make regressions easier to catch

## Before you start

Please read:

- [README.adoc](../README.adoc)
- [DEVELOPMENT.adoc](DEVELOPMENT.adoc)
- [internal/ARCHITECTURE.adoc](internal/ARCHITECTURE.adoc)
- [internal/OBSIDIAN-COMPAT.adoc](internal/OBSIDIAN-COMPAT.adoc), if your change touches plugin compatibility

## Local setup

```sh
npm install
npm run dev
```

For desktop development:

```sh
npm run tauri dev
```

## Required checks

Before submitting a PR, run at least:

```sh
npm run typecheck
npm run build
```

If you touch a feature with an existing calibration script, run that script too. For example:

```sh
node .calibration/r78-e2e.mjs
```

## Architecture rules

- `src/core` must stay framework-free and must not import feature or app code.
- Feature modules should not import other feature modules.
- `src/compat` is isolated compatibility code and must not be imported by first-party features.
- User notes are plain `.md` or `.adoc` files sharing one local vault. Be extremely conservative around file writes, rename propagation, editor transactions, and vault IO.
- Add or preserve `data-testid` attributes for UI that needs E2E coverage.
- Every module under `src/` must be reachable from the production entry (`npm run verify:orphan-modules` enforces it). When splitting a file into modules or resolving a full-merge conflict over a split PR, state in the PR/commit description which side is kept and delete the other — never leave two copies of the same implementation or the same `data-testid` behind.

## Legal and compatibility boundaries

- Do not copy proprietary Obsidian source code or assets.
- Do not commit private vault contents.
- Do not commit updater signing keys or local secrets.
- Do not vendor community plugin bundles into the repository unless their license and inclusion have been explicitly reviewed.
- Keep compatibility work based on public APIs, observable behavior, or original tests.

## Desktop builds and signing

`tauri.conf.json` enables updater artifacts (`createUpdaterArtifacts: true`) with a checked-in public key. A plain `npx tauri build` therefore fails unless `TAURI_SIGNING_PRIVATE_KEY` is set — even after the NSIS installer was produced (#607). For local/verification builds use `npm run tauri:unsigned` (via `scripts/tauri-build-unsigned.ps1`), which disables updater signing and exits 0 without the maintainer's private key. Signed release builds require the private key; see `docs/release-checklist.adoc`.

## Commit style

The existing history often uses:

```text
feat(r276): short description
docs(r276): short description
```

For general contributions, a conventional prefix such as `fix:`, `feat:`, `docs:`, or `test:` is fine.

