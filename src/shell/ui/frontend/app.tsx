import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Tooltip from '@mui/material/Tooltip';
import { AccountBoundary, useAccountActive } from '../../../shared/frontend/account.js';
import type { Account } from '../../../shared/frontend/account.js';
import { text } from '../../../shared/frontend/localization.en.js';
import type { MouseEventHandler } from 'react';
import { navigationEvent } from '../../../shared/frontend/navigation.js';
import { Dashboard } from './dashboard.js';
import { SiteHost } from './site-host.js';
import { Users } from './users.js';
import { PeopleAccess } from './people-access.js';
import buildingImage from './landing-building.jpg';

function Landing({ signInHref, onSignIn }: {
  signInHref: string; onSignIn: MouseEventHandler<HTMLAnchorElement>;
}): React.JSX.Element {
  return <main className="landing-page">
    <section className="landing-hero">
      <div>
        <h1>{text.landingTitle}</h1>
        <p>{text.landingIntro}</p>
        <a className="landing-sign-in" href={signInHref} onClick={onSignIn}>{text.signIn}</a>
      </div>
      <figure>
        <img src={buildingImage} alt="" />
        <figcaption>{text.landingIllustration}</figcaption>
      </figure>
    </section>
    <section aria-labelledby="landing-capabilities">
      <h2 id="landing-capabilities">{text.landingCapabilities}</h2>
      <div className="landing-cards">
        <article><h3>{text.control}</h3><p>{text.controlDescription}</p></article>
        <article><h3>{text.instrumentation}</h3><p>{text.instrumentationDescription}</p></article>
        <article><h3>{text.landingDesign}</h3><p>{text.landingDesignDescription}</p></article>
      </div>
    </section>
  </main>;
}

function route(path: string): 'dashboard' | 'people' | 'users' | 'control' | 'instrumentation' | 'not-found' {
  const normalized = path.replace(/\/+$/, '') || '/';
  if (normalized === '/') return 'dashboard';
  if (normalized === '/users') return 'users';
  if (normalized === '/people') return 'people';
  if (normalized === '/building-control') return 'control';
  if (normalized === '/instrumentation') return 'instrumentation';
  return 'not-found';
}

function SiteWorkspace({ site }: { site: 'control' | 'instrumentation' }): React.JSX.Element {
  const [split, setSplit] = useState(false);
  const [desktop, setDesktop] = useState(() => window.matchMedia('(min-width: 1200px)').matches);
  const [editing, setEditing] = useState(() => new URLSearchParams(window.location.search).get('editDesign') === '1');
  const [announcement, setAnnouncement] = useState('');
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const splitRef = useRef(split);
  const workspace = useRef<HTMLElement | null>(null);
  const splitButton = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  const restoreSplitFocus = useRef(false);
  const updateHeaderSlot = useCallback((element: HTMLElement | null) => {
    restoreSplitFocus.current = document.activeElement === splitButton.current;
    setHeaderSlot(element);
  }, []);
  splitRef.current = split;
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1200px)');
    const captureFocus = () => {
      const other = workspace.current?.querySelector(`[data-site="${site === 'control' ? 'instrumentation' : 'control'}"]`);
      restoreFocus.current = document.activeElement === splitButton.current ||
        (splitRef.current && !!other?.contains(document.activeElement));
    };
    const changed = () => {
      setDesktop(media.matches);
      if (!media.matches) {
        captureFocus();
        if (splitRef.current) {
          setAnnouncement(text.splitViewClosed);
          setSplit(false);
        }
      }
    };
    const navigated = () => {
      const editorOpen = new URLSearchParams(window.location.search).get('editDesign') === '1';
      setEditing(editorOpen);
      if (editorOpen) {
        captureFocus();
        if (splitRef.current) setAnnouncement(text.splitViewEditorClosed);
        setSplit(false);
      }
    };
    media.addEventListener('change', changed);
    window.addEventListener(navigationEvent, navigated);
    changed();
    return () => {
      media.removeEventListener('change', changed);
      window.removeEventListener(navigationEvent, navigated);
    };
  }, [site]);
  useLayoutEffect(() => {
    if (restoreSplitFocus.current && document.activeElement === document.body) splitButton.current?.focus();
    restoreSplitFocus.current = false;
  }, [headerSlot]);
  useLayoutEffect(() => {
    if ((!split || editing) && restoreFocus.current) {
      restoreFocus.current = false;
      const pane = workspace.current?.querySelector<HTMLElement>(`[data-site="${site}"]`);
      const heading = [...(pane?.querySelectorAll<HTMLElement>('h1[tabindex="-1"]') ?? [])]
        .find(element => !element.closest('[hidden], [inert], [aria-hidden="true"]'));
      (heading ?? pane)?.focus();
    }
  }, [desktop, editing, split, site]);

  const splitAction = desktop && !editing && <div className={headerSlot ? 'site-view-actions' : 'site-view-actions site-view-actions--fallback'}>
    <Tooltip title={split ? text.exitSplitView : text.splitViewLabel} describeChild>
      <button ref={splitButton} type="button" aria-label={text.splitViewLabel}
        aria-pressed={split} onClick={() => { setAnnouncement(''); setSplit(value => !value); }}>
        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" />
        </svg>
      </button>
    </Tooltip>
  </div>;
  return <div className="site-view-container">
    <span className="account-sr-only" role="status">{announcement}</span>
    {headerSlot ? createPortal(splitAction, headerSlot) : splitAction}
    <main ref={workspace} className={split ? 'site-workspace site-workspace--split' : 'site-workspace'}>
      {(['control', 'instrumentation'] as const).filter(item => split || item === site).map(item =>
        <section key={item} data-site={item} tabIndex={-1} className="site-workspace-pane" aria-label={item === 'control' ? text.control : text.instrumentation}>
          <SiteHost site={item} onHeaderSlot={item === site ? updateHeaderSlot : undefined} />
        </section>)}
    </main>
  </div>;
}

