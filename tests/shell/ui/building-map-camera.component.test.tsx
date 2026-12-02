import { Camera, Cartesian3, GeographicProjection, MapMode2D, OrthographicOffCenterFrustum, Scene, SceneMode } from 'cesium';
import { expect, it } from 'vitest';
import { readMapCamera, restoreMapCamera } from '../../../src/shell/ui/frontend/building-map-cesium';

function createCamera(): Camera {
  const scene: Scene = Object.create(Scene.prototype);
  Object.defineProperties(scene, {
    drawingBufferWidth: { value: 800 },
    drawingBufferHeight: { value: 600 },
    mapProjection: { value: new GeographicProjection() },
    mode: { value: SceneMode.SCENE2D },
    mapMode2D: { value: MapMode2D.INFINITE_SCROLL }
  });
  const camera = new Camera(scene);
  Object.defineProperty(camera, 'frustum', { value: new OrthographicOffCenterFrustum({
    left: -1000, right: 1000, top: 750, bottom: -750, near: 1, far: 1e9
  }), writable: true });
  // Cesium sets this internal mode when attaching a camera to a real scene.
  Reflect.apply(Reflect.get(camera, 'update'), camera, [SceneMode.SCENE2D]);
  return camera;
}

it('round-trips an actual 2D Cesium camera position and zoom', () => {
  const camera = createCamera();
  camera.setView({ destination: Cartesian3.fromDegrees(-8.4, 51.8, 12000) });
  const view = readMapCamera(camera, 'selection', 'catalog');
  const resumed = createCamera();
  restoreMapCamera(resumed, view);
  const actual = resumed.positionCartographic;
  expect(actual.longitude).toBeCloseTo(view.longitude, 8);
  expect(actual.latitude).toBeCloseTo(view.latitude, 8);
  expect(actual.height).toBeCloseTo(view.height, 5);
});

it.each([[90, 180], [-90, -180]])('centers a real 2D camera at latitude %s and longitude %s', (latitude, longitude) => {
  const camera = createCamera();
  camera.setView({ destination: Cartesian3.fromDegrees(longitude, latitude, 12000) });
  expect(camera.positionCartographic.longitude).toBeCloseTo(longitude * Math.PI / 180, 8);
  expect(camera.positionCartographic.latitude).toBeCloseTo(latitude * Math.PI / 180, 8);
});
