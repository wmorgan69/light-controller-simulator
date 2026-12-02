import {
  Cartesian2, Cartesian3, ImageryLayer,
  Rectangle, ScreenSpaceEventHandler, ScreenSpaceEventType, SceneMode, UrlTemplateImageryProvider, VerticalOrigin, Viewer
} from 'cesium';
import type { Camera, Entity } from 'cesium';
import type { BuildingMapHandle, MapBuilding, MapCameraView } from './building-map.js';
import 'cesium/Build/Cesium/Widgets/widgets.css';

function buildingMarker(floorCount: number | undefined, selected: boolean): { image: string; height: number } {
  const floors = typeof floorCount === 'number' && Number.isSafeInteger(floorCount) &&
    floorCount >= 1 && floorCount <= 10 ? floorCount : 0;
  const height = Math.max(44, 28 + floors * 9);
  const base = height - 8;
  const top = base - (floors ? floors * 9 : 24);
  const front = selected ? '#174783' : '#edf4ff';
  const side = selected ? '#103761' : '#b8cdea';
  const roof = selected ? '#3874b6' : '#dbeafe';
  const window = selected ? '#fff' : '#174783';
  const rows = Array.from({ length: floors }, (_, index) => {
    const y = top + index * 9;
    return `<g><path d="M6 ${y}H38" stroke="${window}" stroke-opacity=".45"/>
      <rect x="12" y="${y + 2}" width="5" height="4" rx="1" fill="${window}"/>
      <rect x="27" y="${y + 2}" width="5" height="4" rx="1" fill="${window}"/></g>`;
  }).join('');
  const unknown = floors ? '' : `<text x="22" y="${top + 17}" text-anchor="middle" fill="${window}"
    font-family="sans-serif" font-size="16">?</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="${height}" viewBox="0 0 56 ${height}">
    <defs><radialGradient id="ground-shadow">
      <stop offset="0" stop-color="#18324b" stop-opacity=".24"/>
      <stop offset="1" stop-color="#18324b" stop-opacity="0"/>
    </radialGradient></defs>
    <ellipse cx="28" cy="${height - 4}" rx="19" ry="4" fill="url(#ground-shadow)"/>
    <path d="M6 ${top}L18 ${top - 7}H50L38 ${top}Z" fill="${roof}" stroke="#174783" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M38 ${top}L50 ${top - 7}V${base - 7}L38 ${base}Z" fill="${side}" stroke="#174783" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M6 ${top}H38V${base}H6Z" fill="${front}" stroke="#174783" stroke-width="1.5" stroke-linejoin="round"/>
    ${rows}${unknown}</svg>`;
  return { image: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, height };
}

export function readMapCamera(camera: Camera, selection: string, catalog: string): MapCameraView {
  const { positionCartographic, heading, pitch, roll } = camera;
  return {
    selection, catalog, longitude: positionCartographic.longitude,
    latitude: positionCartographic.latitude, height: positionCartographic.height, heading, pitch, roll
  };
}

export function restoreMapCamera(camera: Camera, view: MapCameraView): void {
  camera.setView({
    destination: Cartesian3.fromRadians(view.longitude, view.latitude, view.height),
    orientation: { heading: view.heading, pitch: view.pitch, roll: view.roll }
  });
}

export function createBuildingMap(
  container: HTMLElement,
  tileUrl: string,
  onSelection: (id: string | null) => void,
  onError: () => void,
  savedView?: MapCameraView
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
  viewer.scene.globe.maximumScreenSpaceError = 0.5;
  viewer.scene.screenSpaceCameraController.enableRotate = false;
  viewer.scene.screenSpaceCameraController.enableTilt = false;
  const markerById = new Map<string, Entity>();
  const eventHandler = new ScreenSpaceEventHandler(viewer.scene.canvas);
  eventHandler.setInputAction((event: { position: Cartesian2 }) => {
    const picked = viewer.scene.pick(event.position);
    const id = picked?.id && typeof picked.id.id === 'string' && markerById.has(picked.id.id) ? picked.id.id : null;
    onSelection(id);
  }, ScreenSpaceEventType.LEFT_CLICK);
  let firstLocation = true;
  let lastSelectedLocation: string | null = null;
  let currentSelection = JSON.stringify([null, null, null]);
  let currentCatalog = '[]';
  let destroyed = false;

  return {
    setBuildings(buildings, selectedId, authorizedBuildings) {
      for (const entity of markerById.values()) viewer.entities.remove(entity);
      markerById.clear();
      const located = buildings.filter(building =>
        typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
        building.latitude >= -90 && building.latitude <= 90 &&
        typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
        building.longitude >= -180 && building.longitude <= 180);
      for (const building of located) {
        const marker = buildingMarker(building.floorCount, building.id === selectedId);
        const entity = viewer.entities.add({
          id: building.id,
          position: Cartesian3.fromDegrees(building.longitude!, building.latitude!),
          billboard: {
            image: marker.image,
            width: 56,
            height: marker.height,
            verticalOrigin: VerticalOrigin.BOTTOM
          }
        });
        markerById.set(building.id, entity);
      }
      const selected = located.find(building => building.id === selectedId);
      const selectedLocation = selected ? JSON.stringify([selected.id, selected.latitude, selected.longitude]) : null;
      const shouldCenterSelection = selected && selectedLocation !== lastSelectedLocation;
      currentSelection = JSON.stringify([selectedId, selected?.latitude ?? null, selected?.longitude ?? null]);
      currentCatalog = JSON.stringify(authorizedBuildings
        .filter(building => typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
          building.latitude >= -90 && building.latitude <= 90 &&
          typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
          building.longitude >= -180 && building.longitude <= 180)
        .map(building => [building.id, building.latitude, building.longitude] as const)
        .sort((left, right) => left[0].localeCompare(right[0])));
      if (savedView && savedView.selection === currentSelection && savedView.catalog === currentCatalog) {
        restoreMapCamera(viewer.camera, savedView);
        firstLocation = false;
        savedView = undefined;
      } else if (shouldCenterSelection) {
        viewer.camera.setView({ destination: Cartesian3.fromDegrees(selected.longitude!, selected.latitude!, 450) });
        firstLocation = false;
      } else if (firstLocation && located.length === 1) {
        viewer.camera.setView({ destination: Cartesian3.fromDegrees(located[0].longitude!, located[0].latitude!, 450) });
        firstLocation = false;
      } else if (firstLocation && located.length > 0) {
        const latitudes = located.map(building => building.latitude!);
        const longitudes = located.map(building => building.longitude!);
        const latitudePadding = Math.max(0.001, (Math.max(...latitudes) - Math.min(...latitudes)) * 0.1);
        const longitudePadding = Math.max(0.001, (Math.max(...longitudes) - Math.min(...longitudes)) * 0.1);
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
      savedView = undefined;
      lastSelectedLocation = selectedLocation;
      viewer.scene.requestRender();
    },
    getView() {
      return readMapCamera(viewer.camera, currentSelection, currentCatalog);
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
