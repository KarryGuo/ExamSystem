import { randomBytes } from 'node:crypto';
import {
  computeWindows,
  generateAccessCode,
  isValidAccessCode,
  normalizeName,
  DEFAULT_POLICY,
  DEFAULT_RESULT_VISIBILITY,
  NOTICE_VERSION,
} from '@exam/shared';
import { insert, one, q, Row, tx, uuidv7 } from '../db.js';
import { AppError, errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { getExam, getPolicy, iso, lateEntryCutoff, runtimeExamStatus, toIso } from './common.js';
import { decryptAccessCode, encryptAccessCode, hashAccessCode } from './admission.js';
import { normalizeVisibility } from './result.js';

function displayStatus(exam: Row, now = new Date()): string {
  if (exam.status === 'draft') return 'draft';
  if (exam.status === 'voided') return 'voided';
  if (now.getTime() < new Date(exam.start_at).getTime()) return 'published';
  if (now.getTime() >= new Date(exam.end_at).getTime()) return 'ended';
  return 'running';
}

export async function listExams(actorId: string, role: string) {
  const rows =
    role === 'school_admin' || role === 'super_admin'
      ? await q<Row>('SELECT * FROM exams ORDER BY start_at DESC')
      : await q<Row>(
          `SELECT DISTINCT e.* FROM exams e
             LEFT JOIN exam_classes ec ON ec.exam_id = e.id
             LEFT JOIN class_teachers ct ON ct.class_id = ec.class_id AND ct.teacher_id = $1 AND ct.revoked_at IS NULL
            WHERE e.created_by = $1 OR ct.id IS NOT NULL
            ORDER BY e.start_at DESC`,
          [actorId],
        );
  const result = [] as any[];
  for (const e of rows) {
    const counts = await one<{ expected: number; submitted: number; in_progress: number }>(
      `SELECT
        (SELECT count(*)::int FROM exam_rosters WHERE exam_id = $1) AS expected,
        (SELECT count(*)::int FROM attempts WHERE exam_id = $1 AND status <> 'in_progress' AND status <> 'voided') AS submitted,
        (SELECT count(*)::int FROM attempts WHERE exam_id = $1 AND status = 'in_progress') AS in_progress`,
      [e.id],
    );
    result.push({
      id: e.id,
      title: e.title,
      subject: e.subject,
      status: displayStatus(e),
      startAt: iso(e.start_at),
      endAt: iso(e.end_at),
      durationMin: e.duration_min,
      expected: counts?.expected ?? 0,
      submitted: counts?.submitted ?? 0,
      inProgress: counts?.in_progress ?? 0,
      paperVersionId: e.paper_version_id,
      examType: e.exam_type ?? 'regular',
      makeupSourceExamId: e.makeup_source_exam_id ?? null,
      makeupRound: e.makeup_round ?? null,
    });
  }
  return result;
}

export async function examDetail(examId: string) {
  const exam = await getExam(examId);
  const policy = await getPolicy(examId);
  const classes = await q<Row>(
    'SELECT c.id, c.name, c.code FROM exam_classes ec JOIN classes c ON c.id = ec.class_id WHERE ec.exam_id = $1 ORDER BY c.name',
    [examId],
  );
  const rosterCount = await one<{ count: number }>('SELECT count(*)::int AS count FROM exam_rosters WHERE exam_id = $1', [examId]);
  const windows = computeWindows(exam.start_at, exam.duration_min, exam.end_at);
  const cutoff = lateEntryCutoff(exam);
  return {
    id: exam.id,
    title: exam.title,
    subject: exam.subject,
    status: displayStatus(exam),
    paperVersionId: exam.paper_version_id,
    contentHash: exam.content_hash,
    startAt: iso(exam.start_at),
    endAt: iso(exam.end_at),
    durationMin: exam.duration_min,
    lateEntryLimitEnabled: exam.late_entry_limit_enabled,
    lateEntryLimitMin: Number(exam.late_entry_limit_min),
    lateEntryCutoffAt: cutoff ? cutoff.toISOString() : null,
    examType: exam.exam_type ?? 'regular',
    makeupSourceExamId: exam.makeup_source_exam_id ?? null,
    makeupRound: exam.makeup_round ?? null,
    accessCode: decryptAccessCode(exam.access_code_enc),
    resultVisibility: await normalizeVisibility(exam.result_visibility),
    rosterCount: rosterCount?.count ?? 0,
    classes: classes.map((c) => ({ id: c.id, name: c.name, code: c.code })),
    policy: {
      autoSubmit: policy.auto_submit,
      switchThreshold: policy.switch_threshold,
      diffThreshold: Number(policy.diff_threshold),
      adminSampleRatio: Number(policy.admin_sample_ratio),
      lateEntryLimitEnabled: policy.late_entry_limit_enabled,
      lateEntryLimitMin: Number(policy.late_entry_limit_min),
      autosaveIntervalSec: policy.autosave_interval_sec,
      fullscreenRequired: policy.fullscreen_required,
      allowMobile: policy.allow_mobile,
    },
    windows: {
      submitLockedUntil: windows.submitLockedUntil,
      submitAllowedUntil: windows.submitAllowedUntil,
      stayRequiredFrom: windows.stayRequiredFrom,
      forceSubmitAt: windows.forceSubmitAt,
      scaled: windows.scaled,
    },
    authConfirmedAt: toIso(exam.auth_confirmed_at),
  };
}

export async function publishExam(opts: {
  schoolId: string;
  actorId: string;
  actorRole: string;
  paperVersionId: string;
  title: string;
  subject: string;
  classIds: string[];
  startAt: string;
  durationMin: number;
  lateEntryLimitEnabled?: boolean;
  lateEntryLimitMin?: number;
  resultVisibility?: { showQuestionScores?: boolean; showCorrectAnswers?: boolean; showAnalysis?: boolean };
  authConfirmed: boolean;
  policy?: { autoSubmit?: boolean; switchThreshold?: number; diffThreshold?: number; adminSampleRatio?: number };
  accessCode?: string | null;
  force?: boolean;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!opts.authConfirmed) {
    throw errors.conflict('AUTH_NOT_CONFIRMED', '需勾选"已获得学校授权进行行为数据采集"后才能发布');
  }
  if (!opts.classIds || opts.classIds.length === 0) throw errors.validation('请选择参考班级');
  if (!(opts.durationMin > 0)) throw errors.validation('考试时长必须大于 0');
  const startAt = new Date(opts.startAt);
  if (Number.isNaN(startAt.getTime())) throw errors.validation('开考时间格式不正确');
  const endAt = new Date(startAt.getTime() + opts.durationMin * 60_000);
  if (endAt.getTime() <= startAt.getTime()) throw errors.validation('结束时间必须晚于开始时间');
  const lateEntryLimitEnabled = opts.lateEntryLimitEnabled ?? DEFAULT_POLICY.lateEntryLimitEnabled;
  const lateEntryLimitMin = opts.lateEntryLimitMin ?? DEFAULT_POLICY.lateEntryLimitMin;
  if (lateEntryLimitMin < 1 || lateEntryLimitMin > 60) throw errors.validation('迟到入场截止需在 1~60 分钟之间');

  return tx(async (client) => {
    const version = await one<Row>('SELECT * FROM paper_versions WHERE id = $1', [opts.paperVersionId], client);
    if (!version) throw errors.validation('试卷版本不存在');
    if (version.status === 'draft') throw errors.validation('试卷尚未启用');
    if (Number(version.question_count) === 0) throw errors.validation('试卷没有题目');

    const classes = await q<Row>('SELECT * FROM classes WHERE id = ANY($1::uuid[]) AND school_id = $2', [
      opts.classIds,
      opts.schoolId,
    ], client);
    if (classes.length !== opts.classIds.length) throw errors.validation('存在无效班级');

    if (!opts.force) {
      const conflict = await one<Row>(
        `SELECT e.id, e.title FROM exams e
           JOIN exam_classes ec ON ec.exam_id = e.id
          WHERE ec.class_id = ANY($1::uuid[]) AND e.status IN ('published','running')
            AND e.start_at < $3 AND e.end_at > $2
          LIMIT 1`,
        [opts.classIds, startAt, endAt],
        client,
      );
      if (conflict) {
        throw errors.conflict('EXAM_TIME_CONFLICT', `与「${conflict.title}」时间冲突，请确认后强制发布`, {
          conflictExamId: conflict.id,
        });
      }
    }

    const students = await q<Row>(
      `SELECT * FROM users WHERE class_id = ANY($1::uuid[]) AND role = 'student' AND status = 'active'`,
      [opts.classIds],
      client,
    );
    if (students.length === 0) throw errors.validation('所选班级没有可参考学生');

    const accessCode = opts.accessCode ?? generateAccessCode((max) => randomBytes(4).readUInt32BE(0) % max);
    if (!isValidAccessCode(accessCode)) throw errors.validation('口令需为 6 位，且不含 O/0/I/1');

    const policy = {
      autoSubmit: opts.policy?.autoSubmit ?? DEFAULT_POLICY.autoSubmit,
      switchThreshold: opts.policy?.switchThreshold ?? DEFAULT_POLICY.switchThreshold,
      diffThreshold: opts.policy?.diffThreshold ?? DEFAULT_POLICY.diffThreshold,
      adminSampleRatio: opts.policy?.adminSampleRatio ?? DEFAULT_POLICY.adminSampleRatio,
    };
    if (policy.switchThreshold < 2 || policy.switchThreshold > 5) throw errors.validation('切屏告警阈值需在 2~5 次之间');
    if (policy.diffThreshold < 0.1 || policy.diffThreshold > 0.3) throw errors.validation('差异阈值需在 10%~30% 之间');
    if (policy.adminSampleRatio < 0 || policy.adminSampleRatio > 0.5) throw errors.validation('抽查比例需在 0~50% 之间');

    const visibility = await normalizeVisibility(opts.resultVisibility ?? DEFAULT_RESULT_VISIBILITY);
    const examId = uuidv7();
    const exam = await insert<Row>(
      'exams',
      {
        id: examId,
        school_id: opts.schoolId,
        paper_version_id: version.id,
        title: opts.title,
        subject: opts.subject,
        created_by: opts.actorId,
        status: 'published',
        start_at: startAt,
        end_at: endAt,
        duration_min: opts.durationMin,
        late_entry_limit_enabled: lateEntryLimitEnabled,
        late_entry_limit_min: lateEntryLimitMin,
        exam_type: 'regular',
        access_code_hash: hashAccessCode(accessCode, examId),
        access_code_enc: encryptAccessCode(accessCode),
        result_visibility: JSON.stringify(visibility),
        auth_confirmed_by: opts.actorId,
        auth_confirmed_at: new Date(),
        content_hash: version.content_hash,
        published_at: new Date(),
      },
      client,
    );
    await insert(
      'exam_policies',
      {
        exam_id: examId,
        auto_submit: policy.autoSubmit,
        switch_threshold: policy.switchThreshold,
        diff_threshold: policy.diffThreshold,
        admin_sample_ratio: policy.adminSampleRatio,
        late_entry_limit_enabled: lateEntryLimitEnabled,
        late_entry_limit_min: lateEntryLimitMin,
        autosave_interval_sec: DEFAULT_POLICY.autosaveIntervalSec,
        fullscreen_required: false,
        allow_mobile: true,
        late_entry_time_policy: 'common_end',
      },
      client,
    );
    for (const cls of classes) {
      await insert('exam_classes', { exam_id: examId, class_id: cls.id }, client);
    }
    for (const s of students) {
      await insert(
        'exam_rosters',
        {
          id: uuidv7(),
          exam_id: examId,
          student_id: s.id,
          class_id: s.class_id,
          name: s.name,
          name_normalized: normalizeName(s.name),
          ticket_no: s.ticket_no,
          status: 'active',
        },
        client,
      );
      await insert(
        'notifications',
        {
          id: uuidv7(),
          user_id: s.id,
          type: 'exam_reminder',
          title: `考试提醒：${opts.title}`,
          body: `${toIso(startAt)} 开考，时长 ${opts.durationMin} 分钟。请提前登录学生端，使用姓名、准考证号与入场口令进入。`,
        },
        client,
      );
    }
    await client.query('UPDATE paper_versions SET status = $2, locked_at = now() WHERE id = $1', [
      version.id,
      'locked',
    ]);
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'exam.publish',
      objectType: 'exam',
      objectId: examId,
      examId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: {
        title: opts.title,
        classIds: opts.classIds,
        rosterCount: students.length,
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        lateEntryLimitEnabled,
        lateEntryLimitMin,
        policy,
        visibility,
        contentHash: version.content_hash,
        noticeVersion: NOTICE_VERSION,
      },
    });

    const windows = computeWindows(startAt, opts.durationMin, endAt);
    return {
      examId,
      status: 'published',
      accessCode,
      rosterCount: students.length,
      lateEntryLimitEnabled,
      lateEntryLimitMin,
      windows: {
        submitLockedUntil: windows.submitLockedUntil,
        submitAllowedUntil: windows.submitAllowedUntil,
        stayRequiredFrom: windows.stayRequiredFrom,
        forceSubmitAt: windows.forceSubmitAt,
        scaled: windows.scaled,
      },
      contentHash: version.content_hash,
      exam: {
        id: exam.id,
        title: exam.title,
        subject: exam.subject,
        startAt: iso(exam.start_at),
        endAt: iso(exam.end_at),
        durationMin: exam.duration_min,
      },
    };
  });
}

