import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Account } from '../../../shared/frontend/account.js';
import { boundedRequest, loginHref, useAccountActive } from '../../../shared/frontend/account.js';
import {
  clearBuildingSelection, isBuildingId, setBuildingSelection, subscribeToBuildingSelectionChanges, withBuildingSelection
} from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { BuildingMembers } from './building-members.js';
import { BuildingInvitations } from './building-invitations.js';
import { BuildingMap, hasMapLocation } from './building-map.js';
import type { MapBuilding } from './building-map.js';
import { dashboardText as dashboard } from './dashboard-text.en.js';
import { isRole, roleLabels } from './building-roles.js';
import {
  isDetailsRevision, PendingBuildingDetailsStore, PendingDetailsAuthorizationSuperseded
} from './pending-building-details.js';
import type { PendingBuildingDetails } from './pending-building-details.js';

type Building = MapBuilding & { detailsRevision: string };
type Location = { latitude: number | null; longitude: number | null };
type LocationValidation = { ok: true; location: Location } |
  { ok: false; message: string };

function isBuilding(value: unknown): value is Building {
  if (!value || typeof value !== 'object') return false;
  const building = value as Record<string, unknown>;
  return isBuildingId(building.id) && typeof building.name === 'string' &&
    building.name.trim().length > 0 && isRole(building.role) && isDetailsRevision(building.detailsRevision) &&
    (building.latitude === null && building.longitude === null ||
      typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
      building.latitude >= -90 && building.latitude <= 90 &&
      typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
      building.longitude >= -180 && building.longitude <= 180);
}

function isBuildingDetails(value: unknown, buildingId?: string): value is {
  id: string; name: string; latitude: number | null; longitude: number | null; detailsRevision: string;
} {
  if (!value || typeof value !== 'object') return false;
  const building = value as Record<string, unknown>;
  return isBuildingId(building.id) && (buildingId === undefined || building.id.toLowerCase() === buildingId.toLowerCase()) &&
    typeof building.name === 'string' && building.name.trim().length > 0 && isDetailsRevision(building.detailsRevision) &&
    (building.latitude === null && building.longitude === null ||
      typeof building.latitude === 'number' && Number.isFinite(building.latitude) &&
      building.latitude >= -90 && building.latitude <= 90 &&
      typeof building.longitude === 'number' && Number.isFinite(building.longitude) &&
      building.longitude >= -180 && building.longitude <= 180);
}

function sortBuildings(buildings: Building[]): Building[] {
  return buildings.slice().sort((left, right) =>
    left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

function validateLocation(latitudeText: string, longitudeText: string): LocationValidation {
  const latitudeValue = latitudeText.trim();
  const longitudeValue = longitudeText.trim();
  if (!latitudeValue && !longitudeValue)
    return { ok: true, location: { latitude: null, longitude: null } };
  if (!latitudeValue || !longitudeValue)
    return { ok: false, message: dashboard.coordinatesPaired };
  const latitude = Number(latitudeValue);
  const longitude = Number(longitudeValue);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180)
    return { ok: false, message: dashboard.coordinatesInvalid };
  return { ok: true, location: { latitude, longitude } };
}

async function problemType(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === 'object' && 'type' in body ? body.type : null;
  } catch { return null; }
}

async function authorizePendingDetails(
  store: PendingBuildingDetailsStore, buildings: readonly Building[], current: () => boolean
): Promise<number> {
  const ids = buildings.map(building => building.id);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!current()) throw new Error('Building list changed during hashing');
    try {
      const version = await store.authorize(ids);
      if (!current()) throw new Error('Building list changed during hashing');
      store.assertAuthorized(ids, version);
      return version;
    } catch (error) {
      if (!(error instanceof PendingDetailsAuthorizationSuperseded) || attempt > 0) throw error;
    }
  }
  throw new Error('Building identity hashes were superseded');
}

