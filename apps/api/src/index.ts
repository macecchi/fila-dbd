import { Hono } from "hono";
import { cors } from "hono/cors";
import { sign } from "hono/jwt";
import { Twitch } from "arctic";
import { verifyJwt, type JwtPayload } from "./jwt";
import { clipMessage, extractCharacters } from "./gemini";
import { DAILY_EXTRACT_LIMIT, roomStatus, roomsSync, PRESENCE_TTL_MS } from "./rooms";
import { errorMessage, log } from "./log";
import { MAX_DONATION_REQUESTS, type RequestExtraType, type WrappedPayload, type WrappedLanguage, type WrappedFeedback } from "@filadbd/shared";
import { getWrappedEdition, wrappedEditionLabel, WRAPPED_MIN_REQUESTS } from "@filadbd/shared";
import { computeWrappedStats, generateWrappedNarrative, NarrativeError } from "./wrapped";
import { getAppToken, getValidatedAppToken, fetchProfiles, fetchStreams, fetchRecentVodThumbs, cacheProfiles, sendChatMessage, checkBotIsMod } from "./twitch";
import { sendWebPush, isWebPushConfigured, type PushSubscriptionKeys } from "./webpush";
import { verifyEventSubSignature, ensureStreamOnlineSubscription, deleteEventSubSubscription, clearEventSubMarker } from "./eventsub";

const BATCH_CHUNK_SIZE = 80;

async function batchInChunks(db: D1Database, statements: D1PreparedStatement[]) {
  for (let i = 0; i < statements.length; i += BATCH_CHUNK_SIZE) {
    await db.batch(statements.slice(i, i + BATCH_CHUNK_SIZE));
  }
}

type Bindings = {
  TWITCH_CLIENT_ID: string;
  TWITCH_CLIENT_SECRET: string;
  JWT_SECRET: string;
  FRONTEND_URL: string;
  GEMINI_API_KEY: string;
  // `bun run dev` passes DEV_MODE=true: any signed-in user may edit any room.
  DEV_MODE?: string;
  // Web Push / EventSub — optional: the live-notification feature degrades to
  // off when they're unset (see /push/vapid-public-key and /twitch/eventsub).
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  EVENTSUB_SECRET?: string;
  DB: D1Database;
  CACHE: KVNamespace;
};

type Variables = {
  jwtPayload: JwtPayload;
};

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// Hono's default handler logs a bare console.error; this one tags the channel the route
// names (`/rooms/:id/...`) or the signed-in streamer, then answers the same 500.
app.onError((err, c) => {
  const channel = new URL(c.req.url).pathname.match(/^\/rooms\/([^/]+)\//)?.[1]?.toLowerCase()
    ?? (c.get("jwtPayload") as JwtPayload | undefined)?.login?.toLowerCase();
  log.error(channel, `${c.req.method} ${new URL(c.req.url).pathname} failed: ${errorMessage(err)}`, { stack: err.stack?.slice(0, 1000) });
  return c.text("Internal Server Error", 500);
});

// CORS for frontend (also allows *.filadbd.pages.dev preview subdomains)
app.use(
  "*",
  cors({
    origin: (origin, c) => {
      const frontend = new URL(c.env.FRONTEND_URL);
      if (!origin) return frontend.origin;
      // Dev (FRONTEND_URL is localhost): reflect any origin so the app also
      // works when opened from another device on the LAN (phone testing).
      if (frontend.hostname === "localhost") return origin;
      const url = new URL(origin);
      if (url.hostname === frontend.hostname || url.hostname.endsWith(`.${frontend.hostname}`)) return origin;
      return frontend.origin;
    },
    credentials: true,
  })
);

// ============ AUTH ROUTES ============

// Exchange Twitch OAuth code for JWT tokens
app.post("/auth/token", async (c) => {
  const body = await c.req.json<{ code: string; redirect_uri: string }>();

  if (!body.code || !body.redirect_uri) {
    return c.json({ error: "missing_code_or_redirect_uri" }, 400);
  }

  const allowed = `${c.env.FRONTEND_URL}/auth/callback`;
  if (body.redirect_uri !== allowed) {
    return c.json({ error: "invalid_redirect_uri" }, 400);
  }

  const twitch = new Twitch(
    c.env.TWITCH_CLIENT_ID,
    c.env.TWITCH_CLIENT_SECRET,
    body.redirect_uri
  );

  try {
    const tokens = await twitch.validateAuthorizationCode(body.code);

    const userRes = await fetch("https://api.twitch.tv/helix/users", {
      headers: {
        Authorization: `Bearer ${tokens.accessToken()}`,
        "Client-Id": c.env.TWITCH_CLIENT_ID,
      },
    });

    if (!userRes.ok) {
      return c.json({ error: "twitch_api_error" }, 502);
    }

    const userData = (await userRes.json()) as {
      data: Array<{
        id: string;
        login: string;
        display_name: string;
        profile_image_url: string;
      }>;
    };
    const user = userData.data[0];

    if (!user) {
      return c.json({ error: "no_user" }, 502);
    }

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      sub: user.id,
      login: user.login,
      display_name: user.display_name,
      profile_image_url: user.profile_image_url,
    };

    const accessToken = await sign(
      { ...payload, exp: now + 60 * 60 },
      c.env.JWT_SECRET,
      "HS256"
    );
    const refreshToken = await sign(
      { ...payload, exp: now + 60 * 60 * 24 * 90 },
      c.env.JWT_SECRET,
      "HS256"
    );

    return c.json({ access_token: accessToken, refresh_token: refreshToken });
  } catch (error) {
    log.error(null, `[auth] ${errorMessage(error)}`);
    return c.json({ error: "auth_failed" }, 500);
  }
});

