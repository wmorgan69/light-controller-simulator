type PluralForms = { other: string } & Partial<Record<Intl.LDMLPluralRule, string>>;
type LocalizationValues = Record<string, unknown>;

const messages: Readonly<Record<string, string | PluralForms>> = Object.freeze({
  pageTitle: 'Building Control (Simulation)',
  appTitle: 'Building Control',
  applicationsHome: 'Buildings',
  buildingSelectionRequired: 'Choose a building from the Buildings page to continue.',
  signIn: 'Sign in',
  signOut: 'Sign out',
  signOutFailed: 'Sign-out could not be confirmed. Check your session and sign out of your identity provider separately if needed.',
  signOutRemoteFailed: 'Signed out of this application. Identity provider sign-out could not be completed; sign out there separately.',
  authenticationRequired: 'Your sign-in is required or has expired.',
  simulatedConnection: 'Connection: Simulated',
  appInitializing: 'Initializing simulator… If it does not start, check that JavaScript is enabled and reload the page.',
  appJavaScriptRequired: 'JavaScript is required to run the simulator. Enable JavaScript and reload the page.',
  pageSubtitle: 'Building controller simulation',
  floorSelectionHint: 'Choose a floor; select it again to reset the camera.',
  checkingMqtt: 'Checking MQTT...',
  mutationAccess_checking: 'Checking your account permissions. Changes are disabled until access is confirmed; viewing and navigation remain available.',
  mutationAccess_enabled: 'Your account can change simulator state.',
  mutationAccess_viewOnly: 'Your account can view this simulator but does not have permission to change simulator state. Viewing and navigation remain available.',
  mutationAccess_unavailable: 'Simulator permissions could not be verified. Changes are disabled until access can be confirmed; viewing and navigation remain available.',
  editorPermissionRequired: 'Your account is not currently authorized to edit this building. Ask an administrator for the building editor permission.',
  editorMfaRequired: 'Verify with multi-factor authentication, then review your draft and explicitly retry the action. Changes are not retried automatically.',
  editorMfaVerify: 'Verify with multi-factor authentication',
  editorMfaAccessRequired: 'Multi-factor authentication is required for this operation. Verify, then explicitly retry the action.',
  editorMfaVerifiedSaveAgain: 'Verification succeeded. Review your draft, then select Save again. Nothing was saved automatically.',
  requestNoDetail: 'No additional error detail is available.',
  buildingFloors: 'Building floors',
  openNavigation: 'Floors & scenarios',
  closeNavigation: 'Close building navigation',
  building: 'Building',
  allFloors: 'All floors',
  loadingFloors: 'Loading floors...',
  scenarios: 'Scenarios',
  scenarioApplying: 'Applying scenario...',
  scenarioApplied: 'Scenario applied.',
  actionInterrupted: 'A control action may have completed while access was being rechecked. Check the current status before trying again.',
  resetBuilding: 'Reset building',
  occupancyDemo: 'Occupancy demo',
  occupancyDemoTitle: 'Randomly occupy up to 2 rooms on each floor',
  simulatorView: '3D building view',
  sceneViewUnavailable: '3D view unavailable: {error}. Open Accessible controls below to operate the simulator.',
  retryScene: 'Retry 3D view',
  webglContextLost: 'The 3D graphics context was lost.',
  simulatorCanvas: 'Interactive 3D view of the building. Use the accessible controls below to select rooms and trigger sensors or faults.',
  stairsHelp: 'Stairs are at the back; orbit to view them.',
  wiringLabel: 'Wiring:',
  sensorWiringLegend: 'blue = sensors',
  faultedSensorWiringLegend: 'red dashed = sensor fault',
  lightWiringLegend: 'yellow = lights',
  roomControls: 'Room controls',
  closeRoomControls: 'Close room controls',
  closeSymbol: '×',
  presence: 'Presence',
  sensorFault: 'Sensor fault',
  liveStatus: 'Live status',
  accessibleControls: 'Accessible controls',
  floorView: 'Floor view',
  floor: 'Floor',
  status: 'Status',
  roomSensor: 'Room sensor',
  triggerSelectedRoomSensor: 'Trigger selected room sensor',
  faultType: 'Fault type',
  sensor: 'Sensor',
  lightStrip: 'Light strip',
  controller: 'Controller',
  accessibleFaultTarget: 'Accessible fault target',
  injectSelectedFault: 'Inject selected fault',
  allActiveFaults: 'All active faults',
  activeFaultLabel: '{controller}: {scope} — {target} — {description}',
  faultTargetWithId: '{target} ({id})',
  clearFaultFor: 'Clear fault {fault} for {target}',
  dismiss: 'Dismiss',
  floorName: 'Floor {floor}',
  floorSceneLabel: 'FLOOR {floor}',
  occupiedRooms: '{occupied}/{total} rooms occupied',
  floorRoomName: 'Floor {floor} — {room}',
  floorNameOption: 'Floor {floor}',
  clear: 'Clear',
  noActiveFaults: 'No active faults',
  statusTableHeader: 'Rooms / lights',
  roomLightsOn: '{room}: {on}/{total} on',
  roomTarget: '{controller} — {room}',
  sensorTarget: 'Floor {floor} — {room} sensor',
  lightTarget: 'Floor {floor} — {room}, strip {strip}',
  controllerTarget: 'Floor {floor} controller',
  simulatedSensorFault: 'Simulated sensor fault',
  simulatedScopedFault: 'Simulated {scope} fault',
  healthyStatus: 'Healthy',
  faultedStatus: 'Faulted',
  offlineStatus: 'Offline',
  touchGestureHelp: 'Tap a room to select · drag to orbit · two-finger pan and zoom',
  mouseGestureHelp: 'Click a room to select · drag to orbit · right-drag to pan · scroll to zoom',
  selectedFloorUnavailable: 'The selected floor is unavailable.',
  requestFailed: 'Request failed ({status}): {body}',
  controllerApiFailed: 'Controller API returned {status}',
  buildingDesignMismatch: 'The running building layout does not match the controller state.',
  buildingDesignStatusLoading: 'Checking building design...',
  buildingDesignStatusUnavailable: 'Building design status unavailable.',
  buildingDesignRefreshFailed: 'The building view could not be refreshed: {error}',
  buildingDesignStatusSummary: 'Building: {status}; saved revision {saved}, running revision {running}. Cleanup: {pending} pending, {failed} failed, {completed} completed.',
  buildingStatusBrief: 'Building {status}',
  buildingStatusCleanupPending: 'Building {status} · controller cleanup pending',
  buildingStatusCleanupFailed: 'Building {status} · controller cleanup needs attention',
  buildingStatusDetails: 'Building status details',
  statusChangedDuringRefresh: 'Status changed during refresh; reload the page.',
  mqttConnected: 'MQTT connected',
  mqttUnavailableHttpActive: 'MQTT unavailable · HTTP active',
  transportStatusUnavailable: 'Transport status unavailable',
  actionStatusRefreshFailed: 'Action applied, but status refresh failed: {error}',
  scenarioStatusRefreshFailed: 'Scenario applied, but status refresh failed: {error}',
  floorListUnavailable: 'Floor list unavailable.',
  noControllers: 'No controllers are configured.',
  liveDataStale: 'A building refresh failed. Showing the last full snapshot from {time}; successful local changes may be newer.',
  mutationResponseInvalid: 'The server returned invalid building state. Refresh and retry.',
  unableToLoadBuildingState: 'Unable to load building state: {error}',
  resetSelectedRoomSensor: 'Reset selected room sensor',
  editorMenu: 'Building menu',
  editDesign: 'Edit design',
  openBuildingMenu: 'Open building menu',
  editBuilding: 'Edit building',
  editorLoading: 'Loading editor…',
  editorLoadFailed: 'Editor unavailable: {error}',
  editorRetry: 'Retry',
  editorReturn: 'Return to simulator',
  editorSaved: 'Saved design',
  editorDirty: 'Unsaved changes are only kept in this editor until saved.',
  editorConflict: 'The saved design changed. Export your local changes, then load the current design and manually reapply them.',
  editorSaveUncertain: 'The save could not be confirmed and may have completed. Export your local changes, then reconcile and load the saved design before manually reapplying them.',
  editorExitSavingConfirm: 'A save may have completed. Exit and discard local changes? Check the saved design before making further changes.',
  editorRequestTimeout: 'The editor request timed out.',
  editorRequestInterrupted: 'The editor request was interrupted. Try again.',
  editorPendingSaveInvalid: 'Pending save recovery information is invalid. The editor cannot safely continue.',
  editorStorageLocksUnavailable: 'The editor needs browser storage, secure cryptography, and cross-tab locks to recover saves safely.',
  editorSaveFailed: 'Save failed: {error}',
  editorSaveSuccess: 'Design saved. {status}',
  editorLiveRefreshFailed: 'The design is saved, but the live simulator could not be refreshed: {error}. Reload the simulator page to load the saved design.',
  editorActivation: 'Activation: {status}',
  editorActivationActive: 'active',
  editorActivationPending: 'pending',
  editorActivationFailed: 'failed',
  editorRevisions: 'Saved revision {saved}; running revision {running}.',
  editorCleanup: 'Controller cleanup: {pending} pending, {failed} failed, {completed} completed, {cancelled} cancelled.',
  editorCleanupUnavailable: 'Controller cleanup status unavailable.',
  editorStatusDetails: 'Design status details',
  editorCleanupNeedsAttention: 'Controller cleanup needs attention.',
  editorCleanupPendingBrief: 'Controller cleanup is pending.',
  editorUnappliedFormStatus: 'Unapplied form changes have not been added to the design.',
  editorRetryActivation: 'Retry activation',
  editorRetryCleanup: 'Retry controller cleanup',
  editorStatusRefreshFailed: 'Activation and cleanup status could not be refreshed: {error}. Previous status may be out of date.',
  editorStatusRechecking: 'Rechecking activation and controller cleanup status…',
  editorStatusOutdated: 'Activation and controller cleanup status is out of date.',
  editorRefreshStatus: 'Refresh status',
  editorStatusStaleRetry: 'Refresh activation and cleanup status before retrying.',
  editorStatusTimeout: 'The status request timed out.',
  editorStatusInterrupted: 'The status request was interrupted. Try again.',
  editorProtocolError: 'The server did not return a valid edit revision.',
  editorInvalidState: 'The server did not return a valid editor state.',
  editorUnknownStatus: 'Status unavailable',
  editorSave: 'Save and activate',
  editorUndo: 'Undo',
  editorRedo: 'Redo',
  editorHistory: 'Undo and redo are available only in this editor session, including after saving.',
  editorStartBlank: 'Start blank',
  editorStartDefault: 'Start with default building',
  editorStartConfirm: 'Replace the current editor design? The design change can be undone, but unapplied form values will be discarded. Saving replaces the running devices with new identities.',
  editorExit: 'Exit editor',
  editorUnsafeExit: 'The latest changes are not stored. Exit and lose local changes?',
  editorExitConfirm: 'Leave the editor and discard your unsaved changes?',
  editorUnapplied: 'There are unapplied form changes. Discard them and continue? Cancel to return and apply them.',
  editorValidationLocation: 'Floor {floor}: {error}',
  editorValidationBuilding: 'Building: {error}',
  editorValidationUnapplied: '{error} Apply or discard your pending form changes before navigating to the problem.',
  editorPendingProjectionInvalid: 'Pending form values cannot be applied as a valid design.',
  editorRecoveryExported: 'Downloaded recovery JSON. It contains the unchanged design and raw unapplied values; it is not a validated design.',
  editorNumericInputHelp: 'Enter a number. Use the arrow keys to adjust by the allowed increment.',
  editorNumericConstraint: 'Enter a number within the allowed range and increment.',
  editorZoomIn: 'Zoom in',
  editorZoomOut: 'Zoom out',
  editorZoomFit: 'Fit all',
  editorZoomLevel: 'Plan zoom: {percent}%',
  editorPanLeft: 'Pan left',
  editorPanRight: 'Pan right',
  editorPanUp: 'Pan up',
  editorPanDown: 'Pan down',
  editorSelectedItem: 'Selected: {item}',
  editorNoSelection: 'No item selected',
  editorResizeFixtures: 'Resize would leave a sensor or light outside the room, or a door off its boundary. Move the affected items first.',
  editorExport: 'Export local design',
  editorUseCurrent: 'Discard local changes and load saved design',
  editorUseCurrentConfirm: 'Discard local changes and load the saved design? Export first if needed.',
  editorBeforeUnload: 'Changes may not be stored.',
  editorBuilding: 'Building',
  editorWidth: 'Building width (m)',
  editorDepth: 'Building depth (m)',
  editorFloorCount: 'Number of floors',
  editorApply: 'Apply',
  editorFloors: 'Floor',
  editorFloor: 'Floor {number}',
  editorFloorRemove: 'Remove {floors} floor(s), {rooms} room(s), {doors} door(s), {lights} light(s), {walkways} walkway(s), {stairs} stair(s), their sensors and controllers?',
  editorRoomRemove: 'Delete {room}, its sensor, {doors} door(s) and {lights} light(s)?',
  editorDeleteConfirm: 'Delete {item}?',
  editorPlan: 'Floor plan',
  editorPlanHelp: 'Select or drag an item on the plan, or use the item list and forms for precise positions. Drag a selected room\'s bottom-right corner to resize it. Choose Select, then Clear selection to reach items underneath the resize handle. Choose a placement tool and click the plan to add items. Lines show logical connections, not physical cable routes.',
  editorClearSelection: 'Clear selection',
  editorResizeRoom: 'Resize {room}',
  editorResizeHelp: 'Drag to resize the room. Press Enter or Space to edit its dimensions in Properties.',
  editorResizeInvalid: 'The resize leaves a design validation issue: {error} Correct it before saving.',
  editorDragUnavailable: 'The plan position is unavailable. Use the item list and properties to move the item.',
  editorDragCancelled: 'The design changed during the drag. The item was not moved.',
  editorDragInvalid: 'The move leaves a design validation issue: {error} Correct it before saving.',
  editorTool: 'Plan tool',
  editorActiveTool: 'Active tool: {tool}',
  editorToolKeyboardHelp: 'Use left and right arrow keys to navigate tools, then press Space or Enter to select.',
  editorSelect: 'Select',
  editorAddRoom: 'Add room',
  editorAddDoor: 'Add door',
  editorAddLight: 'Add light',
  editorAddWalkway: 'Place walkway',
  editorAddStairs: 'Place stairs',
  editorAddWalkwayForm: 'Add walkway at origin',
  editorAddStairsForm: 'Add stairs at origin',
  editorWalkway: 'Walkway',
  editorStairs: 'Stairs',
  editorWalkwayNumber: 'Walkway {number}',
  editorStairsNumber: 'Stairs {number}',
  editorStairsUp: 'Stairs {number}: up to floor {floor}',
  editorStairsDown: 'Stairs {number}: down to floor {floor}',
  editorStairsUpShort: 'Up {number}',
  editorStairsDownShort: 'Down {number}',
  editorStairsTopFloor: 'Stairs must start below the top floor and connect to the next floor.',
  editorAccessHelp: 'Place stairs on the lower floor; they connect to the next floor. Select an incoming stair to edit it on its lower floor.',
  editorStairsDirection: 'Stairs rise toward',
  editorStairsEast: 'Right (increasing X)',
  editorStairsWest: 'Left (decreasing X)',
  editorAccessWidth: 'Width (m)',
  editorAccessDepth: 'Depth (m)',
  editorInvalidAccess: '{item} must have positive dimensions and fit within 4 metres of the building footprint.',
  editorAccessLimit: '{item}: a floor supports at most {limit} objects.',
  editorMove: 'Move selected item',
  editorItems: 'Items and connections',
  editorController: 'Floor controller',
  editorRoom: 'Room: {name}',
  editorSensor: 'Sensor: {room}',
  editorDoor: 'Door {number}: {room}',
  editorLight: 'Light {number}: {room}',
  editorConnected: 'Connected to floor controller',
  editorDisconnected: 'Not connected',
  editorProperties: 'Selected item properties',
  editorPropertiesFor: 'Properties: {item}',
  editorName: 'Room name',
  editorX: 'X (m)',
  editorZ: 'Z (m)',
  editorRoomWidth: 'Room width (m)',
  editorRoomDepth: 'Room depth (m)',
  editorConnection: 'Connection',
  editorNoConnection: 'Not connected',
  editorDelete: 'Delete selected item',
  editorDeleteHelp: 'Select a room, door, light, walkway or stairs to delete it. Each room requires a sensor and each floor requires a controller.',
  editorNoRooms: 'No rooms on this floor. Add a room using the plan or the form.',
  editorNewRoom: 'New room',
  editorAddRoomForm: 'Add room with these properties',
  editorSelectRoom: 'Select a room or one of its items first.',
  editorInvalid: 'Cannot save: {error}',
  editorInvalidBuilding: 'Building dimensions must be 2–100 m on the 0.5 m grid, with 1–10 floors.',
  editorInvalidRoom: '{room}: enter a name and a non-overlapping room at least 1 m wide and deep within the building, on the 0.5 m grid.',
  editorRoomNameTooLong: 'Room names must be 256 characters or fewer.',
  editorInvalidPoint: '{item}: position must be within its bounds on the 0.5 m grid.',
  editorInvalidDoor: '{item}: place the door on its room boundary.',
  editorInvalidConnection: '{item}: connect it to its floor controller.',
  editorClickRoom: 'Choose Select and select a room before placing a door or light.',
  editorNoMove: 'Select a controller, room, sensor, door or light to move.',
  roomCount: Object.freeze({
    one: '{count} room',
    other: '{count} rooms'
  })
});

