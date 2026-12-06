import { beforeEach, expect, it, vi } from 'vitest';
import { createBuildingMap } from '../../../src/shell/ui/frontend/building-map-cesium';
import type { MapBuilding } from '../../../src/shell/ui/frontend/building-map';

const camera = vi.hoisted(() => ({
  setView: vi.fn(), rectangle: vi.fn((...coordinates: number[]) => coordinates),
  fromRadians: vi.fn((longitude: number, latitude: number, height: number) => ({ longitude, latitude, height })),
  pickEllipsoid: vi.fn((): { x: number } | null => ({ x: 1 })),
  fromCartesian: vi.fn((): { longitude: number; latitude: number } =>
    ({ longitude: -0.1466, latitude: 0.9036 })),
  toDegrees: vi.fn((radians: number) => radians * 180 / Math.PI),
  pick: vi.fn(() => ({ id: { id: 'first' } })),
  removeEntity: vi.fn(),
  imagery: vi.fn(),
  viewer: vi.fn(),
  postRender: null as null | (() => void),
  cameraMoveStart: null as null | (() => void),
  cameraMoveEnd: null as null | (() => void),
  markers: vi.fn((entity: { id: string; billboard: { image: string; width: number; height: number; scale: number } }) => entity)
}));

const mapEvents = vi.hoisted(() => ({
  click: null as null | ((event: never) => void),
  move: null as null | ((event: never) => void)
}));

