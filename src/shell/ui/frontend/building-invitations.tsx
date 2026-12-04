import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import KeyboardArrowLeftIcon from '@mui/icons-material/KeyboardArrowLeft';
import KeyboardArrowRightIcon from '@mui/icons-material/KeyboardArrowRight';
import { boundedRequest, loginHref, useAccountActive } from '../../../shared/frontend/account.js';
import { isBuildingId } from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { useNavigationGuard } from '../../../shared/frontend/navigation.js';
import { isRole, roleLabels, roles } from './building-roles.js';
import { buildingAttemptsChanged, PendingBuildingAttempts } from './pending-building-attempts.js';
import { listRange, listTotal } from './pagination.js';
import type { Role } from './building-roles.js';

interface Invitation {
  id: string; buildingId: string; buildingName: string; email: string; role: Role; expiresAt: string;
}
type ListState = { kind: 'loading' | 'error' | 'denied' | 'mfa' } |
  { kind: 'ready'; invitations: Invitation[]; more: boolean; total: number | null };
type Action = { kind: 'accept' | 'decline' | 'revoke'; invitation: Invitation };
const expiryFormatter = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  timeZone: 'UTC', timeZoneName: 'short'
});

function isInvitation(value: unknown): value is Invitation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return isBuildingId(item.id) && isBuildingId(item.buildingId) &&
    typeof item.buildingName === 'string' && item.buildingName.trim().length > 0 &&
    typeof item.email === 'string' && isRole(item.role) &&
    typeof item.expiresAt === 'string' && !Number.isNaN(Date.parse(item.expiresAt));
}

async function problemType(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object') return null;
    if ('title' in body && body.title === 'Invitation attempt conflict') return 'urn:devices:problem:invitation-attempt-conflict';
    if ('type' in body) return body.type;
    return 'status' in body && (body.status === 'completed' || body.status === 'fenced')
      ? `urn:devices:problem:invitation-attempt-${body.status}` : null;
  } catch { return null; }
}

