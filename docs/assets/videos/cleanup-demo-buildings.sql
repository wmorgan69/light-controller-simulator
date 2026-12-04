\set ON_ERROR_STOP on

-- Isolated recording database only. Stop its Building Control and instrumentation APIs first, then
-- supply the exact IDs returned by the runner and their matching name suffix.
-- Restart both APIs after cleanup to discard their in-memory building registries.
BEGIN;
LOCK TABLE control.building IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE recording_cleanup_ids (id uuid PRIMARY KEY) ON COMMIT DROP;
INSERT INTO recording_cleanup_ids (id)
SELECT unnest(string_to_array(:'building_ids', ','))::uuid;
CREATE TEMP TABLE recording_cleanup_options (name_suffix text NOT NULL CHECK (length(trim(name_suffix)) > 0)) ON COMMIT DROP;
INSERT INTO recording_cleanup_options (name_suffix) VALUES (:'name_suffix');

DO $cleanup$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database()
          AND application_name LIKE 'building-control-lease-%'
    ) THEN
        RAISE EXCEPTION 'Stop the isolated recording Building Control API before cleanup; runtime leases are still active.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM recording_cleanup_ids) THEN
        RAISE EXCEPTION 'No explicit demo building IDs were supplied.';
    END IF;
    IF EXISTS (
        SELECT 1 FROM recording_cleanup_ids target
        LEFT JOIN control.building building ON building.id = target.id
        CROSS JOIN recording_cleanup_options options
        WHERE building.id IS NULL OR building.name NOT IN (
            'Studio ' || options.name_suffix,
            'Community Centre ' || options.name_suffix,
            'Warehouse ' || options.name_suffix
        )
    ) THEN
        RAISE EXCEPTION 'Every supplied ID must exist and match this recording run''s exact demo name suffix.';
    END IF;
END
$cleanup$;

SELECT building.id, building.name
FROM control.building building JOIN recording_cleanup_ids target ON target.id = building.id;
DELETE FROM control.account_provisioning_request WHERE building_invitation_id IN (
    SELECT id FROM control.building_invitation WHERE building_id IN (SELECT id FROM recording_cleanup_ids)
);
DELETE FROM control.building_invitation_attempt WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.building_membership_attempt WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.building_invitation WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.building_member WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.retired_design_entity_id WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.controller_mqtt_retained_cleanup WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.building_design WHERE building_id IN (SELECT id FROM recording_cleanup_ids);
DELETE FROM control.building WHERE id IN (SELECT id FROM recording_cleanup_ids)
RETURNING id, name;
COMMIT;
