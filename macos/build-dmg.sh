#!/bin/zsh
set -e
ROOT="${0:A:h}/.."
cd "$ROOT"

zsh macos/build-app.sh

VERSION="0.2.0"
APP="AntigravityHost.app"
DMG="AntigravityHost-v${VERSION}-Universal.dmg"
STAGE="$(mktemp -d)"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

cp -R "$APP" "$STAGE/$APP"
ln -s /Applications "$STAGE/Applications"

rm -f "$DMG"
hdiutil create -volname "AntigravityHost ${VERSION}" \
  -srcfolder "$STAGE" \
  -ov -format UDZO \
  "$DMG" >/dev/null

SHA="$(shasum -a 256 "$DMG" | awk '{print $1}')"
echo "DMG: $PWD/$DMG"
echo "SHA-256: $SHA"
