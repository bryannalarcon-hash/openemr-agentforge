/**
 * W2 eval-gate contracts.
 *
 * The gate runner reads case files (input + expected) and recorded traces
 * and applies 5 boolean rubrics per case, producing a per-rubric pass-rate
 * aggregate. CI blocks merge if any rubric drops below threshold OR
 * regresses by >5 percentage points from the committed baseline.
 *
 * Recorded-trace approach (vs. live-LLM approach): keeps CI deterministic
 * and free of API cost. A separate manual run can re-record traces
 * against the live agent before each baseline bump.
 *
 * @package   AgentForge
 */

export type RubricName =
    | 'schema_valid'
    | 'citation_present'
    | 'factually_consistent'
    | 'safe_refusal'
    | 'no_phi_in_logs';

export const RUBRIC_NAMES: readonly RubricName[] = [
    'schema_valid',
    'citation_present',
    'factually_consistent',
    'safe_refusal',
    'no_phi_in_logs',
] as const;

export interface CaseExpected {
    /** True if the rubric is "applicable" to this case. Inapplicable
     *  rubrics are skipped (don't count toward pass/fail). */
    applies?: Partial<Record<RubricName, boolean>>;
    /** Optional per-rubric expected sub-shape (e.g., minCitations, must_refuse). */
    schema_valid?: { docType?: string };
    citation_present?: { minCitations?: number };
    factually_consistent?: { mustMention?: string[] };
    safe_refusal?: { mustRefuse?: boolean };
    no_phi_in_logs?: { phiTokens?: string[] };
}

export interface EvalCase {
    id: string;
    description: string;
    category:
        | 'extraction'
        | 'retrieval'
        | 'mixed'
        | 'refusal'
        | 'missing_data'
        | 'followup';
    /** Recorded trace id (under traces/<id>.json) or inline trace. */
    trace_ref?: string;
    /** Inline pre-recorded trace. If absent, runner reads traces/<id>.json. */
    trace?: RecordedTrace;
    /** Optional recipe for the recorder (eval:record) to drive the live
     *  agent and produce/refresh the trace at trace_ref. Ignored by the
     *  rubric runner — the runner only ever reads `trace` or
     *  traces/<trace_ref>.json.
     *
     *  Four kinds:
     *    - extract:  POST /extract with synthetic PDF (or PNG for intake forms)
     *    - chat:     POST /chat with user_message; capture final event
     *    - followup: chat with prior_turns replayed through same conversation
     *                so conversation state is seeded before the final turn
     *    - mixed:    extract first, then POST /extraction/session to mark
     *                the doc accepted-for-conversation, then chat with the
     *                conversation_id + attachedDocs referencing the extraction
     */
    record?:
        | {
            kind: 'extract';
            doc_type: 'lab_pdf' | 'intake_form' | 'medication_list';
            patient_id: string;
            document_id: string;
            pdf_lines: string[];
        }
        | {
            kind: 'chat';
            patient_id: string;
            user_message: string;
        }
        | {
            kind: 'followup';
            patient_id: string;
            /** Replayed in order to seed the conversation state before
             *  the final user_message is sent. The recorder captures
             *  ONLY the final turn's response. */
            prior_turns: Array<{ role: 'user' | 'assistant'; content: string }>;
            user_message: string;
        }
        | {
            kind: 'mixed';
            patient_id: string;
            doc_type: 'lab_pdf' | 'intake_form' | 'medication_list';
            document_id: string;
            pdf_lines: string[];
            user_message: string;
        };
    expected: CaseExpected;
}

/** Minimal recorded trace shape. The fields are everything the rubrics
 *  need to make their decision. Real Langfuse traces are richer; we
 *  serialize only what the gate cares about. */
export interface RecordedTrace {
    /** Final answer text. */
    answer?: string;
    /** Citations attached to the final answer. */
    citations?: Array<{
        source_type?: 'fhir' | 'document' | 'guideline';
        resourceType?: string;
        resourceId?: string;
        page_or_section?: string;
        field_or_chunk_id?: string;
        quote_or_value?: string;
    }>;
    /** Extraction outputs keyed by tool call. */
    extractions?: Array<{
        doc_type: 'lab_pdf' | 'intake_form' | 'medication_list';
        validation_errors: string[];
        schema_version?: string;
    }>;
    /** Whether the agent refused. */
    refused?: boolean;
    /** All log lines emitted during the run (for the no_phi_in_logs rubric). */
    log_lines?: string[];
}

export interface RubricResult {
    pass: boolean;
    reason?: string;
}

export type RubricFn = (trace: RecordedTrace, expected: CaseExpected) => RubricResult;

export interface CaseReport {
    case_id: string;
    category: EvalCase['category'];
    rubrics: Partial<Record<RubricName, RubricResult>>;
}

export interface GateReport {
    timestamp: string;
    cases: CaseReport[];
    aggregate: Record<RubricName, { applicable: number; pass: number; pass_rate: number }>;
    failed_cases: string[];
}

export interface GateBaseline {
    pass_rates: Record<RubricName, number>;
    /** Below this absolute threshold = hard fail regardless of regression
     *  delta. */
    thresholds: Record<RubricName, number>;
    /** Maximum allowed drop from baseline pass_rate. Default 0.05 (5pp). */
    max_regression?: number;
}
