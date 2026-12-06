import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import PrivacyTipOutlinedIcon from '@mui/icons-material/PrivacyTipOutlined';
import ReportProblemOutlinedIcon from '@mui/icons-material/ReportProblemOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import LayersOutlinedIcon from '@mui/icons-material/LayersOutlined';
import { withBuildingSelection } from '../../../shared/frontend/building-selection.js';
import { navigate } from '../../../shared/frontend/navigation.js';
import type { BuildingStatus } from './building-status.js';
import { dashboardText as text } from './dashboard-text.en.js';
import { roleLabels } from './building-roles.js';
import type { Role } from './building-roles.js';
import './building-map.css';

export interface MapBuilding {
  id: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
  role: Role;
  floorCount?: number;
}

export interface MapLocation {
  latitude: number;
  longitude: number;
}

export interface BuildingMapHandle {
  setBuildings(buildings: readonly MapBuilding[], selectedId: string | null, authorizedBuildings: readonly MapBuilding[]): void;
  start(onReady: () => void): void;
  setLocationPicker(onPick: ((location: MapLocation) => void) | null): void;
  setLocationPreview(location: MapLocation | null): void;
  getView(): MapCameraView;
  resize(): void;
  destroy(): void;
}

export interface MapCameraView {
  selection: string;
  catalog: string;
  longitude: number;
  latitude: number;
  height: number;
  heading: number;
  pitch: number;
  roll: number;
}

export interface TileLayerConfig {
  tileUrl: string;
  attributionText: string;
  attributionUrl: string;
  tileSize?: number;
  maximumLevel?: number;
}

export interface TileConfig extends TileLayerConfig {
  hostname: string;
  origin: string;
  provider?: 'maptiler';
  satellite?: TileLayerConfig;
  hybrid?: TileLayerConfig;
}

export interface BuildingMapProps<T extends MapBuilding = MapBuilding> {
  buildings: readonly T[];
  selectedId: string | null;
  onSelectionChange: (id: string | null) => void | boolean;
  renderBuildingActions: (building: T) => ReactNode;
  pendingBuildingIds?: ReadonlySet<string>;
  statusByBuilding?: Readonly<Record<string, BuildingStatus>>;
  active?: boolean;
  onMapReadyChange?: (ready: boolean, loading?: boolean) => void;
  locationPicking?: boolean;
  locationPreview?: MapLocation | null;
  onLocationPick?: (location: MapLocation) => void;
  onManualCoordinateEntry?: () => void;
  onCancelLocationPick?: () => void;
  config: TileConfig | null;
  mapEnabled: boolean;
  mapRequestsMayBeQueued?: boolean;
  mapPrivacyOpen?: boolean;
  onMapPrivacy: (trigger: HTMLElement) => void;
}

type MapPhase = 'list-only' | 'loading' | 'ready' | 'error';

export function hasMapLocation(building: MapBuilding): boolean {
  return typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
    building.latitude >= -90 && building.latitude <= 90 &&
    typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
    building.longitude >= -180 && building.longitude <= 180;
}

function statusLabel(status: BuildingStatus): string | null {
  switch (status.kind) {
    case 'faulted': return text.buildingStatusFaulted;
    case 'offline': return text.buildingStatusOffline;
    case 'healthy': return text.buildingStatusHealthy;
    case 'waiting': return text.buildingStatusWaiting;
    case 'unavailable': return text.buildingStatusUnavailable;
    case 'access-denied': return text.buildingStatusAccessDenied;
    case 'checking': return null;
  }
}

