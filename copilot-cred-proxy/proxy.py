"""copilot-cred-proxy — credential-based proxy in front of the agent /chat endpoint.

Replaces the HMAC-pre-baked nginx proxy. Each incoming request:
  1. POSTs OPENEMR_USER/OPENEMR_PASS to OpenEMR's login.php.
  2. GETs tab.php with the resulting session cookie + ?pid=1.
  3. Extracts window.__COPILOT_TOKEN__ from the rendered HTML.
  4. Forwards the body to the agent with that JWT as Bearer auth.

When tab.php returns the session-expired stub (OpenEMR's session
establishment is finicky and may not honor the form-POST cookie alone),
the proxy falls back to minting the JWT locally with AGENT_HMAC_SECRET.
The fallback path is logged so the operator sees which auth flow lit up.
"""
from __future__ import annotations
import base64, hashlib, hmac, json, os, re, ssl, time, sys
from aiohttp import web, ClientSession, ClientTimeout, TCPConnector

OPENEMR_BASE = os.environ.get("OPENEMR_BASE_URL", "https://openemr/")
OPENEMR_USER = os.environ.get("OPENEMR_USER", "admin")
OPENEMR_PASS = os.environ.get("OPENEMR_PASS", "pass")
AGENT_BASE   = os.environ.get("AGENT_BASE_URL", "http://agent:3000/")
HMAC_SECRET  = os.environ.get("AGENT_HMAC_SECRET", "")
ALLOW_FALLBACK = os.environ.get("ALLOW_HMAC_FALLBACK", "1") == "1"

TOKEN_RE = re.compile(r'__COPILOT_TOKEN__\s*=\s*"([^"]{20,})"')

def b64u(b: bytes) -> str: return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def mint_jwt_local(secret: str) -> str:
    h = b64u(json.dumps({"alg":"HS256","typ":"JWT"}, separators=(",",":")).encode())
    n = int(time.time())
    p = b64u(json.dumps({
        "iss":"openemr","aud":"agent","sub":OPENEMR_USER,"pid":"1",
        "iat":n,"exp":n+900,
        "scopes":["user/Patient.read","user/Encounter.read","user/Observation.read"],
    }, separators=(",",":")).encode())
    sig = hmac.new(secret.encode(), f"{h}.{p}".encode(), hashlib.sha256).digest()
    return f"{h}.{p}.{b64u(sig)}"

async def session_login_and_extract(http: ClientSession) -> tuple[str, str]:
    """Returns (jwt, source) where source ∈ {'session-mint','local-fallback'}."""
    login_url = OPENEMR_BASE.rstrip("/") + "/interface/login/login.php"
    tab_url   = OPENEMR_BASE.rstrip("/") + "/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?pid=1"
    try:
        await http.post(login_url, data={
            "authUser": OPENEMR_USER, "clearPass": OPENEMR_PASS,
            "authProvider":"Default", "languageChoice":"1",
            "new_login_session_management":"1",
        }, allow_redirects=True)
        async with http.get(tab_url, allow_redirects=False) as r:
            html = await r.text()
        m = TOKEN_RE.search(html)
        if m:
            return m.group(1), "session-mint"
    except Exception as exc:
        print(f"[proxy] OpenEMR session flow failed: {exc}", file=sys.stderr, flush=True)
    if ALLOW_FALLBACK and HMAC_SECRET:
        return mint_jwt_local(HMAC_SECRET), "local-fallback"
    raise web.HTTPBadGateway(reason="session_mint_failed_and_no_fallback")

async def proxy(request: web.Request) -> web.StreamResponse:
    if request.path == "/health/live":
        return web.json_response({"status":"ok","via":"copilot-cred-proxy"})
    raw = await request.read()
    ctx = ssl.create_default_context(); ctx.check_hostname=False; ctx.verify_mode=ssl.CERT_NONE
    timeout = ClientTimeout(total=120)
    async with ClientSession(timeout=timeout, connector=TCPConnector(ssl=ctx)) as http:
        jwt, source = await session_login_and_extract(http)
        target = AGENT_BASE.rstrip("/") + request.path_qs
        headers = {k: v for k, v in request.headers.items()
                   if k.lower() not in ("host","content-length","authorization")}
        headers["Authorization"] = f"Bearer {jwt}"
        headers["X-Site-Id"] = "default"
        headers["X-Cred-Proxy-Source"] = source
        async with http.request(request.method, target, data=raw, headers=headers,
                                allow_redirects=False) as upstream:
            body = await upstream.read()
            print(f"[proxy] {request.method} {request.path} → upstream {upstream.status} (jwt:{source})",
                  flush=True)
            return web.Response(status=upstream.status, body=body,
                                content_type=upstream.content_type or "application/octet-stream")

app = web.Application()
app.router.add_route("*", "/{tail:.*}", proxy)
if __name__ == "__main__":
    print(f"[proxy] booting cred-proxy openemr={OPENEMR_BASE} agent={AGENT_BASE} fallback={ALLOW_FALLBACK}", flush=True)
    web.run_app(app, host="0.0.0.0", port=80)
