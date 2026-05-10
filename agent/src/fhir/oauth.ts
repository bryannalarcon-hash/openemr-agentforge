/**
 * OAuth TokenSource — system-token (`client_credentials`) and user-token
 * (`refresh_token`) flows for the OpenEMR FHIR server.
 *
 * The system token is cached in-process and auto-refreshed 60 seconds before
 * `expires_at` so callers never see the wire latency of a refresh during a
 * fetch. The user token's refresh contract is invoked by FhirClient on a 401
 * response (one attempt per call site — see client.ts).
 *
 * @package   AgentForge
 */

import { randomBytes } from 'node:crypto';

import { importPKCS8, SignJWT, type CryptoKey } from 'jose';

import { UpstreamError } from '../types/errors.ts';
import type {
  SystemAuthToken,
  TokenSource,
  UserAuthToken,
} from '../types/oauth.ts';

const REFRESH_LEAD_MS = 60_000;

/** SMART backend services constants per the spec. */
const JWT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
/** Lifetime of the client_assertion JWT — kept short per spec recommendation. */
const ASSERTION_LIFETIME_SECONDS = 5 * 60;

export interface OAuthTokenSourceOptions {
  /** OAuth2 token endpoint, e.g. `https://localhost:9300/oauth2/default/token`. */
  readonly tokenUrl: string;
  /** OAuth client id registered with OpenEMR (used for user-token / refresh paths). */
  readonly clientId: string;
  /** OAuth client secret (used for user-token / refresh paths). */
  readonly clientSecret: string;
  /**
   * OAuth client id used for SMART Backend Services (system token).
   * Defaults to `clientId`. OpenEMR's `token_endpoint_auth_method` is
   * per-client, so you typically need a SECOND client registered with
   * `private_key_jwt` auth + `system/*.read` scopes; pass its id here.
   */
  readonly systemClientId?: string;
  /** Scopes minted on system tokens. Defaults to `system/*.read`. */
  readonly systemScopes?: ReadonlyArray<string>;
  /** Override `fetch` for tests. Default: globalThis.fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Clock for cache-staleness checks. Default: Date.now. */
  readonly now?: () => number;
  /** How early to refresh, in ms. Default 60_000. */
  readonly refreshLeadMs?: number;

  /**
   * SMART Backend Services config. When supplied, the system-token mint
   * sends a `client_assertion` JWT signed with `privateKeyPem` instead
   * of the client_secret. OpenEMR's client_credentials grant requires
   * this auth method (per ONC SMART spec); shared-secret auth on
   * client_credentials is rejected with `invalid_request`.
   *
   * `kid` is included in the JWT header so OpenEMR knows which key to
   * pull from our JWKS document.
   */
  readonly backendServices?: {
    readonly privateKeyPem: string;
    readonly kid: string;
    /** RS384 is the SMART spec's required default; RS256 also acceptable. */
    readonly alg?: 'RS256' | 'RS384' | 'ES384';
  };
}

interface OAuthErrorResponseBody {
  readonly error?: unknown;
  readonly error_description?: unknown;
}

