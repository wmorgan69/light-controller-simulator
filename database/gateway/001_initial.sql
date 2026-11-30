DO $migration$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'gateway') THEN
        RAISE EXCEPTION 'The gateway schema must be provisioned before applying migrations';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'gateway'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    ) THEN
        RAISE EXCEPTION 'Cannot initialize a non-empty unversioned gateway schema';
    END IF;
END
$migration$;

CREATE TABLE gateway.schema_version (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    singleton_key smallint NOT NULL UNIQUE CHECK (singleton_key = 1),
    version integer NOT NULL CHECK (version > 0),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE gateway.session_ticket (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    session_key text NOT NULL UNIQUE,
    user_account_id uuid NOT NULL,
    ticket bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX session_ticket_user_account_id_idx ON gateway.session_ticket (user_account_id);
CREATE INDEX session_ticket_expires_at_idx ON gateway.session_ticket (expires_at);

CREATE FUNCTION gateway.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = clock_timestamp();
    RETURN NEW;
END
$$;

CREATE TRIGGER schema_version_updated_at BEFORE UPDATE ON gateway.schema_version
    FOR EACH ROW EXECUTE FUNCTION gateway.set_updated_at();
CREATE TRIGGER session_ticket_updated_at BEFORE UPDATE ON gateway.session_ticket
    FOR EACH ROW EXECUTE FUNCTION gateway.set_updated_at();

INSERT INTO gateway.schema_version (singleton_key, version) VALUES (1, 1);

REVOKE ALL ON SCHEMA gateway FROM PUBLIC;
GRANT USAGE ON SCHEMA gateway TO gateway_app;
GRANT SELECT ON gateway.schema_version TO gateway_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON gateway.session_ticket TO gateway_app;