// Refresh access token using refresh token
app.post("/auth/refresh", async (c) => {
  const body = await c.req.json<{ refresh_token: string }>();

  if (!body.refresh_token) {
    return c.json({ error: "missing_refresh_token" }, 400);
  }

  const payload = await verifyJwt(body.refresh_token, c.env.JWT_SECRET);
  if (!payload) {
    return c.json({ error: "invalid_refresh_token" }, 401);
  }

  const now = Math.floor(Date.now() / 1000);
  const accessToken = await sign(
    {
      sub: payload.sub,
      login: payload.login,
      display_name: payload.display_name,
      profile_image_url: payload.profile_image_url,
      exp: now + 60 * 60,
    },
    c.env.JWT_SECRET,
    "HS256"
  );

  return c.json({ access_token: accessToken });
});

// Get current user from token
app.get("/auth/me", async (c) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const token = authHeader.slice(7);
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) {
    return c.json({ error: "invalid_token" }, 401);
  }

  return c.json({
    id: payload.sub,
    login: payload.login,
    display_name: payload.display_name,
    profile_image_url: payload.profile_image_url,
  });
});

// ============ PROTECTED API ROUTES ============

const api = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// JWT middleware for protected routes
api.use("*", async (c, next) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const token = authHeader.slice(7);
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) {
    return c.json({ error: "invalid_token" }, 401);
  }

  c.set("jwtPayload", payload);
  await next();
});

api.post("/extract-character", async (c) => {
  const user = c.get("jwtPayload");
  const clientVersion = c.req.header("X-Client-Version") || "unknown";
  const body = await c.req.json<{ message: string; maxCount?: number; extras?: RequestExtraType[] }>();

  if (!body.message || typeof body.message !== "string") {
    return c.json({ error: "invalid_input" }, 400);
  }

  const channel = user.login.toLowerCase();
  const message = clipMessage(body.message, channel);

  const requestedMax = typeof body.maxCount === "number" ? body.maxCount : 1;
  const maxCount = Math.max(1, Math.min(MAX_DONATION_REQUESTS, Math.floor(requestedMax)));

  // Per-user daily rate limit via KV (one extraction call = one unit, regardless of maxCount)
  const today = new Date().toISOString().slice(0, 10);
  const rateLimitKey = `ratelimit:extract:${user.sub}:${today}`;
  const currentCount = parseInt((await c.env.CACHE.get(rateLimitKey)) || "0", 10);

  if (currentCount >= DAILY_EXTRACT_LIMIT) {
    log.warn(channel, `[ratelimit] hit daily extract limit of ${DAILY_EXTRACT_LIMIT}`);
    return c.json({ error: "daily_limit_exceeded", limit: DAILY_EXTRACT_LIMIT }, 429);
  }

  const started = Date.now();
  try {
    const extras: RequestExtraType[] = Array.isArray(body.extras)
      ? body.extras.filter((e): e is RequestExtraType => e === 'build')
      : [];

    const characters = await extractCharacters(message, c.env.GEMINI_API_KEY, maxCount, extras, 0, { channel });
    // The one line for the call (manual tools: re-identify, the debug panel).
    const described = characters.length ? characters.map((r) => `${r.character || `unknown ${r.type}`}${r.matchedTerm ? ` ("${r.matchedTerm}")` : ""}`).join(", ") : "no request";
    log.info(channel, `extract → ${described} (client v${clientVersion}, maxCount=${maxCount}, ${Date.now() - started}ms)`, { found: characters.length, durationMs: Date.now() - started });

    // Increment counter after successful extraction (TTL: 24h)
    const putPromise = c.env.CACHE.put(rateLimitKey, String(currentCount + 1), { expirationTtl: 86400 });
    try {
      c.executionCtx.waitUntil(putPromise);
    } catch {
      await putPromise;
    }

    // Flat mirror for backward compatibility with older web clients.
    const first = characters[0];
    return c.json({
      characters,
      character: first?.character ?? "",
      type: first?.type ?? "none",
      matchedTerm: first?.matchedTerm,
    });
  } catch (e: any) {
    log.error(channel, `extract failed: ${e.message}`);
    return c.json({ error: "llm_error", message: e.message }, 502);
  }
});

// GET /api/chat/mod-status — verifies @filadbd is a moderator in the room owner's channel.
// Used by the SourcesPanel to surface a ✓ verified / ⚠️ not modded indicator when the
// "confirm in chat" toggle is on. Implicit channel = JWT login (the room owner).
api.get("/chat/mod-status", async (c) => {
  const user = c.get("jwtPayload");
  const broadcasterLogin = user.login.toLowerCase();

  const result = await checkBotIsMod(c.env, broadcasterLogin);
  if (!result.ok) {
    log.warn(broadcasterLogin, `[mod-status] ${result.reason}${result.detail ? ` (${result.detail})` : ''}`);
  }
  return c.json(result);
});

