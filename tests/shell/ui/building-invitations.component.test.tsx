import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BuildingInvitations } from '../../../src/shell/ui/frontend/building-invitations';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const invitationId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const userBase = '/api/building-control/invitations';
const ownerBase = `/api/building-control/buildings/${buildingId}/invitations`;
const invitation = { id: invitationId, buildingId, buildingName: 'North', email: 'person@example.test',
  role: 'editor', expiresAt: '2027-01-01T00:00:00Z' };
const response = (status: number, body: unknown = {}) => ({
  status, ok: status >= 200 && status < 300, json: async () => body
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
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
