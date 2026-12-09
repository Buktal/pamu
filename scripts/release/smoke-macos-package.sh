#!/usr/bin/env bash
# Checks and opens an app copied from its DMG, as Finder does.
# The "stage" token matched in the startup log mirrors core/runtime/src/diagnostics.rs.
set -euo pipefail

architecture="$1"
workspace="$PWD"
cd desktop-package
shasum -a 256 -c SHA256SUMS
images=(./*.dmg)
test "${#images[@]}" -eq 1
product=$(node -p 'require("./build.json").product')
identifier=$(node -p 'require("./build.json").identifier')
version=$(node -p 'require("./build.json").version')

work=$(mktemp -d)
mounted=false
pid=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  if "$mounted"; then hdiutil detach "$work/mount" -quiet || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT

mkdir "$work/mount" "$work/Applications"
hdiutil attach -nobrowse -readonly -mountpoint "$work/mount" "${images[0]}" -quiet
mounted=true
test "$(readlink "$work/mount/Applications")" = '/Applications'
application="$work/Applications/$product.app"
ditto "$work/mount/$product.app" "$application"
plist="$application/Contents/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw "$plist")" = "$identifier"
test "$(plutil -extract CFBundleDisplayName raw "$plist")" = "$product"
test "$(plutil -extract CFBundleShortVersionString raw "$plist")" = "$version"
executable=$(plutil -extract CFBundleExecutable raw "$plist")
binary="$application/Contents/MacOS/$executable"
test "$(lipo -archs "$binary")" = "$architecture"
icon=$(plutil -extract CFBundleIconFile raw "$plist")
cmp "$workspace/apps/desktop/src-tauri/icons/icon.icns" "$application/Contents/Resources/$icon"
cmp "$workspace/core/adapters/claude/bridge/dist/claude-bridge.mjs" \
  "$application/Contents/Resources/providers/claude-bridge.mjs"

data_dir="$HOME/Library/Application Support/$identifier"
database="$data_dir/agent.sqlite3"
startup_log="$HOME/Library/Logs/$identifier/pamu.log"
test ! -e "$database"
if pgrep -x "$executable" >/dev/null; then
  echo "Another Pamu process is already running." >&2
  exit 1
fi
stdout="$work/launch.stdout"
stderr="$work/launch.stderr"
touch "$stdout" "$stderr"

launch_and_wait_ready() {
  open -n --stdout "$stdout" --stderr "$stderr" "$application"
  # Launch Services can canonicalize the temporary bundle's executable path.
  for attempt in {1..60}; do
    pid=$(pgrep -n -x "$executable" || true)
    if [[ -n "$pid" && -s "$database" ]] && grep -Fq '"stage":"ready"' "$startup_log" 2>/dev/null; then
      ps -p "$pid" -o pid=,comm=
      return 0
    fi
    sleep 0.5
  done
  echo "Pamu startup did not complete within 30 seconds." >&2
  echo "Detected process ${pid:-none}" >&2
  if [[ -s "$database" ]]; then echo "Pamu created its database at $database." >&2; fi
  tail -n 25 "$stdout" "$stderr" >&2
  exit 1
}

launch_and_wait_ready
echo "Pamu opened its local database and confirmed UI readiness through Launch Services."

# Stop blank-install instance, seed a legacy v1 SQLite database, and verify packaged upgrade + pre-migration backup.
kill "$pid" 2>/dev/null || true
for attempt in {1..20}; do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 0.25
done
if kill -0 "$pid" 2>/dev/null; then
  kill -9 "$pid" 2>/dev/null || true
  for attempt in {1..8}; do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.25
  done
fi
if kill -0 "$pid" 2>/dev/null; then
  echo "Blank-install Pamu process $pid did not exit before legacy upgrade check." >&2
  exit 1
fi
pid=

rm -rf "$data_dir/backups" "$startup_log"
node "$workspace/scripts/release/seed-legacy-smoke-db.mjs" "$database"
launch_and_wait_ready

shopt -s nullglob
pre_migration_backups=("$data_dir"/backups/pre-migration-v1-to-v*.sqlite3)
shopt -u nullglob
if [[ "${#pre_migration_backups[@]}" -lt 1 ]]; then
  echo "Legacy v1 startup did not create an automatic pre-migration backup under $data_dir/backups." >&2
  exit 1
fi
echo "Pamu migrated the legacy v1 database and created pre-migration backup: ${pre_migration_backups[0]}"
