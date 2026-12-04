import { activate, activeDesign, addRoom, capture, createBuilding, frame, openViewer, placeLight, placeLights, recordingViewport } from './recording.mjs';

export async function run(page, options) {
  const { baseUrl, nameSuffix } = options;
  if (!nameSuffix) throw new Error('Supply a unique nameSuffix for the warehouse.');
  await recordingViewport(page);
  return capture(page, { ...options, showActions: false }, async ({ chapter, hold }) => {
    await chapter('Create the warehouse building');
    const buildingId = await createBuilding(page, baseUrl, `Warehouse ${nameSuffix}`, undefined, options.onBuildingCreated);
    const building = page.locator('[data-form="building"]');
    await frame(page, building);
    await building.getByRole('spinbutton', { name: 'Building width (m)', exact: true }).fill('24');
    await building.getByRole('spinbutton', { name: 'Building depth (m)', exact: true }).fill('12');
    await building.getByRole('button', { name: 'Apply', exact: true }).click();
    await chapter('Build the floor - warehouse and two offices');
    await addRoom(page, 'Warehouse', 0, 0, 14, 8);
    await hold(700);
    await addRoom(page, 'Operations Office', 18, 0, 6, 4);
    await hold(700);
    await addRoom(page, 'Manager Office', 18, 6, 6, 4);
    await hold(700);
    await chapter('Place ten lights');
    await placeLights(page, 'Warehouse', [2, 6].flatMap(z => [2, 5, 8, 11].map(x => ({ x, z }))));
    await placeLight(page, 'Operations Office', 21, 2);
    await placeLight(page, 'Manager Office', 21, 8);
    await hold(800);
    await page.getByRole('toolbar', { name: 'Plan tool' }).getByRole('button', { name: 'Select', exact: true }).click();
    const select = () => page.getByRole('button', { name: 'Room: Warehouse', exact: true }).click();
    await select();
    const plan = page.locator('svg.editor-plan');
    const properties = page.locator('[data-form="properties"]');
    const dimensions = async (width, depth) => {
      if (await properties.getByRole('spinbutton', { name: 'Room width (m)', exact: true }).inputValue() !== String(width) ||
          await properties.getByRole('spinbutton', { name: 'Room depth (m)', exact: true }).inputValue() !== String(depth)) {
        throw new Error(`Warehouse dimensions are not ${width} x ${depth}.`);
      }
    };
    await dimensions(14, 8);
    await frame(page, plan, properties);
    await hold(600);
    await chapter('Drag the inset resize grip - 14 x 8 to 16 x 10');
    const handle = page.getByRole('button', { name: 'Resize Warehouse', exact: true });
    const box = await handle.boundingBox();
    if (!box) throw new Error('Warehouse resize grip is missing.');
    const delta = await plan.evaluate(svg => {
      const matrix = svg.getScreenCTM();
      return { x: 2 * matrix.a + 2 * matrix.c, y: 2 * matrix.b + 2 * matrix.d };
    });
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta.x, y + delta.y, { steps: 24 });
    await page.mouse.up();
    await dimensions(16, 10);
    await frame(page, plan, properties);
    await hold(600);
    await chapter('Undo - original dimensions');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await select();
    await dimensions(14, 8);
    await frame(page, plan, properties);
    await hold(600);
    await chapter('Redo - resized warehouse');
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    await select();
    await dimensions(16, 10);
    await frame(page, plan, properties);
    await hold(600);
    await chapter('Save and activate the resized design');
    await activate(page, 1);
    const saved = await activeDesign(page);
    const rooms = saved.floors[0].rooms;
    if (rooms.length !== 3 || rooms[0].width !== 16 || rooms[0].depth !== 10 ||
        rooms.reduce((sum, room) => sum + room.lights.length, 0) !== 10) {
      throw new Error('Persisted warehouse geometry or lights do not match.');
    }
    await openViewer(page, baseUrl, buildingId);
    await chapter('Inspect the active single-storey building');
    await hold(600);
    return { buildingId, rooms: 3, lights: 10, warehouse: '16 x 10', activation: 'active' };
  });
}
