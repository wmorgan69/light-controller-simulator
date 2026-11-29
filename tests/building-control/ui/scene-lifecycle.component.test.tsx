import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import * as THREE from 'three';
import type { Mock } from 'vitest';
import type { BuildingDesignDto, ControllerDto } from '../../../src/building-control/ui/frontend/shared/simulator-model.js';

type MockRenderer = {
  domElement: HTMLCanvasElement;
  setPixelRatio: Mock<(ratio: number) => void>;
  setSize: Mock<(width: number, height: number, updateStyle?: boolean) => void>;
  render: Mock<(scene: THREE.Scene, camera: THREE.Camera) => void>;
  dispose: Mock<() => void>;
};
type MockControls = {
  target: THREE.Vector3;
  addEventListener: Mock<(event: string, listener: (...args: unknown[]) => void) => void>;
  update: Mock<() => void>;
  dispose: Mock<() => void>;
};
type MockObserver = {
  callback: ResizeObserverCallback;
  observe: Mock<(target: Element) => void>;
  disconnect: Mock<() => void>;
};
type MockData = {
  renderers: MockRenderer[];
  controls: MockControls[];
  observers: MockObserver[];
  frames: FrameRequestCallback[];
  failInit: boolean;
};

const mocks = vi.hoisted<MockData>(() => ({ renderers: [], controls: [], observers: [], frames: [], failInit: false }));
const originalGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');
const originalGetBoundingClientRect = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getBoundingClientRect');
vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof THREE>();
  return {
    ...actual,
    WebGLRenderer: class {
      domElement: HTMLCanvasElement;
      setPixelRatio: MockRenderer['setPixelRatio'];
      setSize: MockRenderer['setSize'];
      render: MockRenderer['render'];
      dispose: MockRenderer['dispose'];

      constructor({ canvas }: { canvas: HTMLCanvasElement }) {
        if (mocks.failInit) throw new Error('WebGL unavailable');
        this.domElement = canvas;
        this.setPixelRatio = vi.fn((_ratio: number) => {});
        this.setSize = vi.fn((_width: number, _height: number, _updateStyle?: boolean) => {});
        this.render = vi.fn((_scene: THREE.Scene, _camera: THREE.Camera) => {});
        this.dispose = vi.fn(() => {});
        mocks.renderers.push(this);
      }
    }
  };
});
vi.mock('three/addons/controls/OrbitControls.js', async () => {
  const { Vector3 } = await import('three');
  return {
    OrbitControls: class {
      target: THREE.Vector3;
      addEventListener: MockControls['addEventListener'];
      update: MockControls['update'];
      dispose: MockControls['dispose'];

      constructor() {
        this.target = new Vector3();
        this.addEventListener = vi.fn((_event: string, _listener: (...args: unknown[]) => void) => {});
        this.update = vi.fn(() => {});
        this.dispose = vi.fn(() => {});
        mocks.controls.push(this);
      }
    }
  };
});
import { SceneCanvas } from '../../../src/building-control/ui/frontend/scene/SceneCanvas';
import { materializeLegacyAccess } from '../../../src/building-control/ui/frontend/shared/building-editor-access';

const controller: ControllerDto = {
  id: 'controller-floor-1', floor: 1, status: 'Healthy', lastSeen: '', faults: [], revision: 1,
  rooms: [{
    id: 'floor-1-office-a', name: 'Office', controllerId: 'controller-floor-1', sensorId: 'sensor-1',
    sensorTriggered: true, presence: true, lightStrips: [
      { id: 'light-1', roomId: 'floor-1-office-a', isOn: true, isFaulted: false }
    ]
  }]
};
const sensorFault = (targetId: string) => ({
  id: `sensor-${targetId}`, scope: 'sensor', targetId, description: 'Sensor fault'
});
const lightFault = (targetId: string) => ({
  id: `light-${targetId}`, scope: 'light', targetId, description: 'Light fault'
});
const props = () => ({
  controllers: [controller], design: null, floor: 1, selectedRoomId: 'floor-1-office-a', wiring: true,
  onSelect: vi.fn(), onError: vi.fn(), onReady: vi.fn(), onRendererError: vi.fn(),
  onRendererReady: vi.fn(), cameraResetVersion: 0
});

function requiredValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Expected value to exist');
  return value;
}

function renderedScene(): THREE.Scene {
  const renderer = requiredValue(mocks.renderers[0]);
  return requiredValue(renderer.render.mock.calls[0])[0];
}

