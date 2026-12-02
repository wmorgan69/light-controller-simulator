import { beforeEach, expect, it, vi } from 'vitest';
import { createBuildingMap } from '../../../src/shell/ui/frontend/building-map-cesium';
import type { MapBuilding } from '../../../src/shell/ui/frontend/building-map';

const camera = vi.hoisted(() => ({
  setView: vi.fn(), rectangle: vi.fn((...coordinates: number[]) => coordinates),
  fromRadians: vi.fn((longitude: number, latitude: number, height: number) => ({ longitude, latitude, height })),
  markers: vi.fn((entity: { id: string; billboard: { image: string; width: number; height: number } }) => entity)
}));

vi.mock('cesium', () => ({
  Cartesian2: class {},
  Cartesian3: class {
    static fromDegrees = vi.fn((longitude: number, latitude: number, height?: number) => ({ longitude, latitude, height }));
    static fromRadians = camera.fromRadians;
  },
  Color: { fromCssColorString: vi.fn() },
  ImageryLayer: class {},
  Rectangle: { fromDegrees: camera.rectangle },
  ScreenSpaceEventHandler: class { setInputAction() {} destroy() {} },
  ScreenSpaceEventType: { LEFT_CLICK: 0 },
  SceneMode: { SCENE2D: 0 },
  VerticalOrigin: { BOTTOM: 0 },
  UrlTemplateImageryProvider: class { errorEvent = { addEventListener() {} }; },
  Viewer: class {
    scene = {
      renderError: { addEventListener() {} },
      globe: {},
      screenSpaceCameraController: {},
      canvas: {},
      requestRender() {}
    };
    entities = { add: camera.markers, remove() {} };
    camera = { setView: camera.setView, positionCartographic: { longitude: 0.1, latitude: 0.2, height: 300 }, heading: 1, pitch: 2, roll: 3 };
    resize() {}
    isDestroyed() { return false; }
    destroy() {}
  }
}));

const first: MapBuilding = { id: 'first', name: 'First', latitude: 0, longitude: 0, role: 'editor' };
const second: MapBuilding = { id: 'second', name: 'Second', latitude: 51.8, longitude: -8.4, role: 'viewer' };
const unlocated: MapBuilding = { id: 'third', name: 'Third', latitude: null, longitude: null, role: 'viewer' };

beforeEach(() => {
  camera.setView.mockClear();
  camera.rectangle.mockClear();
  camera.markers.mockClear();
});

it('centers a located selection initially and when selection or coordinates change', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([first, second, unlocated], second.id, [first, second, unlocated]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude: -8.4, latitude: 51.8, height: 450 } });
  map.setBuildings([first, second, unlocated], second.id, [first, second, unlocated]);
  expect(camera.setView).toHaveBeenCalledTimes(1);
  map.setBuildings([first, second, unlocated], first.id, [first, second, unlocated]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude: 0, latitude: 0, height: 450 } });
  map.setBuildings([first, second, unlocated], unlocated.id, [first, second, unlocated]);
  expect(camera.setView).toHaveBeenCalledTimes(2);
  map.setBuildings([{ ...first, latitude: 1 }, second], first.id, [{ ...first, latitude: 1 }, second]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude: 0, latitude: 1, height: 450 } });
  map.destroy();
});

it('fits located buildings when the initial selection has no location', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([first, second, unlocated], unlocated.id, [first, second, unlocated]);
  expect(camera.setView).toHaveBeenCalledOnce();
  const bounds = camera.rectangle.mock.calls[0];
  expect(bounds[0]).toBeLessThan(second.longitude!);
  expect(bounds[1]).toBeLessThan(first.latitude!);
  expect(bounds[2]).toBeGreaterThan(first.longitude!);
  expect(bounds[3]).toBeGreaterThan(second.latitude!);
  map.destroy();
});

it('restores a saved camera only when the selected location is unchanged', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([first, second], first.id, [first, second]);
  const saved = map.getView();
  map.destroy();
  camera.setView.mockClear();
  const restored = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn(), saved);
  restored.setBuildings([first, second], first.id, [second, first]);
  expect(camera.setView).toHaveBeenLastCalledWith({
    destination: { longitude: 0.1, latitude: 0.2, height: 300 },
    orientation: { heading: 1, pitch: 2, roll: 3 }
  });
  restored.destroy();
  const changed = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn(), saved);
  changed.setBuildings([first, second], second.id, [first, second]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude: -8.4, latitude: 51.8, height: 450 } });
  changed.destroy();
  const removed = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn(), saved);
  removed.setBuildings([first], first.id, [first]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude: 0, latitude: 0, height: 450 } });
  removed.destroy();
});

it.each([[90, 180], [-90, -180]])('centers a selection at latitude %s and longitude %s', (latitude, longitude) => {
  const building = { ...first, latitude, longitude };
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([building], building.id, [building]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude, latitude, height: 450 } });
  map.destroy();
});

it('does not restore a view when a filtered-out authorized building was removed', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([first], null, [first, second]);
  const saved = map.getView();
  map.destroy();
  camera.setView.mockClear();
  const resumed = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn(), saved);
  resumed.setBuildings([first], null, [first]);
  expect(camera.setView).toHaveBeenLastCalledWith({ destination: { longitude: 0, latitude: 0, height: 450 } });
  resumed.destroy();
});

it('draws one visible storey per active floor and keeps a lone unselected building close', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  for (const floorCount of [1, 4, 10]) {
    map.setBuildings([{ ...first, floorCount }], null, [{ ...first, floorCount }]);
    const marker = camera.markers.mock.calls.at(-1)![0].billboard;
    const svg = new DOMParser().parseFromString(decodeURIComponent(marker.image.split(',')[1]), 'image/svg+xml');
    expect(svg.querySelector('parsererror')).toBeNull();
    expect(svg.querySelectorAll('g')).toHaveLength(floorCount);
    expect(svg.querySelector('radialGradient#ground-shadow')).not.toBeNull();
    expect(svg.querySelectorAll('path[stroke-linejoin="round"]')).toHaveLength(3);
    expect(svg.querySelectorAll('rect[rx="1"]')).toHaveLength(floorCount * 2);
    expect(marker.width).toBeGreaterThanOrEqual(44);
    expect(marker.height).toBeGreaterThanOrEqual(44);
  }
  expect(camera.setView).toHaveBeenCalledOnce();
  expect(camera.setView).toHaveBeenCalledWith({ destination: { longitude: 0, latitude: 0, height: 450 } });
  map.destroy();
});

it('never represents an unknown or invalid floor count as a real floor', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  for (const floorCount of [undefined, 0, 11, 1.5, Number.POSITIVE_INFINITY]) {
    map.setBuildings([{ ...first, floorCount }], first.id, [{ ...first, floorCount }]);
    const marker = camera.markers.mock.calls.at(-1)![0].billboard;
    const svg = new DOMParser().parseFromString(decodeURIComponent(marker.image.split(',')[1]), 'image/svg+xml');
    expect(svg.querySelectorAll('g')).toHaveLength(0);
    expect(svg.querySelector('text')?.textContent).toBe('?');
  }
  map.destroy();
});
