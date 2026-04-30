/**
 * Unit tests for monitoring-map.ts
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MONITORING_ENTRIES,
  buildMonitoringIndex,
  monitoringLabsForDrug,
} from '../../../src/clinical/monitoring-map.ts';

describe('monitoringLabsForDrug — RxNorm code lookup', () => {
  it('returns metformin labs by RxNorm code "6809"', () => {
    const labs = monitoringLabsForDrug('6809');
    assert.ok(labs.length > 0, 'expected monitoring labs for metformin');
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('33914-3'), 'should include eGFR monitoring');
  });

  it('returns warfarin labs by RxNorm code "11289"', () => {
    const labs = monitoringLabsForDrug('11289');
    assert.ok(labs.length > 0);
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('34714-6'), 'should include INR monitoring');
  });

  it('returns lithium labs by RxNorm code "6448"', () => {
    const labs = monitoringLabsForDrug('6448');
    assert.ok(labs.length >= 3);
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('3663-2'), 'should include lithium level');
    assert.ok(codes.includes('3016-3'), 'should include TSH');
    assert.ok(codes.includes('2160-0'), 'should include creatinine');
  });
});

describe('monitoringLabsForDrug — alias lookup', () => {
  it('resolves "metformin" alias', () => {
    const labs = monitoringLabsForDrug('metformin');
    assert.ok(labs.length > 0);
  });

  it('resolves "warfarin" alias', () => {
    const labs = monitoringLabsForDrug('warfarin');
    assert.ok(labs.length > 0);
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('34714-6'));
  });

  it('resolves "lisinopril" alias (ACE inhibitor)', () => {
    const labs = monitoringLabsForDrug('lisinopril');
    assert.ok(labs.length > 0);
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('2823-3'), 'should include potassium');
    assert.ok(codes.includes('2160-0'), 'should include creatinine');
  });

  it('resolves "atorvastatin" alias (statin)', () => {
    const labs = monitoringLabsForDrug('atorvastatin');
    assert.ok(labs.length > 0);
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('1742-6'), 'should include ALT (LFTs)');
  });

  it('resolves case-insensitive alias "METHOTREXATE"', () => {
    const labs = monitoringLabsForDrug('METHOTREXATE');
    assert.ok(labs.length > 0);
  });

  it('resolves "clozapine" alias', () => {
    const labs = monitoringLabsForDrug('clozapine');
    assert.ok(labs.length > 0);
    const codes = labs.map((l) => l.loincCode);
    assert.ok(codes.includes('751-8'), 'should include ANC');
  });
});

describe('monitoringLabsForDrug — negative cases', () => {
  it('returns empty array for unknown RxNorm code', () => {
    const labs = monitoringLabsForDrug('99999999');
    assert.deepEqual(labs, []);
  });

  it('returns empty array for unknown drug name', () => {
    const labs = monitoringLabsForDrug('zzz-not-a-drug');
    assert.deepEqual(labs, []);
  });

  it('does not throw for empty string', () => {
    const labs = monitoringLabsForDrug('');
    assert.deepEqual(labs, []);
  });
});

describe('monitoringLabsForDrug — lab spec shape', () => {
  it('each returned spec has required fields', () => {
    const labs = monitoringLabsForDrug('6809'); // metformin
    for (const lab of labs) {
      assert.ok(typeof lab.loincCode === 'string' && lab.loincCode.length > 0, 'loincCode must be non-empty');
      assert.ok(typeof lab.display === 'string' && lab.display.length > 0, 'display must be non-empty');
      assert.ok(typeof lab.recommendedFrequencyDays === 'number', 'recommendedFrequencyDays must be number');
      assert.ok(lab.recommendedFrequencyDays >= 0, 'frequency must be ≥ 0');
      assert.ok(typeof lab.rationale === 'string' && lab.rationale.length > 0, 'rationale must be non-empty');
    }
  });
});

describe('MONITORING_ENTRIES dataset integrity', () => {
  it('has ≥ 20 entries', () => {
    assert.ok(MONITORING_ENTRIES.length >= 20, `Expected ≥20 entries, got ${MONITORING_ENTRIES.length}`);
  });

  it('every entry has at least 1 lab', () => {
    for (const entry of MONITORING_ENTRIES) {
      assert.ok(
        entry.labs.length >= 1,
        `Drug ${entry.drugName} (${entry.rxnormCode}) has no monitoring labs`,
      );
    }
  });

  it('every entry has at least 1 alias', () => {
    for (const entry of MONITORING_ENTRIES) {
      assert.ok(
        entry.aliases.length >= 1,
        `Drug ${entry.drugName} has no aliases`,
      );
    }
  });

  it('buildMonitoringIndex produces a non-empty map', () => {
    const index = buildMonitoringIndex(MONITORING_ENTRIES);
    assert.ok(index.size > 0);
  });
});
