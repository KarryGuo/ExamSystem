import type pg from 'pg';
import { isPassed, passScoreOf, type ResultVisibility } from '@exam/shared';
import { insert, one, q, Row, tx, uuidv7, update } from '../db.js';
import { errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { publish, SSE_CHANNEL } from '../sse.js';
import { ExamRow, getExam, isWithinObjectionWindow, objectionDeadline, toIso } from './common.js';

export async function normalizeVisibility(v: Partial<ResultVisibility> | null | undefined): Promise<ResultVisibility> {
  const showAnalysis = Boolean(v?.showAnalysis);
  const showCorrectAnswers = Boolean(v?.showCorrectAnswers) || showAnalysis;
  const showQuestionScores = Boolean(v?.showQuestionScores) || showCorrectAnswers || showAnalysis;
  return { showQuestionScores, showCorrectAnswers, showAnalysis };
}

export async function updateResultVisibility(opts: {
  examId: string;
  visibility: Partial<ResultVisibility>;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  const visibility = await normalizeVisibility(opts.visibility);
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    await client.query('UPDATE exams SET result_visibility = $2 WHERE id = $1', [opts.examId, JSON.stringify(visibility)]);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'exam.result_visibility',
      objectType: 'exam',
      objectId: opts.examId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      before: exam.result_visibility,
      after: visibility,
    });
    return visibility;
  });
}

interface Blocked {
  attemptId?: string;
  reason: string;
}

/**
 * 发布成绩（R-36 / D15）：存在待确认题目或待复核差异时强制阻塞。
 */
export async function publishResults(opts: {
  examId: string;
  attemptIds?: string[] | null;
  note?: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    const attempts = await q<Row>(
      `SELECT a.*, r.name, r.ticket_no FROM attempts a
        JOIN exam_rosters r ON r.id = a.roster_id
       WHERE a.exam_id = $1 ${opts.attemptIds?.length ? 'AND a.id = ANY($2::uuid[])' : ''}
       ORDER BY r.ticket_no`,
      opts.attemptIds?.length ? [opts.examId, opts.attemptIds] : [opts.examId],
      client,
    );

    const inProgress = attempts.filter((a) => a.status === 'in_progress' || a.status === 'voided' && false);
    if (inProgress.length > 0) {
      throw errors.conflict('DIFF_REVIEW_PENDING', `仍有 ${inProgress.length} 份答卷在进行中，暂不可发布`, {
        blocked: inProgress.map((a) => ({ attemptId: a.id, reason: '答卷未交卷' })),
      });
    }
    const submitted = attempts.filter((a) => ['submitted', 'auto_submitted', 'forced_submitted'].includes(a.status));
    if (submitted.length === 0) throw errors.validation('当前没有可发布的答卷');

    const blocked: Blocked[] = [];
    for (const attempt of submitted) {
      const stat = await one<{ pending: number; diff: number; missing: number }>(
        `SELECT
           (SELECT count(*)::int FROM grading_tasks WHERE attempt_id = $1 AND status NOT IN ('final','diff_resolved')) AS pending,
           (SELECT count(*)::int FROM question_scores WHERE attempt_id = $1 AND diff_review_status = 'pending') AS diff,
           (SELECT count(*)::int FROM question_scores qs JOIN questions q ON q.id = qs.question_id
             WHERE qs.attempt_id = $1 AND q.type IN ('analysis','comprehensive','program') AND qs.final_score IS NULL) AS missing`,
        [attempt.id],
        client,
      );
      if (stat && (stat.pending > 0 || stat.diff > 0 || stat.missing > 0)) {
        const reasons: string[] = [];
        if (stat.pending > 0) reasons.push(`待确认 ${stat.pending} 题`);
        if (stat.diff > 0) reasons.push(`待复核差异 ${stat.diff} 题`);
        if (stat.missing > 0) reasons.push(`未评分 ${stat.missing} 题`);
        blocked.push({ attemptId: attempt.id, reason: reasons.join('，') });
      }
    }
    if (blocked.length > 0) {
      throw errors.conflict('DIFF_REVIEW_PENDING', `存在 ${blocked.length} 份答卷未完成阅卷或差异复核，暂不可发布`, {
        blocked,
      });
    }

    const now = await (async () => (await client.query('SELECT now() AS now')).rows[0].now as Date)();
    let published = 0;
    for (const attempt of submitted) {
      const existing = await one<Row>(
        'SELECT * FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL',
        [attempt.id],
        client,
      );
      if (existing) continue;
      await insert(
        'exam_results',
        {
          id: uuidv7(),
          exam_id: opts.examId,
          attempt_id: attempt.id,
          student_id: attempt.student_id,
          total_score: attempt.total_score ?? 0,
          objective_score: attempt.objective_score ?? 0,
          subjective_score: attempt.subjective_score ?? 0,
          status: 'published',
          version: 1,
          published_at: now,
          published_by: opts.actorId,
        },
        client,
      );
      await client.query("UPDATE attempts SET grade_status = 'published', published_at = $2 WHERE id = $1", [
        attempt.id,
        now,
      ]);
      await insert(
        'notifications',
        {
          id: uuidv7(),
          user_id: attempt.student_id,
          type: 'result_published',
          title: '成绩已发布',
          body: `${exam.title} 成绩已发布，可登录查看。`,
        },
        client,
      );
      published += 1;
    }

    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'result.publish',
      objectType: 'exam',
      objectId: opts.examId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { published, visibility: exam.result_visibility, note: opts.note ?? null },
    });

    for (const attempt of submitted) {
      publish(SSE_CHANNEL.attempt(attempt.id), 'result.published', { examId: opts.examId });
    }
    return { published, blocked: [], publishedAt: now.toISOString() };
  });
}

