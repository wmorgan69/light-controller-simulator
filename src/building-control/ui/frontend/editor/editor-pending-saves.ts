import { selectedBuildingId } from '../../../../shared/frontend/building-selection.js';
import { t } from '../shared/localization.en.js';

type PendingSave = { key: string; expectedRevision: number };
type Registry = { initialized: boolean; entries: Record<string, number> };

export class PendingEditorSaves {
  private readonly buildingId = selectedBuildingId();
  private readonly storage: Storage | null = typeof window !== 'undefined' && window.document
    ? window.localStorage : null;
  private readonly volatile: Registry = { initialized: true, entries: {} };
  private registryKey = '';

  ensureBuilding(): void {
    if (selectedBuildingId() !== this.buildingId) throw new Error(t('editorRequestInterrupted'));
  }

  async locked<T>(signal: AbortSignal, action: () => T | Promise<T>): Promise<T> {
    this.ensureBuilding();
    if (!this.storage) return action();
    if (!navigator.locks || !crypto.subtle) throw new Error(t('editorStorageLocksUnavailable'));
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(this.buildingId ?? 'invalid-building-selection'));
    const hash = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
    if (signal.aborted) throw signal.reason;
    const key = `devices:editor-pending-v2:${hash}`;
    return navigator.locks.request(key, { mode: 'exclusive', signal }, async () => {
      if (signal.aborted) throw signal.reason;
      this.ensureBuilding();
      this.registryKey = key;
      return action();
    });
  }

  private read(): Registry {
    if (!this.storage) return this.volatile;
    const value = this.storage.getItem(this.registryKey);
    if (value === null) return { initialized: false, entries: {} };
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { throw new Error(t('editorPendingSaveInvalid')); }
    if (!parsed || typeof parsed !== 'object' || !('initialized' in parsed) ||
        typeof parsed.initialized !== 'boolean' || !('entries' in parsed) ||
        !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries))
      throw new Error(t('editorPendingSaveInvalid'));
    const entries = Object.entries(parsed.entries);
    if (entries.some(([key, revision]) => !key || typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) || revision < 1))
      throw new Error(t('editorPendingSaveInvalid'));
    return { initialized: parsed.initialized, entries: Object.fromEntries(entries) as Record<string, number> };
  }

  private write(registry: Registry): void {
    if (this.storage) this.storage.setItem(this.registryKey, JSON.stringify(registry));
    else { this.volatile.initialized = registry.initialized; this.volatile.entries = registry.entries; }
  }

  initialized(): boolean { return this.read().initialized; }

  initialize(): void {
    const registry = this.read();
    registry.initialized = true;
    this.write(registry);
  }

  list(): PendingSave[] {
    return Object.entries(this.read().entries).map(([key, expectedRevision]) => ({ key, expectedRevision }));
  }

  adoptLegacy(): void {
    if (!this.storage) return;
    const registry = this.read();
    const prefix = `devices:editor-pending:${this.buildingId ?? 'invalid-building-selection'}:`;
    for (const key of Object.keys(this.storage).filter(value => value.startsWith(prefix))) {
      const value = this.storage.getItem(key);
      if (value === null) continue;
      const expectedRevision = Number(value);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
        throw new Error(t('editorPendingSaveInvalid'));
      registry.entries[key] = expectedRevision;
    }
    registry.initialized = true;
    this.write(registry);
  }

  add(expectedRevision: number): PendingSave {
    const registry = this.read();
    const key = crypto.randomUUID();
    registry.entries[key] = expectedRevision;
    this.write(registry);
    return { key, expectedRevision };
  }

  remove(key: string): void {
    const registry = this.read();
    delete registry.entries[key];
    this.write(registry);
  }

  removeLegacyFenced(expectedRevision: number): void {
    if (!this.storage) return;
    const prefix = `devices:editor-pending:${this.buildingId ?? 'invalid-building-selection'}:`;
    for (const key of Object.keys(this.storage).filter(value => value.startsWith(prefix))) {
      const value = this.storage.getItem(key);
      if (value !== null && Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= expectedRevision)
        this.storage.removeItem(key);
    }
  }
}
