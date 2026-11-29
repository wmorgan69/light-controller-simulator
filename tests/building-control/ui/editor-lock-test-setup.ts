import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach } from 'vitest';

class TestLocks {
  private readonly tails = new Map<string, Promise<void>>();
  private notify: (() => void) | null = null;
  private active = 0;
  private waiting = 0;
  private entered = 0;

  snapshot(): { active: number; waiting: number; entered: number } {
    return { active: this.active, waiting: this.waiting, entered: this.entered };
  }

  nextRequest(): Promise<void> {
    return new Promise(resolve => { this.notify = resolve; });
  }

  request<T>(name: string, options: { signal: AbortSignal }, callback: () => T | Promise<T>): Promise<T> {
    this.waiting++;
    this.notify?.();
    this.notify = null;
    const previous = this.tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    this.tails.set(name, tail);
    return previous.then(async () => {
      this.waiting--;
      try {
        if (options.signal.aborted) throw options.signal.reason;
        this.active++;
        this.entered++;
        try { return await callback(); }
        finally { this.active--; }
      } finally {
        release();
        if (this.tails.get(name) === tail) this.tails.delete(name);
      }
    });
  }
}

export function nextLockRequest(): Promise<void> {
  return (navigator.locks as unknown as TestLocks).nextRequest();
}

export function lockSnapshot(): { active: number; waiting: number; entered: number } {
  return (navigator.locks as unknown as TestLocks).snapshot();
}

export async function registryKey(building: string): Promise<string> {
  const hash = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(building));
  return `devices:editor-pending-v2:${Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('')}`;
}

beforeEach(async () => {
  Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: new TestLocks() });
  for (const id of ['12345678-1234-1234-1234-123456789abc', '0195b7d0-96d1-7b11-9d8a-7744b0d1c516', 'invalid-building-selection'])
    window.localStorage.setItem(await registryKey(id), JSON.stringify({ initialized: true, entries: {} }));
});

afterEach(() => {
  Reflect.deleteProperty(navigator, 'locks');
});
