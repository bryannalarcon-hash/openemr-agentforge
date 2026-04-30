/**
 * MockFhirClient — returns canned RawBundles from src/fixtures/patients/*.json
 * for the 5 reference fixture patients. Parametrizable to throw network
 * errors, return 401 (UpstreamError), or return malformed JSON. Used by
 * S4, S5, S6, S9, S10 during parallel build.
 *
 * @package   AgentForge
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FhirClient } from '../../types/fhir-client.ts';
import type { RawBundle } from '../../types/fhir.ts';
import type { PatientId } from '../../types/ids.ts';
import { NotFoundError, UpstreamError } from '../../types/errors.ts';

export type MockFhirFailureMode = 'none' | 'network' | 'unauthorized' | 'malformed';

export interface MockFhirClientOptions {
  failureMode?: MockFhirFailureMode;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(HERE, '..', 'patients');

const FIXTURE_FILES: Record<string, string> = {
  'patient-elena-rivera': 'patient-elena-rivera.json',
  'patient-marcus-chen': 'patient-marcus-chen.json',
  'patient-aisha-okafor': 'patient-aisha-okafor.json',
  'patient-david-park': 'patient-david-park.json',
  'patient-test-empty': 'patient-test-empty.json',
};

function loadBundle(patientId: string): RawBundle {
  const filename = FIXTURE_FILES[patientId];
  if (!filename) {
    throw new NotFoundError(`No fixture bundle for patient ${patientId}`);
  }
  const raw = readFileSync(join(FIXTURE_DIR, filename), 'utf8');
  return JSON.parse(raw) as RawBundle;
}

export class MockFhirClient implements FhirClient {
  public failureMode: MockFhirFailureMode;
  public readonly calls: Array<{ method: string; args: unknown[] }> = [];

  constructor(options: MockFhirClientOptions = {}) {
    this.failureMode = options.failureMode ?? 'none';
  }

  private maybeFail(): void {
    switch (this.failureMode) {
      case 'network':
        throw new UpstreamError('mock network error');
      case 'unauthorized':
        throw new UpstreamError('mock 401 unauthorized');
      case 'malformed':
        throw new UpstreamError('mock malformed JSON response');
      case 'none':
        return;
    }
  }

  async fetchSummaryBundle(patientId: PatientId, token: string): Promise<RawBundle> {
    this.calls.push({ method: 'fetchSummaryBundle', args: [patientId, token] });
    this.maybeFail();
    return loadBundle(patientId);
  }

  async fetchResource<T = unknown>(resourceType: string, id: string, token: string): Promise<T> {
    this.calls.push({ method: 'fetchResource', args: [resourceType, id, token] });
    this.maybeFail();
    // Walk the fixtures looking for a matching (resourceType, id).
    for (const filename of Object.values(FIXTURE_FILES)) {
      const bundle = JSON.parse(readFileSync(join(FIXTURE_DIR, filename), 'utf8')) as RawBundle;
      for (const entry of bundle.entry ?? []) {
        const resource = entry.resource as { resourceType?: string; id?: string } | null;
        if (resource && resource.resourceType === resourceType && resource.id === id) {
          return resource as T;
        }
      }
    }
    throw new NotFoundError(`No fixture resource ${resourceType}/${id}`);
  }

  async search<T = unknown>(
    resourceType: string,
    params: Record<string, string>,
    token: string,
  ): Promise<RawBundle> {
    this.calls.push({ method: 'search', args: [resourceType, params, token] });
    this.maybeFail();
    void token;
    void resourceType;
    void params;
    // Return an empty searchset bundle; specific tests can monkey-patch
    // this method when they need richer behavior.
    return { resourceType: 'Bundle', type: 'searchset', total: 0, entry: [] };
  }

  reset(): void {
    this.calls.length = 0;
    this.failureMode = 'none';
  }

  static knownPatientIds(): string[] {
    return Object.keys(FIXTURE_FILES);
  }
}
