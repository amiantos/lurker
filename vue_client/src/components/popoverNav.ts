// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Keyboard-nav API of VerticalPopover, forwarded by the pickers to MessageInput.
// Declared here because VerticalPopover is a generic SFC, so InstanceType
// cannot be applied to it.
export interface PopoverNav {
  // `delta` is in visual rows (-1 up, +1 down), clamped.
  moveActive: (delta: number) => void;
  confirmActive: () => void;
  hasCandidates: () => boolean;
}
