import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Account } from '../../../shared/frontend/account.js';
import { boundedRequest, useAccountActive } from '../../../shared/frontend/account.js';
import {
  isBuildingId, selectedBuildingId, setBuildingSelection, subscribeToBuildingSelectionChanges,
  withBuildingSelection
} from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { BuildingMembers } from './building-members.js';
import { BuildingInvitations } from './building-invitations.js';

interface Building {
  id: string;
  name: string;
}

function isBuilding(value: unknown): value is Building {
  return value !== null && typeof value === 'object' &&
    isBuildingId((value as Record<string, unknown>).id) &&
    typeof (value as Record<string, unknown>).name === 'string' &&
    (value as Record<string, string>).name.trim().length > 0;
}

function sortBuildings(buildings: Building[]): Building[] {
  return buildings.slice().sort((left, right) =>
    left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

export function Dashboard({ account }: { account: Account }): React.JSX.Element {
  const accountActive = useAccountActive();
  const [buildings, setBuildings] = useState<Building[] | null>(null);
  const buildingsRef = useRef<Building[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(selectedBuildingId());
  const [buildingError, setBuildingError] = useState(false);
  const [selectionUnavailable, setSelectionUnavailable] = useState(false);
  const [newBuildingName, setNewBuildingName] = useState('');
  const [createError, setCreateError] = useState('');
  const [creationUncertain, setCreationUncertain] = useState(false);
  const [creating, setCreating] = useState(false);
  const [retry, setRetry] = useState(0);

  const syncSelection = useCallback((items: Building[]): void => {
    const requested = new URLSearchParams(window.location.search).get('buildingId');
    if (requested === null) {
      const first = items[0]?.id ?? null;
      setSelectedId(first);
      setSelectionUnavailable(false);
      if (first) setBuildingSelection(first, 'replace');
      return;
    }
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
    if (!accountActive) return () => { active = false; controller.abort(); };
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
    }).then(ordered => {
      if (!active) return;
      buildingsRef.current = ordered;
      setBuildings(ordered);
      setCreationUncertain(false);
      syncSelection(ordered);
    }).catch(() => {
      if (active) {
        buildingsRef.current = [];
        setBuildings([]);
        setBuildingError(true);
      }
    });
    return () => { active = false; controller.abort(); };
  }, [accountActive, account.userId, retry, syncSelection]);

  useEffect(() => {
    if (!buildings) return;
    return subscribeToBuildingSelectionChanges(() => syncSelection(buildingsRef.current ?? buildings));
  }, [buildings, syncSelection]);

  const selectBuilding = (buildingId: string): void => {
    setSelectedId(buildingId);
    setSelectionUnavailable(false);
    if (buildingId) setBuildingSelection(buildingId);
  };

  const createBuilding = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creating || buildings === null || buildingError || creationUncertain) return;
    const name = newBuildingName.trim();
    if (!name) {
      setCreateError(text.buildingNameRequired);
      return;
    }
    setCreating(true);
    setCreateError('');
    try {
      const { response, body } = await boundedRequest('/api/building-control/buildings', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF': '1' },
        body: JSON.stringify({ name })
      }, async response => {
        if (response.status === 409) {
          let body: unknown = {};
          try { body = await response.json(); } catch { /* use the generic conflict state */ }
          return { response, body };
        }
        return { response, body: response.ok ? await response.json() as unknown : null };
      });
      if (response.status === 401)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 409) {
        const type = body && typeof body === 'object' && 'type' in body ? body.type : undefined;
        setCreateError(type === 'urn:devices:problem:building-limit-reached'
          ? text.buildingLimitReached : text.buildingCreationConflict);
        return;
      }
      if (!response.ok) throw new Error('Building creation failed');
      if (!isBuilding(body)) throw new Error('Building creation returned invalid data');
      const ordered = sortBuildings([...(buildings ?? []), body]);
      buildingsRef.current = ordered;
      setBuildings(ordered);
      setBuildingError(false);
      setSelectionUnavailable(false);
      setSelectedId(body.id);
      setBuildingSelection(body.id);
      setNewBuildingName('');
    } catch {
      setCreationUncertain(true);
      setCreateError(text.buildingCreationUnavailable);
    } finally {
      setCreating(false);
    }
  };

  const cards = [
    { href: '/building-control/', name: text.control, description: text.controlDescription },
    { href: '/instrumentation/', name: text.instrumentation, description: text.instrumentationDescription }
  ];
  const selectedBuilding = buildings?.find(building => building.id === selectedId);
  return <main className="shell-main">
    <h1>{text.title}</h1><p>{text.welcome}</p>
    <section className="shell-panel" aria-labelledby="building-selection-title">
      <h2 id="building-selection-title">{text.buildingSelectionTitle}</h2>
      {buildings === null && <p role="status">{text.buildingsLoading}</p>}
      {buildingError && <p role="alert">{text.buildingsUnavailable}
        <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>
      </p>}
      {selectionUnavailable && <p role="alert">{text.selectedBuildingUnavailable}</p>}
      {buildings?.length === 0 && !buildingError && <p role="status">{text.noBuildings}</p>}
      {buildings && buildings.length > 0 && <label>
        {text.selectedBuilding}
        <select value={selectedId ?? ''} onChange={event => selectBuilding(event.target.value)}>
          {!selectedId && <option value="">{text.chooseBuilding}</option>}
          {buildings.map(building => <option key={building.id} value={building.id}>{building.name}</option>)}
        </select>
      </label>}
      {selectedBuilding && <p className="selected-building-name">
        {text.selectedBuildingName}: <strong>{selectedBuilding.name}</strong>
      </p>}
      {account.permissions.includes('buildings:create') && <form aria-label={text.addBuilding} onSubmit={event => void createBuilding(event)}>
        <label>
          {text.newBuildingName}
          <input value={newBuildingName} maxLength={200} required
            onChange={event => setNewBuildingName(event.target.value)} />
        </label>
        <button type="submit" disabled={creating || buildings === null || buildingError || creationUncertain}>
          {creating ? text.creatingBuilding : text.addBuilding}
        </button>
      </form>}
      {createError && <p role="alert">{createError === text.buildingCreationUnavailable && !creationUncertain && !buildingError
        ? text.buildingCreationCheckList : createError}
        {creationUncertain && !buildingError && <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>}
      </p>}
    </section>
    <BuildingInvitations emailVerified={account.emailVerified} onAccepted={() => setRetry(value => value + 1)} />
    {selectedBuilding && !buildingError && <BuildingMembers key={selectedBuilding.id}
      buildingId={selectedBuilding.id} accountId={account.userId} onMembershipChanged={() => setRetry(value => value + 1)} />}
    <section className="shell-cards" aria-label={text.home}>
      {cards.map(card => <article className="shell-card" key={card.href}>
        <h2>{card.name}</h2><p>{card.description}</p>
        <a className="shell-button" aria-disabled={!selectedBuilding || buildingError} href={selectedBuilding && !buildingError
          ? withBuildingSelection(card.href, selectedBuilding.id) : undefined}>{card.name}</a>
      </article>)}
    </section>
  </main>;
}