function renderNextFrame(): void {
  requiredValue(mocks.frames.shift())(0);
}

function colorOf(object: THREE.Mesh | THREE.Line): THREE.Color {
  const material = Array.isArray(object.material) ? requiredValue(object.material[0]) : object.material;
  if (!('color' in material) || !(material.color instanceof THREE.Color))
    throw new Error('Expected a colored scene material');
  return material.color;
}

beforeEach(() => {
  mocks.renderers = []; mocks.controls = []; mocks.observers = []; mocks.frames = []; mocks.failInit = false;
  vi.stubGlobal('ResizeObserver', class {
    callback: ResizeObserverCallback;
    observe: Mock<(target: Element) => void>;
    disconnect: Mock<() => void>;

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      this.observe = vi.fn((_target: Element) => {});
      this.disconnect = vi.fn(() => {});
      mocks.observers.push(this);
    }
  });
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { mocks.frames.push(callback); return mocks.frames.length; }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      fillStyle: '', font: '', textAlign: 'center', textBaseline: 'middle',
      fillRect() {}, fillText() {}
    })
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600, x: 0, y: 0,
      toJSON: () => ({})
    })
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalGetContext) Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalGetContext);
  if (originalGetBoundingClientRect) Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', originalGetBoundingClientRect);
});

it('widens light rays downward from the fixture rather than converging toward the floor', () => {
  render(<SceneCanvas {...props()} />);
  const scene = renderedScene();
  scene.updateMatrixWorld(true);
  const lights: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'light') lights.push(object);
  });
  expect(lights).toHaveLength(1);
  const light = lights[0];
  const rays = requiredValue(light.children.find((child): child is THREE.Mesh =>
    child instanceof THREE.Mesh && child.geometry instanceof THREE.ConeGeometry));
  const origin = light.getWorldPosition(new THREE.Vector3());
  const positions = rays.geometry.getAttribute('position');
  const vertices = Array.from({ length: positions.count }, (_, index) =>
    new THREE.Vector3().fromBufferAttribute(positions, index).applyMatrix4(rays.matrixWorld));
  const top = Math.max(...vertices.map(vertex => vertex.y));
  const bottom = Math.min(...vertices.map(vertex => vertex.y));
  expect(top).toBeCloseTo(origin.y - 0.01);
  expect(bottom).toBeCloseTo(origin.y - 1.09);
  for (const vertex of vertices) {
    const radius = Math.hypot(vertex.x - origin.x, vertex.z - origin.z);
    if (Math.abs(vertex.y - top) < 1e-6) expect(radius).toBeLessThan(1e-6);
    if (Math.abs(vertex.y - bottom) < 1e-6) expect(radius).toBeCloseTo(0.7);
  }
});

it.each([[10, 8], [20, 20]])('renders revision-one design geometry at %s by %s without mutating it', (width, depth) => {
  const callbacks = props();
  const design: BuildingDesignDto = { revision: 1, width, depth, floors: [{
    id: 'floor-1', number: 1, controllerId: controller.id, controllerX: 1, controllerZ: 1,
    rooms: [{
      id: controller.rooms[0].id, name: 'Office', x: 1, z: 1, width: 3, depth: 2,
      sensor: { id: 'sensor-1', x: 2, z: 2, controllerId: controller.id },
      doors: [], lights: []
    }], walkways: null, stairs: null
  }] };
  const original = structuredClone(design);
  render(<SceneCanvas {...callbacks} design={design} />);
  const scene = renderedScene();
  const sensors: THREE.Mesh[] = [];
  const slabs: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'sensor') sensors.push(object);
    if (object instanceof THREE.Mesh && object.geometry instanceof THREE.BoxGeometry && object.userData.selection?.type === 'floor' &&
        object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.height === 0.18) slabs.push(object);
  });
  expect(callbacks.onError).not.toHaveBeenCalled();
  expect(sensors[0].position.x).toBe(2 - width / 2);
  expect(sensors[0].position.z).toBe(2 - depth / 2);
  expect(slabs.some(slab => slab.geometry instanceof THREE.BoxGeometry && slab.geometry.parameters.width === width &&
    slab.geometry.parameters.depth === depth)).toBe(true);
  expect(design).toEqual(original);
});

