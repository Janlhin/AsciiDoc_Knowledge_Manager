# Security Policy

ADKM is a local-first desktop application that reads and writes user-selected folders. Security reports are welcome.

## Supported versions

ADKM is currently in active alpha. Security fixes are handled on the default branch first.

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories:

<https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/security/advisories/new>

Do not open a public issue for vulnerabilities involving file access, path traversal, plugin execution, updater behavior, or secret exposure.

Helpful details include:

- Operating system
- ADKM commit or version
- Reproduction steps
- Whether the issue requires a malicious vault, a malicious plugin, or only normal user interaction
- Any relevant logs or screenshots

## Areas of special concern

- Vault path traversal
- File deletion, rename, and external modification races
- Plugin loading and compatibility shims
- Tauri command boundaries
- Updater signing and release artifacts
- Accidental inclusion of private vault data or signing keys

## Current trust model and known boundaries (tracked in #117)

The desktop backend enforces native gates that renderer code cannot grant to
itself. Follow issue #117: <https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/issues/117>.

- **Credential store unlock is window- and idle-scoped.** `SECRETS_UNLOCKED`
  (`src-tauri/src/commands/secret.rs`) starts locked and resets when the main
  window closes (auxiliary preview windows do not end the session) or after
  15 minutes without secret access. There is no background timer: the timeout
  is cleared lazily on the next unlock-state check, and all accesses share the
  same gate decision. `secret_unlock` shows a native confirmation dialog;
  `secret_is_unlocked` reports the current backend state on every access, and
  the renderer triggers `secret_unlock` again after a reset (including when a
  command reports that access is locked). While locked, `secret_get`,
  `secret_set`, and `secret_delete` all refuse with a clear error. Overwriting
  an existing stored credential and deleting a credential each require a second
  native confirmation; a brand-new entry does not.
- **Plugin trust is enforced by a persisted backend allowlist.** External
  scripts under `<vault>/.geode/plugins/` are identified as `name@hash`
  (filename plus content hash) and approved through `plugin_trust_prompt`
  (`src-tauri/src/commands/plugins.rs`), which persists approved identities.
  Already-approved identities pass without another dialog; new or changed
  scripts require a fresh confirmation. Requests with an empty pending list are
  denied, not approved, and large pending sets are confirmed in batches so
  every approved identity is actually shown to the user. Each batch is persisted
  as it is confirmed: if a later batch is declined, earlier approved batches
  stay on the backend and will not prompt again on the next load, while the
  renderer's pending list marks the declined batch and subsequent entries as
  untrusted. In the Tauri webview, `loadExternal` (`src/core/plugins.ts`)
  confirms the backend allowlist before evaluating even a file recorded as
  trusted in renderer localStorage, so a forged local record cannot bypass the
  gate; declining the prompt leaves the script unloaded. In a plain browser
  (dev server), localStorage trust remains the degraded fallback.
- **Backup targets are approved by native picker and referenced by opaque
  token.** The renderer never passes an absolute write or delete target. A
  backup directory is chosen through a native folder picker and added to the
  persisted backend allowlist; later list/delete/begin calls resolve a session
  token under that approved directory. Only app-named backup artifacts (`.zip`,
  `.adkmenc`, `.manifest.json`) may be listed or deleted; deleting a backup
  requires a native confirmation.
