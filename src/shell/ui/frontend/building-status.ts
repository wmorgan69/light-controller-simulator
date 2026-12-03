import { useEffect, useState } from 'react';
import { boundedRequest } from '../../../shared/frontend/account.js';

export type BuildingStatus =
  | { kind: 'checking' | 'healthy' | 'unavailable' | 'waiting' | 'access-denied' }
  | { kind: 'faulted'; count: number; offlineCount: number }
  | { kind: 'offline'; count: number };

type JsonRecord = Record<string, unknown>;
type InstrumentationResource = 'telemetry' | 'status';

class BuildingAccessDeniedError extends Error {}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestBuildingResource(
  buildingId: string,
  resource: InstrumentationResource,
  signal: AbortSignal
): Promise<unknown> {
  return boundedRequest(
    `/api/instrumentation/buildings/${encodeURIComponent(buildingId)}/${resource}`,
    { cache: 'no-store', credentials: 'same-origin', signal },
    async response => {
      if (response.status === 401)
        window.dispatchEvent(new Event('devices:authentication-required'));
      if (response.status === 403)
        throw new BuildingAccessDeniedError('Building status access was denied');
      if (!response.ok) throw new Error('Instrumentation status request failed');
      return response.json();
    }
  );
}

export function summarizeBuildingTelemetry(value: unknown, transportValue: unknown): BuildingStatus {
  if (!isRecord(transportValue) || typeof transportValue.mqttConnected !== 'boolean' ||
      typeof transportValue.httpAvailable !== 'boolean' ||
      typeof transportValue.buildingSnapshotAvailable !== 'boolean')
    throw new Error('Building transport response was invalid');
  if (!transportValue.mqttConnected &&
      (!transportValue.httpAvailable || !transportValue.buildingSnapshotAvailable))
    return { kind: 'unavailable' };
  if (!Array.isArray(value))
    throw new Error('Building telemetry response was invalid');

  let faulted = 0;
  let offline = 0;
  const controllerIds = new Set<string>();
  for (const controller of value) {
    if (!isRecord(controller) || typeof controller.id !== 'string' || !controller.id.trim() ||
        typeof controller.floor !== 'number' || !Number.isSafeInteger(controller.floor) || controller.floor < 1 ||
        typeof controller.status !== 'string' || typeof controller.lastSeen !== 'string' ||
        !Number.isFinite(Date.parse(controller.lastSeen)) ||
        !Array.isArray(controller.rooms) || !Array.isArray(controller.faults) ||
        typeof controller.revision !== 'number' || !Number.isSafeInteger(controller.revision) ||
        controller.revision < 0 || controllerIds.has(controller.id.toLowerCase()))
      throw new Error('Building telemetry response was invalid');
    controllerIds.add(controller.id.toLowerCase());
    switch (controller.status.toLowerCase()) {
      case 'healthy':
        break;
      case 'faulted':
        faulted++;
        break;
      case 'offline':
        offline++;
        break;
      default:
        throw new Error('Building telemetry response was invalid');
    }
  }

  if (faulted > 0) return { kind: 'faulted', count: faulted, offlineCount: offline };
  if (offline > 0) return { kind: 'offline', count: offline };
  return value.length === 0 ? { kind: 'waiting' } : { kind: 'healthy' };
}

export function useBuildingStatuses(
  buildingIds: readonly string[],
  active: boolean
): Readonly<Record<string, BuildingStatus>> {
  const [statuses, setStatuses] = useState<Readonly<Record<string, BuildingStatus>>>({});

  useEffect(() => {
    if (!active || buildingIds.length === 0) {
      setStatuses({});
      return;
    }

    let mounted = true;
    const controller = new AbortController();
    let timer: number | undefined;
    const uniqueIds = Array.from(new Map(
      buildingIds.map(id => [id.toLowerCase(), id] as const)
    ));
    const accessDeniedIds = new Set<string>();
    setStatuses(Object.fromEntries(uniqueIds.map(([key]) => [key, { kind: 'checking' }])));

    const refresh = async (): Promise<void> => {
      const results = await Promise.all(uniqueIds.map(async ([key, buildingId]) => {
        if (accessDeniedIds.has(key))
          return [key, { kind: 'access-denied' } as const] as const;
        try {
          const [telemetry, transport] = await Promise.all([
            requestBuildingResource(buildingId, 'telemetry', controller.signal),
            requestBuildingResource(buildingId, 'status', controller.signal)
          ]);
          const status = summarizeBuildingTelemetry(telemetry, transport);
          return [key, status] as const;
        } catch (error) {
          if (!mounted || controller.signal.aborted) return null;
          if (error instanceof BuildingAccessDeniedError) {
            accessDeniedIds.add(key);
            return [key, { kind: 'access-denied' } as const] as const;
          }
          return [key, { kind: 'unavailable' } as const] as const;
        }
      }));

      if (!mounted) return;
      setStatuses(Object.fromEntries(results.filter(
        (result): result is readonly [string, BuildingStatus] => result !== null
      )));
      timer = window.setTimeout(() => { void refresh(); }, 15000);
    };

    void refresh();
    return () => {
      mounted = false;
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, buildingIds]);

  return statuses;
}
