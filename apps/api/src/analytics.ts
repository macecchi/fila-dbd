// Server-side PostHog events, for facts only the Worker sees (e.g. a streamer's first
// Wrapped). Same project and conventions as the web app (CLAUDE.md "Observability"):
// `fila_` prefix, `app = 'fila-dbd'` on every event. The key is the public, write-only
// ingestion token (also in apps/web/.env.production); unset (local dev, tests) = silent.
// Best effort: never throws, never blocks the response (run it in waitUntil).

import { log, errorMessage } from "./log";

const CAPTURE_URL = "https://us.i.posthog.com/i/v0/e/";

export async function captureEvent(
  apiKey: string | undefined,
  event: string,
  channel: string,
  properties: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  if (!apiKey) return;
  try {
    const res = await fetch(CAPTURE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        event,
        // Same distinct id the web app identifies a signed-in streamer with (Twitch login).
        distinct_id: channel,
        properties: { app: "fila-dbd", channel, source: "worker", $process_person_profile: false, ...properties },
      }),
    });
    if (!res.ok) log.warn(channel, `[analytics] ${event} capture failed: HTTP ${res.status}`);
  } catch (e) {
    log.warn(channel, `[analytics] ${event} capture failed: ${errorMessage(e)}`);
  }
}