const englishPluralRules = new Intl.PluralRules('en');
const interpolationToken = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const controllerStatusKeys: Readonly<Record<string, string>> = Object.freeze({
  Healthy: 'healthyStatus',
  Faulted: 'faultedStatus',
  Offline: 'offlineStatus'
});

function getMessage(key: string): string | PluralForms {
  if (typeof key !== 'string' || !Object.hasOwn(messages, key)) {
    throw new RangeError(`Missing English localization key: ${String(key)}`);
  }
  return messages[key];
}

function interpolate(template: string, values: LocalizationValues): string {
  return template.replace(interpolationToken, (token, name) => {
    if (!Object.hasOwn(values, name)) {
      throw new RangeError(`Missing interpolation value "${name}" for English localization.`);
    }
    return String(values[name]);
  });
}

export function t(key: string, values: LocalizationValues = {}): string {
  const message = getMessage(key);
  if (typeof message !== 'string') {
    throw new TypeError(`English localization key "${key}" requires plural().`);
  }
  if (values === null || typeof values !== 'object') {
    throw new TypeError('English localization values must be an object.');
  }
  return interpolate(message, values);
}

export function plural(key: string, count: number, values: LocalizationValues = {}): string {
  const forms = getMessage(key);
  if (!forms || typeof forms !== 'object' || typeof forms.other !== 'string') {
    throw new TypeError(`English localization key "${key}" does not define plural forms.`);
  }
  if (typeof count !== 'number' || !Number.isFinite(count)) {
    throw new TypeError('English plural count must be a finite number.');
  }
  if (values === null || typeof values !== 'object') {
    throw new TypeError('English localization values must be an object.');
  }
  const message = forms[englishPluralRules.select(count)] ?? forms.other;
  return interpolate(message, { ...values, count });
}

export function controllerStatusLabel(status: string): string {
  return Object.hasOwn(controllerStatusKeys, status)
    ? t(controllerStatusKeys[status])
    : status;
}

export function localizeMarkup(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach(element => {
    element.textContent = t(element.dataset.i18n!);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-aria-label]').forEach(element => {
    element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel!));
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach(element => {
    element.setAttribute('title', t(element.dataset.i18nTitle!));
  });
}
