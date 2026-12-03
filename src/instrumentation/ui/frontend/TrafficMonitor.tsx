import { useEffect, useState } from 'react';
import { Paper } from '@mui/material';
import SensorsIcon from '@mui/icons-material/Sensors';
import CloudOutlinedIcon from '@mui/icons-material/CloudOutlined';
import PauseIcon from '@mui/icons-material/Pause';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import CancelOutlinedIcon from '@mui/icons-material/CancelOutlined';
import LightbulbOutlinedIcon from '@mui/icons-material/LightbulbOutlined';
import type { ReactElement } from 'react';
import { apiPath } from './api-path.js';
import { fetchWithAuthentication } from './auth-session.js';
import { controllerStatusLabel, localize as t } from './localization.en.js';
import type { ControllerDto, DeviceTelemetryDto, TrafficEventDto, TransportStatusDto } from './types.js';

type TrafficState =
  | { kind: 'waiting' }
  | { kind: 'ready'; events: TrafficEventDto[]; observedAt: number; coverageStart: number }
  | { kind: 'error' };
type TrafficFilter = 'all' | 'mqtt' | 'http' | 'error';

interface ControllerSnapshot {
  controllers: ControllerDto[];
  requestedAt: number;
  stale: boolean;
}

interface FaultObservation {
  controllerId: string;
  faultId: string;
  observedAt: number;
  ambiguousControllerId: boolean;
}

interface PresenceObservation {
  controllerId: string;
  eventId: string;
  rooms: string[];
  observedAt: number;
}

interface TimelineController {
  id: string | null;
  ambiguousId: boolean;
  events: TrafficEventDto[];
  faults: FaultObservation[];
  presences: PresenceObservation[];
  status: string;
}

