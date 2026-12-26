// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What a merge does with buffer numbers (#1734); wsHub.bufferNumbers.test.ts
// covers giving and taking them.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestDb } from '../test-utils/testApp.js';

const testDb = setupTestDb('buffer-numbers');

let numbers: typeof import('./bufferNumbers.js');
let renameBuffer: typeof import('./renameBuffer.js').renameBuffer;
let ensureExists: typeof import('./buffers.js').ensureExists;
let resolveBuffer: typeof import('./bufferResolve.js').resolveBuffer;
let userId: number;
let networkId: number;

beforeAll(async () => {
  const { createUser } = await import('./users.js');
  const { createNetwork } = await import('./networks.js');
  ({ ensureExists } = await import('./buffers.js'));
  ({ resolveBuffer } = await import('./bufferResolve.js'));
  ({ renameBuffer } = await import('./renameBuffer.js'));
  numbers = await import('./bufferNumbers.js');
  userId = createUser('num-merge').id;
  networkId = createNetwork(userId, {
    name: 'libera',
    host: 'h',
    port: 6697,
    tls: true,
    nick: 'me',
  })!.id;
});

afterAll(() => testDb.cleanup());

function open(target: string): number {
  ensureExists(userId, networkId, target);
  return resolveBuffer(userId, networkId, target)!.id;
}

describe('buffer numbers through a merge', () => {
  it('the survivor takes the absorbed buffer’s number when it has none', () => {
    const survivor = open('old-nick');
    const absorbed = open('new-nick');
    numbers.setBufferNumber(userId, absorbed, 5);

    renameBuffer(userId, networkId, 'old-nick', 'new-nick');
    expect(numbers.listBufferNumbers(userId)).toEqual([{ bufferId: survivor, number: 5 }]);
  });

  it('the survivor keeps its own number, and the absorbed one is freed', () => {
    const survivor = open('was');
    const absorbed = open('now');
    numbers.setBufferNumber(userId, survivor, 8);
    numbers.setBufferNumber(userId, absorbed, 9);

    renameBuffer(userId, networkId, 'was', 'now');
    expect(numbers.listBufferNumbers(userId)).toEqual([
      { bufferId: resolveBuffer(userId, networkId, 'new-nick')!.id, number: 5 },
      { bufferId: survivor, number: 8 },
    ]);
  });
});
