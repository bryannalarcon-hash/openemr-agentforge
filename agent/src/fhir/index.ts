/**
 * Public barrel for the S3 FHIR Adapter. Surfaces the FhirClient + TokenSource
 * implementations and the assemblePatientBundle composer.
 *
 * @package   AgentForge
 */

export { ReadOnlyFhirHttpClient, type FhirHttpClientOptions } from './http.ts';
export type { FhirHttpClient } from './http.ts';
export { OAuthTokenSource, type OAuthTokenSourceOptions } from './oauth.ts';
export {
  projectPatient,
  projectCondition,
  projectMedicationRequest,
  projectAllergyIntolerance,
  projectObservation,
  projectEncounter,
  projectAppointment,
  projectDocumentReference,
  type DocumentReferenceSummary,
} from './projections.ts';
export { OpenEmrFhirClient, type OpenEmrFhirClientOptions } from './client.ts';
export { assemblePatientBundle } from './assemble-bundle.ts';
