import { isBuildingId } from '../../../shared/frontend/building-selection.js';

type AttemptKind = 'invitation' | 'membership';
export const buildingAttemptsChanged = (kind: AttemptKind): string => `devices:building-${kind}-attempts-changed`;
const inFlightMembership = new Set<string>();
export const isMembershipAttemptInFlight = (attempt: string): boolean => inFlightMembership.has(attempt);
export function setMembershipAttemptInFlight(attempt: string, pending: boolean): void {
  if (pending) inFlightMembership.add(attempt);
  else inFlightMembership.delete(attempt);
  window.dispatchEvent(new Event(buildingAttemptsChanged('membership')));
}

interface SelfLeave { buildingId: string; attempt: string }
const hash = async (value: string): Promise<string> => {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value.toLowerCase()));
  if (bytes.byteLength !== 32) throw new Error('Invalid identity hash');
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
};

export class PendingBuildingAttempts {
  private constructor(private readonly buildingPrefix: string, private readonly kind: AttemptKind,
    private readonly buildingId: string, private readonly accountHash: string | null) {}

  static async forBuilding(buildingId: string, kind: AttemptKind, accountId?: string): Promise<PendingBuildingAttempts> {
    if (!isBuildingId(buildingId)) throw new Error('Invalid building identity');
    const [buildingHash, accountHash] = await Promise.all([hash(buildingId), accountId ? hash(accountId) : null]);
    return new PendingBuildingAttempts(`devices:building-${kind}-attempt-v1:${buildingHash}:`,
      kind, buildingId.toLowerCase(), accountHash);
  }

  static async selfLeaves(accountId: string): Promise<SelfLeave[]> {
    if (!accountId) throw new Error('Invalid account identity');
    const accountHash = await hash(accountId);
    const prefix = 'devices:building-membership-attempt-v1:';
    const result: SelfLeave[] = [];
    for (const key of Object.keys(window.localStorage).filter(key => key.startsWith(prefix)).sort()) {
      const value = window.localStorage.getItem(key);
      if (value === '1') continue;
      if (!value) throw new Error('Invalid membership attempt');
      const item: unknown = JSON.parse(value);
      if (!item || typeof item !== 'object' || !('buildingId' in item) || !('accountHash' in item) ||
          typeof item.buildingId !== 'string' || !isBuildingId(item.buildingId) ||
          typeof item.accountHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.accountHash))
        throw new Error('Invalid self-leave attempt');
      const suffix = key.slice(prefix.length);
      const buildingHash = await hash(item.buildingId);
      const attempt = suffix.slice(65);
      if (!suffix.startsWith(`${buildingHash}:`) || !isBuildingId(attempt))
        throw new Error('Invalid self-leave attempt');
      if (item.accountHash === accountHash) result.push({ buildingId: item.buildingId, attempt });
    }
    return result;
  }

  private validValue(value: string | null): boolean {
    if (value === '1') return true;
    if (this.kind !== 'membership' || !value) return false;
    const item: unknown = JSON.parse(value);
    return !!item && typeof item === 'object' && 'buildingId' in item && 'accountHash' in item &&
      typeof item.buildingId === 'string' && item.buildingId.toLowerCase() === this.buildingId &&
      typeof item.accountHash === 'string' && /^[a-f0-9]{64}$/.test(item.accountHash);
  }

  list(): string[] {
    return Object.keys(window.localStorage).filter(key => key.startsWith(this.buildingPrefix)).sort().map(key => {
      const attempt = key.slice(this.buildingPrefix.length);
      if (!isBuildingId(attempt) || !this.validValue(window.localStorage.getItem(key)))
        throw new Error('Invalid building attempt');
      return attempt;
    });
  }

  isRemoval(event: Event): boolean {
    return event instanceof StorageEvent && (event.key === null ||
      (event.key.startsWith(this.buildingPrefix) && event.oldValue !== null && event.newValue === null));
  }

  add(selfLeave = false): string {
    if (this.list().length) throw new Error('A building attempt requires checking');
    if (selfLeave && (this.kind !== 'membership' || !this.accountHash))
      throw new Error('Self-leave recovery identity is unavailable');
    const attempt = crypto.randomUUID();
    const key = this.buildingPrefix + attempt;
    if (window.localStorage.getItem(key) !== null) throw new Error('Building attempt already exists');
    const value = selfLeave ? JSON.stringify({ buildingId: this.buildingId, accountHash: this.accountHash }) : '1';
    window.localStorage.setItem(key, value);
    if (window.localStorage.getItem(key) !== value) throw new Error('Building attempt was not recorded');
    window.dispatchEvent(new Event(buildingAttemptsChanged(this.kind)));
    return attempt;
  }

  remove(attempt: string): void {
    if (!isBuildingId(attempt)) throw new Error('Invalid building attempt');
    const key = this.buildingPrefix + attempt;
    const value = window.localStorage.getItem(key);
    if (value === null) return;
    if (!this.validValue(value)) throw new Error('Building attempt changed');
    window.localStorage.removeItem(key);
    if (window.localStorage.getItem(key) !== null) throw new Error('Building attempt was not removed');
    window.dispatchEvent(new Event(buildingAttemptsChanged(this.kind)));
  }
}
