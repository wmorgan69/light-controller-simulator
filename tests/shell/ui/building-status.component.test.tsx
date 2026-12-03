import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { summarizeBuildingTelemetry, useBuildingStatuses } from '../../../src/shell/ui/frontend/building-status.js';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const buildingIds = [buildingId];
const connected = { mqttConnected: true, httpAvailable: true, buildingSnapshotAvailable: true };

function controller(id: string, status: string): Record<string, unknown> {
  return {
    id, floor: 1, status, lastSeen: '2026-12-02T00:00:00Z',
    rooms: [], faults: [], revision: 1
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('preserves both faulted and offline controller counts', () => {
  expect(summarizeBuildingTelemetry([
    controller('controller-1', 'Faulted'),
    controller('controller-2', 'Offline')
  ], connected)).toEqual({ kind: 'faulted', count: 1, offlineCount: 1 });
});

it('does not trust cached controller states when both transports are unavailable', () => {
  expect(summarizeBuildingTelemetry([controller('controller-1', 'Healthy')], {
    mqttConnected: false, httpAvailable: false, buildingSnapshotAvailable: false
  })).toEqual({ kind: 'unavailable' });
});

it('does not report waiting when this building has no successful current snapshot', () => {
  expect(summarizeBuildingTelemetry([], {
    mqttConnected: false, httpAvailable: true, buildingSnapshotAvailable: false
  })).toEqual({ kind: 'unavailable' });
});

it('rejects malformed or duplicate telemetry controllers', () => {
  const cases: unknown[][] = [
    [{ status: 'Healthy' }],
    [controller('controller-1', 'Unknown')],
    [controller('controller-1', 'Healthy'), controller('CONTROLLER-1', 'Healthy')]
  ];
  for (const controllers of cases)
    expect(() => summarizeBuildingTelemetry(controllers, connected)).toThrow('Building telemetry response was invalid');
});

it('recovers from a telemetry request failure on the next poll', async () => {
  vi.useFakeTimers();
  let telemetryReads = 0;
  const fetcher = vi.fn(async (input: string) => {
    const path = new URL(input, 'http://localhost').pathname;
    if (path.endsWith('/telemetry')) {
      telemetryReads++;
      return telemetryReads === 1
        ? jsonResponse(503, {})
        : jsonResponse(200, [controller('controller-1', 'Healthy')]);
    }
    return jsonResponse(200, connected);
  });
  vi.stubGlobal('fetch', fetcher);
  const { result } = renderHook(() => useBuildingStatuses(buildingIds, true));

  await vi.waitFor(() => expect(result.current[buildingId]).toEqual({ kind: 'unavailable' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  await vi.waitFor(() => expect(result.current[buildingId]).toEqual({ kind: 'healthy' }));
  expect(telemetryReads).toBe(2);
});

it('marks a status unavailable when the bounded request times out', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  const { result } = renderHook(() => useBuildingStatuses(buildingIds, true));

  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });

  expect(result.current[buildingId]).toEqual({ kind: 'unavailable' });
});

it('marks access denied without repeatedly polling that building', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => jsonResponse(403, {}));
  vi.stubGlobal('fetch', fetcher);
  const { result } = renderHook(() => useBuildingStatuses(buildingIds, true));

  await vi.waitFor(() => expect(result.current[buildingId]).toEqual({ kind: 'access-denied' }));
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });

  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('aborts in-flight status requests when the building list deactivates', async () => {
  const fetcher = vi.fn((_input: string, _init?: RequestInit) => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = renderHook(({ active }: { active: boolean }) =>
    useBuildingStatuses(buildingIds, active), { initialProps: { active: true } });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const signals = fetcher.mock.calls.map(([, init]) => init?.signal);

  rerender({ active: false });

  expect(signals.every(signal => signal?.aborted)).toBe(true);
});
