-- A technology always has at least one component (ADR-0004, ADR-0009).
--
-- Checked at commit, so that a transaction can create the technology first and
-- link its components afterwards. Drizzle has no syntax for triggers.
CREATE FUNCTION check_technology_has_component() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  checked_id uuid;
  technology_name text;
BEGIN
  IF TG_TABLE_NAME = 'technologies' THEN
    checked_id := NEW.id;
  ELSE
    checked_id := OLD.technology_id;
  END IF;

  -- The lock makes transactions that each remove one of the last two components take turns.
  SELECT name INTO technology_name FROM technologies WHERE id = checked_id FOR NO KEY UPDATE;
  IF FOUND AND NOT EXISTS (SELECT 1 FROM components WHERE technology_id = checked_id) THEN
    RAISE EXCEPTION 'Technology "%" must have at least one component', technology_name
      USING ERRCODE = 'check_violation', CONSTRAINT = 'technology_requires_component';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER technology_requires_component AFTER INSERT ON technologies
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_technology_has_component();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER technology_keeps_component_on_unlink AFTER UPDATE OF technology_id ON components
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.technology_id IS NOT NULL AND OLD.technology_id IS DISTINCT FROM NEW.technology_id)
  EXECUTE FUNCTION check_technology_has_component();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER technology_keeps_component_on_delete AFTER DELETE ON components
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.technology_id IS NOT NULL)
  EXECUTE FUNCTION check_technology_has_component();
