import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  buildVideoStorageKey,
  isValidMp4OrMovHeader,
  LocalStorageAdapter,
  resolveSafeLocalPath,
} from '../dist/storage/storage.js';

test('buildVideoStorageKey ignores filenames and resolveSafeLocalPath blocks traversal', () => {
  const key = buildVideoStorageKey('user-1', 'asset-2', 'video/mp4');
  assert.equal(key, 'videos/user-1/asset-2.mp4');

  const movKey = buildVideoStorageKey('user-1', 'asset-3', 'video/quicktime');
  assert.equal(movKey, 'videos/user-1/asset-3.mov');

  assert.throws(() => resolveSafeLocalPath('/tmp/uploads', '../../etc/passwd'));
});

test('LocalStorageAdapter validates MP4 ftyp header and enforces size cap', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'sp-storage-'));
  try {
    const adapter = new LocalStorageAdapter(tempDir, 'http://localhost:4000');

    // Valid ISO BMFF / MP4 ftyp header
    const validMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypmp42', 'ascii'),
      Buffer.alloc(32, 0x01),
    ]);
    assert.equal(isValidMp4OrMovHeader(validMp4), true);

    const written = await adapter.writeLocalStream(
      'videos/u1/a1.mp4',
      Readable.from([validMp4]),
      1024
    );
    assert.equal(written, validMp4.length);
    assert.deepEqual(await adapter.exists('videos/u1/a1.mp4'), {
      exists: true,
      sizeBytes: validMp4.length,
    });

    // Reject spoofed plain text file claiming to be video/mp4
    await assert.rejects(
      adapter.writeLocalStream(
        'videos/u1/bad.mp4',
        Readable.from([Buffer.from('not a real video file at all!')]),
        1024
      ),
      /Invalid video file header/
    );
    assert.deepEqual(await adapter.exists('videos/u1/bad.mp4'), { exists: false });

    // Reject oversized video
    await assert.rejects(
      adapter.writeLocalStream('videos/u1/big.mp4', Readable.from([validMp4]), 16),
      /exceeds 16 byte limit/
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