/** 结束场次若仍有未入场考生，落库为 absent（缺考），供补考名单使用 */
async function markAbsentRosters(examId: string) {
  await q(
    `UPDATE exam_rosters r SET status = 'absent'
      WHERE r.exam_id = $1 AND r.status = 'active'
        AND (SELECT now() >= end_at FROM exams WHERE id = $1)
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.roster_id = r.id)`,
    [examId],
  );
}

/** 补考候选名单（Q-03）：仅源场次结束后可查询 */
export async function makeupCandidates(examId: string) {
  const exam = await getExam(examId);
  await markAbsentRosters(examId);
  if (runtimeExamStatus(exam, new Date()) !== 'ended') {
    throw errors.conflict('SOURCE_EXAM_NOT_ENDED', '原场次尚未结束，名单未定型，结束后再生成补考');
  }
  const rosters = await q<Row>(
    `SELECT id, name, ticket_no, class_id, status, late_absent_at, makeup_exam_id
       FROM exam_rosters WHERE exam_id = $1 ORDER BY ticket_no`,
    [examId],
  );
  const candidates = rosters.filter((r) => ['late_absent', 'absent'].includes(r.status) && !r.makeup_exam_id);
  return {
    sourceExamId: exam.id,
    sourceTitle: exam.title,
    sourceEndAt: iso(exam.end_at),
    lateAbsent: candidates.filter((r) => r.status === 'late_absent').length,
    absent: candidates.filter((r) => r.status === 'absent').length,
    alreadyAssigned: rosters.filter((r) => r.status === 'makeup_assigned' || r.makeup_exam_id).length,
    candidates: candidates.map((r) => ({
      rosterId: r.id,
      name: r.name,
      ticketNo: r.ticket_no,
      classId: r.class_id,
      status: r.status,
      lateAbsentAt: toIso(r.late_absent_at ?? null),
    })),
  };
}

