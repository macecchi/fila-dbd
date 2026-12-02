import { describe, it, expect } from 'vitest';
import { computeWrappedStats, isMoneyText, sanitizeBuildThemes } from './wrapped';
import { createTestD1 } from './test/d1';
import { CURRENT_WRAPPED_EDITION } from '@filadbd/shared';

// The stats SQL against the real schema (every migration applied), not a mock.
type Row = {
  donor: string; character?: string; type?: string; source?: string; amount?: number; done?: number;
  timestamp?: string; deleted?: boolean; unidentified?: boolean; message?: string; room?: string; extras?: string | null;
};

async function seed(rows: Row[]) {
  const { d1 } = await createTestD1();
  await d1.prepare("INSERT INTO rooms (id, channel_login) VALUES ('streamer', 'streamer'), ('other', 'other')").run();
  let id = 0;
  for (const r of rows) {
    id += 1;
    await d1.prepare(
      `INSERT INTO requests (id, room_id, position, timestamp, donor, amount_val, message, character, type, done, source, needs_identification, deleted_at, extras)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, r.room ?? 'streamer', id, r.timestamp ?? '2026-03-10T20:00:00.000Z', r.donor, r.amount ?? 0, r.message ?? '',
      r.character ?? '', r.type ?? 'killer', r.done ?? 1, r.source ?? 'donation', r.unidentified ? 1 : 0,
      r.deleted ? '2026-03-11T00:00:00.000Z' : null, r.extras ?? null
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

    const { stats, requesterNames } = await computeWrappedStats(d1, 'streamer', CURRENT_WRAPPED_EDITION);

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

  });

  it('answers with zeros for a room with nothing in the edition', async () => {
    const d1 = await seed([{ donor: 'ana', character: 'Huntress', timestamp: '2027-02-01T00:00:00.000Z' }]);
    const { stats } = await computeWrappedStats(d1, 'streamer', CURRENT_WRAPPED_EDITION);
    expect(stats.totalRequests).toBe(0);
    expect(stats.topKillers).toEqual([]);
    expect(stats.busiestDay).toBeNull();
  });

  it('counts builds once per donation and skips bids, broken extras, deleted rows and other rooms', async () => {
    const build = (text: string) => JSON.stringify([{ type: 'build', text }]);
    const at = (n: number) => `2026-05-${String(10 + n).padStart(2, '0')}T20:00:00.000Z`;
    const d1 = await seed([
      // One donation paying for three Pigs: one build.
      { donor: 'ana', character: 'Pig', timestamp: at(1), extras: build('8PIGS') },
      { donor: 'ana', character: 'Pig', timestamp: at(1), extras: build('8PIGS') },
      { donor: 'ana', character: 'Pig', timestamp: at(1), extras: build('8PIGS') },
      { donor: 'Ana', character: 'Huntress', timestamp: at(2), extras: build('full totem') },
      { donor: 'beto', character: 'Pig', timestamp: at(3), extras: build('build de aura') },
      { donor: 'caio', character: 'Meg Thomas', type: 'survivor', timestamp: at(4), extras: build('sabotagem e caixa de ferramentas') },
      { donor: 'streamer', character: 'Trapper', source: 'manual', timestamp: at(5), extras: build('arruinar e gancho branco') },
      { donor: 'dani', character: 'Nurse', timestamp: at(6), extras: build('100 no Over') },
      { donor: 'edu', character: 'Nurse', timestamp: at(7), extras: build('10 reais') },
      { donor: 'fabi', character: 'Nurse', timestamp: at(8), extras: null },
      { donor: 'gil', character: 'Nurse', timestamp: at(9), extras: '' },
      { donor: 'hugo', character: 'Nurse', timestamp: at(10), extras: '{not json' },
      { donor: 'ivo', character: 'Nurse', timestamp: at(11), extras: '{}' },
      { donor: 'ivo', character: 'Nurse', timestamp: at(12), extras: '"x"' },
      { donor: 'ivo', character: 'Nurse', timestamp: at(13), extras: '[1, "build"]' },
      { donor: 'jo', character: 'Nurse', timestamp: at(14), extras: build('   ') },
      { donor: 'kai', character: 'Nurse', timestamp: at(15), extras: build('apagada'), deleted: true },
      { donor: 'zed', character: 'Wraith', room: 'other', timestamp: at(16), extras: build('de outra sala') },
    ]);

    const { stats, buildTexts } = await computeWrappedStats(d1, 'streamer', CURRENT_WRAPPED_EDITION);

    expect(stats.totalRequests).toBe(16);
    expect(stats.builds?.count).toBe(5);
    expect(stats.builds?.topCharacters).toEqual([
      { character: 'Pig', type: 'killer', count: 2 },
      { character: 'Huntress', type: 'killer', count: 1 },
      { character: 'Meg Thomas', type: 'survivor', count: 1 },
    ]);
    // The streamer's own manual build never makes them the top requester.
    expect(stats.builds?.topRequester).toMatchObject({ count: 2 });
    expect(stats.builds?.topRequester?.donor.toLowerCase()).toBe('ana');
    expect(buildTexts).toHaveLength(5);
    expect(buildTexts.join('\n')).not.toMatch(/100|reais|apagada|outra sala/);
    expect(buildTexts).toContain('Pig: 8PIGS');
  });

  it('leaves builds out when a room has none', async () => {
    const d1 = await seed([{ donor: 'ana', character: 'Huntress' }]);
    const { stats, buildTexts } = await computeWrappedStats(d1, 'streamer', CURRENT_WRAPPED_EDITION);
    expect(stats.builds).toBeUndefined();
    expect(buildTexts).toEqual([]);
  });
});

describe('build text filters', () => {
  it('treats short texts with an amount as bids, not builds', () => {
    for (const t of ['50', '100 no Over', 'bota mais 50', '-40', '10 reais', 'R$ 5 na nurse']) expect(isMoneyText(t)).toBe(true);
    for (const t of ['8PIGS', '5 caçadora', 'full totem', 'Resident Evil 3', 'formando a palavra LuLa e os addons tem q ter o numero 13']) expect(isMoneyText(t)).toBe(false);
  });

  it('keeps at most three short themes with no numbers', () => {
    expect(sanitizeBuildThemes(['full totem', 'Full Totem', '50 no Over', 'skins babadeiras', 3, 'x'.repeat(60), 'resident', 'halloween'])).toEqual(['full totem', 'skins babadeiras', 'resident']);
    expect(sanitizeBuildThemes(undefined)).toEqual([]);
  });
});
