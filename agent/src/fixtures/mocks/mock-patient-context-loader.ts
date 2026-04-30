/**
 * MockPatientContextLoader — projects one of the 5 fixture RawBundles
 * into a PatientBundle. Does NOT consult ACL (per PRD §5: "Returns one of
 * 5 fixture bundles based on patientId. Does NOT invoke ACL.").
 *
 * The projection here is a deliberately small subset of what the real S3
 * Adapter does — just enough to satisfy the type contract so that S5
 * tools can run against fixture data during parallel build.
 *
 * @package   AgentForge
 */

import type { PatientBundle } from '../../types/bundle.ts';
import type { PatientContextLoader } from '../../types/cache.ts';
import { NotFoundError } from '../../types/errors.ts';
import type {
  AllergySummary,
  ConditionSummary,
  EncounterSummary,
  MedicationSummary,
  ObservationCategory,
  ObservationSummary,
  PatientSummary,
  RawBundle,
  ResourceMeta,
} from '../../types/fhir.ts';
import {
  encounterId,
  patientId,
  practitionerId,
  type PatientId,
  type SiteId,
  type UserId,
} from '../../types/ids.ts';
import { MockFhirClient } from './mock-fhir-client.ts';

const DEFAULT_TTL_SECONDS = 600;

interface RawResource {
  resourceType?: string;
  id?: string;
  meta?: ResourceMeta;
  [key: string]: unknown;
}

function asMeta(resource: RawResource): ResourceMeta {
  return resource.meta ?? {};
}

function pickResource<T extends RawResource>(bundle: RawBundle, type: string): T | null {
  for (const e of bundle.entry ?? []) {
    const r = e.resource as T;
    if (r && r.resourceType === type) return r;
  }
  return null;
}

function pickResources<T extends RawResource>(bundle: RawBundle, type: string): T[] {
  const out: T[] = [];
  for (const e of bundle.entry ?? []) {
    const r = e.resource as T;
    if (r && r.resourceType === type) out.push(r);
  }
  return out;
}

function projectPatient(raw: RawResource): PatientSummary {
  const id = patientId(raw.id ?? 'unknown');
  const identifiers = (raw['identifier'] as Array<{ value?: string }> | undefined) ?? [];
  const mrn = identifiers[0]?.value ?? '';
  const names = (raw['name'] as Array<{ family?: string; given?: string[] }> | undefined) ?? [];
  const family = names[0]?.family ?? '';
  const given = names[0]?.given ?? [];
  const sexRaw = raw['gender'];
  const sex: PatientSummary['sex'] =
    sexRaw === 'male' || sexRaw === 'female' || sexRaw === 'other' ? sexRaw : 'unknown';
  const dob = (raw['birthDate'] as string | undefined) ?? '';
  const gp = (raw['generalPractitioner'] as Array<{ reference?: string }> | undefined) ?? [];
  const providerRef = gp[0]?.reference;
  const summary: PatientSummary = {
    id,
    mrn,
    name: { family, given },
    dob,
    sex,
    raw: { resourceType: 'Patient', id: raw.id ?? '', meta: asMeta(raw) },
  };
  if (providerRef) {
    summary.primaryProviderId = practitionerId(providerRef.replace('Practitioner/', ''));
  }
  return summary;
}

function firstCoding(codeable: unknown): { system?: string; code?: string; display?: string } {
  const c = codeable as { coding?: Array<{ system?: string; code?: string; display?: string }>; text?: string } | undefined;
  return c?.coding?.[0] ?? {};
}

function codeableText(codeable: unknown): string {
  const c = codeable as { coding?: Array<{ display?: string }>; text?: string } | undefined;
  return c?.text ?? c?.coding?.[0]?.display ?? '';
}

function projectCondition(raw: RawResource): ConditionSummary {
  const coding = firstCoding(raw['code']);
  const status = firstCoding(raw['clinicalStatus']).code ?? 'active';
  const condition: ConditionSummary = {
    id: raw.id ?? '',
    code: { system: coding.system ?? '', code: coding.code ?? '', display: coding.display },
    display: codeableText(raw['code']),
    clinicalStatus:
      status === 'active' || status === 'inactive' || status === 'resolved' || status === 'remission'
        ? status
        : 'active',
    raw: { resourceType: 'Condition', id: raw.id ?? '', meta: asMeta(raw) },
  };
  const onset = raw['onsetDateTime'];
  if (typeof onset === 'string') condition.onsetDate = onset;
  return condition;
}

function projectMedication(raw: RawResource): MedicationSummary {
  const coding = firstCoding(raw['medicationCodeableConcept']);
  const status = (raw['status'] as MedicationSummary['status']) ?? 'active';
  const dosageList = raw['dosageInstruction'] as Array<{ text?: string; doseAndRate?: Array<{ doseQuantity?: { value: number; unit?: string; code?: string; system?: string } }> }> | undefined;
  const dosage = dosageList?.[0];
  const med: MedicationSummary = {
    id: raw.id ?? '',
    code: { system: coding.system ?? '', code: coding.code ?? '', display: coding.display },
    display: codeableText(raw['medicationCodeableConcept']),
    status,
    raw: { resourceType: 'MedicationRequest', id: raw.id ?? '', meta: asMeta(raw) },
  };
  if (dosage) {
    const quantity = dosage.doseAndRate?.[0]?.doseQuantity;
    med.dosage = quantity
      ? { text: dosage.text ?? '', doseQuantity: quantity }
      : { text: dosage.text ?? '' };
  }
  const authoredOn = raw['authoredOn'];
  if (typeof authoredOn === 'string') med.authoredOn = authoredOn;
  const requester = raw['requester'] as { reference?: string; display?: string } | undefined;
  if (requester?.display) med.prescriberName = requester.display;
  if (requester?.reference) med.prescriberId = practitionerId(requester.reference.replace('Practitioner/', ''));
  return med;
}

