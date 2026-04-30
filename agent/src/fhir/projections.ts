/**
 * Pure projections from raw FHIR resources to summary shapes (§4.2).
 *
 * Every projection is defensive — missing optional fields collapse to
 * undefined rather than throwing, since real FHIR servers vary widely in
 * which optional fields they populate. Each summary carries a `raw`
 * pointer back to the resource (resourceType + id + meta) so citations can
 * pin to a specific server-side version.
 *
 * No I/O happens here. No fixture lookups. No validation beyond what is
 * required to construct branded ids. These functions are safe to call from
 * inside hot loops.
 *
 * @package   AgentForge
 */

import type {
  AllergySummary,
  AppointmentSummary,
  CodedValue,
  ConditionSummary,
  EncounterSummary,
  MedicationSummary,
  ObservationAbnormalFlag,
  ObservationCategory,
  ObservationSummary,
  PatientSummary,
  Quantity,
  ResourceMeta,
} from '../types/fhir.ts';
import {
  appointmentId,
  encounterId,
  patientId as makePatientId,
  practitionerId as makePractitionerId,
  type AppointmentId,
  type EncounterId,
  type PatientId,
  type PractitionerId,
} from '../types/ids.ts';

// -----------------------------------------------------------------------
// Internal type guards / helpers
// -----------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readMeta(resource: Record<string, unknown>): ResourceMeta {
  const meta = resource['meta'];
  if (!isRecord(meta)) return {};
  const out: ResourceMeta = {};
  const versionId = asString(meta['versionId']);
  if (versionId !== undefined) out.versionId = versionId;
  const lastUpdated = asString(meta['lastUpdated']);
  if (lastUpdated !== undefined) out.lastUpdated = lastUpdated;
  return out;
}

function requireString(value: unknown, field: string, resourceType: string): string {
  const out = asString(value);
  if (out === undefined) {
    throw new TypeError(`Cannot project ${resourceType}: missing required field "${field}"`);
  }
  return out;
}

interface FhirCoding {
  readonly system?: unknown;
  readonly code?: unknown;
  readonly display?: unknown;
}

interface FhirCodeableConcept {
  readonly coding?: ReadonlyArray<FhirCoding>;
  readonly text?: unknown;
}

function readFirstCoding(cc: unknown): CodedValue | undefined {
  if (!isRecord(cc)) return undefined;
  const concept = cc as FhirCodeableConcept;
  const coding = concept.coding;
  if (!Array.isArray(coding) || coding.length === 0) return undefined;
  const first = coding[0];
  if (!isRecord(first)) return undefined;
  const c = first as FhirCoding;
  const code = asString(c.code);
  if (code === undefined) return undefined;
  const out: CodedValue = {
    system: asString(c.system) ?? '',
    code,
  };
  const display = asString(c.display);
  if (display !== undefined) {
    return { ...out, display };
  }
  return out;
}

function readCodedFallback(cc: unknown, fallbackCode: string): CodedValue {
  const coded = readFirstCoding(cc);
  if (coded !== undefined) return coded;
  return { system: '', code: fallbackCode };
}

function readDisplay(cc: unknown): string | undefined {
  if (!isRecord(cc)) return undefined;
  const text = asString((cc as FhirCodeableConcept).text);
  if (text !== undefined) return text;
  const coded = readFirstCoding(cc);
  return coded?.display;
}

interface FhirQuantity {
  readonly value?: unknown;
  readonly unit?: unknown;
  readonly system?: unknown;
  readonly code?: unknown;
}

function readQuantity(value: unknown): Quantity | undefined {
  if (!isRecord(value)) return undefined;
  const q = value as FhirQuantity;
  const num = asNumber(q.value);
  if (num === undefined) return undefined;
  const out: Quantity = { value: num };
  const unit = asString(q.unit);
  if (unit !== undefined) out.unit = unit;
  const system = asString(q.system);
  if (system !== undefined) out.system = system;
  const code = asString(q.code);
  if (code !== undefined) out.code = code;
  return out;
}

