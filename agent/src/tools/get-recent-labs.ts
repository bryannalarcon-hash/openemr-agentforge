/**
 * get_recent_labs — warm if the requested `since` date falls inside the
 * bundle's lab window; cold via FhirClient.search otherwise.
 *
 * The bundle stores a generous but bounded window of laboratory
 * observations (per ARCHITECTURE.md §4.2 — "labs from past 12 months").
 * If the model asks for labs older than that floor, the warm path can't
 * answer — we delegate to the FHIR client with the user's token.
 *
 * Warm-path bundle floor: 365 days before `bundle.meta.fetchedAt`. Any
 * `since` on or after the floor stays warm; older `since` triggers exactly
 * one `FhirClient.search('Observation', {patient, category: 'laboratory',
 * date: 'ge<since>'})` call.
 *
 * @package   AgentForge
 */

import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import type { ObservationSummary, RawBundle } from '../types/fhir.ts';
import { compile, invalidInput } from './internal/validate.ts';

const BUNDLE_WINDOW_DAYS = 365;
const DEFAULT_DAYS = 90;

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        since: {
            type: 'string',
            pattern: '^\\d{4}-\\d{2}-\\d{2}$',
            description: 'ISO date (YYYY-MM-DD). Returns labs on or after this date.',
        },
        days: {
            type: 'integer',
            minimum: 1,
            maximum: 3650,
            description: `Look-back window in days (used if 'since' is omitted; default ${DEFAULT_DAYS}).`,
        },
    },
    additionalProperties: false,
};

const validate = compile(inputSchema);

interface ParsedInput {
    since: string; // YYYY-MM-DD
}

function parseInput(input: unknown, fetchedAt: string): ParsedInput {
    const obj = (input ?? {}) as { since?: string; days?: number };
    if (obj.since !== undefined) {
        return { since: obj.since };
    }
    const days = obj.days ?? DEFAULT_DAYS;
    const base = new Date(fetchedAt);
    base.setUTCDate(base.getUTCDate() - days);
    return { since: base.toISOString().slice(0, 10) };
}

function bundleWindowFloor(fetchedAt: string): string {
    const d = new Date(fetchedAt);
    d.setUTCDate(d.getUTCDate() - BUNDLE_WINDOW_DAYS);
    return d.toISOString().slice(0, 10);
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
    category?: Array<{ coding?: Array<{ code?: string }> }>;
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
    name: 'get_recent_labs',
    description:
        'Returns laboratory observations on or after the given date. Pass either an explicit `since` ' +
        'YYYY-MM-DD date or a `days` look-back (default 90). Older windows trigger a cold-path FHIR ' +
        'search; recent windows are served from the in-context bundle.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected {since?: YYYY-MM-DD, days?: integer}');
    }
    const { since } = parseInput(input, ctx.bundle.meta.fetchedAt);
    const floor = bundleWindowFloor(ctx.bundle.meta.fetchedAt);

    if (since >= floor) {
        // Warm path — filter the bundle's observations.
        const items = ctx.bundle.observations
            .filter((o) => o.category === 'laboratory' && o.date >= since)
            .sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1))
            .map(projectLab);
        return { status: 'ok', data: { items, count: items.length, source: 'bundle' } };
    }

    // Cold path — single FHIR search with the user's token.
    const params: Record<string, string> = {
        patient: ctx.bundle.patient.id,
        category: 'laboratory',
        date: `ge${since}`,
        _sort: '-date',
    };
    const bundle: RawBundle = await ctx.fhir.search('Observation', params, ctx.authToken);
    const items: Array<Record<string, unknown>> = [];
    for (const e of bundle.entry ?? []) {
        const r = e.resource as RawObservation | null;
        if (r && r.resourceType === 'Observation') {
            items.push(projectRawObservation(r));
        }
    }
    return { status: 'ok', data: { items, count: items.length, source: 'fhir' } };
};

export const handler: ToolHandler = { definition, execute };
