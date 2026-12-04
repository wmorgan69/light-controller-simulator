import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import DomainOutlinedIcon from '@mui/icons-material/DomainOutlined';
import LightbulbOutlinedIcon from '@mui/icons-material/LightbulbOutlined';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import AddLocationAltOutlinedIcon from '@mui/icons-material/AddLocationAltOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import MapOutlinedIcon from '@mui/icons-material/MapOutlined';
import ViewListOutlinedIcon from '@mui/icons-material/ViewListOutlined';
import CloseIcon from '@mui/icons-material/Close';
import PrivacyTipOutlinedIcon from '@mui/icons-material/PrivacyTipOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import type { Account } from '../../../shared/frontend/account.js';
import { boundedRequest, useAccountActive } from '../../../shared/frontend/account.js';
import { MfaVerification, useMfaPopup } from '../../../shared/frontend/mfa-popup.js';
import {
  clearBuildingSelection, isBuildingId, setBuildingSelection, subscribeToBuildingSelectionChanges, withBuildingSelection
} from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { hasPendingNavigation, navigate, useNavigationGuard } from '../../../shared/frontend/navigation.js';
import { BuildingInvitations } from './building-invitations.js';
import { PendingSelfLeaves } from './pending-self-leaves.js';
import { BuildingMap, hasMapLocation, parseTileConfig } from './building-map.js';
import type { MapBuilding, MapLocation, TileConfig } from './building-map.js';
import { useBuildingStatuses } from './building-status.js';
import { dashboardText as dashboard } from './dashboard-text.en.js';
import { isRole, roleLabels } from './building-roles.js';
import {
  isDetailsRevision, PendingBuildingDetailsStore, PendingDetailsAuthorizationSuperseded
} from './pending-building-details.js';
import type { PendingBuildingDetails } from './pending-building-details.js';

type Building = MapBuilding & { detailsRevision: string };
type Location = { latitude: number | null; longitude: number | null };
type DetailsDraft = { name: string; latitude: string; longitude: string };
type EditEligibility = 'checking' | 'allowed' | 'access' | 'failed';
type LocationValidation = { ok: true; location: Location } |
  { ok: false; message: string };

const mapChoiceKey = 'devices.map-choice.v1';
type MapChoice = { kind: 'list' } | { kind: 'map'; origin: string };

function readMapChoice(): { choice: MapChoice | null; failed: boolean } {
  try {
    const raw = window.localStorage.getItem(mapChoiceKey);
    if (!raw) return { choice: null, failed: false };
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && 'kind' in value) {
      if (value.kind === 'list') return { choice: { kind: 'list' }, failed: false };
      if (value.kind === 'map' && 'origin' in value && typeof value.origin === 'string')
        return { choice: { kind: 'map', origin: value.origin }, failed: false };
    }
    return { choice: null, failed: false };
  } catch {
    return { choice: null, failed: true };
  }
}

