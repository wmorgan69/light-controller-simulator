import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { BuildingMap, parseTileConfig } from '../../../src/shell/ui/frontend/building-map';
import { Dashboard } from '../../../src/shell/ui/frontend/dashboard';
import type { Account } from '../../../src/shared/frontend/account';

const config = parseTileConfig({ tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
  attributionText: 'Example maps', attributionUrl: 'https://tiles.example.test/credits' });
const engine = vi.hoisted(() => {
  let release!: () => void;
  const loaded = new Promise<void>(resolve => { release = resolve; });
  return { create: vi.fn(), loaded, release };
});
vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', async () => {
  await engine.loaded;
  return { createBuildingMap: engine.create };
});
const account: Account = { userId: 'user-1', name: 'Taylor', email: 'taylor@example.test',
  emailVerified: true, status: 'active', permissions: [] };
const mapProps = { config, buildings: [], selectedId: null, onSelectionChange: vi.fn(),
  renderBuildingActions: () => null, onMapPrivacy: vi.fn() };
const response = (body: unknown) => ({
  ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
  headers: new Headers({ 'X-Total-Count': '0' }), clone: () => response(body)
});
beforeEach(() => {
  window.localStorage.clear();
  engine.create.mockReset();
  mapProps.onMapPrivacy.mockReset();
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => response(url === '/map/config'
    ? { tileUrl: config.tileUrl, attributionText: config.attributionText, attributionUrl: config.attributionUrl }
    : [])));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it('does not create Cesium if list-only is chosen while its module is loading', async () => {
  const view = render(<BuildingMap {...mapProps} mapEnabled />);
  view.rerender(<BuildingMap {...mapProps} mapEnabled={false} />);
  await act(async () => { engine.release(); await engine.loaded; });
  expect(screen.getByText(/map is not loaded/i)).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
});

it('keeps the viewport covered until the positioned map reports a tile-ready frame', async () => {
  let ready!: () => void;
  const building = { id: 'one', name: 'One', latitude: 51, longitude: -8, role: 'owner' as const };
  const handle = { setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(), resize: vi.fn(), destroy: vi.fn(),
    start: vi.fn((onReady: () => void) => { ready = onReady; }) };
  engine.create.mockReturnValue(handle);
  const view = render(<BuildingMap {...mapProps} buildings={[building]} selectedId="one" mapEnabled />);
  await waitFor(() => expect(handle.start).toHaveBeenCalledOnce());
  expect(handle.setBuildings).toHaveBeenCalledWith([building], 'one', [building]);
  expect(handle.setBuildings.mock.invocationCallOrder[0]).toBeLessThan(handle.start.mock.invocationCallOrder[0]);
  expect(within(screen.getByRole('region', { name: 'Building map' })).getByRole('status').textContent).toContain('Loading the map');
  const moved = { ...building, latitude: 52 };
  view.rerender(<BuildingMap {...mapProps} buildings={[moved]} selectedId="one" mapEnabled />);
  expect(handle.setBuildings).toHaveBeenLastCalledWith([moved], 'one', [moved]);
  fireEvent.click(screen.getByRole('button', { name: 'Hide map' }));
  expect(document.querySelector('.building-map-collapsed-loading')?.textContent).toBe('Loading the map…');
  fireEvent.click(screen.getByRole('button', { name: 'Show map' }));
  await act(async () => ready());
  expect(screen.queryByText('Loading the map…')).toBeNull();
});

it('ignores a late ready frame after disabling the map', async () => {
  let ready!: () => void;
  const destroy = vi.fn();
  engine.create.mockReturnValue({ setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(), resize: vi.fn(), destroy, start: (callback: () => void) => { ready = callback; } });
  const onMapReadyChange = vi.fn();
  const view = render(<BuildingMap {...mapProps} onMapReadyChange={onMapReadyChange} mapEnabled />);
  await waitFor(() => expect(ready).toBeTypeOf('function'));
  view.rerender(<BuildingMap {...mapProps} onMapReadyChange={onMapReadyChange} mapEnabled={false} />);
  await act(async () => ready());
  expect(destroy).toHaveBeenCalledOnce();
  expect(onMapReadyChange).not.toHaveBeenCalledWith(true, false);
  expect(screen.getByText(/map is not loaded/i)).toBeTruthy();
});

