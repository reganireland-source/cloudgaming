-- The streaming host a person prefers for NEW machines and PCs (see docs/stream-hosts.md). It only pre-fills the
-- add-PC and launch forms; each machine keeps its own host (machines.stream_host, added in 035).
-- sunshine stays the default until Rubylight has been tried more.
ALTER TABLE users ADD COLUMN IF NOT EXISTS stream_host VARCHAR(12) NOT NULL DEFAULT 'sunshine';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_stream_host_chk') THEN
    ALTER TABLE users ADD CONSTRAINT users_stream_host_chk CHECK (stream_host IN ('sunshine', 'rubylight'));
  END IF;
END $$;
