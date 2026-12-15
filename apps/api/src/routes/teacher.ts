import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { insert, one, q, uuidv7 } from '../db.js';
import { errors, ok } from '../http/errors.js';
import { requireStaff } from '../auth.js';
import {
  createPaperFromUpload,
  enablePaper,
  getPaper,
  listPapers,
  parseJobStatus,
  reopenPaper,
  savePaperDraft,
  validatePaper,
  updateVersionRubrics,
  versionDetail,
} from '../services/paper.js';
import {
  createClass,
  createGrade,
  deleteStudent,
  importStudents,
  listClasses,
  listGrades,
  listStudents,
} from '../services/org.js';
import {
  ackAlert,
  createMakeupExam,
  examDetail,
  getRiskDefaults,
  listExams,
  makeupCandidates,
  monitorExam,
  publishExam,
  resetAccessCode,
  revealAccessCode,
  updateRiskDefaults,
} from '../services/exam.js';
import { assertExamOwner, getExam } from '../services/common.js';
import { extendAttempt, resetSession, submitAttempt, voidAttempt } from '../services/attempt.js';
import {
  aiInvocationDetail,
  aiInvocationsForTask,
  confirmScore,
  diffReview,
  drawReviewSamples,
  gradingQueue,
  samplingSummary,
  submitReviewSample,
} from '../services/grading.js';
import {
  examAnalytics,
  handleObjection,
  listObjections,
  publishResults,
  studentResult,
  teacherResults,
  updateResultVisibility,
} from '../services/result.js';
import { createExport, exportStatus, listExports } from '../services/exports.js';
import { openSse, SSE_CHANNEL } from '../sse.js';

const TEACHER_ROLES = ['teacher', 'school_admin', 'super_admin'];

async function actorOf(req: any) {
  return requireStaff(req, TEACHER_ROLES);
}

async function ownedExam(req: any, examId: string) {
  const actor = await actorOf(req);
  const exam = await getExam(examId);
  await assertExamOwner(actor.id, actor.role, exam);
  return { actor, exam };
}

async function ownedTask(req: any, taskId: string) {
  const actor = await actorOf(req);
  const task = await one<{ id: string; exam_id: string }>('SELECT id, exam_id FROM grading_tasks WHERE id = $1', [taskId]);
  if (!task) throw errors.notFound('评分任务不存在');
  const exam = await getExam(task.exam_id);
  await assertExamOwner(actor.id, actor.role, exam);
  return { actor, task, exam };
}

