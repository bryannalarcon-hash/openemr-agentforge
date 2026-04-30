/**
 * get_allergies — warm path. Returns the bundle's AllergyIntolerance
 * summaries. Issues zero FHIR calls.
 *
 * @package   AgentForge
 */

import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import { compile, invalidInput } from './internal/validate.ts';

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {},
    additionalProperties: false,
};

const validate = compile(inputSchema);

export const definition: ToolDefinition = {
    name: 'get_allergies',
    description:
        'Returns the patient\'s allergies and intolerances. Each entry includes id, substance code, ' +
        'display name, severity, and reaction. Takes no arguments.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected an empty object');
    }
    const items = ctx.bundle.allergies.map((a) => {
        const out: Record<string, unknown> = {
            id: a.id,
            substance: a.substance,
            display: a.display,
        };
        if (a.severity !== undefined) out.severity = a.severity;
        if (a.reaction !== undefined) out.reaction = a.reaction;
        return out;
    });
    return { status: 'ok', data: { items, count: items.length } };
};

export const handler: ToolHandler = { definition, execute };
