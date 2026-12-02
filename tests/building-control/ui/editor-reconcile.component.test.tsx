import { afterEach, expect, it, vi } from 'vitest';
import { lockSnapshot, nextLockRequest, registryKey } from './editor-lock-test-setup';
import { EditorSession } from '../../../src/building-control/ui/frontend/editor/building-editor-state';

const buildingId = '12345678-1234-1234-1234-123456789abc';
const design = { revision: 1, width: 20, depth: 20, floors: [
  { id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }
] };
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

afterEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

function server() {
  let revision = 1, saved = structuredClone(design);
  let finishSave: () => void = () => { throw new Error('No save pending'); };
  let markStarted!: () => void;
  const saveStarted = new Promise<void>(resolve => { markStarted = resolve; });
  let failFence = false;
  const snapshot = () => ({ design: saved, activeDesign: saved, editRevision: revision, activationStatus: 'active', cleanup: [] });
  const fetcher = vi.fn(async (url: string, options?: RequestInit): Promise<Response> => {
    if (url.endsWith('/save')) {
      const body = JSON.parse(String(options?.body)) as { expectedRevision: number; design: typeof design };
      return new Promise(resolve => {
        finishSave = () => {
          if (revision !== body.expectedRevision) return resolve(reply({ detail: 'Revision conflict' }, 409));
          saved = { ...body.design, revision: ++revision };
          resolve(reply(snapshot()));
        };
        markStarted();
      });
    }
    if (url.endsWith('/reconcile')) {
      if (failFence) return reply({ detail: 'Fence unavailable' }, 503);
      const { expectedRevision } = JSON.parse(String(options?.body)) as { expectedRevision: number };
      if (expectedRevision > revision) return reply({ detail: 'Revision conflict' }, 409);
      if (expectedRevision === revision) revision++;
      return reply(snapshot());
    }
    return reply(snapshot());
  });
  return {
    fetcher, saveStarted, finishSave: () => finishSave(), failFence: (value: boolean) => { failFence = value; },
    get revision() { return revision; }, get saved() { return saved; }
  };
}

it.each(['save', 'fence'])('reconciles an interrupted save when the %s wins', async winner => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const session = new EditorSession(backend.fetcher);
  await session.open();
  session.edit(value => { value.width = 22; });
  const saving = session.save();
  const rejected = expect(saving).rejects.toThrow('interrupted');
  await backend.saveStarted;
  const key = await registryKey(buildingId);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(key)!).entries)).toHaveLength(1);
  session.cancelRequests();
  await rejected;
  expect(session.design?.width).toBe(22);
  expect(session.saveUncertain).toBe(true);
  const reopened = new EditorSession(backend.fetcher);
  await reopened.open();
  expect(reopened.conflict).toBe(true);
  expect(backend.fetcher.mock.calls.map(([url]) => url.split('/').pop()))
    .toEqual(['building-editor', 'save', 'building-editor']);
  if (winner === 'save') backend.finishSave();
  await reopened.useCurrent();
  expect(reopened.saveUncertain).toBe(false);
  expect(reopened.design?.width).toBe(winner === 'save' ? 22 : 20);
  if (winner === 'fence') backend.finishSave();
  await Promise.resolve();
  expect(backend.saved.width).toBe(winner === 'save' ? 22 : 20);
  expect(backend.revision).toBe(2);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(key)!).entries)).toHaveLength(0);
});

it('retains the draft and pending marker when reconciliation fails and retries explicitly', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const session = new EditorSession(backend.fetcher);
  await session.open();
  session.edit(value => { value.width = 22; });
  const saving = session.save();
  const rejected = expect(saving).rejects.toThrow('interrupted');
  await backend.saveStarted;
  session.cancelRequests();
  await rejected;
  backend.failFence(true);
  await expect(session.useCurrent()).rejects.toThrow('Fence unavailable');
  expect(session.saveUncertain).toBe(true);
  expect(session.conflict).toBe(true);
  expect(session.design?.width).toBe(22);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(await registryKey(buildingId))!).entries)).toHaveLength(1);
  backend.failFence(false);
  await session.useCurrent();
  backend.finishSave();
  expect(backend.saved.width).toBe(20);
  expect(session.saveUncertain).toBe(false);
});

