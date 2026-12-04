import React from 'react';
import './editor-lock-test-setup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BuildingEditor from '../../../src/building-control/ui/frontend/editor/BuildingEditor';
import { EditorSession } from '../../../src/building-control/ui/frontend/editor/building-editor-state';
import type { MutationAccess } from '../../../src/building-control/ui/frontend/editor/BuildingEditor.types';

const buildingId = '12345678-1234-1234-1234-123456789abc';
const design = {
  revision: 1, width: 20, depth: 20,
  floors: [{ id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }]
};
const state = { design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] };
const response = (): Response => new Response(JSON.stringify(state), { status: 200 });
const access = (request: MutationAccess['request']): MutationAccess => ({
  editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {}
});
const siteContext = (content: React.ReactNode) => <div className="protected-content">
  <header className="building-site-context">
    <h1 className="building-site-name" tabIndex={-1}>Test building</h1>
  </header>
  {content}
</div>;
const openEditor = async () => { await screen.findByRole('heading', { name: 'Edit building' }); };

beforeEach(() => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}&editDesign=1`);
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

it('focuses the directly opened editor and restores the site heading only after a confirmed exit', async () => {
  render(siteContext(<BuildingEditor mutationAccess={access(async () => response())} />));
  await openEditor();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Edit building' })));
  await screen.findByRole('button', { name: 'Save and activate' });
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Building width (m)' }), { target: { value: '22' } });
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  exit.focus();
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(exit);
  expect(document.activeElement).toBe(exit);
  fireEvent.click(exit);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Test building' })));
});

it('retains a focus target during failed-load retry and restores the site heading on return', async () => {
  let release!: (response: Response) => void;
  const retry = new Promise<Response>(resolve => { release = resolve; });
  const request = vi.fn<MutationAccess['request']>()
    .mockRejectedValueOnce(new Error('Unavailable')).mockReturnValueOnce(retry);
  render(siteContext(<BuildingEditor mutationAccess={access(request)} />));
  await openEditor();
  const retryButton = await screen.findByRole('button', { name: 'Retry' });
  expect(document.activeElement).toBe(screen.getByRole('alert'));
  retryButton.focus();
  fireEvent.click(retryButton);
  const heading = screen.getByRole('heading', { name: 'Edit building' });
  expect(document.activeElement).toBe(heading);
  release(response());
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(document.activeElement).toBe(heading);
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Test building' })));
});

it('returns a dashboard-launched editor to the selected dashboard only after confirming exit', async () => {
  window.history.replaceState(null, '', `/building-control/?buildingId=${buildingId}&editDesign=1&returnTo=dashboard`);
  render(siteContext(<BuildingEditor mutationAccess={access(async () => response())} />));
  const width = await screen.findByRole('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(width, { target: { value: '22' } });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  expect(window.location.pathname).toBe('/building-control/');
  expect(screen.getByRole('spinbutton', { name: 'Building width (m)' })).toBe(width);
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  await waitFor(() => expect(window.location.pathname).toBe('/'));
  expect(window.location.search).toBe(`?buildingId=${buildingId}`);
  expect(confirm).toHaveBeenCalledTimes(2);
});

it('does not follow arbitrary editor return destinations', async () => {
  window.history.replaceState(null, '', `/building-control/?buildingId=${buildingId}&editDesign=1&returnTo=https://example.test`);
  render(siteContext(<BuildingEditor mutationAccess={access(async () => response())} />));
  await screen.findByRole('button', { name: 'Save and activate' });
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  expect(window.location.pathname).toBe('/building-control/');
  expect(new URLSearchParams(window.location.search).has('editDesign')).toBe(false);
});