/**
 * 生成独立补考场次（Q-03/R-11a）：
 * 复制源名单快照，独立时间/口令/名单/成绩，不复制 attempt；源 roster 标记 makeup_assigned。
 */
export async function createMakeupExam(opts: {
  sourceExamId: string;
  schoolId: string;
  actorId: string;
  actorRole: string;
  paperVersionId?: string;
  title: string;
  startAt: string;
  durationMin: number;
  lateEntryLimitEnabled?: boolean;
  lateEntryLimitMin?: number;
  includeReasons?: Array<'late_absent' | 'absent'>;
  rosterIds?: string[];
  accessCode?: string | null;
  resultVisibility?: { showQuestionScores?: boolean; showCorrectAnswers?: boolean; showAnalysis?: boolean };
  ip?: string | null;
  requestId?: string | null;
}) {
  const startAt = new Date(opts.startAt);
  if (Number.isNaN(startAt.getTime())) throw errors.validation('开考时间格式不正确');
  if (!(opts.durationMin > 0)) throw errors.validation('补考时长必须大于 0');
  const endAt = new Date(startAt.getTime() + opts.durationMin * 60_000);
  const includeReasons = opts.includeReasons?.length ? opts.includeReasons : (['late_absent', 'absent'] as const);
  const lateEntryLimitEnabled = opts.lateEntryLimitEnabled ?? DEFAULT_POLICY.lateEntryLimitEnabled;
  const lateEntryLimitMin = opts.lateEntryLimitMin ?? DEFAULT_POLICY.lateEntryLimitMin;
  if (lateEntryLimitMin < 1 || lateEntryLimitMin > 60) throw errors.validation('迟到入场截止需在 1~60 分钟之间');
  const accessCode = opts.accessCode ?? generateAccessCode((max) => randomBytes(4).readUInt32BE(0) % max);
  if (!isValidAccessCode(accessCode)) throw errors.validation('口令需为 6 位，且不含 O/0/I/1');

  return tx(async (client) => {
    const source = await one<Row>('SELECT * FROM exams WHERE id = $1 FOR UPDATE', [opts.sourceExamId], client);
    if (!source) throw errors.notFound('原考试不存在');
    if (source.status === 'voided') throw errors.conflict('EXAM_ENDED', '原场次已作废，不能生成补考');
    await client.query(
      `UPDATE exam_rosters r SET status = 'absent'
        WHERE r.exam_id = $1 AND r.status = 'active'
          AND now() >= (SELECT end_at FROM exams WHERE id = $1)
          AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.roster_id = r.id)`,
      [opts.sourceExamId],
    );
    if (new Date() < new Date(source.end_at)) {
      throw errors.conflict('SOURCE_EXAM_NOT_ENDED', '原场次尚未结束，名单未定型，结束后再生成补考');
    }

    const reasons = includeReasons as readonly string[];
    const rows = await q<Row>(
      `SELECT * FROM exam_rosters
        WHERE exam_id = $1 AND status = ANY($2::text[]) AND makeup_exam_id IS NULL
        ORDER BY ticket_no FOR UPDATE`,
      [opts.sourceExamId, reasons],
      client,
    );
    const selected = opts.rosterIds?.length ? rows.filter((r) => opts.rosterIds!.includes(r.id)) : rows;
    if (selected.length === 0) throw new AppError('NO_MAKEUP_CANDIDATES', 422, '没有可安排补考的迟到/缺考考生');
    if (opts.rosterIds?.length && selected.length !== opts.rosterIds.length) {
      throw errors.validation('部分考生不在可补考名单中，请刷新后重试');
    }

    const versionId = opts.paperVersionId ?? source.paper_version_id;
    const version = await one<Row>('SELECT * FROM paper_versions WHERE id = $1', [versionId], client);
    if (!version) throw errors.validation('试卷版本不存在');
    if (version.status === 'draft') throw errors.validation('试卷尚未启用');
    if (Number(version.question_count) === 0) throw errors.validation('试卷没有题目');
    await client.query("UPDATE paper_versions SET status = 'locked' WHERE id = $1 AND status <> 'locked'", [version.id]);

    const roundRow = await one<{ round: number }>(
      'SELECT COALESCE(max(makeup_round), 0) + 1 AS round FROM exams WHERE makeup_source_exam_id = $1',
      [opts.sourceExamId],
      client,
    );
    const makeupRound = Number(roundRow?.round ?? 1);
    const makeupExamId = uuidv7();
    const visibility = await normalizeVisibility(opts.resultVisibility ?? (source.result_visibility as any));
    const sourcePolicy = await one<Row>('SELECT * FROM exam_policies WHERE exam_id = $1', [opts.sourceExamId], client);

    await insert(
      'exams',
      {
        id: makeupExamId,
        school_id: source.school_id,
        paper_version_id: version.id,
        title: opts.title,
        subject: source.subject,
        created_by: opts.actorId,
        status: 'published',
        exam_type: 'makeup',
        makeup_source_exam_id: opts.sourceExamId,
        makeup_round: makeupRound,
        start_at: startAt,
        end_at: endAt,
        duration_min: opts.durationMin,
        late_entry_limit_enabled: lateEntryLimitEnabled,
        late_entry_limit_min: lateEntryLimitMin,
        access_code_hash: hashAccessCode(accessCode, makeupExamId),
        access_code_enc: encryptAccessCode(accessCode),
        result_visibility: JSON.stringify(visibility),
        auth_confirmed_by: opts.actorId,
        auth_confirmed_at: new Date(),
        content_hash: version.content_hash,
        published_at: new Date(),
      },
      client,
    );
    await insert(
      'exam_policies',
      {
        exam_id: makeupExamId,
        auto_submit: sourcePolicy?.auto_submit ?? DEFAULT_POLICY.autoSubmit,
        switch_threshold: sourcePolicy?.switch_threshold ?? DEFAULT_POLICY.switchThreshold,
        diff_threshold: sourcePolicy?.diff_threshold ?? DEFAULT_POLICY.diffThreshold,
        admin_sample_ratio: sourcePolicy?.admin_sample_ratio ?? DEFAULT_POLICY.adminSampleRatio,
        late_entry_limit_enabled: lateEntryLimitEnabled,
        late_entry_limit_min: lateEntryLimitMin,
        autosave_interval_sec: sourcePolicy?.autosave_interval_sec ?? DEFAULT_POLICY.autosaveIntervalSec,
        fullscreen_required: sourcePolicy?.fullscreen_required ?? false,
        allow_mobile: sourcePolicy?.allow_mobile ?? true,
        late_entry_time_policy: 'common_end',
      },
      client,
    );
    const classIds = [...new Set(selected.map((r) => r.class_id))];
    for (const classId of classIds) {
      await insert('exam_classes', { exam_id: makeupExamId, class_id: classId }, client);
    }
    for (const r of selected) {
      await insert(
        'exam_rosters',
        {
          id: uuidv7(),
          exam_id: makeupExamId,
          student_id: r.student_id,
          class_id: r.class_id,
          name: r.name,
          name_normalized: r.name_normalized,
          ticket_no: r.ticket_no,
          status: 'active',
          source_roster_id: r.id,
          makeup_reason: r.status,
        },
        client,
      );
      await client.query("UPDATE exam_rosters SET status = 'makeup_assigned', makeup_exam_id = $2 WHERE id = $1", [
        r.id,
        makeupExamId,
      ]);
    }

    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'exam.makeup_create',
      objectType: 'exam',
      objectId: makeupExamId,
      examId: makeupExamId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: {
        sourceExamId: opts.sourceExamId,
        makeupRound,
        rosterCount: selected.length,
        includeReasons,
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        lateEntryLimitEnabled,
        lateEntryLimitMin,
        rosterIds: selected.map((r) => r.id),
      },
    });

    const windows = computeWindows(startAt, opts.durationMin, endAt);
    return {
      makeupExamId,
      sourceExamId: opts.sourceExamId,
      makeupRound,
      status: 'published',
      rosterCount: selected.length,
      breakdown: {
        lateAbsent: selected.filter((r) => r.status === 'late_absent').length,
        absent: selected.filter((r) => r.status === 'absent').length,
      },
      accessCode,
      lateEntryLimitEnabled,
      lateEntryLimitMin,
      windows: {
        submitLockedUntil: windows.submitLockedUntil,
        submitAllowedUntil: windows.submitAllowedUntil,
        stayRequiredFrom: windows.stayRequiredFrom,
        forceSubmitAt: windows.forceSubmitAt,
        scaled: windows.scaled,
      },
    };
  });
}

