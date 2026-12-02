DO $initialization$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'control') THEN
        RAISE EXCEPTION 'The control schema must be provisioned before initialization';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'control'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    ) THEN
        RAISE EXCEPTION 'Cannot initialize a non-empty control schema';
    END IF;
END
$initialization$;

CREATE TABLE control.schema_version (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    singleton_key smallint NOT NULL UNIQUE CHECK (singleton_key = 1),
    version integer NOT NULL CHECK (version > 0),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE control.building (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    name text NOT NULL CHECK (length(trim(name)) > 0),
    saved_design_id uuid NOT NULL,
    active_design_id uuid NOT NULL,
    edit_revision bigint NOT NULL CHECK (edit_revision > 0),
    details_revision bigint NOT NULL DEFAULT 1,
    latitude double precision,
    longitude double precision,
    created_by_user_id uuid,
    runtime_lease_key integer GENERATED ALWAYS AS IDENTITY UNIQUE,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT building_details_revision_positive CHECK (details_revision > 0),
    CONSTRAINT building_location_pair_check
        CHECK ((latitude IS NULL) = (longitude IS NULL)),
    CONSTRAINT building_latitude_range_check
        CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
    CONSTRAINT building_longitude_range_check
        CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180)
);

CREATE TABLE control.building_design (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL REFERENCES control.building(id),
    design jsonb NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, building_id),
    UNIQUE (building_id, revision)
);

CREATE TABLE control.building_member (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL REFERENCES control.building(id),
    user_account_id uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('viewer', 'operator', 'editor', 'owner')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, user_account_id)
);

CREATE INDEX building_member_user_account_id_idx ON control.building_member (user_account_id);

CREATE TABLE control.building_invitation (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL REFERENCES control.building(id),
    email text NOT NULL CHECK (email = lower(trim(email)) AND length(email) > 0),
    role text NOT NULL CHECK (role IN ('viewer', 'operator', 'editor', 'owner')),
    invited_by_user_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'revoked', 'expired')),
    expires_at timestamptz NOT NULL,
    accepted_by_user_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((status = 'accepted') = (accepted_by_user_id IS NOT NULL))
);
CREATE UNIQUE INDEX building_invitation_pending_email_idx
    ON control.building_invitation (building_id, email) WHERE status = 'pending';
CREATE INDEX building_invitation_email_status_idx ON control.building_invitation (email, status);
CREATE INDEX building_invitation_owner_created_idx ON control.building_invitation (invited_by_user_id, created_at);
CREATE INDEX building_invitation_expiry_idx ON control.building_invitation (expires_at) WHERE status = 'pending';

CREATE TABLE control.account_provisioning_request (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_invitation_id uuid NOT NULL UNIQUE REFERENCES control.building_invitation(id),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 10),
    last_error text CHECK (last_error IS NULL OR last_error IN ('provisioning_failed', 'retry_limit_reached')),
    next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX account_provisioning_request_pending_idx ON control.account_provisioning_request (next_attempt_at, id)
    WHERE status = 'pending';

ALTER TABLE control.building
    ADD CONSTRAINT building_saved_design_fk FOREIGN KEY (saved_design_id, id)
        REFERENCES control.building_design (id, building_id) DEFERRABLE INITIALLY DEFERRED,
    ADD CONSTRAINT building_active_design_fk FOREIGN KEY (active_design_id, id)
        REFERENCES control.building_design (id, building_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE control.retired_design_entity_id (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL REFERENCES control.building(id),
    external_id text NOT NULL,
    entity_type text NOT NULL,
    retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, external_id)
);

CREATE TABLE control.controller_mqtt_retained_cleanup (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    building_id uuid NOT NULL REFERENCES control.building(id),
    controller_id text NOT NULL,
    active_design_revision bigint NOT NULL CHECK (active_design_revision > 0),
    status smallint NOT NULL CHECK (status BETWEEN 0 AND 3),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (building_id, controller_id)
);