export function BuildingInvitations({ buildingId, emailVerified, onAccepted, onOwnerAccessLost, onWorkState, externalBusy = false, draftLocked = false }: {
  buildingId?: string; emailVerified?: boolean; onAccepted?: () => void; onOwnerAccessLost?: () => void;
  onWorkState?: (state: { dirty: boolean; pending: boolean }) => void;
  externalBusy?: boolean;
  draftLocked?: boolean;
}): React.JSX.Element {
  const active = useAccountActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const owner = buildingId !== undefined;
  const base = owner ? `/api/building-control/buildings/${encodeURIComponent(buildingId)}/invitations` :
    '/api/building-control/invitations';
  const [state, setState] = useState<ListState>({ kind: 'loading' });
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [action, setAction] = useState<Action | null>(null);
  const [attemptStore, setAttemptStore] = useState<PendingBuildingAttempts | null>(null);
  const [attempts, setAttempts] = useState<string[]>([]);
  const [attemptError, setAttemptError] = useState(false);
  const [attemptLimit, setAttemptLimit] = useState(false);
  const [checkingAttempts, setCheckingAttempts] = useState(false);
  const [attemptReload, setAttemptReload] = useState(0);
  useNavigationGuard(pending || checkingAttempts || !!action || (!owner && uncertain) ? 'pending' : owner && (email.trim() || role !== 'viewer') ? 'dirty' : 'clean',
    owner ? 'building-more' : undefined);
  const generation = useRef(0);
  const pendingRef = useRef(false);
  const checkingAttemptsRef = useRef(false);
  const externalRefresh = useRef(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const originRef = useRef<HTMLElement | null>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const pendingStatusRef = useRef<HTMLParagraphElement>(null);
  const stepUpRef = useRef<HTMLAnchorElement>(null);
  const checkAttemptsRef = useRef<HTMLButtonElement>(null);
  const attemptErrorRef = useRef<HTMLDivElement>(null);
  const attemptLimitRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusOutcome = useRef(false);
  const confirmationDescriptionId = useId();
  useEffect(() => {
    onWorkState?.({ dirty: owner && (!!email.trim() || role !== 'viewer'), pending: pending || checkingAttempts || !!action });
  }, [action, checkingAttempts, email, onWorkState, owner, pending, role]);

  useEffect(() => {
    if (!buildingId || !active) {
      setAttemptStore(null);
      return;
    }
    let current = true;
    let store: PendingBuildingAttempts | null = null;
    const update = (event?: Event) => {
      if (!current) return;
      try {
        const earlyRemoval = !store && event instanceof StorageEvent &&
          (event.key === null || (event.oldValue !== null && event.newValue === null));
        if (earlyRemoval) {
          if (pendingRef.current || checkingAttemptsRef.current) externalRefresh.current = true;
          else {
            setState({ kind: 'loading' });
            setReload(value => value + 1);
          }
        }
        if (!store) return;
        const values = store.list();
        if (event && store.isRemoval(event)) {
          if (pendingRef.current || checkingAttemptsRef.current) externalRefresh.current = true;
          else {
            setState({ kind: 'loading' });
            setReload(value => value + 1);
          }
        }
        setAttempts(values);
        setAttemptError(false);
      } catch {
        setAttemptError(true);
      }
    };
    setAttemptStore(null);
    setAttemptError(false);
    void PendingBuildingAttempts.forBuilding(buildingId, 'invitation').then(value => {
      if (!current) return;
      store = value;
      update();
      setAttemptStore(value);
    }).catch(() => { if (current) setAttemptError(true); });
    window.addEventListener('storage', update);
    window.addEventListener(buildingAttemptsChanged('invitation'), update);
    return () => {
      current = false;
      window.removeEventListener('storage', update);
      window.removeEventListener(buildingAttemptsChanged('invitation'), update);
    };
  }, [active, buildingId, attemptReload]);

  useEffect(() => {
    const requestGeneration = generation;
    const current = ++requestGeneration.current;
    const controller = new AbortController();
    setState({ kind: 'loading' });
    setAction(null);
    if (!active) return () => { requestGeneration.current++; controller.abort(); };
    void boundedRequest(`${base}?offset=${offset}&limit=51`, {
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    }, async response => {
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) return { status: 403, body: await problemType(response) };
      if (response.status === 404) return { status: 404, body: null };
      if (!response.ok) throw new Error('Invitation list failed');
      return { status: response.status, body: await response.json() as unknown,
        total: owner ? listTotal(response) : null };
    }).then(result => {
      if (current !== requestGeneration.current) return;
      if (result.status === 403 || result.status === 404) {
        const mfa = result.body === 'urn:devices:problem:mfa-required';
        if (owner && !mfa) onOwnerAccessLost?.();
        setState({ kind: mfa ? 'mfa' : 'denied' });
        return;
      }
      const total = typeof result.total === 'number' ? result.total : null;
      if (!Array.isArray(result.body) || !result.body.every(isInvitation) ||
          (owner && (result.body.some(item => item.buildingId.toLowerCase() !== buildingId.toLowerCase()) ||
            total === null || result.body.length > Math.max(0, total - offset)))) {
        setState({ kind: 'error' });
        return;
      }
      if (total !== null && offset > 0 && offset >= total) {
        setOffset(total ? Math.floor((total - 1) / 50) * 50 : 0);
        return;
      }
      if (total === null && offset > 0 && result.body.length === 0) {
        setOffset(Math.max(0, offset - 50));
        return;
      }
      setState({ kind: 'ready', invitations: result.body.slice(0, 50), more: result.body.length > 50, total });
      if (!owner && !pendingRef.current) setUncertain(false);
    }).catch(() => {
      if (current === requestGeneration.current) setState({ kind: 'error' });
    });
    return () => { requestGeneration.current++; controller.abort(); };
  }, [active, base, buildingId, offset, onOwnerAccessLost, owner, reload]);

  useLayoutEffect(() => {
    if (action) confirmRef.current?.focus();
    else if (focusOutcome.current && active) {
      if (pending) pendingStatusRef.current?.focus();
      else if (checkingAttempts) return;
      else {
        if (state.kind === 'mfa') stepUpRef.current?.focus();
        else if (attemptLimit) attemptLimitRef.current?.focus();
        else if (attemptError) attemptErrorRef.current?.focus();
        else if (message) outcomeRef.current?.focus();
        focusOutcome.current = false;
      }
    }
  }, [action, active, attemptError, attemptLimit, checkingAttempts, message, pending, state.kind]);

  const refresh = () => setReload(value => value + 1);
  const checkAttempts = async () => {
    if (!attemptStore || attemptLimit || pendingRef.current || checkingAttemptsRef.current || externalBusy || !active || state.kind !== 'ready') return;
    const current = generation.current;
    checkingAttemptsRef.current = true;
    setCheckingAttempts(true);
    setAttemptError(false);
    try {
      for (const attempt of attemptStore.list()) {
        const { response, body } = await boundedRequest(`${base}/attempts/${encodeURIComponent(attempt)}/reconcile`, {
          method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF': '1' }
        }, async response => ({
          response, body: response.ok ? await response.json() as unknown :
            response.status === 403 || response.status === 429 ? await problemType(response) : null
        }));
        if (current !== generation.current) return;
        focusOutcome.current = document.activeElement === checkAttemptsRef.current;
        if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
        if (response.status === 429 && body === 'urn:devices:problem:invitation-attempt-limit') {
          setAttemptLimit(true);
          return;
        }
        if (response.status === 403 || response.status === 404) {
          const mfa = body === 'urn:devices:problem:mfa-required';
          if (!mfa) onOwnerAccessLost?.();
          setState({ kind: mfa ? 'mfa' : 'denied' });
          throw new Error('Invitation reconciliation is not authorized');
        }
        if (!response.ok || !body || typeof body !== 'object' || !('status' in body) ||
            (body.status !== 'completed' && body.status !== 'fenced'))
          throw new Error('Invitation reconciliation failed');
        attemptStore.remove(attempt);
      }
      setMessage(text.invitationAttemptChecked);
      refresh();
    } catch {
      if (current === generation.current) {
        focusOutcome.current = document.activeElement === checkAttemptsRef.current;
        setAttemptError(true);
      }
    } finally {
      checkingAttemptsRef.current = false;
      setCheckingAttempts(false);
      if (externalRefresh.current) {
        externalRefresh.current = false;
        setState({ kind: 'loading' });
        refresh();
      }
    }
  };
  const mutate = async (target: 'create' | Action) => {
    if (pendingRef.current || uncertain || externalBusy || !active || state.kind !== 'ready' ||
        (owner && (!attemptStore || attemptError || attemptLimit || attempts.length > 0 || checkingAttempts))) return;
    const current = generation.current;
    let attempt: string | null = null;
    if (owner) {
      try {
        if (!attemptStore) return;
        attempt = attemptStore.add();
      } catch {
        setAttemptError(true);
        return;
      }
    }
    pendingRef.current = true;
    focusOutcome.current = true;
    setPending(true);
    setMessage('');
    setAction(null);
    const create = target === 'create';
    const url = create ? base : owner ? `${base}/${encodeURIComponent(target.invitation.id)}` :
      `${base}/${encodeURIComponent(target.invitation.id)}/${target.kind}`;
    try {
      const { response, type } = await boundedRequest(url, {
        method: !create && owner ? 'DELETE' : 'POST',
        credentials: 'same-origin',
        headers: {
          'X-CSRF': '1',
          ...(create ? { 'Content-Type': 'application/json' } : {}),
          ...(attempt ? { 'X-Invitation-Attempt': attempt } : {})
        },
        ...(create ? { body: JSON.stringify({ email: email.trim(), role }) } : {})
      }, async response => ({ response, type: response.ok ? null : await problemType(response) }));
      if (current !== generation.current) {
        if (!owner) setUncertain(true);
        setMessage(owner ? text.invitationOwnerUncertain : text.invitationUncertain);
        return;
      }
      if (attempt && attemptStore && (response.ok || [400, 403, 404, 429].includes(response.status) ||
          (response.status === 409 && (type === 'urn:devices:problem:invitation-attempt-completed' ||
            type === 'urn:devices:problem:invitation-attempt-fenced'))))
        attemptStore.remove(attempt);
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) {
        setMessage(text.invitationsDenied);
        const mfa = type === 'urn:devices:problem:mfa-required';
        if (owner && !mfa) onOwnerAccessLost?.();
        setState({ kind: mfa ? 'mfa' : 'denied' });
      } else if (response.status === 404) {
        if (!owner) setUncertain(true);
        setMessage(text.invitationUnavailable);
      } else if (create && response.status === 400) {
        setMessage(text.invitationInvalid);
      } else if (owner && response.status === 409 && (type === 'urn:devices:problem:invitation-attempt-completed' ||
                 type === 'urn:devices:problem:invitation-attempt-fenced')) {
        setMessage(text.invitationAttemptChecked);
        refresh();
      } else if (owner && response.status === 409 && type === 'urn:devices:problem:invitation-attempt-conflict') {
        setMessage(text.invitationAttemptConflict);
        refresh();
      } else if (create && response.status === 429) {
        if (type === 'urn:devices:problem:invitation-attempt-limit') setAttemptLimit(true);
        else setMessage(text.invitationLimit);
      } else if (owner && response.status === 429 && type === 'urn:devices:problem:invitation-attempt-limit') {
        setAttemptLimit(true);
      } else if (!response.ok) {
        if (!owner) setUncertain(true);
        setMessage(owner ? text.invitationOwnerUncertain : text.invitationUncertain);
      } else {
        setMessage(create ? text.invitationRequested : text.invitationUpdated);
        if (create) { setEmail(''); setRole('viewer'); }
        if (!create && target.kind === 'accept') onAccepted?.();
        refresh();
      }
    } catch {
      if (!owner) setUncertain(true);
      setMessage(owner ? text.invitationOwnerUncertain : text.invitationUncertain);
    } finally {
      if (pendingStatusRef.current && document.activeElement !== pendingStatusRef.current && activeRef.current)
        focusOutcome.current = false;
      pendingRef.current = false;
      setPending(false);
      if (externalRefresh.current) {
        externalRefresh.current = false;
        setState({ kind: 'loading' });
        refresh();
      }
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (email.trim()) void mutate('create');
  };
  const confirm = (next: Action) => {
    originRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAction(next);
  };
  const title = owner ? text.buildingInvitations : text.yourInvitations;
  const inputDisabled = state.kind !== 'ready' || pending || uncertain || (owner &&
    (!attemptStore || attemptError || attemptLimit || attempts.length > 0 || checkingAttempts));
  const mutationDisabled = inputDisabled || externalBusy;
  return <section className={owner ? 'invitation-section' : 'shell-panel'} aria-label={title}>
    {owner ? <h3 ref={headingRef} tabIndex={-1}>{title}</h3> : <h2 ref={headingRef} tabIndex={-1}>{title}</h2>}
    {!owner && emailVerified === false && <p>{text.invitationsRequireVerifiedEmail}</p>}
    {state.kind === 'loading' && <p role="status">{text.invitationsLoading}</p>}
    {state.kind === 'error' && <div role="alert"><p>{text.invitationsError}</p><button type="button" onClick={refresh}>{text.refreshInvitations}</button></div>}
    {state.kind === 'denied' && <div role="alert"><p>{text.invitationsDenied}</p><button type="button" onClick={refresh}>{text.refreshInvitations}</button></div>}
    {state.kind === 'mfa' && <div role="alert"><p>{text.mfaRequired}</p>
      <a ref={stepUpRef} className="shell-button" href={loginHref(window.location.pathname + window.location.search, true)}
        target="_blank" rel="noopener noreferrer" title={text.opensNewTab}>{text.stepUp}</a>
      <button type="button" onClick={refresh}>{text.refreshInvitations}</button></div>}
    {pending && <p ref={pendingStatusRef} tabIndex={-1} role="status">{text.invitationUpdating}</p>}
    {message && <p ref={outcomeRef} tabIndex={-1} role="status">{message}</p>}
    {owner && attemptError && <div ref={attemptErrorRef} tabIndex={-1} role="alert"><p>{text.invitationAttemptError}</p>
      <button type="button" onClick={() => { headingRef.current?.focus(); setAttemptReload(value => value + 1); }}>{text.retry}</button></div>}
    {owner && attemptLimit && <div ref={attemptLimitRef} tabIndex={-1} role="alert"><p>{text.invitationAttemptLimit}</p>
      <button type="button" onClick={() => { headingRef.current?.focus(); setAttemptLimit(false); }}>{text.retry}</button></div>}
    {owner && attempts.length > 0 && <div role="alert">
      <p>{text.invitationAttemptPending}</p>
      {state.kind === 'ready' && <button ref={checkAttemptsRef} type="button" disabled={pending || externalBusy || attemptLimit || !attemptStore}
        aria-disabled={checkingAttempts}
        onClick={() => void checkAttempts()}>
        {checkingAttempts ? text.invitationAttemptChecking : text.invitationAttemptCheck}</button>}
    </div>}
    {owner && <div hidden={state.kind !== 'ready'} inert={state.kind !== 'ready'}>
      <h4>{text.inviteBuildingMember}</h4>
      <p>{text.inviteBuildingMemberIntro}</p>
      <form onSubmit={submit} aria-label={text.inviteBuildingMember}>
        <label>{text.inviteEmail}<input type="email" required maxLength={320} value={email}
          disabled={inputDisabled || draftLocked} onChange={event => { if (!draftLocked) setEmail(event.target.value); }} /></label>
        <label>{text.inviteRole}<select value={role} disabled={inputDisabled || draftLocked}
          onChange={event => { if (!draftLocked && isRole(event.target.value)) setRole(event.target.value); }}>
          {roles.map(value => <option key={value} value={value}>{roleLabels[value]}</option>)}
        </select></label>
        <button type="submit" disabled={mutationDisabled || !email.trim()}>{text.sendInvite}</button>
      </form>
    </div>}
    {state.kind === 'ready' && <>
      {state.invitations.length === 0 ? <p>{text.noInvitations}</p> : <ul className="user-list">
        {state.invitations.map(invitation => <li key={invitation.id}>
          <div><p>{owner ? invitation.email : invitation.buildingName}</p>
            <p>{text.memberRole}: {roleLabels[invitation.role]}</p>
            <p>{text.invitationExpires}: <time dateTime={invitation.expiresAt}>{expiryFormatter.format(new Date(invitation.expiresAt))}</time></p>
          </div>
          <div>{owner ? <button type="button" disabled={mutationDisabled}
            aria-label={text.revokeInvitationNamed.replace('{email}', () => invitation.email)}
            onClick={() => confirm({ kind: 'revoke', invitation })}>{text.revokeInvitation}</button> : <>
            <button type="button" disabled={pending || uncertain || externalBusy}
              aria-label={text.acceptInvitationNamed.replace('{name}', () => invitation.buildingName)}
              onClick={() => confirm({ kind: 'accept', invitation })}>{text.acceptInvitation}</button>
            <button type="button" disabled={pending || uncertain || externalBusy}
              aria-label={text.declineInvitationNamed.replace('{name}', () => invitation.buildingName)}
              onClick={() => confirm({ kind: 'decline', invitation })}>{text.declineInvitation}</button>
          </>}</div>
        </li>)}
      </ul>}
      <div className="pagination">
        <button type="button" aria-label={text.previousInvitations} disabled={pending || uncertain || checkingAttempts || externalBusy || !!action || offset === 0}
          onClick={() => { headingRef.current?.focus(); setOffset(Math.max(0, offset - 50)); }}>
          <KeyboardArrowLeftIcon aria-hidden="true" focusable="false" fontSize="small" />{owner ? text.previous : text.previousInvitations}</button>
        {state.total !== null && <span role="status">{listRange(text.invitationsPage, offset, state.invitations.length, state.total)}</span>}
        <button type="button" aria-label={text.moreInvitations} disabled={pending || uncertain || checkingAttempts || externalBusy || !!action || !state.more}
          onClick={() => { headingRef.current?.focus(); setOffset(offset + 50); }}>
          {owner ? text.next : text.moreInvitations}<KeyboardArrowRightIcon aria-hidden="true" focusable="false" fontSize="small" /></button>
        <button type="button" disabled={pending || checkingAttempts || externalBusy || !!action} onClick={refresh}>{text.refreshInvitations}</button>
      </div>
      {action && <div role="group" aria-label={text.confirmAction}>
        <p id={confirmationDescriptionId}>{(action.kind === 'accept' ? text.confirmAcceptInvitation : action.kind === 'decline'
          ? text.confirmDeclineInvitation : text.confirmRevokeInvitation)
          .replace(/\{name\}|\{email\}/g, placeholder =>
            placeholder === '{name}' ? action.invitation.buildingName : action.invitation.email)}</p>
        <button ref={confirmRef} type="button" aria-describedby={confirmationDescriptionId} disabled={pending} onClick={() => void mutate(action)}>{text.confirmAction}</button>
        <button type="button" disabled={pending} onClick={() => { setAction(null); originRef.current?.focus(); }}>{text.cancel}</button>
      </div>}
    </>}
  </section>;
}