it('keeps decorative pillars in place when legacy access is saved', () => {
  const design: BuildingDesignDto = { revision: 1, width: 10, depth: 8, floors: [{
    id: 'floor-1', number: 1, controllerId: controller.id, controllerX: 0.5, controllerZ: 0.5,
    rooms: [], walkways: null, stairs: null
  }] };
  const callbacks = { ...props(), controllers: [{ ...controller, rooms: [] }], floor: null, design };
  const { rerender } = render(<SceneCanvas {...callbacks} />);
  const scene = renderedScene();
  const pillarPositions = () => {
    const positions: number[][] = [];
    scene.traverse(object => {
      if (object instanceof THREE.Mesh && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.width === 0.12 &&
          object.geometry.parameters.depth === 0.12) positions.push(object.position.toArray());
    });
    return positions;
  };
  const before = pillarPositions();
  expect(before).toHaveLength(4);
  const saved = structuredClone(design);
  let id = 0;
  materializeLegacyAccess(saved, prefix => `${prefix}-${++id}`);
  saved.revision = 2;
  rerender(<SceneCanvas {...callbacks} design={saved} />);
  expect(pillarPositions()).toEqual(before);
});

it('builds a scene, renders it, and disposes resources on unmount', () => {
  const callbacks = props();
  const { unmount } = render(<SceneCanvas {...callbacks} />);
  expect(callbacks.onError).not.toHaveBeenCalled();
  expect(callbacks.onReady).toHaveBeenCalledOnce();
  expect(mocks.renderers[0].setSize).toHaveBeenCalledWith(800, 600, false);
  act(renderNextFrame);
  expect(callbacks.onRendererReady).toHaveBeenCalledOnce();
  const scene = requiredValue(requiredValue(mocks.renderers[0]).render.mock.calls.at(-1))[0];
  const geometries: THREE.BufferGeometry[] = [];
  scene.traverse(object => { if ((object instanceof THREE.Mesh || object instanceof THREE.Line) && object.geometry) geometries.push(object.geometry); });
  expect(geometries.length).toBeGreaterThan(0);
  const disposed = vi.fn();
  geometries[0].addEventListener('dispose', disposed);
  unmount();
  expect(disposed).toHaveBeenCalledOnce();
  expect(mocks.renderers[0].dispose).toHaveBeenCalledOnce();
  expect(mocks.controls[0].dispose).toHaveBeenCalledOnce();
  expect(mocks.observers[0].disconnect).toHaveBeenCalledOnce();
});

it('marks only a faulted sensor route as dashed and restores it when the fault clears', () => {
  const callbacks = props();
  const otherRoom = { ...controller.rooms[0], id: 'floor-1-office-b', sensorId: 'sensor-2', lightStrips: [] };
  const faulted = {
    ...controller, rooms: [...controller.rooms, otherRoom],
    faults: [sensorFault('sensor-1')]
  };
  const { rerender } = render(<SceneCanvas {...callbacks} controllers={[faulted]} />);
  const scene = renderedScene();
  const routes = () => {
    const lines: THREE.Line[] = [];
    scene.traverse(object => {
      if (object instanceof THREE.Line && !(object instanceof THREE.LineSegments)) lines.push(object);
    });
    return lines;
  };
  const dashed = routes().filter(line => line.material instanceof THREE.LineDashedMaterial);
  expect(dashed).toHaveLength(1);
  expect(colorOf(requiredValue(dashed[0])).getHexString()).toBe('ef4444');
  expect(dashed[0].geometry.getAttribute('lineDistance')).toBeTruthy();
  const healthy = routes().filter(line => colorOf(line).getHexString() === '38bdf8');
  expect(healthy).toHaveLength(1);
  const faultPoints = requiredValue(dashed[0]).geometry.getAttribute('position');
  const healthyPoints = requiredValue(healthy[0]).geometry.getAttribute('position');
  expect(faultPoints.getX(2)).not.toBe(healthyPoints.getX(2));
  expect(faultPoints.getZ(2)).not.toBe(healthyPoints.getZ(2));
  expect(faultPoints.getY(3)).not.toBe(healthyPoints.getY(3));
  for (const points of [faultPoints, healthyPoints]) {
    for (let index = 1; index < points.count; index++) {
      const differences = [points.getX, points.getY, points.getZ]
        .filter(get => get.call(points, index) !== get.call(points, index - 1));
      expect(differences).toHaveLength(1);
    }
  }
  expect(routes().filter(line => colorOf(line).getHexString() === 'fbbf24')).toHaveLength(1);
  rerender(<SceneCanvas {...callbacks} controllers={[{ ...faulted, faults: [] }]} />);
  expect(routes().filter(line => line.material instanceof THREE.LineDashedMaterial)).toHaveLength(0);
  expect(routes().filter(line => colorOf(line).getHexString() === '38bdf8')).toHaveLength(2);
  rerender(<SceneCanvas {...callbacks} controllers={[{ ...faulted, faults: [lightFault('light-1')] }]} />);
  expect(routes().filter(line => line.material instanceof THREE.LineDashedMaterial)).toHaveLength(0);
});

