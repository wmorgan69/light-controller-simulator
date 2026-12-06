# Repeatable demo videos

Run commands from the repository root. These scripts use the real local services,
database, simulated devices and test OIDC identity. Never target production,
real users or another contributor's buildings.

## Scenarios

| Video and script | What is recorded |
| --- | --- |
| [Creation video](signin-create-building.webm), [script](signin-create-building.mjs) | Sign in; construct and activate a one-storey studio; show its 3D view and dashboard map; create and activate a four-storey template; show its 3D view and dashboard map; demonstrate split-view presence and a sensor fault; scroll through Instrumentation; inspect Users and Building access Members/Invitations. |
| [Lighting video](building-lighting-demo.webm), [script](building-lighting-demo.mjs) | Building overview, Floor 3 Collaboration Space presence, six lights, a sensor fault, HTTP response time and poll reliability, and paused/resumed traffic lanes. |
| [Editor video](building-editor-demo.webm), [script](building-editor-demo.mjs) | Create a one-floor building, add a warehouse and two offices, and place ten lights; resize the warehouse from 14 by 8 to 16 by 10 metres; Undo and Redo; save and activate; inspect the active design. |

The creation locations are illustrative Carrigaline, Ireland coordinates, not
surveyed footprints:

- Studio: latitude `51.8139`, longitude `-8.3986`.
- Community centre: latitude `51.81412`, longitude `-8.39825`.
- Separation: approximately 34 metres.

Each dashboard visit verifies the selected building, saved coordinates and active
floor count. MapTiler imagery is loaded only after the application's map-privacy
choice. The video must retain provider/data attribution. Test OIDC does not prove
live Auth0 password entry or MFA. User/access screens are shown without submitting
invitations or changing roles.

