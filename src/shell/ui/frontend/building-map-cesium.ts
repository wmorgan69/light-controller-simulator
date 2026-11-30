import {
  Cartesian2, Cartesian3, Color, ImageryLayer,
  Rectangle, ScreenSpaceEventHandler, ScreenSpaceEventType, SceneMode, UrlTemplateImageryProvider, Viewer
} from 'cesium';
import type { Entity } from 'cesium';
import type { MapBuilding } from './building-map.js';
import 'cesium/Build/Cesium/Widgets/widgets.css';

export interface BuildingMapHandle {
  setBuildings(buildings: readonly MapBuilding[], selectedId: string | null): void;
  resize(): void;
  destroy(): void;
}

export function createBuildingMap(
  container: HTMLElement,
  tileUrl: string,
  onSelection: (id: string | null) => void,
  onError: () => void
): BuildingMapHandle {
  const imagery = new UrlTemplateImageryProvider({ url: tileUrl, maximumLevel: 19 });
  imagery.errorEvent.addEventListener(() => onError());
  const viewer = new Viewer(container, {
    baseLayer: new ImageryLayer(imagery),
    sceneMode: SceneMode.SCENE2D,
    sceneModePicker: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    navigationHelpButton: false,
    animation: false,
    timeline: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    showRenderLoopErrors: false,
    requestRenderMode: true
  });
  viewer.scene.renderError.addEventListener(() => onError());
  viewer.scene.screenSpaceCameraController.enableRotate = false;
  viewer.scene.screenSpaceCameraController.enableTilt = false;
  const markerById = new Map<string, Entity>();
  const eventHandler = new ScreenSpaceEventHandler(viewer.scene.canvas);
  eventHandler.setInputAction((event: { position: Cartesian2 }) => {
    const picked = viewer.scene.pick(event.position);
    const id = picked?.id && typeof picked.id.id === 'string' ? picked.id.id : null;
    onSelection(id);
  }, ScreenSpaceEventType.LEFT_CLICK);
  let firstLocation = true;
  let destroyed = false;

  return {
    setBuildings(buildings, selectedId) {
      for (const entity of markerById.values()) viewer.entities.remove(entity);
      markerById.clear();
      const located = buildings.filter(building =>
        typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
        building.latitude >= -90 && building.latitude <= 90 &&
        typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
        building.longitude >= -180 && building.longitude <= 180);
      for (const building of located) {
        const entity = viewer.entities.add({
          id: building.id,
          position: Cartesian3.fromDegrees(building.longitude!, building.latitude!),
          point: {
            pixelSize: building.id === selectedId ? 16 : 12,
            color: building.id === selectedId ? Color.fromCssColorString('#174783') : Color.fromCssColorString('#fff'),
            outlineColor: Color.fromCssColorString('#174783'),
            outlineWidth: 3
          }
        });
        markerById.set(building.id, entity);
      }
      if (firstLocation && located.length > 0) {
        const latitudes = located.map(building => building.latitude!);
        const longitudes = located.map(building => building.longitude!);
        const latitudePadding = Math.max(0.05, (Math.max(...latitudes) - Math.min(...latitudes)) * 0.1);
        const longitudePadding = Math.max(0.05, (Math.max(...longitudes) - Math.min(...longitudes)) * 0.1);
        viewer.camera.setView({
          destination: Rectangle.fromDegrees(
            Math.max(-180, Math.min(...longitudes) - longitudePadding),
            Math.max(-90, Math.min(...latitudes) - latitudePadding),
            Math.min(180, Math.max(...longitudes) + longitudePadding),
            Math.min(90, Math.max(...latitudes) + latitudePadding)
          )
        });
        firstLocation = false;
      }
      viewer.scene.requestRender();
    },
    resize() {
      viewer.resize();
      viewer.scene.requestRender();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      eventHandler.destroy();
      if (!viewer.isDestroyed()) viewer.destroy();
    }
  };
}
