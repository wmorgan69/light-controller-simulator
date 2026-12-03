import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountBoundary } from '../../../src/shared/frontend/account';
import type { Account } from '../../../src/shared/frontend/account';
import { installNavigation } from '../../../src/shared/frontend/navigation';
import { PeopleAccess } from '../../../src/shell/ui/frontend/people-access';
import { PendingBuildingAttempts } from '../../../src/shell/ui/frontend/pending-building-attempts';

const firstId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const secondId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const memberId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c518';
const account: Account = {
  userId: 'owner-account', name: 'Taylor', email: 'owner@example.test',
  emailVerified: true, status: 'active', permissions: []
};
let stopNavigation: (() => void) | undefined;
const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json',
    'X-Total-Count': String(Array.isArray(value) ? value.length : 0) } });
const catalog = [
  { id: firstId, name: 'North Campus', role: 'owner' },
  { id: secondId, name: 'South Annex', role: 'owner' }
];
const setup = (buildings: unknown = catalog, accessRole = 'owner') => {
  const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/accounts/me') return response(account);
    if (url === '/api/building-control/buildings') return response(buildings);
    if (url.endsWith('/access')) return response({ role: accessRole });
    if (url.includes('/members?')) return response([{ userAccountId: memberId, role: 'viewer' }]);
    if (url.startsWith('/api/accounts/users')) return response({ users: [], offset: 0, limit: 50, total: 0 });
    return response([]);
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
};

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  window.history.replaceState({}, '', '/people');
  stopNavigation = installNavigation();
});
afterEach(() => {
  cleanup();
  stopNavigation?.();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('lets a non-admin owner manage the selected building without loading global accounts', async () => {
  const fetcher = setup([...catalog, { id: memberId, name: 'Viewer building', role: 'viewer' }]);
  render(<PeopleAccess account={account} />);
  expect(await screen.findByRole('heading', { name: 'Members' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'North Campus' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Users' })).toBeNull();
  expect(screen.getByRole('option', { name: 'Viewer building' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Invitations' }));
  expect(await screen.findByRole('textbox', { name: 'Email address' })).toBeTruthy();
  expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/accounts/users'))).toBe(false);
  fireEvent.change(screen.getByLabelText('Building'), { target: { value: secondId } });
  expect(await screen.findByRole('heading', { name: 'South Annex' })).toBeTruthy();
  expect(window.location.search).toBe(`?buildingId=${secondId}`);
});

it.each(['editor', 'operator', 'viewer'])('exposes self-leave without owner controls for a selected %s building', async role => {
  window.history.replaceState({}, '', `/people?buildingId=${firstId}`);
  const fetcher = setup([{ id: firstId, name: 'North Campus', role }], role);
  render(<PeopleAccess account={account} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
  expect(screen.queryByLabelText('Email address')).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => /\/members|\/invitations/.test(String(url)))).toBe(false);
  expect(screen.queryByRole('link', { name: 'Users' })).toBeNull();
});

it.each(['?buildingId=invalid', `?buildingId=${memberId}`, '?buildingSelection=none'])(
  'does not silently replace an unavailable or explicitly cleared selection: %s', async search => {
  window.history.replaceState({}, '', `/people${search}`);
  setup();
  render(<PeopleAccess account={account} />);
  await screen.findByText(/The selected building is unavailable/);
  expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Leave building' })).toBeNull();
  expect(window.location.search).toBe(search);
});

it('allows administrators to open Users but does not confer building ownership', async () => {
  window.history.replaceState({}, '', '/people?section=users');
  const fetcher = setup([]);
  render(<PeopleAccess account={{ ...account, permissions: ['accounts:admin'] }} />);
  expect(await screen.findByRole('heading', { name: 'User management' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Users' }).getAttribute('aria-current')).toBe('page');
  expect(screen.getAllByRole('main')).toHaveLength(1);
  fireEvent.click(screen.getByRole('link', { name: 'Building access' }));
  await screen.findByText('You do not belong to any buildings.');
  expect(fetcher.mock.calls.some(([url]) => /\/members/.test(String(url)))).toBe(false);
});

it('rejects a non-admin Users deep link without requesting global account APIs', async () => {
  window.history.replaceState({}, '', '/people?section=users');
  const fetcher = setup();
  render(<PeopleAccess account={account} />);
  expect(screen.getByRole('alert').textContent).toContain('does not have access');
  expect(fetcher).not.toHaveBeenCalled();
});

it('does not turn a global administrator with viewer membership into a building owner', async () => {
  const fetcher = setup([{ ...catalog[0], role: 'viewer' }], 'viewer');
  render(<PeopleAccess account={{ ...account, permissions: ['accounts:admin'] }} />);
  expect(await screen.findByRole('button', { name: 'Leave building' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Users' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
  expect(screen.queryByLabelText('Email address')).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => /\/members|\/invitations/.test(String(url)))).toBe(false);
});

it('requires confirmation before a non-owner leaves and refreshes the authorized memberships', async () => {
  let member = true;
  const fetcher = setup([], 'viewer');
  const fallback = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => {
    const url = String(input);
    if (url === '/api/building-control/buildings')
      return Promise.resolve(response(member ? [{ ...catalog[0], role: 'viewer' }] : []));
    if (url.endsWith('/membership') && init?.method === 'DELETE') {
      member = false;
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return fallback(input, init);
  });
  render(<PeopleAccess account={account} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  expect(screen.getByText(`Leave building ${firstId}?`)).toBeTruthy();
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText('You do not belong to any buildings.');
  expect(screen.queryByRole('button', { name: 'Leave building' })).toBeNull();
  const mutations = fetcher.mock.calls.filter(([, init]) => init?.method === 'DELETE');
  expect(mutations).toHaveLength(1);
  expect(new Headers(mutations[0]?.[1]?.headers).get('X-Membership-Attempt')).toMatch(/^[a-f0-9-]{36}$/);
  expect(await PendingBuildingAttempts.selfLeaves(account.userId)).toEqual([]);
});

it.each(['completed', 'fenced'])(
  'retains an uncertain non-owner leave until an explicit %s recovery without replaying it', async status => {
  let member = true;
  const fetcher = setup([], 'operator');
  const fallback = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => {
    const url = String(input);
    if (url === '/api/building-control/buildings')
      return Promise.resolve(response(member ? [{ ...catalog[0], role: 'operator' }] : []));
    if (url.endsWith('/membership') && init?.method === 'DELETE')
      return Promise.resolve(response({}, 503));
    if (url.includes('/membership-attempts/') && url.endsWith('/reconcile')) {
      member = status !== 'completed';
      return Promise.resolve(response({ status }));
    }
    return fallback(input, init);
  });
  render(<PeopleAccess account={account} />);
  const leave = await screen.findByRole('button', { name: 'Leave building' });
  await waitFor(() => expect((leave as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(leave);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await screen.findByText(/membership update could not be confirmed/i);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(true));
  expect(await PendingBuildingAttempts.selfLeaves(account.userId)).toHaveLength(1);
  const check = await screen.findByRole('button', { name: 'Check pending leave' });
  await waitFor(() => expect((check as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(check);
  await screen.findByText(/building leave was checked/i);
  if (status === 'completed') await screen.findByText('You do not belong to any buildings.');
  else await waitFor(() => expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(false));
  expect(await PendingBuildingAttempts.selfLeaves(account.userId)).toEqual([]);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  expect(fetcher.mock.calls.filter(([url, init]) =>
    String(url).includes('/membership-attempts/') && init?.method === 'POST')).toHaveLength(1);
});

it('keeps the selected building when opening Users & access from the account menu', async () => {
  window.history.replaceState({}, '', `/building-control/?buildingId=${firstId}`);
  setup();
  render(<AccountBoundary>{() => <p>Protected content</p>}</AccountBoundary>);
  fireEvent.click(await screen.findByRole('button', { name: 'Account menu' }));
  expect(screen.getByRole('menuitem', { name: 'Users & access' }).getAttribute('href'))
    .toBe(`/people?buildingId=${firstId}`);
  expect(screen.queryByRole('menuitem', { name: 'Manage users' })).toBeNull();
});

it('guards building and section changes while an owner has an invitation draft', async () => {
  setup();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<PeopleAccess account={{ ...account, permissions: ['accounts:admin'] }} />);
  fireEvent.click(await screen.findByRole('tab', { name: 'Invitations' }));
  fireEvent.change(await screen.findByLabelText('Email address'), { target: { value: 'draft@example.test' } });
  fireEvent.change(screen.getByLabelText('Building'), { target: { value: secondId } });
  expect(window.location.search).toBe(`?buildingId=${firstId}`);
  expect((screen.getByLabelText('Building') as HTMLSelectElement).value).toBe(firstId);
  fireEvent.click(screen.getByRole('link', { name: 'Users' }));
  expect(screen.queryByRole('heading', { name: 'User management' })).toBeNull();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect((screen.getByLabelText('Email address') as HTMLInputElement).value).toBe('draft@example.test');
});

it.each([false, true])(
  'retains owner drafts across suspension and handles ownership-loss focus (user moved: %s)', async moved => {
  let owned = true;
  const fetcher = setup();
  const fallback = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(input => {
    if (String(input) === '/api/building-control/buildings')
      return Promise.resolve(response([{ ...catalog[0], role: owned ? 'owner' : 'editor' }]));
    if (String(input).endsWith('/access')) return Promise.resolve(response({ role: owned ? 'owner' : 'editor' }));
    return fallback(input);
  });
  render(<><button>Outside</button>
    <AccountBoundary>{current => <PeopleAccess account={current} />}</AccountBoundary></>);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(await screen.findByRole('tab', { name: 'Invitations' }));
  const email = await screen.findByLabelText('Email address');
  fireEvent.change(email, { target: { value: 'draft@example.test' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Members' }));
  fireEvent.click(screen.getByRole('button', { name: `Modify member ${memberId}` }));
  fireEvent.change(screen.getByLabelText(`Change role for ${memberId}`), { target: { value: 'editor' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Invitations' }));
  act(() => window.dispatchEvent(new Event('devices:authentication-required')));
  await waitFor(() => {
    expect(screen.getByRole('textbox', { name: 'Email address' })).toBe(email);
    expect((email as HTMLInputElement).disabled).toBe(false);
  });
  expect((email as HTMLInputElement).value).toBe('draft@example.test');
  fireEvent.click(screen.getByRole('tab', { name: 'Members' }));
  expect((screen.getByRole('combobox', { name: `Change role for ${memberId}` }) as HTMLSelectElement).value).toBe('editor');
  fireEvent.click(screen.getByRole('tab', { name: 'Invitations' }));
  email.focus();
  expect(document.activeElement).toBe(email);
  owned = false;
  act(() => window.dispatchEvent(new Event('devices:authentication-required')));
  const outside = screen.getByRole('button', { name: 'Outside' });
  if (moved) outside.focus();
  await screen.findByText('Role: Editor');
  expect(screen.queryByLabelText('Email address')).toBeNull();
  expect(screen.getByRole('button', { name: 'Leave building' })).toBeTruthy();
  expect(document.activeElement).toBe(moved ? outside : screen.getByRole('heading', { name: 'Building access' }));
  owned = true;
  act(() => window.dispatchEvent(new Event('devices:authentication-required')));
  await waitFor(() => expect((screen.getByLabelText('Email address') as HTMLInputElement).value).toBe(''));
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/invitations')).length).toBeGreaterThan(0);
});

it('offers bounded catalog recovery without exposing stale owner controls', async () => {
  const fetcher = setup();
  const fallback = fetcher.getMockImplementation()!;
  let failed = true;
  fetcher.mockImplementation(input => String(input) === '/api/building-control/buildings' && failed
    ? Promise.resolve(response({}, 503)) : fallback(input));
  render(<PeopleAccess account={account} />);
  await screen.findByText(/Buildings could not be loaded/);
  expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
  failed = false;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
  expect(await screen.findByRole('heading', { name: 'Members' })).toBeTruthy();
});
