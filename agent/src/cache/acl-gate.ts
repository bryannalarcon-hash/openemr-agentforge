/**
 * AclGate — read-time authorization check (PRD §4.5, ARCHITECTURE §2.2.2).
 *
 * The gate calls OpenEMR's existing FHIR `Patient/{id}` endpoint with the
 * caller's user token. A 200 response means OpenEMR's `AclMain` already
 * approved the read; 403 / 404 means the user cannot view the patient and
 * we must not serve any cached entry.
 *
 * Construction takes a `resolver` callable so tests can substitute the
 * HTTP behaviour without spinning up a real OpenEMR. The default resolver
 * uses `globalThis.fetch` (Node 20+) against `ACL_FHIR_BASE` from env.
 *
 * @package   AgentForge
 */

import type { AclGate } from '../types/cache.ts';
import type { PatientId } from '../types/ids.ts';

/** Outcome of an ACL probe. `'denied'` covers any 4xx the FHIR server returns. */
export type AclProbeOutcome = 'allowed' | 'denied' | 'error';

export interface AclProbeResult {
  outcome: AclProbeOutcome;
  status: number;
  /** Optional hint for logs; never surfaced to end users. */
  detail?: string;
}

/**
 * Pluggable HTTP probe. A resolver returns a deterministic outcome for a
 * (token, patientId) pair. The production resolver is `httpAclResolver`
 * below; tests use an in-memory map.
 */
export type AclResolver = (
  userToken: string,
  patientId: PatientId,
) => Promise<AclProbeResult>;

export interface FhirAclGateOptions {
  /** Override resolver. Defaults to `httpAclResolver(fhirBase)`. */
  resolver?: AclResolver;
  /** FHIR base URL. Defaults to `ACL_FHIR_BASE` env var. */
  fhirBase?: string;
}

/**
 * "Trust the upstream session" resolver.
 *
 * For deployments where identity is established via HMAC JWT (PHP
 * server-side mints the token because the user is logged into
 * OpenEMR's PHP session), the bearer token is NOT a real OpenEMR FHIR
 * token. Calling httpAclResolver against `/Patient/{id}` would 401
 * because OpenEMR doesn't recognize the HMAC bearer.
 *
 * Use this resolver when:
 *   - The agent is gated by an HMAC validator (AGENT_HMAC_SECRET set), AND
 *   - The deployment trusts that any user in OpenEMR's session has
 *     access to all patients in the seed (single-tenant clinic).
 *
 * For multi-tenant or strict need-to-know access, write a custom
 * resolver that uses the agent's system token + a DB lookup against
 * users_facility / patient_data assignments.
 */
export function trustingAclResolver(): AclResolver {
  return async (_userToken, _patientId) => ({ outcome: 'allowed', status: 200 });
}

/** Default fetch-based resolver. Hits `GET {base}/Patient/{id}`. */
export function httpAclResolver(fhirBase: string): AclResolver {
  const base = fhirBase.replace(/\/$/, '');
  return async (userToken, patientId) => {
    const url = `${base}/Patient/${encodeURIComponent(patientId)}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${userToken}`,
          Accept: 'application/fhir+json',
        },
      });
    } catch (cause) {
      return {
        outcome: 'error',
        status: 0,
        detail: cause instanceof Error ? cause.message : String(cause),
      };
    }

    if (response.status === 200) {
      return { outcome: 'allowed', status: 200 };
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      return { outcome: 'denied', status: response.status };
    }
    return { outcome: 'error', status: response.status };
  };
}

export class FhirAclGate implements AclGate {
  private readonly resolver: AclResolver;

  constructor(options: FhirAclGateOptions = {}) {
    if (options.resolver) {
      this.resolver = options.resolver;
    } else {
      const base = options.fhirBase ?? process.env['ACL_FHIR_BASE'];
      if (!base) {
        throw new Error(
          'FhirAclGate requires either an explicit resolver or ACL_FHIR_BASE env var',
        );
      }
      this.resolver = httpAclResolver(base);
    }
  }

  async canView(userToken: string, patientId: PatientId): Promise<boolean> {
    const result = await this.resolver(userToken, patientId);
    // Treat upstream `error` outcomes as denials. HIPAA fail-closed: if we
    // can't confirm authorization, do not serve PHI.
    return result.outcome === 'allowed';
  }
}
