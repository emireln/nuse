# Nuse

Free Windows utility for setting up a PC. Nuse uses a Rust and Tauri desktop shell and the MIT-licensed WinUtil engine. The local catalog runs offline. Package downloads, cloud configurations and updates require a connection.

## Run locally

Windows 10 or 11, the MSVC Rust toolchain, WebView2, Node.js 22 and PowerShell 7 are required.

```powershell
npm ci --ignore-scripts
npm run check
npm run tauri -- dev
```

## WinUtil coverage

- Nuse loads the upstream catalogs for applications, tweaks, toggles, Windows features and Store apps. Applications use WinGet as the current user, with package logs under Activity logs. Other selections use WinUtil's headless workflow.
- Nuse also supports WinGet uninstall, upgrade-all, presets, and local JSON import/export and saved configurations.
- The Tools page opens the bundled WinUtil interface for specialized workflows, including Windows Update profiles, ISO and USB creation, DNS, cleanup and repair, advanced controls, undo, and diagnostics. These have the upstream interface and language.
- The upstream MIT license is in `vendor/winutil/LICENSE`. Engine source travels with the app and is assembled locally at build time. Windows changes can request administrator permission.
- Nuse omits upstream actions that disable disk encryption or authentication checks, and its ISO and unattended setup flows retain Windows hardware protection requirements.

## Supabase

Deploy the SQL migrations in `supabase/migrations` in timestamp order. Configuration share codes remain available. Accepted friends can also send configurations directly and revoke them from the Friends screen. Opening a configuration loads selections for review before any action runs.

Profiles use usernames. Accepted friends can view each other's profiles and PC builds marked for friends. PC builds start private. Detect this PC reads display specs locally and fills the form for review. Photo uploads are resized and converted to WebP. The private avatar bucket accepts one fixed object path per user with a 100 KiB upload limit. RLS applies to configuration, profile, friendship, PC and sharing tables and governs avatar access through Storage policies.

The Windows flame has accompanying attribution in `web/public/brand`. The wordmark is rendered ET Providencia artwork. An app font license is required to ship the font file.

Set the project's public client settings locally or as GitHub Actions variables.

- `VITE_NUSE_SUPABASE_URL`
- `VITE_NUSE_SUPABASE_PUBLISHABLE_KEY`

Nuse uses email and password for sign-up and sign-in. In Supabase Auth, enable the Email provider and turn off **Confirm email** to allow immediate sign-up without an email step. Existing code-only accounts can set a password from a still-active Nuse session under Account. Use publishable keys in the app. Keep administrative credentials in your secret manager.

## PC monitor

The PC monitor shows live CPU, GPU, memory, local disk and network activity with rolling one-minute charts. It also lists hardware details when Windows provides them. Sampling runs while the page is visible and can be paused. Unavailable counters appear as a dash.

## Windows assistant

Open **Settings → Assistant settings** to choose OpenAI, DeepSeek, Gemini, Ollama, or OpenRouter. Save a provider key or start Ollama on `127.0.0.1:11434`. Nuse stores provider keys in Windows Credential Manager. The model field accepts an exact ID and **Refresh models** queries the provider catalog or installed Ollama tags. Providers may charge to use their APIs.

**Analyze this PC** samples processor, memory, disk and startup activity. Nuse previews the figures before the user sends the snapshot to the chosen provider. The assistant can suggest actions and prepare app selections. A review displays the exact supported Windows action before it runs. Nuse executes fixed commands only. Model output is rendered as text and cannot run scripts.

Chat history is local by default. Signed-in users can opt into cloud history in Settings after applying `202612210003_assistant.sql`. Sync includes transcripts and completed action results. API credentials, raw diagnostic snapshots and executable proposals stay out of the application-managed sync.

The composer accepts up to three text files or PNG, JPEG and WebP images. Images are resized locally and require a model that accepts images. The provider receives the selected attachment contents when you send a message. Synced transcripts record filenames without storing the attached file contents.

## Releases

A successful push to `main` builds an x64 installer and uses the main branch's commit count as the patch version. The release includes the installer, Tauri signature, `latest.json` for in-app updates and `latest.yml` for download discovery.

GitHub Actions reads `TAURI_SIGNING_PUBLIC_KEY` from repository variables and `TAURI_SIGNING_PRIVATE_KEY` plus any password from repository secrets. Keep the same signing key across releases. A private repository limits access to its release feeds and installer. Public distribution requires a public release feed.

[Support Nuse](https://buymeacoffee.com/emireln)
