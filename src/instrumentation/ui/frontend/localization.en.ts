type PluralForms = { other: string } & Partial<Record<Intl.LDMLPluralRule, string>>;
type LocalizationValues = Record<string, unknown>;

const resources: Readonly<Record<string, string | PluralForms>> = Object.freeze({
  documentTitle: 'Lighting Instrumentation',
  brandLabel: 'Lighting instrumentation home',
  applicationsHome: 'Buildings',
  buildingSelectionRequired: 'Choose a building from the Buildings page to view its telemetry.',
  selectBuilding: 'Select a building',
  signIn: 'Sign in',
  signOut: 'Sign out',
  signOutFailed: 'Sign-out could not be confirmed. Check your session and sign out of your identity provider separately if needed.',
  signOutRemoteFailed: 'Signed out of this application. Identity provider sign-out could not be completed; sign out there separately.',
  authenticationRequired: 'Your sign-in is required or has expired.',
  brandParent: 'Building systems',
  brandName: 'Lighting',
  connectionWaiting: 'Waiting for telemetry',
  liveMonitoring: 'LIVE MONITORING',
  pageTitle: 'Lighting overview',
  pageIntro: 'Controller health, room occupancy and lighting activity across the building.',
  updatesAutomatically: 'Updates automatically',
  buildingSummary: 'Building summary',
  buildingTotal: 'BUILDING TOTAL',
  activityTitle: 'Lighting activity',
  floorByFloor: 'FLOOR BY FLOOR',
  controllersTitle: 'Controllers',
  systemActivity: 'SYSTEM ACTIVITY',
  eventsTitle: 'Recent events',
  controllersOnline: 'Controllers online',
  totalControllers: 'of {count} total',
  activeFaults: 'Active faults',
  affectedControllers: {
    one: '{count} controller affected',
    other: '{count} controllers affected'
  },
  lightsOn: 'Lights on',
  fixtureTotal: 'of {count} fixtures',
  occupiedRooms: 'Occupied rooms',
  monitoredRooms: 'of {count} monitored',
  activityCaption: '{on} of {total} fixtures currently on',
  activityAriaLabel: '{on} lights on, {off} off, {faulted} faulted',
  on: 'On',
  off: 'Off',
  faulted: 'Faulted',
  noLightingData: 'Lighting data will appear when controllers report.',
  occupied: 'Occupied',
  vacant: 'Vacant',
  fixtureRowAriaLabel: '{on} of {total} lights on, {faulted} faulted',
  faultedFixtureCount: {
    one: '{count} faulted fixture',
    other: '{count} faulted fixtures'
  },
  faultedFixtureIdentities: 'Faulted fixtures: {ids}',
  controllersLastObservedOnline: 'Last observed online',
  lastObservedStatus: 'Last observed: {status}',
  activityCaptionObserved: '{on} of {total} fixtures last observed on',
  telemetryUnavailable: 'Live telemetry unavailable',
  lastObservedNotice: 'Neither MQTT nor HTTP fallback is available. All values below are last observed, not current. Retrying automatically.',
  retryingTelemetry: 'Live data unavailable. Retrying automatically.',
  fixtureTitle: '{id}: {state}',
  fixtureOn: 'on',
  fixtureOff: 'off',
  fixtureFaulted: 'faulted',
  noFixtures: 'No fixtures',
  floorCount: {
    one: '{count} FLOOR',
    other: '{count} FLOORS'
  },
  noRoomData: 'No room data reported.',
  floorLabel: 'Floor {floor}',
  controllerId: 'Controller ID: {id}',
  controllerStatusHealthy: 'Healthy',
  controllerStatusFaulted: 'Faulted',
  controllerStatusOffline: 'Offline',
  controllerLightingLoad: 'Lighting load',
  lightsOnTotal: ' / {count} on',
  activeFaultCount: {
    one: '{count} active fault',
    other: '{count} active faults'
  },
  waitingForTelemetry: 'Waiting for telemetry or simulator connection.',
  eventsShown: 'Showing {shown} of {total} available',
  eventsListLabel: 'Available recent events',
  showAllAvailableEvents: 'Show all available events',
  showFewerEvents: 'Show fewer events',
  unknownTime: 'Unknown time',
  eventTime: '{date} · {time}',
  defaultEvent: 'event',
  stateChangedEvent: 'state changed',
  faultChangedEvent: 'fault changed',
  noEvents: 'No events recorded yet.',
  apiRequestFailed: 'Instrumentation API request failed',
  mqttTransport: 'MQTT',
  mqttAndHttpTransport: 'MQTT + HTTP polling',
  httpFallbackTransport: 'HTTP fallback',
  noLiveTransport: 'No live transport',
  reportingStatus: {
    one: '{count} controller reporting · {transport}',
    other: '{count} controllers reporting · {transport}'
  },
  waitingForSimulatorTelemetry: 'Waiting for simulator telemetry',
  apiUnavailable: 'Instrumentation API unavailable',
  httpPollingDetails: 'HTTP polling: {state} · {source}',
  httpPollingAvailable: 'available',
  httpPollingUnavailable: 'unavailable',
  httpPollingSource: 'Source: {source}',
  httpPollingSourceNotReported: 'Source not reported',
  httpPollingUnknown: 'HTTP polling state and source unavailable.',
  liveSummaryUnavailable: 'Live summary unavailable.',
  lightingActivityUnavailable: 'Lighting activity unavailable.',
  controllerStateUnavailable: 'Could not load controller state. Check the instrumentation service.',
  recentEventsUnavailable: 'Recent events unavailable.',
  trafficEyebrow: 'LIVE TELEMETRY',
  trafficTitle: 'Traffic monitor',
  trafficDescription: 'Messages and snapshot polls for this building. This is not a network packet capture.',
  trafficPaused: 'Paused',
  trafficLive: 'Live',
  trafficConnecting: 'Connecting',
  trafficUnavailable: 'Unavailable',
  trafficPause: 'Pause',
  trafficResume: 'Resume',
  trafficWindow: '60-second history window',
  trafficMqttConnected: 'MQTT connected',
  trafficMqttUnavailable: 'MQTT unavailable',
  trafficMqttUnknown: 'MQTT status unavailable',
  trafficMqttDescription: 'Controller messages',
  trafficHttpAvailable: 'HTTP polling available',
  trafficHttpUnavailable: 'HTTP polling unavailable',
  trafficHttpUnknown: 'HTTP polling status unavailable',
  trafficHttpDescription: 'Building snapshot polling approximately every 1s',
  trafficWaiting: 'Waiting for traffic observations.',
  trafficError: 'Traffic observations unavailable. Retrying automatically.',
  trafficErrorPaused: 'Traffic observations unavailable. Resume to retry.',
  trafficChartTitle: 'Telemetry activity',
  trafficSnapshotTime: 'Snapshot taken at {time}.',
  trafficTimelineRegion: 'Traffic timeline for the last 60 seconds',
  trafficTimelineScrollHint: 'Scroll the timeline horizontally if needed to see the full 60 seconds.',
  trafficTimelineSummary: 'MQTT: {heartbeats}, {mqtt} · HTTP: {httpSuccess} succeeded, {httpError} failed, {httpOther} other outcomes.',
  trafficHeartbeatCount: { one: '{count} heartbeat', other: '{count} heartbeats' },
  trafficMqttMessageCount: { one: '{count} other message', other: '{count} other messages' },
  trafficReadingDetails: 'How to read this timeline',
  trafficMqttMarkerSemantics: 'Hollow circles are MQTT heartbeats; filled dots are other MQTT messages, including state changes. The 60 seconds is the history window, not the polling interval. Traffic snapshots refresh approximately every 1s after each response.',
  trafficMqttHeartbeats: 'MQTT heartbeats',
  trafficMqttMessages: 'Other MQTT messages',
  trafficTimelineGuideNote: 'Controller guide lines are visual guides, not continuous activity or status. Adjacent HTTP intervals with the same outcomes share a continuous band; the interval table retains each count. A blank complete second means no HTTP poll outcome was observed, not a failure; a blank shaded second may have missing history.',
  trafficIntervalSemantics: 'MQTT and HTTP events use (60 seconds before the snapshot, through the snapshot time]: age 60 seconds is excluded and the snapshot instant included. One- and five-second traffic intervals are right-closed so boundary events are counted once. Fault markers follow their available first-observation history.',
  trafficSecondsAgo: '{seconds} seconds ago',
  trafficHttpTimelineLabel: 'HTTP poll outcomes, one-second intervals',
  trafficControllerSnapshotTime: 'Controller statuses from the dashboard snapshot request started at {time} (browser time).',
  trafficControllerSnapshotLastObserved: 'Last-observed controller statuses from the dashboard snapshot request started at {time} (browser time); status may be stale.',
  trafficControllerSnapshotUnavailable: 'Controller status is unavailable because no dashboard snapshot is available.',
  trafficControllerStatus: 'Controller status',
  trafficControllerStatusUnavailable: 'Status unavailable',
  trafficControllerStatusUnmatched: 'No matching controller in the dashboard snapshot; status unavailable.',
  trafficControllerStatusAmbiguous: 'Cannot link a status because this identifier may be truncated.',
  trafficUnknownController: 'Controller ID unavailable',
  trafficUnmatchedController: 'Unmatched controller ID: {id}',
  trafficPotentiallyTruncatedController: 'Potentially truncated controller ID: {id}',
  trafficControllerDetails: 'Controller status and MQTT counts',
  trafficMqttObservationDetails: 'Accessible MQTT event observations',
  trafficEventDotTitle: '{controller} · {time} · {activity}',
  trafficHttpSecondDetails: 'HTTP poll outcomes by one-second interval',
  trafficHttpSuccess: 'HTTP successes',
  trafficHttpFailure: 'HTTP failures',
  trafficHttpOther: 'Other HTTP outcomes',
  trafficHttpIntervalIncomplete: 'Incomplete; {count} observed',
  trafficFaultDetails: 'Fault first-observation details',
  trafficFaultMarkerTitle: 'Fault {id} first observed at {time}',
  trafficFaultMarkersTitle: 'Faults {ids} first observed at {time}',
  trafficFaultLegend: 'Fault observations',
  trafficPresenceRoom: '{name} ({id})',
  trafficPresenceMarkerTitle: 'Presence detected in {rooms} at {time}',
  trafficPresenceLegend: 'Observed changes to occupied',
  trafficPresenceDetails: 'Observed presence changes',
  trafficPresenceNotice: 'Occupied markers compare consecutive available controller snapshots. Missing or older history can hide changes.',
  trafficPresenceUnavailable: 'Presence event history unavailable.',
  trafficPresenceEmpty: 'No occupied changes were observed in the available history.',
  trafficIncompleteLegend: 'Incomplete history',
  trafficFaultNotice: 'Fault observations: {count}. History may lag or be incomplete; markers may represent pre-existing faults.',
  trafficFaultSummary: 'Distinct faults first seen in available event history: {count}. Fault history requested at {time} (browser time) and may lag traffic. Older history may be missing, so a marker can represent a pre-existing fault.',
  trafficFaultsUnavailable: 'Fault event history unavailable.',
  trafficIncomplete: 'Shaded intervals have incomplete traffic history; missing observations are not presented as zero.',
  trafficMinuteAgo: '60 seconds ago',
  trafficNow: 'Latest',
  trafficSecondsCompact: '{seconds}s',
  trafficIntervalDetails: 'View five-second interval counts',
  trafficInterval: 'Interval',
  trafficIntervalRange: '({start}, {end}]',
  trafficIntervalIncomplete: 'Incomplete',
  trafficIntervalUnavailable: 'Unavailable',
  trafficFilterLabel: 'Filter traffic',
  trafficFilterAll: 'All',
  trafficFilterMqtt: 'MQTT',
  trafficFilterHttp: 'HTTP',
  trafficFilterError: 'Errors',
  trafficTableLabel: 'Recent traffic observations',
  trafficTime: 'Time',
  trafficSource: 'Source',
  trafficTarget: 'Controller / building',
  trafficActivity: 'Activity',
  trafficResult: 'Result',
  trafficBuildingSnapshot: 'Building snapshot',
  trafficTelemetryReceived: 'Other telemetry message received',
  trafficTelemetryHeartbeat: 'Heartbeat received',
  trafficSnapshotPolled: 'Controller snapshot polled',
  trafficSnapshotFailed: 'Controller snapshot poll failed',
  trafficOutcomeReceived: 'Received',
  trafficOutcomeSuccess: 'Success',
  trafficOutcomeError: 'Error',
  trafficNoEvents: 'No matching available traffic observations in the last 60 seconds.',
  trafficVisibleCount: 'Showing {shown} of {total} observations from the last 60 seconds.'
});

