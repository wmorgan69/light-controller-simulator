import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activateRoomControl, captureBuildingLightingDemo, recordingApiPath, recordingCamera, rotateFullTurn, selectBaselineRoom, selectFloor2OfficeA, showDashboardUpdate, showFloorLayouts, showOccupancyScenario, showScenarioChapter, showSiteAddress } from '../../docs/assets/videos/record-demo.mjs';
import { fieldOfViewForAspect, selectedFloorCamera } from '../../src/building-control/ui/frontend/scene/floor-view.ts';
import { capture, createBuilding, frame, placeLights, recordingOutputDirectory, recordingViewport } from '../../docs/assets/videos/recording.mjs';
import { main, sanitizeDiagnostic } from '../../docs/assets/videos/record-videos.mjs';
import { run as runCreation, showSensorFault } from '../../docs/assets/videos/signin-create-building.mjs';

test('creation defaults the building suffix and preserves an explicit override', async () => {
  for (const [suffix, expected] of [[undefined, 'Studio Carrigaline'], ['Rehearsal', 'Studio Rehearsal']]) {
    const page = {
      url: () => 'http://localhost:5099',
      goto: async () => {},
      setViewportSize: async () => {},
      waitForFunction: async () => {},
      evaluate: async fn => fn.toString().includes('visibilityState') ? 'visible' : { width: 1600, height: 1200 },
      getByRole: (_role, { name }) => ({
        first() { return this; },
        waitFor: async () => {},
        click: async () => {},
        isVisible: async () => false,
        fill: async value => {
          if (name === 'New building name') {
            assert.equal(value, expected);
            throw new Error('Name checked');
          }
        }
      })
    };
    await assert.rejects(runCreation(page, {
      baseUrl: 'http://localhost:5099', nameSuffix: suffix, record: false, onBuildingCreated: async () => {}
    }), /Name checked/);
  }
  await assert.rejects(runCreation({}, { nameSuffix: '' }), /nonempty nameSuffix/);
});

