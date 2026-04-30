/**
 * get_lab_trend — resolve a lab name to a LOINC code via S2
 * KnowledgeAssets, then return the time series for that code.
 *
 * Warm path: every observation matching the LOINC is already in the
 * bundle and at least `count` samples exist (or `count` is omitted).
 * Cold path: fall through to `FhirClient.search('Observation', {patient,
 * code, _sort: '-date', _count})`.
 *
 * @package   AgentForge
 */

import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import type { ObservationSummary, RawBundle } from '../types/fhir.ts';
import { compile, invalidInput } from './internal/validate.ts';

const DEFAULT_COUNT = 10;

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        labName: {
            type: 'string',
            minLength: 1,
            description:
                'Common name for the lab (e.g. "A1C", "creatinine", "TSH"). Resolved to a LOINC code ' +
                'via the knowledge asset map.',
        },
        count: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: `Maximum number of samples to return (default ${DEFAULT_COUNT}).`,
        },
    },
    required: ['labName'],
    additionalProperties: false,
};

const validate = compile(inputSchema);

interface ParsedInput {
    labName: string;
    count: number;
}

function parseInput(input: unknown): ParsedInput {
    const obj = input as { labName: string; count?: number };
    return { labName: obj.labName, count: obj.count ?? DEFAULT_COUNT };
}

function projectLab(o: ObservationSummary): Record<string, unknown> {
    const out: Record<string, unknown> = {
        id: o.id,
        code: o.code,
        display: o.display,
        date: o.date,
        value: o.value,
    };
    if (o.referenceRange !== undefined) out.referenceRange = o.referenceRange;
    if (o.abnormalFlag !== undefined) out.abnormalFlag = o.abnormalFlag;
    return out;
}

interface RawObservation {
    resourceType?: string;
    id?: string;
    code?: { coding?: Array<{ system?: string; code?: string; display?: string }>; text?: string };
    valueQuantity?: { value: number; unit?: string; code?: string; system?: string };
    effectiveDateTime?: string;
}

function projectRawObservation(raw: RawObservation): Record<string, unknown> {
    const coding = raw.code?.coding?.[0] ?? {};
    return {
        id: raw.id ?? '',
        code: { system: coding.system ?? '', code: coding.code ?? '', display: coding.display },
        display: raw.code?.text ?? coding.display ?? '',
        date: raw.effectiveDateTime ?? '',
        value: raw.valueQuantity ? { quantity: raw.valueQuantity } : {},
    };
}

export const definition: ToolDefinition = {
    name: 'get_lab_trend',
    description:
        'Returns a time-series of values for a single lab, resolved by common name (e.g. "A1C") to a ' +
        'LOINC code. Most-recent first. If the bundle already holds enough samples, served warm; ' +
        'otherwise a single FHIR search is issued.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected {labName: string, count?: integer}');
    }
    const { labName, count } = parseInput(input);

    const loinc = ctx.knowledge.resolveLoinc(labName);
    if (loinc === null) {
        return {
            status: 'not_found',
            error: 'unknown_lab_name',
            data: { labName },
        };
    }

    const matchingFromBundle = ctx.bundle.observations
        .filter((o) => o.category === 'laboratory' && o.code.code === loinc.code)
        .sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));

    if (matchingFromBundle.length >= count) {
        const items = matchingFromBundle.slice(0, count).map(projectLab);
        return {
            status: 'ok',
            data: {
                loinc,
                items,
                count: items.length,
                source: 'bundle',
            },
        };
    }

    // Cold path — bundle insufficient; one targeted FHIR search.
    const params: Record<string, string> = {
        patient: ctx.bundle.patient.id,
        code: `http://loinc.org|${loinc.code}`,
        _sort: '-date',
        _count: String(count),
    };
    const bundle: RawBundle = await ctx.fhir.search('Observation', params, ctx.authToken);
    const items: Array<Record<string, unknown>> = [];
    for (const e of bundle.entry ?? []) {
        const r = e.resource as RawObservation | null;
        if (r && r.resourceType === 'Observation') {
            items.push(projectRawObservation(r));
            if (items.length >= count) break;
        }
    }
    return {
        status: 'ok',
        data: {
            loinc,
            items,
            count: items.length,
            source: 'fhir',
        },
    };
};

export const handler: ToolHandler = { definition, execute };
