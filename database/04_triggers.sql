--  File 4 of 4:  TRIGGERS
--
--  A trigger is code that PostgreSQL runs automatically when a row is inserted, updated or deleted.
--  Triggers here keep data clean and keep counters correct, no matter which program writes the data.
--
--  In PostgreSQL a trigger has TWO parts:
--    1. a trigger FUNCTION (the code, written in PL/pgSQL, returns "trigger")
--    2. a CREATE TRIGGER statement that says when to run it
--
--  Not used on the big "sales" table on purpose: a row-level trigger runs once per row, and a file can have
--  hundreds of thousands of rows. Rules for sales are enforced by constraints and by the analysis code.

-- 1. Emails are always stored trimmed and in lower case, so "Asha@Mail.com" and "asha@mail.com" are one person.
CREATE OR REPLACE FUNCTION trg_fn_users_before_insert() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  NEW.email := LOWER(TRIM(NEW.email));
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_users_before_insert ON users;
CREATE TRIGGER trg_users_before_insert BEFORE INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION trg_fn_users_before_insert();

-- 2. A dataset without a name gets the file name.
CREATE OR REPLACE FUNCTION trg_fn_datasets_before_insert() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name IS NULL OR TRIM(NEW.name) = '' THEN
    NEW.name := LEFT(NEW.original_filename, 150);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_datasets_before_insert ON datasets;
CREATE TRIGGER trg_datasets_before_insert BEFORE INSERT ON datasets
  FOR EACH ROW EXECUTE FUNCTION trg_fn_datasets_before_insert();

-- 3. Keep datasets.run_count correct when analyses are saved or removed.
CREATE OR REPLACE FUNCTION trg_fn_runs_after_insert() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE datasets SET run_count = run_count + 1 WHERE dataset_id = NEW.dataset_id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_runs_after_insert ON analysis_runs;
CREATE TRIGGER trg_runs_after_insert AFTER INSERT ON analysis_runs
  FOR EACH ROW EXECUTE FUNCTION trg_fn_runs_after_insert();

CREATE OR REPLACE FUNCTION trg_fn_runs_after_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE datasets SET run_count = GREATEST(run_count - 1, 0) WHERE dataset_id = OLD.dataset_id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_runs_after_delete ON analysis_runs;
CREATE TRIGGER trg_runs_after_delete AFTER DELETE ON analysis_runs
  FOR EACH ROW EXECUTE FUNCTION trg_fn_runs_after_delete();

-- 4. Audit trail: remember every dataset that was deleted, who owned it and how big it was.
CREATE OR REPLACE FUNCTION trg_fn_datasets_after_delete() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO deleted_datasets_log (dataset_id, user_id, name, rows_analyzed)
  VALUES (OLD.dataset_id, OLD.user_id, OLD.name, OLD.rows_analyzed);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_datasets_after_delete ON datasets;
CREATE TRIGGER trg_datasets_after_delete AFTER DELETE ON datasets
  FOR EACH ROW EXECUTE FUNCTION trg_fn_datasets_after_delete();
