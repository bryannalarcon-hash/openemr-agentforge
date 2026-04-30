/**
 * S10 batcher — bounded-concurrency runner for the rolling tick.
 *
 * Per ARCHITECTURE.md §4.8 / PRD §6 S10 #3: at most `BATCH_SIZE` candidates
 * may be in flight at once; over-budget items wait for the *next* tick (the
 * worker's outer loop picks them up — the batcher does not loop until
 * drained). This keeps each tick's wall-clock bounded so the 30-second
 * cadence is preserved under load.
 *
 * The implementation maps over the first `batchSize` items with
 * `Promise.allSettled` so a per-candidate throw never aborts the batch
 * (PRD §6 S10 #5 — errors counted but don't abort the tick).
 *
 * @package   AgentForge
 */

/**
 * Cap on concurrent FHIR/LLM calls in flight per ARCHITECTURE §4.8.
 */
export const BATCH_SIZE = 5;

export interface BatchOutcome<T, R> {
  readonly item: T;
  readonly status: 'fulfilled' | 'rejected';
  readonly value?: R;
  readonly reason?: unknown;
}

export interface RunBatchResult<T, R> {
  readonly processed: ReadonlyArray<BatchOutcome<T, R>>;
  /**
   * Items not picked up because they exceeded `batchSize`. The worker's
   * outer loop is responsible for re-queueing them on the next tick.
   */
  readonly deferred: ReadonlyArray<T>;
}

/**
 * Run `fn` over up to `batchSize` items in parallel. Items past the cap
 * are returned in `deferred` for the caller's next call — the batcher
 * does NOT recursively drain. Errors do not abort the batch.
 */
export async function runBatch<T, R>(
  items: ReadonlyArray<T>,
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<RunBatchResult<T, R>> {
  if (batchSize <= 0) {
    throw new RangeError(`runBatch: batchSize must be > 0 (got ${batchSize})`);
  }
  const head = items.slice(0, batchSize);
  const deferred = items.slice(batchSize);

  const settled = await Promise.allSettled(head.map((item) => fn(item)));

  const processed: BatchOutcome<T, R>[] = settled.map((s, i) => {
    const item = head[i] as T;
    if (s.status === 'fulfilled') {
      return { item, status: 'fulfilled', value: s.value };
    }
    return { item, status: 'rejected', reason: s.reason };
  });

  return { processed, deferred };
}
