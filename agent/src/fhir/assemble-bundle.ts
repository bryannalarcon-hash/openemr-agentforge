/**
 * assemblePatientBundle — composes the 7 raw FHIR fetches into a single
 * PatientBundle (the §4.3 Layer-1 cache value).
 *
 * Accepts either:
 *   - one combined RawBundle (the shape OpenEmrFhirClient.fetchSummaryBundle
 *     returns), or
 *   - an array of RawBundles (one per resource type, in any order).
 *
 * Populates `meta.sourceVersionIds` with `<ResourceType>/<id>` →
 * `versionId` for every projected resource, so verification can re-fetch
 * the exact server-side version any claim was derived from.
 *
 * Pure: no I/O, deterministic given inputs.
 *
 * @package   AgentForge
 */

import type { RawBundle } from '../types/fhir.ts';
import type { PatientBundle } from '../types/bundle.ts';
import type { SiteId } from '../types/ids.ts';
import { siteId as makeSiteId } from '../types/ids.ts';

import {
  projectAllergyIntolerance,
  projectCondition,
  projectEncounter,
  projectMedicationRequest,
  projectObservation,
  projectPatient,
} from './projections.ts';

export interface AssembleOptions {
  /** Site identifier to stamp onto meta.site. Default: 'default'. */
  readonly site?: SiteId;
  /** Wall-clock for meta.fetchedAt. Default: new Date(). */
  readonly now?: () => Date;
  /** TTL in seconds; default 600 (10 min) per §4.2. */
  readonly ttlSeconds?: number;
}

interface ResourceRef {
  readonly resourceType?: unknown;
  readonly id?: unknown;
  readonly meta?: { readonly versionId?: unknown };
}

function entriesOf(bundles: ReadonlyArray<RawBundle>): Array<{ resource: unknown }> {
  const out: Array<{ resource: unknown }> = [];
  for (const b of bundles) {
    for (const e of b.entry ?? []) {
      out.push(e);
    }
  }
  return out;
}

function recordVersion(map: Map<string, string>, resource: unknown): void {
  if (typeof resource !== 'object' || resource === null) return;
  const r = resource as ResourceRef;
  const rt = typeof r.resourceType === 'string' ? r.resourceType : null;
  const id = typeof r.id === 'string' ? r.id : null;
  if (rt === null || id === null) return;
  const versionId = typeof r.meta?.versionId === 'string' ? r.meta.versionId : null;
  if (versionId !== null) {
    map.set(`${rt}/${id}`, versionId);
  }
}

export function assemblePatientBundle(
  rawBundles: RawBundle | ReadonlyArray<RawBundle>,
  options: AssembleOptions = {},
): PatientBundle {
  const bundles: ReadonlyArray<RawBundle> = Array.isArray(rawBundles)
    ? (rawBundles as ReadonlyArray<RawBundle>)
    : [rawBundles as RawBundle];
  const entries = entriesOf(bundles);

  let patientResource: unknown = null;
  const conditionResources: unknown[] = [];
  const medicationResources: unknown[] = [];
  const allergyResources: unknown[] = [];
  const observationResources: unknown[] = [];
  const encounterResources: unknown[] = [];
  // DocumentReferences are kept as a per-encounter-id index so projectEncounter
  // can attach documentReferenceIds.
  const documentByEncounter: Map<string, string[]> = new Map();
  const sourceVersionIds = new Map<string, string>();

  for (const entry of entries) {
    const resource = entry?.resource;
    if (typeof resource !== 'object' || resource === null) continue;
    const rt = (resource as ResourceRef).resourceType;
    if (typeof rt !== 'string') continue;

    recordVersion(sourceVersionIds, resource);

    switch (rt) {
      case 'Patient':
        if (patientResource === null) patientResource = resource;
        break;
      case 'Condition':
        conditionResources.push(resource);
        break;
      case 'MedicationRequest':
        medicationResources.push(resource);
        break;
      case 'AllergyIntolerance':
        allergyResources.push(resource);
        break;
      case 'Observation':
        observationResources.push(resource);
        break;
      case 'Encounter':
        encounterResources.push(resource);
        break;
      case 'DocumentReference': {
        const docId = typeof (resource as ResourceRef).id === 'string' ? (resource as ResourceRef).id as string : null;
        const ctx = (resource as Record<string, unknown>)['context'];
        const encounterIds: string[] = [];
        if (typeof ctx === 'object' && ctx !== null) {
          const enc = (ctx as Record<string, unknown>)['encounter'];
          const list = Array.isArray(enc) ? enc : enc !== undefined ? [enc] : [];
          for (const ref of list) {
            if (typeof ref !== 'object' || ref === null) continue;
            const refStr = (ref as Record<string, unknown>)['reference'];
            if (typeof refStr !== 'string') continue;
            const slash = refStr.lastIndexOf('/');
            const encId = slash === -1 ? refStr : refStr.slice(slash + 1);
            encounterIds.push(encId);
          }
        }
        if (docId !== null) {
          for (const encId of encounterIds) {
            const existing = documentByEncounter.get(encId);
            if (existing) existing.push(docId);
            else documentByEncounter.set(encId, [docId]);
          }
        }
        break;
      }
      default:
        // Ignore unrecognized resource types — defensive against extras the
        // server may return in a collection bundle (e.g., Practitioner).
        break;
    }
  }

  if (patientResource === null) {
    throw new TypeError('assemblePatientBundle: input bundles contain no Patient resource');
  }

  const patient = projectPatient(patientResource);
  const conditions = conditionResources.map(projectCondition);
  const medications = medicationResources.map(projectMedicationRequest);
  const allergies = allergyResources.map(projectAllergyIntolerance);
  const observations = observationResources.map(projectObservation);
  const encounters = encounterResources.map((r) => {
    const id = typeof (r as ResourceRef).id === 'string' ? (r as ResourceRef).id as string : '';
    const docIds = documentByEncounter.get(id);
    if (docIds && docIds.length > 0) {
      return projectEncounter(r, { documentReferenceIds: docIds });
    }
    return projectEncounter(r);
  });

  const now = (options.now ?? (() => new Date()))();
  const ttlSeconds = options.ttlSeconds ?? 600;
  const ttlExpiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  return {
    patient,
    conditions,
    medications,
    allergies,
    observations,
    encounters,
    meta: {
      fetchedAt: now.toISOString(),
      site: options.site ?? (makeSiteId('default') as SiteId),
      sourceVersionIds: Object.fromEntries(sourceVersionIds.entries()),
      ttlExpiresAt,
    },
  };
}