it('uses outlines for room selection without changing the sensor or wall state colors', () => {
  const callbacks = props();
  const { rerender } = render(<SceneCanvas {...callbacks} />);
  const scene = renderedScene();
  const selectedWalls: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'room' &&
        object.children.some(child => child instanceof THREE.LineSegments)) selectedWalls.push(object);
  });
  expect(selectedWalls.length).toBeGreaterThan(0);
  const selectedColor = colorOf(requiredValue(selectedWalls[0])).getHexString();
  const sensors: THREE.Mesh[] = [];
  scene.traverse(object => { if (object instanceof THREE.Mesh && object.userData.selection?.type === 'sensor') sensors.push(object); });
  const sensorColor = colorOf(requiredValue(sensors[0])).getHexString();
  rerender(<SceneCanvas {...callbacks} controllers={[{
    ...controller, faults: [sensorFault('sensor-1')]
  }]} />);
  const faultedSensor: THREE.Mesh[] = [];
  scene.traverse(object => { if (object instanceof THREE.Mesh && object.userData.selection?.type === 'sensor') faultedSensor.push(object); });
  expect(colorOf(requiredValue(faultedSensor[0])).getHexString()).toBe('ef4444');
  const faultedOutlinedWalls: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'room' &&
        object.children.some(child => child instanceof THREE.LineSegments)) faultedOutlinedWalls.push(object);
  });
  expect(faultedOutlinedWalls.length).toBeGreaterThan(0);
  expect(colorOf(requiredValue(faultedOutlinedWalls[0])).getHexString()).toBe(selectedColor);
  rerender(<SceneCanvas {...callbacks} selectedRoomId={null} />);
  const walls: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'room' &&
        object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.height > 0.1) walls.push(object);
  });
  expect(colorOf(requiredValue(walls[0])).getHexString()).toBe(selectedColor);
  expect(walls.every(wall => !wall.children.some(child => child instanceof THREE.LineSegments))).toBe(true);
  const unselectedSensor: THREE.Mesh[] = [];
  scene.traverse(object => { if (object instanceof THREE.Mesh && object.userData.selection?.type === 'sensor') unselectedSensor.push(object); });
  expect(colorOf(requiredValue(unselectedSensor[0])).getHexString()).toBe(sensorColor);
});

it('separates coincident sensors in adjacent edited rooms without changing their design positions', () => {
  const callbacks = props();
  const rooms = [
    { ...controller.rooms[0], id: 'room-a', sensorId: 'sensor-a', lightStrips: [] },
    { ...controller.rooms[0], id: 'room-b', sensorId: 'sensor-b', lightStrips: [] }
  ];
  const designRooms = rooms.map((room, index) => ({
    id: room.id, name: room.name, x: index * 5, z: 0, width: 5, depth: 5,
    sensor: { id: room.sensorId, x: 5, z: 2.5, controllerId: controller.id },
    doors: [], lights: []
  }));
  const design: BuildingDesignDto = { revision: 2, width: 10, depth: 10, floors: [{
    id: 'floor-1', number: 1, controllerId: controller.id, controllerX: 0, controllerZ: 0, rooms: designRooms
  }] };
  render(<SceneCanvas {...callbacks} controllers={[{
    ...controller, rooms, faults: [sensorFault('sensor-a')]
  }]} design={design} selectedRoomId="room-a" />);
  const scene = renderedScene();
  const sensors: THREE.Mesh[] = [];
  scene.traverse(object => { if (object instanceof THREE.Mesh && object.userData.selection?.type === 'sensor') sensors.push(object); });
  expect(sensors).toHaveLength(2);
  expect(requiredValue(sensors[0]).position.distanceTo(requiredValue(sensors[1]).position)).toBeGreaterThan(0.3);
  expect(designRooms.map(room => room.sensor.x)).toEqual([5, 5]);
  const routes: THREE.Line[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Line && !(object instanceof THREE.LineSegments)) routes.push(object);
  });
  for (const sensor of sensors) {
    expect(routes.some(line => {
      const positions = line.geometry.getAttribute('position');
      const end = positions.count - 1;
      return Math.abs(positions.getX(end) - sensor.position.x) < 0.00001 &&
        Math.abs(positions.getZ(end) - sensor.position.z) < 0.00001;
    })).toBe(true);
  }
});

