import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installNavigation } from '../../../src/shared/frontend/navigation';
import { installSessionBinding } from '../../../src/shared/frontend/session-binding';
import { ShellApp } from '../../../src/shell/ui/frontend/app';

vi.mock('../../../src/shell/ui/frontend/dashboard', () => ({
  Dashboard: () => <main><h1>Buildings dashboard</h1></main>
}));
vi.mock('../../../src/shell/ui/frontend/users', () => ({
  Users: () => <main><h1>Users</h1></main>
}));
vi.mock('../../../src/shell/ui/frontend/site-host', () => ({
  SiteHost: ({ site }: { site: string }) => <main><h1>{site}</h1></main>
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

it('offers a same-tab path back to Buildings from an unknown page', async () => {
  window.history.replaceState({}, '', '/missing-page');
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions: []
    })
  })));
  const stop = installNavigation();
  render(<ShellApp />);
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: 'Back to Buildings' }));
  expect(await screen.findByRole('heading', { name: 'Buildings dashboard' })).toBeTruthy();
  expect(window.location.pathname).toBe('/');
  stop();
});

it('shows the not-found page even when the visitor is signed out', async () => {
  window.history.replaceState({}, '', '/missing-page');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401 })));
  render(<ShellApp />);
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to Buildings' }).getAttribute('href')).toBe('/');
});

it('shows the landing page and preserves the gateway sign-in return path', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401 })));
  render(<ShellApp />);
  expect(await screen.findByRole('heading', { name: 'Manage your building systems' })).toBeTruthy();
  const main = screen.getByRole('main');
  const signIn = main.querySelector<HTMLAnchorElement>('a[href]');
  expect(signIn?.getAttribute('href')).toBe('/auth/login?returnUrl=%2F');
  expect(main.querySelector('img')?.getAttribute('alt')).toBe('');
  expect(screen.getByRole('heading', { name: 'Lighting Instrumentation' })).toBeTruthy();
});

it.each([{ permissions: [] }, { permissions: ['accounts:admin'] }])(
  'preserves the administrator-only legacy Users route ($permissions)', async ({ permissions }) => {
  window.history.replaceState({}, '', '/users');
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions
    })
  })));
  render(<ShellApp />);
  if (permissions.length)
    expect(await screen.findByRole('heading', { name: 'Users' })).toBeTruthy();
  else {
    await screen.findByText('Your account does not have access to this page.');
    expect(screen.queryByRole('heading', { name: 'Users' })).toBeNull();
  }
});

it('routes non-administrators to People and access without exposing Users', async () => {
  window.history.replaceState({}, '', '/people');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, status: 200, json: async () => url === '/api/building-control/buildings' ? [] : ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions: []
    })
  })));
  render(<ShellApp />);
  expect(await screen.findByRole('heading', { name: 'People and access' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Users' })).toBeNull();
});

it('preserves a cleared or invalid building selection in the Buildings links', async () => {
  window.history.replaceState({}, '', '/?buildingSelection=none');
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions: []
    })
  })));
  const stop = installNavigation();
  render(<ShellApp />);
  await screen.findByRole('heading', { name: 'Buildings dashboard' });
  expect(screen.getByRole('link', { name: 'Buildings' }).getAttribute('href')).toBe('/?buildingSelection=none');
  act(() => {
    window.history.replaceState({}, '', '/?buildingId=invalid');
    window.dispatchEvent(new Event('devices:navigation'));
  });
  expect(screen.getByRole('link', { name: 'Buildings' }).getAttribute('href')).toBe('/?buildingId=invalid');
  stop();
});

it('hides the old account on a session mismatch and verifies the new one without replaying', async () => {
  const firstId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const nextId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const firstSession = 'A'.repeat(43);
  const nextSession = 'B'.repeat(43);
  let release!: (response: Response) => void;
  let checks = 0;
  const response = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (input === '/auth/session-context') {
      checks++;
      return checks === 1 ? response({ accountId: firstId, expectedSession: firstSession }) :
        new Promise(resolve => { release = resolve; });
    }
    if (input === '/api/accounts/me') {
      const current = new Headers(init?.headers).get('X-Expected-Session') === firstSession;
      return response({ userId: current ? firstId : nextId, name: current ? 'Taylor' : 'Morgan',
        email: 'user@example.test', emailVerified: true, status: 'active', permissions: [] });
    }
    return response({ code: 'session_context_mismatch' }, 409);
  });
  vi.stubGlobal('fetch', fetcher);
  const uninstallBinding = installSessionBinding();
  const stop = installNavigation();
  const view = render(<ShellApp />);
  await screen.findByRole('heading', { name: 'Buildings dashboard' });
  await act(async () => { await fetch('/api/building-control/buildings'); });
  expect(screen.queryByRole('heading', { name: 'Buildings dashboard' })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Loading your account');
  await act(async () => { release(response({ accountId: nextId, expectedSession: nextSession })); });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Account menu' }).textContent).toContain('Morgan'));
  expect(fetcher.mock.calls.filter(([url]) => url === '/api/building-control/buildings')).toHaveLength(1);
  view.unmount();
  stop();
  uninstallBinding();
});
