INSERT INTO students (
  name,
  email,
  degree_type,
  thesis_topic,
  start_date,
  current_phase,
  next_meeting_at
)
SELECT
  'Mia Koskinen',
  'mia.koskinen@example.edu',
  'msc',
  'Machine learning support for thesis supervision planning',
  '2026-01-10',
  'researching',
  '2026-03-29T10:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM students WHERE name = 'Mia Koskinen');

INSERT INTO students (
  name,
  email,
  degree_type,
  thesis_topic,
  start_date,
  current_phase,
  next_meeting_at
)
SELECT
  'Noah Virtanen',
  'noah.virtanen@example.edu',
  'msc',
  'Collaborative drafting workflows for academic writing',
  '2025-12-01',
  'editing',
  NULL
WHERE NOT EXISTS (SELECT 1 FROM students WHERE name = 'Noah Virtanen');

INSERT INTO students (
  name,
  email,
  degree_type,
  thesis_topic,
  start_date,
  current_phase,
  next_meeting_at
)
SELECT
  'Aino Lehtinen',
  'aino.lehtinen@example.edu',
  'dsc',
  'Automated quality checks for dissertation manuscripts',
  '2025-11-15',
  'editing',
  '2026-03-24T12:30:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM students WHERE name = 'Aino Lehtinen');

INSERT INTO meeting_logs (student_id, happened_at, discussed, agreed_plan, next_step_deadline)
SELECT
  s.id,
  '2026-03-10T09:00:00.000Z',
  'Defined thesis scope and final research questions for chapter 1.',
  'Collect five core papers and finish updated research plan draft.',
  '2026-03-20'
FROM students s
WHERE s.name = 'Mia Koskinen'
  AND NOT EXISTS (
    SELECT 1 FROM meeting_logs ml
    WHERE ml.student_id = s.id
      AND ml.happened_at = '2026-03-10T09:00:00.000Z'
  );

INSERT INTO meeting_logs (student_id, happened_at, discussed, agreed_plan, next_step_deadline)
SELECT
  s.id,
  '2026-03-12T14:00:00.000Z',
  'Reviewed structure of full draft and identified weak discussion section.',
  'Rewrite discussion subsection and align claims with cited evidence.',
  '2026-03-26'
FROM students s
WHERE s.name = 'Noah Virtanen'
  AND NOT EXISTS (
    SELECT 1 FROM meeting_logs ml
    WHERE ml.student_id = s.id
      AND ml.happened_at = '2026-03-12T14:00:00.000Z'
  );

INSERT INTO meeting_logs (student_id, happened_at, discussed, agreed_plan, next_step_deadline)
SELECT
  s.id,
  '2026-03-14T08:30:00.000Z',
  'Editing pass on methods/results transition and formatting issues.',
  'Deliver submission-ready version to supervisor for final checks.',
  '2026-03-28'
FROM students s
WHERE s.name = 'Aino Lehtinen'
  AND NOT EXISTS (
    SELECT 1 FROM meeting_logs ml
    WHERE ml.student_id = s.id
      AND ml.happened_at = '2026-03-14T08:30:00.000Z'
  );

INSERT INTO app_users (name, password_hash, role)
SELECT
  'Advisor',
  'pbkdf2_sha256$100000$YWR2aXNvci1lMmUtMDAwMQ==$CFq+NshZkR1AVBKWUZiHQzLptVqPQthhqWmG1EfxeNw=',
  'editor'
WHERE NOT EXISTS (SELECT 1 FROM app_users WHERE name = 'Advisor');

INSERT INTO app_users (name, password_hash, role)
SELECT
  'Professor',
  'pbkdf2_sha256$100000$cHJvZmVzc29yLWUyZTAwMQ==$HiWjxNsL9+QoVlHxGZbyf65UDhOc8iSL/pw//bB4S2Y=',
  'readonly'
WHERE NOT EXISTS (SELECT 1 FROM app_users WHERE name = 'Professor');

UPDATE app_users SET is_admin = 1, can_supervise = 1 WHERE name = 'Advisor';

INSERT INTO thesis_assignments (student_id, user_id, assignment_role)
SELECT s.id, u.id, CASE WHEN u.name = 'Advisor' THEN 'supervisor' ELSE 'advisor' END
FROM students s CROSS JOIN app_users u
WHERE u.name IN ('Advisor', 'Professor')
ON CONFLICT(student_id, user_id, assignment_role) DO NOTHING;
