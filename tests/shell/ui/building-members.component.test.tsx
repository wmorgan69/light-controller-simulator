import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BuildingMembers } from '../../../src/shell/ui/frontend/building-members';
import { PendingSelfLeaves } from '../../../src/shell/ui/frontend/pending-self-leaves';
import { PendingBuildingAttempts } from '../../../src/shell/ui/frontend/pending-building-attempts';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const base = `/api/building-control/buildings/${buildingId}`;
const memberId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const response = (status: number, body: unknown = {}) => ({
  status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body)
});

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

it('uses authoritative roles, confirms changes, and reloads members', async () => {
  let role = 'viewer';
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'owner' });
    if (url === `${base}/members?offset=0&limit=51`) return response(200, [{ userAccountId: memberId, role }]);
    if (url === `${base}/invitations?offset=0&limit=51`) return response(200, []);
    if (url === `${base}/members/${memberId}` && init?.method === 'PUT') {
      expect(new Headers(init.headers).get('X-CSRF')).toBe('1');
      expect(JSON.parse(String(init.body))).toEqual({ role: 'editor' });
      role = 'editor';
      return response(204);
    }
    return response(500);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const selector = await screen.findByRole('combobox', { name: `Change role for ${memberId}` });
  await waitFor(() => expect((selector as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(selector, { target: { value: 'editor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await screen.findByText('Role: Editor');
  expect(screen.getByText('Building access updated.')).toBeTruthy();
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
});

it('describes the selected member and building on focused confirmations', async () => {
  const secondId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c518';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `${base}/access`) return response(200, { role: 'owner' });
    if (url === `${base}/members?offset=0&limit=51`) return response(200, [
      { userAccountId: memberId, role: 'viewer' }, { userAccountId: secondId, role: 'operator' }
    ]);
    if (url === `${base}/invitations?offset=0&limit=51`) return response(200, []);
    return response(500);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const remove = await screen.findByRole('button', { name: `Remove member ${secondId}` });
  await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));
  remove.focus();
  fireEvent.click(remove);
  expect(document.activeElement).toBe(screen.getByRole('button', {
    name: 'Confirm', description: `Remove member ${secondId} from building ${buildingId}?`
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(remove);

  const selector = screen.getByRole('combobox', { name: `Change role for ${memberId}` });
  fireEvent.change(selector, { target: { value: 'editor' } });
  fireEvent.click(within(selector.closest('li') as HTMLElement).getByRole('button', { name: 'Change role' }));
  expect(document.activeElement).toBe(screen.getByRole('button', {
    name: 'Confirm', description: `Change member ${memberId} to Editor in building ${buildingId}?`
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Leave building' }));
  expect(document.activeElement).toBe(screen.getByRole('button', {
    name: 'Confirm', description: `Leave building ${buildingId}?`
  }));
});

it('does not expose owner controls to a viewer and reports the last-owner conflict', async () => {
  let role = 'viewer';
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role });
    if (url === `${base}/membership` && init?.method === 'DELETE')
      return response(409, { type: 'urn:devices:problem:last-building-owner' });
    if (url.startsWith(`${base}/members?`)) return response(200, []);
    return response(500);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  expect(await screen.findByText('Role: Viewer')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
  const leave = screen.getByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  expect(await screen.findByText('The building must retain at least one owner.')).toBeTruthy();
  expect(fetchMock.mock.calls.filter(([url]) => url.includes('/members?'))).toHaveLength(0);
  role = 'owner';
});

it('offers explicit MFA recovery and never replays a denied mutation', async () => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE')
      return response(403, { type: 'urn:devices:problem:mfa-required' });
    return response(500);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  expect(await screen.findByRole('button', { name: 'Verify' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  await screen.findByRole('button', { name: 'Leave building' });
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
});

it('blocks repeat leave until the member explicitly checks its attempt', async () => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE') throw new Error('network');
    if (url.includes('/membership-attempts/') && url.endsWith('/reconcile')) return response(200, { status: 'fenced' });
    return response(500);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<><PendingSelfLeaves accountId="self" onChecked={() => {}} />
    <BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} /></>);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  expect(await screen.findByText(/update could not be confirmed/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Check pending leave' }));
  await screen.findByText(/building leave was checked/i);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(false));
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
});

it('retains a self-leave marker through MFA and retries only on request', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.add(true);
  let mfa = true;
  const fetchMock = vi.fn(async () => mfa
    ? response(403, { type: 'urn:devices:problem:mfa-required' })
    : response(200, { status: 'completed' }));
  vi.stubGlobal('fetch', fetchMock);
  render(<PendingSelfLeaves accountId="self" onChecked={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check pending leave' }));
  await screen.findByRole('link', { name: 'Verify with multi-factor authentication' });
  expect(window.localStorage.length).toBe(1);
  mfa = false;
  expect(fetchMock).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Check pending leave' }));
  await screen.findByText(/building leave was checked/i);
  expect(window.localStorage.length).toBe(0);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('keeps a self-leave marker when recovery capacity is exhausted', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.add(true);
  vi.stubGlobal('fetch', vi.fn(async () => response(429, { type: 'urn:devices:problem:membership-attempt-limit' })));
  render(<PendingSelfLeaves accountId="self" onChecked={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check pending leave' }));
  await screen.findByText(/membership recovery capacity was reached/i);
  expect(window.localStorage.length).toBe(1);
  expect((screen.getByRole('button', { name: 'Check pending leave' }) as HTMLButtonElement).disabled).toBe(true);
});

it('retains a self-leave marker and identifies access loss during recovery', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.add(true);
  vi.stubGlobal('fetch', vi.fn(async () => response(404)));
  render(<PendingSelfLeaves accountId="self" onChecked={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check pending leave' }));
  await screen.findByText(/an owner on this browser can check/i);
  expect(window.localStorage.length).toBe(1);
});

it('checks other pending leaves even if one cannot be recovered', async () => {
  const otherBuilding = '0195b7d0-96d1-7b11-9d8a-7744b0d1c518';
  const first = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  const second = await PendingBuildingAttempts.forBuilding(otherBuilding, 'membership', 'self');
  first.add(true);
  second.add(true);
  const [failed, completed] = await PendingBuildingAttempts.selfLeaves('self');
  const fetchMock = vi.fn(async (url: string) => url.includes(`/${failed.attempt}/`)
    ? response(404) : response(200, { status: 'completed' }));
  vi.stubGlobal('fetch', fetchMock);
  render(<PendingSelfLeaves accountId="self" buildings={[{ id: failed.buildingId, name: 'North building' }]} onChecked={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check pending leave' }));
  await screen.findByText(/some building leaves were checked/i);
  const failedItem = screen.getByText(`Building ID: ${failed.buildingId}`).closest('li');
  const completedItem = screen.getByText(`Building ID: ${completed.buildingId}`).closest('li');
  expect(failedItem && within(failedItem).getByText('North building')).toBeTruthy();
  expect(failedItem && within(failedItem).getByText(/an owner on this browser can check/i)).toBeTruthy();
  expect(completedItem && within(completedItem).getByText(/checked. review your buildings/i)).toBeTruthy();
  expect((await PendingBuildingAttempts.selfLeaves('self')).map(item => item.attempt)).toEqual([failed.attempt]);
  expect(fetchMock.mock.calls[0][0]).toContain(`/${failed.attempt}/`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/${completed.attempt}/`);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([403, 404])('reports access loss for a non-JSON %i response', async status => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.add(true);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ...response(status), text: async () => 'Unavailable' })));
  render(<PendingSelfLeaves accountId="self" onChecked={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check pending leave' }));
  await screen.findByText(/an owner on this browser can check/i);
  expect(store.list()).toHaveLength(1);
});

it.each(['completed', 'fenced'])('recognizes a terminal %s response from a racing leave', async status => {
  const changed = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE') return response(409, { status });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={changed} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText(/membership update was checked/i);
  expect(changed).toHaveBeenCalledOnce();
  expect(window.localStorage.length).toBe(0);
});

it('prevents a same-tab check while leave is pending and handles an already-removed marker', async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  const changed = vi.fn();
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE')
      return new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<><PendingSelfLeaves accountId="self" onChecked={() => {}} />
    <BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={changed} /></>);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  const check = await screen.findByRole('button', { name: 'Check pending leave' });
  await waitFor(() => expect((check as HTMLButtonElement).disabled).toBe(true));
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.remove(store.list()[0]);
  await act(async () => { finish(response(204)); });
  expect(changed).toHaveBeenCalledOnce();
  expect(screen.queryByText(/membership update could not be confirmed/i)).toBeNull();
});

it.each(['existing', 'queued'])('refreshes membership after a %s marker disappears in another tab', async timing => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.add(true);
  const key = Object.keys(window.localStorage)[0];
  const oldValue = window.localStorage.getItem(key);
  if (timing === 'queued') store.remove(store.list()[0]);
  let release!: (value: ReturnType<typeof response>) => void;
  let accessCount = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `${base}/access`) {
      accessCount++;
      if (accessCount > 1) return new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
      return response(200, { role: 'viewer' });
    }
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(timing === 'existing'));
  if (timing === 'existing') window.localStorage.removeItem(key);
  else fireEvent(window, new StorageEvent('storage', { key, newValue: oldValue }));
  fireEvent(window, new StorageEvent('storage', { key, oldValue }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(screen.queryByRole('button', { name: 'Leave building' })).toBeNull();
  await act(async () => { release(response(200, { role: 'viewer' })); });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(false));
});

it('refreshes after a removal arrives before membership marker storage initializes', async () => {
  const createStore = PendingBuildingAttempts.forBuilding.bind(PendingBuildingAttempts);
  let releaseStore!: () => void;
  vi.spyOn(PendingBuildingAttempts, 'forBuilding').mockImplementation((id, kind, account) => kind === 'membership'
    ? new Promise(resolve => { releaseStore = () => { void createStore(id, kind, account).then(resolve); }; })
    : createStore(id, kind, account));
  let releaseAccess!: (value: ReturnType<typeof response>) => void;
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `${base}/access`) return ++reads === 1 ? response(200, { role: 'viewer' }) :
      new Promise<ReturnType<typeof response>>(resolve => { releaseAccess = resolve; });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect(releaseStore).toBeTypeOf('function'));
  expect((leave as HTMLButtonElement).disabled).toBe(true);
  fireEvent(window, new StorageEvent('storage', { key: 'devices:building-membership-attempt-v1:other', oldValue: '1' }));
  await waitFor(() => expect(releaseAccess).toBeTypeOf('function'));
  await act(async () => { releaseStore(); });
  expect(screen.queryByRole('button', { name: 'Leave building' })).toBeNull();
  await act(async () => { releaseAccess(response(200, { role: 'viewer' })); });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(false));
});

it('retains a role draft after an attempt conflict and owner recheck', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'owner' });
    if (url.startsWith(`${base}/members?`)) return response(200, [{ userAccountId: memberId, role: 'viewer' }]);
    if (url === `${base}/members/${memberId}` && init?.method === 'PUT')
      return response(409, { type: 'urn:devices:problem:membership-attempt-conflict' });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const selector = await screen.findByRole('combobox', { name: `Change role for ${memberId}` });
  await waitFor(() => expect((selector as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(selector, { target: { value: 'editor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText(/request conflicted and was not applied/i);
  await waitFor(() => expect((screen.getByRole('combobox', { name: `Change role for ${memberId}` }) as HTMLSelectElement).value).toBe('editor'));
});

it('discards an owner draft when a denial races a deferred cross-tab refresh', async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'owner' });
    if (url.startsWith(`${base}/members?`)) return response(200, [{ userAccountId: memberId, role: 'viewer' }]);
    if (url === `${base}/members/${memberId}` && init?.method === 'PUT')
      return new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const selector = await screen.findByRole('combobox', { name: `Change role for ${memberId}` });
  await waitFor(() => expect((selector as HTMLSelectElement).disabled).toBe(false));
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'draft@example.test' } });
  fireEvent.change(selector, { target: { value: 'editor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  const key = Object.keys(window.localStorage)[0];
  const oldValue = window.localStorage.getItem(key);
  window.localStorage.removeItem(key);
  fireEvent(window, new StorageEvent('storage', { key, oldValue }));
  await act(async () => { finish(response(403)); });
  await waitFor(() => expect((screen.getByRole('combobox', { name: `Change role for ${memberId}` }) as HTMLSelectElement).value).toBe('viewer'));
  await waitFor(() => expect((screen.getByLabelText('Email address') as HTMLInputElement).value).toBe(''));
});

it('restores focus when a denied membership check races a deferred refresh', async () => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'membership', 'self');
  store.add();
  let finish!: (value: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `${base}/access`) return response(200, { role: 'owner' });
    if (url.includes('/membership/attempts/')) return new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const check = await screen.findByRole('button', { name: 'Check membership update' });
  fireEvent.click(check);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  (await screen.findByLabelText('Email address')).focus();
  const key = Object.keys(window.localStorage)[0];
  const oldValue = window.localStorage.getItem(key);
  window.localStorage.removeItem(key);
  fireEvent(window, new StorageEvent('storage', { key, oldValue }));
  await act(async () => { finish(response(403)); });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Building access' })));
});

it('reports a cross-owner attempt conflict without claiming reconciliation', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE')
      return response(409, { type: 'urn:devices:problem:membership-attempt-conflict' });
    return response(200, []);
  }));
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText(/request conflicted and was not applied/i);
  expect(window.localStorage.length).toBe(1);
  expect(screen.queryByText(/membership update was checked/i)).toBeNull();
});

it('refreshes the building catalog after leaving', async () => {
  const changed = vi.fn();
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE') {
      expect(new Headers(init.headers).get('X-CSRF')).toBe('1');
      return response(204);
    }
    return response(500);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={changed} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
});
