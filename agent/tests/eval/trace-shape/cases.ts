/**
 * S16 — Live Trace Verification Eval: case definitions.
 *
 * Each case drives one chat turn through the orchestrator's loop with a
 * scripted MockAnthropic response. The runner captures the resulting trace
 * (root chat span -> tool spans -> generations -> verifier span) and asserts:
 *   - the span hierarchy is correct (root + named children present),
 *   - generations record token counts (>0 input AND >0 output),
 *   - the named scores are attached to the originating trace,
 *   - the PHI denylist (synthetic Synthea fixture names, MRN, DOB, address)
 *     does not appear anywhere in the captured trace payload.
 *
 * @package   AgentForge
 */
import type { MockScriptedResponse } from '../../../src/fixtures/mocks/index.ts';

/**
 * A scripted scenario for a single chat turn. The runner feeds these
 * responses into MockAnthropic in order; the loop exits when a final
 * answer is submitted (or the script is exhausted).
 */
export interface ScriptStep {
  /** What the LLM "returns" on this round of the loop. */
  readonly response: MockScriptedResponse;
}

/** A score attached after the turn completes, e.g. by an eval harness. */
export interface ExpectedScore {
  readonly name: string;
  readonly value: number;
}

export interface ExpectedTrace {
  /** Root span name — the top-level chat trace. */
  readonly rootSpan: string;
  /** Child span names that must appear under the root, in any order. */
  readonly childSpans: ReadonlyArray<string>;
  /** Number of LLM generations expected on the trace. */
  readonly generationCount: number;
  /** Score names that must be attached to the trace. */
  readonly scoreNames: ReadonlyArray<string>;
  /**
   * Whether at least one generation must record cache-read or
   * cache-creation tokens (S16 cache-tokens case).
   */
  readonly requireCacheTokens?: boolean;
}

export interface TraceShapeCase {
  readonly id: string;
  readonly description: string;
  /**
   * Patient fixture id. Drives PHI denylist (the runner injects the
   * fixture's name + MRN + DOB into the denylist automatically).
   */
  readonly fixture: string;
  /** The user's chat message for this turn. */
  readonly userMessage: string;
  /**
   * Scripted MockAnthropic responses, one per round of the loop.
   * The last entry MUST submit_final_answer (or the loop will hang).
   */
  readonly script: ReadonlyArray<MockScriptedResponse>;
  /** Scores to attach after the turn — simulates the eval harness. */
  readonly scoresToAttach?: ReadonlyArray<ExpectedScore>;
  /** Tool names whose execution should be wrapped in a child span. */
  readonly toolSpans?: ReadonlyArray<string>;
  /**
   * Extra denylist terms specific to this case (in addition to the
   * fixture-derived PHI). Useful for negative cases.
   */
  readonly extraDenylist?: ReadonlyArray<string>;
  /**
   * Terms that the user-typed message itself contains and which are
   * therefore allowed to appear inside the user message slot of the
   * captured generation input. The PHI assertion only fires on payload
   * fields OTHER than the literal user-typed message.
   */
  readonly userMessageContains?: ReadonlyArray<string>;
  /** When true, the wrapped-anthropic generation should record cache tokens. */
  readonly cacheTokens?: { readonly read: number; readonly write: number };
  readonly expected: ExpectedTrace;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function finalAnswer(answer: string): MockScriptedResponse {
  return {
    content: [
      {
        type: 'tool_use',
        name: 'submit_final_answer',
        input: {
          answer,
          confidence: 'high',
          citations: [
            { resourceKey: 'Condition/cond-1', evidence: 'active diagnosis' },
          ],
        },
      },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 320, output_tokens: 64 },
  };
}

function toolUseStep(toolName: string, input: unknown): MockScriptedResponse {
  return {
    content: [
      {
        type: 'tool_use',
        name: toolName,
        input,
      },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 250, output_tokens: 48 },
  };
}

function textOnly(text: string): MockScriptedResponse {
  return {
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 180, output_tokens: 32 },
  };
}

