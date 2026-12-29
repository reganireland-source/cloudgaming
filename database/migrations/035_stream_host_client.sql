-- Which streaming software a machine and a person use (see docs/stream-hosts.md).
--   users.stream_client   the app they play on:         moonlight (default) | nightjar
--   machines.stream_host  the host on a cloud machine:  sunshine  (default) | rubylight
-- A local PC reports its own host through its agent, so it needs no column.
ALTER TABLE users ADD COLUMN IF NOT EXISTS stream_client VARCHAR(12) NOT NULL DEFAULT 'moonlight';
ALTER TABLE machines ADD COLUMN IF NOT EXISTS stream_host VARCHAR(12) NOT NULL DEFAULT 'sunshine';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_stream_client_chk') THEN
    ALTER TABLE users ADD CONSTRAINT users_stream_client_chk CHECK (stream_client IN ('moonlight', 'nightjar'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'machines_stream_host_chk') THEN
    ALTER TABLE machines ADD CONSTRAINT machines_stream_host_chk CHECK (stream_host IN ('sunshine', 'rubylight'));
  END IF;
END $$;
