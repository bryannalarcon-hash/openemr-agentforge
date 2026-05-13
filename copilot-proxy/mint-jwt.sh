#!/usr/bin/env bash
# mint-jwt.sh — render copilot-proxy/nginx.conf with a fresh 1-year HMAC JWT.
#
# Reads AGENT_HMAC_SECRET from ../.env (the deploy env), mints a JWT
# accepted by the agent's buildHmacJwtValidator, and writes nginx.conf
# from nginx.conf.example. Re-run any time you want to rotate.
#
# Usage: bash copilot-proxy/mint-jwt.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${HERE}/../.env"
[[ -f "$ENV_FILE" ]] || { echo "missing $ENV_FILE — see deploy/copilot.env.example" >&2; exit 1; }
HMAC=$(grep '^AGENT_HMAC_SECRET=' "$ENV_FILE" | cut -d= -f2-)
[[ -n "$HMAC" ]] || { echo "AGENT_HMAC_SECRET unset in $ENV_FILE" >&2; exit 1; }
JWT=$(HMAC_SECRET="$HMAC" node -e "
  const c=require('node:crypto');
  const h=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
  const n=Math.floor(Date.now()/1000);
  const p=Buffer.from(JSON.stringify({iss:'openemr',aud:'agent',sub:'admin',pid:'1',
    iat:n, exp:n+60*60*24*365,
    scopes:['user/Patient.read','user/Encounter.read','user/Observation.read']})).toString('base64url');
  console.log(h+'.'+p+'.'+c.createHmac('sha256',process.env.HMAC_SECRET).update(h+'.'+p).digest('base64url'));
")
sed "s|<PASTE_HMAC_JWT_HERE>|${JWT}|" "${HERE}/nginx.conf.example" > "${HERE}/nginx.conf"
echo "wrote ${HERE}/nginx.conf — exp=$(date -u -d "+1 year" +%Y-%m-%d)"
