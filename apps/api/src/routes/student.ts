import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { one, q, uuidv7 } from '../db.js';
import { AppError, errors, ok } from '../http/errors.js';
import { assertStudentOwnsAttempt, requireStudent } from '../auth.js';
import { acceptConsent } from '../services/admission.js';
import {
  buildBundle,
  heartbeat,
  recordBehaviorEvents,
  saveAnswers,
  startAttempt,
  statusOf,
  submitAttempt,
} from '../services/attempt.js';
import { createObjection, studentResult } from '../services/result.js';
import { listNotifications, markAllNotificationsRead, markNotificationRead } from '../services/notifications.js';
import { openSse, SSE_CHANNEL } from '../sse.js';
import { env } from '../env.js';

const consentSchema = z.object({
  accepted: z.boolean(),
  noticeVersion: z.string().max(20).optional(),
  aiNoticeVersion: z.string().max(40).optional(),
});

const mutationSchema = z.object({
  questionId: z.string().uuid(),
  value: z.unknown(),
  clientSeq: z.number().int().nonnegative(),
  clientUpdatedAt: z.string().min(4),
  clientMutationId: z.string().min(4).max(120),
  flagged: z.boolean().optional(),
});

const saveSchema = z.object({
  baseRevision: z.number().int().nonnegative().optional(),
  mutations: z.array(mutationSchema).max(200),
});

const behaviorSchema = z.object({
  events: z
    .array(
      z.object({
        clientEventId: z.string().min(4).max(120),
        type: z.string().max(30),
        startedAt: z.string().min(4),
        endedAt: z.string().min(4).optional().nullable(),
        durationMs: z.number().int().nonnegative().optional(),
      }),
    )
    .max(30),
});

const submitSchema = z.object({
  submissionId: z.string().min(4).max(120).optional(),
  submitType: z.enum(['manual', 'auto', 'forced']).optional(),
  clientSubmittedAt: z.string().optional(),
  finalMutations: z.array(mutationSchema).max(200).optional(),
});

/** 开考请求体：要求客户端明确身份设备信息，缺字段时返回字段级错误 */
const attemptSchema = z.object({
  clientId: z.string().min(1).max(120),
  deviceLabel: z.string().max(120).optional(),
  timezone: z.string().max(80).optional(),
  clientStartedAt: z.string().max(40).optional(),
});

async function requireOwnedAttempt(req: any, attemptId: string) {
  const actor = await requireStudent(req);
  await assertStudentOwnsAttempt(actor, attemptId);
  return actor;
}

