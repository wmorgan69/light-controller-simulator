import { act, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import * as control from '../../src/building-control/ui/frontend/microsite';
import * as instrumentation from '../../src/instrumentation/ui/frontend/microsite';

vi.mock('../../src/building-control/ui/frontend/SimulatorApp.js', () => ({
  App: ({ showLegacyAccountNavigation }: { showLegacyAccountNavigation: boolean }) =>
    <div data-feature="control" data-legacy={String(showLegacyAccountNavigation)} />
}));
vi.mock('../../src/instrumentation/ui/frontend/Dashboard.js', () => ({
  default: ({ showLegacyAccountNavigation }: { showLegacyAccountNavigation: boolean }) =>
    <div data-feature="instrumentation" data-legacy={String(showLegacyAccountNavigation)} />
}));
vi.mock('../../src/shared/frontend/building-site.js', () => ({
  BuildingSiteBoundary: ({ currentSite, children }: {
    currentSite: string; children: (building: { id: string; name: string }) => ReactNode;
  }) => <section data-building-site={currentSite}>{children({ id: 'test', name: 'Test' })}</section>
}));

it.each([
  ['control', control, '/building-control/dist/microsite.css'],
  ['instrumentation', instrumentation, '/instrumentation/dist/microsite.css']
] as const)('mounts the %s feature without a duplicate account header', async (site, module, stylesheet) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  expect(module.contractVersion).toBe(1);
  const handle = module.mount(host, { active: true, accountGeneration: 1 });
  const link = document.querySelector<HTMLLinkElement>(`link[href="${stylesheet}"]`)!;
  await act(async () => { fireEvent.load(link); await handle.ready; });
  expect(host.querySelector(`[data-building-site="${site}"] [data-feature="${site}"][data-legacy="false"]`)).toBeTruthy();
  expect(host.querySelector('.shared-account-header')).toBeNull();
  act(() => handle.unmount());
  expect(link.isConnected).toBe(false);
  host.remove();
});