// ---------------------------------------------------------------------------
// Cases (10 total — covers USERS.md UCs + PHI negatives + score-attach + cache)
// ---------------------------------------------------------------------------

export const CASES: ReadonlyArray<TraceShapeCase> = [
  // -- USERS.md UC1: pre-visit briefing summary --------------------------------
  {
    id: 'uc1-briefing-summary',
    description:
      'UC1: clinician asks for a briefing summary; agent answers in one round.',
    fixture: 'patient-elena-rivera',
    userMessage: 'Give me a quick clinical summary for the upcoming visit.',
    script: [finalAnswer('Patient has active type 2 diabetes; A1c trending up.')],
    expected: {
      rootSpan: 'chat',
      childSpans: ['llm-call', 'tool:submit_final_answer', 'verifier'],
      generationCount: 1,
      scoreNames: [],
    },
  },

  // -- USERS.md UC2: medication reconciliation --------------------------------
  {
    id: 'uc2-medication-reconciliation',
    description:
      'UC2: clinician asks about active medications; agent calls a tool then answers.',
    fixture: 'patient-marcus-chen',
    userMessage: 'What medications is the patient currently taking?',
    script: [
      toolUseStep('search_medications', { status: 'active' }),
      finalAnswer('Active medications: metformin 500mg BID and lisinopril 10mg QD.'),
    ],
    toolSpans: ['search_medications'],
    expected: {
      rootSpan: 'chat',
      childSpans: [
        'llm-call',
        'tool:search_medications',
        'tool:submit_final_answer',
        'verifier',
      ],
      generationCount: 2,
      scoreNames: [],
    },
  },

  // -- USERS.md UC3: lab trend lookup -----------------------------------------
  {
    id: 'uc3-lab-trends',
    description: 'UC3: clinician asks for A1c trend; agent fetches labs then answers.',
    fixture: 'patient-elena-rivera',
    userMessage: 'How has the A1c trended over the last year?',
    script: [
      toolUseStep('fetch_observations', { code: '4548-4' }),
      finalAnswer('A1c rose from 7.2 to 8.1 over the last 12 months.'),
    ],
    toolSpans: ['fetch_observations'],
    expected: {
      rootSpan: 'chat',
      childSpans: [
        'llm-call',
        'tool:fetch_observations',
        'tool:submit_final_answer',
        'verifier',
      ],
      generationCount: 2,
      scoreNames: [],
    },
  },

  // -- USERS.md UC4: problem list synthesis -----------------------------------
  {
    id: 'uc4-problem-list',
    description: 'UC4: clinician asks for active problems; multi-tool sequence.',
    fixture: 'patient-aisha-okafor',
    userMessage: 'Summarize the active problem list.',
    script: [
      toolUseStep('list_conditions', { status: 'active' }),
      toolUseStep('list_allergies', {}),
      finalAnswer('Active problems: HTN, asthma. Allergies: penicillin (rash).'),
    ],
    toolSpans: ['list_conditions', 'list_allergies'],
    expected: {
      rootSpan: 'chat',
      childSpans: [
        'llm-call',
        'tool:list_conditions',
        'tool:list_allergies',
        'tool:submit_final_answer',
        'verifier',
      ],
      generationCount: 3,
      scoreNames: [],
    },
  },

  // -- USERS.md UC5: clinical question Q&A ------------------------------------
  {
    id: 'uc5-clinical-qa',
    description: 'UC5: clinician asks an ad-hoc clinical question.',
    fixture: 'patient-david-park',
    userMessage: 'Is this patient eligible for a statin per ASCVD risk?',
    script: [
      toolUseStep('compute_ascvd', { age: 55 }),
      finalAnswer('10-yr ASCVD risk is 12.4%; meets threshold for statin therapy.'),
    ],
    toolSpans: ['compute_ascvd'],
    expected: {
      rootSpan: 'chat',
      childSpans: [
        'llm-call',
        'tool:compute_ascvd',
        'tool:submit_final_answer',
        'verifier',
      ],
      generationCount: 2,
      scoreNames: [],
    },
  },

  // -- PHI-leak negative: fixture name in user message ------------------------
  {
    id: 'phi-leak-name-in-message',
    description:
      'PHI-NEG: user message contains the fixture name "Elena Rivera"; ' +
      'name must appear ONLY in the user-message slot, never in spans/attrs.',
    fixture: 'patient-elena-rivera',
    userMessage: 'Has Elena Rivera been seen recently for diabetes follow-up?',
    userMessageContains: ['Elena', 'Rivera'],
    script: [finalAnswer('Yes, last follow-up was within the past 90 days.')],
    expected: {
      rootSpan: 'chat',
      childSpans: ['llm-call', 'tool:submit_final_answer', 'verifier'],
      generationCount: 1,
      scoreNames: [],
    },
  },

  // -- PHI-leak negative: agent must not echo MRN/DOB into spans --------------
  {
    id: 'phi-leak-mrn-dob-not-in-spans',
    description:
      'PHI-NEG: chart contains MRN-1001 and DOB 1967-03-12; these must ' +
      'not appear in any span attribute or generation output.',
    fixture: 'patient-elena-rivera',
    userMessage: 'Confirm the patient is on the diabetes registry.',
    script: [finalAnswer('Patient is enrolled in the diabetes registry.')],
    expected: {
      rootSpan: 'chat',
      childSpans: ['llm-call', 'tool:submit_final_answer', 'verifier'],
      generationCount: 1,
      scoreNames: [],
    },
  },

  // -- Score-attach: eval harness attaches a score after the turn -------------
  {
    id: 'score-attach-eval-judged',
    description:
      'SCORE: eval harness attaches a "answer-quality" score after the turn; ' +
      'the score must be queryable on the originating trace.',
    fixture: 'patient-marcus-chen',
    userMessage: 'Briefly summarize the cardiac risk profile.',
    script: [finalAnswer('Elevated risk: HTN + family hx + tobacco use.')],
    scoresToAttach: [
      { name: 'answer-quality', value: 0.92 },
      { name: 'citations-accuracy', value: 1.0 },
    ],
    expected: {
      rootSpan: 'chat',
      childSpans: ['llm-call', 'tool:submit_final_answer', 'verifier'],
      generationCount: 1,
      scoreNames: ['answer-quality', 'citations-accuracy'],
    },
  },

  // -- Cache tokens: prompt caching kicks in ----------------------------------
  {
    id: 'cache-tokens-recorded',
    description:
      'CACHE: prompt caching active; generation must record both ' +
      'cacheReadTokens and cacheWriteTokens with non-zero values.',
    fixture: 'patient-aisha-okafor',
    userMessage: 'Any new alerts since the last visit?',
    cacheTokens: { read: 1024, write: 512 },
    script: [
      {
        content: [
          {
            type: 'tool_use',
            name: 'submit_final_answer',
            input: {
              answer: 'No new alerts since the last visit.',
              confidence: 'high',
              citations: [
                { resourceKey: 'Condition/cond-1', evidence: 'unchanged' },
              ],
            },
          },
        ],
        stop_reason: 'tool_use',
        usage: {
          input_tokens: 240,
          output_tokens: 40,
          cache_read_input_tokens: 1024,
          cache_creation_input_tokens: 512,
        },
      },
    ],
    expected: {
      rootSpan: 'chat',
      childSpans: ['llm-call', 'tool:submit_final_answer', 'verifier'],
      generationCount: 1,
      scoreNames: [],
      requireCacheTokens: true,
    },
  },

  // -- Text-only end_turn (no tool use): simplest possible trace --------------
  {
    id: 'text-only-end-turn',
    description:
      'TEXT-ONLY: agent answers without tools or final-answer tool call; ' +
      'trace shape: root + single llm-call generation.',
    fixture: 'patient-david-park',
    userMessage: 'Hello, are you ready to discuss this patient?',
    script: [textOnly('Yes — what would you like to know?')],
    expected: {
      rootSpan: 'chat',
      childSpans: ['llm-call'],
      generationCount: 1,
      scoreNames: [],
    },
  },
];
