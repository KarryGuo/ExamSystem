/** 清空业务数据（仅开发/演示环境使用） */
import { pool, closePool } from '../db.js';
import { runMigrations } from './migrate.js';

const TABLES = [
  'idempotency_keys',
  'jobs',
  'notifications',
  'deletion_jobs',
  'audit_logs',
  'system_configs',
  'retention_policies',
  'review_samples',
  'review_sample_batches',
  'exports',
  'objections',
  'exam_results',
  'ai_invocations',
  'ai_prompt_templates',
  'grading_history',
  'question_scores',
  'grading_tasks',
  'attempt_behavior_counters',
  'behavior_events',
  'attempt_extensions',
  'submissions',
  'answers',
  'attempts',
  'login_attempts',
  'student_consents',
  'exam_alerts',
  'exam_rosters',
  'exam_classes',
  'exam_policies',
  'exams',
  'parse_jobs',
  'files',
  'rubrics',
  'questions',
  'paper_versions',
  'papers',
  'sessions',
  'class_teachers',
  'users',
  'classes',
  'grades',
  'schools',
];

async function main() {
  await runMigrations();
  await pool.query(`TRUNCATE ${TABLES.join(', ')} CASCADE`);
  console.log('已清空演示数据（保留表结构与迁移记录）');
  await closePool();
}

main().catch(async (err) => {
  console.error('清空失败', err);
  await closePool();
  process.exit(1);
});
