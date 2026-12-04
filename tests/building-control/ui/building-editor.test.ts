import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorSession, newFloor, newRoom, validateDesign } from '../../../src/building-control/ui/frontend/editor/building-editor-state.ts';
import { materializeLegacyAccess } from '../../../src/building-control/ui/frontend/shared/building-editor-access.ts';
import { createMutationAccess, MutationAccessDeniedError } from '../../../src/building-control/ui/frontend/shared/mutation-access.js';
import type { BuildingDesign, SaveBuildingEditorDto } from '../../../src/building-control/ui/frontend/editor/BuildingEditor.types.ts';

const clone = <T>(value: T): T => structuredClone(value);
const required = <T>(value: T | null | undefined): T => {
  assert.ok(value != null);
  return value;
};
const validationError = (value: string | null): string => required(value);
const previousWindow = globalThis.window;
before(() => { Object.assign(globalThis, { window: { location: { search: '' }, dispatchEvent() { return true; } } }); });
after(() => { Object.assign(globalThis, { window: previousWindow }); });
const makeDesign = () => {
  const floor = newFloor(1);
  floor.rooms.push(newRoom(0, 0, 2, 2, 'Office', floor.controllerId));
  return { revision: 1, width: 20, depth: 20, floors: [floor] };
};
const reply = (value: unknown, status = 200) => new Response(value === null ? null : JSON.stringify(value), { status });
test('new room sensors start at the centre, snapped to the device grid', () => {
  for (const [width, depth, sensorX, sensorZ] of [[4, 6, 4, 6], [2.5, 3.5, 3.5, 5]]) {
    const floor = newFloor(1);
    const room = newRoom(2, 3, width, depth, 'Office', floor.controllerId);
    assert.equal(room.sensor.x, sensorX);
    assert.equal(room.sensor.z, sensorZ);
    assert.equal(room.sensor.controllerId, floor.controllerId);
    assert.equal(validateDesign({ revision: 1, width: 20, depth: 20,
      floors: [{ ...floor, rooms: [room] }] }), null);
  }
});

function server() {
  const saved = makeDesign();
  const calls: Array<{ url: string; body: SaveBuildingEditorDto | undefined; method: string | undefined; credentials: RequestCredentials | undefined }> = [];
  const state = { design: clone(saved), activeDesign: clone(saved), editRevision: 1, calls, failSave: false };
  const snapshot = () => ({
    design: state.design, activeDesign: state.activeDesign,
    editRevision: state.editRevision, activationStatus: 'active', cleanup: []
  });
  const fetcher = async (url: string, options?: RequestInit): Promise<Response> => {
    const body: SaveBuildingEditorDto | undefined = typeof options?.body === 'string' ? JSON.parse(options.body) : undefined;
    state.calls.push({ url, body, method: options?.method, credentials: options?.credentials });
    if (url.endsWith('/reconcile')) {
      state.editRevision++;
      return reply(snapshot());
    }
    if (url.endsWith('/save')) {
      if (state.failSave) return reply({ detail: 'Disk full' }, 500);
      assert.ok(body);
      if (body.expectedRevision !== state.editRevision) return reply({ detail: 'Revision conflict' }, 409);
      state.design = { ...clone(body.design), revision: ++state.editRevision };
      state.activeDesign = clone(state.design);
      return reply(snapshot());
    }
    if (url.endsWith('/building-editor')) return reply(snapshot());
    return reply({});
  };
  return { state, fetcher };
}

test('legacy interior and edited exterior access become editable without changing existing arrays', () => {
  for (const revision of [1, 2]) {
    const design: BuildingDesign = { revision, width: 20, depth: 20, floors: [
      { ...newFloor(1), walkways: null, stairs: null },
      { ...newFloor(2), walkways: [], stairs: null }
    ] };
    let id = 0;
    materializeLegacyAccess(design, prefix => `${prefix}-${++id}`);
    assert.equal(required(design.floors[0].walkways).length, revision === 1 ? 2 : 5);
    assert.deepEqual(design.floors[1].walkways, []);
    assert.equal(required(design.floors[0].stairs).length, 1);
    assert.deepEqual(design.floors[1].stairs, []);
    assert.equal(required(design.floors[0].stairs)[0].direction, 'east');
    assert.equal(required(design.floors[0].stairs)[0].z, revision === 1 ? 6.24 : -2.96);
    assert.equal(validateDesign(design), null);
  }
});