export async function resetAccessCode(opts: {  examId: string;
  schoolId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  const code = generateAccessCode((max) => randomBytes(4).readUInt32BE(0) % max);
  return tx(async (client) => {
    await client.query('UPDATE exams SET access_code_hash = $2, access_code_enc = $3 WHERE id = $1', [
      opts.examId,
      hashAccessCode(code, opts.examId),
      encryptAccessCode(code),
    ]);
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'exam.reset_access_code',
      objectType: 'exam',
      objectId: opts.examId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
    });
    return { accessCode: code };
  });
}

export async function revealAccessCode(opts: {
  examId: string;
  schoolId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    const code = decryptAccessCode(exam.access_code_enc);
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'exam.view_access_code',
      objectType: 'exam',
      objectId: opts.examId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
    });
    return { accessCode: code };
  });
}

/** 考场监控（T5）：概览 + 考生列表 + 异常事件 */
export async function monitorExam(examId: string, filters: { status?: string; classId?: string; sort?: string }) {
  const exam = await getExam(examId);
  // 考试结束后仍未入场：roster 置 absent，供迟到/缺考名单与补考使用
  await q(
    `UPDATE exam_rosters r SET status = 'absent'
      WHERE r.exam_id = $1 AND r.status = 'active'
        AND (SELECT now() >= end_at FROM exams WHERE id = $1)
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.roster_id = r.id)`,
    [examId],
  );
  const rosters = await q<Row>('SELECT * FROM exam_rosters WHERE exam_id = $1 ORDER BY ticket_no', [examId]);
  const attempts = await q<Row>('SELECT * FROM attempts WHERE exam_id = $1', [examId]);
  const attemptMap = new Map(attempts.map((a) => [a.roster_id, a]));
  const answeredRows = await q<Row>(
    `SELECT attempt_id, count(*)::int AS count FROM answers
      WHERE attempt_id = ANY($1::uuid[]) AND value IS NOT NULL AND value::text NOT IN ('null','""','[]')
      GROUP BY attempt_id`,
    [attempts.map((a) => a.id)],
  );
  const answeredMap = new Map(answeredRows.map((r) => [r.attempt_id, r.count]));
  const questionCount = Number(
    (await one<{ question_count: number }>('SELECT question_count FROM paper_versions WHERE id = $1', [exam.paper_version_id]))
      ?.question_count ?? 0,
  );
  const alerts = await q<Row>(
    "SELECT * FROM exam_alerts WHERE exam_id = $1 AND status IN ('open','acknowledged') ORDER BY created_at DESC",
    [examId],
  );
  const alertMap = new Map<string, Row>();
  for (const a of alerts) if (a.attempt_id && !alertMap.has(a.attempt_id)) alertMap.set(a.attempt_id, a);

  let students = rosters.map((r) => {
    const attempt = attemptMap.get(r.id);
    const alert = attempt ? alertMap.get(attempt.id) : undefined;
    const status = !attempt
      ? r.status === 'late_absent'
        ? 'late_absent'
        : r.status === 'makeup_assigned'
          ? 'makeup_assigned'
          : r.status === 'absent'
            ? 'absent'
            : 'not_joined'
      : attempt.status === 'in_progress'
        ? 'in_progress'
        : attempt.status === 'submitted'
          ? 'submitted'
          : attempt.status === 'auto_submitted'
            ? 'auto_submitted'
            : attempt.status === 'forced_submitted'
              ? 'forced_submitted'
              : 'voided';
    return {
      rosterId: r.id,
      attemptId: attempt?.id ?? null,
      name: r.name,
      ticketNo: r.ticket_no,
      classId: r.class_id,
      status,
      rosterStatus: r.status,
      lateAbsentAt: toIso(r.late_absent_at ?? null),
      makeupExamId: r.makeup_exam_id ?? null,
      answered: attempt ? answeredMap.get(attempt.id) ?? 0 : 0,
      total: questionCount,
      switchCount: attempt?.switch_count ?? 0,
      lastSavedAt: toIso(attempt?.last_saved_at ?? null),
      submittedAt: toIso(attempt?.submitted_at ?? null),
      deadlineAt: toIso(attempt?.deadline_at ?? null),
      alertStatus: alert ? alert.status : null,
      alertType: alert ? alert.type : null,
    };
  });
  if (filters.status) students = students.filter((s) => s.status === filters.status);
  if (filters.classId) students = students.filter((s) => s.classId === filters.classId);
  if (filters.sort === 'switch_desc') students.sort((a, b) => b.switchCount - a.switchCount);

  return {
    summary: {
      expected: rosters.length,
      online: attempts.filter((a) => a.status === 'in_progress').length,
      submitted: attempts.filter((a) => ['submitted', 'auto_submitted', 'forced_submitted'].includes(a.status)).length,
      alerts: alerts.length,
      offline: Math.max(0, rosters.length - attempts.filter((a) => a.status === 'in_progress').length),
      lateAbsent: rosters.filter((r) => r.status === 'late_absent').length,
      absent: rosters.filter((r) => r.status === 'absent').length,
      makeupAssigned: rosters.filter((r) => r.status === 'makeup_assigned').length,
    },
    exam: {
      id: exam.id,
      title: exam.title,
      status: runtimeExamStatus(exam, new Date()),
      startAt: iso(exam.start_at),
      endAt: iso(exam.end_at),
      examType: exam.exam_type ?? 'regular',
      makeupSourceExamId: exam.makeup_source_exam_id ?? null,
    },
    students,
    alerts: alerts.map((a) => ({
      id: a.id,
      attemptId: a.attempt_id,
      type: a.type,
      status: a.status,
      detail: a.detail,
      createdAt: toIso(a.created_at),
      handledAt: toIso(a.handled_at),
      note: a.note,
    })),
  };
}

