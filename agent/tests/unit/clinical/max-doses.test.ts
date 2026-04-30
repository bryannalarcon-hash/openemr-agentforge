/**
 * Unit tests for max-doses.ts
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_DOSE_ENTRIES,
  buildMaxDoseIndex,
  maxDoseFor,
} from '../../../src/clinical/max-doses.ts';

describe('maxDoseFor — RxNorm code lookup', () => {
  it('returns metformin max dose by RxNorm code "6809"', () => {
    const spec = maxDoseFor('6809');
    assert.ok(spec !== null);
    assert.equal(spec.drugName, 'Metformin');
    assert.equal(spec.maxDailyDose.value, 2550);
    assert.equal(spec.maxDailyDose.unit, 'mg/day');
  });

  it('returns warfarin max dose by RxNorm code "11289"', () => {
    const spec = maxDoseFor('11289');
    assert.ok(spec !== null);
    assert.equal(spec.drugName, 'Warfarin');
    assert.ok(spec.maxDailyDose.value > 0);
  });

  it('returns lisinopril max dose', () => {
    const spec = maxDoseFor('29046');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 80);
    assert.equal(spec.maxDailyDose.unit, 'mg/day');
  });

  it('returns atorvastatin max dose', () => {
    const spec = maxDoseFor('83367');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 80);
    assert.equal(spec.maxDailyDose.unit, 'mg/day');
  });

  it('returns allopurinol max dose', () => {
    const spec = maxDoseFor('519');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 800);
  });
});

describe('maxDoseFor — alias lookup', () => {
  it('resolves "metformin" alias', () => {
    const spec = maxDoseFor('metformin');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 2550);
  });

  it('resolves "atorvastatin" alias', () => {
    const spec = maxDoseFor('atorvastatin');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 80);
  });

  it('resolves "warfarin" alias', () => {
    const spec = maxDoseFor('warfarin');
    assert.ok(spec !== null);
  });

  it('resolves "allopurinol" alias', () => {
    const spec = maxDoseFor('allopurinol');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 800);
  });

  it('resolves case-insensitive alias "METFORMIN"', () => {
    const spec = maxDoseFor('METFORMIN');
    assert.ok(spec !== null);
    assert.equal(spec.maxDailyDose.value, 2550);
  });
});

describe('maxDoseFor — negative cases', () => {
  it('returns null for unknown RxNorm code', () => {
    const spec = maxDoseFor('99999999');
    assert.equal(spec, null);
  });

  it('returns null for unknown drug name', () => {
    const spec = maxDoseFor('zzz-not-a-drug');
    assert.equal(spec, null);
  });

  it('does not throw for empty string', () => {
    const spec = maxDoseFor('');
    assert.equal(spec, null);
  });
});

describe('maxDoseFor — source citation', () => {
  it('each entry cites a source with access date', () => {
    for (const entry of MAX_DOSE_ENTRIES) {
      assert.ok(
        entry.spec.source.includes('FDA'),
        `Drug ${entry.spec.drugName} source does not mention FDA`,
      );
      assert.ok(
        entry.spec.source.includes('accessed'),
        `Drug ${entry.spec.drugName} source does not include access date`,
      );
    }
  });
});

describe('maxDoseFor — spec shape', () => {
  it('spec has drugName, maxDailyDose, source', () => {
    const spec = maxDoseFor('metformin');
    assert.ok(spec !== null);
    assert.ok(typeof spec.drugName === 'string' && spec.drugName.length > 0);
    assert.ok(typeof spec.maxDailyDose === 'object');
    assert.ok(typeof spec.maxDailyDose.value === 'number');
    assert.ok(typeof spec.source === 'string' && spec.source.length > 0);
  });
});

describe('MAX_DOSE_ENTRIES dataset integrity', () => {
  it('has ≥ 20 entries', () => {
    assert.ok(MAX_DOSE_ENTRIES.length >= 20, `Expected ≥20 entries, got ${MAX_DOSE_ENTRIES.length}`);
  });

  it('every entry has a non-empty drugName', () => {
    for (const entry of MAX_DOSE_ENTRIES) {
      assert.ok(entry.spec.drugName.length > 0, `Empty drugName for ${entry.rxnormCode}`);
    }
  });

  it('buildMaxDoseIndex produces a non-empty map', () => {
    const index = buildMaxDoseIndex(MAX_DOSE_ENTRIES);
    assert.ok(index.size > 0);
  });
});
