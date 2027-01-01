-- Run once as the schema owner in a dedicated worker database. The service
-- never initializes tables. Keep the database and backups inaccessible to
-- the web API, agents and admin panel. Use TLS and separate non-owner roles.
-- Grant only INSERT to intake, SELECT/UPDATE/DELETE to the sync worker, and
-- SELECT/DELETE to the disconnect service. Do not grant DDL to these roles.
CREATE TABLE IF NOT EXISTS metric_connections (
    connection_id UUID PRIMARY KEY,
    owner_id UUID NOT NULL,
    provider TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{0,63}$'),
    envelope JSONB NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
    next_due_at TIMESTAMPTZ DEFAULT now(), -- NULL means paused
    lease_id UUID,
    lease_until TIMESTAMPTZ,
    CHECK ((lease_id IS NULL) = (lease_until IS NULL)),
    CHECK (next_due_at IS NOT NULL OR lease_id IS NULL)
);

-- A worker must commit this flag before sending a single-use refresh token.
-- An interrupted rotation stays blocked after lease expiry and needs reconnection.
ALTER TABLE metric_connections
    ADD COLUMN IF NOT EXISTS refresh_pending BOOLEAN NOT NULL DEFAULT FALSE;

-- Leave this table in one column family for CockroachDB SKIP LOCKED.
CREATE INDEX IF NOT EXISTS metric_connections_due
    ON metric_connections (next_due_at, connection_id) WHERE next_due_at IS NOT NULL;
