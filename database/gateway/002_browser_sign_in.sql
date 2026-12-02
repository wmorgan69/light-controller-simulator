CREATE TABLE gateway.browser_sign_in (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    browser_key text NOT NULL UNIQUE CHECK (browser_key ~ '^[A-Za-z0-9_-]{43}$'),
    generation text NOT NULL CHECK (generation ~ '^[A-Za-z0-9_-]{43}$'),
    request_id text CHECK (request_id IS NULL OR request_id ~ '^[A-Za-z0-9_-]{43}$'),
    pending_ticket bytea,
    status text NOT NULL CHECK (status IN ('pending', 'ready', 'consumed', 'failed')),
    CHECK ((status IN ('pending', 'ready')) = (pending_ticket IS NOT NULL)),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX browser_sign_in_expires_at_idx ON gateway.browser_sign_in (expires_at);
CREATE TRIGGER browser_sign_in_updated_at BEFORE UPDATE ON gateway.browser_sign_in
    FOR EACH ROW EXECUTE FUNCTION gateway.set_updated_at();
GRANT SELECT, INSERT, UPDATE, DELETE ON gateway.browser_sign_in TO gateway_app;
UPDATE gateway.schema_version SET version = 2, applied_at = clock_timestamp() WHERE singleton_key = 1;
