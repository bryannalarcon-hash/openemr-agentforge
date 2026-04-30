/**
 * Public barrel for @agent/fixtures. Re-exports both mocks and a
 * fixture-patient registry that other tests can iterate over.
 *
 * @package   AgentForge
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export * from './mocks/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

export const FIXTURE_PATIENT_IDS = [
  'patient-elena-rivera',
  'patient-marcus-chen',
  'patient-aisha-okafor',
  'patient-david-park',
  'patient-test-empty',
] as const;

export type FixturePatientId = (typeof FIXTURE_PATIENT_IDS)[number];

export const FIXTURE_PATIENTS_DIR: string = join(HERE, 'patients');

export function fixturePatientPath(id: FixturePatientId): string {
  return join(FIXTURE_PATIENTS_DIR, `${id}.json`);
}