/** 按场次可见范围构建成绩载荷；关闭的字段完全不出现（供学生成绩页与公开查询共用） */
export async function buildResultPayload(exam: ExamRow, attempt: Row, result: Row): Promise<Record<string, unknown>> {
  const version = await one<{ full_score: number }>('SELECT full_score FROM paper_versions WHERE id = $1', [
    exam.paper_version_id,
  ]);
  const fullScore = Number(version?.full_score ?? 0);
  const visibility = await normalizeVisibility(exam.result_visibility);
  const base: Record<string, unknown> = {
    examId: exam.id,
    title: exam.title,
    subject: exam.subject,
    status: 'published',
    totalScore: Number(result.total_score),
    fullScore,
    passScore: passScoreOf(fullScore),
    passed: isPassed(Number(result.total_score), fullScore),
    publishedAt: toIso(result.published_at),
  };

  if (visibility.showQuestionScores) {
    const rows = await q<Row>(
      `SELECT q.id AS question_id, q.no, q.type, q.score AS max_score, qs.final_score, qs.objective_score
         FROM question_scores qs JOIN questions q ON q.id = qs.question_id
        WHERE qs.attempt_id = $1 ORDER BY q.no`,
      [attempt.id],
    );
    base.questionScores = rows.map((r) => ({
      questionId: r.question_id,
      no: r.no,
      type: r.type,
      score: r.final_score === null ? null : Number(r.final_score),
      maxScore: Number(r.max_score),
    }));
    base.objectiveScore = Number(result.objective_score);
    base.subjectiveScore = Number(result.subjective_score);
  }

  if (visibility.showCorrectAnswers || visibility.showAnalysis) {
    const rows = await q<Row>(
      `SELECT q.id AS question_id, q.no, q.type, q.answer, q.analysis, q.stem,
              (SELECT json_agg(json_build_object('id', r.id, 'description', r.description, 'score', r.score) ORDER BY r.seq)
                 FROM rubrics r WHERE r.question_id = q.id) AS rubrics
         FROM questions q
         JOIN attempts a ON a.paper_version_id = q.paper_version_id
        WHERE a.id = $1 ORDER BY q.no`,
      [attempt.id],
    );
    if (visibility.showCorrectAnswers) {
      base.correctAnswers = rows.map((r) => ({ questionId: r.question_id, no: r.no, answer: r.answer }));
    }
    if (visibility.showAnalysis) {
      base.analysis = rows.map((r) => ({
        questionId: r.question_id,
        no: r.no,
        analysis: r.analysis,
        rubrics: r.rubrics ?? [],
      }));
    }
  }
  return base;
}

