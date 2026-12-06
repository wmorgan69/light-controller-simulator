export const defaultRecordingNameSuffix = 'Carrigaline';

export async function frame(page, ...locators) {
  for (const locator of locators) await locator.waitFor({ state: 'visible' });
  const boxes = await Promise.all(locators.map(locator => locator.boundingBox()));
  if (boxes.some(box => !box)) throw new Error('A recording target is missing.');
  const top = Math.min(...boxes.map(box => box.y));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  if (bottom - top > viewport.height - 48) throw new Error('Recording targets do not fit vertically.');
  await page.evaluate(offset => scrollBy(0, offset), top - (viewport.height - (bottom - top)) / 2);
  for (const locator of locators) {
    const box = await locator.boundingBox();
    if (!box || box.x < 0 || box.y < 0 || box.x + box.width > viewport.width ||
        box.y + box.height > viewport.height) throw new Error('A recording target is clipped.');
  }
}

export async function createBuilding(page, baseUrl, name, location, onBuildingCreated) {
  if (typeof onBuildingCreated !== 'function') throw new Error('Supply onBuildingCreated to persist cleanup IDs, or use the recording CLI.');
  await page.goto(baseUrl);
  await page.getByRole('button', { name: 'Add building', exact: true }).click();
  await page.getByRole('textbox', { name: 'New building name', exact: true }).fill(name);
  if (location) {
    await page.getByRole('spinbutton', { name: 'Latitude', exact: true }).fill(String(location.latitude));
    await page.getByRole('spinbutton', { name: 'Longitude', exact: true }).fill(String(location.longitude));
  }
  const responsePromise = page.waitForResponse(response => response.request().method() === 'POST' &&
    /\/api\/building-control\/buildings(?:\?|$)/.test(response.url()));
  const [, response] = await Promise.all([
    page.getByRole('button', { name: 'Create building and open editor', exact: true }).click(),
    responsePromise
  ]);
  if (!response.ok()) throw new Error(`Create building failed: HTTP ${response.status()}.`);
  const created = await response.json();
  if (typeof created.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(created.id)) {
    throw new Error('Create building returned an invalid ID.');
  }
  await onBuildingCreated({ id: created.id, name });
  await page.getByRole('heading', { name: 'Edit building', exact: true }).waitFor();
  const id = await page.evaluate(() => new URL(location.href).searchParams.get('buildingId'));
  if (id !== created.id) throw new Error('Editor does not match the created building ID.');
  return id;
}

