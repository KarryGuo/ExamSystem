import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { computeWindows, NOTICE_VERSION, AI_NOTICE_VERSION, type ResultVisibility } from '@exam/shared';
import { one, q } from '../db.js';
import { env } from '../env.js';
import { errors, ok } from '../http/errors.js';
import { setSessionCookies, readSession, clearSessionCookies, requireStaff } from '../auth.js';
import { admit } from '../services/admission.js';
import { getExam, getPolicy, lateEntryCutoff, runtimeExamStatus } from '../services/common.js';
import { normalizeVisibility } from '../services/result.js';
import { verifyLocal } from '../storage.js';
import { storage } from '../storage.js';
import { verifyPassword, hashPassword } from '../password.js';
import { insert, uuidv7 } from '../db.js';
import { auditInTx } from '../audit.js';
import { tx } from '../db.js';
import { rateLimit } from '../ratelimit.js';
import { queryScore } from '../services/scoreQuery.js';

const admissionSchema = z.object({
  name: z.string().min(1).max(50),
  ticketNo: z.string().min(1).max(30),
  accessCode: z.string().min(4).max(10),
  device: z.object({
    clientId: z.string().min(4).max(120),
    label: z.string().max(200).optional(),
    timezone: z.string().max(60).optional(),
  }),
});

const loginSchema = z.object({
  loginName: z.string().min(1).max(60),
  password: z.string().min(1).max(200),
});

const scoreQuerySchema = z.object({
  name: z.string().trim().min(1).max(50),
  ticketNo: z.string().trim().min(1).max(30),
  accessCode: z.string().trim().min(4).max(10),
});

