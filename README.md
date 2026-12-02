# AI Agent Control Panel

A cross-platform desktop app for chatting with multiple LLM backends from a single
interface, with API keys encrypted at rest by your operating system's keychain.

Built with Electron, electron-vite, React, Tailwind CSS, Zustand, and TypeScript.

## Features

- **First-run setup wizard** — four steps on first launch: sign up (the workspace is
  created locally, with no remote account), reference or create your LLM-wiki vault,
  connect one backend and pick one model, then create the single orchestration
  agent that plans work and delegates it. Every step is skippable, and the wizard
  can be re-opened from **Settings → First-run setup**.
- **Multiple providers** in one app, switchable per conversation:
  - **Ollama** — run open models locally
  - **OpenAI** — GPT models via the official API
  - **Anthropic** — Claude models via the Messages API
  - **GitHub Models** — free-tier catalog using a GitHub token
  - **OpenAI-compatible endpoints** — LM Studio, OpenRouter, vLLM, and similar
  - **GitHub Copilot** *(experimental, unofficial)*
- **Encrypted key storage** — secrets are encrypted in the main process via
  Electron `safeStorage` (macOS Keychain / Windows DPAPI / Linux secret service)
  and never exposed back to the UI. The app names which backend it got, and
  refuses to store a secret at all when there is none.
- **GitHub device-flow login** for providers that support it, so no manual token
  copy-paste is required.
- **Streaming responses** with Markdown and syntax highlighting.
- **On-device conversation search** across conversation titles, message bodies and
  adjacent message pairs, with quoted phrases, highlighted excerpts and no network
  call.
- **Conversation export** to Markdown or JSON through the system save dialog, with
  secrets redacted in both formats.
- **Attachments** for images and text documents. Vision-capable models receive images
  encoded per provider, while UTF-8 text files are sanitized and quoted as untrusted
  content. Document files are limited to 1 MB each, five per message and 2 MB in total.
- **Tool calling** through each provider's native function-calling API, with MCP
  servers and an approval gate on anything not declared read-only.
- **Voice, off by default** — dictation into the composer, replies spoken by local
  voices only, and a hands-free mode that ends your turn on silence, mutes the
  microphone while the agent speaks, and pauses for tool approvals.
- **Schedules** on a cron or preset recurrence, with a deterministic team heartbeat
  that only spends orchestrator tokens when something needs attention.
- **Optional background execution** — off by default; when on, the app keeps
  running behind a tray control after the window closes so schedules keep firing,
  and occurrences missed while it was closed are counted at the next launch.
- **Signed and notarized macOS builds** with an opt-in updater, plus Windows (NSIS) and
  Linux (AppImage, .deb) packages built on their own CI runners.

## Documentation

Open these in a browser — they are self-contained HTML, styled with the app's
default **Indigo Nebula** theme.

| Document | What it covers |
| --- | --- |
| [`docs/user-guide.html`](docs/user-guide.html) | **Start here.** End-to-end guide: first-time setup checklist, connecting each provider, agents and souls, team hierarchy, skills, memory, LLM Wiki, MCP servers, tool approvals, schedules and background execution, pipelines, tasks, operations, context budgets, search and export, images, voice and hands-free, updates, troubleshooting, glossary. |
| [`docs/technical-spec.html`](docs/technical-spec.html) | Current technical specification. |
| [`docs/uat-spec.html`](docs/uat-spec.html) | **Interactive acceptance test script.** 84 guided cases across 14 areas, each with a diagram of the mechanism under test. Record pass/fail/blocked and notes as you go, then export a Markdown report. Results are saved in your browser only. |
| [`docs/product-backlog.html`](docs/product-backlog.html) | Feature backlog and roadmap. |
| [`docs/code_improvement.html`](docs/code_improvement.html) | Code quality findings. |
| [`docs/theme.html`](docs/theme.html) | Gallery of all six built-in themes. |

## Security

- API keys and tokens are encrypted at rest using the OS keychain and stored as
  ciphertext in your user-data directory — **never in this repository**.
- Plaintext keys stay in the Electron main process and are never sent over IPC to
  the renderer; the renderer can only set, clear, or check for the presence of a
  secret.
- Local runtime files (`vault.json`, `app.db`, `connections.json`,
  `settings.json`) live in the app's `userData` directory, not the project folder,
  and are also git-ignored defensively.

## Storage

Conversations, messages, run records, and context snapshots live in a SQLite
database (`app.db`) owned exclusively by the main process, with numbered
transactional migrations. An existing `conversations.json` is imported once on
first start and kept alongside as `conversations.json.pre-sqlite.bak`. Remaining
collections are still atomic JSON files. Secrets never leave the encrypted vault.

> The GitHub Copilot provider is experimental and unofficial; using it may violate
> GitHub's Terms of Service. Use at your own discretion.

## Requirements

- Node.js 18+
- npm
- Git

## Setup

### 1. Clone and install

```bash
git clone https://github.com/wongCH/team-hunktronics.git
cd team-hunktronics
npm install
```

If `node_modules/electron/dist/` is missing after install, Electron's postinstall
step was skipped. Download the binary manually:

```bash
cd node_modules/electron && node install.js && cd ../..
```

### 2. Verify

```bash
npm run typecheck
npm test
```

### 3. Run

```bash
npm run dev
```

Add your provider API keys from the app's Connections screen. Keys are encrypted
by the OS keychain and never written to this repository.

