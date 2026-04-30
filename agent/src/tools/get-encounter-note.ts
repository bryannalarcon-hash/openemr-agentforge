/**
 * get_encounter_note — cold path. Fetches a DocumentReference by id and
 * decodes its base64 attachment. Always issues exactly one
 * `FhirClient.fetchResource('DocumentReference', id)` call.
 *
 * The bundle does not store note bodies (too bulky), only encounter
 * shells and their `documentReferenceIds`. The model decides which note
 * to read; we materialize it on demand.
 *
 * @package   AgentForge
 */

import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import { NotFoundError, UpstreamError } from '../types/errors.ts';
import { compile, invalidInput } from './internal/validate.ts';

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        documentReferenceId: {
            type: 'string',
            minLength: 1,
            description: 'The DocumentReference id (from EncounterSummary.documentReferenceIds).',
        },
    },
    required: ['documentReferenceId'],
    additionalProperties: false,
};

const validate = compile(inputSchema);

interface ParsedInput {
    documentReferenceId: string;
}

interface RawAttachment {
    contentType?: string;
    data?: string; // base64
    title?: string;
}

interface RawDocumentReference {
    resourceType?: string;
    id?: string;
    status?: string;
    type?: { coding?: Array<{ system?: string; code?: string; display?: string }>; text?: string };
    date?: string;
    content?: Array<{ attachment?: RawAttachment }>;
    context?: { encounter?: Array<{ reference?: string }> };
}

function decodeAttachment(att: RawAttachment | undefined): { text: string; contentType: string; truncated: boolean } | null {
    if (!att?.data) return null;
    const contentType = att.contentType ?? 'text/plain';
    const buf = Buffer.from(att.data, 'base64');
    const text = buf.toString('utf8');
    return { text, contentType, truncated: false };
}

export const definition: ToolDefinition = {
    name: 'get_encounter_note',
    description:
        'Fetches the clinical note attached to an encounter and returns the decoded text. Pass a ' +
        'DocumentReference id obtained from get_recent_encounters. Always issues a single FHIR ' +
        'fetchResource call.',
    input_schema: inputSchema,
};

export const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
    if (!validate(input)) {
        return invalidInput('expected {documentReferenceId: string}');
    }
    const { documentReferenceId } = input as ParsedInput;

    let resource: RawDocumentReference;
    try {
        resource = await ctx.fhir.fetchResource<RawDocumentReference>(
            'DocumentReference',
            documentReferenceId,
            ctx.authToken,
        );
    } catch (err) {
        if (err instanceof NotFoundError) {
            return { status: 'not_found', error: 'document_not_found', data: { documentReferenceId } };
        }
        if (err instanceof UpstreamError) {
            return { status: 'error', error: 'fhir_unavailable' };
        }
        throw err;
    }

    const attachment = resource.content?.[0]?.attachment;
    const decoded = decodeAttachment(attachment);
    if (decoded === null) {
        return {
            status: 'not_found',
            error: 'no_attachment',
            data: { documentReferenceId },
        };
    }

    const typeCoding = resource.type?.coding?.[0];
    const encounterRef = resource.context?.encounter?.[0]?.reference;

    return {
        status: 'ok',
        data: {
            id: resource.id ?? documentReferenceId,
            type: typeCoding
                ? { system: typeCoding.system ?? '', code: typeCoding.code ?? '', display: typeCoding.display }
                : undefined,
            title: attachment?.title,
            date: resource.date,
            encounterRef,
            contentType: decoded.contentType,
            text: decoded.text,
        },
    };
};

export const handler: ToolHandler = { definition, execute };
