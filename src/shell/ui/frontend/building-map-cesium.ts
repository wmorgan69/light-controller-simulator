import {
  BillboardGraphics, Cartesian2, Cartesian3, Cartographic, ConstantPositionProperty, ImageryLayer, Math as CesiumMath,
  Rectangle, ScreenSpaceEventHandler, ScreenSpaceEventType, SceneMode, UrlTemplateImageryProvider, VerticalOrigin, Viewer
} from 'cesium';
import type { Camera, Entity } from 'cesium';
import type { BuildingMapHandle, MapBuilding, MapCameraView, MapLocation, TileLayerConfig } from './building-map.js';
import 'cesium/Build/Cesium/Widgets/widgets.css';

const locationPin = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">' +
  '<path d="M18 42S3 24 3 17a15 15 0 1 1 30 0c0 7-15 25-15 25Z" fill="#175bc2" stroke="#fff" stroke-width="2"/>' +
  '<circle cx="18" cy="17" r="5" fill="#fff"/></svg>'
)}`;

const markerResolution = 3;

function validFloorCount(floorCount: number | undefined): number {
  return typeof floorCount === 'number' && Number.isSafeInteger(floorCount) &&
    floorCount >= 1 && floorCount <= 10 ? floorCount : 0;
}

function buildingMarker(floorCount: number | undefined, selected: boolean): { image: string; height: number } {
  const floors = validFloorCount(floorCount);
  const bodyHeight = floors ? floors * 12 : 30;
  const height = Math.max(44, 31 + bodyHeight);
  const base = 16 + bodyHeight;
  const front = selected ? '#3275b9' : '#edf4ff';
  const side = selected ? '#174b80' : '#b8cdea';
  const window = selected ? '#fff' : '#174783';
  const rows = Array.from({ length: floors }, (_, index) => {
    const y = index * 12;
    const entrance = index === floors - 1;
    return `<g data-floor="">
      <g transform="translate(6 16) skewY(12.34)" fill="${window}">
        <rect x="4" y="${y + 2}" width="5" height="6" rx=".5"/>
        ${entrance
          ? `<rect data-entrance="" x="14" y="${y + 2}" width="5" height="10" rx=".5"/>`
          : `<rect x="14" y="${y + 2}" width="5" height="6" rx=".5"/>`}
        <rect x="24" y="${y + 2}" width="5" height="6" rx=".5"/>
      </g>
      <path data-side-window="" d="M43 ${22 + y}l4 -2.4v5l-4 2.4Z" fill="${window}"/>
    </g>`;
  }).join('');
  const unknown = floors ? '' : `<text x="22" y="38" text-anchor="middle" fill="${window}"
    font-family="sans-serif" font-size="16">?</text>`;
  const outline = `M6 16L24 5L56 12L56 ${base - 4}L38 ${base + 7}L6 ${base}Z`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${64 * markerResolution}" height="${height * markerResolution}" viewBox="0 0 64 ${height}">
    <defs><radialGradient id="ground-shadow">
      <stop offset="0" stop-color="#18324b" stop-opacity=".24"/>
      <stop offset="1" stop-color="#18324b" stop-opacity="0"/>
    </radialGradient></defs>
    <ellipse cx="32" cy="${height - 4}" rx="28" ry="4" fill="url(#ground-shadow)"/>
    <path data-marker-halo="" d="${outline}" fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round"/>
    ${selected ? `<path data-selection-outline="" d="${outline}" fill="none" stroke="#fff" stroke-width="5" stroke-linejoin="round"/>
    <path d="${outline}" fill="none" stroke="#175bc2" stroke-width="2.5" stroke-linejoin="round"/>` : ''}
    <path data-face="roof" d="M6 16L24 5L56 12L38 23Z" fill="#edf4ff" stroke="#90add0" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M27 11l7 -4l8 2l-7 4Z" fill="#c5d5e8"/>
    <path data-face="side" d="M38 23L56 12L56 ${base - 4}L38 ${base + 7}Z" fill="${side}" stroke="#174783" stroke-width="1.5" stroke-linejoin="round"/>
    <path data-face="front" d="M6 16L38 23L38 ${base + 7}L6 ${base}Z" fill="${front}" stroke="#174783" stroke-width="1.5" stroke-linejoin="round"/>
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
  savedView?: MapCameraView,
  layer?: TileLayerConfig
): BuildingMapHandle {
  const imagery = new UrlTemplateImageryProvider({ url: tileUrl,
    maximumLevel: layer?.maximumLevel ?? 19,
    tileWidth: layer?.tileSize ?? 256, tileHeight: layer?.tileSize ?? 256 });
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
    useDefaultRenderLoop: false,
    requestRenderMode: true
  });
  viewer.useBrowserRecommendedResolution = false;
  viewer.scene.renderError.addEventListener(() => onError());
  viewer.scene.globe.maximumScreenSpaceError = 2;
  viewer.scene.screenSpaceCameraController.enableRotate = false;
  viewer.scene.screenSpaceCameraController.enableTilt = false;
  const markerById = new Map<string, {
    entity: Entity; name: string; latitude: number; longitude: number; markerKey: string;
  }>();
  const tooltip = document.createElement('div');
  tooltip.className = 'building-map-tooltip';
  tooltip.hidden = true;
  tooltip.setAttribute('aria-hidden', 'true');
  container.appendChild(tooltip);
  let tooltipAnchor: { x: number; y: number; left: number; top: number } | null = null;
  let pointerPosition: Cartesian2 | null = null;
  let cameraMoving = false;
  let touchActive = false;
  const hideTooltip = () => {
    tooltip.hidden = true;
    tooltipAnchor = null;
  };
  const onCanvasLeave = (event: MouseEvent) => {
    pointerPosition = null;
    if (!(event.relatedTarget instanceof Node && tooltip.contains(event.relatedTarget))) hideTooltip();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      pointerPosition = null;
      hideTooltip();
    }
  };
  const onTouchStart = () => {
    touchActive = true;
    pointerPosition = null;
    hideTooltip();
  };
  const onTouchEnd = (event: TouchEvent) => {
    if (!touchActive) return;
    touchActive = event.touches.length > 0;
    pointerPosition = null;
    hideTooltip();
  };
  viewer.scene.canvas.addEventListener('mouseleave', onCanvasLeave);
  container.addEventListener('touchstart', onTouchStart);
  document.addEventListener('touchend', onTouchEnd);
  document.addEventListener('touchcancel', onTouchEnd);
  tooltip.addEventListener('mouseleave', hideTooltip);
  document.addEventListener('keydown', onKeyDown);
  let locationPreview: MapLocation | null = null;
  let locationPreviewEntity: Entity | null = null;
  let locationPicker: ((location: MapLocation) => void) | null = null;
  const eventHandler = new ScreenSpaceEventHandler(viewer.scene.canvas);
  const pickedMarker = (position: Cartesian2) => {
    const picked = viewer.scene.pick(position);
    return picked?.id && typeof picked.id.id === 'string' ? markerById.get(picked.id.id) : undefined;
  };
  const updateTooltip = (position: Cartesian2) => {
    if (locationPicker || cameraMoving) {
      hideTooltip();
      return;
    }
    const { x, y } = position;
    const marker = pickedMarker(position);
    if (!marker) {
      const anchor = tooltipAnchor;
      if (!anchor || x < Math.min(anchor.x, anchor.left) ||
          x > Math.max(anchor.x, anchor.left + tooltip.offsetWidth) ||
          y < Math.min(anchor.y, anchor.top) ||
          y > Math.max(anchor.y, anchor.top + tooltip.offsetHeight)) hideTooltip();
      return;
    }
    tooltip.textContent = marker.name;
    tooltip.hidden = false;
    const left = x + 12 + tooltip.offsetWidth <= container.clientWidth ? x + 12 : x - 12 - tooltip.offsetWidth;
    const top = y + 12 + tooltip.offsetHeight <= container.clientHeight ? y + 12 : y - 12 - tooltip.offsetHeight;
    tooltipAnchor = { x, y, left: Math.max(0, left), top: Math.max(0, top) };
    tooltip.style.left = `${tooltipAnchor.left}px`;
    tooltip.style.top = `${tooltipAnchor.top}px`;
  };
  eventHandler.setInputAction((event: { endPosition: Cartesian2 }) => {
    if (touchActive) return;
    pointerPosition = event.endPosition;
    updateTooltip(event.endPosition);
  }, ScreenSpaceEventType.MOUSE_MOVE);
  const removeCameraStartListener = viewer.camera.moveStart.addEventListener(() => {
    cameraMoving = true;
    hideTooltip();
  });
  const removeCameraEndListener = viewer.camera.moveEnd.addEventListener(() => {
    cameraMoving = false;
    if (pointerPosition) updateTooltip(pointerPosition);
  });
  eventHandler.setInputAction((event: { position: Cartesian2 }) => {
    if (locationPicker) {
      const ellipsoid = viewer.scene.globe.ellipsoid;
      const cartesian = viewer.camera.pickEllipsoid(event.position, ellipsoid);
      if (!cartesian) return;
      const cartographic = Cartographic.fromCartesian(cartesian, ellipsoid);
      if (!cartographic) return;
      const location = {
        latitude: CesiumMath.toDegrees(cartographic.latitude),
        longitude: CesiumMath.toDegrees(cartographic.longitude)
      };
      if (!Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) ||
          location.latitude < -90 || location.latitude > 90 ||
          location.longitude < -180 || location.longitude > 180) return;
      locationPicker(location);
      return;
    }
    onSelection(pickedMarker(event.position)?.entity.id ?? null);
  }, ScreenSpaceEventType.LEFT_CLICK);
  let firstLocation = true;
  let lastSelectedLocation: string | null = null;
  let currentSelection = JSON.stringify([null, null, null]);
  let currentCatalog = '[]';
  let destroyed = false;
  let removeReadyListener: (() => void) | undefined;

  return {
    setBuildings(buildings, selectedId, authorizedBuildings) {
      hideTooltip();
      const located = buildings.filter(building =>
        typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
        building.latitude >= -90 && building.latitude <= 90 &&
        typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
        building.longitude >= -180 && building.longitude <= 180);
      const locatedIds = new Set(located.map(building => building.id));
      for (const [id, marker] of markerById) {
        if (locatedIds.has(id)) continue;
        viewer.entities.remove(marker.entity);
        markerById.delete(id);
      }
      for (const building of located) {
        const latitude = building.latitude!;
        const longitude = building.longitude!;
        const selected = building.id === selectedId;
        const markerKey = JSON.stringify([validFloorCount(building.floorCount), selected]);
        const existing = markerById.get(building.id);
        if (existing) {
          if (existing.latitude !== latitude || existing.longitude !== longitude) {
            existing.entity.position = new ConstantPositionProperty(Cartesian3.fromDegrees(longitude, latitude));
            existing.latitude = latitude;
            existing.longitude = longitude;
          }
          if (existing.markerKey !== markerKey) {
            const marker = buildingMarker(building.floorCount, selected);
            existing.entity.billboard = new BillboardGraphics({
              image: marker.image,
              // Cesium rasterizes SVGs at billboard dimensions before applying scale.
              width: 64 * markerResolution,
              height: marker.height * markerResolution,
              scale: 1 / markerResolution,
              verticalOrigin: VerticalOrigin.BOTTOM
            });
            existing.markerKey = markerKey;
          }
          existing.name = building.name;
          continue;
        }
        const marker = buildingMarker(building.floorCount, selected);
        const entity = viewer.entities.add({
          id: building.id,
          position: Cartesian3.fromDegrees(longitude, latitude),
          billboard: {
            image: marker.image,
            // Cesium rasterizes SVGs at billboard dimensions before applying scale.
            width: 64 * markerResolution,
            height: marker.height * markerResolution,
            scale: 1 / markerResolution,
            verticalOrigin: VerticalOrigin.BOTTOM
          }
        });
        markerById.set(building.id, { entity, name: building.name, latitude, longitude, markerKey });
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
    start(onReady) {
      removeReadyListener = viewer.scene.postRender.addEventListener(() => {
        if (!container.clientWidth || !container.clientHeight || !viewer.scene.globe.tilesLoaded) return;
        removeReadyListener?.();
        removeReadyListener = undefined;
        onReady();
      });
      viewer.useDefaultRenderLoop = true;
      viewer.scene.requestRender();
    },
    setLocationPicker(onPick) {
      locationPicker = onPick;
      hideTooltip();
    },
    setLocationPreview(location) {
      if (locationPreview?.latitude === location?.latitude &&
          locationPreview?.longitude === location?.longitude) return;
      if (locationPreviewEntity) viewer.entities.remove(locationPreviewEntity);
      locationPreview = location;
      locationPreviewEntity = location && viewer.entities.add({
        id: 'building-location-preview',
        position: Cartesian3.fromDegrees(location.longitude, location.latitude),
        billboard: { image: locationPin, width: 36, height: 44, verticalOrigin: VerticalOrigin.BOTTOM }
      });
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
      removeReadyListener?.();
      removeReadyListener = undefined;
      removeCameraStartListener();
      removeCameraEndListener();
      viewer.scene.canvas.removeEventListener('mouseleave', onCanvasLeave);
      container.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchEnd);
      document.removeEventListener('keydown', onKeyDown);
      hideTooltip();
      tooltip.remove();
      eventHandler.destroy();
      if (!viewer.isDestroyed()) viewer.destroy();
    }
  };
}