/** Returns the id portion of a `ResourceType/id` reference. */
function readReferenceId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const ref = asString(value['reference']);
  if (ref === undefined) return undefined;
  const slash = ref.lastIndexOf('/');
  return slash === -1 ? ref : ref.slice(slash + 1);
}

function readReferenceDisplay(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return asString(value['display']);
}

// -----------------------------------------------------------------------
// Projections
// -----------------------------------------------------------------------

interface FhirPatient {
  readonly resourceType: 'Patient';
  readonly id: string;
  readonly identifier?: ReadonlyArray<Record<string, unknown>>;
  readonly name?: ReadonlyArray<Record<string, unknown>>;
  readonly birthDate?: string;
  readonly gender?: string;
  readonly generalPractitioner?: ReadonlyArray<Record<string, unknown>>;
}

const PATIENT_GENDERS: ReadonlySet<string> = new Set(['male', 'female', 'other', 'unknown']);

export function projectPatient(raw: unknown): PatientSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'Patient') {
    throw new TypeError('projectPatient: input is not a Patient resource');
  }
  const id = requireString(raw['id'], 'id', 'Patient');
  const meta = readMeta(raw);
  const patient = raw as unknown as FhirPatient;

  // MRN: pick the identifier whose system mentions "mrn", else first.
  let mrn = '';
  const identifiers = patient.identifier;
  if (Array.isArray(identifiers) && identifiers.length > 0) {
    const preferred = identifiers.find((i) =>
      typeof asString((i as Record<string, unknown>)['system']) === 'string' &&
      ((i as Record<string, unknown>)['system'] as string).toLowerCase().includes('mrn'),
    );
    const target = preferred ?? identifiers[0];
    if (target !== undefined) {
      mrn = asString((target as Record<string, unknown>)['value']) ?? '';
    }
  }

  // Name: take first official-or-only name entry.
  let family = '';
  let given: string[] = [];
  const names = patient.name;
  if (Array.isArray(names) && names.length > 0) {
    const n = names[0] as Record<string, unknown>;
    family = asString(n['family']) ?? '';
    const g = n['given'];
    if (Array.isArray(g)) {
      given = g.filter((x): x is string => typeof x === 'string');
    }
  }

  const dob = asString(patient.birthDate) ?? '';

  const rawGender = asString(patient.gender) ?? 'unknown';
  const sex: PatientSummary['sex'] = PATIENT_GENDERS.has(rawGender)
    ? (rawGender as PatientSummary['sex'])
    : 'unknown';

  const summary: PatientSummary = {
    id: makePatientId(id) as PatientId,
    mrn,
    name: { family, given },
    dob,
    sex,
    raw: { resourceType: 'Patient', id, meta },
  };

  const gp = patient.generalPractitioner;
  if (Array.isArray(gp) && gp.length > 0) {
    const refId = readReferenceId(gp[0]);
    if (refId !== undefined) {
      return {
        ...summary,
        primaryProviderId: makePractitionerId(refId) as PractitionerId,
      };
    }
  }
  return summary;
}

interface FhirCondition {
  readonly resourceType: 'Condition';
  readonly id: string;
  readonly code?: unknown;
  readonly clinicalStatus?: unknown;
  readonly onsetDateTime?: string;
  readonly recordedDate?: string;
}

const CONDITION_CLINICAL_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'inactive',
  'resolved',
  'remission',
]);

export function projectCondition(raw: unknown): ConditionSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'Condition') {
    throw new TypeError('projectCondition: input is not a Condition resource');
  }
  const id = requireString(raw['id'], 'id', 'Condition');
  const meta = readMeta(raw);
  const cond = raw as unknown as FhirCondition;

  const code = readCodedFallback(cond.code, 'unknown');
  const display = readDisplay(cond.code) ?? code.display ?? code.code;

  const statusCoding = readFirstCoding(cond.clinicalStatus);
  const statusCode = statusCoding?.code ?? 'active';
  const status: ConditionSummary['clinicalStatus'] = CONDITION_CLINICAL_STATUSES.has(statusCode)
    ? (statusCode as ConditionSummary['clinicalStatus'])
    : 'active';

  const summary: ConditionSummary = {
    id,
    code,
    display,
    clinicalStatus: status,
    raw: { resourceType: 'Condition', id, meta },
  };

  const onset = asString(cond.onsetDateTime) ?? asString(cond.recordedDate);
  if (onset !== undefined) {
    return { ...summary, onsetDate: onset };
  }
  return summary;
}