it('allows a clean exit while editor access is unavailable', async () => {
  const initial = access(async () => response());
  const confirm = vi.spyOn(window, 'confirm');
  const { rerender } = render(siteContext(<BuildingEditor mutationAccess={initial} />));
  await openEditor();
  (await screen.findByRole('button', { name: 'Exit editor' })).focus();
  rerender(siteContext(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />));
  expect(document.activeElement?.textContent).toBe('View only');
  expect(screen.queryByRole('button', { name: 'Export local design' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Test building' })));
  expect(confirm).not.toHaveBeenCalled();
});

it.each(['unapplied', 'applied'])('confirms discarding an %s draft before exiting while access is unavailable', async kind => {
  const initial = access(async () => response());
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const { rerender } = render(siteContext(<BuildingEditor mutationAccess={initial} />));
  await openEditor();
  const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(draft, { target: { value: '22' } });
  if (kind === 'applied') {
    const form = draft.closest('form');
    if (!form) throw new Error('Expected building form');
    fireEvent.submit(form);
  }
  rerender(siteContext(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />));
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  fireEvent.click(exit);
  expect(confirm).toHaveBeenLastCalledWith('Leave the editor and discard your unsaved changes?');
  expect(screen.getByRole('button', { name: 'Exit editor' })).toBe(exit);
  expect(draft.value).toBe('22');
  fireEvent.click(exit);
  expect(screen.queryByRole('button', { name: 'Exit editor' })).toBeNull();
  expect(screen.getByRole('heading', { name: 'Test building' })).toBeTruthy();
  expect(confirm).toHaveBeenCalledTimes(2);
});

it.each(['notice', 'other'])('restores editor focus after recovery only when focus remains on the %s', async focus => {
  const initial = access(async () => response());
  const renderEditor = (allowed: boolean) => <>
    <button>Other control</button>
    <BuildingEditor mutationAccess={{ ...initial, editorAllowed: allowed, editorMessage: allowed ? 'Available' : 'View only' }} />
  </>;
  const { rerender } = render(siteContext(renderEditor(true)));
  await openEditor();
  const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(draft, { target: { value: '22' } });
  draft.focus();
  rerender(siteContext(renderEditor(false)));
  expect(document.activeElement?.textContent).toBe('View only');
  if (focus === 'other') screen.getByRole('button', { name: 'Other control' }).focus();
  rerender(siteContext(renderEditor(true)));
  expect(document.activeElement).toBe(focus === 'notice' ? draft : screen.getByRole('button', { name: 'Other control' }));
  expect(draft.value).toBe('22');
});

it('falls back to the editor heading when the previously focused control is no longer available', async () => {
  const initial = access(async () => response());
  const { rerender } = render(siteContext(<BuildingEditor mutationAccess={initial} />));
  await openEditor();
  const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  const transient = document.createElement('button');
  draft.parentElement?.appendChild(transient);
  transient.focus();
  rerender(siteContext(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />));
  transient.disabled = true;
  rerender(siteContext(<BuildingEditor mutationAccess={initial} />));
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Edit building' }));
});

it('exits a stalled load on access loss and ignores its late response', async () => {
  let release!: (value: Response) => void;
  const request = vi.fn<MutationAccess['request']>().mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const initial = access(request);
  const { rerender } = render(siteContext(<BuildingEditor mutationAccess={initial} />));
  await openEditor();
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  rerender(siteContext(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />));
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  expect(screen.getByRole('heading', { name: 'Test building' })).toBeTruthy();
  await act(async () => { release(response()); });
  rerender(siteContext(<BuildingEditor mutationAccess={initial} />));
  expect(screen.queryByRole('button', { name: 'Save and activate' })).toBeNull();
});

it('preserves a canceled save as uncertain, ignores late success, and requires manual reconciliation', async () => {
  let release!: (value: Response) => void, saves = 0;
  const request = vi.fn<MutationAccess['request']>(async (url, options) => {
    if (url.endsWith('/reconcile')) return new Response(JSON.stringify({ ...state, editRevision: 2 }));
    if (options?.method === 'POST') {
      saves++;
      return new Promise(resolve => { release = resolve; });
    }
    return response();
  });
  const initial = access(request);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { rerender } = render(siteContext(<BuildingEditor mutationAccess={initial} />));
  await openEditor();
  const width = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(width, { target: { value: '22' } });
  fireEvent.submit(width.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: 'Save and activate' }));
  await waitFor(() => expect(saves).toBe(1));
  rerender(siteContext(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />));
  expect(screen.queryByRole('button', { name: 'Export local design' })).toBeNull();
  await act(async () => { release(response()); });
  rerender(siteContext(<BuildingEditor mutationAccess={initial} />));
  await waitFor(() => expect(screen.getByText(/save could not be confirmed/i)).toBeTruthy());
  expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('22');
  expect((screen.getByRole('button', { name: 'Save and activate' }) as HTMLButtonElement).disabled).toBe(true);
  expect(saves).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Discard local changes and load saved design' }));
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' }).value).toBe('20'));
  expect(confirm).toHaveBeenCalled();
  expect(saves).toBe(1);
});

it('permits a confirmed exit from a stalled save without exposing the draft or reviving the editor', async () => {
  let release!: (value: Response) => void;
  const request = vi.fn<MutationAccess['request']>(async (_url, options) =>
    options?.method === 'POST' ? new Promise(resolve => { release = resolve; }) : response());
  const initial = access(request);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const { rerender } = render(siteContext(<BuildingEditor mutationAccess={initial} />));
  await openEditor();
  const width = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(width, { target: { value: '22' } });
  fireEvent.submit(width.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: 'Save and activate' }));
  await waitFor(() => expect(request.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(true));
  rerender(siteContext(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />));
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  fireEvent.click(exit);
  expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/save may have completed/i));
  expect(screen.queryByRole('button', { name: 'Export local design' })).toBeNull();
  fireEvent.click(exit);
  await act(async () => { release(response()); });
  rerender(siteContext(<BuildingEditor mutationAccess={initial} />));
  expect(screen.getByRole('heading', { name: 'Test building' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save and activate' })).toBeNull();
});

it('times out a stalled save response body and ignores its eventual result', async () => {
  vi.useFakeTimers();
  try {
    let release!: (value: string) => void;
    const stalled = response();
    vi.spyOn(stalled, 'text').mockReturnValue(new Promise(resolve => { release = resolve; }));
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const request = vi.fn(async (_url: string, options?: RequestInit) => {
      if (options?.method === 'POST') { markStarted(); return stalled; }
      return response();
    });
    const session = new EditorSession(request);
    await session.open();
    session.edit(value => { value.width = 22; });
    const saving = session.save();
    const rejected = expect(saving).rejects.toThrow('timed out');
    await started;
    await vi.advanceTimersByTimeAsync(10000);
    await rejected;
    expect(session.saveUncertain).toBe(true);
    expect(session.design?.width).toBe(22);
    release(JSON.stringify(state));
    await Promise.resolve();
    expect(session.design?.width).toBe(22);
    await expect(session.save()).rejects.toThrow(/saved design changed/i);
    expect(request.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});
