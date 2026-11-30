import { test } from 'node:test';
import assert from 'node:assert/strict';
import { designControllerPosition, designRoomView, syncRunningDesign } from '../../../src/building-control/ui/frontend/scene/building-design-view.ts';

test('running revision changes refresh the displayed building and failures remain retryable', async () => {
  let displayed = 1;
  let attempts = 0;
  const refresh = async () => {
    attempts++;
    if (attempts === 1) throw new Error('unavailable');
    displayed = 2;
  };
  await syncRunningDesign(1, displayed, refresh);
  assert.equal(attempts, 0);
  await assert.rejects(syncRunningDesign(2, displayed, refresh), /unavailable/);
  await syncRunningDesign(2, displayed, refresh);
  assert.equal(displayed, 2);
  await syncRunningDesign(2, displayed, refresh);
  assert.equal(attempts, 2);
});

test('maps room, doors and fixtures from building coordinates to the centered scene', () => {
  const design = { revision: 1, width: 20, depth: 10, floors: [] };
  const room = {
    id: 'room', name: 'Room',
    x: 2, z: 1, width: 4, depth: 3,
    doors: [{ id: 'a', x: 3, z: 1 }, { id: 'b', x: 6, z: 2 }, { id: 'c', x: 4, z: 4 }, { id: 'd', x: 2, z: 3 }],
    sensor: { id: 'sensor', controllerId: null, x: 4, z: 2 },
    lights: [{ id: 'a', controllerId: null, x: 3, z: 2 }, { id: 'b', controllerId: null, x: 5, z: 3 }]
  };
  const result = designRoomView(design, room, 2.45);
  assert.deepEqual(result.area, {
    x: -6, z: -2.5, width: 4, depth: 3,
    doors: [
      { side: 'front', center: -7 }, { side: 'right', center: -3 },
      { side: 'back', center: -6 }, { side: 'left', center: -2 }
    ]
  });
  assert.deepEqual(result.fixtures.lights.map(({ x, z }) => ({ x, z })), [{ x: -7, z: -3 }, { x: -5, z: -2 }]);
  assert.deepEqual(designControllerPosition(design, { id: 'floor', number: 1, controllerId: 'controller', rooms: [], controllerX: 1, controllerZ: 2 }, 0),
    { x: -9, y: 0.38, z: -3 });
});
