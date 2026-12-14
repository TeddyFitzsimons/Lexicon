#!/usr/bin/env bash
# Build, sign and publish a Lexicon release for Apple Silicon Macs, entirely from this Mac.
#
# The updater signing key never leaves this machine: it is read from
# ~/.tauri/lexicon-updater.key (override with LEXICON_KEY), used for the build, and is
# never printed, committed or uploaded. Only the public signature (.sig) and the
# installers go to GitHub.
#
# Usage: scripts/release-mac.sh            (version comes from package.json)
#        DRY_RUN=1 scripts/release-mac.sh  (build and check, publish nothing)
set -euo pipefail
cd "$(dirname "$0")/.."

KEY="${LEXICON_KEY:-$HOME/.tauri/lexicon-updater.key}"
VERSION=$(node -p "require('./package.json').version")
TAG="v$VERSION"
REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)
OUT="src-tauri/target/release/bundle"
STAGE="$(mktemp -d)/release-$TAG"
mkdir -p "$STAGE"

die() { echo "error: $*" >&2; exit 1; }

[ -f "$KEY" ] || die "signing key not found at $KEY"
[ -z "$(git status --porcelain)" ] || die "working tree not clean; commit first"
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || die "not on main"
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || die "main is not pushed"
git ls-remote --exit-code --tags origin "$TAG" >/dev/null 2>&1 && die "tag $TAG already exists on GitHub"
grep -q "^## $VERSION\$" CHANGELOG.md || die "CHANGELOG.md has no '## $VERSION' section"

echo "== tests"
npm test >/dev/null

echo "== build $TAG (signed)"
# Strip local paths (home folder, username) out of the compiled binary.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=~ --remap-path-prefix=$PWD=."
TAURI_SIGNING_PRIVATE_KEY="$(cat "$KEY")" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" \
  npx tauri build --bundles app,dmg >/dev/null

tarball=$(ls "$OUT"/macos/*.app.tar.gz | head -n1)
dmg=$(ls "$OUT"/dmg/*"$VERSION"*.dmg | head -n1)
[ -s "$tarball.sig" ] || die "updater signature missing"
cp "$tarball" "$tarball.sig" "$dmg" "$STAGE/"

echo "== safety checks"
# Nothing staged may contain the private key, a home path or the username.
user=$(id -un)
keybody=$(head -c 80 "$KEY" | tail -c 40)
scratch=$(mktemp -d)
tar -xzf "$tarball" -C "$scratch"
for f in "$STAGE"/* $(find "$scratch" -type f); do
  if LC_ALL=C grep -qaF -- "$keybody" "$f"; then die "private key material found in $f"; fi
  if LC_ALL=C grep -qaE -- "/Users/$user|$user@" "$f"; then die "personal path or username found in $f"; fi
done
rm -rf "$scratch"
case "$(ls "$STAGE")" in *.key*|*.pem*|*.env*) die "unexpected file staged";; esac

base="https://github.com/$REPO/releases/download/$TAG"
python3 - "$VERSION" "$(cat "$tarball.sig")" "$base/$(basename "$tarball")" > "$STAGE/latest.json" <<'PY'
import json, sys, datetime
version, sig, url = sys.argv[1:]
json.dump({'version': version,
           'pub_date': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
           'notes': f'Lexicon {version}',
           'platforms': {'darwin-aarch64': {'signature': sig, 'url': url}}}, sys.stdout, indent=2)
PY
(cd "$STAGE" && shasum -a 256 $(ls | grep -vE '\.sig$|^latest\.json$') > SHA256SUMS.txt)

awk -v v="$VERSION" '$0 ~ "^## " v "( |$)" {f=1; next} /^## / {if (f) exit} f' CHANGELOG.md > "$STAGE/notes.md"
printf '\n---\n\n**Download:** the `.dmg`, for Apple Silicon Macs (M1 and newer). First time? See [INSTALL.md](https://github.com/%s/blob/%s/INSTALL.md).\n\nFrom 2.3.1 on, Lexicon checks for updates at launch and offers to install new versions. Checksums are in `SHA256SUMS.txt`.\n' "$REPO" "$TAG" >> "$STAGE/notes.md"

echo "== staged files"
ls -l "$STAGE"
if [ -n "${DRY_RUN:-}" ]; then echo "dry run: nothing published ($STAGE)"; exit 0; fi

echo "== publish"
git tag -a "$TAG" -m "Lexicon $VERSION"
git push -q origin "$TAG"
gh release create "$TAG" "$STAGE"/*.dmg "$STAGE"/*.app.tar.gz "$STAGE"/*.sig "$STAGE"/latest.json "$STAGE"/SHA256SUMS.txt \
  --verify-tag --title "Lexicon $VERSION" --notes-file "$STAGE/notes.md"
echo "published: https://github.com/$REPO/releases/tag/$TAG"
