// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// IRCv3 message redaction (draft/message-redaction, #1013): the shape a deleted
// line carries, shared by the server (which stamps it) and the clients (which
// draw the placeholder). The line's text is off the row — NULL there — and this
// says that it went, when, by whom, and why if a reason came. Absent on a line
// that wasn't deleted, like `bookmarked`.
//
// The words themselves are kept to one side (#1593) and ride here as `text`,
// for the reader who asks to see them: a deletion only reaches people on a
// client that honours it, so everyone else in the channel still has the line.
// The capability, spelled once: requested by the connection, offered by the
// bouncer while the network has it, and what the client filter gates REDACT on.
export const REDACTION_CAP = 'draft/message-redaction';

export interface Redaction {
  // The nick that sent the REDACT: the author, or an op who removed it.
  by: string;
  // The REDACT's optional trailing reason, as given. Never a default one.
  reason?: string;
  // When, as server-time (or arrival) — ISO 8601, like a row's `time`.
  time: string;
  // What the line said (#1593). Absent on a line deleted before the words were
  // kept, and on one that had none.
  text?: string;
}

// The placeholder a deleted line shows in place of its text: "message deleted",
// naming who did it when it wasn't the author, and the reason when one came.
// Case-insensitive on the nick — the deleter is named the way the REDACT came,
// which can differ in case from the line's stored nick.
export function redactionLabel(r: Redaction, authorNick: string | null | undefined): string {
  const own = !!authorNick && r.by.toLowerCase() === authorNick.toLowerCase();
  let label = own || !r.by ? 'message deleted' : `message deleted by ${r.by}`;
  if (r.reason) label += `: ${r.reason}`;
  return label;
}
