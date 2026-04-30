/**
 * Shared Ajv-based input-schema validator for the tool layer.
 *
 * Tools never throw on schema-invalid input; they return
 * `{status: 'error', error: 'invalid_input'}` so the orchestrator can
 * forward the rejection to the LLM as a `tool_result` and let the loop
 * recover. The caller passes its compiled validator in via `compile`,
 * which is cached at module load time per tool.
 *
 * @package   AgentForge
 */

import Ajv, { type ValidateFunction } from 'ajv';

import type { JSONSchema, ToolResult } from '../../types/tools.ts';

const ajv = new Ajv({ allErrors: false, strict: false });

export function compile(schema: JSONSchema): ValidateFunction {
    return ajv.compile(schema as Record<string, unknown>);
}

export function invalidInput(detail?: string): ToolResult {
    const result: ToolResult = { status: 'error', error: 'invalid_input' };
    if (detail !== undefined) {
        result.data = { detail };
    }
    return result;
}
