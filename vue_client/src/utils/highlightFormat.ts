// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A highlight rule's summary parts, shared by the /highlight listing and the
// settings pane.

export interface HighlightSummaryRule {
  pattern: string | null;
  mask: string | null;
  channels: string[] | null;
  kind: string;
  case_sensitive: boolean;
  auto_managed: boolean;
  enabled: boolean;
}

export function highlightKindLabel(kind: string): string {
  // 'plain' is a retired alias for whole-word that the server still accepts.
  return kind === 'full' || kind === 'plain'
    ? 'whole word'
    : kind === 'glob'
      ? 'glob'
      : kind === 'regex'
        ? 'regex'
        : 'contains';
}

// A mask rule lists its keyword here, since the mask is the subject; a keyword
// rule lists its match kind.
export function highlightRuleDetailParts(rule: HighlightSummaryRule): string[] {
  const parts: string[] = [];
  if (rule.mask) {
    if (rule.pattern) {
      parts.push(
        rule.kind === 'regex'
          ? `/${rule.pattern}/`
          : `"${rule.pattern}" (${highlightKindLabel(rule.kind)})`,
      );
    }
  } else {
    parts.push(highlightKindLabel(rule.kind));
  }
  if (rule.case_sensitive) parts.push('case-sensitive');
  if (rule.channels?.length) parts.push(rule.channels.join(', '));
  if (rule.auto_managed) parts.push('auto');
  if (!rule.enabled) parts.push('disabled');
  return parts;
}
