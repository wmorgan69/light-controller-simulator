import React from 'react';
import { webcrypto } from 'node:crypto';
import './editor-lock-test-setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import BuildingEditor from '../../../src/building-control/ui/frontend/editor/BuildingEditor';
import { fetchWithAuthentication } from '../../../src/building-control/ui/frontend/shared/auth-session';
import { AccountBoundary, useAccountActive } from '../../../src/shared/frontend/account';
import { installSessionBinding } from '../../../src/shared/frontend/session-binding';
import { EditorSession } from '../../../src/building-control/ui/frontend/editor/building-editor-state';
import { createMutationAccess } from '../../../src/building-control/ui/frontend/shared/mutation-access';
import { apiPath } from '../../../src/building-control/ui/frontend/shared/api-path.js';
import type {
  BuildingDesign,
  BuildingEditorStateDto,
  MutationAccess
} from '../../../src/building-control/ui/frontend/editor/BuildingEditor.types.js';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
let uninstallSessionBinding: (() => void) | null = null;

beforeEach(() => window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}&editDesign=1`));

type EditorFetcher = (url: string, options?: RequestInit) => Promise<Response>;
type ReleaseResponse = (value: Response) => void;
type IntervalCallback = Parameters<typeof globalThis.setInterval>[0];

const design: BuildingDesign = {
  revision: 1, width: 20, depth: 20,
  floors: [{
    id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0,
    rooms: [], walkways: [], stairs: []
  }]
};
const state = (value: BuildingDesign = design, editRevision = 1): BuildingEditorStateDto => ({
  design: value, activeDesign: value, editRevision, activationStatus: 'active', cleanup: []
});
const response = (value: unknown, status = 200): Response =>
  new Response(status === 204 ? null : JSON.stringify(value), { status });

function fetchMock(implementation: EditorFetcher = async () => response(null)) {
  return vi.fn(implementation);
}

function required<T extends Element>(element: T | null): T {
  if (!element) throw new Error('Expected element to exist');
  return element;
}

function query<T extends Element = Element>(parent: ParentNode, selector: string): T {
  return required(parent.querySelector<T>(selector));
}

function requiredValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Expected value to exist');
  return value;
}

function accountResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200 });
}

function delayedBodyResponse(readText: () => Promise<string>): Response {
  const result = new Response(null, { status: 200 });
  Object.defineProperty(result, 'text', { value: readText });
  return result;
}

function jsonBody(options: RequestInit | undefined): unknown {
  if (typeof options?.body !== 'string') throw new Error('Expected a JSON request body');
  return JSON.parse(options.body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isBuildingDesign(value: unknown): value is BuildingDesign {
  if (!isRecord(value) || typeof value.revision !== 'number' || typeof value.width !== 'number' ||
      typeof value.depth !== 'number' || !Array.isArray(value.floors)) return false;
  const isDevice = (item: unknown): boolean => isRecord(item) && typeof item.id === 'string' &&
    typeof item.x === 'number' && typeof item.z === 'number';
  return value.floors.every(floor => isRecord(floor) && typeof floor.id === 'string' &&
    typeof floor.number === 'number' && typeof floor.controllerId === 'string' &&
    typeof floor.controllerX === 'number' && typeof floor.controllerZ === 'number' &&
    Array.isArray(floor.rooms) && floor.rooms.every(room => isRecord(room) &&
      typeof room.id === 'string' && typeof room.name === 'string' &&
      typeof room.x === 'number' && typeof room.z === 'number' &&
      typeof room.width === 'number' && typeof room.depth === 'number' &&
      isDevice(room.sensor) && Array.isArray(room.doors) && room.doors.every(isDevice) &&
      Array.isArray(room.lights) && room.lights.every(isDevice)) &&
    (floor.walkways == null || (Array.isArray(floor.walkways) && floor.walkways.every(isDevice))) &&
    (floor.stairs == null || (Array.isArray(floor.stairs) && floor.stairs.every(isDevice))));
}

function saveBody(options: RequestInit | undefined): { expectedRevision: number; design: BuildingDesign } {
  if (typeof options?.body !== 'string') throw new Error('Expected a JSON request body');
  const value: unknown = JSON.parse(options.body);
  if (!isRecord(value) || typeof value.expectedRevision !== 'number' || !isBuildingDesign(value.design))
    throw new Error('Expected a building editor save request');
  return { expectedRevision: value.expectedRevision, design: value.design };
}

function configurePlan(plan: SVGSVGElement): void {
  Object.defineProperty(plan, 'getScreenCTM', { value: () => ({ inverse: () => ({}) }) });
  Object.defineProperty(plan, 'createSVGPoint', {
    value: () => ({ x: 0, y: 0, matrixTransform() { return { x: this.x, y: this.y }; } })
  });
  Object.defineProperty(plan, 'setPointerCapture', { value: vi.fn() });
  Object.defineProperty(plan, 'hasPointerCapture', { value: () => false });
}

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly isPrimary: boolean;

  constructor(type: string, options: PointerEventInit = {}) {
    super(type, options);
    this.pointerId = options.pointerId ?? 0;
    this.isPrimary = options.isPrimary ?? true;
  }
}

afterEach(() => {
  cleanup();
  uninstallSessionBinding?.();
  uninstallSessionBinding = null;
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openEditor(
  request: MutationAccess['request'],
  onActivated: () => void | Promise<void> = () => {}
) {
  const unsubscribe = vi.fn();
  render(<BuildingEditor mutationAccess={{ editorAllowed: true, editorMessage: 'Available', request, subscribe: () => unsubscribe }} onActivated={onActivated} />);
  await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and activate' });
  return unsubscribe;
}

function RefreshingEditor({ access }: { access: ReturnType<typeof createMutationAccess> }) {
  const active = useAccountActive();
  React.useEffect(() => {
    if (active) void access.refresh();
  }, [active, access]);
  return <BuildingEditor mutationAccess={access} />;
}

describe('building editor', () => {
  it('keeps local editor drafts available without MFA but hides them on role demotion', async () => {
    let role = 'editor', mfa = true, editorReads = 0, writes = 0;
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
      if (String(input) === apiPath('/api/capabilities'))
        return response({ role, mutationsAllowed: true, editorAllowed: role === 'editor',
          editorMfaRequired: role === 'editor' && !mfa, ownerAllowed: false });
      if (options?.method === 'POST') writes++;
      else editorReads++;
      return response(state());
    });
    const access = createMutationAccess(fetcher);
    await access.refresh();
    window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}&editDesign=1`);
    render(<BuildingEditor mutationAccess={access} />);
    const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    expect(window.location.search).toBe(`?buildingId=${buildingId}&editDesign=1`);
    fireEvent.change(draft, { target: { value: '22' } });
    draft.focus();
    const content = required(draft.closest<HTMLElement>('[data-protected-content]'));
    mfa = false;
    await act(async () => { await access.refresh(); });
    expect(content.hidden).toBe(false);
    expect(screen.getByRole('button', { name: 'Export local design' })).toBeTruthy();
    expect(screen.queryByText(/Verify with multi-factor authentication/)).toBeNull();
    const readsOnLoss = editorReads;
    role = 'viewer';
    await act(async () => { await access.refresh(); });
    expect(content.hidden).toBe(true);
    expect(screen.getByRole('status').textContent).toMatch(/not currently authorized/);
    expect(editorReads).toBe(readsOnLoss);
    role = 'editor';
    mfa = true;
    await act(async () => { await access.refresh(); });
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('22');
    expect(writes).toBe(0);
    expect(screen.getByRole('button', { name: 'Export local design' })).toBeTruthy();
  });

  it('retains the editor draft through Save-time MFA and requires an explicit retry', async () => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let mfaRequired = true, saves = 0;
    let finishVerification: () => void = () => { throw new Error('Verification polling has not started'); };
    let expectedSession = 'A'.repeat(43);
    const savedDesigns: BuildingDesign[] = [];
    const request = vi.fn(async (input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === apiPath('/api/capabilities'))
        return response({ role: 'editor', mutationsAllowed: true, editorAllowed: true,
          editorMfaRequired: mfaRequired, ownerAllowed: false });
      if (url.endsWith('/save')) {
        saves++;
        const savedDesign = saveBody(options).design;
        savedDesigns.push(savedDesign);
        return response(state(savedDesign, 2));
      }
      return response(state());
    });
    const access = createMutationAccess(request);
    const popup = {
      opener: window as Window | null,
      location: { replace: vi.fn() },
      close: vi.fn(),
      focus: vi.fn(),
      closed: false
    };
    vi.stubGlobal('crypto', webcrypto);
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === '/auth/session-context')
        return response({ accountId: profile.userId, expectedSession });
      if (url === '/api/accounts/me') {
        const requestSession = new Headers(options?.headers).get('X-Expected-Session');
        return requestSession === expectedSession ? accountResponse(profile)
          : response({ code: 'session_context_mismatch' }, 409);
      }
      if (url === '/auth/mfa/popup')
        return response({ authorizationUrl: 'https://identity.example.test/authorize' });
      if (url === '/auth/mfa/popup/status') {
        return new Promise<Response>(resolve => {
          finishVerification = () => {
            expectedSession = 'B'.repeat(43);
            resolve(response({ status: 'completed' }));
          };
        });
      }
      return response({}, 404);
    }));
    uninstallSessionBinding = installSessionBinding();

    render(<AccountBoundary>{() => <RefreshingEditor access={access} />}</AccountBoundary>);
    const width = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    fireEvent.change(width, { target: { value: '22' } });
    fireEvent.click(within(required(width.closest<HTMLFormElement>('form'))).getByRole('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and activate' }));

    await waitFor(() => expect(popup.location.replace).toHaveBeenCalledOnce());
    expect(saves).toBe(0);
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('22');

    mfaRequired = false;
    finishVerification();
    await screen.findByText(/Nothing was saved automatically/);
    expect(saves).toBe(0);
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('22');

    fireEvent.click(screen.getByRole('button', { name: 'Save and activate' }));
    await waitFor(() => expect(saves).toBe(1));
    expect(savedDesigns[0]?.width).toBe(22);
  });

  it.each(['poll-first', 'recovery-first'])('keeps status stale while overlapping conflict recovery remains pending (%s)', async order => {
    let releasePoll: ReleaseResponse = () => {}, releaseRecovery: ReleaseResponse = () => {}, releaseFresh: ReleaseResponse = () => {};
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 4) return new Promise(resolve => { releaseFresh = resolve; });
      if ((request.mock.calls.length === 2) === (order === 'poll-first'))
        return new Promise(resolve => { releasePoll = resolve; });
      return new Promise(resolve => { releaseRecovery = resolve; });
    });
    const session = new EditorSession(request);
    await session.open();
    let poll, recovery;
    if (order === 'poll-first') {
      poll = session.refreshStatus();
      recovery = session.useCurrent();
    } else {
      recovery = session.useCurrent();
      poll = session.refreshStatus();
    }
    expect(session.statusStale).toBe(true);
    releasePoll(response(state()));
    await poll;
    expect(session.statusStale).toBe(true);
    releaseRecovery(response({ ...state(), editRevision: 2 }));
    await recovery;
    expect(session.statusStale).toBe(true);
    await waitFor(() => expect(releaseFresh).toBeTypeOf('function'));
    releaseFresh(response(state()));
    await waitFor(() => expect(session.statusStale).toBe(false));
  });

  it('rechecks after an overlapping recovery fails without discarding the local draft', async () => {
    let releasePoll: ReleaseResponse = () => {}, releaseRecovery: ReleaseResponse = () => {}, releaseFresh: ReleaseResponse = () => {};
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 4) return new Promise(resolve => { releaseFresh = resolve; });
      if (request.mock.calls.length === 3) return new Promise(resolve => { releasePoll = resolve; });
      return new Promise(resolve => { releaseRecovery = resolve; });
    });
    const session = new EditorSession(request);
    await session.open();
    session.edit(value => { value.width = 22; });
    session.conflict = true;
    const recovery = session.useCurrent();
    const poll = session.refreshStatus();
    releasePoll(response(state()));
    await poll;
    expect(session.statusStale).toBe(true);
    releaseRecovery(response({ detail: 'Recovery unavailable' }, 503));
    await expect(recovery).rejects.toThrow('Recovery unavailable');
    expect(requiredValue(session.design).width).toBe(22);
    expect(session.conflict).toBe(true);
    expect(session.statusStale).toBe(true);
    await waitFor(() => expect(releaseFresh).toBeTypeOf('function'));
    releaseFresh(response(state()));
    await waitFor(() => expect(session.statusStale).toBe(false));
    expect(requiredValue(session.design).width).toBe(22);
  });

  it('hides old status after a poll finishes while conflict recovery is still pending', async () => {
    let tick: Parameters<typeof window.setInterval>[0] = () => {}, releaseRecovery: ReleaseResponse = () => {}, releasePoll: ReleaseResponse = () => {}, releaseFresh: ReleaseResponse = () => {}, reads = 0;
    const initial = { ...state(), activationStatus: 'failed', cleanup: [{ status: 'Failed' }] };
    const originalSetInterval = window.setInterval, originalClearInterval = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay === 20000) { tick = callback; return 42; }
      return originalSetInterval(callback, delay);
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => { if (id !== 42) originalClearInterval(id); });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const request = fetchMock((url, options) => {
      if (url.endsWith('/save')) return Promise.resolve(response({ detail: 'Revision conflict' }, 409));
      reads++;
      if (reads === 1) return Promise.resolve(response(initial));
      if (reads === 2) return new Promise(resolve => { releaseRecovery = resolve; });
      if (reads === 3) return new Promise(resolve => { releasePoll = resolve; });
      return new Promise(resolve => { releaseFresh = resolve; });
    });
    await openEditor(request);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await screen.findByText(/The saved design changed/);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Discard local changes and load saved design' }));
    await waitFor(() => expect(releaseRecovery).toBeTypeOf('function'));
    await act(async () => { tick(); });
    await act(async () => { releasePoll(response(initial)); });
    expect(screen.queryByText('Design status details')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry controller cleanup' })).toBeNull();
    expect(screen.getByText(/status is out of date/)).toBeTruthy();
    await act(async () => { releaseRecovery(response(state())); });
    await waitFor(() => expect(releaseFresh).toBeTypeOf('function'));
    expect(screen.queryByText('Design status details')).toBeNull();
    await act(async () => { releaseFresh(response(state())); });
    await screen.findByText('Design status details');
  });

  it('rechecks after overlap when the later-started poll contains an older server snapshot', async () => {
    let releaseRecovery: ReleaseResponse = () => {}, releaseFresh: ReleaseResponse = () => {};
    const newest = { ...state(), editRevision: 2, activationStatus: 'failed',
      cleanup: [{ controllerId: 'old', activeRevision: 1, status: 'Failed' }] };
    const older = { ...state(), activationStatus: 'active', cleanup: [] };
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) return new Promise(resolve => { releaseRecovery = resolve; });
      if (request.mock.calls.length === 3) return Promise.resolve(response(older));
      return new Promise(resolve => { releaseFresh = resolve; });
    });
    const session = new EditorSession(request);
    await session.open();
    const recovery = session.useCurrent();
    await session.refreshStatus();
    releaseRecovery(response(newest));
    await recovery;
    expect(session.editRevision).toBe(2);
    expect(session.statusStale).toBe(true);
    await waitFor(() => expect(releaseFresh).toBeTypeOf('function'));
    releaseFresh(response(newest));
    await waitFor(() => expect(session.statusStale).toBe(false));
    expect(session.activationStatus).toBe('failed');
    expect(requiredValue(session.cleanup)[0].status).toBe('Failed');
    expect(session.statusStale).toBe(false);
  });

  it('rechecks after overlap when the earlier-started poll contains a newer server snapshot', async () => {
    let releasePoll: ReleaseResponse = () => {}, releaseRecovery: ReleaseResponse = () => {}, releaseFresh: ReleaseResponse = () => {};
    const older = { ...state(), editRevision: 2, activationStatus: 'failed' };
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) return new Promise(resolve => { releasePoll = resolve; });
      if (request.mock.calls.length === 3) return new Promise(resolve => { releaseRecovery = resolve; });
      return new Promise(resolve => { releaseFresh = resolve; });
    });
    const session = new EditorSession(request);
    await session.open();
    const poll = session.refreshStatus();
    const recovery = session.useCurrent();
    releaseRecovery(response(older));
    await recovery;
    expect(session.statusStale).toBe(true);
    await waitFor(() => expect(releaseFresh).toBeTypeOf('function'));
    releasePoll(response(state()));
    await Promise.resolve();
    expect(session.statusStale).toBe(true);
    releaseFresh(response(state()));
    await poll;
    await waitFor(() => expect(session.statusStale).toBe(false));
    expect(session.activationStatus).toBe('active');
  });

  it('rechecks status if conflict recovery supersedes a newer poll still in flight', async () => {
    let releaseRecovery: ReleaseResponse = () => {}, releasePoll: ReleaseResponse = () => {}, releaseFresh: ReleaseResponse = () => {};
    const older = { ...state(), editRevision: 2, activationStatus: 'failed' };
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) return new Promise(resolve => { releaseRecovery = resolve; });
      if (request.mock.calls.length === 3) return new Promise(resolve => { releasePoll = resolve; });
      return new Promise(resolve => { releaseFresh = resolve; });
    });
    const session = new EditorSession(request);
    await session.open();
    const recovery = session.useCurrent();
    const poll = session.refreshStatus();
    releaseRecovery(response(older));
    await recovery;
    expect(session.statusStale).toBe(true);
    await waitFor(() => expect(releaseFresh).toBeTypeOf('function'));
    releasePoll(response(state()));
    await Promise.resolve();
    expect(session.statusStale).toBe(true);
    releaseFresh(response(state()));
    await poll;
    await waitFor(() => expect(session.statusStale).toBe(false));
    expect(session.activationStatus).toBe('active');
  });

  it.each([
    ['Retry activation', { activationStatus: 'active', cleanup: [{ status: 'Failed' }] }],
    ['Retry controller cleanup', { activationStatus: 'failed', cleanup: [] }]
  ])('moves focus when a successful poll removes %s', async (label, updated) => {
    let tick: Parameters<typeof window.setInterval>[0] = () => {}, releaseStatus: ReleaseResponse = () => {};
    const initial = { ...state(), activationStatus: 'failed', cleanup: [{ status: 'Failed' }] };
    const originalSetInterval = window.setInterval, originalClearInterval = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay === 20000) { tick = callback; return 42; }
      return originalSetInterval(callback, delay);
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => { if (id !== 42) originalClearInterval(id); });
    const request = fetchMock(() => request.mock.calls.length === 1
      ? Promise.resolve(response(initial)) : new Promise(resolve => { releaseStatus = resolve; }));
    await openEditor(request);
    screen.getByRole<HTMLButtonElement>('button', { name: label }).focus();
    await act(async () => { tick(); });
    await act(async () => { releaseStatus(response({ ...state(), ...updated })); });
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(document.activeElement).toBe(screen.getByText('Design status details'));
  });

  it.each([
    ['Retry activation', { activationStatus: 'failed', cleanup: [] }],
    ['Retry controller cleanup', { activationStatus: 'active', cleanup: [{ status: 'Failed' }] }]
  ])('keeps focus on %s when a successful poll removes only the other action', async (label, updated) => {
    let tick: Parameters<typeof window.setInterval>[0] = () => {}, releaseStatus: ReleaseResponse = () => {};
    const initial = { ...state(), activationStatus: 'failed', cleanup: [{ status: 'Failed' }] };
    const originalSetInterval = window.setInterval, originalClearInterval = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay === 20000) { tick = callback; return 42; }
      return originalSetInterval(callback, delay);
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => { if (id !== 42) originalClearInterval(id); });
    const request = fetchMock(() => request.mock.calls.length === 1
      ? Promise.resolve(response(initial)) : new Promise(resolve => { releaseStatus = resolve; }));
    await openEditor(request);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: label });
    button.focus();
    await act(async () => { tick(); });
    await act(async () => { releaseStatus(response({ ...state(), ...updated })); });
    expect(document.activeElement).toBe(button);
  });

  it('does not let an older status read overwrite a newer conflict recovery snapshot', async () => {
    let releaseOld: ReleaseResponse = () => {}, oldSignal: AbortSignal | null | undefined;
    const newest = { ...state(), editRevision: 2, activationStatus: 'failed',
      cleanup: [{ controllerId: 'old', activeRevision: 1, status: 'Failed' }] };
    const request = fetchMock((_url, options) => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) {
        oldSignal = options?.signal;
        return new Promise(resolve => { releaseOld = resolve; });
      }
      return Promise.resolve(response(newest));
    });
    const session = new EditorSession(request);
    await session.open();
    const oldRead = session.refreshStatus();
    await session.useCurrent();
    expect(requiredValue(oldSignal).aborted).toBe(true);
    releaseOld(response(state()));
    await oldRead;
    expect(session.editRevision).toBe(2);
    expect(session.activationStatus).toBe('failed');
    expect(requiredValue(session.cleanup)[0].status).toBe('Failed');
  });

  it('does not mark stale status fresh from a cancelled read after conflict recovery', async () => {
    let releaseOld: ReleaseResponse = () => {}, releaseLatest: ReleaseResponse = () => {};
    const newest = { ...state(), editRevision: 2, activationStatus: 'failed' };
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) return new Promise(resolve => { releaseOld = resolve; });
      if (request.mock.calls.length === 3) return Promise.resolve(response(newest));
      return new Promise(resolve => { releaseLatest = resolve; });
    });
    const session = new EditorSession(request);
    await session.open();
    session.markStatusStale();
    const oldRead = session.refreshStatus();
    await session.useCurrent();
    await waitFor(() => expect(releaseLatest).toBeTypeOf('function'));
    releaseOld(response(state()));
    await Promise.resolve();
    expect(session.statusStale).toBe(true);
    expect(session.activationStatus).toBe('failed');
    releaseLatest(response(newest));
    await oldRead;
    await waitFor(() => expect(session.statusStale).toBe(false));
    expect(session.activationStatus).toBe('failed');
  });

  it.each(['Retry activation', 'Retry controller cleanup', 'Design status details'])(
    'moves focus when polling failure removes %s', async label => {
      const failed = { ...state(), activationStatus: 'failed',
        cleanup: [{ controllerId: 'old', activeRevision: 1, status: 'Failed' }] };
      let tick: Parameters<typeof window.setInterval>[0] = () => {}, releaseStatus: ReleaseResponse = () => {};
      const originalSetInterval = window.setInterval, originalClearInterval = window.clearInterval;
      vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
        if (delay === 20000) { tick = callback; return 42; }
        return originalSetInterval(callback, delay);
      });
      vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => { if (id !== 42) originalClearInterval(id); });
      const request = fetchMock(() => request.mock.calls.length === 1
        ? Promise.resolve(response(failed)) : new Promise(resolve => { releaseStatus = resolve; }));
      await openEditor(request);
      const target = label === 'Design status details' ? screen.getByText(label)
        : screen.getByRole<HTMLButtonElement>('button', { name: label });
      target.focus();
      await act(async () => { tick(); });
      await act(async () => { releaseStatus(response({}, 503)); });
      expect(document.activeElement).toBe(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh status' }));
    }
  );

  it.each([200, 503])('does not steal focus after the user leaves a manual status refresh (%s)', async status => {
    let tick: Parameters<typeof window.setInterval>[0] = () => {}, releasePoll: ReleaseResponse = () => {}, releaseManual: ReleaseResponse = () => {};
    const originalSetInterval = window.setInterval, originalClearInterval = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay === 20000) { tick = callback; return 42; }
      return originalSetInterval(callback, delay);
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => { if (id !== 42) originalClearInterval(id); });
    const request = fetchMock(() => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) return new Promise(resolve => { releasePoll = resolve; });
      return new Promise(resolve => { releaseManual = resolve; });
    });
    await openEditor(request);
    await act(async () => { tick(); });
    await act(async () => { releasePoll(response({}, 503)); });
    const refresh = screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh status' });
    refresh.focus();
    fireEvent.click(refresh);
    await waitFor(() => expect(releaseManual).toBeTypeOf('function'));
    expect(document.activeElement).toBe(screen.getByText(/Rechecking activation and controller cleanup status/));
    const field = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    field.focus();
    await act(async () => { releaseManual(response(status === 200 ? state() : {}, status)); });
    expect(document.activeElement).toBe(field);
  });

  it('does not move focus from an editor field when a background status read fails', async () => {
    let tick: Parameters<typeof window.setInterval>[0] = () => {}, releaseStatus: ReleaseResponse = () => {};
    const originalSetInterval = window.setInterval, originalClearInterval = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay === 20000) { tick = callback; return 42; }
      return originalSetInterval(callback, delay);
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => { if (id !== 42) originalClearInterval(id); });
    const request = fetchMock(() => request.mock.calls.length === 1
      ? Promise.resolve(response(state())) : new Promise(resolve => { releaseStatus = resolve; }));
    await openEditor(request);
    const field = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    field.focus();
    await act(async () => { tick(); });
    await act(async () => { releaseStatus(response({}, 503)); });
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh status' })).toBeTruthy();
  });

  it.each(['success', 'failure'])('hides stale editor status during recovery and handles a %s read without losing a draft', async outcome => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 4, z: 4, width: 4, depth: 4,
      sensor: { id: 'sensor-1', x: 5, z: 5, controllerId: 'controller-1' }, doors: [], lights: []
    }];
    const oldState = { ...state(withRoom), activationStatus: 'failed',
      cleanup: [{ controllerId: 'old', activeRevision: 1, status: 'Failed' }] };
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, releaseStatus: ReleaseResponse = () => {}, releaseRetry: ReleaseResponse = () => {}, reads = 0;
    vi.stubGlobal('fetch', vi.fn(() => ++accountChecks === 1
      ? Promise.resolve(accountResponse(profile))
      : new Promise(resolve => { releaseAccount = resolve; })));
    const request = fetchMock(() => {
      reads++;
      if (reads === 1) return Promise.resolve(response(oldState));
      if (reads === 2) return new Promise(resolve => { releaseStatus = resolve; });
      return new Promise(resolve => { releaseRetry = resolve; });
    });
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() => <BuildingEditor mutationAccess={access} />}</AccountBoundary>);
    const draft = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Room name' });
    fireEvent.change(draft, { target: { value: 'Unsaved name' } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry activation' })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry controller cleanup' })).toBeTruthy();
    fireEvent.focus(window);
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await waitFor(() => expect(releaseStatus).toBeTypeOf('function'));
    expect(screen.getByText(/Rechecking activation and controller cleanup status/)).toBeTruthy();
    expect(screen.queryByText(/Activation: failed/)).toBeNull();
    expect(screen.queryByText('Design status details')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry controller cleanup' })).toBeNull();
    expect(draft.value).toBe('Unsaved name');
    await act(async () => { releaseStatus(outcome === 'success' ? response(state(withRoom)) : response({}, 503)); });
    if (outcome === 'failure') {
      expect(await screen.findByText(/Activation and cleanup status could not be refreshed/)).toBeTruthy();
      expect(screen.queryByText('Design status details')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry controller cleanup' })).toBeNull();
      const refresh = screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh status' });
      refresh.focus();
      fireEvent.click(refresh);
      await waitFor(() => expect(releaseRetry).toBeTypeOf('function'));
      expect(screen.getByText(/Rechecking activation and controller cleanup status/)).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByText(/Rechecking activation and controller cleanup status/));
      await act(async () => { releaseRetry(response({}, 503)); });
      const retryAgain = await screen.findByRole<HTMLButtonElement>('button', { name: 'Refresh status' });
      expect(document.activeElement).toBe(retryAgain);
      fireEvent.click(retryAgain);
      await act(async () => { releaseRetry(response(state(withRoom))); });
      expect(requiredValue(document.activeElement).getAttribute('role')).toBe('status');
    }
    await screen.findByText('Design status details');
    expect(screen.queryByText(/Rechecking activation and controller cleanup status/)).toBeNull();
    expect(draft.value).toBe('Unsaved name');
  });

  it('keeps recovery status stale when a save supersedes the pending read', async () => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    const oldState = { ...state(), activationStatus: 'failed' };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, releaseOld: ReleaseResponse = () => {}, releaseLatest: ReleaseResponse = () => {}, reads = 0;
    vi.stubGlobal('fetch', vi.fn(() => ++accountChecks === 1
      ? Promise.resolve(accountResponse(profile))
      : new Promise(resolve => { releaseAccount = resolve; })));
    const request = fetchMock((_url, options) => {
      if (options?.method === 'POST') return Promise.resolve(response(state(design, 2)));
      reads++;
      if (reads === 1) return Promise.resolve(response(oldState));
      if (reads === 2) return new Promise(resolve => { releaseOld = resolve; });
      return new Promise(resolve => { releaseLatest = resolve; });
    });
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() => <BuildingEditor mutationAccess={access} />}</AccountBoundary>);
    await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and activate' });
    fireEvent.focus(window);
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await waitFor(() => expect(releaseOld).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await waitFor(() => expect(request.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(true));
    expect(screen.getByText(/Rechecking activation and controller cleanup status/)).toBeTruthy();
    await act(async () => { releaseOld(response(oldState)); });
    await waitFor(() => expect(releaseLatest).toBeTypeOf('function'));
    expect(screen.queryByText('Design status details')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
    await act(async () => { releaseLatest(response(state())); });
    await screen.findByText('Design status details');
    expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
  });

  it.each([
    ['Retry activation', '/retry'],
    ['Retry controller cleanup', '/retry-cleanup']
  ])('cancels %s on account suspension and refreshes status on recovery', async (button, endpoint) => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, releasePost: ReleaseResponse = () => {}, getCount = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url !== '/api/accounts/me') throw new Error(`Unexpected fetch ${url}`);
      return ++accountChecks === 1 ? Promise.resolve(accountResponse(profile))
        : new Promise(resolve => { releaseAccount = resolve; });
    }));
    const oldState = { ...state(), activationStatus: 'failed',
      cleanup: [{ controllerId: 'old', activeRevision: 1, status: 'Failed' }] };
    const request = fetchMock((url, options) => {
      if (options?.method === 'POST') {
        expect(url.endsWith(endpoint)).toBe(true);
        return new Promise(resolve => { releasePost = resolve; });
      }
      getCount++;
      return Promise.resolve(response(getCount === 1 ? oldState : state()));
    });
    const onActivated = vi.fn();
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() =>
      <BuildingEditor mutationAccess={access} onActivated={onActivated} />}</AccountBoundary>);
    fireEvent.click(await screen.findByRole<HTMLButtonElement>('button', { name: button }));
    fireEvent.focus(window);
    await waitFor(() => expect(releaseAccount).toBeTypeOf('function'));
    await act(async () => { releasePost(response(null, 204)); });
    expect(getCount).toBe(1);
    expect(onActivated).not.toHaveBeenCalled();
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await waitFor(() => expect(getCount).toBe(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry controller cleanup' })).toBeNull();
    expect(onActivated).not.toHaveBeenCalled();
  });

  it('immediately refreshes editor status after account recovery without a mutation', async () => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, changed = false;
    vi.stubGlobal('fetch', vi.fn(() => ++accountChecks === 1
      ? Promise.resolve(accountResponse(profile))
      : new Promise(resolve => { releaseAccount = resolve; })));
    const request = fetchMock(async () => response({ ...state(), activationStatus: changed ? 'failed' : 'active' }));
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() => <BuildingEditor mutationAccess={access} />}</AccountBoundary>);
    await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and activate' });
    fireEvent.focus(window);
    await waitFor(() => expect(releaseAccount).toBeTypeOf('function'));
    changed = true;
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await screen.findByRole<HTMLButtonElement>('button', { name: 'Retry activation' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('ignores a canceled retry response after recovery while the status read is in flight', async () => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, releasePost: ReleaseResponse = () => {}, releaseStatus: ReleaseResponse = () => {}, getCount = 0;
    vi.stubGlobal('fetch', vi.fn(() => ++accountChecks === 1
      ? Promise.resolve(accountResponse(profile))
      : new Promise(resolve => { releaseAccount = resolve; })));
    const failed = { ...state(), activationStatus: 'failed' };
    const request = fetchMock((_url, options) => {
      if (options?.method === 'POST') return new Promise(resolve => { releasePost = resolve; });
      getCount++;
      if (getCount === 2) return new Promise(resolve => { releaseStatus = resolve; });
      return Promise.resolve(response(getCount === 1 ? failed : state()));
    });
    const onActivated = vi.fn();
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() =>
      <BuildingEditor mutationAccess={access} onActivated={onActivated} />}</AccountBoundary>);
    fireEvent.click(await screen.findByRole<HTMLButtonElement>('button', { name: 'Retry activation' }));
    fireEvent.focus(window);
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await waitFor(() => expect(releaseStatus).toBeTypeOf('function'));
    await act(async () => { releasePost(response(null, 204)); });
    expect(onActivated).not.toHaveBeenCalled();
    await act(async () => { releaseStatus(response(failed)); });
    await screen.findByRole('button', { name: 'Retry activation' });
    expect(getCount).toBe(2);
    expect(onActivated).not.toHaveBeenCalled();
  });

  it('does not resume a previous user’s retry or refresh after an identity change', async () => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, releasePost: ReleaseResponse = () => {};
    let getCount = 0, postCount = 0;
    vi.stubGlobal('fetch', vi.fn(() => ++accountChecks === 1
      ? Promise.resolve(accountResponse(profile))
      : new Promise(resolve => { releaseAccount = resolve; })));
    const request = fetchMock((_url, options) => {
      if (options?.method === 'POST') {
        postCount++;
        return new Promise(resolve => { releasePost = resolve; });
      }
      getCount++;
      return Promise.resolve(response({ ...state(), activationStatus: 'failed' }));
    });
    const onActivated = vi.fn();
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() =>
      <BuildingEditor mutationAccess={access} onActivated={onActivated} />}</AccountBoundary>);
    fireEvent.click(await screen.findByRole<HTMLButtonElement>('button', { name: 'Retry activation' }));
    fireEvent.focus(window);
    expect(getCount).toBe(1);
    expect(postCount).toBe(1);
    await act(async () => { releaseAccount(accountResponse({ ...profile, userId: 'two' })); });
    await screen.findByRole<HTMLButtonElement>('button', { name: 'Retry activation' });
    expect(getCount).toBe(2);
    await act(async () => { releasePost(response(null, 204)); });
    expect(getCount).toBe(2);
    expect(postCount).toBe(1);
    expect(onActivated).not.toHaveBeenCalled();
  });

  it('treats a save interrupted by account suspension as uncertain on recovery', async () => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let accountChecks = 0, releaseAccount: ReleaseResponse = () => {}, releaseSave: ReleaseResponse = () => {};
    vi.stubGlobal('fetch', vi.fn(() => ++accountChecks === 1
      ? Promise.resolve(accountResponse(profile))
      : new Promise(resolve => { releaseAccount = resolve; })));
    const request = fetchMock((_url, options) => options?.method === 'POST'
      ? new Promise(resolve => { releaseSave = resolve; }) : Promise.resolve(response(state())));
    const onActivated = vi.fn();
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() =>
      <BuildingEditor mutationAccess={access} onActivated={onActivated} />}</AccountBoundary>);
    fireEvent.click(await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await waitFor(() => expect(request.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(true));
    fireEvent.focus(window);
    await act(async () => { releaseSave(response(state())); });
    expect(onActivated).not.toHaveBeenCalled();
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await screen.findByText(/save could not be confirmed/i);
    expect(onActivated).not.toHaveBeenCalled();
  });

  it.each(['response', 'body'])('abandons a stalled status %s on account suspension and resumes polling', async stalledPart => {
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    let releaseAccount: ReleaseResponse = () => {}, releaseStale: () => void = () => {}, calls = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => url === '/api/accounts/me'
      ? ++calls === 1 ? Promise.resolve(accountResponse(profile))
        : new Promise(resolve => { releaseAccount = resolve; })
      : Promise.resolve(response({}, 401))));
    let statusSignal: AbortSignal | null | undefined;
    const request = fetchMock((_url, options) => {
      if (request.mock.calls.length === 1) return Promise.resolve(response(state()));
      if (request.mock.calls.length === 2) {
        statusSignal = options?.signal;
        if (stalledPart === 'response') return new Promise(resolve => { releaseStale = () => resolve(response({ ...state(), activationStatus: 'failed' })); });
        return Promise.resolve(delayedBodyResponse(() => new Promise(resolve => {
          releaseStale = () => resolve(JSON.stringify({ ...state(), activationStatus: 'failed' }));
        })));
      }
      return Promise.resolve(response(state()));
    });
    const timers = new Map();
    let nextTimer = 100;
    const setIntervalOriginal = window.setInterval, clearIntervalOriginal = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay !== 20000) return setIntervalOriginal(callback, delay);
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => {
      if (timers.has(id)) timers.delete(id); else clearIntervalOriginal(id);
    });
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() => <BuildingEditor mutationAccess={access} />}</AccountBoundary>);
    await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and activate' });
    await waitFor(() => expect(timers.size).toBe(1));
    await act(async () => { [...timers.values()][0](); });
    await waitFor(() => expect(releaseStale).toBeTypeOf('function'));
    fireEvent.focus(window);
    await waitFor(() => expect(timers.size).toBe(0));
    expect(requiredValue(statusSignal).aborted).toBe(true);
    await act(async () => { releaseAccount(accountResponse(profile)); });
    await waitFor(() => expect(timers.size).toBe(1));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    await act(async () => { [...timers.values()][0](); });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    await act(async () => { releaseStale(); });
    expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
  });

  it('times out a stalled status body and permits an activation retry', async () => {
    vi.useFakeTimers();
    try {
      let releaseBody: (value: string) => void = () => {};
      const request = fetchMock()
        .mockResolvedValueOnce(delayedBodyResponse(() => new Promise(resolve => { releaseBody = resolve; })))
        .mockResolvedValueOnce(response(state()))
        .mockResolvedValueOnce(response(state()))
        .mockResolvedValueOnce(response(state()));
      const session = new EditorSession(request);
      const status = session.refreshStatus();
      await vi.advanceTimersByTimeAsync(10000);
      await status;
      expect(session.statusError).toBeTruthy();
      await expect(session.retryWork('/retry')).rejects.toThrow('Refresh activation and cleanup status');
      await session.refreshStatus();
      await session.retryWork('/retry');
      expect(request).toHaveBeenCalledTimes(4);
      expect(session.statusError).toBeNull();
      releaseBody(JSON.stringify({ ...state(), activationStatus: 'failed' }));
      await Promise.resolve();
      await Promise.resolve();
      expect(session.activationStatus).toBe('active');
    } finally { vi.useRealTimers(); }
  });

  it('does not send a waiting retry after status polling is suspended', async () => {
    const request = fetchMock(() => new Promise(() => {}));
    const session = new EditorSession(request);
    const status = session.refreshStatus();
    const retry = session.retryWork('/retry');
    session.cancelStatus();
    await expect(retry).rejects.toThrow('The status request was interrupted');
    await status;
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('ignores a stale %s from an aborted editor request', async status => {
    let release: ReleaseResponse = () => {};
    const access = createMutationAccess(() => new Promise(resolve => { release = resolve; }));
    const controller = new AbortController();
    const authentication = vi.fn();
    const changed = vi.fn();
    access.subscribe(changed);
    changed.mockClear();
    window.addEventListener('devices:authentication-required', authentication);
    try {
      const request = access.request('/api/building-editor', { signal: controller.signal }, true);
      controller.abort();
      release(response({}, status));
      await expect(request).rejects.toBeTruthy();
      expect(authentication).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    } finally { window.removeEventListener('devices:authentication-required', authentication); }
  });

  it('pauses status polling during slow account rechecks and resumes without losing the draft', async () => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 4, z: 4, width: 4, depth: 4,
      sensor: { id: 'sensor-1', x: 5, z: 5, controllerId: 'controller-1' },
      doors: [], lights: []
    }];
    const profile = { userId: 'one', name: 'User', email: 'user@example.test',
      emailVerified: true, status: 'active', permissions: ['simulator:read'] };
    const profileResponse = () => accountResponse(profile);
    let firstCheck: ReleaseResponse = () => {}, followingCheck: ReleaseResponse = () => {}, accountChecks = 0;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url !== '/api/accounts/me') return Promise.resolve(response({}, 401));
      accountChecks++;
      if (accountChecks === 1) return Promise.resolve(profileResponse());
      return new Promise(resolve => {
        if (accountChecks === 2) firstCheck = resolve;
        else followingCheck = resolve;
      });
    }));
    let failStatus = false;
    const request = fetchMock(async () => failStatus ? response({}, 401) : response(state(withRoom)));
    const activeTimers = new Map();
    let nextTimer = 100;
    const originalSetInterval = window.setInterval;
    const originalClearInterval = window.clearInterval;
    vi.stubGlobal('setInterval', (callback: IntervalCallback, delay?: number) => {
      if (delay !== 20000) return originalSetInterval(callback, delay);
      const id = nextTimer++;
      activeTimers.set(id, callback);
      return id;
    });
    vi.stubGlobal('clearInterval', (id: Parameters<typeof globalThis.clearInterval>[0]) => {
      if (activeTimers.has(id)) activeTimers.delete(id);
      else originalClearInterval(id);
    });
    const access = { editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {} };
    render(<AccountBoundary permission="simulator:read">{() => <BuildingEditor mutationAccess={access} />}</AccountBoundary>);
    const draft = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Room name' });
    fireEvent.change(draft, { target: { value: 'Unsaved name' } });
    await waitFor(() => expect(activeTimers.size).toBe(1));
    failStatus = true;
    await act(async () => { await [...activeTimers.values()][0](); });
    await waitFor(() => expect(accountChecks).toBe(2));
    expect(activeTimers.size).toBe(0);
    const statusRequests = request.mock.calls.length;
    await act(async () => {
      await Promise.all(Array.from({ length: 3 }, () => fetchWithAuthentication('/api/other')));
      for (const tick of activeTimers.values()) await tick();
    });
    expect(request).toHaveBeenCalledTimes(statusRequests);
    expect(accountChecks).toBe(2);
    expect(required(draft.closest<HTMLElement>('[data-protected-content]')).hidden).toBe(true);
    await act(async () => { firstCheck(profileResponse()); });
    await waitFor(() => expect(accountChecks).toBe(3));
    expect(activeTimers.size).toBe(0);
    failStatus = false;
    await act(async () => { followingCheck(profileResponse()); });
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Room name' })).toBe(draft));
    expect(draft.value).toBe('Unsaved name');
    await waitFor(() => expect(activeTimers.size).toBe(1));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(statusRequests + 1));
    await act(async () => { await [...activeTimers.values()][0](); });
    expect(request).toHaveBeenCalledTimes(statusRequests + 2);
  });

  it('keeps technical status details expandable and exposes cleanup problems', async () => {
    const request = fetchMock(async () => response({
      ...state(), cleanup: [{ controllerId: 'old-controller', activeRevision: 1, status: 'Failed' }]
    }));
    await openEditor(request);
    expect(screen.getByText(/Controller cleanup needs attention/)).toBeTruthy();
    const details = required(screen.getByText('Design status details').closest('details'));
    expect(details.open).toBe(false);
    expect(within(details).getByText(/1 failed/)).toBeTruthy();
    fireEvent.click(screen.getByText('Design status details'));
    expect(details.open).toBe(true);
  });

  it('zooms the plan and keeps the selected item action alongside it', async () => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Reception Office', x: 4, z: 4, width: 2, depth: 2,
      sensor: { id: 'sensor-1', x: 5, z: 5, controllerId: 'controller-1' },
      doors: [], lights: []
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    const plan = screen.getByRole('group', { name: 'Floor plan' });
    const original = plan.getAttribute('viewBox');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }).disabled).toBe(true);
    const label = within(plan).getByText('Reception Office');
    const clipId = requiredValue(label.getAttribute('clip-path')).slice(5, -1);
    expect(query(required(document.getElementById(clipId)), 'rect').getAttribute('width')).toBe('2');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Room: Reception Office' }));
    expect(screen.getByText('Selected: Room: Reception Office')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }).disabled).toBe(false);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Zoom in' }));
    expect(plan.getAttribute('viewBox')).not.toBe(original);
    expect(screen.getByText('Plan zoom: 150%')).toBeTruthy();
    const zoomed = plan.getAttribute('viewBox');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Pan right' }));
    expect(plan.getAttribute('viewBox')).not.toBe(zoomed);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pan right' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Fit all' }));
    expect(plan.getAttribute('viewBox')).toBe(original);
  });

  it('switches between named plan tools without leaving the toolbar unselected', async () => {
    await openEditor(fetchMock(async () => response(state())));
    const toolbar = screen.getByRole('toolbar', { name: 'Plan tool' });
    const select = within(toolbar).getByRole<HTMLButtonElement>('button', { name: 'Select' });
    const room = within(toolbar).getByRole<HTMLButtonElement>('button', { name: 'Add room' });
    expect(select.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Active tool: Select')).toBeTruthy();
    expect(room.textContent).toBe('');
    fireEvent.mouseOver(room);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Add room');
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(within(toolbar).getByRole<HTMLButtonElement>('button', { name: 'Move selected item' }));
    fireEvent.click(room);
    expect(room.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Active tool: Add room')).toBeTruthy();
    expect(select.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(room);
    expect(room.getAttribute('aria-pressed')).toBe('true');
  });

  it('draws connected devices using right-angled plan routes', async () => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].controllerX = 1;
    withRoom.floors[0].controllerZ = 2;
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 4, z: 4, width: 4, depth: 4,
      sensor: { id: 'sensor-1', x: 5, z: 6, controllerId: 'controller-1' },
      doors: [], lights: [{ id: 'light-1', x: 6, z: 7, controllerId: null }]
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    expect(query(plan, '.editor-sensor-wire').getAttribute('points')).toBe('1,2 5,2 5,6');
    expect(plan.querySelector('.editor-light-wire')).toBeNull();
  });

  it('shows doors as wall-aligned rectangles and the controller as a selectable box', async () => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 4, z: 4, width: 4, depth: 4,
      sensor: { id: 'sensor-1', x: 5, z: 5, controllerId: 'controller-1' },
      doors: [{ id: 'door-1', x: 4, z: 6 }, { id: 'door-2', x: 6, z: 4 }], lights: []
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    const doors = [...document.querySelectorAll('svg.editor-plan rect.editor-door')];
    expect(doors).toHaveLength(2);
    expect(Number(doors[0].getAttribute('height'))).toBeGreaterThan(Number(doors[0].getAttribute('width')));
    expect(Number(doors[1].getAttribute('width'))).toBeGreaterThan(Number(doors[1].getAttribute('height')));
    fireEvent.click(doors[0]);
    expect(screen.getByRole('heading', { name: 'Properties: Door 1: Office' })).toBeTruthy();
    const controller = query(document, 'svg.editor-plan rect.editor-controller');
    expect(controller).toBeTruthy();
    fireEvent.click(controller);
    expect(screen.getByRole('heading', { name: 'Properties: Floor controller' })).toBeTruthy();
  });

  it('starts a blank design only after confirmation and supports undo', async () => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms.push({
      id: 'room-1', name: 'Office', x: 0, z: 0, width: 2, depth: 2,
      sensor: { id: 'sensor-1', x: 1, z: 1, controllerId: 'controller-1' },
      doors: [], lights: []
    });
    const request = fetchMock(async () => response(state(withRoom)));
    await openEditor(request);
    fireEvent.change(screen.getByRole<HTMLInputElement>('textbox', { name: 'Room name' }), { target: { value: 'Unapplied name' } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Start blank' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Room: Office' })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Room name' }).value).toBe('Unapplied name');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Start blank' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Room: Office' })).toBeNull());
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Room name' }).value).toBe('New room');
    expect(screen.getByText('Unsaved changes are only kept in this editor until saved.', { exact: false })).toBeTruthy();
    expect(request.mock.calls.some(([url]) => url.endsWith('/save'))).toBe(false);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Room: Office' })).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('uses the default template as an unsaved four-floor design', async () => {
    const template = structuredClone(design);
    for (let number = 2; number <= 4; number++)
      template.floors.push({ id: `floor-${number}`, number, controllerId: `controller-${number}`,
        controllerX: 0, controllerZ: 0, rooms: [] });
    const request = fetchMock(async url => response(url.endsWith('/default-design') ? template : state()));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await openEditor(request);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Start with default building' }));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Number of floors' }).value).toBe('4'));
    expect(request.mock.calls.some(([url]) => url.endsWith('/save'))).toBe(false);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Number of floors' }).value).toBe('1');
  });

  it('keeps edits and reports a default template request failure', async () => {
    const request = fetchMock(async url => url.endsWith('/default-design')
      ? response({ detail: 'Template unavailable' }, 503) : response(state()));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await openEditor(request);
    fireEvent.change(screen.getByRole<HTMLInputElement>('textbox', { name: 'Room name' }), { target: { value: 'Unapplied name' } });
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Start with default building' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Template unavailable/);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Room name' }).value).toBe('Unapplied name');
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Number of floors' }).value).toBe('1');
  });

  it('places, edits, deletes and restores access objects through the list and forms', async () => {
    const withFloors = structuredClone(design);
    withFloors.floors[0].walkways = [];
    withFloors.floors[0].stairs = [];
    withFloors.floors.push({
      id: 'floor-2', number: 2, controllerId: 'controller-2',
      controllerX: 0, controllerZ: 0, rooms: [], walkways: [], stairs: []
    });
    const request = fetchMock(async (url, options) => url.endsWith('/save')
      ? response(state({ ...saveBody(options).design, revision: 2 }, 2))
      : response(state(withFloors)));
    await openEditor(request);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Add walkway at origin' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Walkway 1' }).getAttribute('aria-pressed')).toBe('true');
    let properties = required(document.querySelector<HTMLFormElement>('[data-form="properties"]'));
    fireEvent.change(within(properties).getByRole('spinbutton', { name: 'Width (m)' }), { target: { value: '3.5' } });
    fireEvent.submit(properties);
    expect(query(document, '.editor-walkway').getAttribute('width')).toBe('3.5');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Add stairs at origin' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stairs 1: up to floor 2' }).getAttribute('aria-pressed')).toBe('true');
    properties = required(document.querySelector<HTMLFormElement>('[data-form="properties"]'));
    fireEvent.change(within(properties).getByRole('spinbutton', { name: 'X (m)' }), { target: { value: '5' } });
    fireEvent.submit(properties);
    expect(query(document, '.editor-stair').getAttribute('x')).toBe('5');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }));
    expect(document.querySelector('.editor-stair')).toBeNull();
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(query(document, '.editor-stair').getAttribute('x')).toBe('5');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await waitFor(() => expect(request.mock.calls.some(([url]) => url.endsWith('/save'))).toBe(true));
    const saveRequest = requiredValue(request.mock.calls.find(([url]) => url.endsWith('/save')));
    const saved = saveBody(saveRequest[1]).design;
    const savedFloor = requiredValue(saved.floors[0]);
    expect(requiredValue(savedFloor.walkways?.[0]).width).toBe(3.5);
    expect(requiredValue(savedFloor.stairs?.[0])).toMatchObject({ x: 5, direction: 'east' });
  });

  it('shows legacy access and the incoming stairs on the next floor', async () => {
    const legacy = structuredClone(design);
    delete legacy.floors[0].walkways;
    delete legacy.floors[0].stairs;
    legacy.floors.push({ id: 'floor-2', number: 2, controllerId: 'controller-2', controllerX: 0, controllerZ: 0, rooms: [] });
    await openEditor(fetchMock(async () => response(state(legacy))));
    expect(document.querySelectorAll('.editor-walkway')).toHaveLength(2);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stairs 1: up to floor 2' })).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Floor' }));
    fireEvent.click(screen.getByRole('option', { name: 'Floor 2' }));
    expect(document.querySelectorAll('.editor-stair-incoming')).toHaveLength(1);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stairs 1: down to floor 1' })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add stairs at origin' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Stairs 1: down to floor 1' }));
    expect(screen.getByRole('heading', { name: 'Properties: Stairs 1' })).toBeTruthy();
  });

  it('focuses the validation message when stairs must be removed from the top floor', async () => {
    const invalid = structuredClone(design);
    invalid.floors[0].walkways = [];
    invalid.floors[0].stairs = [{ id: 'stair-1', x: 0, z: 0, width: 2, depth: 1, direction: 'east' }];
    await openEditor(fetchMock(async () => response(state(invalid))));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    const error = await screen.findByRole('alert');
    expect(error.textContent).toMatch(/stairs/i);
    expect(document.activeElement).toBe(error);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }).disabled).toBe(false);
  });

  it('identifies a selected door when confirming its deletion', async () => {
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 4, z: 4, width: 4, depth: 4,
      sensor: { id: 'sensor-1', x: 5, z: 6, controllerId: 'controller-1' },
      doors: [{ id: 'door-1', x: 4, z: 5 }], lights: []
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Door 1: Office' }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }));
    expect(confirm).toHaveBeenCalledWith('Delete Door 1: Office?');
    expect(screen.queryByRole('button', { name: 'Door 1: Office' })).toBeNull();
  });

  it('uses the toolbar to place and move plan items and reports a missing room', async () => {
    await openEditor(fetchMock(async () => response(state())));
    const toolbar = screen.getByRole('toolbar', { name: 'Plan tool' });
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const choose = (name: string) => fireEvent.click(within(toolbar).getByRole('button', { name }));
    choose('Add door');
    fireEvent.click(plan, { clientX: 4, clientY: 4 });
    expect(screen.getByRole('alert').textContent).toContain('Choose Select and select a room');
    choose('Add room');
    fireEvent.click(plan, { clientX: 4, clientY: 4 });
    const roomButton = await screen.findByRole<HTMLButtonElement>('button', { name: 'Room: New room' });
    expect(query(plan, '.editor-sensor').getAttribute('cx')).toBe('5');
    expect(query(plan, '.editor-sensor').getAttribute('cy')).toBe('5');
    choose('Select');
    fireEvent.click(roomButton);
    choose('Add door');
    fireEvent.click(plan, { clientX: 4, clientY: 5 });
    expect(document.querySelectorAll('svg.editor-plan rect.editor-door')).toHaveLength(1);
    choose('Add light');
    fireEvent.click(plan, { clientX: 5, clientY: 5 });
    expect(document.querySelectorAll('svg.editor-plan circle.editor-light')).toHaveLength(1);
    choose('Move selected item');
    fireEvent.click(plan, { clientX: 8, clientY: 8 });
    expect(query(document, 'svg.editor-plan rect.editor-selected').getAttribute('x')).toBe('8');
    expect(query(document, 'svg.editor-plan circle.editor-light').getAttribute('cx')).toBe('9');
  });

  it('previews a room drag and commits its fixtures as one undoable change', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const room = required(query(plan, '.editor-room'));
    const sensorStart = query(plan, '.editor-sensor').getAttribute('cx');
    fireEvent.pointerDown(room, { pointerId: 1, button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(plan, { pointerId: 1, clientX: 8, clientY: 8 });
    expect(query(plan, '.editor-drag-preview rect').getAttribute('x')).toBe('8');
    expect(room.getAttribute('x')).toBe('0');
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: 8, clientY: 8 });
    expect(query(plan, '.editor-room').getAttribute('x')).toBe('8');
    expect(Number(query(plan, '.editor-sensor').getAttribute('cx'))).toBe(Number(sensorStart) + 8);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(query(plan, '.editor-room').getAttribute('x')).toBe('0');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Redo' }));
    expect(query(plan, '.editor-room').getAttribute('x')).toBe('8');
  });

  it('resizes a selected room from its bottom-right corner as one undoable change', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    expect(query(plan, '.editor-sensor').getAttribute('cx')).toBe('1');
    expect(query(plan, '.editor-sensor').getAttribute('cy')).toBe('1');
    fireEvent.click(await screen.findByRole('button', { name: 'Room: New room' }));
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Resize New room' }),
      { pointerId: 1, button: 0, clientX: 2, clientY: 2 });
    fireEvent.pointerMove(plan, { pointerId: 1, clientX: 8.2, clientY: 7.3 });
    const preview = query(plan, '.editor-drag-preview rect');
    expect(preview.getAttribute('x')).toBe('0');
    expect(preview.getAttribute('width')).toBe('8');
    expect(preview.getAttribute('height')).toBe('7.5');
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('2');
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: 8.2, clientY: 7.3 });
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('8');
    expect(query(plan, '.editor-room').getAttribute('height')).toBe('7.5');
    expect(query(plan, '.editor-sensor').getAttribute('cx')).toBe('1');
    expect(within(query(document, '[data-form="properties"]')).getByRole<HTMLInputElement>('spinbutton', { name: 'Room width (m)' }).value).toBe('8');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('8');
    fireEvent.click(screen.getByRole('button', { name: 'Room: New room' }));
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Resize New room' }),
      { pointerId: 2, button: 0, clientX: 8, clientY: 7.5 });
    fireEvent.pointerUp(plan, { pointerId: 2, clientX: -10, clientY: -10 });
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('1');
    expect(query(plan, '.editor-room').getAttribute('height')).toBe('1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['escape', 'pointercancel', 'lost-capture'])('cancels room resizing on %s and offers keyboard access to dimension fields', async cancel => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole('button', { name: 'Room: New room' }));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const handle = screen.getByRole('button', { name: 'Resize New room' });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 2, clientY: 2 });
    fireEvent.pointerMove(plan, { pointerId: 1, clientX: 8, clientY: 8 });
    if (cancel === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
    else if (cancel === 'pointercancel') fireEvent.pointerCancel(plan, { pointerId: 1 });
    else fireEvent.lostPointerCapture(plan, { pointerId: 1 });
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: 8, clientY: 8 });
    expect(plan.querySelector('.editor-drag-preview')).toBeNull();
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('2');
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(document.activeElement).toBe(within(query(document, '[data-form="properties"]')).getByRole('spinbutton', { name: 'Room width (m)' }));
  });

  it('focuses room dimensions without scrolling when the resize handle is tapped without dragging', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole('button', { name: 'Room: New room' }));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const width = within(query(document, '[data-form="properties"]')).getByRole('spinbutton', { name: 'Room width (m)' });
    const focus = vi.spyOn(width, 'focus');
    const handle = within(screen.getByRole('group', { name: 'Floor plan' })).getByRole('button', { name: 'Resize New room' });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 2, clientY: 2 });
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: 2, clientY: 2 });
    fireEvent.click(handle);
    expect(document.activeElement).toBe(width);
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('2');
  });

  it('reveals room dimensions when assistive technology activates the resize grip', async () => {
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole('button', { name: 'Room: New room' }));
    const width = within(query(document, '[data-form="properties"]')).getByRole('spinbutton', { name: 'Room width (m)' });
    const focus = vi.spyOn(width, 'focus');
    fireEvent.click(screen.getByRole('button', { name: 'Resize New room' }), { detail: 0 });
    expect(document.activeElement).toBe(width);
    expect(focus).toHaveBeenCalledWith({ preventScroll: false });
  });

  it.each([1, 4.5, 30])('keeps the resize target accessible for a %sm room on a large building across viewport and zoom changes', async roomWidth => {
    let viewportWidth = 310;
    let resized: (() => void) | undefined;
    vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => new DOMRect(0, 0, viewportWidth, viewportWidth));
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() {}
    });
    const large = structuredClone(design);
    large.width = 100; large.depth = 100;
    large.floors[0].rooms = [{
      id: 'room-1', name: 'Workspace', x: 0.5, z: 0.5, width: roomWidth, depth: 60,
      sensor: { id: 'sensor-1', x: 0.5 + roomWidth / 2, z: 30, controllerId: 'controller-1' }, doors: [], lights: []
    }];
    await openEditor(fetchMock(async () => response(state(large))));
    fireEvent.click(screen.getByRole('button', { name: 'Room: Workspace' }));
    const plan = query(document, '.editor-plan');
    const targetWidth = () => {
      const hit = query(plan, '.editor-resize-hit');
      const transform = required(hit.parentElement).getAttribute('transform') ?? '';
      const scale = Number(transform.match(/^scale\(([^)]+)\)$/)?.[1]);
      return Number(hit.getAttribute('width')) * scale * viewportWidth /
        Number(plan.getAttribute('viewBox')?.split(' ')[2]);
    };
    expect(targetWidth()).toBeCloseTo(44);
    const coversGrip = () => {
      const hit = query(plan, '.editor-resize-hit');
      const glyph = query(plan, '.editor-resize-grip');
      const transform = required(glyph.parentElement).getAttribute('transform') ?? '';
      const offset = Number(transform.match(/^translate\(([^ ]+)/)?.[1]);
      const size = Number(transform.match(/scale\(([^)]+)\)/)?.[1]) * 18;
      expect(offset - size - 2).toBeGreaterThanOrEqual(Number(hit.getAttribute('x')));
      expect(offset + 2).toBeLessThanOrEqual(Number(hit.getAttribute('x')) + 44);
      return size;
    };
    const size = coversGrip();
    if (roomWidth >= 4.5) expect(size).toBeGreaterThanOrEqual(8);
    await act(async () => { viewportWidth = 620; resized?.(); });
    expect(targetWidth()).toBeCloseTo(44);
    for (let index = 0; index < 4; index++) {
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
      expect(targetWidth()).toBeCloseTo(44);
      coversGrip();
    }
    fireEvent.keyDown(screen.getByRole('button', { name: 'Resize Workspace' }), { key: 'Enter' });
    expect(document.activeElement).toBe(within(query(document, '[data-form="properties"]'))
      .getByRole('spinbutton', { name: 'Room width (m)' }));
    expect(query(plan, '.editor-room').getAttribute('width')).toBe(String(roomWidth));
  });

  it('clears selection to expose items underneath a room resize target without discarding pending values', async () => {
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole('button', { name: 'Room: New room' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move selected item' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    const name = within(query(document, '[data-form="properties"]')).getByRole<HTMLInputElement>('textbox', { name: 'Room name' });
    fireEvent.change(name, { target: { value: 'Unapplied name' } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.getByRole('button', { name: 'Resize New room' })).toBeTruthy();
    expect(name.value).toBe('Unapplied name');
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.queryByRole('button', { name: 'Resize New room' })).toBeNull();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Active tool: Select')).toBeTruthy();
    fireEvent.click(query(document, '.editor-sensor'));
    expect(screen.getByRole('heading', { name: 'Properties: Sensor: New room' })).toBeTruthy();
  });

  it('rejects resizing that strands a fixture and clamps the corner to building bounds', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 4, z: 4, width: 10, depth: 10,
      sensor: { id: 'sensor-1', x: 9, z: 9, controllerId: 'controller-1' },
      doors: [], lights: []
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    fireEvent.click(screen.getByRole('button', { name: 'Room: Office' }));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const handle = screen.getByRole('button', { name: 'Resize Office' });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 14, clientY: 14 });
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: -20, clientY: -20 });
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('10');
    expect(screen.getByRole('alert').textContent).toContain('Move the affected items first');
    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 14, clientY: 14 });
    fireEvent.pointerUp(plan, { pointerId: 2, clientX: 50, clientY: 50 });
    expect(query(plan, '.editor-room').getAttribute('x')).toBe('4');
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('16');
    expect(query(plan, '.editor-room').getAttribute('height')).toBe('16');
  });

  it('preserves unapplied room properties when a resize replacement is declined', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole('button', { name: 'Room: New room' }));
    const properties = within(query(document, '[data-form="properties"]'));
    const name = properties.getByRole<HTMLInputElement>('textbox', { name: 'Room name' });
    fireEvent.change(name, { target: { value: 'Unapplied name' } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Resize New room' }),
      { pointerId: 1, button: 0, clientX: 2, clientY: 2 });
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: 8, clientY: 8 });
    expect(confirm).toHaveBeenCalledOnce();
    expect(query(plan, '.editor-room').getAttribute('width')).toBe('2');
    expect(name.value).toBe('Unapplied name');
  });

  it.each([
    ['controller', 'cx', 0, 0, 5, 0, '5'],
    ['sensor', 'cx', 1, 1, 6, 1, '6'],
    ['door', 'cy', 0, 5, 0, 10, '10']
  ])('moves and undoes a valid %s drag', async (kind, attribute, x, y, endX, endY, expected) => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 0, z: 0, width: 10, depth: 10,
      sensor: { id: 'sensor-1', x: 1, z: 1, controllerId: 'controller-1' },
      doors: [{ id: 'door-1', x: 0, z: 5 }], lights: []
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const item = required(query(plan, `.editor-${kind}`));
    const position = (element: Element) => element.tagName.toLowerCase() === 'rect'
      ? Number(element.getAttribute(attribute === 'cx' ? 'x' : 'y')) +
        Number(element.getAttribute(attribute === 'cx' ? 'width' : 'height')) / 2
      : Number(element.getAttribute(attribute));
    const original = position(item);
    fireEvent.pointerDown(item, { pointerId: 1, button: 0, clientX: x, clientY: y });
    fireEvent.pointerMove(plan, { pointerId: 1, clientX: endX, clientY: endY });
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: endX, clientY: endY });
    expect(position(item)).toBeCloseTo(Number(expected));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(position(query(plan, `.editor-${kind}`))).toBeCloseTo(original);
  });

  it('cancels a drag and preserves unapplied form values when movement is declined', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole<HTMLButtonElement>('button', { name: 'Room: New room' }));
    const name = within(required(document.querySelector<HTMLFormElement>('[data-form="properties"]'))).getByRole<HTMLInputElement>('textbox', { name: 'Room name' });
    fireEvent.change(name, { target: { value: 'Unapplied name' } });
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const room = required(query(plan, '.editor-room'));
    fireEvent.pointerDown(room, { pointerId: 1, button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(plan, { pointerId: 1, clientX: 8, clientY: 8 });
    fireEvent.pointerCancel(plan, { pointerId: 1 });
    expect(plan.querySelector('.editor-drag-preview')).toBeNull();
    expect(room.getAttribute('x')).toBe('0');
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.pointerDown(room, { pointerId: 2, button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(plan, { pointerId: 2, clientX: 8, clientY: 8 });
    fireEvent.pointerUp(plan, { pointerId: 2, clientX: 8, clientY: 8 });
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(room.getAttribute('x')).toBe('0');
    expect(name.value).toBe('Unapplied name');
  });

  it('does not turn a cancelled drag into a click-to-move action', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    await openEditor(fetchMock(async () => response(state())));
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));
    fireEvent.click(await screen.findByRole<HTMLButtonElement>('button', { name: 'Room: New room' }));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Move selected item' }));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    for (const cancel of ['escape', 'lost-capture']) {
      fireEvent.pointerDown(query(plan, '.editor-room'), { pointerId: 1, button: 0, clientX: 0, clientY: 0 });
      fireEvent.pointerMove(plan, { pointerId: 1, clientX: 8, clientY: 8 });
      if (cancel === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
      else fireEvent.lostPointerCapture(plan, { pointerId: 1 });
      fireEvent.pointerUp(plan, { pointerId: 1, clientX: 8, clientY: 8 });
      fireEvent.click(plan, { clientX: 8, clientY: 8 });
      expect(query(plan, '.editor-room').getAttribute('x')).toBe('0');
    }
  });

  it('selects on tap and reports invalid device positions after dragging', async () => {
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    const withRoom = structuredClone(design);
    withRoom.floors[0].rooms = [{
      id: 'room-1', name: 'Office', x: 0, z: 0, width: 10, depth: 10,
      sensor: { id: 'sensor-1', x: 1, z: 1, controllerId: 'controller-1' },
      doors: [], lights: [{ id: 'light-1', x: 2, z: 2, controllerId: 'controller-1' }]
    }];
    await openEditor(fetchMock(async () => response(state(withRoom))));
    const plan = required(document.querySelector<SVGSVGElement>('svg.editor-plan'));
    configurePlan(plan);
    const light = query(plan, '.editor-light');
    fireEvent.pointerDown(light, { pointerId: 1, button: 0, clientX: 2, clientY: 2 });
    fireEvent.pointerUp(plan, { pointerId: 1, clientX: 2, clientY: 2 });
    fireEvent.click(plan);
    expect(screen.getByRole('heading', { name: /Properties: Light 1: Office/ })).toBeTruthy();
    fireEvent.pointerDown(light, { pointerId: 2, button: 0, clientX: 2, clientY: 2 });
    fireEvent.pointerUp(plan, { pointerId: 3, clientX: 15, clientY: 2 });
    fireEvent.pointerMove(plan, { pointerId: 2, clientX: 15, clientY: 2 });
    fireEvent.pointerUp(plan, { pointerId: 2, clientX: 15, clientY: 2 });
    expect(query(plan, '.editor-light').getAttribute('cx')).toBe('15');
    expect(screen.getByRole('alert').textContent).toContain('The move leaves a design validation issue');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(query(plan, '.editor-light').getAttribute('cx')).toBe('2');
  });

  it('preserves invalid unapplied values in a recovery export and accepts corrected values', async () => {
    const request = fetchMock(async (url, options) => response(url.endsWith('/save')
      ? state(saveBody(options).design, 2) : state()));
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:recovery');
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await openEditor(request);
    const width = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    fireEvent.change(width, { target: { value: '1' } });
    expect(width.getAttribute('aria-invalid')).toBe('true');
    fireEvent.submit(required(width.closest<HTMLFormElement>('form')));
    expect(screen.getByRole('alert').textContent).toContain('Enter a number within the allowed range');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Export local design' }));
    expect(screen.getByRole('alert').textContent).toContain('Downloaded recovery JSON');
    const blob = requiredValue(createObjectURL.mock.calls[0]?.[0]);
    const exported = await new Promise<unknown>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== 'string') reject(new Error('Expected exported JSON text'));
        else {
          const value: unknown = JSON.parse(reader.result);
          resolve(value);
        }
      };
      reader.onerror = reject;
      reader.readAsText(blob);
    });
    expect(exported).toMatchObject({
      format: 'building-editor-recovery', validatedDesign: false, design: { width: 20 },
      pendingForms: [{ form: 'building', fields: expect.arrayContaining([expect.objectContaining({ name: 'width', value: '1' })]) }]
    });
    fireEvent.change(width, { target: { value: '22' } });
    fireEvent.click(within(required(width.closest<HTMLFormElement>('form'))).getByRole<HTMLButtonElement>('button', { name: 'Apply' }));
    expect(screen.getByText(/Unsaved changes are only kept/)).toBeTruthy();
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(apiPath('/api/building-editor/save'), expect.objectContaining({
      method: 'POST', body: expect.stringContaining('"width":22')
    }), true));
    await screen.findByText(/Saved design/);
  });

  it('blocks saving on conflict until the user discards local changes and reloads', async () => {
    const current = { ...design, width: 24, revision: 2 };
    let reads = 0;
    const request = fetchMock(async url => {
      if (url.endsWith('/save')) return response({ detail: 'Revision conflict' }, 409);
      return response(++reads === 1 ? state() : state(current, 2));
    });
    const unsubscribe = await openEditor(request);
    const width = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    fireEvent.change(width, { target: { value: '22' } });
    fireEvent.click(within(required(width.closest<HTMLFormElement>('form'))).getByRole<HTMLButtonElement>('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await screen.findByText(/The saved design changed/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Export local design' }).disabled).toBe(false);
    expect(width.value).toBe('22');
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const reload = screen.getByRole<HTMLButtonElement>('button', { name: 'Discard local changes and load saved design' });
    fireEvent.click(reload);
    expect(reads).toBe(1);
    fireEvent.click(reload);
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('24'));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }).disabled).toBe(false);
    cleanup();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('keeps applied and unapplied edits after failed conflict recovery and loads current state on retry', async () => {
    let reads = 0;
    const request = fetchMock(async url => {
      if (url.endsWith('/save')) return response({ detail: 'Revision conflict' }, 409);
      reads++;
      if (reads === 2) throw new Error('Recovery unavailable');
      return reads === 1 ? response(state()) : response(state({ ...design, width: 24, revision: 2 }, 2));
    });
    await openEditor(request);
    const width = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    const depth = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building depth (m)' });
    fireEvent.change(width, { target: { value: '22' } });
    fireEvent.click(within(required(width.closest<HTMLFormElement>('form'))).getByRole<HTMLButtonElement>('button', { name: 'Apply' }));
    fireEvent.change(depth, { target: { value: '21' } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));
    await screen.findByText(/The saved design changed/);
    const recover = screen.getByRole<HTMLButtonElement>('button', { name: 'Discard local changes and load saved design' });
    fireEvent.click(recover);
    await screen.findByText(/Recovery unavailable/);
    expect(width.value).toBe('22');
    expect(depth.value).toBe('21');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }).disabled).toBe(true);
    fireEvent.click(recover);
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('24'));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }).disabled).toBe(false);
  });

  it('undoes and redoes applied edits without saving them', async () => {
    const request = fetchMock(async () => response(state()));
    await openEditor(request);
    const width = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    fireEvent.change(width, { target: { value: '22' } });
    fireEvent.click(within(required(width.closest<HTMLFormElement>('form'))).getByRole<HTMLButtonElement>('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(width.value).toBe('20');
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Redo' }));
    expect(width.value).toBe('22');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('adds, selects, moves, and deletes an item through the form and visible plan/list selection', async () => {
    const request = fetchMock(async () => response(state()));
    await openEditor(request);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }).disabled).toBe(true);
    fireEvent.submit(required(document.querySelector<HTMLFormElement>('[data-form="new-room"]')));

    const roomButton = await screen.findByRole<HTMLButtonElement>('button', { name: 'Room: New room' });
    fireEvent.click(roomButton);
    expect(roomButton.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }).disabled).toBe(false);
    expect(query(document, 'svg.editor-plan rect.editor-selected')?.getAttribute('x')).toBe('0');
    expect(screen.getByRole('heading', { name: 'Properties: Room: New room' })).toBeTruthy();

    const properties = required(document.querySelector<HTMLFormElement>('[data-form="properties"]'));
    fireEvent.change(within(properties).getByRole('spinbutton', { name: 'X (m)' }), { target: { value: '8' } });
    fireEvent.change(within(properties).getByRole('spinbutton', { name: 'Z (m)' }), { target: { value: '8' } });
    fireEvent.submit(properties);
    expect(query(document, 'svg.editor-plan rect.editor-selected')?.getAttribute('x')).toBe('8');

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete selected item' }));
    expect(screen.queryByRole('button', { name: 'Room: New room' })).toBeNull();
    expect(document.querySelector('svg.editor-plan .editor-selected')).toBeNull();
    expect(document.querySelector<HTMLFormElement>('[data-form="properties"]')).toBeNull();
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Room: New room' })).toBeTruthy();
  });

  it('keeps a successful save distinct from a failed live simulator refresh', async () => {
    const request = fetchMock(async (url, options) => response(url.endsWith('/save')
      ? state(saveBody(options).design, 2) : state()));
    const onActivated = vi.fn().mockRejectedValue(new Error('Controller snapshot unavailable'));
    await openEditor(request, onActivated);
    const width = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
    fireEvent.change(width, { target: { value: '22' } });
    fireEvent.click(within(required(width.closest<HTMLFormElement>('form'))).getByRole<HTMLButtonElement>('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The design is saved, but the live simulator could not be refreshed');
    expect(alert.textContent).toContain('Controller snapshot unavailable');
    expect(alert.textContent).not.toContain('Save failed');
    expect(request.mock.calls.filter(([url]) => url.endsWith('/save'))).toHaveLength(1);
    expect(screen.queryByText('Unsaved changes are only kept in this editor until saved.')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save and activate' }).disabled).toBe(false);
    expect(onActivated).toHaveBeenCalledOnce();
  });

  it('retries activation and controller cleanup and reflects the refreshed status', async () => {
    let activationRetried = false;
    let cleanupRetried = false;
    const request = fetchMock(async (url, options = {}) => {
      if (url.endsWith('/retry')) activationRetried = true;
      if (url.endsWith('/retry-cleanup')) cleanupRetried = true;
      if (url === apiPath('/api/building-editor')) {
        return response({
          ...state(),
          activationStatus: activationRetried ? 'active' : 'failed',
          cleanup: cleanupRetried ? [{ status: 'completed' }] : [{ status: 'pending' }]
        });
      }
      return response(state());
    });
    const onActivated = vi.fn();
    await openEditor(request, onActivated);

    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry activation' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(apiPath('/api/building-editor/retry'), expect.objectContaining({ method: 'POST' }), true));
    expect(onActivated).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Retry activation' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry controller cleanup' })).toBeTruthy();

    fireEvent.click(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry controller cleanup' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(apiPath('/api/building-editor/retry-cleanup'), expect.objectContaining({ method: 'POST' }), true));
    expect(screen.queryByRole('button', { name: 'Retry controller cleanup' })).toBeNull();
  });
});
