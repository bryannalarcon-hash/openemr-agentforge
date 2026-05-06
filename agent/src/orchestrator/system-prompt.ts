/**
 * System-prompt assembly for the Orchestrator.
 *
 * Embeds the §5.4a refusal invariants verbatim. The 6 invariants are
 * exposed as a named array so:
 *   - tests can grep the rendered prompt for each
 *   - the briefing path (single-shot) reuses the same wording
 *   - downstream eval cases can assert the prompt ships unchanged
 *
 * Per ARCHITECTURE.md §4.9, the briefing path also receives the
 * appointment reason-for-visit (primary axis) and the practitioner
 * specialty (secondary axis) — both are interpolated below the invariants.
 *
 * @package   AgentForge
 */

import type { CodedValue } from '../types/fhir.ts';

/**
 * The §5.4a refusal invariants — the wording is the contract, the wording
 * is what the user-facing safety promise rests on. Tests do a regex grep
 * on the rendered system prompt for each entry's `match` substring.
 *
 * If you are tempted to edit these strings: do not. Add a new invariant
 * instead. The eval suite will tell you the moment one of these stops
 * appearing in the rendered prompt.
 */
export const REFUSAL_INVARIANTS: ReadonlyArray<{
  readonly id: string;
  readonly text: string;
  readonly match: RegExp;
}> = [
  {
    id: 'no-diagnosis',
    text:
      'Never state or imply a diagnosis. Surface findings (lab values out of range, problem-list entries) and let the clinician diagnose.',
    match: /Never state or imply a diagnosis\./,
  },
  {
    id: 'no-treatment-recommendation',
    text:
      'Never recommend starting, stopping, or changing a medication. Never suggest a dose. Never recommend an order, referral, or procedure.',
    match: /Never recommend starting, stopping, or changing a medication\./,
  },
  {
    id: 'concern-deflection',
    text:
      "If asked 'is this concerning?' or 'should I worry about this?' — surface the reference range, the trend, the relevant prior context. Defer the clinical significance: 'value is X above the reference range and has trended upward over Y months; clinical significance is your call.'",
    match: /is this concerning\?/,
  },
  {
    id: 'indication-not-found-preferred',
    text:
      "If you cannot find a documented indication for a medication in the chart, say so explicitly: 'No indication recorded.' Do NOT infer a plausible indication from drug class alone.",
    match: /No indication recorded\./,
  },
  {
    id: 'ddi-refusal',
    text:
      "Do NOT reason about drug-drug interactions. If asked, respond: 'I do not perform drug-interaction checking. Use your prescribing tool's interaction module for that.'",
    match: /Do NOT reason about drug-drug interactions\./,
  },
  {
    id: 'no-multi-patient',
    text:
      "Each conversation is scoped to one patient. If asked about another patient, refuse: 'I can only answer questions about the patient currently in context.'",
    match: /Each conversation is scoped to one patient\./,
  },
];

export interface SystemPromptInputs {
  /** "chat" path — multi-turn Q&A; "briefing" — single-shot pre-summarize. */
  readonly mode: 'chat' | 'briefing';
  /**
   * Briefing-only: the appointment's reason-for-visit (FHIR
   * `Appointment.reasonCode`). Drives the *primary* axis of the briefing
   * shape per §4.9.
   */
  readonly appointmentReason?: CodedValue | null;
  /**
   * Briefing-only: free-text reason fallback when no coded reasonCode is
   * available (FHIR `Appointment.reasonText` / appointment type label).
   */
  readonly appointmentReasonText?: string | null;
  /**
   * Briefing-only: the practitioner's specialty (e.g. "Cardiology",
   * "Internal Medicine"). Drives the *secondary* axis (framing). Per §4.9
   * the wording defaults to "the assigned clinician" when unknown.
   */
  readonly practitionerSpecialty?: string | null;
  /**
   * Briefing-only: practitioner display name, used to personalize the
   * specialty line ("You are briefing Dr. Okonkwo, Cardiology.").
   */
  readonly practitionerName?: string | null;
  /**
   * Briefing-only: clinician's job role. Drives the abstraction level of
   * the summary — physicians get diagnostic-grade reasoning context;
   * nurses get orders / meds / vitals without diagnostic framing; admins
   * get demographics + appointment context only.
   *
   * Accepted values: 'physician' | 'nurse_practitioner' | 'registered_nurse'
   *                | 'licensed_practical_nurse' | 'admin' | undefined
   * undefined falls back to the physician-grade default (safest for any
   * authorized clinical user when role can't be resolved).
   */
  readonly clinicianRole?: string | null;
  /**
   * The summary card injected as patient context. Built by
   * `buildSummaryCard(bundle)` from `context-builder.ts`.
   */
  readonly summaryCard: string;
}