export async function showBuildingDashboard(page, baseUrl, id, name, location, floors, nameSuffix) {
  await page.goto(`${baseUrl}/?buildingId=${id}`);
  await page.getByRole('searchbox', { name: 'Search buildings', exact: true }).fill(nameSuffix);
  const selected = page.getByRole('button', { name: `Select ${name}`, exact: true });
  await selected.waitFor();
  if (await selected.getAttribute('aria-pressed') !== 'true') throw new Error('Dashboard selected the wrong building.');
  const map = page.getByRole('region', { name: 'Building map', exact: true });
  await page.waitForFunction(() => document.querySelector('.building-map-viewport') ||
    [...document.querySelectorAll('.building-map-feedback [role="status"]')].some(element =>
      element.textContent.includes('The map is not loaded.')));
  if (await map.getByText('The map is not loaded. All building actions remain available in the searchable list.', { exact: true }).isVisible()) {
    await page.getByRole('button', { name: 'Map privacy', exact: true }).click();
    await page.getByRole('button', { name: 'Load map', exact: true }).click();
  }
  await map.locator('.cesium-widget canvas').waitFor();
  await map.getByRole('link', { name: '© MapTiler', exact: true }).waitFor();
  await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry =>
    entry.name.startsWith('https://api.maptiler.com/maps/') && entry.responseEnd > 0));
  const actual = await page.evaluate(async buildingId => {
    const response = await fetch('/api/building-control/buildings');
    if (!response.ok) throw new Error(`Dashboard verification: HTTP ${response.status}`);
    return (await response.json()).find(building => building.id === buildingId);
  }, id);
  if (!actual || actual.floorCount !== floors || actual.latitude !== location.latitude ||
      actual.longitude !== location.longitude) throw new Error('Dashboard building location or floor count is incorrect.');
  await frame(page, map, page.getByRole('listitem').filter({ has: selected }));
  const canvas = map.locator('.cesium-widget canvas');
  for (let attempt = 0; attempt < 50; attempt++) {
    const box = await canvas.boundingBox();
    if (!box) throw new Error('The map canvas is not visible.');
    const image = (await page.screenshot()).toString('base64');
    const terrainVisible = await page.evaluate(async ({ encoded, box }) => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const scale = bitmap.width / innerWidth;
      const surface = new OffscreenCanvas(Math.round(box.width * scale), Math.round(box.height * scale));
      const context = surface.getContext('2d');
      if (!context) throw new Error('Cannot inspect the captured map.');
      context.drawImage(bitmap, box.x * scale, box.y * scale, box.width * scale, box.height * scale,
        0, 0, surface.width, surface.height);
      bitmap.close();
      const { data, width, height } = context.getImageData(0, 0, surface.width, surface.height);
      let land = 0, samples = 0;
      const colors = new Set();
      for (let y = 16; y < height - 16; y += 16) for (let x = 16; x < width - 16; x += 16) {
        const index = (y * width + x) * 4;
        const [red, green, blue] = data.subarray(index, index + 3);
        samples++;
        // Carrigaline road imagery is light/green land, not the empty blue globe.
        if (red > 150 && green > 150 && blue > 100 && Math.abs(red - green) < 75 && blue < red + 30) {
          land++;
          colors.add(`${red >> 4}:${green >> 4}:${blue >> 4}`);
        }
      }
      return samples > 0 && land / samples > 0.25 && colors.size >= 20;
    }, { encoded: image, box });
    if (terrainVisible) return;
    await page.waitForTimeout(200);
  }
  throw new Error('Carrigaline road imagery did not render; refusing to record an empty blue map.');
}

export async function addRoom(page, name, x, z, width, depth) {
  const form = page.locator('[data-form="new-room"]');
  await frame(page, form);
  await form.getByRole('textbox', { name: 'Room name', exact: true }).fill(name);
  for (const [label, value] of Object.entries({
    'X (m)': x, 'Z (m)': z, 'Room width (m)': width, 'Room depth (m)': depth
  })) await form.getByRole('spinbutton', { name: label, exact: true }).fill(String(value));
  await form.getByRole('button', { name: 'Add room with these properties', exact: true }).click();
  await page.getByRole('button', { name: `Room: ${name}`, exact: true }).waitFor();
}

export async function placeLight(page, room, x, z) {
  await placeLights(page, room, [{ x, z }]);
}

export async function placeLights(page, room, positions) {
  await page.getByRole('button', { name: `Room: ${room}`, exact: true }).click();
  await page.getByRole('toolbar', { name: 'Plan tool' }).getByRole('button', { name: 'Add light', exact: true }).click();
  const plan = page.locator('svg.editor-plan');
  await frame(page, plan);
  for (const position of positions) {
    const point = await plan.evaluate((svg, coordinates) => {
      const p = svg.createSVGPoint();
      p.x = coordinates.x; p.y = coordinates.z;
      const result = p.matrixTransform(svg.getScreenCTM());
      const box = svg.getBoundingClientRect();
      return { x: result.x - box.x, y: result.y - box.y };
    }, position);
    await plan.click({ position: point });
  }
}

export async function activeDesign(page) {
  return page.evaluate(async () => {
    const id = new URL(location.href).searchParams.get('buildingId');
    const response = await fetch(`/api/building-control/buildings/${id}/building-editor`);
    if (!response.ok) throw new Error(`Editor verification: HTTP ${response.status}`);
    const state = await response.json();
    if (state.activationStatus !== 'active' || !state.activeDesign) throw new Error('Design is not active.');
    return state.activeDesign;
  });
}

