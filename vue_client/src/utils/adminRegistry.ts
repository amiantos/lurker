// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Tabs of the admin panel: the sidebar's rows and, by id, the pane each renders.

export interface AdminTab {
  /** URL slug (/admin/:id) and the key into the pane component map. */
  id: string;
  label: string;
  /** Hidden in the hosted (node) edition, where the feature doesn't exist. */
  selfHostedOnly?: boolean;
}

export const ADMIN_TABS: readonly AdminTab[] = Object.freeze([
  { id: 'users', label: 'Users' },
  { id: 'invites', label: 'Invites' },
  { id: 'uploaders', label: 'Uploaders' },
  { id: 'networks', label: 'Networks' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'storage', label: 'Storage' },
  { id: 'lockouts', label: 'Lockouts' },
  // Instance-wide settings with no pane of their own (#527).
  { id: 'general', label: 'General' },
  { id: 'dcc', label: 'DCC', selfHostedOnly: true },
]);

export function visibleAdminTabs(isNode: boolean): readonly AdminTab[] {
  return ADMIN_TABS.filter((t) => !(isNode && t.selfHostedOnly));
}

/** Where bare /admin lands. */
export const DEFAULT_ADMIN_TAB = ADMIN_TABS[0].id;

export function isAdminTab(id: string | undefined, isNode = false): boolean {
  return !!id && visibleAdminTabs(isNode).some((t) => t.id === id);
}
