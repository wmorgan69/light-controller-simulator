import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { boundedRequest, loginHref, useAccountActive } from '../../../shared/frontend/account.js';
import { isBuildingId } from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { BuildingInvitations } from './building-invitations.js';
import { isRole, roleLabels, roles } from './building-roles.js';
import type { Role } from './building-roles.js';

interface Member { userAccountId: string; role: Role }
type State = { kind: 'loading' | 'error' | 'denied' | 'mfa' } |
  { kind: 'ready'; role: Role; members: Member[]; more: boolean };
type Action = { kind: 'leave' } | { kind: 'remove' | 'role'; member: Member; role?: Role };
const isMember = (value: unknown): value is Member => {
  if (!value || typeof value !== 'object') return false;
  const member = value as Record<string, unknown>;
  return isBuildingId(member.userAccountId) && isRole(member.role);
};

async function problem(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === 'object' && 'type' in body ? body.type : null;
  } catch { return null; }
}

export function BuildingMembers({ buildingId, accountId, onMembershipChanged }: {
  buildingId: string; accountId: string; onMembershipChanged: () => void;
}): React.JSX.Element {
  const active = useAccountActive();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Role>>({});
  const generation = useRef(0);
  const pendingRef = useRef(false);
  const confirmationRef = useRef<HTMLButtonElement>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const pendingStatusRef = useRef<HTMLParagraphElement>(null);
  const stepUpRef = useRef<HTMLAnchorElement>(null);
  const focusOutcome = useRef(false);
  const actionOrigin = useRef<HTMLElement | null>(null);
  const confirmationDescriptionId = useId();
  const url = `/api/building-control/buildings/${encodeURIComponent(buildingId)}`;

  useEffect(() => {
    const requestGeneration = generation;
    const current = ++requestGeneration.current;
    const controller = new AbortController();
    setState({ kind: 'loading' });
    setAction(null);
    if (!active) return () => { requestGeneration.current++; controller.abort(); };
    const read = async (path: string) => boundedRequest(path, {
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    }, async response => {
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) return { status: 403, body: await problem(response) };
      if (response.status === 404) return { status: 404, body: null };
      if (!response.ok) throw new Error('Access request failed');
      return { status: response.status, body: await response.json() as unknown };
    });
    void (async () => {
      try {
        const access = await read(`${url}/access`);
        if (current !== generation.current) return;
        if (access.status === 403 || access.status === 404) {
          setState({ kind: access.body === 'urn:devices:problem:mfa-required' ? 'mfa' : 'denied' });
          return;
        }
        if (!access.body || typeof access.body !== 'object' || !('role' in access.body) || !isRole(access.body.role))
          throw new Error('Invalid building access');
        const role = access.body.role;
        if (role !== 'owner') {
          setState({ kind: 'ready', role, members: [], more: false });
          if (!pendingRef.current) setUncertain(false);
          return;
        }
        const result = await read(`${url}/members?offset=${offset}&limit=51`);
        if (current !== generation.current) return;
        if (result.status === 403 || result.status === 404) {
          setState({ kind: result.body === 'urn:devices:problem:mfa-required' ? 'mfa' : 'denied' });
          return;
        }
        if (!Array.isArray(result.body) || !result.body.every(isMember)) throw new Error('Invalid members');
        setDrafts({});
        setState({ kind: 'ready', role, members: result.body.slice(0, 50), more: result.body.length > 50 });
        if (!pendingRef.current) setUncertain(false);
      } catch {
        if (current === generation.current) setState({ kind: 'error' });
      }
    })();
    return () => { requestGeneration.current++; controller.abort(); };
  }, [active, offset, reload, url]);

  const refresh = useCallback(() => setReload(value => value + 1), []);
  const confirm = (next: Action) => {
    actionOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAction(next);
  };
  const cancel = () => {
    setAction(null);
    actionOrigin.current?.focus();
    actionOrigin.current = null;
  };
  useLayoutEffect(() => {
    if (action) confirmationRef.current?.focus();
    else if (focusOutcome.current && active) {
      if (pending) pendingStatusRef.current?.focus();
      else {
        if (state.kind === 'mfa') stepUpRef.current?.focus();
        else if (message) outcomeRef.current?.focus();
        focusOutcome.current = false;
      }
    }
  }, [action, active, message, pending, state.kind]);

  const perform = async () => {
    if (!action || pendingRef.current || uncertain || !active) return;
    const current = generation.current;
    pendingRef.current = true;
    focusOutcome.current = true;
    setPending(true);
    setMessage('');
    setAction(null);
    const path = action.kind === 'leave' ? `${url}/membership` :
      `${url}/members/${encodeURIComponent(action.member.userAccountId)}`;
    try {
      const { response, type } = await boundedRequest(path, {
        method: action.kind === 'role' ? 'PUT' : 'DELETE', credentials: 'same-origin',
        headers: action.kind === 'role' ? { 'X-CSRF': '1', 'Content-Type': 'application/json' } : { 'X-CSRF': '1' },
        ...(action.kind === 'role' ? { body: JSON.stringify({ role: action.role }) } : {})
      }, async response => ({ response, type: response.ok ? null : await problem(response) }));
      if (current !== generation.current) {
        setUncertain(true);
        setMessage(text.membershipUncertain);
        return;
      }
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) {
        setMessage(text.membershipForbidden);
        setState({ kind: type === 'urn:devices:problem:mfa-required' ? 'mfa' : 'denied' });
      } else if (response.status === 409 && type === 'urn:devices:problem:last-building-owner') {
        setMessage(text.lastOwner);
      } else if (!response.ok) {
        setUncertain(true);
        setMessage(text.membershipUncertain);
      } else {
        setMessage(text.membershipUpdated);
        if (action.kind === 'leave' || (action.kind === 'remove' && action.member.userAccountId === accountId)) onMembershipChanged();
        else refresh();
      }
    } catch {
      setUncertain(true);
      setMessage(text.membershipUncertain);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  return <section className="shell-panel" aria-labelledby="membership-title">
    <h2 id="membership-title">{text.buildingMembershipTitle}</h2>
    {state.kind === 'loading' && <p role="status">{text.buildingAccessLoading}</p>}
    {state.kind === 'error' && <div role="alert"><p>{text.buildingAccessError}</p><button type="button" onClick={refresh}>{text.refreshAccess}</button></div>}
    {state.kind === 'denied' && <div role="alert"><p>{text.buildingAccessDenied}</p><button type="button" onClick={refresh}>{text.refreshAccess}</button></div>}
    {state.kind === 'mfa' && <div role="alert"><p>{text.mfaRequired}</p>
      <a ref={stepUpRef} className="shell-button" href={loginHref(window.location.pathname + window.location.search, true)}
        target="_blank" rel="noopener noreferrer" title={text.opensNewTab}>{text.stepUp}</a>
      <button type="button" onClick={refresh}>{text.refreshAccess}</button></div>}
    {pending && <p ref={pendingStatusRef} tabIndex={-1} role="status">{text.membershipUpdating}</p>}
    {message && <p ref={outcomeRef} tabIndex={-1} role="status">{message}</p>}
    {state.kind === 'ready' && <>
      <p>{text.memberRole}: {roleLabels[state.role]}</p>
      <button type="button" disabled={pending || uncertain} onClick={() => confirm({ kind: 'leave' })}>{text.leaveBuilding}</button>
      {state.role === 'owner' && <>
        <h3>{text.membersTitle}</h3>
        {state.members.length === 0 ? <p>{text.noMembers}</p> : <ul className="user-list">
          {state.members.map(member => <li key={member.userAccountId}>
            <div><p>{text.memberId}: {member.userAccountId}</p><p>{text.memberRole}: {roleLabels[member.role]}</p></div>
            <div>
              <label>{text.changeMemberRole.replace('{id}', () => member.userAccountId)}
                <select value={drafts[member.userAccountId] ?? member.role} disabled={pending || uncertain}
                  onChange={event => {
                    if (isRole(event.target.value)) setDrafts({ ...drafts, [member.userAccountId]: event.target.value });
                  }}>
                  {roles.map(role => <option key={role} value={role}>{roleLabels[role]}</option>)}
                </select>
              </label>
              <button type="button" disabled={pending || uncertain || !drafts[member.userAccountId] || drafts[member.userAccountId] === member.role}
                onClick={() => confirm({ kind: 'role', member, role: drafts[member.userAccountId] })}>{text.changeRole}</button>
              <button type="button" disabled={pending || uncertain}
                aria-label={text.removeMemberNamed.replace('{id}', () => member.userAccountId)}
                onClick={() => confirm({ kind: 'remove', member })}>{text.removeMember}</button>
            </div>
          </li>)}
        </ul>}
        <div className="pagination">
          <button type="button" disabled={pending || uncertain || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>{text.previousMembers}</button>
          <button type="button" disabled={pending || uncertain || !state.more} onClick={() => setOffset(offset + 50)}>{text.moreMembers}</button>
        </div>
        <BuildingInvitations buildingId={buildingId} />
      </>}
      {uncertain && <button type="button" onClick={refresh}>{text.refreshAccess}</button>}
      {action && <div role="group" aria-label={text.confirmAction}>
        <p id={confirmationDescriptionId}>{(action.kind === 'leave' ? text.confirmLeaveBuilding : action.kind === 'remove'
          ? text.confirmRemoveMember.replace('{id}', () => action.member.userAccountId)
          : text.confirmChangeMemberRole.replace('{id}', () => action.member.userAccountId)
            .replace('{role}', () => action.role ? roleLabels[action.role] : ''))
          .replace('{buildingId}', () => buildingId)}</p>
        <button ref={confirmationRef} type="button" aria-describedby={confirmationDescriptionId} disabled={pending} onClick={() => void perform()}>{text.confirmAction}</button>
        <button type="button" disabled={pending} onClick={cancel}>{text.cancel}</button>
      </div>}
    </>}
  </section>;
}
