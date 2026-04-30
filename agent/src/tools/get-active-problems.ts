/**
 * get_active_problems — warm path. Returns conditions with
 * clinicalStatus === 'active' from the bundle. Issues zero FHIR calls.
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
    name: 'get_active_problems',
    description:
        'Returns the patient\'s active problem list (conditions with clinicalStatus="active"). ' +
        'Each entry includes id, code, display, and onsetDate. Takes no arguments.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected an empty object');
    }
    const items = ctx.bundle.conditions
        .filter((c) => c.clinicalStatus === 'active')
        .map((c) => {
            const out: Record<string, unknown> = {
                id: c.id,
                code: c.code,
                display: c.display,
            };
            if (c.onsetDate !== undefined) out.onsetDate = c.onsetDate;
            return out;
        });
    return { status: 'ok', data: { items, count: items.length } };
};

export const handler: ToolHandler = { definition, execute };