export async function studentRoutes(app: FastifyInstance) {
  app.get('/api/v1/student/session', async (req, reply) => {
    const actor = await requireStudent(req);
    const attempt = actor.session.attempt_id
      ? await one('SELECT id, status FROM attempts WHERE id = $1', [actor.session.attempt_id])
      : null;
    return ok(reply, {
      student: { name: actor.name, ticketNo: actor.ticketNo },
      examId: actor.examId,
      attempt,
    });
  });

  app.post('/api/v1/student/logout', async (req, reply) => {
    const actor = await requireStudent(req);
    const { revokeSession } = await import('../auth.js');
    await revokeSession(actor.session.id, 'student_logout');
    reply.clearCookie('exam_sid', { path: '/' });
    reply.clearCookie('exam_csrf', { path: '/' });
    return reply.code(204).send();
  });

  app.post('/api/v1/student/exams/:examId/consent', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const actor = await requireStudent(req, examId);
    const body = consentSchema.parse(req.body);
    const roster = await one<{ id: string }>('SELECT id FROM exam_rosters WHERE exam_id = $1 AND student_id = $2', [
      examId,
      actor.studentId,
    ]);
    if (!roster) throw errors.forbidden();
    await acceptConsent({
      examId,
      rosterId: roster.id,
      studentId: actor.studentId,
      accepted: body.accepted,
      noticeVersion: body.noticeVersion,
      aiNoticeVersion: body.aiNoticeVersion,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    return reply.code(204).send();
  });

  app.post('/api/v1/student/exams/:examId/attempt', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const actor = await requireStudent(req, examId);
    const roster = await one<{ id: string }>('SELECT id FROM exam_rosters WHERE exam_id = $1 AND student_id = $2', [
      examId,
      actor.studentId,
    ]);
    if (!roster) throw errors.forbidden();
    // 请求体缺失/为空时返回明确字段错误，避免 Fastify 解析层 400 造成空白页
    const parsed = attemptSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw errors.validation('进入答题需提交完整的设备信息', {
        fields: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.') || 'body',
          message: issue.message,
        })),
      });
    }
    try {
      const bundle = await startAttempt({
        studentId: actor.studentId,
        examId,
        rosterId: roster.id,
        sessionId: actor.session.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
      });
      return ok(reply, bundle);
    } catch (err) {
      if (err instanceof AppError && ['ALREADY_SUBMITTED'].includes(err.code)) {
        // 自动收卷后再返回只读状态
        throw err;
      }
      throw err;
    }
  });

  app.get('/api/v1/student/attempts/:attemptId', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    const actor = await requireOwnedAttempt(req, attemptId);
    if (!actor.session.attempt_id) {
      const { update } = await import('../db.js');
      await update('sessions', actor.session.id, { attempt_id: attemptId });
    }
    const bundle = await buildBundle(attemptId);
    if (bundle.attempt.status === 'voided') throw errors.conflict('ATTEMPT_VOIDED', '答卷已作废');
    return ok(reply, bundle);
  });

  app.put('/api/v1/student/attempts/:attemptId/answers', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    await requireOwnedAttempt(req, attemptId);
    const body = saveSchema.parse(req.body);
    const result = await saveAnswers(attemptId, body);
    return ok(reply, result);
  });

  app.post('/api/v1/student/attempts/:attemptId/heartbeat', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    await requireOwnedAttempt(req, attemptId);
    const result = await heartbeat(attemptId);
    return ok(reply, result);
  });

  app.get('/api/v1/student/attempts/:attemptId/status', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    await requireOwnedAttempt(req, attemptId);
    return ok(reply, await statusOf(attemptId));
  });

  app.post('/api/v1/student/attempts/:attemptId/behavior-events', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    await requireOwnedAttempt(req, attemptId);
    const body = behaviorSchema.parse(req.body);
    const result = await recordBehaviorEvents(attemptId, body.events, {
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    return ok(reply, result);
  });

  app.get('/api/v1/student/attempts/:attemptId/stream', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    await requireOwnedAttempt(req, attemptId);
    openSse(reply, SSE_CHANNEL.attempt(attemptId));
    return reply;
  });

  app.post('/api/v1/student/attempts/:attemptId/submit', async (req, reply) => {
    const { attemptId } = req.params as { attemptId: string };
    await requireOwnedAttempt(req, attemptId);
    const body = submitSchema.parse(req.body);
    const idempotencyKey = req.headers['idempotency-key'];
    const key = typeof idempotencyKey === 'string' && idempotencyKey.length > 0 ? idempotencyKey.slice(0, 120) : null;
    const requestHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

    if (key) {
      const existing = await one<{ request_hash: string; response: any; status: string }>(
        "SELECT * FROM idempotency_keys WHERE scope = 'submit' AND key = $1",
        [key],
      );
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw errors.conflict('IDEMPOTENCY_CONFLICT', '重复请求内容不一致，请刷新后重试');
        }
        if (existing.status === 'completed' && existing.response) {
          return ok(reply, existing.response);
        }
      }
      await q(
        `INSERT INTO idempotency_keys (key, scope, request_hash, status, expires_at)
         VALUES ($1,'submit',$2,'in_progress',now() + interval '1 day')
         ON CONFLICT (scope, key) DO NOTHING`,
        [key, requestHash],
      );
    }

    const result = await submitAttempt({
      attemptId,
      submitType: body.submitType ?? 'manual',
      clientSubmissionId: body.submissionId,
      finalMutations: body.finalMutations,
      requestId: req.id,
      ip: req.ip,
      actorRole: 'student',
    });

    if (key) {
      await q(
        `UPDATE idempotency_keys SET status = 'completed', response = $3::jsonb WHERE scope = 'submit' AND key = $1 AND request_hash = $2`,
        [key, requestHash, JSON.stringify(result)],
      );
    }
    return ok(reply, result);
  });

  /** 站内通知中心：考前提醒、成绩发布/更正等，仅本人可见 */
  app.get('/api/v1/student/notifications', async (req, reply) => {
    const actor = await requireStudent(req);
    const query = req.query as { limit?: string };
    const limit = query.limit ? Number(query.limit) : 50;
    return ok(reply, await listNotifications(actor.studentId, Number.isFinite(limit) ? limit : 50));
  });

  app.post('/api/v1/student/notifications/read-all', async (req, reply) => {
    const actor = await requireStudent(req);
    return ok(reply, await markAllNotificationsRead(actor.studentId));
  });

  app.post('/api/v1/student/notifications/:notificationId/read', async (req, reply) => {
    const actor = await requireStudent(req);
    const { notificationId } = req.params as { notificationId: string };
    return ok(reply, await markNotificationRead(actor.studentId, notificationId));
  });

  app.get('/api/v1/student/exams/:examId/result', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const actor = await requireStudent(req, examId);
    return ok(reply, await studentResult(examId, actor.studentId));
  });

  app.post('/api/v1/student/exams/:examId/objections', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const actor = await requireStudent(req, examId);
    const body = z
      .object({ questionId: z.string().uuid(), reason: z.string().min(5).max(1000) })
      .parse(req.body);
    const result = await createObjection({
      examId,
      studentId: actor.studentId,
      questionId: body.questionId,
      reason: body.reason,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    return ok(reply, result);
  });

  app.get('/api/v1/student/exams/:examId/notices', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await getExamSafe(examId);
    return ok(reply, {
      noticeVersion: 'v0.6',
      aiNoticeVersion: 'ai-notice-v0.6',
      capabilityBoundary:
        '本系统仅对考试流程进行约束：校验凭证、限制会话、记录行为、按规则收卷。系统不进行身份识别，不承诺检测所有切屏，请诚信应考。',
      behaviorNotice:
        '考试期间只记录页面真正进入后台的事件（切换标签页、最小化窗口）。站内弹窗、确认框与系统授权提示造成的失焦不计入。',
      aiNotice:
        '主观题评分由国内云厂商大模型 API 辅助，调用前剥离姓名与准考证号，仅传输题目与作答文本；第三方处理范围见隐私政策。',
      singleDeviceNotice: '新登录会使旧设备立即失效；同一设备断线重连不触发踢出。',
      lateEntryNotice: '迟到入场不补时，所有考生统一按场次结束时间收卷。',
      mobileNotice: '手机端为兜底形态：倒计时固定在顶部，答题卡在底部抽屉，交卷规则与电脑一致。',
      saveIntervalSec: env.rateLimit.savePerMinute ? 20 : 20,
    });
  });
}

async function getExamSafe(examId: string) {
  const row = await one('SELECT id FROM exams WHERE id = $1', [examId]);
  if (!row) throw errors.notFound('考试不存在');
  return row;
}
