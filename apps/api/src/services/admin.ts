import { DEFAULT_AUDIT_RETENTION_YEARS } from '@exam/shared';
import { insert, one, q, Row, tx, uuidv7 } from '../db.js';
import { errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { env } from '../env.js';
import { toIso } from './common.js';

export async function dashboard(schoolId: string, filters: { from?: string; to?: string; gradeId?: string; classId?: string }) {
  const from = filters.from ? new Date(filters.from) : new Date(Date.now() - 365 * 24 * 3600 * 1000);
  const to = filters.to ? new Date(filters.to) : new Date();
  // 日期筛选传 YYYY-MM-DD 时按整天计算，避免结束日 00:00 截断当天考试
  if (filters.to && /^\d{4}-\d{2}-\d{2}$/.test(filters.to)) to.setHours(23, 59, 59, 999);
  if (filters.from && /^\d{4}-\d{2}-\d{2}$/.test(filters.from)) from.setHours(0, 0, 0, 0);
  const classFilter = filters.classId ? [filters.classId] : null;
  const exams = await q<Row>(
    `SELECT * FROM exams WHERE school_id = $1 AND start_at BETWEEN $2 AND $3
       ${classFilter ? 'AND id IN (SELECT exam_id FROM exam_classes WHERE class_id = $4)' : ''}
      ORDER BY start_at DESC`,
    classFilter ? [schoolId, from, to, filters.classId] : [schoolId, from, to],
  );
  const examIds = exams.map((e) => e.id);

  const counts = await one<{ rosters: number; submitted: number; events: number; alerts: number }>(
    `SELECT
       (SELECT count(*)::int FROM exam_rosters WHERE exam_id = ANY($1::uuid[])) AS rosters,
       (SELECT count(*)::int FROM attempts WHERE exam_id = ANY($1::uuid[]) AND status IN ('submitted','auto_submitted','forced_submitted')) AS submitted,
       (SELECT count(*)::int FROM behavior_events WHERE exam_id = ANY($1::uuid[])) AS events,
       (SELECT count(*)::int FROM exam_alerts WHERE exam_id = ANY($1::uuid[])) AS alerts`,
    [examIds],
  );
  const absent = Math.max(0, (counts?.rosters ?? 0) - (counts?.submitted ?? 0));

  const trend = [] as Array<{ examId: string; title: string; date: string; average: number; participants: number }>;
  for (const exam of exams.slice(0, 12).reverse()) {
    const row = await one<{ avg: number | null; count: number }>(
      `SELECT AVG(total_score) AS avg, count(*)::int AS count FROM exam_results
        WHERE exam_id = $1 AND superseded_by IS NULL AND purged_at IS NULL`,
      [exam.id],
    );
    trend.push({
      examId: exam.id,
      title: exam.title,
      date: exam.start_at.toISOString(),
      average: row?.avg === null || row?.avg === undefined ? 0 : Math.round(Number(row.avg) * 100) / 100,
      participants: row?.count ?? 0,
    });
  }

  const diff = await one<{ total: number; diff: number; completed: number; pending: number }>(
    `SELECT
       (SELECT count(*)::int FROM grading_tasks WHERE exam_id = ANY($1::uuid[]) AND status = 'final') AS total,
       (SELECT count(*)::int FROM question_scores qs JOIN grading_tasks t ON t.attempt_id = qs.attempt_id AND t.question_id = qs.question_id
         WHERE t.exam_id = ANY($1::uuid[]) AND qs.diff_flag) AS diff,
       (SELECT count(*)::int FROM grading_tasks WHERE exam_id = ANY($1::uuid[]) AND status IN ('final','diff_resolved')) AS completed,
       (SELECT count(*)::int FROM grading_tasks WHERE exam_id = ANY($1::uuid[]) AND status NOT IN ('final','diff_resolved')) AS pending`,
    [examIds],
  );

  const eventsByType = await q<Row>(
    `SELECT type, count(*)::int AS count FROM behavior_events WHERE exam_id = ANY($1::uuid[]) GROUP BY type`,
    [examIds],
  );

  const sampling = await one<{ batches: number; samples: number; adjusted: number }>(
    `SELECT
       (SELECT count(*)::int FROM review_sample_batches WHERE exam_id = ANY($1::uuid[])) AS batches,
       (SELECT count(*)::int FROM review_samples WHERE exam_id = ANY($1::uuid[])) AS samples,
       (SELECT count(*)::int FROM review_samples WHERE exam_id = ANY($1::uuid[]) AND status = 'adjusted') AS adjusted`,
    [examIds],
  );

  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    examCount: exams.length,
    participantCount: counts?.submitted ?? 0,
    absentRate: counts?.rosters ? Math.round((absent / counts.rosters) * 10000) / 100 : 0,
    averageTrend: trend,
    behaviorEvents: { total: counts?.events ?? 0, byType: eventsByType.map((e) => ({ type: e.type, count: e.count })) },
    alerts: counts?.alerts ?? 0,
    aiDiffRate: diff && diff.total > 0 ? Math.round((diff.diff / diff.total) * 10000) / 100 : 0,
    reviewCompletion: diff && diff.total + diff.pending > 0 ? Math.round((diff.completed / (diff.total + diff.pending)) * 10000) / 100 : 100,
    sampling: { batches: sampling?.batches ?? 0, samples: sampling?.samples ?? 0, adjusted: sampling?.adjusted ?? 0 },
    capacity: { designPeak: 2000, onlineNow: await onlineCount(schoolId) },
    metricNotes: [
      '及格率 = 总分 ≥ 满分 × 60% 的人数占比',
      '容量口径按单场 2,000 人峰值设计（D11）',
      '看板不含学生答案正文，下钻仅展示成绩与异常次数',
    ],
  };
}

