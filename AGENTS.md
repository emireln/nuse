# Nuse contributor instructions

- Use Rust for the desktop shell and Windows integration. Keep the WebView presentation lightweight.
- Every user-visible control, status and error needs English and natural Brazilian Portuguese. Keep labels brief. Use the Nuse identity and original assets.
- Keep the app free. Use the Support link for optional donations.
- Treat Windows changes as explicit jobs. Validate action and catalog IDs in Rust. Imported or shared data can select catalog items only. Require a user review before applying changes. Keep admin rights at the operation boundary.
- Keep compatible WinUtil source under `vendor/winutil` with its MIT license. Document compatibility coverage and changes to vendored behavior.
- Never commit credentials, signing keys, live sessions, or any `.env` variant. Use GitHub Actions secrets for private keys and repository variables for publishable Supabase values.
- Build and check the relevant paths before committing.
- Before every commit, update `announcements.json` with important features, changes or fixes in English and natural Brazilian Portuguese. Add the next release version and date at the top, or update its entry if it already exists. Keep both translations complete and in sync.
- Commit project changes and push to `emireln/nuse`. The release workflow derives the patch version from commits on main. Review GitHub Actions and release assets after pushing.