interface FhirMedicationRequest {
  readonly resourceType: 'MedicationRequest';
  readonly id: string;
  readonly status?: string;
  readonly medicationCodeableConcept?: unknown;
  readonly authoredOn?: string;
  readonly requester?: unknown;
  readonly dosageInstruction?: ReadonlyArray<Record<string, unknown>>;
}

const MEDICATION_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'completed',
  'stopped',
  'on-hold',
  'entered-in-error',
]);

export function projectMedicationRequest(raw: unknown): MedicationSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'MedicationRequest') {
    throw new TypeError('projectMedicationRequest: input is not a MedicationRequest resource');
  }
  const id = requireString(raw['id'], 'id', 'MedicationRequest');
  const meta = readMeta(raw);
  const med = raw as unknown as FhirMedicationRequest;

  const code = readCodedFallback(med.medicationCodeableConcept, 'unknown');
  const display = readDisplay(med.medicationCodeableConcept) ?? code.display ?? code.code;

  const rawStatus = asString(med.status) ?? 'active';
  const status: MedicationSummary['status'] = MEDICATION_STATUSES.has(rawStatus)
    ? (rawStatus as MedicationSummary['status'])
    : 'active';

  const summary: MedicationSummary = {
    id,
    code,
    display,
    status,
    raw: { resourceType: 'MedicationRequest', id, meta },
  };

  const dosage = Array.isArray(med.dosageInstruction) ? med.dosageInstruction[0] : undefined;
  if (dosage !== undefined && isRecord(dosage)) {
    const text = asString(dosage['text']);
    const doseAndRate = dosage['doseAndRate'];
    let doseQuantity: Quantity | undefined;
    if (Array.isArray(doseAndRate) && doseAndRate.length > 0) {
      const first = doseAndRate[0];
      if (isRecord(first)) {
        doseQuantity = readQuantity(first['doseQuantity']);
      }
    }
    if (text !== undefined || doseQuantity !== undefined) {
      const dosageBlock: NonNullable<MedicationSummary['dosage']> = { text: text ?? '' };
      if (doseQuantity !== undefined) {
        dosageBlock.doseQuantity = doseQuantity;
      }
      Object.assign(summary, { dosage: dosageBlock });
    }
  }

  const authored = asString(med.authoredOn);
  if (authored !== undefined) {
    Object.assign(summary, { authoredOn: authored });
  }

  const prescriberId = readReferenceId(med.requester);
  if (prescriberId !== undefined) {
    Object.assign(summary, {
      prescriberId: makePractitionerId(prescriberId) as PractitionerId,
    });
  }
  const prescriberName = readReferenceDisplay(med.requester);
  if (prescriberName !== undefined) {
    Object.assign(summary, { prescriberName });
  }

  return summary;
}

interface FhirAllergy {
  readonly resourceType: 'AllergyIntolerance';
  readonly id: string;
  readonly code?: unknown;
  readonly criticality?: string;
  readonly reaction?: ReadonlyArray<Record<string, unknown>>;
}

const ALLERGY_SEVERITIES: ReadonlySet<string> = new Set(['low', 'high', 'unable-to-assess']);

function mapReactionSeverity(value: string): AllergySummary['severity'] | undefined {
  switch (value) {
    case 'mild':
      return 'low';
    case 'moderate':
      return 'low';
    case 'severe':
      return 'high';
    default:
      return undefined;
  }
}

