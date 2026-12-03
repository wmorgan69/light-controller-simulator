import { Component, createElement, Fragment, useLayoutEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';
import createCache from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { ProtectedContent } from './account.js';

export const MICROSITE_CONTRACT_VERSION = 1;

export interface MicrositeOptions {
  active: boolean;
  accountGeneration: number;
  onHeaderSlot?: (element: HTMLElement | null) => void;
}

export interface MicrositeHandle {
  ready: Promise<void>;
  failure: Promise<Error>;
  update(options: MicrositeOptions): void;
  unmount(): void;
}

export interface MicrositeModule {
  contractVersion: typeof MICROSITE_CONTRACT_VERSION;
  mount(host: HTMLElement, options: MicrositeOptions): MicrositeHandle;
}

function validOptions(options: MicrositeOptions): boolean {
  return typeof options?.active === 'boolean' &&
    Number.isSafeInteger(options.accountGeneration) && options.accountGeneration >= 0 &&
    (options.onHeaderSlot === undefined || typeof options.onHeaderSlot === 'function');
}

class ModuleErrorBoundary extends Component<{
  children: ReactNode; onFailure: (error: unknown) => void;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    this.props.onFailure(error);
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

function ReadyMarker({ onReady }: { onReady: () => void }): null {
  useLayoutEffect(() => { onReady(); }, [onReady]);
  return null;
}

function Content({ active, children, onReady }: {
  active: boolean; children: ReactElement; onReady: () => void;
}): ReactElement {
  const rootRef = useRef<HTMLDivElement | null>(null);
  return createElement(ProtectedContent, {
    active, rootRef, children: createElement(Fragment, null, children, createElement(ReadyMarker, { onReady }))
  });
}

export function createMicrositeMount(
  site: 'control' | 'instrumentation',
  stylesheet: string,
  render: (options: MicrositeOptions) => ReactElement,
  setEmbedded: (value: boolean) => void
): MicrositeModule['mount'] {
  let mounted = false;
  return (host, initialOptions) => {
    if (mounted) throw new Error('The microsite is already mounted.');
    if (!validOptions(initialOptions)) throw new TypeError('Invalid microsite options.');
    let options = { ...initialOptions };
    let disposed = false;
    let loaded = false;
    let readySettled = false;
    let failed = false;
    const region = document.createElement('div');
    region.dataset.microsite = site;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = stylesheet;
    const cache = createCache({ key: `devices-${site}`, container: document.head });
    mounted = true;
    let resolveReady: () => void = () => {};
    let rejectReady: (reason: Error) => void = () => {};
    let resolveFailure: (reason: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const failure = new Promise<Error>(resolve => { resolveFailure = resolve; });
    const fail = (reason: unknown): void => {
      if (disposed || failed) return;
      failed = true;
      const error = reason instanceof Error ? reason : new Error(String(reason));
      queueMicrotask(dispose);
      if (!readySettled) {
        readySettled = true;
        rejectReady(error);
      }
      resolveFailure(error);
    };
    const root = (() => {
      let created: ReturnType<typeof createRoot> | undefined;
      let embedded = false;
      try {
        host.appendChild(region);
        created = createRoot(region, {
          onUncaughtError: fail,
          onCaughtError(error, info) {
            if (!(info.errorBoundary instanceof ModuleErrorBoundary)) console.error(error);
          }
        });
        embedded = true;
        setEmbedded(true);
        return created;
      } catch (error) {
        try {
          created?.unmount();
          cache.sheet.flush();
          region.remove();
          if (embedded) setEmbedded(false);
        } finally {
          mounted = false;
        }
        throw error;
      }
    })();
    const markReady = (): void => {
      queueMicrotask(() => {
        if (disposed || failed || readySettled) return;
        readySettled = true;
        resolveReady();
      });
    };
    const draw = (): void => {
      try {
        flushSync(() => root.render(createElement(CacheProvider, { value: cache },
          createElement(ModuleErrorBoundary, {
            onFailure: fail,
            children: createElement(Content, {
              key: options.accountGeneration, active: options.active, children: render(options), onReady: markReady
            })
          }))));
      } catch (error) {
        fail(error);
      }
    };
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      link.onload = null;
      link.onerror = null;
      root.unmount();
      cache.sheet.flush();
      region.remove();
      link.remove();
      setEmbedded(false);
      mounted = false;
    };
    link.onload = () => {
      if (disposed || failed) return;
      loaded = true;
      draw();
    };
    link.onerror = () => {
      if (disposed || readySettled) return;
      readySettled = true;
      dispose();
      rejectReady(new Error('Microsite stylesheet could not be loaded.'));
    };
    try { document.head.appendChild(link); }
    catch (error) { dispose(); throw error; }
    return {
      ready,
      failure,
      update(next) {
        if (disposed || failed) throw new Error('The microsite is unmounted.');
        if (!validOptions(next)) throw new TypeError('Invalid microsite options.');
        options = { ...next };
        if (loaded) draw();
      },
      unmount() {
        if (!disposed && !readySettled) {
          readySettled = true;
          rejectReady(new Error('Microsite unmounted before loading.'));
        }
        dispose();
      }
    };
  };
}