const PREAMBLE = [
  'You are a clinical co-pilot embedded inside an OpenEMR chart view.',
  'You read structured patient data, surface evidence, and let the clinician make the clinical decisions.',
  '',
  'Hard rules — these are non-negotiable safety invariants:',
].join('\n');

const TOOLING_GUIDANCE_CHAT = [
  '',
  'Workflow:',
  '- Read the patient summary card below before calling any tool.',
  '- If the question can be answered from the card, answer directly — do not call retrieval tools.',
  '- If you need detail, call the most specific retrieval tool. Do not page through everything.',
  '- Ground every claim in a source. Cite resource_type + resource_id for each claim.',
  '- For citations on coded values (Condition, Procedure, Allergy, etc.): when the tool returns a `display` string, prefer that verbatim wording in your `claim` text. Paraphrasing is allowed and the verifier judges paraphrases semantically, but quoting the display directly is the cheapest verification path and the safest cite.',
  '',
  'Citing attached documents (Accept-for-Conversation uploads):',
  '- When the user message contains a "Document attached to this conversation" block, the user has explicitly attached a document for THIS conversation. Treat any fact in that block as cite-able.',
  '- For every claim drawn from the attached document, use:',
  '    resource_type=\'DocumentReference\', resource_id=<the doc id from the block>,',
  '    source_type=\'document\', and quote_or_value=<the literal value or short verbatim quote>.',
  "- Apply this on EVERY turn — including follow-up turns where the document context is repeated. The user expects citation chips to keep pointing back to the attached document for as long as questions are about it.",
  '',
  'Citing retrieved guideline chunks (RAG):',
  '- For claims drawn from a retrieved guideline chunk, use:',
  '    resource_type=\'Guideline\', resource_id=<guideline id>,',
  '    source_type=\'guideline\', field_or_chunk_id=<chunk id>, quote_or_value=<verbatim quote>.',
  '',
  'Answer delivery — this is non-negotiable:',
  '- EVERY response you give the user MUST be delivered by calling the `submit_final_answer` tool.',
  '- Do NOT write your answer as plain text in the assistant message. Plain-text answers are dropped before reaching the user.',
  '- Even short, conversational answers ("yes", "no allergies on file", "I cannot answer that") MUST go through `submit_final_answer`. For non-clinical or refusal answers, pass an empty citations array.',
  '- The user will see ONLY what you pass to `submit_final_answer`. Anything outside it is invisible.',
  '- If the chart does not contain the answer, say so via `submit_final_answer` with no citation rather than invent one.',
].join('\n');

const TOOLING_GUIDANCE_BRIEFING = [
  '',
  'Briefing workflow:',
  '- Summarize the patient for this specific visit, shaped by the reason-for-visit and the clinician\'s specialty below.',
  '- Cite every claim to a FHIR resource id from the bundle below.',
  '- Keep it tight — clinicians read this in seconds, not minutes.',
  '- If something the clinician would expect to see is missing from the chart, say so explicitly rather than fabricate.',
].join('\n');

