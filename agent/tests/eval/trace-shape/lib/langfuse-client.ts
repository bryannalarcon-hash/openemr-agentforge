/**
 * Thin wrapper over Langfuse's public REST API for LIVE-mode S16 assertions.
 *
 * Endpoints:
 *   GET /api/public/traces/:id              -> single trace by id
 *   GET /api/public/observations            -> observations filtered by traceId
 *   GET /api/public/scores?traceId=:id      -> scores attached to a trace
 *
 * Auth: HTTP Basic with public:secret. Used only when LIVE=1 + the three
 * LANGFUSE_* env vars are set. Default-mode runs (MockTracer) bypass this
 * file entirely.
 *
 * @package   AgentForge
 */

export interface LangfuseObservation {
  readonly id: string;
  readonly traceId: string;
  readonly type: 'SPAN' | 'GENERATION' | 'EVENT';
  readonly name: string;
  readonly parentObservationId?: string | null;
  readonly model?: string | null;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly metadata?: unknown;
  readonly usage?: {
    readonly input?: number;
    readonly output?: number;
    readonly total?: number;
    readonly cacheReadInputTokens?: number;
    readonly cacheCreationInputTokens?: number;
  };
}

export interface LangfuseTrace {
  readonly id: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly metadata?: unknown;
}

export interface LangfuseScore {
  readonly id: string;
  readonly traceId: string;
  readonly name: string;
  readonly value: number;
  readonly comment?: string | null;
}

export interface LangfuseClientOptions {
  readonly baseUrl: string;
  readonly publicKey: string;
  readonly secretKey: string;
  /** Per-request timeout in milliseconds. Default 5000. */
  readonly timeoutMs?: number;
}

export class LangfuseHttpError extends Error {
  public override readonly name = 'LangfuseHttpError';
  public readonly status: number;
  public readonly endpoint: string;

  constructor(status: number, endpoint: string, message: string) {
    super(`Langfuse ${endpoint} returned ${status}: ${message}`);
    this.status = status;
    this.endpoint = endpoint;
  }
}

export class LangfuseClient {
  private readonly baseUrl: string;
  private readonly auth: string;
  private readonly timeoutMs: number;

  constructor(options: LangfuseClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.auth = Buffer.from(
      `${options.publicKey}:${options.secretKey}`,
      'utf8',
    ).toString('base64');
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** Fetch a single trace by id; returns null on 404. */
  async getTrace(id: string): Promise<LangfuseTrace | null> {
    const res = await this.request(
      `/api/public/traces/${encodeURIComponent(id)}`,
    );
    if (res === null) return null;
    return res as LangfuseTrace;
  }

  /** List all observations on a trace. */
  async getObservations(traceId: string): Promise<LangfuseObservation[]> {
    const res = await this.request(
      `/api/public/observations?traceId=${encodeURIComponent(traceId)}&limit=100`,
    );
    if (res === null) return [];
    const data = (res as { data?: LangfuseObservation[] }).data;
    return data ?? [];
  }

  /** List all scores attached to a trace. */
  async getScores(traceId: string): Promise<LangfuseScore[]> {
    const res = await this.request(
      `/api/public/scores?traceId=${encodeURIComponent(traceId)}&limit=100`,
    );
    if (res === null) return [];
    const data = (res as { data?: LangfuseScore[] }).data;
    return data ?? [];
  }

  /**
   * Poll for trace presence with a budget. Returns the trace once it
   * appears, or null if the budget is exhausted. PRD §S16 acceptance #5
   * requires the trace to be queryable within 5 seconds of the chat turn
   * ending, so the default budget is 5000ms.
   */
  async waitForTrace(
    id: string,
    options: { budgetMs?: number; intervalMs?: number } = {},
  ): Promise<LangfuseTrace | null> {
    const budget = options.budgetMs ?? 5000;
    const interval = options.intervalMs ?? 250;
    const deadline = Date.now() + budget;
    while (Date.now() < deadline) {
      const trace = await this.getTrace(id);
      if (trace !== null) return trace;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    return null;
  }

  private async request(path: string): Promise<unknown | null> {
    const url = `${this.baseUrl}${path}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          authorization: `Basic ${this.auth}`,
          accept: 'application/json',
        },
        signal: ctrl.signal,
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const body = await res.text().catch(() => '<no body>');
        throw new LangfuseHttpError(res.status, path, body);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
}
