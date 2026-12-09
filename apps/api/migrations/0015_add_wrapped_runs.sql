-- One row per room per edition while a Retrospectiva is (or was) being generated:
-- `started_at` (epoch ms) is the claim that keeps two windows — or the banner's
-- automatic run and a click on "Generate" — from paying for two Gemini calls at
-- once; it is cleared when the run ends and taken over once stale. `auto_attempts`
-- counts the automatic runs that reached Gemini, so a channel is auto-generated
-- once (plus a retry if Gemini failed), never on every visit.
CREATE TABLE IF NOT EXISTS wrapped_runs (
  room_id TEXT NOT NULL,
  edition TEXT NOT NULL,
  started_at INTEGER,
  auto_attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, edition)
);
