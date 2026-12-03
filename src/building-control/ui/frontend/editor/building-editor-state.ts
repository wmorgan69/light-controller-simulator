import { apiPath } from '../shared/api-path.js';
import { signalAuthenticationRequired } from '../shared/auth-session.js';
import type {
  BuildingDesign,
  BuildingEditorStateDto,
  BuildingFloor,
  BuildingRoom,
  SaveBuildingEditorDto
} from './BuildingEditor.types.js';
import { t } from '../shared/localization.en.js';
import { PendingEditorSaves } from './editor-pending-saves.js';
import { MutationAccessDeniedError, responseDetail } from '../shared/mutation-access.js';
import { materializeLegacyAccess } from '../shared/building-editor-access.js';

type EditorState = BuildingEditorStateDto;
type Fetcher = (url: string, options?: RequestInit) => Promise<Response>;

class EditorRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'EditorRequestError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isBuildingDesign(value: unknown): value is BuildingDesign {
  if (!isRecord(value) || !Number.isSafeInteger(value.revision) ||
      typeof value.width !== 'number' || typeof value.depth !== 'number' || !Array.isArray(value.floors)) return false;
  return value.floors.every(floor => {
    if (!isRecord(floor) || typeof floor.id !== 'string' || typeof floor.number !== 'number' ||
        typeof floor.controllerId !== 'string' || typeof floor.controllerX !== 'number' ||
        typeof floor.controllerZ !== 'number' || !Array.isArray(floor.rooms)) return false;
    const validArea = (area: unknown): boolean => isRecord(area) && typeof area.id === 'string' &&
      typeof area.x === 'number' && typeof area.z === 'number' &&
      typeof area.width === 'number' && typeof area.depth === 'number';
    if (floor.walkways != null && (!Array.isArray(floor.walkways) || !floor.walkways.every(validArea))) return false;
    if (floor.stairs != null && (!Array.isArray(floor.stairs) || !floor.stairs.every(area =>
      validArea(area) && isRecord(area) && (area.direction === 'east' || area.direction === 'west')))) return false;
    return floor.rooms.every(room => {
      if (!isRecord(room) || typeof room.id !== 'string' || typeof room.name !== 'string' ||
          typeof room.x !== 'number' || typeof room.z !== 'number' || typeof room.width !== 'number' ||
          typeof room.depth !== 'number' || !isRecord(room.sensor) || !Array.isArray(room.doors) ||
          !Array.isArray(room.lights)) return false;
      const validDevice = (device: unknown): boolean => isRecord(device) &&
        typeof device.id === 'string' && typeof device.x === 'number' && typeof device.z === 'number';
      return validDevice(room.sensor) &&
        (room.sensor.controllerId === null || typeof room.sensor.controllerId === 'string') &&
        room.doors.every(validDevice) &&
        room.lights.every(device => validDevice(device) && isRecord(device) &&
          (device.controllerId === null || typeof device.controllerId === 'string'));
    });
  });
}

function isEditorState(value: unknown): value is EditorState {
  return isRecord(value) && isBuildingDesign(value.design) &&
    (value.activeDesign === null || isBuildingDesign(value.activeDesign)) &&
    Number.isSafeInteger(value.editRevision) && typeof value.activationStatus === 'string' &&
    (value.cleanup === null || (Array.isArray(value.cleanup) && value.cleanup.every(entry =>
      isRecord(entry) && typeof entry.status === 'string')));
}

function parseEditorState(value: unknown): EditorState {
  if (!isEditorState(value)) throw new Error(t('editorInvalidState'));
  return value;
}

const copy = <T>(value: T): T => structuredClone(value);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sameDesign = (a: BuildingDesign | null, b: BuildingDesign | null): boolean => a && b
  ? same({ ...a, revision: 0 }, { ...b, revision: 0 })
  : same(a, b);
export const newId = (prefix: string): string => `${prefix}-${crypto.randomUUID()}`;
export const snap = (value: number): number => Math.round(value * 2) / 2;

export function validAccessArea(item: { x: number; z: number; width: number; depth: number }, design: BuildingDesign): boolean {
  return [item.x, item.z, item.width, item.depth].every(Number.isFinite) &&
    item.width > 0 && item.depth > 0 && item.x >= -4 && item.z >= -4 &&
    item.x + item.width <= design.width + 4 && item.z + item.depth <= design.depth + 4;
}