CREATE TABLE control.audit_event (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor_user_id uuid,
    actor_subject text NOT NULL CHECK (length(trim(actor_subject)) > 0),
    action text NOT NULL CHECK (length(trim(action)) > 0),
    target_type text NOT NULL CHECK (length(trim(target_type)) > 0),
    target_id text,
    outcome text NOT NULL CHECK (length(trim(outcome)) > 0),
    correlation_id text NOT NULL CHECK (length(trim(correlation_id)) > 0),
    membership_old_role text CHECK (membership_old_role IN ('viewer', 'operator', 'editor', 'owner')),
    membership_new_role text CHECK (membership_new_role IN ('viewer', 'operator', 'editor', 'owner')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX audit_event_occurred_at_idx ON control.audit_event (occurred_at);
CREATE INDEX audit_event_actor_user_id_idx ON control.audit_event (actor_user_id)
    WHERE actor_user_id IS NOT NULL;

CREATE FUNCTION control.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = clock_timestamp();
    RETURN NEW;
END
$$;

CREATE FUNCTION control.lock_membership_buildings() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Updating the parent also makes concurrent changes fail under snapshot isolation.
    IF TG_OP = 'UPDATE' AND OLD.building_id <> NEW.building_id THEN
        UPDATE control.building SET updated_at = updated_at
        WHERE id IN (OLD.building_id, NEW.building_id) AND id = LEAST(OLD.building_id, NEW.building_id);
        UPDATE control.building SET updated_at = updated_at
        WHERE id IN (OLD.building_id, NEW.building_id) AND id = GREATEST(OLD.building_id, NEW.building_id);
    ELSE
        UPDATE control.building SET updated_at = updated_at
        WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.building_id ELSE NEW.building_id END;
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;

CREATE FUNCTION control.check_building_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    building_ids uuid[];
    target_building_id uuid;
BEGIN
    IF TG_TABLE_NAME = 'building' THEN
        building_ids := ARRAY[NEW.id];
    ELSIF TG_OP = 'DELETE' THEN
        building_ids := ARRAY[OLD.building_id];
    ELSIF TG_OP = 'UPDATE' THEN
        building_ids := ARRAY[OLD.building_id, NEW.building_id];
    ELSE
        building_ids := ARRAY[NEW.building_id];
    END IF;
    FOREACH target_building_id IN ARRAY building_ids LOOP
        IF EXISTS (SELECT 1 FROM control.building b WHERE b.id = target_building_id)
           AND NOT EXISTS (
               SELECT 1 FROM control.building_member m
               WHERE m.building_id = target_building_id AND m.role = 'owner'
           ) THEN
            RAISE EXCEPTION 'A building must have at least one owner'
                USING ERRCODE = '23514', CONSTRAINT = 'building_requires_owner';
        END IF;
    END LOOP;
    RETURN NULL;
END
$$;

CREATE TRIGGER building_member_lock BEFORE INSERT OR UPDATE OR DELETE ON control.building_member
    FOR EACH ROW EXECUTE FUNCTION control.lock_membership_buildings();
CREATE CONSTRAINT TRIGGER building_requires_owner AFTER INSERT ON control.building
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION control.check_building_owner();
CREATE CONSTRAINT TRIGGER building_member_requires_owner AFTER INSERT OR UPDATE OR DELETE ON control.building_member
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION control.check_building_owner();

CREATE FUNCTION control.apply_building_membership(
    p_building uuid, p_user uuid, p_role text, p_actor uuid, p_subject text, p_correlation text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, control
AS $$
DECLARE
    old_role text;
    event_action text;
BEGIN
    IF p_building IS NULL OR p_user IS NULL OR p_building = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_user = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_actor IS NULL OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_subject IS NULL OR length(trim(p_subject)) = 0
       OR p_correlation IS NULL OR length(trim(p_correlation)) = 0
       OR (p_role IS NOT NULL AND p_role NOT IN ('viewer', 'operator', 'editor', 'owner')) THEN
        RAISE EXCEPTION 'Invalid membership change or audit context' USING ERRCODE = '22023';
    END IF;

    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND THEN RETURN 'building_not_found'; END IF;

    SELECT role INTO old_role FROM control.building_member
    WHERE building_id = p_building AND user_account_id = p_user;
    IF old_role IS NOT DISTINCT FROM p_role THEN
        RETURN CASE WHEN old_role IS NULL THEN 'member_not_found' ELSE 'unchanged' END;
    END IF;
    IF old_role = 'owner' AND p_role IS DISTINCT FROM 'owner'
       AND (SELECT count(*) FROM control.building_member
            WHERE building_id = p_building AND role = 'owner') <= 1 THEN
        RETURN 'last_owner';
    END IF;

    IF p_role IS NULL THEN
        DELETE FROM control.building_member WHERE building_id = p_building AND user_account_id = p_user;
        event_action := 'building.member.removed';
    ELSIF old_role IS NULL THEN
        INSERT INTO control.building_member (building_id, user_account_id, role)
        VALUES (p_building, p_user, p_role);
        event_action := 'building.member.created';
    ELSE
        UPDATE control.building_member SET role = p_role
        WHERE building_id = p_building AND user_account_id = p_user;
        event_action := 'building.member.role_changed';
    END IF;

    INSERT INTO control.audit_event
        (occurred_at, actor_user_id, actor_subject, action, target_type, target_id,
         outcome, correlation_id, membership_old_role, membership_new_role)
    VALUES
        (clock_timestamp(), p_actor, p_subject, event_action, 'building_member',
         'buildings/' || p_building::text || '/members/' || p_user::text,
         'success', p_correlation, old_role, p_role);
    RETURN 'changed';
END
$$;

CREATE FUNCTION control.change_building_membership(
    p_building uuid, p_user uuid, p_role text, p_actor uuid, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
BEGIN
    IF p_actor IS NULL OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid THEN
        RAISE EXCEPTION 'Invalid membership actor' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND THEN RETURN 'building_not_found'; END IF;
    IF NOT EXISTS (SELECT 1 FROM control.building_member
        WHERE building_id = p_building AND user_account_id = p_actor AND role = 'owner') THEN
        RETURN 'not_authorized';
    END IF;
    RETURN control.apply_building_membership(p_building, p_user, p_role, p_actor, p_subject, p_correlation);
END $$;

CREATE FUNCTION control.bootstrap_building_membership(
    p_building uuid, p_actor uuid, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
BEGIN
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND THEN RETURN 'building_not_found'; END IF;
    IF NOT EXISTS (SELECT 1 FROM control.building WHERE id = p_building AND created_by_user_id = p_actor)
       OR EXISTS (SELECT 1 FROM control.building_member WHERE building_id = p_building) THEN
        RETURN 'not_authorized';
    END IF;
    RETURN control.apply_building_membership(p_building, p_actor, 'owner', p_actor, p_subject, p_correlation);
END $$;

CREATE FUNCTION control.leave_building_membership(
    p_building uuid, p_actor uuid, p_mfa boolean, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
DECLARE actor_role text;
BEGIN
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND THEN RETURN 'building_not_found'; END IF;
    SELECT role INTO actor_role FROM control.building_member
    WHERE building_id = p_building AND user_account_id = p_actor;
    IF NOT FOUND THEN RETURN 'not_authorized'; END IF;
    IF actor_role = 'owner' AND p_mfa IS DISTINCT FROM true THEN RETURN 'mfa_required'; END IF;
    RETURN control.apply_building_membership(p_building, p_actor, NULL, p_actor, p_subject, p_correlation);
END $$;

CREATE FUNCTION control.expire_building_invitations(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
DECLARE affected integer;
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
        RAISE EXCEPTION 'Invalid expiration batch size' USING ERRCODE = '22023';
    END IF;
    WITH candidates AS (
        SELECT id FROM control.building_invitation
        WHERE status = 'pending' AND expires_at <= clock_timestamp()
        ORDER BY expires_at, id FOR UPDATE SKIP LOCKED LIMIT p_limit
    ), expired AS (
        UPDATE control.building_invitation i SET status = 'expired'
        FROM candidates c WHERE i.id = c.id RETURNING i.id, i.building_id
    )
    INSERT INTO control.audit_event
        (actor_subject, action, target_type, target_id, outcome, correlation_id)
    SELECT 'system', 'building.invitation.expired', 'building_invitation',
        'buildings/' || building_id::text || '/invitations/' || id::text, 'success', id::text
    FROM expired;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END $$;

CREATE FUNCTION control.create_building_invitation(
    p_building uuid, p_actor uuid, p_email text, p_role text, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
DECLARE invitation_id uuid;
BEGIN
    IF p_building IS NULL OR p_actor IS NULL OR p_building = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_email IS NULL OR length(trim(p_email)) = 0 OR p_email <> lower(trim(p_email))
       OR p_role IS NULL OR p_role NOT IN ('viewer', 'operator', 'editor', 'owner')
       OR p_subject IS NULL OR length(trim(p_subject)) = 0
       OR p_correlation IS NULL OR length(trim(p_correlation)) = 0 THEN
        RAISE EXCEPTION 'Invalid invitation or audit context' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('building-invitation-owner:' || p_actor::text, 0));
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM control.building_member
        WHERE building_id = p_building AND user_account_id = p_actor AND role = 'owner') THEN
        RETURN 'not_authorized';
    END IF;
    WITH expired AS (
        UPDATE control.building_invitation SET status = 'expired'
        WHERE building_id = p_building AND status = 'pending' AND expires_at <= clock_timestamp()
        RETURNING id, building_id
    )
    INSERT INTO control.audit_event (actor_subject, action, target_type, target_id, outcome, correlation_id)
    SELECT 'system', 'building.invitation.expired', 'building_invitation',
        'buildings/' || building_id::text || '/invitations/' || id::text, 'success', id::text FROM expired;
    IF EXISTS (SELECT 1 FROM control.building_invitation
        WHERE building_id = p_building AND email = p_email AND status = 'pending') THEN
        RETURN 'duplicate';
    END IF;
    IF (SELECT count(*) FROM control.building_invitation WHERE building_id = p_building AND status = 'pending') >= 20
       OR (SELECT count(*) FROM control.building_invitation WHERE invited_by_user_id = p_actor
           AND created_at > clock_timestamp() - interval '24 hours') >= 50 THEN
        RETURN 'rate_limited';
    END IF;
    INSERT INTO control.building_invitation (building_id, email, role, invited_by_user_id, expires_at)
    VALUES (p_building, p_email, p_role, p_actor, clock_timestamp() + interval '7 days')
    RETURNING id INTO invitation_id;
    INSERT INTO control.account_provisioning_request (building_invitation_id) VALUES (invitation_id);
    INSERT INTO control.audit_event (actor_user_id, actor_subject, action, target_type, target_id, outcome, correlation_id)
    VALUES (p_actor, p_subject, 'building.invitation.created', 'building_invitation',
        'buildings/' || p_building::text || '/invitations/' || invitation_id::text, 'success', p_correlation);
    RETURN 'created';
END $$;

CREATE FUNCTION control.respond_building_invitation(
    p_invitation uuid, p_actor uuid, p_email text, p_response text, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
DECLARE invite control.building_invitation%ROWTYPE;
BEGIN
    IF p_invitation IS NULL OR p_actor IS NULL OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_email IS NULL OR length(trim(p_email)) = 0 OR p_email <> lower(trim(p_email))
       OR p_response IS NULL OR p_response NOT IN ('accepted', 'declined')
       OR p_subject IS NULL OR length(trim(p_subject)) = 0
       OR p_correlation IS NULL OR length(trim(p_correlation)) = 0 THEN
        RAISE EXCEPTION 'Invalid invitation response or audit context' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO invite FROM control.building_invitation WHERE id = p_invitation;
    IF NOT FOUND THEN RETURN 'unavailable'; END IF;
    PERFORM 1 FROM control.building WHERE id = invite.building_id FOR UPDATE;
    SELECT * INTO invite FROM control.building_invitation WHERE id = p_invitation FOR UPDATE;
    IF invite.status <> 'pending' OR invite.expires_at <= clock_timestamp() OR invite.email <> p_email THEN
        RETURN 'unavailable';
    END IF;
    UPDATE control.building_invitation SET status = p_response,
        accepted_by_user_id = CASE WHEN p_response = 'accepted' THEN p_actor ELSE NULL END WHERE id = p_invitation;
    INSERT INTO control.audit_event (actor_user_id, actor_subject, action, target_type, target_id, outcome, correlation_id)
    VALUES (p_actor, p_subject, 'building.invitation.' || p_response, 'building_invitation',
        'buildings/' || invite.building_id::text || '/invitations/' || invite.id::text, 'success', p_correlation);
    IF p_response = 'accepted' AND NOT EXISTS (SELECT 1 FROM control.building_member
        WHERE building_id = invite.building_id AND user_account_id = p_actor) THEN
        IF control.apply_building_membership(invite.building_id, p_actor, invite.role,
            p_actor, p_subject, p_correlation) <> 'changed' THEN
            RAISE EXCEPTION 'The invitation membership could not be created';
        END IF;
    END IF;
    RETURN 'changed';
END $$;

CREATE FUNCTION control.check_accepted_invitation_membership() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'accepted' AND NOT EXISTS (
        SELECT 1 FROM control.building_member
        WHERE building_id = NEW.building_id AND user_account_id = NEW.accepted_by_user_id
    ) THEN
        RAISE EXCEPTION 'An accepted invitation requires a membership'
            USING ERRCODE = '23514', CONSTRAINT = 'accepted_invitation_requires_membership';
    END IF;
    RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER accepted_invitation_requires_membership
    AFTER INSERT OR UPDATE ON control.building_invitation DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION control.check_accepted_invitation_membership();

CREATE FUNCTION control.revoke_building_invitation(
    p_building uuid, p_invitation uuid, p_actor uuid, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
BEGIN
    IF p_building IS NULL OR p_invitation IS NULL OR p_actor IS NULL
       OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_subject IS NULL OR length(trim(p_subject)) = 0
       OR p_correlation IS NULL OR length(trim(p_correlation)) = 0 THEN
        RAISE EXCEPTION 'Invalid invitation revocation or audit context' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM control.building_member
        WHERE building_id = p_building AND user_account_id = p_actor AND role = 'owner') THEN
        RETURN 'not_authorized';
    END IF;
    UPDATE control.building_invitation SET status = 'revoked'
    WHERE id = p_invitation AND building_id = p_building AND status = 'pending'
        AND expires_at > clock_timestamp();
    IF NOT FOUND THEN RETURN 'unavailable'; END IF;
    INSERT INTO control.audit_event (actor_user_id, actor_subject, action, target_type, target_id, outcome, correlation_id)
    VALUES (p_actor, p_subject, 'building.invitation.revoked', 'building_invitation',
        'buildings/' || p_building::text || '/invitations/' || p_invitation::text, 'success', p_correlation);
    RETURN 'changed';
END $$;

CREATE FUNCTION control.lock_provisioning_request()
RETURNS TABLE(request_id uuid, invitation_id uuid, email text, eligible boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
BEGIN
    RETURN QUERY
    SELECT r.id, i.id, i.email, i.status = 'pending' AND i.expires_at > clock_timestamp()
    FROM control.account_provisioning_request r JOIN control.building_invitation i ON i.id = r.building_invitation_id
    WHERE r.status = 'pending'
      AND ((r.attempt_count < 10 AND r.next_attempt_at <= clock_timestamp())
           OR i.status <> 'pending' OR i.expires_at <= clock_timestamp())
    ORDER BY r.next_attempt_at, r.id
    FOR UPDATE OF i, r SKIP LOCKED LIMIT 1;
END $$;

CREATE FUNCTION control.finish_provisioning_request(p_request uuid, p_success boolean, p_skipped boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
BEGIN
    IF p_request IS NULL OR p_success IS NULL OR p_skipped IS NULL THEN
        RAISE EXCEPTION 'Invalid provisioning result' USING ERRCODE = '22023';
    END IF;
    UPDATE control.account_provisioning_request
    SET status = CASE WHEN p_success OR p_skipped THEN 'completed' ELSE 'pending' END,
        completed_at = CASE WHEN p_success OR p_skipped THEN clock_timestamp() ELSE NULL END,
        attempt_count = attempt_count + CASE WHEN p_skipped THEN 0 ELSE 1 END,
        last_error = CASE WHEN p_success OR p_skipped THEN NULL
            WHEN attempt_count + 1 >= 10 THEN 'retry_limit_reached' ELSE 'provisioning_failed' END,
        next_attempt_at = CASE WHEN p_success OR p_skipped THEN next_attempt_at
            ELSE clock_timestamp() + make_interval(secs => LEAST(3600, (1 << LEAST(attempt_count, 11)))) END
    WHERE id = p_request AND status = 'pending' AND (attempt_count < 10 OR p_skipped);
    IF NOT FOUND THEN RAISE EXCEPTION 'Provisioning request unavailable' USING ERRCODE = '22023'; END IF;
END $$;

CREATE FUNCTION control.delete_expired_audit_events(batch_size integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, control
AS $$
DECLARE
    deleted_count integer;
BEGIN
    IF batch_size IS NULL OR batch_size < 1 OR batch_size > 10000 THEN
        RAISE EXCEPTION 'batch_size must be between 1 and 10000';
    END IF;

    WITH expired AS (
        SELECT id
        FROM control.audit_event
        WHERE occurred_at < clock_timestamp() - interval '90 days'
        ORDER BY occurred_at
        FOR UPDATE SKIP LOCKED
        LIMIT batch_size
    )
    DELETE FROM control.audit_event event
    USING expired
    WHERE event.id = expired.id;

    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

CREATE TRIGGER schema_version_updated_at BEFORE UPDATE ON control.schema_version
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER building_updated_at BEFORE UPDATE ON control.building
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER building_design_updated_at BEFORE UPDATE ON control.building_design
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER building_member_updated_at BEFORE UPDATE ON control.building_member
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER building_invitation_updated_at BEFORE UPDATE ON control.building_invitation
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER account_provisioning_request_updated_at BEFORE UPDATE ON control.account_provisioning_request
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER retired_design_entity_id_updated_at BEFORE UPDATE ON control.retired_design_entity_id
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER controller_mqtt_retained_cleanup_updated_at BEFORE UPDATE ON control.controller_mqtt_retained_cleanup
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();
CREATE TRIGGER audit_event_updated_at BEFORE UPDATE ON control.audit_event
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();

INSERT INTO control.schema_version (singleton_key, version) VALUES (1, 3);

REVOKE ALL ON SCHEMA control FROM PUBLIC;
GRANT USAGE ON SCHEMA control TO control_app;
REVOKE ALL ON
    control.schema_version,
    control.building,
    control.building_design,
    control.building_member,
    control.building_invitation,
    control.account_provisioning_request,
    control.retired_design_entity_id,
    control.controller_mqtt_retained_cleanup,
    control.audit_event
FROM PUBLIC, control_app;
GRANT SELECT ON control.schema_version TO control_app;
GRANT SELECT, INSERT, UPDATE ON control.building TO control_app;
GRANT SELECT, INSERT ON control.building_design TO control_app;
GRANT SELECT ON control.building_member TO control_app;
GRANT SELECT ON control.building_invitation, control.account_provisioning_request TO control_app;
GRANT SELECT, INSERT ON control.retired_design_entity_id TO control_app;
GRANT SELECT, INSERT, UPDATE ON control.controller_mqtt_retained_cleanup TO control_app;
GRANT SELECT, INSERT ON control.audit_event TO control_app;
REVOKE ALL ON FUNCTION control.delete_expired_audit_events(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control.delete_expired_audit_events(integer) TO control_app;
REVOKE ALL ON FUNCTION control.change_building_membership(uuid, uuid, text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control.change_building_membership(uuid, uuid, text, uuid, text, text) TO control_app;
REVOKE ALL ON FUNCTION control.apply_building_membership(uuid, uuid, text, uuid, text, text) FROM PUBLIC, control_app;
REVOKE ALL ON FUNCTION control.bootstrap_building_membership(uuid, uuid, text, text),
    control.leave_building_membership(uuid, uuid, boolean, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control.bootstrap_building_membership(uuid, uuid, text, text),
    control.leave_building_membership(uuid, uuid, boolean, text, text) TO control_app;
REVOKE ALL ON FUNCTION control.create_building_invitation(uuid, uuid, text, text, text, text),
    control.respond_building_invitation(uuid, uuid, text, text, text, text),
    control.revoke_building_invitation(uuid, uuid, uuid, text, text),
    control.expire_building_invitations(integer), control.lock_provisioning_request(),
    control.finish_provisioning_request(uuid, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control.create_building_invitation(uuid, uuid, text, text, text, text),
    control.respond_building_invitation(uuid, uuid, text, text, text, text),
    control.revoke_building_invitation(uuid, uuid, uuid, text, text),
    control.expire_building_invitations(integer), control.lock_provisioning_request(),
    control.finish_provisioning_request(uuid, boolean, boolean) TO control_app;

-- Permanent attempt tombstones fence delayed requests.
CREATE TABLE control.building_invitation_attempt (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    attempt_id uuid NOT NULL UNIQUE CHECK (attempt_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    building_id uuid NOT NULL REFERENCES control.building(id),
    actor_user_id uuid NOT NULL CHECK (actor_user_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    status text NOT NULL CHECK (status IN ('completed', 'fenced')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX building_invitation_attempt_building_created_idx
    ON control.building_invitation_attempt (building_id, created_at);
CREATE INDEX building_invitation_attempt_actor_created_idx
    ON control.building_invitation_attempt (actor_user_id, created_at);
CREATE TRIGGER building_invitation_attempt_updated_at BEFORE UPDATE ON control.building_invitation_attempt
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();

CREATE FUNCTION control.execute_building_invitation_attempt(
    p_building uuid, p_actor uuid, p_attempt uuid, p_operation text, p_invitation uuid,
    p_email text, p_role text, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
DECLARE attempt control.building_invitation_attempt%ROWTYPE;
DECLARE result text;
DECLARE quota_now timestamptz;
BEGIN
    IF p_building IS NULL OR p_building = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_actor IS NULL OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_attempt IS NULL OR p_attempt = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_operation IS NULL OR p_operation NOT IN ('create', 'revoke', 'reconcile')
       OR p_subject IS NULL OR length(trim(p_subject)) = 0
       OR p_correlation IS NULL OR length(trim(p_correlation)) = 0 THEN
        RAISE EXCEPTION 'Invalid invitation attempt or audit context' USING ERRCODE = '22023';
    END IF;
    -- Fresh statement snapshots after lock acquisition are required for the quota checks.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Invitation attempts require read committed isolation' USING ERRCODE = '25001';
    END IF;

    -- This lock exists even before the first attempt row. Hold it through transaction commit.
    PERFORM pg_advisory_xact_lock(hashtextextended('building-invitation-attempt:' || p_attempt::text, 0));
    -- Serialize each actor's quota across buildings and preserve legacy owner-then-building lock order.
    PERFORM pg_advisory_xact_lock(hashtextextended('building-invitation-owner:' || p_actor::text, 0));
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM control.building_member
        WHERE building_id = p_building AND user_account_id = p_actor AND role = 'owner') THEN
        RETURN 'not_authorized';
    END IF;
    SELECT * INTO attempt FROM control.building_invitation_attempt WHERE attempt_id = p_attempt;
    IF FOUND THEN
        IF attempt.building_id <> p_building
           OR (p_operation <> 'reconcile' AND attempt.actor_user_id <> p_actor) THEN
            RETURN 'attempt_conflict';
        END IF;
        RETURN CASE WHEN p_operation = 'reconcile' THEN attempt.status ELSE 'attempt_' || attempt.status END;
    END IF;

    -- New rows: at most 200 per actor per rolling hour (across buildings), 1000 per
    -- building per rolling day, and 10000 retained per building. All operations count.
    -- The actor advisory lock and building row lock serialize the respective checks.
    -- At durable capacity, new mutations AND reconciliation fail closed with 429:
    -- a rejected reconciliation is not a fence. Existing attempts remain readable.
    -- Operators must provision a reviewed capacity increase; never delete tombstones,
    -- since an arbitrarily delayed mutation could otherwise be applied.
    quota_now := clock_timestamp();
    IF EXISTS (SELECT 1 FROM control.building_invitation_attempt
        WHERE actor_user_id = p_actor AND created_at > quota_now - interval '1 hour' OFFSET 199 LIMIT 1)
       OR EXISTS (SELECT 1 FROM control.building_invitation_attempt
        WHERE building_id = p_building AND created_at > quota_now - interval '24 hours' OFFSET 999 LIMIT 1)
       OR EXISTS (SELECT 1 FROM control.building_invitation_attempt
        WHERE building_id = p_building OFFSET 9999 LIMIT 1) THEN
        RETURN 'attempt_rate_limited';
    END IF;

    IF p_operation = 'reconcile' THEN
        INSERT INTO control.building_invitation_attempt (attempt_id, building_id, actor_user_id, status)
        VALUES (p_attempt, p_building, p_actor, 'fenced');
        INSERT INTO control.audit_event (actor_user_id, actor_subject, action, target_type, target_id, outcome, correlation_id)
        VALUES (p_actor, p_subject, 'building.invitation.attempt.fenced', 'building_invitation_attempt',
            'buildings/' || p_building::text || '/invitations/attempts/' || p_attempt::text, 'success', p_correlation);
        RETURN 'fenced';
    END IF;

    IF p_operation = 'create' THEN
        result := control.create_building_invitation(p_building, p_actor, p_email, p_role, p_subject, p_correlation);
    ELSE
        result := control.revoke_building_invitation(p_building, p_invitation, p_actor, p_subject, p_correlation);
    END IF;
    IF result NOT IN ('created', 'duplicate', 'rate_limited', 'changed', 'unavailable') OR result IS NULL THEN
        RAISE EXCEPTION 'Invalid invitation operation result';
    END IF;
    INSERT INTO control.building_invitation_attempt (attempt_id, building_id, actor_user_id, status)
    VALUES (p_attempt, p_building, p_actor, 'completed');
    RETURN result;
END $$;

REVOKE ALL ON control.building_invitation_attempt FROM PUBLIC, control_app;
REVOKE ALL ON FUNCTION control.execute_building_invitation_attempt(uuid, uuid, uuid, text, uuid, text, text, text, text)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control.execute_building_invitation_attempt(uuid, uuid, uuid, text, uuid, text, text, text, text)
    TO control_app;

CREATE TABLE control.building_membership_attempt (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    attempt_id uuid NOT NULL UNIQUE CHECK (attempt_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    building_id uuid NOT NULL REFERENCES control.building(id),
    actor_user_id uuid NOT NULL CHECK (actor_user_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    operation text NOT NULL CHECK (operation IN ('role', 'remove', 'leave', 'owner_fence')),
    requires_mfa boolean NOT NULL,
    status text NOT NULL CHECK (status IN ('completed', 'fenced')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX building_membership_attempt_building_created_idx
    ON control.building_membership_attempt (building_id, created_at);
CREATE INDEX building_membership_attempt_actor_created_idx
    ON control.building_membership_attempt (actor_user_id, created_at);
CREATE TRIGGER building_membership_attempt_updated_at BEFORE UPDATE ON control.building_membership_attempt
    FOR EACH ROW EXECUTE FUNCTION control.set_updated_at();

CREATE FUNCTION control.execute_building_membership_attempt(
    p_building uuid, p_actor uuid, p_attempt uuid, p_operation text, p_user uuid, p_role text,
    p_mfa boolean, p_subject text, p_correlation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, control AS $$
DECLARE attempt control.building_membership_attempt%ROWTYPE;
DECLARE actor_role text;
DECLARE result text;
DECLARE quota_now timestamptz;
DECLARE stored_operation text;
DECLARE mfa_required boolean;
BEGIN
    IF p_building IS NULL OR p_building = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_actor IS NULL OR p_actor = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_attempt IS NULL OR p_attempt = '00000000-0000-0000-0000-000000000000'::uuid
       OR p_operation IS NULL OR p_operation NOT IN ('role', 'remove', 'leave', 'reconcile_owner', 'reconcile_leave')
       OR p_mfa IS NULL OR p_subject IS NULL OR length(trim(p_subject)) = 0
       OR p_correlation IS NULL OR length(trim(p_correlation)) = 0
       OR (p_operation IN ('role', 'remove') AND
           (p_user IS NULL OR p_user = '00000000-0000-0000-0000-000000000000'::uuid))
       OR (p_operation = 'role' AND (p_role IS NULL OR p_role NOT IN ('viewer', 'operator', 'editor', 'owner'))) THEN
        RAISE EXCEPTION 'Invalid membership attempt or audit context' USING ERRCODE = '22023';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Membership attempts require read committed isolation' USING ERRCODE = '25001';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('building-membership-attempt:' || p_attempt::text, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('building-membership-attempt-actor:' || p_actor::text, 0));
    PERFORM 1 FROM control.building WHERE id = p_building FOR UPDATE;
    IF NOT FOUND THEN RETURN 'building_not_found'; END IF;
    SELECT role INTO actor_role FROM control.building_member
        WHERE building_id = p_building AND user_account_id = p_actor;
    SELECT * INTO attempt FROM control.building_membership_attempt WHERE attempt_id = p_attempt;

    IF p_operation = 'reconcile_leave' THEN
        -- A former member may recover only their own previously recorded self-leave.
        IF attempt.id IS NOT NULL AND attempt.building_id = p_building
           AND attempt.actor_user_id = p_actor AND attempt.operation = 'leave' THEN
            IF attempt.requires_mfa AND NOT p_mfa THEN RETURN 'mfa_required'; END IF;
            RETURN attempt.status;
        END IF;
        IF actor_role IS NULL THEN RETURN 'not_authorized'; END IF;
        IF actor_role = 'owner' AND NOT p_mfa THEN RETURN 'mfa_required'; END IF;
        IF attempt.id IS NOT NULL THEN RETURN 'attempt_conflict'; END IF;
        stored_operation := 'leave';
        mfa_required := actor_role = 'owner';
    ELSE
        IF p_operation = 'leave' THEN
            IF actor_role IS NULL THEN RETURN 'not_authorized'; END IF;
            IF actor_role = 'owner' AND NOT p_mfa THEN RETURN 'mfa_required'; END IF;
        ELSE
            IF actor_role IS DISTINCT FROM 'owner' THEN RETURN 'not_authorized'; END IF;
            IF NOT p_mfa THEN RETURN 'mfa_required'; END IF;
        END IF;
        IF attempt.id IS NOT NULL THEN
            IF attempt.building_id <> p_building
               OR (p_operation <> 'reconcile_owner' AND
                   (attempt.actor_user_id <> p_actor OR attempt.operation <> p_operation)) THEN
                RETURN 'attempt_conflict';
            END IF;
            RETURN CASE WHEN p_operation = 'reconcile_owner' THEN attempt.status ELSE 'attempt_' || attempt.status END;
        END IF;
        stored_operation := CASE WHEN p_operation = 'reconcile_owner' THEN 'owner_fence' ELSE p_operation END;
        mfa_required := actor_role = 'owner';
    END IF;

    -- For NEW records: 200 per actor/hour across buildings, 1000 per building/day,
    -- and 10000 permanent records per building. Existing records bypass quotas.
    -- Quota rejection is not a fence; operators must provision a reviewed capacity
    -- increase at exhaustion. Never delete tombstones while late requests can arrive.
    quota_now := clock_timestamp();
    IF EXISTS (SELECT 1 FROM control.building_membership_attempt
        WHERE actor_user_id = p_actor AND created_at > quota_now - interval '1 hour' OFFSET 199 LIMIT 1)
       OR EXISTS (SELECT 1 FROM control.building_membership_attempt
        WHERE building_id = p_building AND created_at > quota_now - interval '24 hours' OFFSET 999 LIMIT 1)
       OR EXISTS (SELECT 1 FROM control.building_membership_attempt
        WHERE building_id = p_building OFFSET 9999 LIMIT 1) THEN
        RETURN 'attempt_rate_limited';
    END IF;

    IF p_operation IN ('reconcile_owner', 'reconcile_leave') THEN
        INSERT INTO control.building_membership_attempt (attempt_id, building_id, actor_user_id, operation, requires_mfa, status)
        VALUES (p_attempt, p_building, p_actor, stored_operation, mfa_required, 'fenced');
        INSERT INTO control.audit_event (actor_user_id, actor_subject, action, target_type, target_id, outcome, correlation_id)
        VALUES (p_actor, p_subject, 'building.membership.attempt.fenced', 'building_membership_attempt',
            'buildings/' || p_building::text || '/members/attempts/' || p_attempt::text, 'success', p_correlation);
        RETURN 'fenced';
    END IF;

    IF p_operation = 'leave' THEN
        result := control.leave_building_membership(p_building, p_actor, p_mfa, p_subject, p_correlation);
    ELSIF p_operation = 'role' AND NOT EXISTS (SELECT 1 FROM control.building_member
        WHERE building_id = p_building AND user_account_id = p_user) THEN
        result := 'member_not_found';
    ELSE
        result := control.change_building_membership(p_building, p_user,
            CASE WHEN p_operation = 'role' THEN p_role ELSE NULL END, p_actor, p_subject, p_correlation);
    END IF;
    IF result IS NULL OR result NOT IN ('changed', 'unchanged', 'member_not_found', 'last_owner') THEN
        RAISE EXCEPTION 'Invalid membership operation result';
    END IF;
    INSERT INTO control.building_membership_attempt (attempt_id, building_id, actor_user_id, operation, requires_mfa, status)
    VALUES (p_attempt, p_building, p_actor, stored_operation, mfa_required, 'completed');
    RETURN result;
END $$;

REVOKE ALL ON control.building_membership_attempt FROM PUBLIC, control_app;
REVOKE ALL ON FUNCTION control.execute_building_membership_attempt(uuid, uuid, uuid, text, uuid, text, boolean, text, text)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control.execute_building_membership_attempt(uuid, uuid, uuid, text, uuid, text, boolean, text, text)
    TO control_app;