export function projectAllergyIntolerance(raw: unknown): AllergySummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'AllergyIntolerance') {
    throw new TypeError('projectAllergyIntolerance: input is not an AllergyIntolerance resource');
  }
  const id = requireString(raw['id'], 'id', 'AllergyIntolerance');
  const meta = readMeta(raw);
  const allergy = raw as unknown as FhirAllergy;

  const substance = readCodedFallback(allergy.code, 'unknown');
  const display = readDisplay(allergy.code) ?? substance.display ?? substance.code;

  const summary: AllergySummary = {
    id,
    substance,
    display,
    raw: { resourceType: 'AllergyIntolerance', id, meta },
  };

  let severity: AllergySummary['severity'] | undefined;
  const criticality = asString(allergy.criticality);
  if (criticality !== undefined && ALLERGY_SEVERITIES.has(criticality)) {
    severity = criticality as AllergySummary['severity'];
  } else if (Array.isArray(allergy.reaction) && allergy.reaction.length > 0) {
    const first = allergy.reaction[0];
    if (isRecord(first)) {
      const reactionSeverity = asString(first['severity']);
      if (reactionSeverity !== undefined) {
        severity = mapReactionSeverity(reactionSeverity);
      }
    }
  }
  if (severity !== undefined) {
    Object.assign(summary, { severity });
  }

  // Pull the first manifestation text as the reaction description.
  if (Array.isArray(allergy.reaction) && allergy.reaction.length > 0) {
    const first = allergy.reaction[0];
    if (isRecord(first)) {
      const manifestations = first['manifestation'];
      if (Array.isArray(manifestations) && manifestations.length > 0) {
        const m = manifestations[0];
        if (isRecord(m)) {
          const text = asString(m['text']) ?? readFirstCoding(m)?.display;
          if (text !== undefined) {
            Object.assign(summary, { reaction: text });
          }
        }
      }
    }
  }

  return summary;
}

interface FhirObservation {
  readonly resourceType: 'Observation';
  readonly id: string;
  readonly status?: string;
  readonly code?: unknown;
  readonly category?: ReadonlyArray<unknown>;
  readonly subject?: unknown;
  readonly effectiveDateTime?: string;
  readonly issued?: string;
  readonly valueQuantity?: unknown;
  readonly valueString?: string;
  readonly valueCodeableConcept?: unknown;
  readonly referenceRange?: ReadonlyArray<Record<string, unknown>>;
  readonly interpretation?: ReadonlyArray<unknown>;
}

const OBSERVATION_CATEGORIES: ReadonlySet<ObservationCategory> = new Set<ObservationCategory>([
  'laboratory',
  'vital-signs',
  'social-history',
  'survey',
  'imaging',
  'other',
]);

function mapInterpretationCode(code: string): ObservationAbnormalFlag | undefined {
  switch (code) {
    case 'N':
      return 'normal';
    case 'L':
      return 'low';
    case 'H':
      return 'high';
    case 'LL':
      return 'critical-low';
    case 'HH':
      return 'critical-high';
    default:
      return undefined;
  }
}

export function projectObservation(raw: unknown): ObservationSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'Observation') {
    throw new TypeError('projectObservation: input is not an Observation resource');
  }
  const id = requireString(raw['id'], 'id', 'Observation');
  const meta = readMeta(raw);
  const obs = raw as unknown as FhirObservation;

  const code = readCodedFallback(obs.code, 'unknown');
  const display = readDisplay(obs.code) ?? code.display ?? code.code;

  let category: ObservationCategory = 'other';
  if (Array.isArray(obs.category) && obs.category.length > 0) {
    const c = readFirstCoding(obs.category[0]);
    if (c && OBSERVATION_CATEGORIES.has(c.code as ObservationCategory)) {
      category = c.code as ObservationCategory;
    }
  }

  const value: ObservationSummary['value'] = {};
  const quantity = readQuantity(obs.valueQuantity);
  if (quantity !== undefined) value.quantity = quantity;
  const valueString = asString(obs.valueString);
  if (valueString !== undefined) value.string = valueString;
  const valueCoded = readFirstCoding(obs.valueCodeableConcept);
  if (valueCoded !== undefined) value.codeable = valueCoded;

  const date = asString(obs.effectiveDateTime) ?? asString(obs.issued) ?? '';

  const summary: ObservationSummary = {
    id,
    code,
    display,
    category,
    value,
    date,
    raw: { resourceType: 'Observation', id, meta },
  };

  if (Array.isArray(obs.referenceRange) && obs.referenceRange.length > 0) {
    const range = obs.referenceRange[0];
    if (isRecord(range)) {
      const block: NonNullable<ObservationSummary['referenceRange']> = {};
      const low = readQuantity(range['low']);
      if (low !== undefined) block.low = low;
      const high = readQuantity(range['high']);
      if (high !== undefined) block.high = high;
      const text = asString(range['text']);
      if (text !== undefined) block.text = text;
      if (Object.keys(block).length > 0) {
        Object.assign(summary, { referenceRange: block });
      }
    }
  }

  if (Array.isArray(obs.interpretation) && obs.interpretation.length > 0) {
    const c = readFirstCoding(obs.interpretation[0]);
    if (c) {
      const flag = mapInterpretationCode(c.code);
      if (flag !== undefined) {
        Object.assign(summary, { abnormalFlag: flag });
      }
    }
  }

  return summary;
}

