import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Tab, Tabs } from '@mui/material';
import KeyboardArrowLeftIcon from '@mui/icons-material/KeyboardArrowLeft';
import KeyboardArrowRightIcon from '@mui/icons-material/KeyboardArrowRight';
import { boundedRequest, ProtectedContent, useAccountActive, useProtectedFocusFallback } from '../../../shared/frontend/account.js';
import { MfaVerification, useMfaPopup } from '../../../shared/frontend/mfa-popup.js';
import type { MfaPopup } from '../../../shared/frontend/mfa-popup.js';
import { isBuildingId } from '../../../shared/frontend/building-selection.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { useNavigationGuard } from '../../../shared/frontend/navigation.js';
import { BuildingInvitations } from './building-invitations.js';
import { isRole, roleLabels, roles } from './building-roles.js';
import { buildingAttemptsChanged, PendingBuildingAttempts, setMembershipAttemptInFlight } from './pending-building-attempts.js';
import { listRange, listTotal } from './pagination.js';
import type { Role } from './building-roles.js';

interface Member { userAccountId: string; role: Role }
type State = { kind: 'loading' | 'error' | 'denied' | 'mfa' } |
  { kind: 'ready'; role: Role; members: Member[]; more: boolean; total: number };
type Action = { kind: 'leave' } | { kind: 'remove' | 'role'; member: Member; role?: Role };
const isMember = (value: unknown): value is Member => {
  if (!value || typeof value !== 'object') return false;
  const member = value as Record<string, unknown>;
  return isBuildingId(member.userAccountId) && isRole(member.role);
};

async function problem(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object') return null;
    if ('type' in body) return body.type;
    return 'status' in body && (body.status === 'completed' || body.status === 'fenced')
      ? `urn:devices:problem:membership-attempt-${body.status}` : null;
  } catch { return null; }
}

