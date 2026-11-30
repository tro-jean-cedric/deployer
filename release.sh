#!/bin/sh
# Bump the version and publish to npm with a 2FA code.
#
#   ./release.sh            # patch: 0.1.0 → 0.1.1
#   ./release.sh minor      # 0.1.0 → 0.2.0
#   ./release.sh major      # 0.1.0 → 1.0.0
#   ./release.sh 0.3.0      # exact version
#
# The checks run BEFORE the authenticator code is asked for: a code only lives
# ~30 s, so it is used right away. A rejected code can be retyped.
set -eu

cd "$(dirname "$0")"
bump="${1:-patch}"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Commit or stash your changes first (npm version needs a clean tree)." >&2
  exit 1
fi
npm whoami >/dev/null 2>&1 || { echo "Not logged in to npm: run npm login" >&2; exit 1; }

echo "==> Checks: typecheck, tests, build"
npm run typecheck
npm test
npm run build

echo "==> Bumping version ($bump)"
version=$(npm version "$bump" -m "release %s")
echo "    $version (commit + tag created)"

# Rebuild: tsup bakes package.json's version into dist at build time, and the
# build above ran before the bump. Without this, dist reports the old version.
echo "==> Rebuilding for $version"
npm run build

tries=0
while :; do
  printf 'Authenticator code for npm: '
  read -r otp
  case "$otp" in
    [0-9][0-9][0-9][0-9][0-9][0-9]) ;;
    *) echo "    Expected 6 digits." >&2; continue ;;
  esac
  # --ignore-scripts: prepublishOnly (the same checks) already ran above.
  if npm publish --otp "$otp" --ignore-scripts; then
    break
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 3 ]; then
    echo "Publish failed 3 times. $version is committed and tagged locally but NOT published." >&2
    echo "Retry with: npm publish --otp <code>    or undo with: git tag -d $version && git reset --hard HEAD~1" >&2
    exit 1
  fi
  echo "    Publish failed (expired code?). Try a fresh one." >&2
done

echo "==> Published $(node -p "require('./package.json').name")@${version#v}"
printf 'Push the release commit and tag to GitHub? [y/N] '
read -r push
case "$push" in
  y|Y|yes) git push --follow-tags ;;
  *) echo "    Later: git push --follow-tags" ;;
esac
