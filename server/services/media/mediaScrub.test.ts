// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubMediaFile, MediaScrubError } from './mediaScrub.js';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-mediascrub-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(name: string, bytes: Buffer): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, bytes);
  return p;
}

/** An ISO-BMFF box: [size][type][payload]. */
function box(type: string, payload: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(8 + payload.length);
  return Buffer.concat([size, Buffer.from(type, 'latin1'), payload]);
}

/** A version-0 mvhd with creation/modification times set, as a real muxer writes. */
function mvhd(creation: number): Buffer {
  const p = Buffer.alloc(100);
  p.writeUInt8(0, 0); // version 0
  p.writeUInt32BE(creation, 4); // creation_time
  p.writeUInt32BE(creation, 8); // modification_time
  p.writeUInt32BE(1000, 12); // timescale
  p.writeUInt32BE(5000, 16); // duration
  return box('mvhd', p);
}

/** QuickTime stores GPS in moov/udta/©xyz. */
const GPS = '+37.7749-122.4194/';
function udtaWithGps(): Buffer {
  const xyz = box('©xyz', Buffer.concat([Buffer.from([0x00, 0x12, 0x15, 0xc7]), Buffer.from(GPS)]));
  const make = box('©mak', Buffer.from('Apple'));
  return box('udta', Buffer.concat([xyz, make]));
}

function mp4WithGps(creation = 0xe679e672): Buffer {
  const ftyp = box(
    'ftyp',
    Buffer.concat([Buffer.from('isom'), Buffer.alloc(4), Buffer.from('mp42')]),
  );
  const moov = box('moov', Buffer.concat([mvhd(creation), udtaWithGps()]));
  const mdat = box('mdat', Buffer.alloc(2048, 0xab));
  return Buffer.concat([ftyp, moov, mdat]);
}

/** A version-0 tkhd/mdhd: creation/modification sit at the same offsets as in mvhd. */
function timestamped(type: string, creation: number): Buffer {
  const p = Buffer.alloc(32);
  p.writeUInt8(0, 0); // version 0
  p.writeUInt32BE(creation, 4); // creation_time
  p.writeUInt32BE(creation, 8); // modification_time
  p.writeUInt32BE(0x5eed, 12); // the field after them
  return box(type, p);
}

/**
 * Box layout, brand and metadata strings of a real Galaxy voice recording; the audio
 * is filler, since a real file is somebody's voice. Unlike the other fixtures, `mdat`
 * precedes `moov`, so the walker must skip the payload by its declared length.
 */
const SAMSUNG_METADATA = [
  'com.sec.android.app.voicenote.common.util.VoiceRecorderData',
  'com.sec.android.app.voicenote.common.util.MeetingData',
  'com.android.version',
  'com.samsung.android.utc_offset',
  '-0400', // the recorder's timezone
];
const SAMSUNG_MDAT_BYTES = 2048;

function samsungVoiceMemo(creation = 0xe6972a18): Buffer {
  const ftyp = box(
    'ftyp',
    Buffer.concat([Buffer.from('3gp4'), Buffer.alloc(4), Buffer.from('isom'), Buffer.from('3gp4')]),
  );
  const mdat = box('mdat', Buffer.alloc(SAMSUNG_MDAT_BYTES, 0xcd));
  const java = Buffer.from([0xac, 0xed, 0x00, 0x05]); // Java serialization magic
  const udta = box(
    'udta',
    Buffer.concat([
      box('vrdt', Buffer.concat([java, Buffer.from(SAMSUNG_METADATA[0])])),
      box('metd', Buffer.concat([java, Buffer.from(SAMSUNG_METADATA[1])])),
    ]),
  );
  const meta = box(
    'meta',
    Buffer.concat([
      Buffer.alloc(4), // FullBox version+flags
      Buffer.from(SAMSUNG_METADATA[2]),
      Buffer.from(SAMSUNG_METADATA[3]),
      Buffer.from(SAMSUNG_METADATA[4]),
    ]),
  );
  const trak = box(
    'trak',
    Buffer.concat([timestamped('tkhd', creation), box('mdia', timestamped('mdhd', creation))]),
  );
  const moov = box('moov', Buffer.concat([mvhd(creation), udta, meta, trak]));
  return Buffer.concat([ftyp, mdat, moov]);
}