/** 学生成绩（R-37）：按可见范围裁剪字段，关闭的字段完全不出现 */
export async function studentResult(examId: string, studentId: string) {
  const exam = await getExam(examId);
  const attempt = await one<Row>(
    `SELECT * FROM attempts WHERE exam_id = $1 AND student_id = $2 AND status IN ('submitted','auto_submitted','forced_submitted')`,
    [examId, studentId],
  );
  if (!attempt) throw errors.notFound('尚无已交卷的答卷');
  const result = await one<Row>(
    'SELECT * FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL ORDER BY version DESC LIMIT 1',
    [attempt.id],
  );
  if (!result) throw errors.conflict('RESULT_NOT_PUBLISHED', '成绩尚未发布');
  if (result.purged_at) throw errors.conflict('RESULT_PURGED', '成绩已过保留期并清理，请使用学校留存的导出文件');

  const base = await buildResultPayload(exam, attempt, result);

  const objections = await q<Row>('SELECT * FROM objections WHERE attempt_id = $1 ORDER BY created_at DESC', [attempt.id]);
  const windowOpen = isWithinObjectionWindow(new Date(result.published_at));
  base.objectionWindow = {
    open: windowOpen,
    deadline: objectionDeadline(new Date(result.published_at)).toISOString(),
  };
  base.objections = objections.map((o) => ({
    questionId: o.question_id,
    status: o.status,
    conclusion: o.conclusion,
    createdAt: toIso(o.created_at),
    handledAt: toIso(o.handled_at),
  }));
  return base;
}

export async function createObjection(opts: {
  examId: string;
  studentId: string;
  questionId: string;
  reason: string;
  ip?: string | null;
  userAgent?: string | null;
}) {
  if (!opts.reason || opts.reason.trim().length < 5) throw errors.validation('请填写异议理由');
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    const attempt = await one<Row>(
      "SELECT * FROM attempts WHERE exam_id = $1 AND student_id = $2 AND status <> 'voided'",
      [opts.examId, opts.studentId],
      client,
    );
    if (!attempt) throw errors.notFound('答卷不存在');
    const result = await one<Row>(
      'SELECT * FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL',
      [attempt.id],
      client,
    );
    if (!result) throw errors.conflict('RESULT_NOT_PUBLISHED', '成绩尚未发布');
    if (!isWithinObjectionWindow(new Date(result.published_at))) {
      throw errors.validation('已超过异议期');
    }
    const question = await one<Row>('SELECT id FROM questions WHERE id = $1 AND paper_version_id = $2', [
      opts.questionId,
      attempt.paper_version_id,
    ], client);
    if (!question) throw errors.validation('题目不属于本场考试');
    try {
      await insert(
        'objections',
        {
          id: uuidv7(),
          exam_id: opts.examId,
          attempt_id: attempt.id,
          question_id: opts.questionId,
          student_id: opts.studentId,
          reason: opts.reason.trim(),
        },
        client,
      );
    } catch (err: any) {
      if (err?.code === '23505') throw errors.conflict('OBJECTION_EXISTS', '该题已提交过异议，每题限一次');
      throw err;
    }
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.studentId,
      actorRole: 'student',
      action: 'objection.create',
      objectType: 'question',
      objectId: opts.questionId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: null,
      after: { reason: opts.reason.trim() },
    });
    return { status: 'submitted' };
  });
}

export async function listObjections(examId: string) {
  const rows = await q<Row>(
    `SELECT o.*, r.name, r.ticket_no, q.no
       FROM objections o
       JOIN exam_rosters r ON r.id = (SELECT roster_id FROM attempts WHERE id = o.attempt_id)
       JOIN questions q ON q.id = o.question_id
      WHERE o.exam_id = $1 ORDER BY o.created_at DESC`,
    [examId],
  );
  return rows.map((o) => ({
    id: o.id,
    attemptId: o.attempt_id,
    questionId: o.question_id,
    no: o.no,
    studentName: o.name,
    ticketNo: o.ticket_no,
    reason: o.reason,
    status: o.status,
    conclusion: o.conclusion,
    createdAt: toIso(o.created_at),
    handledAt: toIso(o.handled_at),
  }));
}

