import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { boundedRequest, ProtectedContent, useAccountActive } from './account.js';
import { buildingUnavailableEvent, selectedBuildingId, subscribeToBuildingSelectionChanges, withBuildingSelection } from './building-selection.js';
import { text } from './localization.en.js';

export interface SelectedBuilding {
  id: string;
  name: string;
}

const BuildingSiteHeaderContext = createContext<{ actions: HTMLElement | null } | null>(null);

export function useBuildingSiteHeader(): { actions: HTMLElement | null } | null {
  return useContext(BuildingSiteHeaderContext);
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

export function BuildingSiteBoundary({ currentSite, children, embedded = false, onHeaderSlot }: {
  currentSite: 'control' | 'instrumentation';
  children: (building: SelectedBuilding) => ReactNode;
  embedded?: boolean;
  onHeaderSlot?: (element: HTMLElement | null) => void;
}): JSX.Element {
  const [buildingId, setBuildingId] = useState<string | null>(selectedBuildingId());
  const [state, setState] = useState<SelectionState>({ kind: 'missing' });
  const [retained, setRetained] = useState<SelectedBuilding | null>(null);
  const [retry, setRetry] = useState(0);
  const [headerActions, setHeaderActions] = useState<HTMLElement | null>(null);
  const accountActive = useAccountActive();
  const generation = useRef(0);
  const protectedRoot = useRef<HTMLDivElement | null>(null);
  const retryButton = useRef<HTMLButtonElement | null>(null);
  const moveFocus = useRef(false);
  const retryFocus = useRef(false);
  const recoveryHeading = useRef<HTMLHeadingElement | null>(null);
  const retryFocusTarget = useRef<HTMLElement | null>(null);

  useEffect(() => subscribeToBuildingSelectionChanges(() => setBuildingId(selectedBuildingId())), []);

  useEffect(() => {
    const abandonRetryFocus = (event: FocusEvent) => {
      if (retryFocus.current && event.target === retryFocusTarget.current &&
          retryFocusTarget.current?.isConnected) {
        retryFocus.current = false;
        retryFocusTarget.current = null;
      }
    };
    document.addEventListener('focusout', abandonRetryFocus);
    return () => document.removeEventListener('focusout', abandonRetryFocus);
  }, []);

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
  useLayoutEffect(() => {
    if (!retryFocus.current) return;
    if (currentState.kind === 'loading') {
      retryFocusTarget.current = recoveryHeading.current;
      recoveryHeading.current?.focus();
    } else {
      const restore = document.activeElement === retryFocusTarget.current ||
        (document.activeElement === document.body && !retryFocusTarget.current?.isConnected);
      if (ready && restore) return;
      if (restore && currentState.kind === 'unavailable') {
        retryButton.current?.focus();
      }
      retryFocus.current = false;
      retryFocusTarget.current = null;
    }
  }, [currentState.kind, ready]);
  const message = currentState.kind === 'loading' ? text.buildingDetailsLoading
      : currentState.kind === 'missing' ? text.buildingSelectionRequired
        : text.buildingDetailsUnavailable;
  const otherSite = currentSite === 'control'
    ? { label: text.openInstrumentation, href: '/instrumentation/' }
    : { label: text.openControl, href: '/building-control/' };
  const Recovery = embedded ? 'div' : 'main';
  return <>
    {!ready && <Recovery className={`building-selection-state building-selection-state--${currentSite}`} role={currentState.kind === 'loading' ? 'status' : 'alert'}>
      <h1 ref={recoveryHeading} tabIndex={-1}>{text.buildingSelectionTitle}</h1>
      <p>{message}</p>
      {currentState.kind === 'unavailable' && <>
        <button ref={retryButton} type="button" onClick={() => {
          retryFocus.current = document.activeElement === retryButton.current;
          setRetry(value => value + 1);
        }}>{text.retry}</button>
        <a href={withBuildingSelection('/', currentState.buildingId)}>{text.applicationsHome}</a>
      </>}
      {currentState.kind === 'missing' && <a href="/">{text.applicationsHome}</a>}
    </Recovery>}
    {currentBuilding && <ProtectedContent active={ready} rootRef={protectedRoot}>
    <header className={`building-site-context building-site-context--${currentSite}`}>
      <div className="building-site-heading">
        <h1 ref={element => {
          if (element && retryFocus.current && ready) {
            if (document.activeElement === retryFocusTarget.current ||
                (document.activeElement === document.body && !retryFocusTarget.current?.isConnected))
              element.focus();
            retryFocus.current = false;
            retryFocusTarget.current = null;
          }
        }} tabIndex={-1} className="building-site-name">{currentBuilding.name}</h1>
        <p>{currentSite === 'control' ? text.controlSiteSubtitle : text.instrumentationSiteSubtitle}</p>
      </div>
      <nav aria-label={text.buildingSites}>
        <div ref={setHeaderActions} className="building-site-actions" />
        <a className="building-site-switch" href={withBuildingSelection(otherSite.href, currentBuilding.id)}>{otherSite.label}</a>
        {onHeaderSlot && <div ref={ready ? onHeaderSlot : undefined} className="building-site-shell-slot" />}
      </nav>
    </header>
    <BuildingSiteHeaderContext.Provider value={{ actions: headerActions }}>
      {children(currentBuilding)}
    </BuildingSiteHeaderContext.Provider>
    </ProtectedContent>}
  </>;
}
