import { act, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import * as control from '../../src/building-control/ui/frontend/microsite';
import * as instrumentation from '../../src/instrumentation/ui/frontend/microsite';

vi.mock('../../src/building-control/ui/frontend/SimulatorApp.js', () => ({
  App: ({ showLegacyAccountNavigation, embedded }: { showLegacyAccountNavigation: boolean; embedded: boolean }) =>
    <div data-feature="control" data-legacy={String(showLegacyAccountNavigation)} data-embedded={String(embedded)} />
}));
vi.mock('../../src/instrumentation/ui/frontend/Dashboard.js', () => ({
  default: ({ showLegacyAccountNavigation, embedded }: { showLegacyAccountNavigation: boolean; embedded: boolean }) =>
    <div data-feature="instrumentation" data-legacy={String(showLegacyAccountNavigation)} data-embedded={String(embedded)} />
}));
vi.mock('../../src/shared/frontend/building-site.js', () => ({
  BuildingSiteBoundary: ({ currentSite, children, embedded, onHeaderSlot }: {
    currentSite: string; embedded: boolean; children: (building: { id: string; name: string }) => ReactNode;
    onHeaderSlot?: (element: HTMLElement | null) => void;
  }) => <section data-building-site={currentSite} data-embedded={String(embedded)}>
    <div ref={onHeaderSlot} />{children({ id: 'test', name: 'Test' })}
  </section>
}));

it.each([
  ['control', control, '/building-control/dist/microsite.css'],
  ['instrumentation', instrumentation, '/instrumentation/dist/microsite.css']
] as const)('mounts the %s feature without a duplicate account header', async (site, module, stylesheet) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  expect(module.contractVersion).toBe(1);
  const onHeaderSlot = vi.fn();
  const handle = module.mount(host, { active: true, accountGeneration: 1, onHeaderSlot });
  const link = document.querySelector<HTMLLinkElement>(`link[href="${stylesheet}"]`)!;
  await act(async () => { fireEvent.load(link); await handle.ready; });
  expect(host.querySelector(`[data-building-site="${site}"] [data-feature="${site}"][data-legacy="false"]`)).toBeTruthy();
  expect(host.querySelector(`[data-building-site="${site}"][data-embedded="true"] [data-feature="${site}"][data-embedded="true"]`)).toBeTruthy();
  expect(host.querySelector('.shared-account-header')).toBeNull();
  expect(onHeaderSlot).toHaveBeenLastCalledWith(host.querySelector(`[data-building-site="${site}"] > div`));
  act(() => handle.unmount());
  expect(onHeaderSlot.mock.lastCall?.[0]).toBeNull();
  expect(link.isConnected).toBe(false);
  host.remove();
});
