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
#   1. Checks whether the live sites/ directory is empty.
#   2. If empty, copies the stashed template (baked in by the Dockerfile)
#      into it. After this, `auto_configure.php` finds the scaffolding it
#      expects and installs cleanly.
#   3. On subsequent boots the volume is populated; the seed step is skipped.
#   4. Exec's whatever CMD (default: ./openemr.sh) was passed.
#
# Idempotent: safe to run on every container start.

set -e

SITES_DIR=/var/www/localhost/htdocs/openemr/sites
TEMPLATE_DIR=/usr/local/share/openemr-sites-template

if [ -z "$(ls -A "$SITES_DIR" 2>/dev/null)" ]; then
    echo "init-sites: '$SITES_DIR' is empty; seeding from '$TEMPLATE_DIR'"
    cp -a "$TEMPLATE_DIR/." "$SITES_DIR/"
    chown -R apache:apache "$SITES_DIR" 2>/dev/null || true
else
    echo "init-sites: '$SITES_DIR' already populated; skipping seed"
fi

cd /var/www/localhost/htdocs/openemr
exec "$@"