async function onlineCount(schoolId: string): Promise<number> {
  const row = await one<{ count: number }>(
    `SELECT count(DISTINCT a.id)::int AS count FROM attempts a JOIN exams e ON e.id = a.exam_id
      WHERE e.school_id = $1 AND a.status = 'in_progress'`,
    [schoolId],
  );
  return row?.count ?? 0;
}

export async function listAuditLogs(
  schoolId: string,
  filters: { actorId?: string; action?: string; objectType?: string; examId?: string; from?: string; to?: string; limit?: number },
) {
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  const where: string[] = ['school_id = $1'];
  const params: unknown[] = [schoolId];
  if (filters.actorId) {
    params.push(filters.actorId);
    where.push(`actor_id = $${params.length}`);
  }
  if (filters.action) {
    params.push(`%${filters.action}%`);
    where.push(`action ILIKE $${params.length}`);
  }
  if (filters.objectType) {
    params.push(filters.objectType);
    where.push(`object_type = $${params.length}`);
  }
  if (filters.examId) {
    params.push(filters.examId);
    where.push(`exam_id = $${params.length}`);
  }
  if (filters.from) {
    params.push(new Date(filters.from));
    where.push(`occurred_at >= $${params.length}`);
  }
  if (filters.to) {
    params.push(new Date(filters.to));
    where.push(`occurred_at <= $${params.length}`);
  }
  params.push(limit);
  const rows = await q<Row>(
    `SELECT * FROM audit_logs WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id,
    actorId: r.actor_id,
    actorRole: r.actor_role,
    action: r.action,
    objectType: r.object_type,
    objectId: r.object_id,
    examId: r.exam_id,
    ip: r.ip,
    result: r.result,
    before: r.before,
    after: r.after,
    occurredAt: toIso(r.occurred_at),
    hashSelf: r.hash_self,
    hashPrev: r.hash_prev,
  }));
}

export async function getConfigs(schoolId: string) {
  const rows = await q<Row>('SELECT key, value, updated_at FROM system_configs WHERE school_id = $1 ORDER BY key', [schoolId]);
  const configs: Record<string, unknown> = {};
  for (const r of rows) configs[r.key] = r.value;
  return {
    configs,
    admission: {
      passwordMinLength: 8,
      failThreshold: 5,
      lockMinutes: 10,
    },
    ai: {
      provider: env.ai.provider,
      model: env.ai.model,
      modelVersion: env.ai.modelVersion,
      dataPolicyVersion: env.ai.dataPolicyVersion,
      billing: '按量计费',
      redaction: '强制开启：姓名、准考证号、班级、IP、设备标识不传给模型；密钥仅从环境变量读取',
      trace: '模型版本、提示词、请求 ID、原始返回、token 用量、耗时全部留痕',
    },
    noticeVersion: 'v0.6',
  };
}

export async function updateConfig(opts: {
  schoolId: string;
  key: string;
  value: unknown;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!/^[a-z0-9_]{2,40}$/.test(opts.key)) throw errors.validation('配置键不合法');
  return tx(async (client) => {
    const before = await one<Row>('SELECT value FROM system_configs WHERE school_id = $1 AND key = $2', [
      opts.schoolId,
      opts.key,
    ], client);
    await client.query(
      `INSERT INTO system_configs (id, school_id, key, value, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (school_id, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [uuidv7(), opts.schoolId, opts.key, JSON.stringify(opts.value), opts.actorId],
    );
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'config.update',
      objectType: 'system_config',
      objectId: opts.key,
      ip: opts.ip,
      requestId: opts.requestId,
      before: before?.value ?? null,
      after: opts.value,
    });
    return { ok: true };
  });
}