interface HttpRun {
  start: number;
  end: number;
  visibleStart: number;
  visibleEnd: number;
  success: boolean;
  error: boolean;
  other: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTrafficEvent(value: unknown): value is TrafficEventDto {
  return isRecord(value) && typeof value.id === 'string' &&
    typeof value.timestamp === 'string' && Number.isFinite(Date.parse(value.timestamp)) &&
    (value.source === 'mqtt' || value.source === 'http') &&
    (value.controllerId === null || typeof value.controllerId === 'string') &&
    typeof value.activity === 'string' &&
    (value.outcome === 'received' || value.outcome === 'success' || value.outcome === 'error');
}

function formatTime(value: number, options?: Intl.DateTimeFormatOptions): string {
  return new Date(value).toLocaleTimeString([], options);
}

function isMqttHeartbeat(event: TrafficEventDto): boolean {
  return event.source === 'mqtt' && event.activity === 'telemetry.heartbeat';
}

function faultKey(controllerId: string, faultId: string): string {
  return JSON.stringify([controllerId, faultId]);
}

function isPossiblyTruncatedControllerId(id: string): boolean {
  return (id.length === 255 || id.length === 256) && id.endsWith('...');
}

function controllerRowKey(id: string | null, ambiguousId = false): string {
  return id === null ? 'unknown' : `${ambiguousId ? 'ambiguous' : 'id'}:${id}`;
}

function rightClosedIntervalIndex(timestamp: number, firstStart: number, interval: number, count: number): number {
  return Math.min(count - 1, Math.max(0, Math.ceil((timestamp - firstStart) / interval) - 1));
}

function groupNearbyObservations<T extends { observedAt: number }>(observations: T[]): [number, T[]][] {
  // At the minimum timeline width, 1.5 seconds spans at least one 1rem icon.
  const markerClusterWindowMs = 1500;
  const groups: [number, T[]][] = [];
  for (const observation of [...observations].sort((left, right) => left.observedAt - right.observedAt)) {
    const last = groups[groups.length - 1];
    if (last && observation.observedAt - last[0] <= markerClusterWindowMs) last[1].push(observation);
    else groups.push([observation.observedAt, [observation]]);
  }
  return groups;
}

function formatObservationTime(value: number, precise: boolean): string {
  return formatTime(value, precise
    ? { hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 }
    : undefined);
}

export default function TrafficMonitor({ buildingId, transport, faultEvents, faultRequestedAt,
  controllers, controllerRequestedAt, controllerStatusStale }: {
  buildingId: string;
  transport: TransportStatusDto | null;
  faultEvents: DeviceTelemetryDto[] | null;
  faultRequestedAt: number | null;
  controllers: ControllerDto[] | null;
  controllerRequestedAt: number | null;
  controllerStatusStale: boolean;
}): ReactElement {
  const [state, setState] = useState<TrafficState>({ kind: 'waiting' });
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState<TrafficFilter>('all');
  const [faultHistory, setFaultHistory] = useState<{ events: DeviceTelemetryDto[]; requestedAt: number } | null>(null);
  const [controllerHistory, setControllerHistory] = useState<ControllerSnapshot | null>(null);

  useEffect(() => {
    if (!paused) setFaultHistory(faultEvents !== null && faultRequestedAt !== null
      ? { events: faultEvents, requestedAt: faultRequestedAt } : null);
  }, [faultEvents, faultRequestedAt, paused]);

  useEffect(() => {
    if (paused) return;
    setControllerHistory(controllers !== null && controllerRequestedAt !== null
      ? { controllers, requestedAt: controllerRequestedAt, stale: controllerStatusStale }
      : null);
  }, [controllers, controllerRequestedAt, controllerStatusStale, paused]);

  useEffect(() => {
    if (paused) return;
    let active = true;
    let next: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let abort: AbortController | undefined;

    async function refresh(): Promise<void> {
      abort = new AbortController();
      const current = abort;
      try {
        const request = async (): Promise<Extract<TrafficState, { kind: 'ready' }>> => {
          const response = await fetchWithAuthentication(apiPath('/api/traffic', buildingId), { signal: current.signal });
          if (!response.ok) throw new Error('Traffic request failed');
          const data: unknown = await response.json();
          if (!isRecord(data) || typeof data.observedAt !== 'string' || typeof data.coverageStart !== 'string' ||
              !Number.isFinite(Date.parse(data.observedAt)) || !Number.isFinite(Date.parse(data.coverageStart)) ||
              !Array.isArray(data.records) || !data.records.every(isTrafficEvent))
            throw new Error('Invalid traffic response');
          return {
            kind: 'ready',
            events: data.records,
            observedAt: Date.parse(data.observedAt),
            coverageStart: Date.parse(data.coverageStart)
          };
        };
        const timeout = new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            current.abort();
            reject(new Error('Traffic request timed out'));
          }, 5000);
        });
        const snapshot = await Promise.race([request(), timeout]);
        if (active) setState(snapshot);
      } catch {
        if (active) setState({ kind: 'error' });
      } finally {
        if (deadline !== undefined) clearTimeout(deadline);
        current.abort();
        if (active) next = setTimeout(() => { void refresh(); }, 1000);
      }
    }

    void refresh();
    return () => {
      active = false;
      if (next !== undefined) clearTimeout(next);
      if (deadline !== undefined) clearTimeout(deadline);
      abort?.abort();
    };
  }, [buildingId, paused]);

  const events = state.kind === 'ready'
    ? state.events.filter(event => {
      const occurredAt = Date.parse(event.timestamp);
      return occurredAt > state.observedAt - 60000 && occurredAt <= state.observedAt;
    }).sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
    : [];
  const windowStart = state.kind === 'ready' ? state.observedAt - 60000 : 0;
  const firstHttpBinStart = Math.floor(windowStart / 1000) * 1000;
  const httpBinCount = state.kind === 'ready'
    ? Math.max(1, Math.ceil((state.observedAt - firstHttpBinStart) / 1000))
    : 60;
  const httpBins = Array.from({ length: httpBinCount }, (_, index) => {
    const start = firstHttpBinStart + index * 1000;
    const end = Math.min(start + 1000, state.kind === 'ready' ? state.observedAt : start);
    const visibleStart = Math.max(start, windowStart);
    return {
      start, end, visibleStart, visibleEnd: end, success: 0, error: 0, other: 0,
      complete: state.kind === 'ready' && state.coverageStart <= visibleStart
    };
  });
  const firstFiveSecondStart = Math.floor(windowStart / 5000) * 5000;
  const fiveSecondCount = state.kind === 'ready'
    ? Math.max(1, Math.ceil((state.observedAt - firstFiveSecondStart) / 5000))
    : 12;
  const fiveSecondBins = Array.from({ length: fiveSecondCount }, (_, index) => {
    const start = firstFiveSecondStart + index * 5000;
    const visibleStart = Math.max(start, windowStart);
    const visibleEnd = state.kind === 'ready' ? Math.min(start + 5000, state.observedAt) : start;
    return {
      start, visibleStart, visibleEnd, mqtt: 0, heartbeats: 0, httpSuccess: 0, httpError: 0, httpOther: 0, faults: 0,
      complete: state.kind === 'ready' && state.coverageStart <= visibleStart
    };
  });
  if (state.kind === 'ready') {
    for (const event of events) {
      const occurredAt = Date.parse(event.timestamp);
      const httpIndex = rightClosedIntervalIndex(occurredAt, firstHttpBinStart, 1000, httpBins.length);
      const intervalIndex = rightClosedIntervalIndex(occurredAt, firstFiveSecondStart, 5000, fiveSecondBins.length);
      if (event.source === 'mqtt') {
        if (isMqttHeartbeat(event)) fiveSecondBins[intervalIndex].heartbeats++;
        else fiveSecondBins[intervalIndex].mqtt++;
      } else {
        const second = httpBins[httpIndex];
        const interval = fiveSecondBins[intervalIndex];
        if (event.outcome === 'success') {
          second.success++;
          interval.httpSuccess++;
        } else if (event.outcome === 'error') {
          second.error++;
          interval.httpError++;
        } else {
          second.other++;
          interval.httpOther++;
        }
      }
    }
  }

  const httpRuns: HttpRun[] = [];
  for (const bin of httpBins) {
    const success = bin.success > 0;
    const error = bin.error > 0;
    const other = bin.other > 0;
    if (!success && !error && !other) continue;
    const previous = httpRuns[httpRuns.length - 1];
    if (previous && previous.end === bin.start && previous.success === success &&
        previous.error === error && previous.other === other) {
      previous.end = bin.start + 1000;
      previous.visibleEnd = bin.visibleEnd;
    } else {
      httpRuns.push({
        start: bin.start, end: bin.start + 1000, visibleStart: bin.visibleStart,
        visibleEnd: bin.visibleEnd, success, error, other
      });
    }
  }

  const firstFaultObservations = new Map<string, FaultObservation>();
  if (state.kind === 'ready' && faultHistory) {
    for (const event of faultHistory.events) {
      const observedAt = Date.parse(event.timestamp);
      if (!Number.isFinite(observedAt) || observedAt > state.observedAt) continue;
      for (const fault of event.state.faults) {
        const key = faultKey(event.controllerId, fault.id);
        const previous = firstFaultObservations.get(key);
        if (previous === undefined || observedAt < previous.observedAt) {
          firstFaultObservations.set(key, {
            controllerId: event.controllerId,
            faultId: fault.id,
            observedAt,
            ambiguousControllerId: isPossiblyTruncatedControllerId(event.controllerId)
          });
        }
      }
    }
  }
  const visibleFaults = [...firstFaultObservations.values()]
    .filter(fault => fault.observedAt >= windowStart && state.kind === 'ready' && fault.observedAt <= state.observedAt)
    .sort((left, right) => left.observedAt - right.observedAt);
  if (state.kind === 'ready') {
    for (const fault of visibleFaults) {
      const index = rightClosedIntervalIndex(fault.observedAt, firstFiveSecondStart, 5000, fiveSecondBins.length);
      fiveSecondBins[index].faults++;
    }
  }

  const visiblePresences: PresenceObservation[] = [];
  if (state.kind === 'ready' && faultHistory) {
    const previousRooms = new Map<string, Map<string, boolean | null>>();
    const history = faultHistory.events
      .filter(event => Number.isFinite(Date.parse(event.timestamp)) && Date.parse(event.timestamp) <= state.observedAt)
      .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
        left.state.revision - right.state.revision);
    const snapshots = new Map<string, DeviceTelemetryDto[]>();
    for (const event of history) {
      if (isPossiblyTruncatedControllerId(event.controllerId)) continue;
      const key = JSON.stringify([event.controllerId, Date.parse(event.timestamp), event.state.revision]);
      const group = snapshots.get(key) ?? [];
      group.push(event);
      snapshots.set(key, group);
    }
    for (const group of snapshots.values()) {
      const event = group[0];
      const observedAt = Date.parse(event.timestamp);
      const previous = previousRooms.get(event.controllerId);
      const roomSnapshots = group.map(item => new Map(item.state.rooms.map(room => [room.id, room])));
      const currentRooms = event.state.rooms.map(room => ({
        ...room,
        observedPresence: roomSnapshots.every(snapshot => snapshot.get(room.id)?.presence === room.presence)
          ? room.presence : null
      }));
      const rooms = currentRooms.filter(room => room.observedPresence === true && previous?.get(room.id) === false);
      if (rooms.length && observedAt > windowStart) {
        visiblePresences.push({
          controllerId: event.controllerId, eventId: event.eventId, observedAt,
          rooms: rooms.map(room => t('trafficPresenceRoom', { name: room.name, id: room.id }))
        });
      }
      previousRooms.set(event.controllerId, new Map(currentRooms.map(room => [room.id, room.observedPresence])));
    }
  }

  const snapshotControllers = new Map((controllerHistory?.controllers ?? []).map(controller => [controller.id, controller]));
  const timelineRows = new Map<string, TimelineController>();
  const getRow = (id: string | null, ambiguousId = false): TimelineController => {
    const key = controllerRowKey(id, ambiguousId);
    let row = timelineRows.get(key);
    if (!row) {
      const snapshot = id === null || ambiguousId ? undefined : snapshotControllers.get(id);
      let status: string;
      if (!controllerHistory) status = t('trafficControllerStatusUnavailable');
      else if (ambiguousId) status = t('trafficControllerStatusAmbiguous');
      else if (!snapshot) status = t('trafficControllerStatusUnmatched');
      else {
        const label = controllerStatusLabel(snapshot.status).trim() || t('trafficControllerStatusUnavailable');
        status = controllerHistory.stale ? t('lastObservedStatus', { status: label }) : label;
      }
      row = { id, ambiguousId, events: [], faults: [], presences: [], status };
      timelineRows.set(key, row);
    }
    return row;
  };
  for (const controller of controllerHistory?.controllers ?? []) getRow(controller.id);
  for (const event of events) {
    if (event.source === 'mqtt') {
      const ambiguousId = event.controllerId !== null && isPossiblyTruncatedControllerId(event.controllerId);
      getRow(event.controllerId, ambiguousId).events.push(event);
    }
  }
  for (const fault of visibleFaults) getRow(fault.controllerId, fault.ambiguousControllerId).faults.push(fault);
  for (const presence of visiblePresences) getRow(presence.controllerId).presences.push(presence);
  const rows = [...timelineRows.values()];
  const visible = events.filter(event => filter === 'all' || (filter === 'error' ? event.outcome === 'error' : event.source === filter))
    .slice(0, 10);
  const heartbeatCount = events.filter(isMqttHeartbeat).length;
  const mqttCount = events.filter(event => event.source === 'mqtt' && !isMqttHeartbeat(event)).length;
  const httpSuccessCount = events.filter(event => event.source === 'http' && event.outcome === 'success').length;
  const httpErrorCount = events.filter(event => event.source === 'http' && event.outcome === 'error').length;
  const httpOtherCount = events.filter(event => event.source === 'http' && event.outcome === 'received').length;

  return <Paper component="section" elevation={0} className="panel traffic-panel" aria-labelledby="trafficTitle">
    <div className="traffic-heading">
      <div><p className="eyebrow">{t('trafficEyebrow')}</p><h2 id="trafficTitle">{t('trafficTitle')}</h2></div>
      <div className="traffic-controls">
        <span aria-live="polite" className={`traffic-live${paused || state.kind !== 'ready' ? ' is-unavailable' : ''}`}>{t(paused ? 'trafficPaused' : state.kind === 'error' ? 'trafficUnavailable' : state.kind === 'waiting' ? 'trafficConnecting' : 'trafficLive')}</span>
        <button type="button" onClick={() => setPaused(!paused)}>{paused ? <PlayArrowIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}{t(paused ? 'trafficResume' : 'trafficPause')}</button>
        <span>{t('trafficWindow')}</span>
      </div>
    </div>
    <div className="traffic-transports">
      <div className={`traffic-transport${transport?.mqttConnected ? ' is-connected' : ''}`}><span className="traffic-transport-icon" aria-hidden="true"><SensorsIcon /></span><div><strong>{t(!transport ? 'trafficMqttUnknown' : transport.mqttConnected ? 'trafficMqttConnected' : 'trafficMqttUnavailable')}</strong><span>{t('trafficMqttDescription')}</span></div></div>
      <div className={`traffic-transport traffic-transport-http${transport?.httpAvailable ? ' is-connected' : ''}`}><span className="traffic-transport-icon" aria-hidden="true"><CloudOutlinedIcon /></span><div><strong>{t(!transport ? 'trafficHttpUnknown' : transport.httpAvailable ? 'trafficHttpAvailable' : 'trafficHttpUnavailable')}</strong><span>{t('trafficHttpDescription')}</span></div></div>
    </div>
    {state.kind === 'waiting' ? <p>{t('trafficWaiting')}</p> : state.kind === 'error' ? <p role="alert">{t(paused ? 'trafficErrorPaused' : 'trafficError')}</p> : <>
      <p className="traffic-chart-summary">{t('trafficSnapshotTime', { time: formatTime(state.observedAt) })}</p>
      <div className="traffic-chart-heading"><h3>{t('trafficChartTitle')}</h3></div>
      <p className="traffic-chart-summary">{t('trafficTimelineSummary', {
        heartbeats: t('trafficHeartbeatCount', { count: heartbeatCount }),
        mqtt: t('trafficMqttMessageCount', { count: mqttCount }),
        httpSuccess: httpSuccessCount, httpError: httpErrorCount, httpOther: httpOtherCount
      })}</p>
      {(controllerHistory === null || controllerHistory.stale) && <p className="traffic-chart-summary">{controllerHistory === null
        ? t('trafficControllerSnapshotUnavailable') : t('trafficControllerSnapshotLastObserved', {
          time: formatTime(controllerHistory.requestedAt)
        })}</p>}
      <p className="traffic-chart-summary">{faultHistory === null ? t('trafficFaultsUnavailable')
        : t('trafficFaultNotice', { count: visibleFaults.length })}</p>
      <p className="traffic-chart-summary">{t(faultHistory === null ? 'trafficPresenceUnavailable' : 'trafficPresenceNotice')}</p>
      {httpBins.some(bin => !bin.complete) && <p className="traffic-chart-summary">{t('trafficIncomplete')}</p>}
      <details className="traffic-reading-details"><summary>{t('trafficReadingDetails')}</summary>
        <p className="traffic-description">{t('trafficDescription')}</p>
        <p className="traffic-chart-summary">{t('trafficMqttMarkerSemantics')}</p>
        <p className="traffic-chart-summary">{t('trafficTimelineGuideNote')}</p>
        <p className="traffic-chart-summary">{t('trafficIntervalSemantics')}</p>
        {controllerHistory !== null && !controllerHistory.stale && <p className="traffic-chart-summary">{t('trafficControllerSnapshotTime', {
          time: formatTime(controllerHistory.requestedAt)
        })}</p>}
        {faultHistory !== null && <p className="traffic-chart-summary">{t('trafficFaultSummary', {
          count: visibleFaults.length, time: formatTime(faultHistory.requestedAt)
        })}</p>}
      </details>
      <p className="traffic-scroll-hint">{t('trafficTimelineScrollHint')}</p>
      <div className="traffic-timeline-scroll" role="region" aria-label={t('trafficTimelineRegion')} tabIndex={0}>
        <div className={`traffic-timeline${paused ? ' is-paused' : ''}`}>
          <div className="traffic-axis">
            <span>{t('trafficMinuteAgo')}</span><span>{t('trafficSecondsAgo', { seconds: 50 })}</span>
            <span>{t('trafficSecondsAgo', { seconds: 40 })}</span><span>{t('trafficSecondsAgo', { seconds: 30 })}</span>
            <span>{t('trafficSecondsAgo', { seconds: 20 })}</span><span>{t('trafficSecondsAgo', { seconds: 10 })}</span>
            <span>{t('trafficNow')}</span>
          </div>
          <div className="traffic-timeline-row">
            <span className="traffic-timeline-label">{t('trafficHttpTimelineLabel')}</span>
            <div className="traffic-timeline-track" aria-hidden="true">
              <span className="traffic-timeline-guide" aria-hidden="true" />
              {httpBins.filter(bin => !bin.complete).map(bin => <span className="traffic-timeline-incomplete" key={bin.start}
                style={{
                  left: `${((bin.visibleStart - windowStart) / 60000) * 100}%`,
                  width: `${((bin.visibleEnd - bin.visibleStart) / 60000) * 100}%`
                }} />)}
              {httpRuns.map(run => <span className="traffic-http-bin"
                key={`${run.start}-${Number(run.success)}${Number(run.error)}${Number(run.other)}`}
                data-interval-start={run.start}
                style={{
                  left: `${((run.visibleStart - windowStart) / 60000) * 100}%`,
                  width: `${((run.visibleEnd - run.visibleStart) / 60000) * 100}%`
                }}>
                {run.success && <span className="traffic-http-success" />}
                {run.error && <span className="traffic-http-error" />}
                {run.other && <span className="traffic-http-other" />}
              </span>)}
            </div>
          </div>
          {rows.map(row => {
            const label = row.id === null
              ? t('trafficUnknownController')
              : row.ambiguousId
                ? t('trafficPotentiallyTruncatedController', { id: row.id })
              : snapshotControllers.has(row.id)
                ? t('controllerId', { id: row.id })
                : t('trafficUnmatchedController', { id: row.id });
            return <div className="traffic-timeline-row" key={controllerRowKey(row.id, row.ambiguousId)}>
              <span className="traffic-timeline-label">{label}<small className="traffic-controller-status">{row.status}</small></span>
              <div className="traffic-timeline-track">
                <span className="traffic-timeline-guide" />
                {httpBins.filter(bin => !bin.complete).map(bin => <span className="traffic-timeline-incomplete" key={bin.start}
                  style={{
                    left: `${((bin.visibleStart - windowStart) / 60000) * 100}%`,
                    width: `${((bin.visibleEnd - bin.visibleStart) / 60000) * 100}%`
                  }} />)}
                {row.events.map(event => {
                  const description = t('trafficEventDotTitle', {
                    controller: label, time: formatTime(Date.parse(event.timestamp)),
                    activity: trafficActivityLabel(event.activity)
                  });
                  return <span className={`traffic-event-dot${isMqttHeartbeat(event) ? ' traffic-event-heartbeat' : ''}`}
                    key={event.id} role="img" aria-label={description} title={description}
                    style={{ left: `${((Date.parse(event.timestamp) - windowStart) / 60000) * 100}%` }} />;
                })}
                {groupNearbyObservations(row.faults).map(([time, faults]) => {
                  const sameTime = faults.every(fault => fault.observedAt === time);
                  const label = faults.length === 1
                    ? t('trafficFaultMarkerTitle', { id: faults[0].faultId, time: formatTime(time) })
                    : sameTime
                      ? t('trafficFaultMarkersTitle', { ids: faults.map(fault => fault.faultId).join(', '), time: formatTime(time) })
                      : faults.map(fault => t('trafficFaultMarkerTitle', {
                        id: fault.faultId, time: formatObservationTime(fault.observedAt, true)
                      })).join('; ');
                  return <span className="traffic-fault-marker" key={time} role="img" aria-label={label} title={label}
                    style={{ left: `${((time - windowStart) / 60000) * 100}%` }}><CancelOutlinedIcon aria-hidden="true" /></span>;
                })}
                {groupNearbyObservations(row.presences).map(([time, presences]) => {
                  const sameTime = presences.every(presence => presence.observedAt === time);
                  const label = sameTime
                    ? t('trafficPresenceMarkerTitle', {
                      rooms: presences.flatMap(presence => presence.rooms).join(', '), time: formatTime(time)
                    })
                    : presences.map(presence => t('trafficPresenceMarkerTitle', {
                      rooms: presence.rooms.join(', '), time: formatObservationTime(presence.observedAt, true)
                    })).join('; ');
                  return <span className="traffic-presence-marker" key={time} role="img" aria-label={label} title={label}
                    style={{ left: `${((time - windowStart) / 60000) * 100}%` }}><LightbulbOutlinedIcon aria-hidden="true" /></span>;
                })}
              </div>
            </div>;
          })}
        </div>
      </div>
      <details className="traffic-controller-details"><summary>{t('trafficControllerDetails')}</summary>
        <div className="traffic-table-wrap" role="region" aria-label={t('trafficControllerDetails')} tabIndex={0}>
          <table className="traffic-table"><thead><tr>
            <th scope="col">{t('trafficTarget')}</th><th scope="col">{t('trafficControllerStatus')}</th>
            <th scope="col">{t('trafficMqttHeartbeats')}</th><th scope="col">{t('trafficMqttMessages')}</th>
          </tr></thead><tbody>{rows.map(row => <tr key={controllerRowKey(row.id, row.ambiguousId)}>
            <th scope="row">{row.id === null ? t('trafficUnknownController') : row.ambiguousId
              ? t('trafficPotentiallyTruncatedController', { id: row.id }) : snapshotControllers.has(row.id)
              ? t('controllerId', { id: row.id }) : t('trafficUnmatchedController', { id: row.id })}</th>
            <td>{row.status}</td><td>{row.events.filter(isMqttHeartbeat).length}</td>
            <td>{row.events.filter(event => !isMqttHeartbeat(event)).length}</td>
          </tr>)}</tbody></table>
        </div>
        <details><summary>{t('trafficMqttObservationDetails')}</summary>
          <div className="traffic-table-wrap" role="region" aria-label={t('trafficMqttObservationDetails')} tabIndex={0}>
            <table className="traffic-table"><thead><tr>
              <th scope="col">{t('trafficTime')}</th><th scope="col">{t('trafficTarget')}</th><th scope="col">{t('trafficActivity')}</th>
            </tr></thead><tbody>{events.filter(event => event.source === 'mqtt').map(event => <tr key={event.id}>
              <td><time dateTime={event.timestamp}>{formatTime(Date.parse(event.timestamp))}</time></td>
              <td>{event.controllerId === null ? t('trafficUnknownController')
                : isPossiblyTruncatedControllerId(event.controllerId)
                  ? t('trafficPotentiallyTruncatedController', { id: event.controllerId })
                  : snapshotControllers.has(event.controllerId)
                    ? t('controllerId', { id: event.controllerId })
                    : t('trafficUnmatchedController', { id: event.controllerId })}</td>
              <td>{trafficActivityLabel(event.activity)}</td>
            </tr>)}</tbody></table>
          </div>
        </details>
      </details>
      <details className="traffic-http-details"><summary>{t('trafficHttpSecondDetails')}</summary>
        <div className="traffic-table-wrap" role="region" aria-label={t('trafficHttpSecondDetails')} tabIndex={0}>
          <table className="traffic-table"><thead><tr>
            <th scope="col">{t('trafficInterval')}</th><th scope="col">{t('trafficHttpSuccess')}</th>
            <th scope="col">{t('trafficHttpFailure')}</th><th scope="col">{t('trafficHttpOther')}</th>
          </tr></thead><tbody>{httpBins.map(bin => {
            const start = new Date(bin.visibleStart);
            const end = new Date(bin.visibleEnd);
            const options: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 };
            const interval = t('trafficIntervalRange', {
              start: start.toLocaleTimeString([], options), end: end.toLocaleTimeString([], options)
            });
            const value = (count: number): string => bin.complete ? String(count)
              : t('trafficHttpIntervalIncomplete', { count });
            return <tr key={bin.start}><th scope="row">{interval}</th>
              <td>{value(bin.success)}</td><td>{value(bin.error)}</td><td>{value(bin.other)}</td>
            </tr>;
          })}</tbody></table>
        </div>
      </details>
      <details className="traffic-intervals"><summary>{t('trafficIntervalDetails')}</summary>
        <div className="traffic-table-wrap" role="region" aria-label={t('trafficIntervalDetails')} tabIndex={0}>
          <table className="traffic-table"><thead><tr><th scope="col">{t('trafficInterval')}</th>
            <th scope="col">{t('trafficMqttHeartbeats')}</th><th scope="col">{t('trafficMqttMessages')}</th>
            <th scope="col">{t('trafficHttpSuccess')}</th>
            <th scope="col">{t('trafficHttpFailure')}</th><th scope="col">{t('trafficHttpOther')}</th>
            <th scope="col">{t('trafficFaultLegend')}</th></tr></thead>
          <tbody>{fiveSecondBins.map(bin => {
            const start = new Date(bin.visibleStart);
            const end = new Date(bin.visibleEnd);
            const sameSecond = Math.floor(bin.visibleStart / 1000) === Math.floor(bin.visibleEnd / 1000);
            const options: Intl.DateTimeFormatOptions | undefined = sameSecond
              ? { hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 } : undefined;
            const incompleteOrCount = (count: number): string => bin.complete ? String(count) : t('trafficIntervalIncomplete');
            return <tr key={bin.start}>
              <th scope="row">{t('trafficIntervalRange', { start: start.toLocaleTimeString([], options), end: end.toLocaleTimeString([], options) })}</th>
              <td>{incompleteOrCount(bin.heartbeats)}</td><td>{incompleteOrCount(bin.mqtt)}</td>
              <td>{incompleteOrCount(bin.httpSuccess)}</td>
              <td>{incompleteOrCount(bin.httpError)}</td>
              <td>{incompleteOrCount(bin.httpOther)}</td>
              <td>{faultHistory === null ? t('trafficIntervalUnavailable') : bin.faults}</td>
            </tr>;
          })}</tbody></table>
        </div>
      </details>
      <details className="traffic-fault-details"><summary>{t('trafficFaultDetails')}</summary>
        <div className="traffic-table-wrap" role="region" aria-label={t('trafficFaultDetails')} tabIndex={0}>
          <table className="traffic-table"><thead><tr>
            <th scope="col">{t('trafficTime')}</th><th scope="col">{t('trafficTarget')}</th><th scope="col">{t('trafficFaultLegend')}</th>
          </tr></thead><tbody>{visibleFaults.map(fault => <tr key={faultKey(fault.controllerId, fault.faultId)}>
            <td><time dateTime={new Date(fault.observedAt).toISOString()}>{formatObservationTime(fault.observedAt, true)}</time></td>
            <td>{fault.ambiguousControllerId ? t('trafficPotentiallyTruncatedController', { id: fault.controllerId })
              : snapshotControllers.has(fault.controllerId) ? t('controllerId', { id: fault.controllerId })
              : t('trafficUnmatchedController', { id: fault.controllerId })}</td><td>{fault.faultId}</td>
          </tr>)}</tbody></table>
        </div>
      </details>
      <details className="traffic-presence-details"><summary>{t('trafficPresenceDetails')}</summary>
        {faultHistory === null ? <p>{t('trafficPresenceUnavailable')}</p> : visiblePresences.length === 0
          ? <p>{t('trafficPresenceEmpty')}</p> : <div className="traffic-table-wrap" role="region" aria-label={t('trafficPresenceDetails')} tabIndex={0}>
          <table className="traffic-table"><thead><tr>
            <th scope="col">{t('trafficTime')}</th><th scope="col">{t('trafficTarget')}</th><th scope="col">{t('trafficPresenceLegend')}</th>
          </tr></thead><tbody>{visiblePresences.map(presence => <tr key={presence.eventId}>
            <td><time dateTime={new Date(presence.observedAt).toISOString()}>{formatObservationTime(presence.observedAt, true)}</time></td>
            <td>{snapshotControllers.has(presence.controllerId) ? t('controllerId', { id: presence.controllerId })
              : t('trafficUnmatchedController', { id: presence.controllerId })}</td><td>{presence.rooms.join(', ')}</td>
          </tr>)}</tbody></table>
        </div>}
      </details>
      <div className="traffic-legend">
        <span><i className="traffic-legend-heartbeat" aria-hidden="true" />{t('trafficMqttHeartbeats')}</span>
        <span><i className="traffic-legend-mqtt" aria-hidden="true" />{t('trafficMqttMessages')}</span>
        <span><i className="traffic-legend-http" aria-hidden="true" />{t('trafficHttpSuccess')}</span>
        <span><i className="traffic-legend-http-error" aria-hidden="true" />{t('trafficHttpFailure')}</span>
        <span><i className="traffic-legend-http-other" aria-hidden="true" />{t('trafficHttpOther')}</span>
        <span><CancelOutlinedIcon className="traffic-legend-fault" aria-hidden="true" />{t('trafficFaultLegend')}</span>
        <span><LightbulbOutlinedIcon className="traffic-legend-presence" aria-hidden="true" />{t('trafficPresenceLegend')}</span>
        <span><i className="traffic-legend-incomplete" aria-hidden="true" />{t('trafficIncompleteLegend')}</span>
      </div>
      <div className="traffic-filters" role="group" aria-label={t('trafficFilterLabel')}>
        {(['all', 'mqtt', 'http', 'error'] as const).map(value => <button key={value} type="button"
          aria-pressed={filter === value} onClick={() => setFilter(value)}>{t(`trafficFilter${value[0].toUpperCase()}${value.slice(1)}`)}</button>)}
      </div>
      {visible.length ? <div className="traffic-table-wrap" role="region" aria-label={t('trafficTableLabel')} tabIndex={0}>
        <table className="traffic-table"><thead><tr>
          <th scope="col">{t('trafficTime')}</th><th scope="col">{t('trafficSource')}</th>
          <th scope="col">{t('trafficTarget')}</th><th scope="col">{t('trafficActivity')}</th><th scope="col">{t('trafficResult')}</th>
        </tr></thead><tbody>{visible.map(event => <tr key={event.id}>
          <td><time dateTime={event.timestamp}>{formatTime(Date.parse(event.timestamp))}</time></td>
          <td><span className={`traffic-badge traffic-badge-${event.source}`}>{event.source.toUpperCase()}</span></td>
          <td>{event.controllerId === null
            ? event.source === 'http' ? t('trafficBuildingSnapshot') : t('trafficUnknownController')
            : event.source === 'mqtt' && isPossiblyTruncatedControllerId(event.controllerId)
              ? t('trafficPotentiallyTruncatedController', { id: event.controllerId })
              : event.controllerId}</td>
          <td>{trafficActivityLabel(event.activity)}</td><td><span className={`traffic-badge traffic-badge-${event.outcome}`}>{t(`trafficOutcome${event.outcome[0].toUpperCase()}${event.outcome.slice(1)}`)}</span></td>
        </tr>)}</tbody></table>
      </div> : <p>{t('trafficNoEvents')}</p>}
      <p className="traffic-note">{t('trafficVisibleCount', { shown: visible.length, total: events.length })}</p>
    </>}
  </Paper>;
}

function trafficActivityLabel(activity: string): string {
  const keys: Record<string, string> = {
    'telemetry.heartbeat': 'trafficTelemetryHeartbeat',
    'telemetry.received': 'trafficTelemetryReceived',
    'snapshot.polled': 'trafficSnapshotPolled',
    'snapshot.failed': 'trafficSnapshotFailed'
  };
  return Object.hasOwn(keys, activity) ? t(keys[activity]) : activity;
}
