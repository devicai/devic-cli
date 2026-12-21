import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectPayload } from '../dist/validation.js';

test('the memory of an assistant is a field the API takes', () => {
  const memory = { enabled: true, graph: true, mode: 'both', scope: 'subtenant', core: { enabled: true, proactive: true } };
  assert.deepEqual(inspectPayload('assistant', { memory }), []);
  assert.ok(inspectPayload('assistant', { memori: memory }).length > 0);
});
