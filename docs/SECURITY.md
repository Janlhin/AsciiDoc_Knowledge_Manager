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

This section records the known trade-offs raised in issue #117
(<https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/issues/117>). The
bullets below describe how the current code behaves, not a target design.
Issue #117 chooses **Option B: register the trade-offs in writing only, with
no behavior change**; the backend-hardening option (A) is left for a separate
decision and PR.

### Root cause: one WebView, no script-origin distinction

The renderer application script and vault plugin scripts run in the same Tauri
WebView. The backend cannot distinguish "app code" from plugin code in that
WebView, and the CSP allows `script-src 'unsafe-eval'` (see
"Renderer Content Security Policy (CSP)" below) so user-owned plugins are
evaluated with `new Function(...)` in the same context.

Therefore the native dialogs described here are **not enforcement gates**: the
backend only supplies a dialog, while the renderer decides when to call it,
what arguments to pass, and whether to trust or evaluate a script. This layer
guards against accidental misuse, not against a malicious vault or plugin that
deliberately manipulates the renderer's call path or skips it.

### Plugin trust: dialog only, approval decided by the renderer

- `plugin_trust_prompt` (`src-tauri/src/commands/plugins.rs`, registered in
  `src-tauri/src/main.rs`) shows a native confirm and returns a single boolean
  for the whole `names` slice supplied by the renderer. The backend keeps no
  approved-plugin list, does not verify which files will actually be evaluated,
  and cannot enforce that a prompt was shown for every file.
- The original behavior reported in #117 returned `true` for an empty list
  (no dialog, effectively approved). That specific defect has since been fixed:
  an empty list now returns `false` (deny). The trust boundary itself is still
  the same — the renderer (`src/core/plugins.ts`) decides which files are
  pending, holds the trust records on the renderer side per vault root plus
  file hash, and decides whether to call `plugin_trust_prompt` before
  `evaluateExternalFile`.
- The dialog displays at most the first 20 names (`names.iter().take(20)`).
  Approval is a single yes/no for the entire list passed in by the caller, not
  per-file batched confirmation: a caller passing more than 20 names gets a
  truncated display but an all-or-nothing approval.

### Credential unlock: once unlocked, valid for the process lifetime

- `SECRETS_UNLOCKED` (`src-tauri/src/commands/secret.rs`) is a single global
  `AtomicBool`. `secret_unlock` shows a native confirmation dialog and sets it
  to `true` on approval; while locked, `secret_get`, `secret_set`, and
  `secret_delete` all refuse with a clear error. Overwriting an existing stored
  credential and deleting a credential each require a second native
  confirmation; a brand-new entry does not.
- Nothing sets the flag back to `false`: there is no timer, no window-close
  relock (see `on_window_event` in `src-tauri/src/main.rs`), and no session-end
  reset. It stays `true` until the process exits. Any vault plugin loaded
  afterwards (`.geode/plugins/*.js`, read by `vault_plugin_files` and evaluated
  by the renderer) can then call `secret_get` and read all stored API keys in
  the `adkm` credential namespace.
- This is an explicit compatibility trade-off, documented in the root-cause
  comment at `src-tauri/src/commands/secret.rs`: renderer script cannot be
  distinguished from app code in one WebView.

### Other boundaries

- **Backup targets are approved by native picker and referenced by opaque
  token.** The renderer never passes an absolute write or delete target. A
  backup directory is chosen through a native folder picker and added to the
  persisted backend allowlist; later list/delete/begin calls resolve a session
  token under that approved directory. Only app-named backup artifacts (`.zip`,
  `.adkmenc`, `.manifest.json`) may be listed or deleted; deleting a backup
  requires a native confirmation.
- **Restore is create-only behind a mandatory native gate.** The restore target
  is created through a native folder picker; `restore_confirm` is a required
  native confirmation before any write. Existing files are counted as skipped
  and are never overwritten; traversal and absolute paths are refused.

### Decision, Option A direction, and review conditions

- **Decision (#117, Option B):** document the two trade-offs above; do not
  change runtime behavior in this issue. The risk is unchanged, but it is no
  longer implicit. Resolving it requires a separate frontend-contract change
  (plugin loading flow and AI settings), so it is out of scope for a backend
  refactor.
- **Option A (not implemented here):**
  - *Plugin trust:* persist an approved-plugin list in the backend (together
    with the trusted-vault state in `security-state.json`, or in a dedicated
    file), make the trust decision in the backend, never treat an empty list as
    approval, and confirm in batches instead of truncating to 20 names and
    approving the whole list.
  - *Secret unlock:* reset the unlock on window close / session end or after a
    timeout, or require a fresh native confirmation on every `secret_get` read
    (with renderer-side caching to keep the user-visible cost low).
- **Review conditions:** revisit this section when maintainers decide whether
  to accept the current model or open Option A (including which half to do
  first — secret relock is cheaper than backend-ifying plugin trust — and where
  the approved list should live), when plugin or credential surfaces expand
  (e.g. automatic loading of third-party plugins or new commands reading
  secrets), or when a report shows the dialog-only boundary being bypassed.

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
