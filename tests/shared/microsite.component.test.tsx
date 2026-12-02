import { useEffect, useLayoutEffect, useState } from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { Button, Dialog, TextField } from '@mui/material';
import { afterEach, expect, it, vi } from 'vitest';
import { useAccountActive } from '../../src/shared/frontend/account';
import { createMicrositeMount } from '../../src/shared/frontend/microsite-contract';
import { apiPath as controlPath, setEmbeddedApiBase as setControlEmbedded } from '../../src/building-control/ui/frontend/shared/api-path';
import { apiPath as instrumentationPath, setEmbeddedApiBase as setInstrumentationEmbedded } from '../../src/instrumentation/ui/frontend/api-path';

const buildingId = 'c5b57703-41a6-48bc-94cc-8bd5a643eb44';

afterEach(() => {
  setControlEmbedded(false);
  setInstrumentationEmbedded(false);
  document.body.replaceChildren();
  document.querySelectorAll('link[data-test-site]').forEach(link => link.remove());
  window.history.replaceState(null, '', '/');
});

it('retains same-account state while suspended and discards it on account change', async () => {
  const setEmbedded = vi.fn();
  function Probe() {
    const active = useAccountActive();
    const [value, setValue] = useState('');
    return <input aria-label="draft" value={value} disabled={!active}
      onChange={event => setValue(event.target.value)} />;
  }
  const mount = createMicrositeMount('control', '/test.css', () => <Probe />, setEmbedded);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const handle = mount(host, { active: true, accountGeneration: 1 });
  const link = document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!;
  link.dataset.testSite = 'true';
  expect(host.querySelector('input')).toBeNull();
  await act(async () => { fireEvent.load(link); await handle.ready; });
  const input = host.querySelector('input')!;
  fireEvent.change(input, { target: { value: 'draft' } });
  act(() => handle.update({ active: false, accountGeneration: 1 }));
  expect(input.disabled).toBe(true);
  expect(input.closest('[data-protected-content]')?.hasAttribute('hidden')).toBe(true);
  act(() => handle.update({ active: true, accountGeneration: 1 }));
  expect(host.querySelector('input')?.value).toBe('draft');
  act(() => handle.update({ active: true, accountGeneration: 2 }));
  expect(host.querySelector('input')?.value).toBe('');
  act(() => handle.unmount());
  expect(host.childElementCount).toBe(0);
  expect(link.isConnected).toBe(false);
  expect(setEmbedded.mock.calls).toEqual([[true], [false]]);
});

