import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BuildingMembers } from '../../../src/shell/ui/frontend/building-members';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const base = `/api/building-control/buildings/${buildingId}`;
const memberId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const response = (status: number, body: unknown = {}) => ({
  status, ok: status >= 200 && status < 300, json: async () => body
});

afterEach(() => {
  cleanup();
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
  fireEvent.click(screen.getByRole('button', { name: 'Leave building' }));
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
  fireEvent.click(await screen.findByRole('button', { name: 'Leave building' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  expect((await screen.findByRole('link', { name: 'Verify with multi-factor authentication' })).getAttribute('href')).toContain('stepUp=mfa');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  await screen.findByRole('button', { name: 'Leave building' });
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
});

it('blocks repeat mutations until an unconfirmed update is refreshed', async () => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${base}/access`) return response(200, { role: 'viewer' });
    if (url === `${base}/membership` && init?.method === 'DELETE') throw new Error('network');
    return response(500);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<BuildingMembers buildingId={buildingId} accountId="self" onMembershipChanged={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Leave building' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  expect(await screen.findByText(/update could not be confirmed/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh access' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Leave building' }) as HTMLButtonElement).disabled).toBe(false));
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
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
  fireEvent.click(await screen.findByRole('button', { name: 'Leave building' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
});
