CREATE TABLE gateway.browser_session (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    browser_key text NOT NULL UNIQUE CHECK (browser_key ~ '^[A-Za-z0-9_-]{43}$'),
    current_session_key text UNIQUE REFERENCES gateway.session_ticket(session_key) ON DELETE SET NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX browser_session_expires_at_idx ON gateway.browser_session(expires_at);
CREATE TRIGGER browser_session_updated_at BEFORE UPDATE ON gateway.browser_session
    FOR EACH ROW EXECUTE FUNCTION gateway.set_updated_at();

ALTER TABLE gateway.session_ticket
    ADD COLUMN browser_session_id uuid REFERENCES gateway.browser_session(id),
    ADD COLUMN session_family uuid NOT NULL DEFAULT uuidv7();
CREATE INDEX session_ticket_browser_session_idx ON gateway.session_ticket(browser_session_id);

-- Existing in-flight authorizations must restart; established sessions are preserved.
DELETE FROM gateway.browser_sign_in;
ALTER TABLE gateway.browser_sign_in ADD CONSTRAINT browser_sign_in_browser_fk
    FOREIGN KEY (browser_key) REFERENCES gateway.browser_session(browser_key) ON DELETE CASCADE;
GRANT SELECT, INSERT, UPDATE, DELETE ON gateway.browser_session TO gateway_app;
UPDATE gateway.schema_version SET version = 3, applied_at = clock_timestamp() WHERE singleton_key = 1;
