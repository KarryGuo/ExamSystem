import type pg from 'pg';
import {
  canSubmit,
  computeWindowState,
  computeWindowSpec,
  mergeDecision,
  clampClientTime,
  scoreQuestion,
  SCORING_RULE_VERSION,
  isSubmittedStatus,
  type AnswerMutation,
} from '@exam/shared';
import { dbNow, insert, one, q, tx, update, uuidv7, Row } from '../db.js';
import { AppError, errors } from '../http/errors.js';
import { publish, SSE_CHANNEL } from '../sse.js';
import { auditInTx } from '../audit.js';
import {
  ExamRow,
  PolicyRow,
  QuestionRow,
  contentHash,
  getExam,
  getPolicy,
  getQuestions,
  getRubricsForQuestions,
  iso,
  lateEntryCutoff,
  publicQuestion,
  recomputeAttemptTotals,
  toIso,
} from './common.js';

export interface AttemptRow extends Row {
  id: string;
  exam_id: string;
  roster_id: string;
  student_id: string;
  paper_version_id: string;
  status: string;
  started_at: Date;
  deadline_at: Date;
  extended_seconds: number;
  submitted_at: Date | null;
  submit_type: string | null;
  revision: number;
  switch_count: number;
  total_score: number | null;
  grade_status: string;
}

export async function getAttempt(attemptId: string, db?: pg.PoolClient): Promise<AttemptRow> {
  const row = await one<AttemptRow>('SELECT * FROM attempts WHERE id = $1', [attemptId], db as any);
  if (!row) throw errors.notFound('答卷不存在');
  return row;
}

export async function getRoster(rosterId: string, db?: pg.PoolClient) {
  const row = await one<Row>('SELECT * FROM exam_rosters WHERE id = $1', [rosterId], db as any);
  if (!row) throw errors.notFound('考生名单不存在');
  return row;
}

export interface AttemptWindows {
  submitLockedUntil: string;
  submitAllowedUntil: string;
  stayRequiredFrom: string;
  forceSubmitAt: string;
  scaled: boolean;
}

export function windowsOf(attempt: AttemptRow, exam: ExamRow): AttemptWindows {
  const spec = computeWindowSpec(exam.duration_min);
  // 交卷窗口始终按场次开考时间计算：迟到入场不补时，入场即处于可交卷段
  const started = new Date(exam.start_at).getTime();
  const deadline = new Date(attempt.deadline_at).getTime();
  const at = (offsetSecDiff: number) => new Date(started + offsetSecDiff * 1000).toISOString();
  return {
    submitLockedUntil: at(spec.banSec),
    submitAllowedUntil: at(spec.durationSec - spec.staySec),
    stayRequiredFrom: at(spec.durationSec - spec.staySec),
    // 迟到不补时：强制收卷以 attempt.deadline_at 为准
    forceSubmitAt: new Date(deadline).toISOString(),
    scaled: spec.scaled,
  };
}

/** 组装学生答题现场（刷新 / 换设备 / 断网恢复） */
export async function buildBundle(attemptId: string) {
  const attempt = await getAttempt(attemptId);
  const exam = await getExam(attempt.exam_id);
  const policy = await getPolicy(attempt.exam_id);
  const roster = await getRoster(attempt.roster_id);
  const questions = await getQuestions(attempt.paper_version_id);
  const rubrics = await getRubricsForQuestions(questions.map((x) => x.id));
  const answers = await q<Row>('SELECT * FROM answers WHERE attempt_id = $1', [attemptId]);

  const answerMap = new Map(answers.map((a) => [a.question_id, a]));
  return {
    attempt: {
      id: attempt.id,
      status: attempt.status,
      startedAt: iso(attempt.started_at),
      deadlineAt: iso(attempt.deadline_at),
      revision: attempt.revision,
      switchCount: attempt.switch_count,
      extendedSeconds: attempt.extended_seconds,
    },
    exam: {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      durationMin: exam.duration_min,
      fullScore: Number(await fullScoreOf(exam.paper_version_id)),
      startAt: iso(exam.start_at),
      endAt: iso(exam.end_at),
      status: exam.status,
    },
    candidate: {
      rosterId: roster.id,
      name: roster.name,
      ticketNo: roster.ticket_no,
    },
    policy: {
      autoSubmit: policy.auto_submit,
      switchThreshold: policy.switch_threshold,
      resultVisibility: exam.result_visibility,
    },
    windows: windowsOf(attempt, exam),
    questions: questions.map((qq) => publicQuestion(qq, rubrics.get(qq.id)?.length ?? 0)),
    answers: questions.map((qq) => {
      const a = answerMap.get(qq.id);
      return {
        questionId: qq.id,
        value: a?.value ?? null,
        flag: a?.flagged ?? false,
        clientSeq: Number(a?.client_seq ?? 0),
        clientUpdatedAt: toIso(a?.client_updated_at ?? null),
        revision: a?.revision ?? 0,
      };
    }),
  };
}