function isBuilding(value: unknown): value is Building {
  if (!value || typeof value !== 'object') return false;
  const building = value as Record<string, unknown>;
  return isBuildingId(building.id) && typeof building.name === 'string' &&
    building.name.trim().length > 0 && isRole(building.role) && isDetailsRevision(building.detailsRevision) &&
    (building.floorCount === undefined || typeof building.floorCount === 'number' &&
      Number.isSafeInteger(building.floorCount) && building.floorCount >= 1 && building.floorCount <= 10) &&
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
  const [storedChoice] = useState(readMapChoice);
  const [mapChoice, setMapChoice] = useState<MapChoice | null>(storedChoice.choice);
  const [mapChoiceStorageFailed, setMapChoiceStorageFailed] = useState(storedChoice.failed);
  const [mapConfig, setMapConfig] = useState<{ kind: 'loading' | 'error' } | { kind: 'ready'; value: TileConfig }>({ kind: 'loading' });
  const [mapConfigAttempt, setMapConfigAttempt] = useState(0);
  const [mapPrivacyOpen, setMapPrivacyOpen] = useState(false);
  const [mapRequestsMayBeQueued, setMapRequestsMayBeQueued] = useState(false);
  const privacyHeadingRef = useRef<HTMLHeadingElement>(null);
  const choiceHeadingRef = useRef<HTMLHeadingElement>(null);
  const choiceLoadingRef = useRef<HTMLParagraphElement>(null);
  const privacyTriggerRef = useRef<HTMLElement | null>(null);
  const dashboardTitleRef = useRef<HTMLHeadingElement>(null);
  const focusDashboard = useRef(false);
  const showMapChoice = mapChoice === null || mapChoice.kind === 'map' &&
    (mapConfig.kind !== 'ready' || mapChoice.origin !== mapConfig.value.origin);
  const validatingMapChoice = mapChoice?.kind === 'map' && mapConfig.kind === 'loading';
  const mapEnabled = !showMapChoice && mapChoice?.kind === 'map';
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setMapConfig({ kind: 'loading' });
    void boundedRequest('/map/config', { cache: 'no-store', credentials: 'same-origin', signal: controller.signal },
      async response => {
        if (!response.ok) throw new Error('Map configuration request failed');
        return parseTileConfig(await response.json() as unknown);
      }).then(value => {
      if (current) setMapConfig({ kind: 'ready', value });
    }).catch(() => {
      if (current) setMapConfig({ kind: 'error' });
    });
    return () => { current = false; controller.abort(); };
  }, [mapConfigAttempt]);
  useEffect(() => {
    if (mapPrivacyOpen) privacyHeadingRef.current?.focus();
  }, [mapPrivacyOpen]);
  useEffect(() => {
    if (validatingMapChoice) {
      focusDashboard.current = true;
      choiceLoadingRef.current?.focus();
    } else if (showMapChoice) choiceHeadingRef.current?.focus();
  }, [showMapChoice, validatingMapChoice]);
  useEffect(() => {
    if (!showMapChoice && focusDashboard.current) {
      focusDashboard.current = false;
      dashboardTitleRef.current?.focus();
    }
  }, [showMapChoice]);
  useEffect(() => {
    const synchronizeRevocation = (event: StorageEvent): void => {
      if (event.key !== mapChoiceKey && event.key !== null) return;
      if (mapChoice?.kind !== 'map') return;
      try { if (event.storageArea !== window.localStorage) return; }
      catch {
        setMapChoiceStorageFailed(true);
        setMapChoice({ kind: 'list' });
        if (mapEnabled) setMapRequestsMayBeQueued(true);
        return;
      }
      const saved = readMapChoice();
      if (saved.failed) setMapChoiceStorageFailed(true);
      if (saved.choice?.kind === 'map' && saved.choice.origin === mapChoice.origin) return;
      if (mapEnabled) setMapRequestsMayBeQueued(true);
      setMapChoice({ kind: 'list' });
    };
    window.addEventListener('storage', synchronizeRevocation);
    return () => window.removeEventListener('storage', synchronizeRevocation);
  }, [mapChoice, mapEnabled]);
  const chooseMap = (kind: 'map' | 'list'): void => {
    let next: MapChoice;
    if (kind === 'list') next = { kind: 'list' };
    else {
      if (mapConfig.kind !== 'ready') return;
      next = { kind: 'map', origin: mapConfig.value.origin };
    }
    if (kind === 'list') {
      if (mapEnabled) setMapRequestsMayBeQueued(true);
      try { window.localStorage.removeItem(mapChoiceKey); } catch { /* The write below may still succeed. */ }
    } else setMapRequestsMayBeQueued(false);
    let savedSuccessfully = false;
    try {
      const saved = JSON.stringify(next);
      window.localStorage.setItem(mapChoiceKey, saved);
      if (window.localStorage.getItem(mapChoiceKey) !== saved) throw new Error('Map choice not saved');
      setMapChoiceStorageFailed(false);
      savedSuccessfully = true;
    } catch {
      setMapChoiceStorageFailed(true);
    }
    if (showMapChoice) focusDashboard.current = true;
    setMapChoice(next);
    if (mapPrivacyOpen) {
      setMapPrivacyOpen(false);
      requestAnimationFrame(restoreMapPrivacyFocus);
    } else if (!showMapChoice && mapChoiceStorageFailed && savedSuccessfully)
      requestAnimationFrame(() => dashboardTitleRef.current?.focus());
  };
  const openMapPrivacy = (trigger: HTMLElement): void => {
    privacyTriggerRef.current = trigger;
    setMapPrivacyOpen(true);
  };
  const restoreMapPrivacyFocus = (): void => {
    const usable = (element: HTMLElement): boolean => !element.closest('[hidden], [inert]');
    const trigger = privacyTriggerRef.current?.isConnected && usable(privacyTriggerRef.current)
      ? privacyTriggerRef.current : Array.from(dashboardRootRef.current
        ?.querySelectorAll<HTMLElement>('[data-map-privacy-trigger]') ?? []).find(usable);
    (trigger ?? dashboardTitleRef.current)?.focus();
  };
  const closeMapPrivacy = (): void => {
    setMapPrivacyOpen(false);
    requestAnimationFrame(restoreMapPrivacyFocus);
  };
  const [buildings, setBuildings] = useState<Building[] | null>(null);
  const buildingsRef = useRef<Building[] | null>(null);
  const selectionInitialized = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const dashboardRootRef = useRef<HTMLElement>(null);
  const [buildingError, setBuildingError] = useState(false);
  const [buildingsVerified, setBuildingsVerified] = useState(false);
  const buildingIds = useMemo(() => buildings?.map(building => building.id) ?? [], [buildings]);
  const buildingStatuses = useBuildingStatuses(
    buildingIds, accountActive && buildingsVerified && !buildingError
  );
  const [selectionUnavailable, setSelectionUnavailable] = useState(false);
  const [selectionMessage, setSelectionMessage] = useState('');
  const [newBuildingName, setNewBuildingName] = useState('');
  const [newLatitude, setNewLatitude] = useState('');
  const [newLongitude, setNewLongitude] = useState('');
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createMessage, setCreateMessage] = useState('');
  const [createdEditorBuildingId, setCreatedEditorBuildingId] = useState<string | null>(null);
  const [detailsMessage, setDetailsMessage] = useState('');
  const [createValidationError, setCreateValidationError] = useState('');
  const [creationUncertain, setCreationUncertain] = useState(false);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(creating);
  creatingRef.current = creating;
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const createNameRef = useRef<HTMLInputElement>(null);
  const locationPickButtonRef = useRef<HTMLButtonElement>(null);
  const editLatitudeRef = useRef<HTMLInputElement>(null);
  const focusLatitudeAfterPickerExit = useRef(false);
  const restoreCreateFocus = useRef(false);
  const [retry, setRetry] = useState(0);
  const [createdBuildingSelection, setCreatedBuildingSelection] = useState<{ id: string; accountId: string } | null>(null);
  const [editingBuildingId, setEditingBuildingId] = useState<string | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [locationPicking, setLocationPicking] = useState(false);
  const mfa = useMfaPopup(`${account.userId}:${selectedId}`, accountActive);
  const editingBuildingIdRef = useRef<string | null>(null);
  editingBuildingIdRef.current = editingBuildingId;
  const editNameRef = useRef<HTMLInputElement>(null);
  const editEligibilityRef = useRef<HTMLDivElement>(null);
  const editFocusPending = useRef(false);
  const [preflight, setPreflight] = useState<{
    key: string; eligibility: EditEligibility; mfaRequired: boolean;
  }>({ key: '', eligibility: 'checking', mfaRequired: false });
  const [eligibilityRetry, setEligibilityRetry] = useState(0);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [editError, setEditError] = useState<'validation' | 'mfa' | 'check-mfa' | 'access' | 'failed' | 'check-failed' | ''>('');
  const [recoveringDetailsMfa, setRecoveringDetailsMfa] = useState(false);
  const [detailsMfaPrompt, setDetailsMfaPrompt] = useState(false);
  const [detailsMfaVerified, setDetailsMfaVerified] = useState(false);
  const selectedBuilding = buildings?.find(building => building.id === selectedId);
  // Every input that could invalidate an editing capability is part of the key, so a result
  // computed for another account, building, role, suspension or catalog load is never applied.
  const preflightKey = selectedBuilding && (selectedBuilding.role === 'editor' || selectedBuilding.role === 'owner') &&
    accountActive && buildingsVerified && !buildingError
    ? JSON.stringify([account.userId, selectedBuilding.id, selectedBuilding.role, eligibilityRetry]) : '';
  const preflightKeyRef = useRef(preflightKey);
  preflightKeyRef.current = preflightKey;
  const preflightGeneration = useRef(0);
  const preflightWanted = moreOpen || (editingBuildingId !== null && editingBuildingId === selectedId) ||
    (detailsMfaPrompt && recoveringDetailsMfa) || (editError === 'check-mfa' && recoveringDetailsMfa);
  const editEligibility: EditEligibility = preflightKey && preflight.key === preflightKey
    ? preflight.eligibility : 'checking';
  const editorMfaRequired = preflightKey && preflight.key === preflightKey && preflight.mfaRequired;
  const checkDetailsRef = useRef<HTMLButtonElement>(null);
  const restoreEditFocus = useRef(false);
  const restoreMoreOrSearchFocus = useRef(false);
  const pendingDetailsFocus = useRef<'name' | 'check' | null>(null);
  const [editName, setEditName] = useState('');
  const [editLatitude, setEditLatitude] = useState('');
  const [editLongitude, setEditLongitude] = useState('');
  const [editBaseline, setEditBaseline] = useState<DetailsDraft | null>(null);
  const [editRevision, setEditRevision] = useState('');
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
  const editLocationPreview = useMemo((): MapLocation | null => {
    if (editingBuildingId !== selectedId || !editBaseline ||
        editLatitude === editBaseline.latitude && editLongitude === editBaseline.longitude) return null;
    const location = validateLocation(editLatitude, editLongitude);
    return location.ok && location.location.latitude !== null && location.location.longitude !== null
      ? { latitude: location.location.latitude, longitude: location.location.longitude }
      : null;
  }, [editBaseline, editLatitude, editLongitude, editingBuildingId, selectedId]);
  const mapLocationPicking = locationPicking && moreOpen && editingBuildingId === selectedId &&
    (editEligibility === 'allowed' || editEligibility === 'checking') &&
    accountActive && buildingsVerified && !buildingError && !savingDetails && !checkingDetails;
  const [uncertainDetails, setUncertainDetails] = useState<Map<string, {
    kind: 'uncertain' | 'conflict'; revision: string;
  }>>(() => new Map());
  const dirtyCreationDraft =
    newBuildingName.length > 0 || newLatitude.length > 0 || newLongitude.length > 0;
  const dirtyDetailsDraft = editingBuildingId !== null && (editBaseline === null ||
    editName !== editBaseline.name || editLatitude !== editBaseline.latitude ||
    editLongitude !== editBaseline.longitude);
  const selectedDetailsPending = selectedId !== null &&
    uncertainDetails.has(selectedId.toLowerCase());
  useNavigationGuard(
    creating || savingDetails || checkingDetails || creationUncertain || detailsStorageError || selectedDetailsPending
      ? 'pending'
      : dirtyCreationDraft || dirtyDetailsDraft ? 'dirty' : 'clean'
  );
  const focusMoreOrSearch = useCallback((): void => {
    if (moreButtonRef.current?.isConnected) {
      moreButtonRef.current.focus();
      return;
    }
    const root = dashboardRootRef.current;
    const search = root?.querySelector<HTMLInputElement>('.building-search input[type="search"]');
    if (search) {
      search.focus();
      return;
    }
    const status = root?.querySelector<HTMLElement>(
      '.building-list-panel [role="status"], .building-list-panel [role="alert"]'
    );
    if (status) {
      status.tabIndex = -1;
      status.focus();
    }
  }, []);

  const handleMapReadyChange = useCallback((ready: boolean, loading = false): void => {
    setMapReady(ready);
    if (!ready && !loading) setLocationPicking(false);
  }, []);

  const handleMapLocationPick = useCallback((location: MapLocation): void => {
    if (savingDetails || checkingDetails) return;
    focusLatitudeAfterPickerExit.current = true;
    setEditLatitude(String(Number(location.latitude.toFixed(6))));
    setEditLongitude(String(Number(location.longitude.toFixed(6))));
    setEditValidationMessage('');
    setEditError(current => current === 'validation' ? '' : current);
    setLocationPicking(false);
  }, [checkingDetails, savingDetails]);

  const cancelLocationPick = useCallback((): void => {
    setLocationPicking(false);
    locationPickButtonRef.current?.focus();
  }, []);

  const enterManualCoordinateEntry = useCallback((): void => {
    focusLatitudeAfterPickerExit.current = true;
    setLocationPicking(false);
  }, []);

  useEffect(() => {
    if (!moreOpen || editingBuildingId === null || editingBuildingId !== selectedId)
      setLocationPicking(false);
  }, [editingBuildingId, moreOpen, selectedId]);

  useEffect(() => {
    if (!locationPicking && focusLatitudeAfterPickerExit.current) {
      focusLatitudeAfterPickerExit.current = false;
      editLatitudeRef.current?.focus();
    }
  }, [editLatitude, locationPicking]);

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
    setSavingDetails(false);
    setCheckingDetails(false);
    setHashingDetails(0);
    pendingDetailsFocus.current = null;
    if (!accountActive && creatingRef.current) {
      setCreationUncertain(true);
      setCreateError(text.buildingCreationUnavailable);
    }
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
    setEditingBuildingId(null);
    setEditBaseline(null);
    setEditError('');
    setDetailsMessage('');
    setDetailsMfaPrompt(false);
    setDetailsMfaVerified(false);
    setRecoveringDetailsMfa(false);
  }, [account.userId]);

  useEffect(() => {
    if (editingBuildingId && editFocusPending.current) {
      if (editEligibility === 'allowed' || editEligibility === 'checking') editNameRef.current?.focus();
      else if (!editEligibilityRef.current?.contains(document.activeElement)) editEligibilityRef.current?.focus();
      editFocusPending.current = false;
    }
    else if (restoreEditFocus.current) {
      restoreEditFocus.current = false;
      focusMoreOrSearch();
    }
  }, [editingBuildingId, editEligibility, focusMoreOrSearch]);

  useLayoutEffect(() => {
    const key = preflightKey;
    const buildingId = selectedIdRef.current;
    const generation = preflightGeneration.current;
    setPreflight({ key, eligibility: 'checking', mfaRequired: false });
    if (!key || !preflightWanted || !buildingId) return;
    let active = true;
    const controller = new AbortController();
    void boundedRequest(`/api/building-control/buildings/${encodeURIComponent(buildingId)}/capabilities`, {
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    }, async (response): Promise<{ eligibility: EditEligibility; mfaRequired: boolean }> => {
      if (response.status === 401 && active)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403 || response.status === 404)
        return { eligibility: 'access', mfaRequired: false };
      if (!response.ok) throw new Error('Editing access request failed');
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || !('role' in body) || !isRole(body.role) ||
          !('editorAllowed' in body) || typeof body.editorAllowed !== 'boolean')
        throw new Error('Editing access response was invalid');
      if (body.role !== 'editor' && body.role !== 'owner') {
        if (body.editorAllowed) throw new Error('Editing access response was inconsistent');
        return { eligibility: 'access', mfaRequired: false };
      }
      if (!('editorMfaRequired' in body) || typeof body.editorMfaRequired !== 'boolean')
        throw new Error('Editing access response was invalid');
      return { eligibility: body.editorAllowed ? 'allowed' as const : 'access' as const,
        mfaRequired: body.editorMfaRequired };
    }).then(result => {
      if (!active || preflightKeyRef.current !== key || preflightGeneration.current !== generation) return;
      if (editingBuildingIdRef.current === buildingId &&
          (result.eligibility === 'allowed' || editEligibilityRef.current?.contains(document.activeElement)))
        editFocusPending.current = true;
      setPreflight({ key, ...result });
    }).catch(() => {
      if (active && preflightKeyRef.current === key && preflightGeneration.current === generation)
        setPreflight({ key, eligibility: 'failed', mfaRequired: false });
    });
    return () => { active = false; controller.abort(); };
  }, [preflightKey, preflightWanted]);

  useEffect(() => {
    if ((detailsMfaPrompt || editError === 'check-mfa' || editError === 'mfa') &&
        mfa.status === 'refreshing') {
      setRecoveringDetailsMfa(true);
      setEligibilityRetry(value => value + 1);
    }
  }, [detailsMfaPrompt, editError, mfa.status]);

  useEffect(() => {
    if ((!detailsMfaPrompt && editError !== 'check-mfa' && editError !== 'mfa') ||
        !recoveringDetailsMfa || mfa.status !== 'verified' ||
        !accountActive || !buildingsVerified || buildingError || !selectedBuilding) return;
    if (selectedBuilding.role !== 'editor' && selectedBuilding.role !== 'owner') {
      setEditError('access');
      setDetailsMfaPrompt(false);
      setRecoveringDetailsMfa(false);
      return;
    }
    if (editEligibility === 'allowed' && !editorMfaRequired) {
      setEditError('');
      setDetailsMfaPrompt(false);
      setDetailsMfaVerified(true);
      setRecoveringDetailsMfa(false);
    } else if (editEligibility === 'access' || editEligibility === 'failed') {
      setEditError(editEligibility === 'access' ? 'access' : 'check-failed');
      setDetailsMfaPrompt(false);
      setRecoveringDetailsMfa(false);
    }
  }, [accountActive, buildingError, buildingsVerified, editEligibility, editError, editorMfaRequired,
    detailsMfaPrompt, mfa.status, recoveringDetailsMfa, selectedBuilding]);

  const markEditDenied = (buildingId: string, eligibility: 'mfa' | 'access'): void => {
    const key = preflightKeyRef.current;
    if (!key || selectedIdRef.current !== buildingId) return;
    // A capability request started before this denial cannot restore stale eligibility.
    preflightGeneration.current++;
    setPreflight({
      key,
      eligibility: eligibility === 'mfa' ? 'allowed' : 'access',
      mfaRequired: eligibility === 'mfa'
    });
  };

  useEffect(() => {
    if (!restoreMoreOrSearchFocus.current) return;
    restoreMoreOrSearchFocus.current = false;
    focusMoreOrSearch();
  }, [buildings, selectedId, focusMoreOrSearch]);

  useEffect(() => {
    if (createFormOpen) createNameRef.current?.focus();
    else if (restoreCreateFocus.current) {
      restoreCreateFocus.current = false;
      createButtonRef.current?.focus();
    }
  }, [createFormOpen]);

  useEffect(() => {
    if (savingDetails || checkingDetails || !pendingDetailsFocus.current) return;
    if (pendingDetailsFocus.current === 'name') editNameRef.current?.focus();
    else checkDetailsRef.current?.focus();
    pendingDetailsFocus.current = null;
  }, [savingDetails, checkingDetails, editingBuildingId, uncertainDetails, detailsStorageError]);

  const syncSelection = useCallback((items: Building[]): void => {
    const updateSelection = (next: string | null): void => {
      if (selectedIdRef.current !== next) {
        setMoreOpen(false);
        if (editingBuildingIdRef.current !== next) {
          setEditingBuildingId(null);
          setEditBaseline(null);
          setEditError('');
        }
      }
      selectedIdRef.current = next;
      setSelectedId(next);
      setSelectionMessage('');
    };
    const parameters = new URLSearchParams(window.location.search);
    const requested = parameters.get('buildingId');
    if (requested === null) {
      if (parameters.get('buildingSelection') === 'none') {
        selectionInitialized.current = true;
        updateSelection(null);
        setSelectionUnavailable(false);
        return;
      }
      const first = selectionInitialized.current ? null : items[0]?.id ?? null;
      selectionInitialized.current = true;
      if (first) {
        const transition = setBuildingSelection(first, 'replace');
        if (transition === false) return;
      }
      updateSelection(first);
      setSelectionUnavailable(false);
      return;
    }
    selectionInitialized.current = true;
    const building = isBuildingId(requested)
      ? items.find(item => item.id.toLowerCase() === requested.toLowerCase())
      : undefined;
    updateSelection(building?.id ?? null);
    setSelectionUnavailable(!building);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    buildingsRef.current = null;
    setBuildingsVerified(false);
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
      setBuildingsVerified(true);
      setCreationUncertain(false);
      syncSelection(ordered);
    }).catch(() => {
      if (active) {
        buildingsRef.current = null;
        setBuildingError(true);
      }
    });
    return () => { active = false; controller.abort(); };
  }, [accountActive, account.userId, retry, syncSelection, storageAccount, observePendingDetails, authorizeDisplayedDetails]);

  useEffect(() => {
    if (!buildings) return;
    return subscribeToBuildingSelectionChanges(() => syncSelection(buildingsRef.current ?? buildings));
  }, [buildings, syncSelection]);

  const selectBuilding = (buildingId: string | null): boolean => {
    if (buildingId !== null && buildingId === selectedIdRef.current) return true;
    let transition: boolean;
    if (buildingId) {
      transition = setBuildingSelection(buildingId);
    } else {
      transition = clearBuildingSelection();
    }
    if (transition === false) return false;
    setSelectedId(buildingId);
    setSelectionUnavailable(false);
    setEditingBuildingId(null);
    setEditBaseline(null);
    setEditError('');
    setDetailsMfaPrompt(false);
    setDetailsMfaVerified(false);
    setRecoveringDetailsMfa(false);
    if (buildingId !== null) setDetailsMessage('');
    setMoreOpen(false);
    setSelectionMessage(buildingId ? '' : dashboard.searchSelectionCleared);
    return true;
  };

  useLayoutEffect(() => {
    if (creating || createdBuildingSelection === null) return;
    const { id: buildingId, accountId } = createdBuildingSelection;
    setCreatedBuildingSelection(null);
    if (!accountActive || !currentIdentity.current.active || currentIdentity.current.accountId !== accountId) return;
    if (!navigate(withBuildingSelection('/building-control/?editDesign=1&returnTo=dashboard', buildingId))) {
      setCreateMessage(dashboard.addBuildingCreatedNavigationBlocked);
      setCreatedEditorBuildingId(buildingId);
    }
  }, [accountActive, createdBuildingSelection, creating]);

  const closeCreateForm = (): void => {
    restoreCreateFocus.current = true;
    setCreateFormOpen(false);
    setNewBuildingName('');
    setNewLatitude('');
    setNewLongitude('');
    setCreateValidationError('');
  };

  const closeMore = (): void => {
    if (savingDetails || checkingDetails || hasPendingNavigation('building-more')) {
      window.alert(text.navigationPending);
      return;
    }
    setLocationPicking(false);
    setMoreOpen(false);
    moreButtonRef.current?.focus();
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
    setCreateMessage('');
    setCreatedEditorBuildingId(null);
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
          createScope.accountId !== currentIdentity.current.accountId) {
        setCreationUncertain(true);
        setCreateError(text.buildingCreationUnavailable);
        return;
      }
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
      if (buildingsRef.current !== null) {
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
        if (buildingsRef.current !== null) {
          const latest = sortBuildings([...buildingsRef.current, { ...created, role: 'owner' }]);
          try { pendingStore.current?.assertAuthorized(latest.map(building => building.id)); }
          catch { setDetailsStorageError(true); }
          buildingsRef.current = latest;
          setBuildings(latest);
          setBuildingError(false);
        }
      }
      setRetry(value => value + 1);
      setCreatedBuildingSelection({ id: created.id, accountId: createScope.accountId });
      setNewBuildingName('');
      setNewLatitude('');
      setNewLongitude('');
      setCreateMessage(dashboard.addBuildingCreated);
      setCreateFormOpen(false);
      createButtonRef.current?.focus();
    } catch {
      setCreationUncertain(true);
      setCreateError(text.buildingCreationUnavailable);
    } finally {
      setCreating(false);
    }
  };

  const beginEdit = (building: Building): void => {
    const baseline = {
      name: building.name,
      latitude: building.latitude === null ? '' : String(building.latitude),
      longitude: building.longitude === null ? '' : String(building.longitude)
    };
    setEditingBuildingId(building.id);
    editFocusPending.current = true;
    setEditBaseline(baseline);
    setEditName(baseline.name);
    setEditLatitude(baseline.latitude);
    setEditLongitude(baseline.longitude);
    setLocationPicking(false);
    setEditRevision(building.detailsRevision);
    setEditError('');
    setEditValidationMessage('');
    setDetailsMessage('');
    setDetailsMfaPrompt(false);
    setDetailsMfaVerified(false);
    setRecoveringDetailsMfa(false);
  };

  const saveDetails = async (event: FormEvent<HTMLFormElement>, building: Building): Promise<void> => {
    event.preventDefault();
    setLocationPicking(false);
    const scope = detailsScope.current;
    const store = pendingStore.current;
    const current = (): boolean => !!scope?.active && currentIdentity.current.active &&
      scope.accountId === currentIdentity.current.accountId;
    if (savingDetails || checkingDetails || hashingDetails > 0 || uncertainDetails.has(building.id.toLowerCase()) ||
        detailsStorageError || !current() || !store || !scope || editEligibility !== 'allowed' ||
        editingBuildingIdRef.current !== building.id || !buildingsVerified || buildingError) return;
    if (editorMfaRequired) {
      setDetailsMfaPrompt(true);
      setDetailsMfaVerified(false);
      setEditError('');
      mfa.start();
      return;
    }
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
        if (editingBuildingIdRef.current === building.id) {
          setEditError('mfa');
          setDetailsMfaPrompt(true);
          markEditDenied(building.id, 'mfa');
        }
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
        setEditBaseline(null);
        setEditError('');
        setDetailsMfaPrompt(false);
        setDetailsMfaVerified(false);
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
    setLocationPicking(false);
    setCheckingDetails(true);
    setRecoveringDetailsMfa(false);
    setDetailsMfaPrompt(false);
    setDetailsMfaVerified(false);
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
            markEditDenied(building.id, 'mfa');
            failure = 'check-mfa';
            continue;
          }
          if (response.status === 403 || response.status === 404) {
            if (failure !== 'check-mfa') {
              markEditDenied(building.id, 'access');
              failure = 'access';
            }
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
      const search = dashboardRootRef.current?.querySelector<HTMLInputElement>(
        '.building-search input[type="search"]'
      )?.value.trim().toLocaleLowerCase() ?? '';
      const checkedNameMatchesSearch = !search || checked.name.toLocaleLowerCase().includes(search) ||
        building.id.toLowerCase().includes(search);
      if (editingBuildingIdRef.current === building.id && checkedNameMatchesSearch) {
        const baseline = {
          name: checked.name,
          latitude: checked.latitude === null ? '' : String(checked.latitude),
          longitude: checked.longitude === null ? '' : String(checked.longitude)
        };
        setEditBaseline(baseline);
        setEditName(baseline.name);
        setEditLatitude(baseline.latitude);
        setEditLongitude(baseline.longitude);
        setEditRevision(checked.detailsRevision);
        pendingDetailsFocus.current = 'name';
      } else if (editingBuildingIdRef.current === building.id) {
        pendingDetailsFocus.current = null;
        setEditingBuildingId(null);
        setEditBaseline(null);
        restoreMoreOrSearchFocus.current = true;
      } else if (showFeedback()) {
        restoreMoreOrSearchFocus.current = true;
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

  // Runs synchronously inside the click so the verification window opens within the user gesture.
  const editDetails = (building: Building): void => {
    if (building.id !== selectedIdRef.current) return;
    beginEdit(building);
  };

  const canCreate = account.permissions.includes('buildings:create');

  const renderActions = (building: Building): React.JSX.Element => {
    const canEdit = building.role === 'editor' || building.role === 'owner';
    const controlHref = withBuildingSelection('/building-control/', building.id);
    const editing = canEdit && editingBuildingId === building.id;
    const showMore = moreOpen;
    const pending = uncertainDetails.get(building.id.toLowerCase());
    const showEditableFields = editEligibility === 'allowed' || editEligibility === 'checking';
    return <>
      <div className="building-item-actions-links">
        <a className="building-action-icon" href={controlHref}><DomainOutlinedIcon aria-hidden="true" focusable="false" />{text.control}</a>
        <a className="building-action-icon" href={withBuildingSelection('/instrumentation/', building.id)}><LightbulbOutlinedIcon aria-hidden="true" focusable="false" />{text.instrumentation}</a>
        {canEdit && <a className="building-design-link building-action-icon"
          href={withBuildingSelection('/building-control/?editDesign=1&returnTo=dashboard', building.id)}><EditOutlinedIcon aria-hidden="true" focusable="false" />{dashboard.editDesign}</a>}
      </div>
      {!editing && pending && <div role="alert">
        <p>{pending.kind === 'conflict' ? dashboard.detailsConflictOutsideForm : dashboard.detailsPendingOutsideForm}</p>
        {!canEdit && <p>{dashboard.detailsPendingAccess}</p>}
        {canEdit && <button ref={checkDetailsRef} type="button" disabled={checkingDetails || savingDetails}
          onClick={() => void checkCurrentDetails(building)}>
          {checkingDetails ? dashboard.checkingDetails : dashboard.checkDetails}</button>}
      </div>}
      {!editing && editError === 'check-mfa' && <MfaVerification flow={mfa} needed />}
      {!editing && detailsMfaVerified && pending && <p role="status">{text.mfaPopupVerifiedSaveAgain}</p>}
      {editError === 'access' && <p role="alert">{dashboard.detailsAccessChanged}{' '}
        <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button></p>}
      {editError === 'check-failed' && <p role="alert">{dashboard.detailsCheckFailed}</p>}
      <button ref={moreButtonRef} type="button" className="building-more-toggle"
        aria-expanded={showMore} aria-controls={`building-more-${building.id}`}
        aria-label={dashboard.moreActionsFor.replace('{name}', () => building.name)}
        onClick={() => showMore ? closeMore() : setMoreOpen(true)}
        onKeyDown={event => {
          if (event.key === 'Escape' && showMore) {
            event.preventDefault();
            closeMore();
          }
        }}>{dashboard.moreActions}{showMore
          ? <ExpandLessIcon aria-hidden="true" focusable="false" />
          : <ExpandMoreIcon aria-hidden="true" focusable="false" />}</button>
      <div id={`building-more-${building.id}`} className="building-more-panel" role="group" hidden={!showMore}
        aria-label={dashboard.selectedBuildingActions.replace('{name}', () => building.name)}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            closeMore();
          }
        }}>
        <h3>{dashboard.buildingDetails}</h3>
        <p className="building-selection-meta">
          {dashboard.role}: {roleLabels[building.role]} · {hasMapLocation(building) ? dashboard.locationSet : dashboard.locationNotSet}
        </p>
        {canEdit && !editing && <>
          <button type="button" disabled={editEligibility === 'access' || editEligibility === 'failed'}
            onClick={() => editDetails(building)}>{dashboard.editDetails}</button>
          {editEligibility === 'checking' && <p role="status">{dashboard.checkingEditEligibility}</p>}
          {editEligibility === 'failed' && <p role="alert">{dashboard.detailsEligibilityFailed}{' '}
            <button type="button" onClick={() => setEligibilityRetry(value => value + 1)}>
              {dashboard.retryEditEligibility}</button></p>}
          {editEligibility === 'access' && editError !== 'access' && <p role="alert">{dashboard.detailsAccessChanged}{' '}
            <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button></p>}
        </>}
      {canEdit && editing && <form className="building-details-form"
        aria-label={`${dashboard.editBuildingDetails}: ${building.name}`}
        onSubmit={event => void saveDetails(event, building)}>
        <h3>{dashboard.editBuildingDetails}</h3>
        {editEligibility !== 'allowed' && editEligibility !== 'checking' &&
          <div ref={editEligibilityRef} tabIndex={-1}
          role="alert">
          {editEligibility === 'access' && <p>{dashboard.detailsAccessChanged}{' '}
            <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button></p>}
          {editEligibility === 'failed' && <p>{dashboard.detailsEligibilityFailed}{' '}
            <button type="button" onClick={() => setEligibilityRetry(value => value + 1)}>
              {dashboard.retryEditEligibility}</button></p>}
        </div>}
        {editEligibility === 'checking' && <p role="status">{dashboard.checkingEditEligibility}</p>}
        {showEditableFields && <><label>{dashboard.buildingName}<input ref={editNameRef} required maxLength={200} value={editName}
          aria-describedby={editError === 'validation' && editValidationMessage === dashboard.nameRequired ? 'edit-validation-error' : undefined}
          disabled={savingDetails || checkingDetails} onChange={event => setEditName(event.target.value)} /></label>
        <fieldset className="building-location-fields" aria-describedby="edit-location-hint">
          <legend>{dashboard.addBuildingCoordinates}</legend>
          <p id="edit-location-hint">{dashboard.locationHint}</p>
          <button ref={locationPickButtonRef} className="building-location-pick-button" type="button"
            aria-pressed={mapLocationPicking} disabled={savingDetails || checkingDetails || !mapReady}
            onClick={() => setLocationPicking(true)}>
            <AddLocationAltOutlinedIcon aria-hidden="true" focusable="false" />{dashboard.chooseOnMap}
          </button>
          {!mapReady && <p>{dashboard.mapPickUnavailable}</p>}
          <label>{dashboard.latitude}<input ref={editLatitudeRef} type="number" min="-90" max="90" step="any" value={editLatitude}
            aria-describedby={editError === 'validation' && editValidationMessage !== dashboard.nameRequired ? 'edit-location-hint edit-validation-error' : 'edit-location-hint'}
            disabled={savingDetails || checkingDetails} onChange={event => setEditLatitude(event.target.value)} /></label>
          <label>{dashboard.longitude}<input type="number" min="-180" max="180" step="any" value={editLongitude}
            aria-describedby={editError === 'validation' && editValidationMessage !== dashboard.nameRequired ? 'edit-location-hint edit-validation-error' : 'edit-location-hint'}
            disabled={savingDetails || checkingDetails} onChange={event => setEditLongitude(event.target.value)} /></label>
        </fieldset></>}
        <div className="building-form-actions">
          {editEligibility === 'allowed' && <button className="building-action-icon" type="submit" disabled={savingDetails || checkingDetails || !!pending || detailsStorageError ||
            hashingDetails > 0 || !pendingStore.current?.ready || storageAccount !== account.userId}>
            <SaveOutlinedIcon aria-hidden="true" focusable="false" />{savingDetails ? dashboard.savingDetails : dashboard.saveDetails}</button>}
          <button type="button" disabled={savingDetails || checkingDetails} onClick={() => {
            mfa.cancel();
            restoreEditFocus.current = true;
            setEditingBuildingId(null);
            setEditBaseline(null);
            setDetailsMfaPrompt(false);
            setDetailsMfaVerified(false);
            setEditError(current => current === 'mfa' || current === 'validation' || current === 'failed' ? '' : current);
          }}>{dashboard.cancel}</button>
        </div>
        {(detailsMfaPrompt || editError === 'check-mfa') && !detailsMfaVerified &&
          <MfaVerification flow={mfa} needed />}
        {detailsMfaVerified && <p role="status">{text.mfaPopupVerifiedSaveAgain}</p>}
        {(pending || detailsStorageError) && !savingDetails && <div role="alert">
          {pending && <p>{pending.kind === 'conflict'
            ? dashboard.detailsSaveConflict : dashboard.detailsSaveUncertain}</p>}
          <button ref={checkDetailsRef} type="button" disabled={checkingDetails || savingDetails}
            onClick={() => void checkCurrentDetails(building)}>
            {checkingDetails ? dashboard.checkingDetails : dashboard.checkDetails}</button>
        </div>}
        {editError === 'validation' && <p id="edit-validation-error" role="alert">{editValidationMessage}</p>}
        {editError === 'failed' && <p role="alert">{dashboard.detailsSaveFailed}</p>}
      </form>}
        <a href={withBuildingSelection('/people', building.id)}>
          {building.role === 'owner' ? dashboard.manageAccess : text.peopleBuildingAccess}</a>
      </div>
    </>;
  };

  const privacyDisclosure = <>
    <p>{dashboard.mapChoiceSharing} {mapConfig.kind === 'ready' &&
      <>{dashboard.providerHost} {mapConfig.value.provider === 'maptiler' && <>{dashboard.mapTiler} </>}
        <code>{mapConfig.value.hostname}</code>.</>}</p>
    <details>
      <summary>{dashboard.mapPrivacyDetails}</summary>
      <p>{dashboard.mapChoiceDetails}</p>
      {mapConfig.kind === 'ready' && (mapConfig.value.provider === 'maptiler'
        ? <><p>{dashboard.mapTilerPrivacyDetails}</p>
          <p><a href="https://www.maptiler.com/privacy-policy/" target="_blank" rel="noopener noreferrer">
            {dashboard.mapTilerPrivacy}</a></p></>
        : mapConfig.value.hostname === 'tile.openstreetmap.org'
        ? <p><a href="https://osmfoundation.org/wiki/Privacy_Policy" target="_blank" rel="noopener noreferrer">{dashboard.osmPrivacy}</a></p>
        : <p>{dashboard.reviewProviderPrivacy} <a href={mapConfig.value.origin} target="_blank" rel="noopener noreferrer">{dashboard.providerWebsite}</a></p>)}
    </details>
    {mapConfig.kind === 'loading' && <p role="status">{dashboard.mapChoiceConfigLoading}</p>}
    {mapConfig.kind === 'error' && <div role="alert"><p>{dashboard.mapChoiceConfigFailed}</p>
      <button type="button" className="building-action-icon" onClick={() => setMapConfigAttempt(value => value + 1)}>
        <RefreshIcon aria-hidden="true" focusable="false" />{dashboard.retryMapSettings}</button></div>}
  </>;
  if (validatingMapChoice) return <main className="shell-main">
    <p ref={choiceLoadingRef} role="status" tabIndex={-1}>{dashboard.mapChoiceConfigLoading}</p>
  </main>;
  if (showMapChoice) return <main className="shell-main">
    <section className="map-choice" aria-labelledby="map-choice-title">
      <h1 id="map-choice-title" ref={choiceHeadingRef} tabIndex={-1}>{dashboard.mapChoiceTitle}</h1>
      <p>{dashboard.mapChoiceIntro}</p>
      <div className="map-choice-provider"><strong>{dashboard.mapBeforeLoad}</strong>{privacyDisclosure}</div>
        {mapChoiceStorageFailed && <p role="alert">{dashboard.mapChoiceStorageReadFailed}</p>}
      <div className="map-choice-actions">
        <button type="button" disabled={mapConfig.kind !== 'ready'} onClick={() => chooseMap('map')}>
          <MapOutlinedIcon aria-hidden="true" focusable="false" />{dashboard.mapChoiceLoad}</button>
        <button type="button" onClick={() => chooseMap('list')}>
          <ViewListOutlinedIcon aria-hidden="true" focusable="false" />{dashboard.mapChoiceList}</button>
      </div>
      {!mapChoiceStorageFailed && <p>{dashboard.mapChoiceRemember}</p>}
    </section>
  </main>;

  return <main ref={dashboardRootRef} className="shell-main dashboard-page">
    <header className="dashboard-intro">
      <div>
        <p className="dashboard-eyebrow">{dashboard.workspaceEyebrow}</p>
        <h1 ref={dashboardTitleRef} tabIndex={-1}>{dashboard.pageTitle}</h1>
        <p>{dashboard.intro}</p>
      </div>
      {canCreate && <button ref={createButtonRef} className="dashboard-add-button" type="button"
        disabled={!buildingsVerified || buildingError || creationUncertain || creating}
        aria-expanded={createFormOpen} aria-controls={createFormOpen ? 'add-building-form' : undefined}
        onClick={() => setCreateFormOpen(true)}>
        <span aria-hidden="true">+</span>{text.addBuilding}
      </button>}
    </header>
    {mapPrivacyOpen && <section id="map-privacy-panel" className="map-choice" aria-labelledby="map-privacy-title" onKeyDown={event => {
      if (event.key === 'Escape') closeMapPrivacy();
    }}>
      <h2 id="map-privacy-title" ref={privacyHeadingRef} tabIndex={-1}>{dashboard.mapPrivacyButton}</h2>
      <p>{mapEnabled ? dashboard.mapChoiceOn : dashboard.mapChoiceOff}</p>
      {privacyDisclosure}
      {(mapEnabled || mapRequestsMayBeQueued) && <p>{dashboard.mapQueuedRequests}</p>}
      <div className="map-choice-actions">
        <button type="button" disabled={!mapEnabled && mapConfig.kind !== 'ready'}
          onClick={() => chooseMap(mapEnabled ? 'list' : 'map')}>
          {mapEnabled ? <ViewListOutlinedIcon aria-hidden="true" focusable="false" /> : <MapOutlinedIcon aria-hidden="true" focusable="false" />}
          {mapEnabled ? dashboard.mapChoiceTurnOff : dashboard.mapChoiceLoad}</button>
        <button type="button" onClick={closeMapPrivacy}><CloseIcon aria-hidden="true" focusable="false" />{dashboard.cancel}</button>
      </div>
    </section>}
    {mapChoiceStorageFailed && <div role="alert"><p>{dashboard.mapChoiceStorageFailed}</p>
      <button type="button" className="building-action-icon" onClick={() => chooseMap(mapEnabled ? 'map' : 'list')}>
        <SaveOutlinedIcon aria-hidden="true" focusable="false" />{dashboard.mapChoiceSaveAgain}</button></div>}
    {!mapPrivacyOpen && mapConfig.kind === 'error' && <div role="alert"><p>{dashboard.mapChoiceConfigFailed}</p>
      <button type="button" className="building-action-icon" onClick={() => setMapConfigAttempt(value => value + 1)}>
        <RefreshIcon aria-hidden="true" focusable="false" />{dashboard.retryMapSettings}</button></div>}
    <div className="dashboard-invitations">
      <BuildingInvitations emailVerified={account.emailVerified}
        onAccepted={() => setRetry(value => value + 1)} />
    </div>
    {detailsStorageError && <p role="alert">{dashboard.detailsStorageFailed}</p>}
    {canCreate && createFormOpen && <section id="add-building-form" className="dashboard-create-panel"
      aria-labelledby="add-building-title" onKeyDown={event => {
        if (event.key === 'Escape' && !creating) {
          event.preventDefault();
          closeCreateForm();
        }
      }}>
      <div className="dashboard-create-heading">
        <div>
          <h2 id="add-building-title">{dashboard.addBuildingFormTitle}</h2>
          <p>{dashboard.addBuildingFormIntro}</p>
        </div>
        <button type="button" disabled={creating} onClick={closeCreateForm}>{dashboard.closeAddBuilding}</button>
      </div>
      <form aria-label={text.addBuilding} onSubmit={event => void createBuilding(event)}>
        <label>{text.newBuildingName}<input ref={createNameRef} value={newBuildingName} maxLength={200} required
          aria-describedby={createValidationError === dashboard.nameRequired ? 'create-validation-error' : undefined}
          disabled={creating || !buildingsVerified || buildingError || creationUncertain}
          onChange={event => setNewBuildingName(event.target.value)} /></label>
        <fieldset className="building-location-fields" aria-describedby="create-location-hint">
          <legend>{dashboard.addBuildingCoordinates}</legend>
          <p id="create-location-hint">{dashboard.locationHint}</p>
          <label>{dashboard.latitude}<input type="number" min="-90" max="90" step="any" value={newLatitude}
            aria-describedby={createValidationError && createValidationError !== dashboard.nameRequired ? 'create-location-hint create-validation-error' : 'create-location-hint'}
            disabled={creating || !buildingsVerified || buildingError || creationUncertain}
            onChange={event => setNewLatitude(event.target.value)} /></label>
          <label>{dashboard.longitude}<input type="number" min="-180" max="180" step="any" value={newLongitude}
            aria-describedby={createValidationError && createValidationError !== dashboard.nameRequired ? 'create-location-hint create-validation-error' : 'create-location-hint'}
            disabled={creating || !buildingsVerified || buildingError || creationUncertain}
            onChange={event => setNewLongitude(event.target.value)} /></label>
        </fieldset>
        <button type="submit" disabled={creating || !buildingsVerified || buildingError || creationUncertain}>
          {creating ? text.creatingBuilding : dashboard.createBuilding}
        </button>
        {createValidationError && <p id="create-validation-error" role="alert">{createValidationError}</p>}
      </form>
    </section>}
    {createError && <p className="dashboard-create-error" role="alert">
      {createError === text.buildingCreationUnavailable && !creationUncertain && !buildingError
        ? text.buildingCreationCheckList : createError}
      {creationUncertain && !buildingError && <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>}
    </p>}
    {createMessage && <p role="status">{createMessage}{createdEditorBuildingId && <> {' '}
      <a href={withBuildingSelection('/building-control/?editDesign=1&returnTo=dashboard', createdEditorBuildingId)}>{dashboard.editDesign}</a>
    </>}</p>}
    {!buildingsVerified && !buildingError && <p role="status">{text.buildingsLoading}</p>}
    {buildingError && <p role="alert">{text.buildingsUnavailable}
      <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>
    </p>}
    {selectionUnavailable && <p role="alert">{text.selectedBuildingUnavailable}</p>}
    {selectionMessage && <p role="status">{selectionMessage}</p>}
    {buildingsVerified && buildings?.length === 0 && !buildingError && <p role="status">{text.noBuildings}</p>}
    {detailsMessage && <p role="status">{detailsMessage}</p>}
    <div hidden={!accountActive || !buildingsVerified || buildingError}
      inert={!accountActive || !buildingsVerified || buildingError}>
    {buildings && buildings.length > 0 && <BuildingMap buildings={buildings} selectedId={selectedId}
      statusByBuilding={buildingStatuses}
      config={mapConfig.kind === 'ready' ? mapConfig.value : null} mapEnabled={mapEnabled}
      mapRequestsMayBeQueued={mapRequestsMayBeQueued}
      mapPrivacyOpen={mapPrivacyOpen}
      onMapPrivacy={openMapPrivacy}
      onSelectionChange={selectBuilding} renderBuildingActions={renderActions}
      pendingBuildingIds={new Set(uncertainDetails.keys())}
      active={accountActive && buildingsVerified && !buildingError}
      onMapReadyChange={handleMapReadyChange} locationPicking={mapLocationPicking}
      locationPreview={editLocationPreview} onLocationPick={mapLocationPicking ? handleMapLocationPick : undefined}
      onManualCoordinateEntry={enterManualCoordinateEntry}
      onCancelLocationPick={cancelLocationPick} />}
    </div>
    {(!accountActive || !buildingsVerified || buildingError || !buildings?.length) &&
      <button type="button" data-map-privacy-trigger className="building-action-icon" aria-expanded={mapPrivacyOpen}
        aria-controls={mapPrivacyOpen ? 'map-privacy-panel' : undefined}
        onClick={event => openMapPrivacy(event.currentTarget)}>
        <PrivacyTipOutlinedIcon aria-hidden="true" focusable="false" />{dashboard.mapPrivacyButton}
      </button>}
    <PendingSelfLeaves key={account.userId} accountId={account.userId} buildings={buildingsVerified ? buildings ?? [] : []}
      onChecked={() => setRetry(value => value + 1)} />
  </main>;
}