it('releases the cross-tab lock when a stalled recovery is canceled', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  let markStalled!: () => void, releaseStalled!: (response: Response) => void, fenceCalls = 0;
  const stalled = new Promise<void>(resolve => { markStalled = resolve; });
  const fetcher = vi.fn(async (url: string, options?: RequestInit): Promise<Response> => {
    if (url.endsWith('/reconcile') && ++fenceCalls === 1)
      return new Promise(resolve => { releaseStalled = resolve; markStalled(); });
    return backend.fetcher(url, options);
  });
  const first = new EditorSession(fetcher);
  await first.open();
  first.edit(value => { value.width = 22; });
  const saving = first.save();
  const saveRejected = expect(saving).rejects.toThrow('interrupted');
  await backend.saveStarted;
  first.cancelRequests();
  await saveRejected;

  const recovery = first.useCurrent();
  const recoveryRejected = expect(recovery).rejects.toThrow('interrupted');
  await stalled;
  const before = lockSnapshot();
  expect(before.active).toBe(1);
  expect(before.waiting).toBe(0);
  const queued = nextLockRequest();
  const second = new EditorSession(fetcher);
  const opening = second.open();
  await queued;
  expect(lockSnapshot()).toEqual({ active: 1, waiting: 1, entered: before.entered });
  first.cancelRequests();
  await recoveryRejected;
  expect(first.saveUncertain).toBe(true);
  expect(first.conflict).toBe(true);
  expect(first.design?.width).toBe(22);
  await opening;
  expect(lockSnapshot()).toEqual({ active: 0, waiting: 0, entered: before.entered + 1 });
  expect(second.editRevision).toBe(1);
  expect(second.conflict).toBe(true);
  expect(second.design?.width).toBe(20);
  await second.useCurrent();
  expect(second.editRevision).toBe(2);
  backend.finishSave();
  releaseStalled(reply({ design, activeDesign: design, editRevision: 2, activationStatus: 'active', cleanup: [] }));
  await Promise.resolve();
  expect(first.saveUncertain).toBe(true);
  expect(first.design?.width).toBe(22);
  expect(backend.saved.width).toBe(20);
});

it('opens pending saves read-only and fences them only after explicit recovery', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const first = new EditorSession(backend.fetcher);
  await first.open();
  first.edit(value => { value.width = 22; });
  const saving = first.save();
  const rejected = expect(saving).rejects.toThrow('interrupted');
  await backend.saveStarted;
  first.dispose();
  await rejected;
  const reopened = new EditorSession(backend.fetcher);
  await reopened.open();
  expect(backend.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['building-editor', 'save', 'building-editor']);
  expect(backend.fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'POST', 'GET']);
  expect(reopened.conflict).toBe(true);
  await reopened.useCurrent();
  backend.finishSave();
  expect(reopened.design?.width).toBe(20);
  expect(backend.saved.width).toBe(20);
  expect(backend.fetcher.mock.calls.map(([url]) => url.split('/').pop()))
    .toEqual(['building-editor', 'save', 'building-editor', 'reconcile']);
  expect(backend.fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'POST', 'GET', 'POST']);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(await registryKey(buildingId))!).entries)).toHaveLength(0);
});

it('keeps a pending save visible after read-only open when explicit recovery fails', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const first = new EditorSession(backend.fetcher);
  await first.open();
  first.edit(value => { value.width = 22; });
  const saving = first.save();
  const rejected = expect(saving).rejects.toThrow('interrupted');
  await backend.saveStarted;
  first.dispose();
  await rejected;
  backend.failFence(true);
  const reopened = new EditorSession(backend.fetcher);
  await reopened.open();
  expect(reopened.design?.width).toBe(20);
  expect(reopened.conflict).toBe(true);
  await expect(reopened.useCurrent()).rejects.toThrow('Fence unavailable');
  expect(reopened.conflict).toBe(true);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(await registryKey(buildingId))!).entries)).toHaveLength(1);
  expect(backend.fetcher.mock.calls.map(([url]) => url.split('/').pop()))
    .toEqual(['building-editor', 'save', 'building-editor', 'reconcile']);
  backend.failFence(false);
  await reopened.useCurrent();
  backend.finishSave();
  expect(reopened.design?.width).toBe(20);
  expect(backend.saved.width).toBe(20);
});

it('does not send a save when durable recovery metadata cannot be stored', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const session = new EditorSession(backend.fetcher);
  await session.open();
  session.edit(value => { value.width = 22; });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
  await expect(session.save()).rejects.toThrow('Storage unavailable');
  expect(backend.fetcher).toHaveBeenCalledTimes(1);
  expect(session.design?.width).toBe(22);
});

