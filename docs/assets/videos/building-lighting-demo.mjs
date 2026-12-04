import { capture, frame, openViewer, recordingViewport, verifyMetrics } from './recording.mjs';

export async function run(page, options) {
  const { baseUrl, buildingId } = options;
  if (!buildingId) throw new Error('Supply the isolated four-floor community buildingId.');
  await recordingViewport(page);
  await openViewer(page, baseUrl, buildingId);
  await page.getByRole('button', { name: 'Reset building', exact: true }).click();
  await page.getByRole('button', { name: 'Split view', exact: true }).click();
  await verifyMetrics(page, { 'Occupied rooms': 0, 'Lights on': 0, 'Active faults': 0 });
  await frame(page, page.locator('canvas.simulator-canvas'), page.locator('.summary-grid'));
  return capture(page, options, async ({ chapter, hold }) => {
    await chapter('Building overview and live monitoring');
    await hold();
    await page.getByRole('button', { name: 'Floors & scenarios', exact: true }).click();
    await page.getByRole('button', { name: /^Floor 3/ }).click();
    const room = page.getByRole('region', { name: 'Room controls', exact: true });
    await room.getByRole('heading', { name: 'Floor 3 — Collaboration Space', exact: true }).waitFor();
    await frame(page, page.locator('canvas.simulator-canvas'), room, page.locator('.summary-grid'));
    await chapter('Presence - six lights, one occupied room');
    await room.getByRole('checkbox', { name: 'Presence', exact: true }).click();
    await verifyMetrics(page, { 'Occupied rooms': 1, 'Lights on': 6, 'Active faults': 0 });
    await hold();
    await chapter('Sensor fault - live fault observation');
    await room.getByRole('checkbox', { name: 'Sensor fault', exact: true }).click();
    await verifyMetrics(page, { 'Occupied rooms': 0, 'Lights on': 6, 'Active faults': 1 });
    await hold();
    await page.goto(`${baseUrl}/instrumentation/?buildingId=${buildingId}`);
    const pause = page.getByRole('button', { name: 'Pause', exact: true });
    await frame(page, pause, page.locator('.traffic-analytics-card').first(), page.locator('.traffic-analytics-card').last());
    await chapter('HTTP response time and poll reliability');
    await hold();
    await pause.click();
    await page.getByRole('button', { name: 'Resume', exact: true }).waitFor();
    await frame(page, page.locator('.traffic-timeline-scroll'));
    await chapter('Paused traffic timeline - all controller lanes');
    await hold();
    const resume = page.getByRole('button', { name: 'Resume', exact: true });
    await frame(page, resume);
    await chapter('Resume live traffic');
    await resume.click();
    await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    await frame(page, page.locator('.traffic-timeline-scroll'));
    await hold();
    return { occupied: 0, lights: 6, faults: 1, traffic: 'resumed' };
  });
}