export async function handleObjection(opts: {
  objectionId: string;
  status: 'resolved' | 'rejected';
  conclusion: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.conclusion || opts.conclusion.trim().length < 2) throw errors.validation('请填写处理结论');
  return tx(async (client) => {
    const row = await one<Row>('SELECT * FROM objections WHERE id = $1 FOR UPDATE', [opts.objectionId], client);
    if (!row) throw errors.notFound('异议不存在');
    const now = await (async () => (await client.query('SELECT now() AS now')).rows[0].now as Date)();
    await client.query('UPDATE objections SET status = $2, conclusion = $3, handled_by = $4, handled_at = $5 WHERE id = $1', [
      row.id,
      opts.status,
      opts.conclusion.trim(),
      opts.actorId,
      now,
    ]);
    await insert(
      'notifications',
      {
        id: uuidv7(),
        user_id: row.student_id,
        type: 'objection_handled',
        title: '异议已处理',
        body: opts.conclusion.trim(),
      },
      client,
    );
    const exam = await getExam(row.exam_id, client);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'objection.handle',
      objectType: 'objection',
      objectId: row.id,
      examId: row.exam_id,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { status: row.status },
      after: { status: opts.status, conclusion: opts.conclusion.trim() },
    });
    return { id: row.id, status: opts.status };
  });
}

/** 教师成绩列表 */
export async function teacherResults(examId: string) {
  const rows = await q<Row>(
    `SELECT a.id AS attempt_id, r.name, r.ticket_no, c.name AS class_name,
            a.status, a.submit_type, a.total_score, a.objective_score, a.subjective_score,
            a.grade_status, a.switch_count, a.submitted_at, a.published_at,
            res.id AS result_id, res.version AS result_version
       FROM attempts a
       JOIN exam_rosters r ON r.id = a.roster_id
       LEFT JOIN classes c ON c.id = r.class_id
       LEFT JOIN exam_results res ON res.attempt_id = a.id AND res.superseded_by IS NULL
      WHERE a.exam_id = $1 AND a.status <> 'voided'
      ORDER BY r.ticket_no`,
    [examId],
  );
  return rows.map((r) => ({
    attemptId: r.attempt_id,
    name: r.name,
    ticketNo: r.ticket_no,
    className: r.class_name,
    status: r.status,
    submitType: r.submit_type,
    totalScore: r.total_score === null ? null : Number(r.total_score),
    objectiveScore: r.objective_score === null ? null : Number(r.objective_score),
    subjectiveScore: r.subjective_score === null ? null : Number(r.subjective_score),
    gradeStatus: r.grade_status,
    switchCount: r.switch_count,
    submittedAt: toIso(r.submitted_at),
    publishedAt: toIso(r.published_at),
    resultVersion: r.result_version ?? null,
    published: Boolean(r.result_id),
  }));
}

