/**
 * FHIR resource summary projections — the shapes the agent consumes.
 *
 * The agent never sees raw FHIR field names like `valueQuantity.value`. The
 * FHIR Adapter (S3) is responsible for projecting raw FHIR JSON into these
 * summary shapes; every shape carries a `raw` discriminator pointing back
 * at the original resource so citations can pin to a specific version.
 *
 * @package   AgentForge
 */

import type {
  AppointmentId,
  EncounterId,
  PatientId,
  PractitionerId,
} from './ids.ts';

export interface CodedValue {
  system: string;
  code: string;
  display?: string;
}

export interface Quantity {
  value: number;
  unit?: string;
  system?: string;
  code?: string;
}

export interface ResourceMeta {
  versionId?: string;
  lastUpdated?: string;
}

export interface PatientSummary {
  id: PatientId;
  mrn: string;
  name: { family: string; given: string[] };
  dob: string;
  sex: 'male' | 'female' | 'other' | 'unknown';
  primaryProviderId?: PractitionerId;
  raw: { resourceType: 'Patient'; id: string; meta: ResourceMeta };
}

export interface ConditionSummary {
  id: string;
  code: CodedValue;
  display: string;
  onsetDate?: string;
  clinicalStatus: 'active' | 'inactive' | 'resolved' | 'remission';
  raw: { resourceType: 'Condition'; id: string; meta: ResourceMeta };
}

export interface MedicationSummary {
  id: string;
  code: CodedValue;
  display: string;
  status: 'active' | 'completed' | 'stopped' | 'on-hold' | 'entered-in-error';
  dosage?: { text: string; doseQuantity?: Quantity };
  authoredOn?: string;
  prescriberId?: PractitionerId;
  prescriberName?: string;
  raw: { resourceType: 'MedicationRequest'; id: string; meta: ResourceMeta };
}

export interface AllergySummary {
  id: string;
  substance: CodedValue;
  display: string;
  severity?: 'low' | 'high' | 'unable-to-assess';
  reaction?: string;
  raw: { resourceType: 'AllergyIntolerance'; id: string; meta: ResourceMeta };
}

export type ObservationCategory =
  | 'laboratory'
  | 'vital-signs'
  | 'social-history'
  | 'survey'
  | 'imaging'
  | 'other';

export type ObservationAbnormalFlag =
  | 'normal'
  | 'low'
  | 'high'
  | 'critical-low'
  | 'critical-high';

export interface ObservationSummary {
  id: string;
  code: CodedValue;
  display: string;
  category: ObservationCategory;
  value: { quantity?: Quantity; string?: string; codeable?: CodedValue };
  date: string;
  referenceRange?: { low?: Quantity; high?: Quantity; text?: string };
  abnormalFlag?: ObservationAbnormalFlag;
  raw: { resourceType: 'Observation'; id: string; meta: ResourceMeta };
}

export interface EncounterSummary {
  id: EncounterId;
  type: string;
  date: string;
  providerId?: PractitionerId;
  providerName?: string;
  reason?: CodedValue;
  documentReferenceIds?: string[];
  raw: { resourceType: 'Encounter'; id: string; meta: ResourceMeta };
}

export interface AppointmentSummary {
  id: AppointmentId;
  patientId: PatientId;
  practitionerId: PractitionerId;
  start: string;
  status: 'booked' | 'arrived' | 'fulfilled' | 'cancelled' | 'noshow';
  reasonCode?: CodedValue;
  reasonText?: string;
  raw: { resourceType: 'Appointment'; id: string; meta: ResourceMeta };
}

export interface RawBundle {
  resourceType: 'Bundle';
  type: string;
  total?: number;
  entry?: Array<{ resource: unknown }>;
  link?: Array<{ relation: string; url: string }>;
}