interface FhirEncounter {
  readonly resourceType: 'Encounter';
  readonly id: string;
  readonly type?: ReadonlyArray<unknown>;
  readonly class?: unknown;
  readonly period?: { start?: unknown; end?: unknown };
  readonly participant?: ReadonlyArray<Record<string, unknown>>;
  readonly reasonCode?: ReadonlyArray<unknown>;
}

export function projectEncounter(
  raw: unknown,
  options?: { documentReferenceIds?: ReadonlyArray<string> },
): EncounterSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'Encounter') {
    throw new TypeError('projectEncounter: input is not an Encounter resource');
  }
  const id = requireString(raw['id'], 'id', 'Encounter');
  const meta = readMeta(raw);
  const enc = raw as unknown as FhirEncounter;

  let type = 'unknown';
  if (Array.isArray(enc.type) && enc.type.length > 0) {
    type = readDisplay(enc.type[0]) ?? readFirstCoding(enc.type[0])?.code ?? 'unknown';
  } else if (enc.class !== undefined) {
    const cls = readFirstCoding({ coding: [enc.class] }) ?? readFirstCoding(enc.class);
    type = cls?.display ?? cls?.code ?? 'unknown';
  }

  const date = asString(enc.period?.start) ?? '';

  const summary: EncounterSummary = {
    id: encounterId(id) as EncounterId,
    type,
    date,
    raw: { resourceType: 'Encounter', id, meta },
  };

  // Participant: first practitioner reference wins.
  if (Array.isArray(enc.participant) && enc.participant.length > 0) {
    for (const p of enc.participant) {
      const individual = isRecord(p) ? p['individual'] : undefined;
      const refId = readReferenceId(individual);
      if (refId !== undefined) {
        Object.assign(summary, {
          providerId: makePractitionerId(refId) as PractitionerId,
        });
        const display = readReferenceDisplay(individual);
        if (display !== undefined) {
          Object.assign(summary, { providerName: display });
        }
        break;
      }
    }
  }

  if (Array.isArray(enc.reasonCode) && enc.reasonCode.length > 0) {
    const reason = readFirstCoding(enc.reasonCode[0]);
    if (reason !== undefined) {
      Object.assign(summary, { reason });
    }
  }

  if (options?.documentReferenceIds && options.documentReferenceIds.length > 0) {
    Object.assign(summary, { documentReferenceIds: [...options.documentReferenceIds] });
  }

  return summary;
}

interface FhirAppointment {
  readonly resourceType: 'Appointment';
  readonly id: string;
  readonly status?: string;
  readonly start?: string;
  readonly participant?: ReadonlyArray<Record<string, unknown>>;
  readonly reasonCode?: ReadonlyArray<unknown>;
}

const APPOINTMENT_STATUSES: ReadonlySet<AppointmentSummary['status']> =
  new Set<AppointmentSummary['status']>(['booked', 'arrived', 'fulfilled', 'cancelled', 'noshow']);

