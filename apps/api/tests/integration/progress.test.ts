import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { insert, one, q, uuidv7 } from '../../src/db.js';
import { hashPassword } from '../../src/password.js';
import { ageAttempt, api, createApp, createFixture, resetDb, staffLogin, studentLogin } from '../helpers.js';

let app: FastifyInstance;
let fixture: Awaited<ReturnType<typeof createFixture>>;

describe.sequential('强制改密、站内通知、管理员发布前改分', () => {
  beforeEach(async () => {
    await resetDb();
    fixture = await createFixture({ startOffsetMin: -5, durationMin: 90 });
    if (!app) app = await createApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('首次登录未改密只能访问改密接口，改密后恢复业务访问', async () => {
    const userId = uuidv7();
    await insert('users', {
      id: userId,
      school_id: fixture.schoolId,
      role: 'teacher',
      name: '新教师',
      login_name: 'newteacher',
      password_hash: hashPassword('Init@2026'),
      must_change_password: true,
      status: 'active',
    });
    const session = await staffLogin(app, 'newteacher', 'Init@2026');
    const me = await api(app, 'GET', '/api/v1/staff/auth/me', { session });
    expect(me.statusCode).toBe(200);
    expect(me.body.data.user.mustChangePassword).toBe(true);

    const blocked = await api(app, 'GET', '/api/v1/teacher/exams', { session });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    const changed = await api(app, 'POST', '/api/v1/staff/auth/change-password', {
      session,
      payload: { currentPassword: 'Init@2026', newPassword: 'NewPass@2026' },
    });
    expect(changed.statusCode, JSON.stringify(changed.body)).toBe(200);

    const allowed = await api(app, 'GET', '/api/v1/teacher/exams', { session });
    expect(allowed.statusCode).toBe(200);
    const relogin = await staffLogin(app, 'newteacher', 'NewPass@2026');
    const me2 = await api(app, 'GET', '/api/v1/staff/auth/me', { session: relogin });
    expect(me2.body.data.user.mustChangePassword).toBe(false);
  });

  it('考试发布生成考前提醒，学生可读单条与全部已读', async () => {
    const login = await studentLogin(app, fixture.examId, {
      name: fixture.student1.name,
      ticket: fixture.student1.ticket,
      code: fixture.accessCode,
      clientId: 'notify-device',
    });
    expect(login.statusCode).toBe(200);
    const list = await api(app, 'GET', '/api/v1/student/notifications', { session: login.session });
    expect(list.statusCode).toBe(200);
    expect(list.body.data.unreadCount).toBeGreaterThanOrEqual(1);
    const reminder = list.body.data.items.find((x: any) => x.type === 'exam_reminder');
    expect(reminder).toBeTruthy();
    expect(reminder.read).toBe(false);

    const read = await api(app, 'POST', `/api/v1/student/notifications/${reminder.id}/read`, {
      session: login.session,
    });
    expect(read.statusCode).toBe(200);
    const after = await api(app, 'GET', '/api/v1/student/notifications', { session: login.session });
    expect(after.body.data.items.find((x: any) => x.id === reminder.id).read).toBe(true);
    expect(after.body.data.unreadCount).toBe(list.body.data.unreadCount - 1);

    const all = await api(app, 'POST', '/api/v1/student/notifications/read-all', { session: login.session });
    expect(all.statusCode).toBe(200);
    const final = await api(app, 'GET', '/api/v1/student/notifications', { session: login.session });
    expect(final.body.data.unreadCount).toBe(0);
  });

  it('管理员可在发布前直接改最终分，并写审计', async () => {
    const login = await studentLogin(app, fixture.examId, {
      name: fixture.student2.name,
      ticket: fixture.student2.ticket,
      code: fixture.accessCode,
      clientId: 'adjust-device',
    });
    await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/consent`, {
      session: login.session,
      payload: { accepted: true },
    });
    const started = await api(app, 'POST', `/api/v1/student/exams/${fixture.examId}/attempt`, {
      session: login.session,
      payload: { clientId: 'adjust-device' },
    });
    const attemptId = started.body.data.attempt.id;
    await ageAttempt(attemptId, 40);
    const submitted = await api(app, 'POST', `/api/v1/student/attempts/${attemptId}/submit`, {
      session: login.session,
      payload: { submitType: 'manual', submissionId: 'adjust-submit' },
    });
    expect(submitted.statusCode, JSON.stringify(submitted.body)).toBe(200);

    const admin = await staffLogin(app, 'admin');
    const res = await api(app, 'POST', `/api/v1/admin/exams/${fixture.examId}/results/${attemptId}/adjust`, {
      session: admin,
      payload: { totalScore: 42, reason: '发布前复核修正总分' },
    });
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.prePublish).toBe(true);
    expect(res.body.data.totalScore).toBe(42);

    const attempt = await one<{ total_score: number }>('SELECT total_score FROM attempts WHERE id = $1', [attemptId]);
    expect(Number(attempt?.total_score)).toBe(42);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE action = 'result.adjust_prepublish' AND object_id = $1",
      [attemptId],
    );
    expect(audit).toHaveLength(1);
  });
});
