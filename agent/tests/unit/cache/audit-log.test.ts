/**
 * Unit tests for the AuditLog implementations.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Logger as PinoLogger } from 'pino';

import { PinoAuditLog, RecordingAuditLog } from '../../../src/cache/audit-log.ts';
import { patientId, userId } from '../../../src/types/ids.ts';

test('RecordingAuditLog captures denials and hits separately', () => {
  const log = new RecordingAuditLog();
  log.recordDenial(userId('u1'), patientId('p1'));
  log.recordCacheHit(userId('u2'), patientId('p2'), 'bundle');
  log.recordCacheHit(userId('u3'), patientId('p3'), 'summary');
  assert.equal(log.denials.length, 1);
  assert.equal(log.hits.length, 2);
  assert.equal(log.hits[0]?.layer, 'bundle');
  assert.equal(log.hits[1]?.layer, 'summary');
});

test('RecordingAuditLog reset clears state', () => {
  const log = new RecordingAuditLog();
  log.recordDenial(userId('u1'), patientId('p1'));
  log.recordCacheHit(userId('u1'), patientId('p1'), 'conversation');
  log.reset();
  assert.equal(log.denials.length, 0);
  assert.equal(log.hits.length, 0);
});

test('PinoAuditLog accepts a custom logger and forwards calls without throwing', () => {
  const calls: Array<{ level: string; obj: unknown; msg: string }> = [];
  // Minimal Pino-compatible stub. We type-cast to PinoLogger because PinoAuditLog
  // only ever invokes warn() and info(); building a full Pino mock here is noise.
  const stub = {
    warn: (obj: unknown, msg: string) => calls.push({ level: 'warn', obj, msg }),
    info: (obj: unknown, msg: string) => calls.push({ level: 'info', obj, msg }),
  } as unknown as PinoLogger;
  const log = new PinoAuditLog({ logger: stub });
  log.recordDenial(userId('u1'), patientId('p1'));
  log.recordCacheHit(userId('u1'), patientId('p1'), 'bundle');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.level, 'warn');
  assert.equal(calls[1]?.level, 'info');
});
