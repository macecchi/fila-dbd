// Worker logs, exported to PostHog Logs (service `dbd-tracker-production`).
//
// Every line about a channel carries it twice: as a `[channel]` prefix in the message, for
// reading, and as a `channel` field, for filtering. Workers Logs indexes the fields of an
// object passed to console.*, so the call is one object: `message` plus the fields.
//
// Severity is the alerting contract (CLAUDE.md "Observability"): `error` pages, `warn`
// only counts in bursts. Never log a token.

export type LogFields = Record<string, string | number | boolean | null | undefined>;

type Level = "info" | "warn" | "error";

function emit(level: Level, channel: string | null | undefined, message: string, fields?: LogFields) {
  const line = {
    message: channel ? `[${channel}] ${message}` : message,
    ...(channel ? { channel } : {}),
    ...fields,
  };
  // Looked up on each call (not bound once) so tests can spy on console.
  (level === "info" ? console.log : level === "warn" ? console.warn : console.error)(line);
}

export const log = {
  info: (channel: string | null | undefined, message: string, fields?: LogFields) => emit("info", channel, message, fields),
  warn: (channel: string | null | undefined, message: string, fields?: LogFields) => emit("warn", channel, message, fields),
  error: (channel: string | null | undefined, message: string, fields?: LogFields) => emit("error", channel, message, fields),
};

/** The message of whatever was thrown, for a log line. */
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
