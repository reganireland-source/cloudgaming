-- A Google Cloud machine built with BOTH Sunshine and Rubylight, which GGGH can switch between (docs/stream-hosts.md).
-- machines.stream_host (035) stays the host that is on (or will be, at the next start); this only says the switch exists.
ALTER TABLE machines ADD COLUMN IF NOT EXISTS stream_hosts_both BOOLEAN NOT NULL DEFAULT FALSE;
