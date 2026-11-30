import { isBuildingId } from '../../../shared/frontend/building-selection.js';

export type PendingBuildingDetails = { key: string; buildingId: string; revision: string };

export class PendingDetailsAuthorizationSuperseded extends Error {}

export function isDetailsRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
    (value.length < 19 || value <= '9223372036854775807');
}

export class PendingBuildingDetailsStore {
  readonly prefix = 'devices:building-details-pending-v1:';
  private buildingsByHash = new Map<string, string>();
  private hashesByBuilding = new Map<string, string>();
  private authorizationVersion = 0;
  ready = false;

  private async hash(buildingId: string): Promise<string> {
    if (!isBuildingId(buildingId)) throw new Error('Invalid building identity');
    // Hashes omit raw IDs from storage; they are not secrets or authorization.
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(buildingId.toLowerCase()));
    if (bytes.byteLength !== 32)
      throw new Error('Invalid building identity hash');
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
  }

  async authorize(buildingIds: readonly string[]): Promise<number> {
    const version = ++this.authorizationVersion;
    this.ready = false;
    const entries = await Promise.all(buildingIds.map(async id =>
      [await this.hash(id), id.toLowerCase()] as const));
    if (version !== this.authorizationVersion)
      throw new PendingDetailsAuthorizationSuperseded('Building identity hashes were superseded');
    this.buildingsByHash = new Map(entries);
    this.hashesByBuilding = new Map(entries.map(([hash, id]) => [id, hash]));
    this.ready = true;
    return version;
  }

  assertAuthorized(buildingIds: readonly string[], version?: number): void {
    const ids = new Set(buildingIds.map(id => id.toLowerCase()));
    if (!this.ready || version !== undefined && version !== this.authorizationVersion ||
        ids.size !== this.hashesByBuilding.size || [...ids].some(id => !this.hashesByBuilding.has(id)))
      throw new Error('Building identity hashes do not match the current list');
  }

  private readRevision(value: string): string {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        Object.keys(parsed).length !== 1 || !('detailsRevision' in parsed) ||
        !isDetailsRevision(parsed.detailsRevision))
      throw new Error('Invalid pending details revision');
    return parsed.detailsRevision;
  }

  list(buildingId?: string): PendingBuildingDetails[] {
    if (!this.ready) throw new Error('Building identity hashes are unavailable');
    const storage = window.localStorage;
    const keys = Object.keys(storage).filter(key => key.startsWith(this.prefix));
    const markers = keys.sort().flatMap(key => {
      const [hash, attemptId, ...extra] = key.slice(this.prefix.length).split(':');
      if (!hash || !/^[a-f0-9]{64}$/.test(hash) || !isBuildingId(attemptId) || extra.length)
        throw new Error('Invalid pending details key');
      const value = storage.getItem(key);
      if (value === null) return [];
      const revision = this.readRevision(value);
      const buildingId = this.buildingsByHash.get(hash);
      return buildingId ? [{ key, buildingId, revision }] : [];
    });
    return buildingId ? markers.filter(marker => marker.buildingId === buildingId.toLowerCase()) : markers;
  }

  add(buildingId: string, revision: string): PendingBuildingDetails {
    if (!isBuildingId(buildingId) || !isDetailsRevision(revision))
      throw new Error('Invalid pending details attempt');
    const hash = this.hashesByBuilding.get(buildingId.toLowerCase());
    if (!this.ready || !hash) throw new Error('Building identity hash is unavailable');
    const key = `${this.prefix}${hash}:${crypto.randomUUID()}`;
    const storage = window.localStorage;
    if (storage.getItem(key) !== null) throw new Error('Pending details attempt already exists');
    const value = JSON.stringify({ detailsRevision: revision });
    storage.setItem(key, value);
    if (storage.getItem(key) !== value) throw new Error('Pending details attempt was not recorded');
    return { key, buildingId: buildingId.toLowerCase(), revision };
  }

  remove(marker: PendingBuildingDetails): void {
    const storage = window.localStorage;
    const value = storage.getItem(marker.key);
    if (value !== null && value !== JSON.stringify({ detailsRevision: marker.revision }))
      throw new Error('Pending details attempt changed');
    storage.removeItem(marker.key);
    if (storage.getItem(marker.key) !== null) throw new Error('Pending details attempt was not removed');
  }
}
