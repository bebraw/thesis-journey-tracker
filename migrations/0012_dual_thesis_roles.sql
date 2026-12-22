-- A supervisor may also have an independent advisor assignment on the same thesis.
CREATE TABLE thesis_assignments_new (
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  assignment_role TEXT NOT NULL CHECK (assignment_role IN ('supervisor', 'advisor')),
  PRIMARY KEY (student_id, user_id, assignment_role)
);

INSERT INTO thesis_assignments_new (student_id, user_id, assignment_role)
SELECT student_id, user_id, assignment_role FROM thesis_assignments;

DROP TRIGGER trg_app_users_remove_disabled_advisor;
DROP TRIGGER trg_app_users_keep_thesis_supervisor;
DROP TABLE thesis_assignments;
ALTER TABLE thesis_assignments_new RENAME TO thesis_assignments;

CREATE UNIQUE INDEX idx_thesis_assignments_supervisor ON thesis_assignments (student_id)
  WHERE assignment_role = 'supervisor';
CREATE INDEX idx_thesis_assignments_user ON thesis_assignments (user_id, student_id);

CREATE TRIGGER trg_app_users_remove_disabled_advisor
AFTER UPDATE OF disabled_at ON app_users
WHEN OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL
BEGIN
  DELETE FROM thesis_assignments WHERE user_id = NEW.id AND assignment_role = 'advisor';
END;

CREATE TRIGGER trg_app_users_keep_thesis_supervisor
BEFORE UPDATE OF role, can_supervise, disabled_at ON app_users
WHEN (NEW.role <> 'editor' OR NEW.can_supervise = 0 OR NEW.disabled_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM thesis_assignments WHERE user_id = NEW.id AND assignment_role = 'supervisor')
BEGIN
  SELECT RAISE(ABORT, 'Transfer supervised theses before changing this account');
END;
