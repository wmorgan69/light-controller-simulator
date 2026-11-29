import React, { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Account } from '../../../src/shared/frontend/account';
import { Dashboard } from '../../../src/shell/ui/frontend/dashboard';
import { BuildingMap, parseTileConfig } from '../../../src/shell/ui/frontend/building-map';
import type { MapBuilding } from '../../../src/shell/ui/frontend/building-map';

const engine = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  destroy: vi.fn()
}));
vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', () => ({
  createBuildingMap: engine.create
}));

const account: Account = {
  userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
  emailVerified: true, status: 'active', permissions: []
};
const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const secondBuildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c517';
const north: MapBuilding & { detailsRevision: string } = {
  id: buildingId, name: 'North Campus', latitude: 0, longitude: 0, role: 'editor', detailsRevision: '1'
};
const south: MapBuilding & { detailsRevision: string } = {
  id: secondBuildingId, name: 'South Annex', latitude: null, longitude: null, role: 'viewer', detailsRevision: '1'
};
const response = (status: number, body: unknown = {}): {
  status: number; ok: boolean; json: () => Promise<unknown>;
} => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const actions = () => <a href="/building-control/">Open building</a>;
const attribution = { attributionText: 'Example maps contributors', attributionUrl: 'https://tiles.example.test/credits' };

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  window.innerWidth = 1024;
  window.dispatchEvent(new Event('resize'));
});

it('waits for explicit consent before creating Cesium or requesting imagery', async () => {
  const fetcher = vi.fn(async (_url: string) => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  }));
  vi.stubGlobal('fetch', fetcher);
  engine.create.mockResolvedValue({ setBuildings: engine.update, resize: vi.fn(), destroy: engine.destroy });
  render(<BuildingMap buildings={[north]} selectedId={null} onSelectionChange={vi.fn()}
    renderBuildingActions={actions} />);

  expect(await screen.findByText('tiles.example.test')).toBeTruthy();
  expect(screen.getByText(/approximate area viewed/)).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.every(([url]) => url === '/map/config')).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Load map imagery' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  expect(screen.getByRole('link', { name: attribution.attributionText }).getAttribute('href'))
    .toBe(attribution.attributionUrl);
  expect(screen.queryByRole('link', { name: 'OpenStreetMap' })).toBeNull();
  expect(engine.create.mock.calls[0]?.[1]).toBe('https://tiles.example.test/{z}/{x}/{y}.png');
});

it('synchronizes map marker selection with the accessible building list', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  engine.create.mockResolvedValue({ setBuildings: engine.update, resize: vi.fn(), destroy: engine.destroy });
  const selected = vi.fn();
  render(<BuildingMap buildings={[north, south]} selectedId={null} onSelectionChange={selected}
    renderBuildingActions={actions} />);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Load map imagery' }));
  await waitFor(() => expect(engine.update).toHaveBeenCalled());

  const markerSelected = engine.create.mock.calls[0]?.[2] as ((id: string | null) => void) | undefined;
  expect(markerSelected).toBeTypeOf('function');
  act(() => markerSelected?.(south.id));
  expect(selected).toHaveBeenCalledWith(south.id);
});

it('applies current selection and filters after initialization without recreating the map', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  let complete!: (handle: {
    setBuildings: typeof engine.update; resize: () => void; destroy: typeof engine.destroy;
  }) => void;
  engine.create.mockReturnValue(new Promise(resolve => { complete = resolve; }));
  function Fixture(): React.JSX.Element {
    const [selectedId, setSelectedId] = useState<string | null>(north.id);
    return <BuildingMap buildings={[north, south]} selectedId={selectedId}
      onSelectionChange={setSelectedId} renderBuildingActions={actions} />;
  }
  render(<Fixture />);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Load map imagery' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'South' } });
  await act(async () => {
    complete({ setBuildings: engine.update, resize: vi.fn(), destroy: engine.destroy });
  });
  expect(engine.update).toHaveBeenLastCalledWith([south], south.id);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'North' } });
  await waitFor(() => expect(engine.update).toHaveBeenLastCalledWith([north], null));
  expect(engine.create).toHaveBeenCalledOnce();
  expect(engine.destroy).not.toHaveBeenCalled();
});