- **Restore is create-only by default behind a mandatory native gate.** The
  restore target is created through a native folder picker; `restore_confirm`
  is a required native confirmation before any write. Existing files are
  counted as skipped and are not replaced unless the user explicitly approved
  that conflict after seeing its diff (#401); an approved overwrite is written
  atomically and the replaced original is first copied to
  `<target>/.adkm-restore-undo/<session>/` so it stays reversible.
  `restore_read_existing` backs the preview and only reads inside the session
  target (oversized files are reported uncomparable, never sent). Traversal and
  absolute paths are refused on every read and write path.
- **Remaining boundary: code provenance inside one WebView.** The allowlist
  decides *which* local plugin scripts may be approved, not how they are
  isolated. Approved plugins still run as unsandboxed JavaScript in the same
  WebView as the application, so process-internal application code and plugin
  code cannot be separated by an OS process boundary, and a compromised
  renderer or approved plugin shares that context. Isolating plugin execution
  in a sandboxed iframe is tracked separately in issue #236
  (<https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/issues/236>).

## Renderer Content Security Policy (CSP)

The Tauri webview CSP lives in `src-tauri/tauri.conf.json` under
`app.security.csp`; a unit test pins it so it cannot silently return to `null`.
It is intentionally scoped to what ADKM actually loads: bundled same-origin
assets, local vault bytes exposed as `blob:`/`data:` URLs, and Tauri IPC. No
CDN, remote font, analytics, or external script host is used.

Directive rationale:

- `default-src 'self'` — all application code and CSS are bundled assets; this
  is the deny-by-default fallback for directives not listed below.
- `script-src 'self' 'unsafe-inline' 'unsafe-eval'` — `'self'` loads the bundled
  chunks (including the lazy Asciidoctor worker chunk). `'unsafe-inline'` is
  required by the pre-hydration theme bootstrap in `index.html`; Tauri hashes
  bundled scripts at build time, but that inline bootstrap and runtime plugin
  markup are outside the generated bundle. `'unsafe-eval'` is required by the
  local plugin compatibility layer, which evaluates user-owned plugin code with
  `new Function(...)` (see `src/core/plugins.ts` and
  `src/compat/obsidian/loader.ts`). This is a deliberate compatibility
  exception: plugins are already unsandboxed by design, while untrusted note
  HTML is separately sanitized by DOMPurify. Removing it breaks Obsidian-plugin
  compatibility.
- `connect-src 'self' ipc: http://ipc.localhost ws://localhost:1420` — Tauri 2
  IPC commands and events (including `llm_stream`, `http_request`, and updater
  bridges) use the `ipc:` scheme / `http://ipc.localhost`. Desktop LLM and HTTP
  plugin traffic is performed in Rust commands, so the renderer does not need
  arbitrary remote hosts. `ws://localhost:1420` is only for the `tauri dev`
  Vite HMR socket (the configured `devUrl`); `'self'` does not reliably cover
  WebSocket schemes in all browsers. The browser-only `fetch` fallback in
  `core/llm/client.ts` runs outside the Tauri webview and is unaffected.
- `style-src 'self' 'unsafe-inline'` — bundled CSS plus React inline styles,
  runtime CSS custom properties, and Obsidian theme CSS injected at runtime.
  `app.security.dangerousDisableAssetCspModification` is set to `["style-src"]`
  so Tauri leaves this directive untouched. `index.html` carries an inline
  `<style>` for the first-frame theme colours, and Tauri's asset-CSP rewrite
  replaces it with a random `'nonce-…'` source appended to `style-src`; per the
  CSP spec a nonce makes the browser ignore `'unsafe-inline'`, which silently
  blocks every runtime-created `<style>` — CodeMirror's theme StyleModule and
  the Obsidian variable bridge — leaving the editor body un-styled and blank.
  With the rewrite disabled for `style-src` the directive stays exactly
  `'self' 'unsafe-inline'`, and the inline bootstrap style is still allowed.
- `img-src 'self' data: blob:` — favicon and bundled assets; `data:` covers the
  inline SVG callout icons in SCSS and raster images embedded by DOCX / PPTX /
  FB2 / MOBI / EPUB parsers; `blob:` covers local vault images read through
  `URL.createObjectURL`.
- `font-src 'self' data:` — the app uses system font stacks, not Google Fonts
  or a CDN. `data:` is kept for Obsidian themes that inline a font in CSS.
- `media-src 'self' blob: data:` — local audio/video attachments use blob URLs.
- `worker-src 'self' blob:` — Asciidoctor, DOCX, XLSX, and GPU layout workers
  are emitted as same-origin chunks; `blob:` is a dev/fallback source.
- `frame-src 'self' blob:` — EPUB.js serves spine documents via blob URLs, and
  PDF embeds in the reading view use blob-backed iframes.
- `object-src 'blob:'` — this is a deliberate narrowing, not a typo: the
  attachment viewer renders native PDFs through `<embed src="blob:...">`, so a
  strict `object-src 'none'` would break an existing preview. Remote, `self`,
  and `data:` objects remain blocked, and sanitized note previews strip
  `<object>`/`<embed>` entirely.
- `base-uri 'none'` and `form-action 'none'` — the app has no legitimate use
  for `<base>` or form submissions; both block common injection pivots.

This CSP is defense-in-depth, not a substitute for sanitization. Automated
checks verify the policy text and the build; they do not exercise WebView2
resource loading, so a real-window smoke test (image preview, PDF/EPUB, theme,
AsciiDoc preview, plugin load) is still required before release.

## E2E probes are build-gated (#407)

The `window.__geode*` hooks and `window.geode` installed by `src/main.tsx` are
test scaffolding for WebView2 E2E (which has no CDP), not a production API:
several write hooks call vault/rename/merge/backup paths directly, bypassing UI
confirmations. Their installer is guarded by
`import.meta.env.DEV === true || import.meta.env.VITE_ENABLE_PROBES === "1"`
(see `src/app/probeGate.ts`), so the default production build contains neither
the hooks nor their exclusive imports. Dev-server E2E gets them automatically;
a CDP-driven release E2E / perf harness must explicitly build with
`VITE_ENABLE_PROBES=1` and is never shipped as a normal release.
