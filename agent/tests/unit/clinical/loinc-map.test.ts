/**
 * Unit tests for loinc-map.ts
 *
 * Covers:
 *  - Canonical display-name resolution
 *  - Synonym resolution (multiple variants)
 *  - Case-insensitive matching
 *  - Whitespace normalisation
 *  - Unknown input → null (no throw)
 *  - Entry count ≥ 50
 *  - Each entry has ≥ 2 synonyms
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  LOINC_ENTRIES,
  buildLoincIndex,
  resolveLoinc,
} from '../../../src/clinical/loinc-map.ts';

describe('resolveLoinc — A1C synonyms (PRD acceptance criterion)', () => {
  it('resolves "A1C" (uppercase)', () => {
    const result = resolveLoinc('A1C');
    assert.ok(result !== null, 'should not be null');
    assert.equal(result.code, '4548-4');
    assert.equal(result.display, 'Hemoglobin A1c/Hemoglobin.total in Blood');
  });

  it('resolves "hemoglobin a1c" (lowercase)', () => {
    const result = resolveLoinc('hemoglobin a1c');
    assert.ok(result !== null, 'should not be null');
    assert.equal(result.code, '4548-4');
  });

  it('resolves "HbA1c" (mixed case)', () => {
    const result = resolveLoinc('HbA1c');
    assert.ok(result !== null, 'should not be null');
    assert.equal(result.code, '4548-4');
  });

  it('resolves "glycated hemoglobin"', () => {
    const result = resolveLoinc('glycated hemoglobin');
    assert.ok(result !== null);
    assert.equal(result.code, '4548-4');
  });

  it('resolves "Hemoglobin A1c/Hemoglobin.total in Blood" (display name itself)', () => {
    const result = resolveLoinc('Hemoglobin A1c/Hemoglobin.total in Blood');
    assert.ok(result !== null);
    assert.equal(result.code, '4548-4');
  });
});

describe('resolveLoinc — lipid panel', () => {
  it('resolves "LDL"', () => {
    const result = resolveLoinc('LDL');
    assert.ok(result !== null);
    assert.equal(result.code, '2089-1');
  });

  it('resolves "ldl cholesterol" (lowercase)', () => {
    const result = resolveLoinc('ldl cholesterol');
    assert.ok(result !== null);
    assert.equal(result.code, '2089-1');
  });

  it('resolves "HDL"', () => {
    const result = resolveLoinc('HDL');
    assert.ok(result !== null);
    assert.equal(result.code, '2085-9');
  });

  it('resolves "high-density lipoprotein"', () => {
    const result = resolveLoinc('high-density lipoprotein');
    assert.ok(result !== null);
    assert.equal(result.code, '2085-9');
  });

  it('resolves "triglycerides"', () => {
    const result = resolveLoinc('triglycerides');
    assert.ok(result !== null);
    assert.equal(result.code, '2571-8');
  });

  it('resolves "TG" (abbreviation)', () => {
    const result = resolveLoinc('TG');
    assert.ok(result !== null);
    assert.equal(result.code, '2571-8');
  });

  it('resolves "total cholesterol"', () => {
    const result = resolveLoinc('total cholesterol');
    assert.ok(result !== null);
    assert.equal(result.code, '2093-3');
  });
});

describe('resolveLoinc — BMP / CMP', () => {
  it('resolves "BUN"', () => {
    const result = resolveLoinc('BUN');
    assert.ok(result !== null);
    assert.equal(result.code, '3094-0');
  });

  it('resolves "creatinine"', () => {
    const result = resolveLoinc('creatinine');
    assert.ok(result !== null);
    assert.equal(result.code, '2160-0');
  });

  it('resolves "eGFR"', () => {
    const result = resolveLoinc('eGFR');
    assert.ok(result !== null);
    assert.equal(result.code, '33914-3');
  });

  it('resolves "sodium"', () => {
    const result = resolveLoinc('sodium');
    assert.ok(result !== null);
    assert.equal(result.code, '2947-0');
  });

  it('resolves "potassium"', () => {
    const result = resolveLoinc('potassium');
    assert.ok(result !== null);
    assert.equal(result.code, '2823-3');
  });

  it('resolves "chloride"', () => {
    const result = resolveLoinc('chloride');
    assert.ok(result !== null);
    assert.equal(result.code, '2075-0');
  });

  it('resolves "CO2" (bicarbonate)', () => {
    const result = resolveLoinc('CO2');
    assert.ok(result !== null);
    assert.equal(result.code, '2028-9');
  });

  it('resolves "bicarb"', () => {
    const result = resolveLoinc('bicarb');
    assert.ok(result !== null);
    assert.equal(result.code, '2028-9');
  });

  it('resolves "calcium"', () => {
    const result = resolveLoinc('calcium');
    assert.ok(result !== null);
    assert.equal(result.code, '17861-6');
  });
});

describe('resolveLoinc — CBC', () => {
  it('resolves "WBC"', () => {
    const result = resolveLoinc('WBC');
    assert.ok(result !== null);
    assert.ok(['6690-2', '26464-8'].includes(result.code));
  });

  it('resolves "hemoglobin" (CBC)', () => {
    const result = resolveLoinc('hemoglobin');
    assert.ok(result !== null);
    assert.equal(result.code, '718-7');
  });

  it('resolves "hematocrit"', () => {
    const result = resolveLoinc('hematocrit');
    assert.ok(result !== null);
    assert.equal(result.code, '4544-3');
  });

  it('resolves "platelets"', () => {
    const result = resolveLoinc('platelets');
    assert.ok(result !== null);
    assert.equal(result.code, '777-3');
  });

  it('resolves "MCV"', () => {
    const result = resolveLoinc('MCV');
    assert.ok(result !== null);
    assert.equal(result.code, '787-2');
  });
});

describe('resolveLoinc — thyroid', () => {
  it('resolves "TSH"', () => {
    const result = resolveLoinc('TSH');
    assert.ok(result !== null);
    assert.equal(result.code, '3016-3');
  });

  it('resolves "free T4"', () => {
    const result = resolveLoinc('free T4');
    assert.ok(result !== null);
    assert.equal(result.code, '3024-7');
  });

  it('resolves "thyroid stimulating hormone"', () => {
    const result = resolveLoinc('thyroid stimulating hormone');
    assert.ok(result !== null);
    assert.equal(result.code, '3016-3');
  });
});

describe('resolveLoinc — coagulation', () => {
  it('resolves "INR"', () => {
    const result = resolveLoinc('INR');
    assert.ok(result !== null);
    assert.equal(result.code, '34714-6');
  });

  it('resolves "PT" (prothrombin time)', () => {
    const result = resolveLoinc('PT');
    assert.ok(result !== null);
    assert.equal(result.code, '5902-2');
  });

  it('resolves "PTT"', () => {
    const result = resolveLoinc('PTT');
    assert.ok(result !== null);
    assert.equal(result.code, '3173-2');
  });
});

describe('resolveLoinc — vitamins', () => {
  it('resolves "vitamin D"', () => {
    const result = resolveLoinc('vitamin D');
    assert.ok(result !== null);
    assert.equal(result.code, '14635-7');
  });

  it('resolves "25-OH vitamin D"', () => {
    const result = resolveLoinc('25-OH vitamin D');
    assert.ok(result !== null);
    assert.equal(result.code, '14635-7');
  });

  it('resolves "ferritin"', () => {
    const result = resolveLoinc('ferritin');
    assert.ok(result !== null);
    assert.equal(result.code, '2284-8');
  });

  it('resolves "B12"', () => {
    const result = resolveLoinc('B12');
    assert.ok(result !== null);
    assert.equal(result.code, '2132-9');
  });
});

describe('resolveLoinc — liver tests', () => {
  it('resolves "ALT"', () => {
    const result = resolveLoinc('ALT');
    assert.ok(result !== null);
    assert.equal(result.code, '1742-6');
  });

  it('resolves "AST"', () => {
    const result = resolveLoinc('AST');
    assert.ok(result !== null);
    assert.equal(result.code, '1920-8');
  });

  it('resolves "alkaline phosphatase"', () => {
    const result = resolveLoinc('alkaline phosphatase');
    assert.ok(result !== null);
    assert.equal(result.code, '6768-6');
  });

  it('resolves "total bilirubin"', () => {
    const result = resolveLoinc('total bilirubin');
    assert.ok(result !== null);
    assert.equal(result.code, '1975-2');
  });

  it('resolves "albumin"', () => {
    const result = resolveLoinc('albumin');
    assert.ok(result !== null);
    assert.equal(result.code, '1751-7');
  });
});

describe('resolveLoinc — case and whitespace handling', () => {
  it('is case-insensitive', () => {
    const lower = resolveLoinc('inr');
    const upper = resolveLoinc('INR');
    const mixed = resolveLoinc('InR');
    assert.deepEqual(lower, upper);
    assert.deepEqual(lower, mixed);
  });

  it('normalises extra internal whitespace', () => {
    const normal = resolveLoinc('hemoglobin a1c');
    const extra = resolveLoinc('hemoglobin  a1c');
    assert.deepEqual(normal, extra);
  });

  it('trims leading/trailing whitespace', () => {
    const trimmed = resolveLoinc('INR');
    const padded = resolveLoinc('  INR  ');
    assert.deepEqual(trimmed, padded);
  });
});

describe('resolveLoinc — negative cases', () => {
  it('returns null for unknown lab', () => {
    const result = resolveLoinc('zzz-unknown-lab');
    assert.equal(result, null);
  });

  it('returns null for empty string', () => {
    const result = resolveLoinc('');
    assert.equal(result, null);
  });

  it('returns null for whitespace-only', () => {
    const result = resolveLoinc('   ');
    assert.equal(result, null);
  });
});

describe('LOINC_ENTRIES dataset integrity', () => {
  it('has ≥ 50 entries', () => {
    assert.ok(LOINC_ENTRIES.length >= 50, `Expected ≥50 entries, got ${LOINC_ENTRIES.length}`);
  });

  it('every entry has ≥ 2 synonyms', () => {
    for (const entry of LOINC_ENTRIES) {
      assert.ok(
        entry.synonyms.length >= 2,
        `Entry code=${entry.code} (${entry.display}) has only ${entry.synonyms.length} synonym(s)`,
      );
    }
  });

  it('every entry has a non-empty code', () => {
    for (const entry of LOINC_ENTRIES) {
      assert.ok(entry.code.length > 0, `Empty code for entry: ${entry.display}`);
    }
  });

  it('every entry has a non-empty display', () => {
    for (const entry of LOINC_ENTRIES) {
      assert.ok(entry.display.length > 0, `Empty display for code: ${entry.code}`);
    }
  });

  it('buildLoincIndex produces a non-empty map', () => {
    const index = buildLoincIndex(LOINC_ENTRIES);
    assert.ok(index.size > 0);
  });
});
