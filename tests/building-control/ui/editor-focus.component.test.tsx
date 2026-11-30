import React from 'react';
import './editor-lock-test-setup';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BuildingEditor from '../../../src/building-control/ui/frontend/editor/BuildingEditor';
import { EditorSession } from '../../../src/building-control/ui/frontend/editor/building-editor-state';
import type { MutationAccess } from '../../../src/building-control/ui/frontend/editor/BuildingEditor.types';

const design = {
  revision: 1, width: 20, depth: 20,
  floors: [{ id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }]
};
const state = { design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] };
const response = (): Response => new Response(JSON.stringify(state), { status: 200 });
const access = (request: MutationAccess['request']): MutationAccess => ({
  editorAllowed: true, editorMessage: 'Available', request, subscribe: () => () => {}
});
const openEditor = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Open building menu' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit building' }));
};

afterEach(() => { cleanup(); window.localStorage.clear(); vi.restoreAllMocks(); });

it.each(['click', 'Enter'])('hands off focus safely on %s activation and restores it only after a confirmed exit', async activation => {
  const hiddenFocusedElements: Element[] = [];
  const setAttribute = Element.prototype.setAttribute;
  vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (this: Element, name, value) {
    if (name === 'aria-hidden' && String(value) === 'true' && this.querySelector('[role="menu"]') && this.contains(document.activeElement)) {
      hiddenFocusedElements.push(this);
    }
    return setAttribute.call(this, name, value);
  });
  render(<BuildingEditor mutationAccess={access(async () => response())} />);
  const entry = screen.getByRole('button', { name: 'Open building menu' });
  entry.focus();
  fireEvent.click(entry);
  const menu = screen.getByRole('menu');
  const focusHandoff = vi.fn(() => expect(menu.contains(document.activeElement)).toBe(false));
  entry.addEventListener('focus', focusHandoff, { once: true });
  const item = screen.getByRole('menuitem', { name: 'Edit building' });
  if (activation === 'Enter') fireEvent.keyDown(item, { key: 'Enter' });
  else fireEvent.click(item);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Edit building' })));
  expect(focusHandoff).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(hiddenFocusedElements).toEqual([]);
  await screen.findByRole('button', { name: 'Save and activate' });
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Building width (m)' }), { target: { value: '22' } });
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  exit.focus();
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(exit);
  expect(document.activeElement).toBe(exit);
  fireEvent.click(exit);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open building menu' }));
});

it('retains a focus target during failed-load retry and restores the entry on return', async () => {
  let release!: (response: Response) => void;
  const retry = new Promise<Response>(resolve => { release = resolve; });
  const request = vi.fn<MutationAccess['request']>()
    .mockRejectedValueOnce(new Error('Unavailable')).mockReturnValueOnce(retry);
  render(<BuildingEditor mutationAccess={access(request)} />);
  openEditor();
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
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open building menu' }));
});

it('allows a clean exit while editor access is unavailable', async () => {
  const initial = access(async () => response());
  const confirm = vi.spyOn(window, 'confirm');
  const { rerender } = render(<BuildingEditor mutationAccess={initial} />);
  openEditor();
  (await screen.findByRole('button', { name: 'Exit editor' })).focus();
  rerender(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />);
  expect(document.activeElement?.textContent).toBe('View only');
  expect(screen.queryByRole('button', { name: 'Export local design' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open building menu' })));
  expect(confirm).not.toHaveBeenCalled();
});

it.each(['unapplied', 'applied'])('confirms discarding an %s draft before exiting while access is unavailable', async kind => {
  const initial = access(async () => response());
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const { rerender } = render(<BuildingEditor mutationAccess={initial} />);
  openEditor();
  const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(draft, { target: { value: '22' } });
  if (kind === 'applied') {
    const form = draft.closest('form');
    if (!form) throw new Error('Expected building form');
    fireEvent.submit(form);
  }
  rerender(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />);
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  fireEvent.click(exit);
  expect(confirm).toHaveBeenLastCalledWith('Leave the editor and discard your unsaved changes?');
  expect(screen.getByRole('button', { name: 'Exit editor' })).toBe(exit);
  expect(draft.value).toBe('22');
  fireEvent.click(exit);
  expect(screen.queryByRole('button', { name: 'Exit editor' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Open building menu' })).toBeTruthy();
  expect(confirm).toHaveBeenCalledTimes(2);
});

it.each(['notice', 'other'])('restores editor focus after recovery only when focus remains on the %s', async focus => {
  const initial = access(async () => response());
  const renderEditor = (allowed: boolean) => <>
    <button>Other control</button>
    <BuildingEditor mutationAccess={{ ...initial, editorAllowed: allowed, editorMessage: allowed ? 'Available' : 'View only' }} />
  </>;
  const { rerender } = render(renderEditor(true));
  openEditor();
  const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(draft, { target: { value: '22' } });
  draft.focus();
  rerender(renderEditor(false));
  expect(document.activeElement?.textContent).toBe('View only');
  if (focus === 'other') screen.getByRole('button', { name: 'Other control' }).focus();
  rerender(renderEditor(true));
  expect(document.activeElement).toBe(focus === 'notice' ? draft : screen.getByRole('button', { name: 'Other control' }));
  expect(draft.value).toBe('22');
});

it('falls back to the editor heading when the previously focused control is no longer available', async () => {
  const initial = access(async () => response());
  const { rerender } = render(<BuildingEditor mutationAccess={initial} />);
  openEditor();
  const draft = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  const transient = document.createElement('button');
  draft.parentElement?.appendChild(transient);
  transient.focus();
  rerender(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />);
  transient.disabled = true;
  rerender(<BuildingEditor mutationAccess={initial} />);
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Edit building' }));
});

it('exits a stalled load on access loss and ignores its late response', async () => {
  let release!: (value: Response) => void;
  const request = vi.fn<MutationAccess['request']>().mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const initial = access(request);
  const { rerender } = render(<BuildingEditor mutationAccess={initial} />);
  openEditor();
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  rerender(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  expect(screen.getByRole('button', { name: 'Open building menu' })).toBeTruthy();
  await act(async () => { release(response()); });
  rerender(<BuildingEditor mutationAccess={initial} />);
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
  const { rerender } = render(<BuildingEditor mutationAccess={initial} />);
  openEditor();
  const width = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(width, { target: { value: '22' } });
  fireEvent.submit(width.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: 'Save and activate' }));
  await waitFor(() => expect(saves).toBe(1));
  rerender(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />);
  expect(screen.queryByRole('button', { name: 'Export local design' })).toBeNull();
  await act(async () => { release(response()); });
  rerender(<BuildingEditor mutationAccess={initial} />);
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
  const { rerender } = render(<BuildingEditor mutationAccess={initial} />);
  openEditor();
  const width = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Building width (m)' });
  fireEvent.change(width, { target: { value: '22' } });
  fireEvent.submit(width.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: 'Save and activate' }));
  await waitFor(() => expect(request.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(true));
  rerender(<BuildingEditor mutationAccess={{ ...initial, editorAllowed: false, editorMessage: 'View only' }} />);
  const exit = screen.getByRole('button', { name: 'Exit editor' });
  fireEvent.click(exit);
  expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/save may have completed/i));
  expect(screen.queryByRole('button', { name: 'Export local design' })).toBeNull();
  fireEvent.click(exit);
  await act(async () => { release(response()); });
  rerender(<BuildingEditor mutationAccess={initial} />);
  expect(screen.getByRole('button', { name: 'Open building menu' })).toBeTruthy();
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