async function fullScoreOf(paperVersionId: string): Promise<number> {
  const row = await one<{ full_score: number }>('SELECT full_score FROM paper_versions WHERE id = $1', [paperVersionId]);
  return Number(row?.full_score ?? 0);
}

function validateAnswerValue(question: QuestionRow, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  const optionKeys = new Set((Array.isArray(question.options) ? question.options : []).map((o) => o.key));
  switch (question.type) {
    case 'single':
      return typeof value === 'string' && (value === '' || optionKeys.has(value));
    case 'multiple':
      return Array.isArray(value) && value.every((v) => typeof v === 'string' && (optionKeys.has(v) || v === ''));
    case 'judge':
      return typeof value === 'string' || typeof value === 'boolean';
    case 'fill': {
      if (!Array.isArray(value)) return false;
      const blanks = Array.isArray(question.answer) ? question.answer.length : 1;
      return value.length <= Math.max(blanks, 1) && value.every((v) => typeof v === 'string');
    }
    default:
      return typeof value === 'string';
  }
}

interface ApplyResult {
  accepted: string[];
  stale: string[];
  rejected: string[];
  changed: boolean;
}

async function applyMutations(
  client: pg.PoolClient,
  attempt: AttemptRow,
  questions: Map<string, QuestionRow>,
  mutations: AnswerMutation[],
  now: Date,
): Promise<ApplyResult> {
  const existingRows = await q<Row>('SELECT * FROM answers WHERE attempt_id = $1', [attempt.id], client);
  const existing = new Map(existingRows.map((r) => [r.question_id, r]));
  const result: ApplyResult = { accepted: [], stale: [], rejected: [], changed: false };

  for (const m of mutations) {
    const question = questions.get(m.questionId);
    if (!question) {
      result.rejected.push(m.questionId);
      continue;
    }
    if (m.value !== undefined && !validateAnswerValue(question, m.value)) {
      result.rejected.push(m.questionId);
      continue;
    }
    const prev = existing.get(m.questionId);
    const decision = prev
      ? mergeDecision(
          {
            clientSeq: Number(prev.client_seq),
            clientUpdatedAt: new Date(prev.client_updated_at ?? 0).toISOString(),
            clientMutationId: prev.client_mutation_id ?? '',
            value: prev.value,
          },
          m,
        )
      : 'accept';

    if (decision === 'stale') {
      result.stale.push(m.questionId);
      continue;
    }
    if (decision === 'duplicate') {
      result.accepted.push(m.questionId);
      continue;
    }

    const clientUpdatedAt = clampClientTime(m.clientUpdatedAt, now);
    const nextValue = m.value === undefined ? prev?.value ?? null : m.value;
    const nextFlag = m.flagged === undefined ? prev?.flagged ?? false : m.flagged;
    const nextRevision = attempt.revision + 1;
    await client.query(
      `INSERT INTO answers (id, attempt_id, question_id, value, revision, client_seq, client_updated_at, server_updated_at, client_mutation_id, save_source, flagged)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'online',$10)
       ON CONFLICT (attempt_id, question_id) DO UPDATE
         SET value = EXCLUDED.value,
             revision = EXCLUDED.revision,
             client_seq = EXCLUDED.client_seq,
             client_updated_at = EXCLUDED.client_updated_at,
             server_updated_at = EXCLUDED.server_updated_at,
             client_mutation_id = EXCLUDED.client_mutation_id,
             flagged = EXCLUDED.flagged`,
      [
        uuidv7(),
        attempt.id,
        m.questionId,
        JSON.stringify(nextValue),
        nextRevision,
        m.clientSeq,
        clientUpdatedAt,
        now,
        m.clientMutationId,
        nextFlag,
      ],
    );
    result.accepted.push(m.questionId);
    result.changed = true;
  }
  return result;
}

