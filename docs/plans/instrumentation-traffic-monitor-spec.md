# Instrumentation traffic monitor specification

**Status: implemented, with limitations below.** See the [instrumentation guide](../technical/building-instrumentation.md) for runtime details and the [high-fidelity design reference](../ux/instrumentation/traffic-monitor-hidef.png) and [design language](../ux/instrumentation/design-language.md) for presentation.

## Purpose and scope

Give a building viewer a near-real-time view of the instrumentation service's telemetry activity without replacing the existing controller, lighting and recent-event dashboard. The monitor observes application-level MQTT telemetry and HTTP snapshot polls; it is not an individual device ping, network packet capture or bandwidth meter.

## User experience

### High-fidelity design

![Illustrative desktop traffic monitor with a snapshot response-time graph, HTTP reliability summary, paired MQTT rhythm lanes, fault markers and observation details.](../ux/instrumentation/traffic-monitor-hidef.png)

The concept uses illustrative data and is not a screenshot of the running interface. Use it for layout, not sample values. Response time is measured once per building-level HTTP snapshot request; it is not measured separately for each controller. The 60 seconds describes the history window, not the HTTP polling interval.

### Interaction

- Place a traffic monitor below the building summary, with labelled MQTT and HTTP availability, a 60-second chart, and an observation table.
- Refresh traffic independently of the rest of the dashboard, approximately once per second. Distinguish connecting, live, unavailable and paused states. A failed request shows an error and retries; a failure in the main dashboard does not remove the traffic monitor.
- Show measured HTTP snapshot response times over the 60-second window, with failed HTTP responses visually distinct. Report the median only for available response-time samples and label the graph as building-level; no per-controller HTTP latency is available because one snapshot request returns all controllers.
- Summarize completed HTTP polls as successes and failures. Calculate success rate as successes divided by completed successes and failures; when history coverage is incomplete, label the rate as observed-only, and show unavailable rather than zero when there are no completed outcomes.
- Show observed HTTP polls as individual dots in one building-level rhythm lane, with errors visually distinct; do not duplicate them for each controller. Show controller MQTT heartbeats and other messages as separate labelled dot lanes. The concept's regular dots are illustrative: the live view only plots actual observations, so quiet lanes can be sparse. Matched controller rows show the ID without a prefix and omit the current healthy label; degraded, unavailable and last-observed statuses remain visible. Statuses come from the independently refreshed dashboard snapshot rather than being inferred from traffic. Guide lines do not indicate continuous activity or status. A second without an observed poll is not a failure. Put detailed timeline explanations behind a keyboard-accessible disclosure while keeping important status and warnings visible.
- Shade intervals with incomplete traffic history instead of presenting missing data as zero. Provide accessible controller, observation and interval tables, including five-second counts. Keep unmatched or potentially truncated controller IDs visible without assigning them a controller status. Respect reduced-motion preferences.
- Show device fault observations as failure icons, separate from HTTP poll failures. Deduplicate reports by controller and fault ID and place the marker at the first timestamp found in the available event history. Include counts in the interval table and text summary; do not treat HTTP failures as device faults.
- Show light-bulb icons for observed changes from vacant to occupied between consecutive available room snapshots, not for generic MQTT messages. Do not infer an occupied transition from a first snapshot or a potentially truncated controller ID. Explain that missing history can hide changes and provide room and timestamp details.
- Offer All, MQTT, HTTP and Errors filters for the newest 10 matching rows. Show timestamps, source, controller or building, activity and result. Show snapshot times, and freeze the traffic, fault history and controller-status view and traffic requests while paused. Resume requests when the user resumes.
- Keep controls keyboard-operable and provide labelled, locally scrollable tables. Stack transport cards at narrow widths. Status must not depend on color alone.

## Data and access

- The instrumentation subscriber records a successful or failed HTTP controller-snapshot poll for each discovered building, including successful polls whose controller state is unchanged. MQTT telemetry with a valid topic and identity is recorded against its building and controller, even if the state store rejects it as stale or retired.
- Building Control publishes a non-retained MQTT heartbeat for each simulated controller approximately every 10 seconds when connected. A heartbeat is evidence of simulator publication, not an individual device ping. Accepted current heartbeats refresh observation freshness without adding persistent device events; HTTP polling remains available as a fallback.
- `GET /api/buildings/{buildingId}/traffic` requires the existing building Viewer authorization and returns a server snapshot time, history coverage start and up to 500 observations in oldest-first order. Unknown or inaccessible buildings do not expose another building's observations.
- Observation fields contain a generated ID, timestamp, source, controller ID when applicable, activity code and result. HTTP snapshot observations also include nullable `responseTimeMs`: elapsed time from sending the simulator request until the complete HTTP response body has been received. Token acquisition and local JSON parsing are excluded; an attempt that fails before receiving an HTTP response has no response time. MQTT observations have no response time. Oversized controller IDs are shortened for this display. Payloads, credentials, URLs and exception details are not returned.
- Records are held in bounded per-building memory and are lost on service restart. At high traffic, eviction can shorten the available history below 60 seconds; incomplete intervals are explicitly identified. The browser uses the server snapshot time rather than its own clock to select the window.
- Fault markers use the existing recent-event snapshot, which contains at most 500 events. The panel shows when that history was requested in browser time and warns that it may lag the independently refreshed traffic snapshot. If its older history is missing, a marker may be a pre-existing fault rather than a new occurrence. Markers do not indicate fault clearance and do not replace the active-fault summary. If event history is unavailable, the panel says so instead of reporting zero.
- Traffic request failure is isolated from the existing telemetry, event and status requests. An expired request is aborted after five seconds and late results cannot replace a later snapshot.

## Acceptance criteria

1. A viewer can see valid MQTT telemetry messages, HTTP poll outcomes and measured building-level HTTP snapshot response times for the selected building, without requiring an MQTT broker when HTTP polling is available.
2. No observation from another building, payload, credential or exception detail is exposed. Unauthenticated or unauthorized requests follow the existing building-access policy.
3. Live, waiting, unavailable, incomplete and paused states are explicit. Pause and filters work by keyboard, and the interval data has a text alternative.
4. On desktop and narrow mobile widths, the panel remains readable and any table overflow stays within its labelled scroll region.
5. Focused tests cover authorized access, building isolation, retention bounds, successful and failed polls, measured response times, incomplete-history reliability, MQTT heartbeats and other events, validation, filtering, pause, timeout and retry.

## Limitations

The traffic monitor is a bounded operational view, not an audit log. Its traffic records do not include device commands, packet-level traffic, byte rates, broker connection events, discovery requests or retained history across service restarts. Snapshot response times measure one building-level HTTP request, not individual controller latency; failed requests without an HTTP response have no response-time sample. Fault markers use the separate event snapshot and can be incomplete. A healthy transport status alone does not establish that each device is reachable. Per-building polling can take longer than one second when requests are slow or multiple buildings are processed.
