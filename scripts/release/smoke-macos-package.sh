#!/usr/bin/env bash
# Checks and opens an app copied from its DMG, as Finder does.
# The "stage" token matched in the startup log mirrors core/runtime/src/diagnostics.rs.
set -euo pipefail
shopt -s nullglob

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
created_smoke_state=false
pid=
# Stops this disposable instance before replacing any fixture or removing the copied bundle.
stop_application() {
  if [[ -z "$pid" ]]; then return; fi
  kill "$pid" 2>/dev/null || true
  local attempt
  for attempt in {1..20}; do
    if ! kill -0 "$pid" 2>/dev/null; then pid=; return; fi
    sleep 0.25
  done
  kill -9 "$pid" 2>/dev/null || true
  for attempt in {1..8}; do
    if ! kill -0 "$pid" 2>/dev/null; then pid=; return; fi
    sleep 0.25
  done
  echo "Pamu process $pid did not exit before the next fixture." >&2
  return 1
}

cleanup() {
  stop_application || true
  if "$mounted"; then
    hdiutil detach "$work/mount" -quiet || hdiutil detach -force "$work/mount" -quiet || true
  fi
  if "$created_smoke_state"; then
    rm -rf -- "$data_dir" "$(dirname "$startup_log")" || true
  fi
  rm -rf -- "$work" || true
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
test ! -e "$data_dir"
test ! -e "$(dirname "$startup_log")"
if pgrep -x "$executable" >/dev/null; then
  echo "Another Pamu process is already running." >&2
  exit 1
fi
created_smoke_state=true
stdout="$work/launch.stdout"
stderr="$work/launch.stderr"
touch "$stdout" "$stderr"

# Removes the prior active log so archived readiness cannot satisfy a fresh launch.
launch_and_wait() {
  local expected="$1"
  local attempt
  rm -f -- "$startup_log"
  open -n --stdout "$stdout" --stderr "$stderr" "$application"
  # Launch Services can canonicalize the temporary bundle's executable path.
  for attempt in {1..60}; do
    pid=$(pgrep -n -x "$executable" || true)
    if grep -F '"stage":"storage"' "$startup_log" 2>/dev/null |
       grep -F '"level":"ERROR"' | grep -Eq '"error_id":"[0-9a-f-]{36}"'; then
      if [[ "$expected" != failure ]] || grep -Fq '"stage":"ready"' "$startup_log"; then
        echo "Pamu reached an unexpected storage failure or UI readiness." >&2
        exit 1
      fi
      return 0
    fi
    if [[ "$expected" == ready && -n "$pid" && -s "$database" ]] &&
       grep -Fq '"stage":"ready"' "$startup_log" 2>/dev/null; then
      ps -p "$pid" -o pid=,comm=
      return 0
    fi
    sleep 0.5
  done
  echo "Pamu did not reach the expected startup result within 30 seconds." >&2
  echo "Detected process ${pid:-none}" >&2
  if [[ -s "$database" ]]; then echo "Pamu created its database at $database." >&2; fi
  tail -n 25 "$stdout" "$stderr" >&2
  exit 1
}

launch_and_wait ready
echo "Pamu opened its local database and confirmed UI readiness through Launch Services."
stop_application

for fixture in current higher-version corrupt; do
  cargo run --manifest-path "$workspace/Cargo.toml" --locked --quiet --package xtask -- seed-smoke-db "$database" "$fixture"
  before=$(shasum -a 256 "$database")
  expected=ready
  if [[ "$fixture" != current ]]; then expected=failure; fi
  launch_and_wait "$expected"
  stop_application
  if [[ "$fixture" != current ]]; then
    test "$(shasum -a 256 "$database")" = "$before"
    test ! -e "$database-wal"
    test ! -e "$database-shm"
  fi
  echo "Pamu verified $fixture startup through Launch Services."
done
