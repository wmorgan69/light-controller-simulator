import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BuildingSiteBoundary } from '../../../src/shared/frontend/building-site';
import { createMicrositeMount } from '../../../src/shared/frontend/microsite-contract';
import type { MicrositeOptions } from '../../../src/shared/frontend/microsite-contract';
import { ShellApp } from '../../../src/shell/ui/frontend/app';

const { loadSite } = vi.hoisted(() => ({ loadSite: vi.fn() }));
vi.mock('../../../src/shell/ui/frontend/dashboard', () => ({ Dashboard: () => null }));
vi.mock('../../../src/shell/ui/frontend/site-host', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/shell/ui/frontend/site-host')>();
  return {
    SiteHost: (props: { site: 'control' | 'instrumentation'; onHeaderSlot?: (element: HTMLElement | null) => void }) =>
      <original.SiteHost {...props} load={loadSite} />
  };
});

afterEach(() => {
  cleanup();
  document.getElementById('split-test-styles')?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  loadSite.mockReset();
  window.history.replaceState({}, '', '/');
});

it.each(['control', 'instrumentation'] as const)(
  'hides both actual site links in split view and restores the original link on exit (%s)', async site => {
    const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const path = site === 'control' ? '/building-control/' : '/instrumentation/';
    window.history.replaceState({}, '', `${path}?buildingId=${buildingId}`);
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()
    })));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, json: async () => url === '/api/accounts/me'
        ? { userId: 'user-1', name: 'Taylor', email: 'taylor@example.test', emailVerified: true, status: 'active', permissions: [] }
        : { id: buildingId, name: 'Example building' }
    })));
    const styles = document.createElement('style');
    styles.id = 'split-test-styles';
    styles.textContent = readFileSync(resolve('src', 'shell', 'ui', 'frontend', 'shell.css'), 'utf8');
    document.head.append(styles);
    const mounts = {
      control: createMicrositeMount('control', '/test-control.css',
        options => <BuildingSiteBoundary currentSite="control" embedded onHeaderSlot={options.onHeaderSlot}>
          {() => <p>Control content</p>}
        </BuildingSiteBoundary>, () => {}),
      instrumentation: createMicrositeMount('instrumentation', '/test-instrumentation.css',
        options => <BuildingSiteBoundary currentSite="instrumentation" embedded onHeaderSlot={options.onHeaderSlot}>
          {() => <p>Instrumentation content</p>}
        </BuildingSiteBoundary>, () => {})
    };
    loadSite.mockImplementation(async (url: string) => ({
      contractVersion: 1, mount: url.includes('/building-control/') ? mounts.control : mounts.instrumentation
    }));
    render(<ShellApp />);
    const originalLink = site === 'control' ? 'Open Lighting Instrumentation' : 'Open Building Control';
    await waitFor(() => expect(document.querySelector(`link[href="/test-${site}.css"]`)).toBeTruthy());
    await act(async () => { fireEvent.load(document.querySelector(`link[href="/test-${site}.css"]`)!); });
    expect(await screen.findByRole('link', { name: originalLink })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    const other = site === 'control' ? 'instrumentation' : 'control';
    await waitFor(() => expect(document.querySelector(`link[href="/test-${other}.css"]`)).toBeTruthy());
    await act(async () => { fireEvent.load(document.querySelector(`link[href="/test-${other}.css"]`)!); });
    await screen.findByText(other === 'control' ? 'Control content' : 'Instrumentation content');
    expect(screen.queryByRole('link', { name: 'Open Lighting Instrumentation' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Building Control' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(screen.getByRole('link', { name: originalLink })).toBeTruthy();
  }
);

it('preserves split-button focus across real microsite loading, failure and retry', async () => {
  const buildingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  window.history.replaceState({}, '', `/building-control/?buildingId=${buildingId}`);
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()
  })));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, status: 200, json: async () => url === '/api/accounts/me'
      ? { userId: 'user-1', name: 'Taylor', email: 'taylor@example.test', emailVerified: true, status: 'active', permissions: [] }
      : { id: buildingId, name: 'Example building' }
  })));
  let fail!: (error: Error) => void;
  const mount = createMicrositeMount('control', '/test-split.css',
    options => <BuildingSiteBoundary currentSite="control" embedded onHeaderSlot={options.onHeaderSlot}>
      {() => <p>Site content</p>}
    </BuildingSiteBoundary>, () => {});
  loadSite.mockResolvedValue({
    contractVersion: 1,
    mount: (host: HTMLElement, options: MicrositeOptions) => {
      const handle = mount(host, options);
      const failure = new Promise<Error>(resolve => { fail = resolve; });
      return { ...handle, failure: Promise.race([handle.failure, failure]) };
    }
  });
  render(<ShellApp />);
  const fallback = await screen.findByRole('button', { name: 'Split view' });
  fallback.focus();
  await waitFor(() => expect(document.querySelector('link[href="/test-split.css"]')).toBeTruthy());
  await act(async () => { fireEvent.load(document.querySelector('link[href="/test-split.css"]')!); });
  await screen.findByRole('heading', { name: 'Example building' });
  const inHeader = screen.getByRole('button', { name: 'Split view' });
  expect(inHeader.closest('nav')).toBeTruthy();
  expect(document.activeElement).toBe(inHeader);

  await act(async () => { fail(new Error('site failed')); });
  const retryFallback = screen.getByRole('button', { name: 'Split view' });
  expect(retryFallback.closest('nav')).toBeNull();
  expect(document.activeElement).toBe(retryFallback);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(document.querySelector('link[href="/test-split.css"]')).toBeTruthy());
  await act(async () => { fireEvent.load(document.querySelector('link[href="/test-split.css"]')!); });
  await screen.findByRole('heading', { name: 'Example building' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Split view' }));
});
