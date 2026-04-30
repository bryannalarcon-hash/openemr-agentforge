/**
 * MockVerifier — configurable per-claim verdicts; defaults to pass: true
 * for every citation. Records calls for assertion. Used by S5 + S9 during
 * parallel build.
 *
 * @package   AgentForge
 */

import type { FinalAnswer } from '../../types/citations.ts';
import type {
  ClaimVerification,
  VerificationContext,
  VerificationResult,
  Verifier,
} from '../../types/verify.ts';

export class MockVerifier implements Verifier {
  public defaultPass = true;
  public readonly calls: Array<{ answer: FinalAnswer }> = [];
  private readonly perCitationVerdicts = new Map<string, boolean>();

  setVerdict(citationKey: string, pass: boolean): void {
    this.perCitationVerdicts.set(citationKey, pass);
  }

  async verify(answer: FinalAnswer, _ctx: VerificationContext): Promise<VerificationResult> {
    void _ctx;
    this.calls.push({ answer });
    const start = Date.now();
    const perClaim: ClaimVerification[] = answer.citations.map((c) => {
      const key = `${c.resourceType}/${c.resourceId}`;
      const pass = this.perCitationVerdicts.get(key) ?? this.defaultPass;
      const result: ClaimVerification = {
        citation: c,
        class: c.field ? 'class-a-direct' : 'class-b-derived',
        pass,
      };
      if (!pass) result.reason = 'mock verdict: fail';
      return result;
    });
    const failures = perClaim.filter((p) => !p.pass);
    return {
      pass: failures.length === 0,
      perClaim,
      failures,
      durationMs: Date.now() - start,
    };
  }

  reset(): void {
    this.calls.length = 0;
    this.perCitationVerdicts.clear();
    this.defaultPass = true;
  }
}