test('access edits are validated and undo after a saved deletion assigns a fresh ID', async () => {
  const { state, fetcher } = server();
  state.design.floors.push(newFloor(2));
  required(state.design.floors[0].stairs).push({ id: 'stair-existing', x: 2, z: 2, width: 2.5, depth: 1, direction: 'east' });
  const session = new EditorSession(fetcher);
  await session.open();
  assert.equal(session.dirty, false);
  session.edit(d => { required(d.floors[0].stairs)[0].depth = 0; });
  assert.match(validationError(validateDesign(required(session.design))), /positive dimensions/);
  session.history(session.undoStack, session.redoStack);
  session.edit(d => { d.floors[0].stairs = []; });
  await session.save();
  session.history(session.undoStack, session.redoStack);
  assert.notEqual(required(required(session.design).floors[0].stairs)[0].id, 'stair-existing');
  session.edit(d => { required(d.floors[1].stairs).push({ id: 'top-stair', x: 0, z: 0, width: 1, depth: 1, direction: 'east' }); });
  assert.match(validationError(validateDesign(required(session.design))), /Stairs/);
});

test('opening unordered legacy floors preserves stair relationships and does not dirty the session', async () => {
  const { state, fetcher } = server();
  const first = { ...newFloor(1), walkways: null, stairs: null };
  const second = { ...newFloor(2), walkways: null, stairs: null };
  state.design.floors = [second, first];
  const session = new EditorSession(fetcher);
  await session.open();
  assert.deepEqual(required(session.design).floors.map(floor => floor.number), [1, 2]);
  assert.equal(required(required(session.design).floors[0].stairs).length, 1);
  assert.equal(required(required(session.design).floors[1].stairs).length, 0);
  assert.equal(session.dirty, false);
});

test('edits remain local until explicitly saved and reopening starts from saved design', async () => {
  const { state, fetcher } = server();
  const session = new EditorSession(fetcher);
  await session.open();
  session.edit(d => { d.width = 21; });
  session.edit(d => { d.width = 22; });
  assert.equal(state.design.width, 20);
  assert.equal(state.calls.some(c => c.url.endsWith('/save')), false);
  const reopened = new EditorSession(fetcher);
  await reopened.open();
  assert.equal(required(reopened.design).width, 20);
  await session.save();
  assert.equal(required(required(state.calls.find(c => c.url.endsWith('/save'))).body).design.width, 22);
  assert.equal(required(required(state.calls.find(c => c.url.endsWith('/save'))).body).expectedRevision, 1);
  assert.equal(state.calls.some(c => c.url.endsWith('/draft')), false);
  assert.equal(state.design.width, 22);
});

test('default template gets fresh identities and keeps connections without modifying the saved design', async () => {
  const { state, fetcher } = server();
  const template = clone(state.design);
  template.floors.push(newFloor(2));
  const session = new EditorSession((url, options) => url.endsWith('/default-design')
    ? Promise.resolve(reply(template)) : fetcher(url, options));
  await session.open();
  const replacement = await session.defaultDesign();
  assert.notEqual(replacement.floors[0].id, template.floors[0].id);
  assert.notEqual(replacement.floors[0].controllerId, template.floors[0].controllerId);
  assert.notEqual(replacement.floors[0].rooms[0].sensor.id, template.floors[0].rooms[0].sensor.id);
  assert.equal(replacement.floors[0].rooms[0].sensor.controllerId, replacement.floors[0].controllerId);
  assert.deepEqual(state.design, session.saved);
  assert.equal(session.dirty, false);
});

test('rejects malformed or unavailable default templates without changing local edits', async () => {
  const { fetcher } = server();
  let template = reply({});
  const session = new EditorSession((url, options) => url.endsWith('/default-design')
    ? Promise.resolve(template) : fetcher(url, options));
  await session.open();
  session.edit(d => { d.width = 21; });
  await assert.rejects(session.defaultDesign(), /valid editor state/i);
  template = reply({ detail: 'Template unavailable' }, 503);
  await assert.rejects(session.defaultDesign(), /Template unavailable/);
  assert.equal(required(session.design).width, 21);
  assert.equal(session.dirty, true);
});