it('opens privacy through the footer without changing imagery or attribution', async () => {
  const destroy = vi.fn();
  const setBuildings = vi.fn();
  engine.create.mockResolvedValue({ setBuildings, setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(), resize: vi.fn(), destroy, start: (ready: () => void) => ready() });
  render(<BuildingMap {...mapProps} mapEnabled />);
  await act(async () => { engine.release(); await engine.loaded; });
  await waitFor(() => expect(setBuildings).toHaveBeenCalled());
  const viewport = screen.getByRole('img');
  const trigger = screen.getByRole('button', { name: 'Map privacy' });
  trigger.focus();
  fireEvent.click(trigger);
  expect(mapProps.onMapPrivacy).toHaveBeenCalledWith(trigger);
  expect(document.activeElement).toBe(trigger);
  expect(screen.getByRole('link', { name: 'Example maps' })).toBeTruthy();
  expect(screen.getByRole('img')).toBe(viewport);
  expect(engine.create).toHaveBeenCalledOnce();
  expect(destroy).not.toHaveBeenCalled();
});

it('keeps list-only usable after imagery is stopped and allows it to be restarted', async () => {
  const destroy = vi.fn();
  engine.create.mockResolvedValue({ setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(), resize: vi.fn(), destroy, start: (ready: () => void) => ready() });
  const view = render(<BuildingMap {...mapProps} mapEnabled />);
  await act(async () => { engine.release(); await engine.loaded; });
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  view.rerender(<BuildingMap {...mapProps} mapEnabled={false} mapRequestsMayBeQueued />);
  expect(destroy).toHaveBeenCalledOnce();
  expect(screen.queryByRole('link', { name: 'Example maps' })).toBeNull();
  expect(screen.getByText(/queued tile requests may still start or finish/)).toBeTruthy();
  expect(screen.getByRole('searchbox', { name: 'Search buildings' })).toBeTruthy();
  view.rerender(<BuildingMap {...mapProps} mapEnabled />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('link', { name: 'Example maps' })).toBeTruthy();
});

