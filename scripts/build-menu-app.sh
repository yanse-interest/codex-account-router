#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
APP="$ROOT/build/Codex Account Router.app"
CONTENTS="$APP/Contents"

rm -rf "$APP"
mkdir -p \
  "$CONTENTS/MacOS" \
  "$CONTENTS/Resources/router/bin" \
  "$CONTENTS/Resources/router/src" \
  "$CONTENTS/Resources/router/resources" \
  "$CONTENTS/Resources/router/libexec" \
  "$CONTENTS/Resources/router/node_modules"

clang -fobjc-arc -O2 -framework Cocoa -framework UserNotifications \
  -fmodules-cache-path="$ROOT/build/module-cache" \
  "$ROOT/menu/CodexAccountRouterMenu.m" \
  -o "$CONTENTS/MacOS/CodexAccountRouterMenu"

/bin/cp "$ROOT/resources/Info.plist" "$CONTENTS/Info.plist"
/bin/cp "$ROOT/resources/AppIcon.icns" "$CONTENTS/Resources/AppIcon.icns"
/bin/cp "$ROOT/package.json" "$ROOT/package-lock.json" "$CONTENTS/Resources/router/"
/bin/cp -R "$ROOT/bin/." "$CONTENTS/Resources/router/bin/"
/bin/cp -R "$ROOT/src/." "$CONTENTS/Resources/router/src/"
/bin/cp -R "$ROOT/resources/." "$CONTENTS/Resources/router/resources/"
/bin/cp -R "$ROOT/libexec/." "$CONTENTS/Resources/router/libexec/"
/bin/cp -R "$ROOT/node_modules/smol-toml" "$CONTENTS/Resources/router/node_modules/"

for LEGACY in scheduler.mjs automation.mjs chrome-smoke.mjs assets.mjs; do
  if find "$CONTENTS/Resources/router" -name "$LEGACY" -print -quit | grep -q .; then
    printf '%s\n' "禁止的旧调度文件进入新 bundle：$LEGACY" >&2
    exit 1
  fi
done

codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"
printf '%s\n' "$APP"
