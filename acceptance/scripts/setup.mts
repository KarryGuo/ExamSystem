/**
 * v0.8 全量验收数据准备：新建 45 分钟短场次、60 分钟留场场次与容量场次（500/1000/2000）。
 * 全部为虚构考生；容量场次按目标人数裁剪名单。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { one, q, closePool } from '/workspace/exam-system/apps/api/src/db.js';
import { publishExam } from '/workspace/exam-system/apps/api/src/services/exam.js';

const outDir = '/tmp/acc-v08';
mkdirSync(outDir, { recursive: true });

const base = await one<any>("SELECT * FROM exams WHERE title LIKE '验收-%' ORDER BY created_at DESC LIMIT 1");
if (!base) throw new Error('找不到既有验收场次，无法复用试卷');
const teacher = await one<any>("SELECT * FROM users WHERE school_id = $1 AND login_name = 'teacher01' LIMIT 1", [base.school_id]);
const cls = await one<any>("SELECT * FROM classes WHERE school_id = $1 AND name = '高二(3)班' LIMIT 1", [base.school_id]);
if (!teacher || !cls) throw new Error('缺少教师或班级');

const now = Date.now();
const mk = async (title: string, startOffsetMin: number, durationMin: number, lateMin: number, code: string) => {
  const res = await publishExam({
    schoolId: base.school_id,
    actorId: teacher.id,
    actorRole: 'teacher',
    paperVersionId: base.paper_version_id,
    title,
    subject: '线性代数',
    classIds: [cls.id],
    startAt: new Date(now + startOffsetMin * 60_000).toISOString(),
    durationMin,
    lateEntryLimitEnabled: true,
    lateEntryLimitMin: lateMin,
    authConfirmed: true,
    accessCode: code,
    force: true,
    policy: { autoSubmit: false, switchThreshold: 3, diffThreshold: 0.2, adminSampleRatio: 0.1 },
  });
  return res.examId;
};

const examShort = await mk('验收V8-短场次45分', -20, 45, 60, 'V8A234');
const examStay = await mk('验收V8-留场交卷', -50, 60, 60, 'V8B345');
const cap500 = await mk('验收V8-容量-500', -40, 120, 60, 'C8A234');
const cap1000 = await mk('验收V8-容量-1000', -40, 120, 60, 'C8B345');
const cap2000 = await mk('验收V8-容量-2000', -40, 120, 60, 'C8C456');

// 裁剪容量场次名单到目标人数（保留 ticket_no 最小的一批，保证可重复）
for (const [examId, target] of [
  [cap500, 500],
  [cap1000, 1000],
  [cap2000, 2000],
] as Array<[string, number]>) {
  await q(
    `DELETE FROM exam_rosters WHERE exam_id = $1 AND id NOT IN (
       SELECT id FROM exam_rosters WHERE exam_id = $1 ORDER BY ticket_no LIMIT $2
     )`,
    [examId, target],
  );
}

async function studentOf(ticket: string) {
  const row = await one<any>('SELECT name, ticket_no FROM exam_rosters WHERE exam_id = $1 AND ticket_no = $2', [
    examShort,
    ticket,
  ]);
  if (!row) throw new Error(`名单缺少 ${ticket}`);
  return { name: row.name, ticket: row.ticket_no };
}

const fixtures = {
  short: { examId: examShort, title: '验收V8-短场次45分', accessCode: 'V8A234', student: await studentOf('2024103009') },
  stay: { examId: examStay, title: '验收V8-留场交卷', accessCode: 'V8B345', student: await studentOf('2024103005') },
  capacity: {
    cap500: { examId: cap500, target: 500, accessCode: 'C8A234' },
    cap1000: { examId: cap1000, target: 1000, accessCode: 'C8B345' },
    cap2000: { examId: cap2000, target: 2000, accessCode: 'C8C456' },
  },
  baseExamVersions: { paperVersionId: base.paper_version_id },
};
writeFileSync(`${outDir}/fixtures.json`, JSON.stringify(fixtures, null, 2));
console.log(JSON.stringify(fixtures, null, 2));
await closePool();
