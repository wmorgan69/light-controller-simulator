import { text } from '../../../shared/frontend/localization.en.js';

export type Role = 'viewer' | 'operator' | 'editor' | 'owner';
export const roles: Role[] = ['viewer', 'operator', 'editor', 'owner'];
export const roleLabels: Record<Role, string> = {
  viewer: text.roleViewer, operator: text.roleOperator, editor: text.roleEditor, owner: text.roleOwner
};
export const isRole = (value: unknown): value is Role => typeof value === 'string' && roles.includes(value as Role);