it('keeps a separated sensor visible when it would overlap a light', () => {
  const callbacks = props();
  const rooms = [
    { ...controller.rooms[0], id: 'room-a', sensorId: 'sensor-a' },
    { ...controller.rooms[0], id: 'room-b', sensorId: 'sensor-b', lightStrips: [] }
  ];
  const designRooms = rooms.map((room, index) => ({
    id: room.id, name: room.name, x: index * 5, z: 0, width: 5, depth: 5,
    sensor: { id: room.sensorId, x: 5, z: 2.5, controllerId: controller.id },
    doors: [], lights: index === 0 ? [{ id: 'light-1', x: 4.5, z: 2.5, controllerId: controller.id }] : []
  }));
  const design: BuildingDesignDto = { revision: 2, width: 10, depth: 10, floors: [{
    id: 'floor-1', number: 1, controllerId: controller.id, controllerX: 0, controllerZ: 0, rooms: designRooms
  }] };
  render(<SceneCanvas {...callbacks} controllers={[{
    ...controller, rooms, faults: [sensorFault('sensor-a')]
  }]} design={design} selectedRoomId="room-a" />);
  const scene = renderedScene();
  const objects: THREE.Mesh[] = [];
  scene.traverse(object => { if (object instanceof THREE.Mesh && object.userData.selection?.roomId === 'room-a') objects.push(object); });
  const sensor = requiredValue(objects.find(object => object.userData.selection.type === 'sensor'));
  const light = requiredValue(objects.find(object => object.userData.selection.type === 'light'));
  act(() => { for (let frame = 0; frame < 74; frame++) renderNextFrame(); });
  expect(sensor.scale.y).toBeGreaterThan(1.15);
  expect(sensor.position.y - 0.15 * sensor.scale.y).toBeGreaterThan(light.position.y + 0.045);
  const routes: THREE.Line[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Line && !(object instanceof THREE.LineSegments)) routes.push(object);
  });
  const sensorRoute = requiredValue(routes.find(line => colorOf(line).getHexString() === 'ef4444' &&
    Math.abs(line.geometry.getAttribute('position').getX(line.geometry.getAttribute('position').count - 1) - sensor.position.x) < 0.00001));
  const points = sensorRoute.geometry.getAttribute('position');
  expect(points.getY(points.count - 1)).toBeCloseTo(sensor.position.y + 0.15);
});

it('renders placeable access across adjacent floors and switches incoming and outgoing flights', () => {
  const callbacks = props();
  const lowerController = { ...controller, rooms: [] };
  const upperController = { ...controller, id: 'controller-floor-2', floor: 2, rooms: [] };
  const lowerFloor: BuildingDesignDto['floors'][number] = {
    id: 'floor-1', number: 1, controllerId: lowerController.id, controllerX: 0, controllerZ: 0, rooms: [],
    walkways: [{ id: 'walkway-1', x: 1, z: 2, width: 3, depth: 1 }],
    stairs: [{ id: 'stair-1', x: 2, z: 3, width: 2, depth: 4, direction: 'east' }]
  };
  const upperFloor: BuildingDesignDto['floors'][number] = {
    id: 'floor-2', number: 2, controllerId: upperController.id, controllerX: 0, controllerZ: 0, rooms: [],
    walkways: [], stairs: []
  };
  const design: BuildingDesignDto = { revision: 2, width: 12, depth: 10, floors: [upperFloor, lowerFloor] };
  const controllers = [lowerController, upperController];
  const { rerender } = render(<SceneCanvas {...callbacks} controllers={controllers} design={design} floor={null} />);
  const scene = renderedScene();
  const accessObjects = () => {
    const objects: THREE.Object3D[] = [];
    scene.traverse(object => { if (object.userData.walkwayId || object.userData.stairId) objects.push(object); });
    return objects;
  };
  const stairTreads = () => accessObjects().filter((object): object is THREE.Mesh =>
    object instanceof THREE.Mesh && object.userData.stairId === 'stair-1');
  const walkways = () => accessObjects().filter(object => object.userData.walkwayId === 'walkway-1');

  expect(callbacks.onError).not.toHaveBeenCalled();
  expect(walkways()).toHaveLength(1);
  expect(walkways()[0].position.toArray()).toEqual([-3.5, 0, -2.5]);
  expect(stairTreads()).toHaveLength(18);
  expect(new THREE.Box3().setFromObject(requiredValue(requiredValue(stairTreads()[0]).parent)).max.y).toBeCloseTo(2.45);

  scene.updateMatrixWorld(true);
  const upperSlabs: THREE.Box3[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'floor' &&
        object.userData.selection.floor === 2 && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.height === 0.18) {
      upperSlabs.push(new THREE.Box3().setFromObject(object));
    }
  });
  const contains = (box: THREE.Box3, x: number, z: number) => box.min.x < x && box.max.x > x && box.min.z < z && box.max.z > z;
  expect(upperSlabs.some(box => contains(box, -3, 0))).toBe(false);
  expect(upperSlabs.some(box => contains(box, 0, 0))).toBe(true);

  rerender(<SceneCanvas {...callbacks} controllers={controllers} design={design} floor={1} />);
  expect(stairTreads()).toHaveLength(10);
  expect(stairTreads()[0].userData.treadIndex).toBe(0);

  rerender(<SceneCanvas {...callbacks} controllers={controllers} design={design} floor={2} />);
  expect(stairTreads()).toHaveLength(10);
  expect(stairTreads()[0].userData.treadIndex).toBe(8);
  expect(Math.max(...stairTreads().map(tread => new THREE.Box3().setFromObject(tread).max.y))).toBeCloseTo(2.45);
});