describe('scrubMediaFile — ISO-BMFF', () => {
  it('destroys GPS and device metadata, and never changes the file length', async () => {
    const original = mp4WithGps();
    const p = write('gps.mp4', original);
    expect(fs.readFileSync(p).includes(Buffer.from(GPS))).toBe(true);

    await scrubMediaFile(p, 'video/mp4');
    const after = fs.readFileSync(p);

    expect(after.includes(Buffer.from(GPS))).toBe(false);
    expect(after.includes(Buffer.from('Apple'))).toBe(false);
    expect(after.includes(Buffer.from('udta'))).toBe(false);
    expect(after.includes(Buffer.from('free'))).toBe(true);
    // Equal length keeps the stco/co64 chunk offsets into mdat valid.
    expect(after.length).toBe(original.length);
  });

  it('zeroes recording timestamps but leaves the structural fields alone', async () => {
    const p = write('times.mp4', mp4WithGps(0xe679e672));
    await scrubMediaFile(p, 'video/mp4');
    const after = fs.readFileSync(p);

    const at = after.indexOf(Buffer.from('mvhd')) + 4;
    expect(after.readUInt8(at)).toBe(0); // version
    expect(after.readUInt32BE(at + 4)).toBe(0); // creation_time
    expect(after.readUInt32BE(at + 8)).toBe(0); // modification_time
    expect(after.readUInt32BE(at + 12)).toBe(1000); // timescale
    expect(after.readUInt32BE(at + 16)).toBe(5000); // duration
  });

  it('leaves the media payload (mdat) byte-for-byte intact', async () => {
    const original = mp4WithGps();
    const p = write('payload.mp4', original);
    await scrubMediaFile(p, 'video/mp4');
    const after = fs.readFileSync(p);

    const start = original.indexOf(Buffer.from('mdat')) + 4;
    expect(after.subarray(start).equals(original.subarray(start))).toBe(true);
  });

  it('strips what a Samsung voice recorder writes into a 3GPP container', async () => {
    // The metadata sits after a large mdat; the container differs from mp4 only in
    // the `ftyp` brand.
    const original = samsungVoiceMemo();
    const p = write('samsung.3gp', original);
    for (const s of SAMSUNG_METADATA) {
      expect(original.includes(Buffer.from(s))).toBe(true);
    }

    await scrubMediaFile(p, 'video/3gpp');
    const after = fs.readFileSync(p);

    for (const s of SAMSUNG_METADATA) {
      expect(after.includes(Buffer.from(s))).toBe(false);
    }
    expect(after.includes(Buffer.from('udta'))).toBe(false);
    expect(after.includes(Buffer.from('meta'))).toBe(false);
    expect(after.includes(Buffer.from('free'))).toBe(true);

    // `ftyp` is the first 24 bytes.
    expect(after.length).toBe(original.length);
    expect(after.subarray(0, 24).equals(original.subarray(0, 24))).toBe(true);
    const mdatFrom = original.indexOf(Buffer.from('mdat')) + 4;
    const mdatTo = mdatFrom + SAMSUNG_MDAT_BYTES;
    expect(after.subarray(mdatFrom, mdatTo).equals(original.subarray(mdatFrom, mdatTo))).toBe(true);
  });

  it('zeroes recording timestamps in tkhd and mdhd, not just mvhd', async () => {
    // A real recording carries the same wall-clock in all three boxes.
    const original = samsungVoiceMemo(0xe6972a18);
    const p = write('samsung-times.3gp', original);
    await scrubMediaFile(p, 'video/3gpp');
    const after = fs.readFileSync(p);

    for (const type of ['mvhd', 'tkhd', 'mdhd']) {
      const at = after.indexOf(Buffer.from(type)) + 4;
      expect({ type, was: original.readUInt32BE(at + 4) }).toEqual({
        type,
        was: 0xe6972a18,
      });
      expect({ type, creation: after.readUInt32BE(at + 4) }).toEqual({ type, creation: 0 });
      expect({ type, modification: after.readUInt32BE(at + 8) }).toEqual({
        type,
        modification: 0,
      });
    }
    for (const type of ['tkhd', 'mdhd']) {
      const at = after.indexOf(Buffer.from(type)) + 4;
      expect({ type, kept: after.readUInt32BE(at + 12) }).toEqual({ type, kept: 0x5eed });
    }
  });

  it('walks a REAL file written by a real muxer (macOS `say` → m4a)', async () => {
    // `say` writes a genuine ISO-BMFF file (AAC in MP4, ftyp M4A), the container
    // of an iPhone voice memo.
    const p = path.join(dir, 'real.m4a');
    try {
      execFileSync('say', ['-o', p, 'lurker media scrub test'], { stdio: 'ignore' });
    } catch {
      return; // not on macOS
    }
    const before = fs.readFileSync(p);
    expect(before.subarray(4, 8).toString()).toBe('ftyp');

    await scrubMediaFile(p, 'audio/x-m4a');
    const after = fs.readFileSync(p);

    expect(after.length).toBe(before.length);
    expect(after.subarray(0, 8).equals(before.subarray(0, 8))).toBe(true); // ftyp header
    const at = after.indexOf(Buffer.from('mvhd')) + 4;
    expect(before.readUInt32BE(at + 4)).toBeGreaterThan(0);
    expect(after.readUInt32BE(at + 4)).toBe(0);
    const mdatAt = before.indexOf(Buffer.from('mdat'));
    expect(after.subarray(mdatAt).equals(before.subarray(mdatAt))).toBe(true);

    // Byte checks cannot prove the file still parses; CoreAudio is an independent
    // parser.
    const info = execFileSync('afinfo', [p], { encoding: 'utf8' });
    expect(info).toMatch(/Num Tracks:\s*1/);
    expect(info).toMatch(/estimated duration:\s*[1-9]/); // non-zero, i.e. decodable
  });

  it('refuses a malformed container rather than passing the metadata through', async () => {
    // A box claiming to be bigger than the file. Falling back to the original bytes
    // would ship the GPS.
    const bad = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from('moov')]);
    await expect(scrubMediaFile(write('bad.mp4', bad), 'video/mp4')).rejects.toBeInstanceOf(
      MediaScrubError,
    );
  });
});

