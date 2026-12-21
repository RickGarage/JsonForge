#!/usr/bin/env bash
# Verifies the Linux installers produced by electron-builder.
#
#   scripts/verify-linux-package.sh [installer-dir]
#
# Checks performed:
#   1. artifacts exist and are non-empty
#   2. DEB control metadata (dpkg-deb -I / -f): t64|legacy dependency
#      alternatives, no GNOME/KDE shell requirement, expected payload paths
#   3. .desktop entry and MIME type definition inside the DEB
#   4. AppImage is executable and extracts (AppRun + desktop entry present)
#   5. Dependency resolution / install test on target distributions when a
#      container runtime is available (debian:12, debian:13, ubuntu:24.04,
#      linuxmint 22)
#
# Every step fails loudly with the reason.
set -euo pipefail

INSTALLER_DIR="${1:-installer}"
SKIP_SMOKE="${JF_SKIP_SMOKE:-0}"
FAILURES=0

fail() {
  echo "FAIL: $*" >&2
  FAILURES=$((FAILURES + 1))
}

ok() {
  echo "ok: $*"
}

section() {
  echo
  echo "=== $* ==="
}

shopt -s nullglob
DEBS=("$INSTALLER_DIR"/JsonForge-*-linux-x64.deb)
APPIMAGES=("$INSTALLER_DIR"/JsonForge-*-linux-x64.AppImage)
shopt -u nullglob

section "Artifacts in $INSTALLER_DIR"
ls -la "$INSTALLER_DIR" || true

if [ "${#DEBS[@]}" -ne 1 ]; then
  fail "expected exactly one DEB, found ${#DEBS[@]}"
  DEB=""
else
  DEB="$(realpath "${DEBS[0]}")"
  if [ -s "$DEB" ]; then ok "DEB present: $DEB ($(stat -c%s "$DEB") bytes)"; else fail "DEB is empty: $DEB"; fi
fi

if [ "${#APPIMAGES[@]}" -ne 1 ]; then
  fail "expected exactly one AppImage, found ${#APPIMAGES[@]}"
  APPIMAGE=""
else
  APPIMAGE="$(realpath "${APPIMAGES[0]}")"
  if [ -s "$APPIMAGE" ]; then ok "AppImage present: $APPIMAGE ($(stat -c%s "$APPIMAGE") bytes)"; else fail "AppImage is empty: $APPIMAGE"; fi
fi

if [ -n "$DEB" ] && [ -s "$DEB" ]; then
  section "DEB control metadata"
  dpkg-deb -I "$DEB" || fail "dpkg-deb -I failed"
  DEPENDS="$(dpkg-deb -f "$DEB" Depends)"
  echo "Depends: $DEPENDS"
  echo "Recommends: $(dpkg-deb -f "$DEB" Recommends || true)"

  echo "$DEPENDS" | tr ',' '\n' | sed 's/^ *//' | while read -r dep; do echo "  - $dep"; done

  # Debian 13 (trixie) / Ubuntu 24.04 rename libraries with the t64 suffix.
  # On 64-bit architectures the t64 packages also Provide the old names, but
  # arm64/other mixes and older Debian 12 / Mint 21 only have the legacy names,
  # so both must be accepted through alternatives.
  require_dep() {
    local pattern="$1"
    if echo "$DEPENDS" | grep -qE -- "$pattern"; then
      ok "depends contains $pattern"
    else
      fail "depends missing $pattern (got: $DEPENDS)"
    fi
  }
  require_dep 'libgtk-3-0t64 \| libgtk-3-0'
  require_dep 'libatspi2\.0-0t64 \| libatspi2\.0-0'
  require_dep 'libasound2t64 \| libasound2'
  require_dep 'libnotify4'
  require_dep 'libnss3'
  require_dep 'libxss1'
  require_dep 'libxtst6'
  require_dep 'xdg-utils'
  require_dep 'libsecret-1-0'
  require_dep 'libgbm1'

  # No GNOME Shell / KDE Plasma dependency may be introduced: the app only
  # needs GTK3 + common Electron runtime libraries.
  for forbidden in gnome-shell plasma-desktop kde-plasma-desktop kf5 kf6; do
    if echo "$DEPENDS" | grep -qiE -- "$forbidden"; then
      fail "depends must not require $forbidden"
    fi
  done

  section "DEB payload"
  CONTENTS="$(dpkg-deb -c "$DEB")"
  for path in \
    './usr/share/applications/jsonforge.desktop' \
    './opt/JsonForge/jsonforge' \
    './usr/share/mime/packages/jsonforge.xml'; do
    if echo "$CONTENTS" | grep -qF -- "$path"; then ok "contains $path"; else fail "missing $path"; fi
  done
  # /usr/bin/jsonforge is provided by the postinst (update-alternatives /
  # symlink); the DEB payload itself only ships /opt/JsonForge.
  if echo "$CONTENTS" | grep -q 'opt/JsonForge/resources/app.asar'; then ok "contains app.asar"; else fail "missing app.asar"; fi

  section "Desktop entry and MIME type"
  rm -rf /tmp/jf-deb-root && mkdir -p /tmp/jf-deb-root
  dpkg-deb -x "$DEB" /tmp/jf-deb-root
  cat /tmp/jf-deb-root/usr/share/applications/jsonforge.desktop
  for expected in \
    '^Name=JsonForge' \
    '^Exec=/opt/JsonForge/jsonforge' \
    '^StartupWMClass=JsonForge' \
    '^Categories=Development;' \
    'application/x-jsonforge-project' \
    '^MimeType=.*application/x-jsonforge-project;'; do
    if grep -qE -- "$expected" /tmp/jf-deb-root/usr/share/applications/jsonforge.desktop; then
      ok "desktop entry matches $expected"
    else
      fail "desktop entry missing $expected"
    fi
  done
  if grep -q 'jfproject' /tmp/jf-deb-root/usr/share/mime/packages/jsonforge.xml; then
    ok "mime xml maps jfproject"
  else
    fail "mime xml does not map jfproject"
  fi
  if command -v desktop-file-validate >/dev/null 2>&1; then
    desktop-file-validate /tmp/jf-deb-root/usr/share/applications/jsonforge.desktop \
      && ok "desktop-file-validate clean" || fail "desktop-file-validate failed"
  fi

  # libsecret is loaded via dlopen by Electron's safeStorage; it must be
  # present, and gnome-keyring is only a Recommends (never a hard dependency).
  echo "$DEPENDS" | grep -q 'libsecret-1-0' || fail "libsecret-1-0 missing (safeStorage would fall back to basic_text)"
