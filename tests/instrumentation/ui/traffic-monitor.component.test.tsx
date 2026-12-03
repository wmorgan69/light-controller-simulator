import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import TrafficMonitor from '../../../src/instrumentation/ui/frontend/TrafficMonitor';
import type { ControllerDto, DeviceTelemetryDto, TrafficEventDto } from '../../../src/instrumentation/ui/frontend/types';

const buildingId = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
const transport = { mqttConnected: true, httpAvailable: true, lastMqttConnectedAt: null, message: '' };
const timestamp = '2026-01-01T00:00:00.000Z';
const at = Date.parse(timestamp);

function mqtt(id: string, time: number, controllerId: string | null, activity = 'telemetry.received'): TrafficEventDto {
  return {
    id, timestamp: new Date(time).toISOString(), source: 'mqtt', controllerId,
    activity, outcome: 'received'
  };
}

function http(id: string, time: number, outcome: 'success' | 'error' | 'received'): TrafficEventDto {
  return {
    id, timestamp: new Date(time).toISOString(), source: 'http', controllerId: null,
    activity: outcome === 'error' ? 'snapshot.failed' : 'snapshot.polled', outcome
  };
}

function controller(id: string, status = 'Healthy'): ControllerDto {
  return { id, floor: 1, status, lastSeen: timestamp, rooms: [], faults: [], revision: 1 };
}

