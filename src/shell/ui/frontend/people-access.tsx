import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Account } from '../../../shared/frontend/account.js';
import {
  boundedRequest, ProtectedContent, useAccountActive, useProtectedFocusFallback
} from '../../../shared/frontend/account.js';
import {
  isBuildingId, selectedBuildingId, setBuildingSelection, subscribeToBuildingSelectionChanges, withBuildingSelection
} from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { BuildingMembers } from './building-members.js';
import { isRole } from './building-roles.js';
import type { Role } from './building-roles.js';
import { PendingSelfLeaves } from './pending-self-leaves.js';
import { Users } from './users.js';

interface AccessibleBuilding { id: string; name: string; role: Role }

function isAccessibleBuilding(value: unknown): value is AccessibleBuilding {
  if (!value || typeof value !== 'object') return false;
  const building = value as Record<string, unknown>;
  return isBuildingId(building.id) && typeof building.name === 'string' &&
    building.name.trim().length > 0 && isRole(building.role);
}

function accessibleBuildings(value: unknown): AccessibleBuilding[] {
  if (!Array.isArray(value) || !value.every(isAccessibleBuilding))
    throw new Error('Invalid building list');
  return value.slice()
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

export function PeopleAccess({ account }: { account: Account }): React.JSX.Element {
  const active = useAccountActive();
  const [search, setSearch] = useState(window.location.search);
  const [buildings, setBuildings] = useState<AccessibleBuilding[] | null>(null);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const root = useRef<HTMLDivElement | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const focusFallback = useProtectedFocusFallback();
  const focusAccessLost = useRef<'direct' | 'fallback' | null>(null);
  const admin = account.permissions.includes('accounts:admin');
  const usersRequested = new URLSearchParams(search).get('section') === 'users';
  const selected = selectedBuildingId(search);
  const explicitSelection = new URLSearchParams(search).has('buildingId') ||
    new URLSearchParams(search).get('buildingSelection') === 'none';
  const selectedBuilding = buildings?.find(building => building.id.toLowerCase() === selected);
  const displayedBuilding = useRef(selectedBuilding);
  displayedBuilding.current = selectedBuilding;
  const buildingHref = selected ? withBuildingSelection('/people', selected) : '/people';
  const usersHref = selected ? withBuildingSelection('/people?section=users', selected) : '/people?section=users';

  useEffect(() => subscribeToBuildingSelectionChanges(() => setSearch(window.location.search)), []);
  useEffect(() => {
    setVerified(false);
    if (!active || usersRequested) return;
    const controller = new AbortController();
    setError(false);
    void boundedRequest('/api/building-control/buildings', {
      credentials: 'same-origin', cache: 'no-store', signal: controller.signal
    }, async response => {
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (!response.ok) throw new Error('Building list unavailable');
      return accessibleBuildings(await response.json());
    }).then(items => {
      if (controller.signal.aborted) return;
      if (displayedBuilding.current && !items.some(item => item.id === displayedBuilding.current?.id) &&
          root.current && heading.current) {
        if (root.current.contains(document.activeElement)) focusAccessLost.current = 'direct';
        else {
          const restored = focusFallback?.(root.current, heading.current);
          if (restored === false || document.activeElement === heading.current)
            focusAccessLost.current = 'fallback';
        }
      }
      setBuildings(items);
      setVerified(true);
      const current = new URLSearchParams(window.location.search);
      if (!current.has('buildingId') && current.get('buildingSelection') !== 'none' && items[0])
        setBuildingSelection(items[0].id, 'replace');
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [active, account.userId, focusFallback, retry, usersRequested]);
  useLayoutEffect(() => {
    if (!focusAccessLost.current || !active || !verified || !root.current || !heading.current) return;
    const scope = root.current;
    const target = heading.current;
    const restore = (): boolean => {
      if (target.closest('[hidden], [inert]')) return false;
      if (focusAccessLost.current === 'direct') target.focus();
      else if (focusFallback && !focusFallback(scope, target)) return false;
      focusAccessLost.current = null;
      return true;
    };
    if (!restore()) {
      const observer = new MutationObserver(() => { if (restore()) observer.disconnect(); });
      observer.observe(document.documentElement, {
        attributes: true, attributeFilter: ['hidden', 'inert'], childList: true, subtree: true
      });
      return () => observer.disconnect();
    }
  }, [active, buildings, focusFallback, verified]);

  return <main className="shell-main people-access-page">
    <h1 ref={heading} tabIndex={-1}>{text.peopleAccess}</h1>
    <p>{text.peopleAccessIntro}</p>
    <nav className="people-access-nav" aria-label={text.peopleAccess}>
      <a href={buildingHref} aria-current={!usersRequested ? 'page' : undefined}>{text.peopleBuildingAccess}</a>
      {admin && <a href={usersHref} aria-current={usersRequested ? 'page' : undefined}>{text.peopleUsers}</a>}
    </nav>
    {usersRequested ? admin ? <Users embedded /> : <p role="alert">{text.forbidden}</p> : <>
      <div className="people-access-buildings">
        {!verified && !error && <p role="status">{text.buildingsLoading}</p>}
        {error && <p role="alert">{text.buildingsUnavailable}{' '}
          <button type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button></p>}
        {verified && buildings?.length === 0 && <p role="status">{text.peopleNoBuildings}</p>}
        {verified && !!buildings?.length && <label>{text.selectedBuilding}
          <select value={selectedBuilding?.id ?? ''} onChange={event => {
            if (event.target.value) setBuildingSelection(event.target.value);
          }}>
            <option value="">{text.chooseBuilding}</option>
            {buildings.map(building => <option key={building.id} value={building.id}>{building.name}</option>)}
          </select>
        </label>}
        {verified && explicitSelection && !selectedBuilding && <p role="alert">{text.peopleBuildingUnavailable}</p>}
        {verified && !!buildings?.length && !explicitSelection && !selectedBuilding &&
          <p role="status">{text.peopleChooseBuilding}</p>}
      </div>
      <ProtectedContent active={active && verified && !error} rootRef={root}>
        {selectedBuilding && <div>
          <h2>{selectedBuilding.name}</h2>
          <BuildingMembers key={selectedBuilding.id} buildingId={selectedBuilding.id} accountId={account.userId}
            onMembershipChanged={() => setRetry(value => value + 1)} />
        </div>}
      </ProtectedContent>
      <PendingSelfLeaves accountId={account.userId} buildings={verified ? buildings ?? [] : []}
        onChecked={() => setRetry(value => value + 1)} />
    </>}
  </main>;
}
