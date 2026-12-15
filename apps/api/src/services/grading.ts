import type pg from 'pg';
import {
  buildGradingPayload,
  buildPrompt,
  detectInjection,
  diffRatio,
  findIdentityKeys,
  PROMPT_SYSTEM,
  PROMPT_TEMPLATE_NAME,
  PROMPT_TEMPLATE_VERSION,
  validateAiOutput,
  type AiRubric,
} from '@exam/shared';
import { createHash } from 'node:crypto';
import { dbNow, insert, one, q, Row, tx, uuidv7 } from '../db.js';
import { env } from '../env.js';
import { errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { getAiProvider, AiProviderError, redactSecrets } from '../ai/provider.js';
import { getExam, getPolicy, recomputeAttemptTotals, toIso } from './common.js';

async function ensurePromptTemplate(client: pg.PoolClient): Promise<{ id: string; hash: string }> {
  const hash = `sha256:${createHash('sha256').update(PROMPT_SYSTEM).digest('hex')}`;
  const existing = await one<{ id: string; hash: string }>(
    'SELECT id, hash FROM ai_prompt_templates WHERE name = $1 AND version = $2',
    [PROMPT_TEMPLATE_NAME, PROMPT_TEMPLATE_VERSION],
    client,
  );
  if (existing) return existing;
  const id = uuidv7();
  await insert(
    'ai_prompt_templates',
    {
      id,
      name: PROMPT_TEMPLATE_NAME,
      version: PROMPT_TEMPLATE_VERSION,
      content: PROMPT_SYSTEM,
      hash,
      active: true,
    },
    client,
  );
  return { id, hash };
}

interface TaskContext {
  task: Row;
  attempt: Row;
  question: Row;
  rubrics: Array<{ id: string; description: string; score: number }>;
  answerText: string;
  score: Row;
}

async function loadTaskContext(taskId: string): Promise<TaskContext> {
  const task = await one<Row>('SELECT * FROM grading_tasks WHERE id = $1', [taskId]);
  if (!task) throw errors.notFound('评分任务不存在');
  const attempt = await one<Row>('SELECT * FROM attempts WHERE id = $1', [task.attempt_id]);
  const question = await one<Row>('SELECT * FROM questions WHERE id = $1', [task.question_id]);
  const rubrics = await q<{ id: string; description: string; score: number }>(
    'SELECT id, description, score FROM rubrics WHERE question_id = $1 ORDER BY seq ASC',
    [task.question_id],
  );
  const answer = await one<Row>('SELECT value FROM answers WHERE attempt_id = $1 AND question_id = $2', [
    task.attempt_id,
    task.question_id,
  ]);
  const score = await one<Row>('SELECT * FROM question_scores WHERE attempt_id = $1 AND question_id = $2', [
    task.attempt_id,
    task.question_id,
  ]);
  if (!attempt || !question || !score) throw errors.notFound('评分上下文缺失');
  return {
    task,
    attempt,
    question,
    rubrics: rubrics.map((r) => ({ id: r.id, description: r.description, score: Number(r.score) })),
    answerText: typeof answer?.value === 'string' ? answer.value : JSON.stringify(answer?.value ?? ''),
    score,
  };
}

/**
 * AI 建议分任务（Worker 调用）：
 * 只产出建议，不写最终分；任何失败都转人工，绝不阻塞考试与发布以外的流程。
 */
export async function runAiGradingTask(taskId: string): Promise<{ status: string; score?: number }> {
  const ctx = await loadTaskContext(taskId);
  if (['final', 'confirmed', 'diff_pending'].includes(ctx.task.status)) {
    return { status: 'skipped' };
  }
  if (ctx.rubrics.length === 0) {
    await q("UPDATE grading_tasks SET status='manual_required', ai_status='skipped', updated_at=now() WHERE id=$1", [taskId]);
    return { status: 'manual_required' };
  }

  // 防提示注入：命中即强制人工，不采用 AI 建议分（R-34）
  const injection = detectInjection(ctx.answerText);
  if (injection.suspected) {
    await q(
      "UPDATE grading_tasks SET status='manual_required', ai_status='skipped_injection', suspected_injection=true, error_code='SUSPECTED_INJECTION', updated_at=now() WHERE id=$1",
      [taskId],
    );
    return { status: 'manual_required' };
  }

  const payload = buildGradingPayload({
    stem: ctx.question.stem,
    type: ctx.question.type,
    maxScore: Number(ctx.question.score),
    rubrics: ctx.rubrics as AiRubric[],
    studentAnswer: ctx.answerText,
  });

  // 运行期自检：请求体不得出现身份字段（R-29b）
  const leaked = findIdentityKeys(payload);
  if (leaked.length > 0) {
    await q(
      "UPDATE grading_tasks SET status='manual_required', ai_status='failed', error_code='PAYLOAD_PII_BLOCKED', updated_at=now() WHERE id=$1",
      [taskId],
    );
    return { status: 'manual_required' };
  }

  const prompt = buildPrompt(payload);
  const provider = getAiProvider();
  const promptMeta = await tx((client) => ensurePromptTemplate(client));
  const inputDigest = `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;

  let call;
  try {
    call = await provider.grade(payload, prompt, PROMPT_SYSTEM);
  } catch (err) {
    const aiError = err instanceof AiProviderError ? err : null;
    const errorCode = aiError?.code ?? 'AI_PROVIDER_ERROR';
    const errorMessage = redactSecrets((err as Error)?.message ?? String(err)).slice(0, 500);
    await tx(async (client) => {
      await insert(
        'ai_invocations',
        {
          id: uuidv7(),
          grading_task_id: taskId,
          provider: provider.name,
          model: provider.model,
          model_version: provider.modelVersion,
          prompt_template_id: promptMeta.id,
          prompt_hash: promptMeta.hash,
          input_digest: inputDigest,
          input_excerpt: payload.studentAnswer.slice(0, 240),
          flags: {
            payloadContainsPII: false,
            attempts: aiError?.attempts ?? 1,
            httpStatus: aiError?.httpStatus ?? null,
            retryable: aiError?.retryable ?? false,
            errorMessage,
          },
          provider_request_id: aiError?.providerRequestId ?? null,
          data_policy_version: env.ai.dataPolicyVersion,
          latency_ms: aiError?.latencyMs ?? 0,
          status: 'failed',
          error_code: errorCode,
        },
        client,
      );
      await client.query(
        "UPDATE grading_tasks SET status='manual_required', ai_status='failed', error_code=$2, updated_at=now() WHERE id=$1",
        [taskId, errorCode],
      );
    });
    return { status: 'manual_required' };
  }

  const validation = validateAiOutput(call.parsed, ctx.rubrics);
  const maxScore = Number(ctx.question.score);

  return tx(async (client) => {
    const invocationId = uuidv7();
    if (!validation.ok || !validation.output) {
      await insert(
        'ai_invocations',
        {
          id: invocationId,
          grading_task_id: taskId,
          provider: call.provider,
          model: call.model,
          model_version: call.modelVersion,
          prompt_template_id: promptMeta.id,
          prompt_hash: promptMeta.hash,
          input_digest: inputDigest,
          input_excerpt: payload.studentAnswer.slice(0, 240),
          raw_output: call.rawText.slice(0, 20_000),
          parsed_output: call.parsed ?? null,
          flags: { payloadContainsPII: false, invalid: true, reason: validation.reason, attempts: call.attempts ?? 1 },
          provider_request_id: call.providerRequestId,
          data_policy_version: env.ai.dataPolicyVersion,
          cost_micros: call.costMicros,
          latency_ms: call.latencyMs,
          token_usage: call.tokenUsage,
          status: 'invalid',
          error_code: 'AI_OUTPUT_INVALID',
        },
        client,
      );
      await client.query(
        "UPDATE grading_tasks SET status='manual_required', ai_status='invalid', error_code='AI_OUTPUT_INVALID', updated_at=now() WHERE id=$1",
        [taskId],
      );
      return { status: 'invalid' };
    }

    const output = validation.output;
    const suggested = Math.min(maxScore, Math.max(0, output.derivedScore));
    const hitIds = output.hits.filter((h) => h.hit).map((h) => h.rubricId);
    await insert(
      'ai_invocations',
      {
        id: invocationId,
        grading_task_id: taskId,
        provider: call.provider,
        model: call.model,
        model_version: call.modelVersion,
        prompt_template_id: promptMeta.id,
        prompt_hash: promptMeta.hash,
        input_digest: inputDigest,
        input_excerpt: payload.studentAnswer.slice(0, 240),
        raw_output: call.rawText.slice(0, 20_000),
        parsed_output: call.parsed,
        flags: {
          payloadContainsPII: false,
          lowConfidence: output.lowConfidence,
          scoreMismatch: output.scoreMismatch,
          attempts: call.attempts ?? 1,
        },
        provider_request_id: call.providerRequestId,
        data_policy_version: env.ai.dataPolicyVersion,
        cost_micros: call.costMicros,
        latency_ms: call.latencyMs,
        token_usage: call.tokenUsage,
        status: 'succeeded',
      },
      client,
    );
    await client.query(
      `UPDATE question_scores
          SET ai_suggested_score = $3, ai_confidence = $4, ai_hit_rubric_ids = $5, updated_at = now()
        WHERE attempt_id = $1 AND question_id = $2`,
      [ctx.attempt.id, ctx.question.id, suggested, output.confidence, JSON.stringify(hitIds)],
    );
    await client.query(
      "UPDATE grading_tasks SET status='ai_suggested', ai_status='succeeded', error_code=NULL, updated_at=now() WHERE id=$1",
      [taskId],
    );
    return { status: 'ai_suggested', score: suggested };
  });
}

/** 教师确认分数（R-30/R-31） */
export async function confirmScore(opts: {
  taskId: string;
  score: number;
  hitRubricIds?: string[];
  comment?: string;
  reason?: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const task = await one<Row>('SELECT * FROM grading_tasks WHERE id = $1 FOR UPDATE', [opts.taskId], client);
    if (!task) throw errors.notFound('评分任务不存在');
    const attempt = await one<Row>('SELECT * FROM attempts WHERE id = $1 FOR UPDATE', [task.attempt_id], client);
    if (!attempt) throw errors.notFound('答卷不存在');
    if (attempt.status === 'voided') throw errors.conflict('ATTEMPT_VOIDED', '答卷已作废');
    if (!['submitted', 'auto_submitted', 'forced_submitted'].includes(attempt.status)) {
      throw errors.conflict('ATTEMPT_LOCKED', '该答卷尚未交卷');
    }
    const scoreRow = await one<Row>('SELECT * FROM question_scores WHERE attempt_id = $1 AND question_id = $2', [
      task.attempt_id,
      task.question_id,
    ], client);
    const question = await one<Row>('SELECT * FROM questions WHERE id = $1', [task.question_id], client);
    if (!scoreRow || !question) throw errors.notFound('题目评分记录不存在');
    const maxScore = Number(scoreRow.max_score);
    if (!Number.isFinite(opts.score) || opts.score < 0 || opts.score > maxScore) {
      throw errors.validation(`分数需在 0~${maxScore} 之间`);
    }
    const rubrics = await q<{ id: string }>('SELECT id FROM rubrics WHERE question_id = $1', [task.question_id], client);
    const validIds = new Set(rubrics.map((r) => r.id));
    const hitIds = (opts.hitRubricIds ?? []).filter((id) => validIds.has(id));
    if (hitIds.length !== (opts.hitRubricIds ?? []).length) {
      throw errors.validation('命中采分点不属于本题');
    }
    const exam = await getExam(attempt.exam_id, client);
    const policy = await getPolicy(attempt.exam_id, client);

    const aiScore = scoreRow.ai_suggested_score === null ? null : Number(scoreRow.ai_suggested_score);
    let ratio: number | null = null;
    let needReview = false;
    if (aiScore !== null && !task.suspected_injection) {
      ratio = diffRatio(opts.score, aiScore, maxScore);
      needReview = ratio > Number(policy.diff_threshold);
    }
    const now = await dbNow(client);

    await client.query(
      `UPDATE question_scores
          SET teacher_score = $3, final_score = $3, confirmed_by = $4, confirmed_at = $5,
              diff_flag = $6, diff_ratio = $7, diff_review_status = $8, updated_at = $5, version = version + 1
        WHERE attempt_id = $1 AND question_id = $2`,
      [
        attempt.id,
        task.question_id,
        opts.score,
        opts.actorId,
        now,
        needReview,
        ratio,
        needReview ? 'pending' : 'none',
      ],
    );
    await client.query(
      'UPDATE grading_tasks SET status = $2, assignee_id = $3, updated_at = $4 WHERE id = $1',
      [task.id, needReview ? 'diff_pending' : 'final', opts.actorId, now],
    );
    await insert(
      'grading_history',
      {
        id: uuidv7(),
        question_score_id: scoreRow.id,
        attempt_id: attempt.id,
        question_id: task.question_id,
        actor_id: opts.actorId,
        actor_role: opts.actorRole,
        action: needReview ? 'teacher_confirm_diff_pending' : 'teacher_confirm',
        old_score: scoreRow.final_score,
        new_score: opts.score,
        reason: opts.comment ?? opts.reason ?? '教师确认',
      },
      client,
    );
    await recomputeAttemptTotals(client, attempt.id);
    await refreshGradeStatus(client, attempt.id);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'grading.confirm',
      objectType: 'grading_task',
      objectId: task.id,
      examId: attempt.exam_id,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { finalScore: scoreRow.final_score, aiScore },
      after: { finalScore: opts.score, diffRatio: ratio, diffReviewStatus: needReview ? 'pending' : 'none' },
    });

    const next = await one<Row>(
      `SELECT id FROM grading_tasks
        WHERE exam_id = $1 AND status IN ('pending','ai_running','ai_suggested','manual_required') AND id <> $2
        ORDER BY created_at ASC LIMIT 1`,
      [attempt.exam_id, task.id],
    );
    return {
      taskId: task.id,
      finalScore: opts.score,
      maxScore,
      aiSuggestedScore: aiScore,
      diffFlag: needReview,
      diffRatio: ratio ?? 0,
      diffReviewStatus: needReview ? 'pending' : 'none',
      diffReviewRequired: needReview,
      eligibleForPublish: !needReview,
      nextTaskId: next?.id ?? null,
    };
  });
}

async function refreshGradeStatus(client: pg.PoolClient, attemptId: string) {
  const row = await one<{ pending: number; diff: number }>(
    `SELECT
       (SELECT count(*)::int FROM grading_tasks WHERE attempt_id = $1 AND status NOT IN ('final','diff_resolved')) AS pending,
       (SELECT count(*)::int FROM question_scores WHERE attempt_id = $1 AND diff_review_status = 'pending') AS diff`,
    [attemptId],
    client,
  );
  const status = !row || row.pending > 0 || row.diff > 0 ? 'pending_review' : 'reviewed';
  await client.query('UPDATE attempts SET grade_status = $2 WHERE id = $1', [attemptId, status]);
}

/** 差异强制复核（R-31/R-32）：发布硬门禁 */
export async function diffReview(opts: {
  taskId: string;
  decision: 'accept_teacher' | 'adjust';
  finalScore?: number;
  reason: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.reason || opts.reason.trim().length < 2) throw errors.validation('请填写复核理由');
  return tx(async (client) => {
    const task = await one<Row>('SELECT * FROM grading_tasks WHERE id = $1 FOR UPDATE', [opts.taskId], client);
    if (!task) throw errors.notFound('评分任务不存在');
    const scoreRow = await one<Row>(
      'SELECT * FROM question_scores WHERE attempt_id = $1 AND question_id = $2 FOR UPDATE',
      [task.attempt_id, task.question_id],
      client,
    );
    if (!scoreRow) throw errors.notFound('评分记录不存在');
    if (scoreRow.diff_review_status === 'resolved') {
      // 幂等：重复提交相同结论直接返回
      return { taskId: task.id, diffReviewStatus: 'resolved', finalScore: Number(scoreRow.final_score) };
    }
    if (scoreRow.diff_review_status !== 'pending') {
      throw errors.conflict('DIFF_REVIEW_PENDING', '该题无需差异复核');
    }
    const maxScore = Number(scoreRow.max_score);
    const teacherScore = Number(scoreRow.teacher_score ?? scoreRow.final_score ?? 0);
    const final = opts.decision === 'adjust' ? Number(opts.finalScore) : teacherScore;
    if (!Number.isFinite(final) || final < 0 || final > maxScore) {
      throw errors.validation(`复核分数需在 0~${maxScore} 之间`);
    }
    const now = await dbNow(client);
    await client.query(
      `UPDATE question_scores
          SET final_score = $3, diff_review_status = 'resolved', diff_reviewed_by = $4, diff_reviewed_at = $5,
              updated_at = $5, version = version + 1
        WHERE attempt_id = $1 AND question_id = $2`,
      [task.attempt_id, task.question_id, final, opts.actorId, now],
    );
    await client.query("UPDATE grading_tasks SET status='final', updated_at=$2 WHERE id=$1", [task.id, now]);
    await insert(
      'grading_history',
      {
        id: uuidv7(),
        question_score_id: scoreRow.id,
        attempt_id: task.attempt_id,
        question_id: task.question_id,
        actor_id: opts.actorId,
        actor_role: opts.actorRole,
        action: opts.decision === 'adjust' ? 'diff_review_adjust' : 'diff_review_accept',
        old_score: scoreRow.final_score,
        new_score: final,
        reason: opts.reason,
      },
      client,
    );
    await recomputeAttemptTotals(client, task.attempt_id);
    await refreshGradeStatus(client, task.attempt_id);
    const exam = await getExam(task.exam_id, client);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'grading.diff_review',
      objectType: 'grading_task',
      objectId: task.id,
      examId: task.exam_id,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { finalScore: scoreRow.final_score, status: 'pending' },
      after: { finalScore: final, decision: opts.decision, reason: opts.reason },
    });
    return { taskId: task.id, diffReviewStatus: 'resolved', finalScore: final };
  });
}

/** 阅卷队列 */
export async function gradingQueue(examId: string, by: 'question' | 'student' = 'question') {
  const tasks = await q<Row>(
    `SELECT t.*, q.no, q.type, q.stem, q.score AS max_score, qr.name, qr.ticket_no,
            qs.teacher_score, qs.final_score, qs.ai_suggested_score, qs.ai_confidence,
            qs.ai_hit_rubric_ids, qs.diff_flag, qs.diff_ratio, qs.diff_review_status,
            r.value AS answer_value
       FROM grading_tasks t
       JOIN attempts a ON a.id = t.attempt_id
       JOIN exam_rosters qr ON qr.id = a.roster_id
       JOIN questions q ON q.id = t.question_id
       JOIN question_scores qs ON qs.attempt_id = t.attempt_id AND qs.question_id = t.question_id
       LEFT JOIN answers r ON r.attempt_id = t.attempt_id AND r.question_id = t.question_id
      WHERE t.exam_id = $1
      ORDER BY t.status = 'diff_pending' DESC, t.created_at ASC`,
    [examId],
  );
  const rubrics = await q<Row>(
    `SELECT r.* FROM rubrics r WHERE r.question_id = ANY($1::uuid[]) ORDER BY r.seq ASC`,
    [tasks.map((t) => t.question_id)],
  );
  const rubricMap = new Map<string, Row[]>();
  for (const r of rubrics) {
    if (!rubricMap.has(r.question_id)) rubricMap.set(r.question_id, []);
    rubricMap.get(r.question_id)!.push(r);
  }
  const items = tasks.map((t) => ({
    taskId: t.id,
    attemptId: t.attempt_id,
    questionId: t.question_id,
    no: t.no,
    type: t.type,
    stem: t.stem,
    maxScore: Number(t.max_score),
    studentName: t.name,
    ticketNo: t.ticket_no,
    answer: t.answer_value,
    status: t.status,
    aiStatus: t.ai_status,
    suspectedInjection: t.suspected_injection,
    aiSuggestedScore: t.ai_suggested_score === null ? null : Number(t.ai_suggested_score),
    aiConfidence: t.ai_confidence === null ? null : Number(t.ai_confidence),
    aiHitRubricIds: t.ai_hit_rubric_ids ?? [],
    teacherScore: t.teacher_score === null ? null : Number(t.teacher_score),
    finalScore: t.final_score === null ? null : Number(t.final_score),
    diffFlag: t.diff_flag,
    diffRatio: t.diff_ratio === null ? null : Number(t.diff_ratio),
    diffReviewStatus: t.diff_review_status,
    rubrics: (rubricMap.get(t.question_id) ?? []).map((r) => ({ id: r.id, seq: r.seq, description: r.description, score: Number(r.score) })),
  }));
  const summary = {
    total: items.length,
    pending: items.filter((i) => ['pending', 'ai_running', 'ai_suggested', 'manual_required'].includes(i.status)).length,
    diffPending: items.filter((i) => i.diffReviewStatus === 'pending').length,
    injection: items.filter((i) => i.suspectedInjection).length,
    confirmed: items.filter((i) => ['final', 'diff_pending', 'diff_resolved'].includes(i.status)).length,
  };
  if (by === 'student') {
    const byStudent = new Map<string, typeof items>();
    for (const item of items) {
      const key = item.attemptId;
      if (!byStudent.has(key)) byStudent.set(key, []);
      byStudent.get(key)!.push(item);
    }
    return { summary, groups: Array.from(byStudent.entries()).map(([attemptId, list]) => ({ attemptId, items: list })) };
  }
  return { summary, items };
}

export async function aiInvocationDetail(invocationId: string) {
  const row = await one<Row>('SELECT * FROM ai_invocations WHERE id = $1', [invocationId]);
  if (!row) throw errors.notFound('AI 调用记录不存在');
  return {
    id: row.id,
    gradingTaskId: row.grading_task_id,
    provider: row.provider,
    model: row.model,
    modelVersion: row.model_version,
    promptTemplateId: row.prompt_template_id,
    promptHash: row.prompt_hash,
    inputDigest: row.input_digest,
    inputExcerpt: row.input_excerpt,
    payloadContainsPII: Boolean(row.flags?.payloadContainsPII),
    providerRequestId: row.provider_request_id,
    dataPolicyVersion: row.data_policy_version,
    costMicros: row.cost_micros,
    latencyMs: row.latency_ms,
    tokenUsage: row.token_usage,
    parsedOutput: row.parsed_output,
    rawOutput: row.raw_output,
    flags: row.flags,
    status: row.status,
    errorCode: row.error_code,
    createdAt: toIso(row.created_at),
  };
}

export async function aiInvocationsForTask(taskId: string) {
  const rows = await q<Row>('SELECT * FROM ai_invocations WHERE grading_task_id = $1 ORDER BY created_at DESC', [taskId]);
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    model: row.model,
    modelVersion: row.model_version,
    promptTemplateId: row.prompt_template_id,
    promptHash: row.prompt_hash,
    inputDigest: row.input_digest,
    inputExcerpt: row.input_excerpt,
    payloadContainsPII: Boolean(row.flags?.payloadContainsPII),
    providerRequestId: row.provider_request_id,
    dataPolicyVersion: row.data_policy_version,
    costMicros: row.cost_micros,
    latencyMs: row.latency_ms,
    tokenUsage: row.token_usage,
    parsedOutput: row.parsed_output,
    rawOutput: row.raw_output,
    flags: row.flags,
    status: row.status,
    errorCode: row.error_code,
    createdAt: toIso(row.created_at),
  }));
}

/** 管理员抽查：随机抽取已确认的主观题评分 */
export async function drawReviewSamples(opts: {
  examId: string;
  ratio: number;
  scope: 'confirmed' | 'diff_samples';
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!(opts.ratio > 0 && opts.ratio <= 0.5)) throw errors.validation('抽查比例需在 5%~50% 之间');
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    const filter = opts.scope === 'diff_samples' ? 'AND qs.diff_flag = true' : '';
    const rows = await q<Row>(
      `SELECT qs.attempt_id, qs.question_id, qs.final_score
         FROM question_scores qs
         JOIN grading_tasks t ON t.attempt_id = qs.attempt_id AND t.question_id = qs.question_id
         JOIN questions q ON q.id = qs.question_id
        WHERE t.exam_id = $1 AND t.status = 'final' AND q.type IN ('analysis','comprehensive','program')
          AND qs.final_score IS NOT NULL ${filter}
        ORDER BY random()`,
      [opts.examId],
      client,
    );
    const sampleSize = Math.max(1, Math.ceil(rows.length * opts.ratio));
    const picked = rows.slice(0, Math.min(sampleSize, rows.length));
    if (picked.length === 0) throw errors.validation('当前没有可抽查的已确认评分');
    const roundRow = await one<{ round: number }>(
      'SELECT COALESCE(MAX(sample_round), 0) + 1 AS round FROM review_samples WHERE exam_id = $1',
      [opts.examId],
      client,
    );
    const round = roundRow?.round ?? 1;
    const batchId = uuidv7();
    await insert(
      'review_sample_batches',
      {
        id: batchId,
        exam_id: opts.examId,
        ratio: opts.ratio,
        sample_size: picked.length,
        drawn_by: opts.actorId,
        status: 'drawn',
      },
      client,
    );
    for (const row of picked) {
      await insert(
        'review_samples',
        {
          id: uuidv7(),
          exam_id: opts.examId,
          attempt_id: row.attempt_id,
          question_id: row.question_id,
          batch_id: batchId,
          sample_round: round,
          status: 'pending',
          original_score: row.final_score,
        },
        client,
      );
    }
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'sampling.draw',
      objectType: 'review_batch',
      objectId: batchId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { ratio: opts.ratio, sampleSize: picked.length, scope: opts.scope },
    });
    return { batchId, sampleSize: picked.length, total: rows.length, ratio: opts.ratio };
  });
}

export async function submitReviewSample(opts: {
  sampleId: string;
  status: 'passed' | 'adjusted' | 'voided';
  reviewedScore?: number;
  conclusion: string;
  reason?: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.conclusion || opts.conclusion.trim().length < 2) throw errors.validation('请填写抽查结论');
  return tx(async (client) => {
    const sample = await one<Row>('SELECT * FROM review_samples WHERE id = $1 FOR UPDATE', [opts.sampleId], client);
    if (!sample) throw errors.notFound('抽查记录不存在');
    if (sample.status !== 'pending') throw errors.conflict('SAMPLE_ALREADY_COMPLETED', '该抽查记录已完成');
    const scoreRow = await one<Row>(
      'SELECT * FROM question_scores WHERE attempt_id = $1 AND question_id = $2',
      [sample.attempt_id, sample.question_id],
      client,
    );
    if (!scoreRow) throw errors.notFound('评分记录不存在');
    const now = await dbNow(client);
    const original = Number(scoreRow.final_score);
    let reviewed = original;
    let ratio = 0;
    if (opts.status === 'adjusted') {
      const max = Number(scoreRow.max_score);
      reviewed = Number(opts.reviewedScore);
      if (!Number.isFinite(reviewed) || reviewed < 0 || reviewed > max) {
        throw errors.validation(`调整分数需在 0~${max} 之间`);
      }
      ratio = diffRatio(reviewed, original, max);
      await client.query(
        'UPDATE question_scores SET final_score = $3, updated_at = $4, version = version + 1 WHERE attempt_id = $1 AND question_id = $2',
        [sample.attempt_id, sample.question_id, reviewed, now],
      );
      await insert(
        'grading_history',
        {
          id: uuidv7(),
          question_score_id: scoreRow.id,
          attempt_id: sample.attempt_id,
          question_id: sample.question_id,
          actor_id: opts.actorId,
          actor_role: opts.actorRole,
          action: 'admin_sample_adjust',
          old_score: original,
          new_score: reviewed,
          reason: opts.reason ?? opts.conclusion,
        },
        client,
      );
      await recomputeAttemptTotals(client, sample.attempt_id);
    }
    await client.query(
      `UPDATE review_samples
          SET status = $2, reviewer_id = $3, reviewed_score = $4, diff_ratio = $5,
              conclusion = $6, reason = $7, completed_at = $8
        WHERE id = $1`,
      [opts.sampleId, opts.status, opts.actorId, reviewed, ratio, opts.conclusion, opts.reason ?? null, now],
    );
    const exam = await getExam(sample.exam_id, client);
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'sampling.submit',
      objectType: 'review_sample',
      objectId: opts.sampleId,
      examId: sample.exam_id,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { score: original, status: 'pending' },
      after: { score: reviewed, status: opts.status, conclusion: opts.conclusion },
    });
    if (opts.status === 'adjusted') {
      await republishAfterAdjustment(client, sample.attempt_id, opts.actorId);
    }
    return { sampleId: sample.id, status: opts.status, originalScore: original, reviewedScore: reviewed };
  });
}

/** 发布后调整分数：生成新的成绩版本并通知学生（R-38） */
async function republishAfterAdjustment(client: pg.PoolClient, attemptId: string, actorId: string) {
  const attempt = await one<Row>('SELECT * FROM attempts WHERE id = $1', [attemptId], client);
  if (!attempt?.published_at) return;
  const latest = await one<Row>(
    'SELECT * FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL ORDER BY version DESC LIMIT 1',
    [attemptId],
    client,
  );
  if (!latest) return;
  const version = Number(latest.version) + 1;
  const id = uuidv7();
  await insert(
    'exam_results',
    {
      id,
      exam_id: attempt.exam_id,
      attempt_id: attemptId,
      student_id: attempt.student_id,
      total_score: attempt.total_score ?? 0,
      objective_score: attempt.objective_score ?? 0,
      subjective_score: attempt.subjective_score ?? 0,
      status: 'published',
      version,
      published_by: actorId,
    },
    client,
  );
  await client.query('UPDATE exam_results SET superseded_by = $2 WHERE id = $1', [latest.id, id]);
  await client.query('UPDATE attempts SET published_at = now() WHERE id = $1', [attemptId]);
  await insert(
    'notifications',
    {
      id: uuidv7(),
      user_id: attempt.student_id,
      type: 'result_updated',
      title: '成绩已更新',
      body: '你的成绩经复核后已更新，请查看最新成绩。',
    },
    client,
  );
}

export async function samplingSummary(examId: string) {
  const batches = await q<Row>(
    `SELECT b.*, u.name AS drawn_by_name,
            (SELECT count(*)::int FROM review_samples s WHERE s.batch_id = b.id) AS total,
            (SELECT count(*)::int FROM review_samples s WHERE s.batch_id = b.id AND s.status <> 'pending') AS completed,
            (SELECT count(*)::int FROM review_samples s WHERE s.batch_id = b.id AND s.status = 'adjusted') AS adjusted
       FROM review_sample_batches b LEFT JOIN users u ON u.id = b.drawn_by
      WHERE b.exam_id = $1 ORDER BY b.drawn_at DESC`,
    [examId],
  );
  return batches.map((b) => ({
    id: b.id,
    ratio: Number(b.ratio),
    sampleSize: b.sample_size,
    drawnBy: b.drawn_by_name ?? b.drawn_by,
    drawnAt: toIso(b.drawn_at),
    status: b.status,
    total: b.total,
    completed: b.completed,
    adjusted: b.adjusted,
    note: b.note,
  }));
}