it('preserves generated access for null arrays and replaces it with explicit empty arrays', () => {
  const callbacks = props();
  const lowerController = { ...controller, rooms: [] };
  const upperController = { ...controller, id: 'controller-floor-2', floor: 2, rooms: [] };
  const makeFloor = (number: number, itemController: ControllerDto, access: Partial<BuildingDesignDto['floors'][number]> = {}): BuildingDesignDto['floors'][number] => ({
    id: `floor-${number}`, number, controllerId: itemController.id, controllerX: 0, controllerZ: 0,
    rooms: [], ...access
  });
  const controllers = [lowerController, upperController];
  const legacyDesign: BuildingDesignDto = {
    revision: 2, width: 12, depth: 10,
    floors: [
      makeFloor(1, lowerController, { walkways: null, stairs: null }),
      makeFloor(2, upperController)
    ]
  };
  const { rerender } = render(<SceneCanvas {...callbacks} controllers={controllers} design={legacyDesign} floor={null} />);
  const scene = renderedScene();
  const automaticWalkwaysAt = (y: number) => {
    const found: THREE.Mesh[] = [];
    scene.traverse(object => {
      if (object instanceof THREE.Mesh && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.height === 0.06 &&
          Math.abs(object.position.y - y) < 1e-8) found.push(object);
    });
    return found;
  };
  const legacyStairTreads = () => {
    const found: THREE.Mesh[] = [];
    scene.traverse(object => {
      if (object instanceof THREE.Mesh && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.depth === 0.8 &&
          Math.abs(object.geometry.parameters.width - 2.4 / 18) < 1e-8) found.push(object);
    });
    return found;
  };
  expect(automaticWalkwaysAt(0)).toHaveLength(5);
  expect(automaticWalkwaysAt(2.45)).toHaveLength(5);
  expect(legacyStairTreads()).toHaveLength(18);

  const replacedDesign: BuildingDesignDto = {
    ...legacyDesign,
    floors: [
      makeFloor(1, lowerController, { walkways: [], stairs: [] }),
      makeFloor(2, upperController, { walkways: [], stairs: [] })
    ]
  };
  rerender(<SceneCanvas {...callbacks} controllers={controllers} design={replacedDesign} floor={null} />);
  expect(automaticWalkwaysAt(0)).toHaveLength(0);
  expect(automaticWalkwaysAt(2.45)).toHaveLength(0);
  expect(legacyStairTreads()).toHaveLength(0);
  expect(accessObjectsFor(scene, 'stairId')).toHaveLength(0);
});

