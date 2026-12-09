import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sign } from 'hono/jwt';
import app from './index';
import { computeWrappedStats, generateWrappedNarrative, NarrativeError } from './wrapped';
import { createTestD1 } from './test/d1';
import type { Database } from 'sql.js';
import type { WrappedStats, WrappedNarrative, WrappedPayload } from '@filadbd/shared';

vi.mock('./gemini', () => ({ extractCharacters: vi.fn() }));
vi.mock('./wrapped', async (importOriginal) => ({
  NarrativeError: (await importOriginal<typeof import('./wrapped')>()).NarrativeError,
  computeWrappedStats: vi.fn(),
  generateWrappedNarrative: vi.fn(),
}));
vi.mock('./twitch', () => ({
  getAppToken: vi.fn().mockResolvedValue(null),
  getValidatedAppToken: vi.fn().mockResolvedValue(null),
  fetchProfiles: vi.fn().mockResolvedValue([]),
  fetchStreams: vi.fn().mockResolvedValue([]),
  fetchRecentVodThumbs: vi.fn().mockResolvedValue([]),
  cacheProfiles: vi.fn(),
  sendChatMessage: vi.fn(),
  checkBotIsMod: vi.fn(),
}));

const mockCompute = vi.mocked(computeWrappedStats);
const mockNarrative = vi.mocked(generateWrappedNarrative);

const STATS: WrappedStats = {
  totalRequests: 120,
  killerCount: 90,
  survivorCount: 30,
  distinctCharacters: 25,
  distinctRequesters: 40,
  topKillers: [{ character: 'Huntress', count: 20 }],
  topSurvivors: [{ character: 'Meg Thomas', count: 5 }],
  topRequesters: [{ donor: 'viewer1', count: 15 }],
  monthly: [{ month: '2026-03', count: 60 }],
  busiestDay: { date: '2026-03-10', count: 18 },
  sources: { donation: 80, resub: 10, chat: 25, manual: 5 },
  firstRequest: { donor: 'viewer1', character: 'Huntress', timestamp: '2026-01-05T20:00:00Z' },
  loyalFan: { donor: 'viewer2', character: 'Pig', count: 8 },
};

const NARRATIVE: WrappedNarrative = {
  personaTitle: 'A Nação da Huntress',
  personaText: 'text',
  intro: 'intro',
  captions: { totals: 'caption' },
  highlights: [{ title: 'h', text: 't' }],
  funniestNames: [{ name: 'viewer1', comment: 'lol' }],
  superlative: { title: 's', text: 't' },
};

function createMockKV() {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    _store: store,
  };
}

// DB mock that routes by SQL substring so multiple queries in one request can
// return distinct results.
function createMockDB() {
  const routes: Array<{ match: string; first?: unknown; all?: unknown[]; run?: boolean }> = [];
  const runs: Array<{ sql: string; bindings: unknown[] }> = [];
  return {
    _routes: routes,
    _runs: runs,
    prepare(sql: string) {
      const route = routes.find((r) => sql.includes(r.match));
      let bindings: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) { bindings = args; return stmt; },
        async first() { return route?.first ?? null; },
        async all() { return { results: route?.all ?? [] }; },
        async run() { runs.push({ sql, bindings }); return { success: true }; },
      };
      return stmt;
    },
    batch: vi.fn().mockResolvedValue([]),
  };
}

const JWT_SECRET = 'test-jwt-secret-that-is-long-enough';

async function createTestToken(login = 'streamer') {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    { sub: '99', login, display_name: 'Streamer', profile_image_url: 'https://example.com/a.png', exp: now + 3600 },
    JWT_SECRET,
    'HS256'
  );
}

function makeEnv(db = createMockDB(), cache = createMockKV()) {
  return {
    TWITCH_CLIENT_ID: 'id',
    TWITCH_CLIENT_SECRET: 'secret',
    JWT_SECRET,
    FRONTEND_URL: 'https://example.com',
    GEMINI_API_KEY: 'key',
    INTERNAL_API_SECRET: 'internal',
    CACHE: cache,
    DB: db,
  };
}

const executionCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

const STORED_PAYLOAD: WrappedPayload = {
  edition: '2026',
  editionLabel: 'Retrospectiva 2026',
  channel: { login: 'streamer', displayName: 'Streamer', avatarUrl: null },
  generatedAt: '2026-08-01T00:00:00Z',
  stats: STATS,
  narrative: NARRATIVE,
};

