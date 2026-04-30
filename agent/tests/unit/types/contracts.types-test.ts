/**
 * Type-level contract assertions: every mock must structurally implement
 * its target interface. These are compile-time checks — the test "passing"
 * means `tsc --noEmit` exits 0. The const expressions below also exercise
 * each mock at instantiation time so a runtime smoke test can re-use this
 * file via `node --test`.
 *
 * @package   AgentForge
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import type {
  AclGate,
  BundleCache,
  ConversationStore,
  FhirClient,
  JudgeLlm,
  KnowledgeAssets,
  LlmTracer,
  Orchestrator,
  PatientContextLoader,
  SummaryCache,
  TokenSource,
  ToolRegistry,
  Tracer,
  Verifier,
} from '../../../src/types/index.ts';

import {
  createMockOrchestratorAPI,
  MockAclGate,
  MockBundleCache,
  MockConversationStore,
  MockFhirClient,
  MockJudgeLlm,
  MockKnowledgeAssets,
  MockOrchestrator,
  MockPatientContextLoader,
  MockSummaryCache,
  MockToolRegistry,
  MockTokenSource,
  MockTracer,
  MockVerifier,
  NoOpTracer,
} from '../../../src/fixtures/mocks/index.ts';

// expectType<T>(value) — fails to compile if `value` is not assignable to T.
function expectType<T>(_value: T): void {}

test('MockFhirClient implements FhirClient', () => {
  const m: FhirClient = new MockFhirClient();
  expectType<FhirClient>(m);
  assert.equal(typeof m.fetchSummaryBundle, 'function');
  assert.equal(typeof m.fetchResource, 'function');
  assert.equal(typeof m.search, 'function');
});

test('MockBundleCache implements BundleCache', () => {
  const m: BundleCache = new MockBundleCache();
  expectType<BundleCache>(m);
  assert.equal(typeof m.get, 'function');
  assert.equal(typeof m.set, 'function');
  assert.equal(typeof m.invalidate, 'function');
});

test('MockSummaryCache implements SummaryCache', () => {
  const m: SummaryCache = new MockSummaryCache();
  expectType<SummaryCache>(m);
  assert.equal(typeof m.get, 'function');
});

test('MockConversationStore implements ConversationStore', () => {
  const m: ConversationStore = new MockConversationStore();
  expectType<ConversationStore>(m);
  assert.equal(typeof m.touch, 'function');
});

test('MockAclGate implements AclGate', () => {
  const m: AclGate = new MockAclGate();
  expectType<AclGate>(m);
  assert.equal(typeof m.canView, 'function');
});

test('MockPatientContextLoader implements PatientContextLoader', () => {
  const m: PatientContextLoader = new MockPatientContextLoader();
  expectType<PatientContextLoader>(m);
  assert.equal(typeof m.load, 'function');
});

test('MockToolRegistry implements ToolRegistry', () => {
  const m: ToolRegistry = new MockToolRegistry();
  expectType<ToolRegistry>(m);
  assert.equal(typeof m.list, 'function');
  assert.ok(m.list().length >= 8);
});

test('MockKnowledgeAssets implements KnowledgeAssets', () => {
  const m: KnowledgeAssets = new MockKnowledgeAssets();
  expectType<KnowledgeAssets>(m);
  assert.equal(typeof m.resolveLoinc, 'function');
});

test('MockJudgeLlm implements JudgeLlm', () => {
  const m: JudgeLlm = new MockJudgeLlm();
  expectType<JudgeLlm>(m);
  assert.equal(typeof m.judge, 'function');
});

test('MockVerifier implements Verifier', () => {
  const m: Verifier = new MockVerifier();
  expectType<Verifier>(m);
  assert.equal(typeof m.verify, 'function');
});

test('MockOrchestrator implements Orchestrator', () => {
  const m: Orchestrator = new MockOrchestrator();
  expectType<Orchestrator>(m);
  assert.equal(typeof m.chat, 'function');
  assert.equal(typeof m.briefing, 'function');
});

test('MockTracer implements Tracer + LlmTracer', () => {
  const m: LlmTracer = new MockTracer();
  expectType<LlmTracer>(m);
  expectType<Tracer>(m);
  assert.equal(typeof m.startSpan, 'function');
  assert.equal(typeof m.recordGeneration, 'function');
});

test('NoOpTracer implements Tracer + LlmTracer', () => {
  const m: LlmTracer = new NoOpTracer();
  expectType<LlmTracer>(m);
  expectType<Tracer>(m);
});

test('MockTokenSource implements TokenSource', () => {
  const m: TokenSource = new MockTokenSource();
  expectType<TokenSource>(m);
  assert.equal(typeof m.getSystemToken, 'function');
});

test('MockOrchestratorAPI exposes /chat + /briefing routes', () => {
  const { app, orchestrator } = createMockOrchestratorAPI();
  expectType<Orchestrator>(orchestrator);
  // Express marks routes as registered on the underlying _router — we
  // just sanity-check the factory returns a callable Express app.
  assert.equal(typeof app, 'function');
});