export function newFloor(number: number): BuildingFloor {
  return { id: newId('floor'), number, controllerId: newId('controller'), controllerX: 0, controllerZ: 0, rooms: [], walkways: [], stairs: [] };
}

export function newRoom(x: number, z: number, width: number, depth: number, name: string, controllerId: string): BuildingRoom {
  return {
    id: newId('room'), name, x, z, width, depth,
    sensor: { id: newId('sensor'), x: snap(x + width / 2), z: snap(z + depth / 2), controllerId },
    doors: [], lights: []
  };
}

function designIds(design: BuildingDesign): Set<string> {
  const ids = new Set<string>();
  for (const floor of design.floors) {
    ids.add(floor.id); ids.add(floor.controllerId);
    for (const item of [...floor.walkways ?? [], ...floor.stairs ?? []]) ids.add(item.id);
    for (const room of floor.rooms) {
      ids.add(room.id); ids.add(room.sensor.id);
      for (const device of [...room.doors, ...room.lights]) ids.add(device.id);
    }
  }
  return ids;
}

function replaceRetiredIds(design: BuildingDesign, retired: Set<string>): void {
  const replacements = new Map<string, string>();
  const replace = (id: string, prefix: string): string => {
    if (!retired.has(id)) return id;
    const existing = replacements.get(id);
    if (existing) return existing;
    const replacement = newId(prefix);
    replacements.set(id, replacement);
    return replacement;
  };
  for (const floor of design.floors) {
    floor.id = replace(floor.id, 'floor');
    floor.controllerId = replace(floor.controllerId, 'controller');
    for (const item of floor.walkways ?? []) item.id = replace(item.id, 'walkway');
    for (const item of floor.stairs ?? []) item.id = replace(item.id, 'stair');
    for (const room of floor.rooms) {
      room.id = replace(room.id, 'room');
      room.sensor.id = replace(room.sensor.id, 'sensor');
      for (const door of room.doors) door.id = replace(door.id, 'door');
      for (const light of room.lights) light.id = replace(light.id, 'light');
    }
  }
  for (const floor of design.floors) for (const room of floor.rooms)
    for (const device of [room.sensor, ...room.lights]) {
      if (device.controllerId === null) continue;
      const replacement = replacements.get(device.controllerId);
      if (replacement !== undefined) device.controllerId = replacement;
    }
}

export function validateDesign(design: BuildingDesign): string | null {
  const grid = (n: number): boolean => Number.isFinite(n) && n * 2 === Math.round(n * 2);
  const size = (n: number): boolean => grid(n) && n >= 2 && n <= 100;
  if (!size(design.width) || !size(design.depth) || design.floors.length < 1 || design.floors.length > 10)
    return t('editorInvalidBuilding');
  const point = (p: { x: number; z: number }, x: number, z: number, right: number, bottom: number): boolean =>
    grid(p.x) && grid(p.z) && p.x >= x && p.x <= right && p.z >= z && p.z <= bottom;
  for (const floor of design.floors) {
    if (!point({ x: floor.controllerX, z: floor.controllerZ }, 0, 0, design.width, design.depth))
      return t('editorInvalidPoint', { item: t('editorController') });
    if ((floor.walkways?.length ?? 0) > 256)
      return t('editorAccessLimit', { item: t('editorWalkway'), limit: 256 });
    if ((floor.stairs?.length ?? 0) > 32)
      return t('editorAccessLimit', { item: t('editorStairs'), limit: 32 });
    if ((floor.walkways ?? []).some(item => !validAccessArea(item, design)))
      return t('editorInvalidAccess', { item: t('editorWalkway') });
    if ((floor.stairs?.length ?? 0) > 0 && floor.number === design.floors.length)
      return t('editorStairsTopFloor');
    if ((floor.stairs ?? []).some(item => !validAccessArea(item, design) ||
      (item.direction !== 'east' && item.direction !== 'west')))
      return t('editorInvalidAccess', { item: t('editorStairs') });
    for (const [i, room] of floor.rooms.entries()) {
      const { x, z, width, depth } = room;
      if (typeof room.name !== 'string' || !room.name.trim())
        return t('editorInvalidRoom', { room: room.id });
      if (room.name.length > 256) return t('editorRoomNameTooLong');
      if (!grid(x) || !grid(z) || !grid(width) || !grid(depth) ||
          x < 0 || z < 0 || width < 1 || depth < 1 || x + width > design.width || z + depth > design.depth ||
          floor.rooms.slice(0, i).some(r => x < r.x + r.width && x + width > r.x && z < r.z + r.depth && z + depth > r.z))
        return t('editorInvalidRoom', { room: room.name || room.id });
      const check = (
        device: { x: number; z: number; controllerId?: string | null },
        label: string,
        boundary: boolean,
        wired: boolean
      ): string | null => {
        if (!point(device, x, z, x + width, z + depth)) return t('editorInvalidPoint', { item: label });
        if (boundary && device.x !== x && device.x !== x + width && device.z !== z && device.z !== z + depth)
          return t('editorInvalidDoor', { item: label });
        if (wired && device.controllerId !== floor.controllerId) return t('editorInvalidConnection', { item: label });
        return null;
      };
      let error = check(room.sensor, t('editorSensor', { room: room.name }), false, true);
      if (error) return error;
      for (const [index, door] of room.doors.entries()) {
        error = check(door, t('editorDoor', { number: index + 1, room: room.name }), true, false);
        if (error) return error;
      }
      for (const [index, light] of room.lights.entries()) {
        error = check(light, t('editorLight', { number: index + 1, room: room.name }), false, true);
        if (error) return error;
      }
    }
  }
  return null;
}

