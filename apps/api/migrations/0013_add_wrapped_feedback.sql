-- The streamer's thumbs up/down on their generated retrospective; regenerating clears it.
ALTER TABLE wrapped ADD COLUMN feedback TEXT CHECK (feedback IN ('up', 'down'));
ALTER TABLE wrapped ADD COLUMN feedback_at TEXT;