On the very first launch the setup wizard opens and walks you through signing up,
referencing an LLM-wiki vault, connecting one model, and creating one orchestration
agent. You can skip it and re-run it later from **Settings → First-run setup**.

From here, follow [`docs/user-guide.html`](docs/user-guide.html) to set up agents,
MCP tools, memory, and schedules.

### 4. GitHub authentication (for pushing)

GitHub no longer accepts passwords for Git operations. Authenticate with a
[fine-grained personal access token](https://github.com/settings/personal-access-tokens)
scoped to this repository with **Contents: Read and write**, and let the macOS
keychain store it:

```bash
git config --local 'credential.https://github.com.helper' ""
git config --local --add 'credential.https://github.com.helper' osxkeychain
git push
```

Paste the token at the password prompt — never into a command, a file, or a chat
window. If a stored credential is rejected, clear it and retry:

```bash
printf 'protocol=https\nhost=github.com\nusername=YOUR-USERNAME\n\n' | git credential reject
```

> **macOS + iCloud Drive:** if the repo lives under `~/Documents`, iCloud adds
> extended attributes that break `codesign`. Keep `node_modules` outside iCloud
> (symlinked back in) when packaging.

## Signing and notarization (macOS)

`npm run package` produces a hardened-runtime build that is signed and notarized
**only when Apple credentials are present in the environment**. Without them the
build still succeeds — the `afterSign` hook (`build/notarize.cjs`) logs one line
and skips — so contributors and CI can package unsigned artifacts.

No certificate, Apple ID, password, team ID, or API key is stored in this
repository. Everything is read from `process.env` at build time, and the hook
never prints a credential value.

### Required environment variables

| Variable | Purpose |
| --- | --- |
| `APPLE_ID` | Apple ID of the account that owns the Developer ID certificate |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password generated at [appleid.apple.com](https://appleid.apple.com) — **not** the account password |
| `APPLE_TEAM_ID` | 10-character Developer Team ID |

All three must be set. If any one is missing or blank, notarization is skipped.

Signing identity resolution is separate and handled by electron-builder:

| Variable | Purpose |
| --- | --- |
| `CSC_LINK` | CI only: path to, or base64 of, the `Developer ID Application` `.p12` |
| `CSC_KEY_PASSWORD` | CI only: password for that `.p12` |
| `CSC_NAME` | Optional: pin one identity when several are in the keychain |
| `CSC_IDENTITY_AUTO_DISCOVERY=false` | Force an unsigned build (also skips notarization) |
| `SKIP_NOTARIZE=true` | Sign, but skip notarization |

On a developer Mac, install the `Developer ID Application` certificate into the
login keychain and leave `CSC_LINK` unset — electron-builder finds it.

### Release procedure

1. Confirm the certificate is installed: `security find-identity -v -p codesigning`
   should list a `Developer ID Application` entry.
2. Export the three variables in your shell. Never paste them into a file, a
   command that gets committed, or a chat window:

   ```bash
   read -rs -p 'app-specific password: ' APPLE_APP_SPECIFIC_PASSWORD; echo
   export APPLE_APP_SPECIFIC_PASSWORD
   export APPLE_ID='you@example.com'
   export APPLE_TEAM_ID='YOURTEAMID'
   ```

3. Package:

   ```bash
   npm run package
   ```

   Expected log line on success: `[notarize] done — ticket stapled`.
   Expected log line when credentials are absent:
   `[notarize] skipped — missing environment variables: …`.

4. Verify the artifacts in `dist/` before publishing:

   ```bash
   codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/Agent Control Panel.app"
   codesign -d --entitlements :- "dist/mac-arm64/Agent Control Panel.app"
   xcrun stapler validate "dist/mac-arm64/Agent Control Panel.app"
   spctl --assess --type execute --verbose "dist/mac-arm64/Agent Control Panel.app"
   ```

   `spctl` must report `accepted / source=Notarized Developer ID`.

5. Fresh-install check: on a machine that has never run the app, download the
   DMG the way a user would, open it, drag to Applications and launch. There must
   be no “unidentified developer” or “cannot be opened” dialog.

### Entitlements

The hardened runtime is enabled with the minimum entitlement set. Both
`build/entitlements.mac.plist` (app bundle) and
`build/entitlements.mac.inherit.plist` (Electron helper bundles) grant only:

- `com.apple.security.cs.allow-jit` — Chromium's V8 engine allocates `MAP_JIT`
  executable pages, which the hardened runtime blocks by default.

Nothing else is granted. In particular `allow-unsigned-executable-memory` and
`disable-library-validation` are **not** enabled: modern Electron does not need
them, and MCP servers run as separate child processes that macOS validates on
their own.

## Scripts

| Script              | Description                                      |
| ------------------- | ------------------------------------------------ |
| `npm run dev`       | Start the app in development with hot reload      |
| `npm run build`     | Build main, preload, and renderer bundles         |
| `npm run preview`   | Preview the production build                       |
| `npm run typecheck` | Type-check the project with `tsc`                  |
| `npm test`          | Run the test suite with Vitest                     |
| `npm run format`    | Format source files with Prettier                  |
| `npm run package`   | Build and package a macOS app with electron-builder |

## Project structure

```
src/
  main/        Electron main process (IPC, providers, encrypted vault, store)
    providers/ Provider adapters (ollama, openai, anthropic, copilot, …)
    github/    GitHub OAuth device flow
  preload/     Secure bridge exposed to the renderer
  renderer/    React UI (components, stores, styles)
  shared/      Types and IPC channel definitions shared across processes
```

## License

MIT
