# Auto-updates: how the signing works

Lexicon ships with [`tauri-plugin-updater`](https://v2.tauri.app/plugin/updater/).
On launch, the installed app asks GitHub Releases for `latest.json`, verifies
the signature of the new build against a public key baked into the app, and
only then offers to install it.

## The keys

- **Private key:** `~/.tauri/lexicon-updater.key` on your development machine.
  **Never commit this.** If you lose it, you can't ship updates to existing
  installs without them reinstalling by hand.
- **Public key:** `~/.tauri/lexicon-updater.key.pub`, mirrored into
  `src-tauri/tauri.conf.json` under `plugins.updater.pubkey`. Public by design.

## The key stays on this Mac

The private key is never stored on GitHub, not even as an encrypted Actions secret.
The repo is public, so every release is built and signed locally.

## Release flow

1. Bump `package.json` version and add a `## X.Y.Z` section to `CHANGELOG.md`.
   Commit and push to `main`.
2. Run `scripts/release-mac.sh` (`DRY_RUN=1` first to build and check without publishing).
   It runs the tests, builds an Apple Silicon `.app` and `.dmg`, signs the updater
   bundle with the local key, refuses to continue if any staged file contains key
   material or your home path, writes `latest.json` and `SHA256SUMS.txt`, then tags
   and publishes the GitHub release.
3. Installed apps see `releases/latest/download/latest.json` and offer the update on
   their next launch.

Releases are Apple Silicon only: Homebrew's Rust can't cross-compile for Intel, and
Windows can't be built on a Mac. The "Build check" workflow on the Actions tab still
does an unsigned test build of both.

## The first-install-after-updater-was-added caveat

Lexicon installs made before auto-updates existed (2.2.0 and earlier) have no
updater plugin, so they don't check for anything. 2.3.0 is the first version
that *looks* for updates; every version from 2.3.1 onward can be installed
directly through the "Update Lexicon" prompt.

## Rotating the key

If the private key is ever leaked:

1. Generate a new one: `npx tauri signer generate -w ~/.tauri/lexicon-updater.key --force`.
2. Replace `plugins.updater.pubkey` in `tauri.conf.json` with the new `.pub`.
4. Ship a new release. Installs on the old key can't verify this release, so
   they'll need a manual reinstall from the GitHub release page.