it('uses materialized access arrays on baseline designs without duplicating baseline geometry', () => {
  const callbacks = props();
  const lowerController = { ...controller, rooms: [] };
  const upperController = { ...controller, id: 'controller-floor-2', floor: 2, rooms: [] };
  const makeFloor = (number: number, itemController: ControllerDto, walkways: BuildingDesignDto['floors'][number]['walkways'], stairs: BuildingDesignDto['floors'][number]['stairs']): BuildingDesignDto['floors'][number] => ({
    id: `floor-${number}`, number, controllerId: itemController.id, controllerX: 0, controllerZ: 0,
    rooms: [], walkways, stairs
  });
  const design: BuildingDesignDto = {
    revision: 1, width: 20, depth: 20,
    floors: [
      makeFloor(2, upperController, [
        { id: 'upper-hall', x: 9.9, z: 8, width: 4.4, depth: 0.6 },
        { id: 'upper-landing', x: 13.42, z: 6.19, width: 0.8, depth: 1.81 }
      ], []),
      makeFloor(1, lowerController, [
        { id: 'lower-hall', x: 9.9, z: 8, width: 4.4, depth: 0.6 },
        { id: 'lower-landing', x: 10.18, z: 6.19, width: 0.8, depth: 1.81 }
      ], [{ id: 'stair-baseline', x: 11, z: 6.24, width: 2.4, depth: 0.8, direction: 'east' }])
    ]
  };
  render(<SceneCanvas {...callbacks} controllers={[lowerController, upperController]} design={design} floor={null} />);
  const scene = renderedScene();
  const objectsWith = (key: string) => accessObjectsFor(scene, key);
  expect(callbacks.onError).not.toHaveBeenCalled();
  expect(objectsWith('walkwayId').map(object => object.userData.walkwayId).sort()).toEqual([
    'lower-hall', 'lower-landing', 'upper-hall', 'upper-landing'
  ]);
  expect(objectsWith('stairId').filter(object => object instanceof THREE.Mesh)).toHaveLength(18);

  const accessSlabs: THREE.Box3[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.selection?.type === 'floor' &&
        object.userData.selection.floor === 2 && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.height === 0.18) {
      accessSlabs.push(new THREE.Box3().setFromObject(object));
    }
  });
  const contains = (box: THREE.Box3, x: number, z: number) => box.min.x < x && box.max.x > x && box.min.z < z && box.max.z > z;
  expect(accessSlabs.some(box => contains(box, 2, -3.3))).toBe(false);
  expect(accessSlabs.some(box => contains(box, 0, 0))).toBe(true);

  const baselineTreads: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && !object.userData.stairId && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.depth === 0.8 &&
        Math.abs(object.geometry.parameters.width - 2.4 / 18) < 1e-8) baselineTreads.push(object);
  });
  expect(baselineTreads).toHaveLength(0);
});

it('resolves walkway and stair nullability independently on mixed floors', () => {
  const callbacks = props();
  const controllers = [1, 2, 3].map(floor => ({
    ...controller, id: `controller-floor-${floor}`, floor, rooms: []
  }));
  const floors = controllers.map((item, index) => ({
    id: `floor-${item.floor}`, number: item.floor, controllerId: item.id,
    controllerX: 0, controllerZ: 0, rooms: [],
    walkways: index === 1 ? null : [],
    stairs: index === 0 ? null : []
  }));
  const design: BuildingDesignDto = { revision: 2, width: 12, depth: 10, floors };
  render(<SceneCanvas {...callbacks} controllers={controllers} design={design} floor={null} />);
  const scene = renderedScene();
  const walkwayMeshesAt = (y: number) => {
    const found: THREE.Mesh[] = [];
    scene.traverse(object => {
      if (object instanceof THREE.Mesh && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.height === 0.06 &&
          Math.abs(object.position.y - y) < 1e-8) found.push(object);
    });
    return found;
  };
  expect(walkwayMeshesAt(0)).toHaveLength(0);
  expect(walkwayMeshesAt(2.45)).toHaveLength(5);
  expect(walkwayMeshesAt(4.9)).toHaveLength(0);
  const legacyStairTreads: THREE.Mesh[] = [];
  scene.traverse(object => {
    if (object instanceof THREE.Mesh && object.userData.stairId && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.depth === 0.8 &&
        Math.abs(object.geometry.parameters.width - 2.4 / 18) < 1e-8) legacyStairTreads.push(object);
  });
  expect(legacyStairTreads).toHaveLength(18);
  expect(accessObjectsFor(scene, 'stairId').filter(object => object instanceof THREE.Mesh)).toHaveLength(18);
});

