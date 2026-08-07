# AI Agent Control Panel

A cross-platform desktop app for chatting with multiple LLM backends from a single
interface, with API keys encrypted at rest by your operating system's keychain.

Built with Electron, electron-vite, React, Tailwind CSS, Zustand, and TypeScript.

## Features

- **Multiple providers** in one app, switchable per conversation:
  - **Ollama** — run open models locally
  - **OpenAI** — GPT models via the official API
  - **Anthropic** — Claude models via the Messages API
  - **GitHub Models** — free-tier catalog using a GitHub token
  - **OpenAI-compatible endpoints** — LM Studio, OpenRouter, vLLM, and similar
  - **GitHub Copilot** *(experimental, unofficial)*
- **Encrypted key storage** — secrets are encrypted in the main process via
  Electron `safeStorage` (macOS Keychain / Windows DPAPI / Linux secret service)
  and never exposed back to the UI.
- **GitHub device-flow login** for providers that support it, so no manual token
  copy-paste is required.
- **Streaming responses** with Markdown and syntax highlighting.
- **On-device conversation search** across conversation titles and message bodies,
  with highlighted excerpts and no network call.
- **Conversation export** to Markdown or JSON through the system save dialog, with
  secrets redacted in both formats.

## Documentation

Open these in a browser — they are self-contained HTML, styled with the app's
default **Indigo Nebula** theme.

| Document | What it covers |
| --- | --- |
| [`docs/user-guide.html`](docs/user-guide.html) | **Start here.** End-to-end guide: first-time setup checklist, connecting each provider, agents and souls, team hierarchy, skills, memory, LLM Wiki, MCP servers, tool approvals, schedules, pipelines, tasks, operations, context budgets, search and export, troubleshooting, glossary. |
| [`docs/technical-spec.html`](docs/technical-spec.html) | Current technical specification. |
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
