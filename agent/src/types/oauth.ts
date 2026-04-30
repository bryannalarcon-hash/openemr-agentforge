/**
 * OAuth token contracts. SystemAuthToken comes from the
 * `client_credentials` grant (used by S10 Pre-warm). UserAuthToken comes
 * from the `authorization_code` grant via SMART launch (used during a
 * clinician's chat turn).
 *
 * @package   AgentForge
 */

import type { PatientId, UserId } from './ids.ts';

export interface UserAuthToken {
  access_token: string;
  refresh_token?: string;
  expires_at: string;
  scopes: string[];
  userId: UserId;
  patientId?: PatientId;
}

export interface SystemAuthToken {
  access_token: string;
  expires_at: string;
  scopes: string[];
}

export interface TokenSource {
  getSystemToken(): Promise<SystemAuthToken>;
  refreshUserToken(token: UserAuthToken): Promise<UserAuthToken>;
}
