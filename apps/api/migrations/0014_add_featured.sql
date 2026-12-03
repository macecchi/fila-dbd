-- Whether the room may be featured on the landing page (`/rooms/active`). The streamer
-- turns it off in Settings → Behavior; every existing room stays featured.
-- A column, not a key in `sources_config`: an older client's `PUT /sources` sends the whole
-- settings object without it, and would otherwise put an opted-out channel back on the home.
ALTER TABLE rooms ADD COLUMN featured INTEGER NOT NULL DEFAULT 1;
