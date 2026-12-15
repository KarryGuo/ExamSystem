-- v0.7 / v1.4：迟到入场限制开关 + 独立补考场次
-- 迟到入场默认截止为开考后 15 分钟；开关按场次配置，默认开启。
-- 补考场次是独立考试，不共享 attempt，成绩单独发布。

ALTER TABLE exams RENAME COLUMN late_entry_min TO late_entry_limit_min;
ALTER TABLE exams ALTER COLUMN late_entry_limit_min SET DEFAULT 15;
ALTER TABLE exams ADD COLUMN late_entry_limit_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE exams ADD COLUMN exam_type text NOT NULL DEFAULT 'regular';
ALTER TABLE exams ADD COLUMN makeup_source_exam_id uuid REFERENCES exams(id);
ALTER TABLE exams ADD COLUMN makeup_round int;
CREATE UNIQUE INDEX uq_exams_makeup_round
  ON exams(makeup_source_exam_id, makeup_round) WHERE makeup_source_exam_id IS NOT NULL;
CREATE INDEX idx_exams_makeup_source ON exams(makeup_source_exam_id);

ALTER TABLE exam_policies RENAME COLUMN late_entry_min TO late_entry_limit_min;
ALTER TABLE exam_policies ALTER COLUMN late_entry_limit_min SET DEFAULT 15;
ALTER TABLE exam_policies ADD COLUMN late_entry_limit_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE exam_rosters ADD COLUMN late_absent_at timestamptz;
ALTER TABLE exam_rosters ADD COLUMN makeup_exam_id uuid REFERENCES exams(id);
ALTER TABLE exam_rosters ADD COLUMN makeup_reason text;
ALTER TABLE exam_rosters ADD COLUMN source_roster_id uuid REFERENCES exam_rosters(id);
CREATE INDEX idx_rosters_makeup ON exam_rosters(makeup_exam_id);
CREATE INDEX idx_rosters_makeup_source ON exam_rosters(source_roster_id);

ALTER TABLE attempts ADD COLUMN entry_type text NOT NULL DEFAULT 'regular';
ALTER TABLE attempts ADD COLUMN late_entry boolean NOT NULL DEFAULT false;
ALTER TABLE attempts ADD COLUMN late_entry_at timestamptz;
