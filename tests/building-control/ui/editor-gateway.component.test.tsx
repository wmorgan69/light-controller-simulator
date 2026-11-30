import { afterEach, expect, it, vi } from 'vitest';
import './editor-lock-test-setup';

afterEach(() => {
  document.head.querySelector('meta[name="api-base"]')?.remove();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.resetModules();
});

it('scopes editor requests exactly once through the real mutation access gateway', async () => {
  const building = '12345678-1234-1234-1234-123456789abc';
  document.head.insertAdjacentHTML('beforeend', '<meta name="api-base" content="/api/building-control">');
  window.history.replaceState(null, '', `/?buildingId=${building}`);
  vi.resetModules();
  const { EditorSession } = await import('../../../src/building-control/ui/frontend/editor/building-editor-state');
  const { createMutationAccess } = await import('../../../src/building-control/ui/frontend/shared/mutation-access');
  const design = { revision: 1, width: 20, depth: 20, floors: [
    { id: 'floor-1', number: 1, controllerId: 'controller-1', controllerX: 0, controllerZ: 0, rooms: [] }
  ] };
  const state = { design, activeDesign: design, editRevision: 1, activationStatus: 'active', cleanup: [] };
  const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    const value = url.endsWith('/capabilities')
      ? { role: 'editor', mutationsAllowed: true, editorAllowed: true, ownerAllowed: false }
      : url.endsWith('/default-design') ? design : url.endsWith('/save') ? { ...state, editRevision: 2 } : state;
    return new Response(JSON.stringify(value), { status: 200 });
  });
  const access = createMutationAccess(fetcher);
  await access.refresh();
  const session = new EditorSession((url, options) => access.request(url, options, true));
  await session.open();
  await session.defaultDesign();
  session.edit(value => { value.width = 21; });
  await session.save();
  await session.retryWork('/retry');
  await session.retryWork('/retry-cleanup');
  await new EditorSession(fetcher).open();
  const root = `/api/building-control/buildings/${building}`;
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `${root}/capabilities`, `${root}/building-editor`, `${root}/building-editor/default-design`,
    `${root}/building-editor/save`, `${root}/building-editor/retry`, `${root}/building-editor`,
    `${root}/building-editor/retry-cleanup`, `${root}/building-editor`, `${root}/building-editor`
  ]);
  await expect(access.request('/api/building-control/buildings/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/building-editor'))
    .rejects.toThrow('selected building');
});
