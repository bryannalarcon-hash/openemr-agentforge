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

# Install pre-baked seed-matching drive keys when SEED_DRIVE_KEYS=1.
#
# Why this exists: the seed SQL dump in deploy/seed/openemr-seed.sql.gz
# carries a `keys` table from the original local install. When we restore
# that dump into a fresh Railway MySQL, the on-drive crypto keys generated
# by the openemr container during its first boot DON'T match — every
# globals.php load then 500s with "Key in drive is not compatible".
#
# The fix is to ship the seed's matching drive key files (under
# deploy/seed/drive-keys/) and overlay them onto the live volume on boot.
# The Dockerfile copies them to /usr/local/share/openemr-seed-drive-keys/;
# this script links them into the live methods dir when the var is set.
#
# Set SEED_DRIVE_KEYS=1 ONCE on a Railway env that uses the seed dump.
# Idempotent — overwriting matching files is a no-op.
if [ "${SEED_DRIVE_KEYS:-0}" = "1" ]; then
    METHODS_DIR="$SITES_DIR/default/documents/logs_and_misc/methods"
    SEED_KEYS_DIR=/usr/local/share/openemr-seed-drive-keys
    if [ -d "$SEED_KEYS_DIR" ] && [ -n "$(ls -A "$SEED_KEYS_DIR" 2>/dev/null)" ]; then
        mkdir -p "$METHODS_DIR"
        cp -f "$SEED_KEYS_DIR"/* "$METHODS_DIR/"
        chown -R apache:apache "$METHODS_DIR" 2>/dev/null || true
        chmod 600 "$METHODS_DIR"/* 2>/dev/null || true
        echo "init-sites: SEED_DRIVE_KEYS=1 — overlaid seed-matching drive keys into $METHODS_DIR"
        ls -la "$METHODS_DIR" 2>/dev/null || true
    else
        echo "init-sites: SEED_DRIVE_KEYS=1 set but $SEED_KEYS_DIR is missing or empty"
    fi
fi

# Materialize tab.php's expected env file from container env vars.
#
# tab.php reads `/etc/agentforge/copilot.env` (the local install convention)
# as a fallback before falling through to PHP's $_ENV / getenv(). Apache's
# mod_php on Alpine doesn't reliably expose Railway's container env vars to
# PHP scripts, so on Railway we write the file at boot from the env vars
# Railway injected. Idempotent — overwrites every boot with current values.
ENV_DIR=/etc/agentforge
ENV_FILE="$ENV_DIR/copilot.env"
mkdir -p "$ENV_DIR"
{
    [ -n "${AGENT_HMAC_SECRET:-}" ] && echo "AGENT_HMAC_SECRET=$AGENT_HMAC_SECRET"
    [ -n "${COPILOT_API_URL:-}" ]   && echo "COPILOT_API_URL=$COPILOT_API_URL"
} > "$ENV_FILE"
chmod 644 "$ENV_FILE"
echo "init-sites: wrote $ENV_FILE with $(wc -l < "$ENV_FILE") env vars (values redacted)"

# Inject Co-Pilot + Langfuse menu entries into standard.json + chart_review.json.
#
# Why this exists: our fork's openemr.bootstrap.php registers menu entries via
# the modern `MenuEvent::MENU_UPDATE` event dispatcher. The deployed
# openemr/openemr:latest base image's OEGlobalsBag is older and doesn't
# expose `getKernel()` to wire that subscriber, so the auto-injection is a
# no-op. Patch the menu JSONs directly at boot so the entries appear under
# the Misc top-level menu regardless of dispatcher availability.
#
# Idempotent: every boot strips any existing ccp0/lf0 entries from the
# misimg children, then prepends a fresh single pair. The previous
# `grep -q '"menu_id":"ccp0"' …` guard relied on compact JSON encoding,
# but json_encode(JSON_PRETTY_PRINT) writes `"menu_id": "ccp0"` (with a
# space), so the guard never matched and every restart prepended another
# duplicate pair to the Misc menu.
MENU_DIR=/var/www/localhost/htdocs/openemr/interface/main/tabs/menu/menus
LANGFUSE_DOMAIN="${RAILWAY_SERVICE_LANGFUSE_URL:-langfuse-production-90be.up.railway.app}"
for menu_file in "$MENU_DIR/standard.json" "$MENU_DIR/chart_review.json"; do
    [ -f "$menu_file" ] || continue
    php -r "
        \$file = '$menu_file';
        \$json = json_decode(file_get_contents(\$file), false);
        \$copilot = (object)[
            'label' => 'Clinical Co-Pilot',
            'menu_id' => 'ccp0',
            'target' => 'ccp',
            'url' => '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
            'children' => [],
            'requirement' => 0,
        ];
        \$langfuse = (object)[
            'label' => 'Langfuse Observability',
            'menu_id' => 'lf0',
            'target' => '_blank',
            'url' => 'javascript:window.open(\"https://${LANGFUSE_DOMAIN}\", \"_blank\", \"noopener,noreferrer\")',
            'children' => [],
            'requirement' => 0,
        ];
        foreach (\$json as &\$top) {
            if (isset(\$top->menu_id) && \$top->menu_id === 'misimg') {
                // Strip every existing ccp0/lf0 child first so repeat boots
                // don't accumulate duplicates.
                \$top->children = array_values(array_filter(
                    \$top->children,
                    fn(\$c) => !isset(\$c->menu_id) || !in_array(\$c->menu_id, ['ccp0', 'lf0'], true)
                ));
                array_unshift(\$top->children, \$copilot, \$langfuse);
                break;
            }
        }
        file_put_contents(\$file, json_encode(\$json, JSON_PRETTY_PRINT|JSON_UNESCAPED_SLASHES));
    " && echo "init-sites: refreshed Co-Pilot + Langfuse entries in $menu_file"
done

cd /var/www/localhost/htdocs/openemr
exec "$@"