it('supports explicit list-only choice and keeps selection and search synchronized', async () => {
  window.innerWidth = 390;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  const changes = vi.fn();
  function Fixture(): React.JSX.Element {
    const [selectedId, setSelectedId] = useState<string | null>(north.id);
    return <BuildingMap buildings={[north, south]} selectedId={selectedId} onSelectionChange={id => {
      changes(id);
      setSelectedId(id);
    }} renderBuildingActions={actions} />;
  }
  engine.create.mockResolvedValue({ setBuildings: engine.update, resize: vi.fn(), destroy: engine.destroy });
  render(<Fixture />);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Show map' }));
  expect(screen.getByRole('button', { name: 'Hide map' }).getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Hide map' }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue with list only' }));
  expect(screen.getByText(/map is not loaded/i)).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Location not set')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  expect(changes).toHaveBeenCalledWith(south.id);
  expect(screen.getByRole('button', { name: 'Select South Annex' }).getAttribute('aria-pressed')).toBe('true');

  fireEvent.change(screen.getByRole('searchbox', { name: 'Search buildings' }), { target: { value: 'North' } });
  expect(changes).toHaveBeenLastCalledWith(null);
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Select South Annex' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(screen.getByRole('button', { name: 'Select North Campus' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Select South Annex' }).getAttribute('aria-pressed')).toBe('false');
});

it('reports map settings and renderer failures with retry while preserving the list', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(response(503))
    .mockResolvedValueOnce(response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' }));
  vi.stubGlobal('fetch', fetcher);
  engine.create.mockRejectedValueOnce(new Error('WebGL unavailable'))
    .mockResolvedValueOnce({ setBuildings: engine.update, resize: vi.fn(), destroy: engine.destroy });
  render(<BuildingMap buildings={[north, south]} selectedId={null} onSelectionChange={vi.fn()}
    renderBuildingActions={actions} />);

  expect((await screen.findByRole('alert')).textContent).toContain('Map settings could not be loaded');
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry map settings' }));
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Load map imagery' }));
  expect((await screen.findByRole('alert')).textContent).toContain('list and its actions are still available');
  expect(screen.getByRole('button', { name: 'Select South Annex' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try loading the map again' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(engine.update).toHaveBeenCalled());
});

it('displays authorized roles, exposes edit only to editors, and handles MFA step-up and server state', async () => {
  let updateRequests = 0;
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return response(200, [{ ...north, name: updateRequests > 1 ? 'Updated Campus' : north.name }]);
    if (options?.method === 'PUT') {
      updateRequests++;
      return updateRequests === 1
        ? response(403, { type: 'urn:devices:problem:mfa-required' })
        : response(200, {
          id: north.id, name: 'Updated Campus', latitude: 45, longitude: -122, detailsRevision: '2'
        });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);

  expect(await screen.findByRole('button', { name: 'Edit details' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Edit design' }).getAttribute('href'))
    .toBe(`/building-control/?editDesign=1&buildingId=${north.id}`);
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  const form = screen.getByRole('form', { name: 'Edit building details: North Campus' });
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Updated Campus' } });
  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '91' } });
  fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '-122' } });
  fireEvent.submit(form);
  expect(await screen.findByText(/latitude from -90 to 90/i)).toBeTruthy();
  expect(updateRequests).toBe(0);

  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '45' } });
  fireEvent.submit(form);
  const stepUp = await screen.findByRole('link', { name: 'Verify with multi-factor authentication' });
  expect(stepUp.getAttribute('href')).toContain('stepUp=mfa');
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Updated Campus');
  const [updateUrl, updateOptions] = fetcher.mock.calls.find(([, options]) => options?.method === 'PUT') ?? [];
  expect(updateUrl).toBe(`/api/building-control/buildings/${north.id}`);
  expect(new Headers(updateOptions?.headers).get('X-CSRF')).toBe('1');
  expect(JSON.parse(String(updateOptions?.body))).toEqual({
    name: 'Updated Campus', latitude: 45, longitude: -122, detailsRevision: '1'
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText('Building details updated.')).toBeTruthy();
});