/** 开考 / 恢复：首次创建 attempt，服务端写 started_at/deadline_at */
export async function startAttempt(actor: {
  studentId: string;
  examId: string;
  rosterId: string;
  sessionId: string;
  ip?: string | null;
  userAgent?: string | null;
}) {
  const exam = await getExam(actor.examId);
  const existing = await one<AttemptRow>('SELECT * FROM attempts WHERE exam_id = $1 AND roster_id = $2', [
    actor.examId,
    actor.rosterId,
  ]);
  const now = new Date();
  if (existing) {
    if (existing.status === 'voided') throw errors.conflict('ATTEMPT_VOIDED', '答卷已作废，请联系教师安排新场次');
    if (isSubmittedStatus(existing.status)) {
      throw errors.conflict('ALREADY_SUBMITTED', '本场考试已交卷', { attemptId: existing.id, status: existing.status });
    }
    if (now.getTime() > new Date(existing.deadline_at).getTime()) {
      await submitAttempt({ attemptId: existing.id, submitType: 'auto' });
      throw errors.conflict('ALREADY_SUBMITTED', '考试时间已结束，系统已自动交卷', {
        attemptId: existing.id,
        status: 'auto_submitted',
      });
    }
    await update('sessions', actor.sessionId, { attempt_id: existing.id });
    return buildBundle(existing.id);
  }

  const nowDb = await dbNow();
  if (nowDb.getTime() < new Date(exam.start_at).getTime()) {
    throw errors.conflict('EXAM_NOT_STARTED', `考试将于 ${iso(exam.start_at)} 开始`);
  }
  if (nowDb.getTime() >= new Date(exam.end_at).getTime()) {
    throw errors.conflict('EXAM_ENDED', '本场考试已结束');
  }
  const cutoff = lateEntryCutoff(exam);
  if (cutoff && nowDb.getTime() > cutoff.getTime()) {
    await q("UPDATE exam_rosters SET status = 'late_absent', late_absent_at = now() WHERE id = $1 AND status = 'active'", [
      actor.rosterId,
    ]);
    throw errors.conflict('LATE_ENTRY_CLOSED', '已过入场截止时间，已进入迟到/缺考名单，请联系监考教师安排补考', {
      makeupEligible: true,
      lateEntryCutoffAt: cutoff.toISOString(),
    });
  }

  const consent = await one('SELECT 1 FROM student_consents WHERE exam_id = $1 AND roster_id = $2 LIMIT 1', [
    actor.examId,
    actor.rosterId,
  ]);
  if (!consent) throw errors.forbidden('请先阅读并同意考前须知');

  const durationMs = exam.duration_min * 60_000;
  const naturalDeadline = nowDb.getTime() + durationMs;
  const deadline = new Date(Math.min(naturalDeadline, new Date(exam.end_at).getTime()));
  // 关闭限制后允许迟到入场，但不补时：deadline 仍以场次结束时间为上限
  const lateThreshold = new Date(exam.start_at).getTime() + Number(exam.late_entry_limit_min) * 60_000;
  const isLate = !cutoff && nowDb.getTime() > lateThreshold;

  let attempt: AttemptRow;
  try {
    attempt = await insert<AttemptRow>('attempts', {
      id: uuidv7(),
      exam_id: actor.examId,
      roster_id: actor.rosterId,
      student_id: actor.studentId,
      paper_version_id: exam.paper_version_id,
      status: 'in_progress',
      started_at: nowDb,
      deadline_at: deadline,
      revision: 0,
      grade_status: 'not_started',
      entry_type: exam.exam_type === 'makeup' ? 'makeup' : 'regular',
      late_entry: isLate,
      late_entry_at: isLate ? nowDb : null,
      device_label: actor.userAgent?.slice(0, 120) ?? null,
      ip: actor.ip ?? null,
      user_agent: actor.userAgent ?? null,
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      const row = await one<AttemptRow>('SELECT * FROM attempts WHERE exam_id = $1 AND roster_id = $2', [
        actor.examId,
        actor.rosterId,
      ]);
      if (row) return buildBundle(row.id);
    }
    throw err;
  }
  await update('sessions', actor.sessionId, { attempt_id: attempt.id });
  return buildBundle(attempt.id);
}

/** 自动保存（R-15/R-16）：批量、按题合并、幂等 */
export async function saveAnswers(attemptId: string, body: { baseRevision?: number; mutations: AnswerMutation[] }) {
  return tx(async (client) => {
    const attemptRow = await one<AttemptRow>('SELECT * FROM attempts WHERE id = $1 FOR UPDATE', [attemptId], client);
    if (!attemptRow) throw errors.notFound('答卷不存在');
    if (attemptRow.status === 'voided') throw errors.conflict('ATTEMPT_VOIDED', '答卷已作废');
    if (isSubmittedStatus(attemptRow.status)) throw errors.conflict('ATTEMPT_LOCKED', '答卷已锁定，不可修改');
    const now = await dbNow(client);
    if (now.getTime() > new Date(attemptRow.deadline_at).getTime()) {
      throw errors.conflict('DEADLINE_PASSED', '考试已结束，答案不再接收');
    }

    const questions = await getQuestions(attemptRow.paper_version_id, client);
    const qmap = new Map(questions.map((x) => [x.id, x]));
    const mutations = Array.isArray(body.mutations) ? body.mutations.slice(0, 200) : [];
    const applied = await applyMutations(client, attemptRow, qmap, mutations, now);

    let revision = attemptRow.revision;
    if (applied.changed) {
      revision += 1;
      await client.query('UPDATE attempts SET revision = $2, last_saved_at = $3 WHERE id = $1', [attemptId, revision, now]);
    }
    return {
      revision,
      savedAt: now.toISOString(),
      accepted: applied.accepted,
      stale: applied.stale,
      rejected: applied.rejected,
      switchCount: attemptRow.switch_count,
      deadlineAt: iso(attemptRow.deadline_at),
    };
  });
}

/** 心跳：会话校验、延时同步、截止兜底 */
export async function heartbeat(attemptId: string) {
  const attempt = await getAttempt(attemptId);
  const now = new Date();
  if (attempt.status === 'in_progress' && now.getTime() > new Date(attempt.deadline_at).getTime()) {
    await submitAttempt({ attemptId, submitType: 'auto' });
    const after = await getAttempt(attemptId);
    return {
      status: after.status,
      deadlineAt: iso(after.deadline_at),
      switchCount: after.switch_count,
      sessionValid: true,
      extendedSeconds: after.extended_seconds,
      serverNow: new Date().toISOString(),
    };
  }
  return {
    status: attempt.status,
    deadlineAt: iso(attempt.deadline_at),
    switchCount: attempt.switch_count,
    sessionValid: true,
    extendedSeconds: attempt.extended_seconds,
    serverNow: new Date().toISOString(),
  };
}

export async function statusOf(attemptId: string) {
  const attempt = await getAttempt(attemptId);
  // 判断是否在“停留答题段”交卷：用于 S5 留场页提示（迟到不补时，仍按场次开考时间计算）
  let staySubmit = false;
  if (attempt.submitted_at) {
    const exam = await getExam(attempt.exam_id);
    const spec = computeWindowSpec(exam.duration_min);
    const elapsedSec = (new Date(attempt.submitted_at).getTime() - new Date(exam.start_at).getTime()) / 1000;
    staySubmit = elapsedSec >= spec.durationSec - spec.staySec && elapsedSec <= spec.durationSec;
  }
  return {
    status: attempt.status,
    deadlineAt: iso(attempt.deadline_at),
    submittedAt: toIso(attempt.submitted_at),
    staySubmit,
    switchCount: attempt.switch_count,
    sessionValid: true,
    serverNow: new Date().toISOString(),
  };
}

/** 切到后台事件（R-19~R-22）：只记 page_hidden，按 clientEventId 去重 */
export async function recordBehaviorEvents(
  attemptId: string,
  events: Array<{ clientEventId: string; type: string; startedAt: string; endedAt?: string | null; durationMs?: number }>,
  meta: { ip?: string | null; userAgent?: string | null },
) {
  const attempt = await getAttempt(attemptId);
  if (attempt.status !== 'in_progress') {
    throw errors.conflict('ATTEMPT_LOCKED', '答卷已锁定');
  }
  const exam = await getExam(attempt.exam_id);
  const policy = await getPolicy(attempt.exam_id);
  const now = new Date();
  const inserted: string[] = [];
  const rejected: string[] = [];

  for (const ev of events.slice(0, 30)) {
    if (ev.type !== 'page_hidden') {
      rejected.push(ev.clientEventId);
      continue;
    }
    const startedMs = Date.parse(ev.startedAt);
    if (!Number.isFinite(startedMs)) {
      rejected.push(ev.clientEventId);
      continue;
    }
    const minStart = new Date(attempt.started_at).getTime() - 5000;
    const maxStart = now.getTime() + 5000;
    if (startedMs < minStart || startedMs > maxStart) {
      rejected.push(ev.clientEventId);
      continue;
    }
    const endedMs = ev.endedAt ? Date.parse(ev.endedAt) : now.getTime();
    const safeEnd = Number.isFinite(endedMs) ? Math.max(startedMs, Math.min(endedMs, now.getTime() + 5000)) : now.getTime();
    const duration = Math.max(0, Math.min(safeEnd - startedMs, now.getTime() - startedMs + 5000));
    const row = await one(
      `INSERT INTO behavior_events
         (id, exam_id, attempt_id, student_id, type, client_event_id, started_at, ended_at, duration_ms, client_reported_at, ip, user_agent)
       VALUES ($1,$2,$3,$4,'page_hidden',$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (attempt_id, client_event_id) DO NOTHING
       RETURNING id`,
      [
        uuidv7(),
        attempt.exam_id,
        attempt.id,
        attempt.student_id,
        ev.clientEventId,
        new Date(startedMs),
        new Date(safeEnd),
        Math.round(duration),
        Number.isFinite(Date.parse(ev.startedAt)) ? new Date(startedMs) : now,
        meta.ip ?? null,
        meta.userAgent ?? null,
      ],
    );
    if (row) inserted.push(ev.clientEventId);
  }

  const countRow = await one<{ count: number }>(
    'SELECT count(*)::int AS count FROM behavior_events WHERE attempt_id = $1',
    [attemptId],
  );
  const hiddenCount = countRow?.count ?? 0;
  await q(
    `INSERT INTO attempt_behavior_counters (attempt_id, hidden_count, last_event_at, updated_at)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (attempt_id) DO UPDATE SET hidden_count = EXCLUDED.hidden_count, last_event_at = EXCLUDED.last_event_at, updated_at = EXCLUDED.updated_at`,
    [attemptId, hiddenCount, now, now],
  );
  await update('attempts', attemptId, { switch_count: hiddenCount });

  let alertTriggered = false;
  if (hiddenCount >= policy.switch_threshold) {
    const active = await one(
      `SELECT 1 FROM exam_alerts WHERE attempt_id = $1 AND type = 'switch_threshold' AND status IN ('open','acknowledged') LIMIT 1`,
      [attemptId],
    );
    if (!active) {
      const alertId = uuidv7();
      await insert('exam_alerts', {
        id: alertId,
        exam_id: attempt.exam_id,
        attempt_id: attemptId,
        type: 'switch_threshold',
        status: 'open',
        detail: { switchCount: hiddenCount, threshold: policy.switch_threshold },
      });
      alertTriggered = true;
      await q('UPDATE attempt_behavior_counters SET alert_at = $2 WHERE attempt_id = $1', [attemptId, now]);
      const roster = await getRoster(attempt.roster_id);
      const alertPayload = {
        alertId,
        attemptId,
        type: 'switch_threshold',
        switchCount: hiddenCount,
        name: roster.name,
        ticketNo: roster.ticket_no,
        createdAt: now.toISOString(),
        autoSubmit: policy.auto_submit,
      };
      publish(SSE_CHANNEL.exam(attempt.exam_id), 'alert.created', alertPayload);
      publish(SSE_CHANNEL.attempt(attemptId), 'alert.threshold', {
        switchCount: hiddenCount,
        threshold: policy.switch_threshold,
        autoSubmit: policy.auto_submit,
        message: policy.auto_submit
          ? `你已累计 ${hiddenCount} 次切到后台，按本场规则将强制交卷`
          : `你已累计 ${hiddenCount} 次切到后台，已提醒监考教师。本场不会自动交卷，请立即返回考试`,
      });
    }
  }

  let autoSubmitted = false;
  if (policy.auto_submit && hiddenCount >= policy.switch_threshold && attempt.status === 'in_progress') {
    await submitAttempt({ attemptId, submitType: 'forced' });
    autoSubmitted = true;
  }

  return {
    switchCount: hiddenCount,
    threshold: policy.switch_threshold,
    alertTriggered,
    autoSubmitted,
    serverNow: new Date().toISOString(),
    accepted: inserted,
    rejected,
  };
}

export interface SubmitResult {
  submissionId: string;
  attemptId: string;
  status: string;
  submitType: string;
  submittedAt: string;
  resultAvailable: boolean;
  objectiveScore?: number;
  pendingTasks?: number;
  serverNow: string;
}

/**
 * 交卷（幂等核心）：行锁 + 唯一约束 + 提交快照；重复请求返回同一结果。
 */
export async function submitAttempt(opts: {
  attemptId: string;
  submitType: 'manual' | 'auto' | 'forced';
  clientSubmissionId?: string;
  finalMutations?: AnswerMutation[];
  requestId?: string;
  ip?: string | null;
  actorId?: string | null;
  actorRole?: string | null;
}): Promise<SubmitResult> {
  const result = await tx(async (client) => {
    const attempt = await one<AttemptRow>('SELECT * FROM attempts WHERE id = $1 FOR UPDATE', [opts.attemptId], client);
    if (!attempt) throw errors.notFound('答卷不存在');
    if (attempt.status === 'voided') throw errors.conflict('ATTEMPT_VOIDED', '答卷已作废');

    if (isSubmittedStatus(attempt.status)) {
      const sub = await one<Row>('SELECT * FROM submissions WHERE attempt_id = $1', [attempt.id], client);
      return {
        submissionId: sub?.id ?? attempt.id,
        attemptId: attempt.id,
        status: attempt.status,
        submitType: attempt.submit_type ?? opts.submitType,
        submittedAt: toIso(attempt.submitted_at) ?? new Date().toISOString(),
        resultAvailable: false,
        serverNow: new Date().toISOString(),
      } satisfies SubmitResult;
    }

    const now = await dbNow(client);
    const exam = await getExam(attempt.exam_id, client);
    const policy = await getPolicy(attempt.exam_id, client);
    const spec = computeWindowSpec(exam.duration_min);
    // 交卷窗口按场次开考时间计算（迟到入场不补时）
    const elapsedSec = (now.getTime() - new Date(exam.start_at).getTime()) / 1000;
    const remainingSec = (new Date(attempt.deadline_at).getTime() - now.getTime()) / 1000;
    const state = computeWindowState(elapsedSec, remainingSec, spec);

    let submitType = opts.submitType;
    if (submitType === 'manual') {
      if (now.getTime() > new Date(attempt.deadline_at).getTime()) {
        submitType = 'auto';
      } else if (!canSubmit(state)) {
        throw errors.conflict('SUBMIT_WINDOW_LOCKED', '开考 30 分钟内不可交卷，请继续作答', {
          retryAfterSeconds: Math.max(0, Math.round(spec.banSec - elapsedSec)),
        });
      }
    }

    const questions = await getQuestions(attempt.paper_version_id, client);
    const qmap = new Map(questions.map((x) => [x.id, x]));
    const graceOk = now.getTime() <= new Date(attempt.deadline_at).getTime() + 20_000;
    if (opts.finalMutations?.length && graceOk) {
      await applyMutations(client, attempt, qmap, opts.finalMutations, now);
    }

    const answers = await q<Row>('SELECT * FROM answers WHERE attempt_id = $1', [attempt.id], client);
    const answerMap = new Map(answers.map((a) => [a.question_id, a]));
    const snapshot = {
      examId: attempt.exam_id,
      paperVersionId: attempt.paper_version_id,
      submittedAt: now.toISOString(),
      questions: questions.map((qq) => ({
        questionId: qq.id,
        no: qq.no,
        type: qq.type,
        value: answerMap.get(qq.id)?.value ?? null,
        flagged: answerMap.get(qq.id)?.flagged ?? false,
      })),
    };
    const hash = contentHash(snapshot);
    const clientSubmissionId = opts.clientSubmissionId ?? `srv_${attempt.id}`;

    let submission: Row | null = null;
    try {
      submission = await insert<Row>(
        'submissions',
        {
          id: uuidv7(),
          attempt_id: attempt.id,
          exam_id: attempt.exam_id,
          student_id: attempt.student_id,
          client_submission_id: clientSubmissionId,
          submit_type: submitType,
          submitted_at: now,
          answers_snapshot: snapshot,
          content_hash: hash,
          request_id: opts.requestId ?? null,
          ip: opts.ip ?? null,
        },
        client,
      );
    } catch (err: any) {
      if (err?.code === '23505') {
        const existing = await one<Row>('SELECT * FROM submissions WHERE attempt_id = $1', [attempt.id], client);
        if (existing) {
          return {
            submissionId: existing.id,
            attemptId: attempt.id,
            status: attempt.status,
            submitType: attempt.submit_type ?? submitType,
            submittedAt: toIso(attempt.submitted_at) ?? now.toISOString(),
            resultAvailable: false,
            serverNow: new Date().toISOString(),
          } satisfies SubmitResult;
        }
      }
      throw err;
    }

    const nextStatus =
      submitType === 'manual' ? 'submitted' : submitType === 'auto' ? 'auto_submitted' : 'forced_submitted';
    await client.query(
      `UPDATE attempts
          SET status = $2, submitted_at = $3, submit_type = $4, revision = revision + 1,
              last_saved_at = COALESCE(last_saved_at, $3), grade_status = 'grading'
        WHERE id = $1`,
      [attempt.id, nextStatus, now, submitType],
    );

    const rubricsMap = await getRubricsForQuestions(questions.map((x) => x.id), client);
    let pendingTasks = 0;
    for (const qq of questions) {
      const answerValue = answerMap.get(qq.id)?.value ?? null;
      if (qq.type === 'single' || qq.type === 'multiple' || qq.type === 'judge' || qq.type === 'fill') {
        const scored = scoreQuestion(
          {
            type: qq.type as any,
            score: Number(qq.score),
            answer: qq.answer,
            allowPartial: qq.allow_partial,
            fillConfig: qq.fill_config as any,
          },
          answerValue,
        );
        await insert(
          'question_scores',
          {
            id: uuidv7(),
            attempt_id: attempt.id,
            question_id: qq.id,
            max_score: qq.score,
            objective_score: scored?.score ?? 0,
            final_score: scored?.score ?? 0,
            confirmed_at: now,
            scoring_rule_version: SCORING_RULE_VERSION,
          },
          client,
        );
        await insert(
          'grading_history',
          {
            id: uuidv7(),
            attempt_id: attempt.id,
            question_id: qq.id,
            actor_role: 'system',
            action: 'objective_auto',
            old_score: null,
            new_score: scored?.score ?? 0,
            reason: '客观题自动判分',
          },
          client,
        );
      } else {
        const rubrics = rubricsMap.get(qq.id) ?? [];
        await insert(
          'question_scores',
          {
            id: uuidv7(),
            attempt_id: attempt.id,
            question_id: qq.id,
            max_score: qq.score,
            final_score: null,
            scoring_rule_version: SCORING_RULE_VERSION,
          },
          client,
        );
        const taskId = uuidv7();
        pendingTasks += 1;
        await insert(
          'grading_tasks',
          {
            id: taskId,
            exam_id: attempt.exam_id,
            attempt_id: attempt.id,
            question_id: qq.id,
            status: rubrics.length > 0 ? 'pending' : 'manual_required',
            ai_status: rubrics.length > 0 ? 'queued' : 'skipped',
            priority: rubrics.length === 0 ? 1 : 0,
          },
          client,
        );
        if (rubrics.length > 0) {
          await insert(
            'jobs',
            {
              id: uuidv7(),
              type: 'ai_grade',
              payload: { taskId },
              status: 'queued',
            },
            client,
          );
        }
      }
    }

    await recomputeAttemptTotals(client, attempt.id);
    await client.query("UPDATE attempts SET grade_status = $2 WHERE id = $1", [
      attempt.id,
      pendingTasks > 0 ? 'pending_review' : 'graded',
    ]);

    const totals = await one<{ objective_score: number; total_score: number }>(
      'SELECT objective_score, total_score FROM attempts WHERE id = $1',
      [attempt.id],
      client,
    );

    return {
      submissionId: submission.id,
      attemptId: attempt.id,
      status: nextStatus,
      submitType,
      submittedAt: now.toISOString(),
      resultAvailable: false,
      objectiveScore: totals?.objective_score ?? 0,
      pendingTasks,
      serverNow: now.toISOString(),
      _examId: attempt.exam_id,
      _studentId: attempt.student_id,
      _policyAutoSubmit: policy.auto_submit,
    } as SubmitResult & { _examId: string; _studentId: string };
  });

  const examId = (result as any)._examId as string | undefined;
  if (examId) {
    const attempt = await getAttempt(opts.attemptId);
    const roster = await getRoster(attempt.roster_id);
    publish(SSE_CHANNEL.exam(examId), 'attempt.updated', {
      attemptId: attempt.id,
      status: attempt.status,
      name: roster.name,
      ticketNo: roster.ticket_no,
      submittedAt: toIso(attempt.submitted_at),
    });
    publish(SSE_CHANNEL.attempt(attempt.id), 'attempt.submitted', {
      status: attempt.status,
      submitType: attempt.submit_type,
    });
  }
  delete (result as any)._examId;
  delete (result as any)._studentId;
  delete (result as any)._policyAutoSubmit;
  return result;
}

/** 截止扫描（双通道之一）：到期未交卷的答卷由服务端强制收卷 */
export async function scanDeadlines(limit = 50): Promise<number> {
  const rows = await q<{ id: string }>(
    `SELECT id FROM attempts
      WHERE status = 'in_progress' AND deadline_at <= now()
      ORDER BY deadline_at ASC LIMIT $1`,
    [limit],
  );
  let count = 0;
  for (const row of rows) {
    try {
      await submitAttempt({ attemptId: row.id, submitType: 'auto' });
      count += 1;
    } catch (err) {
      console.error('[deadline] 自动收卷失败', row.id, (err as Error).message);
    }
  }
  return count;
}

/** 教师延时（R-12）：显式例外，上限 +30 分钟，留痕并推送 */
export async function extendAttempt(opts: {
  examId: string;
  attemptId: string;
  minutes: number;
  reason: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!Number.isInteger(opts.minutes) || opts.minutes <= 0 || opts.minutes > 30) {
    throw errors.validation('延长时长需为 1~30 分钟的整数');
  }
  const result = await tx(async (client) => {
    const attempt = await one<AttemptRow>('SELECT * FROM attempts WHERE id = $1 FOR UPDATE', [opts.attemptId], client);
    if (!attempt) throw errors.notFound('答卷不存在');
    if (attempt.exam_id !== opts.examId) throw errors.forbidden();
    if (attempt.status !== 'in_progress') throw errors.conflict('ATTEMPT_LOCKED', '该考生已交卷，无法延时');
    if (attempt.extended_seconds + opts.minutes * 60 > 30 * 60) {
      throw errors.validation('单场延时累计不得超过 30 分钟');
    }
    const newDeadline = new Date(new Date(attempt.deadline_at).getTime() + opts.minutes * 60_000);
    await insert(
      'attempt_extensions',
      {
        id: uuidv7(),
        attempt_id: attempt.id,
        minutes: opts.minutes,
        reason: opts.reason,
        operator_id: opts.actorId,
      },
      client,
    );
    await client.query('UPDATE attempts SET deadline_at = $2, extended_seconds = extended_seconds + $3 WHERE id = $1', [
      attempt.id,
      newDeadline,
      opts.minutes * 60,
    ]);
    const exam = await getExam(attempt.exam_id, client);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'attempt.extend',
      objectType: 'attempt',
      objectId: attempt.id,
      examId: attempt.exam_id,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { deadlineAt: iso(attempt.deadline_at) },
      after: { deadlineAt: newDeadline.toISOString(), minutes: opts.minutes, reason: opts.reason },
    });
    return { attemptId: attempt.id, deadlineAt: newDeadline.toISOString(), extendedSeconds: attempt.extended_seconds + opts.minutes * 60 };
  });
  publish(SSE_CHANNEL.attempt(opts.attemptId), 'attempt.extended', { deadlineAt: result.deadlineAt });
  publish(SSE_CHANNEL.exam(opts.examId), 'attempt.extended', result);
  return result;
}

