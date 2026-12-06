import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { defaultRecordingNameSuffix, recordingOutputDirectory } from './recording.mjs';

export function sanitizeDiagnostic(message) {
  return message.replace(/https?:\/\/[^\s"'<>]+/g, value => {
    if (!URL.canParse(value)) return '<URL>';
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    return url.href;
  });
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    scenario: { type: 'string', default: 'all' },
    output: { type: 'string' },
    suffix: { type: 'string', default: defaultRecordingNameSuffix },
    'base-url': { type: 'string', default: 'http://localhost:5099' },
    'building-id': { type: 'string' },
    'playwright-module': { type: 'string' },
    'dry-run': { type: 'boolean', default: false }
  } });
  const scenarios = ['signin-create-building', 'building-lighting-demo', 'building-editor-demo'];
  if (!values.output || !values.suffix || !['all', ...scenarios].includes(values.scenario)) {
    throw new Error('Supply --output <existing session directory>, a nonempty --suffix if provided, and an optional --scenario.');
  }
  const output = await recordingOutputDirectory(values.output);
  const { chromium } = await import(values['playwright-module']
    ? pathToFileURL(resolve(values['playwright-module'])).href : 'playwright');
  const browser = await chromium.launch({
    channel: 'msedge', headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
  });
  const results = {};
  const createdBuildings = [];
  const onBuildingCreated = async building => {
    createdBuildings.push(building);
    await writeFile(join(output, 'created-buildings.json'), JSON.stringify(createdBuildings, null, 2));
  };
  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1200 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const baseUrl = values['base-url'].replace(/\/+$/, '');
    if (values.scenario !== 'all' && values.scenario !== 'signin-create-building') {
      await page.goto(baseUrl);
      await page.getByRole('link', { name: 'Sign in', exact: true }).first().click();
      const listOnly = page.getByRole('button', { name: 'Use list only', exact: true });
      await page.getByRole('button', { name: 'Account menu', exact: true }).waitFor();
      if (await listOnly.isVisible()) await listOnly.click();
      await page.getByRole('heading', { name: 'Your buildings', exact: true }).waitFor();
    }
    for (const scenario of values.scenario === 'all' ? scenarios : [values.scenario]) {
      const { run } = await import(`./${scenario}.mjs`);
      try {
        results[scenario] = await run(page, {
          baseUrl, nameSuffix: values.suffix, onBuildingCreated,
          record: !values['dry-run'],
          buildingId: results['signin-create-building']?.communityId ?? values['building-id'],
          videoPath: join(output, `${scenario}.webm`)
        });
      } catch (error) {
        console.error(`FAIL ${scenario} at ${sanitizeDiagnostic(page.url())}`);
        console.error(sanitizeDiagnostic((await page.getByRole('alert').allTextContents()).join('\n')));
        await page.screenshot({ path: join(output, `${scenario}-failure.png`), fullPage: true });
        throw new Error(sanitizeDiagnostic(error instanceof Error ? error.stack ?? error.message : String(error)));
      }
      console.log(`PASS ${scenario}: ${JSON.stringify(results[scenario])}`);
    }
    await writeFile(join(output, values['dry-run'] ? 'rehearsal-results.json' : 'recording-results.json'),
      JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