export class EditorSession {
  design: BuildingDesign | null = null;
  saved: BuildingDesign | null = null;
  undoStack: BuildingDesign[] = [];
  redoStack: BuildingDesign[] = [];
  conflict = false;
  saveUncertain = false;
  retiredIds = new Set<string>();
  statusVersion = 0;
  editRevision = 0;
  activationStatus = '';
  activeDesign: BuildingDesign | null = null;
  cleanup: EditorState['cleanup'] = null;
  saving = false;
  error: string | null = null;
  statusError: string | null = null;
  statusStale = false;
  statusChecking = false;
  private statusPromise: Promise<void> | null = null;
  private statusController: AbortController | null = null;
  private statusSequence = 0;
  private recoveriesInFlight = 0;
  private readonly requests = new Set<AbortController>();
  private requestVersion = 0;
  private disposed = false;
  private readonly pendingSaves = new PendingEditorSaves();
  private uncertainRevision: number | null = null;
  private readonly fetcher: Fetcher;
  private readonly changed: () => void;
  private readonly canRefresh: () => boolean;

  constructor(fetcher: Fetcher = fetch, changed: () => void = () => {}, canRefresh: () => boolean = () => true) {
    this.fetcher = (...args) => fetcher(...args);
    this.changed = changed;
    this.canRefresh = () => !this.disposed && canRefresh();
    this.design = null;
    this.saved = null;
    this.undoStack = [];
    this.redoStack = [];
    this.conflict = false;
    this.retiredIds = new Set<string>();
    this.statusVersion = 0;
  }