test('recording CLI forwards the default and explicit suffix to creation', async () => {
  const inside = fileURLToPath(new URL('../../docs/assets/videos/', import.meta.url));
  await assert.rejects(main(['--output', inside, '--scenario', 'signin-create-building']), /outside the repository/);
  await assert.rejects(main(['--output', inside, '--suffix', '']), /suffix/);
  const directory = await mkdtemp(join(tmpdir(), 'recording-default-test-'));
  try {
    const playwright = join(directory, 'playwright.mjs');
    await writeFile(playwright, `
      const page = {
        url: () => 'http://localhost:5099',
        goto: async () => {}, setDefaultTimeout: () => {}, setViewportSize: async () => {},
        waitForFunction: async () => {}, screenshot: async () => {},
        evaluate: async fn => fn.toString().includes('visibilityState') ? 'visible' : { width: 1600, height: 1200 },
        getByRole: (_role, { name } = {}) => ({
          first() { return this; }, waitFor: async () => {}, click: async () => {},
          isVisible: async () => false, allTextContents: async () => [],
          fill: async value => { if (name === 'New building name') throw new Error('Observed name: ' + value); }
        })
      };
      export const chromium = { launch: async () => ({
        newContext: async () => ({ newPage: async () => page }), close: async () => {}
      }) };
    `);
    for (const [suffixArgs, expected] of [[[], 'Studio Carrigaline'], [['--suffix', 'Custom'], 'Studio Custom']]) {
      await assert.rejects(main(['--output', directory, '--scenario', 'signin-create-building', '--dry-run',
        '--playwright-module', playwright, ...suffixArgs]), new RegExp(`Observed name: ${expected}`));
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('creation recording verifies the sensor fault before showing instrumentation details', async () => {
  for (const faultAppears of [true, false]) {
    const steps = [];
    const dom = new JSDOM(`
      <div class="summary-card">Occupied rooms <span class="summary-value">1</span></div>
      <div class="summary-card">Lights on <span class="summary-value">6</span></div>
      <div class="summary-card">Active faults <span class="summary-value">0</span></div>
    `);
    const locator = name => ({
      waitFor: async () => { steps.push(name); },
      boundingBox: async () => ({ x: 100, y: 100, width: 100, height: 100 }),
      first: () => locator(name),
      filter: () => locator(name),
      locator: child => locator(child)
    });
    const room = {
      ...locator('room'),
      getByRole: (_role, { name }) => ({
        click: async () => {
          assert.equal(name, 'Sensor fault');
          steps.push('fault clicked');
          dom.window.document.querySelectorAll('.summary-value')[0].textContent = '0';
          if (faultAppears) dom.window.document.querySelectorAll('.summary-value')[2].textContent = '1';
        }
      })
    };
    const page = {
      locator,
      getByRole: (_role, { name }) => locator(name),
      evaluate: async (_fn, offset) => offset === undefined ? { width: 1600, height: 1200 } : undefined,
      waitForFunction: async (fn, argument) => {
        const previous = globalThis.document;
        globalThis.document = dom.window.document;
        try {
          if (!fn(argument)) throw new Error(`Metric ${argument.label} did not converge`);
        } finally {
          globalThis.document = previous;
        }
      }
    };
    const controls = { chapter: async title => steps.push(title), hold: async () => {} };
    if (!faultAppears) {
      await assert.rejects(showSensorFault(page, room, controls), /Metric Active faults did not converge/);
      assert.ok(!steps.includes('.events-panel'));
    } else {
      await showSensorFault(page, room, controls);
      const expected = ['fault clicked', '.traffic-analytics-card', '.traffic-timeline-scroll', '.fault-callout', '.controller-card', '.events-panel'];
      assert.deepEqual(steps.filter(step => expected.includes(step)), expected);
    }
    dom.window.close();
  }
});

test('recording CLI rejects repository output before launching a browser and accepts external session storage', async () => {
  const inside = fileURLToPath(new URL('../../docs/assets/videos/', import.meta.url));
  await assert.rejects(main(['--output', inside, '--suffix', 'test']), /outside the repository/);
  await assert.rejects(capture({}, { videoPath: join(inside, 'partial.webm') }, async () => {}), /outside the repository/);
  const directory = await mkdtemp(join(tmpdir(), 'recording-output-test-'));
  try {
    assert.ok(await recordingOutputDirectory(directory));
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('recording rejects an external directory link that resolves inside the repository', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'recording-junction-test-'));
  try {
    const linked = join(directory, 'videos');
    await symlink(fileURLToPath(new URL('../../docs/assets/videos/', import.meta.url)), linked,
      process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(recordingOutputDirectory(linked), /outside the repository/);
    await assert.rejects(capture({}, { videoPath: join(linked, 'partial.webm') }, async () => {}), /outside the repository/);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('recording rejects repository-targeting and dangling video-file symlinks before page work', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'recording-symlink-test-'));
  try {
    const linked = join(directory, 'linked.webm');
    try {
      await symlink(fileURLToPath(new URL('../../docs/assets/videos/signin-create-building.webm', import.meta.url)), linked, 'file');
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
      context.skip('Operating system does not permit file symbolic links.');
      return;
    }
    await assert.rejects(capture({}, { videoPath: linked }, async () => {}), /outside the repository/);
    const dangling = join(directory, 'dangling.webm');
    await symlink(join(directory, 'missing.webm'), dangling, 'file');
    await assert.rejects(capture({}, { videoPath: dangling }, async () => {}), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('recording diagnostics omit OIDC queries and fragments while preserving actionable paths', () => {
  const diagnostic = 'Navigation to "https://issuer.example/callback?code=private-code&state=private-state#token" failed\nat http://localhost:5099/?buildingId=demo';
  const sanitized = sanitizeDiagnostic(diagnostic);
  assert.equal(sanitized, 'Navigation to "https://issuer.example/callback" failed\nat http://localhost:5099/');
  assert.doesNotMatch(sanitized, /private-code|private-state|#token/);
});

test('created building cleanup IDs can be persisted before editor navigation fails', async () => {
  await assert.rejects(createBuilding({}, 'http://localhost:5099', 'Studio test'), /onBuildingCreated/);
  const directory = await mkdtemp(join(tmpdir(), 'recording-manifest-test-'));
  const id = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const page = {
    goto: async () => {},
    waitForResponse: async () => ({ ok: () => true, json: async () => ({ id }) }),
    getByRole: role => ({
      click: async () => {}, fill: async () => {},
      waitFor: async () => { assert.equal(role, 'heading'); throw new Error('Editor failed'); }
    })
  };
  try {
    const manifest = join(directory, 'created-buildings.json');
    await assert.rejects(createBuilding(page, 'http://localhost:5099', 'Studio test', undefined,
      async building => writeFile(manifest, JSON.stringify([building]))), /Editor failed/);
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')), [{ id, name: 'Studio test' }]);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('recording framing centers all targets and refuses oversized or horizontally clipped targets', async () => {
  let scroll = 0;
  const page = { evaluate: async (fn, offset) => {
    if (offset === undefined) return { width: 1600, height: 1200 };
    scroll += offset;
  } };
  const target = box => ({ waitFor: async () => {}, boundingBox: async () => ({ ...box, y: box.y - scroll }) });
  const plan = target({ x: 300, y: 900, width: 800, height: 500 });
  const properties = target({ x: 1150, y: 1000, width: 400, height: 500 });
  await frame(page, plan, properties);
  assert.equal(scroll, 600);
  await assert.rejects(frame(page, target({ x: 0, y: 0, width: 400, height: 1200 })), /do not fit/);
  await assert.rejects(frame(page, target({ x: 1500, y: 900, width: 200, height: 100 })), /clipped/);
});

test('recording places each light in the selected room without reselecting the tool', async () => {
  const steps = [];
  const plan = {
    waitFor: async () => {},
    boundingBox: async () => ({ x: 0, y: 0, width: 800, height: 600 }),
    evaluate: async (_fn, position) => ({ x: position.x * 2, y: position.z * 2 }),
    click: async ({ position }) => steps.push(position)
  };
  const page = {
    evaluate: async (_fn, offset) => offset === undefined ? { width: 1600, height: 1200 } : undefined,
    locator: () => plan,
    getByRole: (role, options) => ({
      click: async () => steps.push(options.name),
      getByRole: (_childRole, childOptions) => ({ click: async () => steps.push(childOptions.name) })
    })
  };
  await placeLights(page, 'Warehouse', [{ x: 2, z: 2 }, { x: 5, z: 6 }]);
  assert.deepEqual(steps, ['Room: Warehouse', 'Add light', { x: 4, y: 4 }, { x: 10, y: 12 }]);
});

test('recording viewport compensates for browser zoom and rejects an uncorrectable viewport', async () => {
  let viewport;
  const page = {
    setViewportSize: async value => { viewport = value; },
    evaluate: async () => ({ width: viewport.width * 2, height: viewport.height * 2 })
  };
  await recordingViewport(page);
  assert.deepEqual(viewport, { width: 800, height: 600 });
  page.evaluate = async () => ({ width: 2000, height: 2000 });
  await assert.rejects(recordingViewport(page), /Could not establish/);
});

test('recording always finalizes a partial video when a scenario assertion fails', async () => {
  const steps = [];
  const page = {
    setViewportSize: async () => {},
    waitForFunction: async () => {},
    evaluate: async fn => fn.toString().includes('visibilityState') ? 'visible' : { width: 1600, height: 1200 },
    screenshot: async () => {
      const png = Buffer.alloc(24);
      png.writeUInt32BE(1000, 16);
      png.writeUInt32BE(750, 20);
      return png;
    },
    screencast: {
      start: async options => {
        assert.deepEqual(options.size, { width: 1000, height: 750 });
        steps.push('start');
      },
      showActions: async () => steps.push('actions'),
      stop: async () => steps.push('stop')
    }
  };
  const directory = await mkdtemp(join(tmpdir(), 'recording-partial-test-'));
  try {
    await assert.rejects(capture(page, { videoPath: join(directory, 'partial.webm') }, async () => {
      throw new Error('Scenario failed');
    }), /Scenario failed/);
    assert.deepEqual(steps, ['start', 'actions', 'stop']);
    steps.length = 0;
    await capture(page, { videoPath: join(directory, 'without-actions.webm'), showActions: false }, async () => {});
    assert.deepEqual(steps, ['start', 'stop']);
  } finally {
    await rm(directory, { recursive: true });
  }
});

const siteUrls = {
  simulatorUrl: 'http://localhost:5082/building-control/?buildingId=0195b7d0-96d1-7b11-9d8a-7744b0d1c516',
  instrumentationUrl: 'http://localhost:5082/instrumentation/?buildingId=0195b7d0-96d1-7b11-9d8a-7744b0d1c516'
};

test('recording camera uses the simulator floor preset at desktop and mobile widths', async () => {
  for (const width of [320, 1280]) {
    const camera = await recordingCamera(width, 600, 800);
    assert.equal(camera.fieldOfView, fieldOfViewForAspect(600 / 800));
    assert.deepEqual(camera.preset, selectedFloorCamera(2, width));
  }
});

test('recording selects the office using the current simulator canvas and room controls', async () => {
  const steps = [];
  const canvas = {
    evaluate: async () => ({ viewportWidth: 1280, canvasWidth: 800, canvasHeight: 600 }),
    click: async options => steps.push(['canvas', options.position])
  };
  const page = {
    locator: selector => { assert.equal(selector, 'canvas.simulator-canvas'); return canvas; },
    getByRole: (role, options) => {
      if (role === 'button') return {
        click: async () => steps.push(['floor']),
        getAttribute: async () => 'true'
      };
      assert.equal(role, 'region');
      assert.equal(options.name, 'Room controls');
      return { getByRole: (headingRole, headingOptions) => {
        assert.equal(headingRole, 'heading');
        assert.deepEqual(headingOptions, { name: 'Floor 2 — Meeting Office', exact: true });
        return { waitFor: async () => steps.push(['verified']) };
      } };
    }
  };
  await selectFloor2OfficeA(page);
  assert.equal(steps[0][0], 'floor');
  assert.equal(steps[1][0], 'canvas');
  assert.ok(steps[1][1].x > 400 && steps[1][1].x < 800);
  assert.ok(steps[1][1].y > 0 && steps[1][1].y < 600);
  assert.deepEqual(steps[2], ['verified']);
});

test('baseline room selection opens the MUI menu and chooses the stable room ID', async () => {
  for (const visible of [true, false]) {
    const steps = [];
    const page = {
      locator: selector => {
        assert.equal(selector, '.accessible-controls summary');
        return { click: async () => steps.push('expand') };
      },
      getByRole: (role, options) => {
        if (role === 'combobox') {
          assert.equal(options.name, 'Room sensor');
          return { isVisible: async () => visible, click: async () => steps.push('open') };
        }
        assert.equal(role, 'listbox');
        return { locator: selector => {
          assert.equal(selector, '[data-value="floor-1-main"]');
          return { click: async () => steps.push('select') };
        } };
      }
    };
    await selectBaselineRoom(page);
    assert.deepEqual(steps, visible ? ['open', 'select'] : ['expand', 'open', 'select']);
  }
});

test('room controls use labeled checkboxes and verify the resulting state', async () => {
  for (const name of ['Presence', 'Sensor fault']) {
    const steps = [];
    let checked = true;
    const checkedLocator = {};
    const page = { waitForTimeout: async duration => steps.push(['hold', duration]), locator: selector => {
      assert.equal(selector, ':checked');
      return checkedLocator;
    }, getByRole: (role, options) => {
      assert.equal(role, 'region');
      assert.equal(options.name, 'Room controls');
      return { getByRole: (controlRole, controlOptions) => {
        assert.equal(controlRole, 'checkbox');
        assert.deepEqual(controlOptions, { name, exact: true });
        return {
          scrollIntoViewIfNeeded: async () => steps.push('visible'),
          hover: async () => steps.push('hover'),
          click: async () => steps.push('click'),
          and: locator => {
            assert.equal(locator, checkedLocator);
            return { waitFor: async options => {
              assert.deepEqual(options, { state: 'attached' });
              if (!checked) throw new Error('checkbox not checked');
              steps.push('checked');
            } };
          }
        };
      } };
    } };
    const expected = { occupied: 1 };
    const verify = async (counts, label) => {
      assert.equal(counts, expected);
      assert.equal(label, 'activation');
      steps.push('verify');
    };
    await activateRoomControl(page, name, verify, expected, 'activation');
    assert.deepEqual(steps, ['visible', 'hover', ['hold', 1500], 'click', 'verify', 'checked', ['hold', 3000]]);
    checked = false;
    await assert.rejects(activateRoomControl(page, name, verify, expected, 'activation'),
      /checkbox not checked/);
  }
});

test('shows every floor layout and returns to Floor 3', async () => {
  const steps = [];
  const page = {
    getByRole: (role, { name }) => ({
      click: async () => steps.push(Number(name.source.match(/\d+/)[0])),
      getAttribute: async () => 'true'
    }),
    waitForTimeout: async duration => steps.push(duration)
  };
  await showFloorLayouts(page);
  assert.deepEqual(steps, [1, 2000, 2, 2000, 3, 2000, 4, 2000, 3, 2000]);
});

test('reports a floor selection failure during the walkthrough', async () => {
  const page = {
    getByRole: () => ({ click: async () => {}, getAttribute: async () => 'false' }),
    waitForTimeout: async () => {}
  };
  await assert.rejects(showFloorLayouts(page), /Floor 1 selection failed/);
});

test('holds the verified dashboard update for five seconds', async () => {
  const steps = [];
  const expected = { occupied: 2, faults: 0, lights: 7 };
  await showDashboardUpdate(
    { waitForTimeout: async duration => steps.push(['hold', duration]) },
    async (counts, label) => steps.push(['verify', counts, label]),
    expected,
    'presence'
  );
  assert.deepEqual(steps, [['verify', expected, 'presence'], ['hold', 5000]]);
});

test('shows the occupancy scenario and holds the resulting lights before the dashboard', async () => {
  const steps = [];
  const button = {
    waitFor: async () => steps.push('ready'),
    scrollIntoViewIfNeeded: async () => steps.push('visible'),
    hover: async () => steps.push('hover')
  };
  const counts = { occupied: 5, faults: 0 };
  const page = {
    evaluate: async () => steps.push('paint'),
    getByRole: (role, { name }) => name === 'All floors'
      ? { click: async () => steps.push('all floors') }
      : button,
    screencast: { showChapter: async title => steps.push(title) },
    waitForTimeout: async duration => steps.push(duration)
  };
  const result = await showOccupancyScenario(
    page,
    async (target, path) => {
      assert.equal(target, button);
      steps.push(path);
    },
    async matches => {
      assert.ok(matches(counts));
      assert.ok(!matches({ occupied: 3, faults: 0 }));
      assert.ok(!matches({ occupied: 5, faults: 1 }));
      steps.push('verified');
      return counts;
    }
  );
  assert.equal(result, counts);
  assert.deepEqual(steps, ['all floors', 'ready', 'visible', 'paint', 500, 'Occupancy demo', 'hover', 1500,
    '/api/scenarios/occupancy', 'verified', 6000]);
});

test('upcoming scenario chapters wait for the control page to paint, not the preceding instrumentation hold', async () => {
  const steps = [];
  const control = {
    waitFor: async options => {
      assert.deepEqual(options, { state: 'visible' });
      steps.push('control ready');
    },
    scrollIntoViewIfNeeded: async () => steps.push('control in view')
  };
  const page = {
    evaluate: async () => steps.push('control painted'),
    waitForTimeout: async duration => steps.push(['hold', duration]),
    screencast: { showChapter: async title => steps.push(title) }
  };
  await showScenarioChapter(page, 'Sensor fault', control);
  assert.deepEqual(steps, ['control ready', 'control in view', 'control painted',
    ['hold', 500], 'Sensor fault']);
  control.waitFor = async () => { throw new Error('Control page not ready'); };
  await assert.rejects(showScenarioChapter(page, 'Occupancy', control), /not ready/);
  assert.equal(steps.at(-1), 'Sensor fault');
});

test('recording requests target only the building selected in the site URL', () => {
  const id = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  assert.equal(recordingApiPath(`http://localhost:5082/building-control/?buildingId=${id}`,
    '/api/controllers'), `/api/building-control/buildings/${id}/controllers`);
  assert.throws(() => recordingApiPath('http://localhost:5082/building-control/', '/api/controllers'),
    /valid buildingId/);
  assert.throws(() => recordingApiPath('http://localhost:5082/?buildingId=bad', '/api/controllers'),
    /valid buildingId/);
  assert.throws(() => recordingApiPath(`http://localhost:5082/?buildingId=${id}`, '/auth/logout'),
    /simulator API path/);
});

test('rejects incomplete screencast support before changing simulator state', async () => {
  const methods = ['start', 'stop', 'showChapter'];
  for (const missing of methods) {
    const screencast = Object.fromEntries(methods.map(method => [method, () => {}]));
    delete screencast[missing];
    let visited = false;
    const page = { screencast, evaluate: () => { visited = true; } };
    await assert.rejects(captureBuildingLightingDemo(page, 'output'), /screencast support/);
    assert.equal(visited, false);
  }
});

test('rejects missing or mismatched recording targets before visiting either site', async () => {
  const page = {
    screencast: Object.fromEntries(['start', 'stop', 'showChapter'].map(method => [method, () => {}])),
    goto: async () => assert.fail('Invalid targets must not change simulator state.')
  };
  await assert.rejects(captureBuildingLightingDemo(page, 'output'), /site URLs are required/);
  await assert.rejects(captureBuildingLightingDemo(page, 'output', {
    ...siteUrls, instrumentationUrl: siteUrls.instrumentationUrl.replace('c516', 'c517')
  }), /same building on the same origin/);
  await assert.rejects(captureBuildingLightingDemo(page, 'output', {
    ...siteUrls, instrumentationUrl: siteUrls.instrumentationUrl.replace('5082', '5083')
  }), /same building on the same origin/);
});

test('a full rotation drags horizontally by the canvas height for the requested duration', async () => {
  for (const duration of [4000, 5000]) {
    const moves = [];
    let time = 0;
    let dragStart;
    let dragEnd;
    let pressed = false;
    const page = {
      mouse: {
        move: async (x, y) => { moves.push({ x, y, pressed }); time += 80; },
        down: async () => { pressed = true; dragStart = time; },
        up: async () => { dragEnd = time; pressed = false; }
      },
      waitForTimeout: async delay => { time += delay; }
    };
    const clock = { now: () => time };
    if (duration === 4000) await rotateFullTurn(page, { x: 100, y: 50, width: 900, height: 560 }, clock);
    else await rotateFullTurn(page, { x: 100, y: 50, width: 900, height: 560 }, clock, duration);
    assert.equal(moves.at(-1).x - moves[0].x, 560);
    assert.ok(moves.slice(1).every(move => move.y === moves[0].y && move.pressed));
    assert.ok(moves.length >= 20 && dragEnd - dragStart >= duration && dragEnd - dragStart <= duration + 200,
      'rotation should remain smooth and take the requested duration even when mouse movement is slow');
    assert.equal(pressed, false);
  }
});

test('recording address strip shows the current URL without duplicating it', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'http://localhost:5080/', runScripts: 'outside-only'
  });
  const page = { evaluate: async action => dom.window.eval(`(${action})()`) };
  await showSiteAddress(page);
  dom.reconfigure({ url: 'http://localhost:5080/instrumentation/' });
  await showSiteAddress(page);
  assert.equal(dom.window.document.querySelectorAll('#recording-site-address').length, 1);
  assert.equal(dom.window.document.querySelector('[aria-label="Site address"]').textContent, 'http://localhost:5080/instrumentation/');
  dom.window.close();
});

test('a full rotation rejects a canvas too narrow for the drag', async () => {
  await assert.rejects(rotateFullTurn({}, { x: 0, y: 0, width: 300, height: 560 }), /too narrow/);
});

test('captures the overview and waits for current dashboard light counts', async () => {
  let occupied = false;
  let selectedFloor = 'Floor 3';
  let lightReads = 0;
  const screenshotViews = [];
  const page = {
    url: () => 'http://localhost:5082/building-control/?buildingId=0195b7d0-96d1-7b11-9d8a-7744b0d1c516',
    screencast: Object.fromEntries(
      ['start', 'stop', 'showActions', 'showChapter'].map(method => [method, async () => {}])
    ),
    evaluate: async (fn, argument) => {
      const source = fn.toString();
      if (source.includes('visibilityState')) return 'visible';
      if (argument?.apiPath?.endsWith('/controllers')) {
        return [{ faults: [], rooms: [{ presence: occupied, lightStrips: Array(6).fill({ isOn: occupied }) }] }];
      }
    },
    goto: async () => {},
    waitForResponse: async () => ({ ok: () => true }),
    waitForTimeout: async () => {},
    getByRole: (role, { name } = {}) => role === 'listbox' ? {
      locator: selector => {
        assert.equal(selector, '[data-value="floor-1-main"]');
        return { click: async () => {} };
      }
    } : ({
      click: async () => {
        if (name === 'Reset building') occupied = false;
        if (name === 'Trigger selected room sensor') occupied = true;
        if (name === 'All floors') selectedFloor = name;
      },
      isVisible: async () => true,
      waitFor: async () => {}
    }),
    getByText: () => ({ waitFor: async () => {} }),
    locator: () => ({
      filter: ({ hasText }) => ({
        locator: () => ({
          textContent: async () => {
            if (hasText === 'Occupied rooms') return '1';
            if (hasText === 'Active faults') return '0';
            lightReads++;
            return lightReads === 1 ? '0' : '6';
          }
        })
      })
    }),
    screenshot: async ({ path }) => {
      screenshotViews.push({ path, selectedFloor, lightReads });
      if (path.endsWith('lighting-instrumentation.png')) throw new Error('stop after screenshots');
    }
  };
  await assert.rejects(captureBuildingLightingDemo(page, 'output', siteUrls), /stop after screenshots/);
  assert.equal(screenshotViews[0].selectedFloor, 'All floors');
  assert.match(screenshotViews[0].path, /(?:^|[\\/])building-control\.png$/);
  assert.ok(screenshotViews[1].lightReads >= 2);
});

test('restores the baseline if initial reset fails', async () => {
  const requests = [];
  let stateReads = 0;
  const page = {
    url: () => 'http://localhost:5082/building-control/?buildingId=0195b7d0-96d1-7b11-9d8a-7744b0d1c516',
    screencast: Object.fromEntries(
      ['start', 'stop', 'showActions', 'showChapter'].map(method => [method, async () => {}])
    ),
    evaluate: async (action, path) => {
      if (typeof path === 'string') return path;
      stateReads++;
      if (stateReads === 1) return 'visible';
      if (stateReads === 2) return [];
      return [{ faults: [], rooms: [{ presence: true, lightStrips: Array(6).fill({ isOn: true }) }] }];
    },
    goto: async () => {},
    waitForResponse: async () => {
      const failed = requests.length === 0;
      requests.push(failed ? 500 : 200);
      return { ok: () => !failed, status: () => failed ? 500 : 200 };
    },
    getByRole: role => role === 'listbox' ? {
      locator: selector => {
        assert.equal(selector, '[data-value="floor-1-main"]');
        return { click: async () => {} };
      }
    } : ({
      click: async () => {},
      isVisible: async () => true
    })
  };
  await assert.rejects(captureBuildingLightingDemo(page, 'output', siteUrls), /Resetting the building failed: HTTP 500/);
  assert.deepEqual(requests, [500, 200, 200]);
});

test('records scoped scenarios in order, then stops recording before restoring the baseline', async context => {
  let time = 0;
  context.mock.method(globalThis.performance, 'now', () => { time += 250; return time; });
  let currentUrl = siteUrls.simulatorUrl;
  let baseline = false;
  let presence = false;
  let fault = false;
  let occupancy = false;
  const steps = [];
  const pendingResponses = [];
  const api = '/api/building-control/buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const counts = () => ({
    occupied: occupancy ? 5 : Number(baseline) + Number(presence && !fault),
    faults: Number(fault),
    lights: occupancy ? 20 : Number(baseline) * 6 + Number(presence)
  });
  const mutate = (name, path) => {
    steps.push(name);
    if (name === 'reset') { baseline = false; presence = false; fault = false; occupancy = false; }
    if (name === 'baseline') baseline = true;
    if (name === 'presence') presence = true;
    if (name === 'fault') fault = true;
    if (name === 'occupancy') { occupancy = true; fault = false; }
    const response = {
      ok: () => true,
      request: () => ({ method: () => 'POST' }),
      url: () => `http://localhost:5082${api}${path}`
    };
    for (const waiting of pendingResponses.splice(0)) {
      assert.ok(waiting.matches(response), 'the orchestrator must await the selected building API');
      waiting.resolve(response);
    }
  };
  const control = name => ({
    click: async () => {
      if (name === 'Reset building') mutate('reset', '/scenarios/reset');
      if (name === 'Trigger selected room sensor') mutate('baseline', '/rooms/floor-1-main/sensor/trigger');
      if (name === 'Presence') mutate('presence', '/rooms/floor-2-office-a/presence');
      if (name === 'Sensor fault') mutate('fault', '/rooms/floor-2-office-a/fault');
      if (name === 'Occupancy demo') mutate('occupancy', '/scenarios/occupancy');
    },
    isVisible: async () => true,
    getAttribute: async () => 'true',
    waitFor: async () => {},
    scrollIntoViewIfNeeded: async () => {},
    hover: async () => {},
    and: () => ({ waitFor: async () => assert.ok(name === 'Presence' ? presence : fault) }),
    getByRole: (role, options) => control(options.name),
    locator: () => ({ click: async () => {} })
  });
  const canvas = {
    scrollIntoViewIfNeeded: async () => {},
    boundingBox: async () => ({ x: 100, y: 50, width: 900, height: 560 }),
    evaluate: async () => ({ viewportWidth: 1280, canvasWidth: 900, canvasHeight: 560 }),
    click: async () => {}
  };
  const page = {
    url: () => currentUrl,
    goto: async url => { currentUrl = url; },
    waitForTimeout: async () => {},
    waitForResponse: matches => new Promise(resolve => pendingResponses.push({ matches, resolve })),
    evaluate: async (action, argument) => {
      const source = action.toString();
      if (source.includes('visibilityState')) return 'visible';
      if (source.includes('innerWidth')) return { width: 1280, height: 900 };
      if (argument?.apiPath) {
        assert.equal(argument.apiPath, `${api}/controllers`);
        const actual = counts();
        return [{
          faults: Array(actual.faults).fill({}),
          rooms: Array.from({ length: Math.max(1, actual.occupied) }, (_, index) => ({
            presence: index < actual.occupied,
            lightStrips: index === 0 ? Array(actual.lights).fill({ isOn: true, isFaulted: false }) : []
          }))
        }];
      }
    },
    getByRole: (role, options) => control(options?.name),
    getByText: () => control('text'),
    locator: selector => selector === 'canvas.simulator-canvas' ? canvas : ({
      ...control(selector),
      filter: ({ hasText }) => ({
        locator: () => ({
          textContent: async () => String(counts()[{
            'Occupied rooms': 'occupied', 'Active faults': 'faults', 'Lights on': 'lights'
          }[hasText]])
        })
      })
    }),
    screenshot: async () => {},
    mouse: Object.fromEntries(['move', 'down', 'up', 'wheel'].map(method => [method, async () => {}])),
    screencast: {
      start: async () => steps.push('start'),
      stop: async () => steps.push('stop'),
      showChapter: async title => {
        assert.equal(currentUrl, siteUrls.simulatorUrl, 'next-scenario chapters must not appear on instrumentation');
        steps.push(title);
      }
    }
  };
  await captureBuildingLightingDemo(page, 'output', siteUrls);
  assert.deepEqual(steps, [
    'reset', 'baseline', 'start',
    'Presence updates instrumentation', 'presence',
    'Sensor fault updates instrumentation', 'fault',
    'Occupancy demo', 'occupancy', 'stop', 'reset', 'baseline'
  ]);
  assert.deepEqual(counts(), { occupied: 1, faults: 0, lights: 6 });
  assert.equal(pendingResponses.length, 0);
});
