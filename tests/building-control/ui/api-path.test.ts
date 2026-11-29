import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiPath } from '../../../src/building-control/ui/frontend/shared/api-path.ts';

test('building control API calls use the gateway prefix without duplicating /api', () => {
  assert.equal(createApiPath('/api/building-control', '/api/controllers'), '/api/building-control/controllers');
  assert.equal(createApiPath('/api/building-control/', '/api'), '/api/building-control');
  const editorUrl = createApiPath('/api/building-control', '/api/building-editor');
  assert.equal(createApiPath('/api/building-control', editorUrl), '/api/building-control/building-editor');
});