export function projectAppointment(raw: unknown): AppointmentSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'Appointment') {
    throw new TypeError('projectAppointment: input is not an Appointment resource');
  }
  const id = requireString(raw['id'], 'id', 'Appointment');
  const meta = readMeta(raw);
  const appt = raw as unknown as FhirAppointment;

  // Status: default to booked when missing/unknown — Appointment.status is
  // required by the FHIR spec, but defensive code defends.
  const rawStatus = asString(appt.status) ?? 'booked';
  const status: AppointmentSummary['status'] = APPOINTMENT_STATUSES.has(
    rawStatus as AppointmentSummary['status'],
  )
    ? (rawStatus as AppointmentSummary['status'])
    : 'booked';

  // Participants: pick first Patient and first Practitioner refs.
  let patientIdValue = '';
  let practitionerIdValue = '';
  if (Array.isArray(appt.participant)) {
    for (const part of appt.participant) {
      const actor = isRecord(part) ? part['actor'] : undefined;
      const ref = isRecord(actor) ? asString(actor['reference']) : undefined;
      if (ref === undefined) continue;
      const refId = readReferenceId(actor) ?? '';
      if (ref.startsWith('Patient/') && patientIdValue === '') {
        patientIdValue = refId;
      } else if (ref.startsWith('Practitioner/') && practitionerIdValue === '') {
        practitionerIdValue = refId;
      }
    }
  }

  const summary: AppointmentSummary = {
    id: appointmentId(id) as AppointmentId,
    patientId: makePatientId(patientIdValue || 'unknown') as PatientId,
    practitionerId: makePractitionerId(practitionerIdValue || 'unknown') as PractitionerId,
    start: asString(appt.start) ?? '',
    status,
    raw: { resourceType: 'Appointment', id, meta },
  };

  if (Array.isArray(appt.reasonCode) && appt.reasonCode.length > 0) {
    const coded = readFirstCoding(appt.reasonCode[0]);
    if (coded !== undefined) {
      Object.assign(summary, { reasonCode: coded });
    }
    const text = readDisplay(appt.reasonCode[0]);
    if (text !== undefined) {
      Object.assign(summary, { reasonText: text });
    }
  }

  return summary;
}

/**
 * DocumentReference summary — projected even though the type module does not
 * export a dedicated shape for it, because S3 owns DocumentReference fetches
 * (the 7th call) and S5's `get_encounter_note` tool consumes the projection.
 */
export interface DocumentReferenceSummary {
  readonly id: string;
  readonly description?: string;
  readonly type?: CodedValue;
  readonly date?: string;
  readonly contentTypes: ReadonlyArray<string>;
  readonly raw: { resourceType: 'DocumentReference'; id: string; meta: ResourceMeta };
}

interface FhirDocumentReference {
  readonly resourceType: 'DocumentReference';
  readonly id: string;
  readonly description?: string;
  readonly type?: unknown;
  readonly date?: string;
  readonly content?: ReadonlyArray<Record<string, unknown>>;
}

export function projectDocumentReference(raw: unknown): DocumentReferenceSummary {
  if (!isRecord(raw) || raw['resourceType'] !== 'DocumentReference') {
    throw new TypeError('projectDocumentReference: input is not a DocumentReference resource');
  }
  const id = requireString(raw['id'], 'id', 'DocumentReference');
  const meta = readMeta(raw);
  const doc = raw as unknown as FhirDocumentReference;

  const contentTypes: string[] = [];
  if (Array.isArray(doc.content)) {
    for (const c of doc.content) {
      if (!isRecord(c)) continue;
      const attachment = c['attachment'];
      if (!isRecord(attachment)) continue;
      const ct = asString(attachment['contentType']);
      if (ct !== undefined) contentTypes.push(ct);
    }
  }

  const summary: DocumentReferenceSummary = {
    id,
    contentTypes,
    raw: { resourceType: 'DocumentReference', id, meta },
  };

  const description = asString(doc.description);
  if (description !== undefined) {
    Object.assign(summary, { description });
  }
  const type = readFirstCoding(doc.type);
  if (type !== undefined) {
    Object.assign(summary, { type });
  }
  const date = asString(doc.date);
  if (date !== undefined) {
    Object.assign(summary, { date });
  }

  return summary;
}
