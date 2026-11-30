DO $initialization$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'telemetry') THEN
        RAISE EXCEPTION 'The telemetry schema must be provisioned before initialization';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'telemetry'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    ) THEN
        RAISE EXCEPTION 'Cannot initialize a non-empty telemetry schema';
    END IF;
END
$initialization$;

CREATE TABLE telemetry.schema_version (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    singleton boolean NOT NULL UNIQUE DEFAULT true CHECK (singleton),
    version integer NOT NULL CHECK (version > 0),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE telemetry.telemetry_events (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL,
    event_id text NOT NULL,
    controller_id text NOT NULL,
    event_type text NOT NULL,
    timestamp timestamptz NOT NULL,
    payload text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, event_id)
);
CREATE INDEX telemetry_events_building_timestamp_id_idx
    ON telemetry.telemetry_events (building_id, timestamp DESC, id DESC);
CREATE INDEX telemetry_events_building_controller_idx
    ON telemetry.telemetry_events (building_id, controller_id);

CREATE TABLE telemetry.controller_latest (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL,
    controller_id text NOT NULL,
    payload text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, controller_id)
);

CREATE TABLE telemetry.controller_observed (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL,
    controller_id text NOT NULL,
    observed_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, controller_id),
    FOREIGN KEY (building_id, controller_id)
        REFERENCES telemetry.controller_latest (building_id, controller_id) ON DELETE CASCADE
);

CREATE TABLE telemetry.controller_design_revision (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL UNIQUE,
    revision bigint NOT NULL CHECK (revision >= 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE telemetry.controller_authoritative (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL,
    controller_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, controller_id),
    FOREIGN KEY (building_id, controller_id)
        REFERENCES telemetry.controller_latest (building_id, controller_id) ON DELETE CASCADE
);

CREATE TABLE telemetry.controller_tombstones (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL,
    controller_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, controller_id)
);

CREATE FUNCTION telemetry.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = clock_timestamp();
    RETURN NEW;
END
$$;

CREATE TRIGGER schema_version_updated_at BEFORE UPDATE ON telemetry.schema_version
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();
CREATE TRIGGER telemetry_events_updated_at BEFORE UPDATE ON telemetry.telemetry_events
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();
CREATE TRIGGER controller_latest_updated_at BEFORE UPDATE ON telemetry.controller_latest
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();
CREATE TRIGGER controller_observed_updated_at BEFORE UPDATE ON telemetry.controller_observed
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();
CREATE TRIGGER controller_design_revision_updated_at BEFORE UPDATE ON telemetry.controller_design_revision
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();
CREATE TRIGGER controller_authoritative_updated_at BEFORE UPDATE ON telemetry.controller_authoritative
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();
CREATE TRIGGER controller_tombstones_updated_at BEFORE UPDATE ON telemetry.controller_tombstones
    FOR EACH ROW EXECUTE FUNCTION telemetry.set_updated_at();

INSERT INTO telemetry.schema_version (version) VALUES (1);

REVOKE ALL ON SCHEMA telemetry FROM PUBLIC;
GRANT USAGE ON SCHEMA telemetry TO telemetry_app;
REVOKE ALL ON
    telemetry.schema_version,
    telemetry.telemetry_events,
    telemetry.controller_latest,
    telemetry.controller_observed,
    telemetry.controller_design_revision,
    telemetry.controller_authoritative,
    telemetry.controller_tombstones
FROM PUBLIC, telemetry_app;
GRANT SELECT ON telemetry.schema_version TO telemetry_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
    telemetry.telemetry_events,
    telemetry.controller_latest,
    telemetry.controller_observed,
    telemetry.controller_design_revision,
    telemetry.controller_authoritative,
    telemetry.controller_tombstones
TO telemetry_app;
