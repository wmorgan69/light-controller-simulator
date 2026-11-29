import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { boundedRequest, ProtectedContent, useAccountActive } from './account.js';
import { buildingUnavailableEvent, selectedBuildingId, subscribeToBuildingSelectionChanges, withBuildingSelection } from './building-selection.js';
import { text } from './localization.en.js';

export interface SelectedBuilding {
  id: string;
  name: string;
}

type SelectionState =
  | { kind: 'loading'; buildingId: string }
  | { kind: 'missing' }
  | { kind: 'unavailable'; buildingId: string }
  | { kind: 'ready'; building: SelectedBuilding };

function isSelectedBuilding(value: unknown): value is SelectedBuilding {
  return value !== null && typeof value === 'object' &&
    typeof (value as Record<string, unknown>).id === 'string' &&
    typeof (value as Record<string, unknown>).name === 'string' &&
    (value as Record<string, string>).name.trim().length > 0;
}

export function BuildingSiteBoundary({ currentSite, children }: {
  currentSite: 'control' | 'instrumentation';
  children: (building: SelectedBuilding) => ReactNode;
}): JSX.Element {
  const [buildingId, setBuildingId] = useState<string | null>(selectedBuildingId());
  const [state, setState] = useState<SelectionState>({ kind: 'missing' });
  const [retained, setRetained] = useState<SelectedBuilding | null>(null);
  const [retry, setRetry] = useState(0);
  const accountActive = useAccountActive();
  const generation = useRef(0);
  const protectedRoot = useRef<HTMLDivElement | null>(null);
  const retryButton = useRef<HTMLButtonElement | null>(null);
  const moveFocus = useRef(false);

  useEffect(() => subscribeToBuildingSelectionChanges(() => setBuildingId(selectedBuildingId())), []);

  useLayoutEffect(() => {
    const onUnavailable = (event: Event) => {
      if (!(event instanceof window.CustomEvent) || event.detail !== buildingId ||
          selectedBuildingId() !== buildingId || !buildingId) return;
      generation.current++;
      const root = protectedRoot.current;
      if (root) {
        moveFocus.current = root.contains(document.activeElement);
        root.hidden = true;
        root.inert = true;
      }
      setState({ kind: 'unavailable', buildingId });
    };
    window.addEventListener(buildingUnavailableEvent, onUnavailable);
    return () => window.removeEventListener(buildingUnavailableEvent, onUnavailable);
  }, [buildingId]);

  useLayoutEffect(() => {
    if (state.kind === 'unavailable' && moveFocus.current) {
      moveFocus.current = false;
      retryButton.current?.focus();
    }
  }, [state]);

  useLayoutEffect(() => {
    const captured = ++generation.current;
    if (!buildingId) {
      setState({ kind: 'missing' });
      return;
    }
    if (!accountActive) {
      setState({ kind: 'loading', buildingId });
      return;
    }

    const controller = new AbortController();
    let active = true;
    setState({ kind: 'loading', buildingId });
    void boundedRequest(`/api/building-control/buildings/${buildingId}`, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal
    }, async response => {
      if (response.status === 401)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Building details could not be loaded');
      const body: unknown = await response.json();
      if (!isSelectedBuilding(body) || body.id.toLowerCase() !== buildingId.toLowerCase())
        throw new Error('Building details response was invalid');
      return { id: body.id, name: body.name };
    }).then(building => {
      if (active && captured === generation.current) {
        if (building) setRetained(building);
        setState(building ? { kind: 'ready', building } : { kind: 'unavailable', buildingId });
      }
    }).catch(() => {
      if (active && captured === generation.current) setState({ kind: 'unavailable', buildingId });
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [accountActive, buildingId, retry]);

  const stateBuildingId = state.kind === 'ready' ? state.building.id.toLowerCase()
    : state.kind === 'missing' ? null : state.buildingId;
  const currentState: SelectionState = !buildingId ? { kind: 'missing' }
    : stateBuildingId !== buildingId ? { kind: 'loading', buildingId } : state;

  const currentBuilding = retained?.id.toLowerCase() === buildingId ? retained : null;
  const ready = accountActive && currentState.kind === 'ready';
  const message = currentState.kind === 'loading' ? text.buildingDetailsLoading
      : currentState.kind === 'missing' ? text.buildingSelectionRequired
        : text.buildingDetailsUnavailable;
  const sites = [
    { key: 'control', label: text.control, href: '/building-control/' },
    { key: 'instrumentation', label: text.instrumentation, href: '/instrumentation/' }
  ] as const;
  return <>
    {!ready && <main className={`building-selection-state building-selection-state--${currentSite}`} role={currentState.kind === 'loading' ? 'status' : 'alert'}>
      <h1>{text.buildingSelectionTitle}</h1>
      <p>{message}</p>
      {currentState.kind === 'unavailable' && <>
        <button ref={retryButton} type="button" onClick={() => setRetry(value => value + 1)}>{text.retry}</button>
        <a href={withBuildingSelection('/', currentState.buildingId)}>{text.applicationsHome}</a>
      </>}
      {currentState.kind === 'missing' && <a href="/">{text.applicationsHome}</a>}
    </main>}
    {currentBuilding && <ProtectedContent active={ready} rootRef={protectedRoot}>
    <header className={`building-site-context building-site-context--${currentSite}`}>
      <a className="building-site-name" href={withBuildingSelection('/', currentBuilding.id)}>
        {text.selectedBuildingName}: <strong>{currentBuilding.name}</strong>
      </a>
      <nav aria-label={text.buildingSites}>
        {sites.map(site => <a key={site.key} href={withBuildingSelection(site.href, currentBuilding.id)}
          aria-current={site.key === currentSite ? 'page' : undefined}>
          {site.label}
        </a>)}
      </nav>
    </header>
    {children(currentBuilding)}
    </ProtectedContent>}
  </>;
}
