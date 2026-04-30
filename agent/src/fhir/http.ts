/**
 * Read-only HTTP client used by the S3 FHIR adapter.
 *
 * Two safety properties matter here:
 *   1. The method allowlist is enforced BEFORE any network I/O, so a tool
 *      misconfiguration cannot leak even a probing OPTIONS / DELETE call to
 *      the upstream FHIR server.
 *   2. Retries fire on 5xx with bounded exponential backoff and never on 4xx
 *      — 4xx responses are deterministic and retrying them just costs extra
 *      latency before the same failure surfaces.
 *
 * Implementation uses Node 20's native `fetch`, which respects undici's
 * `setGlobalDispatcher` so tests can mock with `MockAgent` without any
 * production code-path changes.
 *
 * @package   AgentForge
 */

import { UpstreamError } from '../types/errors.ts';

const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/**
 * Method allowlist enforced before any network call. Anything outside this
 * set throws synchronously — defence-in-depth alongside the FhirClient API
 * surface, which exposes no write verbs to begin with.
 */
export function assertReadOnlyMethod(method: string): void {
  if (!READ_ONLY_METHODS.has(method)) {
    throw new Error(`Read-only client: method ${method} not allowed`);
  }
}

export interface FhirHttpClientOptions {
  /** FHIR base URL, e.g. `https://localhost:9300/apis/default/fhir`. */
  readonly baseUrl: string;
  /** Per-request timeout in ms; default 5_000. */
  readonly timeoutMs?: number;
  /** Total retry attempts on 5xx (1 means no retries). Default 3. */
  readonly maxAttempts?: number;
  /** Retry backoff schedule in ms. Default [250, 500, 1000]. */
  readonly backoffMs?: ReadonlyArray<number>;
  /** Override `fetch` for tests. Default: globalThis.fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Sleep override for deterministic backoff in tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface FhirHttpRequest {
  /** Resource path (relative to baseUrl) OR absolute URL. */
  readonly path: string;
  /** Bearer token (system or user). */
  readonly token: string;
  /** Optional query params. */
  readonly query?: Record<string, string>;
  /** GET or HEAD only. Default: GET. */
  readonly method?: 'GET' | 'HEAD';
  /** Per-request timeout override. */
  readonly timeoutMs?: number;
}

export interface FhirHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface FhirHttpClient {
  request(req: FhirHttpRequest): Promise<FhirHttpResponse>;
}

const DEFAULT_BACKOFF_MS: ReadonlyArray<number> = [250, 500, 1000];
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 3;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function joinUrl(baseUrl: string, path: string, query?: Record<string, string>): string {
  let url: URL;
  if (/^https?:\/\//i.test(path)) {
    url = new URL(path);
  } else {
    const normalisedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    const normalisedPath = path.startsWith('/') ? path.slice(1) : path;
    url = new URL(normalisedPath, normalisedBase);
  }
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.append(k, v);
    }
  }
  return url.toString();
}

export class ReadOnlyFhirHttpClient implements FhirHttpClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: ReadonlyArray<number>;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: FhirHttpClientOptions) {
    if (!options.baseUrl) {
      throw new Error('ReadOnlyFhirHttpClient: baseUrl is required');
    }
    this.baseUrl = options.baseUrl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleep = options.sleep ?? defaultSleep;
  }

  async request(req: FhirHttpRequest): Promise<FhirHttpResponse> {
    const method = req.method ?? 'GET';
    // Step 1 — refuse before any network I/O.
    assertReadOnlyMethod(method);

    const url = joinUrl(this.baseUrl, req.path, req.query);
    const timeoutMs = req.timeoutMs ?? this.timeoutMs;

    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${req.token}`,
            accept: 'application/fhir+json',
          },
          signal: ac.signal,
        });
        clearTimeout(timer);

        if (res.status >= 500 && res.status < 600 && attempt < this.maxAttempts) {
          // Drain body to free the socket, then back off.
          await res.text().catch(() => undefined);
          const wait = this.backoffMs[attempt - 1] ?? this.backoffMs[this.backoffMs.length - 1] ?? 0;
          await this.sleep(wait);
          continue;
        }

        let body: unknown = null;
        const skipBody = method === 'HEAD' || res.status === 204;
        if (!skipBody) {
          const text = await res.text();
          if (text.length > 0) {
            // Only require JSON shape on 2xx — error responses (4xx/5xx)
            // may legitimately return text/html, plain strings, or empty
            // bodies depending on the upstream proxy.
            const isSuccess = res.status >= 200 && res.status < 300;
            if (isSuccess) {
              try {
                body = JSON.parse(text);
              } catch (err) {
                throw new UpstreamError('FHIR upstream returned malformed JSON', {
                  cause: err,
                });
              }
            } else {
              try {
                body = JSON.parse(text);
              } catch {
                body = text;
              }
            }
          }
        }
        return { status: res.status, body };
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
        // AbortError (timeout) and network errors are retried on attempts
        // before maxAttempts — same backoff schedule as 5xx.
        if (attempt < this.maxAttempts && isRetryableTransportError(err)) {
          const wait = this.backoffMs[attempt - 1] ?? this.backoffMs[this.backoffMs.length - 1] ?? 0;
          await this.sleep(wait);
          continue;
        }
        if (err instanceof UpstreamError) throw err;
        throw new UpstreamError('FHIR upstream request failed', { cause: err });
      }
    }
    // Loop exits only via return or throw; this branch is for type-narrowing.
    throw new UpstreamError('FHIR upstream request failed', { cause: lastError });
  }
}

function isRetryableTransportError(err: unknown): boolean {
  if (err instanceof UpstreamError) return false;
  if (!(err instanceof Error)) return true;
  // AbortError from per-request timeout, plus generic network errors.
  return (
    err.name === 'AbortError' ||
    err.name === 'TypeError' ||
    /fetch failed|network|ECONNRESET|ETIMEDOUT|ENOTFOUND/i.test(err.message)
  );
}
