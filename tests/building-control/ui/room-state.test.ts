import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lightEmits, lightVisualState, roomIllumination, selectedRoomVisualState, sensorFaultForRoom, sensorPulseAmount } from '../../../src/building-control/ui/frontend/scene/room-state.ts';
import type { ControllerDto, ControllerFaultDto, LightStripDto, RoomDto } from '../../../src/building-control/ui/frontend/shared/simulator-model.ts';

const room = (id: string, sensorId?: string): RoomDto => ({
  id, sensorId, name: id, controllerId: 'controller', sensorTriggered: false, presence: false, lightStrips: []
});
const controller = (floor: number, faults: ControllerFaultDto[]): ControllerDto => ({
  id: 'controller', floor, faults, status: 'Healthy', lastSeen: '', rooms: [], revision: 1
});
const strip = (isOn: boolean, isFaulted: boolean): LightStripDto => ({
  id: 'light', roomId: 'room', isOn, isFaulted
});

test('a sensor fault changes the sensor, not the selected room walls or floor', () => {
  for (const presence of [false, true]) {
    const healthy = selectedRoomVisualState(presence, false);
    const faulted = selectedRoomVisualState(presence, true);
    assert.equal(faulted.wallColor, healthy.wallColor);
    assert.equal(faulted.surfaceColor, healthy.surfaceColor);
    assert.equal(faulted.outlineColor, healthy.outlineColor);
    assert.notEqual(faulted.sensorColor, healthy.sensorColor);
  }
});

test('idle, active and faulted sensors remain distinct from selected room colours', () => {
  const idle = selectedRoomVisualState(false, false);
  const active = selectedRoomVisualState(true, false);
  const faulted = selectedRoomVisualState(false, true);
  assert.equal(idle.sensorColor, '#f8fafc');
  assert.equal(active.sensorColor, '#22c55e');
  assert.equal(faulted.sensorColor, '#ef4444');
  assert.notEqual(idle.sensorColor, idle.wallColor);
  assert.notEqual(active.sensorColor, active.wallColor);
  assert.notEqual(faulted.sensorColor, faulted.wallColor);
});

test('finds only the selected room sensor fault', () => {
  const officeFault = { id: 'fault-a', scope: 'sensor', targetId: 'sensor-floor-4-office-a', description: '' };
  const current = controller(4, [officeFault, { id: 'light', scope: 'light', targetId: 'sensor-floor-4-main', description: '' }]);
  assert.equal(sensorFaultForRoom(current, room('floor-4-office-a')), officeFault);
  assert.equal(sensorFaultForRoom(current, room('floor-4-main')), undefined);
  assert.equal(sensorFaultForRoom(current, room('floor-4-office-b')), undefined);
  current.faults = [];
  assert.equal(sensorFaultForRoom(current, room('floor-4-office-a')), undefined);
});

test('uses the explicit sensor identity for an edited room', () => {
  const fault = { id: 'fault', scope: 'sensor', targetId: 'sensor-new-id', description: '' };
  const current = controller(1, [fault]);
  assert.equal(sensorFaultForRoom(current, room('room-new-id', 'sensor-new-id')), fault);
});

test('only faulted sensors pulse, and reduced motion keeps them steady', () => {
  assert.equal(sensorPulseAmount(true, false, 0), 0);
  assert.ok(Math.abs(sensorPulseAmount(true, false, 600) - 0.5) < 1e-10);
  assert.equal(sensorPulseAmount(true, false, 1200), 1);
  assert.equal(sensorPulseAmount(true, false, 2400), 0);
  assert.equal(sensorPulseAmount(false, false, 1200), 0);
  assert.equal(sensorPulseAmount(true, true, 1200), 0);
});

test('room illumination follows working lights, including partial and faulted states', () => {
  const on = strip(true, false);
  const off = strip(false, false);
  const faulted = strip(true, true);
  assert.equal(roomIllumination([]), 0);
  assert.equal(roomIllumination([off, faulted]), 0);
  assert.equal(roomIllumination([on, on]), 1);
  assert.equal(roomIllumination([on, faulted]), 0.5);
  assert.equal(lightEmits(on), true);
  assert.equal(lightEmits(off), false);
  assert.equal(lightEmits(faulted), false);
});

test('light visuals follow each strip state rather than a room sensor fault', () => {
  const current = controller(4, [{ id: 'sensor', scope: 'sensor', targetId: 'sensor-floor-4-main', description: '' }]);
  assert.ok(sensorFaultForRoom(current, room('floor-4-main')));
  assert.deepEqual(lightVisualState(strip(true, false)), {
    color: '#fde047', emissive: '#a16207', emissiveIntensity: 0.6
  });
  assert.deepEqual(lightVisualState(strip(false, false)), {
    color: '#64748b', emissive: '#000000', emissiveIntensity: 0
  });
  assert.deepEqual(lightVisualState(strip(false, true)), {
    color: '#ef4444', emissive: '#7f1d1d', emissiveIntensity: 0.6
  });
});
