# AgentForge fork of OpenEMR — deployed image
#
# Built from the stable OpenEMR release (openemr/openemr:latest) so we inherit
# the released codebase rather than master. The bleeding-edge master branch
# carries unreleased regressions (e.g. the pnotes.date SQL escaping bug from
# the March 2026 hardening commits) — staying on the released image avoids them.
#
# We overlay only the things the fork actually needs that the base image lacks:
#   - the demo-data seeder script (so we can run it once post-deploy via
#     `railway shell --service openemr`)
#
# Project documentation (AUDIT.md, ARCHITECTURE.md, USERS.md) is intentionally
# NOT copied in — those live in the repo for review/grading, not in the
# running container.

FROM openemr/openemr:latest

COPY contrib/util/demo /var/www/localhost/htdocs/openemr/contrib/util/demo