// GET /api/rooms/:roomId/requests — authenticated, owner-only, returns all requests from D1
api.get("/rooms/:roomId/requests", async (c) => {
  const roomId = c.req.param("roomId").toLowerCase();
  const user = c.get("jwtPayload");
  const isOwner = user.login.toLowerCase() === roomId;
  const isDev = c.env.FRONTEND_URL === "http://localhost:5173";

  if (!isOwner && !isDev) {
    return c.json({ error: "forbidden" }, 403);
  }

  const { results } = await c.env.DB.prepare(
    "SELECT * FROM requests WHERE room_id = ? AND deleted_at IS NULL ORDER BY position ASC"
  ).bind(roomId).all();

  const requests = (results ?? []).map((r: Record<string, unknown>) => ({
    id: r.id,
    timestamp: r.timestamp,
    donor: r.donor,
    amount: r.amount ?? "",
    amountVal: r.amount_val ?? 0,
    message: r.message ?? "",
    character: r.character ?? "",
    type: r.type ?? "unknown",
    done: !!(r.done),
    doneAt: r.done_at ?? undefined,
    source: r.source,
    subTier: r.sub_tier ?? undefined,
    isBroadcaster: r.source === 'manual' || (r.source === 'chat' && typeof r.donor === 'string' && r.donor.toLowerCase() === roomId.toLowerCase()),
    needsIdentification: !!(r.needs_identification),
    matchedTerm: r.matched_term ?? undefined,
    originMsgId: r.origin_msg_id ?? undefined,
    extras: r.extras ? JSON.parse(r.extras as string) : undefined,
  }));

  return c.json({ requests });
});

