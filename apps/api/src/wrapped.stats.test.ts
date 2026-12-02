import { describe, it, expect } from 'vitest';
import { computeWrappedStats } from './wrapped';
import { createTestD1 } from './test/d1';
import { CURRENT_WRAPPED_EDITION } from '@filadbd/shared';

// The stats SQL against the real schema (every migration applied), not a mock.
type Row = {
  donor: string; character?: string; type?: string; source?: string; amount?: number; done?: number;
  timestamp?: string; deleted?: boolean; unidentified?: boolean; message?: string; room?: string;
};

async function seed(rows: Row[]) {
  const { d1 } = await createTestD1();
  await d1.prepare("INSERT INTO rooms (id, channel_login) VALUES ('streamer', 'streamer'), ('other', 'other')").run();
  let id = 0;
  for (const r of rows) {
    id += 1;
    await d1.prepare(
      `INSERT INTO requests (id, room_id, position, timestamp, donor, amount_val, message, character, type, done, source, needs_identification, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, r.room ?? 'streamer', id, r.timestamp ?? '2026-03-10T20:00:00.000Z', r.donor, r.amount ?? 0, r.message ?? '',
      r.character ?? '', r.type ?? 'killer', r.done ?? 1, r.source ?? 'donation', r.unidentified ? 1 : 0,
      r.deleted ? '2026-03-11T00:00:00.000Z' : null
    ).run();
  }
  return d1;
}

describe('computeWrappedStats', () => {
  it('counts a room\'s own requests and leaves out deleted, non-request and unidentified rows', async () => {
    const d1 = await seed([
      { donor: 'ana', character: 'Huntress', amount: 10 },
      { donor: 'Ana', character: 'Huntress', amount: 20, timestamp: '2026-03-10T21:00:00.000Z' },
      { donor: 'ana', character: 'Huntress', amount: 5, timestamp: '2026-04-02T21:00:00.000Z' },
      { donor: 'beto', character: 'Pig', source: 'chat', done: 0 },
      { donor: 'beto', character: 'Meg Thomas', type: 'survivor', source: 'resub' },
      { donor: 'caio', character: 'Nurse', deleted: true, amount: 500 },
      { donor: 'dani', type: 'none', amount: 50, message: 'boa live' },
      { donor: 'edu', character: 'Identificando...', type: 'unknown', unidentified: true },
      { donor: 'streamer', character: 'Trapper', source: 'manual' },
      { donor: 'zed', character: 'Wraith', room: 'other' },
    ]);

    const { stats, priv, requesterNames } = await computeWrappedStats(d1, 'streamer', CURRENT_WRAPPED_EDITION);

    expect(stats.totalRequests).toBe(6);
    expect(stats.doneRequests).toBe(5);
    expect(stats.killerCount).toBe(5);
    expect(stats.survivorCount).toBe(1);
    expect(stats.distinctCharacters).toBe(4);
    expect(stats.topKillers[0]).toEqual({ character: 'Huntress', count: 3 });
    expect(stats.topSurvivors).toEqual([{ character: 'Meg Thomas', count: 1 }]);
    // Case-insensitive, and never the streamer's own manual entries.
    expect(stats.topRequesters.map((r) => [r.donor.toLowerCase(), r.count])).toEqual([['ana', 3], ['beto', 2]]);
    expect(stats.monthly).toEqual([{ month: '2026-03', count: 5 }, { month: '2026-04', count: 1 }]);
    expect(stats.busiestDay).toEqual({ date: '2026-03-10', count: 5 });
    expect(stats.sources).toEqual({ donation: 3, resub: 1, chat: 1, manual: 1 });
    expect(stats.loyalFan).toMatchObject({ character: 'Huntress', count: 3 });
    expect(new Set(requesterNames.map((n) => n.toLowerCase()))).toEqual(new Set(['ana', 'beto']));

    // Money counts every donation that happened, a "no request" one included; not a deleted one.
    expect(priv.donationCount).toBe(4);
    expect(priv.totalAmount).toBe(85);
    expect(priv.biggestDonation).toMatchObject({ donor: 'dani', amount: 50 });
  });

  it('answers with zeros for a room with nothing in the edition', async () => {
    const d1 = await seed([{ donor: 'ana', character: 'Huntress', timestamp: '2027-02-01T00:00:00.000Z' }]);
    const { stats, priv } = await computeWrappedStats(d1, 'streamer', CURRENT_WRAPPED_EDITION);
    expect(stats.totalRequests).toBe(0);
    expect(stats.topKillers).toEqual([]);
    expect(stats.busiestDay).toBeNull();
    expect(priv.totalAmount).toBe(0);
  });
});
