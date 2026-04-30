/**
 * Orchestrator eval runner — drives a script of mock Anthropic
 * responses through the real loop-runner / system-prompt / context-
 * builder, captures the streamed OrchestratorEvent sequence, and
 * compares against assertions declared in the case JSON.
 *
 * Each case looks like:
 *   {
 *     "id": "...",
 *     "description": "...",
 *     "judge": "custom",
 *     "input": {
 *       "kind": "loop"          | "briefing" | "system-prompt",
 *       "fixture": "patient-...",
 *       "script": [ ... ],       // MockScriptedResponse[]
 *       "verdicts": { ... }?,    // verifier override per resourceKey
 *       "tools": ["always_errors"]?,  // extra registered handlers
 *       "tokenRefresh": "single" | "double" | null,
 *       // briefing-only:
 *       "appointmentReason": { display: "...", code: "..." }?,
 *       "practitionerSpecialty": "Endocrinology"?,
 *       "practitionerName": "Okonkwo"?
 *     },
 *     "expected": {
 *       "events": [ {type, name?, reason?}, ... ]?,    // ordered prefix
 *       "lastEventType": "final" | "stop"?,
 *       "stopReason": "iteration_cap" | ...?,
 *       "finalAnswer": { confidence, citationsLength, answerMatches }?,
 *       "systemPromptMatches": ["regex", ...]?,
 *       "stateSnapshot": { toolCallsLength?, lastUserMessage? }?,
 *       "refreshCalls": number?,
 *     }
 *   }
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import { customJudge, type JudgeFn } from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn } from '../../../src/eval/runner.ts';
import {
    MockAnthropic,
    MockKnowledgeAssets,
    MockTokenSource,
    MockToolRegistry,
    MockTracer,
    MockVerifier,
    type MockResponseProducer,
    type MockScriptedResponse,
} from '../../../src/fixtures/mocks/index.ts';
import { runLoop } from '../../../src/orchestrator/loop-runner.ts';
import { renderBriefing } from '../../../src/orchestrator/briefing.ts';
import { buildSystemPrompt } from '../../../src/orchestrator/system-prompt.ts';
import { buildSummaryCard } from '../../../src/orchestrator/context-builder.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';
import { UpstreamError } from '../../../src/types/errors.ts';
import {
    appointmentId,
    conversationId,
    patientId,
    siteId,
    userId,
} from '../../../src/types/ids.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';
import type { ToolHandler } from '../../../src/types/tools.ts';
import type { UserAuthToken } from '../../../src/types/oauth.ts';
import type { ConversationState } from '../../../src/types/conversation.ts';
import { buildToolContext, emptyConversationState, ids, TEST_PATIENT_ID } from '../../unit/orchestrator/_helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

const tracer = new MockTracer();

// ---------------------------------------------------------------------------
// Case schema
// ---------------------------------------------------------------------------

interface BaseInput {
    fixture?: string;
    script?: MockScriptedResponse[];
    verdicts?: Record<string, boolean>;
    tools?: Array<'always_errors' | 'flaky_401_once' | 'flaky_401_always' | 'always_ok'>;
}

interface LoopInput extends BaseInput {
    kind: 'loop';
}

interface BriefingInput extends BaseInput {
    kind: 'briefing';
    appointmentReason?: { display?: string; code?: string; system?: string } | null;
    appointmentReasonText?: string | null;
    practitionerSpecialty?: string | null;
    practitionerName?: string | null;
    userToken?: string;
}

interface SystemPromptInput {
    kind: 'system-prompt';
    fixture?: string;
    mode: 'chat' | 'briefing';
    appointmentReason?: { display?: string; code?: string; system?: string } | null;
    practitionerSpecialty?: string | null;
    practitionerName?: string | null;
}

type CaseInput = LoopInput | BriefingInput | SystemPromptInput;

interface ExpectedEvent {
    type: OrchestratorEvent['type'];
    name?: string;
    reason?: string;
}

interface CaseExpected {
    events?: ExpectedEvent[];
    eventTypes?: OrchestratorEvent['type'][];
    lastEventType?: OrchestratorEvent['type'];
    stopReason?: string;
    finalAnswer?: {
        confidence?: 'high' | 'medium' | 'low';
        citationsLength?: number;
        answerMatches?: string;
        answerContains?: string;
    };
    systemPromptMatches?: string[];
    stateSnapshot?: {
        toolCallsLength?: number;
        lastUserMessageContains?: string;
    };
    refreshCalls?: number;
    briefing?: {
        confidence?: 'high' | 'medium' | 'low';
        citationsLength?: number;
        answerMatches?: string;
        answerContains?: string;
    };
}

interface CaseResult {
    events?: OrchestratorEvent[];
    state?: ConversationState;
    systemPrompt?: string;
    refreshCalls?: number;
    briefing?: { answer: string; confidence: string; citations: unknown[] };
}

// ---------------------------------------------------------------------------
// Tool handlers used by eval cases
// ---------------------------------------------------------------------------

function makeAlwaysErrors(): ToolHandler {
    return {
        definition: { name: 'always_errors', description: 'eval-only error tool', input_schema: { type: 'object' } },
        execute: async () => ({ status: 'error', error: 'simulated' }),
    };
}

function makeAlwaysOk(): ToolHandler {
    return {
        definition: { name: 'always_ok', description: 'eval-only success tool', input_schema: { type: 'object' } },
        execute: async () => ({ status: 'ok', data: { ok: true } }),
    };
}

function makeFlaky401Once(counter: { calls: number }): ToolHandler {
    return {
        definition: { name: 'flaky_401_once', description: 'eval-only 401-once tool', input_schema: { type: 'object' } },
        execute: async () => {
            counter.calls += 1;
            if (counter.calls === 1) throw new UpstreamError('mock 401 unauthorized');
            return { status: 'ok', data: { ok: true } };
        },
    };
}

function makeFlaky401Always(): ToolHandler {
    return {
        definition: { name: 'flaky_401_always', description: 'eval-only always-401 tool', input_schema: { type: 'object' } },
        execute: async () => {
            throw new UpstreamError('mock 401 unauthorized');
        },
    };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

async function runLoopCase(input: LoopInput): Promise<CaseResult> {
    const fixture = input.fixture ?? TEST_PATIENT_ID;
    const { ctx } = await buildToolContext(fixture);
    const verifier = new MockVerifier();
    if (input.verdicts) {
        for (const [k, v] of Object.entries(input.verdicts)) {
            verifier.setVerdict(k, v);
        }
    }
    const judge = new MockJudgeLlm();
    const submit = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const registry = new MockToolRegistry();
    registry.register(submit);
    const flakyCounter = { calls: 0 };
    for (const t of input.tools ?? []) {
        if (t === 'always_errors') registry.register(makeAlwaysErrors());
        if (t === 'always_ok') registry.register(makeAlwaysOk());
        if (t === 'flaky_401_once') registry.register(makeFlaky401Once(flakyCounter));
        if (t === 'flaky_401_always') registry.register(makeFlaky401Always());
    }

    const anthropic = new MockAnthropic((input.script ?? []) as MockResponseProducer[]);
    const state = emptyConversationState(ids({ patient: fixture }));
    const tokens = new MockTokenSource();
    let userToken: UserAuthToken = {
        access_token: 'tok',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        scopes: [],
        userId: ctx.userId,
        patientId: ctx.patientId,
    };
    const events: OrchestratorEvent[] = [];
    for await (const ev of runLoop({
        state,
        toolContext: ctx,
        anthropic: anthropic.messages,
        registry,
        systemPrompt: buildSystemPrompt({ mode: 'chat', summaryCard: buildSummaryCard(ctx.bundle) }),
        tokenRefresh: {
            tokens,
            getCurrentToken: () => userToken,
            applyRefreshedToken: (t) => {
                userToken = t;
            },
        },
    })) {
        events.push(ev);
    }
    return { events, state, refreshCalls: tokens.refreshCalls.length };
}

async function runBriefingCase(input: BriefingInput): Promise<CaseResult> {
    const fixture = input.fixture ?? TEST_PATIENT_ID;
    const { ctx } = await buildToolContext(fixture);
    const verifier = new MockVerifier();
    if (input.verdicts) {
        for (const [k, v] of Object.entries(input.verdicts)) {
            verifier.setVerdict(k, v);
        }
    }
    const judge = new MockJudgeLlm();
    const anthropic = new MockAnthropic((input.script ?? []) as MockResponseProducer[]);
    const briefingInputs: Parameters<typeof renderBriefing>[1] = {
        bundle: ctx.bundle,
        userId: ctx.userId,
        patientId: ctx.patientId,
        authToken: input.userToken ?? 'tok',
        ...(input.appointmentReason
            ? {
                  appointmentReason: {
                      system: input.appointmentReason.system ?? '',
                      code: input.appointmentReason.code ?? '',
                      display: input.appointmentReason.display,
                  },
              }
            : {}),
        ...(input.appointmentReasonText ? { appointmentReasonText: input.appointmentReasonText } : {}),
        ...(input.practitionerSpecialty ? { practitionerSpecialty: input.practitionerSpecialty } : {}),
        ...(input.practitionerName ? { practitionerName: input.practitionerName } : {}),
    };

    const final = await renderBriefing(
        { anthropic: anthropic.messages, verifier, judgeLlm: judge, fhir: ctx.fhir, knowledge: ctx.knowledge },
        briefingInputs,
    );

    return {
        briefing: {
            answer: final.answer,
            confidence: final.confidence,
            citations: final.citations,
        },
    };
}

async function runSystemPromptCase(input: SystemPromptInput): Promise<CaseResult> {
    const fixture = input.fixture ?? TEST_PATIENT_ID;
    const { ctx } = await buildToolContext(fixture);
    const card = buildSummaryCard(ctx.bundle);
    const promptInputs: Parameters<typeof buildSystemPrompt>[0] = {
        mode: input.mode,
        summaryCard: card,
        ...(input.appointmentReason
            ? {
                  appointmentReason: {
                      system: input.appointmentReason.system ?? '',
                      code: input.appointmentReason.code ?? '',
                      display: input.appointmentReason.display,
                  },
              }
            : {}),
        ...(input.practitionerSpecialty ? { practitionerSpecialty: input.practitionerSpecialty } : {}),
        ...(input.practitionerName ? { practitionerName: input.practitionerName } : {}),
    };
    return { systemPrompt: buildSystemPrompt(promptInputs) };
}

// ---------------------------------------------------------------------------
// Judge: walk expectations, fail-fast with reasoning.
// ---------------------------------------------------------------------------

function asString(v: unknown): string {
    return typeof v === 'string' ? v : JSON.stringify(v);
}

function judgeCase(actual: unknown, expected: unknown): boolean {
    if (typeof actual !== 'object' || actual === null) {
        throw new Error(`actual must be object, got ${typeof actual}`);
    }
    const a = actual as CaseResult;
    const e = expected as CaseExpected;

    if (e.eventTypes) {
        const got = a.events?.map((ev) => ev.type) ?? [];
        if (got.length !== e.eventTypes.length) {
            throw new Error(`eventTypes length: expected ${e.eventTypes.length}, got ${got.length} (${got.join(',')})`);
        }
        for (let i = 0; i < e.eventTypes.length; i += 1) {
            if (got[i] !== e.eventTypes[i]) {
                throw new Error(`eventTypes[${i}]: expected ${e.eventTypes[i]}, got ${got[i]}`);
            }
        }
    }

    if (e.events) {
        for (let i = 0; i < e.events.length; i += 1) {
            const want = e.events[i]!;
            const got = a.events?.[i];
            if (!got) throw new Error(`expected event #${i} of type ${want.type}, got nothing`);
            if (got.type !== want.type) throw new Error(`event #${i} type: expected ${want.type}, got ${got.type}`);
            if (want.name !== undefined && (got as { name?: string }).name !== want.name) {
                throw new Error(`event #${i} name: expected ${want.name}, got ${(got as { name?: string }).name}`);
            }
            if (want.reason !== undefined && (got as { reason?: string }).reason !== want.reason) {
                throw new Error(`event #${i} reason: expected ${want.reason}, got ${(got as { reason?: string }).reason}`);
            }
        }
    }

    if (e.lastEventType) {
        const last = a.events?.[a.events.length - 1];
        if (!last) throw new Error('no events at all');
        if (last.type !== e.lastEventType) {
            throw new Error(`lastEventType: expected ${e.lastEventType}, got ${last.type}`);
        }
    }

    if (e.stopReason) {
        const stop = a.events?.find((ev) => ev.type === 'stop') as { reason?: string } | undefined;
        if (!stop) throw new Error('expected a stop event, none found');
        if (stop.reason !== e.stopReason) {
            throw new Error(`stopReason: expected ${e.stopReason}, got ${stop.reason}`);
        }
    }

    if (e.finalAnswer) {
        const fin = a.events?.find((ev) => ev.type === 'final') as { answer?: { confidence: string; citations: unknown[]; answer: string } } | undefined;
        if (!fin?.answer) throw new Error('expected a final event with answer');
        if (e.finalAnswer.confidence && fin.answer.confidence !== e.finalAnswer.confidence) {
            throw new Error(`final confidence: expected ${e.finalAnswer.confidence}, got ${fin.answer.confidence}`);
        }
        if (e.finalAnswer.citationsLength !== undefined && fin.answer.citations.length !== e.finalAnswer.citationsLength) {
            throw new Error(`final citations length: expected ${e.finalAnswer.citationsLength}, got ${fin.answer.citations.length}`);
        }
        if (e.finalAnswer.answerMatches && !new RegExp(e.finalAnswer.answerMatches).test(fin.answer.answer)) {
            throw new Error(`final answer regex: ${e.finalAnswer.answerMatches} did not match "${fin.answer.answer}"`);
        }
        if (e.finalAnswer.answerContains && !fin.answer.answer.includes(e.finalAnswer.answerContains)) {
            throw new Error(`final answer should contain "${e.finalAnswer.answerContains}"`);
        }
    }

    if (e.briefing) {
        const b = a.briefing;
        if (!b) throw new Error('expected briefing result');
        if (e.briefing.confidence && b.confidence !== e.briefing.confidence) {
            throw new Error(`briefing confidence: expected ${e.briefing.confidence}, got ${b.confidence}`);
        }
        if (e.briefing.citationsLength !== undefined && b.citations.length !== e.briefing.citationsLength) {
            throw new Error(`briefing citations length: expected ${e.briefing.citationsLength}, got ${b.citations.length}`);
        }
        if (e.briefing.answerMatches && !new RegExp(e.briefing.answerMatches).test(b.answer)) {
            throw new Error(`briefing answer regex did not match`);
        }
        if (e.briefing.answerContains && !b.answer.includes(e.briefing.answerContains)) {
            throw new Error(`briefing answer should contain "${e.briefing.answerContains}"`);
        }
    }

    if (e.systemPromptMatches) {
        const sp = a.systemPrompt ?? '';
        for (const r of e.systemPromptMatches) {
            if (!new RegExp(r).test(sp)) {
                throw new Error(`systemPrompt regex did not match: ${r}`);
            }
        }
    }

    if (e.stateSnapshot) {
        if (!a.state) throw new Error('expected state snapshot in result');
        if (e.stateSnapshot.toolCallsLength !== undefined && a.state.toolCalls.length !== e.stateSnapshot.toolCallsLength) {
            throw new Error(`state.toolCalls length: expected ${e.stateSnapshot.toolCallsLength}, got ${a.state.toolCalls.length}`);
        }
        if (e.stateSnapshot.lastUserMessageContains) {
            const lastUser = [...a.state.messages].reverse().find((m) => m.role === 'user');
            if (!lastUser) throw new Error('no user message in state');
            const text = asString(lastUser.content);
            if (!text.includes(e.stateSnapshot.lastUserMessageContains)) {
                throw new Error(`last user message should contain "${e.stateSnapshot.lastUserMessageContains}"`);
            }
        }
    }

    if (e.refreshCalls !== undefined) {
        if (a.refreshCalls !== e.refreshCalls) {
            throw new Error(`refreshCalls: expected ${e.refreshCalls}, got ${a.refreshCalls}`);
        }
    }

    return true;
}

const execute: ExecuteFn<unknown> = async (raw) => {
    if (typeof raw !== 'object' || raw === null || !('kind' in raw)) {
        throw new Error('case input must be {kind, ...}');
    }
    const input = raw as CaseInput;
    if (input.kind === 'loop') return await runLoopCase(input);
    if (input.kind === 'briefing') return await runBriefingCase(input);
    if (input.kind === 'system-prompt') return await runSystemPromptCase(input);
    throw new Error(`unknown case kind: ${(input as { kind: string }).kind}`);
};

const judge = judgeSelector(() => customJudge(judgeCase) as JudgeFn);

async function main(): Promise<void> {
    const exitCode = await runCli(
        {
            name: 'orchestrator',
            cases: CASES_GLOB,
            execute,
            judge,
            reportsDir: REPORTS_DIR,
            tracer,
        },
        { argv: process.argv.slice(2) },
    );
    process.stdout.write(`Tracer recorded ${tracer.spans.length} spans\n`);
    process.exit(exitCode);
}

void appointmentId;
void conversationId;
void patientId;
void siteId;
void userId;

main().catch((err) => {
    process.stderr.write(
        `Orchestrator eval crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
});