function renderMonitor(records: TrafficEventDto[] = [], options: {
  coverageStart?: number;
  observedAt?: number;
  controllers?: ControllerDto[] | null;
  controllerRequestedAt?: number | null;
  controllerStatusStale?: boolean;
  faultEvents?: DeviceTelemetryDto[] | null;
  faultRequestedAt?: number | null;
} = {}) {
  const { coverageStart = at - 60000, observedAt = at, controllers = [], controllerRequestedAt = at,
    controllerStatusStale = false, faultEvents = [], faultRequestedAt = at } = options;
  vi.stubGlobal('fetch', vi.fn(async () => ({
    status: 200, ok: true, json: async () => ({
      observedAt: new Date(observedAt).toISOString(), coverageStart: new Date(coverageStart).toISOString(), records
    })
  })));
  return render(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={faultEvents}
    faultRequestedAt={faultRequestedAt} controllers={controllers} controllerRequestedAt={controllerRequestedAt}
    controllerStatusStale={controllerStatusStale} />);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('announces traffic state changes without announcing each observation', async () => {
  renderMonitor();
  const status = screen.getByText('Connecting');
  expect(status.getAttribute('aria-live')).toBe('polite');
  await act(async () => {});
  expect(status.textContent).toBe('Live');
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  expect(status.textContent).toBe('Paused');
});

it('uses a right-closed traffic window and keeps the five-second counts accessible', async () => {
  const { container } = renderMonitor([
    mqtt('oldest', at - 60000, 'controller-1'),
    mqtt('just-inside', at - 59999, 'controller-1'),
    mqtt('latest', at, 'controller-1'),
    mqtt('outside', at - 60001, 'controller-1')
  ], { controllers: [controller('controller-1')] });
  await act(async () => {});

  const dots = [...container.querySelectorAll<HTMLElement>('.traffic-event-dot')];
  const positions = dots.map(dot => Number.parseFloat(dot.style.left));
  expect(dots).toHaveLength(2);
  expect(Math.min(...positions)).toBeGreaterThan(0);
  expect(Math.max(...positions)).toBe(100);
  expect(screen.getByText('MQTT: 0 heartbeats, 2 other messages · HTTP: 0 succeeded, 0 failed, 0 other outcomes.')).toBeTruthy();
  fireEvent.click(screen.getByText('View five-second interval counts'));
  const intervalRows = within(screen.getByRole('region', { name: 'View five-second interval counts' })).getAllByRole('row');
  expect(intervalRows).toHaveLength(13);
  expect(within(intervalRows[12]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['0', '1', '0', '0', '0', '0']);
});

it('separates MQTT heartbeats from other telemetry in accessible markers, labels and counts', async () => {
  const { container } = renderMonitor([
    mqtt('excluded-heartbeat', at - 60000, 'controller-1', 'telemetry.heartbeat'),
    mqtt('heartbeat', at, 'controller-1', 'telemetry.heartbeat'),
    mqtt('other-message', at, 'controller-1'),
    mqtt('unknown-activity', at - 1000, 'controller-1', '<custom.activity>')
  ], { controllers: [controller('controller-1')] });
  await act(async () => {});

  const heartbeat = screen.getByRole('img', { name: /Controller ID: controller-1 .* Heartbeat received/ });
  const otherMessage = screen.getByRole('img', { name: /Controller ID: controller-1 .* Other telemetry message received/ });
  expect(heartbeat.classList.contains('traffic-event-heartbeat')).toBe(true);
  expect(otherMessage.classList.contains('traffic-event-heartbeat')).toBe(false);
  expect(heartbeat.closest('[aria-hidden="true"]')).toBeNull();
  expect((heartbeat as HTMLElement).style.left).toBe((otherMessage as HTMLElement).style.left);
  expect(container.querySelectorAll('.traffic-event-heartbeat')).toHaveLength(1);
  expect(screen.getByText('MQTT: 1 heartbeat, 2 other messages · HTTP: 0 succeeded, 0 failed, 0 other outcomes.')).toBeTruthy();
  expect(within(container.querySelector('.traffic-legend') as HTMLElement).getByText('MQTT heartbeats')).toBeTruthy();
  expect(within(container.querySelector('.traffic-legend') as HTMLElement).getByText('Other MQTT messages')).toBeTruthy();

  fireEvent.click(screen.getByText('Controller status and MQTT counts'));
  const statusTable = screen.getByRole('region', { name: 'Controller status and MQTT counts' });
  expect(within(statusTable).getByRole('columnheader', { name: 'MQTT heartbeats' })).toBeTruthy();
  expect(within(statusTable).getByRole('columnheader', { name: 'Other MQTT messages' })).toBeTruthy();
  expect(within(within(statusTable).getAllByRole('row')[1]).getAllByRole('cell').map(cell => cell.textContent))
    .toEqual(['Healthy', '1', '2']);
  fireEvent.click(screen.getByText('View five-second interval counts'));
  const intervalTable = screen.getByRole('region', { name: 'View five-second interval counts' });
  expect(within(within(intervalTable).getAllByRole('row')[12]).getAllByRole('cell').map(cell => cell.textContent))
    .toEqual(['1', '2', '0', '0', '0', '0']);
  fireEvent.click(screen.getByRole('button', { name: 'MQTT' }));
  const recent = screen.getByRole('region', { name: 'Recent traffic observations' });
  expect(within(recent).getByText('Heartbeat received')).toBeTruthy();
  expect(within(recent).getByText('Other telemetry message received')).toBeTruthy();
  expect(within(recent).getByText('<custom.activity>')).toBeTruthy();
  expect(recent.querySelector('custom')).toBeNull();
});

it('aligns both MQTT marker types with their controller guide while keeping coincident markers distinct', async () => {
  const { container } = renderMonitor([
    mqtt('heartbeat', at - 1000, 'controller-1', 'telemetry.heartbeat'),
    mqtt('message', at - 1000, 'controller-1')
  ], { controllers: [controller('controller-1')] });
  render(<style>{readFileSync(join(process.cwd(), 'src', 'instrumentation', 'ui', 'frontend', 'styles.css'), 'utf8')}</style>);
  await act(async () => {});

  const heartbeat = container.querySelector<HTMLElement>('.traffic-event-heartbeat')!;
  const message = container.querySelector<HTMLElement>('.traffic-event-dot:not(.traffic-event-heartbeat)')!;
  const guide = heartbeat.parentElement!.querySelector<HTMLElement>('.traffic-timeline-guide')!;
  expect(getComputedStyle(heartbeat).top).toBe(getComputedStyle(guide).top);
  expect(getComputedStyle(message).top).toBe(getComputedStyle(guide).top);
  expect(getComputedStyle(heartbeat).color).toBe(getComputedStyle(guide).color);
  expect(getComputedStyle(message).color).toBe(getComputedStyle(guide).color);
  expect(Number.parseFloat(getComputedStyle(heartbeat).width)).toBeGreaterThan(Number.parseFloat(getComputedStyle(message).width));
  expect(Number(getComputedStyle(message).zIndex)).toBeGreaterThan(Number(getComputedStyle(heartbeat).zIndex));
});

it('keeps MQTT marker colors aligned with the transport legend across differently colored controller rows', async () => {
  const controllers = Array.from({ length: 4 }, (_, index) => controller(`controller-${index}`));
  const { container } = renderMonitor(controllers.flatMap(({ id }) => [
    mqtt(`message-${id}`, at - 1000, id),
    mqtt(`heartbeat-${id}`, at, id, 'telemetry.heartbeat')
  ]), { controllers });
  render(<style>{readFileSync(join(process.cwd(), 'src', 'instrumentation', 'ui', 'frontend', 'styles.css'), 'utf8')}</style>);
  await act(async () => {});

  const legend = container.querySelector<HTMLElement>('.traffic-legend-mqtt')!;
  const mqttColor = getComputedStyle(legend).backgroundColor;
  const rows = [...container.querySelectorAll<HTMLElement>('.traffic-timeline-row')]
    .filter(row => row.querySelector('.traffic-event-dot'));
  expect(new Set(rows.map(row => getComputedStyle(row).color)).size).toBeGreaterThan(1);
  for (const marker of container.querySelectorAll<HTMLElement>('.traffic-event-dot')) {
    expect(getComputedStyle(marker).color).toBe(mqttColor);
  }
  expect(container.querySelectorAll('.traffic-event-heartbeat')).toHaveLength(4);
});

it('collapses explanatory semantics without hiding status, incomplete-history or fault warnings', async () => {
  renderMonitor([], { coverageStart: at - 500, controllerStatusStale: true });
  await act(async () => {});

  const explanation = screen.getByText('How to read this timeline').closest('details');
  expect(explanation?.open).toBe(false);
  expect(within(explanation as HTMLElement).getByText(/age 60 seconds is excluded/)).toBeTruthy();
  expect(within(explanation as HTMLElement).getByText(/not the polling interval/)).toBeTruthy();
  expect(within(explanation as HTMLElement).getByText(/not a network packet capture/)).toBeTruthy();
  expect(screen.getByText('60-second history window').closest('details')).toBeNull();
  expect(screen.getByText('Building snapshot polling approximately every 1s').closest('details')).toBeNull();
  expect(screen.getByText(/status may be stale/).closest('details')).toBeNull();
  expect(screen.getByText('Shaded intervals have incomplete traffic history; missing observations are not presented as zero.').closest('details')).toBeNull();
  expect(screen.getByText(/Fault observations: 0.*pre-existing faults/).closest('details')).toBeNull();
});

it('keeps unavailable controller and fault history warnings outside collapsed details', async () => {
  renderMonitor([], { controllers: null, controllerRequestedAt: null, faultEvents: null, faultRequestedAt: null });
  await act(async () => {});

  expect(screen.getByText('Controller status is unavailable because no dashboard snapshot is available.').closest('details')).toBeNull();
  expect(screen.getByText('Fault event history unavailable.').closest('details')).toBeNull();
  expect(screen.getByText('How to read this timeline').closest('details')?.open).toBe(false);
});

it('shows every HTTP success and failure within a second without treating an empty second as failure', async () => {
  const { container } = renderMonitor([
    http('s1', at - 1500, 'success'),
    http('e1', at - 1500, 'error'),
    http('e2', at - 1500, 'error'),
    http('other', at - 2500, 'received'),
    http('latest', at, 'success')
  ]);
  await act(async () => {});

  const lastBin = container.querySelector(`.traffic-http-bin[data-interval-start="${at - 1000}"]`)!;
  expect(lastBin.querySelector('.traffic-http-success')).toBeTruthy();
  expect(lastBin.querySelector('.traffic-http-error')).toBeNull();
  const multiOutcomeBin = container.querySelector(`.traffic-http-bin[data-interval-start="${at - 2000}"]`)!;
  expect(multiOutcomeBin.querySelector('.traffic-http-success')).toBeTruthy();
  expect(multiOutcomeBin.querySelector('.traffic-http-error')).toBeTruthy();
  expect(container.querySelector(`.traffic-http-bin[data-interval-start="${at - 3000}"] .traffic-http-other`)).toBeTruthy();
  expect(screen.getAllByText('Other HTTP outcomes').length).toBeGreaterThan(0);
  expect(container.querySelector(`.traffic-http-bin[data-interval-start="${at - 60000}"]`)).toBeNull();
  fireEvent.click(screen.getByText('HTTP poll outcomes by one-second interval'));
  const rows = within(screen.getByRole('region', { name: 'HTTP poll outcomes by one-second interval' })).getAllByRole('row');
  expect(rows).toHaveLength(61);
  expect(within(rows[1]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['0', '0', '0']);
  expect(within(rows[59]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['1', '2', '0']);
  expect(within(rows[60]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['1', '0', '0']);
});

it('renders adjacent successful HTTP intervals without artificial gaps', async () => {
  const { container } = renderMonitor([
    http('first', at - 1500, 'success'), http('second', at - 500, 'success')
  ]);
  render(<style>{readFileSync(join(process.cwd(), 'src', 'instrumentation', 'ui', 'frontend', 'styles.css'), 'utf8')}</style>);
  await act(async () => {});

  const bins = [...container.querySelectorAll<HTMLElement>('.traffic-http-bin')].filter(bin =>
    bin.querySelector('.traffic-http-success'));
  expect(bins).toHaveLength(1);
  expect(Number.parseFloat(bins[0].style.width)).toBeCloseTo(2000 / 60000 * 100);
  expect(getComputedStyle(bins[0]).padding).toBe('0px');
});

it('keeps empty intervals and different HTTP outcomes visually distinct', async () => {
  const { container } = renderMonitor([
    http('first', at - 4500, 'success'), http('adjacent', at - 3500, 'success'),
    http('mixed-success', at - 1500, 'success'), http('mixed-error', at - 1500, 'error'),
    http('last', at - 500, 'success')
  ]);
  await act(async () => {});

  const runs = [...container.querySelectorAll<HTMLElement>('.traffic-http-bin')];
  expect(runs.map(run => run.dataset.intervalStart)).toEqual([
    String(at - 5000), String(at - 2000), String(at - 1000)
  ]);
  expect(Number.parseFloat(runs[0].style.width)).toBeCloseTo(2000 / 60000 * 100);
  expect(runs[1].querySelector('.traffic-http-error')).toBeTruthy();
  expect(runs[2].querySelector('.traffic-http-error')).toBeNull();
});

it('marks only observed transitions to occupied using a light-bulb icon', async () => {
  const presenceEvent = (id: string, age: number, present: boolean, controllerId = 'controller-1'): DeviceTelemetryDto => ({
    eventId: id, controllerId, eventType: 'state.changed', timestamp: new Date(at - age).toISOString(),
    state: {
      ...controller(controllerId),
      rooms: [{ id: 'room-1', name: 'Office', controllerId, presence: present, sensorTriggered: present, lightStrips: [] }]
    }
  });
  const { container, rerender } = renderMonitor([], { faultEvents: [
    presenceEvent('occupied-again', 4000, true),
    presenceEvent('vacant', 5000, false),
    presenceEvent('still-occupied', 6000, true),
    presenceEvent('occupied', 7000, true),
    presenceEvent('baseline', 8000, false),
    presenceEvent('unknown-baseline', 3000, true, 'controller-2')
  ] });
  await act(async () => {});

  const markers = screen.getAllByRole('img', { name: /Presence detected in Office/ });
  expect(markers).toHaveLength(2);
  expect(markers.every(marker => marker.querySelector('[data-testid="LightbulbOutlinedIcon"]'))).toBe(true);
  expect(container.querySelectorAll('.traffic-presence-marker')).toHaveLength(2);
  fireEvent.click(screen.getByText('Observed presence changes'));
  const presenceTable = screen.getByRole('region', { name: 'Observed presence changes' });
  expect(within(presenceTable).getAllByText('Office (room-1)')).toHaveLength(2);
  expect(within(presenceTable).getByText(new Date(at - 7000).toLocaleTimeString([], {
    hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3
  }))).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  rerender(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]} faultRequestedAt={at + 5000}
    controllers={[]} controllerRequestedAt={at} controllerStatusStale={false} />);
  expect(container.querySelectorAll('.traffic-presence-marker')).toHaveLength(2);
});

it('distinguishes unavailable presence history from an empty observation history', async () => {
  const { rerender } = renderMonitor([], { faultEvents: null, faultRequestedAt: null });
  await act(async () => {});
  expect(screen.getAllByText('Presence event history unavailable.')[0].closest('details')).toBeNull();
  fireEvent.click(screen.getByText('Observed presence changes'));
  expect(screen.getAllByText('Presence event history unavailable.')).toHaveLength(2);
  rerender(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]} faultRequestedAt={at}
    controllers={[]} controllerRequestedAt={at} controllerStatusStale={false} />);
  expect(screen.getByText('No occupied changes were observed in the available history.')).toBeTruthy();
});

it('uses revision to detect occupied changes when snapshots share a timestamp', async () => {
  const room = (id: string, presence: boolean) => ({
    id, name: id, controllerId: 'controller-1', presence, sensorTriggered: presence, lightStrips: []
  });
  const snapshot = (eventId: string, revision: number, rooms: ReturnType<typeof room>[]): DeviceTelemetryDto => ({
    eventId, controllerId: 'controller-1', eventType: 'state.changed', timestamp: new Date(at - 1000).toISOString(),
    state: { ...controller('controller-1'), rooms, revision }
  });
  renderMonitor([], { faultEvents: [
    snapshot('last', 3, [room('Office', true), room('Lab', true)]),
    snapshot('initial', 1, [room('Office', false), room('Lab', false)]),
    snapshot('middle', 2, [room('Office', true), room('Lab', false)])
  ] });
  await act(async () => {});

  const marker = screen.getByRole('img', { name: /Presence detected in Office \(Office\), Lab \(Lab\)/ });
  expect(marker.querySelector('[data-testid="LightbulbOutlinedIcon"]')).toBeTruthy();
  fireEvent.click(screen.getByText('Observed presence changes'));
  expect(within(screen.getByRole('region', { name: 'Observed presence changes' })).getAllByRole('row')).toHaveLength(3);
});

it.each([false, true])('does not infer presence from conflicting equal-revision snapshots (occupied first: %s)', async occupiedFirst => {
  const snapshot = (eventId: string, age: number, revision: number, presence: boolean): DeviceTelemetryDto => ({
    eventId, controllerId: 'controller-1', eventType: 'state.changed', timestamp: new Date(at - age).toISOString(),
    state: { ...controller('controller-1'), revision, rooms: [{
      id: 'office', name: 'Office', controllerId: 'controller-1', presence, sensorTriggered: presence, lightStrips: []
    }] }
  });
  const conflicting = [
    snapshot('occupied', 1000, 2, true), snapshot('vacant', 1000, 2, false)
  ];
  if (!occupiedFirst) conflicting.reverse();
  renderMonitor([], { faultEvents: [snapshot('baseline', 2000, 1, false), ...conflicting] });
  await act(async () => {});
  expect(screen.queryByRole('img', { name: /Presence detected in Office/ })).toBeNull();
});

it('keeps absolute HTTP bins mounted as the rolling window advances and freezes them when paused', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(at));
  let observedAt = at + 250;
  const fetcher = vi.fn(async () => ({
    status: 200, ok: true, json: async () => ({
      records: [http('stable', at - 49500, 'success')], observedAt: new Date(observedAt).toISOString(),
      coverageStart: new Date(at - 60000).toISOString()
    })
  }));
  vi.stubGlobal('fetch', fetcher);
  const { container } = render(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]}
    faultRequestedAt={at} controllers={[]} controllerRequestedAt={at} controllerStatusStale={false} />);
  await act(async () => {});

  const firstStart = Math.floor((observedAt - 60000) / 1000) * 1000;
  const stableStart = firstStart + 10000;
  const bin = container.querySelector<HTMLElement>(`.traffic-http-bin[data-interval-start="${stableStart}"]`);
  expect(bin).toBeTruthy();
  const initialLeft = Number.parseFloat(bin?.style.left ?? '');

  observedAt += 1000;
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(container.querySelector(`.traffic-http-bin[data-interval-start="${stableStart}"]`)).toBe(bin);
  expect(Number.parseFloat(bin?.style.left ?? '')).toBeLessThan(initialLeft);

  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  const pausedLeft = bin?.style.left;
  observedAt += 1000;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(bin?.style.left).toBe(pausedLeft);
  expect(container.contains(bin ?? null)).toBe(true);
});

