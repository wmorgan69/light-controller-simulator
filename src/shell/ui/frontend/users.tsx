import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import KeyboardArrowLeftIcon from '@mui/icons-material/KeyboardArrowLeft';
import KeyboardArrowRightIcon from '@mui/icons-material/KeyboardArrowRight';
import { boundedFetch, boundedRequest, loginHref, useAccountActive } from '../../../shared/frontend/account.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { useNavigationGuard } from '../../../shared/frontend/navigation.js';

interface User {
  userId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  status: string;
}
interface Page {
  users: User[];
  offset: number;
  limit: number;
  total: number;
}
type ListState = { kind: 'loading' | 'error' | 'forbidden' } | { kind: 'ready'; page: Page };

function isPage(value: unknown): value is Page {
  if (!value || typeof value !== 'object') return false;
  const page = value as Record<string, unknown>;
  return Number.isInteger(page.offset) && Number.isInteger(page.limit) && Number.isInteger(page.total) &&
    (page.offset as number) >= 0 && (page.limit as number) > 0 && (page.total as number) >= 0 &&
    Array.isArray(page.users) && page.users.every((value: unknown) => {
      if (!value || typeof value !== 'object') return false;
      const user = value as Record<string, unknown>;
      return typeof user.userId === 'string' && typeof user.name === 'string' &&
        typeof user.email === 'string' && typeof user.emailVerified === 'boolean' &&
        typeof user.status === 'string';
    });
}

function notifyAuthentication(response: Response): void {
  if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
}

