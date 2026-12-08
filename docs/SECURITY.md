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
