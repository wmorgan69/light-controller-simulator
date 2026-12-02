import { selectedBuildingId } from '../../../shared/frontend/building-selection.js';

export function createApiPath(apiBase: string, path: string): string {
  const base = `/${apiBase.split('/').filter(Boolean).join('/')}`;
  const suffix = path.replace(/^\/api(?=\/|$)/, '').replace(/^\/+/, '');
  return suffix ? `${base}/${suffix}` : base;
}

export function createBuildingApiPath(apiBase: string, path: string, buildingId: string): string {
  const suffix = path.replace(/^\/api(?=\/|$)/, '').replace(/^\/+/, '');
  return createApiPath(apiBase, `/api/buildings/${buildingId}/${suffix}`);
}

const standaloneApiBase = typeof document === 'undefined'
  ? '/api'
  : document.querySelector<HTMLMetaElement>('meta[name="api-base"]')?.content || '/api';

let embedded = false;

export function setEmbeddedApiBase(value: boolean): void {
  embedded = value;
}

export function apiPath(path: string, buildingId = selectedBuildingId()): string {
  const apiBase = embedded ? '/api/instrumentation' : standaloneApiBase;
  return createBuildingApiPath(apiBase, path, buildingId ?? 'invalid-building-selection');
}
