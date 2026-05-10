# Deployment Guide — Railway (GitLab primary, GitHub mirror)

> **Last verified against dev:** `cafb6a5fb` (master converged on
> 2026-05-10 via MR !5 + MR !7).
>
> **🟡 Railway deployment is currently stopped (post-grading
> teardown).** Project, service env vars, volumes, and deployment
> history are all intact. To revive: run `deploymentRedeploy`
> against the IDs in
> [`memory-bank/activeContext.md`](./memory-bank/activeContext.md)
> §"Deployment status", or do a fresh `railway up` for the
> `agent` and `openemr` services from current `master`. Full
> revival procedure in
> [`memory-bank/deployment.md`](./memory-bank/deployment.md)
> §"Recovery from de-deployed services" (and §8 — "Picking this up
> on Railway today" — for the post-Q12 fresh-setup runbook a new
> agent walks through). Phrase: "currently stopped" — the
> stack may revive any time the user re-runs the redeploy.

Walkthrough for getting this OpenEMR fork onto a public Railway URL.

**Goal at the end of this doc:** an empty (no demo data yet) OpenEMR instance running at `https://<your-service>.up.railway.app/`, with HTTPS, where you can log in as admin. Data migration is a separate follow-up step.

**About the GitLab + GitHub setup:** GitLab (your school's self-hosted instance at `labs.gauntletai.com`) is your day-to-day repo. A GitHub mirror exists for two reasons stacked: (1) the AgentForge case study (page 8) requires the submission deliverable to be a GitHub repo, and (2) Railway's git integration only supports `gitlab.com` and `github.com` — it cannot OAuth into a self-hosted GitLab. So **Railway connects to the GitHub mirror, not GitLab directly**. GitLab pushes to GitHub automatically on every commit via its built-in *push mirror* feature, so you only ever `git push origin master` once and the mirror + Railway pick it up downstream.

**Topology:**

```
local  →  GitLab (origin, school requirement)
              ↓ auto push-mirror (set up once)
           GitHub (case-study submission requirement)
              ↓ Railway integration
           Railway  →  deployed app
```

---

## 0. Prerequisites

- A GitLab account (gitlab.com or self-hosted).
- A GitHub account (only for the submission mirror).
- A Railway account ([railway.app](https://railway.app), free tier is enough).
- `git` installed locally.
- (Optional) Railway CLI: `npm install -g @railway/cli`.

---

## 1. Create both repos

### 1a. GitLab (primary, school-hosted)

1. Go to your school GitLab (`labs.gauntletai.com`) → **New project** → **Create blank project**.
2. **Project name:** matches the repo (e.g. `penemr-agentforge`).
3. **Visibility: Private.** The case-study PDF is gitignored, but private avoids any leak risk.
4. **Initialize repository with a README:** *unchecked* — your local repo already has content.
5. Click **Create project**.
6. On the project page, copy the SSH URL. **Important:** because the school instance uses a non-standard SSH port (22022), the URL is the `ssh://` form with the port spelled out, not the short `git@host:path` shorthand:
   ```
   ssh://git@labs.gauntletai.com:22022/<your-username>/<repo-name>.git
   ```
   The short `git@labs.gauntletai.com:...` form will silently try port 22 and fail.

### 1b. GitHub (mirror, required for case-study submission)

1. Go to [github.com/new](https://github.com/new).
2. **Repository name:** match the GitLab name for clarity (`openemr` or `openemr-agentforge`).
3. **Visibility: Private** (same reasoning).
4. **Do NOT** initialize with README, Dockerfile, or .gitignore — the mirror will populate it.
5. Create.
6. Copy the repo URL: `https://github.com/<your-username>/<repo-name>.git`.

### 1c. Create a GitHub Personal Access Token (for the mirror)

GitLab needs a token to push to GitHub on your behalf.

1. GitHub: **Settings** → **Developer settings** → **Personal access tokens** → **Tokens (classic)** → **Generate new token (classic)**.
2. **Note:** `gitlab-mirror`
3. **Expiration:** at least past your case-study final deadline (Sunday + a few weeks of buffer).
4. **Scopes:** check **`repo`** (full control of code/issues/PRs) AND **`workflow`** (permission to create or update GitHub Actions workflow files). Both are required — OpenEMR's repo contains `.github/workflows/*.yml` files, and GitHub rejects the mirror push if `workflow` scope is missing with an error like `refusing to allow a Personal Access Token to create or update workflow ... without 'workflow' scope`. Nothing else is needed.
5. Generate, **copy the token immediately** (you won't see it again).

### 1d. Configure GitLab push mirror to GitHub

This makes every `git push` to GitLab automatically propagate to GitHub.

1. In your GitLab project: **Settings** → **Repository** → expand **Mirroring repositories**.
2. **Git repository URL:** paste your GitHub repo URL but inject your username: `https://<your-github-username>@github.com/<your-github-username>/<repo-name>.git`
3. **Mirror direction:** `Push`.
4. **Authentication method:** `Password`.
5. **Password:** paste the GitHub Personal Access Token from step 1c.
6. Leave **Keep divergent refs** and **Mirror only protected branches** at defaults.
7. Click **Mirror repository**.

You'll see the new mirror entry. Initial sync runs after your first push (Step 4 below). To force a sync at any time, click the **circular arrow icon** next to the mirror.

---

## 2. Configure your local git remotes

Your local repo currently has `origin` pointing at the upstream `openemr/openemr` (read-only for you). Re-point it at your GitLab repo.

```bash
cd /home/green/projects/openemr

# Rename the upstream remote so you can still pull updates from it later
git remote rename origin upstream

# Add your GitLab fork as the new origin — note the ssh:// + :22022 form
git remote add origin ssh://git@labs.gauntletai.com:22022/<your-username>/<repo-name>.git

# (If origin already exists from an earlier attempt, replace 'add' with 'set-url':)
# git remote set-url origin ssh://git@labs.gauntletai.com:22022/<your-username>/<repo-name>.git

# Sanity check — you should see two remotes
git remote -v
# upstream   https://github.com/openemr/openemr.git (fetch)
# upstream   https://github.com/openemr/openemr.git (push)
# origin     ssh://git@labs.gauntletai.com:22022/<your-username>/<repo-name>.git (fetch)
# origin     ssh://git@labs.gauntletai.com:22022/<your-username>/<repo-name>.git (push)
```

You do **not** add GitHub as a remote — GitLab handles that side via the push mirror.

**Why the explicit `ssh://` form?** Standard SSH is on port 22, where the short `git@host:path/repo.git` syntax works. The school's GitLab is on port 22022 (a custom SSH port chosen to avoid conflicts on shared infrastructure). For any non-default SSH port you must use the full `ssh://user@host:PORT/path/repo.git` URL form — git's shorthand has no slot for the port.

---

## 3. Commit your local work

You have several uncommitted things. Group them into clean commits so the history reads well.

```bash
# Confirm the case-study PDF is now gitignored (should NOT appear in untracked)
git status

# Commit 1: the SQL escaping bug fix (worth its own commit so it's easy to upstream later)
git add library/formdata.inc.php
git commit -m "fix(formdata): repair escape_sql_column_name long-form whitelist after table-name backtick hardening"

# Commit 2: the demo seeder + repro test
git add contrib/util/demo
git commit -m "chore(demo): add Synthea-aware demo seeder and pnotes.date repro"

# Commit 3: the deployment plumbing
git add Dockerfile .gitignore
git commit -m "build: add fork Dockerfile based on openemr/openemr:latest for Railway"

# Commit 4: the project planning docs
git add AUDIT.md ARCHITECTURE.md USERS.md DEPLOYMENT.md
git commit -m "docs: add AgentForge audit, architecture, users, and deployment docs"
```

---

## 4. Push to GitLab (mirrors to GitHub automatically)

```bash
git push -u origin master
```

First push is large (full OpenEMR ~25-year history) — 1–3 minutes on a normal connection.

After the push completes, go back to the GitLab mirror page (Settings → Repository → Mirroring repositories) and verify the **Last successful update** timestamp turns recent. If it shows an error, click the circular arrow to retry; the most common cause is a typo'd PAT.

Open your GitHub repo in a browser — you should see all four commits there too. From now on, every `git push origin master` updates both.

---

## 5. Set up the Railway project

1. Sign in to [railway.app](https://railway.app).
2. **New Project** → **Empty Project**. Name it `openemr-agentforge`.

### 5a. Add the MySQL plugin

1. **+ New** → **Database** → **Add MySQL**.
2. Wait ~30 sec. Railway provisions a managed MariaDB-compatible database.
3. Click the MySQL service → **Variables** tab. You'll see `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`, `MYSQL_ROOT_PASSWORD`. These are auto-injected; you'll reference them by name in the openemr service shortly.

---

## 6. Add the OpenEMR service from your GitHub mirror

Railway's git integration only supports `gitlab.com` and `github.com` — it cannot OAuth into your school's self-hosted GitLab at `labs.gauntletai.com`. So Railway connects to the **GitHub mirror** rather than GitLab directly. The mirror you set up in §1d keeps the two in sync automatically; you push to GitLab, GitHub updates within seconds, Railway sees the change and rebuilds.

1. Inside the same Railway project: **+ New** → **GitHub Repo**.
2. Authorize Railway to access your GitHub if prompted (one-time OAuth handshake).
3. Pick the GitHub mirror repo from the list.
4. Railway scans the repo. Because we have a `Dockerfile` at the root, it auto-detects "Dockerfile build" and starts building. You can configure the rest while it builds.

### 6a. Environment variables

Click the openemr service → **Variables** tab → **+ Add** for each:

| Variable | Value |
|---|---|
| `MYSQL_HOST` | `${{MySQL.MYSQL_HOST}}` |
| `MYSQL_ROOT_PASS` | `${{MySQL.MYSQL_ROOT_PASSWORD}}` |
| `MYSQL_USER` | `${{MySQL.MYSQL_USER}}` |
| `MYSQL_PASS` | `${{MySQL.MYSQL_PASSWORD}}` |
| `OE_USER` | `admin` |
| `OE_PASS` | *(generate a strong password — type it directly, do not commit)* |

The `${{MySQL.X}}` syntax is Railway's shared-variable reference — it resolves at deploy time using the values from the MySQL plugin.

### 6b. Persistent volume

OpenEMR needs `sites/` to persist (per-tenant data: site keys, uploads, customizations). Without a volume, every redeploy wipes it.

Volume creation lives at the **project canvas level** in current Railway UI, not inside the service's Settings sidebar:

1. Navigate back to the project canvas (click the project name in the top-left).
2. Click **+ New** (top-right of the canvas).
3. Choose **Volume** (grouped near Database / Empty Service).
4. In the dialog:
   - **Service:** `openemr` (which service the volume mounts into)
   - **Mount path:** `/var/www/localhost/htdocs/openemr/sites`
   - **Size:** 1 GB
5. Create. The volume appears as its own node on the canvas, visually linked to the openemr service.

(In some Railway UI versions there's a per-service "Attach Volume" path — click the openemr service tile on the canvas, look for a `+` or "Add Resource" near the service name. Same outcome.)

### 6c. Public domain

1. **Settings** → **Networking** → **Generate Domain**.
2. Note the URL (e.g. `openemr-production-XXXX.up.railway.app`).
3. HTTPS via Let's Encrypt is automatic.

---

## 7. Watch the first deploy

1. openemr service → **Deployments** tab.
2. First build takes 3–8 min (downloading the `openemr/openemr:latest` base image is the slow part).
3. After build, watch **Deploy logs**. Look for:
   - `EASY_DEV_MODE_NEW enabled` (or similar)
   - `Running quick setup!`
   - `OpenEMR configured.`
   - `Setup Complete!`
   - `Starting apache!`
   - `httpd: Apache/X.X configured -- resuming normal operations`
4. Service health turns green within ~2 min after that.

---

## 8. Sanity check

In your terminal:

```bash
# Should return HTTP 200 or 302 redirect to login
curl -I https://<your-service>.up.railway.app/
```

Then open it in a browser. You should see the OpenEMR login page over HTTPS. Log in as `admin` / `<the OE_PASS you set>`. You'll see an empty instance — that's expected. Demo data migration is the next step.

---

## What's next (after sanity check passes)

- **Data migration:** restore the local mysqldump + `sites/` tarball into Railway. Walked through in `ARCHITECTURE.md` §6.4.
- **Add Redis plugin** (one click) — needed when we start the agent service.
- **Add the agent service** — separate Node.js Dockerfile in a sibling folder, push, add as a third Railway service.
- **Confirm the GitHub mirror has the deployed-link in its README** before final submission (the case study wants the deployed URL discoverable from the GitHub repo).

---

## Branch model — `dev` integration target, `master` release

`dev` is the working integration target. Treat it as agents would
otherwise treat `master`:

- **All feature branches → MR → `dev`** (auto-merge on green pipeline).
- **`master` is the release / case-study grading branch.** Promotion
  is `dev → master` via a fast-forward MR; user-only action.
- GitLab project-level setting **"Pipelines must succeed"** is ON, so
  every MR (regardless of target) runs through typecheck + unit-tests
  + eval-gate before it can merge.
- Merge method is **fast-forward**.

This was proven end-to-end in the Q12 cycle: MR !5 promoted Q12 work
dev → master after pipeline #4530 returned green; MR !7 promoted the
centralize-deploy work after pipeline #4540 returned green; the HARD
GATE was demonstrated by MR !6 (`dev-regression` branch) where
pipeline #4533 exited 1 at the eval-gate stage and
`detailed_merge_status: ci_must_pass` blocked the merge.

Mirror in [`memory-bank/activeContext.md`](./memory-bank/activeContext.md)
§"Branch model" — the source of truth on day-to-day branch hygiene.

---

## Modern Patient Dashboard — build / serve

Q12 (Modern Patient Dashboard, surprise challenge) ships the SPA
under `interface/modules/custom_modules/oe-module-modern-dashboard/`.
The SPA is **statically exported** to `public/` and served
directly by OpenEMR Apache — there is **no Node runtime in
production** for the dashboard.

Build pipeline:

```bash
cd interface/modules/custom_modules/oe-module-modern-dashboard/spa
npm install
NEXT_PUBLIC_OAUTH_CLIENT_ID=<production-client-id> \
NEXT_PUBLIC_OAUTH_CLIENT_SECRET=<production-client-secret> \
NEXT_PUBLIC_AGENT_BASE_URL=https://<agent-railway-url> \
  npm run build
rm -rf ../public && mv out ../public
git add ../public && git commit -m "chore: rebuild SPA"
git push origin dev
```

Apache serves the resulting bundle at:

```
/interface/modules/custom_modules/oe-module-modern-dashboard/public/
```

The PHP module bootstrap at
`oe-module-modern-dashboard/openemr.bootstrap.php` registers two
event listeners: a top-menu entry under Miscellaneous, and a
demographics-page button injection that deep-links straight to
`/patient/?id=<fhir-uuid>` (the listener resolves OpenEMR `pid` →
FHIR `Patient.id` via `patient_data.uuid` + `UuidRegistry::uuidToString()`).

`deploy/install-local.sh` automates the full local provisioning:
Step 6c patches `globals.site_addr_oath` to single-origin HTTP for
loopback dev (avoids the self-signed `:9300` cert warning),
Step 6c also backfills `system/CareTeam.read` on the existing
system OAuth client, Step 6d registers a fresh `client_secret_post`
public client at `/oauth2/default/registration` and admin-enables
it, Step 8b builds the SPA with the resulting client_id/secret
inlined and deploys to `public/`. Re-runs are idempotent —
`deploy/.local-secrets.env` persists the OAuth client ID so the
script reuses the same registration.

For Railway production: see `memory-bank/deployment.md` §8 for the
runbook (the env vars to set on each service, post-deploy SQL
patches, and the SPA-rebuild step). Production should leave
`globals.site_addr_oath` at the HTTPS public URL.

---

## See also

- **`DEPLOY_DOCKER.md` §"Required env vars"** for the W2-era env
  wiring you'll need on top of the W1 baseline below: `VOYAGE_API_KEY`
  / `COHERE_API_KEY` for the RAG pipeline, `LANGFUSE_*` for
  observability. The pgvector image substitution
  (`pgvector/pgvector:pg16` in place of vanilla Postgres) is
  documented in DEPLOY_DOCKER.md's "What gets brought up" service
  table.
- **`memory-bank/deployment.md` §8** for the full Railway-revival
  runbook (the env vars to set per service, the post-deploy SQL
  patches OpenEMR's volume needs, and the SPA-rebuild step). It
  also covers the additional Q12-era variables: `MDASH_OAUTH_CLIENT_ID`
  / `MDASH_OAUTH_CLIENT_SECRET` (persisted in
  `deploy/.local-secrets.env` by `install-local.sh`),
  `RAG_PG_URL`, and `RAG_INDEX_VERSION`.

---

## Troubleshooting checklist

| Symptom | Likely cause | Fix |
|---|---|---|
| `git push` fails with `Connection refused` or `Connection timed out` to port 22 | Wrong URL format — using the short `git@host:path` form against a non-standard SSH port | Use the explicit `ssh://git@labs.gauntletai.com:22022/...` URL form. Fix with `git remote set-url origin <correct-url>`. |
| `git push origin master` succeeds but GitHub mirror is empty | First mirror sync hasn't fired, or PAT was typo'd | GitLab → Settings → Repository → Mirroring repositories → click the circular arrow to force sync; check the error message if it fails |
| Mirror sync error: `403 Forbidden` | GitHub PAT lacks `repo` scope or has expired | Regenerate the GitHub PAT with `repo` + `workflow` scopes, paste new value into the GitLab mirror config |
| Mirror sync error: `refusing to allow a Personal Access Token to create or update workflow .../api-docs.yml without 'workflow' scope` | GitHub PAT has `repo` but is missing the separate `workflow` scope (required for any push that touches `.github/workflows/*`) | Regenerate the PAT and check the **`workflow`** scope checkbox in addition to `repo`. Update the PAT in the GitLab mirror config and click the circular arrow to retry. |
| Railway build fails: `COPY contrib/util/demo` not found | Forgot to commit the `contrib/util/demo` directory | `git add contrib/util/demo && git commit && git push origin master` |
| OpenEMR logs `Cannot connect to MySQL` | Env var typo — `${{MySQL.X}}` reference wrong | Verify in MySQL service's Variables tab that the names match exactly |
| OpenEMR logs `auto_configure.php` ran but `Setup Complete!` never prints | First-time DB init is slow on the free tier | Wait 5 min, then check Deploy logs again. If still stuck, restart the openemr service. |
| Container crashloops with `PHP Fatal error: Uncaught Error: Failed opening required '.../sites/default/sqlconf.php'` and "Plan to try an upgrade from 0 to 9" before each crash | Railway volumes are bind-mount style and overlay the image's pre-baked `sites/default/` templates with an empty directory. The entrypoint then can't find `sqlconf.php`'s scaffolding | The repo's `Dockerfile` + `docker/init-sites.sh` handle this — they stash the template and seed the volume on first boot if empty. Make sure both files are committed and pushed. After the next deploy, the first-boot log should print `init-sites: '...sites' is empty; seeding from '...openemr-sites-template'` followed by normal `Setup Complete!`. |
| Login fails with the password I set | `OE_PASS` was set after the first auto-configure ran | Use the original `pass` default, then change it via Admin → Users in the UI |
| `502 Bad Gateway` on the public URL | Service unhealthy / restarting | Check Deploy logs for crash trace |

---

## Security checklist before sharing the URL widely

- [ ] `OE_PASS` is a strong unique password (not `pass`, not `demo1234`)
- [ ] All MySQL credentials are Railway-managed (not the dev defaults)
- [ ] `setup.php` is no longer reachable (try `curl https://<host>/setup.php` — should redirect or 404)
- [ ] No XDebug, no Selenium, no phpMyAdmin services in the project (Path B Dockerfile already excludes these — they were dev-only)
- [ ] Anthropic API key NOT on this service (it'll go on the agent service later)
- [ ] GitLab repo is private; GitHub mirror is private
- [ ] GitHub PAT used by the mirror is scoped to `repo` + `workflow` only (no admin/org scopes — `workflow` is needed because OpenEMR includes `.github/workflows/` files; nothing wider is required)
- [ ] Public Railway domain is fine for the case study; production hospital deploys would need a WAF / Cloudflare in front

---

## Quick reference — the commands you'll actually type

```bash
# git remote setup (one-time)
git remote rename origin upstream
git remote add origin ssh://git@labs.gauntletai.com:22022/<you>/<repo>.git
# (or `git remote set-url origin <url>` if origin already exists from a failed attempt)

# commits (in order)
git add library/formdata.inc.php
git commit -m "fix(formdata): repair escape_sql_column_name long-form whitelist after table-name backtick hardening"

git add contrib/util/demo
git commit -m "chore(demo): add Synthea-aware demo seeder and pnotes.date repro"

git add Dockerfile .gitignore
git commit -m "build: add fork Dockerfile based on openemr/openemr:latest for Railway"

git add AUDIT.md ARCHITECTURE.md USERS.md DEPLOYMENT.md
git commit -m "docs: add AgentForge audit, architecture, users, and deployment docs"

# push (GitLab is origin; GitHub mirror updates automatically afterward)
git push -u origin master

# sanity-check after Railway deploy is green
curl -I https://<your-service>.up.railway.app/
```

Everything Railway-side is dashboard clicks; the only typing is the env var values, the volume mount path, and the GitHub PAT into the GitLab mirror form.