export async function listRetentionPolicies(schoolId: string) {
  const rows = await q<Row>('SELECT * FROM retention_policies WHERE school_id = $1 ORDER BY data_type', [schoolId]);
  return rows.map((r) => ({
    id: r.id,
    dataType: r.data_type,
    retentionMonths: r.retention_months,
    autoDelete: r.auto_delete,
    archiveRequired: r.archive_required,
    updatedAt: toIso(r.updated_at),
    note:
      r.data_type === 'audit_logs'
        ? `审计日志保留 ${Math.round((r.retention_months ?? 36) / 12)} 年（可配置），不随答卷清理`
        : r.data_type === 'behavior_events'
          ? '行为数据单独配置，默认 1 个学年'
          : '答卷与成绩默认保留 12 个月，到期自动清理',
  }));
}

export async function updateRetentionPolicy(opts: {
  schoolId: string;
  dataType: string;
  retentionMonths: number | null;
  autoDelete: boolean;
  archiveRequired: boolean;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!['answers', 'results', 'behavior_events', 'audit_logs'].includes(opts.dataType)) {
    throw errors.validation('数据类型不受支持');
  }
  if (opts.retentionMonths !== null && (opts.retentionMonths < 1 || opts.retentionMonths > 120)) {
    throw errors.validation('保留月数需在 1~120 之间');
  }
  return tx(async (client) => {
    const before = await one<Row>('SELECT * FROM retention_policies WHERE school_id = $1 AND data_type = $2', [
      opts.schoolId,
      opts.dataType,
    ], client);
    await client.query(
      `INSERT INTO retention_policies (id, school_id, data_type, retention_months, auto_delete, archive_required, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (school_id, data_type) DO UPDATE SET retention_months = EXCLUDED.retention_months,
         auto_delete = EXCLUDED.auto_delete, archive_required = EXCLUDED.archive_required,
         updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [uuidv7(), opts.schoolId, opts.dataType, opts.retentionMonths, opts.autoDelete, opts.archiveRequired, opts.actorId],
    );
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'retention.update',
      objectType: 'retention_policy',
      objectId: opts.dataType,
      ip: opts.ip,
      requestId: opts.requestId,
      before: before ?? null,
      after: { retentionMonths: opts.retentionMonths, autoDelete: opts.autoDelete, archiveRequired: opts.archiveRequired },
    });
    return { ok: true };
  });
}

export async function seedDefaultRetention(schoolId: string) {
  const defaults: Array<[string, number, boolean]> = [
    ['answers', 12, true],
    ['results', 12, true],
    ['behavior_events', 12, true],
    ['audit_logs', DEFAULT_AUDIT_RETENTION_YEARS * 12, true],
  ];
  for (const [dataType, months, auto] of defaults) {
    await q(
      `INSERT INTO retention_policies (id, school_id, data_type, retention_months, auto_delete, archive_required)
       VALUES ($1,$2,$3,$4,$5,false) ON CONFLICT (school_id, data_type) DO NOTHING`,
      [uuidv7(), schoolId, dataType, months, auto],
    );
  }
}

function cutoffOf(months: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return d;
}

export async function deletionDryRun(schoolId: string) {
  const policies = await q<Row>('SELECT * FROM retention_policies WHERE school_id = $1', [schoolId]);
  const result = [] as any[];
  for (const p of policies) {
    if (!p.auto_delete || p.retention_months === null) {
      result.push({ dataType: p.data_type, retentionMonths: p.retention_months, eligible: 0, skipped: true, reason: '未开启自动清理或保留期未确认' });
      continue;
    }
    const cutoff = cutoffOf(Number(p.retention_months));
    let count = 0;
    if (p.data_type === 'answers' || p.data_type === 'results') {
      const row = await one<{ count: number }>(
        `SELECT count(*)::int AS count FROM attempts a JOIN exams e ON e.id = a.exam_id
          WHERE e.school_id = $1 AND a.submitted_at IS NOT NULL AND a.submitted_at < $2 AND a.purged_at IS NULL`,
        [schoolId, cutoff],
      );
      count = row?.count ?? 0;
    } else if (p.data_type === 'behavior_events') {
      const row = await one<{ count: number }>(
        `SELECT count(*)::int AS count FROM behavior_events b JOIN exams e ON e.id = b.exam_id
          WHERE e.school_id = $1 AND b.server_received_at < $2`,
        [schoolId, cutoff],
      );
      count = row?.count ?? 0;
    } else {
      const row = await one<{ count: number }>(
        'SELECT count(*)::int AS count FROM audit_logs WHERE school_id = $1 AND occurred_at < $2',
        [schoolId, cutoff],
      );
      count = row?.count ?? 0;
    }
    result.push({ dataType: p.data_type, retentionMonths: p.retention_months, cutoffAt: cutoff.toISOString(), eligible: count, skipped: false });
  }
  return { generatedAt: new Date().toISOString(), policies: result };
}

export async function runDeletion(opts: {
  schoolId: string;
  dataType: 'answers' | 'results' | 'behavior_events' | 'audit_logs';
  actorId: string;
  actorRole: string;
  reason: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.reason || opts.reason.trim().length < 2) throw errors.validation('请填写清理原因');
  const policy = await one<Row>('SELECT * FROM retention_policies WHERE school_id = $1 AND data_type = $2', [
    opts.schoolId,
    opts.dataType,
  ]);
  if (!policy) throw errors.validation('保留策略不存在');
  if (policy.retention_months === null) throw errors.conflict('RETENTION_PENDING', '保留期未确认，禁止清理');
  const cutoff = cutoffOf(Number(policy.retention_months));

  return tx(async (client) => {
    const jobId = uuidv7();
    await insert(
      'deletion_jobs',
      {
        id: jobId,
        data_type: opts.dataType,
        cutoff_at: cutoff,
        status: 'running',
        started_at: new Date(),
        operator_id: opts.actorId,
      },
      client,
    );
    let deleted = 0;
    // 清理放行标记仅在本事务内生效
    await client.query("SELECT set_config('exam.allow_purge','on',true)");
    if (opts.dataType === 'answers' || opts.dataType === 'results') {
      const attempts = await q<Row>(
        `SELECT a.id FROM attempts a JOIN exams e ON e.id = a.exam_id
          WHERE e.school_id = $1 AND a.submitted_at IS NOT NULL AND a.submitted_at < $2 AND a.purged_at IS NULL`,
        [opts.schoolId, cutoff],
        client,
      );
      for (const a of attempts) {
        await client.query('DELETE FROM answers WHERE attempt_id = $1', [a.id]);
        await client.query("UPDATE submissions SET answers_snapshot = '{}'::jsonb, purged_at = now() WHERE attempt_id = $1", [a.id]);
        await client.query('DELETE FROM question_scores WHERE attempt_id = $1', [a.id]);
        await client.query('DELETE FROM grading_tasks WHERE attempt_id = $1', [a.id]);
        await client.query('UPDATE attempts SET purged_at = now(), ip = NULL, user_agent = NULL WHERE id = $1', [a.id]);
        await client.query('UPDATE exam_results SET purged_at = now() WHERE attempt_id = $1', [a.id]);
        deleted += 1;
      }
    } else if (opts.dataType === 'behavior_events') {
      const rows = await client.query(
        `DELETE FROM behavior_events b USING exams e
          WHERE b.exam_id = e.id AND e.school_id = $1 AND b.server_received_at < $2`,
        [opts.schoolId, cutoff],
      );
      deleted = rows.rowCount ?? 0;
    } else {
      const rows = await client.query('DELETE FROM audit_logs WHERE school_id = $1 AND occurred_at < $2', [
        opts.schoolId,
        cutoff,
      ]);
      deleted = rows.rowCount ?? 0;
    }
    await client.query(
      "UPDATE deletion_jobs SET status='succeeded', deleted_count=$2, finished_at=now() WHERE id=$1",
      [jobId, deleted],
    );
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'retention.run',
      objectType: 'deletion_job',
      objectId: jobId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { dataType: opts.dataType, cutoffAt: cutoff.toISOString(), deleted, reason: opts.reason },
    });
    return { jobId, deleted, cutoffAt: cutoff.toISOString() };
  });
}

export async function listDeletionJobs(schoolId: string) {
  const jobs = await q<Row>(
    `SELECT j.*, u.name AS operator_name FROM deletion_jobs j
       LEFT JOIN users u ON u.id = j.operator_id
      WHERE u.school_id = $1 OR j.operator_id IS NULL
      ORDER BY j.created_at DESC LIMIT 100`,
    [schoolId],
  );
  return jobs.map((j) => ({
    id: j.id,
    dataType: j.data_type,
    cutoffAt: toIso(j.cutoff_at),
    status: j.status,
    deletedCount: j.deleted_count,
    startedAt: toIso(j.started_at),
    finishedAt: toIso(j.finished_at),
    error: j.error,
    operatorName: j.operator_name,
  }));
}

/** 管理员查看答卷正文：二次确认 + 原因 + 审计（AC-A2-03） */
export async function revealAttempt(opts: {
  attemptId: string;
  schoolId: string;
  actorId: string;
  actorRole: string;
  reason: string;
  confirm: boolean;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.confirm) throw errors.validation('需二次确认后才能查看答卷正文');
  if (!opts.reason || opts.reason.trim().length < 4) throw errors.validation('请填写查看原因');
  const attempt = await one<Row>('SELECT * FROM attempts WHERE id = $1', [opts.attemptId]);
  if (!attempt) throw errors.notFound('答卷不存在');
  const exam = await one<Row>('SELECT * FROM exams WHERE id = $1 AND school_id = $2', [attempt.exam_id, opts.schoolId]);
  if (!exam) throw errors.forbidden('无权访问该答卷');
  const rows = await q<Row>(
    `SELECT q.no, q.type, q.stem, q.score, a.value, qs.final_score
       FROM questions q
       LEFT JOIN answers a ON a.question_id = q.id AND a.attempt_id = $2
       LEFT JOIN question_scores qs ON qs.question_id = q.id AND qs.attempt_id = $2
      WHERE q.paper_version_id = $1 ORDER BY q.no`,
    [attempt.paper_version_id, opts.attemptId],
  );
  await tx(async (client) => {
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'answer.reveal',
      objectType: 'attempt',
      objectId: opts.attemptId,
      examId: attempt.exam_id,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { reason: opts.reason.trim() },
    });
  });
  return {
    attemptId: opts.attemptId,
    examId: attempt.exam_id,
    answers: rows.map((r) => ({
      no: r.no,
      type: r.type,
      stem: r.stem,
      maxScore: Number(r.score),
      value: r.value,
      finalScore: r.final_score === null ? null : Number(r.final_score),
    })),
  };
}
