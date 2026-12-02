import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { boundedRequest } from '../../../shared/frontend/account.js';
import { withBuildingSelection } from '../../../shared/frontend/building-selection.js';
import { navigate } from '../../../shared/frontend/navigation.js';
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

export interface BuildingMapHandle {
  setBuildings(buildings: readonly MapBuilding[], selectedId: string | null, authorizedBuildings: readonly MapBuilding[]): void;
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

interface TileConfig {
  tileUrl: string;
  hostname: string;
  origin: string;
  attributionText: string;
  attributionUrl: string;
}

export interface BuildingMapProps<T extends MapBuilding = MapBuilding> {
  buildings: readonly T[];
  selectedId: string | null;
  onSelectionChange: (id: string | null) => void | boolean;
  renderBuildingActions: (building: T) => ReactNode;
  pendingBuildingIds?: ReadonlySet<string>;
  active?: boolean;
}

type MapPhase = 'list-only' | 'loading' | 'ready' | 'error';

const mapPrivacyPreferenceKey = 'devices.map-privacy-notice.v1';

function readMapPrivacyPreference(): { visible: boolean; storageFailed: boolean } {
  try {
    return { visible: window.localStorage.getItem(mapPrivacyPreferenceKey) !== 'dismissed', storageFailed: false };
  } catch {
    return { visible: true, storageFailed: true };
  }
}

export function hasMapLocation(building: MapBuilding): boolean {
  return typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
    building.latitude >= -90 && building.latitude <= 90 &&
    typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
    building.longitude >= -180 && building.longitude <= 180;
}

export function parseTileConfig(value: unknown): TileConfig {
  if (!value || typeof value !== 'object' || !('tileUrl' in value) ||
      typeof value.tileUrl !== 'string') {
    throw new Error('Invalid map configuration');
  }
  const tileUrl = value.tileUrl;
  if (!['{z}', '{x}', '{y}'].every(token => tileUrl.includes(token)))
    throw new Error('Invalid map configuration');
  const sampleUrl = tileUrl.replaceAll('{z}', '0').replaceAll('{x}', '0').replaceAll('{y}', '0');
  const parsed = new URL(sampleUrl);
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password)
    throw new Error('Invalid tile provider URL');
  if (!('attributionText' in value) || typeof value.attributionText !== 'string' ||
      !value.attributionText.trim() || !('attributionUrl' in value) || typeof value.attributionUrl !== 'string')
    throw new Error('Invalid map attribution');
  const attributionUrl = new URL(value.attributionUrl);
  if (attributionUrl.protocol !== 'https:' || attributionUrl.username || attributionUrl.password)
    throw new Error('Invalid map attribution URL');
  return {
    tileUrl, hostname: parsed.hostname, origin: parsed.origin,
    attributionText: value.attributionText, attributionUrl: attributionUrl.href
  };
}