it.each(['success', 'rejected'])('retains the draft and uncertainty if marker removal fails after a %s response', async outcome => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const designState = { design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] };
  let markStarted!: () => void, finish!: (value: Response) => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let revision = 1;
  const request = vi.fn(async (url: string): Promise<Response> => {
    if (url.endsWith('/save')) return new Promise(resolve => { finish = resolve; markStarted(); });
    if (url.endsWith('/reconcile')) {
      revision++;
      return reply({ ...designState, editRevision: revision });
    }
    return reply(designState);
  });
  const session = new EditorSession(request);
  await session.open();
  session.edit(value => { value.width = 22; });
  const saving = session.save();
  await started;
  const original = Storage.prototype.setItem;
  const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    const data = JSON.parse(value) as { entries?: Record<string, number> };
    if (key.startsWith('devices:editor-pending-v2:') && data.entries && !Object.keys(data.entries).length)
      throw new Error('Storage removal failed');
    return original.call(this, key, value);
  });
  const rejected = expect(saving).rejects.toThrow(outcome === 'success' ? 'Storage removal failed' : 'Invalid design');
  if (outcome === 'success') {
    revision = 2;
    finish(reply({ ...designState, design: { ...design, width: 22, revision: 2 }, editRevision: 2 }));
  } else finish(reply({ detail: 'Invalid design' }, 400));
  await rejected;
  expect(session.saveUncertain).toBe(true);
  expect(session.conflict).toBe(true);
  expect(session.design?.width).toBe(22);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(await registryKey(buildingId))!).entries)).toHaveLength(1);
  failure.mockRestore();
  await session.useCurrent();
  expect(session.saveUncertain).toBe(false);
});

it('keeps a different tab’s pending save blocked until explicit recovery fences it', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const first = new EditorSession(backend.fetcher);
  await first.open();
  first.edit(value => { value.width = 22; });
  const saving = first.save();
  const rejected = expect(saving).rejects.toThrow('Revision conflict');
  await backend.saveStarted;
  const second = new EditorSession(backend.fetcher);
  await second.open();
  expect(second.conflict).toBe(true);
  expect(second.editRevision).toBe(1);
  await second.useCurrent();
  expect(second.editRevision).toBe(2);
  backend.finishSave();
  await rejected;
  expect(second.design?.width).toBe(20);
  expect(backend.saved.width).toBe(20);
  expect(backend.fetcher.mock.calls.map(([url]) => url.split('/').pop()))
    .toEqual(['building-editor', 'save', 'building-editor', 'reconcile']);
});

it('prevents a save dispatch from racing past a locked marker snapshot and read', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  let hold = false, release!: (value: Response) => void, started!: () => void;
  const readStarted = new Promise<void>(resolve => { started = resolve; });
  const request = vi.fn(async (url: string, options?: RequestInit): Promise<Response> => {
    if (hold && url.endsWith('/building-editor')) {
      hold = false;
      return new Promise(resolve => { release = resolve; started(); });
    }
    return backend.fetcher(url, options);
  });
  const first = new EditorSession(request), second = new EditorSession(request);
  await first.open();
  first.edit(value => { value.width = 22; });
  hold = true;
  const opening = second.open();
  await readStarted;
  const queued = nextLockRequest();
  const saving = first.save();
  await queued;
  expect(request.mock.calls.some(([url]) => url.endsWith('/save'))).toBe(false);
  release(reply({ design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] }));
  await opening;
  await backend.saveStarted;
  backend.finishSave();
  await saving;
  expect(backend.saved.width).toBe(22);
});