function statusDetails(status: BuildingStatus): Array<{ text: string; tone: 'faulted' | 'muted' }> {
  switch (status.kind) {
    case 'faulted': return [
      {
        text: (status.count === 1 ? text.buildingAttentionOne : text.buildingAttentionMany)
          .replace('{count}', String(status.count)),
        tone: 'faulted'
      },
      ...(status.offlineCount > 0 ? [{
        text: (status.offlineCount === 1 ? text.buildingOfflineOne : text.buildingOfflineMany)
          .replace('{count}', String(status.offlineCount)),
        tone: 'muted' as const
      }] : [])
    ];
    case 'offline': return [{
      text: (status.count === 1 ? text.buildingOfflineOne : text.buildingOfflineMany)
        .replace('{count}', String(status.count)),
      tone: 'muted'
    }];
    case 'waiting': return [{ text: text.buildingStatusWaitingDetail, tone: 'muted' }];
    case 'checking': return [{ text: text.buildingStatusChecking, tone: 'muted' }];
    case 'unavailable': return [{ text: text.buildingStatusRetrying, tone: 'muted' }];
    case 'access-denied': return [{ text: text.buildingStatusAccessDeniedDetail, tone: 'muted' }];
    case 'healthy': return [];
  }
}

function statusFingerprint(status: BuildingStatus): string {
  return status.kind === 'faulted' ? `${status.kind}:${status.count}:${status.offlineCount}`
    : status.kind === 'offline' ? `${status.kind}:${status.count}` : status.kind;
}

function formatStatusAnnouncement(status: BuildingStatus): string {
  return [statusLabel(status), ...statusDetails(status).map(detail => detail.text)]
    .filter((value): value is string => value !== null).join('. ');
}

function parseTileLayer(value: unknown): TileLayerConfig {
  if (!value || typeof value !== 'object' || !('tileUrl' in value) ||
      typeof value.tileUrl !== 'string') {
    throw new Error('Invalid map configuration');
  }
  const tileUrl = value.tileUrl;
  if (!['{z}', '{x}', '{y}'].every(token => tileUrl.includes(token)))
    throw new Error('Invalid map configuration');
  const sampleUrl = tileUrl.replaceAll('{z}', '0').replaceAll('{x}', '0').replaceAll('{y}', '0');
  const parsed = new URL(sampleUrl);
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password ||
      parsed.hash || /[\s{}]/.test(sampleUrl))
    throw new Error('Invalid tile provider URL');
  if (!('attributionText' in value) || typeof value.attributionText !== 'string' ||
      !value.attributionText.trim() || !('attributionUrl' in value) || typeof value.attributionUrl !== 'string')
    throw new Error('Invalid map attribution');
  const attributionUrl = new URL(value.attributionUrl);
  if (attributionUrl.protocol !== 'https:' || attributionUrl.username || attributionUrl.password)
    throw new Error('Invalid map attribution URL');
  const tileSize = 'tileSize' in value ? value.tileSize : undefined;
  const maximumLevel = 'maximumLevel' in value ? value.maximumLevel : undefined;
  if (tileSize !== undefined && tileSize !== 256 && tileSize !== 512 && tileSize !== 1024)
    throw new Error('Invalid map tile size');
  if (maximumLevel !== undefined && (typeof maximumLevel !== 'number' ||
      !Number.isInteger(maximumLevel) || maximumLevel < 0 || maximumLevel > 22))
    throw new Error('Invalid map maximum level');
  return { tileUrl, attributionText: value.attributionText, attributionUrl: attributionUrl.href,
    tileSize, maximumLevel };
}

export function parseTileConfig(value: unknown): TileConfig {
  const road = parseTileLayer(value);
  const parsed = new URL(road.tileUrl.replaceAll('{z}', '0').replaceAll('{x}', '0').replaceAll('{y}', '0'));
  if (!value || typeof value !== 'object') throw new Error('Invalid map configuration');
  const provider = 'provider' in value ? value.provider : undefined;
  if (provider !== undefined && provider !== 'maptiler')
    throw new Error('Invalid map provider');
  if (provider === 'maptiler' && parsed.origin !== 'https://api.maptiler.com')
    throw new Error('Invalid MapTiler origin');
  const satellite = 'satellite' in value ? parseTileLayer(value.satellite) : undefined;
  const hybrid = 'hybrid' in value ? parseTileLayer(value.hybrid) : undefined;
  if ([satellite, hybrid].some(layer => layer && new URL(layer.tileUrl).origin !== parsed.origin))
    throw new Error('Map layers must share the consented provider origin');
  return {
    ...road, hostname: parsed.hostname, origin: parsed.origin,
    provider, satellite, hybrid
  };
}

