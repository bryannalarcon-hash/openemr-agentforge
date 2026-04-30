/**
 * E2E harness — builds the FULL real subsystem stack against:
 *   - MockAnthropic                    (S9 LLM)
 *   - MockJudgeLlm                     (S6 verification judge)
 *   - ioredis-mock                     (S4 Redis substrate)
 *   - buildFakeFhirFetch()             (S3 + ACL gate + OAuth + introspect)
 *
 * Every other component is the production implementation: real
 * OpenEmrFhirClient (S3), real OAuthTokenSource (S3), real cache layer
 * (S4), real FhirAclGate (S4), real DefaultVerifier (S6), real
 * ToolRegistry (S5), real DefaultOrchestrator (S9), real Express HTTP
 * server (S11). Catches contract drift between mocks and real impls.
 *
 * @package   AgentForge
 */

import { buildCacheLayer } from '../../../src/cache/index.ts';
import { httpAclResolver } from '../../../src/cache/acl-gate.ts';
import { defaultKnowledgeAssets } from '../../../src/clinical/index.ts';
import {
  OAuthTokenSource,
  OpenEmrFhirClient,
  ReadOnlyFhirHttpClient,
  assemblePatientBundle,
} from '../../../src/fhir/index.ts';
import { buildServer } from '../../../src/http/server.ts';
import type { ValidateToken } from '../../../src/http/middleware/auth.ts';
import { buildIntrospectingValidator } from '../../../src/main.ts';
import { NoOpTracerInstance } from '../../../src/observability/tracer.ts';
import { wrapAnthropicMessages } from '../../../src/observability/llm-middleware.ts';
import { buildOrchestrator } from '../../../src/orchestrator/index.ts';
import { buildToolRegistry } from '../../../src/tools/index.ts';
import { buildVerifier } from '../../../src/verify/index.ts';
import { MockAnthropic } from '../../../src/fixtures/mocks/mock-anthropic.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { siteId as makeSiteId } from '../../../src/types/ids.ts';
import type { Orchestrator } from '../../../src/types/orchestrator.ts';

import { buildFakeFhirFetch } from './fhir-fake.ts';

const FAKE_OPENEMR_BASE = 'https://fake-openemr.test/apis/default/fhir';
const FAKE_OAUTH_TOKEN_URL = 'https://fake-openemr.test/oauth2/default/token';
const FAKE_INTROSPECT_URL = 'https://fake-openemr.test/oauth2/default/introspect';

export interface HarnessOptions {
  /** ACL allowlist override — defaults to all known fixture patients. */
  readonly aclAllowList?: ReadonlyArray<string>;
  /** Inject a one-time 401 on the first FHIR call. */
  readonly oneTime401?: boolean;
}

export interface E2EHarness {
  readonly orchestrator: Orchestrator;
  readonly tracer: MockTracer;
  readonly anthropic: MockAnthropic;
  readonly judgeLlm: MockJudgeLlm;
  readonly validateToken: ValidateToken;
  readonly server: ReturnType<typeof buildServer>;
  readonly fakeState: { callCount: number; oauthCallCount: number; introspectCallCount: number };
  shutdown(): Promise<void>;
}

/**
 * Build a fully-wired hermetic agent stack for one e2e case. Every call
 * to the agent goes through real S3/S4/S5/S6/S9/S11 code; only the LLM
 * (Anthropic + judge), the FHIR transport, and Redis are substituted.
 */
