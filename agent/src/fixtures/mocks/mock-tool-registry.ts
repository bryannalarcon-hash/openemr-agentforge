/**
 * MockToolRegistry — pre-loaded with 8 stub tools that return canned
 * ToolResults derived from the patient bundle in ToolContext. Used by S9
 * during parallel build.
 *
 * @package   AgentForge
 */

import type {
  ToolContext,
  ToolDefinition,
  ToolHandler,
  ToolRegistry,
  ToolResult,
} from '../../types/tools.ts';

function makeStub(name: string, description: string, projection: (ctx: ToolContext) => unknown): ToolHandler {
  return {
    definition: {
      name,
      description,
      input_schema: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
    },
    async execute(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
      return { status: 'ok', data: projection(ctx) };
    },
  };
}

const STUB_TOOLS: ToolHandler[] = [
  makeStub('get_patient_summary', 'Returns patient demographics + chart summary.', (ctx) => ({
    patient: ctx.bundle.patient,
    activeProblemCount: ctx.bundle.conditions.filter((c) => c.clinicalStatus === 'active').length,
    activeMedicationCount: ctx.bundle.medications.filter((m) => m.status === 'active').length,
  })),
  makeStub('get_active_problems', 'Returns active conditions on the problem list.', (ctx) =>
    ctx.bundle.conditions.filter((c) => c.clinicalStatus === 'active'),
  ),
  makeStub('get_active_medications', 'Returns active medication orders.', (ctx) =>
    ctx.bundle.medications.filter((m) => m.status === 'active'),
  ),
  makeStub('get_recent_labs', 'Returns recent laboratory observations.', (ctx) =>
    ctx.bundle.observations.filter((o) => o.category === 'laboratory'),
  ),
  makeStub('get_recent_encounters', 'Returns the most recent encounters.', (ctx) => ctx.bundle.encounters),
  makeStub('get_allergies', 'Returns documented allergies and intolerances.', (ctx) => ctx.bundle.allergies),
  makeStub('get_lab_trend', 'Returns a trend of one lab over time (cold path).', (ctx) =>
    ctx.bundle.observations.filter((o) => o.category === 'laboratory'),
  ),
  makeStub('get_encounter_note', 'Returns an encounter note text (cold path).', () => ({ text: '' })),
];

export class MockToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, ToolHandler>();

  constructor(handlers: ToolHandler[] = STUB_TOOLS) {
    for (const h of handlers) {
      this.tools.set(h.definition.name, h);
    }
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()].map((h) => h.definition);
  }

  get(name: string): ToolHandler | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  register(handler: ToolHandler): void {
    this.tools.set(handler.definition.name, handler);
  }
}
