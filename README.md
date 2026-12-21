# Nuse

Free Windows utility for setting up a PC. The Rust and Tauri desktop app validates selections and runs Windows jobs with its own backend. Local catalog browsing and configuration exports work offline. Package downloads, cloud configurations and app updates require a connection.

## Run locally

Windows 10 or 11, the MSVC Rust toolchain, WebView2 and Node.js 22 are required. Windows operations use the system copy of Windows PowerShell and built-in Windows tools.

```powershell
npm ci --ignore-scripts
npm run check
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- dev
```

## Windows jobs

- **Apps** installs, updates and uninstalls software through WinGet. Select Chocolatey to operate on its mapped packages with an existing default Chocolatey installation. **Find installed** uses WinGet's inventory. It can only match applications that WinGet reports with a catalog ID.
- **Store apps** detects and removes catalog apps for the current user. An administrator job can also remove a selection for existing and new accounts. Store-backed entries can be reinstalled from Microsoft Store with WinGet.
- **Tweaks, Windows features and Tools** cover registry and service settings, optional features, restore points, Windows repair, DNS, power plans, Windows Update policies, OpenSSH and classic control panels. Settings depend on Windows edition and build. Some changes take effect after sign-out or restart.
- Every submitted job has a review. Use **Jobs** to reorder or cancel waiting jobs and see results from this session. Running jobs finish through the corresponding Windows tool. Nuse requests elevation when machine-wide changes need it and applies current-user settings under the signed-in account.
- The details view lists catalog values and defaults. **Restore defaults** applies the defaults shown there or disables the selected optional feature. Restore points provide system rollback when Windows System Protection is available. The Windows restore point creation frequency still applies.
- **Configurations** saves only eligible catalog IDs. Share codes, local imports and legacy WinUtil selections reopen for review. Some legacy IDs have no Nuse operation. Activity logs are under `%LOCALAPPDATA%\Nuse\logs`.

## Windows setup media

Open **Tools → Windows setup media** to export `autounattend.xml` or add it to Microsoft x64 Windows installation media. Select a language available in the image, and optionally provide a computer name, time zone, image index and selected current-user tweaks. Windows applies the included tweaks during the first administrator sign-in.

ISO output requires the Windows ADK Deployment Tools. USB output targets an empty, already prepared GPT USB drive with a FAT32 volume. Nuse checks the destination before copying and splits a large `install.wim` when possible. The source ISO provides the boot files and Secure Boot signatures. Use a fresh file path for XML or ISO output.

## Feature compatibility

`FEATURES.txt` describes the reference utilities and their feature sets. Nuse implements the workflows documented above. Coverage still excludes the full Winhance settings catalog, OEM cleanup, offline driver and update injection, DISM image customization, raw USB partitioning, alternate-user and Sysprep targeting, and silent deployment. The O&O entry opens the publisher's download page. Nuse keeps Windows hardware, disk encryption and authentication protections in place.

Nuse's checked-in catalog retains compatible IDs and data derived from the MIT-licensed WinUtil catalog. The original vendored source and license remain reference material under `vendor/winutil`. The build and the app use `catalog/windows.json` and Nuse's own execution code. The installer includes the catalog's MIT attribution.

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
