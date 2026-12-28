-- Every quota increase GGGH sent to a cloud for you, from the web app or the TUI, and what became of it.
-- The clouds keep their own history, but Google overwrites a request when you ask again and none of them
-- record the reason, the limit you had or a request they refused to take, so GGGH keeps its own.
--   region    '' = project-wide (Google "GPUs (all regions)")
--   cloud_id  the cloud's id for the request (null until it answered)
--   state     sending → open → approved / partial / denied / cancelled; failed = the cloud didn't take it
--   events    [{ at, state, note }], oldest first
CREATE TABLE IF NOT EXISTS quota_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider       VARCHAR(16)  NOT NULL,
  region         VARCHAR(64)  NOT NULL DEFAULT '',
  quota_key      VARCHAR(128) NOT NULL,
  label          VARCHAR(160) NOT NULL,
  unit           VARCHAR(8)   NOT NULL,
  previous_limit INTEGER      NOT NULL,
  requested      INTEGER      NOT NULL,
  granted        INTEGER,
  reason         TEXT,
  email          VARCHAR(255),
  sent_from      VARCHAR(8)   NOT NULL CHECK (sent_from IN ('web', 'tui')),
  cloud_id       VARCHAR(255),
  state          VARCHAR(12)  NOT NULL DEFAULT 'sending',
  status         TEXT         NOT NULL DEFAULT '',
  events         JSONB        NOT NULL DEFAULT '[]',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS quota_requests_user_idx ON quota_requests (user_id, provider, created_at DESC);
-- One waiting request per quota: two clicks (or the web app and the TUI at once) can't send it twice.
CREATE UNIQUE INDEX IF NOT EXISTS quota_requests_waiting_idx ON quota_requests (user_id, provider, region, quota_key)
  WHERE state IN ('sending', 'open');