export async function ackAlert(opts: {
  examId: string;
  alertId: string;
  note?: string;
  actorId: string;
  actorRole: string;
  schoolId: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const alert = await one<Row>('SELECT * FROM exam_alerts WHERE id = $1 AND exam_id = $2 FOR UPDATE', [
      opts.alertId,
      opts.examId,
    ], client);
    if (!alert) throw errors.notFound('告警不存在');
    await client.query(
      "UPDATE exam_alerts SET status = 'acknowledged', handled_by = $2, handled_at = now(), note = $3 WHERE id = $1",
      [opts.alertId, opts.actorId, opts.note ?? null],
    );
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'alert.ack',
      objectType: 'exam_alert',
      objectId: opts.alertId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { status: alert.status },
      after: { status: 'acknowledged', note: opts.note ?? null },
    });
    return { ok: true };
  });
}

export async function getRiskDefaults(schoolId: string) {
  const row = await one<Row>("SELECT value FROM system_configs WHERE school_id = $1 AND key = 'risk_defaults'", [schoolId]);
  return {
    autoSubmit: row?.value?.autoSubmit ?? DEFAULT_POLICY.autoSubmit,
    switchThreshold: row?.value?.switchThreshold ?? DEFAULT_POLICY.switchThreshold,
    diffThreshold: row?.value?.diffThreshold ?? DEFAULT_POLICY.diffThreshold,
    adminSampleRatio: row?.value?.adminSampleRatio ?? DEFAULT_POLICY.adminSampleRatio,
    lateEntryLimitEnabled: row?.value?.lateEntryLimitEnabled ?? DEFAULT_POLICY.lateEntryLimitEnabled,
    lateEntryLimitMin: row?.value?.lateEntryLimitMin ?? DEFAULT_POLICY.lateEntryLimitMin,
    resultVisibility: row?.value?.resultVisibility ?? DEFAULT_RESULT_VISIBILITY,
    updatedAt: row ? toIso(row.updated_at) : null,
  };
}

