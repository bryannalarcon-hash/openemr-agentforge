/**
 * MockTokenSource — returns a frozen system token; refreshes user tokens
 * by bumping expires_at by one hour. Used by S3 + S10 during parallel
 * build.
 *
 * @package   AgentForge
 */

import type {
  SystemAuthToken,
  TokenSource,
  UserAuthToken,
} from '../../types/oauth.ts';

const ONE_HOUR_MS = 60 * 60 * 1000;

export class MockTokenSource implements TokenSource {
  public systemTokenValue = 'mock-system-token';
  public systemTokenScopes: string[] = ['system/*.read'];
  public refreshCalls: UserAuthToken[] = [];

  async getSystemToken(): Promise<SystemAuthToken> {
    return {
      access_token: this.systemTokenValue,
      expires_at: new Date(Date.now() + ONE_HOUR_MS).toISOString(),
      scopes: [...this.systemTokenScopes],
    };
  }

  async refreshUserToken(token: UserAuthToken): Promise<UserAuthToken> {
    this.refreshCalls.push(token);
    return {
      ...token,
      access_token: `${token.access_token}-refreshed`,
      expires_at: new Date(Date.now() + ONE_HOUR_MS).toISOString(),
    };
  }

  reset(): void {
    this.refreshCalls.length = 0;
  }
}
