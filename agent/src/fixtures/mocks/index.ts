/**
 * Public barrel for @agent/fixtures/mocks. Every cross-subsystem mock
 * required by the parallel-build matrix lives here.
 *
 * @package   AgentForge
 */

export {
  MockFhirClient,
  type MockFhirClientOptions,
  type MockFhirFailureMode,
} from './mock-fhir-client.ts';
export { MockBundleCache } from './mock-bundle-cache.ts';
export { MockSummaryCache } from './mock-summary-cache.ts';
export { MockConversationStore } from './mock-conversation-store.ts';
export { MockAclGate } from './mock-acl-gate.ts';
export {
  MockPatientContextLoader,
  projectBundle,
} from './mock-patient-context-loader.ts';
export { MockToolRegistry } from './mock-tool-registry.ts';
export { MockKnowledgeAssets } from './mock-knowledge-assets.ts';
export { MockJudgeLlm, type MockJudgeRecord } from './mock-judge-llm.ts';
export { MockVerifier } from './mock-verifier.ts';
export { MockOrchestrator } from './mock-orchestrator.ts';
export {
  MockTracer,
  NoOpTracer,
  type RecordedSpan,
  type RecordedGeneration,
} from './mock-tracer.ts';
export { MockTokenSource } from './mock-token-source.ts';
export {
  createMockOrchestratorAPI,
  type MockOrchestratorAPIOptions,
} from './mock-orchestrator-api.ts';
export {
  MockAnthropic,
  MockAnthropicMessages,
  textResponse,
  toolUseResponse,
  submitFinalAnswerResponse,
  type MockContentBlock,
  type MockResponseProducer,
  type MockScriptedResponse,
  type MockStopReason,
  type MockTextBlock,
  type MockToolUseBlock,
} from './mock-anthropic.ts';
