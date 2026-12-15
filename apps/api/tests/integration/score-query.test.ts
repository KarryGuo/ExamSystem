import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { insert, pool, q, uuidv7 } from '../../src/db.js';
import { ageAttempt, api, createApp, createFixture, resetDb, studentLogin } from '../helpers.js';

let app: FastifyInstance;
let fixture: Awaited<ReturnType<typeof createFixture>>;
let attemptId = '';
let resultId = '';
let studentSession: Awaited<ReturnType<typeof studentLogin>>['session'];

const QUERY = '/api/v1/public/score-query';
const ip = (n: number) => `10.40.${Math.floor(n / 250)}.${(n % 250) + 2}`;

function query(body: Record<string, unknown>, remoteAddress: string) {
  return api(app, 'POST', QUERY, { payload: body, remoteAddress });
}

describe.sequential('公开成绩查询（H5 / 微信，无需登录）', () => {
  beforeAll(async () => {
    await resetDb();
    fixture = await createFixture({ startOffsetMin: -5, durationMin: 90 });
    app = await createApp();
    const login = await studentLogin(app, fixture.examId, {
      name: fixture.student2.name,
      ticket: fixture.student2.ticket,
      code: fixture.accessCode,
      clientId: 'score-query-device',
    });
    expect(login.statusCode).toBe(200);
    studentSession = login.session;
    await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/consent`, {
      session: studentSession,
      payload: { accepted: true },
    });
    const started = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/attempt`, {
      session: studentSession,
      payload: { clientId: 'score-query-device' },
    });
    expect(started.statusCode).toBe(200);
    attemptId = started.body.data.attempt.id;
    await ageAttempt(attemptId, 40);
    const submit = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/submit`, {
      session: studentSession,
      payload: { submitType: 'manual', submissionId: 'score-query-submit' },
    });
    expect(submit.statusCode).toBe(200);
    // 交卷后把场次结束时间调到过去，模拟成绩已发布场景
    await pool.query("UPDATE exams SET end_at = now() - interval '1 minute' WHERE id = $1", [fixture.examId]);
  });

  afterAll(async () => {
    await app.close();
  });

  it('成绩未发布时返回明确文案', async () => {
    const res = await query(
      { name: fixture.student2.name, ticketNo: fixture.student2.ticket, accessCode: fixture.accessCode },
      ip(1),
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('RESULT_NOT_PUBLISHED');
    expect(res.body.error.message).toContain('尚未发布');
  });

  it('成绩发布后可查询，默认只返回总分、满分、及格线与是否及格', async () => {
    resultId = uuidv7();
    await insert('exam_results', {
      id: resultId,
      exam_id: fixture.examId,
      attempt_id: attemptId,
      student_id: fixture.student2.id,
      total_score: 42,
      objective_score: 30,
      subjective_score: 12,
      status: 'published',
      version: 1,
      published_at: new Date(),
    });
    const scores = [10, 10, 10, 20];
    // 交卷时客观题已自动生成分项记录，这里重建为完整的教师确认分
    await pool.query('DELETE FROM question_scores WHERE attempt_id = $1', [attemptId]);
    for (let i = 0; i < fixture.questionIds.length; i += 1) {
      await insert('question_scores', {
        id: uuidv7(),
        attempt_id: attemptId,
        question_id: fixture.questionIds[i],
        max_score: scores[i],
        objective_score: i < 3 ? scores[i] : null,
        final_score: i < 3 ? scores[i] : 12,
      });
    }

    const res = await query(
      { name: fixture.student2.name, ticketNo: fixture.student2.ticket, accessCode: fixture.accessCode },
      ip(2),
    );
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const data = res.body.data;
    expect(data.candidateName).toBe(fixture.student2.name);
    expect(data.title).toBe('数据结构测试');
    expect(data.totalScore).toBe(42);
    expect(data.fullScore).toBe(50);
    expect(data.passScore).toBe(30);
    expect(data.passed).toBe(true);
    expect(data).not.toHaveProperty('questionScores');
    expect(data).not.toHaveProperty('correctAnswers');
    expect(data).not.toHaveProperty('analysis');
  });

  it('姓名、准考证号或口令错误时统一文案', async () => {
    const cases = [
      { name: '查无此人', ticketNo: fixture.student2.ticket, accessCode: fixture.accessCode },
      { name: fixture.student2.name, ticketNo: '9999999999', accessCode: fixture.accessCode },
      { name: fixture.student2.name, ticketNo: fixture.student2.ticket, accessCode: 'AAAAAA' },
    ];
    const messages: string[] = [];
    for (let i = 0; i < cases.length; i += 1) {
      const res = await query(cases[i], ip(10 + i));
      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('SCORE_QUERY_MISMATCH');
      messages.push(res.body.error.message);
    }
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toBe('信息不匹配，请核对后重试');
  });

  it('按教师可见范围返回分项与解析', async () => {
    await pool.query('UPDATE exams SET result_visibility = $2 WHERE id = $1', [
      fixture.examId,
      JSON.stringify({ showQuestionScores: true, showCorrectAnswers: false, showAnalysis: false }),
    ]);
    const part = await query(
      { name: fixture.student2.name, ticketNo: fixture.student2.ticket, accessCode: fixture.accessCode },
      ip(20),
    );
    expect(part.statusCode).toBe(200);
    expect(part.body.data.questionScores).toHaveLength(4);
    expect(part.body.data.objectiveScore).toBe(30);
    expect(part.body.data.subjectiveScore).toBe(12);
    expect(part.body.data).not.toHaveProperty('correctAnswers');
    expect(part.body.data).not.toHaveProperty('analysis');

    await pool.query('UPDATE exams SET result_visibility = $2 WHERE id = $1', [
      fixture.examId,
      JSON.stringify({ showQuestionScores: true, showCorrectAnswers: true, showAnalysis: true }),
    ]);
    const full = await query(
      { name: fixture.student2.name, ticketNo: fixture.student2.ticket, accessCode: fixture.accessCode },
      ip(21),
    );
    expect(full.statusCode).toBe(200);
    expect(full.body.data.correctAnswers).toHaveLength(4);
    expect(full.body.data.analysis).toHaveLength(4);
    expect(full.body.data.analysis.every((x: any) => Array.isArray(x.rubrics))).toBe(true);
  });

  it('连续 5 次失败后锁定 15 分钟，即使口令正确也拒绝', async () => {
    const wrong = { name: fixture.student1.name, ticketNo: fixture.student1.ticket, accessCode: 'ZZZZZZ' };
    for (let i = 0; i < 5; i += 1) {
      const res = await query(wrong, ip(30));
      expect(res.statusCode).toBe(401);
    }
    const locked = await query(
      { name: fixture.student1.name, ticketNo: fixture.student1.ticket, accessCode: fixture.accessCode },
      ip(30),
    );
    expect(locked.statusCode).toBe(423);
    expect(locked.body.error.code).toBe('SCORE_QUERY_LOCKED');
    expect(locked.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(locked.body.error.details.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
  });

  it('成绩已过期时返回明确文案', async () => {
    await pool.query('UPDATE exam_results SET purged_at = now() WHERE id = $1', [resultId]);
    const res = await query(
      { name: fixture.student2.name, ticketNo: fixture.student2.ticket, accessCode: fixture.accessCode },
      ip(40),
    );
    expect(res.statusCode).toBe(410);
    expect(res.body.error.code).toBe('SCORE_QUERY_EXPIRED');
    expect(res.body.error.message).toContain('已过期');
  });

  it('查询审计只保存 IP 哈希，不存明文', async () => {
    const rows = await q<{ ip_hash: string; outcome: string }>(
      "SELECT ip_hash, outcome FROM public_score_queries WHERE outcome = 'ok' ORDER BY created_at DESC LIMIT 1",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].ip_hash).toHaveLength(64);
    expect(rows[0].ip_hash).not.toContain('10.40.');
  });
});