export function BuildingMap<T extends MapBuilding>({
  buildings, selectedId, onSelectionChange, renderBuildingActions, pendingBuildingIds, active = true,
  statusByBuilding = {},
  onMapReadyChange, locationPicking = false, locationPreview = null, onLocationPick,
  onManualCoordinateEntry, onCancelLocationPick, config, mapEnabled, mapRequestsMayBeQueued = false,
  mapPrivacyOpen = false, onMapPrivacy
}: BuildingMapProps<T>): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [mapPhase, setMapPhase] = useState<MapPhase>(mapEnabled ? 'loading' : 'list-only');
  const [mapAttempt, setMapAttempt] = useState(1);
  const [mapExpanded, setMapExpanded] = useState(true);
  const [mapStyle, setMapStyle] = useState<'road' | 'satellite' | 'hybrid'>('road');
  const [layersOpen, setLayersOpen] = useState(false);
  const layersId = useId();
  const layersTriggerRef = useRef<HTMLButtonElement>(null);
  const layer = (mapStyle === 'satellite' ? config?.satellite : mapStyle === 'hybrid' ? config?.hybrid : config) ?? config;
  const mapStyles: Array<'road' | 'satellite' | 'hybrid'> = ['road',
    ...(config?.satellite ? ['satellite' as const] : []), ...(config?.hybrid ? ['hybrid' as const] : [])];
  const containerRef = useRef<HTMLDivElement>(null);
  const mapOptionsRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const mapPanelRef = useRef<HTMLElement>(null);
  const mapPickStatusRef = useRef<HTMLParagraphElement>(null);
  const previousSelectedId = useRef(selectedId);
  const queryBeforeChange = useRef(query);
  const mapRef = useRef<BuildingMapHandle | null>(null);
  const savedView = useRef<MapCameraView | undefined>(undefined);
  const selectionCallback = useRef(onSelectionChange);
  const previousStatuses = useRef(new Map<string, string>());
  const [statusAnnouncement, setStatusAnnouncement] = useState('');
  selectionCallback.current = onSelectionChange;
  const visibleBuildingsRef = useRef<readonly T[]>([]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleBuildings = useMemo(() => buildings.filter(building =>
    building.name.toLocaleLowerCase().includes(normalizedQuery) ||
    building.id.toLowerCase().includes(normalizedQuery)), [buildings, normalizedQuery]);
  visibleBuildingsRef.current = visibleBuildings;
  const selectionIsVisible = selectedId !== null && visibleBuildings.some(building => building.id === selectedId);
  const initialBuildingsRef = useRef({ visibleBuildings, selectedId, selectionIsVisible, buildings });
  initialBuildingsRef.current = { visibleBuildings, selectedId, selectionIsVisible, buildings };

  useEffect(() => {
    const currentIds = new Set<string>();
    const changes: string[] = [];
    for (const building of buildings) {
      const key = building.id.toLowerCase();
      currentIds.add(key);
      const status = statusByBuilding[key];
      if (!status || status.kind === 'checking') continue;
      const fingerprint = statusFingerprint(status);
      const previous = previousStatuses.current.get(key);
      if (previous !== undefined && previous !== fingerprint) {
        changes.push(text.buildingStatusChanged
          .replace('{name}', () => building.name)
          .replace('{status}', () => formatStatusAnnouncement(status)));
      }
      previousStatuses.current.set(key, fingerprint);
    }
    for (const key of previousStatuses.current.keys()) {
      if (!currentIds.has(key)) previousStatuses.current.delete(key);
    }
    if (changes.length > 0) {
      setStatusAnnouncement(changes.length <= 3 ? changes.join(' ') :
        text.buildingStatusesChanged.replace('{count}', String(changes.length)));
    }
  }, [buildings, statusByBuilding]);

  useEffect(() => {
    setMapPhase(mapEnabled ? 'loading' : 'list-only');
    if (mapEnabled) setMapExpanded(true);
  }, [mapEnabled]);

  useEffect(() => {
    const selectionChanged = previousSelectedId.current !== selectedId;
    previousSelectedId.current = selectedId;
    if (selectedId === null || selectionIsVisible) return;
    if (selectionChanged) {
      queryBeforeChange.current = '';
      setQuery('');
      return;
    }
    if (onSelectionChange(null) === false)
      setQuery(queryBeforeChange.current);
  }, [onSelectionChange, selectedId, selectionIsVisible]);

  const changeSearch = (next: string): void => {
    queryBeforeChange.current = query;
    setQuery(next);
  };

  useEffect(() => {
    if (!mapRef.current) return;
    mapRef.current.setBuildings(visibleBuildings, selectionIsVisible ? selectedId : null, buildings);
  }, [buildings, selectedId, selectionIsVisible, visibleBuildings]);

  useEffect(() => {
    onMapReadyChange?.(mapPhase === 'ready' && active && mapEnabled && config !== null,
      mapPhase === 'loading' && active && mapEnabled && config !== null);
  }, [active, config, mapEnabled, mapPhase, onMapReadyChange]);

  useEffect(() => {
    if (!mapRef.current || mapPhase !== 'ready') return;
    mapRef.current.setLocationPicker(locationPicking ? onLocationPick ?? null : null);
  }, [locationPicking, mapPhase, onLocationPick]);

  useEffect(() => {
    if (!mapRef.current || mapPhase !== 'ready') return;
    mapRef.current.setLocationPreview(locationPreview);
  }, [locationPreview, mapPhase]);

  useEffect(() => {
    if (locationPicking) setMapExpanded(true);
  }, [locationPicking]);

  useEffect(() => {
    if (locationPicking && mapExpanded) {
      mapPanelRef.current?.scrollIntoView?.({ block: 'start' });
      mapPickStatusRef.current?.focus();
    }
  }, [locationPicking, mapExpanded]);

  useEffect(() => () => {
    onMapReadyChange?.(false);
  }, [onMapReadyChange]);

  useLayoutEffect(() => {
    if (!active || !mapEnabled || !config || !containerRef.current) return;
    let current = true;
    let failed = false;
    let created: BuildingMapHandle | undefined;
    const container = containerRef.current;
    setMapPhase('loading');
    void import('./building-map-cesium.js').then(({ createBuildingMap }) => {
      if (!current) return;
      if (!layer) return;
      return createBuildingMap(container, layer.tileUrl, id => {
        if (!current) return;
        if (id === null) selectionCallback.current(null);
        else if (visibleBuildingsRef.current.some(building => building.id === id && hasMapLocation(building)))
          navigate(withBuildingSelection('/instrumentation/', id));
      }, () => {
        if (!current) return;
        failed = true;
        if (created) savedView.current = created.getView();
        created?.destroy();
        if (mapRef.current === created) mapRef.current = null;
        setMapPhase('error');
      }, savedView.current, layer);
    }).then(handle => {
      if (!handle) return;
      created = handle;
      if (!current || failed) {
        handle.destroy();
        if (current) setMapPhase('error');
        return;
      }
      mapRef.current = handle;
      const initial = initialBuildingsRef.current;
      handle.setBuildings(initial.visibleBuildings, initial.selectionIsVisible ? initial.selectedId : null, initial.buildings);
      handle.start(() => {
        if (current && !failed && mapRef.current === handle) setMapPhase('ready');
      });
    }).catch(() => {
      if (created && mapRef.current === created) mapRef.current = null;
      created?.destroy();
      if (current) setMapPhase('error');
    });
    return () => {
      current = false;
      if (created && mapRef.current === created) {
        savedView.current = created.getView();
        mapRef.current = null;
      }
      created?.destroy();
    };
  }, [active, config, layer, mapAttempt, mapEnabled]);

  useEffect(() => {
    if (mapExpanded) mapRef.current?.resize();
  }, [mapExpanded]);

  useEffect(() => () => {
    mapRef.current?.destroy();
    mapRef.current = null;
  }, []);

  const retryMap = (): void => {
    (mapOptionsRef.current ?? searchRef.current)?.focus();
    setMapPhase('loading');
    setMapAttempt(value => value + 1);
  };
  return <section className="building-dashboard-layout" aria-label={text.listHeading}>
    <div className="building-list-panel">
      <h2>{text.listHeading}</h2>
      <label className="building-search">{text.searchBuildings}
        <input ref={searchRef} type="search" aria-describedby="building-search-hint" value={query} onChange={event => changeSearch(event.target.value)} />
      </label>
      <p id="building-search-hint">{text.searchBuildingsHint}</p>
      {query && <button type="button" onClick={() => changeSearch('')}>{text.clearSearch}</button>}
      {buildings.length > 0 && <ul className="building-list">
        {visibleBuildings.map(building => {
          const status = statusByBuilding[building.id.toLowerCase()] ?? { kind: 'checking' as const };
          const label = statusLabel(status);
          const details = statusDetails(status);
          return <li className="building-list-item" key={building.id}>
            <div className="building-list-heading">
              <button type="button" className="building-select" aria-pressed={selectedId === building.id}
                aria-label={text.selectBuilding.replace('{name}', () => building.name)}
                onClick={() => onSelectionChange(building.id)}>
                <span>{building.name}</span>
                {selectedId !== building.id && <span className="building-select-cue" aria-hidden="true">{text.select}</span>}
              </button>
              {label && <span className={`building-status-pill building-status-pill--${status.kind}`}>
                {status.kind === 'faulted' && <ReportProblemOutlinedIcon aria-hidden="true" fontSize="small" />}
                {label}
              </span>}
              {selectedId === building.id && <span className="building-selected" role="status"
                aria-label={text.selectedBuilding.replace('{name}', () => building.name)}>{text.selected}</span>}
            </div>
            <p className="building-role">{text.role}: {roleLabels[building.role]}</p>
            <p>{typeof building.floorCount === 'number' && Number.isSafeInteger(building.floorCount) &&
              building.floorCount >= 1 && building.floorCount <= 10
              ? (building.floorCount === 1 ? text.floorCountOne : text.floorCountMany)
                .replace('{count}', String(building.floorCount))
              : text.floorCountUnavailable}</p>
            {details.map((detail, index) => <p key={`${status.kind}-${index}`}
              className={`building-status-detail building-status-detail--${detail.tone}`}>{detail.text}</p>)}
            {pendingBuildingIds?.has(building.id.toLowerCase()) && <p role="status">{text.detailsPendingBrief}</p>}
            {!hasMapLocation(building) && <p className="building-location">{text.locationNotSet}</p>}
            {selectedId === building.id && <>
              <div className="building-item-actions">{renderBuildingActions(building)}</div>
            </>}
          </li>;
        })}
      </ul>}
      <p className="building-status-announcement" role="status" aria-label={text.buildingStatusAnnouncementLabel}
        aria-atomic="true">{statusAnnouncement}</p>
      {buildings.length > 0 && visibleBuildings.length === 0 && <p role="status">{text.noSearchMatches}
      </p>}
      <button className="building-map-toggle" type="button" aria-expanded={mapExpanded}
        onClick={() => setMapExpanded(value => !value)}>
        {mapExpanded ? text.mapToggleHide : text.mapToggleShow}
      </button>
    </div>
    <section ref={mapPanelRef} className={`building-map-panel${mapExpanded ? ' building-map-panel--expanded' : ''}`}
      aria-labelledby="building-map-title">
      <div className="building-map-heading">
        <h2 id="building-map-title">{text.mapHeading}</h2>
        {mapEnabled && (config?.satellite || config?.hybrid) && <div className="building-map-layers" onKeyDown={event => {
          if (event.key === 'Escape' && layersOpen) {
            event.stopPropagation();
            setLayersOpen(false);
            layersTriggerRef.current?.focus();
          }
        }}>
          <button type="button" ref={layersTriggerRef} className="building-action-icon"
            aria-expanded={layersOpen} aria-controls={layersId} onClick={() => setLayersOpen(open => !open)}>
            <LayersOutlinedIcon aria-hidden="true" focusable="false" />{text.mapLayers}
          </button>
          {layersOpen && <fieldset id={layersId} className="building-map-layer-panel" onKeyDown={event => {
            if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'radio') return;
            const direction = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 :
              event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
            if (!direction) return;
            event.preventDefault();
            const radios = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
            const index = radios.indexOf(event.target);
            if (index < 0) return;
            const next = (index + direction + mapStyles.length) % mapStyles.length;
            setMapPhase('loading');
            setMapStyle(mapStyles[next]);
            radios[next].focus();
          }}>
            <legend>{text.mapStyle}</legend>
            <div className="building-map-style-options">
              {mapStyles.map(style => <label key={style}>
                <span aria-hidden="true" className={`building-map-style-preview building-map-style-preview--${style}`} />
                <span><input type="radio" name={layersId} value={style} checked={mapStyle === style}
                  onChange={() => {
                    setMapPhase('loading');
                    setMapStyle(style);
                    setLayersOpen(false);
                    layersTriggerRef.current?.focus();
                  }} />{style === 'road' ? text.mapRoad : style === 'satellite' ? text.mapSatellite : text.mapHybrid}</span>
              </label>)}
            </div>
          </fieldset>}
        </div>}
      </div>
      {locationPicking && <div className="building-map-picker-status">
        <p ref={mapPickStatusRef} role="status" tabIndex={-1}>{text.mapPickInstruction}</p>
        {onManualCoordinateEntry && <button type="button" onClick={onManualCoordinateEntry}>
          {text.enterCoordinatesManually}
        </button>}
        <button type="button" onClick={onCancelLocationPick}>{text.cancelMapPick}</button>
      </div>}
      <p id="building-map-hint">{mapPhase === 'list-only' ? text.mapStoppedHint :
        locationPicking ? text.mapPickMapHint : text.mapOpenHint}</p>
      <div className="building-map-feedback">
        {!mapEnabled && <p role="status">{text.listOnlyMode}</p>}
        {!mapEnabled && mapRequestsMayBeQueued && <p>{text.mapQueuedRequests}</p>}
        {mapEnabled && config && mapPhase === 'loading' && !mapExpanded &&
          <p className="building-map-collapsed-loading" role="status">{text.mapLoading}</p>}
        {mapEnabled && mapPhase === 'error' && <div role="alert"><p>{text.mapUnavailable}</p>
          {(config?.satellite || config?.hybrid) && <p>{text.mapLayerRecovery}</p>}
          <button type="button" className="building-action-icon" onClick={retryMap}>
            <RefreshIcon aria-hidden="true" focusable="false" />{text.retryMap}</button></div>}
      </div>
      <>
        {mapEnabled && config && mapPhase !== 'error' &&
          <div className="building-map-frame">
            <div className={`building-map-viewport${locationPicking ? ' building-map-viewport--picking' : ''}`}
              ref={containerRef} role="img" inert={mapPhase !== 'ready'}
              aria-hidden={mapPhase !== 'ready' ? true : undefined}
              aria-label={locationPicking ? text.mapPickDescription : text.mapDescription}
              aria-describedby="building-map-hint" />
            {mapPhase !== 'ready' && <div className="building-map-loading" role="status">{text.mapLoading}</div>}
          </div>}
        <div className="building-map-footer">
          <div className="building-map-controls">
            <button ref={mapOptionsRef} type="button" data-map-privacy-trigger className="building-action-icon"
              aria-expanded={mapPrivacyOpen} aria-controls={mapPrivacyOpen ? 'map-privacy-panel' : undefined}
              onClick={event => onMapPrivacy(event.currentTarget)}>
              <PrivacyTipOutlinedIcon aria-hidden="true" focusable="false" />{text.mapPrivacyButton}</button>
          </div>
          {mapEnabled && config && layer && (mapPhase === 'loading' || mapPhase === 'ready') &&
            <div className="building-map-credit">
              {config.provider === 'maptiler' && <a className="building-map-provider-logo"
                href="https://www.maptiler.com/" target="_blank" rel="noopener noreferrer">
                <img src="https://api.maptiler.com/resources/logo.svg" alt={text.mapTiler} />
              </a>}
              <a href={layer.attributionUrl} target="_blank" rel="noopener noreferrer">{layer.attributionText}</a>
              {config.provider === 'maptiler' && mapStyle !== 'satellite' && <>{' · '}
                <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">
                  {text.openStreetMap} {text.contributors}
                </a></>}
            </div>}
        </div>
      </>
    </section>
  </section>;
}
