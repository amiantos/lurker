// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The document title for a location (#1462).

export const APP_TITLE = 'Lurker';

export interface TitleBuffer {
  kind: string;
  target: string;
}

const SUFFIX = ` - ${APP_TITLE}`;

/** `buffer` is null off a buffer route, and on one whose buffer the store does
 *  not hold yet. The system buffer is itself labelled "Lurker". */
export function pageTitle(
  routeName: unknown,
  buffer: TitleBuffer | null,
  networkName: string | null,
): string {
  if (routeName === 'settings') return `Settings${SUFFIX}`;
  if (routeName === 'admin') return `Admin${SUFFIX}`;
  if (!buffer || buffer.kind === 'system') return APP_TITLE;
  if (buffer.kind === 'server') return networkName ? `${networkName}${SUFFIX}` : APP_TITLE;
  return networkName ? `${buffer.target} / ${networkName}${SUFFIX}` : `${buffer.target}${SUFFIX}`;
}
