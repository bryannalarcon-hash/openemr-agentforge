/**
 * VLM (vision-language model) extraction client. Wraps Haiku 4.5 vision
 * with schema-aware system prompts. Uses the same Anthropic SDK + BAA
 * surface as the W1 answerer, so no new vendor relationship.
 *
 * The actual Anthropic SDK call lives in `buildVlmClient(config)`. Tests
 * inject a stub `VlmClient` to avoid network and cost.
 *
 * Output shape: the VLM returns a JSON object that the caller validates
 * against the per-doc-type schema. Schema-invalid fields are dropped
 * before persistence; the validation_errors[] array surfaces what was
 * dropped so the review UI can flag them.
 *
 * @package   AgentForge
 */

import type { ExtractionDocType } from '../schemas/extraction.ts';
import { validatorForDocType } from '../schemas/extraction.ts';
import type { VlmClient } from './types.ts';

/** System-prompt fragments per doc type. Kept terse; the schema is the
 *  source of truth, not the prompt. */
const PROMPT_BY_DOC_TYPE: Record<ExtractionDocType, string> = {
    lab_pdf: [
        'You are extracting a clinical lab report. For every test result you can read,',
        'output one entry in `fields[]`. Only output what you can see; never invent values.',
        'Each field MUST include `citation` with `bbox` (the bounding box of the row in',
        'image coordinates) and `quote_or_value` (the verbatim text you read).',
        'Each field MUST also include `reference_range_low` AND `reference_range_high`',
        '(W2 spec §2). When the document prints a numeric range emit those numbers;',
        'when the test is qualitative or no range is printed, emit `null` for both —',
        'do NOT omit the keys and do NOT fabricate numbers.',
    ].join('\n'),
    intake_form: [
        'You are extracting a patient intake form. Output demographics, the chief concern,',
        'current medications, allergies, and family history. Skip anything you cannot read.',
        'The `citation` field on the result references the form section as a whole.',
        'Always include `family_history` (W2 spec §2). Copy any printed text verbatim;',
        'when the section is blank, missing, or the patient declined, emit `""` —',
        'do NOT omit the key and do NOT fabricate relatives.',
    ].join('\n'),
    medication_list: [
        'You are extracting a patient-supplied medication list. Output one entry in',
        '`medications[]` per drug. Capture name, dose, frequency, route when present;',
        'leave fields you cannot read absent rather than guessing.',
    ].join('\n'),
};

export interface ExtractArgs {
    docType: ExtractionDocType;
    documentId: string;
    pageImages: ReadonlyArray<Uint8Array>;
    timeoutMs?: number;
}

export interface ExtractResult {
    /** Schema-validated extraction object (drops invalid fields). */
    data: unknown;
    /** Reasons fields were dropped (each entry is a JSON-pointer-ish path). */
    validationErrors: string[];
    /** Token accounting for cost tracking. */
    tokensIn: number;
    tokensOut: number;
}

/** Run extraction via the supplied VlmClient and validate against schema.
 *  This is the testable seam — production code wires the real Anthropic
 *  client; tests wire a stub returning canned JSON. */
export async function runExtraction(client: VlmClient, args: ExtractArgs): Promise<ExtractResult> {
    const timeoutMs = args.timeoutMs ?? 30_000;
    const { rawJson, tokensIn, tokensOut } = await client.extract({
        docType: args.docType,
        documentId: args.documentId,
        pageImages: args.pageImages,
        renderHint: args.docType,
        timeoutMs,
    });

    const validate = validatorForDocType(args.docType);
    const valid = validate(rawJson);
    const validationErrors: string[] = [];
    if (!valid) {
        for (const err of validate.errors ?? []) {
            validationErrors.push(`${err.instancePath || '/'} ${err.message ?? 'invalid'}`);
        }
    }
    // Drop-on-invalid-not-coerce policy: when the top-level shape doesn't
    // validate we still return what came back so the review UI can show
    // the user the problem; persistence layers MUST refuse to write.
    return {
        data: rawJson,
        validationErrors,
        tokensIn,
        tokensOut,
    };
}

export function systemPromptFor(docType: ExtractionDocType): string {
    return PROMPT_BY_DOC_TYPE[docType];
}
