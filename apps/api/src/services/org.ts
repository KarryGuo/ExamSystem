import { normalizeName, normalizeTicket } from '@exam/shared';
import { insert, one, q, Row, tx, uuidv7 } from '../db.js';
import { errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { hashPassword } from '../password.js';
import { toIso } from './common.js';

export async function listClasses(actorId: string, role: string) {
  const rows =
    role === 'school_admin' || role === 'super_admin'
      ? await q<Row>(
          `SELECT c.*, g.name AS grade_name,
                  (SELECT count(*)::int FROM users u WHERE u.class_id = c.id AND u.role='student') AS student_count
             FROM classes c JOIN grades g ON g.id = c.grade_id
            WHERE c.status = 'active' ORDER BY g.sort_no, c.name`,
        )
      : await q<Row>(
          `SELECT DISTINCT c.*, g.name AS grade_name, g.sort_no,
                  (SELECT count(*)::int FROM users u WHERE u.class_id = c.id AND u.role='student') AS student_count
             FROM classes c
             JOIN grades g ON g.id = c.grade_id
             JOIN class_teachers ct ON ct.class_id = c.id AND ct.teacher_id = $1 AND ct.revoked_at IS NULL
            WHERE c.status = 'active' ORDER BY g.sort_no, c.name`,
          [actorId],
        );
  return rows.map((c) => ({
    id: c.id,
    name: c.name,
    code: c.code,
    gradeId: c.grade_id,
    gradeName: c.grade_name,
    studentCount: c.student_count,
  }));
}

export async function createClass(opts: {
  schoolId: string;
  gradeId: string;
  name: string;
  code?: string;
  teacherId?: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const grade = await one<Row>('SELECT * FROM grades WHERE id = $1 AND school_id = $2', [opts.gradeId, opts.schoolId], client);
    if (!grade) throw errors.validation('年级不存在');
    const code = (opts.code ?? `C${Date.now().toString(36)}`).toUpperCase();
    let cls: Row;
    try {
      cls = await insert<Row>(
        'classes',
        {
          id: uuidv7(),
          school_id: opts.schoolId,
          grade_id: opts.gradeId,
          name: opts.name,
          code,
        },
        client,
      );
    } catch (err: any) {
      if (err?.code === '23505') throw errors.conflict('CLASS_EXISTS', '班级编码已存在');
      throw err;
    }
    if (opts.teacherId) {
      await insert(
        'class_teachers',
        { id: uuidv7(), class_id: cls.id, teacher_id: opts.teacherId, granted_by: opts.actorId },
        client,
      );
    }
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'class.create',
      objectType: 'class',
      objectId: cls.id,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { name: opts.name, code },
    });
    return { id: cls.id, name: cls.name, code: cls.code };
  });
}

export async function listStudents(classId: string, actorId: string, role: string) {
  if (role === 'teacher') {
    const granted = await one(
      'SELECT 1 FROM class_teachers WHERE class_id = $1 AND teacher_id = $2 AND revoked_at IS NULL',
      [classId, actorId],
    );
    if (!granted) throw errors.forbidden('无权访问该班级');
  }
  const rows = await q<Row>(
    `SELECT id, name, ticket_no, status, class_id FROM users
      WHERE class_id = $1 AND role = 'student' ORDER BY ticket_no`,
    [classId],
  );
  return rows.map((u) => ({
    id: u.id,
    name: u.name,
    ticketNo: u.ticket_no,
    status: u.status,
    classId: u.class_id,
  }));
}

export interface ImportRow {
  name?: string;
  ticketNo?: string;
  className?: string;
  classCode?: string;
  gradeName?: string;
}

export interface ImportResultRow {
  line: number;
  status: 'created' | 'updated' | 'failed';
  message?: string;
  name?: string;
  ticketNo?: string;
  before?: Record<string, unknown> | null;
}

