// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';

export interface NetworkAwayState {
  network_id: number;
  user_id: number;
  away_datetime: string | null;
  back_datetime: string | null;
  away_message: string | null;
  auto_set: number;
}

const getStmt = db.prepare(`
  SELECT network_id, user_id, away_datetime, back_datetime, away_message, auto_set
  FROM network_away_state
  WHERE network_id = ?
`);

const listStmt = db.prepare(`
  SELECT network_id, user_id, away_datetime, back_datetime, away_message, auto_set
  FROM network_away_state
  WHERE user_id = ?
`);

// back_datetime is nulled so a completed pair from the previous cycle is cleared.
const writeAwayStmt = db.prepare(`
  INSERT INTO network_away_state
    (network_id, user_id, away_datetime, back_datetime, away_message, auto_set)
  VALUES (@networkId, @userId, @awayDatetime, NULL, @awayMessage, @autoSet)
  ON CONFLICT(network_id) DO UPDATE SET
    away_datetime = excluded.away_datetime,
    back_datetime = NULL,
    away_message = excluded.away_message,
    auto_set = excluded.auto_set
`);

// Leaves the away fields so the client can render the completed pair. No-op without a row.
const writeBackStmt = db.prepare(`
  UPDATE network_away_state
  SET back_datetime = @backDatetime
  WHERE network_id = @networkId
`);

export function getNetworkAwayState(networkId: number): NetworkAwayState | null {
  return (getStmt.get(networkId) as NetworkAwayState | undefined) ?? null;
}

/** A network that was never away has no row. */
export function listNetworkAwayStates(userId: number): NetworkAwayState[] {
  return listStmt.all(userId) as NetworkAwayState[];
}

export function isAwayRow(row: NetworkAwayState | null | undefined): boolean {
  return !!row?.away_datetime && !row.back_datetime;
}

export function writeAwayMarker(
  userId: number,
  networkId: number,
  {
    awayDatetime,
    awayMessage,
    autoSet,
  }: { awayDatetime: string; awayMessage?: string | null; autoSet?: boolean },
): void {
  writeAwayStmt.run({
    networkId,
    userId,
    awayDatetime,
    awayMessage: awayMessage ?? null,
    autoSet: autoSet ? 1 : 0,
  });
}

export function writeBackMarker(networkId: number, backDatetime: string): void {
  writeBackStmt.run({ networkId, backDatetime });
}
