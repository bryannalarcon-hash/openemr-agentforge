# AgentForge fork of OpenEMR — deployed image
#
# Built from the stable OpenEMR release (openemr/openemr:latest) so we inherit
# the released codebase rather than master. The bleeding-edge master branch
# carries unreleased regressions (e.g. the pnotes.date SQL escaping bug from
# the March 2026 hardening commits) — staying on the released image avoids them.
#
# Two overlays on top of the base image:
#
#  1. A seed of the image's pristine `sites/` directory stashed at
#     /usr/local/share/openemr-sites-template, plus a wrapper entrypoint
#     (init-sites.sh) that copies it into the live `sites/` path on first boot
#     if the mounted volume is empty. This is required because Railway uses
#     bind-mount style volumes which DO NOT auto-populate from the image (unlike
#     Docker's native named volumes). Without this, the empty volume hides the
#     baked-in templates and the entrypoint crashes trying to require sqlconf.php.
#
#  2. The demo-data seeder script (so we can run it once post-deploy via
#     `railway shell --service openemr`).

FROM openemr/openemr:latest

# Stash a copy of the pristine sites/ directory that survives volume mounting
RUN cp -a /var/www/localhost/htdocs/openemr/sites /usr/local/share/openemr-sites-template

# Wrapper entrypoint: seed the volume on first boot, then hand off to openemr.sh.
# Lives under deploy/ (not docker/) because the repo's .gitattributes marks the
# entire docker/ directory as export-ignore, which strips it from git archive
# snapshots used by PaaS builders like Railway.
COPY --chmod=755 deploy/init-sites.sh /usr/local/bin/init-sites.sh

# Demo-data seeder + repro test (run via `railway shell --service openemr` post-deploy)
COPY contrib/util/demo /var/www/localhost/htdocs/openemr/contrib/util/demo

# Clinical Co-Pilot custom module (panel.html, panel.js, tab.php, Bootstrap.php,
# token.php, etc). Without this overlay the openemr image is the stock upstream
# image — `/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php`
# 404s and the smoke test fails. The seed dump's `modules` table has the row
# enabling the module; init-sites.sh's volume seed picks up sites/ but NOT
# this interface/ overlay, so we need an explicit COPY here.
#
# `--chown=apache:apache` is critical: openemr.sh tightens permissions to
# 400/500 owned by `www` for files it knows about, but our COPY'd path is
# outside its chown set. Without this, apache 403s with "Server unable to
# read htaccess file, denying access to be safe" (it can't traverse a
# root-owned dir to look for .htaccess). Mirroring the local dev container's
# `apache:apache` ownership keeps everything readable.
COPY --chown=apache:apache interface/modules/custom_modules/oe-module-clinical-copilot \
     /var/www/localhost/htdocs/openemr/interface/modules/custom_modules/oe-module-clinical-copilot

# Ensure the COPY'd module is world-readable/traversable so apache can serve it
# even if subsequent openemr.sh chown passes touch it.
RUN chmod -R a+rX /var/www/localhost/htdocs/openemr/interface/modules/custom_modules/oe-module-clinical-copilot

# Seed-matching drive crypto keys. The seed SQL dump carries a `keys` table
# whose values were generated against THESE specific drive key files; without
# overlaying them, CryptoGen's drive-vs-DB compatibility check fails and
# every globals.php load 500s. init-sites.sh installs them into the live
# volume on boot when SEED_DRIVE_KEYS=1 is set on the service.
COPY deploy/seed/drive-keys /usr/local/share/openemr-seed-drive-keys

ENTRYPOINT ["/usr/local/bin/init-sites.sh"]
CMD ["./openemr.sh"]
