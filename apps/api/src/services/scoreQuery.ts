import { createHmac } from 'node:crypto';
import { normalizeName, normalizeTicket } from '@exam/shared';
import { insert, one, q, Row, uuidv7 } from '../db.js';
import { env } from '../env.js';
import { AppError } from '../http/errors.js';
import { safeEqual } from '../auth.js';
import { hashAccessCode } from './admission.js';
import { ExamRow } from './common.js';
import { buildResultPayload } from './result.js';

const FAIL_THRESHOLD = 5;
const LOCK_MINUTES = 15;
/** 与公开场次列表一致：结束 30 天后不再提供在线成绩查询 */
const QUERY_RETENTION_DAYS = 30;

export interface ScoreQueryInput {
  name: string;
  ticketNo: string;
  accessCode: string;
  ip?: string | null;
  userAgent?: string | null;
}

type Outcome = 'ok' | 'mismatch' | 'locked' | 'not_published' | 'expired' | 'no_attempt' | 'unavailable';

/** IP 仅保存带密钥的哈希，避免明文落库与彩虹表反查 */
function hashIp(ip: string | null | undefined): string {
  return createHmac('sha256', env.sessionSecret).update(ip || 'unknown').digest('hex');
}

async function recordQuery(opts: {
  schoolId?: string | null;
  examId?: string | null;
  ticketNo?: string | null;
  ipHash: string;
  userAgent?: string | null;
  outcome: Outcome;
}) {
  await insert('public_score_queries', {
    id: uuidv7(),
    school_id: opts.schoolId ?? null,
    exam_id: opts.examId ?? null,
    ticket_no: opts.ticketNo ?? null,
    ip_hash: opts.ipHash,
    user_agent: opts.userAgent ? String(opts.userAgent).slice(0, 300) : null,
    outcome: opts.outcome,
  });
}

/** 允许口令匹配到的全部非草稿场次，按结束时间倒序，避免全表扫描 */
async function findExamByCode(code: string): Promise<ExamRow | null> {
  const exams = await q<ExamRow>(
    `SELECT * FROM exams
      WHERE access_code_hash IS NOT NULL AND status <> 'draft'
      ORDER BY end_at DESC
      LIMIT 500`,
  );
  for (const exam of exams) {
    if (exam.access_code_hash && safeEqual(exam.access_code_hash, hashAccessCode(code, exam.id))) return exam;
  }
  return null;
}

async function failureState(ticketNo: string, ipHash: string) {
  const row = await one<{ count: number; last_at: Date | null }>(
    `SELECT count(*)::int AS count, max(created_at) AS last_at
       FROM public_score_queries
      WHERE outcome = 'mismatch'
        AND created_at > now() - ($3::int || ' minutes')::interval
        AND (ticket_no = $1 OR ip_hash = $2)
        AND created_at > COALESCE(
          (SELECT max(created_at) FROM public_score_queries
            WHERE outcome = 'ok' AND (ticket_no = $1 OR ip_hash = $2)),
          now() - ($3::int || ' minutes')::interval)`,
    [ticketNo, ipHash, LOCK_MINUTES],
  );
  return { count: row?.count ?? 0, lastAt: row?.last_at ?? null };
}

function mismatch(): never {
  // 姓名、准考证号、口令任一错误都返回同一文案，避免撞库探测具体字段
  throw new AppError('SCORE_QUERY_MISMATCH', 401, '信息不匹配，请核对后重试');
}

/**
 * 公开成绩查询：姓名 + 准考证号 + 场次口令，无需登录。
 * 成功时按场次可见范围裁剪字段；失败统一文案；按准考证号 / IP 组合计数锁定。
 */
export async function queryScore(input: ScoreQueryInput) {
  const ticketNo = normalizeTicket(input.ticketNo);
  const normalizedName = normalizeName(input.name);
  const accessCode = input.accessCode.trim().toUpperCase();
  const ipHash = hashIp(input.ip);
  const userAgent = input.userAgent ?? null;

  const failures = await failureState(ticketNo, ipHash);
  if (failures.count >= FAIL_THRESHOLD) {
    const retryAfter = Math.max(
      1,
      LOCK_MINUTES * 60 - Math.floor((Date.now() - new Date(failures.lastAt ?? Date.now()).getTime()) / 1000),
    );
    await recordQuery({ ticketNo, ipHash, userAgent, outcome: 'locked' });
    throw new AppError('SCORE_QUERY_LOCKED', 423, `查询失败次数过多，请 ${LOCK_MINUTES} 分钟后重试`, {
      retryAfterSeconds: retryAfter,
    });
  }

  const exam = await findExamByCode(accessCode);
  if (!exam) {
    await recordQuery({ ticketNo, ipHash, userAgent, outcome: 'mismatch' });
    mismatch();
  }

  // 先校验名单与姓名，再暴露场次状态，避免仅凭口令探测考试信息
  const roster = await one<Row>('SELECT * FROM exam_rosters WHERE exam_id = $1 AND ticket_no = $2', [exam.id, ticketNo]);
  if (!roster || roster.name_normalized !== normalizedName) {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'mismatch' });
    mismatch();
  }

  if (exam.status === 'voided') {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'unavailable' });
    throw new AppError('EXAM_ENDED', 409, '本场考试已作废，无法查询成绩');
  }
  if (new Date() < new Date(exam.end_at)) {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'not_published' });
    throw new AppError('RESULT_NOT_PUBLISHED', 409, '考试尚未结束，成绩发布后可查询');
  }
  const expiredAt = new Date(new Date(exam.end_at).getTime() + QUERY_RETENTION_DAYS * 24 * 3600 * 1000);
  if (new Date() > expiredAt) {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'expired' });
    throw new AppError('SCORE_QUERY_EXPIRED', 410, '成绩查询已过期，请联系学校获取成绩单');
  }

  const attempt = await one<Row>(
    `SELECT * FROM attempts WHERE exam_id = $1 AND roster_id = $2 AND status IN ('submitted','auto_submitted','forced_submitted')`,
    [exam.id, roster.id],
  );
  if (!attempt) {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'no_attempt' });
    throw new AppError('SCORE_QUERY_NO_ATTEMPT', 404, '未找到本场考试的答卷记录，请联系学校');
  }

  const result = await one<Row>(
    'SELECT * FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL ORDER BY version DESC LIMIT 1',
    [attempt.id],
  );
  if (!result) {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'not_published' });
    throw new AppError('RESULT_NOT_PUBLISHED', 409, '成绩尚未发布，请稍后再试');
  }
  if (result.purged_at) {
    await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'expired' });
    throw new AppError('SCORE_QUERY_EXPIRED', 410, '成绩查询已过期，请联系学校获取成绩单');
  }

  const payload = await buildResultPayload(exam, attempt, result);
  await recordQuery({ schoolId: exam.school_id, examId: exam.id, ticketNo, ipHash, userAgent, outcome: 'ok' });
  // 不返回准考证号等多余身份信息，仅回显姓名用于核对
  return { candidateName: roster.name, ...payload };
}