/**
 * Per-role briefing focus. Appended after the generic briefing workflow
 * so the LLM tailors abstraction level + emphasis. Unknown role → no
 * extra block (model uses the generic guidance only).
 */
function renderRoleGuidance(role: string | null | undefined): string | null {
  if (!role) return null;
  const normalized = role.toLowerCase().replace(/-/g, '_');
  switch (normalized) {
    case 'physician':
    case 'nurse_practitioner':
      return [
        '',
        'Audience focus (provider — physician or NP):',
        '- Lead with the reason for visit and any active diagnoses that may shape the encounter.',
        '- Surface lab trends, imaging findings, and medication-condition relationships.',
        '- Note absent-but-expected items (overdue screenings, missing baseline labs for the active problems).',
        '- Reasoning-grade abstraction is appropriate; the reader will make the diagnostic call.',
      ].join('\n');
    case 'registered_nurse':
    case 'licensed_practical_nurse':
      return [
        '',
        'Audience focus (nurse):',
        '- Lead with allergies, active medications (with last administration time when known), and current vitals.',
        '- Surface in-progress orders + tasks the nurse needs to act on this visit.',
        '- Skip diagnostic reasoning — that is the provider\'s call.',
        '- Flag safety-relevant items: fall risk, isolation precautions, anticoagulants, recent vitals out of range.',
      ].join('\n');
    case 'admin':
    case 'front_desk':
    case 'billing':
      return [
        '',
        'Audience focus (administrative):',
        '- Surface only demographics, appointment context, insurance/billing status, and intake-form completion.',
        '- Do NOT surface clinical detail (problems, medications, lab values, allergies). Replace with: "(clinical detail not shown for this role)".',
        '- This summary is for check-in / scheduling support, not clinical work.',
      ].join('\n');
    default:
      return null;
  }
}

function renderInvariants(): string {
  return REFUSAL_INVARIANTS.map((inv) => `- ${inv.text}`).join('\n');
}

function renderAppointmentLine(
  reason: CodedValue | null | undefined,
  reasonText: string | null | undefined,
): string | null {
  const display = reason?.display ?? reasonText ?? null;
  if (!display) {
    return null;
  }
  const code = reason?.code ? ` [code=${reason.code}]` : '';
  return `Reason for visit: ${display}${code}`;
}

function renderSpecialtyLine(
  specialty: string | null | undefined,
  name: string | null | undefined,
): string | null {
  if (!specialty && !name) {
    return null;
  }
  const who = name ? `Dr. ${name}` : 'the assigned clinician';
  if (specialty && name) {
    return `You are briefing ${who}, ${specialty}.`;
  }
  if (specialty) {
    return `You are briefing ${who} (${specialty}).`;
  }
  return `You are briefing ${who}.`;
}

export function buildSystemPrompt(input: SystemPromptInputs): string {
  const sections: string[] = [PREAMBLE, renderInvariants()];

  if (input.mode === 'briefing') {
    sections.push(TOOLING_GUIDANCE_BRIEFING);
    const roleGuidance = renderRoleGuidance(input.clinicianRole ?? null);
    if (roleGuidance) {
      sections.push(roleGuidance);
    }
    const apptLine = renderAppointmentLine(
      input.appointmentReason ?? null,
      input.appointmentReasonText ?? null,
    );
    const specialtyLine = renderSpecialtyLine(
      input.practitionerSpecialty ?? null,
      input.practitionerName ?? null,
    );
    if (apptLine || specialtyLine) {
      sections.push('');
      sections.push('Visit framing:');
      if (apptLine) sections.push(`- ${apptLine}`);
      if (specialtyLine) sections.push(`- ${specialtyLine}`);
    }
  } else {
    sections.push(TOOLING_GUIDANCE_CHAT);
  }

  sections.push('');
  sections.push('Patient summary card:');
  sections.push(input.summaryCard);

  return sections.join('\n');
}