  async request(path: '' | '/save' | '/reconcile' | '/retry' | '/retry-cleanup' | '/default-design', method = 'GET', body?: SaveBuildingEditorDto | { expectedRevision: number }, signal?: AbortSignal): Promise<unknown> {
    this.pendingSaves.ensureBuilding();
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(new Error(t('editorRequestTimeout'))), 10000);
    const interrupted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) reject(controller.signal.reason);
      else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    try {
      return await Promise.race([interrupted, (async () => {
        if (controller.signal.aborted) throw controller.signal.reason;
        const response = await this.fetcher(apiPath(`/api/building-editor${path}`), {
          method, credentials: 'same-origin', signal: controller.signal,
          ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        });
        if (controller.signal.aborted) throw controller.signal.reason;
        signalAuthenticationRequired(response);
        if (!response.ok) {
          const detail = await responseDetail(response);
          if (controller.signal.aborted) throw controller.signal.reason;
          throw new EditorRequestError(detail, response.status);
        }
        const text = response.status === 204 ? '' : await response.text();
        if (controller.signal.aborted || !this.canRefresh())
          throw controller.signal.reason ?? new Error(t('editorRequestInterrupted'));
        const result: unknown = text ? JSON.parse(text) : null;
        return result;
      })()]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      this.requests.delete(controller);
    }
  }

  cancelRequests(): void {
    this.requestVersion++;
    for (const controller of this.requests)
      controller.abort(new Error(t('editorRequestInterrupted')));
  }

  dispose(): void {
    this.disposed = true;
    this.cancelStatus();
    this.cancelRequests();
  }

  private ensureCurrent(version: number): void {
    this.pendingSaves.ensureBuilding();
    if (version !== this.requestVersion || !this.canRefresh()) throw new Error(t('editorRequestInterrupted'));
  }

  private async withPendingLock<T>(version: number, action: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(new Error(t('editorRequestTimeout'))), 10000);
    const interrupted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    try {
      return await Promise.race([interrupted, this.pendingSaves.locked(controller.signal, () => {
        if (controller.signal.aborted) throw controller.signal.reason;
        this.ensureCurrent(version);
        return action(controller.signal);
      })]);
    } finally {
      clearTimeout(timer);
      this.requests.delete(controller);
    }
  }

  private async reconciledState(version: number, uncertainRevision: number | null = null): Promise<EditorState> {
    return this.withPendingLock(version, async signal => {
      let result: EditorState | null = null;
      if (!this.pendingSaves.initialized()) {
        const initial = parseEditorState(await this.request('', 'GET', undefined, signal));
        if (signal.aborted) throw signal.reason;
        this.ensureCurrent(version);
        const expectedRevision = this.requireRevision(initial);
        const current = parseEditorState(await this.request('/reconcile', 'POST', { expectedRevision }, signal));
        if (signal.aborted) throw signal.reason;
        this.ensureCurrent(version);
        if (this.requireRevision(current) <= expectedRevision) throw new Error(t('editorProtocolError'));
        this.pendingSaves.initialize();
        this.pendingSaves.removeLegacyFenced(expectedRevision);
        result = current;
      }
      const pending = this.pendingSaves.list();
      const revisions = new Set(pending.map(item => item.expectedRevision));
      if (uncertainRevision !== null) revisions.add(uncertainRevision);
      for (const expectedRevision of revisions) {
        const current = parseEditorState(await this.request('/reconcile', 'POST', { expectedRevision }, signal));
        if (signal.aborted) throw signal.reason;
        this.ensureCurrent(version);
        if (this.requireRevision(current) <= expectedRevision) throw new Error(t('editorProtocolError'));
        for (const item of pending.filter(item => item.expectedRevision === expectedRevision))
          this.pendingSaves.remove(item.key);
        result = current;
      }
      if (result) {
        this.pendingSaves.removeLegacyFenced(this.requireRevision(result));
        return result;
      }
      const current = parseEditorState(await this.request('', 'GET', undefined, signal));
      if (signal.aborted) throw signal.reason;
      this.ensureCurrent(version);
      return current;
    });
  }

  async open(): Promise<void> {
    const version = this.requestVersion;
    const { result, pending } = await this.withPendingLock(version, async signal => {
      this.pendingSaves.adoptLegacy();
      const current = parseEditorState(await this.request('', 'GET', undefined, signal));
      if (signal.aborted) throw signal.reason;
      this.ensureCurrent(version);
      const pendingSaves = this.pendingSaves.list();
      if (!this.pendingSaves.initialized()) this.pendingSaves.initialize();
      return { result: current, pending: pendingSaves };
    });
    this.ensureCurrent(version);
    this.editRevision = this.requireRevision(result);
    this.saved = copy(result.design);
    this.saved.floors.sort((a, b) => a.number - b.number);
    materializeLegacyAccess(this.saved, newId);
    this.design = copy(this.saved);
    this.activationStatus = result.activationStatus;
    this.activeDesign = copy(result.activeDesign);
    this.cleanup = copy(result.cleanup);
    if (pending.length) {
      this.conflict = true;
      this.saveUncertain = true;
      this.uncertainRevision = Math.min(...pending.map(item => item.expectedRevision));
    }
    this.changed();
  }

  get dirty(): boolean { return !sameDesign(this.design, this.saved); }

  async defaultDesign(): Promise<BuildingDesign> {
    const version = this.requestVersion;
    const result = await this.request('/default-design');
    this.ensureCurrent(version);
    if (!isBuildingDesign(result) || validateDesign(result)) throw new Error(t('editorInvalidState'));
    const template = copy(result);
    template.floors.sort((a, b) => a.number - b.number);
    materializeLegacyAccess(template, newId);
    replaceRetiredIds(template, designIds(template));
    return template;
  }

  requireRevision(result: unknown): number {
    if (!isRecord(result) || typeof result.editRevision !== 'number' ||
        !Number.isSafeInteger(result.editRevision) || result.editRevision < 0)
      throw new Error(t('editorProtocolError'));
    return result.editRevision;
  }

  edit(change: (design: BuildingDesign) => void): void {
    if (!this.design || this.conflict || this.saving) return;
    const next = copy(this.design);
    change(next);
    if (same(next, this.design)) return;
    this.undoStack.push(copy(this.design));
    this.redoStack = [];
    this.design = next;
    this.changed();
  }

  history(from: BuildingDesign[], to: BuildingDesign[]): void {
    if (!this.design || this.conflict || this.saving || !from.length) return;
    if (!this.saved) return;
    to.push(copy(this.design));
    const previous = from.pop();
    if (!previous) return;
    this.design = previous;
    replaceRetiredIds(this.design, this.retiredIds);
    this.design.revision = this.saved.revision;
    this.changed();
  }

  async useCurrent(): Promise<void> {
    const requestVersion = this.requestVersion;
    const statusSequence = this.statusSequence;
    const statusPending = this.statusController !== null;
    this.recoveriesInFlight++;
    if (statusPending) {
      this.statusStale = true;
      this.statusError = null;
      this.changed();
    }
    let applied = false;
    try {
      const result = this.saveUncertain
        ? await this.reconciledState(requestVersion, this.uncertainRevision)
        : parseEditorState(await this.request(''));
      this.ensureCurrent(requestVersion);
      const revision = this.requireRevision(result);
      if (statusPending || this.statusSequence !== statusSequence) {
        this.statusStale = true;
        this.statusError = null;
      }
      this.statusVersion++;
      this.cancelStatus();
      this.saved = copy(result.design);
      this.saved.floors.sort((a, b) => a.number - b.number);
      materializeLegacyAccess(this.saved, newId);
      this.design = copy(this.saved);
      this.activationStatus = result.activationStatus;
      this.activeDesign = copy(result.activeDesign);
      this.cleanup = copy(result.cleanup);
      this.editRevision = revision;
      this.undoStack = [];
      this.redoStack = [];
      this.conflict = false;
      this.saveUncertain = false;
      this.uncertainRevision = null;
      this.error = null;
      applied = true;
      this.changed();
    } finally {
      this.recoveriesInFlight--;
      if (this.recoveriesInFlight === 0) {
        if (!applied && (statusPending || this.statusSequence !== statusSequence)) {
          this.statusStale = true;
          this.statusVersion++;
          this.cancelStatus();
          this.changed();
        }
        if (this.statusStale && this.canRefresh()) void this.refreshStatus();
      }
    }
  }

  async save(): Promise<EditorState> {
    this.saving = true;
    try {
      if (!this.design) throw new Error(t('editorProtocolError'));
      const validation = validateDesign(this.design);
      if (validation) throw new Error(validation);
      if (this.conflict) throw new Error(t('editorConflict'));
      let result: EditorState;
      let revision: number;
      const requestVersion = this.requestVersion;
      let pending: ReturnType<PendingEditorSaves['add']> | undefined;
      try {
        const dispatched = await this.withPendingLock(requestVersion, signal => {
          pending = this.pendingSaves.add(this.editRevision);
          if (signal.aborted) throw signal.reason;
          this.ensureCurrent(requestVersion);
          const response = this.request('/save', 'POST', { expectedRevision: this.editRevision, design: copy(this.design!) });
          void response.catch(() => {});
          return { response };
        });
        result = parseEditorState(await dispatched.response);
        this.ensureCurrent(requestVersion);
        revision = this.requireRevision(result);
        if (!pending) throw new Error(t('editorProtocolError'));
        if (revision <= pending.expectedRevision) throw new Error(t('editorProtocolError'));
        const key = pending.key;
        await this.withPendingLock(requestVersion, () => this.pendingSaves.remove(key));
        this.ensureCurrent(requestVersion);
      } catch (error) {
        if (!pending) throw error;
        if (error instanceof MutationAccessDeniedError ||
            (error instanceof EditorRequestError && error.status < 500 && error.status !== 408)) {
          const key = pending.key;
          try { await this.withPendingLock(requestVersion, () => this.pendingSaves.remove(key)); }
          catch {
            this.conflict = true;
            this.saveUncertain = true;
            this.uncertainRevision = pending.expectedRevision;
          }
          if (error instanceof EditorRequestError && error.status === 409) this.conflict = true;
        } else {
          this.conflict = true;
          this.saveUncertain = true;
          this.uncertainRevision = pending.expectedRevision;
        }
        if (this.conflict) this.changed();
        throw error;
      }
      this.editRevision = revision;
      const currentIds = designIds(result.design);
      if (!this.saved) throw new Error(t('editorProtocolError'));
      for (const id of designIds(this.saved)) if (!currentIds.has(id)) this.retiredIds.add(id);
      this.design = copy(result.design);
      this.saved = copy(result.design);
      this.statusVersion++;
      this.activationStatus = result.activationStatus;
      this.activeDesign = copy(result.activeDesign);
      this.cleanup = copy(result.cleanup);
      this.error = null;
      this.changed();
      return result;
    } finally { this.saving = false; }
  }

  async retryWork(path: '/retry' | '/retry-cleanup'): Promise<void> {
    const version = this.statusVersion;
    const requestVersion = this.requestVersion;
    if (this.statusPromise) await this.statusPromise;
    this.ensureCurrent(requestVersion);
    if (version !== this.statusVersion) throw new Error(t('editorStatusInterrupted'));
    if (this.statusStale || !this.canRefresh()) throw new Error(t('editorStatusStaleRetry'));
    await this.request(path, 'POST');
    this.ensureCurrent(requestVersion);
    this.statusVersion++;
    if (this.statusPromise) await this.statusPromise;
    await this.refreshStatus();
  }

  async refreshStatus(): Promise<void> {
    if (!this.canRefresh()) return;
    if (this.statusPromise) return this.statusPromise;
    const version = this.statusVersion;
    this.statusSequence++;
    if (this.recoveriesInFlight > 0) {
      this.statusStale = true;
      this.statusError = null;
    }
    const controller = new AbortController();
    this.statusController = controller;
    this.statusChecking = true;
    if (this.statusStale) this.statusError = null;
    const timeout = setTimeout(() => controller.abort(new Error(t('editorStatusTimeout'))), 10000);
    const interrupted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    const promise = (async () => {
      try {
        const state = parseEditorState(await Promise.race([this.request('', 'GET', undefined, controller.signal), interrupted]));
        if (version !== this.statusVersion) return;
        this.activationStatus = state.activationStatus;
        this.activeDesign = copy(state.activeDesign);
        this.cleanup = copy(state.cleanup);
        this.statusError = null;
        if (this.recoveriesInFlight === 0) this.statusStale = false;
      } catch (error) {
        if (version === this.statusVersion) {
          this.statusError = error instanceof Error ? error.message : String(error);
          this.statusStale = true;
        }
      } finally {
        clearTimeout(timeout);
        if (this.statusController === controller) {
          this.statusChecking = false;
          this.changed();
        }
      }
    })();
    this.statusPromise = promise;
    if (this.statusStale) this.changed();
    try { await promise; }
    finally {
      if (this.statusPromise === promise) {
        this.statusPromise = null;
        this.statusController = null;
      }
    }
    if (version !== this.statusVersion && this.statusStale && this.canRefresh()) await this.refreshStatus();
  }

  markStatusStale(): void {
    if (this.statusStale && !this.statusController && !this.statusError) return;
    this.statusStale = true;
    this.statusError = null;
    this.cancelStatus();
    this.changed();
  }

  cancelStatus(): void {
    if (!this.statusController) return;
    const controller = this.statusController;
    this.statusController = null;
    this.statusPromise = null;
    this.statusChecking = false;
    this.statusVersion++;
    controller.abort(new Error(t('editorStatusInterrupted')));
  }

}
