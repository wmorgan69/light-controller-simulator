import { selectedBuildingId } from '../../../../shared/frontend/building-selection.js';

export function createApiPath(apiBase: string, path: string): string {
  const base = `/${apiBase.split('/').filter(Boolean).join('/')}`;
  if (path === base || path.startsWith(`${base}/`)) return path;
  const suffix = path.replace(/^\/api(?=\/|$)/, '').replace(/^\/+/, '');
  return suffix ? `${base}/${suffix}` : base;
}

const apiBase = typeof document === 'undefined'
  ? '/api'
  : document.querySelector<HTMLMetaElement>('meta[name="api-base"]')?.content || '/api';

export function apiPath(path: string): string {
  const buildingId = selectedBuildingId() ?? 'invalid-building-selection';
  const buildingRoot = createApiPath(apiBase, `/api/buildings/${buildingId}`);
  const scopedPrefix = createApiPath(apiBase, '/api/buildings');
  if (path === buildingRoot || path.startsWith(`${buildingRoot}/`) || path.startsWith(`${buildingRoot}?`))
    return path;
  if (path === scopedPrefix || path.startsWith(`${scopedPrefix}/`))
    throw new TypeError('The API path does not match the selected building.');
  const suffix = path.replace(/^\/api(?=\/|$)/, '').replace(/^\/+/, '');
  return suffix ? `${buildingRoot}/${suffix}` : buildingRoot;
}
