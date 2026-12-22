-- Editing rights can change without transferring the supervisor's theses.
DROP TRIGGER trg_app_users_keep_thesis_supervisor;
CREATE TRIGGER trg_app_users_keep_thesis_supervisor
BEFORE UPDATE OF can_supervise, disabled_at ON app_users
WHEN (NEW.can_supervise = 0 OR NEW.disabled_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM thesis_assignments WHERE user_id = NEW.id AND assignment_role = 'supervisor')
BEGIN
  SELECT RAISE(ABORT, 'Transfer supervised theses before changing this account');
END;
