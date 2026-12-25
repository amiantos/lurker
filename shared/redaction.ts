// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The shape a deleted line carries (#1013). The row's text is NULL; the words
// are kept aside (#1593) and ride here as `text`: a deletion only reaches
// clients that honour it, so the rest of the channel still has the line.
export const REDACTION_CAP = 'draft/message-redaction';

export interface Redaction {
  // The author, or an op who removed it.
  by: string;
  // As given; never a default.
  reason?: string;
  // ISO 8601 server-time, or arrival time.
  time: string;
  // Absent on a line deleted before the words were kept (#1593), and on one
  // that had none.
  text?: string;
}

// The deleter is named as the REDACT gave it, which can differ in case from the
// line's stored nick.
export function redactionLabel(r: Redaction, authorNick: string | null | undefined): string {
  const own = !!authorNick && r.by.toLowerCase() === authorNick.toLowerCase();
  let label = own || !r.by ? 'message deleted' : `message deleted by ${r.by}`;
  if (r.reason) label += `: ${r.reason}`;
  return label;
}
