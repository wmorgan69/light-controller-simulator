import React from 'react';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Dashboard } from '../../../src/shell/ui/frontend/dashboard';
import type { Account } from '../../../src/shared/frontend/account';

const engine = vi.hoisted(() => ({ create: vi.fn(), destroy: vi.fn() }));
vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', () => ({ createBuildingMap: engine.create }));
const account: Account = { userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
  emailVerified: true, status: 'active', permissions: [] };
const choiceKey = 'devices.map-choice.v1';
const config = { tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
  attributionText: 'Example maps', attributionUrl: 'https://tiles.example.test/credits' };
const building = { id: '0195b7d0-96d1-7b11-9d8a-7744b0d1c516', name: 'North Campus',
  latitude: 0, longitude: 0, role: 'viewer', detailsRevision: '1' };
const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
  headers: new Headers({ 'X-Total-Count': String(Array.isArray(body) ? body.length : 0) }),
  clone: () => response(status, body), text: async () => JSON.stringify(body)
});
let configAvailable: boolean;
beforeEach(() => {
  window.localStorage.clear();
  configAvailable = true;
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config') return configAvailable ? response(200, config) : response(503, {});
    if (url === '/api/building-control/buildings') return response(200, [building]);
    return response(200, []);
  }));
  engine.create.mockResolvedValue({ setBuildings: vi.fn(), setLocationPicker: vi.fn(),
    setLocationPreview: vi.fn(), resize: vi.fn(), getView: vi.fn(), destroy: engine.destroy,
    start: (ready: () => void) => ready() });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  window.localStorage.clear();
});

it('requires a new choice even if the old notice was dismissed, and discloses the configured provider', async () => {
  window.localStorage.setItem('devices.map-privacy-notice.v1', 'dismissed');
  render(<Dashboard account={account} />);
  expect(screen.getByRole('heading', { name: /would you like to use the map/i })).toBeTruthy();
  expect(await screen.findByText('tiles.example.test')).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
  const details = screen.getByText('Map privacy details').closest('details')!;
  fireEvent.click(screen.getByText('Map privacy details'));
  expect(within(details).getByRole('link', { name: 'Tile provider website' }).getAttribute('href'))
    .toBe('https://tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Load map' }));
  expect(await screen.findByRole('heading', { name: 'Your buildings' })).toBe(document.activeElement);
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  expect(JSON.parse(window.localStorage.getItem(choiceKey)!)).toEqual({ kind: 'map', origin: 'https://tiles.example.test' });
});

