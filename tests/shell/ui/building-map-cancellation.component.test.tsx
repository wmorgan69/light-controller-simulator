import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BuildingMap } from '../../../src/shell/ui/frontend/building-map';

const engine = vi.hoisted(() => {
  let release!: () => void;
  const loaded = new Promise<void>(resolve => { release = resolve; });
  return { create: vi.fn(), loaded, release };
});

vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', async () => {
  await engine.loaded;
  return { createBuildingMap: engine.create };
});

beforeEach(() => {
  window.localStorage.clear();
  engine.create.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function setup(): void {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, json: async () => ({
      tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
      attributionText: 'Example maps', attributionUrl: 'https://tiles.example.test/credits'
    })
  })));
}

it('does not create Cesium if list-only is chosen while its module is loading', async () => {
  setup();
  render(<BuildingMap buildings={[]} selectedId={null} onSelectionChange={vi.fn()} renderBuildingActions={() => null} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue with list only' }));
  await act(async () => { engine.release(); await engine.loaded; });
  await waitFor(() => expect(screen.getByText(/map is not loaded/i)).toBeTruthy());
  expect(engine.create).not.toHaveBeenCalled();
});

it('remembers dismissal without changing imagery and retains controls, attribution and keyboard focus', async () => {
  setup();
  const destroy = vi.fn();
  const resize = vi.fn();
  const setBuildings = vi.fn();
  engine.create.mockResolvedValue({ setBuildings, getView: vi.fn(), resize, destroy });
  const props = { buildings: [], selectedId: null, onSelectionChange: vi.fn(), renderBuildingActions: () => null };
  const firstRender = render(<BuildingMap {...props} />);
  await act(async () => { engine.release(); await engine.loaded; });
  const dismiss = await screen.findByRole('button', { name: 'Dismiss' });
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  await waitFor(() => expect(setBuildings).toHaveBeenCalled());
  const updates = setBuildings.mock.calls.length;
  const resizes = resize.mock.calls.length;
  const viewport = screen.getByRole('img');
  dismiss.focus();
  fireEvent.click(dismiss);
  const reopen = screen.getByRole('button', { name: 'Map privacy' });
  expect(document.activeElement).toBe(reopen);
  expect(screen.queryByText(/provider receives your IP address/)).toBeNull();
  const notice = screen.getByRole('complementary', { name: 'Map privacy details' });
  expect(within(notice).getByRole('link', { name: 'Example maps' })).toBeTruthy();
  expect(within(notice).getByRole('button', { name: 'Continue with list only' })).toBeTruthy();
  expect(within(notice).queryByText(/queued tile requests may still start or finish/)).toBeNull();
  expect(engine.create).toHaveBeenCalledOnce();
  expect(destroy).not.toHaveBeenCalled();
  expect(setBuildings).toHaveBeenCalledTimes(updates);
  expect(resize).toHaveBeenCalledTimes(resizes);
  expect(screen.getByRole('img')).toBe(viewport);

  firstRender.unmount();
  const secondRender = render(<BuildingMap {...props} />);
  const savedReopen = await screen.findByRole('button', { name: 'Map privacy' });
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  expect(screen.queryByText(/queued tile requests may still start or finish/)).toBeNull();
  savedReopen.focus();
  fireEvent.click(savedReopen);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.getByText(/provider receives your IP address/)).toBeTruthy();
  expect(screen.getByText(/^Already queued tile requests/)).toBeTruthy();
  fireEvent.click(screen.getByText('Map privacy details'));
  expect(screen.getByText(/Building names, IDs, and exact marker coordinates are not sent/)).toBeTruthy();
  expect(engine.create).toHaveBeenCalledTimes(2);
  expect(destroy).toHaveBeenCalledTimes(1);
  secondRender.unmount();
  render(<BuildingMap {...props} />);
  expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeTruthy();
});

it('keeps list-only usable after dismissing the notice', async () => {
  setup();
  const destroy = vi.fn();
  engine.create.mockResolvedValue({ setBuildings: vi.fn(), getView: vi.fn(), resize: vi.fn(), destroy });
  render(<BuildingMap buildings={[]} selectedId={null} onSelectionChange={vi.fn()} renderBuildingActions={() => null} />);
  await act(async () => { engine.release(); await engine.loaded; });
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: 'Continue with list only' }));
  await waitFor(() => expect(destroy).toHaveBeenCalledOnce());
  expect(screen.getByRole('button', { name: 'Load map imagery' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Map privacy' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Example maps' })).toBeTruthy();
  expect(screen.getByText(/queued tile requests may still start or finish/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Load map imagery' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  expect(screen.queryByText(/queued tile requests may still start or finish/)).toBeNull();
});

it('retains loading, failure and retry feedback after dismissal', async () => {
  setup();
  let fail!: (error: Error) => void;
  engine.create.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValue({ setBuildings: vi.fn(), getView: vi.fn(), resize: vi.fn(), destroy: vi.fn() });
  render(<BuildingMap buildings={[]} selectedId={null} onSelectionChange={vi.fn()} renderBuildingActions={() => null} />);
  await act(async () => { engine.release(); await engine.loaded; });
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  expect(screen.getByRole('status').textContent).toContain('Loading the map');
  await act(async () => fail(new Error('Renderer unavailable')));
  expect(screen.getByRole('alert').textContent).toContain('The map could not be loaded');
  fireEvent.click(screen.getByRole('button', { name: 'Try loading the map again' }));
  await waitFor(() => expect(engine.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('button', { name: 'Map privacy' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Continue with list only' })).toBeTruthy();
});

it('keeps the notice visible and reports a denied preference write', async () => {
  setup();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  render(<BuildingMap buildings={[]} selectedId={null} onSelectionChange={vi.fn()} renderBuildingActions={() => null} />);
  const dismiss = await screen.findByRole('button', { name: 'Dismiss' });
  dismiss.focus();
  fireEvent.click(dismiss);
  expect(screen.getByRole('alert').textContent).toContain('Could not remember your map privacy preference');
  expect(screen.getByText(/provider receives your IP address/)).toBeTruthy();
  expect(document.activeElement).toBe(dismiss);
  expect(screen.queryByRole('button', { name: 'Map privacy' })).toBeNull();
});

it('shows the notice and reports a denied preference read', async () => {
  setup();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  render(<BuildingMap buildings={[]} selectedId={null} onSelectionChange={vi.fn()} renderBuildingActions={() => null} />);
  expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Could not remember your map privacy preference');
});

it('shows the notice and reports a denied preference reset on reopen', async () => {
  setup();
  render(<BuildingMap buildings={[]} selectedId={null} onSelectionChange={vi.fn()} renderBuildingActions={() => null} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied'); });
  const reopen = screen.getByRole('button', { name: 'Map privacy' });
  reopen.focus();
  fireEvent.click(reopen);
  expect(screen.getByRole('alert').textContent).toContain('Could not remember your map privacy preference');
  expect(screen.getByText(/provider receives your IP address/)).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss' }));
});
