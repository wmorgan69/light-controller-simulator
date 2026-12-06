import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BuildingMap as ControlledBuildingMap, parseTileConfig } from '../../../src/shell/ui/frontend/building-map';
import { useNavigationGuard } from '../../../src/shared/frontend/navigation';
import type { BuildingMapProps, MapBuilding } from '../../../src/shell/ui/frontend/building-map';

const config = parseTileConfig({ tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
  attributionText: 'Example maps', attributionUrl: 'https://tiles.example.test/credits' });
function BuildingMap(props: Omit<BuildingMapProps<MapBuilding>, 'config' | 'mapEnabled' | 'onMapPrivacy'>): React.JSX.Element {
  return <ControlledBuildingMap config={config} mapEnabled onMapPrivacy={() => {}} {...props} />;
}

const engine = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../../../src/shell/ui/frontend/building-map-cesium.js', () => ({
  createBuildingMap: engine.create
}));

const building: MapBuilding = {
  id: '0195b7d0-96d1-7b11-9d8a-7744b0d1c516', name: 'Carrigaline', role: 'owner',
  latitude: 51.8139, longitude: -8.3986, floorCount: 4
};

function MapWithGuard({ pending = false }: { pending?: boolean }): React.JSX.Element {
  useNavigationGuard(pending ? 'pending' : 'clean');
  return <BuildingMap buildings={[building]} selectedId={building.id}
    onSelectionChange={vi.fn()} renderBuildingActions={() => <a href={`/instrumentation/?buildingId=${building.id}`}>
      Lighting Instrumentation
    </a>} />;
}

beforeEach(() => {
  window.history.replaceState({}, '', '/');
  engine.create.mockReset().mockReturnValue({
    setBuildings: vi.fn(), setLocationPicker: vi.fn(), setLocationPreview: vi.fn(),
    resize: vi.fn(), destroy: vi.fn(), getView: vi.fn(), start: (ready: () => void) => ready()
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, json: async () => ({
      tileUrl: 'https://tiles.example.test/{z}/{x}/{y}.png',
      attributionText: 'Example maps', attributionUrl: 'https://tiles.example.test/credits'
    })
  })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

async function clickMarker(id: string): Promise<void> {
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  await act(async () => { engine.create.mock.calls[0][2](id); });
}

it('opens the picked building in Instrumentation and retains the non-map equivalent', async () => {
  render(<MapWithGuard />);
  expect(screen.getByText('4 floors')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Lighting Instrumentation' }).getAttribute('href'))
    .toContain(building.id);
  await clickMarker(building.id);
  expect(window.location.pathname).toBe('/instrumentation/');
  expect(new URLSearchParams(window.location.search).get('buildingId')).toBe(building.id);
});

it('respects pending-work navigation guards instead of discarding work', async () => {
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  render(<MapWithGuard pending />);
  await clickMarker(building.id);
  expect(window.location.pathname).toBe('/');
  expect(alert).toHaveBeenCalledOnce();
});

it('does not navigate for removed markers or callbacks from a suspended map', async () => {
  const props = { buildings: [building], selectedId: building.id,
    onSelectionChange: vi.fn(), renderBuildingActions: () => null };
  const view = render(<BuildingMap {...props} />);
  await waitFor(() => expect(engine.create).toHaveBeenCalledOnce());
  const picked = engine.create.mock.calls[0][2];
  view.rerender(<BuildingMap {...props} buildings={[]} />);
  await act(async () => { picked(building.id); });
  expect(window.location.pathname).toBe('/');
  view.rerender(<BuildingMap {...props} active={false} />);
  await act(async () => { picked(building.id); });
  expect(window.location.pathname).toBe('/');
});
