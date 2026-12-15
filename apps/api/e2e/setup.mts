/**
 * E2E 夹具：创建独立班级、1 名虚构考生与一份 2 题试卷（1 客观 + 1 主观）。
 * 不发布考试，发布动作由 Playwright 在教师端完成。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { insert, one, q, tx, uuidv7, closePool } from '../src/db.js';

const suffix = String(Date.now()).slice(-6);
const base = await one<any>("SELECT id AS school_id FROM schools ORDER BY created_at LIMIT 1");
if (!base) throw new Error('数据库没有学校，请先 pnpm db:seed');
const schoolId = base.school_id;
const teacher = await one<any>("SELECT * FROM users WHERE school_id = $1 AND login_name = 'teacher01'", [schoolId]);
if (!teacher) throw new Error('缺少 teacher01');
const grade = await one<any>('SELECT id FROM grades WHERE school_id = $1 ORDER BY created_at LIMIT 1', [schoolId]);
if (!grade) throw new Error('缺少年级');

const classId = uuidv7();
const className = `E2E验收班-${suffix}`;
const studentName = `E2E考生${suffix}`;
const ticket = `E2E${suffix}`;
const studentId = uuidv7();
await insert('classes', {
  id: classId,
  school_id: schoolId,
  grade_id: grade.id,
  name: className,
  code: `E2E${suffix}`,
});
await insert('class_teachers', {
  id: uuidv7(),
  class_id: classId,
  teacher_id: teacher.id,
  granted_by: teacher.id,
});
await insert('users', {
  id: studentId,
  school_id: schoolId,
  role: 'student',
  name: studentName,
  ticket_no: ticket,
  name_normalized: studentName,
  class_id: classId,
  status: 'active',
});

const paperId = uuidv7();
const versionId = uuidv7();
const paperTitle = `E2E阅卷试卷-${suffix}`;
const q1 = uuidv7();
const q2 = uuidv7();
const rubricRows = [
  { id: uuidv7(), description: '说明栈是后进先出（LIFO）', score: 7.5 },
  { id: uuidv7(), description: '说明队列是先进先出（FIFO）', score: 7.5 },
];
const snapshot = [
  {
    no: 1,
    type: 'single',
    stem: '二分查找的平均时间复杂度是？',
    options: [
      { key: 'A', text: 'O(1)' },
      { key: 'B', text: 'O(log n)' },
      { key: 'C', text: 'O(n)' },
      { key: 'D', text: 'O(n²)' },
    ],
    answer: 'B',
    score: 5,
  },
  {
    no: 2,
    type: 'analysis',
    stem: '简述栈与队列在数据进出规则上的区别。',
    options: [],
    answer: '栈后进先出，队列先进先出。',
    score: 15,
    rubrics: rubricRows,
  },
];
const contentHash = `sha256:${createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')}`;

await tx(async (client) => {
  await insert('papers', {
    id: paperId,
    school_id: schoolId,
    owner_id: teacher.id,
    title: paperTitle,
    subject: '计算机基础',
    full_score: 20,
    status: 'ready',
    draft: JSON.stringify({ questions: [] }),
    current_version_id: versionId,
    version: 1,
  }, client);
  await insert('paper_versions', {
    id: versionId,
    paper_id: paperId,
    version_no: 1,
    status: 'ready',
    full_score: 20,
    question_count: 2,
    content_hash: contentHash,
    created_by: teacher.id,
  }, client);
  await insert('questions', {
    id: q1,
    paper_version_id: versionId,
    no: 1,
    type: 'single',
    stem: snapshot[0].stem,
    options: JSON.stringify(snapshot[0].options),
    answer: JSON.stringify('B'),
    score: 5,
    scoring_mode: 'auto',
    fill_config: JSON.stringify({}),
    meta: JSON.stringify({}),
  }, client);
  await insert('questions', {
    id: q2,
    paper_version_id: versionId,
    no: 2,
    type: 'analysis',
    stem: snapshot[1].stem,
    options: JSON.stringify([]),
    answer: JSON.stringify(snapshot[1].answer),
    score: 15,
    scoring_mode: 'manual',
    allow_partial: true,
    fill_config: JSON.stringify({}),
    meta: JSON.stringify({}),
  }, client);
  for (let i = 0; i < rubricRows.length; i += 1) {
    await insert('rubrics', {
      id: rubricRows[i].id,
      question_id: q2,
      seq: i + 1,
      description: rubricRows[i].description,
      score: rubricRows[i].score,
    }, client);
  }
});

const fixtures = {
  schoolId,
  classId,
  className,
  paperId,
  versionId,
  paperTitle,
  student: { id: studentId, name: studentName, ticket },
  teacher: { loginName: 'teacher01', password: 'Exam@2026' },
  admin: { loginName: 'admin', password: 'Exam@2026' },
};
mkdirSync('/tmp/exam-e2e', { recursive: true });
writeFileSync('/tmp/exam-e2e/fixtures.json', JSON.stringify(fixtures, null, 2));
console.log(JSON.stringify({ paperTitle, className, ticket }));
await closePool();
