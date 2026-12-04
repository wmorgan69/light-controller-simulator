import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAccountActive } from '../../../shared/frontend/account.js';
import type { MicrositeHandle, MicrositeModule } from '../../../shared/frontend/microsite-contract.js';
import { text } from '../../../shared/frontend/localization.en.js';

const paths = {
  control: '/building-control/dist/microsite.js',
  instrumentation: '/instrumentation/dist/microsite.js'
} as const;
let nextGeneration = 0;
const loadSite = (path: string): Promise<unknown> => import(/* @vite-ignore */ path);

function isMicrositeHandle(value: unknown): value is MicrositeHandle {
  return value !== null && typeof value === 'object' &&
    'ready' in value && value.ready instanceof Promise &&
    'failure' in value && value.failure instanceof Promise &&
    'update' in value && typeof value.update === 'function' &&
    'unmount' in value && typeof value.unmount === 'function';
}

export function SiteHost({ site, load = loadSite, onHeaderSlot }: {
  site: keyof typeof paths; load?: (path: string) => Promise<unknown>;
  onHeaderSlot?: (element: HTMLElement | null) => void;
}): React.JSX.Element {
  const active = useAccountActive();
  const currentActive = useRef(active);
  const [accountGeneration] = useState(() => ++nextGeneration);
  currentActive.current = active;
  const host = useRef<HTMLDivElement | null>(null);
  const handle = useRef<MicrositeHandle | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useLayoutEffect(() => {
    const current = handle.current;
    if (!current) return;
    try { current.update({ active, accountGeneration, onHeaderSlot }); }
    catch {
      current.unmount();
      handle.current = null;
      setState('error');
    }
  }, [active, accountGeneration, onHeaderSlot]);

  useEffect(() => {
    let disposed = false;
    let failed = false;
    let mounted: MicrositeHandle | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState('loading');
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Microsite loading timed out.')), 15000);
    });
    void (async () => {
      try {
        const modulePath = attempt === 0 ? paths[site] : `${paths[site]}?retry=${attempt}`;
        const module = await Promise.race([load(modulePath), timeout]);
        if (disposed) return;
        if (!module || typeof module !== 'object' ||
            !('contractVersion' in module) || module.contractVersion !== 1 ||
            !('mount' in module) || typeof module.mount !== 'function' || !host.current)
          throw new Error('Unsupported microsite module.');
        const candidate: unknown = (module as MicrositeModule).mount(host.current, {
          active: currentActive.current, accountGeneration, onHeaderSlot
        });
        if (!isMicrositeHandle(candidate)) {
          if (candidate && typeof candidate === 'object' &&
              'unmount' in candidate && typeof candidate.unmount === 'function') candidate.unmount();
          throw new Error('Unsupported microsite handle.');
        }
        mounted = candidate;
        handle.current = mounted;
        const current = mounted;
        void current.failure.then(() => {
          if (disposed || handle.current !== current) return;
          failed = true;
          current.unmount();
          handle.current = null;
          setState('error');
        });
        await Promise.race([mounted.ready, timeout]);
        if (!disposed && !failed) setState('ready');
      } catch {
        if (!disposed) {
          mounted?.unmount();
          handle.current = null;
          setState('error');
        }
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      disposed = true;
      clearTimeout(timer);
      mounted?.unmount();
      handle.current = null;
    };
  }, [site, attempt, accountGeneration, load, onHeaderSlot]);

  return <>
    {state === 'loading' && <p role="status">{text.siteLoading}</p>}
    {state === 'error' && <div role="alert">
      <p>{text.siteError}</p>
      <button type="button" onClick={() => setAttempt(value => value + 1)}>{text.retry}</button>
      <a href="/">{text.backToBuildings}</a>
    </div>}
    <div ref={host} hidden={state !== 'ready'} />
  </>;
}
