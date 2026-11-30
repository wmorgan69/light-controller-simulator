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

const apiBase = typeof document === 'undefined'
  ? '/api'
  : document.querySelector<HTMLMetaElement>('meta[name="api-base"]')?.content || '/api';

export function apiPath(path: string, buildingId = selectedBuildingId()): string {
  return createBuildingApiPath(apiBase, path, buildingId ?? 'invalid-building-selection');
}
