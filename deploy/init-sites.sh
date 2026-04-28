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

cd /var/www/localhost/htdocs/openemr
exec "$@"