/** 成绩分析（T7 / AC-T7-03） */
export async function examAnalytics(examId: string) {
  const exam = await getExam(examId);
  const version = await one<{ full_score: number; question_count: number }>(
    'SELECT full_score, question_count FROM paper_versions WHERE id = $1',
    [exam.paper_version_id],
  );
  const fullScore = Number(version?.full_score ?? 0);
  const rows = await q<Row>(
    `SELECT res.total_score, res.objective_score, res.subjective_score, r.class_id, c.name AS class_name
       FROM exam_results res
       JOIN attempts a ON a.id = res.attempt_id
       JOIN exam_rosters r ON r.id = a.roster_id
       LEFT JOIN classes c ON c.id = r.class_id
      WHERE res.exam_id = $1 AND res.superseded_by IS NULL AND res.purged_at IS NULL`,
    [examId],
  );
  const scores = rows.map((r) => Number(r.total_score));
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const max = scores.length ? Math.max(...scores) : 0;
  const min = scores.length ? Math.min(...scores) : 0;
  const passCount = scores.filter((s) => isPassed(s, fullScore)).length;

  // 分数段：按满分百分比十档
  const buckets = Array.from({ length: 10 }, (_, i) => ({ label: `${i * 10}-${i * 10 + 10}%`, count: 0 }));
  for (const s of scores) {
    const pct = fullScore ? (s / fullScore) * 100 : 0;
    const idx = Math.min(9, Math.max(0, Math.floor(pct / 10)));
    buckets[idx].count += 1;
  }

  const perQuestion = await q<Row>(
    `SELECT q.id, q.no, q.type, q.score, COUNT(qs.id)::int AS answered,
            AVG(qs.final_score) AS avg_score,
            SUM(CASE WHEN qs.final_score = q.score THEN 1 ELSE 0 END)::int AS full_marks
       FROM questions q
       LEFT JOIN question_scores qs ON qs.question_id = q.id
      WHERE q.paper_version_id = $1
      GROUP BY q.id, q.no, q.type, q.score ORDER BY q.no`,
    [exam.paper_version_id],
  );

  const options = await q<Row>(
    `SELECT q.id AS question_id, a.value, COUNT(*)::int AS count
       FROM answers a JOIN questions q ON q.id = a.question_id
      WHERE q.paper_version_id = $1 AND q.type IN ('single','multiple')
      GROUP BY q.id, a.value`,
    [exam.paper_version_id],
  );
  const optionMap = new Map<string, Record<string, number>>();
  for (const row of options) {
    const key = row.question_id;
    if (!optionMap.has(key)) optionMap.set(key, {});
    const value = Array.isArray(row.value) ? row.value.join('') : String(row.value ?? '');
    if (!value) continue;
    optionMap.get(key)![value] = (optionMap.get(key)![value] ?? 0) + row.count;
  }

  const byClass = new Map<string, { name: string; scores: number[] }>();
  for (const r of rows) {
    const key = r.class_id ?? 'unknown';
    if (!byClass.has(key)) byClass.set(key, { name: r.class_name ?? '未分班', scores: [] });
    byClass.get(key)!.scores.push(Number(r.total_score));
  }

  const diff = await one<{ total: number; diff: number; pending_review: number; pending_diff: number }>(
    `SELECT
       (SELECT count(*)::int FROM grading_tasks WHERE exam_id = $1 AND status = 'final') AS total,
       (SELECT count(*)::int FROM question_scores qs JOIN grading_tasks t ON t.attempt_id = qs.attempt_id AND t.question_id = qs.question_id
         WHERE t.exam_id = $1 AND qs.diff_flag = true) AS diff,
       (SELECT count(*)::int FROM grading_tasks WHERE exam_id = $1 AND status NOT IN ('final','diff_resolved')) AS pending_review,
       (SELECT count(*)::int FROM question_scores qs JOIN grading_tasks t ON t.attempt_id = qs.attempt_id AND t.question_id = qs.question_id
         WHERE t.exam_id = $1 AND qs.diff_review_status = 'pending') AS pending_diff`,
    [examId],
  );

  return {
    examId,
    title: exam.title,
    fullScore,
    participants: scores.length,
    average: Math.round(avg * 100) / 100,
    max,
    min,
    passRate: scores.length ? Math.round((passCount / scores.length) * 10000) / 100 : 0,
    passScore: passScoreOf(fullScore),
    distribution: buckets,
    perQuestion: perQuestion.map((r) => ({
      questionId: r.id,
      no: r.no,
      type: r.type,
      maxScore: Number(r.score),
      answered: r.answered,
      average: r.avg_score === null ? null : Math.round(Number(r.avg_score) * 100) / 100,
      correctRate: r.answered ? Math.round((r.full_marks / r.answered) * 10000) / 100 : 0,
      optionDistribution: optionMap.get(r.id) ?? {},
    })),
    classComparison: Array.from(byClass.values()).map((c) => ({
      className: c.name,
      count: c.scores.length,
      average: c.scores.length ? Math.round((c.scores.reduce((a, b) => a + b, 0) / c.scores.length) * 100) / 100 : 0,
      passRate: c.scores.length
        ? Math.round((c.scores.filter((s) => isPassed(s, fullScore)).length / c.scores.length) * 10000) / 100
        : 0,
    })),
    aiDiffRate: diff && diff.total > 0 ? Math.round((diff.diff / diff.total) * 10000) / 100 : 0,
    pendingReview: diff?.pending_review ?? 0,
    pendingDiff: diff?.pending_diff ?? 0,
  };
}