/** 重置会话：清旧会话允许重新登录，留痕 */
export async function resetSession(opts: {
  examId: string;
  attemptId: string;
  actorId: string;
  actorRole: string;
  reason?: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  const attempt = await getAttempt(opts.attemptId);
  if (attempt.exam_id !== opts.examId) throw errors.forbidden();
  await tx(async (client) => {
    await client.query(
      `UPDATE sessions SET revoked_at = now(), revoke_reason = $3
        WHERE exam_id = $1 AND subject_id = $2 AND revoked_at IS NULL`,
      [opts.examId, attempt.student_id, opts.reason ?? 'reset_by_teacher'],
    );
    const exam = await getExam(opts.examId, client);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'session.reset',
      objectType: 'attempt',
      objectId: opts.attemptId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { reason: opts.reason ?? 'reset_by_teacher' },
    });
  });
  publish(SSE_CHANNEL.attempt(opts.attemptId), 'session.revoked', { reason: 'reset_by_teacher' });
}

export async function voidAttempt(opts: {
  examId: string;
  attemptId: string;
  actorId: string;
  actorRole: string;
  reason: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  await tx(async (client) => {
    const attempt = await one<AttemptRow>('SELECT * FROM attempts WHERE id = $1 FOR UPDATE', [opts.attemptId], client);
    if (!attempt) throw errors.notFound('答卷不存在');
    if (attempt.exam_id !== opts.examId) throw errors.forbidden();
    await client.query("UPDATE attempts SET status = 'voided', grade_status = 'voided' WHERE id = $1", [attempt.id]);
    await client.query(
      `UPDATE sessions SET revoked_at = now(), revoke_reason = 'attempt_voided'
        WHERE exam_id = $1 AND subject_id = $2 AND revoked_at IS NULL`,
      [opts.examId, attempt.student_id],
    );
    const exam = await getExam(opts.examId, client);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'attempt.void',
      objectType: 'attempt',
      objectId: opts.attemptId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { status: attempt.status },
      after: { status: 'voided', reason: opts.reason },
    });
  });
  publish(SSE_CHANNEL.attempt(opts.attemptId), 'session.revoked', { reason: 'attempt_voided' });
}
