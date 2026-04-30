/**
 * Tools eval runner — drives the standard EvalCase loader/reporter
 * (from S1) against a tool-execution dispatcher.
 *
 * Each case's `input` is one of:
 *   { kind: 'tool',         tool: <name>,        args: <object>, fixture?: <patient-id> }
 *   { kind: 'tool-validate',tool: <name>,        args: <unknown>, fixture?: <patient-id> }
 *   { kind: 'tool-cold',    tool: <name>,        args: <object>, fixture?: <patient-id> }
 *   { kind: 'tool-warm',    tool: <name>,        args: <object>, fixture?: <patient-id> }
 *   { kind: 'submit',       answer:..., citations:..., confidence:...,
 *     verdicts?: Record<citationKey, boolean>, fixture?: <patient-id> }
 *   { kind: 'loop-guard',   sequence: Array<{tool, args, errored?}> }
 *
 * Each case's `expected` is the actual judge expected payload — see
 * shapeMatchJudge / customJudge from the harness.
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import {
    customJudge,
    shapeMatchJudge,
    stringEqualJudge,
    type JudgeFn,
} from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn } from '../../../src/eval/runner.ts';
import {
    MockJudgeLlm,
    MockVerifier,
} from '../../../src/fixtures/mocks/index.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { LoopGuard } from '../../../src/tools/loop-guard.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';
import { execute as getActiveMedications } from '../../../src/tools/get-active-medications.ts';
import { execute as getActiveProblems } from '../../../src/tools/get-active-problems.ts';
import { execute as getAllergies } from '../../../src/tools/get-allergies.ts';
import { execute as getEncounterNote } from '../../../src/tools/get-encounter-note.ts';
import { execute as getLabTrend } from '../../../src/tools/get-lab-trend.ts';
import { execute as getPatientSummary } from '../../../src/tools/get-patient-summary.ts';
import { execute as getRecentEncounters } from '../../../src/tools/get-recent-encounters.ts';
import { execute as getRecentLabs } from '../../../src/tools/get-recent-labs.ts';
import type { ToolHandler } from '../../../src/types/tools.ts';

import { buildContextFor, type FixturePid, makeDocumentReferenceFhir } from './_eval-helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

const tracer = new MockTracer();

const TOOL_EXECUTORS: Record<string, ToolHandler['execute']> = {
    get_patient_summary: getPatientSummary,
    get_active_problems: getActiveProblems,
    get_active_medications: getActiveMedications,
    get_allergies: getAllergies,
    get_recent_labs: getRecentLabs,
    get_recent_encounters: getRecentEncounters,
    get_lab_trend: getLabTrend,
    get_encounter_note: getEncounterNote,
};

interface ToolCaseInput {
    kind: 'tool' | 'tool-validate' | 'tool-cold' | 'tool-warm';
    tool: string;
    args: unknown;
    fixture?: FixturePid;
    /** For get_encounter_note tests: install a synthetic DocumentReference. */
    docRef?: { id: string; text: string; encounterRef?: string };
}

interface SubmitCaseInput {
    kind: 'submit';
    fixture?: FixturePid;
    answer: string;
    citations: Array<{ resource_type: string; resource_id: string; claim: string; field?: string }>;
    confidence: 'high' | 'medium' | 'low';
    verdicts?: Record<string, boolean>;
}

interface LoopGuardCaseInput {
    kind: 'loop-guard';
    sequence: Array<{ tool: string; args: unknown; errored?: boolean }>;
}

type CaseInput = ToolCaseInput | SubmitCaseInput | LoopGuardCaseInput;

function asCaseInput(input: unknown): CaseInput {
    if (typeof input !== 'object' || input === null || !('kind' in input)) {
        throw new Error('case.input must be an object with a "kind" discriminator');
    }
    return input as CaseInput;
}

const execute: ExecuteFn<unknown> = async (rawInput) => {
    const input = asCaseInput(rawInput);

    if (input.kind === 'loop-guard') {
        const guard = new LoopGuard();
        const stops: Array<{ kind: string } | null> = [];
        for (const step of input.sequence) {
            stops.push(guard.observe(step.tool, step.args, step.errored ?? false));
        }
        return { stops };
    }

    if (input.kind === 'submit') {
        const { ctx } = await buildContextFor(input.fixture ?? 'patient-elena-rivera');
        const verifier = new MockVerifier();
        if (input.verdicts) {
            for (const [key, pass] of Object.entries(input.verdicts)) {
                verifier.setVerdict(key, pass);
            }
        }
        const judge = new MockJudgeLlm();
        const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
        const result = await handler.execute(
            { answer: input.answer, citations: input.citations, confidence: input.confidence },
            ctx,
        );
        return { status: result.status, error: result.error, data: result.data };
    }

    // tool / tool-validate / tool-warm / tool-cold all share the same shape;
    // the kind drives what the caller asserts (call counts, etc.).
    const fixture = input.fixture ?? 'patient-elena-rivera';
    const built = await buildContextFor(fixture);
    if (input.docRef) {
        built.fhir.fetchResource = makeDocumentReferenceFhir(built.fhir, input.docRef);
    }
    const exec = TOOL_EXECUTORS[input.tool];
    if (!exec) {
        return { status: 'error', error: 'unknown_tool', data: { tool: input.tool } };
    }
    const result = await exec(input.args, built.ctx);
    const fhirCallCount = built.fhir.calls.length;
    return {
        status: result.status,
        error: result.error,
        data: result.data,
        fhirCalls: fhirCallCount,
        fhirMethods: built.fhir.calls.map((c) => c.method),
    };
};

const judgesByKind: Record<string, JudgeFn> = {
    'string-equal': stringEqualJudge(),
    'shape-match': shapeMatchJudge(),
    custom: customJudge((actual, expected) => {
        // Generic deep-equal fallback for cases that need exact match against
        // structures string-equal can't compare.
        return JSON.stringify(actual) === JSON.stringify(expected);
    }),
};

const judge = judgeSelector((kase) => {
    const fn = judgesByKind[kase.judge];
    if (!fn) throw new Error(`No judge registered for kind "${kase.judge}"`);
    return fn;
});

async function main(): Promise<void> {
    const exitCode = await runCli(
        {
            name: 'tools',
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

main().catch((err) => {
    process.stderr.write(
        `Tools eval crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
});