The older [record-demo.mjs helper](record-demo.mjs) remains used by automated tests
and available for an alternative walkthrough and baseline screenshots. It is not
called by the new three-video runner. See the [main recording guide](../../README.md#repeat-the-recordings)
for its separate requirements.

## Prerequisites

- A running, isolated recording stack; the default URL is `http://localhost:5099`.
- Node.js supported by the root [package manifest](../../../package.json).
- A Playwright version with native `page.screencast` support and Microsoft Edge.
  The runner imports `playwright`, or accepts `--playwright-module` with the
  absolute path to an existing Playwright `index.mjs`. It does not install packages.
- A local FFmpeg build capable of decoding the recorder's output and encoding VP9.
- Sufficient building capacity: a complete run creates three buildings. Dry runs
  also create buildings. Clean up completed rehearsals before reaching the stack's
  configured building/runtime limit.

## Rehearse, then record

The [runner](record-videos.mjs) opens its own browser context, performs real test
sign-in and executes [shared helpers](recording.mjs) with the selected scenario.
Headless Playwright reports its page as visible; the helpers check visibility and
the actual CSS viewport. An integrated browser can also call each script's
`run(page, options)` from a visible signed-in page, except creation, which starts
signed out. Direct creation/editor calls must supply `onBuildingCreated` that
durably writes each `{ id, name }` before returning, even for dry runs; see the
[direct-call example](../../README.md#repeat-the-recordings). The runner supplies
this callback automatically. Direct capture also rejects repository video paths.

```powershell
New-Item -ItemType Directory -Force "$env:TEMP\building-demo-rehearsal" | Out-Null
node docs\assets\videos\record-videos.mjs --output "$env:TEMP\building-demo-rehearsal" --suffix "Rehearsal" --dry-run
```

Read `rehearsal-results.json`, perform the cleanup below when the isolated stack
can be stopped, then record with an existing session directory:

```powershell
node docs\assets\videos\record-videos.mjs --output "<session-directory>"
```

The runner defaults `--suffix` to `Carrigaline`, giving the creation buildings
the names Studio Carrigaline and Community Centre Carrigaline. Direct creation
calls also default `nameSuffix` to `Carrigaline`. Supply a different nonempty
suffix for concurrent or uncleared runs, and use that exact suffix with the
cleanup manifest. Do not reuse the default while another run with those names
remains in the isolated stack.

Use `--base-url` to select another isolated stack. Use
`--playwright-module "<absolute-path-to-playwright-index.mjs>"` if Playwright is
not resolvable as a package. A single scenario can be selected with
`--scenario signin-create-building`, `--scenario building-editor-demo`, or
`--scenario building-lighting-demo --building-id "<isolated-four-floor-building-id>"`.
The creation scenario leaves the demonstrated sensor fault active on its newly
created community building. The lighting scenario resets and mutates its supplied
building and leaves its demonstrated sensor fault active; it must not be pointed
at an unrelated building.

Successful runs print assertions and write `recording-results.json`, including
the created building IDs. Each successful creation is also written immediately to
`created-buildings.json`, before waiting for the editor; this manifest survives a
later scenario failure. Use a fresh output directory per run to retain earlier
manifests. Failed scenarios throw, save a diagnostic screenshot,
and finalize any partial video. Diagnostic URLs omit queries/fragments, including
OIDC codes/state. Output paths inside the repository, including symlink targets,
are rejected. Partial or failed recordings must not be published.

## Verify and publish

The helpers keep relevant controls/results within the viewport, scroll between
sections that cannot fit together, and reject clipped targets. Native capture
dimensions are read from a PNG screenshot to avoid padded borders with browser
zoom or display scaling. Chapters and result holds are presentation delays;
state checks wait for actual UI/API results.

Check all three outputs independently:

1. Decode each video completely, inspect representative frames and transitions,
   and confirm a duration **no longer than five minutes**. Do not speed up or cut out failures.
2. Ensure the creation video shows both dashboard maps and selected buildings;
   ensure resize dimensions, split-view controls and summary metrics are readable.
3. If necessary, encode VP9 without changing timing:

   ```powershell
   ffmpeg -i "<session-directory>\signin-create-building.webm" -an -c:v libvpx-vp9 -b:v 0 -crf 30 "<session-directory>\signin-create-building-vp9.webm"
   ```

4. Copy only successful, verified VP9 outputs to the matching WebM filenames in
   this folder. Update the [demo text summaries](../../demo.html) if behavior changes.
   The videos have no audio.

Still frames do not establish continuous motion, keyboard accessibility or mobile
behavior. A walkthrough supplements automated checks and independent review.

## Clean up only this run's buildings

[cleanup-demo-buildings.sql](cleanup-demo-buildings.sql) requires an explicit,
comma-separated ID list and the exact run suffix. It refuses missing IDs,
mismatched names, empty targets and a database with active Building Control owner
lease sessions. It deletes only the selected buildings and their control-design,
membership, invitation and retry/cleanup records, in one transaction. Audit and
telemetry history are deliberately retained.

**Coordinate downtime first.** Stop only the recording stack's Building Control
and instrumentation APIs, not another user's service, database, broker or volumes. SQL deletion alone
does not release in-memory runtime registrations: new creation can otherwise hit
the runtime limit and stop the API for recovery. Instrumentation also caches
discovered buildings and has its own cap; restarting only Building Control can
leave new buildings without telemetry.

For a disposable Compose recording stack, substitute its actual container names
and database:

```powershell
docker stop <recording-simulator-api-container> <recording-instrumentation-api-container>
Get-Content -Raw docs\assets\videos\cleanup-demo-buildings.sql |
  docker exec -i <recording-postgres-container> psql -U postgres -d devices -v ON_ERROR_STOP=1 -v "building_ids=<studio-id>,<community-id>,<warehouse-id>" -v "name_suffix=Rehearsal"
docker start <recording-simulator-api-container> <recording-instrumentation-api-container>
```

Review the listed IDs/names and command exit status. If cleanup fails, the
transaction is rolled back; inspect the error before retrying. Start the recording
APIs again even after a failed cleanup, then verify readiness. Never use a broad
name-based deletion, database reset or volume removal to make room.