/** 管理员授权改分（R-38）：生成新版本、通知学生、写审计 */
export async function adjustResult(opts: {
  examId: string;
  attemptId: string;
  totalScore: number;
  reason: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.reason || opts.reason.trim().length < 2) throw errors.validation('请填写改分原因');
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    const version = await one<{ full_score: number }>('SELECT full_score FROM paper_versions WHERE id = $1', [
      exam.paper_version_id,
    ], client);
    const fullScore = Number(version?.full_score ?? 0);
    if (!Number.isFinite(opts.totalScore) || opts.totalScore < 0 || opts.totalScore > fullScore) {
      throw errors.validation(`总分需在 0~${fullScore} 之间`);
    }
    const attempt = await one<Row>('SELECT * FROM attempts WHERE id = $1 AND exam_id = $2', [opts.attemptId, opts.examId], client);
    if (!attempt) throw errors.notFound('答卷不存在');
    const latest = await one<Row>(
      'SELECT * FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL ORDER BY version DESC LIMIT 1',
      [opts.attemptId],
      client,
    );
    // 发布前：直接改 attempt 总分，发布时以该分数生成 v1 成绩
    if (!latest) {
      if (!['submitted', 'auto_submitted', 'forced_submitted'].includes(attempt.status)) {
        throw errors.conflict('ATTEMPT_LOCKED', '该答卷尚未交卷，无法改分');
      }
      if (attempt.grade_status === 'published') {
        throw errors.conflict('RESULT_VERSION_MISSING', '成绩状态异常，请刷新后重试');
      }
      await client.query('UPDATE attempts SET total_score = $2 WHERE id = $1', [opts.attemptId, opts.totalScore]);
      await auditInTx(client, {
        schoolId: exam.school_id,
        actorId: opts.actorId,
        actorRole: opts.actorRole,
        action: 'result.adjust_prepublish',
        objectType: 'attempt',
        objectId: opts.attemptId,
        examId: opts.examId,
        ip: opts.ip,
        requestId: opts.requestId,
        before: { totalScore: attempt.total_score === null ? null : Number(attempt.total_score) },
        after: { totalScore: opts.totalScore, reason: opts.reason },
      });
      return { prePublish: true, resultId: null, version: 0, totalScore: opts.totalScore };
    }
    const id = uuidv7();
    await insert(
      'exam_results',
      {
        id,
        exam_id: opts.examId,
        attempt_id: opts.attemptId,
        student_id: attempt.student_id,
        total_score: opts.totalScore,
        objective_score: attempt.objective_score ?? 0,
        subjective_score: attempt.subjective_score ?? 0,
        status: 'published',
        version: Number(latest.version) + 1,
        published_by: opts.actorId,
      },
      client,
    );
    await client.query('UPDATE exam_results SET superseded_by = $2 WHERE id = $1', [latest.id, id]);
    await client.query('UPDATE attempts SET total_score = $2, published_at = now() WHERE id = $1', [opts.attemptId, opts.totalScore]);
    await insert(
      'notifications',
      {
        id: uuidv7(),
        user_id: attempt.student_id,
        type: 'result_adjusted',
        title: '成绩已更正',
        body: opts.reason,
      },
      client,
    );
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'result.adjust',
      objectType: 'exam_result',
      objectId: latest.id,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { totalScore: Number(latest.total_score), version: latest.version },
      after: { totalScore: opts.totalScore, version: Number(latest.version) + 1, reason: opts.reason },
    });
    return { resultId: id, version: Number(latest.version) + 1, totalScore: opts.totalScore };
  });
}
