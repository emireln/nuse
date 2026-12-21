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

- Nuse loads the upstream catalogs for applications, tweaks, toggles, Windows features and Store apps. Those selections run through WinUtil's headless workflow.
- Nuse also supports WinGet uninstall, upgrade-all, presets, and local JSON import/export and saved configurations.
- The Tools page opens the bundled WinUtil interface for specialized workflows, including Windows Update profiles, ISO and USB creation, DNS, cleanup and repair, advanced controls, undo, and diagnostics. These have the upstream interface and language.
- The upstream MIT license is in `vendor/winutil/LICENSE`. Engine source travels with the app and is assembled locally at build time. Windows changes can request administrator permission.
- Nuse omits upstream actions that disable disk encryption or authentication checks, and its ISO and unattended setup flows retain Windows hardware protection requirements.

## Supabase

Deploy the SQL in `supabase/migrations` to the project's database. Both tables use RLS with owner policies. A signed-in recipient can read a configuration with its share code and the owner can revoke the code. Loading a share creates a local selection for review. It does not execute the selection.

Set the project's public client settings locally or as GitHub Actions variables.

- `VITE_NUSE_SUPABASE_URL`
- `VITE_NUSE_SUPABASE_PUBLISHABLE_KEY`

In Supabase Auth, enable email sign-in and use `supabase/email-otp.html` for both the Confirm sign up and Magic link or OTP templates. Configure SMTP for delivery outside the project team. Use publishable keys in the app. Keep administrative credentials in your secret manager.

## Releases

A successful push to `main` builds an x64 installer and uses the main branch's commit count as the patch version. The release includes the installer, Tauri signature, `latest.json` for in-app updates and `latest.yml` for download discovery.

GitHub Actions reads `TAURI_SIGNING_PUBLIC_KEY` from repository variables and `TAURI_SIGNING_PRIVATE_KEY` plus any password from repository secrets. Keep the same signing key across releases. A private repository limits access to its release feeds and installer. Public distribution requires a public release feed.

[Support Nuse](https://buymeacoffee.com/emireln)