test('uncertain save failure preserves local edits until explicit reconciliation', async () => {
  const { state, fetcher } = server();
  const session = new EditorSession(fetcher);
  await session.open();
  state.failSave = true;
  session.edit(d => { d.width = 21; });
  await assert.rejects(session.save(), /Disk full/);
  assert.equal(required(session.design).width, 21);
  assert.equal(session.dirty, true);
  assert.equal(session.saveUncertain, true);
  assert.equal(state.design.width, 20);
  state.failSave = false;
  await assert.rejects(session.save(), /saved design changed/i);
  await session.useCurrent();
  assert.equal(session.saveUncertain, false);
  session.edit(d => { d.width = 21; });
  await session.save();
  assert.equal(required(session.saved).width, 21);
});

test('a permission change before save dispatch clears the pending record without marking the save uncertain', async () => {
  const { state, fetcher } = server();
  let editorMfaRequired = false, changePermissionBeforeDispatch = true;
  const access = createMutationAccess(async (url, options) => {
    if (String(url).endsWith('/capabilities'))
      return reply({ role: 'editor', mutationsAllowed: true, editorAllowed: true, ownerAllowed: false, editorMfaRequired });
    return fetcher(String(url), options);
  });
  await access.refresh();
  const session = new EditorSession((url, options) => {
    if (url.endsWith('/save') && changePermissionBeforeDispatch) {
      changePermissionBeforeDispatch = false;
      editorMfaRequired = true;
      return access.refresh().then(() => access.request(url, options, true));
    }
    return access.request(url, options, true);
  });
  await session.open();
  session.edit(design => { design.width = 21; });

  await assert.rejects(session.save(), error => error instanceof MutationAccessDeniedError);

  assert.equal(state.calls.some(call => call.url.endsWith('/save')), false);
  assert.equal(session.conflict, false);
  assert.equal(session.saveUncertain, false);
  assert.equal(session.dirty, true);
  assert.equal(required(session.design).width, 21);

  editorMfaRequired = false;
  await access.refresh();
  await session.save();
  assert.equal(state.calls.filter(call => call.url.endsWith('/save')).length, 1);
  assert.equal(required(session.saved).width, 21);
});

test('concurrent editors can open and stale saves preserve local edits', async () => {
  const { state, fetcher } = server();
  const first = new EditorSession(fetcher), second = new EditorSession(fetcher);
  await Promise.all([first.open(), second.open()]);
  first.edit(d => { d.width = 21; });
  second.edit(d => { d.width = 23; });
  await first.save();
  await assert.rejects(second.save(), /Revision conflict/);
  assert.equal(second.conflict, true);
  assert.equal(required(second.design).width, 23);
  assert.equal(state.design.width, 21);
  await second.useCurrent();
  assert.equal(required(second.design).width, 21);
  assert.equal(second.conflict, false);
  assert.equal(state.calls.some(c => c.url.endsWith('/lease')), false);
});

test('a stale revision reports conflict without overwriting the newer saved design', async () => {
  const { state, fetcher } = server();
  const session = new EditorSession(fetcher);
  await session.open();
  state.design = { ...clone(state.design), width: 23, revision: 2 };
  state.editRevision++;
  session.edit(d => { d.width = 21; });
  await assert.rejects(session.save(), /Revision conflict/);
  assert.equal(session.conflict, true);
  assert.equal(required(session.design).width, 21);
  assert.equal(state.design.width, 23);
  await session.useCurrent();
  assert.equal(required(session.design).width, 23);
  assert.equal(session.editRevision, state.editRevision);
});

test('failed conflict recovery keeps local edits and allows retry', async () => {
  const { state, fetcher } = server();
  let failRead = false;
  const session = new EditorSession(async (url, options) =>
    failRead && url.endsWith('/building-editor') ? reply({ detail: 'Offline' }, 503) : fetcher(url, options));
  await session.open();
  session.edit(d => { d.width = 21; });
  state.editRevision++;
  await assert.rejects(session.save(), /Revision conflict/);
  failRead = true;
  await assert.rejects(session.useCurrent(), /Offline/);
  assert.equal(required(session.design).width, 21);
  assert.equal(session.conflict, true);
  failRead = false;
  await session.useCurrent();
  assert.equal(session.conflict, false);
});

