import { navigate, navigationEvent } from './navigation.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const selectionChangedEvent = 'devices:building-selection-changed';
export const buildingUnavailableEvent = 'devices:building-unavailable';

export function signalBuildingUnavailable(buildingId: string): void {
  window.dispatchEvent(new window.CustomEvent(buildingUnavailableEvent, { detail: buildingId.toLowerCase() }));
}

export function isBuildingId(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value);
}

export function selectedBuildingId(search = window.location.search): string | null {
  const value = new URLSearchParams(search).get('buildingId');
  return value && isBuildingId(value) ? value.toLowerCase() : null;
}

export function withBuildingSelection(path: string, buildingId: string): string {
  const url = new URL(path, window.location.origin);
  url.searchParams.delete('buildingSelection');
  url.searchParams.set('buildingId', buildingId);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function setBuildingSelection(buildingId: string, mode: 'push' | 'replace' = 'push'): boolean {
  if (!isBuildingId(buildingId)) throw new TypeError('A valid building ID is required.');
  const url = new URL(window.location.href);
  const normalized = buildingId.toLowerCase();
  if (url.searchParams.get('buildingId')?.toLowerCase() === normalized) return true;
  url.searchParams.set('buildingId', normalized);
  url.searchParams.delete('buildingSelection');
  url.searchParams.delete('editDesign');
  url.searchParams.delete('returnTo');
  const stateUrl = `${url.pathname}${url.search}${url.hash}`;
  if (!navigate(stateUrl, mode)) return false;
  window.dispatchEvent(new Event(selectionChangedEvent));
  return true;
}

export function clearBuildingSelection(): boolean {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('buildingId') && url.searchParams.get('buildingSelection') === 'none') return true;
  url.searchParams.delete('buildingId');
  url.searchParams.set('buildingSelection', 'none');
  if (!navigate(`${url.pathname}${url.search}${url.hash}`, 'replace')) return false;
  window.dispatchEvent(new Event(selectionChangedEvent));
  return true;
}

export function subscribeToBuildingSelectionChanges(listener: () => void): () => void {
  window.addEventListener('popstate', listener);
  window.addEventListener(selectionChangedEvent, listener);
  window.addEventListener(navigationEvent, listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener(selectionChangedEvent, listener);
    window.removeEventListener(navigationEvent, listener);
  };
}
