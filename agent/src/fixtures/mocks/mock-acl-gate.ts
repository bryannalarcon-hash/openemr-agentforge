/**
 * MockAclGate — configurable allow/deny per (token, patientId). Records
 * every canView call so tests can assert ACL was consulted before any
 * cache or FHIR access.
 *
 * @package   AgentForge
 */

import type { AclGate } from '../../types/cache.ts';
import type { PatientId } from '../../types/ids.ts';

export class MockAclGate implements AclGate {
  private readonly denials = new Set<string>();
  public defaultAllow = true;
  public readonly calls: Array<{ token: string; patientId: PatientId; allowed: boolean }> = [];

  deny(token: string, patientId: PatientId): void {
    this.denials.add(`${token}:${patientId}`);
  }

  allow(token: string, patientId: PatientId): void {
    this.denials.delete(`${token}:${patientId}`);
  }

  async canView(userToken: string, patientId: PatientId): Promise<boolean> {
    const key = `${userToken}:${patientId}`;
    const allowed = this.denials.has(key) ? false : this.defaultAllow;
    this.calls.push({ token: userToken, patientId, allowed });
    return allowed;
  }

  reset(): void {
    this.denials.clear();
    this.defaultAllow = true;
    this.calls.length = 0;
  }
}
