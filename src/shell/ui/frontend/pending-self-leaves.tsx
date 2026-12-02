import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { boundedRequest, loginHref, useAccountActive } from '../../../shared/frontend/account.js';
import { text } from '../../../shared/frontend/localization.en.js';
import { useNavigationGuard } from '../../../shared/frontend/navigation.js';
import { buildingAttemptsChanged, isMembershipAttemptInFlight, PendingBuildingAttempts } from './pending-building-attempts.js';

type PendingLeave = { buildingId: string; attempt: string };
type LeaveOutcome = PendingLeave & { result: string };

export function PendingSelfLeaves({ accountId, buildings = [], onChecked }: {
  accountId: string; buildings?: { id: string; name: string }[]; onChecked: () => void;
}): React.JSX.Element | null {
  const active = useAccountActive();
  const [attempts, setAttempts] = useState<PendingLeave[]>([]);
  const [error, setError] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [limit, setLimit] = useState(false);
  const [mfa, setMfa] = useState(false);
  const [denied, setDenied] = useState(false);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const [outcomes, setOutcomes] = useState<LeaveOutcome[]>([]);
  const [reload, setReload] = useState(0);
  const checkingRef = useRef(false);
  const knownAttempts = useRef<string[]>([]);
  const generation = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const checkButton = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const stepUp = useRef<HTMLAnchorElement>(null);
  const focusOutcome = useRef(false);
  useNavigationGuard(checking ? 'pending' : 'clean');

  useEffect(() => {
    const requestGeneration = generation;
    const current = ++requestGeneration.current;
    let updateVersion = 0;
    if (!active) return () => { requestGeneration.current++; };
    const update = () => {
      const version = ++updateVersion;
      void PendingBuildingAttempts.selfLeaves(accountId).then(value => {
        if (requestGeneration.current === current && version === updateVersion) {
          setAttempts(value);
          if (value.some(item => !knownAttempts.current.includes(item.attempt))) {
            setMessage('');
            setOutcomes([]);
          }
          knownAttempts.current = value.map(item => item.attempt);
          setInFlight(value.some(item => isMembershipAttemptInFlight(item.attempt)));
          setStorageError(false);
        }
      }).catch(() => {
        if (requestGeneration.current === current && version === updateVersion) setStorageError(true);
      });
    };
    update();
    window.addEventListener('storage', update);
    window.addEventListener(buildingAttemptsChanged('membership'), update);
    return () => {
      requestGeneration.current++;
      window.removeEventListener('storage', update);
      window.removeEventListener(buildingAttemptsChanged('membership'), update);
    };
  }, [accountId, active, reload]);

  useLayoutEffect(() => {
    if (!focusOutcome.current || checking || !active) return;
    if (mfa) stepUp.current?.focus();
    else if (error || storageError || limit || denied) errorRef.current?.focus();
    else if (message) status.current?.focus();
    focusOutcome.current = false;
  }, [active, checking, denied, error, storageError, limit, message, mfa]);

  const check = async () => {
    if (!active || checkingRef.current || denied || error || storageError || limit || attempts.length === 0 ||
        attempts.some(item => isMembershipAttemptInFlight(item.attempt))) return;
    const current = generation.current;
    checkingRef.current = true;
    setChecking(true);
    setMfa(false);
    setMessage('');
    let failed = false;
    let limited = false;
    let unauthorized = false;
    let needsMfa = false;
    let checked = 0;
    const results: LeaveOutcome[] = [];
    try {
      for (const item of attempts) {
        try {
          const { response, body } = await boundedRequest(
            `/api/building-control/membership-attempts/${encodeURIComponent(item.buildingId)}/${encodeURIComponent(item.attempt)}/reconcile`,
            { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF': '1' } },
            async response => {
              const content = await response.text();
              let body: unknown = null;
              if (content) {
                try { body = JSON.parse(content) as unknown; }
                catch (exception) {
                  if (response.ok || !(exception instanceof SyntaxError)) throw exception;
                }
              }
              return { response, body };
            });
          if (current !== generation.current) return;
          if (response.status === 401) {
            window.dispatchEvent(new Event('devices:authentication-required'));
            failed = true;
            results.push({ ...item, result: text.membershipAttemptError });
            break;
          }
          const type = body && typeof body === 'object' && 'type' in body ? body.type : null;
          if (response.status === 403 && type === 'urn:devices:problem:mfa-required') {
            needsMfa = true;
            results.push({ ...item, result: text.mfaRequired });
            continue;
          }
          if (response.status === 429 && type === 'urn:devices:problem:membership-attempt-limit') {
            limited = true;
            results.push({ ...item, result: text.membershipAttemptLimit });
            continue;
          }
          if (response.status === 403 || response.status === 404) {
            unauthorized = true;
            results.push({ ...item, result: text.selfLeaveDenied });
            continue;
          }
          if (!response.ok || !body || typeof body !== 'object' || !('status' in body) ||
              (body.status !== 'completed' && body.status !== 'fenced'))
            throw new Error('Self-leave reconciliation failed');
          const store = await PendingBuildingAttempts.forBuilding(item.buildingId, 'membership', accountId);
          if (current !== generation.current) return;
          store.remove(item.attempt);
          checked++;
          results.push({ ...item, result: text.selfLeaveResultChecked });
        } catch {
          if (current !== generation.current) return;
          failed = true;
          results.push({ ...item, result: text.membershipAttemptError });
        }
      }
      if (current === generation.current) {
        focusOutcome.current = document.activeElement === checkButton.current;
        setError(failed);
        setLimit(limited);
        setDenied(unauthorized);
        setMfa(needsMfa);
        setOutcomes(results);
        if (checked > 0) {
          setMessage(failed || limited || unauthorized || needsMfa ? text.selfLeavePartiallyChecked : text.selfLeaveChecked);
          onChecked();
        }
      }
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };

  if (!attempts.length && !denied && !error && !storageError && !limit && !mfa && !message) return null;
  const displayed = [...outcomes, ...attempts.filter(item => !outcomes.some(result => result.attempt === item.attempt))
    .map(item => ({ ...item, result: text.selfLeaveAwaitingCheck }))];
  return <section className="shell-panel" aria-label={text.selfLeaveTitle}>
    <h2 ref={heading} tabIndex={-1}>{text.selfLeaveTitle}</h2>
    {attempts.length > 0 && <p>{text.selfLeavePending}</p>}
    {inFlight && <p role="status">{text.selfLeaveInProgress}</p>}
    {message && <p ref={status} role="status" tabIndex={-1}>{message}</p>}
    {displayed.length > 0 && <ul className="self-leave-list">{displayed.map(item => {
      const building = buildings.find(value => value.id.toLowerCase() === item.buildingId.toLowerCase());
      return <li key={item.attempt}>
        {building && <><strong>{building.name}</strong><br /></>}
        <strong>{text.selfLeaveBuilding.replace('{buildingId}', () => item.buildingId)}</strong>
        <p>{item.result}</p>
      </li>;
    })}</ul>}
    {(denied || error || storageError || limit) && <div ref={errorRef} tabIndex={-1} role="alert">
      {(denied || error || limit) && <p>{text.selfLeaveErrors}</p>}
      {storageError && <p>{text.membershipAttemptError}</p>}
      <button type="button" onClick={() => {
        heading.current?.focus(); setDenied(false); setLimit(false); setError(false); setReload(value => value + 1);
      }}>{text.retry}</button>
    </div>}
    {mfa && <div role="alert"><p>{text.mfaRequired}</p>
      <a ref={stepUp} className="shell-button" href={loginHref(window.location.pathname + window.location.search, true)}
        target="_blank" rel="noopener noreferrer" title={text.opensNewTab}>{text.stepUp}</a></div>}
    {attempts.length > 0 && <button ref={checkButton} type="button" disabled={denied || error || storageError || limit || inFlight}
      aria-disabled={checking} onClick={() => void check()}>
      {checking ? text.membershipAttemptChecking : text.selfLeaveCheck}</button>}
  </section>;
}
