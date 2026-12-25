import { renameSync } from 'node:fs';

const wait = new Int32Array(new SharedArrayBuffer(4));
const backoff = [10, 20, 40, 80, 160, 320];

// A Windows reader can briefly deny replacement even while our SQLite writer
// lock is held. Keep the original file in place until the rename succeeds.
export function publishFile(from, to, rename = renameSync, platform = process.platform) {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (platform !== 'win32' || attempt >= backoff.length ||
          !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      Atomics.wait(wait, 0, 0, backoff[attempt]);
    }
  }
}
