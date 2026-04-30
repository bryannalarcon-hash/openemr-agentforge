/**
 * get_patient_summary — warm path. Projects the bundle's PatientSummary plus
 * coarse counts of associated resources. Issues zero FHIR calls.
 *
 * Input: {} (no arguments — patient is bound by ToolContext from the SMART
 * launch, never model-supplied).
 *
 * Output (data):
 *   {
 *     patient: { id, mrn, name, dob, sex },
 *     counts:  { problems, medications, allergies, observations, encounters },
 *     bundleAge: { fetchedAt, ttlExpiresAt }
 *   }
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
    name: 'get_patient_summary',
    description:
        'Returns the in-context patient demographics and summary counts (problems, medications, ' +
        'allergies, observations, encounters). Use this first to confirm the patient identity before ' +
        'reasoning further. Takes no arguments — the patient is bound by the launch context.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected an empty object');
    }
    const { patient, conditions, medications, allergies, observations, encounters, meta } = ctx.bundle;
    return {
        status: 'ok',
        data: {
            patient: {
                id: patient.id,
                mrn: patient.mrn,
                name: patient.name,
                dob: patient.dob,
                sex: patient.sex,
            },
            counts: {
                problems: conditions.length,
                medications: medications.length,
                allergies: allergies.length,
                observations: observations.length,
                encounters: encounters.length,
            },
            bundleAge: {
                fetchedAt: meta.fetchedAt,
                ttlExpiresAt: meta.ttlExpiresAt,
            },
        },
    };
};

export const handler: ToolHandler = { definition, execute };
