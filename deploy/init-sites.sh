#!/bin/sh
#
# init-sites.sh — seed the OpenEMR `sites/` directory on first boot.
#
# Railway (and other PaaS bind-mount style volume systems) overlay the
# container's mount path with an empty host directory rather than copying
# the image's existing contents into the volume. This hides the pre-baked
# `sites/default/` template that OpenEMR's entrypoint depends on.
#
# This script:
#   1. Checks for a marker file `.init-sites-seeded` in the live sites/ dir.
#   2. If absent, copies the stashed template (baked in by the Dockerfile)
#      into it, then writes the marker. After this, `auto_configure.php`
#      finds the scaffolding it expects and installs cleanly.
#   3. On subsequent boots the marker exists; the seed step is skipped.
#   4. Exec's whatever CMD (default: ./openemr.sh) was passed.
#
# Why a marker file and not "is the directory empty?": Railway's fresh
# ext4 volumes ship with a `lost+found` directory at the mount root, so a
# naive `ls -A` empty-check returns non-empty even on an unseeded volume.
# The marker is also safer if the volume ever contains real data — we never
# overwrite anything that was there before.
#
# Idempotent: safe to run on every container start.

set -e

SITES_DIR=/var/www/localhost/htdocs/openemr/sites
TEMPLATE_DIR=/usr/local/share/openemr-sites-template
MARKER="$SITES_DIR/.init-sites-seeded"

if [ ! -f "$MARKER" ]; then
    echo "init-sites: marker '$MARKER' absent; seeding from '$TEMPLATE_DIR'"
    echo "init-sites: pre-seed contents of $SITES_DIR:"
    ls -la "$SITES_DIR" 2>/dev/null || true

    cp -a "$TEMPLATE_DIR/." "$SITES_DIR/"
    chown -R apache:apache "$SITES_DIR" 2>/dev/null || true
    touch "$MARKER"

    echo "init-sites: seed complete; post-seed contents (top level):"
    ls -la "$SITES_DIR" 2>/dev/null | head -20 || true
else
    echo "init-sites: marker '$MARKER' present; skipping seed"
fi

# Optional: wipe the on-drive crypto key files when WIPE_DRIVE_KEYS=1 is set.
# Use case: a seed-restored DB carries a `keys` table from a different OpenEMR
# install, and the drive key files in the volume were generated against the
# image's auto-init keys. The mismatch crashes every globals.php load with
# "Key in drive is not compatible". Wiping the drive files lets CryptoGen
# regenerate them encrypted with the current DB keys. Set this var ONCE
# (then unset before the next restart) — leaving it on means you lose
# anything previously encrypted with the drive keys on every boot.
if [ "${WIPE_DRIVE_KEYS:-0}" = "1" ]; then
    METHODS_DIR="$SITES_DIR/default/documents/logs_and_misc/methods"
    if [ -d "$METHODS_DIR" ]; then
        echo "init-sites: WIPE_DRIVE_KEYS=1 — clearing $METHODS_DIR"
        rm -f "$METHODS_DIR"/* 2>/dev/null || true
        ls -la "$METHODS_DIR" 2>/dev/null || true
    else
        echo "init-sites: WIPE_DRIVE_KEYS=1 set but $METHODS_DIR doesn't exist (nothing to wipe)"
    fi
fi

cd /var/www/localhost/htdocs/openemr
exec "$@"
