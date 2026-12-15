import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { one, q, Row } from '../db.js';
import { errors, ok } from '../http/errors.js';
import { requireStaff } from '../auth.js';
import {
  dashboard,
  deletionDryRun,
  getConfigs,
  listAuditLogs,
  listDeletionJobs,
  listRetentionPolicies,
  revealAttempt,
  runDeletion,
  updateConfig,
  updateRetentionPolicy,
} from '../services/admin.js';
import {
  createClass,
  createGrade,
  createStaff,
  grantClass,
  importStudents,
  listClasses,
  listGrades,
  listGrants,
  listStaff,
  listStudents,
  resetStaffPassword,
  revokeGrant,
  toggleStaffStatus,
} from '../services/org.js';
import { drawReviewSamples, samplingSummary, submitReviewSample } from '../services/grading.js';
import { adjustResult } from '../services/result.js';
import { getExam, toIso } from '../services/common.js';

async function adminActor(req: any) {
  return requireStaff(req, ['school_admin', 'super_admin']);
}

export async function adminRoutes(app: FastifyInstance) {
  app.get('/api/v1/admin/dashboard', async (req, reply) => {
    const actor = await adminActor(req);
    const query = req.query as { from?: string; to?: string; gradeId?: string; classId?: string };
    return ok(reply, await dashboard(actor.schoolId, query));
  });

  app.get('/api/v1/admin/grades', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, await listGrades(actor.schoolId));
  });

  app.post('/api/v1/admin/grades', async (req, reply) => {
    const actor = await adminActor(req);
    const body = z.object({ name: z.string().min(1).max(40) }).parse(req.body);
    return ok(
      reply,
      await createGrade({ schoolId: actor.schoolId, name: body.name, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }),
    );
  });

  app.get('/api/v1/admin/classes', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, await listClasses(actor.id, actor.role));
  });

  app.post('/api/v1/admin/classes', async (req, reply) => {
    const actor = await adminActor(req);
    const body = z
      .object({ name: z.string().min(1).max(60), gradeId: z.string().uuid(), code: z.string().max(30).optional() })
      .parse(req.body);
    return ok(
      reply,
      await createClass({
        schoolId: actor.schoolId,
        gradeId: body.gradeId,
        name: body.name,
        code: body.code,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/admin/classes/:classId/students', async (req, reply) => {
    const actor = await adminActor(req);
    const { classId } = req.params as { classId: string };
    return ok(reply, await listStudents(classId, actor.id, actor.role));
  });

  app.post('/api/v1/admin/users/import', async (req, reply) => {
    const actor = await adminActor(req);
    const body = z.object({ rows: z.array(z.record(z.unknown())).max(2000) }).parse(req.body);
    const mapped = body.rows.map((r) => ({
      name: String(r['姓名'] ?? r.name ?? '').trim(),
      ticketNo: String(r['准考证号'] ?? r.ticketNo ?? '').trim(),
      className: String(r['班级'] ?? r.className ?? '').trim() || undefined,
      gradeName: String(r['年级'] ?? r.gradeName ?? '').trim() || undefined,
    }));
    return ok(
      reply,
      await importStudents({
        schoolId: actor.schoolId,
        rows: mapped,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/admin/users', async (req, reply) => {
    const actor = await adminActor(req);
    const role = (req.query as { role?: string }).role;
    if (role === 'student') {
      const rows = await q<Row>(
        `SELECT u.id, u.name, u.ticket_no, u.status, c.name AS class_name
           FROM users u LEFT JOIN classes c ON c.id = u.class_id
          WHERE u.school_id = $1 AND u.role = 'student' ORDER BY u.ticket_no LIMIT 500`,
        [actor.schoolId],
      );
      return ok(reply, {
        items: rows.map((u) => ({
          id: u.id,
          name: u.name,
          ticketNo: u.ticket_no,
          status: u.status,
          className: u.class_name,
          role: 'student',
        })),
      });
    }
    return ok(reply, { items: await listStaff(actor.schoolId) });
  });

  app.post('/api/v1/admin/users/staff', async (req, reply) => {
    const actor = await adminActor(req);
    const body = z
      .object({
        role: z.enum(['teacher', 'school_admin', 'super_admin']),
        name: z.string().min(1).max(40),
        loginName: z.string().min(3).max(40),
        password: z.string().min(8).max(100),
      })
      .parse(req.body);
    return ok(
      reply,
      await createStaff({
        schoolId: actor.schoolId,
        role: body.role,
        name: body.name,
        loginName: body.loginName,
        password: body.password,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/admin/users/:userId/reset-password', async (req, reply) => {
    const actor = await adminActor(req);
    const { userId } = req.params as { userId: string };
    const body = z.object({ password: z.string().min(8).max(100) }).parse(req.body);
    return ok(
      reply,
      await resetStaffPassword({
        userId,
        password: body.password,
        actorId: actor.id,
        actorRole: actor.role,
        schoolId: actor.schoolId,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.put('/api/v1/admin/users/:userId/status', async (req, reply) => {
    const actor = await adminActor(req);
    const { userId } = req.params as { userId: string };
    const body = z.object({ status: z.enum(['active', 'disabled']) }).parse(req.body);
    return ok(
      reply,
      await toggleStaffStatus({
        userId,
        status: body.status,
        actorId: actor.id,
        actorRole: actor.role,
        schoolId: actor.schoolId,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/admin/class-grants', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, { items: await listGrants(actor.schoolId) });
  });

  app.post('/api/v1/admin/class-grants', async (req, reply) => {
    const actor = await adminActor(req);
    const body = z.object({ classId: z.string().uuid(), teacherId: z.string().uuid() }).parse(req.body);
    return ok(
      reply,
      await grantClass({
        schoolId: actor.schoolId,
        classId: body.classId,
        teacherId: body.teacherId,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.delete('/api/v1/admin/class-grants/:grantId', async (req, reply) => {
    const actor = await adminActor(req);
    const { grantId } = req.params as { grantId: string };
    return ok(
      reply,
      await revokeGrant({ grantId, actorId: actor.id, actorRole: actor.role, schoolId: actor.schoolId, ip: req.ip, requestId: req.id }),
    );
  });

  app.get('/api/v1/admin/teachers', async (req, reply) => {
    const actor = await adminActor(req);
    const staff = await listStaff(actor.schoolId);
    return ok(reply, { items: staff.filter((s) => s.role === 'teacher') });
  });

  app.get('/api/v1/admin/exams', async (req, reply) => {
    const actor = await adminActor(req);
    const rows = await q<Row>('SELECT * FROM exams WHERE school_id = $1 ORDER BY start_at DESC', [actor.schoolId]);
    return ok(reply, {
      items: rows.map((e) => ({
        id: e.id,
        title: e.title,
        subject: e.subject,
        status: e.status,
        startAt: toIso(e.start_at),
        endAt: toIso(e.end_at),
      })),
    });
  });

  app.get('/api/v1/admin/audit-logs', async (req, reply) => {
    const actor = await adminActor(req);
    const query = req.query as Record<string, string>;
    return ok(
      reply,
      {
        items: await listAuditLogs(actor.schoolId, {
          actorId: query.actorId,
          action: query.action,
          objectType: query.objectType,
          examId: query.examId,
          from: query.from,
          to: query.to,
          limit: query.limit ? Number(query.limit) : undefined,
        }),
      },
    );
  });

  app.get('/api/v1/admin/configs', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, await getConfigs(actor.schoolId));
  });

  app.put('/api/v1/admin/configs/:key', async (req, reply) => {
    const actor = await adminActor(req);
    const { key } = req.params as { key: string };
    const body = z.object({ value: z.unknown() }).parse(req.body);
    return ok(
      reply,
      await updateConfig({
        schoolId: actor.schoolId,
        key,
        value: body.value,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/admin/retention-policies', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, { items: await listRetentionPolicies(actor.schoolId) });
  });

  app.put('/api/v1/admin/retention-policies/:dataType', async (req, reply) => {
    const actor = await adminActor(req);
    const { dataType } = req.params as { dataType: string };
    const body = z
      .object({
        retentionMonths: z.number().int().min(1).max(120).nullable(),
        autoDelete: z.boolean(),
        archiveRequired: z.boolean().optional(),
      })
      .parse(req.body);
    return ok(
      reply,
      await updateRetentionPolicy({
        schoolId: actor.schoolId,
        dataType,
        retentionMonths: body.retentionMonths,
        autoDelete: body.autoDelete,
        archiveRequired: body.archiveRequired ?? false,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/admin/deletion-jobs/dry-run', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, await deletionDryRun(actor.schoolId));
  });

  app.get('/api/v1/admin/deletion-jobs', async (req, reply) => {
    const actor = await adminActor(req);
    return ok(reply, { items: await listDeletionJobs(actor.schoolId) });
  });

  app.post('/api/v1/admin/deletion-jobs/run', async (req, reply) => {
    const actor = await adminActor(req);
    const body = z
      .object({
        dataType: z.enum(['answers', 'results', 'behavior_events', 'audit_logs']),
        reason: z.string().min(2).max(300),
        confirm: z.boolean(),
      })
      .parse(req.body);
    if (!body.confirm) throw errors.validation('需二次确认后执行清理');
    return ok(
      reply,
      await runDeletion({
        schoolId: actor.schoolId,
        dataType: body.dataType,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/admin/exams/:examId/review-samples/draw', async (req, reply) => {
    const actor = await adminActor(req);
    const { examId } = req.params as { examId: string };
    await getExam(examId);
    const body = z
      .object({ ratio: z.number().min(0.05).max(0.5), scope: z.enum(['confirmed', 'diff_samples']).optional() })
      .parse(req.body ?? {});
    return ok(
      reply,
      await drawReviewSamples({
        examId,
        ratio: body.ratio,
        scope: body.scope ?? 'confirmed',
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/admin/exams/:examId/review-samples', async (req, reply) => {
    await adminActor(req);
    const { examId } = req.params as { examId: string };
    const batches = await samplingSummary(examId);
    const samples = await q<Row>(
      `SELECT s.*, r.name, r.ticket_no, q.no
         FROM review_samples s
         JOIN attempts a ON a.id = s.attempt_id
         JOIN exam_rosters r ON r.id = a.roster_id
         JOIN questions q ON q.id = s.question_id
        WHERE s.exam_id = $1 ORDER BY s.created_at DESC LIMIT 300`,
      [examId],
    );
    return ok(reply, {
      batches,
      samples: samples.map((s) => ({
        id: s.id,
        batchId: s.batch_id,
        attemptId: s.attempt_id,
        questionId: s.question_id,
        no: s.no,
        studentName: s.name,
        ticketNo: s.ticket_no,
        status: s.status,
        originalScore: s.original_score === null ? null : Number(s.original_score),
        reviewedScore: s.reviewed_score === null ? null : Number(s.reviewed_score),
        diffRatio: s.diff_ratio === null ? null : Number(s.diff_ratio),
        conclusion: s.conclusion,
        createdAt: toIso(s.created_at),
        completedAt: toIso(s.completed_at),
      })),
    });
  });

  app.post('/api/v1/admin/review-samples/:sampleId/submit', async (req, reply) => {
    const actor = await adminActor(req);
    const { sampleId } = req.params as { sampleId: string };
    const body = z
      .object({
        status: z.enum(['passed', 'adjusted', 'voided']),
        reviewedScore: z.number().min(0).optional(),
        conclusion: z.string().min(2).max(500),
        reason: z.string().max(300).optional(),
      })
      .parse(req.body);
    return ok(
      reply,
      await submitReviewSample({
        sampleId,
        status: body.status,
        reviewedScore: body.reviewedScore,
        conclusion: body.conclusion,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/admin/exams/:examId/review-samples/summary', async (req, reply) => {
    await adminActor(req);
    const { examId } = req.params as { examId: string };
    return ok(reply, { batches: await samplingSummary(examId) });
  });

  app.post('/api/v1/admin/attempts/:attemptId/reveal', async (req, reply) => {
    const actor = await adminActor(req);
    const { attemptId } = req.params as { attemptId: string };
    const body = z.object({ reason: z.string().min(4).max(300), confirm: z.boolean() }).parse(req.body);
    return ok(
      reply,
      await revealAttempt({
        attemptId,
        schoolId: actor.schoolId,
        actorId: actor.id,
        actorRole: actor.role,
        reason: body.reason,
        confirm: body.confirm,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/admin/exams/:examId/results/:attemptId/adjust', async (req, reply) => {
    const actor = await adminActor(req);
    const { examId, attemptId } = req.params as { examId: string; attemptId: string };
    const body = z.object({ totalScore: z.number().min(0), reason: z.string().min(2).max(300) }).parse(req.body);
    return ok(
      reply,
      await adjustResult({
        examId,
        attemptId,
        totalScore: body.totalScore,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });
}
