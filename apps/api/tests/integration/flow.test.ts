import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { closePool, one, pool, q } from '../../src/db.js';
import { verifyAuditChain } from '../../src/audit.js';
import { runPendingJobs } from '../../src/jobs.js';
import { ageAttempt, api, createApp, createFixture, resetDb, staffLogin, studentLogin } from '../helpers.js';

let app: FastifyInstance;
let fixture: Awaited<ReturnType<typeof createFixture>>;
let studentSession: Awaited<ReturnType<typeof studentLogin>>['session'];
let attemptId = '';
let teacher: Awaited<ReturnType<typeof staffLogin>>;
let admin: Awaited<ReturnType<typeof staffLogin>>;
let submissionId = '';
let taskId = '';
let aiSuggested = 0;

describe.sequential('学生端 + 阅卷 + 发布 + 管理端 全链路', () => {
  beforeAll(async () => {
    process.env.DEADLINE_SCAN = 'false';
    await resetDb();
    fixture = await createFixture({ startOffsetMin: -10, durationMin: 90 });
    app = await createApp();
    teacher = await staffLogin(app, 'teacher01');
    admin = await staffLogin(app, 'admin');
  });

  afterAll(async () => {
    await app.close();
  });

  it('准考证+姓名+口令三要素校验，连续失败 5 次锁定 10 分钟', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await studentLogin(app, fixture.examId, {
        name: fixture.student1.name,
        ticket: fixture.student1.ticket,
        code: 'WRONG1',
        clientId: 'device-lock',
      });
      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('ADMISSION_MISMATCH');
    }
    const locked = await studentLogin(app, fixture.examId, {
      name: fixture.student1.name,
      ticket: fixture.student1.ticket,
      code: fixture.accessCode,
      clientId: 'device-lock',
    });
    expect(locked.statusCode).toBe(423);
    expect(locked.body.error.code).toBe('ADMISSION_LOCKED');
    expect(locked.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('正确凭证准入，返回考试信息与会话 Cookie', async () => {
    const res = await studentLogin(app, fixture.examId, {
      name: fixture.student2.name,
      ticket: fixture.student2.ticket,
      code: fixture.accessCode,
      clientId: 'device-a',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.candidate.name).toBe(fixture.student2.name);
    expect(res.body.data.attempt).toBeNull();
    expect(res.session.cookies.exam_sid).toBeTruthy();
    expect(res.session.csrf).toBeTruthy();
    studentSession = res.session;
  });

  it('未确认考前须知不能开考；空请求体返回明确字段错误；确认后可开考', async () => {
    const denied = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/attempt`, {
      session: studentSession,
      payload: { clientId: 'device-a' },
    });
    expect(denied.statusCode).toBeGreaterThanOrEqual(400);

    // 空 JSON 请求体：返回 422 字段错误，而不是 Fastify 解析层 400
    const empty = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/attempt`, {
      session: studentSession,
      headers: { 'content-type': 'application/json' },
    });
    expect(empty.statusCode).toBe(422);
    expect(empty.body.error.code).toBe('VALIDATION_FAILED');
    expect(empty.body.error.details.fields[0].field).toBe('body');

    // 空对象同样返回明确字段错误
    const blank = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/attempt`, {
      session: studentSession,
      payload: {},
    });
    expect(blank.statusCode).toBe(422);
    expect(blank.body.error.code).toBe('VALIDATION_FAILED');
    expect(blank.body.error.details.fields[0].field).toBe('clientId');

    const consent = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/consent`, {
      session: studentSession,
      payload: { accepted: true },
    });
    expect(consent.statusCode).toBe(204);

    const started = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/attempt`, {
      session: studentSession,
      payload: { clientId: 'device-a' },
    });
    expect(started.statusCode).toBe(200);
    const bundle = started.body.data;
    attemptId = bundle.attempt.id;
    expect(bundle.questions).toHaveLength(4);
    expect(JSON.stringify(bundle)).not.toContain('"answer"');
    expect(bundle.questions[3].hasRubrics).toBe(true);

    // 迟到不补时：10 分钟前开考，交卷截止仍是开考后 90 分钟
    const deadline = new Date(bundle.attempt.deadlineAt).getTime();
    const expected = new Date(new Date(bundle.exam.startAt).getTime() + 90 * 60_000).getTime();
    expect(Math.abs(deadline - expected)).toBeLessThan(5_000);
  });

  it('自动保存按 clientSeq 合并，重复与过期写入幂等处理', async () => {
    const qids = fixture.questionIds;
    const mutations = [
      {
        questionId: qids[0],
        value: 'B',
        clientSeq: 1,
        clientUpdatedAt: new Date(Date.now() - 3000).toISOString(),
        clientMutationId: 'mut-1',
      },
      {
        questionId: qids[1],
        value: ['A', 'B', 'D'],
        clientSeq: 2,
        clientUpdatedAt: new Date(Date.now() - 2000).toISOString(),
        clientMutationId: 'mut-2',
      },
      {
        questionId: qids[2],
        value: ['FIFO'],
        clientSeq: 3,
        clientUpdatedAt: new Date(Date.now() - 1000).toISOString(),
        clientMutationId: 'mut-3',
      },
      {
        questionId: qids[3],
        value: '最坏 O(n²)，当序列有序时划分极不均衡，递归深度为 n，可用随机化枢轴改进。',
        clientSeq: 4,
        clientUpdatedAt: new Date().toISOString(),
        clientMutationId: 'mut-4',
      },
    ];
    const saved = await api(app, 'PUT', `/api/v1/student/attempts/${attemptId}/answers`, {
      session: studentSession,
      payload: { mutations },
    });
    expect(saved.statusCode, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.accepted).toHaveLength(4);
    const revision = saved.body.data.revision;
    expect(revision).toBeGreaterThan(0);

    const duplicate = await api(app, 'PUT', `/api/v1/student/attempts/${attemptId}/answers`, {
      session: studentSession,
      payload: { mutations: [mutations[0]] },
    });
    expect(duplicate.body.data.accepted).toContain(qids[0]);
    expect(duplicate.body.data.revision).toBe(revision);

    const stale = await api(app, 'PUT', `/api/v1/student/attempts/${attemptId}/answers`, {
      session: studentSession,
      payload: {
        mutations: [
          {
            questionId: qids[0],
            value: 'C',
            clientSeq: 0,
            clientUpdatedAt: new Date(Date.now() - 9000).toISOString(),
            clientMutationId: 'mut-0',
          },
        ],
      },
    });
    expect(stale.body.data.stale).toContain(qids[0]);
    expect(stale.body.data.revision).toBe(revision);

    const bundle = await api(app, 'GET', `/api/v1/student/attempts/${attemptId}`, { session: studentSession });
    expect(bundle.body.data.answers.find((a: any) => a.questionId === qids[0]).value).toBe('B');
    expect(bundle.body.data.attempt.revision).toBe(revision);
  });

  it('新设备登录踢出旧会话，旧端立即失效', async () => {
    const second = await studentLogin(app, fixture.examId, {
      name: fixture.student2.name,
      ticket: fixture.student2.ticket,
      code: fixture.accessCode,
      clientId: 'device-b',
    });
    expect(second.statusCode).toBe(200);
    const old = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/heartbeat`, {
      session: studentSession,
    });
    expect(old.statusCode).toBe(401);
    expect(old.body.error.code).toBe('SESSION_REVOKED');
    studentSession = second.session;
    const monitor = await api(app, 'GET', `/api/v1/teacher/exams/${fixture.examId}/monitor`, { session: teacher });
    expect(monitor.body.data.alerts.some((a: any) => a.type === 'multi_device')).toBe(true);
  });

  it('切屏只记录 page_hidden，达到阈值告警且事件去重', async () => {
    const events = [1, 2, 3].map((i) => ({
      clientEventId: `evt-${i}`,
      type: 'page_hidden',
      startedAt: new Date(Date.now() - (5000 - i * 1500)).toISOString(),
      endedAt: new Date(Date.now() - (5000 - i * 1500) + 800).toISOString(),
      durationMs: 800,
    }));
    const res = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/behavior-events`, {
      session: studentSession,
      payload: { events },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.switchCount).toBe(3);
    expect(res.body.data.alertTriggered).toBe(true);
    expect(res.body.data.autoSubmitted).toBe(false);

    const dup = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/behavior-events`, {
      session: studentSession,
      payload: { events: [events[0]] },
    });
    expect(dup.body.data.switchCount).toBe(3);
    expect(dup.body.data.accepted).toEqual([]);

    const monitor = await api(app, 'GET', `/api/v1/teacher/exams/${fixture.examId}/monitor`, { session: teacher });
    const row = monitor.body.data.students.find((s: any) => s.attemptId === attemptId);
    expect(row.switchCount).toBe(3);
    expect(monitor.body.data.alerts.some((a: any) => a.type === 'switch_threshold')).toBe(true);
  });

  it('开考 30 分钟内禁止交卷（服务端拦截）', async () => {
    const res = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/submit`, {
      session: studentSession,
      payload: { submitType: 'manual', submissionId: 'sub-early' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('SUBMIT_WINDOW_LOCKED');
  });

  it('幂等交卷：重复请求返回同一 submissionId，交卷后答案锁定', async () => {
    await ageAttempt(attemptId, 40);
    const payload = { submitType: 'manual', submissionId: 'sub-main' };
    const first = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/submit`, {
      session: studentSession,
      payload,
      headers: { 'idempotency-key': 'idem-main' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.body.data.status).toBe('submitted');
    submissionId = first.body.data.submissionId;
    expect(submissionId).toBeTruthy();

    const second = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/submit`, {
      session: studentSession,
      payload,
      headers: { 'idempotency-key': 'idem-main' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.body.data.submissionId).toBe(submissionId);

    const saveAfter = await api(app, 'PUT', `/api/v1/student/attempts/${attemptId}/answers`, {
      session: studentSession,
      payload: {
        mutations: [
          {
            questionId: fixture.questionIds[0],
            value: 'A',
            clientSeq: 99,
            clientUpdatedAt: new Date().toISOString(),
            clientMutationId: 'late-write',
          },
        ],
      },
    });
    expect(saveAfter.statusCode).toBe(409);
    expect(saveAfter.body.error.code).toBe('ATTEMPT_LOCKED');

    // 恢复开考时间，避免影响后续用例的迟到入场判定
    await q("UPDATE exams SET start_at = now() - interval '10 minutes' WHERE id = $1", [fixture.examId]);
  });

  it('学生不能访问他人答卷（对象级权限）', async () => {
    const other = await studentLogin(app, fixture.examId, {
      name: fixture.student3.name,
      ticket: fixture.student3.ticket,
      code: fixture.accessCode,
      clientId: 'device-c',
    });
    expect(other.statusCode).toBe(200);
    const res = await api(app, 'GET', `/api/v1/student/attempts/${attemptId}`, { session: other.session });
    expect(res.statusCode).toBe(403);
  });

  it('AI 建议分异步生成，不阻塞交卷；建议分不写最终分', async () => {
    const pending = await one<{ count: number }>("SELECT count(*)::int AS count FROM jobs WHERE status='queued'");
    expect(pending?.count).toBeGreaterThan(0);
    await runPendingJobs(20);

    const queue = await api(app, 'GET', `/api/v1/teacher/exams/${fixture.examId}/grading/queue`, { session: teacher });
    expect(queue.statusCode).toBe(200);
    expect(queue.body.data.items).toHaveLength(1);
    const item = queue.body.data.items[0];
    taskId = item.taskId;
    expect(item.aiSuggestedScore).not.toBeNull();
    expect(item.finalScore).toBeNull();
    expect(item.aiHitRubricIds.length).toBeGreaterThan(0);
    aiSuggested = item.aiSuggestedScore;

    const invocations = await api(app, 'GET', `/api/v1/teacher/grading/tasks/${taskId}/ai-invocations`, {
      session: teacher,
    });
    expect(invocations.body.data.length).toBe(1);
    expect(invocations.body.data[0].payloadContainsPII).toBe(false);
    expect(invocations.body.data[0].providerRequestId).toBeTruthy();
    expect(invocations.body.data[0].dataPolicyVersion).toBeTruthy();
  });

  it('教师确认分与 AI 差异超阈值 → 进入差异复核，发布被阻塞', async () => {
    const low = Math.max(0, aiSuggested - 12);
    const confirm = await api(app, 'POST', `/api/v1/teacher/grading/tasks/${taskId}/confirm`, {
      session: teacher,
      payload: { score: low, comment: '采分点覆盖不足' },
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.body.data.diffReviewRequired).toBe(true);
    expect(confirm.body.data.eligibleForPublish).toBe(false);

    const publish = await api(app, 'POST', `/api/v1/teacher/exams/${fixture.examId}/results/publish`, {
      session: teacher,
      payload: {},
    });
    expect(publish.statusCode).toBe(409);
    expect(publish.body.error.code).toBe('DIFF_REVIEW_PENDING');
  });

  it('差异复核后可发布，成绩按可见范围裁剪', async () => {
    const review = await api(app, 'POST', `/api/v1/teacher/grading/tasks/${taskId}/diff-review`, {
      session: teacher,
      payload: { decision: 'accept_teacher', reason: '复核确认学生遗漏关键采分点' },
    });
    expect(review.statusCode).toBe(200);
    expect(review.body.data.diffReviewStatus).toBe('resolved');

    const publish = await api(app, 'POST', `/api/v1/teacher/exams/${fixture.examId}/results/publish`, {
      session: teacher,
      payload: {},
    });
    expect(publish.statusCode).toBe(200);
    expect(publish.body.data.published).toBe(1);

    const result = await api(app, 'GET', `/api/v1/student/exams/${fixture.examId}/result`, {
      session: studentSession,
    });
    expect(result.statusCode).toBe(200);
    expect(result.body.data.totalScore).toBeGreaterThanOrEqual(25);
    expect(result.body.data.questionScores).toBeUndefined();
    expect(result.body.data.correctAnswers).toBeUndefined();
    expect(result.body.data.analysis).toBeUndefined();
    expect(typeof result.body.data.passed).toBe('boolean');
  });

  it('开放成绩明细后学生可见题目分、答案与解析', async () => {
    const update = await api(app, 'PUT', `/api/v1/teacher/exams/${fixture.examId}/result-visibility`, {
      session: teacher,
      payload: { showAnalysis: true },
    });
    expect(update.statusCode).toBe(200);
    expect(update.body.data.showQuestionScores).toBe(true);
    expect(update.body.data.showCorrectAnswers).toBe(true);

    const result = await api(app, 'GET', `/api/v1/student/exams/${fixture.examId}/result`, {
      session: studentSession,
    });
    expect(result.body.data.questionScores).toHaveLength(4);
    expect(result.body.data.correctAnswers).toHaveLength(4);
    expect(result.body.data.analysis).toHaveLength(4);
  });

  it('成绩异议：期内可提交，每题限一次', async () => {
    const first = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/objections`, {
      session: studentSession,
      payload: { questionId: fixture.questionIds[3], reason: '我的采分点表述被遗漏，请复核' },
    });
    expect(first.statusCode).toBe(200);
    const second = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/objections`, {
      session: studentSession,
      payload: { questionId: fixture.questionIds[3], reason: '对评分标准仍有疑问，申请再次复核' },
    });
    expect(second.statusCode).toBe(409);
  });

  it('管理端抽查可调整分数并生成新成绩版本，同时写审计', async () => {
    const draw = await api(app, 'POST', `/api/v1/admin/exams/${fixture.examId}/review-samples/draw`, {
      session: admin,
      payload: { ratio: 0.5 },
    });
    expect(draw.statusCode).toBe(200);
    expect(draw.body.data.sampleSize).toBe(1);

    const list = await api(app, 'GET', `/api/v1/admin/exams/${fixture.examId}/review-samples`, { session: admin });
    const sample = list.body.data.samples[0];
    const adjusted = await api(app, 'POST', `/api/v1/admin/review-samples/${sample.id}/submit`, {
      session: admin,
      payload: { status: 'adjusted', reviewedScore: Number(sample.originalScore) + 5, conclusion: '抽查发现漏判一个采分点' },
    });
    expect(adjusted.statusCode).toBe(200);
    expect(adjusted.body.data.reviewedScore).toBe(Number(sample.originalScore) + 5);

    const versions = await q('SELECT * FROM exam_results WHERE attempt_id = $1 ORDER BY version', [attemptId]);
    expect(versions).toHaveLength(2);
    expect(versions[1].superseded_by).toBeNull();
    expect(Number(versions[1].total_score)).toBe(Number(versions[0].total_score) + 5);

    const result = await api(app, 'GET', `/api/v1/student/exams/${fixture.examId}/result`, {
      session: studentSession,
    });
    expect(result.body.data.totalScore).toBe(Number(versions[1].total_score));

    const logs = await api(app, 'GET', '/api/v1/admin/audit-logs', { session: admin });
    const actions = logs.body.data.items.map((l: any) => l.action);
    expect(actions).toContain('sampling.draw');
    expect(actions).toContain('sampling.submit');
    expect(await verifyAuditChain(fixture.schoolId)).toBe(true);
  });

  it('已交卷考生重新进入返回 ALREADY_SUBMITTED 并携带恢复 S5 的上下文', async () => {
    const again = await studentLogin(app, fixture.examId, {
      name: fixture.student2.name,
      ticket: fixture.student2.ticket,
      code: fixture.accessCode,
      clientId: 'device-after-submit',
    });
    expect(again.statusCode).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_SUBMITTED');
    expect(again.body.error.details.attemptId).toBe(attemptId);
    expect(again.body.error.details.status).toBe('submitted');
    expect(again.body.error.details.candidate.name).toBe(fixture.student2.name);
    expect(again.body.error.details.candidate.ticketNo).toBe(fixture.student2.ticket);
  });

  it('管理员查看答卷正文需二次确认并留痕', async () => {
    const denied = await api(app, 'POST', `/api/v1/admin/attempts/${attemptId}/reveal`, {
      session: admin,
      payload: { reason: '核查异常', confirm: false },
    });
    expect(denied.statusCode).toBe(422);
    const okRes = await api(app, 'POST', `/api/v1/admin/attempts/${attemptId}/reveal`, {
      session: admin,
      payload: { reason: '学生申请核查异常', confirm: true },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.data.answers).toHaveLength(4);
    const logs = await q("SELECT * FROM audit_logs WHERE action = 'answer.reveal' AND object_id = $1", [attemptId]);
    expect(logs).toHaveLength(1);
  });

  it('成绩导出 XLSX 通过 Worker 生成并可下载', async () => {
    const created = await api(app, 'POST', `/api/v1/teacher/exams/${fixture.examId}/exports`, {
      session: teacher,
      payload: { type: 'score_xlsx' },
    });
    expect(created.statusCode).toBe(202);
    await runPendingJobs(10);
    const status = await api(app, 'GET', `/api/v1/teacher/exports/${created.body.data.exportId}`, { session: teacher });
    expect(status.statusCode).toBe(200);
    expect(status.body.data.status).toBe('completed');
    expect(status.body.data.downloadUrl).toBeTruthy();
    const url = new URL(status.body.data.downloadUrl);
    const download = await app.inject({ method: 'GET', url: `${url.pathname}${url.search}` });
    expect(download.statusCode).toBe(200);
    expect(Buffer.from(download.rawPayload).length).toBeGreaterThan(1000);
  });

  it('PPDF 答题卡导出可用时生成 PDF', async () => {
    const chromium = process.env.CHROMIUM_PATH ?? '';
    if (!chromium || !existsSync(chromium)) return;
    const created = await api(app, 'POST', `/api/v1/teacher/exams/${fixture.examId}/exports`, {
      session: teacher,
      payload: { type: 'answer_sheet_pdf' },
    });
    expect(created.statusCode).toBe(202);
    await runPendingJobs(5);
    const status = await api(app, 'GET', `/api/v1/teacher/exports/${created.body.data.exportId}`, { session: teacher });
    expect(status.body.data.status).toBe('completed');
    const url = new URL(status.body.data.downloadUrl);
    const download = await app.inject({ method: 'GET', url: `${url.pathname}${url.search}` });
    expect(Buffer.from(download.rawPayload).subarray(0, 4).toString()).toBe('%PDF');
  });

  it('保留策略默认：审计 36 个月，答卷 12 个月', async () => {
    const res = await api(app, 'GET', '/api/v1/admin/retention-policies', { session: admin });
    const map = new Map(res.body.data.items.map((p: any) => [p.dataType, p]));
    expect((map.get('audit_logs') as any).retentionMonths).toBe(36);
    expect((map.get('answers') as any).retentionMonths).toBe(12);
    expect((map.get('behavior_events') as any).retentionMonths).toBe(12);

    const dry = await api(app, 'POST', '/api/v1/admin/deletion-jobs/dry-run', { session: admin });
    expect(dry.statusCode).toBe(200);
    expect(dry.body.data.policies.length).toBeGreaterThanOrEqual(4);
  });

  it('教师端看板与成绩分析可读取', async () => {
    const analytics = await api(app, 'GET', `/api/v1/teacher/exams/${fixture.examId}/analytics`, { session: teacher });
    expect(analytics.statusCode).toBe(200);
    expect(analytics.body.data.participants).toBe(1);
    expect(analytics.body.data.perQuestion).toHaveLength(4);

    const dashboard = await api(app, 'GET', '/api/v1/admin/dashboard', { session: admin });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.body.data.examCount).toBe(1);
    expect(dashboard.body.data.sampling.samples).toBe(1);
  });
});

describe.sequential('风控策略与准入边界', () => {
  let localApp: FastifyInstance;

  beforeAll(async () => {
    await resetDb();
    localApp = await createApp();
  });

  afterAll(async () => {
    await localApp.close();
  });

  it('迟到超过入场截止时间禁止进入，并记入迟到名单', async () => {
    const f = await createFixture({ startOffsetMin: -40, durationMin: 90 });
    const res = await studentLogin(localApp, f.examId, {
      name: f.student3.name,
      ticket: f.student3.ticket,
      code: f.accessCode,
      clientId: 'late-device',
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('LATE_ENTRY_CLOSED');
    expect(res.body.error.details.makeupEligible).toBe(true);
    const roster = await one<{ status: string; late_absent_at: Date | null }>(
      'SELECT status, late_absent_at FROM exam_rosters WHERE exam_id = $1 AND student_id = $2',
      [f.examId, f.student3.id],
    );
    expect(roster?.status).toBe('late_absent');
    expect(roster?.late_absent_at).toBeTruthy();
  });

  it('关闭迟到限制时允许入场，但不补时且统一按结束时间收卷', async () => {
    const f = await createFixture({ startOffsetMin: -40, durationMin: 90, lateEntryLimitEnabled: false });
    const login = await studentLogin(localApp, f.examId, {
      name: f.student3.name,
      ticket: f.student3.ticket,
      code: f.accessCode,
      clientId: 'late-open-device',
    });
    expect(login.statusCode).toBe(200);
    expect(login.body.data.exam.lateEntryLimitEnabled).toBe(false);
    expect(login.body.data.exam.lateEntryCutoffAt).toBeNull();
    await api(localApp, 'POST', `/api/v1/student/exams/${f.examId}/consent`, {
      session: login.session,
      payload: { accepted: true },
    });
    const started = await api(localApp, 'POST', `/api/v1/student/exams/${f.examId}/attempt`, {
      session: login.session,
      payload: { clientId: 'late-open-device' },
    });
    expect(started.statusCode).toBe(200);
    const attempt = await one<{ deadline_at: Date; late_entry: boolean; entry_type: string }>(
      'SELECT deadline_at, late_entry, entry_type FROM attempts WHERE id = $1',
      [started.body.data.attempt.id],
    );
    const exam = await one<{ end_at: Date }>('SELECT end_at FROM exams WHERE id = $1', [f.examId]);
    expect(new Date(attempt!.deadline_at).getTime()).toBe(new Date(exam!.end_at).getTime());
    expect(attempt!.late_entry).toBe(true);
    expect(attempt!.entry_type).toBe('regular');

    // 迟到 40 分钟入场即处于可交卷段：立即交卷成功，不得返回 409 / 1800 秒重试
    const submitted = await api(localApp, 'POST', `/api/v1/student/attempts/${started.body.data.attempt.id}/submit`, {
      session: login.session,
      payload: { submitType: 'manual', submissionId: 'late-open-submit' },
    });
    expect(submitted.statusCode, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body.data.status).toBe('submitted');
  });

  it('从迟到/缺考名单生成独立补考场次，补考成绩单独归属', async () => {
    const f = await createFixture({ startOffsetMin: -40, durationMin: 90 });
    // 两名考生分别形成迟到未入场与缺考
    const late = await studentLogin(localApp, f.examId, {
      name: f.student2.name,
      ticket: f.student2.ticket,
      code: f.accessCode,
      clientId: 'makeup-late',
    });
    expect(late.statusCode).toBe(409);
    expect(late.body.error.code).toBe('LATE_ENTRY_CLOSED');
    // 名单定型需源场次结束：把场次推进到已结束状态
    await q("UPDATE exams SET start_at = now() - interval '3 hours', end_at = now() - interval '2 hours' WHERE id = $1", [
      f.examId,
    ]);
    // 管理员可跨场次操作；教师需为场次创建者或被授权班级（本用例聚焦补考链路）
    const teacher = await staffLogin(localApp, 'admin');

    const candidates = await api(localApp, 'GET', `/api/v1/teacher/exams/${f.examId}/makeup-candidates`, {
      session: teacher,
    });
    expect(candidates.statusCode).toBe(200);
    expect(candidates.body.data.candidates.length).toBeGreaterThanOrEqual(2);
    expect(candidates.body.data.lateAbsent).toBeGreaterThanOrEqual(1);

    const startAt = new Date(Date.now() - 5 * 60_000);
    const created = await api(localApp, 'POST', `/api/v1/teacher/exams/${f.examId}/makeups`, {
      session: teacher,
      payload: {
        title: '数据结构测试 · 补考',
        startAt: startAt.toISOString(),
        durationMin: 60,
        lateEntryLimitEnabled: true,
        lateEntryLimitMin: 15,
        includeReasons: ['late_absent', 'absent'],
        accessCode: 'MK7Q2P',
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body.data.makeupRound).toBe(1);
    expect(created.body.data.rosterCount).toBeGreaterThanOrEqual(2);
    expect(created.body.data.accessCode).toBe('MK7Q2P');
    const makeupExamId = created.body.data.makeupExamId;

    const exam = await one<{ exam_type: string; makeup_source_exam_id: string }>(
      'SELECT exam_type, makeup_source_exam_id FROM exams WHERE id = $1',
      [makeupExamId],
    );
    expect(exam!.exam_type).toBe('makeup');
    expect(exam!.makeup_source_exam_id).toBe(f.examId);
    const sourceRosters = await q<{ status: string }>(
      "SELECT status FROM exam_rosters WHERE exam_id = $1 AND status = 'makeup_assigned'",
      [f.examId],
    );
    expect(sourceRosters.length).toBe(created.body.data.rosterCount);

    const makeupCandidatesAfter = await api(localApp, 'GET', `/api/v1/teacher/exams/${f.examId}/makeup-candidates`, {
      session: teacher,
    });
    expect(makeupCandidatesAfter.body.data.candidates.length).toBe(0);

    // 补考名单独立，可正常准入；attempt 标记 entry_type=makeup
    const makeupLogin = await studentLogin(localApp, makeupExamId, {
      name: f.student2.name,
      ticket: f.student2.ticket,
      code: 'MK7Q2P',
      clientId: 'makeup-device',
    });
    expect(makeupLogin.statusCode).toBe(200);
    await api(localApp, 'POST', `/api/v1/student/exams/${makeupExamId}/consent`, {
      session: makeupLogin.session,
      payload: { accepted: true },
    });
    const makeupStart = await api(localApp, 'POST', `/api/v1/student/exams/${makeupExamId}/attempt`, {
      session: makeupLogin.session,
      payload: { clientId: 'makeup-device' },
    });
    expect(makeupStart.statusCode).toBe(200);
    const attempt = await one<{ entry_type: string }>('SELECT entry_type FROM attempts WHERE id = $1', [
      makeupStart.body.data.attempt.id,
    ]);
    expect(attempt!.entry_type).toBe('makeup');
  });

  it('开启自动交卷时，切屏达到阈值立即强制收卷', async () => {
    const f = await createFixture({ startOffsetMin: -5, durationMin: 90, autoSubmit: true, switchThreshold: 2 });
    const login = await studentLogin(localApp, f.examId, {
      name: f.student2.name,
      ticket: f.student2.ticket,
      code: f.accessCode,
      clientId: 'auto-device',
    });
    expect(login.statusCode).toBe(200);
    await api(localApp, 'POST', `/api/v1/student/exams/${f.examId}/consent`, {
      session: login.session,
      payload: { accepted: true },
    });
    const start = await api(localApp, 'POST', `/api/v1/student/exams/${f.examId}/attempt`, {
      session: login.session,
      payload: { clientId: 'auto-submit-device' },
    });
    const aid = start.body.data.attempt.id;
    const events = [1, 2].map((i) => ({
      clientEventId: `auto-${i}`,
      type: 'page_hidden',
      startedAt: new Date(Date.now() - (3000 - i * 1000)).toISOString(),
      endedAt: new Date(Date.now() - (3000 - i * 1000) + 800).toISOString(),
    }));
    const res = await api(localApp, 'POST', `/api/v1/student/attempts/${aid}/behavior-events`, {
      session: login.session,
      payload: { events },
    });
    expect(res.body.data.autoSubmitted).toBe(true);
    const status = await api(localApp, 'GET', `/api/v1/student/attempts/${aid}/status`, { session: login.session });
    expect(status.body.data.status).toBe('forced_submitted');
    const row = await one<{ status: string }>('SELECT status FROM attempts WHERE id = $1', [aid]);
    expect(row?.status).toBe('forced_submitted');
  });

  it('截止时间后心跳触发服务端自动收卷', async () => {
    const f = await createFixture({ startOffsetMin: -5, durationMin: 90 });
    const login = await studentLogin(localApp, f.examId, {
      name: f.student2.name,
      ticket: f.student2.ticket,
      code: f.accessCode,
      clientId: 'deadline-device',
    });
    await api(localApp, 'POST', `/api/v1/student/exams/${f.examId}/consent`, {
      session: login.session,
      payload: { accepted: true },
    });
    const start = await api(localApp, 'POST', `/api/v1/student/exams/${f.examId}/attempt`, {
      session: login.session,
      payload: { clientId: 'deadline-device' },
    });
    const aid = start.body.data.attempt.id;
    await pool.query("UPDATE attempts SET deadline_at = now() - interval '1 second' WHERE id = $1", [aid]);
    const hb = await api(localApp, 'POST', `/api/v1/student/attempts/${aid}/heartbeat`, { session: login.session });
    expect(hb.statusCode).toBe(200);
    expect(hb.body.data.status).toBe('auto_submitted');
    const sub = await one('SELECT * FROM submissions WHERE attempt_id = $1', [aid]);
    expect(sub).not.toBeNull();
  });
});

afterAll(async () => {
  await closePool();
});
