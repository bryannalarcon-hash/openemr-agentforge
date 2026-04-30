/**
 * get_active_medications — warm path. Returns medications with
 * status === 'active' from the bundle. Issues zero FHIR calls.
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
    name: 'get_active_medications',
    description:
        'Returns the patient\'s active medications (status="active"). Each entry includes id, code, ' +
        'display, dosage text/quantity, prescriber, and authoredOn date. Takes no arguments.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected an empty object');
    }
    const items = ctx.bundle.medications
        .filter((m) => m.status === 'active')
        .map((m) => {
            const out: Record<string, unknown> = {
                id: m.id,
                code: m.code,
                display: m.display,
            };
            if (m.dosage !== undefined) out.dosage = m.dosage;
            if (m.authoredOn !== undefined) out.authoredOn = m.authoredOn;
            if (m.prescriberName !== undefined) out.prescriberName = m.prescriberName;
            if (m.prescriberId !== undefined) out.prescriberId = m.prescriberId;
            return out;
        });
    return { status: 'ok', data: { items, count: items.length } };
};

export const handler: ToolHandler = { definition, execute };