export function BuildingMap<T extends MapBuilding>({
  buildings, selectedId, onSelectionChange, renderBuildingActions, pendingBuildingIds, active = true
}: BuildingMapProps<T>): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [config, setConfig] = useState<{ kind: 'loading' | 'error' } | { kind: 'ready'; value: TileConfig }>({ kind: 'loading' });
  const [configAttempt, setConfigAttempt] = useState(0);
  const [mapPhase, setMapPhase] = useState<MapPhase>('loading');
  const [mapAttempt, setMapAttempt] = useState(1);
  const [mapExpanded, setMapExpanded] = useState(true);
  const [privacy, setPrivacy] = useState(readMapPrivacyPreference);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapOptionsRef = useRef<HTMLButtonElement>(null);
  const mapConfigLoadingRef = useRef<HTMLParagraphElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const previousSelectedId = useRef(selectedId);
  const queryBeforeChange = useRef(query);
  const mapRef = useRef<BuildingMapHandle | null>(null);
  const savedView = useRef<MapCameraView | undefined>(undefined);
  const selectionCallback = useRef(onSelectionChange);
  selectionCallback.current = onSelectionChange;
  const visibleBuildingsRef = useRef<readonly T[]>([]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleBuildings = useMemo(() => buildings.filter(building =>
    building.name.toLocaleLowerCase().includes(normalizedQuery) ||
    building.id.toLowerCase().includes(normalizedQuery)), [buildings, normalizedQuery]);
  visibleBuildingsRef.current = visibleBuildings;
  const selectionIsVisible = selectedId !== null && visibleBuildings.some(building => building.id === selectedId);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setConfig({ kind: 'loading' });
    void boundedRequest('/map/config', {
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    }, async response => {
      if (!response.ok) throw new Error('Map configuration request failed');
      return parseTileConfig(await response.json() as unknown);
    }).then(value => {
      if (active) setConfig({ kind: 'ready', value });
    }).catch(() => {
      if (active) setConfig({ kind: 'error' });
    });
    return () => { active = false; controller.abort(); };
  }, [configAttempt]);

  useEffect(() => {
    if (configAttempt > 0 && config.kind === 'loading') mapConfigLoadingRef.current?.focus();
  }, [config.kind, configAttempt]);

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
    if (!mapRef.current || mapPhase !== 'ready') return;
    mapRef.current.setBuildings(visibleBuildings, selectionIsVisible ? selectedId : null, buildings);
  }, [buildings, mapPhase, selectedId, selectionIsVisible, visibleBuildings]);

  useLayoutEffect(() => {
    if (!active || mapAttempt === 0 || config.kind !== 'ready' || !containerRef.current) return;
    let current = true;
    let failed = false;
    let created: BuildingMapHandle | undefined;
    const container = containerRef.current;
    setMapPhase('loading');
    void import('./building-map-cesium.js').then(({ createBuildingMap }) => {
      if (!current) return;
      return createBuildingMap(container, config.value.tileUrl, id => {
        if (!current) return;
        if (id === null) selectionCallback.current(null);
        else if (visibleBuildingsRef.current.some(building => building.id === id && hasMapLocation(building)))
          navigate(withBuildingSelection('/instrumentation/', id));
      }, () => {
        if (!current) return;
        failed = true;
        created?.destroy();
        if (mapRef.current === created) mapRef.current = null;
        setMapPhase('error');
      }, savedView.current);
    }).then(handle => {
      if (!handle) return;
      created = handle;
      if (!current || failed) {
        handle.destroy();
        if (current) setMapPhase('error');
        return;
      }
      mapRef.current = handle;
      setMapPhase('ready');
    }).catch(() => {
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
  }, [active, config, mapAttempt]);

  useEffect(() => {
    if (mapExpanded) mapRef.current?.resize();
  }, [mapExpanded]);

  useEffect(() => () => {
    mapRef.current?.destroy();
    mapRef.current = null;
  }, []);

  const loadMap = (): void => {
    if (config.kind !== 'ready') return;
    setMapExpanded(true);
    setMapPhase('loading');
    setMapAttempt(value => value + 1);
  };
  const retryMap = (): void => {
    mapOptionsRef.current?.focus();
    setMapPhase('loading');
    setMapAttempt(value => value + 1);
  };
  const continueListOnly = (): void => {
    setMapAttempt(0);
    setMapPhase('list-only');
    setMapExpanded(false);
  };
  const togglePrivacy = (): void => {
    try {
      if (privacy.visible) window.localStorage.setItem(mapPrivacyPreferenceKey, 'dismissed');
      else window.localStorage.removeItem(mapPrivacyPreferenceKey);
      setPrivacy({ visible: !privacy.visible, storageFailed: false });
    } catch {
      setPrivacy({ visible: true, storageFailed: true });
    }
  };

  return <section className="building-dashboard-layout" aria-label={text.listHeading}>
    {config.kind !== 'ready' && <aside className="building-map-notice" aria-label={text.mapPrivacyDetails}>
      {config.kind === 'loading' && <p ref={mapConfigLoadingRef} role="status" tabIndex={-1}>{text.mapLoading}</p>}
      {config.kind === 'error' && <div role="alert">
        <p>{text.mapConfigUnavailable}</p>
        <button type="button" onClick={() => {
          setConfigAttempt(value => value + 1);
        }}>{text.retryMapSettings}</button>
      </div>}
    </aside>}
    {config.kind === 'ready' && <aside className={`building-map-notice${privacy.visible ? '' : ' building-map-notice--compact'}`}
      aria-label={text.mapPrivacyDetails}>
      {privacy.visible && <div>
        <p>{text.mapPrivacyBrief} {text.providerHost} <code>{config.value.hostname}</code>.</p>
        <details>
          <summary>{text.mapPrivacyDetails}</summary>
          <p>{text.mapPrivacy}</p>
          {config.value.hostname === 'tile.openstreetmap.org'
            ? <p><a href="https://osmfoundation.org/wiki/Privacy_Policy" target="_blank"
              rel="noopener noreferrer">{text.osmPrivacy}</a>.</p>
            : <p>{text.reviewProviderPrivacy}{' '}<a href={config.value.origin} target="_blank"
              rel="noopener noreferrer">{text.providerWebsite}</a>.</p>}
        </details>
      </div>}
      {(privacy.visible || mapPhase === 'list-only') && <p>{text.mapQueuedRequests}</p>}
      <p className="building-map-credit"><a href={config.value.attributionUrl}
        target="_blank" rel="noopener noreferrer">{config.value.attributionText}</a></p>
      {mapPhase === 'list-only' && <p role="status">{text.listOnlyMode}</p>}
      {mapPhase === 'loading' && <p role="status">{text.mapLoading}</p>}
      {mapPhase === 'error' && <div role="alert">
        <p>{text.mapUnavailable}</p>
        <button type="button" onClick={retryMap}>{text.retryMap}</button>
      </div>}
      {privacy.storageFailed && <p role="alert">{text.mapPrivacyStorageFailed}</p>}
      <div className="building-map-notice-actions">
        <button type="button" aria-expanded={privacy.visible} onClick={togglePrivacy}>
          {privacy.visible ? text.dismissMapPrivacy : text.mapPrivacyButton}
        </button>
        <button ref={mapOptionsRef} type="button" onClick={mapPhase === 'list-only' ? loadMap : continueListOnly}>
          {mapPhase === 'list-only' ? text.loadMap : text.listOnly}
        </button>
      </div>
    </aside>}
    <div className="building-list-panel">
      <h2>{text.listHeading}</h2>
      <label className="building-search">{text.searchBuildings}
        <input ref={searchRef} type="search" aria-describedby="building-search-hint" value={query} onChange={event => changeSearch(event.target.value)} />
      </label>
      <p id="building-search-hint">{text.searchBuildingsHint}</p>
      {query && <button type="button" onClick={() => changeSearch('')}>{text.clearSearch}</button>}
      {buildings.length > 0 && <ul className="building-list">
        {visibleBuildings.map(building => <li className="building-list-item" key={building.id}>
          <div className="building-list-heading">
            <button type="button" className="building-select" aria-pressed={selectedId === building.id}
              aria-label={text.selectBuilding.replace('{name}', () => building.name)}
              onClick={() => onSelectionChange(building.id)}>
              <span>{building.name}</span>
              {selectedId !== building.id && <span className="building-select-cue" aria-hidden="true">{text.select}</span>}
            </button>
            {selectedId === building.id && <span className="building-selected" role="status"
              aria-label={text.selectedBuilding.replace('{name}', () => building.name)}>{text.selected}</span>}
          </div>
          <p className="building-role">{text.role}: {roleLabels[building.role]}</p>
          <p>{typeof building.floorCount === 'number' && Number.isSafeInteger(building.floorCount) &&
            building.floorCount >= 1 && building.floorCount <= 10
            ? (building.floorCount === 1 ? text.floorCountOne : text.floorCountMany)
              .replace('{count}', String(building.floorCount))
            : text.floorCountUnavailable}</p>
          {pendingBuildingIds?.has(building.id.toLowerCase()) && <p role="status">{text.detailsPendingBrief}</p>}
          {!hasMapLocation(building) && <p className="building-location">{text.locationNotSet}</p>}
          {selectedId === building.id && <>
            <div className="building-item-actions">{renderBuildingActions(building)}</div>
          </>}
        </li>)}
      </ul>}
      {buildings.length > 0 && visibleBuildings.length === 0 && <p role="status">{text.noSearchMatches}
      </p>}
      <button className="building-map-toggle" type="button" aria-expanded={mapExpanded}
        onClick={() => setMapExpanded(value => !value)}>
        {mapExpanded ? text.mapToggleHide : text.mapToggleShow}
      </button>
    </div>
    <section className={`building-map-panel${mapExpanded ? ' building-map-panel--expanded' : ''}`}
      aria-labelledby="building-map-title">
      <h2 id="building-map-title">{text.mapHeading}</h2>
      <p id="building-map-hint">{text.mapOpenHint}</p>
      {config.kind === 'ready' && <>
        {(mapPhase === 'loading' || mapPhase === 'ready') &&
          <div className="building-map-viewport" ref={containerRef} role="img" aria-label={text.mapDescription}
            aria-describedby="building-map-hint" />}
        {(mapPhase === 'loading' || mapPhase === 'ready') &&
          <p className="building-map-credit"><a href={config.value.attributionUrl}
            target="_blank" rel="noopener noreferrer">{config.value.attributionText}</a></p>}
      </>}
    </section>
  </section>;
}