it('retains a second pending marker when another save rejects and unrelated storage changes during recovery', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const designState = { design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] };
  let firstReply!: (value: Response) => void, secondReply!: (value: Response) => void;
  let notifyFirst!: () => void, notifySecond!: () => void, saves = 0, revision = 1;
  const firstStarted = new Promise<void>(resolve => { notifyFirst = resolve; });
  const secondStarted = new Promise<void>(resolve => { notifySecond = resolve; });
  const request = vi.fn(async (url: string): Promise<Response> => {
    if (url.endsWith('/save')) return new Promise(resolve => {
      if (++saves === 1) { firstReply = resolve; notifyFirst(); }
      else { secondReply = resolve; notifySecond(); }
    });
    if (url.endsWith('/reconcile')) return reply({ ...designState, editRevision: ++revision });
    return reply(designState);
  });
  const first = new EditorSession(request), second = new EditorSession(request);
  await first.open();
  await second.open();
  first.edit(value => { value.width = 21; });
  second.edit(value => { value.width = 22; });
  const firstSave = first.save();
  const firstRejected = expect(firstSave).rejects.toThrow('Invalid design');
  await firstStarted;
  const secondSave = second.save();
  const secondRejected = expect(secondSave).rejects.toThrow('Revision conflict');
  await secondStarted;
  firstReply(reply({ detail: 'Invalid design' }, 400));
  await firstRejected;
  const key = await registryKey(buildingId);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(key)!).entries)).toHaveLength(1);
  window.localStorage.setItem('unrelated-key', 'value');
  const getItem = Storage.prototype.getItem;
  const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, name) {
    if (name === key) this.removeItem('unrelated-key');
    return getItem.call(this, name);
  });
  const keySpy = vi.spyOn(Storage.prototype, 'key').mockImplementation(() => { throw new Error('Enumeration is unsafe'); });
  const third = new EditorSession(request);
  await third.open();
  expect(keySpy).not.toHaveBeenCalled();
  getSpy.mockRestore();
  expect(revision).toBe(1);
  expect(third.editRevision).toBe(1);
  expect(third.conflict).toBe(true);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(key)!).entries)).toHaveLength(1);
  await third.useCurrent();
  expect(revision).toBe(2);
  expect(third.editRevision).toBe(2);
  secondReply(reply({ detail: 'Revision conflict' }, 409));
  await secondRejected;
});

it('migrates legacy pending markers read-only and fences them after explicit recovery', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const key = await registryKey(buildingId);
  window.localStorage.removeItem(key);
  const legacy = `devices:editor-pending:${buildingId}:legacy`;
  window.localStorage.setItem(legacy, '1');
  const backend = server();
  const session = new EditorSession(backend.fetcher);
  await session.open();
  expect(session.editRevision).toBe(1);
  expect(session.conflict).toBe(true);
  expect(window.localStorage.getItem(legacy)).toBe('1');
  await session.useCurrent();
  expect(session.editRevision).toBe(2);
  expect(window.localStorage.getItem(legacy)).toBeNull();
  expect(Object.keys(window.localStorage).some(name => name.includes(buildingId))).toBe(false);
  expect(backend.fetcher.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['building-editor', 'reconcile']);
});

it('fails closed without cross-tab locks', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  const backend = server();
  const session = new EditorSession(backend.fetcher);
  await expect(session.open()).rejects.toThrow('cross-tab locks');
  expect(backend.fetcher).not.toHaveBeenCalled();
});

it('cancels a queued save without dispatching it after the lock is released', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  let hold = false, release!: (value: Response) => void, started!: () => void;
  const readStarted = new Promise<void>(resolve => { started = resolve; });
  const request = vi.fn(async (url: string, options?: RequestInit): Promise<Response> => {
    if (hold && url.endsWith('/building-editor')) {
      hold = false;
      return new Promise(resolve => { release = resolve; started(); });
    }
    return backend.fetcher(url, options);
  });
  const first = new EditorSession(request), second = new EditorSession(request);
  await first.open();
  first.edit(value => { value.width = 22; });
  hold = true;
  const opening = second.open();
  await readStarted;
  const queued = nextLockRequest();
  const saving = first.save();
  const rejected = expect(saving).rejects.toThrow('interrupted');
  await queued;
  first.cancelRequests();
  await rejected;
  release(reply({ design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] }));
  await opening;
  await Promise.resolve();
  expect(request.mock.calls.some(([url]) => url.endsWith('/save'))).toBe(false);
  expect(first.design?.width).toBe(22);
});

it('retains a recoverable marker if access is lost between recording and dispatch', async () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  const backend = server();
  const session = new EditorSession(backend.fetcher);
  await session.open();
  session.edit(value => { value.width = 22; });
  const original = Storage.prototype.setItem;
  const setter = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    original.call(this, key, value);
    if (key.startsWith('devices:editor-pending-v2:') &&
        Object.keys((JSON.parse(value) as { entries: Record<string, number> }).entries).length)
      session.cancelRequests();
  });
  await expect(session.save()).rejects.toThrow('interrupted');
  setter.mockRestore();
  expect(session.saveUncertain).toBe(true);
  expect(session.design?.width).toBe(22);
  expect(backend.fetcher.mock.calls.some(([url]) => url.endsWith('/save'))).toBe(false);
  expect(Object.keys(JSON.parse(window.localStorage.getItem(await registryKey(buildingId))!).entries)).toHaveLength(1);
  await session.useCurrent();
  expect(session.saveUncertain).toBe(false);
  expect(backend.revision).toBe(2);
});
