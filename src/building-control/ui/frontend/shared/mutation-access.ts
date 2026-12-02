import { t } from './localization.en.js';
import { apiPath } from './api-path.js';
import { signalAuthenticationRequired } from './auth-session.js';
import { selectedBuildingId, signalBuildingUnavailable } from '../../../../shared/frontend/building-selection.js';

type AccessState = 'checking' | 'enabled' | 'viewOnly' | 'unavailable';

export class MutationAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MutationAccessDeniedError';
  }
}

export function createMutationAccess(fetcher: typeof fetch = fetch) {
  let state: AccessState = 'checking', editorAllowed = false, mfaRequired = false, version = 0;
  let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: AccessState, editor = false, mfa = false): void => {
    if (state === next && editorAllowed === editor && mfaRequired === mfa) return;
    state = next;
    editorAllowed = editor;
    mfaRequired = mfa;
    listeners.forEach(listener => listener());
  };
  const access = {
    get allowed() { return state === 'enabled'; },
    get editorAllowed() { return state !== 'checking' && state !== 'unavailable' && editorAllowed; },
    get mfaRequired() { return mfaRequired; },
    get message() { return t(`mutationAccess_${state}`); },
    get editorMessage() {
      return mfaRequired ? t('editorMfaAccessRequired')
        : state === 'checking' || state === 'unavailable'
        ? access.message
        : editorAllowed ? access.message : t('editorPermissionRequired');
    },
    subscribe(listener: () => void) { listeners.add(listener); listener(); },
    invalidate() { version++; pending = null; publish('unavailable'); },
    async refresh(signal?: AbortSignal) {
      if (pending) return pending;
      const captured = ++version;
      const buildingId = selectedBuildingId();
      pending = (async () => {
        try {
          const timeout = AbortSignal.timeout(4000);
          const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
          const response = await fetcher(apiPath('/api/capabilities'), { cache: 'no-store', signal: requestSignal });
          if (captured !== version || requestSignal.aborted) return;
          signalAuthenticationRequired(response);
          if (response.status === 404 && buildingId) signalBuildingUnavailable(buildingId);
          if (!response.ok) throw new Error();
          const result: unknown = await response.json();
          if (typeof result !== 'object' || result === null ||
              !('mutationsAllowed' in result) || !('editorAllowed' in result) ||
              typeof result.mutationsAllowed !== 'boolean' || typeof result.editorAllowed !== 'boolean')
            throw new Error();
          const requiresMfa = 'editorMfaRequired' in result
            ? typeof result.editorMfaRequired === 'boolean' && result.editorMfaRequired
            : 'role' in result && (result.role === 'editor' || result.role === 'owner') && !result.editorAllowed;
          if ('editorMfaRequired' in result && typeof result.editorMfaRequired !== 'boolean')
            throw new Error();
          if (captured === version) publish(result.mutationsAllowed ? 'enabled' : 'viewOnly', result.editorAllowed, requiresMfa);
        } catch {
          if (captured === version) publish('unavailable');
        }
      })();
      const current = pending;
      try { await current; } finally { if (pending === current) pending = null; }
    },
    async request(url: string, options: RequestInit = {}, editor = false): Promise<Response> {
      const mutation = !['GET', 'HEAD', 'OPTIONS'].includes((options.method || 'GET').toUpperCase());
      if (mutation && !(editor ? access.editorAllowed && !access.mfaRequired : access.allowed))
        throw new MutationAccessDeniedError(editor ? access.editorMessage : access.message);
      const requestHeaders = mutation ? new Headers(options.headers) : undefined;
      requestHeaders?.set('X-CSRF', '1');
      const requestOptions = requestHeaders ? { ...options, headers: requestHeaders } : options;
      const buildingId = selectedBuildingId();
      const response = await fetcher(apiPath(url), requestOptions);
      if (options.signal?.aborted) throw options.signal.reason;
      signalAuthenticationRequired(response);
      if (editor && response.status === 404 && buildingId) signalBuildingUnavailable(buildingId);
      if ((mutation || editor) && response.status === 403) {
        const deniedVersion = ++version;
        let requiresMfa = false;
        try {
          const problem: unknown = await response.clone().json();
          requiresMfa = problem !== null && typeof problem === 'object' && 'type' in problem &&
            problem.type === 'urn:devices:problem:mfa-required';
        } catch { /* Treat an unreadable problem as an ordinary denial. */ }
        if (deniedVersion === version) {
          if (requiresMfa) publish(state, editorAllowed, true);
          else publish('unavailable');
        }
      }
      return response;
    }
  };
  return access;
}

export async function responseDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const problem: unknown = JSON.parse(text);
      if (typeof problem === 'string') return problem;
      const fields = problem !== null && typeof problem === 'object' ? problem : {};
      const detail = [
        'detail' in fields ? fields.detail : undefined,
        'message' in fields ? fields.message : undefined,
        'title' in fields ? fields.title : undefined
      ]
        .find(value => typeof value === 'string' && value);
      const errorItems: unknown = 'errors' in fields ? fields.errors : undefined;
      const errors = Array.isArray(errorItems) ? errorItems
        .filter((item: unknown): item is { message: string; path?: unknown } =>
          item !== null && typeof item === 'object' && 'message' in item && typeof item.message === 'string')
        .map(item => `${typeof item.path === 'string' ? `${item.path}: ` : ''}${item.message}`).join('; ') : '';
      return [detail, errors].filter(Boolean).join(' ') || t('requestNoDetail');
    } catch { return text || t('requestNoDetail'); }
  } catch { return t('requestNoDetail'); }
}

export function syncMutationControls(root: ParentNode, access: { allowed: boolean }, busy = false): void {
  root.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement>('[data-mutation]')
    .forEach(node => { node.disabled = !access.allowed || busy; });
}
