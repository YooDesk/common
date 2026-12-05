import { finished } from 'node:stream/promises';

// Compare a tiny known fixture in-place; never collect an untrusted download.
export async function verifyFixtureDownload(stream, expected, timeoutMs = 10000) {
  if (
    !stream ||
    typeof stream.destroy !== 'function' ||
    !Buffer.isBuffer(expected) ||
    expected.length > 65536 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new Error('invalid fixture download');
  let offset = 0;
  const timer = setTimeout(() => stream.destroy(new Error('fixture download deadline')), timeoutMs);
  try {
    for await (const chunk of stream) {
      if (
        !Buffer.isBuffer(chunk) ||
        chunk.length > expected.length - offset ||
        !chunk.equals(expected.subarray(offset, offset + chunk.length))
      )
        throw new Error('fixture download content mismatch');
      offset += chunk.length;
    }
    if (offset !== expected.length) throw new Error('fixture download truncated');
  } finally {
    clearTimeout(timer);
    stream.destroy();
    await finished(stream, { cleanup: true }).catch(() => {});
  }
}

// Includes the wait before createReadStream, which Playwright may postpone until
// the artifact finishes. A deadline must cancel the owned download/owner, not
// merely abandon its promise. Successful fixture artifacts are removed too.
export async function verifyPlaywrightFixtureDownload(
  downloadEvent,
  trigger,
  expected,
  { timeoutMs = 10000, cancelOwner } = {},
) {
  if (
    !Buffer.isBuffer(expected) ||
    expected.length > 65536 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 30000 ||
    typeof trigger !== 'function' ||
    typeof cancelOwner !== 'function'
  )
    throw new Error('invalid fixture download operation');
  let download,
    stream,
    settled = false,
    failed = false,
    timer;
  const started = performance.now();
  const observed = Promise.resolve(downloadEvent).then((value) => {
    download = value;
    return value;
  });
  let eventSettled = false,
    actionSettled = false;
  observed.then(
    () => {
      eventSettled = true;
    },
    () => {
      eventSettled = true;
    },
  );
  const action = Promise.resolve().then(trigger);
  action.then(
    () => {
      actionSettled = true;
    },
    () => {
      actionSettled = true;
    },
  );
  const joined = () => Promise.allSettled([operation, observed, action]);
  const operation = (async () => {
    await Promise.all([observed, action]);
    stream = await download.createReadStream();
    await verifyFixtureDownload(
      stream,
      expected,
      Math.max(1, timeoutMs - (performance.now() - started)),
    );
  })();
  operation.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const bounded = async (promise) => {
    let stop;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          stop = setTimeout(() => reject(new Error('fixture download cleanup incomplete')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(stop);
    }
  };
  try {
    await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('fixture download deadline')), timeoutMs);
      }),
    ]);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    clearTimeout(timer);
    stream?.destroy();
    let incomplete = false;
    if (failed && (!settled || !eventSettled || !actionSettled)) {
      if (download) {
        try {
          await bounded(download.cancel());
        } catch {
          incomplete = true;
        }
      }
      if (!download || incomplete) {
        try {
          await bounded(cancelOwner());
        } catch {
          incomplete = true;
        }
      }
      try {
        await bounded(joined());
      } catch {
        try {
          await bounded(cancelOwner());
          await bounded(joined());
        } catch {
          incomplete = true;
        }
      }
    }
    if (download) {
      try {
        await bounded(download.delete());
      } catch {
        incomplete = true;
      }
    }
    if (incomplete) throw new Error('fixture download cleanup incomplete');
  }
}
