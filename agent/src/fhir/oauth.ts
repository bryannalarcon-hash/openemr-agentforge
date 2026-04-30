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

import { UpstreamError } from '../types/errors.ts';
import type {
  SystemAuthToken,
  TokenSource,
  UserAuthToken,
} from '../types/oauth.ts';

const REFRESH_LEAD_MS = 60_000;

export interface OAuthTokenSourceOptions {
  /** OAuth2 token endpoint, e.g. `https://localhost:9300/oauth2/default/token`. */
  readonly tokenUrl: string;
  /** OAuth client id registered with OpenEMR. */
  readonly clientId: string;
  /** OAuth client secret. */
  readonly clientSecret: string;
  /** Scopes minted on system tokens. Defaults to `system/*.read`. */
  readonly systemScopes?: ReadonlyArray<string>;
  /** Override `fetch` for tests. Default: globalThis.fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Clock for cache-staleness checks. Default: Date.now. */
  readonly now?: () => number;
  /** How early to refresh, in ms. Default 60_000. */
  readonly refreshLeadMs?: number;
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
  private readonly systemScopes: ReadonlyArray<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly refreshLeadMs: number;

  /** Cached system token; null until first mint or after eviction. */
  private cachedSystemToken: SystemAuthToken | null = null;
  /** In-flight system-token refresh, dedupes concurrent callers. */
  private inflightSystemMint: Promise<SystemAuthToken> | null = null;

  constructor(options: OAuthTokenSourceOptions) {
    if (!options.tokenUrl) throw new Error('OAuthTokenSource: tokenUrl is required');
    if (!options.clientId) throw new Error('OAuthTokenSource: clientId is required');
    if (!options.clientSecret) throw new Error('OAuthTokenSource: clientSecret is required');
    this.tokenUrl = options.tokenUrl;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.systemScopes = options.systemScopes ?? ['system/*.read'];
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.refreshLeadMs = options.refreshLeadMs ?? REFRESH_LEAD_MS;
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
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      scope: this.systemScopes.join(' '),
    });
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