it('retains loading, failure and retry feedback while preserving the list', async () => {
  let fail!: (error: Error) => void;
  engine.create.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValue({ setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
      getView: vi.fn(), resize: vi.fn(), destroy: vi.fn(), start: (ready: () => void) => ready() });
  render(<BuildingMap {...mapProps} mapEnabled />);
  await act(async () => { engine.release(); await engine.loaded; });
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  expect(within(screen.getByRole('region', { name: 'Building map' })).getByRole('status').textContent).toContain('Loading the map');
  await act(async () => fail(new Error('Renderer unavailable')));
  expect(screen.getByRole('alert').textContent).toContain('The map could not be loaded');
  expect(screen.getByRole('searchbox', { name: 'Search buildings' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try loading the map again' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Map privacy' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('reports a denied preference write and still permits list-only', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  render(<Dashboard account={account} />);
  fireEvent.click(screen.getByRole('button', { name: 'Use list only' }));
  expect(screen.getByRole('heading', { name: 'Your buildings' })).toBeTruthy();
  expect(screen.getByText(/choice could not be saved/i)).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
});

it('requires a choice and reports a denied preference read', async () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  render(<Dashboard account={account} />);
  expect(screen.getByRole('heading', { name: /would you like to use the map/i })).toBeTruthy();
  expect(screen.getByText(/saved map choice could not be read/i)).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
});

it('reports a failed list-only write even if removing the earlier preference is denied', async () => {
  window.localStorage.setItem('devices.map-choice.v1', JSON.stringify({ kind: 'map', origin: config.origin }));
  render(<Dashboard account={account} />);
  await screen.findByRole('heading', { name: 'Your buildings' });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  fireEvent.click(screen.getByRole('button', { name: 'Map privacy' }));
  fireEvent.click(screen.getByRole('button', { name: 'Turn off map' }));
  expect(screen.getByText(/older saved choice may apply/i)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save current choice' })).toBeTruthy();
});

const mapTilerConfig = {
  provider: 'maptiler', tileSize: 512, maximumLevel: 19,
  tileUrl: 'https://api.maptiler.com/maps/streets-v4/256/{z}/{x}/{y}@2x.png?key=test',
  attributionText: 'MapTiler road credits', attributionUrl: 'https://www.maptiler.com/copyright/',
  satellite: {
    tileSize: 512, maximumLevel: 20,
    tileUrl: 'https://api.maptiler.com/maps/satellite-v4/{z}/{x}/{y}.jpg?key=test',
    attributionText: 'MapTiler satellite credits', attributionUrl: 'https://www.maptiler.com/copyright/'
  },
  hybrid: {
    tileSize: 1024, maximumLevel: 22,
    tileUrl: 'https://api.maptiler.com/maps/hybrid-v4/{z}/{x}/{y}@2x.jpg?key=test',
    attributionText: 'MapTiler hybrid credits', attributionUrl: 'https://www.maptiler.com/copyright/'
  }
};

it('switches map layers with camera, markers and location picking preserved, including error recovery', async () => {
  const saved = { selection: 'selected', catalog: 'catalog', longitude: 1, latitude: 2, height: 300,
    heading: 0, pitch: 0, roll: 0 };
  const handle = { setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(() => saved), resize: vi.fn(), destroy: vi.fn(), start: (ready: () => void) => ready() };
  engine.create.mockReturnValue(handle);
  const onLocationPick = vi.fn();
  const buildings = [{ id: 'one', name: 'One', latitude: 0, longitude: 0, role: 'owner' as const }];
  render(<BuildingMap {...mapProps} buildings={buildings} selectedId="one" locationPicking
    onLocationPick={onLocationPick} config={parseTileConfig(mapTilerConfig)} mapEnabled />);
  await waitFor(() => expect(handle.setBuildings).toHaveBeenCalledWith(buildings, 'one', buildings));
  fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
  expect(screen.getByRole('radio', { name: 'Road' })).toHaveProperty('checked', true);
  fireEvent.click(screen.getByRole('radio', { name: 'Satellite' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  expect(engine.create.mock.calls[1][1]).toBe(mapTilerConfig.satellite.tileUrl);
  expect(engine.create.mock.calls[1][4]).toEqual(saved);
  expect(engine.create.mock.calls[1][5]).toMatchObject({ tileSize: 512, maximumLevel: 20 });
  expect(handle.destroy).toHaveBeenCalledOnce();
  expect(handle.setLocationPicker).toHaveBeenLastCalledWith(onLocationPick);
  expect(screen.getByRole('link', { name: 'MapTiler satellite credits' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Layers' }));
  fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Hybrid' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(3));
  expect(engine.create.mock.calls[2][1]).toBe(mapTilerConfig.hybrid.tileUrl);
  expect(engine.create.mock.calls[2][4]).toEqual(saved);
  expect(engine.create.mock.calls[2][5]).toMatchObject({ tileSize: 1024, maximumLevel: 22 });
  expect(handle.setLocationPicker).toHaveBeenLastCalledWith(onLocationPick);
  expect(screen.getByRole('link', { name: 'MapTiler hybrid credits' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'OpenStreetMap contributors' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Layers' }));
  await act(async () => { engine.create.mock.calls[2][3](); });
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Road' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(4));
  expect(engine.create.mock.calls[3][1]).toBe(mapTilerConfig.tileUrl);
  expect(engine.create.mock.calls[3][4]).toEqual(saved);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('closes layers with Escape and makes no imagery requests or layer controls in list-only mode', async () => {
  engine.create.mockReturnValue({ setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(), resize: vi.fn(), destroy: vi.fn(), start: (ready: () => void) => ready() });
  const props = { ...mapProps, config: parseTileConfig(mapTilerConfig) };
  const view = render(<BuildingMap {...props} mapEnabled />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
  fireEvent.keyDown(screen.getByRole('radio', { name: 'Road' }), { key: 'Escape' });
  expect(screen.queryByRole('radio')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Layers' }));
  view.rerender(<BuildingMap {...props} mapEnabled={false} />);
  expect(screen.queryByRole('button', { name: 'Layers' })).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(engine.create).toHaveBeenCalledOnce();
});

it('keeps the layer picker open while navigating styles with arrow keys', async () => {
  const handle = { setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    getView: vi.fn(), resize: vi.fn(), destroy: vi.fn(), start: (ready: () => void) => ready() };
  engine.create.mockReturnValue(handle);
  render(<BuildingMap {...mapProps} config={parseTileConfig(mapTilerConfig)} mapEnabled />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Layers' }));
  const road = screen.getByRole('radio', { name: 'Road' });
  road.focus();
  fireEvent.keyDown(road, { key: 'ArrowLeft' });
  const hybrid = screen.getByRole('radio', { name: 'Hybrid' });
  expect(hybrid).toHaveProperty('checked', true);
  expect(document.activeElement).toBe(hybrid);
  fireEvent.keyDown(hybrid, { key: 'ArrowDown' });
  expect(road).toHaveProperty('checked', true);
  expect(document.activeElement).toBe(road);
  fireEvent.keyDown(road, { key: 'ArrowRight' });
  const satellite = screen.getByRole('radio', { name: 'Satellite' });
  expect(satellite).toHaveProperty('checked', true);
  expect(document.activeElement).toBe(satellite);
  fireEvent.keyDown(satellite, { key: 'ArrowRight' });
  expect(hybrid).toHaveProperty('checked', true);
  expect(document.activeElement).toBe(hybrid);
  fireEvent.keyDown(hybrid, { key: 'ArrowUp' });
  expect(satellite).toHaveProperty('checked', true);
  expect(document.activeElement).toBe(satellite);
  fireEvent.keyDown(satellite, { key: 'Escape' });
  expect(screen.queryByRole('radio')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Layers' }));
});

it.each([
  { satellite: { ...mapTilerConfig.satellite, tileUrl: 'https://other.example/{z}/{x}/{y}' } },
  { hybrid: { ...mapTilerConfig.hybrid, tileUrl: 'https://other.example/{z}/{x}/{y}' } },
  { tileSize: 2048 },
  { maximumLevel: 1.5 },
  { tileUrl: 'https://api.maptiler.com/{z}/{x}/{y}/{unsupported}' },
  { tileUrl: 'https://api.maptiler.com/{z}/{x}/{y}#fragment' }
])('rejects invalid metadata and layers outside the consented origin: %j', invalid => {
  expect(() => parseTileConfig({ ...mapTilerConfig, ...invalid })).toThrow();
});

it('names MapTiler and its privacy policy before consent and retains one privacy entry with no buildings', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => response(url === '/map/config' ? mapTilerConfig : [])));
  render(<Dashboard account={account} />);
  await screen.findByText('api.maptiler.com', { exact: true });
  fireEvent.click(screen.getByText('Map privacy details'));
  expect(screen.getByRole('link', { name: 'MapTiler privacy policy' }).getAttribute('href'))
    .toBe('https://www.maptiler.com/privacy-policy/');
  expect(screen.getByText(/Switching map styles uses the same provider/)).toBeTruthy();
  expect(engine.create).not.toHaveBeenCalled();
  expect(screen.queryByRole('img', { name: 'MapTiler' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Use list only' }));
  await screen.findByRole('button', { name: 'Map privacy' });
  expect(screen.getAllByRole('button', { name: 'Map privacy' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Map privacy' }));
  fireEvent.click(screen.getByText('Map privacy details'));
  expect(screen.getByRole('link', { name: 'MapTiler privacy policy' })).toBeTruthy();
});
