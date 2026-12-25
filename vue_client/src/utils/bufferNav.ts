// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * router.push resolves asynchronously, so the route reports the previous buffer
 * while a push is in flight. The in-flight target, when set, is the one to compare.
 * Checking the route as well would skip a return to the buffer being left, and the
 * landing push would then undo that choice.
 */
export function shouldPushBuffer(
  id: number,
  routeId: number | null,
  inFlightId: number | null,
): boolean {
  return (inFlightId != null ? inFlightId : routeId) !== id;
}

/**
 * Activating the buffer the route already names (a cold load of /buffer/:id/members)
 * stays on the members screen. An id-less activation (an optimistic DM) always leaves.
 */
export function shouldLeaveMembers(
  activeBufferId: number | null | undefined,
  routeIdParam: unknown,
): boolean {
  return activeBufferId == null || String(activeBufferId) !== routeIdParam;
}