vi.mock('cesium', () => ({
  BillboardGraphics: class {
    constructor(options: object) { Object.assign(this, options); }
  },
  Cartesian2: class {},
  Cartesian3: class {
    static fromDegrees = vi.fn((longitude: number, latitude: number, height?: number) => ({ longitude, latitude, height }));
    static fromRadians = camera.fromRadians;
  },
  Cartographic: { fromCartesian: camera.fromCartesian },
  ConstantPositionProperty: class {
    constructor(readonly value: object) {}
  },
  Math: { toDegrees: camera.toDegrees },
  Color: { fromCssColorString: vi.fn() },
  ImageryLayer: class {},
  Rectangle: { fromDegrees: camera.rectangle },
  ScreenSpaceEventHandler: class {
    setInputAction(action: (event: never) => void, type: number) {
      if (type === 0) mapEvents.click = action;
      else if (type === 1) mapEvents.move = action;
    }
    destroy() {}
  },
  ScreenSpaceEventType: { LEFT_CLICK: 0, MOUSE_MOVE: 1 },
  SceneMode: { SCENE2D: 0 },
  VerticalOrigin: { BOTTOM: 0 },
  UrlTemplateImageryProvider: class {
    constructor(options: object) { camera.imagery(options); }
    errorEvent = { addEventListener() {} };
  },
  Viewer: class {
    constructor(_container: HTMLElement, options: { useDefaultRenderLoop: boolean }) {
      this.useDefaultRenderLoop = options.useDefaultRenderLoop;
      camera.viewer(this);
    }
    useDefaultRenderLoop: boolean;
    scene = {
      renderError: { addEventListener() {} },
      globe: { ellipsoid: {}, tilesLoaded: false },
      postRender: { addEventListener(action: () => void) {
        camera.postRender = action;
        return () => { camera.postRender = null; };
      } },
      screenSpaceCameraController: {},
      canvas: document.createElement('canvas'),
      pick: camera.pick,
      requestRender() {}
    };
    entities = { add: camera.markers, remove: camera.removeEntity };
    camera = {
      setView: camera.setView, pickEllipsoid: camera.pickEllipsoid,
      positionCartographic: { longitude: 0.1, latitude: 0.2, height: 300 },
      heading: 1, pitch: 2, roll: 3,
      moveStart: { addEventListener(action: () => void) {
        camera.cameraMoveStart = action;
        return () => { camera.cameraMoveStart = null; };
      } },
      moveEnd: { addEventListener(action: () => void) {
        camera.cameraMoveEnd = action;
        return () => { camera.cameraMoveEnd = null; };
      } }
    };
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
  camera.pickEllipsoid.mockClear();
  camera.fromCartesian.mockClear();
  camera.toDegrees.mockClear();
  camera.pick.mockClear();
  camera.removeEntity.mockClear();
  camera.imagery.mockClear();
  camera.viewer.mockClear();
  camera.postRender = null;
  mapEvents.click = null;
  mapEvents.move = null;
});

it('starts rendering only after positioning and waits for a tile-ready post-render frame', () => {
  const ready = vi.fn();
  const container = document.createElement('div');
  Object.defineProperties(container, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  const map = createBuildingMap(container, 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  const viewer = camera.viewer.mock.calls[0][0];
  expect(viewer.useDefaultRenderLoop).toBe(false);
  map.setBuildings([first], first.id, [first]);
  expect(camera.setView).toHaveBeenCalledOnce();
  map.start(ready);
  expect(viewer.useDefaultRenderLoop).toBe(true);
  camera.postRender?.();
  expect(ready).not.toHaveBeenCalled();
  viewer.scene.globe.tilesLoaded = true;
  expect(ready).not.toHaveBeenCalled();
  camera.postRender?.();
  expect(ready).toHaveBeenCalledOnce();
  expect(camera.postRender).toBeNull();
  map.destroy();
});

it('removes pending frame readiness when destroyed', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([], null, []);
  map.start(vi.fn());
  expect(camera.postRender).not.toBeNull();
  map.destroy();
  expect(camera.postRender).toBeNull();
});

it.each([[0, 600], [800, 0]])('waits for a visible viewport at %s by %s', (width, height) => {
  const container = document.createElement('div');
  Object.defineProperties(container, {
    clientWidth: { value: width, configurable: true }, clientHeight: { value: height, configurable: true }
  });
  const ready = vi.fn();
  const map = createBuildingMap(container, 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  const viewer = camera.viewer.mock.calls[0][0];
  map.setBuildings([], null, []);
  map.start(ready);
  viewer.scene.globe.tilesLoaded = true;
  camera.postRender?.();
  expect(ready).not.toHaveBeenCalled();
  Object.defineProperties(container, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  camera.postRender?.();
  expect(ready).toHaveBeenCalledOnce();
  map.destroy();
});

it('shows the hovered building name and clears it when hover ends, buildings change, or picking starts', () => {
  const container = document.createElement('div');
  const map = createBuildingMap(container, 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  const buildings = [{ ...first, name: '<First & building>' }, second];
  map.setBuildings(buildings, first.id, buildings);
  const tooltip = container.querySelector('.building-map-tooltip') as HTMLElement;
  Object.defineProperties(container, { clientWidth: { value: 300 }, clientHeight: { value: 200 } });
  Object.defineProperties(tooltip, { offsetWidth: { value: 80 }, offsetHeight: { value: 30 } });
  expect(tooltip.hidden).toBe(true);

  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.hidden).toBe(false);
  expect(tooltip.textContent).toBe('<First & building>');
  expect(tooltip.children).toHaveLength(0);
  expect(tooltip.style.left).toBe('22px');
  expect(tooltip.style.top).toBe('32px');

  camera.pick.mockReturnValueOnce({ id: { id: 'second' } });
  mapEvents.move?.({ endPosition: { x: 290, y: 190 } } as never);
  expect(tooltip.textContent).toBe('Second');
  expect(tooltip.style.left).toBe('198px');
  expect(tooltip.style.top).toBe('148px');
  camera.pick.mockReturnValueOnce({ id: { id: 'unknown' } });
  mapEvents.move?.({ endPosition: { x: 285, y: 185 } } as never);
  expect(tooltip.hidden).toBe(false);
  const viewer = camera.viewer.mock.calls.at(-1)![0];
  container.appendChild(viewer.scene.canvas);
  viewer.scene.canvas.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: tooltip }));
  expect(tooltip.hidden).toBe(false);
  tooltip.dispatchEvent(new Event('mouseleave'));
  expect(tooltip.hidden).toBe(true);

  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  viewer.scene.canvas.dispatchEvent(new MouseEvent('mouseleave'));
  expect(tooltip.hidden).toBe(true);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(tooltip.hidden).toBe(true);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  camera.cameraMoveStart?.();
  expect(tooltip.hidden).toBe(true);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.hidden).toBe(true);
  camera.cameraMoveEnd?.();
  expect(tooltip.hidden).toBe(false);
  camera.cameraMoveStart?.();
  viewer.scene.canvas.dispatchEvent(new MouseEvent('mouseleave'));
  camera.cameraMoveEnd?.();
  expect(tooltip.hidden).toBe(true);
  viewer.scene.canvas.dispatchEvent(new Event('touchstart', { bubbles: true }));
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  const partialTouchEnd = new TouchEvent('touchend');
  Object.defineProperty(partialTouchEnd, 'touches', { value: [{}] });
  document.dispatchEvent(partialTouchEnd);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.hidden).toBe(true);
  camera.cameraMoveStart?.();
  document.dispatchEvent(new TouchEvent('touchend'));
  camera.cameraMoveEnd?.();
  expect(tooltip.hidden).toBe(true);
  viewer.scene.canvas.dispatchEvent(new Event('touchstart', { bubbles: true }));
  document.dispatchEvent(new TouchEvent('touchcancel'));
  expect(tooltip.hidden).toBe(true);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.hidden).toBe(false);
  tooltip.dispatchEvent(new Event('touchstart', { bubbles: true }));
  expect(tooltip.hidden).toBe(true);
  document.dispatchEvent(new TouchEvent('touchend'));
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  camera.pick.mockReturnValueOnce({ id: { id: 'unknown' } });
  mapEvents.move?.({ endPosition: { x: 2, y: 2 } } as never);
  expect(tooltip.hidden).toBe(true);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  map.setBuildings([second], second.id, [second]);
  expect(tooltip.hidden).toBe(true);
  map.setBuildings(buildings, first.id, buildings);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  map.setLocationPicker(vi.fn());
  expect(tooltip.hidden).toBe(true);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.hidden).toBe(true);
  map.destroy();
  expect(container.querySelector('.building-map-tooltip')).toBeNull();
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

