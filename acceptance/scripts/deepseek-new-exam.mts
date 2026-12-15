import { readFileSync, writeFileSync } from 'node:fs';
import { one, q, closePool } from '/workspace/exam-system/apps/api/src/db.js';
import { publishExam } from '/workspace/exam-system/apps/api/src/services/exam.js';

const path = '/tmp/acc-ai/fixtures.json';
const fixtures = JSON.parse(readFileSync(path, 'utf8'));
const base = await one<any>("SELECT school_id FROM exams WHERE title LIKE '验收-%' ORDER BY created_at DESC LIMIT 1");
const teacher = await one<any>("SELECT * FROM users WHERE school_id = $1 AND login_name = 'teacher01'", [base.school_id]);
const cls = await one<any>("SELECT * FROM classes WHERE school_id = $1 AND name = '高二(3)班'", [base.school_id]);
const now = Date.now();
const res = await publishExam({
  schoolId: base.school_id,
  actorId: teacher.id,
  actorRole: 'teacher',
  paperVersionId: fixtures.versionId,
  title: '验收V8-真实DeepSeek阅卷B',
  subject: '计算机基础',
  classIds: [cls.id],
  startAt: new Date(now - 40 * 60_000).toISOString(),
  durationMin: 90,
  lateEntryLimitEnabled: true,
  lateEntryLimitMin: 60,
  authConfirmed: true,
  accessCode: 'A8K3M9',
  force: true,
  policy: { autoSubmit: false, switchThreshold: 3, diffThreshold: 0.2, adminSampleRatio: 0.1 },
});
await q("DELETE FROM exam_rosters WHERE exam_id = $1 AND ticket_no <> '2024103009'", [res.examId]);
fixtures.examId = res.examId;
writeFileSync(path, JSON.stringify(fixtures, null, 2));
console.log('new exam', res.examId);
await closePool();
