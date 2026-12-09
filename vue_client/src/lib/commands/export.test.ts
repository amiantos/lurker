// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseExportScope } from './export.js';

describe('parseExportScope', () => {
  it('means this buffer when bare', () => {
    expect(parseExportScope('')).toBe('buffer');
    expect(parseExportScope('   ')).toBe('buffer');
  });

  it('reads the network and all forms, in any case', () => {
    expect(parseExportScope('network')).toBe('network');
    expect(parseExportScope('net')).toBe('network');
    expect(parseExportScope(' ALL ')).toBe('all');
  });

  it('is null for anything else', () => {
    expect(parseExportScope('#lurker')).toBeNull();
    expect(parseExportScope('all now')).toBeNull();
  });
});
