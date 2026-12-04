import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BuildingInvitations } from '../../../src/shell/ui/frontend/building-invitations';
import { installNavigation } from '../../../src/shared/frontend/navigation';
import { PendingBuildingAttempts } from '../../../src/shell/ui/frontend/pending-building-attempts';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const invitationId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const userBase = '/api/building-control/invitations';
const ownerBase = `/api/building-control/buildings/${buildingId}/invitations`;
const invitation = { id: invitationId, buildingId, buildingName: 'North', email: 'person@example.test',
  role: 'editor', expiresAt: '2027-01-01T00:00:00Z' };
const response = (status: number, body: unknown = {}, total = Array.isArray(body) ? body.length : 0) => ({
  status, ok: status >= 200 && status < 300, json: async () => body,
  headers: new Headers({ 'X-Total-Count': String(total) })
});

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

it('shows the pending invitation range and total across pages', async () => {
  const invitations = Array.from({ length: 52 }, (_, index) => ({
    ...invitation, id: `0195b7d0-96d1-7b11-9d8a-${String(index).padStart(12, '0')}`
  }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'));
    return response(200, invitations.slice(offset, offset + 51), invitations.length);
  }));
  render(<BuildingInvitations buildingId={buildingId} />);
  expect(await screen.findByText('Invitations 1–50 of 52')).toBeTruthy();
  const previous = screen.getByRole('button', { name: 'Previous invitations' });
  const next = screen.getByRole('button', { name: 'Next invitations' });
  expect(previous.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  expect(next.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  fireEvent.click(next);
  expect(await screen.findByText('Invitations 51–52 of 52')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pending building invitations' }));
  expect((screen.getByRole('button', { name: 'Next invitations' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Previous invitations' }));
  expect(await screen.findByText('Invitations 1–50 of 52')).toBeTruthy();
});

it('treats a role-only invitation draft as unsaved and clears it after a successful send', async () => {
  const work = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
    url === ownerBase && init?.method === 'POST' ? response(202) : response(200, [])));
  render(<BuildingInvitations buildingId={buildingId} onWorkState={work} />);
  const role = await screen.findByRole('combobox', { name: 'Invitation role' }) as HTMLSelectElement;
  await waitFor(() => expect(role.disabled).toBe(false));
  fireEvent.change(role, { target: { value: 'editor' } });
  expect(work).toHaveBeenLastCalledWith({ dirty: true, pending: false });
  fireEvent.change(screen.getByRole('textbox', { name: 'Email address' }), { target: { value: 'new@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText('Invitation requested.');
  await waitFor(() => expect(work).toHaveBeenLastCalledWith({ dirty: false, pending: false }));
  expect((screen.getByRole('combobox', { name: 'Invitation role' }) as HTMLSelectElement).value).toBe('viewer');
});

it.each([false, true])('handles focus after a pending invitation mutation (user moved: %s)', async moved => {
  let finish!: (value: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
    url === ownerBase && init?.method === 'POST'
      ? new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; })
      : response(200, [])));
  render(<><button>Outside</button><BuildingInvitations buildingId={buildingId} /></>);
  fireEvent.change(await screen.findByRole('textbox', { name: 'Email address' }), { target: { value: 'new@example.test' } });
  const send = screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  const outside = screen.getByRole('button', { name: 'Outside' });
  if (moved) outside.focus();
  await act(async () => { finish(response(202)); });
  const result = await screen.findByText('Invitation requested.');
  expect(document.activeElement).toBe(moved ? outside : result);
});

it('reports an error if the owner invitation count is missing', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ...response(200, []), headers: new Headers()
  })));
  render(<BuildingInvitations buildingId={buildingId} />);
  expect(await screen.findByText('Invitations could not be loaded. Try again.')).toBeTruthy();
  expect(screen.queryByText('Invitations 0–0 of 0')).toBeNull();
});