export function localize(key: string, values: LocalizationValues = {}): string {
  if (!Object.hasOwn(resources, key)) {
    throw new RangeError(`Unknown English resource key: ${key}`);
  }

  let message = resources[key];
  if (typeof message !== 'string') {
    if (typeof values.count !== 'number' || !Number.isFinite(values.count)) {
      throw new TypeError(`English resource "${key}" requires a finite count`);
    }
    const category = new Intl.PluralRules('en').select(values.count);
    message = message[category] ?? message.other;
  }

  return message.replace(/\{(\w+)\}/g, (placeholder, name) => {
    if (!Object.hasOwn(values, name)) {
      throw new RangeError(`Missing "${name}" for English resource "${key}"`);
    }
    return String(values[name]);
  });
}

export function controllerStatusLabel(status: string): string {
  const keys: Record<string, string> = {
    healthy: 'controllerStatusHealthy',
    faulted: 'controllerStatusFaulted',
    offline: 'controllerStatusOffline'
  };
  const normalized = String(status ?? '').toLowerCase();
  return Object.hasOwn(keys, normalized) ? localize(keys[normalized]) : String(status ?? '');
}

export function eventTypeLabel(eventType: string): string {
  const keys: Record<string, string> = {
    'state.changed': 'stateChangedEvent',
    'fault.changed': 'faultChangedEvent'
  };
  return Object.hasOwn(keys, eventType)
    ? localize(keys[eventType])
    : eventType.replaceAll('.', ' ');
}