/** 学生名单批量导入：逐行校验，成功行入库，失败行返回原因（R-02 / AC-T3-02） */
export async function importStudents(opts: {
  schoolId: string;
  defaultClassId?: string | null;
  rows: ImportRow[];
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (opts.rows.length > 2000) throw errors.validation('单次导入不得超过 2000 行');
  return tx(async (client) => {
    const results: ImportResultRow[] = [];
    let created = 0;
    let updated = 0;
    const classCache = new Map<string, Row>();

    const resolveClass = async (row: ImportRow): Promise<Row | null> => {
      if (opts.defaultClassId) {
        if (!classCache.has(opts.defaultClassId)) {
          const cls = await one<Row>('SELECT * FROM classes WHERE id = $1', [opts.defaultClassId], client);
          if (!cls) return null;
          classCache.set(opts.defaultClassId, cls);
        }
        return classCache.get(opts.defaultClassId)!;
      }
      const key = `${row.classCode ?? ''}|${row.className ?? ''}`;
      if (classCache.has(key)) return classCache.get(key)!;
      let cls: Row | null = null;
      if (row.classCode) {
        cls = await one<Row>('SELECT * FROM classes WHERE school_id = $1 AND code = $2', [
          opts.schoolId,
          row.classCode.toUpperCase(),
        ], client);
      }
      if (!cls && row.className) {
        cls = await one<Row>('SELECT * FROM classes WHERE school_id = $1 AND name = $2 ORDER BY created_at LIMIT 1', [
          opts.schoolId,
          row.className,
        ], client);
      }
      if (cls) classCache.set(key, cls);
      return cls;
    };

    for (const [idx, row] of opts.rows.entries()) {
      const line = idx + 2;
      const name = String(row.name ?? '').trim();
      const ticketNo = normalizeTicket(row.ticketNo ?? '');
      if (!name) {
        results.push({ line, status: 'failed', message: '姓名不能为空', ticketNo });
        continue;
      }
      if (!ticketNo) {
        results.push({ line, status: 'failed', message: '准考证号不能为空', name });
        continue;
      }
      const cls = await resolveClass(row);
      if (!cls) {
        results.push({ line, status: 'failed', message: '班级不存在，请先创建班级', name, ticketNo });
        continue;
      }
      const existing = await one<Row>('SELECT * FROM users WHERE school_id = $1 AND ticket_no = $2 FOR UPDATE', [
        opts.schoolId,
        ticketNo,
      ], client);
      if (existing) {
        const before = { name: existing.name, classId: existing.class_id };
        await client.query('UPDATE users SET name = $2, name_normalized = $3, class_id = $4, status = $5 WHERE id = $1', [
          existing.id,
          name,
          normalizeName(name),
          cls.id,
          'active',
        ]);
        results.push({ line, status: 'updated', name, ticketNo, before });
        updated += 1;
      } else {
        await insert(
          'users',
          {
            id: uuidv7(),
            school_id: opts.schoolId,
            role: 'student',
            name,
            ticket_no: ticketNo,
            name_normalized: normalizeName(name),
            class_id: cls.id,
            status: 'active',
          },
          client,
        );
        results.push({ line, status: 'created', name, ticketNo });
        created += 1;
      }
    }
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'student.import',
      objectType: 'class',
      objectId: opts.defaultClassId ?? null,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { created, updated, failed: results.filter((r) => r.status === 'failed').length, total: opts.rows.length },
    });
    return { created, updated, failed: results.filter((r) => r.status === 'failed').length, rows: results };
  });
}

export async function deleteStudent(opts: {
  studentId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const user = await one<Row>('SELECT * FROM users WHERE id = $1 AND role = $2', [opts.studentId, 'student'], client);
    if (!user) throw errors.notFound('学生不存在');
    const referenced = await one('SELECT 1 FROM exam_rosters WHERE student_id = $1 LIMIT 1', [opts.studentId], client);
    if (referenced) throw errors.conflict('STUDENT_IN_EXAM', '该学生已被考试引用，需先从考试名单移除');
    await client.query("UPDATE users SET status = 'disabled' WHERE id = $1", [opts.studentId]);
    await auditInTx(client, {
      schoolId: user.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'student.disable',
      objectType: 'user',
      objectId: opts.studentId,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { status: user.status },
      after: { status: 'disabled' },
    });
    return { ok: true };
  });
}