export function Users({ embedded = false }: { embedded?: boolean }): React.JSX.Element {
  const Container = embedded ? 'section' : 'main';
  const Heading = embedded ? 'h2' : 'h1';
  const ListHeading = embedded ? 'h3' : 'h2';
  const UserHeading = embedded ? 'h4' : 'h3';
  const accountActive = useAccountActive();
  const [offset, setOffset] = useState(0);
  const [state, setState] = useState<ListState>({ kind: 'loading' });
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [canCreateBuildings, setCanCreateBuildings] = useState(true);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [confirm, setConfirm] = useState<User | null>(null);
  useNavigationGuard(pending ? 'pending' : name.trim() || email.trim() ? 'dirty' : 'clean');
  const version = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const confirmationButton = useRef<HTMLButtonElement | null>(null);
  const actionButtons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef<string | null>(null);
  const previousActive = useRef(accountActive);
  const activeRef = useRef(accountActive);
  const userInitiatedPageLoad = useRef(false);
  const userListInFlight = useRef(false);
  const focusAfterRecovery = useRef(false);
  const recoveryReloadPending = useRef(false);
  const focusOutcome = useRef(false);
  const pendingStatus = useRef<HTMLParagraphElement | null>(null);
  const outcomeStatus = useRef<HTMLParagraphElement | null>(null);
  const stepUpLink = useRef<HTMLAnchorElement | null>(null);

  const forbidden = (focusStepUp = false) => {
    if (focusStepUp) {
      focusOutcome.current = true;
      if (!activeRef.current) focusAfterRecovery.current = true;
    }
    userListInFlight.current = false;
    recoveryReloadPending.current = false;
    version.current++;
    controller.current?.abort();
    setState({ kind: 'forbidden' });
  };

  const load = useCallback((pageOffset: number, focusOnForbidden = false, recovering = false) => {
    const current = ++version.current;
    userListInFlight.current = focusOnForbidden;
    recoveryReloadPending.current = recovering;
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setState({ kind: 'loading' });
    const timer = window.setTimeout(() => {
      next.abort();
      if (current === version.current) {
        version.current++;
        userListInFlight.current = false;
        recoveryReloadPending.current = false;
        setState({ kind: 'error' });
      }
    }, 10000);
    next.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
    void (async () => {
      try {
        const response = await fetch(`/api/accounts/users?offset=${pageOffset}&limit=50`, {
          cache: 'no-store', credentials: 'same-origin', signal: next.signal
        });
        if (current !== version.current || next.signal.aborted) return;
        notifyAuthentication(response);
        if (response.status === 403) { forbidden(focusOnForbidden); return; }
        if (!response.ok) {
          recoveryReloadPending.current = false;
          setState({ kind: 'error' });
          return;
        }
        const page: unknown = await response.json();
        if (current === version.current && !next.signal.aborted) {
          recoveryReloadPending.current = false;
          setState(isPage(page) ? { kind: 'ready', page } : { kind: 'error' });
        }
      } catch {
        if (current === version.current) {
          recoveryReloadPending.current = false;
          setState({ kind: 'error' });
        }
      } finally {
        window.clearTimeout(timer);
        if (current === version.current) userListInFlight.current = false;
      }
    })();
  }, []);

  useEffect(() => {
    const requestVersion = version;
    const requestController = controller;
    const focusOnForbidden = userInitiatedPageLoad.current;
    userInitiatedPageLoad.current = false;
    load(offset, focusOnForbidden);
    return () => { requestVersion.current++; requestController.current?.abort(); };
  }, [load, offset]);

  useLayoutEffect(() => {
    activeRef.current = accountActive;
    if (accountActive && !previousActive.current) {
      const focusOnForbidden = focusAfterRecovery.current;
      focusAfterRecovery.current = false;
      load(offset, focusOnForbidden, true);
    }
    if (!accountActive && previousActive.current) {
      if (userListInFlight.current) focusAfterRecovery.current = true;
      userListInFlight.current = false;
      version.current++;
      controller.current?.abort();
    }
    previousActive.current = accountActive;
  }, [accountActive, load, offset]);

  useLayoutEffect(() => {
    if (confirm) confirmationButton.current?.focus();
    else if (restoreFocus.current) {
      actionButtons.current.get(restoreFocus.current)?.focus();
      restoreFocus.current = null;
    }
  }, [confirm]);

  useLayoutEffect(() => {
    if (!focusOutcome.current || !accountActive || recoveryReloadPending.current) return;
    if (state.kind === 'forbidden') {
      stepUpLink.current?.focus();
      focusOutcome.current = false;
    } else if (pending) {
      pendingStatus.current?.focus();
    } else if (message) {
      outcomeStatus.current?.focus();
      focusOutcome.current = false;
    }
  }, [accountActive, pending, state, message]);

  const invite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setMessage('');
    try {
      const response = await boundedFetch('/api/accounts/users/invitations', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF': '1' },
        body: JSON.stringify({
          name: name.trim(), email: email.trim(), canCreateBuildings
        })
      });
      notifyAuthentication(response);
      if (response.status === 403) { setMessage(text.invitationForbidden); forbidden(true); return; }
      if (!response.ok) { setMessage(response.status === 409 ? text.conflict : text.invitationFailed); return; }
      setName('');
      setEmail('');
      setCanCreateBuildings(true);
      setMessage(text.invitationSent);
      if (offset === 0) load(0, true);
      else { userInitiatedPageLoad.current = true; setOffset(0); }
    } catch {
      setMessage(text.invitationFailed);
    } finally {
      setPending(false);
    }
  };

  const changeStatus = async (user: User) => {
    if (pending) return;
    const enabling = user.status === 'disabled';
    focusOutcome.current = true;
    setPending(true);
    setMessage('');
    setConfirm(null);
    try {
      const { response, problemType } = await boundedRequest(`/api/accounts/users/${encodeURIComponent(user.userId)}/${enabling ? 'enable' : 'disable'}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF': '1' }
      }, async response => {
        let problemType: unknown = null;
        if (response.status === 503 || response.status === 409) {
          try {
            const body: unknown = await response.json();
            if (body && typeof body === 'object' && 'type' in body) problemType = body.type;
          } catch {
            // A missing or malformed problem body is an unconfirmed update.
          }
        }
        return { response, problemType };
      });
      notifyAuthentication(response);
      if (response.status === 403) { setMessage(text.actionForbidden); forbidden(true); return; }
      if (!response.ok) {
        const pendingRevocation = enabling && response.status === 503 &&
          problemType === 'urn:devices:problem:session-revocation-pending';
        const incompleteInvitation = !enabling && response.status === 409 &&
          problemType === 'urn:devices:problem:incomplete-invitation';
        setMessage(pendingRevocation ? text.revocationPending :
          incompleteInvitation ? text.incompleteInvitation : text.actionFailed);
        if (!pendingRevocation && !incompleteInvitation) {
          version.current++;
          controller.current?.abort();
          setState({ kind: 'error' });
        }
        return;
      }
      setMessage(enabling ? text.enabled : text.disableAccepted);
      load(offset, true);
    } catch {
      setMessage(text.actionFailed);
      version.current++;
      controller.current?.abort();
      setState({ kind: 'error' });
    } finally {
      setPending(false);
    }
  };

  const resendInvitation = async (user: User) => {
    if (pending) return;
    focusOutcome.current = true;
    setPending(true);
    setMessage('');
    try {
      const { response, problemType } = await boundedRequest(
        `/api/accounts/users/${encodeURIComponent(user.userId)}/resend-invitation`, {
          method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF': '1' }
        }, async response => {
          let problemType: unknown = null;
          if (response.status === 409 || response.status === 429) {
            try {
              const body: unknown = await response.json();
              if (body && typeof body === 'object' && 'type' in body) problemType = body.type;
            } catch {
              // A missing or malformed problem body is an unconfirmed request.
            }
          }
          return { response, problemType };
        });
      notifyAuthentication(response);
      if (response.status === 403) { setMessage(text.actionForbidden); forbidden(true); return; }
      if (response.status === 202) setMessage(text.invitationResent);
      else if (response.status === 429 && problemType === 'urn:devices:problem:invitation-resend-rate-limited')
        setMessage(text.invitationResendRateLimited);
      else if (response.status === 409 && problemType === 'urn:devices:problem:incomplete-invitation')
        setMessage(text.invitationResendIncomplete);
      else if (response.status === 404 ||
          (response.status === 409 && problemType === 'urn:devices:problem:invitation-not-pending'))
        setMessage(text.invitationResendNotPending);
      else setMessage(text.invitationResendPending);
    } catch {
      setMessage(text.invitationResendPending);
    } finally {
      setPending(false);
    }
  };

  return <Container className={embedded ? undefined : 'shell-main'}>
    <Heading>{text.usersTitle}</Heading><p>{text.usersIntro}</p>
    {state.kind === 'forbidden' ? <section role="alert"><p>{text.listForbidden}</p>
      {(message === text.invitationForbidden || message === text.actionForbidden) && <p>{message}</p>}
      <a ref={stepUpLink} className="shell-button" href={loginHref('/users', true)} target="_blank" rel="noopener noreferrer"
        title={text.opensNewTab}>{text.stepUp}</a></section> : <>
      {(state.kind === 'ready' || state.kind === 'error') && <section className="shell-panel" aria-labelledby="invite-title">
        <ListHeading id="invite-title">{text.invite}</ListHeading>
        <p>{text.inviteApplicationIntro}</p>
        <form onSubmit={event => void invite(event)}>
          <label>{text.name}<input required maxLength={200} value={name} onChange={event => setName(event.target.value)} /></label>
          <label>{text.email}<input required type="email" maxLength={320} value={email} onChange={event => setEmail(event.target.value)} /></label>
          <label className="account-invitation-creator">
            <input type="checkbox" checked={canCreateBuildings}
              onChange={event => setCanCreateBuildings(event.target.checked)} />
            <span>{text.inviteCanCreateBuildings}</span>
          </label>
          <button type="submit" disabled={pending || !name.trim() || !email.trim()}>{text.sendInvite}</button>
        </form>
      </section>}
      {pending && focusOutcome.current && <p ref={pendingStatus} role="status" tabIndex={-1}>{text.updatingAccount}</p>}
      {message && <p ref={outcomeStatus} role="status" tabIndex={-1}>{message}</p>}
      <section className="shell-panel" aria-labelledby="users-title">
        <ListHeading id="users-title">{embedded ? text.peopleUsers : text.usersTitle}</ListHeading>
        {state.kind === 'loading' && <p role="status">{text.listLoading}</p>}
        {state.kind === 'error' && <div role="alert"><p>{text.listError}</p><button type="button" onClick={() => load(offset, true)}>{text.retry}</button></div>}
        {state.kind === 'ready' && <>
          <button type="button" onClick={() => load(offset, true)} disabled={pending}>{text.refresh}</button>
          {state.page.users.length === 0 ? <p>{text.empty}</p> : <ul className="user-list">
            {state.page.users.map(user => <li key={user.userId}>
              <div><UserHeading>{user.name}</UserHeading><p>{user.email}</p><p>{text.status}: {user.status === 'active' ? text.active : user.status === 'invited' ? text.invited : user.status === 'disabled' ? text.disabled : user.status}</p>
                <p>{text.verified}: {user.emailVerified ? text.yes : text.no}</p></div>
              {confirm?.userId === user.userId ? <div role="group"
                aria-label={(user.status === 'disabled' ? text.enableUser : text.disableUser).replace('{name}', user.name)}>
                <p>{user.status === 'disabled' ? text.confirmEnable : text.confirmDisable}</p>
                <button ref={confirmationButton} type="button" disabled={pending} onClick={() => void changeStatus(user)}>{user.status === 'disabled' ? text.enable : text.disable}</button>
                <button type="button" disabled={pending} onClick={() => { restoreFocus.current = user.userId; setConfirm(null); }}>{text.cancel}</button>
              </div> : <div className="user-actions">
                {user.status === 'invited' && <button type="button" disabled={pending}
                  aria-label={text.resendInvitationTo.replace('{name}', () => user.name)}
                  onClick={() => void resendInvitation(user)}>{text.resendInvitation}</button>}
                <button type="button" disabled={pending}
                  ref={element => { if (element) actionButtons.current.set(user.userId, element); else actionButtons.current.delete(user.userId); }}
                  aria-label={(user.status === 'disabled' ? text.enableUser : text.disableUser).replace('{name}', user.name)}
                  onClick={() => setConfirm(user)}>{user.status === 'disabled' ? text.enable : text.disable}</button>
              </div>}
            </li>)}
          </ul>}
          <div className="pagination">
            <button type="button" disabled={pending || offset === 0} onClick={() => { userInitiatedPageLoad.current = true; setOffset(Math.max(0, offset - 50)); }}>
              <KeyboardArrowLeftIcon aria-hidden="true" focusable="false" fontSize="small" />{text.previous}</button>
            <span>{text.page.replace('{start}', String(state.page.total ? state.page.offset + 1 : 0))
              .replace('{end}', String(state.page.offset + state.page.users.length)).replace('{total}', String(state.page.total))}</span>
            <button type="button" disabled={pending || state.page.offset + state.page.users.length >= state.page.total} onClick={() => { userInitiatedPageLoad.current = true; setOffset(offset + 50); }}>
              {text.next}<KeyboardArrowRightIcon aria-hidden="true" focusable="false" fontSize="small" /></button>
          </div>
        </>}
      </section>
    </>}
  </Container>;
}
