import type pg from 'pg';
import { createHash } from 'node:crypto';
import { one, q, Row } from '../db.js';
import { AppError, errors } from '../http/errors.js';
import { ERROR_CODES } from '@exam/shared';

export function toIso(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  return new Date(v).toISOString();
}

export function iso(v: Date | string): string {
  return new Date(v).toISOString();
}

export interface ExamRow extends Row {
  id: string;
  school_id: string;
  paper_version_id: string;
  title: string;
  subject: string;
  status: string;
  start_at: Date;
  end_at: Date;
  duration_min: number;
  late_entry_limit_min: number;
  late_entry_limit_enabled: boolean;
  exam_type: string;
  makeup_source_exam_id: string | null;
  makeup_round: number | null;
  access_code_hash: string | null;
  access_code_enc: string | null;
  result_visibility: { showQuestionScores: boolean; showCorrectAnswers: boolean; showAnalysis: boolean };
  content_hash: string | null;
  created_by: string;
}

export interface PolicyRow extends Row {
  exam_id: string;
  auto_submit: boolean;
  switch_threshold: number;
  diff_threshold: number;
  admin_sample_ratio: number;
  late_entry_limit_min: number;
  late_entry_limit_enabled: boolean;
  autosave_interval_sec: number;
  fullscreen_required: boolean;
  allow_mobile: boolean;
  late_entry_time_policy: string;
}

export async function getExam(examId: string, db?: pg.PoolClient): Promise<ExamRow> {
  const exam = await one<ExamRow>('SELECT * FROM exams WHERE id = $1', [examId], db as any);
  if (!exam) throw errors.notFound('考试不存在');
  return exam;
}

export async function getPolicy(examId: string, db?: pg.PoolClient): Promise<PolicyRow> {
  const policy = await one<PolicyRow>('SELECT * FROM exam_policies WHERE exam_id = $1', [examId], db as any);
  if (!policy) throw errors.notFound('考试策略不存在');
  return policy;
}

/** 迟到入场截止时间；关闭限制时返回 null（允许迟到但不补时） */
export function lateEntryCutoff(exam: ExamRow): Date | null {
  if (!exam.late_entry_limit_enabled) return null;
  return new Date(new Date(exam.start_at).getTime() + Number(exam.late_entry_limit_min) * 60_000);
}

/** 运行时状态：published 的考试按时间窗口推导 running/ended */
export function runtimeExamStatus(exam: ExamRow, now: Date): string {
  if (exam.status === 'voided') return 'voided';
  if (exam.status === 'draft') return 'draft';
  if (now.getTime() < new Date(exam.start_at).getTime()) return 'published';
  if (now.getTime() >= new Date(exam.end_at).getTime()) return 'ended';
  return 'running';
}

export interface QuestionRow extends Row {
  id: string;
  no: number;
  type: string;
  stem: string;
  options: Array<{ key: string; text: string }>;
  answer: unknown;
  score: number;
  analysis: string | null;
  allow_partial: boolean;
  fill_config: Record<string, unknown>;
}

export async function getQuestions(paperVersionId: string, db?: pg.PoolClient): Promise<QuestionRow[]> {
  return q<QuestionRow>(
    'SELECT * FROM questions WHERE paper_version_id = $1 ORDER BY no ASC',
    [paperVersionId],
    db as any,
  );
}

export async function getRubricsForQuestions(
  questionIds: string[],
  db?: pg.PoolClient,
): Promise<Map<string, Array<{ id: string; seq: number; description: string; score: number }>>> {
  const map = new Map<string, Array<{ id: string; seq: number; description: string; score: number }>>();
  if (questionIds.length === 0) return map;
  const rows = await q<Row>(
    'SELECT id, question_id, seq, description, score FROM rubrics WHERE question_id = ANY($1::uuid[]) ORDER BY seq ASC',
    [questionIds],
    db as any,
  );
  for (const r of rows) {
    if (!map.has(r.question_id)) map.set(r.question_id, []);
    map.get(r.question_id)!.push({ id: r.id, seq: r.seq, description: r.description, score: r.score });
  }
  return map;
}

