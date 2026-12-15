import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../env.js';
import { insert, one, q, uuidv7, Row } from '../db.js';
import { AppError, errors } from '../http/errors.js';
import { normalizeName, normalizeTicket, NOTICE_VERSION } from '@exam/shared';
import { publish, SSE_CHANNEL } from '../sse.js';
import { auditInTx } from '../audit.js';
import { createSession, revokeSession, safeEqual, type SessionRow } from '../auth.js';
import { ExamRow, getExam, iso, lateEntryCutoff, runtimeExamStatus } from './common.js';
import { getAttempt } from './attempt.js';

export function hashAccessCode(code: string, examId: string): string {
  return createHash('sha256').update(`${normalizeTicket(code)}:${examId}:${env.appEncryptionKey}`).digest('hex');
}

/** 口令加密存储，教师查看/重置时解密，日志中不出现明文 */
export function encryptAccessCode(code: string): string {
  const key = createHash('sha256').update(env.appEncryptionKey).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
}

export function decryptAccessCode(payload: string | null): string | null {
  if (!payload) return null;
  try {
    const key = createHash('sha256').update(env.appEncryptionKey).digest();
    const [ivB64, tagB64, dataB64] = payload.split('.');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

const LOCK_MINUTES = 10;
const FAIL_THRESHOLD = 5;

/** 迟到截止拒绝：统一错误码与补考提示（Q-03） */
function lateEntryError(cutoff: Date, examId: string) {
  return new AppError(
    'LATE_ENTRY_CLOSED',
    409,
    '已过入场截止时间，已进入迟到/缺考名单，请联系监考教师安排补考',
    { makeupEligible: true, examId, lateEntryCutoffAt: cutoff.toISOString() },
  );
}

async function recentFailureCount(examId: string, ticketNo: string | null, ip: string | null): Promise<{ count: number; lastAt: Date | null }> {
  if (ticketNo) {
    const row = await one<{ count: number; last_at: Date | null }>(
      `SELECT count(*)::int AS count, max(created_at) AS last_at
         FROM login_attempts
        WHERE exam_id = $1 AND success = false AND created_at > now() - interval '10 minutes'
          AND (ticket_no = $2 OR ip = $3)
          AND created_at > COALESCE(
            (SELECT max(created_at) FROM login_attempts WHERE exam_id = $1 AND ticket_no = $2 AND success = true),
            now() - interval '10 minutes')`,
      [examId, ticketNo, ip],
    );
    return { count: row?.count ?? 0, lastAt: row?.last_at ?? null };
  }
  const row = await one<{ count: number; last_at: Date | null }>(
    `SELECT count(*)::int AS count, max(created_at) AS last_at
       FROM login_attempts
      WHERE exam_id = $1 AND success = false AND ip = $2 AND created_at > now() - interval '10 minutes'`,
    [examId, ip],
  );
  return { count: row?.count ?? 0, lastAt: row?.last_at ?? null };
}

async function recordLogin(exam: ExamRow, ticketNo: string | null, ip: string | null, success: boolean) {
  await insert('login_attempts', {
    id: uuidv7(),
    school_id: exam.school_id,
    exam_id: exam.id,
    ticket_no: ticketNo,
    ip,
    success,
  });
}

export interface AdmissionInput {
  name: string;
  ticketNo: string;
  accessCode: string;
  device: { clientId: string; label?: string };
  ip?: string | null;
  userAgent?: string | null;
  /** 当前请求已持有的有效会话（同一设备重复进入时复用，不触发踢出） */
  currentSessionId?: string | null;
}

/**
 * 学生准入（R-05/R-06/R-07）：三要素校验、失败锁定、单设备会话。
 */
export async function admit(examId: string, input: AdmissionInput) {
  const exam = await getExam(examId);
  const ip = input.ip ?? null;
  const ticketNo = normalizeTicket(input.ticketNo);
  const normalizedName = normalizeName(input.name);

  // 1. 失败锁定：锁定期间正确凭证也拒绝（AC-S1-03）
  const failures = await recentFailureCount(exam.id, ticketNo, ip);
  if (failures.count >= FAIL_THRESHOLD) {
    const retryAfter = Math.max(
      1,
      LOCK_MINUTES * 60 - Math.floor((Date.now() - new Date(failures.lastAt ?? Date.now()).getTime()) / 1000),
    );
    throw new AppError('ADMISSION_LOCKED', 423, `校验失败次数过多，请 ${Math.ceil(retryAfter / 60)} 分钟后重试`, {
      retryAfterSeconds: retryAfter,
    });
  }

  // 2. 三要素：任一失败统一文案，不暴露具体项（R-06）
  const roster = await one<Row>('SELECT * FROM exam_rosters WHERE exam_id = $1 AND ticket_no = $2', [exam.id, ticketNo]);
  const nameOk = Boolean(roster) && roster!.name_normalized === normalizedName;
  const codeOk = Boolean(exam.access_code_hash) && safeEqual(exam.access_code_hash!, hashAccessCode(input.accessCode, exam.id));
  if (!roster || !nameOk || !codeOk) {
    await recordLogin(exam, ticketNo, ip, false);
    throw new AppError('ADMISSION_MISMATCH', 401, '信息不匹配，请核对后重试');
  }
  // 已完成补考安排/已记迟到未入场的名单不再允许进入原场
  if (roster.status === 'late_absent') {
    await recordLogin(exam, ticketNo, ip, true);
    const cutoff = lateEntryCutoff(exam);
    throw lateEntryError(cutoff ?? new Date(exam.start_at), exam.id);
  }
  if (roster.status === 'makeup_assigned') {
    await recordLogin(exam, ticketNo, ip, true);
    throw errors.conflict('EXAM_ENDED', '本场已安排补考，请进入补考场次', { makeupAssigned: true });
  }
  if (roster.status !== 'active') {
    await recordLogin(exam, ticketNo, ip, false);
    throw new AppError('ADMISSION_MISMATCH', 401, '信息不匹配，请核对后重试');
  }

  // 3. 时间窗与名单状态
  const now = new Date();
  const status = runtimeExamStatus(exam, now);
  const existingAttempt = await one<Row>('SELECT * FROM attempts WHERE exam_id = $1 AND roster_id = $2', [exam.id, roster.id]);
  const cutoff = lateEntryCutoff(exam);

  if (status === 'voided') throw errors.conflict('EXAM_ENDED', '本场考试已作废');
  if (status === 'draft' || status === 'published') {
    throw errors.conflict('EXAM_NOT_STARTED', `考试将于 ${iso(exam.start_at)} 开始`, { startAt: iso(exam.start_at) });
  }

  const submitted = Boolean(existingAttempt) && ['submitted', 'auto_submitted', 'forced_submitted'].includes(existingAttempt!.status);
  const ended = now.getTime() >= new Date(exam.end_at).getTime();
  let endedViewable = false;
  if (ended) {
    if (submitted) {
      const published = await one(
        'SELECT 1 FROM exam_results WHERE attempt_id = $1 AND superseded_by IS NULL AND purged_at IS NULL LIMIT 1',
        [existingAttempt!.id],
      );
      endedViewable = Boolean(published);
    }
    if (!endedViewable) {
      await recordLogin(exam, ticketNo, ip, true);
      throw errors.conflict('EXAM_ENDED', '本场考试已结束');
    }
  }
  // 迟到入场限制（Q-03）：开启且超过截止时拒绝并记 late_absent；关闭时允许入场但不补时
  if (!existingAttempt && cutoff && now.getTime() > cutoff.getTime()) {
    await q("UPDATE exam_rosters SET status = 'late_absent', late_absent_at = now() WHERE id = $1 AND status = 'active'", [
      roster.id,
    ]);
    await recordLogin(exam, ticketNo, ip, true);
    throw lateEntryError(cutoff, exam.id);
  }

  await recordLogin(exam, ticketNo, ip, true);

  // 4. 会话：同设备重连不告警；异设备登录踢旧会话并记异常（R-07/D12）
  const activeSessions = await q<SessionRow>(
    `SELECT * FROM sessions WHERE exam_id = $1 AND subject_id = $2 AND scope = 'student_exam' AND revoked_at IS NULL`,
    [exam.id, roster.student_id],
  );
  const reusable = activeSessions.find((s) => s.id === input.currentSessionId && s.client_id === input.device.clientId);
  let token: string | null = null;
  let newDevice = false;
  if (!reusable) {
    // 先撤销旧会话，避免活跃会话唯一索引冲突
    for (const s of activeSessions) {
      const sameDevice = s.client_id === input.device.clientId;
      await revokeSession(s.id, sameDevice ? 'reconnect' : 'multi_device');
      if (!sameDevice) newDevice = true;
      if (s.attempt_id) {
        publish(SSE_CHANNEL.attempt(s.attempt_id), 'session.revoked', {
          reason: sameDevice ? 'reconnect' : 'multi_device',
          message: sameDevice ? '本设备已重新进入考试' : '你的账号已在其他设备登录，请重新进入考试',
        });
      }
    }
    const created = await createSession({
      subjectType: 'student',
      subjectId: roster.student_id,
      scope: 'student_exam',
      clientId: input.device.clientId,
      examId: exam.id,
      attemptId: existingAttempt?.id ?? null,
      ip,
      userAgent: input.userAgent,
    });
    token = created.token;
  }

  if (newDevice && existingAttempt) {
    await insert('exam_alerts', {
      id: uuidv7(),
      exam_id: exam.id,
      attempt_id: existingAttempt.id,
      type: 'multi_device',
      status: 'open',
      detail: { clientId: input.device.clientId, label: input.device.label ?? null, at: now.toISOString() },
    });
    publish(SSE_CHANNEL.exam(exam.id), 'alert.created', {
      attemptId: existingAttempt.id,
      type: 'multi_device',
      name: roster.name,
      ticketNo: roster.ticket_no,
      createdAt: now.toISOString(),
    });
  }

  if (ended) {
    // 已结束但成绩已发布：允许登录查看成绩（前端进入成绩页）
    throw errors.conflict('EXAM_ENDED', '本场考试已结束', { canViewResult: true, token });
  }

  if (existingAttempt?.status === 'voided') {
    throw errors.conflict('ATTEMPT_VOIDED', '答卷已作废，请联系教师安排新场次');
  }
  if (submitted) {
    // 已交卷：返回恢复 S5 所需的上下文，前端进入已交卷页而不是退回入口
    throw errors.conflict('ALREADY_SUBMITTED', '本场考试已交卷', {
      attemptId: existingAttempt!.id,
      status: existingAttempt!.status,
      token,
      candidate: { rosterId: roster.id, name: roster.name, ticketNo: roster.ticket_no },
    });
  }

  const policy = await one<Row>('SELECT * FROM exam_policies WHERE exam_id = $1', [exam.id]);
  return {
    token,
    session: { scope: 'student_exam', expiresAt: new Date(Date.now() + 6 * 3600 * 1000).toISOString() },
    exam: {
      id: exam.id,
      title: exam.title,
      subject: exam.subject,
      durationMin: exam.duration_min,
      fullScore: Number(
        (await one<{ full_score: number }>('SELECT full_score FROM paper_versions WHERE id = $1', [exam.paper_version_id]))?.full_score ?? 0,
      ),
      startAt: iso(exam.start_at),
      endAt: iso(exam.end_at),
      lateEntryLimitEnabled: exam.late_entry_limit_enabled,
      lateEntryLimitMin: Number(exam.late_entry_limit_min),
      lateEntryCutoffAt: cutoff ? cutoff.toISOString() : null,
      examType: exam.exam_type,
      makeupSourceExamId: exam.makeup_source_exam_id,
      status: runtimeExamStatus(exam, now),
    },
    candidate: { rosterId: roster.id, name: roster.name, ticketNo: roster.ticket_no },
    attempt: existingAttempt
      ? {
          id: existingAttempt.id,
          status: existingAttempt.status,
          startedAt: iso(existingAttempt.started_at),
          deadlineAt: iso(existingAttempt.deadline_at),
          revision: existingAttempt.revision,
          switchCount: existingAttempt.switch_count,
        }
      : null,
    policy: {
      autoSubmit: policy?.auto_submit ?? false,
      switchThreshold: policy?.switch_threshold ?? 3,
      resultVisibility: exam.result_visibility,
    },
  };
}

/** 考前须知与第三方 AI 处理告知确认（R-23 / R-42） */
export async function acceptConsent(opts: {
  examId: string;
  rosterId: string;
  studentId: string;
  accepted: boolean;
  noticeVersion?: string;
  aiNoticeVersion?: string;
  ip?: string | null;
  userAgent?: string | null;
}) {
  if (!opts.accepted) throw errors.validation('需阅读并同意考前须知后才能开考');
  const exam = await getExam(opts.examId);
  await insert(
    'student_consents',
    {
      id: uuidv7(),
      exam_id: opts.examId,
      roster_id: opts.rosterId,
      notice_version: NOTICE_VERSION,
      ai_notice_version: opts.aiNoticeVersion ?? 'ai-notice-v0.6',
      ip: opts.ip ?? null,
      user_agent: opts.userAgent ?? null,
    },
    undefined,
  ).catch((err: any) => {
    if (err?.code !== '23505') throw err;
  });
  // 兼容重复提交：唯一约束冲突视为幂等成功
  void exam;
}
