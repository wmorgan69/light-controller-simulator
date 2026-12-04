import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SiteHost } from '../../../src/shell/ui/frontend/site-host';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function moduleHandle() {
  let fail!: (error: Error) => void;
  const failure = new Promise<Error>(resolve => { fail = resolve; });
  const handle = { ready: Promise.resolve(), failure, update: vi.fn(), unmount: vi.fn() };
  const mount = vi.fn(() => handle);
  return { module: { contractVersion: 1, mount }, handle, mount, fail };
}

it('retries a failed import using a fresh module URL', async () => {
  const site = moduleHandle();
  const load = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(site.module);
  render(<SiteHost site="control" load={load} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(site.mount).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(load.mock.calls.map(([url]) => url)).toEqual([
    '/building-control/dist/microsite.js', '/building-control/dist/microsite.js?retry=1'
  ]);
});

it('rejects incompatible modules and handles readiness and later runtime failures', async () => {
  const site = moduleHandle();
  const failed = moduleHandle();
  let rejectReady!: (error: Error) => void;
  failed.handle.ready = new Promise<void>((_, reject) => { rejectReady = reject; });
  const load = vi.fn().mockResolvedValueOnce({ contractVersion: 2, mount: vi.fn() })
    .mockResolvedValueOnce(failed.module).mockResolvedValueOnce(site.module);
  render(<SiteHost site="instrumentation" load={load} />);
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(failed.mount).toHaveBeenCalledOnce());
  await act(async () => { rejectReady(new Error('failed to render')); });
  await waitFor(() => expect(failed.handle.unmount).toHaveBeenCalled());
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(site.mount).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  await act(async () => { site.fail(new Error('later failure')); });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(site.handle.unmount).toHaveBeenCalled();
});

it('does not mount an import that resolves after the host unmounts', async () => {
  const site = moduleHandle();
  let resolve!: (value: unknown) => void;
  const load = vi.fn(() => new Promise<unknown>(done => { resolve = done; }));
  const view = render(<SiteHost site="control" load={load} />);
  view.unmount();
  await act(async () => { resolve(site.module); });
  expect(site.mount).not.toHaveBeenCalled();
});

it('keeps the other site mounted when one of two hosts fails', async () => {
  const control = moduleHandle();
  const instrumentation = moduleHandle();
  const load = vi.fn(async (path: string) => path.startsWith('/building-control/') ? control.module : instrumentation.module);
  const view = render(<><SiteHost site="control" load={load} /><SiteHost site="instrumentation" load={load} /></>);
  await waitFor(() => {
    expect(control.mount).toHaveBeenCalledOnce();
    expect(instrumentation.mount).toHaveBeenCalledOnce();
    expect(screen.queryAllByRole('status')).toHaveLength(0);
  });
  await act(async () => { control.fail(new Error('control failed')); });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(control.handle.unmount).toHaveBeenCalledOnce();
  expect(instrumentation.handle.unmount).not.toHaveBeenCalled();
  view.unmount();
  expect(instrumentation.handle.unmount).toHaveBeenCalledOnce();
});

it('shows recovery controls when mounting throws', async () => {
  const load = vi.fn().mockResolvedValue({
    contractVersion: 1, mount: () => { throw new Error('mount failed'); }
  });
  render(<SiteHost site="control" load={load} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('shows recovery controls for a malformed module handle', async () => {
  const load = vi.fn().mockResolvedValue({
    contractVersion: 1, mount: () => ({ ready: Promise.resolve() })
  });
  render(<SiteHost site="control" load={load} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('shows a recoverable error when loading exceeds its deadline', async () => {
  vi.useFakeTimers();
  const load = vi.fn(() => new Promise<unknown>(() => {}));
  render(<SiteHost site="control" load={load} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to Buildings' }).getAttribute('href')).toBe('/');
});
