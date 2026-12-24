#!/usr/bin/env bash
# Checks and opens an app copied from its DMG, as Finder does, delegating log/DB state checks to `xtask`.
set -euo pipefail
shopt -s nullglob

architecture="$1"
shift
xtask_bin=""
fixtures_dir=""
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --xtask-bin)
      xtask_bin="${2:?--xtask-bin requires a path}"
      shift 2
      ;;
    --fixtures-dir)
      fixtures_dir="${2:?--fixtures-dir requires a path}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done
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
  if [[ -z "$pid" && "$created_smoke_state" == true && -n "${executable:-}" ]]; then
    pid=$(pgrep -n -x "$executable" || true)
  fi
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

run_xtask() {
  if [[ -n "$xtask_bin" ]]; then
    "$xtask_bin" "$@"
  else
    cargo run --manifest-path "$workspace/Cargo.toml" --locked --quiet --package xtask -- "$@"
  fi
}

# Removes the prior active log so archived readiness cannot satisfy a fresh launch.
launch_and_wait() {
  local expected="$1"
  rm -f -- "$startup_log"
  open -n --stdout "$stdout" --stderr "$stderr" "$application"
  local verify_args=(verify-smoke-log --expect "$expected" --log "$startup_log" --timeout-ms 30000)
  if [[ "$expected" == ready ]]; then
    verify_args+=(--database "$database")
  fi
  if ! run_xtask "${verify_args[@]}"; then
    pid=$(pgrep -n -x "$executable" || true)
    echo "Detected process ${pid:-none}" >&2
    if [[ -s "$database" ]]; then echo "Pamu created its database at $database." >&2; fi
    tail -n 25 "$stdout" "$stderr" >&2
    exit 1
  fi
  pid=$(pgrep -n -x "$executable" || true)
  if [[ "$expected" == ready ]]; then
    if [[ -z "$pid" ]]; then
      echo "Pamu exited unexpectedly after logging readiness." >&2
      exit 1
    fi
    ps -p "$pid" -o pid=,comm=
  fi
}

launch_and_wait ready
echo "Pamu opened its local database and confirmed UI readiness through Launch Services."
stop_application

for fixture in current higher-version corrupt; do
  if [[ -n "$fixtures_dir" ]]; then
    rm -f -- "$database-wal" "$database-shm"
    cp "$fixtures_dir/$fixture.sqlite3" "$database"
    before_sha="$(tr -d '[:space:]' < "$fixtures_dir/$fixture.sqlite3.sha256")"
  else
    run_xtask seed-smoke-db "$database" "$fixture" --sha256-out "$work/$fixture.sha256"
    before_sha="$(tr -d '[:space:]' < "$work/$fixture.sha256")"
  fi
  expected=ready
  if [[ "$fixture" != current ]]; then expected=storage-failure; fi
  launch_and_wait "$expected"
  stop_application
  if [[ "$fixture" != current ]]; then
    run_xtask verify-smoke-log --expect db-unchanged --database "$database" --expected-sha256 "$before_sha"
  fi
  echo "Pamu verified $fixture startup through Launch Services."
done
