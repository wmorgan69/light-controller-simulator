import React from 'react';
import './editor-lock-test-setup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import BuildingEditor from '../../../src/building-control/ui/frontend/editor/BuildingEditor';
import type { MutationAccess } from '../../../src/building-control/ui/frontend/editor/BuildingEditor.types';

const buildingId = '12345678-1234-1234-1234-123456789abc';
const design = {
  revision: 1, width: 20, depth: 20,
  floors: [{ id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }]
};
const state = { design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] };
const access = (allowed: boolean, message: string, request: MutationAccess['request']) => ({
  editorAllowed: allowed, editorMessage: message, request, subscribe: () => () => {}
});

beforeEach(() => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}&editDesign=1`);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('explains unavailable access on the direct editor route without requesting editor state', () => {
  const request = vi.fn<MutationAccess['request']>();
  render(<div className="protected-content">
    <header className="building-site-context">
      <h1 className="building-site-name" tabIndex={-1}>Test building</h1>
    </header>
    <BuildingEditor mutationAccess={access(false, 'View only', request)} />
  </div>);
  expect(screen.getByRole('status').textContent).toBe('View only');
  expect(screen.queryByRole('button', { name: 'Save and activate' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('does not reopen a dismissed direct editor route after access is granted', () => {
  const request = vi.fn<MutationAccess['request']>();
  const context = (allowed: boolean) => <div className="protected-content">
    <header className="building-site-context">
      <h1 className="building-site-name" tabIndex={-1}>Test building</h1>
    </header>
    <BuildingEditor mutationAccess={access(allowed, allowed ? 'Available' : 'View only', request)} />
  </div>;
  const { rerender } = render(context(false));
  const navigated = vi.fn();
  window.addEventListener('devices:navigation', navigated);
  fireEvent.click(screen.getByRole('button', { name: 'Exit editor' }));
  window.removeEventListener('devices:navigation', navigated);
  expect(navigated).toHaveBeenCalledOnce();
  expect(new URLSearchParams(window.location.search).has('editDesign')).toBe(false);
  expect(screen.queryByRole('button', { name: 'Exit editor' })).toBeNull();
  rerender(context(true));
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByRole('heading', { name: 'Edit building' })).toBeNull();
});

it('hides editor controls when access is revoked after direct-route loading', async () => {
  const request = vi.fn<MutationAccess['request']>(async () =>
    new Response(JSON.stringify(state), { status: 200 }));
  const context = (allowed: boolean) => <div className="protected-content">
    <header className="building-site-context">
      <h1 className="building-site-name" tabIndex={-1}>Test building</h1>
    </header>
    <BuildingEditor mutationAccess={access(allowed, allowed ? 'Available' : 'Access unavailable', request)} />
  </div>;
  const { rerender } = render(context(true));
  await screen.findByRole('button', { name: 'Save and activate' });
  expect(request).toHaveBeenCalledOnce();
  rerender(context(false));
  expect(screen.getByRole('status').textContent).toBe('Access unavailable');
  expect(screen.queryByRole('button', { name: 'Save and activate' })).toBeNull();
  expect(request).toHaveBeenCalledOnce();
});