export function BuildingMembers({ buildingId, accountId, onMembershipChanged, verification, editing = false }: {
  buildingId: string; accountId: string; onMembershipChanged: () => void;
  verification?: MfaPopup; editing?: boolean;
}): React.JSX.Element {
  const active = useAccountActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const ownVerification = useMfaPopup(`${accountId}:${buildingId}`, active);
  const mfa = verification ?? ownVerification;
  const focusFallback = useProtectedFocusFallback();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [message, setMessage] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Role>>({});
  const [modifiedMember, setModifiedMember] = useState<string | null>(null);
  const [section, setSection] = useState<'members' | 'invitations'>('members');
  const [invitationWork, setInvitationWork] = useState({ dirty: false, pending: false });
  const [retainedOwner, setRetainedOwner] = useState(false);
  const [invitationAttemptPending, setInvitationAttemptPending] = useState(false);
  const [invitationAttemptError, setInvitationAttemptError] = useState(false);
  const [memberAttemptStore, setMemberAttemptStore] = useState<PendingBuildingAttempts | null>(null);
  const [memberAttempts, setMemberAttempts] = useState<string[]>([]);
  const [memberAttemptError, setMemberAttemptError] = useState(false);
  const [memberAttemptLimit, setMemberAttemptLimit] = useState(false);
  const [checkingMembers, setCheckingMembers] = useState(false);
  const [memberAttemptReload, setMemberAttemptReload] = useState(0);
  const sectionRoot = useRef<HTMLElement | null>(null);
  const invitationRoot = useRef<HTMLDivElement | null>(null);
  const membersRoot = useRef<HTMLDivElement | null>(null);
  const sectionsRoot = useRef<HTMLDivElement | null>(null);
  const accessHeading = useRef<HTMLHeadingElement | null>(null);
  const focusAccessLost = useRef(false);
  const discardInvitations = useRef(false);
  const preserveDrafts = useRef(false);
  const lastMembers = useRef<Member[]>([]);
  const lastOwner = useRef<Extract<State, { kind: 'ready' }> | null>(null);
  if (state.kind === 'ready') lastMembers.current = state.members;
  if (state.kind === 'ready' && state.role === 'owner') lastOwner.current = state;
  const ownerVisible = state.kind === 'ready' && state.role === 'owner';
  const dirty = lastMembers.current.some(member =>
    drafts[member.userAccountId] !== undefined && drafts[member.userAccountId] !== member.role);
  useNavigationGuard(pending || checkingMembers || action ? 'pending' : dirty ? 'dirty' : 'clean', 'building-more');
  const generation = useRef(0);
  const pendingRef = useRef(false);
  const checkingMembersRef = useRef(false);
  const externalRefresh = useRef(false);
  const checkMembersRef = useRef<HTMLButtonElement>(null);
  const memberAttemptErrorRef = useRef<HTMLDivElement>(null);
  const memberAttemptLimitRef = useRef<HTMLDivElement>(null);
  const confirmationRef = useRef<HTMLButtonElement>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const pendingStatusRef = useRef<HTMLParagraphElement>(null);
  const focusOutcome = useRef(false);
  const actionOrigin = useRef<HTMLElement | null>(null);
  const restoreActionFocus = useRef(false);
  const confirmationDescriptionId = useId();
  const editorId = useId();
  const url = `/api/building-control/buildings/${encodeURIComponent(buildingId)}`;
  const rememberProtectedFocus = useCallback(() => {
    focusAccessLost.current = !!document.activeElement &&
      (!!invitationRoot.current?.contains(document.activeElement) ||
       !!membersRoot.current?.contains(document.activeElement) ||
       !!sectionsRoot.current?.contains(document.activeElement));
  }, []);
  const discardOwnerDrafts = useCallback(() => {
    preserveDrafts.current = false;
    discardInvitations.current = true;
    setDrafts({});
    setModifiedMember(null);
  }, []);

  useLayoutEffect(() => {
    if (active && (discardInvitations.current || state.kind === 'denied' ||
        (state.kind === 'ready' && state.role !== 'owner'))) {
      if (focusAccessLost.current) {
        focusAccessLost.current = false;
        accessHeading.current?.focus();
      } else if (sectionRoot.current && accessHeading.current && focusFallback) {
        const scope = sectionRoot.current;
        const target = accessHeading.current;
        if (focusFallback(scope, target)) return;
        const observer = new MutationObserver(() => {
          if (focusFallback(scope, target)) observer.disconnect();
        });
        observer.observe(document.documentElement, {
          attributes: true, attributeFilter: ['hidden', 'inert'], childList: true, subtree: true
        });
        return () => observer.disconnect();
      }
    }
  }, [active, focusFallback, state]);

  useLayoutEffect(() => {
    if (discardInvitations.current) {
      discardInvitations.current = false;
      setRetainedOwner(false);
    }
  }, [state]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    let store: PendingBuildingAttempts | null = null;
    const update = () => {
      if (!current || !store) return;
      try {
        setInvitationAttemptPending(store.list().length > 0);
        setInvitationAttemptError(false);
      } catch {
        setInvitationAttemptError(true);
      }
    };
    void PendingBuildingAttempts.forBuilding(buildingId, 'invitation').then(value => {
      if (!current) return;
      store = value;
      update();
    }).catch(() => { if (current) setInvitationAttemptError(true); });
    window.addEventListener('storage', update);
    window.addEventListener(buildingAttemptsChanged('invitation'), update);
    return () => {
      current = false;
      window.removeEventListener('storage', update);
      window.removeEventListener(buildingAttemptsChanged('invitation'), update);
    };
  }, [active, buildingId, reload]);

  useEffect(() => {
    if (!active) {
      setMemberAttemptStore(null);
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
          if (pendingRef.current || checkingMembersRef.current) externalRefresh.current = true;
          else {
            preserveDrafts.current = true;
            setState({ kind: 'loading' });
            setReload(value => value + 1);
          }
        }
        if (!store) return;
        const values = store.list();
        if (event && store.isRemoval(event)) {
          if (pendingRef.current || checkingMembersRef.current) externalRefresh.current = true;
          else {
            preserveDrafts.current = true;
            setState({ kind: 'loading' });
            setReload(value => value + 1);
          }
        }
        setMemberAttempts(values);
        setMemberAttemptError(false);
      } catch {
        setMemberAttemptError(true);
      }
    };
    setMemberAttemptStore(null);
    setMemberAttemptError(false);
    void PendingBuildingAttempts.forBuilding(buildingId, 'membership', accountId).then(value => {
      if (!current) return;
      store = value;
      update();
      setMemberAttemptStore(value);
    }).catch(() => { if (current) setMemberAttemptError(true); });
    window.addEventListener('storage', update);
    window.addEventListener(buildingAttemptsChanged('membership'), update);
    return () => {
      current = false;
      window.removeEventListener('storage', update);
      window.removeEventListener(buildingAttemptsChanged('membership'), update);
    };
  }, [active, buildingId, accountId, memberAttemptReload]);

  useEffect(() => {
    if (state.kind !== 'denied' && !(state.kind === 'ready' && state.role !== 'owner')) return;
    preserveDrafts.current = false;
    setDrafts({});
    lastMembers.current = [];
    lastOwner.current = null;
    setRetainedOwner(false);
  }, [state]);

  useEffect(() => {
    const requestGeneration = generation;
    const current = ++requestGeneration.current;
    const controller = new AbortController();
    if (active && sectionRoot.current?.contains(document.activeElement) &&
        document.activeElement !== outcomeRef.current && document.activeElement !== pendingStatusRef.current)
      accessHeading.current?.focus();
    setState({ kind: 'loading' });
    setAction(null);
    if (!active) {
      preserveDrafts.current = true;
      return () => { requestGeneration.current++; controller.abort(); };
    }
    const read = async (path: string, includeTotal = false) => boundedRequest(path, {
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal
    }, async response => {
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) return { status: 403, body: await problem(response) };
      if (response.status === 404) return { status: 404, body: null };
      if (!response.ok) throw new Error('Access request failed');
      return { status: response.status, body: await response.json() as unknown,
        total: includeTotal ? listTotal(response) : null };
    });
    void (async () => {
      try {
        const access = await read(`${url}/access`);
        if (current !== generation.current) return;
        if (access.status === 403 || access.status === 404) {
          const mfa = access.body === 'urn:devices:problem:mfa-required';
          if (mfa) preserveDrafts.current = true;
          else { rememberProtectedFocus(); discardOwnerDrafts(); }
          setState({ kind: mfa ? 'mfa' : 'denied' });
          return;
        }
        if (!access.body || typeof access.body !== 'object' || !('role' in access.body) || !isRole(access.body.role))
          throw new Error('Invalid building access');
        const role = access.body.role;
        if (role !== 'owner') {
          rememberProtectedFocus();
          discardOwnerDrafts();
          setState({ kind: 'ready', role, members: [], more: false, total: 0 });
          return;
        }
        const result = await read(`${url}/members?offset=${offset}&limit=51`, true);
        if (current !== generation.current) return;
        if (result.status === 403 || result.status === 404) {
          const mfa = result.body === 'urn:devices:problem:mfa-required';
          if (mfa) preserveDrafts.current = true;
          else { rememberProtectedFocus(); discardOwnerDrafts(); }
          setState({ kind: mfa ? 'mfa' : 'denied' });
          return;
        }
        if (!Array.isArray(result.body) || !result.body.every(isMember) || typeof result.total !== 'number' ||
            result.body.length > Math.max(0, result.total - offset))
          throw new Error('Invalid members');
        if (offset > 0 && offset >= result.total) {
          setOffset(result.total ? Math.floor((result.total - 1) / 50) * 50 : 0);
          return;
        }
        if (!preserveDrafts.current) setDrafts({});
        preserveDrafts.current = false;
        setRetainedOwner(true);
        setState({ kind: 'ready', role, members: result.body.slice(0, 50),
          more: result.body.length > 50, total: result.total });
      } catch {
        if (current === generation.current) setState({ kind: 'error' });
      }
    })();
    return () => { requestGeneration.current++; controller.abort(); };
  }, [active, offset, reload, url, rememberProtectedFocus, discardOwnerDrafts]);

  const refresh = useCallback(() => setReload(value => value + 1), []);
  const ownerAccessLost = useCallback(() => {
    rememberProtectedFocus();
    discardOwnerDrafts();
    setState({ kind: 'denied' });
  }, [rememberProtectedFocus, discardOwnerDrafts]);
  const confirm = (next: Action) => {
    if (next.kind === 'leave' && (dirty || invitationWork.dirty) && !window.confirm(text.leaveWithDrafts)) return;
    actionOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAction(next);
  };
  const cancel = () => {
    restoreActionFocus.current = true;
    setAction(null);
  };
  useLayoutEffect(() => {
    if (action) confirmationRef.current?.focus();
    else if (restoreActionFocus.current && active) {
      restoreActionFocus.current = false;
      actionOrigin.current?.focus();
      actionOrigin.current = null;
    } else if (focusOutcome.current && active) {
      if (pending) pendingStatusRef.current?.focus();
      else if (checkingMembers) return;
      else {
        if (state.kind === 'mfa') sectionRoot.current?.querySelector<HTMLButtonElement>('button')?.focus();
        else if (memberAttemptLimit) memberAttemptLimitRef.current?.focus();
        else if (memberAttemptError) memberAttemptErrorRef.current?.focus();
        else if (message) outcomeRef.current?.focus();
        focusOutcome.current = false;
      }
    }
  }, [action, active, checkingMembers, memberAttemptError, memberAttemptLimit, message, pending, state.kind]);

  const checkMemberAttempts = async () => {
    if (!memberAttemptStore || memberAttemptLimit || pendingRef.current || checkingMembersRef.current ||
        invitationWork.pending || action ||
        !active || state.kind !== 'ready' || state.role !== 'owner') return;
    const current = generation.current;
    checkingMembersRef.current = true;
    setCheckingMembers(true);
    setMemberAttemptError(false);
    try {
      for (const attempt of memberAttemptStore.list()) {
        const { response, body } = await boundedRequest(`${url}/membership/attempts/${encodeURIComponent(attempt)}/reconcile`, {
          method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF': '1' }
        }, async response => ({
          response, body: response.ok ? await response.json() as unknown :
            response.status === 403 || response.status === 429 ? await problem(response) : null
        }));
        if (current !== generation.current) return;
        focusOutcome.current = document.activeElement === checkMembersRef.current;
        if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
        if (response.status === 429 && body === 'urn:devices:problem:membership-attempt-limit') {
          setMemberAttemptLimit(true);
          return;
        }
        if (response.status === 403 || response.status === 404) {
          const mfa = body === 'urn:devices:problem:mfa-required';
          if (mfa) preserveDrafts.current = true;
          else { rememberProtectedFocus(); discardOwnerDrafts(); }
          setState({ kind: mfa ? 'mfa' : 'denied' });
          throw new Error('Membership reconciliation is not authorized');
        }
        if (!response.ok || !body || typeof body !== 'object' || !('status' in body) ||
            (body.status !== 'completed' && body.status !== 'fenced'))
          throw new Error('Membership reconciliation failed');
        memberAttemptStore.remove(attempt);
      }
      setMessage(text.membershipAttemptChecked);
      refresh();
    } catch {
      if (current === generation.current) {
        focusOutcome.current = document.activeElement === checkMembersRef.current;
        setMemberAttemptError(true);
      }
    } finally {
      checkingMembersRef.current = false;
      setCheckingMembers(false);
      if (externalRefresh.current) {
        externalRefresh.current = false;
        preserveDrafts.current = true;
        setState({ kind: 'loading' });
        refresh();
      }
    }
  };
  const perform = async () => {
    if (!action || pendingRef.current || checkingMembersRef.current || invitationWork.pending || !active || !memberAttemptStore ||
        memberAttemptError || memberAttemptLimit || memberAttempts.length > 0) return;
    let attempt: string;
    try {
      attempt = memberAttemptStore.add(action.kind === 'leave');
    } catch {
      focusOutcome.current = true;
      setAction(null);
      setMemberAttemptError(true);
      return;
    }
    const current = generation.current;
    pendingRef.current = true;
    setMembershipAttemptInFlight(attempt, true);
    focusOutcome.current = true;
    setLeaving(action.kind === 'leave');
    setPending(true);
    setMessage('');
    setAction(null);
    const path = action.kind === 'leave' ? `${url}/membership` :
      `${url}/members/${encodeURIComponent(action.member.userAccountId)}`;
    try {
      const { response, type } = await boundedRequest(path, {
        method: action.kind === 'role' ? 'PUT' : 'DELETE', credentials: 'same-origin',
        headers: {
          'X-CSRF': '1', 'X-Membership-Attempt': attempt,
          ...(action.kind === 'role' ? { 'Content-Type': 'application/json' } : {})
        },
        ...(action.kind === 'role' ? { body: JSON.stringify({ role: action.role }) } : {})
      }, async response => ({ response, type: response.ok ? null : await problem(response) }));
      if (current !== generation.current) {
        setMessage(text.membershipUncertain);
        return;
      }
      if (response.ok || [400, 403, 404, 429].includes(response.status) ||
          (response.status === 409 && (type === 'urn:devices:problem:last-building-owner' ||
            type === 'urn:devices:problem:membership-attempt-completed' ||
            type === 'urn:devices:problem:membership-attempt-fenced')))
        memberAttemptStore.remove(attempt);
      if (response.status === 401) window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403) {
        setMessage(text.membershipForbidden);
        const mfa = type === 'urn:devices:problem:mfa-required';
        if (mfa) preserveDrafts.current = true;
        else { rememberProtectedFocus(); discardOwnerDrafts(); }
        setState({ kind: mfa ? 'mfa' : 'denied' });
      } else if (response.status === 409 && type === 'urn:devices:problem:last-building-owner') {
        setMessage(text.lastOwner);
      } else if (response.status === 409 && (type === 'urn:devices:problem:membership-attempt-completed' ||
                 type === 'urn:devices:problem:membership-attempt-fenced')) {
        setMessage(text.membershipAttemptChecked);
        if (action.kind === 'leave' || (action.kind === 'remove' && action.member.userAccountId === accountId)) onMembershipChanged();
        else refresh();
      } else if (response.status === 409 && type === 'urn:devices:problem:membership-attempt-conflict') {
        setMessage(text.membershipAttemptConflict);
        preserveDrafts.current = true;
        refresh();
      } else if (response.status === 429 && type === 'urn:devices:problem:membership-attempt-limit') {
        setMemberAttemptLimit(true);
      } else if (!response.ok) {
        setMessage(text.membershipUncertain);
      } else {
        setMessage(text.membershipUpdated);
        if (action.kind === 'leave' || (action.kind === 'remove' && action.member.userAccountId === accountId)) onMembershipChanged();
        else refresh();
      }
    } catch {
      setMessage(text.membershipUncertain);
    } finally {
      if (pendingStatusRef.current && document.activeElement !== pendingStatusRef.current && activeRef.current)
        focusOutcome.current = false;
      setMembershipAttemptInFlight(attempt, false);
      pendingRef.current = false;
      setPending(false);
      setLeaving(false);
      if (externalRefresh.current) {
        externalRefresh.current = false;
        preserveDrafts.current = true;
        setState({ kind: 'loading' });
        refresh();
      }
    }
  };

  const mutationDisabled = pending || checkingMembers || !memberAttemptStore || memberAttemptError ||
    memberAttemptLimit || memberAttempts.length > 0;
  const leaveBusy = leaving || action?.kind === 'leave';
  const changeSection = (next: 'members' | 'invitations') => {
    if (next === section) return;
    if (pending || checkingMembers || action || invitationWork.pending) {
      window.alert(text.navigationPending);
      return;
    }
    if ((dirty || invitationWork.dirty) && !window.confirm(text.switchAccessSectionDraft)) return;
    setSection(next);
  };
  const editMember = (id: string | null) => {
    if (dirty && !window.confirm(text.discardMemberDraft)) return;
    setDrafts({});
    setModifiedMember(id);
    if (id === null && modifiedMember)
      document.getElementById(`${editorId}-button-${modifiedMember}`)?.focus();
  };
  const pageMembers = (next: number) => {
    if (invitationWork.pending || action) { window.alert(text.navigationPending); return; }
    if (dirty && !window.confirm(text.discardMemberDraft)) return;
    setDrafts({});
    setModifiedMember(null);
    accessHeading.current?.focus();
    setOffset(next);
  };
  return <section ref={sectionRoot} className="shell-panel" aria-labelledby="membership-title">
    <h2 id="membership-title" ref={accessHeading} tabIndex={-1}>{text.buildingMembershipTitle}</h2>
    {state.kind === 'loading' && <p role="status">{text.buildingAccessLoading}</p>}
    {state.kind === 'error' && <div role="alert"><p>{text.buildingAccessError}</p><button type="button" onClick={refresh}>{text.refreshAccess}</button></div>}
    {state.kind === 'denied' && <div role="alert"><p>{text.buildingAccessDenied}</p><button type="button" onClick={refresh}>{text.refreshAccess}</button></div>}
    {invitationAttemptPending && (state.kind === 'denied' ||
      (state.kind === 'ready' && state.role !== 'owner')) &&
      <p role="status">{text.invitationAttemptAccessLost}</p>}
    {invitationAttemptError && (state.kind === 'denied' ||
      (state.kind === 'ready' && state.role !== 'owner')) &&
      <div role="alert"><p>{text.invitationAttemptError}</p>
        <button type="button" onClick={refresh}>{text.retry}</button></div>}
    {state.kind === 'mfa' && !editing && <>
      <MfaVerification flow={mfa} needed />
      <button type="button" onClick={refresh}>{text.refreshAccess}</button></>}
    {pending && <p ref={pendingStatusRef} tabIndex={-1} role="status">{text.membershipUpdating}</p>}
    {message && <p ref={outcomeRef} tabIndex={-1} role="status">{message}</p>}
    {memberAttemptError && <div ref={memberAttemptErrorRef} tabIndex={-1} role="alert">
      <p>{text.membershipAttemptError}</p><button type="button" onClick={() => {
        accessHeading.current?.focus(); setMemberAttemptReload(value => value + 1);
      }}>{text.retry}</button></div>}
    {memberAttemptLimit && <div ref={memberAttemptLimitRef} tabIndex={-1} role="alert">
      <p>{text.membershipAttemptLimit}</p><button type="button" onClick={() => {
        accessHeading.current?.focus(); setMemberAttemptLimit(false);
      }}>{text.retry}</button></div>}
    {memberAttempts.length > 0 && <div role="alert"><p>{text.membershipAttemptPending}</p>
      {state.kind === 'ready' && state.role === 'owner' && <button ref={checkMembersRef} type="button"
        disabled={pending || invitationWork.pending || !!action || memberAttemptLimit || !memberAttemptStore} aria-disabled={checkingMembers}
        onClick={() => void checkMemberAttempts()}>
        {checkingMembers ? text.membershipAttemptChecking : text.membershipAttemptCheck}</button>}</div>}
    {state.kind === 'ready' && <>
      <p>{text.memberRole}: {roleLabels[state.role]}</p>
      <button type="button" disabled={mutationDisabled || invitationWork.pending || !!action}
        onClick={() => confirm({ kind: 'leave' })}>{text.leaveBuilding}</button>
    </>}
    {ownerVisible && <div ref={sectionsRoot} className="access-sections">
      <Tabs value={section} aria-label={text.buildingAccessSections} variant="scrollable" scrollButtons={false}
        onChange={(_event, value: unknown) => {
          if (value === 'members' || value === 'invitations') changeSection(value);
        }}>
        <Tab value="members" label={text.membersTitle} id={`${editorId}-tab-members`} aria-controls={`${editorId}-panel-members`} />
        <Tab value="invitations" label={text.invitationsTab} id={`${editorId}-tab-invitations`} aria-controls={`${editorId}-panel-invitations`} />
      </Tabs>
    </div>}
    {lastOwner.current && <div ref={membersRoot} role="tabpanel" id={`${editorId}-panel-members`}
      aria-labelledby={`${editorId}-tab-members`} tabIndex={0}
      hidden={!ownerVisible || section !== 'members'} inert={!ownerVisible || section !== 'members'}>
        {ownerVisible && section === 'members' && invitationAttemptPending && !invitationWork.pending &&
          <p role="status">{text.invitationAttemptPending}</p>}
        <h3>{text.membersTitle}</h3>
        <p>{text.membersIntro}</p>
        {lastOwner.current.members.length === 0 ? <p>{text.noMembers}</p> : <ul className="user-list">
          {lastOwner.current.members.map(member => <li key={member.userAccountId}>
            <div><p>{text.memberId}: {member.userAccountId}</p><p>{text.memberRole}: {roleLabels[member.role]}</p></div>
            <button type="button" id={`${editorId}-button-${member.userAccountId}`}
              aria-label={text.modifyMemberNamed.replace('{id}', () => member.userAccountId)}
              aria-expanded={modifiedMember === member.userAccountId}
              aria-controls={`${editorId}-${member.userAccountId}`}
              disabled={pending || checkingMembers || invitationWork.pending || !!action}
              onClick={() => editMember(modifiedMember === member.userAccountId ? null : member.userAccountId)}>
              {text.modifyMember}</button>
            <div className="member-editor" id={`${editorId}-${member.userAccountId}`} hidden={modifiedMember !== member.userAccountId}>
              <label>{text.changeMemberRole.replace('{id}', () => member.userAccountId)}
                <select value={drafts[member.userAccountId] ?? member.role} disabled={mutationDisabled || leaveBusy}
                  onChange={event => {
                    if (!leaveBusy && isRole(event.target.value)) setDrafts({ ...drafts, [member.userAccountId]: event.target.value });
                  }}>
                  {roles.map(role => <option key={role} value={role}>{roleLabels[role]}</option>)}
                </select>
              </label>
              <button type="button" disabled={mutationDisabled || leaveBusy || !drafts[member.userAccountId] || drafts[member.userAccountId] === member.role}
                onClick={() => confirm({ kind: 'role', member, role: drafts[member.userAccountId] })}>{text.changeRole}</button>
              <button type="button" disabled={mutationDisabled || leaveBusy}
                aria-label={text.removeMemberNamed.replace('{id}', () => member.userAccountId)}
                onClick={() => confirm({ kind: 'remove', member })}>{text.removeMember}</button>
              <button type="button" disabled={mutationDisabled || !!action} onClick={() => editMember(null)}>{text.closeMemberEditor}</button>
            </div>
          </li>)}
        </ul>}
        <div className="pagination">
          <button type="button" aria-label={text.previousMembers} disabled={pending || checkingMembers || offset === 0}
            onClick={() => pageMembers(Math.max(0, offset - 50))}>
            <KeyboardArrowLeftIcon aria-hidden="true" focusable="false" fontSize="small" />{text.previous}</button>
          <span role="status">{listRange(text.membersPage, offset, lastOwner.current.members.length, lastOwner.current.total)}</span>
          <button type="button" aria-label={text.moreMembers} disabled={pending || checkingMembers || !lastOwner.current.more}
            onClick={() => pageMembers(offset + 50)}>
            {text.next}<KeyboardArrowRightIcon aria-hidden="true" focusable="false" fontSize="small" /></button>
        </div>
    </div>}
    {state.kind === 'ready' && <>
      {action && <div role="group" aria-label={text.confirmAction}>
        <p id={confirmationDescriptionId}>{(action.kind === 'leave' ? text.confirmLeaveBuilding : action.kind === 'remove'
          ? text.confirmRemoveMember.replace('{id}', () => action.member.userAccountId)
          : text.confirmChangeMemberRole.replace('{id}', () => action.member.userAccountId)
            .replace('{role}', () => action.role ? roleLabels[action.role] : ''))
          .replace('{buildingId}', () => buildingId)}</p>
        <button ref={confirmationRef} type="button" aria-describedby={confirmationDescriptionId} disabled={mutationDisabled} onClick={() => void perform()}>{text.confirmAction}</button>
        <button type="button" disabled={pending} onClick={cancel}>{text.cancel}</button>
      </div>}
    </>}
    {retainedOwner && <div role="tabpanel" id={`${editorId}-panel-invitations`}
      aria-labelledby={`${editorId}-tab-invitations`} tabIndex={0}
      hidden={!ownerVisible || section !== 'invitations'} inert={!ownerVisible || section !== 'invitations'}>
      <ProtectedContent rootRef={invitationRoot}
        active={active && state.kind === 'ready' && state.role === 'owner'}>
        <BuildingInvitations buildingId={buildingId} onOwnerAccessLost={ownerAccessLost} onWorkState={setInvitationWork}
          externalBusy={pending || checkingMembers || !!action} draftLocked={leaveBusy} />
      </ProtectedContent>
    </div>}
  </section>;
}