// POST /api/push/subscribe — register this browser's Web Push subscription for
// "your channel is live" notifications. The room is always the JWT login (only
// the streamer gets notified about their own channel), so re-subscribing is a
// plain upsert. Also ensures the Twitch EventSub stream.online webhook exists.
api.post("/push/subscribe", async (c) => {
  if (!isWebPushConfigured(c.env)) {
    return c.json({ error: "push_not_configured" }, 503);
  }

  const user = c.get("jwtPayload");
  const roomId = user.login.toLowerCase();
  const body = await c.req
    .json<{ endpoint?: string; keys?: { p256dh?: string; auth?: string }; locale?: string }>()
    .catch(() => null);
  const endpoint = body?.endpoint;
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  // The service worker renders the push but can't read the app's language
  // toggle, so the client tells us which language it is reading in and we hand
  // it back with the notification.
  const locale = normalizeLocale(body?.locale);

  if (
    typeof endpoint !== "string" || !endpoint.startsWith("https://") || endpoint.length > 1024 ||
    typeof p256dh !== "string" || !p256dh || p256dh.length > 256 ||
    typeof auth !== "string" || !auth || auth.length > 256
  ) {
    return c.json({ error: "invalid_subscription" }, 400);
  }

  await c.env.DB.prepare(
    `INSERT INTO push_subscriptions (room_id, endpoint, p256dh, auth, locale)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (room_id, endpoint) DO UPDATE SET
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       locale = excluded.locale,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
  ).bind(roomId, endpoint, p256dh, auth, locale).run();

  // Same Worker serves the webhook, so derive the callback from this request.
  // Twitch requires a public HTTPS callback: in local dev the create call fails
  // and we still report ok — the push subscription itself is stored.
  const callbackUrl = `${new URL(c.req.url).origin}/twitch/eventsub`;
  const result = await ensureStreamOnlineSubscription(c.env, roomId, callbackUrl);
  if (!result.ok) {
    log.warn(roomId, `[push] eventsub subscription not created: ${result.reason}`);
  }

  return c.json({ ok: true, eventsub: result.ok });
});

// POST /api/push/unsubscribe — drop this browser's subscription (e.g. sign-out).
api.post("/push/unsubscribe", async (c) => {
  const user = c.get("jwtPayload");
  const body = await c.req.json<{ endpoint?: string }>().catch(() => null);
  if (typeof body?.endpoint !== "string") return c.json({ error: "invalid_subscription" }, 400);

  await c.env.DB.prepare(
    "DELETE FROM push_subscriptions WHERE room_id = ? AND endpoint = ?"
  ).bind(user.login.toLowerCase(), body.endpoint).run();

  return c.json({ ok: true });
});

// ============ WRAPPED (Retrospectiva) ============

const DAILY_WRAPPED_GENERATE_LIMIT = 5;

// Local dev only (`DEV_MODE`, the same switch as the rooms' owner check): any
// signed-in user may act as another room's owner.
function devWrappedRoomOverride(env: Bindings, requested: string | undefined): string | null {
  if (!requested || env.DEV_MODE !== "true") return null;
  return requested.toLowerCase();
}

// A generation older than this is presumed dead (the Worker was evicted, the tab
// closed past waitUntil's grace) and its claim can be taken over. Well past the
// narrative's own budget (NARRATIVE_BUDGET_MS, 75s).
const WRAPPED_RUN_STALE_MS = 3 * 60_000;
// Automatic runs (the owner's banner, a first visit to their own page) that reach
// Gemini: one, plus a retry if it failed. After that only the button generates.
const WRAPPED_AUTO_MAX_ATTEMPTS = 2;

// The stats + narrative + media of one generation, stored in D1. Throws
// NarrativeError when Gemini gave nothing usable.
async function buildAndStoreWrapped(
  env: Bindings,
  roomId: string,
  edition: NonNullable<ReturnType<typeof getWrappedEdition>>,
  language: WrappedLanguage,
  computed: Awaited<ReturnType<typeof computeWrappedStats>>,
  displayName: string | undefined,
  profileImageUrl: string | undefined,
  auto: boolean,
): Promise<WrappedPayload> {
  const startedAt = Date.now();
  const { stats, sampleMessages, requesterNames, buildTexts } = computed;
  const room = await env.DB.prepare(
    "SELECT display_name, avatar_url, banner_url FROM rooms WHERE id = ?"
  ).bind(roomId).first<{ display_name: string | null; avatar_url: string | null; banner_url: string | null }>();

  const channelName = room?.display_name ?? displayName ?? roomId;

  // Narrative + Twitch media (VOD thumbnails for slide texture) in parallel.
  // The narrative is essential — if every model in the chain fails, the whole
  // generation fails (nothing stored, daily limit not consumed) so the owner
  // can simply retry, instead of permanently caching a generic recap.
  // Validated token: a KV-cached app token invalidated before its TTL (e.g.
  // secret rotation) would silently 401 every Helix call here — thumbs and
  // avatars would bake into the cached payload as permanently empty.
  const token = await getValidatedAppToken(env);
  if (!token) log.warn(roomId, "[wrapped] no Twitch app token: generating without VOD thumbs/avatars");
  const [narrativeResult, vodThumbs] = await Promise.all([
    generateWrappedNarrative(roomId, channelName, stats, sampleMessages, requesterNames, env.GEMINI_API_KEY, language, buildTexts),
    token ? fetchRecentVodThumbs(roomId, token, env.TWITCH_CLIENT_ID) : Promise.resolve([]),
  ]);
  const { narrative, model: narrativeModel } = narrativeResult;

  // Best-effort Twitch avatars for featured community members. Donor names are
  // free text (donation platforms), so only names that look like real Twitch
  // logins get resolved; missing entries simply have no avatar.
  let userAvatars: Record<string, string> = {};
  if (token) {
    const featured = [
      ...stats.topRequesters.map((r) => r.donor),
      ...narrative.funniestNames.map((f) => f.name),
      ...(stats.loyalFan ? [stats.loyalFan.donor] : []),
      ...(stats.builds?.topRequester ? [stats.builds.topRequester.donor] : []),
    ];
    const logins = [...new Set(
      featured.map((n) => n.trim().toLowerCase()).filter((n) => /^[a-z0-9_]{3,25}$/.test(n))
    )].slice(0, 30);
    try {
      const profiles = await fetchProfiles(logins, token, env.TWITCH_CLIENT_ID);
      userAvatars = Object.fromEntries(profiles.filter((p) => p.avatar_url).map((p) => [p.login, p.avatar_url]));
    } catch {
      // avatars are decoration — never fail generation over them
    }
  }

  const payload: WrappedPayload = {
    edition: edition.id,
    editionLabel: wrappedEditionLabel(edition, language),
    language,
    channel: {
      login: roomId,
      displayName: channelName,
      avatarUrl: room?.avatar_url ?? profileImageUrl ?? null,
      bannerUrl: room?.banner_url ?? null,
    },
    media: { vodThumbs },
    userAvatars,
    generatedAt: new Date().toISOString(),
    stats,
    narrative,
  };

  await env.DB.prepare(
    `INSERT INTO wrapped (room_id, edition, payload, generated_at, model) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)
     ON CONFLICT (room_id, edition) DO UPDATE SET payload = excluded.payload, generated_at = excluded.generated_at, model = excluded.model, feedback = NULL, feedback_at = NULL`
  ).bind(roomId, edition.id, JSON.stringify(payload), narrativeModel).run();
  log.info(roomId, `[wrapped] generated ${edition.id}`, {
    requests: stats.totalRequests, language, model: narrativeModel, auto, durationMs: Date.now() - startedAt,
  });
  return payload;
}

// POST /api/wrapped/:edition/generate — compute stats, run the LLM narrative,
// cache in D1, return the payload. Owner-only (room = JWT login; in local
// dev a `channel` body param may target another room, see devWrappedRoomOverride).
//
// `auto: true` is the background run the owner's client starts as soon as it shows
// the "generate your retrospective" banner, so the recap is ready by the time they
// click: it returns the stored payload when there is one, and gives up for good after
// WRAPPED_AUTO_MAX_ATTEMPTS runs. Either kind answers 202 `generating` while another
// run for the room holds the claim (`wrapped_runs`); the client then asks again as
// `auto` every few seconds, which returns the payload once that run stored it.
api.post("/wrapped/:edition/generate", async (c) => {
  const user = c.get("jwtPayload");
  const editionId = c.req.param("edition");

  const edition = getWrappedEdition(editionId);
  if (!edition) return c.json({ error: "unknown_edition" }, 400);

  // The whole retrospective (narrative + UI labels) renders in one language,
  // picked by the streamer at generation time and baked into the payload.
  const body = await c.req.json().catch(() => ({})) as { language?: string; channel?: string; auto?: boolean };
  const language: WrappedLanguage = body.language === "en" ? "en" : "pt-BR";
  const auto = body.auto === true;
  const roomId = devWrappedRoomOverride(c.env, body.channel) ?? user.login.toLowerCase();
  const db = c.env.DB;

  if (auto) {
    const existing = await db.prepare("SELECT payload FROM wrapped WHERE room_id = ? AND edition = ?")
      .bind(roomId, edition.id).first<{ payload: string }>();
    if (existing) return c.json({ wrapped: JSON.parse(existing.payload) as WrappedPayload });
  }

  // Per-room daily generation limit (each run is a Gemini call)
  const today = new Date().toISOString().slice(0, 10);
  const rateLimitKey = `ratelimit:wrapped:${roomId}:${today}`;
  const currentCount = parseInt((await c.env.CACHE.get(rateLimitKey)) || "0", 10);
  if (currentCount >= DAILY_WRAPPED_GENERATE_LIMIT) {
    return c.json({ error: "daily_limit_exceeded", limit: DAILY_WRAPPED_GENERATE_LIMIT }, 429);
  }

  // The claim: free, stale, or (for an automatic run) not yet out of attempts.
  const now = Date.now();
  const claimed = await db.prepare(
    `INSERT INTO wrapped_runs (room_id, edition, started_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (room_id, edition) DO UPDATE SET started_at = excluded.started_at
     WHERE (wrapped_runs.started_at IS NULL OR wrapped_runs.started_at < ?4)
       AND (?5 = 0 OR wrapped_runs.auto_attempts < ?6)
     RETURNING room_id`
  ).bind(roomId, edition.id, now, now - WRAPPED_RUN_STALE_MS, auto ? 1 : 0, WRAPPED_AUTO_MAX_ATTEMPTS).first();
  if (!claimed) {
    const run = await db.prepare("SELECT started_at FROM wrapped_runs WHERE room_id = ? AND edition = ?")
      .bind(roomId, edition.id).first<{ started_at: number | null }>();
    if (run?.started_at && run.started_at >= now - WRAPPED_RUN_STALE_MS) return c.json({ status: "generating" }, 202);
    return c.json({ error: "auto_exhausted" }, 409);
  }
  const release = () => db.prepare("UPDATE wrapped_runs SET started_at = NULL WHERE room_id = ? AND edition = ? AND started_at = ?")
    .bind(roomId, edition.id, now).run();

  // The run continues if the tab that asked goes away (waitUntil keeps the Worker
  // alive past the response), and its claim is released however it ends.
  const run = (async () => {
    try {
      const computed = await computeWrappedStats(db, roomId, edition);
      if (computed.stats.totalRequests < WRAPPED_MIN_REQUESTS) {
        return { error: "not_enough_data" as const, totalRequests: computed.stats.totalRequests };
      }
      if (auto) {
        await db.prepare("UPDATE wrapped_runs SET auto_attempts = auto_attempts + 1 WHERE room_id = ? AND edition = ?")
          .bind(roomId, edition.id).run();
      }
      const payload = await buildAndStoreWrapped(c.env, roomId, edition, language, computed, user.display_name, user.profile_image_url, auto);
      await c.env.CACHE.put(rateLimitKey, String(currentCount + 1), { expirationTtl: 86400 });
      return { payload };
    } finally {
      await release().catch((e) => log.warn(roomId, `[wrapped] releasing the run claim failed: ${errorMessage(e)}`));
    }
  })();
  try {
    c.executionCtx.waitUntil(run.catch(() => {}));
  } catch { /* no execution context (tests): the await below covers it */ }

  try {
    const result = await run;
    if ("error" in result) {
      return c.json({ error: result.error, minRequests: WRAPPED_MIN_REQUESTS, totalRequests: result.totalRequests }, 422);
    }
    return c.json({ wrapped: result.payload });
  } catch (e) {
    if (e instanceof NarrativeError) return c.json({ error: "narrative_failed" }, 503);
    throw e;
  }
});

// The streamer's thumbs up/down on their own retrospective. Owner-only, never in the public payload.
api.get("/wrapped/:edition/feedback", async (c) => {
  const roomId = devWrappedRoomOverride(c.env, c.req.query("channel")) ?? c.get("jwtPayload").login.toLowerCase();
  const row = await c.env.DB.prepare("SELECT feedback FROM wrapped WHERE room_id = ? AND edition = ?")
    .bind(roomId, c.req.param("edition")).first<{ feedback: WrappedFeedback | null }>();
  if (!row) return c.json({ error: "not_generated" }, 404);
  return c.json({ feedback: row.feedback });
});

api.put("/wrapped/:edition/feedback", async (c) => {
  const body = await c.req.json().catch(() => null) as { vote?: unknown; channel?: string } | null;
  const vote = body?.vote;
  if (vote !== "up" && vote !== "down" && vote !== null) return c.json({ error: "invalid_vote" }, 400);
  const roomId = devWrappedRoomOverride(c.env, body?.channel) ?? c.get("jwtPayload").login.toLowerCase();
  const res = await c.env.DB.prepare(
    `UPDATE wrapped SET feedback = ?1, feedback_at = CASE WHEN ?1 IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
     WHERE room_id = ?2 AND edition = ?3`
  ).bind(vote, roomId, c.req.param("edition")).run();
  if (!res.meta.changes) return c.json({ error: "not_generated" }, 404);
  log.info(roomId, `[wrapped] feedback ${vote ?? "cleared"}`);
  return c.json({ feedback: vote });
});

app.route("/api", api);

// ============ WEB PUSH / TWITCH EVENTSUB ============

// Public: the VAPID application server key the browser subscribes with. An
// empty key tells the client the feature isn't configured in this deployment.
app.get("/push/vapid-public-key", (c) => {
  return c.json({ key: c.env.VAPID_PUBLIC_KEY ?? "" });
});

// Twitch EventSub webhook (stream.online). Verifies the HMAC signature, answers
// the verification challenge, and fans a Web Push out to the streamer's
// registered browsers when their stream starts.
app.post("/twitch/eventsub", async (c) => {
  const secret = c.env.EVENTSUB_SECRET;
  if (!secret) return c.json({ error: "eventsub_not_configured" }, 503);

  const messageId = c.req.header("Twitch-Eventsub-Message-Id") ?? "";
  const timestamp = c.req.header("Twitch-Eventsub-Message-Timestamp") ?? "";
  const signature = c.req.header("Twitch-Eventsub-Message-Signature") ?? "";
  const messageType = c.req.header("Twitch-Eventsub-Message-Type") ?? "";
  const rawBody = await c.req.text();

  if (!(await verifyEventSubSignature(secret, messageId, timestamp, rawBody, signature))) {
    return c.json({ error: "invalid_signature" }, 403);
  }

  let body: {
    challenge?: string;
    subscription?: { id: string; type: string; condition?: Record<string, string> };
    event?: { broadcaster_user_id?: string; broadcaster_user_login?: string };
  };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }

  if (messageType === "webhook_callback_verification") {
    return c.text(body.challenge ?? "", 200, { "Content-Type": "text/plain" });
  }

  if (messageType === "revocation") {
    const login = body.event?.broadcaster_user_login ?? body.subscription?.condition?.broadcaster_user_login;
    log.warn(login, `[eventsub] subscription revoked (${body.subscription?.type})`);
    if (login) await clearEventSubMarker(c.env, login);
    return c.body(null, 204);
  }

  if (messageType !== "notification" || body.subscription?.type !== "stream.online") {
    return c.body(null, 204);
  }

  const login = body.event?.broadcaster_user_login?.toLowerCase();
  const subscriptionId = body.subscription.id;
  if (!login) return c.body(null, 204);

  // Twitch retries on timeouts — dedupe by message id.
  const dedupeKey = `eventsub_msg:${messageId}`;
  if (await c.env.CACHE.get(dedupeKey)) return c.body(null, 204);
  await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 600 });

  c.executionCtx.waitUntil(notifyChannelLive(c.env, login, subscriptionId));
  return c.body(null, 204);
});

// The strings live in apps/web/src/i18n/pushCopy.ts; the server only carries
// the language each subscription registered with. NULL (rows written before the
// column existed) falls back to English.
function normalizeLocale(locale: string | null | undefined): string {
  return locale?.toLowerCase().startsWith("pt") ? "pt-BR" : "en";
}

async function notifyChannelLive(env: Bindings, login: string, eventSubId: string) {
  const { results } = await env.DB.prepare(
    "SELECT endpoint, p256dh, auth, locale FROM push_subscriptions WHERE room_id = ?"
  ).bind(login).all<PushSubscriptionKeys>();
  const subs = results ?? [];

  // Nobody to notify → the EventSub subscription is dead weight; remove it so
  // Twitch stops calling us. It comes back on the next /api/push/subscribe.
  if (subs.length === 0) {
    log.info(login, `[push] went live but has no push subscriptions; deleting eventsub sub`);
    await deleteEventSubSubscription(env, eventSubId, login);
    return;
  }

  // Skip the notification when the queue is already running — the streamer is
  // set up and a "open your queue" ping would just be noise. The pending count
  // goes in the title.
  const room = await env.DB.prepare(
    `SELECT closed_by_owner, owner_seen_at, irc_live_at,
            (SELECT COUNT(*) FROM requests WHERE room_id = rooms.id AND done = 0 AND deleted_at IS NULL AND type != 'none') AS pending
     FROM rooms WHERE id = ?`
  ).bind(login).first<{ closed_by_owner: number; owner_seen_at: number | null; irc_live_at: number | null; pending: number }>();
  const status = roomStatus(room);
  if (status !== "offline") {
    log.info(login, `[push] went live but queue is already ${status}, skipping`);
    return;
  }
  const pending = room?.pending ?? 0;

  const outcomes = await Promise.all(
    subs.map(async (sub) => {
      const result = await sendWebPush(env, sub, {
        type: "stream-online",
        channel: login,
        locale: normalizeLocale(sub.locale),
        pending,
      });
      if (!result.ok && result.gone) {
        await env.DB.prepare(
          "DELETE FROM push_subscriptions WHERE room_id = ? AND endpoint = ?"
        ).bind(login, sub.endpoint).run();
      }
      if (!result.ok && !result.gone) {
        log.warn(login, `[push] send failed: ${result.status ?? ""} ${result.detail ?? ""}`);
      }
      return result;
    })
  );

  const sent = outcomes.filter((o) => o.ok).length;
  log.info(login, `[push] went live: notified ${sent}/${subs.length} subscription(s)`);
}

// ============ PUBLIC API ROUTES ============

interface RoomRow {
  id: string;
  channel_login: string;
  display_name: string | null;
  avatar_url: string | null;
  banner_url: string | null;
  status: string;
  updated_at: string;
  closed_by_owner?: number;
  owner_seen_at?: number | null;
  irc_live_at?: number | null;
  request_count?: number;
  pending_count?: number;
}

app.get("/rooms/active", async (c) => {
  // v3: besides `rooms`, the response carries `recent` (recently-active-but-closed
  // rooms, so the landing page always has channels to feature) and `total_channels`
  // (all-time room count — a vanity stat, 60s-stale by design via the KV cache).
  // Additive — old clients keep reading `rooms` — but the cache key is versioned so
  // an older cached body can't be served without the new fields.
  const cached = await c.env.CACHE.get("rooms_active_v3", "json");
  if (cached) return c.json(cached);

  const totalRow = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM rooms").first<{ n: number }>();
  const totalChannels = totalRow?.n ?? 0;

  // 7-day window: rooms past it fall off the landing page entirely; rooms inside
  // it but with a closed queue and no pending requests feed the `recent` strip.
  // "Open" here is only a hint for the ordering; the status itself is derived below.
  // A streamer who turned off "Feature on the home page" (`featured = 0`) is left out of
  // both lists; search (`/rooms/search`) still finds them by name.
  const seenSince = Date.now() - PRESENCE_TTL_MS;
  const { results } = await c.env.DB.prepare(
    `SELECT r.id, r.channel_login, r.display_name, r.avatar_url, r.banner_url,
            r.closed_by_owner, r.owner_seen_at, r.irc_live_at,
            COUNT(req.id) AS request_count,
            SUM(CASE WHEN req.done = 0 AND COALESCE(req.type, '') != 'none' THEN 1 ELSE 0 END) AS pending_count,
            r.updated_at
     FROM rooms r
     LEFT JOIN requests req ON req.room_id = r.id AND req.deleted_at IS NULL
     WHERE r.updated_at > datetime('now', '-7 days') AND r.featured = 1
     GROUP BY r.id
     ORDER BY CASE WHEN r.closed_by_owner = 0 AND r.owner_seen_at > ? THEN 0 ELSE 1 END,
              SUM(CASE WHEN req.done = 0 AND COALESCE(req.type, '') != 'none' THEN 1 ELSE 0 END) DESC,
              r.updated_at DESC
     LIMIT 30`
  ).bind(seenSince).all<RoomRow>();

  if (results.length === 0) return c.json({ rooms: [], recent: [], total_channels: totalChannels });

  const token = await getAppToken(c.env);
  if (!token) return c.json({ rooms: results, recent: [], total_channels: totalChannels });

  const logins = results.map((r) => r.channel_login);

  // Fetch missing profiles from Twitch and cache in D1
  const missingLogins = results.filter((r) => !r.avatar_url).map((r) => r.channel_login);
  const profiles = await fetchProfiles(missingLogins, token, c.env.TWITCH_CLIENT_ID);
  const profileMap = new Map(profiles.map((p) => [p.login, p]));
  cacheProfiles(c.env.DB, profiles, c.executionCtx);

  // Fetch live streams
  const streams = await fetchStreams(logins, token, c.env.TWITCH_CLIENT_ID);
  const streamMap = new Map(streams.map((s) => [s.user_login, s]));

  const now = Date.now();

  const enriched = results.map((r) => {
    const login = r.channel_login.toLowerCase();
    const fresh = profileMap.get(login);
    const stream = streamMap.get(login);
    const isLive = !!stream;

    const status = roomStatus({ closed_by_owner: r.closed_by_owner ?? 0, owner_seen_at: r.owner_seen_at ?? null, irc_live_at: r.irc_live_at ?? null }, now);
    const pendingCount = r.pending_count ?? 0;

    const { closed_by_owner: _c, owner_seen_at: _s, irc_live_at: _i, ...rest } = r;
    return {
      ...rest,
      status,
      pending_count: pendingCount,
      display_name: r.display_name ?? fresh?.display_name ?? null,
      avatar_url: r.avatar_url ?? fresh?.avatar_url ?? null,
      banner_url: r.banner_url ?? fresh?.banner_url ?? null,
      is_live: isLive,
      thumbnail_url: stream?.thumbnail_url ?? null,
      viewer_count: stream?.viewer_count ?? null,
    };
  });

  // Only show rooms with an active queue or pending requests
  const active = enriched.filter((r) => r.status !== 'offline' || (r.pending_count ?? 0) > 0);

  // Sort: online/live first, then by viewer count, then by pending requests
  active.sort((a, b) => {
    const aOnline = a.status !== 'offline' ? 1 : 0;
    const bOnline = b.status !== 'offline' ? 1 : 0;
    if (aOnline !== bOnline) return bOnline - aOnline;
    if ((a.viewer_count ?? 0) !== (b.viewer_count ?? 0)) return (b.viewer_count ?? 0) - (a.viewer_count ?? 0);
    return (b.pending_count ?? 0) - (a.pending_count ?? 0);
  });

  const rooms = active.slice(0, 10);

  // Everything else in the window is "recently active": closed queue, nothing
  // pending, but used within the last 7 days. Newest activity first. Kept slim —
  // the strip only needs identity + a couple of stats.
  const activeIds = new Set(rooms.map((r) => r.id));
  const recent = enriched
    .filter((r) => !activeIds.has(r.id))
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
    .slice(0, 12)
    .map((r) => ({
      id: r.id,
      channel_login: r.channel_login,
      display_name: r.display_name,
      avatar_url: r.avatar_url,
      banner_url: r.banner_url,
      request_count: r.request_count ?? 0,
      updated_at: r.updated_at,
      is_live: r.is_live,
      thumbnail_url: r.thumbnail_url,
      viewer_count: r.viewer_count,
    }));

  const response = { rooms, recent, total_channels: totalChannels };

  try {
    c.executionCtx.waitUntil(
      c.env.CACHE.put("rooms_active_v3", JSON.stringify(response), { expirationTtl: 60 })
    );
  } catch {
    await c.env.CACHE.put("rooms_active_v3", JSON.stringify(response), { expirationTtl: 60 });
  }

  return c.json(response);
});

// GET /rooms/search?q= — channel discovery for the landing page. Substring match
// against login and display name over every room that ever opened a queue (the
// `rooms` table only gains rows via the owner flow, so this can't be used to
// enumerate arbitrary Twitch channels). LIKE wildcards in the query are escaped.
app.get("/rooms/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  if (q.length < 2 || q.length > 30) return c.json({ rooms: [] });

  const escaped = q.replace(/[\\%_]/g, (m) => `\\${m}`);
  const { results } = await c.env.DB.prepare(
    `SELECT r.id, r.channel_login, r.display_name, r.avatar_url, r.updated_at,
            (SELECT COUNT(*) FROM requests req WHERE req.room_id = r.id AND req.deleted_at IS NULL) AS request_count
     FROM rooms r
     WHERE r.channel_login LIKE ? ESCAPE '\\' OR LOWER(COALESCE(r.display_name, '')) LIKE ? ESCAPE '\\'
     ORDER BY CASE WHEN r.channel_login = ? THEN 0 ELSE 1 END, r.updated_at DESC
     LIMIT 8`
  ).bind(`%${escaped}%`, `%${escaped}%`, q).all<RoomRow>();

  return c.json({ rooms: results ?? [] });
});

// GET /rooms/:roomId/wrapped/:edition — public wrapped payload
app.get("/rooms/:roomId/wrapped/:edition", async (c) => {
  const roomId = c.req.param("roomId").toLowerCase();
  const edition = c.req.param("edition");

  const row = await c.env.DB.prepare(
    "SELECT payload FROM wrapped WHERE room_id = ? AND edition = ?"
  ).bind(roomId, edition).first<{ payload: string }>();

  if (!row) return c.json({ error: "not_generated" }, 404);

  return c.json({ wrapped: JSON.parse(row.payload) as WrappedPayload });
});

app.get("/rooms/:roomId", async (c) => {
  const roomId = c.req.param("roomId").toLowerCase();
  const row = await c.env.DB.prepare(
    "SELECT id, channel_login, display_name, avatar_url, updated_at, closed_by_owner, owner_seen_at, irc_live_at FROM rooms WHERE id = ?"
  ).bind(roomId).first<RoomRow>();

  // `registered` tells the client whether this channel ever used the app (has a
  // D1 row) — without it an unknown Twitch login renders exactly like a real
  // channel with a closed queue. The profile enrichment below still runs either
  // way so the "not using Fila DBD yet" page can show the streamer's identity.
  const registered = !!row;
  const room = {
    id: roomId,
    channel_login: row?.channel_login ?? roomId,
    display_name: row?.display_name ?? null,
    avatar_url: row?.avatar_url ?? null,
    updated_at: row?.updated_at ?? null,
    status: roomStatus(row ? { closed_by_owner: row.closed_by_owner ?? 0, owner_seen_at: row.owner_seen_at ?? null, irc_live_at: row.irc_live_at ?? null } : null),
  };

  const token = await getAppToken(c.env);
  if (token && (!room.avatar_url || !room.display_name)) {
    const profiles = await fetchProfiles([roomId], token, c.env.TWITCH_CLIENT_ID);
    if (profiles[0]) {
      room.display_name = profiles[0].display_name;
      room.avatar_url = profiles[0].avatar_url;
      cacheProfiles(c.env.DB, profiles, c.executionCtx);
    }
  }

  // Live-on-Twitch status, so the channel page can say the streamer is live even
  // when the queue is closed. KV-cached per channel (60s) because this runs on
  // every channel page view — same freshness the featured grid already has.
  let isLive = false;
  let viewerCount: number | null = null;
  if (token) {
    const liveKey = `room_live_${roomId}`;
    const cachedLive = await c.env.CACHE.get<{ is_live: boolean; viewer_count: number | null }>(liveKey, "json");
    if (cachedLive) {
      isLive = cachedLive.is_live;
      viewerCount = cachedLive.viewer_count;
    } else {
      const streams = await fetchStreams([roomId], token, c.env.TWITCH_CLIENT_ID);
      isLive = !!streams[0];
      viewerCount = streams[0]?.viewer_count ?? null;
      c.executionCtx.waitUntil(
        c.env.CACHE.put(liveKey, JSON.stringify({ is_live: isLive, viewer_count: viewerCount }), { expirationTtl: 60 })
      );
    }
  }

  return c.json({ room: { ...room, registered, is_live: isLive, viewer_count: viewerCount } });
});

app.route("/rooms", roomsSync as unknown as Hono<{ Bindings: Bindings; Variables: Variables }>);

export default app;