export async function updateRiskDefaults(opts: {
  schoolId: string;
  actorId: string;
  actorRole: string;
  value: Record<string, unknown>;
  ip?: string | null;
  requestId?: string | null;
}) {
  const value = {
    autoSubmit: Boolean(opts.value.autoSubmit ?? false),
    switchThreshold: Number(opts.value.switchThreshold ?? 3),
    diffThreshold: Number(opts.value.diffThreshold ?? 0.2),
    adminSampleRatio: Number(opts.value.adminSampleRatio ?? 0.1),
    lateEntryLimitEnabled: Boolean(opts.value.lateEntryLimitEnabled ?? true),
    lateEntryLimitMin: Number(opts.value.lateEntryLimitMin ?? 15),
    resultVisibility: await normalizeVisibility((opts.value.resultVisibility ?? DEFAULT_RESULT_VISIBILITY) as any),
  };
  if (value.switchThreshold < 2 || value.switchThreshold > 5) throw errors.validation('切屏阈值需在 2~5 次之间');
  if (value.diffThreshold < 0.1 || value.diffThreshold > 0.3) throw errors.validation('差异阈值需在 10%~30% 之间');
  if (value.lateEntryLimitMin < 1 || value.lateEntryLimitMin > 60) throw errors.validation('迟到入场截止需在 1~60 分钟之间');
  return tx(async (client) => {
    const before = await one<Row>("SELECT value FROM system_configs WHERE school_id = $1 AND key = 'risk_defaults'", [
      opts.schoolId,
    ], client);
    await client.query(
      `INSERT INTO system_configs (id, school_id, key, value, updated_by, updated_at)
       VALUES ($1,$2,'risk_defaults',$3,$4,now())
       ON CONFLICT (school_id, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [uuidv7(), opts.schoolId, JSON.stringify(value), opts.actorId],
    );
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'settings.risk_defaults',
      objectType: 'system_config',
      objectId: 'risk_defaults',
      ip: opts.ip,
      requestId: opts.requestId,
      before: before?.value ?? null,
      after: value,
    });
    return value;
  });
}
