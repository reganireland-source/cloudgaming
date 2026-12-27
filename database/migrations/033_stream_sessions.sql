-- One row per stream: how the game ran, what the machine sent and what reached the player's screen.
--   launch   what was asked for (size, fps, bitrate), from the TUI or the generated command
--   client   Moonlight's own end-of-stream stats, from the device it was played on (null = not recorded there)
--   summary  averages of the machine's samples over the stream
--   series   up to 120 points for a chart
-- device = the row came from the device (start and end are exact); otherwise found in the machine's samples.
-- Raw samples are deleted after 7 days (25 hours for your own PCs); these rows are kept 180 days.
CREATE TABLE IF NOT EXISTS stream_sessions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       VARCHAR(8)  NOT NULL CHECK (kind IN ('cloud', 'local')),
  machine_id UUID        NOT NULL,
  device     BOOLEAN     NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at   TIMESTAMPTZ,
  launch     JSONB,
  client     JSONB,
  summary    JSONB,
  series     JSONB,
  UNIQUE (machine_id, started_at)
);
CREATE INDEX IF NOT EXISTS stream_sessions_user_idx ON stream_sessions (user_id, started_at DESC);
