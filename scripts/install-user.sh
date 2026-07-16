#!/bin/sh
set -eu

umask 077
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE=$(command -v node)
INSTALL_HOME=${CAR_INSTALL_HOME:-$HOME}
RUNTIME="$INSTALL_HOME/Library/Application Support/CodexAccountRouter"
APP_SOURCE=${CAR_INSTALL_APP_SOURCE:-"$ROOT/build/Codex Account Router.app"}
APP_DEST="$INSTALL_HOME/Applications/Codex Account Router.app"
APP_STAGE="$INSTALL_HOME/Applications/.Codex Account Router.app.stage.$$"
APP_BACKUP="$INSTALL_HOME/Applications/.Codex Account Router.app.rollback.$$"
LAUNCH_LABEL="io.github.yanse-interest.codex-account-router"
LEGACY_LAUNCH_LABEL="com.shiba.codex-account-router"
PLIST_SOURCE="$ROOT/launchd/$LAUNCH_LABEL.plist.template"
PLIST_DEST="$INSTALL_HOME/Library/LaunchAgents/$LAUNCH_LABEL.plist"
LEGACY_PLIST="$INSTALL_HOME/Library/LaunchAgents/$LEGACY_LAUNCH_LABEL.plist"
CLI_LINK="$INSTALL_HOME/bin/routerctl"
ACTIVATE=${CAR_INSTALL_SKIP_ACTIVATE:-0}
BACKUP_EXISTS=0
DEST_INSTALLED=0
INSTALL_COMMITTED=0
LEGACY_BOOTED_OUT=0
NEW_AGENT_LOADED=0

cleanup() {
  rm -rf "$APP_STAGE"
  if [ "$INSTALL_COMMITTED" -ne 1 ] && [ "$DEST_INSTALLED" -eq 1 ]; then
    rm -rf "$APP_DEST"
    DEST_INSTALLED=0
  fi
  if [ "$INSTALL_COMMITTED" -ne 1 ] && [ "$BACKUP_EXISTS" -eq 1 ]; then
    mv "$APP_BACKUP" "$APP_DEST"
    BACKUP_EXISTS=0
  fi
  if [ "$LEGACY_BOOTED_OUT" -eq 1 ] && [ "$NEW_AGENT_LOADED" -ne 1 ] && [ -e "$LEGACY_PLIST" ]; then
    launchctl bootstrap "gui/$(id -u)" "$LEGACY_PLIST" 2>/dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM

if [ "${CAR_INSTALL_SKIP_BUILD:-0}" != "1" ]; then
  "$ROOT/scripts/build-menu-app.sh"
fi
codesign --verify --deep --strict "$APP_SOURCE"

mkdir -p "$INSTALL_HOME/Applications" "$INSTALL_HOME/Library/LaunchAgents" "$INSTALL_HOME/bin" "$RUNTIME"
chmod 700 "$RUNTIME"
touch "$RUNTIME/routerd.stdout.log" "$RUNTIME/routerd.stderr.log"
chmod 600 "$RUNTIME/routerd.stdout.log" "$RUNTIME/routerd.stderr.log"

if [ "$ACTIVATE" != "1" ]; then
  launchctl bootout "gui/$(id -u)/$LAUNCH_LABEL" 2>/dev/null || true
  if [ -e "$LEGACY_PLIST" ] && launchctl bootout "gui/$(id -u)/$LEGACY_LAUNCH_LABEL" 2>/dev/null; then
    LEGACY_BOOTED_OUT=1
  fi
  /usr/bin/pkill -x CodexAccountRouterMenu 2>/dev/null || true
fi

rm -rf "$APP_STAGE" "$APP_BACKUP"
/bin/cp -R "$APP_SOURCE" "$APP_STAGE"
codesign --verify --deep --strict "$APP_STAGE"
for LEGACY in scheduler.mjs automation.mjs chrome-smoke.mjs assets.mjs; do
  if find "$APP_STAGE/Contents/Resources/router" -name "$LEGACY" -print -quit | grep -q .; then
    printf '%s\n' "安装 staging 含禁止的旧调度文件：$LEGACY" >&2
    exit 1
  fi
done

if [ -e "$APP_DEST" ]; then
  mv "$APP_DEST" "$APP_BACKUP"
  BACKUP_EXISTS=1
fi
mv "$APP_STAGE" "$APP_DEST"
DEST_INSTALLED=1
codesign --verify --deep --strict "$APP_DEST"
if [ "${CAR_INSTALL_TEST_MODE:-0}" = "1" ] && [ "${CAR_INSTALL_TEST_FAIL_AFTER_REPLACE:-0}" = "1" ]; then
  printf '%s\n' "isolated install fault injection" >&2
  exit 70
fi

HOME="$INSTALL_HOME" CAR_RUNTIME_DIR="$RUNTIME" \
  "$NODE" "$APP_DEST/Contents/Resources/router/bin/routerctl.mjs" init
ln -sfn "$APP_DEST/Contents/Resources/router/bin/routerctl.mjs" "$CLI_LINK"

sed \
  -e "s|__NODE__|$NODE|g" \
  -e "s|__ROUTERCTL__|$APP_DEST/Contents/Resources/router/bin/routerctl.mjs|g" \
  -e "s|__RUNTIME__|$RUNTIME|g" \
  "$PLIST_SOURCE" > "$PLIST_DEST"
chmod 600 "$PLIST_DEST"

if [ "$BACKUP_EXISTS" -eq 1 ]; then
  rm -rf "$APP_BACKUP"
  BACKUP_EXISTS=0
fi
INSTALL_COMMITTED=1

if [ "$ACTIVATE" != "1" ]; then
  LOADED=0
  for ATTEMPT in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$(id -u)" "$PLIST_DEST" 2>/dev/null; then
      LOADED=1
      break
    fi
    sleep 1
  done
  if [ "$LOADED" -ne 1 ]; then
    printf '%s\n' "LaunchAgent 加载失败；新 build 已安装，但自动切换已强制关闭。" >&2
    exit 1
  fi
  NEW_AGENT_LOADED=1
  if [ -e "$LEGACY_PLIST" ]; then
    LEGACY_ARCHIVE_DIR="$RUNTIME/rollback-packages/legacy-launchagents"
    mkdir -p "$LEGACY_ARCHIVE_DIR"
    LEGACY_ARCHIVE="$LEGACY_ARCHIVE_DIR/$LEGACY_LAUNCH_LABEL.$(date +%Y%m%d-%H%M%S).plist"
    mv "$LEGACY_PLIST" "$LEGACY_ARCHIVE"
  fi
  open "$APP_DEST"
fi

printf '%s\n' "已整体替换 Codex 账号路由器；自动切换已关闭，旧批准不会直接批准新 build。"
