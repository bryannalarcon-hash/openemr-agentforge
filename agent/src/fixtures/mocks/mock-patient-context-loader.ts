/**
 * MockPatientContextLoader — projects one of the 5 fixture RawBundles
 * into a PatientBundle. Does NOT consult ACL (per PRD §5: "Returns one of
 * 5 fixture bundles based on patientId. Does NOT invoke ACL.").
 *
 * The actual `projectBundle` projection lives in
 * `src/fhir/project-bundle.ts` so production code can use it without
 * importing `from '../fixtures/mocks/...'` (T4 audit gate). This file
 * re-exports `projectBundle` for back-compat with existing tests, and
 * keeps the small `MockPatientContextLoader` class that wires it up to
 * the canned MockFhirClient.
 *
 * @package   AgentForge
 */

import type { PatientBundle } from '../../types/bundle.ts';
import type { PatientContextLoader } from '../../types/cache.ts';
import { projectBundle as projectBundleImpl } from '../../fhir/project-bundle.ts';
import type {
  PatientId,
  SiteId,
  UserId,
} from '../../types/ids.ts';
import { MockFhirClient } from './mock-fhir-client.ts';

// Back-compat re-export so existing test imports keep working.
export const projectBundle = projectBundleImpl;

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
    return projectBundleImpl(raw, args.site);
  }

  reset(): void {
    this.calls.length = 0;
  }
}
