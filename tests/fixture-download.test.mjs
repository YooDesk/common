import { productID as defaultProductID } from './product-id.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyFixtureDownload, verifyPlaywrightFixtureDownload } from './fixture-download.mjs';

test('fixture comparison accepts fragmented binary bytes and rejects truncation/corruption', async () => {
  const expected = Buffer.from([0, 255, 13, 10, 0]);
  const stream = Readable.from([expected.subarray(0, 2), expected.subarray(2)]);
  await verifyFixtureDownload(stream, expected);
  assert.equal(stream.closed, true);
  await assert.rejects(
    verifyFixtureDownload(Readable.from([expected.subarray(0, 3)]), expected),
    /truncated/,
  );
  await assert.rejects(
    verifyFixtureDownload(Readable.from([Buffer.alloc(5)]), expected),
    /content mismatch/,
  );
});

test('a real oversized sparse download closes after the first bounded read', async () => {
  const directory = await mkdtemp(join(tmpdir(), `${defaultProductID}-download-`));
  const path = join(directory, 'oversized.bin');
  try {
    const file = await open(path, 'wx');
    try {
      await file.truncate(64 * 1024 * 1024);
    } finally {
      await file.close();
    }
    const stream = createReadStream(path, { highWaterMark: 4096 });
    await assert.rejects(verifyFixtureDownload(stream, Buffer.alloc(24)), /content mismatch/);
    assert.equal(stream.closed, true);
    assert.ok(stream.bytesRead <= 8192, `oversized body consumed ${stream.bytesRead} bytes`);
  } finally {
    await unlink(path);
    await rmdir(directory);
  }
});

test('a stalled fixture reader is destroyed and joined at the read deadline', async () => {
  const stream = new Readable({ read() {} });
  await assert.rejects(verifyFixtureDownload(stream, Buffer.from('fixture'), 20), /deadline/);
  assert.equal(stream.closed, true);
});

test('deadline cancels and joins an owned artifact stuck before stream creation', async () => {
  let finish,
    cancelled = 0,
    deleted = 0;
  const stream = new Promise((_, reject) => {
    finish = reject;
  });
  const download = {
    createReadStream: () => stream,
    cancel: async () => {
      cancelled++;
      finish(new Error('actual artifact cancelled'));
    },
    delete: async () => {
      deleted++;
    },
  };
  await assert.rejects(
    verifyPlaywrightFixtureDownload(
      Promise.resolve(download),
      async () => {},
      Buffer.from('fixture'),
      {
        timeoutMs: 20,
        cancelOwner: async () => {
          throw new Error('owner should remain usable');
        },
      },
    ),
    /deadline/,
  );
  assert.equal(cancelled, 1);
  assert.equal(deleted, 1);
});

test('a deadline before download headers closes the owner and joins its event wait', async () => {
  let finish,
    closed = 0;
  const event = new Promise((_, reject) => {
    finish = reject;
  });
  await assert.rejects(
    verifyPlaywrightFixtureDownload(event, async () => {}, Buffer.from('fixture'), {
      timeoutMs: 20,
      cancelOwner: async () => {
        closed++;
        finish(new Error('owner closed'));
      },
    }),
    /deadline/,
  );
  assert.equal(closed, 1);
});

test('event rejection still cancels and joins a pending click action', async () => {
  let rejectAction,
    closed = false;
  const action = new Promise((_, reject) => {
    rejectAction = reject;
  });
  await assert.rejects(
    verifyPlaywrightFixtureDownload(
      Promise.reject(new Error('event failed')),
      () => action,
      Buffer.from('fixture'),
      {
        timeoutMs: 1000,
        cancelOwner: async () => {
          closed = true;
          rejectAction(new Error('click cancelled'));
        },
      },
    ),
    /event failed/,
  );
  assert.equal(closed, true);
});
