#!/bin/zsh
set -e
ROOT="${0:A:h}/.."
cd "$ROOT"

APP="AntigravityHost.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/host"

clang -fobjc-arc \
  -arch arm64 \
  -arch x86_64 \
  -mmacosx-version-min=14.0 \
  -framework Cocoa \
  -framework WebKit \
  macos/main.m \
  -o "$APP/Contents/MacOS/AntigravityHost"

cp -R bin src public package.json "$APP/Contents/Resources/host/"
chmod +x "$APP/Contents/Resources/host/bin/cli.js"
cp macos/Info.plist "$APP/Contents/Info.plist"
codesign --force --sign - "$APP"
echo "Built: $PWD/$APP"
