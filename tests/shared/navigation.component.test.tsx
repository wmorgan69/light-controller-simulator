import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installNavigation, navigate, useNavigationGuard } from '../../src/shared/frontend/navigation';
import { clearBuildingSelection, setBuildingSelection } from '../../src/shared/frontend/building-selection';

function Guard({ state }: { state: 'clean' | 'dirty' | 'pending' }) {
  useNavigationGuard(state);
  return <a href="/instrumentation/?buildingId=0195b7d0-96d1-7b11-9d8a-7744b0d1c516">Instrumentation</a>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

it('navigates in the same document while preserving modified clicks', () => {
  const stop = installNavigation();
  render(<Guard state="clean" />);
  const link = screen.getByRole('link');
  const preventBrowserNavigation = (event: MouseEvent) => event.preventDefault();
  document.addEventListener('click', preventBrowserNavigation, { once: true });
  fireEvent.click(link, { ctrlKey: true });
  expect(window.location.pathname).toBe('/');
  fireEvent.click(link);
  expect(window.location.pathname).toBe('/instrumentation/');
  expect(window.location.search).toContain('buildingId=');
  stop();
});

it('keeps the URL unchanged when dirty or pending navigation is rejected', () => {
  const stop = installNavigation();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const view = render(<Guard state="dirty" />);
  fireEvent.click(screen.getByRole('link'));
  expect(confirm).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');
  view.rerender(<Guard state="pending" />);
  expect(navigate('/users')).toBe(false);
  expect(alert).toHaveBeenCalledOnce();
  expect(window.location.pathname).toBe('/');
  stop();
});

it('treats a missing HTML page as a client route rather than an asset', () => {
  const stop = installNavigation();
  render(<a href="/missing.html">Missing page</a>);
  fireEvent.click(screen.getByRole('link', { name: 'Missing page' }));
  expect(window.location.pathname).toBe('/missing.html');
  stop();
});

it('distinguishes cleared selection from a fresh page and guards building changes', () => {
  const stop = installNavigation();
  const id = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  render(<Guard state="dirty" />);
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  expect(setBuildingSelection(id)).toBe(false);
  expect(window.location.search).toBe('');
  expect(setBuildingSelection(id)).toBe(true);
  expect(clearBuildingSelection()).toBe(true);
  expect(window.location.search).toBe('?buildingSelection=none');
  expect(setBuildingSelection(id)).toBe(true);
  expect(window.location.search).toBe(`?buildingId=${id}`);
  stop();
});

it('clears a carried editor request when selecting a different building', () => {
  const first = '0195b7d0-96d1-7b11-9d8a-7744b0d1c516';
  const next = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  window.history.replaceState({}, '', `/building-control/?buildingId=${first}&editDesign=1&returnTo=dashboard&other=keep`);

  expect(setBuildingSelection(next)).toBe(true);
  expect(window.location.search).toBe(`?buildingId=${next}&other=keep`);
});

it('restores a cancelled Back transition without losing its history entry', async () => {
  const stop = installNavigation();
  expect(navigate('/users')).toBe(true);
  expect(navigate('/building-control/')).toBe(true);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<Guard state="dirty" />);
  window.history.back();
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  await waitFor(() => expect(window.location.pathname).toBe('/building-control/'));
  confirm.mockReturnValue(true);
  window.history.back();
  await waitFor(() => expect(window.location.pathname).toBe('/users'));
  stop();
});

it('routes microsite navigation through the shell history owner and guards', async () => {
  const stop = installNavigation();
  try {
    navigate('/users');
    navigate('/building-control/?editDesign=1');
    const editorState = window.history.state;
    vi.resetModules();
    const microsite = await import('../../src/shared/frontend/navigation');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    const view = render(<Guard state="dirty" />);
    expect(microsite.navigate('/', 'replace')).toBe(false);
    expect(window.location.pathname).toBe('/building-control/');
    expect(microsite.navigate('/', 'replace')).toBe(true);
    expect(window.history.state).toEqual(editorState);
    expect(confirm).toHaveBeenCalledTimes(2);
    view.rerender(<Guard state="clean" />);
    window.history.back();
    await waitFor(() => expect(window.location.pathname).toBe('/users'));
  } finally { stop(); }
});