it('updates existing markers without replacing unchanged Cesium entities', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  const buildings = [first, second];
  map.setBuildings(buildings, null, buildings);
  const firstEntity = camera.markers.mock.results[0]!.value;
  const secondEntity = camera.markers.mock.results[1]!.value;
  const originalImage = firstEntity.billboard.image;

  map.setBuildings(buildings.map(building => ({ ...building })), null, buildings);
  expect(camera.markers).toHaveBeenCalledTimes(2);
  expect(camera.removeEntity).not.toHaveBeenCalled();

  const moved = { ...first, latitude: 1, floorCount: 4 };
  map.setBuildings([moved, second], null, [moved, second]);
  expect(camera.markers).toHaveBeenCalledTimes(2);
  expect(camera.removeEntity).not.toHaveBeenCalled();
  expect(firstEntity).toMatchObject({ position: { value: { longitude: 0, latitude: 1 } } });
  expect(firstEntity.billboard.image).not.toBe(originalImage);
  expect(camera.markers.mock.results[1]!.value).toBe(secondEntity);

  map.setLocationPreview({ latitude: 3, longitude: 4 });
  const previewEntity = camera.markers.mock.results[2]!.value;
  const withoutLocation = { ...second, latitude: null, longitude: null };
  map.setBuildings([moved, withoutLocation], null, [moved, withoutLocation]);
  expect(camera.removeEntity).toHaveBeenCalledTimes(1);
  expect(camera.removeEntity).toHaveBeenCalledWith(secondEntity);
  expect(camera.removeEntity).not.toHaveBeenCalledWith(previewEntity);

  map.setBuildings([moved, second], null, [moved, second]);
  expect(camera.markers).toHaveBeenCalledTimes(4);
  expect(camera.markers.mock.results[3]!.value.id).toBe(second.id);
  map.destroy();
});