export async function activate(page, floors) {
  const save = page.getByRole('button', { name: 'Save and activate', exact: true });
  await frame(page, save);
  await save.click();
  await page.getByRole('status').filter({ hasText: /^Saved design/ }).waitFor();
  await page.waitForFunction(async expected => {
    const id = new URL(location.href).searchParams.get('buildingId');
    const response = await fetch(`/api/building-control/buildings/${id}/building-editor`);
    if (!response.ok) throw new Error(`Activation verification: HTTP ${response.status}`);
    const state = await response.json();
    return state.activationStatus === 'active' && state.activeDesign?.floors.length === expected;
  }, floors);
  return activeDesign(page);
}

export async function openViewer(page, baseUrl, id) {
  await page.goto(`${baseUrl}/building-control/?buildingId=${id}`);
  await page.getByRole('button', { name: 'All floors', exact: true }).click();
  await frame(page, page.locator('canvas.simulator-canvas'));
}

export async function verifyMetrics(page, expected) {
  for (const [label, value] of Object.entries(expected)) {
    const metric = page.locator('.summary-card').filter({ hasText: label }).locator('.summary-value');
    await page.waitForFunction(({ label, value }) => {
      const card = [...document.querySelectorAll('.summary-card')].find(item => item.textContent.includes(label));
      return card?.querySelector('.summary-value')?.textContent.trim() === String(value);
    }, { label, value });
    await metric.waitFor({ state: 'visible' });
  }
}

export async function capture(page, { record = true, videoPath, showActions = true }, scenario) {
  if (record) {
    if (!videoPath || !isAbsolute(videoPath)) throw new Error('Supply an absolute videoPath outside the repository.');
    const directory = await recordingOutputDirectory(dirname(videoPath));
    const existing = await lstat(videoPath).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) {
      videoPath = await realpath(videoPath);
      await recordingOutputDirectory(dirname(videoPath));
    } else {
      videoPath = join(directory, basename(videoPath));
    }
  }
  await recordingViewport(page);
  await page.waitForFunction(() => document.visibilityState === 'visible', null, { timeout: 10000 });
  if (await page.evaluate(() => document.visibilityState) !== 'visible') throw new Error('Reveal the recording page first.');
  const chapter = async title => {
    if (record) await page.screencast.showChapter(title, { duration: 700 });
    else await page.waitForTimeout(100);
  };
  const hold = (milliseconds = 1200) => page.waitForTimeout(record ? milliseconds : 100);
  if (record) {
    const png = await page.screenshot();
    const dimension = offset => png[offset] * 16777216 + png[offset + 1] * 65536 + png[offset + 2] * 256 + png[offset + 3];
    const even = value => Math.floor(value / 2) * 2;
    await page.screencast.start({
      path: videoPath,
      size: { width: even(dimension(16)), height: even(dimension(20)) }
    });
  }
  try {
    if (record && showActions) await page.screencast.showActions();
    return await scenario({ chapter, hold });
  } finally {
    if (record) await page.screencast.stop();
  }
}
export async function recordingViewport(page) {
  await page.setViewportSize({ width: 1600, height: 1200 });
  const actual = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  if (actual.width !== 1600 || actual.height !== 1200) {
    await page.setViewportSize({
      width: Math.round(1600 * 1600 / actual.width),
      height: Math.round(1200 * 1200 / actual.height)
    });
  }
  const corrected = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  if (corrected.width !== 1600 || corrected.height !== 1200) throw new Error('Could not establish a 1600 x 1200 CSS viewport.');
}

import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, relative, resolve, join, sep } from 'node:path';
import { lstat, realpath, stat } from 'node:fs/promises';

export async function recordingOutputDirectory(directory) {
  const output = await realpath(resolve(directory));
  if (!(await stat(output)).isDirectory()) throw new Error('The output directory does not exist.');
  const root = await realpath(fileURLToPath(new URL('../../../', import.meta.url)));
  const within = relative(root, output);
  if (within === '' || (!isAbsolute(within) && within !== '..' && !within.startsWith(`..${sep}`))) {
    throw new Error('Recording output must be outside the repository; use an existing session directory.');
  }
  return output;
}