test('malformed editor state is rejected without discarding local conflict edits', async () => {
  const { state, fetcher } = server();
  let malformed = false;
  const session = new EditorSession(async (url, options) =>
    malformed && url.endsWith('/building-editor')
      ? reply({ design: { ...state.design, floors: null }, activeDesign: state.activeDesign,
        editRevision: state.editRevision, activationStatus: 'active', cleanup: [] })
      : fetcher(url, options));
  await session.open();
  session.edit(d => { d.width = 21; });
  state.editRevision++;
  await assert.rejects(session.save(), /Revision conflict/);
  malformed = true;
  await assert.rejects(session.useCurrent(), /valid editor state/i);
  assert.equal(required(session.design).width, 21);
  assert.equal(session.conflict, true);
  malformed = false;
  await session.useCurrent();
  assert.equal(session.conflict, false);
  assert.equal(required(session.design).width, 20);
});

test('retry activation updates running and cleanup status without replacing local edits', async () => {
  const { state, fetcher } = server();
  const retryingFetcher = async (url: string, options?: RequestInit): Promise<Response> => url.endsWith('/retry')
    ? reply({})
    : url.endsWith('/building-editor')
      ? reply({ design: state.design, editRevision: state.editRevision, activationStatus: 'active', activeDesign: state.design, cleanup: [] })
      : fetcher(url, options);
  const session = new EditorSession(retryingFetcher);
  await session.open();
  session.edit(d => { d.width = 21; });
  await session.retryWork('/retry');
  assert.equal(required(session.design).width, 21);
  assert.equal(required(session.activeDesign).width, 20);
  assert.equal(session.activationStatus, 'active');
  assert.deepEqual(session.cleanup, []);
});

test('undo and redo remain usable after saving without reverting the saved revision', async () => {
  const { fetcher } = server();
  const session = new EditorSession(fetcher);
  await session.open();
  session.edit(d => { d.width = 21; });
  await session.save();
  session.history(session.undoStack, session.redoStack);
  assert.equal(required(session.design).width, 20);
  assert.equal(required(session.design).revision, 2);
  assert.equal(session.dirty, true);
  session.history(session.redoStack, session.undoStack);
  assert.equal(required(session.design).width, 21);
  assert.equal(session.dirty, false);
});

test('undoing a saved deletion gives restored devices new identities', async () => {
  const { fetcher } = server();
  const session = new EditorSession(fetcher);
  await session.open();
  const old = clone(required(session.design).floors[0].rooms[0]);
  session.edit(d => { d.floors[0].rooms = []; });
  await session.save();
  session.history(session.undoStack, session.redoStack);
  const restored = required(session.design).floors[0].rooms[0];
  assert.notEqual(restored.id, old.id);
  assert.notEqual(restored.sensor.id, old.sensor.id);
  assert.equal(restored.sensor.controllerId, required(session.design).floors[0].controllerId);
});

test('validates room overlaps, door boundaries and same-floor connections', () => {
  const design = makeDesign();
  const floor = design.floors[0];
  assert.equal(validateDesign(design), null);
  floor.rooms[0].doors.push({ id: 'door', x: 1, z: 1 });
  assert.match(validationError(validateDesign(design)), /boundary/);
  floor.rooms[0].doors[0].x = 0;
  floor.rooms[0].sensor.controllerId = null;
  assert.match(validationError(validateDesign(design)), /connect/i);
  floor.rooms[0].sensor.controllerId = floor.controllerId;
  floor.rooms.push(newRoom(1, 1, 2, 2, 'Overlap', floor.controllerId));
  assert.match(validationError(validateDesign(design)), /non-overlapping/);
});

test('accepts room names up to the server limit and rejects longer names', () => {
  const design = makeDesign();
  design.floors[0].rooms[0].name = 'R'.repeat(256);
  assert.equal(validateDesign(design), null);
  design.floors[0].rooms[0].name += 'R';
  assert.match(validationError(validateDesign(design)), /256 characters/);
});

test('new entities receive distinct identities even when recreated at the same location', () => {
  const floor = newFloor(1);
  const a = newRoom(0, 0, 2, 2, 'Office', floor.controllerId);
  const b = newRoom(0, 0, 2, 2, 'Office', floor.controllerId);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.sensor.id, b.sensor.id);
});
