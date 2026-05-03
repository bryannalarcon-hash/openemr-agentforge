/**
 * Agent's signing-key bootstrap for SMART Backend Services.
 *
 * On boot:
 *   - If a key pair exists at AGENT_KEYS_DIR (default /etc/agentforge/keys),
 *     load it.
 *   - Otherwise generate an RS384 RSA-2048 pair and write it to disk so
 *     subsequent restarts reuse the same kid (OpenEMR's registered
 *     `jwks_uri` is fetched on every token mint, so a rotated kid would
 *     just work but invalidates the in-process cache; better to persist).
 *
 * Returns:
 *   - `privateKeyPem` (PKCS8)  — passed to OAuthTokenSource for signing
 *   - `kid`                    — written into the JWT's `kid` header
 *   - `jwks`                   — served at /.well-known/jwks.json
 *
 * @package   AgentForge
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  generateKeyPair,
  exportPKCS8,
  exportJWK,
  type JWK,
} from 'jose';

const KEY_ALG = 'RS384' as const;
const PRIVATE_FILENAME = 'private.pem';
const PUBLIC_JWK_FILENAME = 'public.jwk.json';
const KID_FILENAME = 'kid.txt';

export interface AgentJwks {
  readonly keys: ReadonlyArray<JWK>;
}

export interface AgentKeyMaterial {
  /** PKCS8-encoded PEM string used by OAuthTokenSource for signing. */
  readonly privateKeyPem: string;
  /** Stable key ID echoed in the JWT header so OpenEMR picks the right JWK. */
  readonly kid: string;
  /** Public JWKS shape served at /.well-known/jwks.json. */
  readonly jwks: AgentJwks;
}

/**
 * Load (or generate + persist) the agent's signing key.
 *
 * @param keysDir  Where to look for / write keys. Defaults to
 *                 `process.env.AGENT_KEYS_DIR ?? '/etc/agentforge/keys'`.
 */
export async function loadOrCreateAgentKeys(keysDir?: string): Promise<AgentKeyMaterial> {
  const dir = resolve(keysDir ?? process.env['AGENT_KEYS_DIR'] ?? '/etc/agentforge/keys');
  const privPath = resolve(dir, PRIVATE_FILENAME);
  const pubPath = resolve(dir, PUBLIC_JWK_FILENAME);
  const kidPath = resolve(dir, KID_FILENAME);

  if (existsSync(privPath) && existsSync(pubPath) && existsSync(kidPath)) {
    const privateKeyPem = readFileSync(privPath, 'utf8');
    const kid = readFileSync(kidPath, 'utf8').trim();
    const publicJwk = JSON.parse(readFileSync(pubPath, 'utf8')) as JWK;
    return {
      privateKeyPem,
      kid,
      jwks: { keys: [publicJwk] },
    };
  }

  // Generate a fresh pair and persist. extractable:true is REQUIRED for
  // exportPKCS8 — without it `jose` raises "CryptoKey is not extractable"
  // because the WebCrypto default is non-extractable for security.
  mkdirSync(dir, { recursive: true });
  const { publicKey, privateKey } = await generateKeyPair(KEY_ALG, {
    modulusLength: 2048,
    extractable: true,
  });

  const privateKeyPem = await exportPKCS8(privateKey);
  const publicJwk = await exportJWK(publicKey);
  // kid: short hash of the public modulus so it stays stable for a key.
  const kid = `agent-${Buffer.from(JSON.stringify(publicJwk['n'] ?? '')).toString('hex').slice(0, 16)}`;
  publicJwk['kid'] = kid;
  publicJwk['alg'] = KEY_ALG;
  publicJwk['use'] = 'sig';

  writeFileSync(privPath, privateKeyPem);
  chmodSync(privPath, 0o600);
  writeFileSync(pubPath, JSON.stringify(publicJwk, null, 2));
  writeFileSync(kidPath, kid);

  return {
    privateKeyPem,
    kid,
    jwks: { keys: [publicJwk] },
  };
}
