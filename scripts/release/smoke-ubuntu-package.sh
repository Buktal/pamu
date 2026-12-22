#!/usr/bin/env bash
# Installs the Ubuntu .deb package in a fresh container, validates the staged .AppImage binary header,
# and opens the installed desktop entry to verify startup and single-instance activation.
# Uses preinstalled runtime dependencies from `ghcr.io/buktal/pamu-smoke` when present and falls back
# to `apt-get` only when run inside a stock Ubuntu container.
# The "stage" tokens matched in the startup log mirror core/runtime/src/diagnostics.rs.
set -euo pipefail
shopt -s nullglob

cd /package
packages=(./*.deb)
test "${#packages[@]}" -eq 1

appimages=(./*.AppImage)
test "${#appimages[@]}" -eq 1

# Verify checksums for every collected Ubuntu package (.deb and .AppImage).
sha256sum -c /package/SHA256SUMS

# Verify the AppImage payload is a non-empty ELF binary without requiring FUSE inside Docker
# (POSIX execute bits are checked pre-upload before Actions zip artifact transfer).
appimage_file="${appimages[0]}"
test -s "$appimage_file"
elf_magic="$(od -An -N4 -tx1 -v "$appimage_file" | tr -d ' \n')"
if [[ "$elf_magic" != "7f454c46" ]]; then
  echo "AppImage payload does not start with an ELF header: $appimage_file (got $elf_magic)" >&2
  exit 1
fi

# Stage the .deb installer on the guest filesystem before dpkg/APT reads it.
staging=$(mktemp -d)
deb_basename="${packages[0]##*/}"
package="$staging/$deb_basename"
trap 'rm -f -- "$package"; rmdir -- "$staging"' EXIT
chmod 0755 "$staging"
install -m 0644 "${packages[0]}" "$package"
cd "$staging"
awk -v f="$deb_basename" 'substr($0, 67) == f' /package/SHA256SUMS | sha256sum -c -

export DEBIAN_FRONTEND=noninteractive
if command -v xvfb-run >/dev/null && command -v dbus-run-session >/dev/null &&
   command -v gtk-launch >/dev/null && command -v xdotool >/dev/null &&
   dpkg -i "$package"; then
  echo "Installed $deb_basename using prebaked smoke image dependencies."
else
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends "$package" libgtk-3-bin dbus-x11 xvfb xauth xdotool
fi

package_name=$(dpkg-deb -f "$package" Package)
while IFS= read -r installed; do
  case "$installed" in
    */providers/claude-bridge.mjs) bridge="$installed" ;;
    /usr/share/applications/*.desktop) desktop="$installed" ;;
  esac
done < <(dpkg-query -L "$package_name")
test -s "${bridge:?The Claude bridge resource is missing}"
test -s "${desktop:?The desktop entry is missing}"

for executable in node claude codex opencode pi; do
  if command -v "$executable" >/dev/null; then
    echo "Unexpected runtime or Agent CLI in the smoke environment: $executable" >&2
    exit 1
  fi
done

useradd --create-home --shell /bin/bash pamu-smoke
entry=$(basename "$desktop" .desktop)
# shellcheck disable=SC2016
runuser -u pamu-smoke -- xvfb-run -a dbus-run-session -- bash -euo pipefail -c '
  stop_pamu() {
    local uid; uid="$(id -u)"
    pkill -u "$uid" -x pamu 2>/dev/null || return 0
    for _ in {1..20}; do pgrep -u "$uid" -x pamu >/dev/null || return 0; sleep 0.25; done
    pkill -9 -u "$uid" -x pamu 2>/dev/null || true
    for _ in {1..8}; do pgrep -u "$uid" -x pamu >/dev/null || return 0; sleep 0.25; done
  }
  trap stop_pamu EXIT
  gtk-launch "$1"
  database="$HOME/.local/share/win.buktal.pamu/agent.sqlite3"
  startup_log="$HOME/.local/share/win.buktal.pamu/logs/pamu.log"
  for attempt in {1..40}; do
    if test -s "$database" && xdotool search --onlyvisible --name "^Pamu$" >/dev/null &&
       grep -Fq "\"stage\":\"ready\"" "$startup_log" 2>/dev/null; then
      echo "Pamu opened its local database and confirmed UI readiness from the desktop entry."
      break
    fi
    if [[ "$attempt" == 40 ]]; then
      echo "Pamu did not open the database and confirm UI readiness within 20 seconds." >&2
      exit 1
    fi
    sleep 0.5
  done

  gtk-launch "$1"
  for attempt in {1..20}; do
    if grep -Fq "\"stage\":\"activation\"" "$startup_log"; then
      echo "A second desktop launch activated the running Pamu window."
      exit 0
    fi
    sleep 0.5
  done
  echo "The second launch did not activate the running Pamu window." >&2
  exit 1
' -- "$entry"

for fixture in current higher-version corrupt; do
  test -s "/fixtures/$fixture.sqlite3"
  account="pamu-$fixture"
  data_dir="/home/$account/.local/share/win.buktal.pamu"
  database="$data_dir/agent.sqlite3"
  useradd --create-home --shell /bin/bash "$account"
  install -d -o "$account" -g "$account" -m 0700 "$data_dir"
  install -o "$account" -g "$account" -m 0600 "/fixtures/$fixture.sqlite3" "$database"
  before=$(sha256sum "$database")
  # shellcheck disable=SC2016
  runuser -u "$account" -- xvfb-run -a dbus-run-session -- bash -euo pipefail -c '
    stop_pamu() {
      local uid; uid="$(id -u)"
      pkill -u "$uid" -x pamu 2>/dev/null || return 0
      for _ in {1..20}; do pgrep -u "$uid" -x pamu >/dev/null || return 0; sleep 0.25; done
      pkill -9 -u "$uid" -x pamu 2>/dev/null || true
      for _ in {1..8}; do pgrep -u "$uid" -x pamu >/dev/null || return 0; sleep 0.25; done
    }
    trap stop_pamu EXIT
    gtk-launch "$1"
    data_dir="$HOME/.local/share/win.buktal.pamu"
    startup_log="$data_dir/logs/pamu.log"
    for attempt in {1..40}; do
      if grep -F "\"stage\":\"storage\"" "$startup_log" 2>/dev/null |
         grep -F "\"level\":\"ERROR\"" | grep -Eq "\"error_id\":\"[0-9a-f-]{36}\""; then
        if [[ "$2" == current ]] || grep -Fq "\"stage\":\"ready\"" "$startup_log"; then
          echo "Pamu reached an unexpected storage failure or UI readiness." >&2
          exit 1
        fi
        echo "Pamu recorded a numbered storage failure for $2 on Ubuntu."
        exit 0
      fi
      if [[ "$2" == current ]] && grep -Fq "\"stage\":\"ready\"" "$startup_log" 2>/dev/null; then
        echo "Pamu opened the complete current database baseline on Ubuntu."
        exit 0
      fi
      sleep 0.5
    done
    echo "Pamu did not reach the expected $2 startup result within 20 seconds." >&2
    exit 1
  ' -- "$entry" "$fixture"
  if [[ "$fixture" != current ]]; then
    test "$(sha256sum "$database")" = "$before"
    test ! -e "$database-wal"
    test ! -e "$database-shm"
    echo "Pamu preserved the $fixture original database on Ubuntu."
  fi
done