function projectAllergy(raw: RawResource): AllergySummary {
  const coding = firstCoding(raw['code']);
  const reactionList = raw['reaction'] as Array<{ manifestation?: Array<{ text?: string }>; severity?: string }> | undefined;
  const reaction = reactionList?.[0];
  const allergy: AllergySummary = {
    id: raw.id ?? '',
    substance: { system: coding.system ?? '', code: coding.code ?? '', display: coding.display },
    display: codeableText(raw['code']),
    raw: { resourceType: 'AllergyIntolerance', id: raw.id ?? '', meta: asMeta(raw) },
  };
  if (reaction?.manifestation?.[0]?.text) allergy.reaction = reaction.manifestation[0].text;
  return allergy;
}

function projectObservation(raw: RawResource): ObservationSummary {
  const coding = firstCoding(raw['code']);
  const categoryList = raw['category'] as Array<{ coding?: Array<{ code?: string }> }> | undefined;
  const categoryCode = categoryList?.[0]?.coding?.[0]?.code ?? 'other';
  const validCategories: ObservationCategory[] = [
    'laboratory',
    'vital-signs',
    'social-history',
    'survey',
    'imaging',
    'other',
  ];
  const category: ObservationCategory = validCategories.includes(categoryCode as ObservationCategory)
    ? (categoryCode as ObservationCategory)
    : 'other';
  const valueQuantity = raw['valueQuantity'] as { value: number; unit?: string; code?: string; system?: string } | undefined;
  const observation: ObservationSummary = {
    id: raw.id ?? '',
    code: { system: coding.system ?? '', code: coding.code ?? '', display: coding.display },
    display: codeableText(raw['code']),
    category,
    value: valueQuantity ? { quantity: valueQuantity } : {},
    date: (raw['effectiveDateTime'] as string | undefined) ?? '',
    raw: { resourceType: 'Observation', id: raw.id ?? '', meta: asMeta(raw) },
  };
  return observation;
}

function projectEncounter(raw: RawResource): EncounterSummary {
  const cls = raw['class'] as { code?: string } | undefined;
  const period = raw['period'] as { start?: string } | undefined;
  const reason = (raw['reasonCode'] as Array<unknown> | undefined)?.[0];
  const encounter: EncounterSummary = {
    id: encounterId(raw.id ?? 'unknown'),
    type: cls?.code ?? 'AMB',
    date: period?.start ?? '',
    raw: { resourceType: 'Encounter', id: raw.id ?? '', meta: asMeta(raw) },
  };
  if (reason) {
    const coding = firstCoding(reason);
    encounter.reason = { system: coding.system ?? '', code: coding.code ?? '', display: coding.display };
  }
  const participants = raw['participant'] as Array<{ individual?: { reference?: string; display?: string } }> | undefined;
  const provider = participants?.[0]?.individual;
  if (provider?.display) encounter.providerName = provider.display;
  if (provider?.reference) {
    encounter.providerId = practitionerId(provider.reference.replace('Practitioner/', ''));
  }
  return encounter;
}

export function projectBundle(rawBundle: RawBundle, site: SiteId): PatientBundle {
  const patientResource = pickResource(rawBundle, 'Patient');
  if (!patientResource) {
    throw new NotFoundError('Bundle is missing a Patient resource');
  }
  const now = new Date();
  const ttl = new Date(now.getTime() + DEFAULT_TTL_SECONDS * 1000);
  const sourceVersionIds: Record<string, string> = {};
  for (const e of rawBundle.entry ?? []) {
    const r = e.resource as RawResource;
    if (r?.resourceType && r.meta?.versionId) {
      sourceVersionIds[`${r.resourceType}/${r.id ?? ''}`] = r.meta.versionId;
    }
  }
  return {
    patient: projectPatient(patientResource),
    conditions: pickResources(rawBundle, 'Condition').map(projectCondition),
    medications: pickResources(rawBundle, 'MedicationRequest').map(projectMedication),
    allergies: pickResources(rawBundle, 'AllergyIntolerance').map(projectAllergy),
    observations: pickResources(rawBundle, 'Observation').map(projectObservation),
    encounters: pickResources(rawBundle, 'Encounter').map(projectEncounter),
    meta: {
      fetchedAt: now.toISOString(),
      site,
      sourceVersionIds,
      ttlExpiresAt: ttl.toISOString(),
    },
  };
}

export class MockPatientContextLoader implements PatientContextLoader {
  private readonly fhir: MockFhirClient;
  public readonly calls: Array<{ patientId: PatientId; site: SiteId; userId: UserId }> = [];

  constructor(fhir: MockFhirClient = new MockFhirClient()) {
    this.fhir = fhir;
  }

  async load(args: {
    site: SiteId;
    userId: UserId;
    userToken: string;
    patientId: PatientId;
  }): Promise<PatientBundle> {
    this.calls.push({ patientId: args.patientId, site: args.site, userId: args.userId });
    const raw = await this.fhir.fetchSummaryBundle(args.patientId, args.userToken);
    return projectBundle(raw, args.site);
  }

  reset(): void {
    this.calls.length = 0;
  }
}
