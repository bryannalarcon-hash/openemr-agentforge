/**
 * get_recent_encounters — warm path. Returns the most-recent N encounters
 * from the bundle, sorted descending by `date`. Issues zero FHIR calls.
 *
 * @package   AgentForge
 */

import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import { compile, invalidInput } from './internal/validate.ts';

const DEFAULT_COUNT = 5;
const MAX_COUNT = 50;

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        count: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_COUNT,
            description: `Maximum number of encounters to return (default ${DEFAULT_COUNT}).`,
        },
    },
    additionalProperties: false,
};

const validate = compile(inputSchema);

export const definition: ToolDefinition = {
    name: 'get_recent_encounters',
    description:
        'Returns the patient\'s most-recent encounters sorted by date descending. Each entry includes ' +
        'id, type, date, provider, and reason. Use the optional `count` parameter to bound the result ' +
        `(default ${DEFAULT_COUNT}, max ${MAX_COUNT}).`,
    input_schema: inputSchema,
};

interface ParsedInput {
    count: number;
}

function parseInput(input: unknown): ParsedInput {
    const obj = (input ?? {}) as { count?: number };
    return { count: obj.count ?? DEFAULT_COUNT };
}

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected {count?: integer} (1..50)');
    }
    const { count } = parseInput(input);
    const sorted = [...ctx.bundle.encounters].sort((a, b) => {
        if (a.date === b.date) return 0;
        return a.date < b.date ? 1 : -1;
    });
    const items = sorted.slice(0, count).map((e) => {
        const out: Record<string, unknown> = {
            id: e.id,
            type: e.type,
            date: e.date,
        };
        if (e.providerName !== undefined) out.providerName = e.providerName;
        if (e.providerId !== undefined) out.providerId = e.providerId;
        if (e.reason !== undefined) out.reason = e.reason;
        if (e.documentReferenceIds !== undefined) out.documentReferenceIds = e.documentReferenceIds;
        return out;
    });
    return { status: 'ok', data: { items, count: items.length } };
};

export const handler: ToolHandler = { definition, execute };
