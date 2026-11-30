import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { boundedRequest, loginHref, useAccountActive } from '../../../shared/frontend/account.js';
import { isBuildingId } from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { isRole, roleLabels, roles } from './building-roles.js';
import type { Role } from './building-roles.js';

interface Invitation {
  id: string; buildingId: string; buildingName: string; email: string; role: Role; expiresAt: string;
}
type ListState = { kind: 'loading' | 'error' | 'denied' | 'mfa' } |
  { kind: 'ready'; invitations: Invitation[]; more: boolean };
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
    return body && typeof body === 'object' && 'type' in body ? body.type : null;
  } catch { return null; }
}

export function BuildingInvitations({ buildingId, emailVerified, onAccepted }: {
  buildingId?: string; emailVerified?: boolean; onAccepted?: () => void;
}): React.JSX.Element {
  const active = useAccountActive();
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
  const generation = useRef(0);
  const pendingRef = useRef(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const originRef = useRef<HTMLElement | null>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const pendingStatusRef = useRef<HTMLParagraphElement>(null);
  const stepUpRef = useRef<HTMLAnchorElement>(null);
  const focusOutcome = useRef(false);
  const confirmationDescriptionId = useId();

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
      return { status: response.status, body: await response.json() as unknown };
    }).then(result => {
      if (current !== requestGeneration.current) return;
      if (result.status === 403 || result.status === 404) {
        setState({ kind: result.body === 'urn:devices:problem:mfa-required' ? 'mfa' : 'denied' });
        return;
      }
      if (!Array.isArray(result.body) || !result.body.every(isInvitation) ||
          (owner && result.body.some(item => item.buildingId.toLowerCase() !== buildingId.toLowerCase()))) {
        setState({ kind: 'error' });
        return;
      }
      setState({ kind: 'ready', invitations: result.body.slice(0, 50), more: result.body.length > 50 });
      if (!pendingRef.current) setUncertain(false);
    }).catch(() => {
      if (current === requestGeneration.current) setState({ kind: 'error' });
    });
    return () => { requestGeneration.current++; controller.abort(); };
  }, [active, base, buildingId, offset, owner, reload]);

  useLayoutEffect(() => {
    if (action) confirmRef.current?.focus();
    else if (focusOutcome.current && active) {
      if (pending) pendingStatusRef.current?.focus();
      else {
        if (state.kind === 'mfa') stepUpRef.current?.focus();
        else if (message) outcomeRef.current?.focus();
        focusOutcome.current = false;
      }
    }
  }, [action, active, message, pending, state.kind]);

  const refresh = () => setReload(value => value + 1);
  const mutate = async (target: 'create' | Action) => {
    if (pendingRef.current || uncertain || !active || state.kind !== 'ready') return;
    const current = generation.current;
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
        headers: create ? { 'X-CSRF': '1', 'Content-Type': 'application/json' } : { 'X-CSRF': '1' },
        ...(create ? { body: JSON.stringify({ email: email.trim(), role }) } : {})
      }, async response => ({ response, type: response.ok ? null : await problemType(response) }));
      if (current !== generation.current) {
        setUncertain(true);
        setMessage(text.invitationUncertain);
        return;
      }
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) {
        setMessage(text.invitationsDenied);
        setState({ kind: type === 'urn:devices:problem:mfa-required' ? 'mfa' : 'denied' });
      } else if (response.status === 404) {
        setUncertain(true);
        setMessage(text.invitationUnavailable);
      } else if (create && response.status === 400) {
        setMessage(text.invitationInvalid);
      } else if (create && response.status === 429) {
        setMessage(text.invitationLimit);
      } else if (!response.ok) {
        setUncertain(true);
        setMessage(text.invitationUncertain);
      } else {
        setMessage(create ? text.invitationRequested : text.invitationUpdated);
        if (create) setEmail('');
        if (!create && target.kind === 'accept') onAccepted?.();
        refresh();
      }
    } catch {
      setUncertain(true);
      setMessage(text.invitationUncertain);
    } finally {
      pendingRef.current = false;
      setPending(false);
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
  return <section className={owner ? 'invitation-section' : 'shell-panel'} aria-label={title}>
    {owner ? <h3>{title}</h3> : <h2>{title}</h2>}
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
    {state.kind === 'ready' && <>
      {owner && <form onSubmit={submit} aria-label={text.inviteBuildingMember}>
        <label>{text.inviteEmail}<input type="email" required maxLength={320} value={email}
          disabled={pending || uncertain} onChange={event => setEmail(event.target.value)} /></label>
        <label>{text.inviteRole}<select value={role} disabled={pending || uncertain}
          onChange={event => { if (isRole(event.target.value)) setRole(event.target.value); }}>
          {roles.map(value => <option key={value} value={value}>{roleLabels[value]}</option>)}
        </select></label>
        <button type="submit" disabled={pending || uncertain || !email.trim()}>{text.sendInvite}</button>
      </form>}
      {state.invitations.length === 0 ? <p>{text.noInvitations}</p> : <ul className="user-list">
        {state.invitations.map(invitation => <li key={invitation.id}>
          <div><p>{owner ? invitation.email : invitation.buildingName}</p>
            <p>{text.memberRole}: {roleLabels[invitation.role]}</p>
            <p>{text.invitationExpires}: <time dateTime={invitation.expiresAt}>{expiryFormatter.format(new Date(invitation.expiresAt))}</time></p>
          </div>
          <div>{owner ? <button type="button" disabled={pending || uncertain}
            aria-label={text.revokeInvitationNamed.replace('{email}', () => invitation.email)}
            onClick={() => confirm({ kind: 'revoke', invitation })}>{text.revokeInvitation}</button> : <>
            <button type="button" disabled={pending || uncertain}
              aria-label={text.acceptInvitationNamed.replace('{name}', () => invitation.buildingName)}
              onClick={() => confirm({ kind: 'accept', invitation })}>{text.acceptInvitation}</button>
            <button type="button" disabled={pending || uncertain}
              aria-label={text.declineInvitationNamed.replace('{name}', () => invitation.buildingName)}
              onClick={() => confirm({ kind: 'decline', invitation })}>{text.declineInvitation}</button>
          </>}</div>
        </li>)}
      </ul>}
      <div className="pagination">
        <button type="button" disabled={pending || uncertain || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>{text.previousInvitations}</button>
        <button type="button" disabled={pending || uncertain || !state.more} onClick={() => setOffset(offset + 50)}>{text.moreInvitations}</button>
        <button type="button" disabled={pending} onClick={refresh}>{text.refreshInvitations}</button>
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