it('refreshes a reused marker name shown in its tooltip', () => {
  const container = document.createElement('div');
  const map = createBuildingMap(container, 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([first], null, [first]);
  const tooltip = container.querySelector('.building-map-tooltip') as HTMLElement;

  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.textContent).toBe(first.name);

  const renamed = { ...first, name: 'Updated building name' };
  map.setBuildings([renamed], null, [renamed]);
  mapEvents.move?.({ endPosition: { x: 10, y: 20 } } as never);
  expect(tooltip.textContent).toBe(renamed.name);
  expect(camera.markers).toHaveBeenCalledOnce();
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

it('uses high-resolution marker images and moves the highlight when selection changes', () => {
  const buildings = [{ ...first, floorCount: 4 }, { ...second, floorCount: 1 }];
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  const readMarkers = () => camera.markers.mock.calls.slice(-2).map(([entity]) => ({
    billboard: entity.billboard,
    svg: new DOMParser().parseFromString(
      decodeURIComponent(entity.billboard.image.split(',')[1]), 'image/svg+xml'
    )
  }));

  map.setBuildings(buildings, first.id, buildings);
  const initial = readMarkers();
  for (const { billboard, svg } of initial) {
    expect(billboard.scale).toBeCloseTo(1 / 3);
    expect(billboard.width * billboard.scale).toBe(64);
    expect(Number(svg.documentElement.getAttribute('width'))).toBe(billboard.width);
    expect(Number(svg.documentElement.getAttribute('height'))).toBe(billboard.height);
    expect(billboard.height).toBeLessThanOrEqual(512);
  }
  expect(initial[0].svg.querySelector('[data-selection-outline]')).not.toBeNull();
  expect(initial[1].svg.querySelector('[data-selection-outline]')).toBeNull();

  map.setBuildings(buildings, second.id, buildings);
  const updated = readMarkers();
  expect(updated[0].svg.querySelector('[data-selection-outline]')).toBeNull();
  expect(updated[1].svg.querySelector('[data-selection-outline]')).not.toBeNull();
  map.destroy();
});

it('renders the selected building as a pitched-perspective building with a light roof, side windows and entrance', () => {
  const building = { ...first, floorCount: 4 };
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  map.setBuildings([building], building.id, [building]);
  const marker = camera.markers.mock.calls.at(-1)![0].billboard;
  const svg = new DOMParser().parseFromString(decodeURIComponent(marker.image.split(',')[1]), 'image/svg+xml');
  const front = svg.querySelector('[data-face="front"]');
  const topEdge = /^M(\d+) (\d+)L(\d+) (\d+)L/.exec(front?.getAttribute('d') ?? '');
  expect(topEdge).not.toBeNull();
  expect(Number(topEdge?.[4])).toBeGreaterThan(Number(topEdge?.[2]));
  const skew = /skewY\(([\d.]+)\)/.exec(svg.querySelector('[data-floor] g')?.getAttribute('transform') ?? '');
  expect(skew).not.toBeNull();
  expect(Math.tan(Number(skew?.[1]) * Math.PI / 180)).toBeCloseTo(
    (Number(topEdge?.[4]) - Number(topEdge?.[2])) / (Number(topEdge?.[3]) - Number(topEdge?.[1])), 2
  );
  expect(svg.querySelector('[data-face="roof"]')?.getAttribute('fill')).toBe('#edf4ff');
  expect(svg.querySelectorAll('[data-side-window]')).toHaveLength(4);
  const sideWindow = /^M(\d+) (\d+)/.exec(svg.querySelector('[data-side-window]')?.getAttribute('d') ?? '');
  expect(sideWindow).not.toBeNull();
  expect(Number(sideWindow?.[2])).toBeGreaterThan(23 - (Number(sideWindow?.[1]) - 38) * 11 / 18);
  expect(svg.querySelector('[data-entrance]')).not.toBeNull();
  map.setBuildings([building], null, [building]);
  const unselected = new DOMParser().parseFromString(
    decodeURIComponent(camera.markers.mock.calls.at(-1)![0].billboard.image.split(',')[1]), 'image/svg+xml'
  );
  expect(unselected.querySelector('[data-face="front"]')?.getAttribute('fill'))
    .not.toBe(front?.getAttribute('fill'));
  expect(unselected.querySelector('[data-floor] g')?.getAttribute('fill'))
    .not.toBe(svg.querySelector('[data-floor] g')?.getAttribute('fill'));
  map.destroy();
});

it('draws one visible storey per active floor and keeps a lone unselected building close', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  for (const floorCount of [1, 4, 10]) {
    map.setBuildings([{ ...first, floorCount }], null, [{ ...first, floorCount }]);
    const marker = camera.markers.mock.calls.at(-1)![0].billboard;
    const svg = new DOMParser().parseFromString(decodeURIComponent(marker.image.split(',')[1]), 'image/svg+xml');
    expect(svg.querySelector('parsererror')).toBeNull();
    expect(svg.querySelectorAll('[data-floor]')).toHaveLength(floorCount);
    expect(svg.querySelector('radialGradient#ground-shadow')).not.toBeNull();
    expect(svg.querySelector('[data-marker-halo]')?.getAttribute('stroke')).toBe('#fff');
    expect(svg.querySelectorAll('path[stroke-linejoin="round"]')).toHaveLength(4);
    expect(svg.querySelectorAll('[data-side-window]')).toHaveLength(floorCount);
    expect(svg.querySelectorAll('[data-floor] rect')).toHaveLength(floorCount * 3);
    expect(marker.width * marker.scale).toBeGreaterThanOrEqual(44);
    expect(marker.height * marker.scale).toBeGreaterThanOrEqual(44);
    expect(marker.height).toBeLessThanOrEqual(512);
  }
  expect(camera.setView).toHaveBeenCalledOnce();
  expect(camera.setView).toHaveBeenCalledWith({ destination: { longitude: 0, latitude: 0, height: 450 } });
  map.destroy();
});

it('uses provider tile dimensions and zoom limits and renders at device resolution', () => {
  const layer = { tileUrl: 'https://tiles.example/{z}/{x}/{y}', tileSize: 512, maximumLevel: 20,
    attributionText: 'Example', attributionUrl: 'https://tiles.example/credits' };
  const map = createBuildingMap(document.createElement('div'), layer.tileUrl, vi.fn(), vi.fn(), undefined, layer);
  expect(camera.imagery).toHaveBeenLastCalledWith({
    url: layer.tileUrl, maximumLevel: 20, tileWidth: 512, tileHeight: 512
  });
  expect(camera.viewer.mock.calls[0][0].useBrowserRecommendedResolution).toBe(false);
  map.destroy();
});

it('never represents an unknown or invalid floor count as a real floor', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  for (const floorCount of [undefined, 0, 11, 1.5, Number.POSITIVE_INFINITY]) {
    map.setBuildings([{ ...first, floorCount }], first.id, [{ ...first, floorCount }]);
    const marker = camera.markers.mock.calls.at(-1)![0].billboard;
    const svg = new DOMParser().parseFromString(decodeURIComponent(marker.image.split(',')[1]), 'image/svg+xml');
    expect(svg.querySelectorAll('[data-floor]')).toHaveLength(0);
    expect(svg.querySelector('text')?.textContent).toBe('?');
  }
  map.destroy();
});

