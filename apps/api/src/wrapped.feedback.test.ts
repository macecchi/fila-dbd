import { describe, it, expect, beforeEach } from 'vitest';
import { sign } from 'hono/jwt';
import app from './index';
import { createTestD1 } from './test/d1';

const SECRET = 'test-jwt-secret-that-is-long-enough';
let env: Record<string, unknown>;
let sqlite: Awaited<ReturnType<typeof createTestD1>>['sqlite'];

const token = (login: string) =>
  sign({ sub: '1', login, display_name: login, profile_image_url: '', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET, 'HS256');

async function put(login: string, body: unknown, edition = '2026') {
  return app.request(`/api/wrapped/${edition}/feedback`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${await token(login)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env);
}

async function get(login: string) {
  return app.request('/api/wrapped/2026/feedback', { headers: { Authorization: `Bearer ${await token(login)}` } }, env);
}

const stored = () => sqlite.exec("SELECT feedback, feedback_at FROM wrapped WHERE room_id = 'mandy'")[0]?.values[0];

describe('wrapped feedback', () => {
  beforeEach(async () => {
    const db = await createTestD1();
    sqlite = db.sqlite;
    sqlite.run("INSERT INTO rooms (id, channel_login) VALUES ('mandy', 'mandy'), ('other', 'other')");
    sqlite.run("INSERT INTO wrapped (room_id, edition, payload) VALUES ('mandy', '2026', '{}')");
    env = { JWT_SECRET: SECRET, FRONTEND_URL: 'https://example.com', DB: db.d1 };
  });

  it('saves, reads back and clears the owner vote', async () => {
    expect(await (await get('mandy')).json()).toEqual({ feedback: null });

    const res = await put('mandy', { vote: 'up' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ feedback: 'up' });
    expect(stored()?.[0]).toBe('up');
    expect(String(stored()?.[1])).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(await (await get('mandy')).json()).toEqual({ feedback: 'up' });

    await put('mandy', { vote: 'down' });
    expect(stored()?.[0]).toBe('down');

    await put('mandy', { vote: null });
    expect(stored()).toEqual([null, null]);
  });

  it('only touches the signed-in streamer\'s own row', async () => {
    const res = await put('other', { vote: 'down' });
    expect(res.status).toBe(404);
    expect(stored()?.[0]).toBeNull();
  });

  it('rejects anything but up, down or null', async () => {
    for (const vote of ['meh', 1, undefined]) {
      expect((await put('mandy', { vote })).status).toBe(400);
    }
    expect(stored()?.[0]).toBeNull();
  });

  it('404s an edition never generated', async () => {
    expect((await put('mandy', { vote: 'up' }, '2030')).status).toBe(404);
  });

  it('needs a signed-in user', async () => {
    const res = await app.request('/api/wrapped/2026/feedback', { method: 'PUT', body: '{"vote":"up"}' }, env);
    expect(res.status).toBe(401);
  });
});
