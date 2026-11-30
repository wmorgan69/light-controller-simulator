DO $migration$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'accounts') THEN
        RAISE EXCEPTION 'The accounts schema must be provisioned before applying migrations';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'accounts'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    ) THEN
        RAISE EXCEPTION 'Cannot initialize a non-empty unversioned accounts schema';
    END IF;
END
$migration$;

CREATE TABLE accounts.schema_version (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    singleton_key smallint NOT NULL UNIQUE CHECK (singleton_key = 1),
    version integer NOT NULL CHECK (version > 0),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE accounts.user_account (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    name text NOT NULL CHECK (btrim(name) <> ''),
    email text NOT NULL CHECK (btrim(email) <> ''),
    email_verified boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'invited'
        CHECK (status IN ('invited', 'active', 'disabled')),
    last_login_at timestamptz,
    invitation_email_sent_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX user_account_email_lower_unique ON accounts.user_account (lower(email));

CREATE TABLE accounts.user_identity (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    user_account_id uuid NOT NULL REFERENCES accounts.user_account(id),
    issuer text NOT NULL CHECK (btrim(issuer) <> ''),
    subject text NOT NULL CHECK (btrim(subject) <> ''),
    last_login_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (issuer, subject)
);

CREATE INDEX user_identity_user_account_id_idx ON accounts.user_identity (user_account_id);

CREATE TABLE accounts.session_revocation (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    user_account_id uuid NOT NULL REFERENCES accounts.user_account(id),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_error text,
    completed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);

CREATE INDEX session_revocation_pending_idx
    ON accounts.session_revocation (next_attempt_at, created_at)
    WHERE status = 'pending';
CREATE INDEX session_revocation_user_account_id_idx
    ON accounts.session_revocation (user_account_id);

CREATE TABLE accounts.audit_event (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor_user_id uuid,
    actor_subject text NOT NULL,
    action text NOT NULL CHECK (btrim(action) <> ''),
    target_type text NOT NULL CHECK (btrim(target_type) <> ''),
    target_id text,
    outcome text NOT NULL CHECK (btrim(outcome) <> ''),
    correlation_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX audit_event_occurred_at_idx ON accounts.audit_event (occurred_at);
CREATE INDEX audit_event_target_idx ON accounts.audit_event (target_type, target_id);

CREATE FUNCTION accounts.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = clock_timestamp();
    RETURN NEW;
END
$$;

CREATE TRIGGER schema_version_updated_at BEFORE UPDATE ON accounts.schema_version
    FOR EACH ROW EXECUTE FUNCTION accounts.set_updated_at();
CREATE TRIGGER user_account_updated_at BEFORE UPDATE ON accounts.user_account
    FOR EACH ROW EXECUTE FUNCTION accounts.set_updated_at();
CREATE TRIGGER user_identity_updated_at BEFORE UPDATE ON accounts.user_identity
    FOR EACH ROW EXECUTE FUNCTION accounts.set_updated_at();
CREATE TRIGGER session_revocation_updated_at BEFORE UPDATE ON accounts.session_revocation
    FOR EACH ROW EXECUTE FUNCTION accounts.set_updated_at();
CREATE TRIGGER audit_event_updated_at BEFORE UPDATE ON accounts.audit_event
    FOR EACH ROW EXECUTE FUNCTION accounts.set_updated_at();

CREATE FUNCTION accounts.delete_expired_audit_events() RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, accounts
AS $$
DECLARE
    deleted_count integer;
BEGIN
    DELETE FROM accounts.audit_event
    WHERE id IN (
        SELECT id
        FROM accounts.audit_event
        WHERE occurred_at < clock_timestamp() - interval '90 days'
        ORDER BY occurred_at
        LIMIT 5000
    );
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END
$$;

INSERT INTO accounts.schema_version (singleton_key, version) VALUES (1, 1);

REVOKE ALL ON SCHEMA accounts FROM PUBLIC;
GRANT USAGE ON SCHEMA accounts TO accounts_app;
GRANT SELECT ON accounts.schema_version TO accounts_app;
GRANT SELECT, INSERT, UPDATE ON accounts.user_account, accounts.user_identity TO accounts_app;
GRANT SELECT, INSERT, UPDATE ON accounts.session_revocation TO accounts_app;
GRANT SELECT, INSERT ON accounts.audit_event TO accounts_app;
REVOKE ALL ON FUNCTION accounts.delete_expired_audit_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accounts.delete_expired_audit_events() TO accounts_app;
