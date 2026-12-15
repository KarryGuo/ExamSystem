-- =====================================================================
-- 在线考试系统 · 首版 schema（PostgreSQL 16+）
-- 约定：uuid 主键、timestamptz、jsonb、numeric(6,2)；不使用物理删除业务对象
-- =====================================================================

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schools (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  code text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active',
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS grades (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL REFERENCES schools(id),
  name text NOT NULL,
  sort_no int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, name)
);

CREATE TABLE IF NOT EXISTS classes (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL REFERENCES schools(id),
  grade_id uuid NOT NULL REFERENCES grades(id),
  name text NOT NULL,
  code text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, code)
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL REFERENCES schools(id),
  role text NOT NULL CHECK (role IN ('student','teacher','school_admin','super_admin')),
  name text NOT NULL,
  login_name text,
  password_hash text,
  ticket_no text,
  name_normalized text,
  class_id uuid REFERENCES classes(id),
  status text NOT NULL DEFAULT 'active',
  must_change_password boolean NOT NULL DEFAULT false,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_login ON users(school_id, login_name) WHERE login_name IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_ticket ON users(school_id, ticket_no) WHERE ticket_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_class ON users(school_id, class_id);

CREATE TABLE IF NOT EXISTS class_teachers (
  id uuid PRIMARY KEY,
  class_id uuid NOT NULL REFERENCES classes(id),
  teacher_id uuid NOT NULL REFERENCES users(id),
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_class_teacher_active ON class_teachers(class_id, teacher_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL,
  kind text NOT NULL,
  storage_key text NOT NULL,
  filename text NOT NULL,
  mime text NOT NULL,
  size bigint NOT NULL,
  sha256 text NOT NULL,
  uploaded_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (sha256)
);

CREATE TABLE IF NOT EXISTS papers (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  title text NOT NULL,
  subject text NOT NULL,
  full_score numeric(6,2) NOT NULL DEFAULT 100,
  mode text NOT NULL DEFAULT 'full_paper',
  status text NOT NULL DEFAULT 'draft',
  draft jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_version_id uuid,
  version int NOT NULL DEFAULT 0,
  source_file_id uuid REFERENCES files(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_papers_owner ON papers(school_id, owner_id);

CREATE TABLE IF NOT EXISTS paper_versions (
  id uuid PRIMARY KEY,
  paper_id uuid NOT NULL REFERENCES papers(id),
  version_no int NOT NULL,
  status text NOT NULL DEFAULT 'ready',
  full_score numeric(6,2) NOT NULL,
  question_count int NOT NULL,
  content_hash text NOT NULL,
  source_file_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  UNIQUE (paper_id, version_no)
);

CREATE TABLE IF NOT EXISTS questions (
  id uuid PRIMARY KEY,
  paper_version_id uuid NOT NULL REFERENCES paper_versions(id),
  no int NOT NULL,
  type text NOT NULL,
  stem text NOT NULL,
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  answer jsonb,
  score numeric(6,2) NOT NULL,
  analysis text,
  scoring_mode text NOT NULL DEFAULT 'auto',
  allow_partial boolean NOT NULL DEFAULT false,
  fill_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  bank_question_id uuid,
  knowledge_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  difficulty int,
  variant_group text,
  source text NOT NULL DEFAULT 'upload',
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (paper_version_id, no)
);
CREATE INDEX IF NOT EXISTS idx_questions_version ON questions(paper_version_id, type);

CREATE TABLE IF NOT EXISTS rubrics (
  id uuid PRIMARY KEY,
  question_id uuid NOT NULL REFERENCES questions(id),
  seq int NOT NULL,
  description text NOT NULL,
  score numeric(6,2) NOT NULL,
  UNIQUE (question_id, seq)
);

CREATE TABLE IF NOT EXISTS parse_jobs (
  id uuid PRIMARY KEY,
  paper_id uuid NOT NULL,
  file_id uuid,
  status text NOT NULL DEFAULT 'queued',
  progress int NOT NULL DEFAULT 0,
  steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_code text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exams (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL,
  paper_version_id uuid NOT NULL REFERENCES paper_versions(id),
  title text NOT NULL,
  subject text NOT NULL,
  created_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  duration_min int NOT NULL,
  late_entry_min int NOT NULL DEFAULT 30,
  access_code_hash text,
  access_code_enc text,
  result_visibility jsonb NOT NULL DEFAULT '{"showQuestionScores":false,"showCorrectAnswers":false,"showAnalysis":false}'::jsonb,
  auth_confirmed_by uuid,
  auth_confirmed_at timestamptz,
  content_hash text,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  voided_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_exams_status_start ON exams(school_id, status, start_at);
CREATE INDEX IF NOT EXISTS idx_exams_paper_version ON exams(paper_version_id);

CREATE TABLE IF NOT EXISTS exam_policies (
  exam_id uuid PRIMARY KEY REFERENCES exams(id),
  auto_submit boolean NOT NULL DEFAULT false,
  switch_threshold int NOT NULL DEFAULT 3 CHECK (switch_threshold BETWEEN 2 AND 5),
  diff_threshold numeric(5,4) NOT NULL DEFAULT 0.2 CHECK (diff_threshold BETWEEN 0.1 AND 0.3),
  admin_sample_ratio numeric(5,4) NOT NULL DEFAULT 0.1 CHECK (admin_sample_ratio BETWEEN 0 AND 0.5),
  late_entry_min int NOT NULL DEFAULT 30,
  autosave_interval_sec int NOT NULL DEFAULT 20,
  fullscreen_required boolean NOT NULL DEFAULT false,
  allow_mobile boolean NOT NULL DEFAULT true,
  late_entry_time_policy text NOT NULL DEFAULT 'common_end',
  extra jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS exam_classes (
  exam_id uuid NOT NULL REFERENCES exams(id),
  class_id uuid NOT NULL,
  PRIMARY KEY (exam_id, class_id)
);

CREATE TABLE IF NOT EXISTS exam_rosters (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL REFERENCES exams(id),
  student_id uuid NOT NULL,
  class_id uuid NOT NULL,
  name text NOT NULL,
  name_normalized text NOT NULL,
  ticket_no text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (exam_id, student_id),
  UNIQUE (exam_id, ticket_no)
);
CREATE INDEX IF NOT EXISTS idx_rosters_lookup ON exam_rosters(exam_id, name_normalized, ticket_no);

CREATE TABLE IF NOT EXISTS student_consents (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  roster_id uuid NOT NULL,
  notice_version text NOT NULL,
  ai_notice_version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  ip text,
  user_agent text,
  UNIQUE (exam_id, roster_id, notice_version, ai_notice_version)
);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  client_id text,
  exam_id uuid,
  attempt_id uuid,
  scope text NOT NULL,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_student_active
  ON sessions(exam_id, subject_id) WHERE scope = 'student_exam' AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_client ON sessions(exam_id, subject_id, client_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  id uuid PRIMARY KEY,
  school_id uuid,
  exam_id uuid,
  ticket_no text,
  ip text,
  success boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ticket ON login_attempts(exam_id, ticket_no, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts(ip, created_at DESC);

CREATE TABLE IF NOT EXISTS attempts (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL REFERENCES exams(id),
  roster_id uuid NOT NULL REFERENCES exam_rosters(id),
  student_id uuid NOT NULL,
  paper_version_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'in_progress',
  started_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  extended_seconds int NOT NULL DEFAULT 0,
  submitted_at timestamptz,
  submit_type text,
  last_saved_at timestamptz,
  revision int NOT NULL DEFAULT 0,
  switch_count int NOT NULL DEFAULT 0,
  total_score numeric(6,2),
  objective_score numeric(6,2),
  subjective_score numeric(6,2),
  grade_status text NOT NULL DEFAULT 'not_started',
  published_at timestamptz,
  device_label text,
  ip text,
  user_agent text,
  purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (exam_id, roster_id)
);
CREATE INDEX IF NOT EXISTS idx_attempts_deadline ON attempts(status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_attempts_exam_grade ON attempts(exam_id, grade_status);
CREATE INDEX IF NOT EXISTS idx_attempts_purged ON attempts(purged_at);

CREATE TABLE IF NOT EXISTS answers (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES attempts(id),
  question_id uuid NOT NULL,
  value jsonb,
  revision int NOT NULL DEFAULT 0,
  client_seq bigint NOT NULL DEFAULT 0,
  client_updated_at timestamptz,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  client_mutation_id text,
  save_source text NOT NULL DEFAULT 'online',
  flagged boolean NOT NULL DEFAULT false,
  UNIQUE (attempt_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_answers_attempt ON answers(attempt_id);

CREATE TABLE IF NOT EXISTS submissions (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL UNIQUE REFERENCES attempts(id),
  exam_id uuid NOT NULL,
  student_id uuid NOT NULL,
  client_submission_id text NOT NULL UNIQUE,
  submit_type text NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  answers_snapshot jsonb NOT NULL,
  content_hash text NOT NULL,
  request_id text,
  ip text,
  purged_at timestamptz
);

CREATE TABLE IF NOT EXISTS attempt_extensions (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES attempts(id),
  minutes int NOT NULL,
  reason text NOT NULL,
  operator_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_extensions_attempt ON attempt_extensions(attempt_id, created_at);

CREATE TABLE IF NOT EXISTS behavior_events (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  student_id uuid NOT NULL,
  type text NOT NULL,
  client_event_id text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  duration_ms int NOT NULL DEFAULT 0,
  client_reported_at timestamptz,
  server_received_at timestamptz NOT NULL DEFAULT now(),
  ip text,
  user_agent text,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (attempt_id, client_event_id)
);
CREATE INDEX IF NOT EXISTS idx_behavior_exam ON behavior_events(exam_id, server_received_at DESC);
CREATE INDEX IF NOT EXISTS idx_behavior_attempt ON behavior_events(attempt_id, server_received_at DESC);

CREATE TABLE IF NOT EXISTS attempt_behavior_counters (
  attempt_id uuid PRIMARY KEY REFERENCES attempts(id),
  hidden_count int NOT NULL DEFAULT 0,
  last_event_at timestamptz,
  alert_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exam_alerts (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  attempt_id uuid,
  type text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  handled_by uuid,
  handled_at timestamptz,
  note text
);
CREATE INDEX IF NOT EXISTS idx_alerts_exam ON exam_alerts(exam_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS grading_tasks (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  question_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  ai_status text NOT NULL DEFAULT 'pending',
  suspected_injection boolean NOT NULL DEFAULT false,
  assignee_id uuid,
  priority int NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_exam_status ON grading_tasks(exam_id, status, question_id);

CREATE TABLE IF NOT EXISTS question_scores (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL,
  question_id uuid NOT NULL,
  max_score numeric(6,2) NOT NULL,
  objective_score numeric(6,2),
  ai_suggested_score numeric(6,2),
  ai_confidence numeric(5,4),
  ai_hit_rubric_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  teacher_score numeric(6,2),
  final_score numeric(6,2),
  confirmed_by uuid,
  confirmed_at timestamptz,
  diff_flag boolean NOT NULL DEFAULT false,
  diff_ratio numeric(6,4),
  diff_review_status text NOT NULL DEFAULT 'none',
  diff_reviewed_by uuid,
  diff_reviewed_at timestamptz,
  scoring_rule_version text NOT NULL DEFAULT 'scoring@1.0.0',
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_scores_attempt ON question_scores(attempt_id);
CREATE INDEX IF NOT EXISTS idx_scores_diff ON question_scores(diff_review_status);

CREATE TABLE IF NOT EXISTS grading_history (
  id uuid PRIMARY KEY,
  question_score_id uuid,
  attempt_id uuid NOT NULL,
  question_id uuid NOT NULL,
  actor_id uuid,
  actor_role text,
  action text NOT NULL,
  old_score numeric(6,2),
  new_score numeric(6,2),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_grading_history ON grading_history(attempt_id, question_id, created_at);

CREATE TABLE IF NOT EXISTS ai_prompt_templates (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  version text NOT NULL,
  content text NOT NULL,
  hash text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE TABLE IF NOT EXISTS ai_invocations (
  id uuid PRIMARY KEY,
  grading_task_id uuid NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  model_version text NOT NULL,
  prompt_template_id uuid,
  prompt_hash text NOT NULL,
  input_digest text NOT NULL,
  input_excerpt text,
  raw_output text,
  parsed_output jsonb,
  flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider_request_id text,
  data_policy_version text NOT NULL,
  cost_micros int NOT NULL DEFAULT 0,
  latency_ms int NOT NULL DEFAULT 0,
  token_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_invocations_task ON ai_invocations(grading_task_id);
CREATE INDEX IF NOT EXISTS idx_ai_invocations_provider ON ai_invocations(provider, created_at DESC);

CREATE TABLE IF NOT EXISTS review_sample_batches (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  ratio numeric(5,4) NOT NULL,
  sample_size int NOT NULL,
  drawn_by uuid NOT NULL,
  drawn_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'drawn',
  note text
);
CREATE INDEX IF NOT EXISTS idx_sample_batches_exam ON review_sample_batches(exam_id, drawn_at DESC);

CREATE TABLE IF NOT EXISTS review_samples (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  question_id uuid NOT NULL,
  batch_id uuid NOT NULL REFERENCES review_sample_batches(id),
  sample_round int NOT NULL DEFAULT 1,
  reviewer_id uuid,
  status text NOT NULL DEFAULT 'pending',
  original_score numeric(6,2),
  reviewed_score numeric(6,2),
  diff_ratio numeric(6,4),
  conclusion text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (attempt_id, question_id, sample_round)
);
CREATE INDEX IF NOT EXISTS idx_samples_exam ON review_samples(exam_id, status);
CREATE INDEX IF NOT EXISTS idx_samples_batch ON review_samples(batch_id);

CREATE TABLE IF NOT EXISTS exam_results (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  student_id uuid NOT NULL,
  total_score numeric(6,2) NOT NULL,
  objective_score numeric(6,2) NOT NULL DEFAULT 0,
  subjective_score numeric(6,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'published',
  version int NOT NULL DEFAULT 1,
  published_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid,
  superseded_by uuid,
  purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, version)
);
CREATE INDEX IF NOT EXISTS idx_results_exam ON exam_results(exam_id, status);
CREATE INDEX IF NOT EXISTS idx_results_purged ON exam_results(purged_at);

CREATE TABLE IF NOT EXISTS objections (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  question_id uuid NOT NULL,
  student_id uuid NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'submitted',
  conclusion text,
  handled_by uuid,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_objections_exam ON objections(exam_id, status);

CREATE TABLE IF NOT EXISTS exports (
  id uuid PRIMARY KEY,
  exam_id uuid NOT NULL,
  type text NOT NULL,
  scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued',
  file_id uuid,
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  error_code text
);
CREATE INDEX IF NOT EXISTS idx_exports_exam ON exports(exam_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  type text NOT NULL,
  title text NOT NULL,
  body text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS retention_policies (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL,
  data_type text NOT NULL,
  retention_months int,
  auto_delete boolean NOT NULL DEFAULT false,
  archive_required boolean NOT NULL DEFAULT false,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, data_type)
);

CREATE TABLE IF NOT EXISTS deletion_jobs (
  id uuid PRIMARY KEY,
  data_type text NOT NULL,
  cutoff_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'dry_run',
  deleted_count int NOT NULL DEFAULT 0,
  archive_export_id uuid,
  started_at timestamptz,
  finished_at timestamptz,
  error text,
  operator_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS system_configs (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id uuid PRIMARY KEY,
  school_id uuid NOT NULL,
  actor_id uuid,
  actor_role text,
  action text NOT NULL,
  object_type text,
  object_id text,
  exam_id uuid,
  ip text,
  user_agent text,
  request_id text,
  result text NOT NULL DEFAULT 'ok',
  before jsonb,
  after jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  hash_prev text,
  hash_self text
);
CREATE INDEX IF NOT EXISTS idx_audit_school ON audit_logs(school_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_exam ON audit_logs(exam_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key text NOT NULL,
  scope text NOT NULL,
  request_hash text NOT NULL,
  response jsonb,
  status text NOT NULL DEFAULT 'in_progress',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (scope, key)
);

-- 任务队列：DB 即事实，Worker 只是消费者；Redis 故障不影响任务存在
CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued',
  attempts int NOT NULL DEFAULT 0,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  error text
);
CREATE INDEX IF NOT EXISTS idx_jobs_pick ON jobs(status, run_at);

-- =====================================================================
-- 不可变约束：审计日志、评分历史、已锁定试卷、提交快照
-- 保留任务清理时通过事务内 set_config('exam.allow_purge','on',true) 放行
-- =====================================================================
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  IF current_setting('exam.allow_purge', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'append-only table: % cannot be modified', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_immutable ON audit_logs;
CREATE TRIGGER trg_audit_immutable BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

DROP TRIGGER IF EXISTS trg_grading_history_immutable ON grading_history;
CREATE TRIGGER trg_grading_history_immutable BEFORE UPDATE OR DELETE ON grading_history
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE OR REPLACE FUNCTION allow_purge_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('exam.allow_purge', true) = 'on' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'immutable record: % cannot be modified', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_submissions_immutable ON submissions;
CREATE TRIGGER trg_submissions_immutable BEFORE UPDATE OR DELETE ON submissions
  FOR EACH ROW EXECUTE FUNCTION allow_purge_only();

CREATE OR REPLACE FUNCTION forbid_locked_question_change() RETURNS trigger AS $$
DECLARE
  v_status text;
BEGIN
  IF current_setting('exam.allow_purge', true) = 'on' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  SELECT pv.status INTO v_status
    FROM paper_versions pv
   WHERE pv.id = COALESCE(NEW.paper_version_id, OLD.paper_version_id);
  IF v_status IN ('locked','ready') THEN
    RAISE EXCEPTION 'paper version is immutable';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_questions_immutable ON questions;
CREATE TRIGGER trg_questions_immutable BEFORE UPDATE OR DELETE ON questions
  FOR EACH ROW EXECUTE FUNCTION forbid_locked_question_change();
