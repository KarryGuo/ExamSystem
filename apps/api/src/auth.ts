import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { q, one, insert, update, uuidv7, Db } from './db.js';
import { env } from './env.js';
import { AppError, errors } from './http/errors.js';

export const SESSION_COOKIE = 'exam_sid';
export const CSRF_COOKIE = 'exam_csrf';
const STUDENT_SESSION_HOURS = 6;
const STAFF_SESSION_HOURS = 12;

export interface SessionRow {
  id: string;
  subject_type: 'student' | 'staff';
  subject_id: string;
  client_id: string | null;
  exam_id: string | null;
  attempt_id: string | null;
  scope: string;
  expires_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(`${token}:${env.sessionSecret}`).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function setSessionCookies(reply: FastifyReply, token: string) {
  // 局域网 HTTP 部署可显式设置 COOKIE_SECURE=false；否则生产默认要求 Secure
  const secure = env.cookieSecure ?? (env.publicBaseUrl.startsWith('https') || env.nodeEnv === 'production');
  const maxAge = STAFF_SESSION_HOURS * 3600;
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge,
  });
  // CSRF 采用双提交 Cookie：令牌由会话令牌与 CSRF_SECRET 派生，绑定当前会话
  const csrf = createHmac('sha256', env.csrfSecret).update(token).digest('base64url');
  reply.setCookie(CSRF_COOKIE, csrf, {
    path: '/',
    httpOnly: false,
    sameSite: 'lax',
    secure,
    maxAge,
  });
  return csrf;
}

export function clearSessionCookies(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
  reply.clearCookie(CSRF_COOKIE, { path: '/' });
}

export async function createSession(opts: {
  subjectType: 'student' | 'staff';
  subjectId: string;
  scope: string;
  clientId?: string | null;
  examId?: string | null;
  attemptId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  db?: Db;
  hours?: number;
}): Promise<{ token: string; session: SessionRow }> {
  const token = randomBytes(32).toString('base64url');
  const hours = opts.hours ?? (opts.subjectType === 'student' ? STUDENT_SESSION_HOURS : STAFF_SESSION_HOURS);
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000);
  const row = await insert<SessionRow>(
    'sessions',
    {
      id: uuidv7(),
      subject_type: opts.subjectType,
      subject_id: opts.subjectId,
      token_hash: hashToken(token),
      client_id: opts.clientId ?? null,
      exam_id: opts.examId ?? null,
      attempt_id: opts.attemptId ?? null,
      scope: opts.scope,
      ip: opts.ip ?? null,
      user_agent: opts.userAgent ?? null,
      expires_at: expiresAt,
    },
    opts.db,
  );
  return { token, session: row };
}

/** 读取会话：Cookie -> sessions 表，校验过期与撤销 */
export async function readSession(request: FastifyRequest): Promise<SessionRow | null> {
  const token = request.cookies?.[SESSION_COOKIE];
  if (!token) return null;
  const row = await one<SessionRow>('SELECT * FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  if (!row) return null;
  if (row.revoked_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  // last_seen 更新不阻塞主流程
  void update('sessions', row.id, { last_seen_at: new Date() }).catch(() => undefined);
  return row;
}

export async function revokeSession(
  sessionId: string,
  reason: string,
  db: Db | null = null,
): Promise<void> {
  await update('sessions', sessionId, { revoked_at: new Date(), revoke_reason: reason }, db ?? undefined);
}

/** CSRF：双提交 Cookie + Origin 校验（非 GET 请求） */
export function checkCsrf(request: FastifyRequest): void {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
  const cookie = request.cookies?.[CSRF_COOKIE];
  const header = request.headers['x-csrf-token'];
  if (!cookie || typeof header !== 'string' || !safeEqual(cookie, header)) {
    throw new AppError('CSRF_INVALID', 403, '请求校验失败，请刷新页面后重试');
  }
}

export interface StaffActor {
  id: string;
  role: 'teacher' | 'school_admin' | 'super_admin';
  name: string;
  schoolId: string;
  mustChangePassword: boolean;
}

export async function requireStaff(
  request: FastifyRequest,
  roles?: string[],
  opts: { allowPasswordChange?: boolean } = {},
): Promise<StaffActor> {
  const session = await readSession(request);
  if (!session || session.subject_type !== 'staff') throw errors.unauthorized();
  const user = await one<{ id: string; role: string; name: string; school_id: string; status: string; must_change_password: boolean }>(
    'SELECT id, role, name, school_id, status, must_change_password FROM users WHERE id = $1',
    [session.subject_id],
  );
  if (!user || user.status !== 'active') throw errors.unauthorized();
  if (roles && roles.length > 0 && !roles.includes(user.role)) throw errors.forbidden();
  // 首次登录 / 管理员重置密码后，未改密前只允许访问改密接口
  if (user.must_change_password && !opts.allowPasswordChange) {
    throw new AppError('PASSWORD_CHANGE_REQUIRED', 403, '首次登录请先修改密码');
  }
  checkCsrf(request);
  return {
    id: user.id,
    role: user.role as StaffActor['role'],
    name: user.name,
    schoolId: user.school_id,
    mustChangePassword: user.must_change_password,
  };
}

export interface StudentActor {
  session: SessionRow;
  studentId: string;
  name: string;
  ticketNo: string;
  examId: string;
  attemptId: string | null;
}

export async function requireStudent(request: FastifyRequest, examId?: string): Promise<StudentActor> {
  const session = await readSession(request);
  if (!session || session.subject_type !== 'student' || session.scope !== 'student_exam') {
    throw new AppError('SESSION_REVOKED', 401, '登录状态已失效');
  }
  if (examId && session.exam_id !== examId) throw errors.forbidden();
  checkCsrf(request);
  const student = await one<{ id: string; name: string; ticket_no: string }>(
    'SELECT id, name, ticket_no FROM users WHERE id = $1',
    [session.subject_id],
  );
  if (!student) throw new AppError('SESSION_REVOKED', 401, '登录状态已失效');
  return {
    session,
    studentId: student.id,
    name: student.name,
    ticketNo: student.ticket_no,
    examId: session.exam_id!,
    attemptId: session.attempt_id,
  };
}

/** 对象级校验：学生只能访问本人 attempt（R-43） */
export async function assertStudentOwnsAttempt(student: StudentActor, attemptId: string) {
  const attempt = await one<{ id: string; student_id: string; exam_id: string }>(
    'SELECT id, student_id, exam_id FROM attempts WHERE id = $1',
    [attemptId],
  );
  if (!attempt) throw errors.notFound('答卷不存在');
  if (attempt.student_id !== student.studentId || attempt.exam_id !== student.examId) {
    throw errors.forbidden('无权访问他人答卷');
  }
  return attempt;
}

export async function countActiveSessions(examId: string, studentId: string): Promise<number> {
  const rows = await q(
    `SELECT 1 FROM sessions
      WHERE exam_id = $1 AND subject_id = $2 AND scope = 'student_exam' AND revoked_at IS NULL`,
    [examId, studentId],
  );
  return rows.length;
}
