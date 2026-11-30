import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { boundedRequest } from '../../../shared/frontend/account.js';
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
}

export interface BuildingMapHandle {
  setBuildings(buildings: readonly MapBuilding[], selectedId: string | null): void;
  resize(): void;
  destroy(): void;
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
  onSelectionChange: (id: string | null) => void;
  renderBuildingActions: (building: T) => ReactNode;
  pendingBuildingIds?: ReadonlySet<string>;
}

type MapPhase = 'choice' | 'list-only' | 'loading' | 'ready' | 'error';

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
  buildings, selectedId, onSelectionChange, renderBuildingActions, pendingBuildingIds
}: BuildingMapProps<T>): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [config, setConfig] = useState<{ kind: 'loading' | 'error' } | { kind: 'ready'; value: TileConfig }>({ kind: 'loading' });
  const [configAttempt, setConfigAttempt] = useState(0);
  const [mapPhase, setMapPhase] = useState<MapPhase>('choice');
  const [mapAttempt, setMapAttempt] = useState(0);
  const [mapExpanded, setMapExpanded] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapToggleRef = useRef<HTMLButtonElement>(null);
  const mapOptionsRef = useRef<HTMLButtonElement>(null);
  const restoreListOnlyFocus = useRef(false);
  const mapRef = useRef<BuildingMapHandle | null>(null);
  const selectionCallback = useRef(onSelectionChange);
  selectionCallback.current = onSelectionChange;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleBuildings = useMemo(() => buildings.filter(building =>
    building.name.toLocaleLowerCase().includes(normalizedQuery)), [buildings, normalizedQuery]);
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
    if (selectedId !== null && !selectionIsVisible) onSelectionChange(null);
  }, [onSelectionChange, selectedId, selectionIsVisible]);

  useEffect(() => {
    if (!mapRef.current || mapPhase !== 'ready') return;
    mapRef.current.setBuildings(visibleBuildings, selectionIsVisible ? selectedId : null);
  }, [mapPhase, selectedId, selectionIsVisible, visibleBuildings]);

  useEffect(() => {
    if (mapAttempt === 0 || config.kind !== 'ready' || !containerRef.current) return;
    let active = true;
    let failed = false;
    let created: BuildingMapHandle | undefined;
    const container = containerRef.current;
    void import('./building-map-cesium.js').then(({ createBuildingMap }) =>
      createBuildingMap(container, config.value.tileUrl, id => selectionCallback.current(id), () => {
        if (!active) return;
        failed = true;
        created?.destroy();
        if (mapRef.current === created) mapRef.current = null;
        setMapPhase('error');
      })).then(handle => {
      created = handle;
      if (!active || failed) {
        handle.destroy();
        if (active) setMapPhase('error');
        return;
      }
      mapRef.current = handle;
      setMapPhase('ready');
    }).catch(() => {
      if (active) setMapPhase('error');
    });
    return () => {
      active = false;
      if (mapRef.current === created) mapRef.current = null;
      created?.destroy();
    };
  // The attempt changes only when the user explicitly retries after a failure.
  }, [config, mapAttempt]);

  useEffect(() => {
    if (mapExpanded) mapRef.current?.resize();
  }, [mapExpanded]);

  useEffect(() => {
    if (mapPhase !== 'list-only' || !restoreListOnlyFocus.current) return;
    restoreListOnlyFocus.current = false;
    if (window.matchMedia('(max-width: 760px)').matches) mapToggleRef.current?.focus();
    else mapOptionsRef.current?.focus();
  }, [mapPhase, mapExpanded]);

  useEffect(() => () => {
    mapRef.current?.destroy();
    mapRef.current = null;
  }, []);

  const loadMap = (): void => {
    if (config.kind !== 'ready') return;
    setMapPhase('loading');
    setMapAttempt(value => value + 1);
  };
  const retryMap = (): void => {
    setMapPhase('loading');
    setMapAttempt(value => value + 1);
  };
  const continueListOnly = (): void => {
    restoreListOnlyFocus.current = true;
    setMapPhase('list-only');
    setMapExpanded(false);
  };

  return <section className="building-dashboard-layout" aria-label={text.listHeading}>
    <div className="building-list-panel">
      <h2>{text.listHeading}</h2>
      <label className="building-search">{text.searchBuildings}
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      {query && <button type="button" onClick={() => setQuery('')}>{text.clearSearch}</button>}
      {buildings.length > 0 && <ul className="building-list">
        {visibleBuildings.map(building => <li className="building-list-item" key={building.id}>
          <button type="button" className="building-select" aria-pressed={selectedId === building.id}
            aria-label={text.selectBuilding.replace('{name}', () => building.name)}
            onClick={() => onSelectionChange(building.id)}>{building.name}</button>
          <p className="building-role">{text.role}: {roleLabels[building.role]}</p>
          {pendingBuildingIds?.has(building.id.toLowerCase()) && <p role="status">{text.detailsPendingBrief}</p>}
          {!hasMapLocation(building) && <p className="building-location">{text.locationNotSet}</p>}
          {selectedId === building.id && <>
            <p className="building-selected" role="status">{text.selectedBuilding.replace('{name}', () => building.name)}</p>
            <div className="building-item-actions">{renderBuildingActions(building)}</div>
          </>}
        </li>)}
      </ul>}
      {buildings.length > 0 && visibleBuildings.length === 0 && <p role="status">{text.noSearchMatches}
      </p>}
      <button ref={mapToggleRef} className="building-map-toggle" type="button" aria-expanded={mapExpanded}
        onClick={() => setMapExpanded(value => !value)}>
        {mapExpanded ? text.mapToggleHide : text.mapToggleShow}
      </button>
    </div>
    <section className={`building-map-panel${mapExpanded ? ' building-map-panel--expanded' : ''}`}
      aria-labelledby="building-map-title">
      <h2 id="building-map-title">{text.mapHeading}</h2>
      {config.kind === 'loading' && <p role="status">{text.mapLoading}</p>}
      {config.kind === 'error' && <div role="alert">
        <p>{text.mapConfigUnavailable}</p>
        <button type="button" onClick={() => setConfigAttempt(value => value + 1)}>{text.retryMapSettings}</button>
      </div>}
      {config.kind === 'ready' && <>
        {mapPhase === 'choice' && <>
          <p>{text.mapConsent} {text.providerHost} <code>{config.value.hostname}</code>.</p>
          {config.value.hostname === 'tile.openstreetmap.org'
            ? <p><a href="https://osmfoundation.org/wiki/Privacy_Policy" target="_blank"
              rel="noopener noreferrer">{text.osmPrivacy}</a>.</p>
            : <p>{text.reviewProviderPrivacy}{' '}<a href={config.value.origin} target="_blank"
              rel="noopener noreferrer">{text.providerWebsite}</a>.</p>}
          <button type="button" onClick={loadMap}>{text.loadMap}</button>
          <button type="button" onClick={continueListOnly}>{text.listOnly}</button>
        </>}
        {mapPhase === 'list-only' && <>
          <p>{text.listOnlyMode}</p>
          <button ref={mapOptionsRef} type="button" onClick={() => setMapPhase('choice')}>{text.mapOptions}</button>
        </>}
        {mapPhase === 'loading' && <p role="status">{text.mapLoading}</p>}
        {mapPhase === 'error' && <div role="alert">
          <p>{text.mapUnavailable}</p>
          <button type="button" onClick={retryMap}>{text.retryMap}</button>
          <button type="button" onClick={continueListOnly}>{text.listOnly}</button>
        </div>}
        {(mapPhase === 'loading' || mapPhase === 'ready') &&
          <div className="building-map-viewport" ref={containerRef} role="img" aria-label={text.mapDescription} />}
        <p className="building-map-credit"><a href={config.value.attributionUrl}
          target="_blank" rel="noopener noreferrer">{config.value.attributionText}</a></p>
      </>}
    </section>
  </section>;
}