it('does not animate a previous HTTP run as a different outcome', async () => {
  vi.useFakeTimers();
  let records = [
    http('first', at - 2500, 'success'), http('second', at - 1500, 'success'),
    http('third', at - 500, 'success')
  ];
  vi.stubGlobal('fetch', vi.fn(async () => ({
    status: 200, ok: true, json: async () => ({
      records, observedAt: timestamp, coverageStart: new Date(at - 60000).toISOString()
    })
  })));
  const { container } = render(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]}
    faultRequestedAt={at} controllers={[]} controllerRequestedAt={at} controllerStatusStale={false} />);
  await act(async () => {});

  const original = container.querySelector(`.traffic-http-bin[data-interval-start="${at - 3000}"]`);
  expect(original).toBeTruthy();
  records = [...records, http('late-error', at - 2500, 'error')];
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  const mixed = container.querySelector(`.traffic-http-bin[data-interval-start="${at - 3000}"]`);
  expect(mixed).not.toBe(original);
  expect(mixed?.querySelector('.traffic-http-error')).toBeTruthy();
});

it('uses wall-clock one-second bins with partial edges and counts each boundary event once', async () => {
  const observedAt = at + 250;
  const windowStart = observedAt - 60000;
  const firstBinStart = Math.floor(windowStart / 1000) * 1000;
  const { container } = renderMonitor([
    http('before-window', windowStart, 'error'),
    http('first-partial', windowStart + 200, 'success'),
    http('first-bin-boundary', firstBinStart + 1000, 'error'),
    http('latest', observedAt, 'success')
  ], { observedAt, coverageStart: windowStart + 100 });
  await act(async () => {});

  const firstBin = container.querySelector<HTMLElement>(`.traffic-http-bin[data-interval-start="${firstBinStart}"]`)!;
  expect(container.querySelectorAll('.traffic-http-bin')).toHaveLength(2);
  expect(Number.parseFloat(firstBin.style.left)).toBe(0);
  expect(Number.parseFloat(firstBin.style.width)).toBeCloseTo(750 / 60000 * 100);
  expect(firstBin.querySelector('.traffic-http-success')).toBeTruthy();
  expect(firstBin.querySelector('.traffic-http-error')).toBeTruthy();
  expect(container.querySelector(`.traffic-http-bin[data-interval-start="${firstBinStart + 1000}"]`)).toBeNull();
  expect(container.querySelector(`.traffic-http-bin[data-interval-start="${at}"] .traffic-http-success`)).toBeTruthy();

  fireEvent.click(screen.getByText('HTTP poll outcomes by one-second interval'));
  const rows = within(screen.getByRole('region', { name: 'HTTP poll outcomes by one-second interval' })).getAllByRole('row');
  expect(rows).toHaveLength(62);
  expect(within(rows[1]).getAllByRole('cell').map(cell => cell.textContent)).toEqual([
    'Incomplete; 1 observed', 'Incomplete; 1 observed', 'Incomplete; 0 observed'
  ]);
  expect(within(rows[2]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['0', '0', '0']);
  expect(within(rows[61]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['1', '0', '0']);
});

it('keeps null and unmatched MQTT controller IDs visible without assigning them to a known controller', async () => {
  const { container } = renderMonitor([
    mqtt('known', at - 1000, 'controller-1'),
    mqtt('truncated', at - 2000, 'controller'),
    mqtt('missing', at - 3000, null)
  ], { controllers: [controller('controller-1')] });
  await act(async () => {});

  expect(container.querySelectorAll('.traffic-event-dot')).toHaveLength(3);
  expect(screen.getAllByText('Unmatched controller ID: controller').length).toBeGreaterThan(0);
  expect(screen.getAllByText('Controller ID unavailable').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByText('Controller status and MQTT counts'));
  const statusTable = screen.getByRole('region', { name: 'Controller status and MQTT counts' });
  expect(within(statusTable).getAllByText('No matching controller in the dashboard snapshot; status unavailable.')).toHaveLength(2);
  expect(within(statusTable).getByText('Healthy')).toBeTruthy();
  fireEvent.click(screen.getByText('Accessible MQTT event observations'));
  const observations = screen.getByRole('region', { name: 'Accessible MQTT event observations' });
  expect(within(observations).getByText('Unmatched controller ID: controller')).toBeTruthy();
  expect(within(observations).getByText('Controller ID unavailable')).toBeTruthy();
});

it('shows only the latest ten observations and applies the selected source/outcome filter', async () => {
  const records = Array.from({ length: 15 }, (_, index) =>
    mqtt(`m${index}`, at - (14 - index) * 1000, `controller-${index}`));
  records.push(http('error-newest', at - 500, 'error'), http('error-older', at - 1500, 'error'));
  renderMonitor(records);
  await act(async () => {});

  const table = screen.getByRole('region', { name: 'Recent traffic observations' });
  let rows = within(table).getAllByRole('row');
  expect(rows).toHaveLength(11);
  expect(within(rows[1]).getByText('controller-14')).toBeTruthy();
  expect(within(rows[10]).getByText('controller-7')).toBeTruthy();
  expect(within(table).queryByText('controller-6')).toBeNull();
  expect(screen.getByText('Showing 10 of 17 observations from the last 60 seconds.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Errors' }));
  rows = within(table).getAllByRole('row');
  expect(rows).toHaveLength(3);
  expect(screen.getByText('Showing 2 of 17 observations from the last 60 seconds.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'All' }));
  expect(within(table).getAllByRole('row')).toHaveLength(11);
});

it.each([255, 256])('does not match a potentially truncated %i-unit controller ID to a short real ID', async length => {
  const ambiguousId = `${'x'.repeat(length - 3)}...`;
  const { container } = renderMonitor([mqtt('possibly-truncated', at - 1000, ambiguousId)], {
    controllers: [controller(ambiguousId)]
  });
  await act(async () => {});

  const ambiguousRow = [...container.querySelectorAll<HTMLElement>('.traffic-timeline-row')]
    .find(row => row.querySelector('.traffic-timeline-label')?.textContent?.startsWith('Potentially truncated controller ID:'));
  expect(ambiguousRow).toBeTruthy();
  expect(ambiguousRow?.querySelector('.traffic-controller-status')?.textContent)
    .toBe('Cannot link a status because this identifier may be truncated.');
  expect(container.querySelectorAll('.traffic-event-dot')).toHaveLength(1);
});

it('shades incomplete seconds and reports known outcomes without representing missing history as zero', async () => {
  const { container } = renderMonitor([
    http('known', at, 'error'),
    mqtt('known-mqtt', at - 60000, 'controller-1')
  ], { coverageStart: at - 500 });
  await act(async () => {});

  expect(container.querySelectorAll('.traffic-timeline-incomplete').length).toBeGreaterThan(0);
  expect(screen.getByText('Shaded intervals have incomplete traffic history; missing observations are not presented as zero.')).toBeTruthy();
  fireEvent.click(screen.getByText('HTTP poll outcomes by one-second interval'));
  const rows = within(screen.getByRole('region', { name: 'HTTP poll outcomes by one-second interval' })).getAllByRole('row');
  expect(within(rows[60]).getAllByRole('cell').map(cell => cell.textContent)).toEqual([
    'Incomplete; 0 observed', 'Incomplete; 1 observed', 'Incomplete; 0 observed'
  ]);
});

it('keeps partial five-second edge intervals and assigns exact boundaries only once', async () => {
  const observedAt = at + 1000;
  const windowStart = observedAt - 60000;
  const firstFiveSecondStart = Math.floor(windowStart / 5000) * 5000;
  renderMonitor([
    mqtt('first-partial', windowStart + 1, 'controller-1'),
    mqtt('five-second-boundary', firstFiveSecondStart + 5000, 'controller-1'),
    http('latest', observedAt, 'success')
  ], { observedAt, coverageStart: firstFiveSecondStart });
  await act(async () => {});

  fireEvent.click(screen.getByText('View five-second interval counts'));
  const rows = within(screen.getByRole('region', { name: 'View five-second interval counts' })).getAllByRole('row');
  expect(rows).toHaveLength(14);
  expect(within(rows[1]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['0', '2', '0', '0', '0', '0']);
  expect(within(rows[2]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['0', '0', '0', '0', '0', '0']);
  expect(within(rows[13]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['0', '0', '1', '0', '0', '0']);
});

it('freezes dashboard controller status and retains the selected filter while paused', async () => {
  vi.useFakeTimers();
  const records = [http('failed', at - 1000, 'error'), http('ok', at - 2000, 'success')];
  const fetcher = vi.fn(async () => ({
    status: 200, ok: true, json: async () => ({
      records, observedAt: timestamp, coverageStart: new Date(at - 60000).toISOString()
    })
  }));
  vi.stubGlobal('fetch', fetcher);
  const initial = {
    buildingId, transport, faultEvents: [] as DeviceTelemetryDto[], faultRequestedAt: at,
    controllers: [controller('controller-1', 'Healthy')], controllerRequestedAt: at, controllerStatusStale: false
  };
  const { rerender } = render(<TrafficMonitor {...initial} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Errors' }));
  expect(screen.getByRole('button', { name: 'Errors' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

  rerender(<TrafficMonitor {...initial} transport={null} controllers={[controller('controller-1', 'Faulted')]}
    controllerRequestedAt={at + 5000} controllerStatusStale={true} />);
  expect(screen.getAllByText('Healthy').length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: 'Errors' }).getAttribute('aria-pressed')).toBe('true');
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fetcher).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  await act(async () => {});
  expect(screen.getAllByText('Last observed: Faulted').length).toBeGreaterThan(0);
  expect(screen.getByRole('button', { name: 'Errors' }).getAttribute('aria-pressed')).toBe('true');
  expect(within(screen.getByRole('region', { name: 'Recent traffic observations' })).getByText('Error')).toBeTruthy();
});

it('marks distinct first fault observations with failure icons and freezes them when paused', async () => {
  vi.useFakeTimers();
  const faultEvent = (id: string, age: number, ids: string[]): DeviceTelemetryDto => ({
    eventId: id, controllerId: 'controller-1', eventType: 'fault.changed',
    timestamp: new Date(at - age).toISOString(),
    state: {
      id: 'controller-1', floor: 1, status: 'Faulted', lastSeen: timestamp, rooms: [], revision: 1,
      faults: ids.map(faultId => ({ id: faultId, scope: 'sensor', targetId: 'sensor', description: 'fault' }))
    }
  });
  const faults = [
    faultEvent('old', 70000, ['existing']),
    faultEvent('first', 9000, ['existing', 'new-one', 'new-three']),
    faultEvent('duplicate', 8000, ['existing', 'new-one', 'new-three']),
    faultEvent('second', 4000, ['existing', 'new-one', 'new-three', 'new-two'])
  ];
  const { rerender, container } = renderMonitor([], { faultEvents: faults });
  await act(async () => {});
  expect(screen.getByText(/Fault observations: 3\./).closest('details')).toBeNull();
  expect(container.querySelectorAll('.traffic-fault-marker')).toHaveLength(2);
  expect(container.querySelectorAll('.traffic-fault-marker [data-testid="CancelOutlinedIcon"]')).toHaveLength(2);
  expect(screen.getByRole('img', { name: /Faults new-one, new-three first observed/ })).toBeTruthy();
  fireEvent.click(screen.getByText('How to read this timeline'));
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  rerender(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]} faultRequestedAt={at + 5000}
    controllers={[]} controllerRequestedAt={at} controllerStatusStale={false} />);
  expect(screen.getByText(/Fault observations: 3\./).closest('details')).toBeNull();
  expect(screen.getByText(new RegExp(`Fault history requested at ${new Date(at).toLocaleTimeString()}`))).toBeTruthy();
});

it('clusters nearby fault icons while preserving each observation time in the label', async () => {
  const faultEvent = (id: string, age: number): DeviceTelemetryDto => ({
    eventId: id, controllerId: 'controller-1', eventType: 'fault.changed',
    timestamp: new Date(at - age).toISOString(),
    state: { ...controller('controller-1'), faults: [{ id, scope: 'sensor', targetId: 'sensor', description: 'fault' }] }
  });
  const { container } = renderMonitor([], { faultEvents: [faultEvent('first', 5000), faultEvent('second', 4500)] });
  await act(async () => {});
  expect(container.querySelectorAll('.traffic-fault-marker')).toHaveLength(1);
  const marker = container.querySelector('.traffic-fault-marker');
  expect(marker?.getAttribute('aria-label')).toContain('Fault first first observed');
  expect(marker?.getAttribute('aria-label')).toContain('Fault second first observed');
  fireEvent.click(screen.getByText('Fault first-observation details'));
  const table = screen.getByRole('region', { name: 'Fault first-observation details' });
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  expect(within(table).getByText(new Date(at - 4500).toLocaleTimeString([], {
    hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3
  }))).toBeTruthy();
});

it('retries malformed traffic independently without losing the dashboard snapshot', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn()
    .mockResolvedValueOnce({ status: 200, ok: true, json: async () => [{ source: 'mqtt' }] })
    .mockResolvedValue({ status: 200, ok: true, json: async () => ({
      records: [], observedAt: timestamp, coverageStart: timestamp
    }) });
  vi.stubGlobal('fetch', fetcher);
  render(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]} faultRequestedAt={at}
    controllers={[controller('controller-1')]} controllerRequestedAt={at} controllerStatusStale={false} />);
  await act(async () => {});
  expect(screen.getByRole('alert').textContent).toContain('Traffic observations unavailable');
  expect(screen.getByText('MQTT connected')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('No matching available traffic observations in the last 60 seconds.')).toBeTruthy();
  expect(screen.getAllByText('Healthy').length).toBeGreaterThan(0);
});

it('aborts a stalled request, reports the error, and retries after the deadline', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const fetcher = vi.fn()
    .mockImplementationOnce((_url: string, options: RequestInit) => {
      signal = options.signal ?? undefined;
      return new Promise(() => {});
    })
    .mockResolvedValue({ status: 200, ok: true, json: async () => ({
      records: [], observedAt: timestamp, coverageStart: timestamp
    }) });
  vi.stubGlobal('fetch', fetcher);
  render(<TrafficMonitor buildingId={buildingId} transport={transport} faultEvents={[]} faultRequestedAt={at}
    controllers={[]} controllerRequestedAt={at} controllerStatusStale={false} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(signal?.aborted).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('Retrying automatically');
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  expect(screen.getByRole('alert').textContent).toContain('Resume to retry');
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  await act(async () => {});
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});