describe('scrubMediaFile — MP3', () => {
  function mp3(withId3v2: boolean, withId3v1: boolean): Buffer {
    const frames = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(512, 0x55)]);
    const parts: Buffer[] = [];
    if (withId3v2) {
      const body = Buffer.alloc(200);
      Buffer.from('TPE1').copy(body, 0);
      Buffer.from('Secret Artist Name').copy(body, 10);
      const size = Buffer.from([0x00, 0x00, 0x01, 0x48]); // synchsafe 200
      parts.push(Buffer.concat([Buffer.from('ID3'), Buffer.from([0x03, 0x00, 0x00]), size, body]));
    }
    parts.push(frames);
    if (withId3v1) {
      const v1 = Buffer.alloc(128);
      Buffer.from('TAG').copy(v1, 0);
      Buffer.from('Private Title').copy(v1, 3);
      parts.push(v1);
    }
    return Buffer.concat(parts);
  }

  it('blanks ID3v2 frames and ID3v1 fields, keeping the file length', async () => {
    const original = mp3(true, true);
    const p = write('tagged.mp3', original);
    await scrubMediaFile(p, 'audio/mpeg');
    const after = fs.readFileSync(p);

    expect(after.includes(Buffer.from('Secret Artist Name'))).toBe(false);
    expect(after.includes(Buffer.from('Private Title'))).toBe(false);
    // An ID3v2 body of zeros is legal padding; a `TAG` with blank fields is an
    // empty ID3v1.
    expect(after.subarray(0, 3).toString()).toBe('ID3');
    expect(after.subarray(after.length - 128, after.length - 125).toString()).toBe('TAG');
    expect(after.length).toBe(original.length);
    // The first audio frame follows the 210-byte ID3v2 tag.
    expect(after.readUInt16BE(210) === original.readUInt16BE(210)).toBe(true);
  });

  it('is a no-op on an untagged mp3', async () => {
    const original = mp3(false, false);
    const p = write('plain.mp3', original);
    await scrubMediaFile(p, 'audio/mpeg');
    expect(fs.readFileSync(p).equals(original)).toBe(true);
  });
});

describe('scrubMediaFile — pathological nesting', () => {
  function box(type: string, payload: Buffer): Buffer {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(8 + payload.length);
    return Buffer.concat([size, Buffer.from(type, 'latin1'), payload]);
  }

  it('refuses a file that nests metadata below the depth guard, rather than passing it through', async () => {
    let inner = box('udta', Buffer.from('+37.7749-122.4194/'));
    for (let i = 0; i < 10; i++) inner = box('moov', inner);
    const ftyp = box(
      'ftyp',
      Buffer.concat([Buffer.from('isom'), Buffer.alloc(4), Buffer.from('mp42')]),
    );
    const p = write('nested.mp4', Buffer.concat([ftyp, inner]));

    await expect(scrubMediaFile(p, 'video/mp4')).rejects.toBeInstanceOf(MediaScrubError);
    // A refused file stays unscrubbed on disk; the route answers 415 and discards it.
    expect(fs.readFileSync(p).includes(Buffer.from('+37.7749'))).toBe(true);
  });

  it('still handles the deepest nesting a real muxer produces (moov → trak → mdia)', async () => {
    const mdia = box('mdia', box('udta', Buffer.from('device: iPhone')));
    const trak = box('trak', Buffer.concat([mdia, box('udta', Buffer.from('+37.7749/'))]));
    const moov = box('moov', trak);
    const ftyp = box(
      'ftyp',
      Buffer.concat([Buffer.from('isom'), Buffer.alloc(4), Buffer.from('mp42')]),
    );
    const p = write('deep-ok.mp4', Buffer.concat([ftyp, moov]));

    await scrubMediaFile(p, 'video/mp4');
    const after = fs.readFileSync(p);
    expect(after.includes(Buffer.from('+37.7749'))).toBe(false);
    expect(after.includes(Buffer.from('iPhone'))).toBe(false);
  });
});
