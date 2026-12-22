#!/usr/bin/env bash
# Checks and opens an app copied from its DMG, as Finder does.
# The "stage" token matched in the startup log mirrors core/runtime/src/diagnostics.rs.
set -euo pipefail
shopt -s nullglob

architecture="$1"
xtask_bin=""
if [[ "${2:-}" == "--xtask-bin" ]]; then
  xtask_bin="${3:?--xtask-bin requires a path}"
fi
workspace="$PWD"
cd desktop-package
shasum -a 256 -c SHA256SUMS
images=(./*.dmg)
test "${#images[@]}" -eq 1
product=$(plutil -extract product raw build.json)
identifier=$(plutil -extract identifier raw build.json)
version=$(plutil -extract version raw build.json)

work=$(mktemp -d)
mounted=false
created_smoke_state=false
pid=
# Stops this disposable instance before replacing any fixture or removing the copied bundle.
stop_application() {
  if [[ -z "$pid" ]]; then return; fi
  kill "$pid" 2>/dev/null || true
  for _ in {1..20}; do
    if ! kill -0 "$pid" 2>/dev/null; then pid=; return; fi
    sleep 0.25
  done
  kill -9 "$pid" 2>/dev/null || true
  for _ in {1..8}; do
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
file_desc="$(file -b "$binary")"
if [[ "$file_desc" != *"$architecture"* ]]; then
  echo "Unexpected binary architecture from file(1): expected $architecture, got: $file_desc" >&2
  exit 1
fi
icon=$(plutil -extract CFBundleIconFile raw "$plist")
cmp "$workspace/apps/desktop/src-tauri/icons/icon.icns" "$application/Contents/Resources/$icon"
cmp "$workspace/apps/desktop/.stage/providers/claude-bridge.mjs" \
  "$application/Contents/Resources/providers/claude-bridge.mjs"

# Ensure Rosetta 2 is available when smoke-testing cross-compiled x86_64 apps on Apple Silicon.
if [[ "$architecture" == "x86_64" && "$(uname -m)" == "arm64" ]]; then
  if ! arch -x86_64 /usr/bin/true 2>/dev/null; then
    softwareupdate --install-rosetta --agree-to-license
  fi
fi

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

# Returns 0 when the startup log contains a numbered storage error entry.
has_numbered_storage_error() {
  if [[ ! -f "$startup_log" ]]; then
    return 1
  fi
  local storage_lines
  storage_lines="$(grep -F '"stage":"storage"' "$startup_log" 2>/dev/null || true)"
  if [[ -z "$storage_lines" ]]; then
    return 1
  fi
  local error_lines
  error_lines="$(grep -F '"level":"ERROR"' <<<"$storage_lines" || true)"
  if [[ -z "$error_lines" ]]; then
    return 1
  fi
  grep -Eq '"error_id":"[0-9a-f-]{36}"' <<<"$error_lines"
}

# Removes the prior active log so archived readiness cannot satisfy a fresh launch.
launch_and_wait() {
  local expected="$1"
  rm -f -- "$startup_log"
  open -n --stdout "$stdout" --stderr "$stderr" "$application"
  # Launch Services can canonicalize the temporary bundle's executable path.
  for _ in {1..60}; do
    pid=$(pgrep -n -x "$executable" || true)
    if has_numbered_storage_error; then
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
  if [[ -n "$xtask_bin" ]]; then
    "$xtask_bin" seed-smoke-db "$database" "$fixture"
  else
    cargo run --manifest-path "$workspace/Cargo.toml" --locked --quiet --package xtask -- seed-smoke-db "$database" "$fixture"
  fi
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