/** 学生端题目投影：绝不包含 answer/analysis/rubric */
export function publicQuestion(qRow: QuestionRow, rubricsCount: number) {
  const blanks = Array.isArray(qRow.answer) ? qRow.answer.length : qRow.type === 'fill' ? 1 : 0;
  return {
    id: qRow.id,
    no: qRow.no,
    type: qRow.type,
    stem: qRow.stem,
    options: Array.isArray(qRow.options) ? qRow.options : [],
    score: qRow.score,
    blanks,
    hasRubrics: rubricsCount > 0,
  };
}

export function contentHash(value: unknown): string {
  const canonical = (v: unknown): string => {
    if (v === null || v === undefined) return 'null';
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      return `{${Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
        .join(',')}}`;
    }
    return JSON.stringify(v);
  };
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}

/** 依据 question_scores 重算 attempt 汇总分；仅统计已确认/自动判分的 final_score */
export async function recomputeAttemptTotals(client: pg.PoolClient, attemptId: string): Promise<void> {
  const rows = await q<{ score: number | null; type: string }>(
    `SELECT qs.final_score AS score, q.type
       FROM question_scores qs
       JOIN attempts a ON a.id = qs.attempt_id
       JOIN questions q ON q.id = qs.question_id
      WHERE qs.attempt_id = $1`,
    [attemptId],
    client,
  );
  let objective = 0;
  let subjective = 0;
  for (const r of rows) {
    if (r.score === null || r.score === undefined) continue;
    if (r.type === 'single' || r.type === 'multiple' || r.type === 'judge' || r.type === 'fill') {
      objective += Number(r.score);
    } else {
      subjective += Number(r.score);
    }
  }
  const total = Math.round((objective + subjective) * 100) / 100;
  await client.query(
    'UPDATE attempts SET objective_score = $2, subjective_score = $3, total_score = $4 WHERE id = $1',
    [attemptId, Math.round(objective * 100) / 100, Math.round(subjective * 100) / 100, total],
  );
}

export async function assertExamOwner(actorId: string, role: string, exam: ExamRow): Promise<void> {
  if (role === 'school_admin' || role === 'super_admin') return;
  if (exam.created_by === actorId) return;
  // 被授权班级的教师可访问
  const granted = await one(
    `SELECT 1 FROM exam_classes ec
      JOIN class_teachers ct ON ct.class_id = ec.class_id
      WHERE ec.exam_id = $1 AND ct.teacher_id = $2 AND ct.revoked_at IS NULL LIMIT 1`,
    [exam.id, actorId],
  );
  if (!granted) throw errors.forbidden('无权访问该考试');
}

export async function assertTeacherOwnsPaper(actorId: string, role: string, paperId: string): Promise<void> {
  if (role === 'school_admin' || role === 'super_admin') return;
  const paper = await one<{ owner_id: string }>('SELECT owner_id FROM papers WHERE id = $1', [paperId]);
  if (!paper) throw errors.notFound('试卷不存在');
  if (paper.owner_id !== actorId) throw errors.forbidden('无权访问该试卷');
}

/** 名单/答卷查询辅助 */
export async function getRosterByTicket(examId: string, ticketNo: string, db?: pg.PoolClient) {
  return one<Row>('SELECT * FROM exam_rosters WHERE exam_id = $1 AND ticket_no = $2', [examId, ticketNo], db as any);
}

export function attemptStatusLabel(status: string): string {
  const map: Record<string, string> = {
    in_progress: '作答中',
    submitted: '已交卷',
    auto_submitted: '超时交卷',
    forced_submitted: '教师强制',
    voided: '已作废',
  };
  return map[status] ?? status;
}

/** 异议期：默认 3 个工作日（不含周末） */
export function objectionDeadline(publishedAt: Date): Date {
  const d = new Date(publishedAt);
  let added = 0;
  while (added < 3) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return d;
}

export function isWithinObjectionWindow(publishedAt: Date, now = new Date()): boolean {
  return now.getTime() <= objectionDeadline(publishedAt).getTime();
}

export function appError(code: string, status: number, message: string, details?: Record<string, unknown>) {
  return new AppError(code, status, message, details);
}

export { ERROR_CODES };