it('uses map clicks for location picking only while the picker is active', () => {
  const onSelection = vi.fn();
  const onLocationPick = vi.fn();
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', onSelection, vi.fn());
  map.setBuildings([first], first.id, [first]);

  mapEvents.click?.({ position: {} } as never);
  expect(onSelection).toHaveBeenCalledWith(first.id);

  onSelection.mockClear();
  map.setLocationPicker(onLocationPick);
  mapEvents.click?.({ position: {} } as never);
  expect(onLocationPick).toHaveBeenCalledWith({
    latitude: 0.9036 * 180 / Math.PI,
    longitude: -0.1466 * 180 / Math.PI
  });
  expect(onSelection).not.toHaveBeenCalled();
  expect(camera.pickEllipsoid).toHaveBeenCalledOnce();
  expect(camera.pick).toHaveBeenCalledOnce();

  map.setLocationPicker(null);
  mapEvents.click?.({ position: {} } as never);
  expect(onSelection).toHaveBeenCalledWith(first.id);
  map.destroy();
});

it.each([
  ['a click with no ellipsoid intersection', () => camera.pickEllipsoid.mockReturnValueOnce(null)],
  ['coordinates outside the valid range', () => camera.fromCartesian.mockReturnValueOnce({
    longitude: Number.POSITIVE_INFINITY, latitude: 0
  })]
])('keeps location picking active after %s', (_description, makeClickInvalid) => {
  const onSelection = vi.fn();
  const onLocationPick = vi.fn();
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', onSelection, vi.fn());
  map.setBuildings([first], first.id, [first]);
  map.setLocationPicker(onLocationPick);

  makeClickInvalid();
  mapEvents.click?.({ position: {} } as never);
  expect(onLocationPick).not.toHaveBeenCalled();
  expect(onSelection).not.toHaveBeenCalled();

  mapEvents.click?.({ position: {} } as never);
  expect(onLocationPick).toHaveBeenCalledOnce();
  expect(onSelection).not.toHaveBeenCalled();
  map.destroy();
});

it('shows and clears the picked-location preview marker', () => {
  const map = createBuildingMap(document.createElement('div'), 'https://tiles.example/{z}/{x}/{y}', vi.fn(), vi.fn());
  const location = { latitude: 51.8, longitude: -8.4 };
  map.setLocationPreview(location);
  expect(camera.markers).toHaveBeenCalledWith(expect.objectContaining({
    id: 'building-location-preview',
    position: { longitude: -8.4, latitude: 51.8 },
    billboard: expect.objectContaining({ width: 36, height: 44 })
  }));
  const preview = camera.markers.mock.results[0]?.value;
  map.setLocationPreview(null);
  expect(camera.removeEntity).toHaveBeenCalledWith(preview);
  map.destroy();
});