function RouteContent({ account, path }: { account: Account; path: string }): React.JSX.Element {
  const active = useAccountActive();
  const target = useRef<HTMLDivElement | null>(null);
  const previousPath = useRef(path);
  const focusRoute = useRef(false);
  const current = route(path);
  const title = current === 'dashboard' ? text.title : current === 'people' ? text.peopleAccess : current === 'users' ? text.usersTitle :
    current === 'control' ? text.control : current === 'instrumentation' ? text.instrumentation : text.pageNotFound;
  useEffect(() => {
    document.title = title;
    if (previousPath.current !== path) {
      previousPath.current = path;
      focusRoute.current = true;
    }
    if (active && focusRoute.current) {
      target.current?.focus();
      focusRoute.current = false;
    }
  }, [active, path, title]);
  return <div ref={target} tabIndex={-1} role="region" aria-label={title}>
    <span className="account-sr-only" aria-live="polite">{title}</span>
    {current === 'dashboard' && <Dashboard account={account} />}
    {current === 'users' && <Users />}
    {current === 'people' && <PeopleAccess account={account} />}
    {(current === 'control' || current === 'instrumentation') && <SiteWorkspace key={current} site={current} />}
  </div>;
}

function NotFound(): React.JSX.Element {
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => { document.title = text.pageNotFound; heading.current?.focus(); }, []);
  return <main className="account-state"><h1 ref={heading} tabIndex={-1}>{text.pageNotFound}</h1>
    <p>{text.pageNotFoundDescription}</p><a href="/">{text.backToBuildings}</a></main>;
}

export function ShellApp(): React.JSX.Element {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const changed = () => setPath(window.location.pathname);
    window.addEventListener(navigationEvent, changed);
    return () => window.removeEventListener(navigationEvent, changed);
  }, []);
  const current = route(path);
  return <AccountBoundary permission={current === 'users' ? 'accounts:admin' : undefined}
    signedOutContent={current === 'dashboard' ? (href, onSignIn) =>
      <Landing signInHref={href} onSignIn={onSignIn} /> : undefined}
    publicContent={current === 'not-found' ? <NotFound /> : undefined}>
    {account => <RouteContent account={account} path={path} />}
  </AccountBoundary>;
}