it('cleans up failed and cancelled stylesheet loads and permits retry', async () => {
  const mount = createMicrositeMount('control', '/test.css', () => <span />, () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const first = mount(host, { active: true, accountGeneration: 1 });
  const failure = expect(first.ready).rejects.toThrow('stylesheet');
  const firstLink = document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!;
  act(() => fireEvent.error(firstLink));
  await failure;
  expect(host.childElementCount).toBe(0);
  const second = mount(host, { active: false, accountGeneration: 1 });
  const cancelled = expect(second.ready).rejects.toThrow('unmounted');
  act(() => second.unmount());
  await cancelled;
  expect(document.querySelector('link[href="/test.css"]')).toBeNull();
  const third = mount(host, { active: true, accountGeneration: 1 });
  const retryLink = document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!;
  await act(async () => { fireEvent.load(retryLink); await third.ready; });
  expect(host.querySelector('[data-protected-content]')).toBeTruthy();
  act(() => third.unmount());
});

it('cleans up synchronous mount setup failures and allows retry', async () => {
  let broken = true;
  const setEmbedded = vi.fn((value: boolean) => {
    if (value && broken) throw new Error('Setup failed');
  });
  const mount = createMicrositeMount('control', '/test.css', () => <span>Ready</span>, setEmbedded);
  const host = document.createElement('div');
  document.body.appendChild(host);
  expect(() => mount(host, { active: true, accountGeneration: 1 })).toThrow('Setup failed');
  expect(host.childElementCount).toBe(0);
  broken = false;
  const retry = mount(host, { active: true, accountGeneration: 1 });
  await act(async () => { fireEvent.load(document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!); await retry.ready; });
  act(() => retry.unmount());
});

it('rejects readiness on initial React render failure and permits a clean retry', async () => {
  let broken = true;
  function Feature() {
    if (broken) throw new Error('Initial render failed');
    return <span>Recovered</span>;
  }
  const mount = createMicrositeMount('control', '/test.css', () => <Feature />, () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const first = mount(host, { active: true, accountGeneration: 1 });
  const rejected = expect(first.ready).rejects.toThrow('Initial render failed');
  await act(async () => { fireEvent.load(document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!); });
  await rejected;
  expect(host.childElementCount).toBe(0);
  expect(document.querySelector('link[href="/test.css"]')).toBeNull();
  broken = false;
  const second = mount(host, { active: true, accountGeneration: 1 });
  await act(async () => { fireEvent.load(document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!); await second.ready; });
  expect(host.textContent).toContain('Recovered');
  act(() => second.unmount());
});

it('rejects readiness if a child layout effect fails during its first commit', async () => {
  function Feature() {
    useLayoutEffect(() => { throw new Error('Initial commit failed'); }, []);
    return <span>Not ready</span>;
  }
  const mount = createMicrositeMount('control', '/test.css', () => <Feature />, () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const handle = mount(host, { active: true, accountGeneration: 1 });
  const rejected = expect(handle.ready).rejects.toThrow('Initial commit failed');
  await act(async () => { fireEvent.load(document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!); });
  await rejected;
  expect(host.childElementCount).toBe(0);
});

it.each(['render', 'effect'] as const)('reports and cleans up a later uncaught %s failure', async kind => {
  function Feature() {
    const [broken, setBroken] = useState(false);
    useEffect(() => {
      if (broken && kind === 'effect') throw new Error('Later effect failed');
    }, [broken]);
    if (broken && kind === 'render') throw new Error('Later render failed');
    return <button onClick={() => setBroken(true)}>Fail</button>;
  }
  const mount = createMicrositeMount('control', '/test.css', () => <Feature />, () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const handle = mount(host, { active: true, accountGeneration: 1 });
  await act(async () => { fireEvent.load(document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!); await handle.ready; });
  await act(async () => { fireEvent.click(host.querySelector('button')!); });
  expect((await handle.failure).message).toBe(`Later ${kind} failed`);
  expect(host.childElementCount).toBe(0);
  expect(document.querySelector('link[href="/test.css"]')).toBeNull();
});

it('reports a synchronous module renderer failure after readiness', async () => {
  let broken = false;
  const mount = createMicrositeMount('control', '/test.css', () => {
    if (broken) throw new Error('Renderer failed');
    return <span>Ready</span>;
  }, () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  const handle = mount(host, { active: true, accountGeneration: 1 });
  await act(async () => { fireEvent.load(document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!); await handle.ready; });
  broken = true;
  await act(async () => { handle.update({ active: false, accountGeneration: 1 }); });
  expect((await handle.failure).message).toBe('Renderer failed');
  expect(host.childElementCount).toBe(0);
});

it('keeps MUI portals in the scoped and suspendable protected region', async () => {
  const mount = createMicrositeMount('control', '/test.css', () =>
    <Dialog open><div className="portal-content">Portal content</div></Dialog>, () => {});
  const host = document.createElement('div');
  const shellDialog = document.createElement('div');
  shellDialog.className = 'MuiDialog-root';
  document.body.appendChild(shellDialog);
  document.body.appendChild(host);
  const handle = mount(host, { active: true, accountGeneration: 1 });
  const link = document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!;
  await act(async () => { fireEvent.load(link); await handle.ready; });
  const portal = host.querySelector('.MuiDialog-root');
  expect(portal).not.toBeNull();
  expect(portal?.closest('[data-microsite="control"]')).toBeTruthy();
  expect(portal?.matches('[data-microsite="control"] .MuiDialog-root')).toBe(true);
  expect(shellDialog.matches('[data-microsite="control"] .MuiDialog-root')).toBe(false);
  act(() => handle.update({ active: false, accountGeneration: 1 }));
  expect(portal?.closest('[data-protected-content]')?.hasAttribute('hidden')).toBe(true);
  act(() => handle.unmount());
  expect(host.querySelector('.MuiDialog-root')).toBeNull();
});

it('isolates and removes Emotion-generated styles on unmount and remount', async () => {
  const shell = render(<Button>Shell button</Button>);
  const shellButton = shell.getByText('Shell button');
  const mount = createMicrositeMount('control', '/test.css', () =>
    <><Button>Site button</Button><TextField label="Site field" /></>, () => {});
  const host = document.createElement('div');
  document.body.appendChild(host);
  for (let i = 0; i < 2; i++) {
    const handle = mount(host, { active: true, accountGeneration: 1 });
    const link = document.querySelector<HTMLLinkElement>('link[href="/test.css"]')!;
    await act(async () => { fireEvent.load(link); await handle.ready; });
    const siteButton = host.querySelector('button')!;
    expect(siteButton.className).toContain('devices-control-');
    expect(shellButton.className).not.toContain('devices-control-');
    expect(document.querySelectorAll('style[data-emotion^="devices-control"]').length).toBeGreaterThan(0);
    act(() => handle.unmount());
    expect(document.querySelectorAll('style[data-emotion^="devices-control"]')).toHaveLength(0);
  }
  shell.unmount();
});

it('uses site API prefixes only while embedded, independent of the shell document', () => {
  window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
  expect(controlPath('/api/status')).toBe(`/api/buildings/${buildingId}/status`);
  expect(instrumentationPath('/api/status')).toBe(`/api/buildings/${buildingId}/status`);
  setControlEmbedded(true);
  setInstrumentationEmbedded(true);
  expect(controlPath('/api/status')).toBe(`/api/building-control/buildings/${buildingId}/status`);
  expect(instrumentationPath('/api/status')).toBe(`/api/instrumentation/buildings/${buildingId}/status`);
  expect(() => controlPath('/api/building-control/buildings/another/status')).toThrow();
  setControlEmbedded(false);
  setInstrumentationEmbedded(false);
  expect(controlPath('/api/status')).toBe(`/api/buildings/${buildingId}/status`);
  expect(instrumentationPath('/api/status')).toBe(`/api/buildings/${buildingId}/status`);
});

it('preserves each standalone page API base after an embedded mount', async () => {
  vi.resetModules();
  const meta = document.createElement('meta');
  meta.name = 'api-base';
  meta.content = '/custom-api';
  document.head.appendChild(meta);
  try {
    const control = await import('../../src/building-control/ui/frontend/shared/api-path');
    const instrumentation = await import('../../src/instrumentation/ui/frontend/api-path');
    window.history.replaceState(null, '', `/?buildingId=${buildingId}`);
    expect(control.apiPath('/api/status')).toBe(`/custom-api/buildings/${buildingId}/status`);
    expect(instrumentation.apiPath('/api/status')).toBe(`/custom-api/buildings/${buildingId}/status`);
    control.setEmbeddedApiBase(true);
    instrumentation.setEmbeddedApiBase(true);
    expect(control.apiPath('/api/status')).toBe(`/api/building-control/buildings/${buildingId}/status`);
    expect(instrumentation.apiPath('/api/status')).toBe(`/api/instrumentation/buildings/${buildingId}/status`);
    control.setEmbeddedApiBase(false);
    instrumentation.setEmbeddedApiBase(false);
    expect(control.apiPath('/api/status')).toBe(`/custom-api/buildings/${buildingId}/status`);
    expect(instrumentation.apiPath('/api/status')).toBe(`/custom-api/buildings/${buildingId}/status`);
  } finally {
    meta.remove();
  }
});