it('omits a placeable staircase when the adjacent floor has been removed', () => {
  const callbacks = props();
  const lowerController = { ...controller, rooms: [] };
  const upperController = { ...controller, id: 'controller-floor-2', floor: 2, rooms: [] };
  const design: BuildingDesignDto = {
    revision: 2, width: 12, depth: 10,
    floors: [{
      id: 'floor-1', number: 1, controllerId: lowerController.id, controllerX: 0, controllerZ: 0, rooms: [],
      walkways: [], stairs: [{ id: 'stair-1', x: 2, z: 3, width: 2, depth: 4, direction: 'east' }]
    }, {
      id: 'floor-2', number: 2, controllerId: upperController.id, controllerX: 0, controllerZ: 0, rooms: [],
      walkways: [], stairs: []
    }]
  };
  const { rerender } = render(<SceneCanvas {...callbacks} controllers={[lowerController, upperController]} design={design} floor={null} />);
  const scene = renderedScene();
  const stairTread = requiredValue(accessObjectsFor(scene, 'stairId').find((object): object is THREE.Mesh => object instanceof THREE.Mesh));
  const disposed = vi.fn();
  stairTread.geometry.addEventListener('dispose', disposed);
  const removedFloorDesign = { ...design, floors: [design.floors[0]] };
  rerender(<SceneCanvas {...callbacks} controllers={[lowerController]} design={removedFloorDesign} />);
  expect(disposed).toHaveBeenCalledOnce();
  expect(accessObjectsFor(scene, 'stairId')).toHaveLength(0);
});

it('preserves edited-design pillars when walkways are materialized or cleared', () => {
  const callbacks = props();
  const controllers = [1, 2].map(floor => ({
    ...controller, id: `controller-floor-${floor}`, floor, rooms: []
  }));
  const design: BuildingDesignDto = {
    revision: 2, width: 12, depth: 10,
    floors: controllers.map(item => ({
      id: `floor-${item.floor}`, number: item.floor, controllerId: item.id,
      controllerX: 0, controllerZ: 0, rooms: [], walkways: null, stairs: []
    }))
  };
  const { rerender } = render(<SceneCanvas {...callbacks} controllers={controllers} design={design} floor={null} />);
  const scene = renderedScene();
  const pillarPositions = () => {
    const positions: number[][] = [];
    scene.traverse(object => {
      if (object instanceof THREE.Mesh && object.geometry instanceof THREE.BoxGeometry && object.geometry.parameters.width === 0.12 &&
          object.geometry.parameters.depth === 0.12) positions.push(object.position.toArray());
    });
    return positions;
  };
  const original = pillarPositions();
  expect(original).toHaveLength(8);
  const materialized = {
    ...design,
    floors: design.floors.map(item => ({
      ...item, walkways: [{ id: `walkway-${item.number}`, x: 0, z: 0, width: 2, depth: 1 }]
    }))
  };
  rerender(<SceneCanvas {...callbacks} controllers={controllers} design={materialized} floor={null} />);
  expect(pillarPositions()).toEqual(original);
  const cleared = { ...design, floors: design.floors.map(item => ({ ...item, walkways: [] })) };
  rerender(<SceneCanvas {...callbacks} controllers={controllers} design={cleared} floor={null} />);
  expect(pillarPositions()).toEqual(original);
});

function accessObjectsFor(scene: THREE.Scene, key: string): THREE.Object3D[] {
  const objects: THREE.Object3D[] = [];
  scene.traverse(object => { if (object.userData[key]) objects.push(object); });
  return objects;
}

it('reports a mismatched design and recovers when the scene receives a valid snapshot', () => {
  const callbacks = props();
  const invalidDesign = { revision: 2, width: 20, depth: 20, floors: [] };
  const { rerender } = render(<SceneCanvas {...callbacks} design={invalidDesign} />);
  expect(callbacks.onError).toHaveBeenCalledOnce();
  expect(callbacks.onReady).not.toHaveBeenCalled();
  rerender(<SceneCanvas {...callbacks} design={null} />);
  expect(callbacks.onReady).toHaveBeenCalledOnce();
  act(renderNextFrame);
  expect(callbacks.onRendererReady).toHaveBeenCalledOnce();
});

it('reports renderer initialization and context loss without continuing animation', () => {
  mocks.failInit = true;
  const failed = props();
  const { unmount } = render(<SceneCanvas {...failed} />);
  expect(failed.onRendererError.mock.calls[0][0].message).toBe('WebGL unavailable');
  expect(failed.onReady).not.toHaveBeenCalled();
  unmount();

  mocks.failInit = false;
  const callbacks = props();
  render(<SceneCanvas {...callbacks} />);
  const event = new Event('webglcontextlost', { cancelable: true });
  act(() => screen.getByRole('img').dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  expect(callbacks.onRendererError).toHaveBeenCalledOnce();
  const calls = mocks.renderers[0].render.mock.calls.length;
  act(renderNextFrame);
  expect(mocks.renderers[0].render).toHaveBeenCalledTimes(calls);
});