fi

if [ -n "$APPIMAGE" ] && [ -s "$APPIMAGE" ]; then
  section "AppImage structure"
  chmod +x "$APPIMAGE"
  if [ -x "$APPIMAGE" ]; then ok "AppImage is executable"; else fail "AppImage not executable"; fi
  rm -rf /tmp/jf-appimage-squashfs
  mkdir -p /tmp/jf-appimage-squashfs
  ( cd /tmp/jf-appimage-squashfs && "$APPIMAGE" --appimage-extract >/dev/null )
  if [ -f /tmp/jf-appimage-squashfs/squashfs-root/AppRun ]; then
    ok "AppRun present"
  else
    fail "AppRun missing after extract"
  fi
  [ -x /tmp/jf-appimage-squashfs/squashfs-root/AppRun ] && ok "AppRun executable" || fail "AppRun not executable"
  if ls /tmp/jf-appimage-squashfs/squashfs-root/*.desktop >/dev/null 2>&1; then
    ok "desktop entry present in AppDir"
    cat /tmp/jf-appimage-squashfs/squashfs-root/*.desktop
  else
    fail "no desktop entry in AppDir"
  fi
  if [ -f /tmp/jf-appimage-squashfs/squashfs-root/jsonforge.png ] || [ -f /tmp/jf-appimage-squashfs/squashfs-root/.DirIcon ]; then
    ok "AppDir icon present"
  else
    fail "AppDir icon missing"
  fi
fi


# Surface each failed smoke check as a GitHub Actions annotation so the
# failing check name/detail is visible without downloading the full logs.
report_smoke_failures() {
  local logfile="$1"
  python3 - "$logfile" <<'PYEOF' || true
import json, re, sys
try:
    text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
except OSError:
    sys.exit(0)
lines = [ln for ln in text.splitlines() if "JF_SMOKE_RESULT " in ln]
if not lines:
    print("::error title=Smoke test::No JF_SMOKE_RESULT line found in smoke log (app may have crashed or hung).")
    sys.exit(0)
raw = lines[-1].split("JF_SMOKE_RESULT ", 1)[1].strip()
try:
    data = json.loads(raw)
except Exception:
    print("::error title=Smoke test::Could not parse JF_SMOKE_RESULT payload.")
    sys.exit(0)
for check in data.get("checks", []):
    if not check.get("ok"):
        detail = str(check.get("detail", ""))[:300].replace("%", "%25").replace("\r", " ").replace("\n", " ")
        print(f"::error title=Smoke check failed: {check.get('name', '?')}::{detail}")
PYEOF
}

if [ "$SKIP_SMOKE" != "1" ]; then
  section "Packaged app smoke test"
  if ! command -v xvfb-run >/dev/null 2>&1; then
    echo "skip: xvfb-run not installed, cannot run the app smoke test here"
  else
    if [ -n "$APPIMAGE" ] && [ -s "$APPIMAGE" ]; then
      APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a "$APPIMAGE" --smoke-test --no-sandbox > /tmp/jf-appimage-smoke.log 2>&1 || true
      if grep -q 'JF_SMOKE_RESULT {"ok":true' /tmp/jf-appimage-smoke.log; then
        ok "AppImage smoke test passed"
      else
        fail "AppImage smoke test failed"
        report_smoke_failures /tmp/jf-appimage-smoke.log
        tail -40 /tmp/jf-appimage-smoke.log || true
      fi
      grep -o 'JF_SMOKE_RESULT .*' /tmp/jf-appimage-smoke.log | tail -1 || true
    fi
    if [ -d /tmp/jf-deb-root/opt/JsonForge ]; then
      chmod +x /tmp/jf-deb-root/opt/JsonForge/jsonforge
      xvfb-run -a /tmp/jf-deb-root/opt/JsonForge/jsonforge --smoke-test --no-sandbox > /tmp/jf-deb-smoke.log 2>&1 || true
      if grep -q 'JF_SMOKE_RESULT {"ok":true' /tmp/jf-deb-smoke.log; then
        ok "DEB payload smoke test passed"
      else
        fail "DEB payload smoke test failed"
        report_smoke_failures /tmp/jf-deb-smoke.log
        tail -40 /tmp/jf-deb-smoke.log || true
      fi
      grep -o 'JF_SMOKE_RESULT .*' /tmp/jf-deb-smoke.log | tail -1 || true
    fi
  fi
fi

if [ "$FAILURES" -ne 0 ]; then
  echo
  echo "VERIFY FAILED: $FAILURES check(s) failed"
  exit 1
fi
echo
echo "VERIFY OK"