it('requires a current details check after an invalid successful update response', async () => {
  let updates = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile` && options?.method === 'POST')
      return response(200, { id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '2' });
    if (options?.method === 'PUT') {
      updates++;
      return response(200, updates === 1 ? { id: 'invalid' } : {
        id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '3'
      });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Updated Campus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' })));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Updated Campus');
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(await screen.findByRole('button', { name: 'Select Updated Campus' })).toBeTruthy();
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Building name')));
});

it('requires checking current details after an uncertain 503 even if editing is reopened', async () => {
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503, { title: 'Building details outcome uncertain' });
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) {
      checks++;
      return checks === 1 ? response(503) : response(200, {
        id: north.id, name: 'Saved elsewhere', latitude: 1, longitude: 2, detailsRevision: '2'
      });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'My draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(await screen.findByText(/could not check current details/i)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' })));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Saved elsewhere'));
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false);
});

it('treats a failed request as uncertain but allows retry after a typed MFA rejection', async () => {
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') {
      attempts++;
      if (attempts === 1) return response(403, { type: 'urn:devices:problem:mfa-required' });
      throw new Error('Connection lost');
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByRole('link', { name: 'Verify with multi-factor authentication' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
});

const pendingPrefix = 'devices:building-details-pending-v1:';
const attemptOne = '0195b7d0-96d1-7b11-9d8a-7744b0d1c501';
const attemptTwo = '0195b7d0-96d1-7b11-9d8a-7744b0d1c502';
const attemptThree = '0195b7d0-96d1-7b11-9d8a-7744b0d1c503';
const pendingKeys = (): string[] => Object.keys(window.localStorage).filter(key => key.startsWith(pendingPrefix)).sort();
function addPending(attemptId: string, revision: string, id = buildingId): string {
  const hash = createHash('sha256').update(id.toLowerCase()).digest('hex');
  const key = `${pendingPrefix}${hash}:${attemptId}`;
  window.localStorage.setItem(key, JSON.stringify({ detailsRevision: revision }));
  return key;
}
function storageChanged(key: string | null): void {
  act(() => window.dispatchEvent(new StorageEvent('storage', { key, storageArea: window.localStorage })));
}
function detailsFetcher(handle: (options: RequestInit) => Promise<ReturnType<typeof response>>,
  items = [north]) {
  return vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, items);
    if (options?.method === 'PUT' || url.endsWith('/details/reconcile'))
      return handle(options ?? {});
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
}
function saveBlocked(): boolean {
  return (screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled;
}

it('records the original revision before dispatch and recovers after reload while PUT is pending', async () => {
  let finishPut!: (result: ReturnType<typeof response>) => void;
  const revisions: string[] = [];
  const fetcher = detailsFetcher(async options => {
    if (options.method === 'PUT') {
      expect(pendingKeys()).toHaveLength(1);
      expect(JSON.parse(window.localStorage.getItem(pendingKeys()[0]!)!)).toEqual({ detailsRevision: '1' });
      return new Promise(resolve => { finishPut = resolve; });
    }
    revisions.push(JSON.parse(String(options.body)).detailsRevision);
    return response(200, { ...north, name: 'Checked Campus', detailsRevision: '2' });
  });
  vi.stubGlobal('fetch', fetcher);
  const first = render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Private draft name' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(finishPut).toBeTypeOf('function');
  expect(pendingKeys()[0]).not.toContain(account.userId);
  expect(pendingKeys()[0]).not.toContain(buildingId);
  expect(pendingKeys()[0]).toContain(createHash('sha256').update(buildingId).digest('hex'));
  expect(window.localStorage.getItem(pendingKeys()[0]!)).not.toContain('Private draft');
  first.unmount();
  render(<Dashboard account={{ ...account, userId: 'different-authorized-account' }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(revisions).toEqual(['1']);
  expect(pendingKeys()).toEqual([]);
  expect(saveBlocked()).toBe(false);
  // A response from the abandoned tab cannot replace the checked state.
  await act(async () => finishPut(response(200, { ...north, name: 'Late old response', detailsRevision: '2' })));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Checked Campus');
});

it('recovers the persisted attempt after a deterministic request timeout and reload', async () => {
  vi.stubGlobal('fetch', detailsFetcher(async () => new Promise(() => {})));
  const first = render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  vi.useFakeTimers();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(pendingKeys()).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  vi.useRealTimers();
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  first.unmount();
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
  expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
  expect(pendingKeys()).toHaveLength(1);
});

it.each([400, 408, 409, 429, 502])('keeps an ambiguous %i response pending across reload', async status => {
  vi.stubGlobal('fetch', detailsFetcher(async () => response(status)));
  const first = render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  expect(pendingKeys()).toHaveLength(1);
  first.unmount();
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
});

it('reconciles every marker independently, retaining only failures for the next explicit check', async () => {
  const firstKey = addPending(attemptOne, '1');
  const secondKey = addPending(attemptTwo, '2');
  let fail = true;
  const revisions: string[] = [];
  vi.stubGlobal('fetch', detailsFetcher(async options => {
    expect(options.method).toBe('POST');
    expect(new Headers(options.headers).get('X-CSRF')).toBe('1');
    const revision = JSON.parse(String(options.body)).detailsRevision as string;
    revisions.push(revision);
    return revision === '1' && fail ? response(503) : response(200, { ...north, detailsRevision: '3' });
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(revisions).toEqual(['1', '2']);
  expect(window.localStorage.getItem(secondKey)).toBeNull();
  expect(pendingKeys()).toEqual([firstKey]);
  expect(saveBlocked()).toBe(true);
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(revisions).toEqual(['1', '2', '1']);
  expect(pendingKeys()).toEqual([]);
});

it('observes tab additions and never unblocks a stale draft just because another tab removed a marker', async () => {
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' })));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Keep my draft' } });
  expect(saveBlocked()).toBe(false);
  const key = addPending(attemptOne, '1');
  storageChanged(key);
  expect(saveBlocked()).toBe(true);
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Keep my draft');
  window.localStorage.removeItem(key);
  storageChanged(key);
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe(north.name);
});

it('keeps markers added during reconciliation blocked until they too have been reconciled', async () => {
  const firstKey = addPending(attemptOne, '1');
  let completeCheck!: (result: ReturnType<typeof response>) => void;
  const revisions: string[] = [];
  vi.stubGlobal('fetch', detailsFetcher(async options => {
    revisions.push(JSON.parse(String(options.body)).detailsRevision);
    if (revisions.length === 1) return new Promise(resolve => { completeCheck = resolve; });
    return response(200, { ...north, detailsRevision: '4' });
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(completeCheck).toBeTypeOf('function'));
  const addedKey = addPending(attemptTwo, '2');
  storageChanged(addedKey);
  await act(async () => completeCheck(response(200, { ...north, detailsRevision: '3' })));
  await screen.findByText(/could not check current details/i);
  expect(window.localStorage.getItem(firstKey)).toBeNull();
  expect(pendingKeys()).toEqual([addedKey]);
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(revisions).toEqual(['1', '2']);
});

it.each(['throw', 'silent'])('does not dispatch a PUT when durable registration fails (%s)', async mode => {
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    if (mode === 'throw') throw new Error('Storage unavailable');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/pending building saves could not be safely read or recorded/i);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  expect(saveBlocked()).toBe(true);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' }));
  write.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
});

it.each(['invalid-json', 'invalid-revision', 'invalid-key', 'unavailable'])('fails closed for pending storage that is %s', async mode => {
  if (mode === 'unavailable') {
    addPending(attemptOne, '1');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
  } else if (mode === 'invalid-key') {
    window.localStorage.setItem(`${pendingPrefix}${buildingId}:${attemptOne}`, JSON.stringify({ detailsRevision: '1' }));
  } else {
    const key = addPending(attemptOne, '1');
    window.localStorage.setItem(key, mode === 'invalid-json' ? '{' : JSON.stringify({ detailsRevision: '0' }));
  }
  const existingKeys = pendingKeys();
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(await screen.findByText(/pending building saves could not be safely read or recorded/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT' || options?.method === 'POST')).toBe(false);
  expect(pendingKeys()).toEqual(existingKeys);
});

it('retains a successfully fenced marker when its storage removal fails', async () => {
  const key = addPending(attemptOne, '1');
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' })));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/pending building saves could not be safely read or recorded/i);
  expect(pendingKeys()).toEqual([key]);
  expect(saveBlocked()).toBe(true);
  remove.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
});

it('guards account changes while preserving origin-scoped pending attempts for the new account', async () => {
  let finishPut!: (result: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', detailsFetcher(async options => options.method === 'PUT'
    ? new Promise(resolve => { finishPut = resolve; })
    : response(200, { ...north, name: 'Current account details', detailsRevision: '3' })));
  const view = render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  view.rerender(<Dashboard account={{ ...account, userId: 'new-account' }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
  await act(async () => finishPut(response(200, { ...north, name: 'Old account response', detailsRevision: '2' })));
  expect(screen.queryByText('Building details updated.')).toBeNull();
  expect(pendingKeys()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Current account details');
});

it('does not let pending markers for another building block or get removed by this building check', async () => {
  const otherKey = addPending(attemptThree, '1', secondBuildingId);
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }),
    [north, { ...south, role: 'editor' }]));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(false);
  const ownKey = addPending(attemptOne, '1');
  storageChanged(ownKey);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(pendingKeys()).toEqual([otherKey]);
});

it('shows pending outcomes in the list and offers an explicit check after reload without opening editing', async () => {
  addPending(attemptOne, '1', secondBuildingId);
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...south, detailsRevision: '2' }),
    [north, { ...south, role: 'editor' }]));
  render(<Dashboard account={account} />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Select South Annex' }));
  expect(screen.getByRole('button', { name: 'Check current details' })).toBeTruthy();
  expect(screen.queryByRole('form', { name: 'Edit building details: South Annex' })).toBeNull();
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(screen.getByText(/replaces this draft/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(pendingKeys()).toEqual([]);
  expect(screen.queryByText('Save outcome pending; listed details may be out of date.')).toBeNull();
});

it('shows viewers a pending outcome without offering a forbidden check', async () => {
  const key = addPending(attemptOne, '1');
  const fetcher = detailsFetcher(async () => response(403), [{ ...north, role: 'viewer' }]);
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  await screen.findByRole('button', { name: 'Select North Campus' });
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  expect(screen.getByText(/An editor or owner must check current details/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check current details' })).toBeNull();
  expect(screen.queryByText(/this draft/i)).toBeNull();
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
  expect(pendingKeys()).toEqual([key]);
});

it('keeps the pending outcome visible when an authorized editor needs MFA to reconcile', async () => {
  const key = addPending(attemptOne, '1');
  vi.stubGlobal('fetch', detailsFetcher(async () =>
    response(403, { type: 'urn:devices:problem:mfa-required' })));
  render(<Dashboard account={account} />);
  const check = await screen.findByRole('button', { name: 'Check current details' });
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(check);
  await screen.findByRole('link', { name: 'Verify with multi-factor authentication' });
  expect(pendingKeys()).toEqual([key]);
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  expect(screen.queryByText('Current building details loaded. Review them before saving.')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Check current details' }));
});

it('clears only its own successful attempt when another tab registered a unique concurrent attempt', async () => {
  let ownKey: string | undefined;
  let otherKey: string | undefined;
  vi.stubGlobal('fetch', detailsFetcher(async options => {
    expect(options.method).toBe('PUT');
    ownKey = pendingKeys()[0];
    otherKey = addPending(attemptTwo, '1');
    storageChanged(otherKey);
    return response(200, { ...north, detailsRevision: '2' });
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  expect(ownKey).not.toBe(otherKey);
  expect(pendingKeys()).toEqual([otherKey]);
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
});

it('requires an advancing reconciliation revision before removing a marker that could still dispatch', async () => {
  const key = addPending(attemptOne, '1');
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, north)));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(pendingKeys()).toEqual([key]);
  expect(saveBlocked()).toBe(true);
});

it('rechecks storage before saving even when another tab storage event has not arrived', async () => {
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  addPending(attemptOne, '1');
  expect(saveBlocked()).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  expect(await screen.findByText(/may have been saved/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
});

it('fails closed when a storage event reveals a malformed concurrent marker', async () => {
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  const key = addPending(attemptOne, '1');
  window.localStorage.setItem(key, '{"detailsRevision":"invalid"}');
  storageChanged(key);
  expect(await screen.findByText(/pending building saves could not be safely read or recorded/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect(pendingKeys()).toEqual([key]);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT' || options?.method === 'POST')).toBe(false);
});

it('retains unmatched hashed markers until another authorized account can resolve their building', async () => {
  const unmatched = addPending(attemptThree, '1', secondBuildingId);
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' })));
  const first = render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(false);
  expect(screen.queryByText('Save outcome pending; listed details may be out of date.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  expect(pendingKeys()).toEqual([unmatched]);
  expect(unmatched).not.toContain(secondBuildingId);
  first.unmount();
  vi.stubGlobal('fetch', detailsFetcher(async () => response(200, { ...south, detailsRevision: '2' }),
    [{ ...south, role: 'owner' }]));
  window.history.replaceState({}, '', '/');
  render(<Dashboard account={{ ...account, userId: 'another-authorized-account' }} />);
  const check = await screen.findByRole('button', { name: 'Check current details' });
  expect(screen.queryByText(/this draft/i)).toBeNull();
  fireEvent.click(check);
  await screen.findByText('Current building details loaded. Review them before saving.');
  expect(pendingKeys()).toEqual([]);
});

it.each(['rejected', 'missing', 'malformed'])('fails closed when building identity hashing is %s', async mode => {
  const key = addPending(attemptOne, '1');
  if (mode === 'missing') vi.stubGlobal('crypto', {});
  else if (mode === 'malformed')
    vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new ArrayBuffer(0));
  else vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('Cryptography unavailable'));
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '2' }));
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(screen.getByText(/Pending building saves could not be safely read or recorded/i)).toBeTruthy();
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/Could not check current details/i);
  expect(fetcher.mock.calls.some(([, options]) => options?.method === 'PUT' || options?.method === 'POST')).toBe(false);
  expect(pendingKeys()).toEqual([key]);
});

it('does not reconcile a stale list revision while hashing is unavailable and recovers using the pending revision', async () => {
  const key = addPending(attemptOne, '2');
  const digest = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('Cryptography unavailable'));
  const revisions: string[] = [];
  const fetcher = detailsFetcher(async options => {
    const revision = JSON.parse(String(options.body)).detailsRevision as string;
    revisions.push(revision);
    return response(200, { ...north, detailsRevision: revision === '2' ? '3' : '2' });
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
  expect(pendingKeys()).toEqual([key]);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/Could not check current details/i);
  expect(revisions).toEqual([]);
  expect(pendingKeys()).toEqual([key]);
  expect(saveBlocked()).toBe(true);
  expect(screen.queryByText('Current building details loaded. Review them before saving.')).toBeNull();
  expect(screen.getByText(/Pending building saves could not be safely read or recorded/i)).toBeTruthy();
  digest.mockRestore();
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect(saveBlocked()).toBe(false));
  expect(revisions).toEqual(['2']);
  expect(pendingKeys()).toEqual([]);
  expect(screen.queryByText(/Pending building saves could not be safely read or recorded/i)).toBeNull();
});

it('rejects a superseded check hash mapping when creation publishes a different building list', async () => {
  const northKey = addPending(attemptOne, '2');
  const createdKey = addPending(attemptTwo, '1', secondBuildingId);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  const fetcher = detailsFetcher(async () => response(200, { ...north, detailsRevision: '3' }));
  const requests = vi.fn(async (url: string, options?: RequestInit) =>
    url === '/api/building-control/buildings' && options?.method === 'POST'
      ? new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; })
      : fetcher(url, options));
  vi.stubGlobal('fetch', requests);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  let releaseHash!: () => Promise<void>;
  vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce((algorithm, data) =>
    new Promise<ArrayBuffer>(resolve => {
      releaseHash = async () => { resolve(await originalDigest(algorithm, data)); };
    }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(releaseHash).toBeTypeOf('function');
  await act(async () => finishCreate(response(201, created)));
  await screen.findByRole('button', { name: 'Select New building' });
  await act(async () => { await releaseHash(); });
  await screen.findByText(/Pending building saves could not be safely read or recorded/i);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/details/reconcile'))).toBe(false);
  expect(pendingKeys()).toEqual([northKey, createdKey].sort());
  expect(screen.queryByText('Current building details loaded. Review them before saving.')).toBeNull();
  storageChanged(createdKey);
  expect(screen.getAllByText('Save outcome pending; listed details may be out of date.')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
});

it('retries superseded creation hashing and preserves checked details and the new building pending marker', async () => {
  addPending(attemptOne, '2');
  const createdKey = addPending(attemptTwo, '1', secondBuildingId);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return options?.method === 'POST' ? response(201, created) : response(200, [north]);
    if (url.endsWith('/details/reconcile'))
      return response(200, { ...north, name: 'Checked Campus', detailsRevision: '3' });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  let releaseHash!: () => Promise<void>;
  let held = false;
  vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, data) => {
    if (!held && new TextDecoder().decode(data as Uint8Array) === secondBuildingId) {
      held = true;
      return new Promise<ArrayBuffer>(resolve => {
        releaseHash = async () => { resolve(await originalDigest(algorithm, data)); };
      });
    }
    return originalDigest(algorithm, data);
  });
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(releaseHash).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByRole('button', { name: 'Select Checked Campus' });
  await act(async () => { await releaseHash(); });
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.getByRole('button', { name: 'Select Checked Campus' })).toBeTruthy();
  expect(screen.queryByText(/Pending building saves could not be safely read or recorded/i)).toBeNull();
  expect(pendingKeys()).toEqual([createdKey]);
  storageChanged(createdKey);
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
});

it('keeps saving disabled while a new authorized building hash mapping is incomplete', async () => {
  const createdKey = addPending(attemptTwo, '1', secondBuildingId);
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  const requests = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return options?.method === 'POST' ? response(201, created) : response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', requests);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(false);
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  let releaseHash!: () => Promise<void>;
  vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce((algorithm, data) =>
    new Promise<ArrayBuffer>(resolve => {
      releaseHash = async () => { resolve(await originalDigest(algorithm, data)); };
    }));
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(releaseHash).toBeTypeOf('function'));
  expect(saveBlocked()).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Edit building details: North Campus' }));
  expect(requests.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  await act(async () => { await releaseHash(); });
  await screen.findByRole('button', { name: 'Select New building' });
  expect(pendingKeys()).toEqual([createdKey]);
  expect(screen.getByText('Save outcome pending; listed details may be out of date.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(saveBlocked()).toBe(true);
});

it('retains a completed details update when an earlier building creation completes', async () => {
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings' && options?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT')
      return response(200, { id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '2' });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);

  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(finishCreate).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Updated Campus' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  await act(async () => finishCreate(response(201, {
    id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1'
  })));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.getByRole('button', { name: 'Select Updated Campus' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Select North Campus' })).toBeNull();
});

it('rechecks a revision conflict after an uncertain save and retries with the checked revision', async () => {
  let updates = 0;
  let reads = 0;
  const sentRevisions: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [{ ...north, detailsRevision: '1' }]);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile` && options?.method === 'POST') {
      reads++;
      return response(200, {
        id: north.id, name: reads === 1 ? north.name : 'Changed elsewhere',
        latitude: 0, longitude: 0, detailsRevision: reads === 1 ? '2' : '3'
      });
    }
    if (options?.method === 'PUT') {
      updates++;
      sentRevisions.push(JSON.parse(String(options.body)).detailsRevision);
      if (updates === 1) throw new Error('Connection lost');
      if (updates === 2) return response(409, { type: 'urn:devices:problem:building-details-conflict' });
      return response(200, { id: north.id, name: 'Correction', latitude: 0, longitude: 0, detailsRevision: '4' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Correction' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/changed since you opened or checked/i);
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Correction');
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('Changed elsewhere'));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'Correction' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText('Building details updated.');
  expect(sentRevisions).toEqual(['1', '2', '3']);
});

it('reconciles an uncertain save using its original revision before allowing another save', async () => {
  let reconcileBody: unknown;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') throw new Error('Connection lost');
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) {
      expect(options?.method).toBe('POST');
      expect(new Headers(options?.headers).get('X-CSRF')).toBe('1');
      reconcileBody = JSON.parse(String(options?.body));
      return response(200, { id: north.id, name: north.name, latitude: 0, longitude: 0, detailsRevision: '2' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  expect(reconcileBody).toEqual({ detailsRevision: '1' });
});

it('keeps saving blocked when the checked details have no valid revision', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`)
      return response(200, { id: north.id, name: north.name, latitude: 0, longitude: 0, detailsRevision: '0' });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await screen.findByText(/could not check current details/i);
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
});

it('requires explicit MFA verification and retry when reconciliation is denied', async () => {
  let checks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (options?.method === 'PUT') return response(503);
    if (url === `/api/building-control/buildings/${north.id}/details/reconcile`) {
      checks++;
      return checks === 1 ? response(403, { type: 'urn:devices:problem:mfa-required' })
        : response(200, { id: north.id, name: north.name, latitude: 0, longitude: 0, detailsRevision: '2' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/may have been saved/i);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  expect(await screen.findByRole('link', { name: 'Verify with multi-factor authentication' })).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(true);
  expect(checks).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Check current details' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Save details' }) as HTMLButtonElement).disabled).toBe(false));
  expect(checks).toBe(2);
});

it('keeps the original draft revision when the building list refreshes during editing', async () => {
  let lists = 0;
  let sentRevision: unknown;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') return response(503);
    if (url === '/api/building-control/buildings') {
      lists++;
      return response(200, [{ ...north, name: lists === 1 ? north.name : 'Changed elsewhere', detailsRevision: String(lists) }]);
    }
    if (options?.method === 'PUT') {
      sentRevision = JSON.parse(String(options.body)).detailsRevision;
      return response(409, { type: 'urn:devices:problem:building-details-conflict' });
    }
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: 'My draft' } });
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await screen.findByText(/Building creation could not be confirmed/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Select Changed elsewhere' });
  expect((screen.getByLabelText('Building name') as HTMLInputElement).value).toBe('My draft');
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/changed since you opened or checked/i);
  expect(sentRevision).toBe('1');
});

it('refreshes the whole catalog when creation completes during a list refresh', async () => {
  let listRequests = 0;
  let finishCreate!: (result: ReturnType<typeof response>) => void;
  let finishOldList!: (result: ReturnType<typeof response>) => void;
  const created = { id: secondBuildingId, name: 'New building', latitude: null, longitude: null, detailsRevision: '1' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings' && options?.method === 'POST')
      return new Promise<ReturnType<typeof response>>(resolve => { finishCreate = resolve; });
    if (url === '/api/building-control/buildings') {
      listRequests++;
      if (listRequests === 2)
        return new Promise<ReturnType<typeof response>>(resolve => { finishOldList = resolve; });
      return response(200, listRequests === 1 ? [north] : [north, { ...created, role: 'owner' }]);
    }
    if (options?.method === 'PUT') return response(403);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Add building' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: created.name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await waitFor(() => expect(finishCreate).toBeTypeOf('function'));
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await screen.findByText(/Building access changed/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(finishOldList).toBeTypeOf('function'));
  await act(async () => finishCreate(response(201, created)));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(screen.getByRole('button', { name: 'Select North Campus' })).toBeTruthy();
  expect(listRequests).toBe(3);
  await act(async () => finishOldList(response(200, [north])));
  expect(screen.getByRole('button', { name: 'Select New building' })).toBeTruthy();
});

it('refreshes the whole catalog when details finish saving during a list refresh', async () => {
  let listRequests = 0;
  let finishSave!: (result: ReturnType<typeof response>) => void;
  let finishOldList!: (result: ReturnType<typeof response>) => void;
  const updated = { id: north.id, name: 'Updated Campus', latitude: 0, longitude: 0, detailsRevision: '2' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config') return response(200, {
      ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
    });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') return response(503);
    if (url === '/api/building-control/buildings') {
      listRequests++;
      if (listRequests === 2)
        return new Promise<ReturnType<typeof response>>(resolve => { finishOldList = resolve; });
      return response(200, listRequests === 1 ? [north, south] : [{ ...north, ...updated }, south]);
    }
    if (options?.method === 'PUT')
      return new Promise<ReturnType<typeof response>>(resolve => { finishSave = resolve; });
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
  fireEvent.change(screen.getByLabelText('Building name'), { target: { value: updated.name } });
  fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
  await waitFor(() => expect(finishSave).toBeTypeOf('function'));
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await screen.findByText(/Building creation could not be confirmed/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(finishOldList).toBeTypeOf('function'));
  await act(async () => finishSave(response(200, updated)));
  await screen.findByRole('button', { name: 'Select Updated Campus' });
  expect(screen.getByRole('button', { name: 'Select South Annex' })).toBeTruthy();
  expect(listRequests).toBe(3);
  await act(async () => finishOldList(response(200, [north, south])));
  expect(screen.getByRole('button', { name: 'Select Updated Campus' })).toBeTruthy();
});

it('moves focus into details editing and restores it after cancel', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings') return response(200, [north]);
    if (url.endsWith('/access')) return response(200, { role: 'editor' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);
  const edit = await screen.findByRole('button', { name: 'Edit details' });
  edit.focus();
  fireEvent.click(edit);
  expect(document.activeElement).toBe(screen.getByLabelText('Building name'));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit details' }));
});

it('returns focus to the visible map control after choosing list-only', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 760px)' }));
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  render(<BuildingMap buildings={[north]} selectedId={null} onSelectionChange={vi.fn()}
    renderBuildingActions={actions} />);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Show map' }));
  const listOnly = screen.getByRole('button', { name: 'Continue with list only' });
  listOnly.focus();
  fireEvent.click(listOnly);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show map' }));
});

it('focuses map options after choosing list-only on desktop', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('fetch', vi.fn(async () => response(200, {
    ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png'
  })));
  render(<BuildingMap buildings={[north]} selectedId={null} onSelectionChange={vi.fn()}
    renderBuildingActions={actions} />);
  await screen.findByText('tiles.example.test');
  fireEvent.click(screen.getByRole('button', { name: 'Continue with list only' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Review map options' }));
});

it('keeps site navigation available to viewers without showing editor actions', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings')
      return response(200, [{ ...north, role: 'viewer' }]);
    if (url.endsWith('/access')) return response(200, { role: 'viewer' });
    return response(200, []);
  }));
  render(<Dashboard account={account} />);

  expect(await screen.findByRole('link', { name: 'Building Control' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Lighting Instrumentation' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Edit design' })).toBeNull();
});

it('validates creation coordinates locally and sends a complete optional pair', async () => {
  let createBody: unknown;
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/map/config')
      return response(200, { ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' });
    if (url === '/api/building-control/buildings' && options?.method === 'POST') {
      createBody = JSON.parse(String(options.body));
      return response(201, {
        id: secondBuildingId, name: 'New building', latitude: 0, longitude: 0, detailsRevision: '1'
      });
    }
    if (url === '/api/building-control/buildings') return response(200, []);
    if (url.endsWith('/access')) return response(200, { role: 'owner' });
    return response(200, []);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<Dashboard account={{ ...account, permissions: ['buildings:create'] }} />);
  await screen.findByRole('button', { name: 'Add building' });
  fireEvent.change(screen.getByLabelText('New building name'), { target: { value: 'New building' } });
  fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '0' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  expect(await screen.findByText('Enter both latitude and longitude, or leave both empty.')).toBeTruthy();
  expect(createBody).toBeUndefined();

  fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '0' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add building' }));
  await screen.findByRole('button', { name: 'Select New building' });
  expect(createBody).toEqual({ name: 'New building', latitude: 0, longitude: 0 });
  expect(screen.queryByText('Location not set')).toBeNull();
});

it('rejects unsafe tile config schemes and exposes the configured host', () => {
  expect(parseTileConfig({ ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png' }).hostname)
    .toBe('tiles.example.test');
  expect(() => parseTileConfig({ tileUrl: 'http://tiles.example.test/{z}/{x}/{y}.png' })).toThrow();
  expect(() => parseTileConfig({ tileUrl: 'https://tiles.example.test/{z}/{x}.png' })).toThrow();
  expect(() => parseTileConfig({ ...attribution, tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
    attributionUrl: 'javascript:alert(1)' })).toThrow();
});