export async function teacherRoutes(app: FastifyInstance) {
  // ---------------- 试卷 ----------------
  app.get('/api/v1/teacher/papers', async (req, reply) => {
    const actor = await actorOf(req);
    return ok(reply, await listPapers(actor.id, actor.role));
  });

  app.post('/api/v1/teacher/papers', async (req, reply) => {
    const actor = await actorOf(req);
    const file = await req.file();
    if (!file) throw errors.validation('请选择 docx 或 PDF 文件');
    const buffer = await file.toBuffer();
    const result = await createPaperFromUpload({
      schoolId: actor.schoolId,
      ownerId: actor.id,
      filename: file.filename,
      mime: file.mimetype,
      buffer,
      ip: req.ip,
      requestId: req.id,
    });
    return ok(reply, {
      paperId: result.paperId,
      fileId: result.fileId,
      parseJobId: result.parseJobId,
      title: result.paper.title,
    });
  });

  app.get('/api/v1/teacher/papers/:paperId', async (req, reply) => {
    const actor = await actorOf(req);
    const { paperId } = req.params as { paperId: string };
    const paper = await getPaper(paperId);
    const owner = await one<{ owner_id: string }>('SELECT owner_id FROM papers WHERE id = $1', [paperId]);
    if (actor.role === 'teacher' && owner?.owner_id !== actor.id) throw errors.forbidden('无权访问该试卷');
    return ok(reply, paper);
  });

  app.put('/api/v1/teacher/papers/:paperId/draft', async (req, reply) => {
    const actor = await actorOf(req);
    const { paperId } = req.params as { paperId: string };
    const owner = await one<{ owner_id: string }>('SELECT owner_id FROM papers WHERE id = $1', [paperId]);
    if (!owner) throw errors.notFound('试卷不存在');
    if (actor.role === 'teacher' && owner.owner_id !== actor.id) throw errors.forbidden();
    const body = z
      .object({
        title: z.string().min(1).max(120).optional(),
        subject: z.string().max(60).optional(),
        fullScore: z.number().positive().max(1000).optional(),
        questions: z.array(z.any()),
        version: z.number().int().nonnegative(),
      })
      .parse(req.body);
    const result = await savePaperDraft({
      paperId,
      actorId: actor.id,
      actorRole: actor.role,
      title: body.title,
      subject: body.subject,
      fullScore: body.fullScore,
      questions: body.questions,
      version: body.version,
      ip: req.ip,
      requestId: req.id,
    });
    return ok(reply, result);
  });

  app.post('/api/v1/teacher/papers/:paperId/validate', async (req, reply) => {
    const actor = await actorOf(req);
    const { paperId } = req.params as { paperId: string };
    const owner = await one<{ owner_id: string }>('SELECT owner_id FROM papers WHERE id = $1', [paperId]);
    if (!owner) throw errors.notFound('试卷不存在');
    if (actor.role === 'teacher' && owner.owner_id !== actor.id) throw errors.forbidden();
    return ok(reply, await validatePaper(paperId));
  });

  app.post('/api/v1/teacher/papers/:paperId/enable', async (req, reply) => {
    const actor = await actorOf(req);
    const { paperId } = req.params as { paperId: string };
    const owner = await one<{ owner_id: string }>('SELECT owner_id FROM papers WHERE id = $1', [paperId]);
    if (!owner) throw errors.notFound('试卷不存在');
    if (actor.role === 'teacher' && owner.owner_id !== actor.id) throw errors.forbidden();
    return ok(
      reply,
      await enablePaper({ paperId, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }),
    );
  });

  app.post('/api/v1/teacher/papers/:paperId/reopen', async (req, reply) => {
    const actor = await actorOf(req);
    const { paperId } = req.params as { paperId: string };
    const owner = await one<{ owner_id: string }>('SELECT owner_id FROM papers WHERE id = $1', [paperId]);
    if (!owner) throw errors.notFound('试卷不存在');
    if (actor.role === 'teacher' && owner.owner_id !== actor.id) throw errors.forbidden();
    return ok(reply, await reopenPaper({ paperId, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }));
  });

  app.get('/api/v1/teacher/jobs/:jobId', async (req, reply) => {
    await actorOf(req);
    const { jobId } = req.params as { jobId: string };
    return ok(reply, await parseJobStatus(jobId));
  });

  app.get('/api/v1/teacher/paper-versions/:versionId', async (req, reply) => {
    await actorOf(req);
    const { versionId } = req.params as { versionId: string };
    return ok(reply, await versionDetail(versionId));
  });

  app.put('/api/v1/teacher/paper-versions/:versionId/rubrics', async (req, reply) => {
    const actor = await actorOf(req);
    const { versionId } = req.params as { versionId: string };
    const body = z
      .object({
        questionId: z.string().uuid(),
        rubrics: z
          .array(z.object({ description: z.string().min(1).max(300), score: z.number().nonnegative() }))
          .max(10),
      })
      .parse(req.body);
    return ok(
      reply,
      await updateVersionRubrics({
        versionId,
        questionId: body.questionId,
        rubrics: body.rubrics,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  // ---------------- 班级 ----------------
  app.get('/api/v1/teacher/classes', async (req, reply) => {
    const actor = await actorOf(req);
    return ok(reply, await listClasses(actor.id, actor.role));
  });

  app.get('/api/v1/teacher/grades', async (req, reply) => {
    const actor = await actorOf(req);
    return ok(reply, await listGrades(actor.schoolId));
  });

  app.post('/api/v1/teacher/grades', async (req, reply) => {
    const actor = await actorOf(req);
    if (!['school_admin', 'super_admin'].includes(actor.role)) throw errors.forbidden();
    const body = z.object({ name: z.string().min(1).max(40) }).parse(req.body);
    return ok(
      reply,
      await createGrade({ schoolId: actor.schoolId, name: body.name, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }),
    );
  });

  app.post('/api/v1/teacher/classes', async (req, reply) => {
    const actor = await actorOf(req);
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
        teacherId: actor.role === 'teacher' ? actor.id : undefined,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/teacher/classes/:classId/students', async (req, reply) => {
    const actor = await actorOf(req);
    const { classId } = req.params as { classId: string };
    return ok(reply, await listStudents(classId, actor.id, actor.role));
  });

  app.delete('/api/v1/teacher/students/:studentId', async (req, reply) => {
    const actor = await actorOf(req);
    const { studentId } = req.params as { studentId: string };
    return ok(reply, await deleteStudent({ studentId, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }));
  });

  app.get('/api/v1/teacher/classes/import-template', async (req, reply) => {
    await actorOf(req);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('学生名单');
    ws.addRow(['姓名', '准考证号', '年级', '班级']);
    ws.addRow(['陈知远', '2024103071', '高二年级', '高二(3)班']);
    ws.getRow(1).font = { bold: true };
    ws.columns = [{ width: 14 }, { width: 18 }, { width: 14 }, { width: 18 }];
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('Content-Disposition', 'attachment; filename="student-import-template.xlsx"');
    return reply.send(buffer);
  });

  app.post('/api/v1/teacher/classes/:classId/import', async (req, reply) => {
    const actor = await actorOf(req);
    const { classId } = req.params as { classId: string };
    let rows: Array<Record<string, unknown>> = [];
    if (req.isMultipart()) {
      const file = await req.file();
      if (!file) throw errors.validation('请选择导入文件');
      const buffer = await file.toBuffer();
      if (file.filename.toLowerCase().endsWith('.xlsx')) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buffer as any);
        const ws = wb.worksheets[0];
        if (!ws) throw errors.validation('Excel 文件为空');
        const headers = (ws.getRow(1).values as unknown[]).slice(1).map((h) => String(h ?? '').trim());
        ws.eachRow((row, idx) => {
          if (idx === 1) return;
          const values = (row.values as unknown[]).slice(1);
          const obj: Record<string, unknown> = {};
          headers.forEach((h, i) => {
            if (h) obj[h] = values[i];
          });
          if (Object.values(obj).some((v) => v !== null && v !== undefined && String(v).trim() !== '')) rows.push(obj);
        });
      } else {
        const text = buffer.toString('utf8');
        const lines = text.split(/\r?\n/).filter(Boolean);
        const headers = lines[0].split(/[,\t]/).map((h) => h.trim());
        rows = lines.slice(1).map((line) => {
          const values = line.split(/[,\t]/);
          const obj: Record<string, unknown> = {};
          headers.forEach((h, i) => (obj[h] = values[i]?.trim()));
          return obj;
        });
      }
    } else {
      rows = z.array(z.record(z.unknown())).parse((req.body as any)?.rows ?? []);
    }
    const mapped = rows.map((r) => ({
      name: String(r['姓名'] ?? r.name ?? '').trim(),
      ticketNo: String(r['准考证号'] ?? r.ticketNo ?? '').trim(),
      className: String(r['班级'] ?? r.className ?? '').trim() || undefined,
      gradeName: String(r['年级'] ?? r.gradeName ?? '').trim() || undefined,
    }));
    const result = await importStudents({
      schoolId: actor.schoolId,
      defaultClassId: classId,
      rows: mapped,
      actorId: actor.id,
      actorRole: actor.role,
      ip: req.ip,
      requestId: req.id,
    });
    return ok(reply, result);
  });

  // ---------------- 考试 ----------------
  app.get('/api/v1/teacher/exams', async (req, reply) => {
    const actor = await actorOf(req);
    return ok(reply, await listExams(actor.id, actor.role));
  });

  app.post('/api/v1/teacher/exams', async (req, reply) => {
    const actor = await actorOf(req);
    const body = z
      .object({
        paperVersionId: z.string().uuid(),
        title: z.string().min(1).max(120),
        subject: z.string().min(1).max(60),
        classIds: z.array(z.string().uuid()).min(1),
        startAt: z.string().min(10),
        durationMin: z.number().int().positive().max(600),
        lateEntryLimitEnabled: z.boolean().optional(),
        lateEntryLimitMin: z.number().int().min(1).max(60).optional(),
        resultVisibility: z
          .object({
            showQuestionScores: z.boolean().optional(),
            showCorrectAnswers: z.boolean().optional(),
            showAnalysis: z.boolean().optional(),
          })
          .optional(),
        authConfirmed: z.boolean(),
        policy: z
          .object({
            autoSubmit: z.boolean().optional(),
            switchThreshold: z.number().int().min(2).max(5).optional(),
            diffThreshold: z.number().min(0.1).max(0.3).optional(),
            adminSampleRatio: z.number().min(0).max(0.5).optional(),
          })
          .optional(),
        accessCode: z.string().optional().nullable(),
        force: z.boolean().optional(),
      })
      .parse(req.body);
    return ok(
      reply,
      await publishExam({
        ...body,
        schoolId: actor.schoolId,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/teacher/exams/:examId', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, await examDetail(examId));
  });

  app.get('/api/v1/teacher/exams/:examId/access-code', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const { actor } = await ownedExam(req, examId);
    return ok(
      reply,
      await revealAccessCode({ examId, schoolId: actor.schoolId, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }),
    );
  });

  app.post('/api/v1/teacher/exams/:examId/access-code/reset', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const { actor } = await ownedExam(req, examId);
    return ok(
      reply,
      await resetAccessCode({ examId, schoolId: actor.schoolId, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }),
    );
  });

  app.get('/api/v1/teacher/exams/:examId/monitor', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    const query = req.query as { status?: string; classId?: string; sort?: string };
    return ok(reply, await monitorExam(examId, query));
  });

  // ---------------- 补考场次（Q-03） ----------------
  app.get('/api/v1/teacher/exams/:examId/makeup-candidates', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, await makeupCandidates(examId));
  });

  app.post('/api/v1/teacher/exams/:examId/makeups', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z
      .object({
        paperVersionId: z.string().uuid().optional(),
        title: z.string().min(1).max(120),
        startAt: z.string().min(10),
        durationMin: z.number().int().positive().max(600),
        lateEntryLimitEnabled: z.boolean().optional(),
        lateEntryLimitMin: z.number().int().min(1).max(60).optional(),
        includeReasons: z.array(z.enum(['late_absent', 'absent'])).min(1).optional(),
        rosterIds: z.array(z.string().uuid()).min(1).optional(),
        accessCode: z.string().optional().nullable(),
        resultVisibility: z
          .object({
            showQuestionScores: z.boolean().optional(),
            showCorrectAnswers: z.boolean().optional(),
            showAnalysis: z.boolean().optional(),
          })
          .optional(),
      })
      .parse(req.body);
    reply.code(201);
    return ok(
      reply,
      await createMakeupExam({
        ...body,
        sourceExamId: examId,
        schoolId: actor.schoolId,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/teacher/exams/:examId/stream', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    openSse(reply, SSE_CHANNEL.exam(examId));
    return reply;
  });

  app.post('/api/v1/teacher/exams/:examId/attempts/:attemptId/extend', async (req, reply) => {
    const { examId, attemptId } = req.params as { examId: string; attemptId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z.object({ minutes: z.number().int().min(1).max(30), reason: z.string().min(2).max(200) }).parse(req.body);
    return ok(
      reply,
      await extendAttempt({
        examId,
        attemptId,
        minutes: body.minutes,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/teacher/exams/:examId/attempts/:attemptId/force-submit', async (req, reply) => {
    const { examId, attemptId } = req.params as { examId: string; attemptId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z.object({ reason: z.string().min(2).max(200) }).parse(req.body ?? {});
    const result = await submitAttempt({
      attemptId,
      submitType: 'forced',
      actorId: actor.id,
      actorRole: actor.role,
      ip: req.ip,
      requestId: req.id,
      clientSubmissionId: `force_${attemptId}`,
    });
    const { tx } = await import('../db.js');
    const { auditInTx } = await import('../audit.js');
    await tx(async (client) => {
      await auditInTx(client, {
        schoolId: actor.schoolId,
        actorId: actor.id,
        actorRole: actor.role,
        action: 'attempt.force_submit',
        objectType: 'attempt',
        objectId: attemptId,
        examId,
        ip: req.ip,
        requestId: req.id,
        after: { reason: body.reason },
      });
    });
    return ok(reply, result);
  });

  app.post('/api/v1/teacher/exams/:examId/attempts/:attemptId/reset-session', async (req, reply) => {
    const { examId, attemptId } = req.params as { examId: string; attemptId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z.object({ reason: z.string().max(200).optional() }).parse(req.body ?? {});
    return ok(
      reply,
      await resetSession({
        examId,
        attemptId,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/teacher/exams/:examId/attempts/:attemptId/void', async (req, reply) => {
    const { examId, attemptId } = req.params as { examId: string; attemptId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z.object({ reason: z.string().min(2).max(200) }).parse(req.body);
    return ok(
      reply,
      await voidAttempt({ examId, attemptId, reason: body.reason, actorId: actor.id, actorRole: actor.role, ip: req.ip, requestId: req.id }),
    );
  });

  app.post('/api/v1/teacher/exams/:examId/alerts/:alertId/ack', async (req, reply) => {
    const { examId, alertId } = req.params as { examId: string; alertId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z.object({ note: z.string().max(200).optional() }).parse(req.body ?? {});
    return ok(
      reply,
      await ackAlert({
        examId,
        alertId,
        note: body.note,
        actorId: actor.id,
        actorRole: actor.role,
        schoolId: actor.schoolId,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.put('/api/v1/teacher/exams/:examId/result-visibility', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z
      .object({
        showQuestionScores: z.boolean().optional(),
        showCorrectAnswers: z.boolean().optional(),
        showAnalysis: z.boolean().optional(),
      })
      .parse(req.body);
    return ok(
      reply,
      await updateResultVisibility({
        examId,
        visibility: body,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  // ---------------- 阅卷 ----------------
  app.get('/api/v1/teacher/exams/:examId/grading/queue', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    const by = (req.query as { by?: string }).by === 'student' ? 'student' : 'question';
    return ok(reply, await gradingQueue(examId, by));
  });

  app.post('/api/v1/teacher/grading/tasks/:taskId/confirm', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const { actor } = await ownedTask(req, taskId);
    const body = z
      .object({
        score: z.number().min(0),
        hitRubricIds: z.array(z.string().uuid()).optional(),
        comment: z.string().max(500).optional(),
        reason: z.string().max(300).optional(),
      })
      .parse(req.body);
    return ok(
      reply,
      await confirmScore({
        taskId,
        score: body.score,
        hitRubricIds: body.hitRubricIds,
        comment: body.comment,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/teacher/grading/tasks/:taskId/diff-review', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const { actor } = await ownedTask(req, taskId);
    const body = z
      .object({
        decision: z.enum(['accept_teacher', 'adjust']),
        finalScore: z.number().min(0).optional(),
        reason: z.string().min(2).max(500),
      })
      .parse(req.body);
    return ok(
      reply,
      await diffReview({
        taskId,
        decision: body.decision,
        finalScore: body.finalScore,
        reason: body.reason,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.post('/api/v1/teacher/grading/tasks/:taskId/ai-suggest', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    await ownedTask(req, taskId);
    await insert('jobs', { id: uuidv7(), type: 'ai_grade', payload: { taskId }, status: 'queued' });
    await q("UPDATE grading_tasks SET status='pending', ai_status='queued', error_code=NULL WHERE id=$1 AND status <> 'final'", [taskId]);
    return ok(reply, { queued: true });
  });

  app.get('/api/v1/teacher/grading/tasks/:taskId/ai-invocations', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    await ownedTask(req, taskId);
    return ok(reply, await aiInvocationsForTask(taskId));
  });

  app.get('/api/v1/teacher/ai-invocations/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    await actorOf(req);
    return ok(reply, await aiInvocationDetail(id));
  });

  // ---------------- 成绩 ----------------
  app.get('/api/v1/teacher/exams/:examId/results', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, { items: await teacherResults(examId) });
  });

  app.post('/api/v1/teacher/exams/:examId/results/publish', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z
      .object({ attemptIds: z.array(z.string().uuid()).nullable().optional(), note: z.string().max(300).optional() })
      .parse(req.body ?? {});
    return ok(
      reply,
      await publishResults({
        examId,
        attemptIds: body.attemptIds,
        note: body.note,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  app.get('/api/v1/teacher/exams/:examId/analytics', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, await examAnalytics(examId));
  });

  app.post('/api/v1/teacher/exams/:examId/exports', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    const { actor } = await ownedExam(req, examId);
    const body = z
      .object({
        type: z.enum(['score_xlsx', 'analysis_xlsx', 'answer_sheet_pdf', 'analysis_pdf']),
        scope: z.record(z.unknown()).optional(),
      })
      .parse(req.body);
    const result = await createExport({
      examId,
      type: body.type,
      scope: body.scope,
      actorId: actor.id,
      actorRole: actor.role,
      ip: req.ip,
      requestId: req.id,
    });
    return reply.code(202).send({
      data: result,
      meta: { requestId: req.id, serverNow: new Date().toISOString() },
    });
  });

  app.get('/api/v1/teacher/exports/:exportId', async (req, reply) => {
    const { exportId } = req.params as { exportId: string };
    const actor = await actorOf(req);
    const row = await one<{ exam_id: string }>('SELECT exam_id FROM exports WHERE id = $1', [exportId]);
    if (!row) throw errors.notFound('导出任务不存在');
    const exam = await getExam(row.exam_id);
    await assertExamOwner(actor.id, actor.role, exam);
    return ok(reply, await exportStatus(exportId));
  });

  app.get('/api/v1/teacher/exams/:examId/exports', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, { items: await listExports(examId) });
  });

  app.get('/api/v1/teacher/exams/:examId/objections', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, { items: await listObjections(examId) });
  });

  app.post('/api/v1/teacher/objections/:id/handle', async (req, reply) => {
    const { id } = req.params as { id: string };
    const actor = await actorOf(req);
    const obj = await one<{ exam_id: string }>('SELECT exam_id FROM objections WHERE id = $1', [id]);
    if (!obj) throw errors.notFound('异议不存在');
    const exam = await getExam(obj.exam_id);
    await assertExamOwner(actor.id, actor.role, exam);
    const body = z.object({ status: z.enum(['resolved', 'rejected']), conclusion: z.string().min(2).max(500) }).parse(req.body);
    return ok(
      reply,
      await handleObjection({
        objectionId: id,
        status: body.status,
        conclusion: body.conclusion,
        actorId: actor.id,
        actorRole: actor.role,
        ip: req.ip,
        requestId: req.id,
      }),
    );
  });

  // ---------------- 风控默认值 ----------------
  app.get('/api/v1/teacher/settings/risk-defaults', async (req, reply) => {
    const actor = await actorOf(req);
    return ok(reply, await getRiskDefaults(actor.schoolId));
  });

  app.put('/api/v1/teacher/settings/risk-defaults', async (req, reply) => {
    const actor = await actorOf(req);
    const body = z.record(z.unknown()).parse(req.body);
    return ok(
      reply,
      await updateRiskDefaults({ schoolId: actor.schoolId, actorId: actor.id, actorRole: actor.role, value: body, ip: req.ip, requestId: req.id }),
    );
  });

  // 抽查（教师端只读提示；实际抽取在管理端）
  app.get('/api/v1/teacher/exams/:examId/sampling', async (req, reply) => {
    const { examId } = req.params as { examId: string };
    await ownedExam(req, examId);
    return ok(reply, { items: await samplingSummary(examId) });
  });

  // 保留接口：教师查看学生成绩（用于核对，不含正文）
  app.get('/api/v1/teacher/exams/:examId/attempts/:attemptId/result', async (req, reply) => {
    const { examId, attemptId } = req.params as { examId: string; attemptId: string };
    await ownedExam(req, examId);
    const attempt = await one<{ student_id: string }>('SELECT student_id FROM attempts WHERE id = $1 AND exam_id = $2', [
      attemptId,
      examId,
    ]);
    if (!attempt) throw errors.notFound('答卷不存在');
    return ok(reply, await studentResult(examId, attempt.student_id));
  });
}