export function Dashboard({ account }: { account: Account }): React.JSX.Element {
  const accountActive = useAccountActive();
  const [buildings, setBuildings] = useState<Building[] | null>(null);
  const buildingsRef = useRef<Building[] | null>(null);
  const selectionInitialized = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [buildingError, setBuildingError] = useState(false);
  const [selectionUnavailable, setSelectionUnavailable] = useState(false);
  const [newBuildingName, setNewBuildingName] = useState('');
  const [newLatitude, setNewLatitude] = useState('');
  const [newLongitude, setNewLongitude] = useState('');
  const [createError, setCreateError] = useState('');
  const [detailsMessage, setDetailsMessage] = useState('');
  const [createValidationError, setCreateValidationError] = useState('');
  const [creationUncertain, setCreationUncertain] = useState(false);
  const [creating, setCreating] = useState(false);
  const [retry, setRetry] = useState(0);
  const [editingBuildingId, setEditingBuildingId] = useState<string | null>(null);
  const editingBuildingIdRef = useRef<string | null>(null);
  editingBuildingIdRef.current = editingBuildingId;
  const editNameRef = useRef<HTMLInputElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const checkDetailsRef = useRef<HTMLButtonElement>(null);
  const restoreEditFocus = useRef(false);
  const pendingDetailsFocus = useRef<'name' | 'check' | null>(null);
  const [editName, setEditName] = useState('');
  const [editLatitude, setEditLatitude] = useState('');
  const [editLongitude, setEditLongitude] = useState('');
  const [editRevision, setEditRevision] = useState('');
  const [editError, setEditError] = useState<'validation' | 'mfa' | 'check-mfa' | 'access' | 'failed' | 'check-failed' | ''>('');
  const [editValidationMessage, setEditValidationMessage] = useState('');
  const [savingDetails, setSavingDetails] = useState(false);
  const [checkingDetails, setCheckingDetails] = useState(false);
  const [hashingDetails, setHashingDetails] = useState(0);
  const [storageAccount, setStorageAccount] = useState<string | null>(null);
  const [detailsStorageError, setDetailsStorageError] = useState(false);
  const pendingStore = useRef<PendingBuildingDetailsStore | null>(null);
  const detailsScope = useRef<{ accountId: string; active: boolean; controller: AbortController } | null>(null);
  const currentIdentity = useRef({ accountId: account.userId, active: accountActive });
  currentIdentity.current = { accountId: account.userId, active: accountActive };
  const [uncertainDetails, setUncertainDetails] = useState<Map<string, {
    kind: 'uncertain' | 'conflict'; revision: string;
  }>>(() => new Map());

  const authorizeDisplayedDetails = useCallback(async (
    store: PendingBuildingDetailsStore, items: readonly Building[], current: () => boolean
  ): Promise<number> => {
    const scope = detailsScope.current;
    if (!scope?.active || pendingStore.current !== store)
      throw new Error('Building identity changed during hashing');
    setHashingDetails(value => value + 1);
    try { return await authorizePendingDetails(store, items, current); }
    finally {
      if (scope.active && detailsScope.current === scope)
        setHashingDetails(value => Math.max(0, value - 1));
    }
  }, []);

  const observePendingDetails = useCallback((markers: PendingBuildingDetails[]): void => {
    // Removal in another tab does not refresh this tab's draft. Only an explicit check does.
    if (markers.some(marker => marker.buildingId === selectedIdRef.current?.toLowerCase()))
      setDetailsMessage('');
    setUncertainDetails(current => {
      const next = new Map(current);
      for (const marker of markers)
        if (!next.has(marker.buildingId))
          next.set(marker.buildingId, { kind: 'uncertain', revision: marker.revision });
      return next;
    });
  }, []);

  useEffect(() => {
    const scope = { accountId: account.userId, active: true, controller: new AbortController() };
    detailsScope.current = scope;
    pendingStore.current = null;
    setStorageAccount(null);
    setDetailsStorageError(false);
    setUncertainDetails(new Map());
    setEditingBuildingId(null);
    setEditError('');
    setDetailsMessage('');
    setSavingDetails(false);
    setCheckingDetails(false);
    setHashingDetails(0);
    pendingDetailsFocus.current = null;
    const synchronize = (): void => {
      if (!scope.active || !pendingStore.current?.ready) return;
      try {
        if (!buildingsRef.current) return;
        pendingStore.current.assertAuthorized(buildingsRef.current.map(building => building.id));
        observePendingDetails(pendingStore.current.list());
      } catch { setDetailsStorageError(true); }
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key.startsWith(pendingStore.current?.prefix ?? 'devices:building-details-pending-v1:'))
        synchronize();
    };
    window.addEventListener('storage', onStorage);
    if (accountActive) {
      pendingStore.current = new PendingBuildingDetailsStore();
      setStorageAccount(scope.accountId);
    }
    return () => {
      scope.active = false;
      scope.controller.abort();
      window.removeEventListener('storage', onStorage);
    };
  }, [account.userId, accountActive, observePendingDetails]);

  useEffect(() => {
    if (editingBuildingId) editNameRef.current?.focus();
    else if (restoreEditFocus.current) {
      restoreEditFocus.current = false;
      editButtonRef.current?.focus();
    }
  }, [editingBuildingId]);

  useEffect(() => {
    if (savingDetails || checkingDetails || !pendingDetailsFocus.current) return;
    if (pendingDetailsFocus.current === 'name') editNameRef.current?.focus();
    else checkDetailsRef.current?.focus();
    pendingDetailsFocus.current = null;
  }, [savingDetails, checkingDetails, editingBuildingId, uncertainDetails, detailsStorageError]);

  const syncSelection = useCallback((items: Building[]): void => {
    const requested = new URLSearchParams(window.location.search).get('buildingId');
    if (requested === null) {
      const first = selectionInitialized.current ? null : items[0]?.id ?? null;
      selectionInitialized.current = true;
      setSelectedId(first);
      setSelectionUnavailable(false);
      if (first) setBuildingSelection(first, 'replace');
      return;
    }
    selectionInitialized.current = true;
    const building = isBuildingId(requested)
      ? items.find(item => item.id.toLowerCase() === requested.toLowerCase())
      : undefined;
    setSelectedId(building?.id ?? null);
    setSelectionUnavailable(!building);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    buildingsRef.current = null;
    setBuildings(null);
    setBuildingError(false);
    if (!accountActive || storageAccount !== account.userId) return () => { active = false; controller.abort(); };
    void boundedRequest('/api/building-control/buildings', {
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    }, async response => {
      if (response.status === 401)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (!response.ok) throw new Error('Building list request failed');
      const body: unknown = await response.json();
      if (!Array.isArray(body) || !body.every(isBuilding))
        throw new Error('Building list response was invalid');
      return sortBuildings(body);
    }).then(async ordered => {
      if (!active) return;
      const store = pendingStore.current;
      try {
        if (!store) throw new Error('Pending details storage is unavailable');
        const authorization = await authorizeDisplayedDetails(store, ordered, () => active && pendingStore.current === store);
        if (!active) return;
        store.assertAuthorized(ordered.map(building => building.id), authorization);
        observePendingDetails(store.list());
      } catch {
        if (!active) return;
        setDetailsStorageError(true);
      }
      if (!active) return;
      buildingsRef.current = ordered;
      setBuildings(ordered);
      setCreationUncertain(false);
      syncSelection(ordered);
    }).catch(() => {
      if (active) {
        buildingsRef.current = null;
        setBuildings([]);
        setBuildingError(true);
      }
    });
    return () => { active = false; controller.abort(); };
  }, [accountActive, account.userId, retry, syncSelection, storageAccount, observePendingDetails, authorizeDisplayedDetails]);

  useEffect(() => {
    if (!buildings) return;
    return subscribeToBuildingSelectionChanges(() => syncSelection(buildingsRef.current ?? buildings));
  }, [buildings, syncSelection]);

  const selectBuilding = (buildingId: string | null): void => {
    setSelectedId(buildingId);
    setSelectionUnavailable(false);
    setEditingBuildingId(null);
    setEditError('');
    setDetailsMessage('');
    if (buildingId) {
      setBuildingSelection(buildingId);
      return;
    }
    clearBuildingSelection();
  };

  const createBuilding = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const createScope = detailsScope.current;
    if (creating || buildings === null || buildingError || creationUncertain) return;
    const name = newBuildingName.trim();
    const location = validateLocation(newLatitude, newLongitude);
    if (!name) {
      setCreateValidationError(dashboard.nameRequired);
      return;
    }
    if (!location.ok) {
      setCreateValidationError(location.message);
      return;
    }
    setCreating(true);
    setCreateError('');
    setCreateValidationError('');
    try {
      const { response, body } = await boundedRequest('/api/building-control/buildings', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF': '1' },
        body: JSON.stringify({ name, ...location.location })
      }, async response => {
        if (response.status === 409) {
          let body: unknown = {};
          try { body = await response.json(); } catch { /* use the generic conflict state */ }
          return { response, body };
        }
        return { response, body: response.ok ? await response.json() as unknown : null };
      });
      if (!createScope?.active || !currentIdentity.current.active ||
          createScope.accountId !== currentIdentity.current.accountId) return;
      if (response.status === 401)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 409) {
        const type = body && typeof body === 'object' && 'type' in body ? body.type : undefined;
        setCreateError(type === 'urn:devices:problem:building-limit-reached'
          ? text.buildingLimitReached : text.buildingCreationConflict);
        return;
      }
      if (!response.ok || !isBuildingDetails(body))
        throw new Error('Building creation failed');
      const created = body;
      if (buildingsRef.current === null) {
        setRetry(value => value + 1);
      } else {
        const ordered = sortBuildings([...buildingsRef.current, { ...created, role: 'owner' }]);
        const scope = createScope;
        try {
          if (!pendingStore.current) throw new Error('Pending details storage is unavailable');
          const authorization = await authorizeDisplayedDetails(pendingStore.current, ordered,
            () => !!scope?.active && scope.accountId === currentIdentity.current.accountId);
          if (!scope?.active || scope.accountId !== currentIdentity.current.accountId) return;
          pendingStore.current.assertAuthorized(ordered.map(building => building.id), authorization);
          observePendingDetails(pendingStore.current.list());
        } catch {
          if (!scope?.active || scope.accountId !== currentIdentity.current.accountId) return;
          setDetailsStorageError(true);
        }
        if (buildingsRef.current === null) {
          setRetry(value => value + 1);
        } else {
          const latest = sortBuildings([...buildingsRef.current, { ...created, role: 'owner' }]);
          try { pendingStore.current?.assertAuthorized(latest.map(building => building.id)); }
          catch { setDetailsStorageError(true); }
          buildingsRef.current = latest;
          setBuildings(latest);
          setBuildingError(false);
        }
      }
      setSelectionUnavailable(false);
      setSelectedId(created.id);
      setBuildingSelection(created.id);
      setNewBuildingName('');
      setNewLatitude('');
      setNewLongitude('');
    } catch {
      setCreationUncertain(true);
      setCreateError(text.buildingCreationUnavailable);
    } finally {
      setCreating(false);
    }
  };

  const beginEdit = (building: Building): void => {
    setEditingBuildingId(building.id);
    setEditName(building.name);
    setEditLatitude(building.latitude === null ? '' : String(building.latitude));
    setEditLongitude(building.longitude === null ? '' : String(building.longitude));
    setEditRevision(building.detailsRevision);
    setEditError('');
    setEditValidationMessage('');
    setDetailsMessage('');
  };

  const saveDetails = async (event: FormEvent<HTMLFormElement>, building: Building): Promise<void> => {
    event.preventDefault();
    const scope = detailsScope.current;
    const store = pendingStore.current;
    const current = (): boolean => !!scope?.active && currentIdentity.current.active &&
      scope.accountId === currentIdentity.current.accountId;
    if (savingDetails || checkingDetails || hashingDetails > 0 || uncertainDetails.has(building.id.toLowerCase()) ||
        detailsStorageError || !current() || !store || !scope) return;
    const name = editName.trim();
    const location = validateLocation(editLatitude, editLongitude);
    if (!name) {
      setEditError('validation');
      setEditValidationMessage(dashboard.nameRequired);
      return;
    }
    if (!location.ok) {
      setEditError('validation');
      setEditValidationMessage(location.message);
      return;
    }
    setSavingDetails(true);
    setEditError('');
    setDetailsMessage('');
    setEditValidationMessage('');
    let marker: PendingBuildingDetails;
    const revision = editRevision;
    try {
      if (!buildingsRef.current) throw new Error('The building list is unavailable');
      store.assertAuthorized(buildingsRef.current.map(item => item.id));
      const pending = store.list(building.id);
      if (pending.length) {
        observePendingDetails(pending);
        pendingDetailsFocus.current = 'check';
        setSavingDetails(false);
        return;
      }
      // No await between durable registration and dispatch. A concurrent check must advance
      // this original revision, fencing even a PUT that has not reached the server yet.
      marker = store.add(building.id, revision);
    } catch {
      setDetailsStorageError(true);
      pendingDetailsFocus.current = 'check';
      setSavingDetails(false);
      return;
    }
    const retainPending = (kind: 'uncertain' | 'conflict' = 'uncertain'): void => {
      if (!current()) return;
      if (editingBuildingIdRef.current === building.id) pendingDetailsFocus.current = 'check';
      setUncertainDetails(value => new Map(value).set(building.id.toLowerCase(), { kind, revision }));
    };
    const clearOwnMarker = (): void => {
      try {
        store.remove(marker);
        observePendingDetails(store.list(building.id));
      } catch {
        if (current()) setDetailsStorageError(true);
        throw new Error('Pending details storage failed');
      }
    };
    try {
      const { response, body, type } = await boundedRequest(
        `/api/building-control/buildings/${encodeURIComponent(building.id)}`, {
          method: 'PUT',
          signal: scope.controller.signal,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CSRF': '1' },
          body: JSON.stringify({ name, ...location.location, detailsRevision: revision })
        }, async response => ({
          response,
          body: response.ok ? await response.json() as unknown : null,
          type: response.ok ? null : await problemType(response)
        }));
      if (!current()) return;
      if (response.status === 401)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403 && type === 'urn:devices:problem:mfa-required') {
        clearOwnMarker();
        if (editingBuildingIdRef.current === building.id) setEditError('mfa');
        return;
      }
      if (response.status === 403 || response.status === 404) {
        retainPending();
        if (editingBuildingIdRef.current === building.id) setEditError('access');
        return;
      }
      if (response.status === 409 && type === 'urn:devices:problem:building-details-conflict') {
        clearOwnMarker();
        retainPending('conflict');
        return;
      }
      if (!response.ok || !isBuildingDetails(body, building.id) ||
          BigInt(body.detailsRevision) <= BigInt(revision)) {
        retainPending();
        return;
      }
      clearOwnMarker();
      const updated = body;
      if (buildingsRef.current === null) {
        setRetry(value => value + 1);
      } else {
        const ordered = sortBuildings(buildingsRef.current.map(item =>
          item.id === building.id ? { ...item, ...updated } : item));
        buildingsRef.current = ordered;
        setBuildings(ordered);
      }
      if (editingBuildingIdRef.current === building.id) {
        restoreEditFocus.current = true;
        setEditingBuildingId(null);
        setEditError('');
        setDetailsMessage(dashboard.detailsSaved);
      }
    } catch {
      retainPending();
    } finally {
      if (current()) setSavingDetails(false);
    }
  };

  const checkCurrentDetails = async (building: Building): Promise<void> => {
    if (building.role !== 'editor' && building.role !== 'owner') return;
    const scope = detailsScope.current;
    const store = pendingStore.current;
    const current = (): boolean => !!scope?.active && currentIdentity.current.active &&
      scope.accountId === currentIdentity.current.accountId;
    const pending = uncertainDetails.get(building.id.toLowerCase());
    const showFeedback = (): boolean => editingBuildingIdRef.current === building.id ||
      (editingBuildingIdRef.current === null && selectedIdRef.current === building.id);
    if (checkingDetails || savingDetails || !current() || !store || !scope ||
        (!pending && !detailsStorageError)) return;
    setCheckingDetails(true);
    setEditError('');
    setDetailsMessage('');
    let storageFailed = false;
    const displayed = buildingsRef.current;
    let authorization: number | undefined;
    const ensureDisplayed = (): void => {
      if (!displayed || buildingsRef.current !== displayed || pendingStore.current !== store ||
          selectedIdRef.current !== building.id ||
          !displayed.some(item => item.id === building.id && (item.role === 'editor' || item.role === 'owner'))) {
        storageFailed = true;
        throw new Error('Building list changed while checking details');
      }
      try { store.assertAuthorized(displayed.map(item => item.id), authorization); }
      catch {
        storageFailed = true;
        throw new Error('Building identity hashes do not match the displayed list');
      }
    };
    const readMarkers = (): PendingBuildingDetails[] => {
      try {
        ensureDisplayed();
        return store.list(building.id);
      }
      catch {
        storageFailed = true;
        throw new Error('Pending details storage failed');
      }
    };
    try {
      if (!displayed) {
        storageFailed = true;
        throw new Error('The building list is unavailable');
      }
      try {
        authorization = await authorizeDisplayedDetails(store, displayed, () => current() &&
          buildingsRef.current === displayed && pendingStore.current === store && selectedIdRef.current === building.id);
        if (!current()) return;
        ensureDisplayed();
      } catch {
        storageFailed = true;
        throw new Error('Building identity hashes are unavailable');
      }
      const markers = readMarkers();
      observePendingDetails(markers);
      const attempts: { revision: string; marker?: PendingBuildingDetails }[] = markers.length
        ? markers.map(marker => ({ revision: marker.revision, marker }))
        : [{ revision: pending?.revision ?? editRevision }];
      let checked: Building | undefined;
      let failure: typeof editError = '';
      for (const attempt of attempts) {
        if (!current()) return;
        ensureDisplayed();
        try {
          const { response, body, type } = await boundedRequest(
            `/api/building-control/buildings/${encodeURIComponent(building.id)}/details/reconcile`, {
              method: 'POST', cache: 'no-store', credentials: 'same-origin',
              signal: scope.controller.signal,
              headers: { 'Content-Type': 'application/json', 'X-CSRF': '1' },
              body: JSON.stringify({ detailsRevision: attempt.revision })
            }, async response => ({
              response, body: response.ok ? await response.json() as unknown : null,
              type: response.ok ? null : await problemType(response)
            }));
          if (!current()) return;
          ensureDisplayed();
          if (response.status === 401)
            window.dispatchEvent(new Event('devices:authentication-required'));
          if (response.status === 403 && type === 'urn:devices:problem:mfa-required') {
            failure = 'check-mfa';
            continue;
          }
          if (response.status === 403 || response.status === 404) {
            if (failure !== 'check-mfa') failure = 'access';
            continue;
          }
          if (!response.ok || !isBuildingDetails(body, building.id) ||
              BigInt(body.detailsRevision) <= BigInt(attempt.revision))
            throw new Error('Current building details could not be loaded');
          if (attempt.marker) {
            try { store.remove(attempt.marker); }
            catch {
              storageFailed = true;
              throw new Error('Pending details storage failed');
            }
          }
          if (!checked || BigInt(body.detailsRevision) > BigInt(checked.detailsRevision))
            checked = { ...building, ...body };
        } catch {
          if (!current()) return;
          ensureDisplayed();
          if (!failure) failure = 'check-failed';
        }
      }
      if (!current()) return;
      const remaining = readMarkers();
      observePendingDetails(remaining);
      if (storageFailed) throw new Error('Pending details storage failed');
      if (failure || remaining.length || !checked) {
        if (showFeedback()) {
          setEditError(failure || 'check-failed');
          pendingDetailsFocus.current = 'check';
        }
        return;
      }
      setDetailsStorageError(false);
      const ordered = sortBuildings(displayed.map(item =>
        item.id === building.id ? { ...item, ...checked } : item));
      buildingsRef.current = ordered;
      setBuildings(ordered);
      setUncertainDetails(current => {
        const next = new Map(current);
        next.delete(building.id.toLowerCase());
        return next;
      });
      if (showFeedback()) setDetailsMessage(dashboard.detailsChecked);
      if (editingBuildingIdRef.current === building.id) {
        setEditName(checked.name);
        setEditLatitude(checked.latitude === null ? '' : String(checked.latitude));
        setEditLongitude(checked.longitude === null ? '' : String(checked.longitude));
        setEditRevision(checked.detailsRevision);
        pendingDetailsFocus.current = 'name';
      } else if (showFeedback()) {
        editButtonRef.current?.focus();
      }
    } catch {
      if (!current()) return;
      if (storageFailed) setDetailsStorageError(true);
      if (showFeedback()) {
        setEditError('check-failed');
        pendingDetailsFocus.current = 'check';
      }
    } finally {
      if (current()) setCheckingDetails(false);
    }
  };

  const selectedBuilding = buildings?.find(building => building.id === selectedId);
  const canCreate = account.permissions.includes('buildings:create');

  const renderActions = (building: Building): React.JSX.Element => {
    const canEdit = building.role === 'editor' || building.role === 'owner';
    const controlHref = withBuildingSelection('/building-control/', building.id);
    const editing = canEdit && editingBuildingId === building.id;
    const pending = uncertainDetails.get(building.id.toLowerCase());
    return <>
      <div className="building-item-actions-links">
        <a href={controlHref}>{text.control}</a>
        <a href={withBuildingSelection('/instrumentation/', building.id)}>{text.instrumentation}</a>
        {canEdit && <a href={withBuildingSelection('/building-control/?editDesign=1', building.id)}>{dashboard.editDesign}</a>}
      </div>
      {canEdit && !editing && <button ref={editButtonRef} type="button"
        onClick={() => beginEdit(building)}>{dashboard.editDetails}</button>}
      {!editing && pending && <div role="alert">
        <p>{pending.kind === 'conflict' ? dashboard.detailsConflictOutsideForm : dashboard.detailsPendingOutsideForm}</p>
        {!canEdit && <p>{dashboard.detailsPendingAccess}</p>}
        {canEdit && <button ref={checkDetailsRef} type="button" disabled={checkingDetails || savingDetails}
          onClick={() => void checkCurrentDetails(building)}>
          {checkingDetails ? dashboard.checkingDetails : dashboard.checkDetails}</button>}
      </div>}
      {canEdit && editing && <form className="building-details-form"
        aria-label={`${dashboard.editBuildingDetails}: ${building.name}`}
        onSubmit={event => void saveDetails(event, building)}>
        <h3>{dashboard.editBuildingDetails}</h3>
        <label>{dashboard.buildingName}<input ref={editNameRef} required maxLength={200} value={editName}
          disabled={savingDetails || checkingDetails} onChange={event => setEditName(event.target.value)} /></label>
        <label>{dashboard.latitude}<input type="number" min="-90" max="90" step="any" value={editLatitude}
          disabled={savingDetails || checkingDetails} onChange={event => setEditLatitude(event.target.value)} /></label>
        <label>{dashboard.longitude}<input type="number" min="-180" max="180" step="any" value={editLongitude}
          disabled={savingDetails || checkingDetails} onChange={event => setEditLongitude(event.target.value)} /></label>
        <div className="building-form-actions">
          <button type="submit" disabled={savingDetails || checkingDetails || !!pending || detailsStorageError ||
            hashingDetails > 0 || !pendingStore.current?.ready || storageAccount !== account.userId}>
            {savingDetails ? dashboard.savingDetails : dashboard.saveDetails}</button>
          <button type="button" disabled={savingDetails || checkingDetails} onClick={() => {
            restoreEditFocus.current = true;
            setEditingBuildingId(null);
          }}>{dashboard.cancel}</button>
        </div>
        {(pending || detailsStorageError) && !savingDetails && <div role="alert">
          {pending && <p>{pending.kind === 'conflict'
            ? dashboard.detailsSaveConflict : dashboard.detailsSaveUncertain}</p>}
          <button ref={checkDetailsRef} type="button" disabled={checkingDetails || savingDetails}
            onClick={() => void checkCurrentDetails(building)}>
            {checkingDetails ? dashboard.checkingDetails : dashboard.checkDetails}</button>
        </div>}
        {editError === 'validation' && <p role="alert">{editValidationMessage}</p>}
        {editError === 'failed' && <p role="alert">{dashboard.detailsSaveFailed}</p>}
      </form>}
      {(editError === 'mfa' || editError === 'check-mfa') && <p role="alert">
        {editError === 'mfa' ? dashboard.detailsMfa : dashboard.detailsCheckMfa}{' '}
        <a href={loginHref(window.location.pathname + window.location.search, true)}
          target="_blank" rel="noopener noreferrer">{text.stepUp}</a></p>}
      {editError === 'access' && <p role="alert">{dashboard.detailsAccessChanged}{' '}
        <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button></p>}
      {editError === 'check-failed' && <p role="alert">{dashboard.detailsCheckFailed}</p>}
    </>;
  };

  return <main className="shell-main">
    <h1>{text.title}</h1><p>{text.welcome}</p>
    {detailsStorageError && <p role="alert">{dashboard.detailsStorageFailed}</p>}
    {canCreate && <section className="shell-panel" aria-labelledby="add-building-title">
      <h2 id="add-building-title">{text.addBuilding}</h2>
      <form aria-label={text.addBuilding} onSubmit={event => void createBuilding(event)}>
        <label>{text.newBuildingName}<input value={newBuildingName} maxLength={200} required
          disabled={creating || buildings === null || buildingError || creationUncertain}
          onChange={event => setNewBuildingName(event.target.value)} /></label>
        <fieldset className="building-location-fields">
          <legend>{dashboard.addBuildingCoordinates}</legend>
          <label>{dashboard.latitude}<input type="number" min="-90" max="90" step="any" value={newLatitude}
            disabled={creating || buildings === null || buildingError || creationUncertain}
            onChange={event => setNewLatitude(event.target.value)} /></label>
          <label>{dashboard.longitude}<input type="number" min="-180" max="180" step="any" value={newLongitude}
            disabled={creating || buildings === null || buildingError || creationUncertain}
            onChange={event => setNewLongitude(event.target.value)} /></label>
        </fieldset>
        <button type="submit" disabled={creating || buildings === null || buildingError || creationUncertain}>
          {creating ? text.creatingBuilding : text.addBuilding}
        </button>
        {createValidationError && <p role="alert">{createValidationError}</p>}
        {createError && <p role="alert">{createError === text.buildingCreationUnavailable && !creationUncertain && !buildingError
          ? text.buildingCreationCheckList : createError}
          {creationUncertain && !buildingError && <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>}
        </p>}
      </form>
    </section>}
    {buildings === null && <p role="status">{text.buildingsLoading}</p>}
    {buildingError && <p role="alert">{text.buildingsUnavailable}
      <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>
    </p>}
    {selectionUnavailable && <p role="alert">{text.selectedBuildingUnavailable}</p>}
    {buildings?.length === 0 && !buildingError && <p role="status">{text.noBuildings}</p>}
    {detailsMessage && <p role="status">{detailsMessage}</p>}
    {buildings && buildings.length > 0 && !buildingError && <BuildingMap buildings={buildings} selectedId={selectedId}
      onSelectionChange={selectBuilding} renderBuildingActions={renderActions}
      pendingBuildingIds={new Set(uncertainDetails.keys())} />}
    <BuildingInvitations emailVerified={account.emailVerified}
      onAccepted={() => setRetry(value => value + 1)} />
    {selectedBuilding && !buildingError && <BuildingMembers key={selectedBuilding.id}
      buildingId={selectedBuilding.id} accountId={account.userId}
      onMembershipChanged={() => setRetry(value => value + 1)} />}
    {selectedBuilding && <p className="selected-building-name">
      {text.selectedBuildingName}: <strong>{selectedBuilding.name}</strong> · {dashboard.role}: {roleLabels[selectedBuilding.role]}
      {!hasMapLocation(selectedBuilding) && <> · {dashboard.locationNotSet}</>}
    </p>}
  </main>;
}
