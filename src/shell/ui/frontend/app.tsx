import { useEffect, useRef, useState } from 'react';
import { AccountBoundary, useAccountActive } from '../../../shared/frontend/account.js';
import type { Account } from '../../../shared/frontend/account.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { navigationEvent } from '../../../shared/frontend/navigation.js';
import { Dashboard } from './dashboard.js';
import { SiteHost } from './site-host.js';
import { Users } from './users.js';
import { PeopleAccess } from './people-access.js';
import buildingImage from './landing-building.jpg';

function Landing({ signInHref }: { signInHref: string }): React.JSX.Element {
  return <main className="landing-page">
    <section className="landing-hero">
      <div>
        <h1>{text.landingTitle}</h1>
        <p>{text.landingIntro}</p>
        <a className="landing-sign-in" href={signInHref}>{text.signIn}</a>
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
    {current === 'control' && <SiteHost site="control" />}
    {current === 'instrumentation' && <SiteHost site="instrumentation" />}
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
    signedOutContent={current === 'dashboard' ? href => <Landing signInHref={href} /> : undefined}
    publicContent={current === 'not-found' ? <NotFound /> : undefined}>
    {account => <RouteContent account={account} path={path} />}
  </AccountBoundary>;
}
