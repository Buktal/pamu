#!/usr/bin/env bash
# Installs the Ubuntu .deb package in a fresh container, validates the staged .AppImage binary header,
# and opens the installed desktop entry to verify startup and single-instance activation.
# The "stage" tokens matched in the startup log mirror core/runtime/src/diagnostics.rs.
set -euo pipefail

cd /package
packages=(./*.deb)
test "${#packages[@]}" -eq 1

appimages=(./*.AppImage)
test "${#appimages[@]}" -eq 1

# Verify checksums for every collected Ubuntu package (.deb and .AppImage).
sha256sum -c /package/SHA256SUMS

# Verify the AppImage payload is a non-empty executable ELF binary without requiring FUSE inside Docker.
appimage_file="${appimages[0]}"
test -s "$appimage_file"
test -x "$appimage_file"
elf_magic="$(od -An -N4 -tx1 -v "$appimage_file" | tr -d ' \n')"
if [[ "$elf_magic" != "7f454c46" ]]; then
  echo "AppImage payload does not start with an ELF header: $appimage_file (got $elf_magic)" >&2
  exit 1
fi

# Stage the .deb installer on the guest filesystem before APT reads it.
staging=$(mktemp -d)
deb_basename="${packages[0]##*/}"
package="$staging/$deb_basename"
trap 'rm -f -- "$package"; rmdir -- "$staging"' EXIT
chmod 0755 "$staging"
install -m 0644 "${packages[0]}" "$package"
cd "$staging"
grep -F "  $deb_basename" /package/SHA256SUMS | sha256sum -c -

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq "$package" libgtk-3-bin dbus-x11 xvfb xauth xdotool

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
runuser -u pamu-smoke -- xvfb-run -a dbus-run-session -- bash -euo pipefail -c '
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

if [[ -f /legacy-agent.sqlite3 ]]; then
  useradd --create-home --shell /bin/bash pamu-upgrade
  install -d -o pamu-upgrade -g pamu-upgrade -m 0700 /home/pamu-upgrade/.local/share/win.buktal.pamu
  install -o pamu-upgrade -g pamu-upgrade -m 0600 /legacy-agent.sqlite3 /home/pamu-upgrade/.local/share/win.buktal.pamu/agent.sqlite3
  runuser -u pamu-upgrade -- xvfb-run -a dbus-run-session -- bash -euo pipefail -c '
    gtk-launch "$1"
    data_dir="$HOME/.local/share/win.buktal.pamu"
    startup_log="$data_dir/logs/pamu.log"
    for attempt in {1..40}; do
      if grep -Fq "\"stage\":\"ready\"" "$startup_log" 2>/dev/null; then
        shopt -s nullglob
        backups=("$data_dir"/backups/pre-migration-v1-to-v*.sqlite3)
        shopt -u nullglob
        if [[ "${#backups[@]}" -ge 1 ]]; then
          echo "Pamu migrated the legacy v1 database and created pre-migration backup on Ubuntu."
          exit 0
        fi
      fi
      sleep 0.5
    done
    echo "Legacy v1 startup did not reach ready with a pre-migration backup within 20 seconds." >&2
    exit 1
  ' -- "$entry"
fi