it('remembers list only and offers the same disclosure before re-enabling, then turns the map off', async () => {
  const first = render(<Dashboard account={account} />);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Use list only' }));
  expect(await screen.findByRole('heading', { name: 'Your buildings' })).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
  expect(screen.queryByText(/queued tile requests may still start or finish/i)).toBeNull();
  first.unmount();
  render(<Dashboard account={account} />);
  expect(screen.getByRole('heading', { name: 'Your buildings' })).toBeTruthy();
  const trigger = screen.getAllByRole('button', { name: 'Map privacy' })[0];
  trigger.focus();
  fireEvent.click(trigger);
  const settings = screen.getByRole('heading', { name: 'Map privacy' }).closest('section')!;
  expect(document.activeElement).toBe(within(settings).getByRole('heading'));
  await within(settings).findByText('tiles.example.test');
  fireEvent.click(within(settings).getByText('Map privacy details'));
  expect(within(settings).getByText(/exact marker coordinates are not sent/i)).toBeTruthy();
  expect(within(settings).getByRole('link', { name: 'Tile provider website' })).toBeTruthy();
  fireEvent.click(within(settings).getByRole('button', { name: 'Load map' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Map privacy' })));
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  fireEvent.click(screen.getAllByRole('button', { name: 'Map privacy' })[0]);
  const opened = screen.getByRole('heading', { name: 'Map privacy' }).closest('section')!;
  expect(within(opened).getByText(/queued tile requests may still start or finish/i)).toBeTruthy();
  fireEvent.click(within(opened).getByRole('button', { name: 'Turn off map' }));
  await waitFor(() => expect(engine.destroy).toHaveBeenCalled());
  expect(JSON.parse(window.localStorage.getItem(choiceKey)!)).toEqual({ kind: 'list' });
});

it('requires a fresh choice when the configured provider changes', async () => {
  window.localStorage.setItem(choiceKey, JSON.stringify({ kind: 'map', origin: 'https://old.example.test' }));
  render(<Dashboard account={account} />);
  await screen.findByText('tiles.example.test');
  expect(screen.getByRole('heading', { name: /would you like to use the map/i })).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
});

it('restores a saved map choice only after validating the same provider', async () => {
  window.localStorage.setItem(choiceKey, JSON.stringify({ kind: 'map', origin: 'https://tiles.example.test' }));
  render(<Dashboard account={account} />);
  expect(engine.create).not.toHaveBeenCalled();
  await screen.findByRole('heading', { name: 'Your buildings' });
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
});

it('removes old map consent when saving list only fails but removal works', async () => {
  window.localStorage.setItem(choiceKey, JSON.stringify({ kind: 'map', origin: 'https://tiles.example.test' }));
  render(<Dashboard account={account} />);
  await screen.findByRole('heading', { name: 'Your buildings' });
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  fireEvent.click(screen.getAllByRole('button', { name: 'Map privacy' })[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  await waitFor(() => expect(engine.destroy).toHaveBeenCalled());
  expect(window.localStorage.getItem(choiceKey)).toBeNull();
  expect(screen.getByText(/older saved choice may apply/i)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save current choice' })).toBeTruthy();
});

it('allows list only and reports denied storage without enabling imagery', async () => {
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  render(<Dashboard account={account} />);
  expect(screen.getByRole('alert').textContent).toContain('could not be read');
  expect(screen.queryByText(/Your choice is remembered in this browser/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Use list only' }));
  expect(screen.getByRole('heading', { name: 'Your buildings' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('older saved choice');
  expect(engine.create).not.toHaveBeenCalled();
  read.mockRestore();
  write.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Save current choice' }));
  expect(JSON.parse(window.localStorage.getItem(choiceKey)!)).toEqual({ kind: 'list' });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Your buildings' })));
});

it('keeps map disabled on config failure and recovers after retry', async () => {
  configAvailable = false;
  render(<Dashboard account={account} />);
  expect(await screen.findByText(/Map settings could not be loaded/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Load map' }) as HTMLButtonElement).disabled).toBe(true);
  expect(engine.create).not.toHaveBeenCalled();
  configAvailable = true;
  fireEvent.click(screen.getByRole('button', { name: 'Retry map settings' }));
  await screen.findByText('tiles.example.test');
  expect((screen.getByRole('button', { name: 'Load map' }) as HTMLButtonElement).disabled).toBe(false);
});

it('allows list-only when configuration fails and offers a retry in the dashboard', async () => {
  configAvailable = false;
  render(<Dashboard account={account} />);
  await screen.findByText(/Map settings could not be loaded/);
  fireEvent.click(screen.getByRole('button', { name: 'Use list only' }));
  expect(screen.getByRole('heading', { name: 'Your buildings' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry map settings' })).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
});

it('validates a saved map choice without flashing the initial question or losing focus', async () => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  window.localStorage.setItem(choiceKey, JSON.stringify({ kind: 'map', origin: 'https://tiles.example.test' }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config') { await ready; return response(200, config); }
    if (url === '/api/building-control/buildings') return response(200, [building]);
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  const loading = screen.getByRole('status');
  expect(loading.textContent).toContain('Loading map settings');
  expect(document.activeElement).toBe(loading);
  expect(screen.queryByRole('heading', { name: /would you like to use the map/i })).toBeNull();
  await act(async () => { release(); });
  expect(await screen.findByRole('heading', { name: 'Your buildings' })).toBe(document.activeElement);
});

it.each(['list', 'cleared'])('stops active imagery when another tab revokes consent: %s', async mode => {
  window.localStorage.setItem(choiceKey, JSON.stringify({ kind: 'map', origin: 'https://tiles.example.test' }));
  render(<Dashboard account={account} />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  if (mode === 'list') window.localStorage.setItem(choiceKey, JSON.stringify({ kind: 'list' }));
  else window.localStorage.removeItem(choiceKey);
  act(() => window.dispatchEvent(new StorageEvent('storage', {
    key: mode === 'list' ? choiceKey : null,
    storageArea: window.localStorage
  })));
  await waitFor(() => expect(engine.destroy).toHaveBeenCalledOnce());
  expect(screen.getByRole('heading', { name: 'Your buildings' })).toBeTruthy();
  expect(screen.getByText(/queued tile requests may still start or finish/i)).toBeTruthy();
});