describe('Wrapped endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCompute.mockResolvedValue({ stats: STATS, sampleMessages: [], requesterNames: ['viewer1'], buildTexts: [] });
    mockNarrative.mockResolvedValue({ narrative: NARRATIVE, model: 'gemini-3.6-flash' });
  });

  describe('GET /rooms/:roomId/wrapped/:edition (public)', () => {
    it('returns the stored payload', async () => {
      const db = createMockDB();
      db._routes.push({ match: 'FROM wrapped', first: { payload: JSON.stringify(STORED_PAYLOAD) } });
      const res = await app.request('/rooms/streamer/wrapped/2026', {}, makeEnv(db), executionCtx);
      expect(res.status).toBe(200);
      const body = await res.json() as { wrapped: WrappedPayload };
      expect(body.wrapped.stats.totalRequests).toBe(120);
    });

    it('404s when not generated', async () => {
      const res = await app.request('/rooms/streamer/wrapped/2026', {}, makeEnv(), executionCtx);
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/wrapped/:edition/generate', () => {
    // The real SQL (claims use RETURNING and ON CONFLICT … WHERE).
    async function realDB() {
      const { d1, sqlite } = await createTestD1();
      sqlite.run("INSERT INTO rooms (id, channel_login, display_name, avatar_url) VALUES ('streamer', 'streamer', 'Streamer', 'https://a.png')");
      return { d1, sqlite };
    }
    const rows = (sqlite: Database, sql: string) => {
      const res = sqlite.exec(sql)[0];
      return res ? res.values.map((v) => Object.fromEntries(res.columns.map((c, i) => [c, v[i]]))) : [];
    };
    async function generate(env: ReturnType<typeof makeEnv>, body: Record<string, unknown> = {}) {
      const token = await createTestToken();
      return app.request('/api/wrapped/2026/generate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, env, executionCtx);
    }

    it('rejects unknown editions', async () => {
      const token = await createTestToken();
      const res = await app.request('/api/wrapped/1999.9/generate', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }, makeEnv(), executionCtx);
      expect(res.status).toBe(400);
    });

    it('422s when there is not enough data', async () => {
      mockCompute.mockResolvedValue({ stats: { ...STATS, totalRequests: 3 }, sampleMessages: [], requesterNames: [], buildTexts: [] });
      const { d1, sqlite } = await realDB();
      const res = await generate(makeEnv(d1 as any));
      expect(res.status).toBe(422);
      const body = await res.json() as { error: string; totalRequests: number };
      expect(body.error).toBe('not_enough_data');
      expect(body.totalRequests).toBe(3);
      expect(rows(sqlite, 'SELECT * FROM wrapped')).toEqual([]);
      expect(mockNarrative).not.toHaveBeenCalled();
    });

    it('generates, stores in D1, and returns the full payload', async () => {
      const { d1, sqlite } = await realDB();
      const res = await generate(makeEnv(d1 as any));
      expect(res.status).toBe(200);
      const body = await res.json() as { wrapped: WrappedPayload };
      expect(body.wrapped.edition).toBe('2026');
      expect(body.wrapped.narrative.personaTitle).toBe('A Nação da Huntress');
      expect(body.wrapped.channel.displayName).toBe('Streamer');

      const [stored] = rows(sqlite, "SELECT room_id, edition, payload FROM wrapped");
      expect(stored.room_id).toBe('streamer');
      expect(stored.edition).toBe('2026');
      const payload = JSON.parse(stored.payload as string) as WrappedPayload;
      expect(payload.stats.totalRequests).toBe(120);
      expect(JSON.stringify(payload)).not.toMatch(/amount|private/i);
    });

    describe('once per edition', () => {
      it('returns the stored payload without generating again', async () => {
        const { d1, sqlite } = await realDB();
        sqlite.run(`INSERT INTO wrapped (room_id, edition, payload) VALUES ('streamer', '2026', '${JSON.stringify(STORED_PAYLOAD)}')`);
        const res = await generate(makeEnv(d1 as any));
        expect(res.status).toBe(200);
        expect(((await res.json()) as { wrapped: WrappedPayload }).wrapped.generatedAt).toBe(STORED_PAYLOAD.generatedAt);
        expect(mockCompute).not.toHaveBeenCalled();
        expect(mockNarrative).not.toHaveBeenCalled();
      });

      it('generates when there is none yet, and not again after that', async () => {
        const { d1 } = await realDB();
        expect((await generate(makeEnv(d1 as any))).status).toBe(200);
        expect((await generate(makeEnv(d1 as any))).status).toBe(200);
        expect(mockNarrative).toHaveBeenCalledTimes(1);
      });

      it('keeps the first one when two runs race', async () => {
        const { d1, sqlite } = await realDB();
        const finish: Array<() => void> = [];
        mockNarrative.mockImplementation(() => new Promise((r) => {
          const n = finish.length + 1;
          finish.push(() => r({ narrative: { ...NARRATIVE, personaTitle: `run ${n}` }, model: 'm' }));
        }));
        const first = generate(makeEnv(d1 as any));
        const second = generate(makeEnv(d1 as any));
        await vi.waitFor(() => expect(finish).toHaveLength(2));
        finish[0]();
        const a = (await (await first).json()) as { wrapped: WrappedPayload };
        finish[1]();
        const b = (await (await second).json()) as { wrapped: WrappedPayload };
        expect(a.wrapped.narrative.personaTitle).toBe('run 1');
        expect(b.wrapped.narrative.personaTitle).toBe('run 1');
        expect(rows(sqlite, 'SELECT COUNT(*) AS n FROM wrapped')).toEqual([{ n: 1 }]);
      });

      it('stores nothing when the narrative fails, so the next visit tries again', async () => {
        const { d1, sqlite } = await realDB();
        mockNarrative.mockRejectedValueOnce(new NarrativeError());
        expect((await generate(makeEnv(d1 as any))).status).toBe(503);
        expect(rows(sqlite, 'SELECT * FROM wrapped')).toEqual([]);
        expect((await generate(makeEnv(d1 as any))).status).toBe(200);
      });
    });
  });
});