export async function deleteClass(opts: {
  classId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const cls = await one<Row>('SELECT * FROM classes WHERE id = $1', [opts.classId], client);
    if (!cls) throw errors.notFound('班级不存在');
    const count = await one<{ count: number }>(
      "SELECT count(*)::int AS count FROM users WHERE class_id = $1 AND role = 'student' AND status = 'active'",
      [opts.classId],
      client,
    );
    if ((count?.count ?? 0) > 0) throw errors.conflict('CLASS_NOT_EMPTY', '班级仍有学生，无法删除');
    await client.query("UPDATE classes SET status = 'disabled' WHERE id = $1", [opts.classId]);
    await auditInTx(client, {
      schoolId: cls.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'class.disable',
      objectType: 'class',
      objectId: opts.classId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { status: 'disabled' },
    });
    return { ok: true };
  });
}

export async function listGrades(schoolId: string) {
  const rows = await q<Row>('SELECT * FROM grades WHERE school_id = $1 ORDER BY sort_no, name', [schoolId]);
  return rows.map((g) => ({ id: g.id, name: g.name, sortNo: g.sort_no, status: g.status }));
}

export async function createGrade(opts: {
  schoolId: string;
  name: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    try {
      const grade = await insert<Row>(
        'grades',
        { id: uuidv7(), school_id: opts.schoolId, name: opts.name, sort_no: 0 },
        client,
      );
      await auditInTx(client, {
        schoolId: opts.schoolId,
        actorId: opts.actorId,
        actorRole: opts.actorRole,
        action: 'grade.create',
        objectType: 'grade',
        objectId: grade.id,
        ip: opts.ip,
        requestId: opts.requestId,
        after: { name: opts.name },
      });
      return { id: grade.id, name: grade.name };
    } catch (err: any) {
      if (err?.code === '23505') throw errors.conflict('GRADE_EXISTS', '年级已存在');
      throw err;
    }
  });
}

export async function listStaff(schoolId: string) {
  const rows = await q<Row>(
    `SELECT id, name, role, login_name, status, last_login_at FROM users
      WHERE school_id = $1 AND role IN ('teacher','school_admin','super_admin') ORDER BY role, name`,
    [schoolId],
  );
  return rows.map((u) => ({
    id: u.id,
    name: u.name,
    role: u.role,
    loginName: u.login_name,
    status: u.status,
    lastLoginAt: toIso(u.last_login_at),
  }));
}

export async function createStaff(opts: {
  schoolId: string;
  role: 'teacher' | 'school_admin' | 'super_admin';
  name: string;
  loginName: string;
  password: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (opts.password.length < 8) throw errors.validation('密码至少 8 位');
  return tx(async (client) => {
    try {
      const user = await insert<Row>(
        'users',
        {
          id: uuidv7(),
          school_id: opts.schoolId,
          role: opts.role,
          name: opts.name,
          login_name: opts.loginName,
          password_hash: hashPassword(opts.password),
          must_change_password: true,
          status: 'active',
        },
        client,
      );
      await auditInTx(client, {
        schoolId: opts.schoolId,
        actorId: opts.actorId,
        actorRole: opts.actorRole,
        action: 'staff.create',
        objectType: 'user',
        objectId: user.id,
        ip: opts.ip,
        requestId: opts.requestId,
        after: { role: opts.role, loginName: opts.loginName },
      });
      return { id: user.id };
    } catch (err: any) {
      if (err?.code === '23505') throw errors.conflict('LOGIN_EXISTS', '登录名已存在');
      throw err;
    }
  });
}

export async function resetStaffPassword(opts: {
  userId: string;
  password: string;
  actorId: string;
  actorRole: string;
  schoolId: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (opts.password.length < 8) throw errors.validation('密码至少 8 位');
  return tx(async (client) => {
    const user = await one<Row>('SELECT * FROM users WHERE id = $1', [opts.userId], client);
    if (!user) throw errors.notFound('账号不存在');
    await client.query('UPDATE users SET password_hash = $2, must_change_password = true WHERE id = $1', [
      opts.userId,
      hashPassword(opts.password),
    ]);
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'staff.reset_password',
      objectType: 'user',
      objectId: opts.userId,
      ip: opts.ip,
      requestId: opts.requestId,
    });
    return { ok: true };
  });
}