it('keeps an uncertain owner attempt fenced after a list refresh and a failed check', async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${ownerBase}?offset=0&limit=51`) return response(200, []);
    if (url === ownerBase && init?.method === 'POST') return response(503);
    if (url.includes('/attempts/')) return response(503);
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address');
  expect(screen.getByRole('heading', { name: 'Invite to building' })).toBeTruthy();
  expect(screen.getByText(/Access is granted when they accept\./)).toBeTruthy();
  fireEvent.change(email, { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText(/invitation update needs to be checked/i);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  await screen.findByText('No pending invitations.');
  expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check invitation update' }));
  await screen.findByText(/invitation recovery is unavailable/i);
  expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(true);
  expect(fetcher.mock.calls.filter(([url, init]) => url === ownerBase && init?.method === 'POST')).toHaveLength(1);
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pending building invitations' }));
});

it('does not send an invitation if the recovery marker cannot be stored', async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => response(200, []));
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address');
  fireEvent.change(email, { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText(/invitation recovery is unavailable/i);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
});

it('reports a definitive invitation result if another tab already removed the marker', async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === ownerBase && init?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; });
    return response(200, []);
  }));
  render(<BuildingInvitations buildingId={buildingId} />);
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'invitation');
  store.remove(store.list()[0]);
  await act(async () => { finish(response(202)); });
  await screen.findByText(/invitation requested/i);
  expect(screen.queryByText(/invitation update could not be confirmed/i)).toBeNull();
});

it.each(['completed', 'fenced'])('recognizes a terminal %s response from a racing invitation', async status => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
    url === ownerBase && init?.method === 'POST' ? response(409, { status }) : response(200, [])));
  render(<BuildingInvitations buildingId={buildingId} />);
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText(/invitation update was checked/i);
  expect(window.localStorage.length).toBe(0);
});

it.each(['existing', 'queued'])('refreshes invitations after a %s marker disappears in another tab', async timing => {
  const store = await PendingBuildingAttempts.forBuilding(buildingId, 'invitation');
  store.add();
  const key = Object.keys(window.localStorage)[0];
  const oldValue = window.localStorage.getItem(key);
  if (timing === 'queued') store.remove(store.list()[0]);
  let release!: (value: ReturnType<typeof response>) => void;
  let lists = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    lists++;
    return lists === 1 ? response(200, []) : new Promise<ReturnType<typeof response>>(resolve => { release = resolve; });
  }));
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address');
  await waitFor(() => expect((email as HTMLInputElement).disabled).toBe(timing === 'existing'));
  if (timing === 'existing') window.localStorage.removeItem(key);
  else fireEvent(window, new StorageEvent('storage', { key, newValue: oldValue }));
  fireEvent(window, new StorageEvent('storage', { key, oldValue }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect((email as HTMLInputElement).disabled).toBe(true);
  await act(async () => { release(response(200, [])); });
  await waitFor(() => expect((screen.getByLabelText('Email address') as HTMLInputElement).disabled).toBe(false));
});

it('refreshes after a removal arrives before invitation marker storage initializes', async () => {
  const createStore = PendingBuildingAttempts.forBuilding.bind(PendingBuildingAttempts);
  let releaseStore!: () => void;
  vi.spyOn(PendingBuildingAttempts, 'forBuilding').mockImplementation((id, kind, account) => kind === 'invitation'
    ? new Promise(resolve => { releaseStore = () => { void createStore(id, kind, account).then(resolve); }; })
    : createStore(id, kind, account));
  let releaseList!: (value: ReturnType<typeof response>) => void;
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async () => ++reads === 1 ? response(200, []) :
    new Promise<ReturnType<typeof response>>(resolve => { releaseList = resolve; })));
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address');
  await waitFor(() => expect(releaseStore).toBeTypeOf('function'));
  expect((email as HTMLInputElement).disabled).toBe(true);
  fireEvent(window, new StorageEvent('storage', { key: 'devices:building-invitation-attempt-v1:other', oldValue: '1' }));
  await waitFor(() => expect(releaseList).toBeTypeOf('function'));
  await act(async () => { releaseStore(); });
  expect((email as HTMLInputElement).disabled).toBe(true);
  await act(async () => { releaseList(response(200, [])); });
  await waitFor(() => expect((email as HTMLInputElement).disabled).toBe(false));
});

it('reports a cross-owner attempt conflict without claiming reconciliation', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
    url === ownerBase && init?.method === 'POST'
      ? response(409, { type: 'https://tools.ietf.org/html/rfc9110#section-15.5.10', title: 'Invitation attempt conflict' })
      : response(200, [])));
  render(<BuildingInvitations buildingId={buildingId} />);
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText(/request conflicted and was not applied/i);
  expect(window.localStorage.length).toBe(1);
  expect(screen.queryByText(/invitation update was checked/i)).toBeNull();
});

it('retains the marker when reconciliation requires MFA and retries only on request', async () => {
  let mfa = true;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${ownerBase}?offset=0&limit=51`) return response(200, []);
    if (url === ownerBase && init?.method === 'POST') return response(503);
    if (url.includes('/attempts/')) return mfa
      ? response(403, { type: 'urn:devices:problem:mfa-required' }) : response(200, { status: 'fenced' });
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address');
  fireEvent.change(email, { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText(/invitation update needs to be checked/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check invitation update' }));
  await screen.findByRole('link', { name: 'Verify with multi-factor authentication' });
  expect(screen.getByText(/invitation update needs to be checked/i)).toBeTruthy();
  mfa = false;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Check invitation update' }));
  await screen.findByText(/invitation update was checked/i);
  expect(fetcher.mock.calls.filter(([url, init]) => url === ownerBase && init?.method === 'POST')).toHaveLength(1);
});

it('distinguishes recovery capacity limits from invitation limits', async () => {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? response(429, { type: 'urn:devices:problem:invitation-attempt-limit' }) : response(200, []));
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address');
  fireEvent.change(email, { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  await screen.findByText(/invitation recovery capacity was reached/i);
  expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(/invitation update needs to be checked/i)).toBeNull();
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pending building invitations' }));
});

it('retains an unknown attempt when reconciliation reaches capacity', async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === ownerBase && init?.method === 'POST') return response(503);
    if (url.includes('/attempts/')) return response(429, { type: 'urn:devices:problem:invitation-attempt-limit' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Check invitation update' }));
  await screen.findByText(/invitation recovery capacity was reached/i);
  expect(screen.getByText(/invitation update needs to be checked/i)).toBeTruthy();
  expect(window.localStorage.length).toBe(1);
  expect(fetcher.mock.calls.filter(([url, init]) => url === ownerBase && init?.method === 'POST')).toHaveLength(1);
});

it('does not steal focus if the user moves during an invitation check', async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${ownerBase}?offset=0&limit=51`) return response(200, []);
    if (url === ownerBase && init?.method === 'POST') return response(503);
    if (url.includes('/attempts/')) return new Promise<ReturnType<typeof response>>(resolve => { finish = resolve; });
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<><button type="button">Other control</button><BuildingInvitations buildingId={buildingId} /></>);
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'new@example.test' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
  const check = await screen.findByRole('button', { name: 'Check invitation update' });
  check.focus();
  fireEvent.click(check);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(check.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(check);
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/attempts/'))).toHaveLength(1);
  const other = screen.getByRole('button', { name: 'Other control' });
  other.focus();
  finish(response(200, { status: 'fenced' }));
  await screen.findByText(/invitation update was checked/i);
  expect(document.activeElement).toBe(other);
});

it('preserves an uncertain owner attempt across navigation until explicitly reconciled', async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${ownerBase}?offset=0&limit=51`) return response(200, []);
    if (url === ownerBase && init?.method === 'POST') {
      expect(new Headers(init.headers).get('X-Invitation-Attempt')).toMatch(/^[a-f0-9-]{36}$/);
      throw new Error('network');
    }
    if (url.includes('/attempts/') && url.endsWith('/reconcile')) return response(200, { status: 'fenced' });
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const uninstall = installNavigation();
  try {
    const first = render(<><a href="/instrumentation/">Instrumentation</a><BuildingInvitations buildingId={buildingId} /></>);
    const email = await screen.findByLabelText('Email address');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.change(email, { target: { value: 'new@example.test' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.submit(screen.getByRole('form', { name: 'Invite to building' }));
    await screen.findByText(/invitation update could not be confirmed/i);
    expect(JSON.stringify(window.localStorage)).not.toContain('new@example.test');
    fireEvent.click(screen.getByRole('link', { name: 'Instrumentation' }));
    expect(window.location.pathname).toBe('/instrumentation/');
    first.unmount();
    render(<BuildingInvitations buildingId={buildingId} />);
    await screen.findByText(/invitation update needs to be checked/i);
    expect((screen.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement).disabled).toBe(true);
    const check = screen.getByRole('button', { name: 'Check invitation update' });
    check.focus();
    fireEvent.click(check);
    const checked = await screen.findByText(/invitation update was checked/i);
    await waitFor(() => expect(document.activeElement).toBe(checked));
    expect(fetcher.mock.calls.filter(([url, init]) => url === ownerBase && init?.method === 'POST')).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('/attempts/'))).toHaveLength(1);
  } finally { uninstall(); }
});

