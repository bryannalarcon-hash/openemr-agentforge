/**
 * Unit tests for clinical/index.ts — KnowledgeAssets interface implementation.
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ClinicalKnowledgeAssets, defaultKnowledgeAssets } from '../../../src/clinical/index.ts';
import type { KnowledgeAssets } from '../../../src/types/knowledge.ts';

describe('defaultKnowledgeAssets() factory', () => {
  it('returns the same singleton on every call', () => {
    const a = defaultKnowledgeAssets();
    const b = defaultKnowledgeAssets();
    assert.strictEqual(a, b, 'should return the same instance (singleton)');
  });

  it('returns an object implementing KnowledgeAssets', () => {
    const ka: KnowledgeAssets = defaultKnowledgeAssets();
    assert.ok(typeof ka.resolveLoinc === 'function');
    assert.ok(typeof ka.monitoringLabsForDrug === 'function');
    assert.ok(typeof ka.maxDoseFor === 'function');
  });
});

describe('ClinicalKnowledgeAssets.resolveLoinc', () => {
  const ka = new ClinicalKnowledgeAssets();

  it('resolves A1C', () => {
    const result = ka.resolveLoinc('A1C');
    assert.ok(result !== null);
    assert.equal(result.code, '4548-4');
    assert.equal(result.display, 'Hemoglobin A1c/Hemoglobin.total in Blood');
  });

  it('resolves hemoglobin a1c (lowercase)', () => {
    const result = ka.resolveLoinc('hemoglobin a1c');
    assert.ok(result !== null);
    assert.equal(result.code, '4548-4');
  });

  it('resolves HbA1c (mixed case)', () => {
    const result = ka.resolveLoinc('HbA1c');
    assert.ok(result !== null);
    assert.equal(result.code, '4548-4');
  });

  it('returns null for unknown', () => {
    const result = ka.resolveLoinc('zzzunknown');
    assert.equal(result, null);
  });
});

describe('ClinicalKnowledgeAssets.monitoringLabsForDrug', () => {
  const ka = new ClinicalKnowledgeAssets();

  it('returns monitoring labs for metformin', () => {
    const labs = ka.monitoringLabsForDrug('metformin');
    assert.ok(labs.length > 0);
  });

  it('returns a mutable copy (mutations do not affect the original)', () => {
    const labs1 = ka.monitoringLabsForDrug('metformin');
    const labs2 = ka.monitoringLabsForDrug('metformin');
    assert.notStrictEqual(labs1, labs2, 'should return a new array each time');
    assert.deepEqual(labs1, labs2, 'contents should be equal');
  });

  it('returns empty array for unknown drug, does not throw', () => {
    const labs = ka.monitoringLabsForDrug('zzz-unknown');
    assert.deepEqual(labs, []);
  });
});

describe('ClinicalKnowledgeAssets.maxDoseFor', () => {
  const ka = new ClinicalKnowledgeAssets();

  it('returns max dose for metformin', () => {
    const spec = ka.maxDoseFor('metformin');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 2550);
  });

  it('returns null for unknown drug, does not throw', () => {
    const spec = ka.maxDoseFor('zzz-unknown');
    assert.equal(spec, null);
  });

  it('source includes "FDA" and "accessed"', () => {
    const spec = ka.maxDoseFor('metformin');
    assert.ok(spec !== null);
    assert.ok(spec.source.includes('FDA'));
    assert.ok(spec.source.includes('accessed'));
  });
});
