import type { FastifyInstance, InjectOptions } from 'fastify';
import { buildApp } from '../src/app.js';
import { insert, pool, q, uuidv7 } from '../src/db.js';
import { hashPassword } from '../src/password.js';
import { enablePaper } from '../src/services/paper.js';
import { publishExam } from '../src/services/exam.js';
import { seedDefaultRetention } from '../src/services/admin.js';

export const TABLES = [
  'idempotency_keys',
  'jobs',
  'notifications',
  'public_score_queries',
  'deletion_jobs',
  'audit_logs',
  'system_configs',
  'retention_policies',
  'review_samples',
  'review_sample_batches',
  'exports',
  'objections',
  'exam_results',
  'ai_invocations',
  'ai_prompt_templates',
  'grading_history',
  'question_scores',
  'grading_tasks',
  'attempt_behavior_counters',
  'behavior_events',
  'attempt_extensions',
  'submissions',
  'answers',
  'attempts',
  'login_attempts',
  'student_consents',
  'exam_alerts',
  'exam_rosters',
  'exam_classes',
  'exam_policies',
  'exams',
  'parse_jobs',
  'files',
  'rubrics',
  'questions',
  'paper_versions',
  'papers',
  'sessions',
  'class_teachers',
  'users',
  'classes',
  'grades',
  'schools',
];

export async function resetDb(): Promise<void> {
  await pool.query(`TRUNCATE ${TABLES.join(', ')} CASCADE`);
}

export async function createApp(): Promise<FastifyInstance> {
  const app = await buildApp({ logger: false });
  await app.ready();
  return app;
}

export interface CookieJar {
  [name: string]: string;
}

export function cookieJar(cookies: Array<{ name: string; value: string }> | undefined): CookieJar {
  const jar: CookieJar = {};
  for (const c of cookies ?? []) jar[c.name] = decodeURIComponent(c.value);
  return jar;
}

export interface Fixture {
  schoolId: string;
  classId: string;
  teacherId: string;
  adminId: string;
  student1: { id: string; name: string; ticket: string };
  student2: { id: string; name: string; ticket: string };
  student3: { id: string; name: string; ticket: string };
  examId: string;
  versionId: string;
  questionIds: string[];
  accessCode: string;
}

const DRAFT = [
  {
    tempId: 'q1',
    no: 1,
    type: 'single',
    stem: '二分查找的时间复杂度是？',
    options: [
      { key: 'A', text: 'O(1)' },
      { key: 'B', text: 'O(log n)' },
      { key: 'C', text: 'O(n)' },
      { key: 'D', text: 'O(n²)' },
    ],
    answer: 'B',
    analysis: '',
    score: 10,
    allowPartial: false,
    fillConfig: {},
    rubrics: [],
  },
  {
    tempId: 'q2',
    no: 2,
    type: 'multiple',
    stem: '属于稳定排序的有？',
    options: [
      { key: 'A', text: '冒泡排序' },
      { key: 'B', text: '插入排序' },
      { key: 'C', text: '快速排序' },
      { key: 'D', text: '归并排序' },
    ],
    answer: ['A', 'B', 'D'],
    analysis: '',
    score: 10,
    allowPartial: false,
    fillConfig: {},
    rubrics: [],
  },
  {
    tempId: 'q3',
    no: 3,
    type: 'fill',
    stem: '队列的特点是____。',
    options: [],
    answer: ['先进先出|FIFO'],
    analysis: '',
    score: 10,
    allowPartial: false,
    fillConfig: { ignoreCase: true },
    rubrics: [],
  },
  {
    tempId: 'q4',
    no: 4,
    type: 'analysis',
    stem: '分析快速排序的最坏时间复杂度及触发条件。',
    options: [],
    answer: '最坏 O(n²)，序列有序时发生。',
    analysis: '',
    score: 20,
    allowPartial: false,
    fillConfig: {},
    rubrics: [
      { description: '指出最坏时间复杂度为 O(n²)', score: 5 },
      { description: '说明已有序或逆序导致划分不均', score: 5 },
      { description: '说明递归深度退化到 n', score: 5 },
      { description: '给出随机化枢轴等改进方法', score: 5 },
    ],
  },
];

