import { activate, addRoom, capture, createBuilding, defaultRecordingNameSuffix, frame, openViewer, placeLight, showBuildingDashboard, verifyMetrics } from './recording.mjs';
import { rotateFullTurn } from './record-demo.mjs';

async function rotateViewer(page, buildingName) {
  const canvas = page.locator('canvas.simulator-canvas');
  await frame(page, page.getByRole('heading', { name: buildingName, exact: true }), canvas);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('The building canvas is not visible.');
  await rotateFullTurn(page, box, undefined, 5000);
}

export async function showSensorFault(page, room, { chapter, hold }) {
  await chapter('Sensor fault - live fault observation');
  await room.getByRole('checkbox', { name: 'Sensor fault', exact: true }).click();
  await verifyMetrics(page, { 'Occupied rooms': 0, 'Lights on': 6, 'Active faults': 1 });
  await frame(page, page.locator('canvas.simulator-canvas'), room, page.locator('.summary-grid'));
  await hold(1200);
  await chapter('Explore the instrumentation dashboard');
  await frame(page, page.locator('.traffic-analytics-card').first());
  await hold(1200);
  await frame(page, page.locator('.traffic-timeline-scroll'));
  await hold(1200);
  const faultedController = page.locator('.controller-card').filter({
    has: page.getByRole('heading', { name: 'Floor 3', exact: true })
  });
  await faultedController.locator('.fault-callout').waitFor();
  await frame(page, faultedController);
  await hold(1200);
  await frame(page, page.locator('.events-panel'));
  await hold(1200);
}

export async function run(page, options) {
  const { baseUrl, nameSuffix = defaultRecordingNameSuffix } = options;
  const studioLocation = { latitude: 51.8139, longitude: -8.3986 };
  const communityLocation = { latitude: 51.81412, longitude: -8.39825 };
  const studioName = `Studio ${nameSuffix}`;
  const communityName = `Community Centre ${nameSuffix}`;
  if (!nameSuffix) throw new Error('Supply a nonempty nameSuffix for the two new demo buildings.');
  if (page.url() !== baseUrl && page.url() !== `${baseUrl}/`) await page.goto(baseUrl);
  await page.getByRole('heading', { name: 'Manage your building systems', exact: true }).waitFor();
  return capture(page, options, async ({ chapter, hold }) => {
    await page.getByRole('link', { name: 'Sign in', exact: true }).first().click();
    await page.getByRole('button', { name: 'Account menu', exact: true }).waitFor();
    const listOnly = page.getByRole('button', { name: 'Use list only', exact: true });
    if (await listOnly.isVisible()) await listOnly.click();
    await page.getByRole('heading', { name: 'Your buildings', exact: true }).waitFor();
    const studioId = await createBuilding(page, baseUrl, studioName, studioLocation, options.onBuildingCreated);
    const dimensions = page.locator('[data-form="building"]');
    await dimensions.getByRole('spinbutton', { name: 'Building width (m)', exact: true }).fill('10');
    await dimensions.getByRole('spinbutton', { name: 'Building depth (m)', exact: true }).fill('8');
    await dimensions.getByRole('button', { name: 'Apply', exact: true }).click();
    await addRoom(page, 'Studio', 1, 1, 8, 6);
    await placeLight(page, 'Studio', 5, 4);
    await hold(400);
    const studio = await activate(page, 1);
    if (studio.floors[0].rooms.length !== 1 || studio.floors[0].rooms[0].lights.length !== 1) {
      throw new Error('Expected one studio room and one light.');
    }
    await openViewer(page, baseUrl, studioId);
    await rotateViewer(page, studioName);
    await showBuildingDashboard(page, baseUrl, studioId, studioName, studioLocation, 1, nameSuffix);
    await hold(1200);
    const communityId = await createBuilding(page, baseUrl, communityName, communityLocation, options.onBuildingCreated);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Start with default building', exact: true }).click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[data-form="building"] input')].some(input => input.value === '4'));
    if (await page.getByRole('spinbutton', { name: 'Number of floors', exact: true }).inputValue() !== '4') {
      throw new Error('The default building must have four floors.');
    }
    const floor = page.getByRole('combobox', { name: 'Floor', exact: true });
    for (const number of [1, 4]) {
      await floor.click();
      await page.getByRole('option', { name: `Floor ${number}`, exact: true }).click();
      await frame(page, page.locator('svg.editor-plan'), floor);
      await page.waitForTimeout(options.record === false ? 100 : 500);
    }
    await activate(page, 4);
    await showBuildingDashboard(page, baseUrl, communityId, communityName, communityLocation, 4, nameSuffix);
    await hold(1200);
    await openViewer(page, baseUrl, communityId);
    await page.getByRole('button', { name: /^Floor 3/ }).click();
    await rotateViewer(page, communityName);
    await page.getByRole('button', { name: 'Split view', exact: true }).click();
    const room = page.getByRole('region', { name: 'Room controls', exact: true });
    await room.getByRole('heading', { name: 'Floor 3 — Collaboration Space', exact: true }).waitFor();
    await frame(page, page.locator('canvas.simulator-canvas'), room, page.locator('.summary-grid'));
    await chapter('Split view - presence updates live monitoring');
    await room.getByRole('checkbox', { name: 'Presence', exact: true }).click();
    await verifyMetrics(page, { 'Occupied rooms': 1, 'Lights on': 6, 'Active faults': 0 });
    await frame(page, page.locator('canvas.simulator-canvas'), room, page.locator('.summary-grid'));
    await hold(800);
    await showSensorFault(page, room, { chapter, hold });
    await page.getByRole('link', { name: 'Buildings', exact: true }).first().click();
    await page.getByRole('button', { name: 'Account menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Users & access', exact: true }).click();
    await page.getByRole('heading', { name: 'Users & access', exact: true }).waitFor();
    await page.getByRole('link', { name: 'Users', exact: true }).click();
    await page.getByRole('heading', { name: 'Users', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Refresh users', exact: true }).waitFor();
    await frame(page, page.locator('.people-access-page'));
    await chapter('Users and building access');
    await hold(800);
    await page.getByRole('link', { name: 'Building access', exact: true }).click();
    await page.getByRole('tab', { name: 'Members', exact: true }).waitFor();
    await page.getByRole('button', { name: /^Modify member / }).waitFor();
    await frame(page, page.getByRole('region', { name: 'Building access', exact: true }));
    await hold(800);
    await page.getByRole('tab', { name: /Invitations/ }).click();
    await page.getByText('No pending invitations.', { exact: true }).waitFor();
    await frame(page, page.getByRole('tabpanel', { name: 'Invitations', exact: true }));
    await hold(800);
    return { studioId, communityId, studioFloors: 1, communityFloors: 4 };
  });
}
