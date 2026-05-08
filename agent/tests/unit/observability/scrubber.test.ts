/**
 * Unit tests for the PHI scrubber.
 * Covers: each PHI key category dropped, safe keys passed through,
 * recursive scrubbing of nested objects, and array values.
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isSafeKey,
  PHI_KEY_PATTERN,
  SAFE_KEYS,
  scrubAttrs,
  scrubPayload,
} from '../../../src/observability/scrubber.ts';

describe('SAFE_KEYS allowlist', () => {
  it('contains all required safe keys', () => {
    const required = [
      'patientId',
      'userId',
      'siteId',
      'appointmentId',
      'route',
      'model',
      'tokensUsed',
      'costUsd',
      'durationMs',
      'cacheLayer',
      'toolName',
      'status',
      'cacheHit',
      'claimClass',
      'verificationPass',
    ];
    for (const key of required) {
      assert.ok(SAFE_KEYS.has(key), `Expected SAFE_KEYS to contain "${key}"`);
    }
  });

  it('allows verification-reason keys (added 2026-05-07)', () => {
    // These keys were added so a Langfuse trace shows WHY a claim was
    // unverified — at the citation-finder layer (no chunk matched), the
    // verifier layer (judge LLM disagreed / fetch failed), or judge_b
    // (guideline source not found / quote not in source). Without them
    // the only signal a grader saw was an opaque count of failures.
    const reasonKeys = [
      'verifyReason',
      'unverifiedReasons',
      'unverifiedCount',
      'unmatchedClaimCount',
      'unmatchedClaims',
    ];
    for (const key of reasonKeys) {
      assert.ok(SAFE_KEYS.has(key), `Expected SAFE_KEYS to contain "${key}"`);
    }
  });

  it('allows attribute keys already used across the codebase', () => {
    // These were being silently dropped because they were never added
    // to the allowlist. setAttribute() was wired in citation-finder,
    // judge-b, retriever, and extract.ts but the values never reached
    // Langfuse — symptom: spans rendered with NO metadata at all.
    const previouslyDropped = [
      'acceptedDocIds',
      'chunkCount',
      'chunkId',
      'citationCount',
      'citationsAttached',
      'claimCount',
      'inputTokens',
      'outputTokens',
      'retrieverEnabled',
      'tier',
      'topK',
    ];
    for (const key of previouslyDropped) {
      assert.ok(SAFE_KEYS.has(key), `Expected SAFE_KEYS to contain "${key}"`);
    }
  });
});

describe('PHI_KEY_PATTERN regex', () => {
  // These keys all match the PHI_KEY_PATTERN regex (case-insensitive substring match).
  // The regex is: /name|dob|mrn|address|phone|email|ssn|note|content|message|prompt|completion|raw|fhir|bundle/i
  const phiKeys = [
    'name',            // matches 'name'
    'patientName',     // matches 'name'
    'firstName',       // matches 'name'
    'lastName',        // matches 'name'
    'patient_name',    // matches 'name'
    'dob',             // matches 'dob'
    'patient_dob',     // matches 'dob'
    'mrn',             // matches 'mrn'
    'mrnNumber',       // matches 'mrn'
    'address',         // matches 'address'
    'streetAddress',   // matches 'address'
    'homeAddress',     // matches 'address'
    'phone',           // matches 'phone'
    'phoneNumber',     // matches 'phone'
    'cellPhone',       // matches 'phone'
    'email',           // matches 'email'
    'emailAddress',    // matches 'email'
    'patientEmail',    // matches 'email'
    'ssn',             // matches 'ssn'
    'ssnLast4',        // matches 'ssn'
    'note',            // matches 'note'
    'noteText',        // matches 'note'
    'clinicalNote',    // matches 'note'
    'content',         // matches 'content'
    'messageContent',  // matches 'content' and 'message'
    'textContent',     // matches 'content'
    'message',         // matches 'message'
    'chatMessage',     // matches 'message'
    'userMessage',     // matches 'message'
    'prompt',          // matches 'prompt'
    'systemPrompt',    // matches 'prompt'
    'promptText',      // matches 'prompt'
    'completion',      // matches 'completion'
    'completionText',  // matches 'completion'
    'raw',             // matches 'raw'
    'rawFhir',         // matches 'raw' and 'fhir'
    'rawData',         // matches 'raw'
    'fhir',            // matches 'fhir'
    'fhirBundle',      // matches 'fhir' and 'bundle'
    'fhirResource',    // matches 'fhir'
    'bundle',          // matches 'bundle'
    'patientBundle',   // matches 'bundle'
  ];

  for (const key of phiKeys) {
    it(`matches PHI key: "${key}"`, () => {
      assert.ok(PHI_KEY_PATTERN.test(key), `Expected PHI_KEY_PATTERN to match "${key}"`);
    });
  }

  // Keys that do NOT match the PHI_KEY_PATTERN (purely by regex).
  // Note: some SAFE_KEYS like 'toolName' DO match the pattern (contains 'name')
  // but are safe because they are explicitly in the allowlist. The regex is
  // not the sole safety gate — isSafeKey() uses the allowlist as primary gate.
  const nonPhiPatternKeys = [
    'patientId',
    'userId',
    'siteId',
    'appointmentId',
    'route',
    'model',
    'tokensUsed',
    'costUsd',
    'durationMs',
    'cacheLayer',
    'status',
    'cacheHit',
    'claimClass',
    'verificationPass',
  ];

  for (const key of nonPhiPatternKeys) {
    it(`does NOT match PHI pattern: "${key}"`, () => {
      assert.ok(!PHI_KEY_PATTERN.test(key), `Expected PHI_KEY_PATTERN NOT to match "${key}"`);
    });
  }

  // toolName IS in SAFE_KEYS but also matches PHI_KEY_PATTERN (contains 'name').
  // isSafeKey() permits it via the allowlist; PHI_KEY_PATTERN alone would reject it.
  it('toolName matches PHI pattern but is permitted via allowlist', () => {
    assert.ok(PHI_KEY_PATTERN.test('toolName'), 'toolName should match PHI pattern (contains "name")');
    assert.ok(isSafeKey('toolName'), 'toolName should still be safe (in SAFE_KEYS allowlist)');
  });
});

describe('isSafeKey', () => {
  it('returns true for explicit allowlist keys', () => {
    assert.ok(isSafeKey('patientId'));
    assert.ok(isSafeKey('userId'));
    assert.ok(isSafeKey('model'));
    assert.ok(isSafeKey('status'));
    assert.ok(isSafeKey('durationMs'));
  });

  it('returns false for PHI key names (name category)', () => {
    assert.ok(!isSafeKey('patientName'));
    assert.ok(!isSafeKey('firstName'));
    assert.ok(!isSafeKey('name'));
  });

  it('returns false for PHI key names (dob category)', () => {
    assert.ok(!isSafeKey('dob'));
    assert.ok(!isSafeKey('dateOfBirth'));
    assert.ok(!isSafeKey('patient_dob'));
  });

  it('returns false for PHI key names (mrn category)', () => {
    assert.ok(!isSafeKey('mrn'));
    assert.ok(!isSafeKey('mrnNumber'));
  });

  it('returns false for PHI key names (ssn category)', () => {
    assert.ok(!isSafeKey('ssn'));
    assert.ok(!isSafeKey('ssnLast4'));
  });

  it('returns false for note/content/message/prompt/completion keys', () => {
    assert.ok(!isSafeKey('note'));
    assert.ok(!isSafeKey('content'));
    assert.ok(!isSafeKey('message'));
    assert.ok(!isSafeKey('prompt'));
    assert.ok(!isSafeKey('completion'));
  });

  it('returns false for raw/fhir/bundle keys', () => {
    assert.ok(!isSafeKey('raw'));
    assert.ok(!isSafeKey('fhir'));
    assert.ok(!isSafeKey('bundle'));
    assert.ok(!isSafeKey('rawFhir'));
    assert.ok(!isSafeKey('fhirBundle'));
  });

  it('returns false for keys not in allowlist even if not PHI pattern', () => {
    // 'unknownKey' does not match PHI_KEY_PATTERN but is not in SAFE_KEYS
    assert.ok(!isSafeKey('unknownKey'));
    assert.ok(!isSafeKey('arbitrary'));
    assert.ok(!isSafeKey('someOtherField'));
  });
});

describe('scrubAttrs', () => {
  it('passes through safe keys', () => {
    const input = {
      patientId: 'pid-123',
      userId: 'uid-456',
      model: 'claude-sonnet',
      durationMs: 150,
    };
    const result = scrubAttrs(input);
    assert.deepEqual(result, input);
  });

  it('drops name PHI key', () => {
    const result = scrubAttrs({ patientId: 'pid-1', patientName: 'John Doe' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'patientName'));
    assert.equal(result['patientId'], 'pid-1');
  });

  it('drops dob PHI key', () => {
    const result = scrubAttrs({ userId: 'uid-1', dob: '1975-03-21' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'dob'));
    assert.equal(result['userId'], 'uid-1');
  });

  it('drops mrn PHI key', () => {
    const result = scrubAttrs({ siteId: 'site-1', mrn: 'MRN-001' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'mrn'));
    assert.equal(result['siteId'], 'site-1');
  });

  it('drops address PHI key', () => {
    const result = scrubAttrs({ model: 'm', address: '123 Main St' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'address'));
  });

  it('drops phone PHI key', () => {
    const result = scrubAttrs({ status: 'ok', phone: '555-1234' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'phone'));
  });

  it('drops email PHI key', () => {
    const result = scrubAttrs({ tokensUsed: 100, email: 'patient@example.com' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'email'));
  });

  it('drops ssn PHI key', () => {
    const result = scrubAttrs({ cacheHit: true, ssn: '123-45-6789' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'ssn'));
  });

  it('drops note PHI key', () => {
    const result = scrubAttrs({ toolName: 'medications', note: 'clinical note text' });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'note'));
  });

  it('drops content/message/prompt/completion PHI keys', () => {
    const result = scrubAttrs({
      model: 'm',
      content: 'some content',
      message: 'a message',
      prompt: 'the prompt',
      completion: 'the answer',
    });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'content'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'message'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'prompt'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'completion'));
    assert.equal(result['model'], 'm');
  });

  it('drops raw FHIR bundle keys', () => {
    const result = scrubAttrs({
      patientId: 'pid-1',
      raw: { resourceType: 'Patient' },
      fhir: { bundle: [] },
      bundle: { entry: [] },
    });
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'raw'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'fhir'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'bundle'));
    assert.equal(result['patientId'], 'pid-1');
  });

  it('handles empty input', () => {
    assert.deepEqual(scrubAttrs({}), {});
  });

  it('handles all-PHI input returning empty object', () => {
    const result = scrubAttrs({ name: 'x', dob: 'y', mrn: 'z' });
    assert.deepEqual(result, {});
  });
});

describe('scrubPayload — recursive scrubbing', () => {
  it('returns primitive scalars unchanged', () => {
    assert.equal(scrubPayload('hello'), 'hello');
    assert.equal(scrubPayload(42), 42);
    assert.equal(scrubPayload(true), true);
    assert.equal(scrubPayload(null), null);
    assert.equal(scrubPayload(undefined), undefined);
  });

  it('scrubs objects recursively, dropping PHI keys at all levels', () => {
    const input = {
      patientId: 'pid-1',
      patientName: 'Jane Doe',
      nested: {
        model: 'haiku',
        dob: '1990-01-01',
        deeper: {
          status: 'ok',
          mrn: 'ABC123',
        },
      },
    };
    const result = scrubPayload(input) as Record<string, unknown>;
    assert.equal(result['patientId'], 'pid-1');
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'patientName'));
    const nested = result['nested'] as Record<string, unknown>;
    assert.equal(nested['model'], 'haiku');
    assert.ok(!Object.prototype.hasOwnProperty.call(nested, 'dob'));
    const deeper = nested['deeper'] as Record<string, unknown>;
    assert.equal(deeper['status'], 'ok');
    assert.ok(!Object.prototype.hasOwnProperty.call(deeper, 'mrn'));
  });

  it('scrubs arrays, recursively scrubbing each element', () => {
    const input = [
      { patientId: 'pid-1', name: 'John' },
      { model: 'haiku', prompt: 'tell me' },
    ];
    const result = scrubPayload(input) as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(result));
    assert.equal(result[0]!['patientId'], 'pid-1');
    assert.ok(!Object.prototype.hasOwnProperty.call(result[0], 'name'));
    assert.equal(result[1]!['model'], 'haiku');
    assert.ok(!Object.prototype.hasOwnProperty.call(result[1], 'prompt'));
  });

  it('never passes raw FHIR JSON through nested structure', () => {
    const fhirPayload = {
      patientId: 'pid-2',
      rawFhir: {
        resourceType: 'Patient',
        name: [{ family: 'Smith', given: ['Alice'] }],
        birthDate: '1985-06-15',
      },
    };
    const result = scrubPayload(fhirPayload) as Record<string, unknown>;
    assert.equal(result['patientId'], 'pid-2');
    // rawFhir contains "raw" which matches PHI_KEY_PATTERN
    assert.ok(!Object.prototype.hasOwnProperty.call(result, 'rawFhir'));
  });
});