export async function createFixture(opts?: {
  startOffsetMin?: number;
  durationMin?: number;
  lateEntryLimitEnabled?: boolean;
  lateEntryLimitMin?: number;
  autoSubmit?: boolean;
  switchThreshold?: number;
  visibility?: { showQuestionScores?: boolean; showCorrectAnswers?: boolean; showAnalysis?: boolean };
}): Promise<Fixture> {
  const schoolId = uuidv7();
  await insert('schools', { id: schoolId, name: '测试中学', code: `T${Date.now()}${Math.random()}`.slice(0, 20) });
  await seedDefaultRetention(schoolId);
  const gradeId = uuidv7();
  await insert('grades', { id: gradeId, school_id: schoolId, name: '高二' });
  const classId = uuidv7();
  await insert('classes', { id: classId, school_id: schoolId, grade_id: gradeId, name: '高二(1)班', code: `C${Date.now()}`.slice(0, 20) });
  const teacherId = uuidv7();
  const adminId = uuidv7();
  const pwd = hashPassword('Exam@2026');
  await insert('users', {
    id: teacherId,
    school_id: schoolId,
    role: 'teacher',
    name: '测试教师',
    login_name: 'teacher01',
    password_hash: pwd,
  });
  await insert('users', {
    id: adminId,
    school_id: schoolId,
    role: 'school_admin',
    name: '测试管理员',
    login_name: 'admin',
    password_hash: pwd,
  });
  await insert('class_teachers', { id: uuidv7(), class_id: classId, teacher_id: teacherId, granted_by: adminId });

  const students = [
    { name: '陈知远', ticket: '2024103001' },
    { name: '林一舟', ticket: '2024103002' },
    { name: '沈书言', ticket: '2024103003' },
  ];
  const studentIds: string[] = [];
  for (const s of students) {
    const id = uuidv7();
    studentIds.push(id);
    await insert('users', {
      id,
      school_id: schoolId,
      role: 'student',
      name: s.name,
      ticket_no: s.ticket,
      name_normalized: s.name,
      class_id: classId,
    });
  }

  const paperId = uuidv7();
  await insert('papers', {
    id: paperId,
    school_id: schoolId,
    owner_id: teacherId,
    title: '数据结构测试卷',
    subject: '数据结构',
    full_score: 50,
    status: 'draft',
    draft: JSON.stringify({ questions: DRAFT }),
    version: 1,
  });
  const enabled = await enablePaper({ paperId, actorId: teacherId, actorRole: 'teacher' });
  const startAt = new Date(Date.now() + (opts?.startOffsetMin ?? -10) * 60_000);
  const published = await publishExam({
    schoolId,
    actorId: teacherId,
    actorRole: 'teacher',
    paperVersionId: enabled.versionId,
    title: '数据结构测试',
    subject: '数据结构',
    classIds: [classId],
    startAt: startAt.toISOString(),
    durationMin: opts?.durationMin ?? 90,
    lateEntryLimitEnabled: opts?.lateEntryLimitEnabled ?? true,
    lateEntryLimitMin: opts?.lateEntryLimitMin ?? 15,
    authConfirmed: true,
    accessCode: 'K7M2QP',
    policy: {
      autoSubmit: opts?.autoSubmit ?? false,
      switchThreshold: opts?.switchThreshold ?? 3,
      diffThreshold: 0.2,
      adminSampleRatio: 0.1,
    },
    resultVisibility: opts?.visibility,
  });
  const questions = await q<{ id: string }>('SELECT id FROM questions WHERE paper_version_id = $1 ORDER BY no', [
    enabled.versionId,
  ]);
  return {
    schoolId,
    classId,
    teacherId,
    adminId,
    student1: { id: studentIds[0], name: students[0].name, ticket: students[0].ticket },
    student2: { id: studentIds[1], name: students[1].name, ticket: students[1].ticket },
    student3: { id: studentIds[2], name: students[2].name, ticket: students[2].ticket },
    examId: published.examId,
    versionId: enabled.versionId,
    questionIds: questions.map((x) => x.id),
    accessCode: 'K7M2QP',
  };
}

export interface Session {
  cookies: CookieJar;
  csrf: string;
}

export async function studentLogin(
  app: FastifyInstance,
  examId: string,
  opts: { name: string; ticket: string; code: string; clientId: string; remoteAddress?: string },
): Promise<{ statusCode: number; body: any; session: Session }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/student/exams/${examId}/admission`,
    // 测试中为每个设备分配独立出口 IP，避免共享 IP 的失败锁定干扰其他用例
    remoteAddress: opts.remoteAddress ?? ipForClient(opts.clientId),
    payload: {
      name: opts.name,
      ticketNo: opts.ticket,
      accessCode: opts.code,
      device: { clientId: opts.clientId, label: 'test' },
    },
  });
  const cookies = cookieJar(res.cookies);
  return { statusCode: res.statusCode, body: res.json(), session: { cookies, csrf: cookies.exam_csrf ?? '' } };
}

function ipForClient(clientId: string): string {
  let hash = 0;
  for (const ch of clientId) hash = (hash * 31 + ch.charCodeAt(0)) % 250;
  return `10.20.${Math.floor(hash / 250)}.${hash + 2}`;
}

export async function staffLogin(
  app: FastifyInstance,
  loginName: string,
  password = 'Exam@2026',
): Promise<Session> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/staff/auth/login',
    payload: { loginName, password },
  });
  if (res.statusCode !== 200) throw new Error(`staff login failed: ${res.statusCode} ${res.body}`);
  const cookies = cookieJar(res.cookies);
  return { cookies, csrf: cookies.exam_csrf ?? '' };
}

export async function api(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  opts: { session?: Session; payload?: any; headers?: Record<string, string>; remoteAddress?: string } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.session && method !== 'GET') headers['x-csrf-token'] = opts.session.csrf;
  const req: InjectOptions = {
    method,
    url,
    headers,
    cookies: opts.session?.cookies,
  };
  if (opts.payload !== undefined) req.payload = opts.payload;
  if (opts.remoteAddress) req.remoteAddress = opts.remoteAddress;
  const res = await app.inject(req);
  let json: any = null;
  try {
    json = res.json();
  } catch {
    json = null;
  }
  return { statusCode: res.statusCode, body: json, raw: res.body, cookies: res.cookies };
}

/**
 * 将场次开考时间提前到指定分钟前（交卷窗口按场次开考时间计算），
 * 仅用于构造“已进入可交卷段”的服务端上下文，用例结束需自行恢复开考时间。
 */
export async function ageAttempt(attemptId: string, elapsedMin: number): Promise<void> {
  await pool.query(
    `UPDATE exams SET start_at = now() - ($2::int || ' minutes')::interval
      WHERE id = (SELECT exam_id FROM attempts WHERE id = $1)`,
    [attemptId, elapsedMin],
  );
}

export async function dbAttempt(attemptId: string) {
  return (await q('SELECT * FROM attempts WHERE id = $1', [attemptId]))[0];
}