export function buildHarness(options: HarnessOptions = {}): E2EHarness {
  const tracer = new MockTracer();
  const anthropic = new MockAnthropic([]);
  const judgeLlm = new MockJudgeLlm();

  // Wrap MockAnthropic with the same observability middleware production
  // uses. The middleware records each call as a generation on the tracer.
  const wrappedMessages = wrapAnthropicMessages(anthropic.messages, tracer);
  const wrappedAnthropic = { create: wrappedMessages };

  // Build the fake fetch + tracking state.
  const aclAllow = options.aclAllowList ?? undefined;
  const fakeFetchOpts: { aclAllowList?: ReadonlyArray<string>; oneTime401?: boolean } = {};
  if (aclAllow !== undefined) fakeFetchOpts.aclAllowList = aclAllow;
  if (options.oneTime401 === true) fakeFetchOpts.oneTime401 = true;
  const { fetch: fakeFetch, state: fakeState } = buildFakeFhirFetch(fakeFetchOpts);

  // Real S3 token source against the fake fetch.
  const tokenSource = new OAuthTokenSource({
    tokenUrl: FAKE_OAUTH_TOKEN_URL,
    clientId: 'test-client',
    clientSecret: 'test-secret',
    fetchImpl: fakeFetch,
  });

  // Real S3 FHIR client against the fake fetch (via injected http client).
  const fhirHttp = new ReadOnlyFhirHttpClient({
    baseUrl: FAKE_OPENEMR_BASE,
    fetchImpl: fakeFetch,
  });
  const fhir = new OpenEmrFhirClient({ http: fhirHttp });

  // Real S4 cache layer with ioredis-mock + a custom ACL resolver that
  // routes through the same fake fetch (so denials are uniform).
  const aclResolver = httpAclResolver(FAKE_OPENEMR_BASE);
  // Patch globalThis.fetch ONLY for the ACL gate path, which is hard-wired
  // to the real fetch via httpAclResolver. We override fetch in the
  // resolver's closure by wrapping.
  const aclResolverWrapped: ReturnType<typeof httpAclResolver> = async (token, patientId) => {
    const url = `${FAKE_OPENEMR_BASE.replace(/\/$/, '')}/Patient/${encodeURIComponent(patientId)}`;
    const res = await fakeFetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/fhir+json' },
    });
    if (res.status === 200) return { outcome: 'allowed', status: 200 };
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return { outcome: 'denied', status: res.status };
    }
    return { outcome: 'error', status: res.status };
  };
  void aclResolver;

  const cache = buildCacheLayer({
    fhir,
    acl: { resolver: aclResolverWrapped },
    bundleTtlSeconds: 600,
    projector: (raw, site) => assemblePatientBundle(raw, { site }),
    useInMemoryRedis: true,
  });

  // Real S2 knowledge assets.
  const knowledge = defaultKnowledgeAssets();

  // Real S6 verifier — but with the MockJudgeLlm so Class B / recommendation
  // detection runs without real Anthropic calls. We disable the LLM
  // recommendation-confirmation step so the regex result is final.
  const verifier = buildVerifier({ skipRecommendationJudge: true });

  // Real S5 tool registry.
  const tools = buildToolRegistry({ fhir, knowledge, verifier, judgeLlm });

  // Real S9 orchestrator.
  const orchestrator = buildOrchestrator({
    anthropic: wrappedAnthropic,
    contextLoader: cache.patientContextLoader,
    tools,
    verifier,
    conversations: cache.conversationStore,
    tracer,
    tokens: tokenSource,
    judgeLlm,
    fhir,
    knowledge,
  });

  // Real S11 introspecting validator (against fake introspect endpoint).
  const validateToken = buildIntrospectingValidator({
    introspectUrl: FAKE_INTROSPECT_URL,
    clientId: 'test-client',
    clientSecret: 'test-secret',
    fetchImpl: fakeFetch,
  });

  // Real S11 server.
  const server = buildServer({
    orchestrator,
    tracer: NoOpTracerInstance,
    validateToken,
    redis: cache.redis,
    tokenSource,
    defaultSiteId: makeSiteId('default'),
  });

  return {
    orchestrator,
    tracer,
    anthropic,
    judgeLlm,
    validateToken,
    server,
    fakeState,
    async shutdown(): Promise<void> {
      try {
        await cache.redis.quit();
      } catch {
        /* ignore */
      }
    },
  };
}
