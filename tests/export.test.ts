import type { Response } from 'express';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDb, owner, type Db } from '../server/db';
import { exportData } from '../server/export';

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
  owner(db);
  db.prepare('INSERT INTO artists VALUES (?, ?)').run('artist', 'Synthetic artist');
  db.prepare('INSERT INTO tracks VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('track', 'Synthetic track', 'artist', null, null, 'track', 'exact-name');
  const event = db.prepare(`INSERT INTO listening_events
    (user_id, track_id, ts, ms, precision, fingerprint, occurrence) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  event.run('owner', 'track', 1609459201000, 2000, 'timestamp', 'second', 1);
  event.run('owner', 'track', 1609459200000, 4000, 'timestamp', 'first', 1);
});

afterEach(() => db.close());

function responseWith(sink: Writable) {
  const headers = new Map<string, string>();
  const response = Object.assign(sink, {
    setHeader: (key: string, value: string) => headers.set(key, value),
  }) as unknown as Response;
  return { response, headers };
}

it('settles a history export after its backpressured destination closes', async () => {
  let writes = 0;
  const sink = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, done) {
      if (++writes === 1) done();
      else this.emit('stalled');
    },
  });
  const { response } = responseWith(sink);
  const stalled = once(sink, 'stalled');
  const transfer = exportData(db, 'owner', {}, response);
  await stalled;
  sink.destroy();
  await expect(transfer).resolves.toBeUndefined();
}, 1500);

it('keeps JSON framing, chronological order and download headers', async () => {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const { response, headers } = responseWith(sink);
  await exportData(db, 'owner', {}, response, 'json');
  const data = JSON.parse(Buffer.concat(chunks).toString());
  expect(data.map(({ ts, ms }: { ts: string; ms: number }) => [ts, ms])).toEqual([
    ['2021-01-01T00:00:00.000Z', 4000],
    ['2021-01-01T00:00:01.000Z', 2000],
  ]);
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(headers.get('Content-Disposition')).toBe('attachment; filename="listenvault-history.json"');
});