it('lists invitations without a building membership and accepts only after confirmation', async () => {
  let invitations = [invitation];
  const accepted = vi.fn();
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${userBase}?offset=0&limit=51`) return response(200, invitations);
    if (url === `${userBase}/${invitationId}/accept` && init?.method === 'POST') {
      expect(new Headers(init.headers).get('X-CSRF')).toBe('1');
      invitations = [];
      return response(204);
    }
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations onAccepted={accepted} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Accept invitation to North' }));
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await screen.findByText('No pending invitations.');
  expect(accepted).toHaveBeenCalledOnce();
  expect(screen.getByText('Invitation updated.')).toBeTruthy();
});

it('returns to an earlier invitee page when its last invitation is accepted', async () => {
  let invitations = Array.from({ length: 51 }, (_, index) => ({
    ...invitation, id: `0195b7d0-96d1-7b11-9d8a-${String(index).padStart(12, '0')}`,
    buildingName: `Building ${index}`
  }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { invitations = invitations.slice(0, 50); return response(204); }
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'));
    return response(200, invitations.slice(offset, offset + 51));
  }));
  render(<BuildingInvitations />);
  fireEvent.click(await screen.findByRole('button', { name: 'Next invitations' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Accept invitation to Building 50' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  expect(await screen.findByText('Building 0')).toBeTruthy();
  expect(screen.queryByText('No pending invitations.')).toBeNull();
});

it('describes the selected invitation on the focused confirmation and shows expiry in UTC', async () => {
  const second = { ...invitation, id: '0195b7d0-96d1-7b11-9d8a-7744b0d1c518',
    buildingName: 'South', email: 'other@example.test', expiresAt: '2027-02-02T13:45:00+02:00' };
  vi.stubGlobal('fetch', vi.fn(async () => response(200, [invitation, second])));
  render(<BuildingInvitations />);
  const south = await screen.findByText('South');
  const time = south.closest('li')?.querySelector('time');
  expect(time?.getAttribute('datetime')).toBe(second.expiresAt);
  expect(time?.textContent).toBe('Feb 2, 2027, 11:45 AM UTC');

  const decline = screen.getByRole('button', { name: 'Decline invitation to South' });
  decline.focus();
  fireEvent.click(decline);
  const confirm = screen.getByRole('button', {
    name: 'Confirm', description: 'Decline the invitation to South for other@example.test?'
  });
  expect(document.activeElement).toBe(confirm);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(decline);

  fireEvent.click(screen.getByRole('button', { name: 'Accept invitation to North' }));
  expect(document.activeElement).toBe(screen.getByRole('button', {
    name: 'Confirm', description: 'Accept the invitation to North for person@example.test?'
  }));
});

it('describes the selected recipient when revoking among owner invitations', async () => {
  const second = { ...invitation, id: '0195b7d0-96d1-7b11-9d8a-7744b0d1c518', email: 'other@example.test' };
  vi.stubGlobal('fetch', vi.fn(async () => response(200, [invitation, second])));
  render(<BuildingInvitations buildingId={buildingId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke invitation for other@example.test' }));
  expect(document.activeElement).toBe(screen.getByRole('button', {
    name: 'Confirm', description: 'Revoke the invitation to North for other@example.test?'
  }));
});

it('creates and revokes owner invitations without exposing account existence', async () => {
  let invitations = [invitation];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${ownerBase}?offset=0&limit=51`) return response(200, invitations);
    if (url === ownerBase && init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ email: 'new@example.test', role: 'owner' });
      expect(new Headers(init.headers).get('X-CSRF')).toBe('1');
      return response(202);
    }
    if (url === `${ownerBase}/${invitationId}` && init?.method === 'DELETE') {
      invitations = [];
      return response(204);
    }
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  await screen.findByText('person@example.test');
  fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'new@example.test' } });
  fireEvent.change(screen.getByLabelText('Invitation role'), { target: { value: 'owner' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Invite to building' }));
  await screen.findByText('Invitation requested.');
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke invitation for person@example.test' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await screen.findByText('No pending invitations.');
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
});

it('treats a missing invitation as unavailable and requires refresh before another mutation', async () => {
  let invitations = [invitation];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${userBase}?offset=0&limit=51`) return response(200, invitations);
    if (url === `${userBase}/${invitationId}/decline` && init?.method === 'POST') {
      invitations = [];
      return response(404);
    }
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations />);
  fireEvent.click(await screen.findByRole('button', { name: 'Decline invitation to North' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await screen.findByText('This invitation is no longer available. Refresh the list.');
  expect((screen.getByRole('button', { name: 'Decline invitation to North' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  await screen.findByText('No pending invitations.');
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('does not replay a failed request and explains the ambiguous outcome', async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${userBase}?offset=0&limit=51`) return response(200, [invitation]);
    if (init?.method === 'POST') throw new Error('network');
    return response(500);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations />);
  fireEvent.click(await screen.findByRole('button', { name: 'Decline invitation to North' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await screen.findByText(/invitation update could not be confirmed/);
  expect((screen.getByRole('button', { name: 'Decline invitation to North' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Decline invitation to North' }) as HTMLButtonElement).disabled).toBe(false));
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('requires explicit MFA recovery for denied owner requests', async () => {
  let denied = true;
  const fetcher = vi.fn(async () => denied
    ? response(403, { type: 'urn:devices:problem:mfa-required' }) : response(200, []));
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  expect((await screen.findByRole('link', { name: 'Verify with multi-factor authentication' })).getAttribute('href')).toContain('stepUp=mfa');
  denied = false;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh invitations' }));
  await screen.findByRole('form', { name: 'Invite to building' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('retains the invitation form after a rate limit and does not retry automatically', async () => {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST' ? response(429) : response(200, []));
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations buildingId={buildingId} />);
  const email = await screen.findByLabelText('Email address') as HTMLInputElement;
  fireEvent.change(email, { target: { value: 'new@example.test' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Invite to building' }));
  await screen.findByText('The invitation limit was reached. Try again later.');
  expect(email.value).toBe('new@example.test');
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('rejects malformed lists rather than showing an empty state', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(200, [{ ...invitation, role: 'unknown' }])));
  render(<BuildingInvitations />);
  await screen.findByText('Invitations could not be loaded. Try again.');
  expect(screen.queryByText('No pending invitations.')).toBeNull();
});

it('pages through bounded invitation lists', async () => {
  const firstPage = Array.from({ length: 51 }, (_, index) => ({
    ...invitation, id: `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
    buildingName: `Building ${index}`
  }));
  const fetcher = vi.fn(async (url: string) => response(200, url.includes('offset=50') ? [invitation] : firstPage));
  vi.stubGlobal('fetch', fetcher);
  render(<BuildingInvitations />);
  await screen.findByText('Building 0');
  expect(screen.queryByText('Building 50')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next invitations' }));
  await screen.findByText('North');
  expect(fetcher.mock.calls.some(([url]) => url === `${userBase}?offset=50&limit=51`)).toBe(true);
  expect((screen.getByRole('button', { name: 'Next invitations' }) as HTMLButtonElement).disabled).toBe(true);
});