export async function toggleStaffStatus(opts: {
  userId: string;
  status: 'active' | 'disabled';
  actorId: string;
  actorRole: string;
  schoolId: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const user = await one<Row>('SELECT * FROM users WHERE id = $1', [opts.userId], client);
    if (!user) throw errors.notFound('账号不存在');
    await client.query('UPDATE users SET status = $2 WHERE id = $1', [opts.userId, opts.status]);
    if (opts.status === 'disabled') {
      await client.query(
        "UPDATE sessions SET revoked_at = now(), revoke_reason = 'account_disabled' WHERE subject_id = $1 AND revoked_at IS NULL",
        [opts.userId],
      );
    }
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'staff.status',
      objectType: 'user',
      objectId: opts.userId,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { status: user.status },
      after: { status: opts.status },
    });
    return { ok: true };
  });
}

export async function listGrants(schoolId: string) {
  const rows = await q<Row>(
    `SELECT ct.*, c.name AS class_name, u.name AS teacher_name
       FROM class_teachers ct
       JOIN classes c ON c.id = ct.class_id
       JOIN users u ON u.id = ct.teacher_id
      WHERE c.school_id = $1 AND ct.revoked_at IS NULL
      ORDER BY c.name`,
    [schoolId],
  );
  return rows.map((r) => ({
    id: r.id,
    classId: r.class_id,
    className: r.class_name,
    teacherId: r.teacher_id,
    teacherName: r.teacher_name,
    grantedAt: toIso(r.granted_at),
  }));
}

export async function grantClass(opts: {
  schoolId: string;
  classId: string;
  teacherId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const teacher = await one<Row>("SELECT * FROM users WHERE id = $1 AND role = 'teacher'", [opts.teacherId], client);
    if (!teacher) throw errors.validation('教师不存在');
    const cls = await one<Row>('SELECT * FROM classes WHERE id = $1 AND school_id = $2', [opts.classId, opts.schoolId], client);
    if (!cls) throw errors.validation('班级不存在');
    try {
      await insert(
        'class_teachers',
        { id: uuidv7(), class_id: opts.classId, teacher_id: opts.teacherId, granted_by: opts.actorId },
        client,
      );
    } catch (err: any) {
      if (err?.code === '23505') throw errors.conflict('GRANT_EXISTS', '该教师已授权此班级');
      throw err;
    }
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'class.grant',
      objectType: 'class',
      objectId: opts.classId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { teacherId: opts.teacherId },
    });
    return { ok: true };
  });
}

export async function revokeGrant(opts: {
  grantId: string;
  actorId: string;
  actorRole: string;
  schoolId: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const grant = await one<Row>('SELECT * FROM class_teachers WHERE id = $1 AND revoked_at IS NULL', [opts.grantId], client);
    if (!grant) throw errors.notFound('授权不存在');
    await client.query('UPDATE class_teachers SET revoked_at = now() WHERE id = $1', [opts.grantId]);
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'class.revoke',
      objectType: 'class',
      objectId: grant.class_id,
      ip: opts.ip,
      requestId: opts.requestId,
      before: { teacherId: grant.teacher_id },
    });
    return { ok: true };
  });
}
