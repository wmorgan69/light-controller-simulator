import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiPath } from '../../../src/instrumentation/ui/frontend/api-path.ts';

test('instrumentation API calls use the gateway prefix without duplicating /api', () => {
  assert.equal(createApiPath('/api/instrumentation', '/api/telemetry'), '/api/instrumentation/telemetry');
  assert.equal(createApiPath('/api/instrumentation/', '/api/status'), '/api/instrumentation/status');
});