interface OAuthSuccessResponseBody {
  readonly access_token?: unknown;
  readonly refresh_token?: unknown;
  readonly expires_in?: unknown;
  readonly scope?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const v = record[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  const v = record[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseScopes(value: unknown, fallback: ReadonlyArray<string>): string[] {
  if (typeof value === 'string') {
    return value
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (Array.isArray(value) && value.every((s) => typeof s === 'string')) {
    return value as string[];
  }
  return [...fallback];
}

export class OAuthTokenSource implements TokenSource {
  private readonly tokenUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly systemClientId: string;
  private readonly systemScopes: ReadonlyArray<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly refreshLeadMs: number;
  private readonly backendServices: OAuthTokenSourceOptions['backendServices'];

  /** Cached system token; null until first mint or after eviction. */
  private cachedSystemToken: SystemAuthToken | null = null;
  /** In-flight system-token refresh, dedupes concurrent callers. */
  private inflightSystemMint: Promise<SystemAuthToken> | null = null;
  /** Lazily-imported private key for client_assertion signing. */
  private cachedPrivateKey: CryptoKey | null = null;

  constructor(options: OAuthTokenSourceOptions) {
    if (!options.tokenUrl) throw new Error('OAuthTokenSource: tokenUrl is required');
    if (!options.clientId) throw new Error('OAuthTokenSource: clientId is required');
    if (!options.clientSecret) throw new Error('OAuthTokenSource: clientSecret is required');
    this.tokenUrl = options.tokenUrl;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.systemClientId = options.systemClientId ?? options.clientId;
    // OpenEMR rejects `system/*.read` wildcards as invalid_scope — must
    // enumerate per-resource. Mirror the user-token scope list so the
    // agent's prewarm can read the same surface that user requests do.
    this.systemScopes = options.systemScopes ?? [
      'system/Patient.read',
      'system/Condition.read',
      'system/MedicationRequest.read',
      'system/Observation.read',
      'system/AllergyIntolerance.read',
      'system/Encounter.read',
      'system/Practitioner.read',
      'system/Appointment.read',
      'system/DocumentReference.read',
      // Q12 Modern Dashboard CareTeamCard. OpenEMR's FHIR R4 server
      // exposes /CareTeam (capability statement confirms) but rejects
      // reads with `Bearer` tokens that lack this explicit scope —
      // wildcards are forbidden. Without it, the SPA's CareTeam fetch
      // 401s and the card renders the error state.
      'system/CareTeam.read',
      // intake_extractor cold path (Q7): chat-time read of an attached
      // document when Redis has no snapshot. We GET DocumentReference/{id}
      // for content[].attachment.url, then GET that Binary URL for the
      // raw bytes the VLM ingests. Without this scope the agent would
      // need a side-channel endpoint to get document bytes.
      'system/Binary.read',
    ];
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.refreshLeadMs = options.refreshLeadMs ?? REFRESH_LEAD_MS;
    this.backendServices = options.backendServices;
  }

  /**
   * Returns a system-scoped access token. Cached in-process; auto-renews
   * `refreshLeadMs` ms before `expires_at`. Concurrent callers share a
   * single in-flight mint via `inflightSystemMint`.
   */
  async getSystemToken(): Promise<SystemAuthToken> {
    if (this.cachedSystemToken && !this.isStale(this.cachedSystemToken.expires_at)) {
      return this.cachedSystemToken;
    }
    if (this.inflightSystemMint) {
      return this.inflightSystemMint;
    }
    this.inflightSystemMint = this.mintSystemToken().finally(() => {
      this.inflightSystemMint = null;
    });
    const token = await this.inflightSystemMint;
    this.cachedSystemToken = token;
    return token;
  }

  /**
   * Refreshes a user token using its refresh_token. The client (client.ts)
   * is responsible for calling this exactly once per 401 — a second 401 in a
   * row escalates to UpstreamError there.
   */
  async refreshUserToken(token: UserAuthToken): Promise<UserAuthToken> {
    if (!token.refresh_token) {
      throw new UpstreamError('Cannot refresh user token: no refresh_token present');
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    const parsed = await this.postTokenForm(body);
    const access = readString(parsed, 'access_token');
    const expiresIn = readNumber(parsed, 'expires_in');
    if (access === null || expiresIn === null) {
      throw new UpstreamError('OAuth refresh response missing access_token / expires_in');
    }
    const refreshToken = readString(parsed, 'refresh_token') ?? token.refresh_token;
    const scopes = parseScopes(parsed['scope'], token.scopes);
    const expiresAt = new Date(this.now() + expiresIn * 1000).toISOString();
    const refreshed: UserAuthToken = {
      access_token: access,
      refresh_token: refreshToken,
      expires_at: expiresAt,
      scopes,
      userId: token.userId,
    };
    if (token.patientId !== undefined) {
      return { ...refreshed, patientId: token.patientId };
    }
    return refreshed;
  }

  /** Force-evict the cached system token. Useful for tests + shutdown. */
  invalidateSystemToken(): void {
    this.cachedSystemToken = null;
  }

  private async mintSystemToken(): Promise<SystemAuthToken> {
    // SMART Backend Services path: build a `client_assertion` JWT signed
    // with the agent's private key and POST as auth. OpenEMR's
    // client_credentials grant only accepts this auth method (the
    // simpler client_secret_post path returns invalid_request).
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      scope: this.systemScopes.join(' '),
    });
    if (this.backendServices) {
      const assertion = await this.buildClientAssertion();
      body.set('client_assertion_type', JWT_ASSERTION_TYPE);
      body.set('client_assertion', assertion);
    } else {
      // Legacy path retained for tests + non-OpenEMR token endpoints.
      // OpenEMR will reject this for client_credentials.
      body.set('client_id', this.clientId);
      body.set('client_secret', this.clientSecret);
    }
    const parsed = await this.postTokenForm(body);
    const access = readString(parsed, 'access_token');
    const expiresIn = readNumber(parsed, 'expires_in');
    if (access === null || expiresIn === null) {
      throw new UpstreamError('OAuth client_credentials response missing access_token / expires_in');
    }
    const scopes = parseScopes(parsed['scope'], this.systemScopes);
    const expiresAt = new Date(this.now() + expiresIn * 1000).toISOString();
    return {
      access_token: access,
      expires_at: expiresAt,
      scopes,
    };
  }

  /**
   * Build the `client_assertion` JWT per SMART Backend Services.
   *
   * Claims:
   *   iss = sub = client_id   (agent identifies itself as both issuer + subject)
   *   aud = token_url         (this assertion is only valid at this endpoint)
   *   jti = random            (replay protection; spec REQUIRED)
   *   exp = now + 5min        (short window per spec recommendation)
   */
  private async buildClientAssertion(): Promise<string> {
    if (!this.backendServices) {
      throw new Error('buildClientAssertion called without backendServices config');
    }
    if (this.cachedPrivateKey === null) {
      const alg = this.backendServices.alg ?? 'RS384';
      this.cachedPrivateKey = (await importPKCS8(this.backendServices.privateKeyPem, alg)) as CryptoKey;
    }
    const nowSec = Math.floor(this.now() / 1000);
    const jti = randomBytes(16).toString('hex');
    return await new SignJWT({})
      .setProtectedHeader({
        alg: this.backendServices.alg ?? 'RS384',
        kid: this.backendServices.kid,
        typ: 'JWT',
      })
      .setIssuer(this.systemClientId)
      .setSubject(this.systemClientId)
      .setAudience(this.tokenUrl)
      .setJti(jti)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + ASSERTION_LIFETIME_SECONDS)
      .sign(this.cachedPrivateKey);
  }

  private async postTokenForm(body: URLSearchParams): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
      });
    } catch (err) {
      throw new UpstreamError('OAuth token endpoint unreachable', { cause: err });
    }
    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new UpstreamError('OAuth token endpoint returned malformed JSON', { cause: err });
      }
    }
    if (!res.ok) {
      const errKind = isRecord(parsed)
        ? (parsed as OAuthErrorResponseBody).error
        : undefined;
      const errDesc = isRecord(parsed)
        ? (parsed as OAuthErrorResponseBody).error_description
        : undefined;
      const detail =
        typeof errKind === 'string'
          ? typeof errDesc === 'string'
            ? `${errKind}: ${errDesc}`
            : errKind
          : `HTTP ${res.status}`;
      throw new UpstreamError(`OAuth token request failed (${detail})`);
    }
    if (!isRecord(parsed)) {
      throw new UpstreamError('OAuth token endpoint returned non-object body');
    }
    return parsed as OAuthSuccessResponseBody as Record<string, unknown>;
  }

  private isStale(expiresAt: string): boolean {
    const exp = Date.parse(expiresAt);
    if (!Number.isFinite(exp)) return true;
    return exp - this.now() <= this.refreshLeadMs;
  }
}
