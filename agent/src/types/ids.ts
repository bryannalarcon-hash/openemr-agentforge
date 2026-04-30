/**
 * Branded identifier types and parse-don't-validate constructors.
 *
 * Branded primitives prevent argument transposition bugs that PHP/JS type
 * systems cannot otherwise catch (e.g. passing a PatientId where an
 * EncounterId is expected). Construct via the typed factories — never cast.
 *
 * @package   AgentForge
 * @link      https://www.open-emr.org
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU GPL 3
 */

export type PatientId = string & { readonly __brand: 'PatientId' };
export type EncounterId = string & { readonly __brand: 'EncounterId' };
export type AppointmentId = string & { readonly __brand: 'AppointmentId' };
export type PractitionerId = string & { readonly __brand: 'PractitionerId' };
export type UserId = string & { readonly __brand: 'UserId' };
export type SiteId = string & { readonly __brand: 'SiteId' };
export type ConversationId = string & { readonly __brand: 'ConversationId' };

export class InvalidIdError extends TypeError {
  public readonly kind: string;
  public readonly received: unknown;

  constructor(kind: string, received: unknown, reason: string) {
    super(`Invalid ${kind}: ${reason}`);
    this.name = 'InvalidIdError';
    this.kind = kind;
    this.received = received;
  }
}

// Accepts UUID-shaped strings, plus numeric/short opaque IDs (>=1 char,
// <=128 chars, printable ASCII without whitespace). FHIR `id` is defined as
// up to 64 chars `[A-Za-z0-9\-\.]{1,64}`; we widen marginally for OpenEMR's
// integer-style row IDs while still rejecting empty / whitespace input.
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function assertIdString(kind: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new InvalidIdError(kind, value, 'must be a string');
  }
  if (value.length === 0) {
    throw new InvalidIdError(kind, value, 'must not be empty');
  }
  if (!ID_RE.test(value)) {
    throw new InvalidIdError(
      kind,
      value,
      'must match /^[A-Za-z0-9._-]{1,128}$/',
    );
  }
  return value;
}

export function patientId(value: unknown): PatientId {
  return assertIdString('PatientId', value) as PatientId;
}

export function encounterId(value: unknown): EncounterId {
  return assertIdString('EncounterId', value) as EncounterId;
}

export function appointmentId(value: unknown): AppointmentId {
  return assertIdString('AppointmentId', value) as AppointmentId;
}

export function practitionerId(value: unknown): PractitionerId {
  return assertIdString('PractitionerId', value) as PractitionerId;
}

export function userId(value: unknown): UserId {
  return assertIdString('UserId', value) as UserId;
}

export function siteId(value: unknown): SiteId {
  return assertIdString('SiteId', value) as SiteId;
}

export function conversationId(value: unknown): ConversationId {
  return assertIdString('ConversationId', value) as ConversationId;
}
