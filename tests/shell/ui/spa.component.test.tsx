import { useEffect, useState } from 'react';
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
  SiteHost: ({ site, onHeaderSlot }: { site: string; onHeaderSlot?: (element: HTMLElement | null) => void }) => {
    const [showSlot, setShowSlot] = useState(true);
    useEffect(() => {
      const update = (event: Event) => setShowSlot((event as CustomEvent<boolean>).detail);
      window.addEventListener('test:header-slot', update);
      return () => window.removeEventListener('test:header-slot', update);
    }, []);
    return <div><h1>{site}</h1><nav aria-label={`${site} sites`}>
      <a href="/other/">Other site</a>{showSlot && <div ref={onHeaderSlot} />}
    </nav></div>;
  }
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

it('routes non-administrators to Users & access without exposing Users', async () => {
  window.history.replaceState({}, '', '/people');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, status: 200, json: async () => url === '/api/building-control/buildings' ? [] : ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions: []
    })
  })));
  render(<ShellApp />);
  expect(await screen.findByRole('heading', { name: 'Users & access' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Users' })).toBeNull();
});

it.each(['/building-control/', '/instrumentation/'])(
  'toggles the two building sites on desktop and exits when the viewport narrows (%s)', async path => {
    let matches = true;
    let onChange: (() => void) | undefined;
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      get matches() { return matches; },
      addEventListener: (_type: string, listener: () => void) => { onChange = listener; },
      removeEventListener: vi.fn()
    })));
    window.history.replaceState({}, '', `${path}?buildingId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({
        userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
        emailVerified: true, status: 'active', permissions: []
      })
    })));
    render(<ShellApp />);
    const button = await screen.findByRole('button', { name: 'Split view' });
    expect(button.textContent).toBe('');
    fireEvent.mouseOver(button);
    expect(await screen.findByRole('tooltip', { name: 'Split view' })).toBeTruthy();
    fireEvent.mouseLeave(button);
    await waitFor(() => expect(screen.queryByRole('tooltip', { name: 'Split view' })).toBeNull());
    expect(button.closest('nav')?.getAttribute('aria-label')).toBe(`${path === '/building-control/' ? 'control' : 'instrumentation'} sites`);
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => button.focus());
    expect(await screen.findByRole('tooltip', { name: 'Split view' })).toBeTruthy();
    expect(document.querySelectorAll('.site-workspace-pane')).toHaveLength(1);
    fireEvent.click(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByRole('tooltip', { name: 'Exit split view' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'control' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'instrumentation' })).toBeTruthy();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    fireEvent.click(button);
    expect(document.querySelectorAll('.site-workspace-pane')).toHaveLength(1);
    expect(await screen.findByRole('tooltip', { name: 'Split view' })).toBeTruthy();
    fireEvent.click(button);
    const secondary = screen.getByRole('heading', { name: path === '/building-control/' ? 'instrumentation' : 'control' });
    secondary.setAttribute('tabindex', '-1');
    secondary.focus();
    const retained = document.querySelector<HTMLElement>(`[data-site="${path === '/building-control/' ? 'control' : 'instrumentation'}"]`);
    if (!retained) throw new Error('Expected retained pane');
    const hidden = document.createElement('div');
    hidden.hidden = true;
    hidden.innerHTML = '<h1 tabindex="-1" class="building-site-name">Hidden building</h1>';
    retained.appendChild(hidden);
    const recovery = document.createElement('h1');
    recovery.tabIndex = -1;
    recovery.textContent = 'Building unavailable';
    retained.appendChild(recovery);
    act(() => { matches = false; onChange?.(); });
    expect(screen.queryByRole('button', { name: 'Split view' })).toBeNull();
    expect(document.querySelectorAll('.site-workspace-pane')).toHaveLength(1);
    expect(document.activeElement).toBe(recovery);
    expect(screen.getByText('Side-by-side view closed for the smaller screen.')).toBeTruthy();
    act(() => { matches = true; onChange?.(); });
    const restoredButton = screen.getByRole('button', { name: 'Split view' });
    expect(restoredButton.getAttribute('aria-pressed')).toBe('false');
    restoredButton.focus();
    act(() => { matches = false; onChange?.(); });
    expect(document.activeElement).toBe(recovery);
  }
);

it('preserves split-button focus when the header slot appears or disappears', async () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()
  })));
  window.history.replaceState({}, '', '/building-control/?buildingId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions: []
    })
  })));
  render(<ShellApp />);
  const first = await screen.findByRole('button', { name: 'Split view' });
  first.focus();
  act(() => window.dispatchEvent(new CustomEvent('test:header-slot', { detail: false })));
  const fallback = screen.getByRole('button', { name: 'Split view' });
  expect(fallback.closest('nav')).toBeNull();
  expect(document.activeElement).toBe(fallback);
  act(() => window.dispatchEvent(new CustomEvent('test:header-slot', { detail: true })));
  const inHeader = screen.getByRole('button', { name: 'Split view' });
  expect(inHeader.closest('nav')).toBeTruthy();
  expect(document.activeElement).toBe(inHeader);
  const link = screen.getByRole('link', { name: 'Other site' });
  link.focus();
  act(() => window.dispatchEvent(new CustomEvent('test:header-slot', { detail: false })));
  expect(document.activeElement).toBe(link);
});

it('closes split view when the design editor is opened', async () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()
  })));
  window.history.replaceState({}, '', '/building-control/?buildingId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({
      userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
      emailVerified: true, status: 'active', permissions: []
    })
  })));
  render(<ShellApp />);
  fireEvent.click(await screen.findByRole('button', { name: 'Split view' }));
  const other = screen.getByRole('heading', { name: 'instrumentation' });
  other.setAttribute('tabindex', '-1');
  other.focus();
  act(() => {
    window.history.pushState({}, '', '/building-control/?buildingId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&editDesign=1');
    window.dispatchEvent(new Event('devices:navigation'));
  });
  expect(screen.queryByRole('button', { name: 'Split view' })).toBeNull();
  expect(screen.getByRole('heading', { name: 'control' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'instrumentation' })).toBeNull();
  expect(document.activeElement?.getAttribute('data-site')).toBe('control');
  expect(screen.getByText('Side-by-side view closed for the design editor.')).toBeTruthy();
  act(() => {
    window.history.replaceState({}, '', '/building-control/?buildingId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    window.dispatchEvent(new Event('devices:navigation'));
  });
  expect(screen.getByRole('button', { name: 'Split view' }).getAttribute('aria-pressed')).toBe('false');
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