export async function publicRoutes(app: FastifyInstance) {
  app.get('/api/v1/health/live', async (_req, reply) => ok(reply, { status: 'ok', uptime: process.uptime() }));

  app.get('/api/v1/health/ready', async (_req, reply) => {
    try {
      await q('SELECT 1');
      return ok(reply, { status: 'ready', db: true });
    } catch {
      return reply.code(503).send({ error: { code: 'NOT_READY', message: '数据库不可用', requestId: 'health' } });
    }
  });

  /** 学生入口页：当前可进入或近期结束的考试（单校部署，不返回名单与口令） */
  app.get('/api/v1/public/exams', async (_req, reply) => {
    const now = new Date();
    const exams = await q<{
      id: string;
      title: string;
      subject: string;
      start_at: Date;
      end_at: Date;
      duration_min: number;
      late_entry_limit_min: number;
      late_entry_limit_enabled: boolean;
      exam_type: string;
    }>(
      // 结束场次保留 30 天用于成绩查询；更早的场次由保留策略清理
      `SELECT id, title, subject, start_at, end_at, duration_min, late_entry_limit_min, late_entry_limit_enabled, exam_type
         FROM exams WHERE status IN ('published','running') AND end_at > now() - interval '30 days'
        ORDER BY start_at ASC LIMIT 50`,
    );
    return ok(
      reply,
      {
        items: exams.map((e) => {
          const cutoff = e.late_entry_limit_enabled
            ? new Date(new Date(e.start_at).getTime() + e.late_entry_limit_min * 60_000)
            : null;
          const status = now.getTime() < new Date(e.start_at).getTime() ? 'published' : now.getTime() >= new Date(e.end_at).getTime() ? 'ended' : 'running';
          return {
            id: e.id,
            title: e.title,
            subject: e.subject,
            startAt: new Date(e.start_at).toISOString(),
            endAt: new Date(e.end_at).toISOString(),
            durationMin: e.duration_min,
            status,
            examType: e.exam_type ?? 'regular',
            lateEntryLimitEnabled: e.late_entry_limit_enabled,
            lateEntryLimitMin: e.late_entry_limit_min,
            lateEntryCutoffAt: cutoff ? cutoff.toISOString() : null,
            // 关闭迟到限制时，整场结束前均可进入（不补时）
            entryOpen: status === 'running' && (!cutoff || now.getTime() <= cutoff.getTime()),
          };
        }),
      },
    );
  });

  /** S1 展示信息：不含名单、口令与答案 */
  app.get('/api/v1/public/exams/:examId', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const exam = await getExam(examId);
    const policy = await getPolicy(examId);
    const version = await one<{ full_score: number; question_count: number }>(
      'SELECT full_score, question_count FROM paper_versions WHERE id = $1',
      [exam.paper_version_id],
    );
    const now = new Date();
    const status = runtimeExamStatus(exam, now);
    const cutoff = lateEntryCutoff(exam);
    const windows = computeWindows(exam.start_at, exam.duration_min, exam.end_at);
    return ok(reply, {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      durationMin: exam.duration_min,
      fullScore: Number(version?.full_score ?? 0),
      questionCount: version?.question_count ?? 0,
      startAt: new Date(exam.start_at).toISOString(),
      endAt: new Date(exam.end_at).toISOString(),
      lateEntryLimitEnabled: exam.late_entry_limit_enabled,
      lateEntryLimitMin: Number(exam.late_entry_limit_min),
      lateEntryCutoffAt: cutoff ? cutoff.toISOString() : null,
      lateEntryDeadline: cutoff ? cutoff.toISOString() : null,
      examType: exam.exam_type ?? 'regular',
      status,
      entryOpen: status === 'running' && (!cutoff || now.getTime() <= cutoff.getTime()),
      noticeVersion: NOTICE_VERSION,
      aiNoticeVersion: AI_NOTICE_VERSION,
      policy: { autoSubmit: policy.auto_submit, switchThreshold: policy.switch_threshold },
      windows: {
        submitLockedUntil: windows.submitLockedUntil,
        submitAllowedUntil: windows.submitAllowedUntil,
        stayRequiredFrom: windows.stayRequiredFrom,
        forceSubmitAt: windows.forceSubmitAt,
        scaled: windows.scaled,
      },
      resultVisibility: await normalizeVisibility(exam.result_visibility as ResultVisibility),
    });
  });

  /** 公开成绩查询：姓名 + 准考证号 + 场次口令，无需登录（H5 / 微信内） */
  app.post('/api/v1/public/score-query', async (req, reply) => {
    const body = scoreQuerySchema.parse(req.body);
    // 先做进程/Redis 级粗限流，防止单 IP 高频刷接口；精细锁定由查询审计表完成
    const limit = await rateLimit(`score-query:${req.ip}`, 30, 60);
    if (!limit.allowed) {
      return reply.code(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: '请求过于频繁，请稍后重试',
          requestId: req.id,
          details: { retryAfterSeconds: limit.retryAfterSec },
        },
      });
    }
    const data = await queryScore({
      ...body,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    return ok(reply, data);
  });

  /** 学生准入（S1） */
  app.post('/api/v1/student/exams/:examId/admission', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const body = admissionSchema.parse(req.body);
    const limit = await rateLimit(`admission:${examId}:${body.ticketNo}`, env.rateLimit.admissionPerMinute, 60);
    if (!limit.allowed) {
      return reply.code(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: '请求过于频繁，请稍后重试',
          requestId: req.id,
          details: { retryAfterSeconds: limit.retryAfterSec },
        },
      });
    }
    const current = await readSession(req);
    try {
      const result = await admit(examId, {
        ...body,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        currentSessionId: current?.id ?? null,
      });
      if (result.token) setSessionCookies(reply, result.token);
      return ok(reply, result);
    } catch (err: any) {
      // 已交卷/已结束但仍允许查看成绩时，需要保留会话 Cookie
      const token = err?.details?.token;
      if (typeof token === 'string') {
        setSessionCookies(reply, token);
        delete err.details.token;
      }
      throw err;
    }
  });

  /** 教职工登录 */
  app.post('/api/v1/staff/auth/login', async (req, reply) => {
    const body = loginSchema.parse(req.body);
    const limit = await rateLimit(`staff-login:${body.loginName}:${req.ip}`, 10, 60);
    if (!limit.allowed) {
      return reply.code(429).send({
        error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试', requestId: req.id },
      });
    }
    const user = await one<{
      id: string;
      school_id: string;
      role: string;
      name: string;
      password_hash: string | null;
      status: string;
      must_change_password: boolean;
    }>('SELECT * FROM users WHERE login_name = $1', [body.loginName]);
    if (!user || user.status !== 'active' || !verifyPassword(body.password, user.password_hash)) {
      await insert('login_attempts', {
        id: uuidv7(),
        school_id: user?.school_id ?? null,
        exam_id: null,
        ticket_no: null,
        ip: req.ip,
        success: false,
      });
      throw errors.unauthorized('账号或密码错误');
    }
    if (!['teacher', 'school_admin', 'super_admin'].includes(user.role)) {
      throw errors.forbidden('该账号不是教职工账号');
    }
    const { createSession } = await import('../auth.js');
    const { token } = await createSession({
      subjectType: 'staff',
      subjectId: user.id,
      scope: 'staff',
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    setSessionCookies(reply, token);
    await q('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
    await tx(async (client) => {
      await auditInTx(client, {
        schoolId: user.school_id,
        actorId: user.id,
        actorRole: user.role,
        action: 'auth.login',
        objectType: 'user',
        objectId: user.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        requestId: req.id,
      });
    });
    return ok(reply, {
      user: { id: user.id, name: user.name, role: user.role, mustChangePassword: user.must_change_password },
    });
  });

  app.post('/api/v1/staff/auth/logout', async (req, reply) => {
    const session = await readSession(req);
    if (session) {
      const { revokeSession } = await import('../auth.js');
      await revokeSession(session.id, 'logout');
    }
    clearSessionCookies(reply);
    return reply.code(204).send();
  });

  app.get('/api/v1/staff/auth/me', async (req, reply) => {
    const session = await readSession(req);
    if (!session || session.subject_type !== 'staff') throw errors.unauthorized();
    const user = await one<{ id: string; name: string; role: string; school_id: string; must_change_password: boolean }>(
      'SELECT id, name, role, school_id, must_change_password FROM users WHERE id = $1',
      [session.subject_id],
    );
    if (!user) throw errors.unauthorized();
    return ok(reply, {
      user: {
        id: user.id,
        name: user.name,
        role: user.role,
        schoolId: user.school_id,
        mustChangePassword: user.must_change_password,
      },
    });
  });

  /** 修改本账号密码；首次登录/重置后必须调用后才能进入业务页面 */
  app.post('/api/v1/staff/auth/change-password', async (req, reply) => {
    const actor = await requireStaff(req, undefined, { allowPasswordChange: true });
    const body = z
      .object({
        currentPassword: z.string().min(1).max(200),
        newPassword: z.string().min(8).max(200),
      })
      .parse(req.body);
    const user = await one<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = $1', [actor.id]);
    if (!user || !verifyPassword(body.currentPassword, user.password_hash)) {
      throw errors.validation('当前密码不正确');
    }
    if (verifyPassword(body.newPassword, user.password_hash)) {
      throw errors.validation('新密码不能与当前密码相同');
    }
    await q('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [
      actor.id,
      hashPassword(body.newPassword),
    ]);
    await tx(async (client) => {
      await auditInTx(client, {
        schoolId: actor.schoolId,
        actorId: actor.id,
        actorRole: actor.role,
        action: 'auth.password_change',
        objectType: 'user',
        objectId: actor.id,
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        requestId: req.id,
      });
    });
    return ok(reply, { mustChangePassword: false });
  });

  app.post('/api/v1/staff/auth/logout-all', async (req, reply) => {
    const session = await readSession(req);
    if (!session) throw errors.unauthorized();
    await q('UPDATE sessions SET revoked_at = now(), revoke_reason = $2 WHERE subject_id = $1 AND revoked_at IS NULL', [
      session.subject_id,
      'logout_all',
    ]);
    clearSessionCookies(reply);
    return reply.code(204).send();
  });

  /** 本地对象存储签名下载（S3 模式由对象存储直出） */
  app.get('/api/v1/files/download', async (req, reply) => {
    const { key, filename, expires, sig } = req.query as {
      key?: string;
      filename?: string;
      expires?: string;
      sig?: string;
    };
    if (!key || !expires || !sig || !verifyLocal(key, Number(expires), sig)) {
      throw errors.forbidden('下载链接已失效');
    }
    const buffer = await storage().get(key);
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(filename ?? 'download')}"`);
    return reply.send(buffer);
  });
}
