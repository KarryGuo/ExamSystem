/**
 * 演示数据（全部虚构，不含真实考生信息）
 * 执行：pnpm --filter @exam/api db:seed
 */
import { one, q, insert, uuidv7, closePool, pool, Row } from './db.js';
import { runMigrations } from './scripts/migrate.js';
import { hashPassword } from './password.js';
import { enablePaper } from './services/paper.js';
import { publishExam } from './services/exam.js';
import { getRubricsForQuestions, recomputeAttemptTotals, contentHash } from './services/common.js';
import { submitAttempt } from './services/attempt.js';
import { confirmScore, runAiGradingTask } from './services/grading.js';
import { runPendingJobs } from './jobs.js';
import { seedDefaultRetention } from './services/admin.js';
import { scoreQuestion } from '@exam/shared';
import { randomBytes } from 'node:crypto';

const SCHOOL_NAME = '临川第一中学（虚构）';

interface StudentSeed {
  name: string;
  ticket: string;
  cls: 'c1' | 'c2';
}

const STUDENTS: StudentSeed[] = [
  { name: '陈知远', ticket: '2024103001', cls: 'c1' },
  { name: '林一舟', ticket: '2024103002', cls: 'c1' },
  { name: '沈书言', ticket: '2024103003', cls: 'c1' },
  { name: '顾行舟', ticket: '2024103004', cls: 'c1' },
  { name: '苏念', ticket: '2024103005', cls: 'c1' },
  { name: '周砚', ticket: '2024103006', cls: 'c1' },
  { name: '江照', ticket: '2024103007', cls: 'c1' },
  { name: '温以宁', ticket: '2024103008', cls: 'c1' },
  { name: '许青禾', ticket: '2024103009', cls: 'c1' },
  { name: '陆听澜', ticket: '2024103010', cls: 'c1' },
  { name: '唐予安', ticket: '2024103011', cls: 'c1' },
  { name: '方既明', ticket: '2024103012', cls: 'c1' },
  { name: '白露', ticket: '2024105001', cls: 'c2' },
  { name: '程亦舟', ticket: '2024105002', cls: 'c2' },
  { name: '段清和', ticket: '2024105003', cls: 'c2' },
  { name: '韩知微', ticket: '2024105004', cls: 'c2' },
  { name: '何晏', ticket: '2024105005', cls: 'c2' },
  { name: '简宁', ticket: '2024105006', cls: 'c2' },
  { name: '姜屿', ticket: '2024105007', cls: 'c2' },
  { name: '黎晚', ticket: '2024105008', cls: 'c2' },
];

function draftQuestion(opts: {
  no: number;
  type: string;
  stem: string;
  options?: Array<{ key: string; text: string }>;
  answer: unknown;
  score: number;
  analysis?: string;
  rubrics?: Array<{ description: string; score: number }>;
  fillConfig?: Record<string, unknown>;
}) {
  return {
    tempId: `q_${opts.no}`,
    no: opts.no,
    type: opts.type,
    stem: opts.stem,
    options: opts.options ?? [],
    answer: opts.answer,
    analysis: opts.analysis ?? '',
    score: opts.score,
    allowPartial: false,
    fillConfig: opts.fillConfig ?? {},
    rubrics: opts.rubrics ?? [],
  };
}

const DS_QUESTIONS = [
  draftQuestion({
    no: 1,
    type: 'single',
    stem: '对长度为 n 的有序顺序表进行二分查找，时间复杂度为：',
    options: [
      { key: 'A', text: 'O(1)' },
      { key: 'B', text: 'O(log₂n)' },
      { key: 'C', text: 'O(n)' },
      { key: 'D', text: 'O(n log₂n)' },
    ],
    answer: 'B',
    score: 5,
    analysis: '每次折半，最多比较 ⌈log₂(n+1)⌉ 次，因此为 O(log₂n)。',
  }),
  draftQuestion({
    no: 2,
    type: 'single',
    stem: '栈这种数据结构的基本特点是：',
    options: [
      { key: 'A', text: '先进先出' },
      { key: 'B', text: '随机存取' },
      { key: 'C', text: '后进先出' },
      { key: 'D', text: '按优先级出栈' },
    ],
    answer: 'C',
    score: 5,
    analysis: '栈只能在栈顶插入和删除，遵循后进先出（LIFO）。',
  }),
  draftQuestion({
    no: 3,
    type: 'multiple',
    stem: '下列排序算法中，属于稳定排序的有：',
    options: [
      { key: 'A', text: '冒泡排序' },
      { key: 'B', text: '直接插入排序' },
      { key: 'C', text: '快速排序' },
      { key: 'D', text: '归并排序' },
    ],
    answer: ['A', 'B', 'D'],
    score: 10,
    analysis: '冒泡、插入、归并均为稳定排序；快速排序在交换过程中可能改变相等元素相对次序。',
  }),
  draftQuestion({
    no: 4,
    type: 'judge',
    stem: '完全二叉树的叶子结点只可能出现在最后两层。',
    answer: 'T',
    score: 5,
    analysis: '完全二叉树除最后一层外每层都满，最后一层结点靠左连续排列，因此叶子只在最后两层。',
  }),
  draftQuestion({
    no: 5,
    type: 'fill',
    stem: '填空题（每空 5 分）：（1）队列的特点是____；（2）深度为 5 的满二叉树共有____个结点；（3）常用的哈希冲突解决方法有____。',
    answer: ['先进先出|FIFO', '31', '链地址法|开放定址法|开放寻址法'],
    score: 15,
    analysis: '（2）满二叉树结点数 2⁵−1=31；（3）链地址法与开放定址法均为常用方法。',
    fillConfig: { ignoreCase: true },
  }),
  draftQuestion({
    no: 6,
    type: 'analysis',
    stem: '分析快速排序在什么情况下退化为最坏时间复杂度，并说明至少一种改进方法。',
    answer: '当每次划分极不均衡时退化为 O(n²)，例如序列已有序或逆序且固定取首元素为枢轴；可通过随机化枢轴或三数取中改进。',
    score: 20,
    analysis: '采分点：最坏复杂度、触发条件、划分退化过程、改进方法。',
    rubrics: [
      { description: '指出最坏时间复杂度为 O(n²)', score: 5 },
      { description: '说明已有序或逆序等极端划分场景', score: 5 },
      { description: '说明每次划分只减少一个元素导致递归深度为 n', score: 5 },
      { description: '给出随机化枢轴或三数取中等改进方法', score: 5 },
    ],
  }),
  draftQuestion({
    no: 7,
    type: 'comprehensive',
    stem: '某校需要管理学生成绩，请设计一种合适的存储结构，并说明按学号查找、插入、删除的平均复杂度与适用场景。',
    answer: '可采用哈希表 + 有序索引：哈希表按学号 O(1) 平均查找，插入删除 O(1)；若需按成绩排序输出，可维护平衡树或跳表索引，复杂度 O(log n)。',
    score: 25,
    analysis: '采分点覆盖结构选择、查找复杂度、插入删除复杂度、排序需求与取舍。',
    rubrics: [
      { description: '给出合理的存储结构（哈希表/平衡树/组合结构）', score: 5 },
      { description: '说明按学号查找的平均复杂度', score: 5 },
      { description: '说明插入与删除的复杂度', score: 5 },
      { description: '考虑按成绩排序或范围查询需求', score: 5 },
      { description: '说明结构取舍与适用场景', score: 5 },
    ],
  }),
  draftQuestion({
    no: 8,
    type: 'program',
    stem: '写出判断一棵二叉树是否为二叉搜索树的函数思路或伪代码，并说明时间复杂度。',
    answer: '利用中序遍历有序性：中序遍历二叉树，若序列严格递增则为二叉搜索树；时间复杂度 O(n)，空间 O(h)。',
    score: 15,
    analysis: '采分点：中序有序判定、实现方式、边界处理。',
    rubrics: [
      { description: '指出中序遍历序列有序是充要条件', score: 5 },
      { description: '给出递归或显式栈的实现思路', score: 5 },
      { description: '处理空树与重复值等边界情况', score: 5 },
    ],
  }),
];

const LA_QUESTIONS = [
  draftQuestion({
    no: 1,
    type: 'single',
    stem: '设 A 为 3×4 矩阵，B 为 4×2 矩阵，则乘积 AB 的维度是：',
    options: [
      { key: 'A', text: '4×4' },
      { key: 'B', text: '3×2' },
      { key: 'C', text: '2×3' },
      { key: 'D', text: '不能相乘' },
    ],
    answer: 'B',
    score: 10,
    analysis: 'A 的列数等于 B 的行数时可乘，结果维度为 3×2。',
  }),
  draftQuestion({
    no: 2,
    type: 'judge',
    stem: '单位矩阵的主对角线元素全为 1，其余元素全为 0。',
    answer: 'T',
    score: 10,
    analysis: '单位矩阵定义为对角元为 1、非对角元为 0 的方阵。',
  }),
  draftQuestion({
    no: 3,
    type: 'fill',
    stem: '填空题（每空 7.5 分）：（1）二阶行列式 |2 0; 0 3| 的值为____；（2）向量 (1,2) 的模为____。',
    answer: ['6', '√5|2.236|2.2360'],
    score: 15,
    analysis: 'det = 2×3−0×0=6；模为 √(1²+2²)=√5≈2.236。',
    fillConfig: { ignoreCase: true },
  }),
  draftQuestion({
    no: 4,
    type: 'analysis',
    stem: '说明线性方程组 Ax=b 无解的条件，并给出一个具体例子。',
    answer: '当系数矩阵的秩小于增广矩阵的秩，即 r(A)<r(A|b) 时无解。例如 x+y=1 与 x+y=2 联立，两直线平行。',
    score: 15,
    analysis: '采分点：秩关系、增广矩阵、具体例子。',
    rubrics: [
      { description: '指出 r(A) < r(A|b)', score: 5 },
      { description: '说明增广矩阵秩更大的含义', score: 5 },
      { description: '给出一个无解的具体方程组例子', score: 5 },
    ],
  }),
];

async function createPaper(opts: {
  schoolId: string;
  ownerId: string;
  title: string;
  subject: string;
  fullScore: number;
  questions: ReturnType<typeof draftQuestion>[];
}) {
  const paperId = uuidv7();
  await insert('papers', {
    id: paperId,
    school_id: opts.schoolId,
    owner_id: opts.ownerId,
    title: opts.title,
    subject: opts.subject,
    full_score: opts.fullScore,
    status: 'draft',
    draft: JSON.stringify({ questions: opts.questions }),
    version: 1,
  });
  const enabled = await enablePaper({
    paperId,
    actorId: opts.ownerId,
    actorRole: 'teacher',
    ip: '127.0.0.1',
    requestId: 'seed',
  });
  return { paperId, versionId: enabled.versionId, contentHash: enabled.contentHash };
}

async function main() {
  await runMigrations();
  const existing = await one('SELECT id FROM schools WHERE code = $1', ['LCH1']);
  if (existing) {
    console.log('演示数据已存在。如需重建，请先执行：pnpm --filter @exam/api db:reset');
    await closePool();
    return;
  }

  const now = new Date();
  const schoolId = uuidv7();
  await insert('schools', {
    id: schoolId,
    name: SCHOOL_NAME,
    code: 'LCH1',
    settings: JSON.stringify({ timezone: 'Asia/Shanghai' }),
  });
  await seedDefaultRetention(schoolId);

  const gradeId = uuidv7();
  await insert('grades', { id: gradeId, school_id: schoolId, name: '高二年级', sort_no: 1 });
  const c1 = uuidv7();
  const c2 = uuidv7();
  await insert('classes', { id: c1, school_id: schoolId, grade_id: gradeId, name: '高二(3)班', code: 'G2C3' });
  await insert('classes', { id: c2, school_id: schoolId, grade_id: gradeId, name: '高二(5)班', code: 'G2C5' });

  const teacher1 = uuidv7();
  const teacher2 = uuidv7();
  const adminId = uuidv7();
  const pwd = hashPassword('Exam@2026');
  await insert('users', {
    id: teacher1,
    school_id: schoolId,
    role: 'teacher',
    name: '周明远',
    login_name: 'teacher01',
    password_hash: pwd,
    status: 'active',
  });
  await insert('users', {
    id: teacher2,
    school_id: schoolId,
    role: 'teacher',
    name: '苏婉',
    login_name: 'teacher02',
    password_hash: pwd,
    status: 'active',
  });
  await insert('users', {
    id: adminId,
    school_id: schoolId,
    role: 'school_admin',
    name: '郑之衡',
    login_name: 'admin',
    password_hash: pwd,
    status: 'active',
  });
  await insert('class_teachers', { id: uuidv7(), class_id: c1, teacher_id: teacher1, granted_by: adminId });
  await insert('class_teachers', { id: uuidv7(), class_id: c2, teacher_id: teacher1, granted_by: adminId });
  await insert('class_teachers', { id: uuidv7(), class_id: c2, teacher_id: teacher2, granted_by: adminId });

  const studentIds = new Map<string, string>();
  for (const s of STUDENTS) {
    const id = uuidv7();
    studentIds.set(s.ticket, id);
    await insert('users', {
      id,
      school_id: schoolId,
      role: 'student',
      name: s.name,
      ticket_no: s.ticket,
      name_normalized: s.name,
      class_id: s.cls === 'c1' ? c1 : c2,
      status: 'active',
    });
  }

  const dsPaper = await createPaper({
    schoolId,
    ownerId: teacher1,
    title: '数据结构 · 期末考试',
    subject: '数据结构',
    fullScore: 100,
    questions: DS_QUESTIONS,
  });
  const laPaper = await createPaper({
    schoolId,
    ownerId: teacher1,
    title: '线性代数 · 单元测验',
    subject: '线性代数',
    fullScore: 50,
    questions: LA_QUESTIONS,
  });

  // 考试 A：进行中（已开考 20 分钟，默认 15 分钟迟到限制，90 分钟）
  const startA = new Date(now.getTime() - 20 * 60_000);
  const examA = await publishExam({
    schoolId,
    actorId: teacher1,
    actorRole: 'teacher',
    paperVersionId: dsPaper.versionId,
    title: '数据结构 · 期末考试',
    subject: '数据结构',
    classIds: [c1],
    startAt: startA.toISOString(),
    durationMin: 90,
    lateEntryLimitEnabled: true,
    lateEntryLimitMin: 15,
    resultVisibility: { showQuestionScores: false, showCorrectAnswers: false, showAnalysis: false },
    authConfirmed: true,
    accessCode: 'K7M2QP',
    policy: { autoSubmit: false, switchThreshold: 3, diffThreshold: 0.2, adminSampleRatio: 0.1 },
    ip: '127.0.0.1',
    requestId: 'seed',
  });

  // 考试 B：已结束且成绩已发布（用于成绩页与成绩分析演示）
  const startB = new Date(now.getTime() - 3 * 24 * 3600_000);
  const examB = await publishExam({
    schoolId,
    actorId: teacher1,
    actorRole: 'teacher',
    paperVersionId: laPaper.versionId,
    title: '线性代数 · 单元测验',
    subject: '线性代数',
    classIds: [c2],
    startAt: startB.toISOString(),
    durationMin: 30,
    lateEntryLimitEnabled: true,
    lateEntryLimitMin: 15,
    resultVisibility: { showQuestionScores: true, showCorrectAnswers: true, showAnalysis: true },
    authConfirmed: true,
    accessCode: 'M4QX7B',
    policy: { autoSubmit: false, switchThreshold: 3, diffThreshold: 0.2, adminSampleRatio: 0.1 },
    ip: '127.0.0.1',
    requestId: 'seed',
  });

  // ---- 考试 A：一份进行中的答卷（断线恢复演示）----
  const dsQuestions = await q('SELECT * FROM questions WHERE paper_version_id = $1 ORDER BY no', [dsPaper.versionId]);
  const chenTicket = '2024103001';
  const rosterChen = await one<{ id: string }>('SELECT id FROM exam_rosters WHERE exam_id = $1 AND student_id = $2', [
    examA.examId,
    studentIds.get(chenTicket),
  ]);
  const startedChen = new Date(now.getTime() - 12 * 60_000);
  const attemptChen = await insert<{ id: string }>('attempts', {
    id: uuidv7(),
    exam_id: examA.examId,
    roster_id: rosterChen!.id,
    student_id: studentIds.get(chenTicket),
    paper_version_id: dsPaper.versionId,
    status: 'in_progress',
    started_at: startedChen,
    deadline_at: new Date(Math.min(startedChen.getTime() + 90 * 60_000, new Date(examA.exam.endAt).getTime())),
    revision: 3,
    grade_status: 'not_started',
    device_label: 'Chrome · macOS（演示设备）',
    ip: '127.0.0.1',
    last_saved_at: new Date(now.getTime() - 45_000),
  });
  await insert('answers', {
    id: uuidv7(),
    attempt_id: attemptChen.id,
    question_id: dsQuestions[0].id,
    value: JSON.stringify('B'),
    revision: 1,
    client_seq: 1,
    client_updated_at: new Date(now.getTime() - 8 * 60_000),
    client_mutation_id: 'seed-chen-q1',
    flagged: false,
  });
  await insert('answers', {
    id: uuidv7(),
    attempt_id: attemptChen.id,
    question_id: dsQuestions[1].id,
    value: JSON.stringify('C'),
    revision: 2,
    client_seq: 2,
    client_updated_at: new Date(now.getTime() - 6 * 60_000),
    client_mutation_id: 'seed-chen-q2',
    flagged: true,
  });
  await insert('answers', {
    id: uuidv7(),
    attempt_id: attemptChen.id,
    question_id: dsQuestions[5].id,
    value: JSON.stringify('快速排序在序列已经有序且固定取第一个元素作为枢轴时，每次划分只能减少一个元素，递归深度达到 n，时间复杂度退化为 O(n²)。可以采用随机化枢轴或三数取中的方法改进。'),
    revision: 3,
    client_seq: 3,
    client_updated_at: new Date(now.getTime() - 45_000),
    client_mutation_id: 'seed-chen-q6',
    flagged: false,
  });

  // ---- 考试 A：两份已交卷答卷，AI 建议分 + 一处差异待复核 ----
  const submittedTickets = ['2024103002', '2024103005'];
  const subjectiveText: Record<number, string> = {
    6: '快速排序最坏时间复杂度为 O(n²)。当序列已有序或逆序，且固定选择第一个元素作为枢轴时，每次划分极不均衡，只减少一个元素，递归深度为 n。可通过随机化枢轴或三数取中改进。',
    7: '可以采用哈希表加平衡树索引的组合结构。按学号查找时哈希表平均 O(1)，插入和删除平均 O(1)；若需要按成绩排序输出，可用平衡树维护索引，查找 O(log n)。该结构适合成绩查询频繁、需要排序输出的场景。',
    8: '对二叉树做中序遍历，若得到的序列严格递增，则是二叉搜索树。可以用递归或显式栈实现，空树视为合法。时间复杂度 O(n)，空间复杂度 O(h)。',
  };

  for (const ticket of submittedTickets) {
    const roster = await one<{ id: string }>('SELECT id FROM exam_rosters WHERE exam_id = $1 AND student_id = $2', [
      examA.examId,
      studentIds.get(ticket),
    ]);
    const started = new Date(now.getTime() - 40 * 60_000);
    const attempt = await insert<{ id: string }>('attempts', {
      id: uuidv7(),
      exam_id: examA.examId,
      roster_id: roster!.id,
      student_id: studentIds.get(ticket),
      paper_version_id: dsPaper.versionId,
      status: 'in_progress',
      started_at: started,
      deadline_at: new Date(started.getTime() + 90 * 60_000),
      revision: 8,
      grade_status: 'not_started',
      device_label: 'Chrome · Windows（演示设备）',
      ip: '127.0.0.1',
      last_saved_at: new Date(now.getTime() - 30 * 60_000),
    });
    const answers: Array<{ question: any; value: unknown }> = [];
    for (const [idx, qq] of dsQuestions.entries()) {
      let value: unknown;
      if (qq.type === 'single') value = idx === 0 ? 'B' : idx === 1 ? 'C' : 'A';
      else if (qq.type === 'multiple') value = ['A', 'B'];
      else if (qq.type === 'judge') value = 'T';
      else if (qq.type === 'fill') value = ['先进先出', '31', '链地址法'];
      else value = subjectiveText[qq.no] ?? '';
      await insert('answers', {
        id: uuidv7(),
        attempt_id: attempt.id,
        question_id: qq.id,
        value: JSON.stringify(value),
        revision: idx + 1,
        client_seq: idx + 1,
        client_updated_at: new Date(now.getTime() - (30 - idx) * 60_000),
        client_mutation_id: `seed-${ticket}-${qq.no}`,
        flagged: false,
      });
      answers.push({ question: qq, value });
    }
    await submitAttempt({ attemptId: attempt.id, submitType: 'manual', clientSubmissionId: `seed-${ticket}` });
    await runPendingJobs(10);
  }

  // 预确认：林一舟全部按 AI 建议分确认；苏念留一题差异待复核
  const tasks = await q<Row>(
    `SELECT t.*, r.name FROM grading_tasks t
       JOIN attempts a ON a.id = t.attempt_id
       JOIN exam_rosters r ON r.id = a.roster_id
      WHERE t.exam_id = $1 ORDER BY r.ticket_no, t.created_at`,
    [examA.examId],
  );
  for (const task of tasks) {
    const scoreRow = await one<{ ai_suggested_score: number | null; max_score: number }>(
      'SELECT ai_suggested_score, max_score FROM question_scores WHERE attempt_id = $1 AND question_id = $2',
      [task.attempt_id, task.question_id],
    );
    if (!scoreRow || scoreRow.ai_suggested_score === null) continue;
    const isSu = task.name === '苏念';
    const isFirstSubjective = isSu && task.question_id === dsQuestions[5].id;
    const score = isFirstSubjective
      ? Math.max(0, Number(scoreRow.ai_suggested_score) - 8)
      : Number(scoreRow.ai_suggested_score);
    await confirmScore({
      taskId: task.id,
      score,
      comment: isFirstSubjective ? '与 AI 建议分差异较大，进入差异复核队列' : '按 AI 建议分确认',
      actorId: teacher1,
      actorRole: 'teacher',
      ip: '127.0.0.1',
      requestId: 'seed',
    });
  }

  // ---- 考试 B：6 份已评分并发布的答卷；另留 1 名迟到未入场 + 1 名缺考，用于补考演示 ----
  await q(
    "UPDATE exam_rosters SET status = 'late_absent', late_absent_at = $2 WHERE exam_id = $1 AND ticket_no = '2024105007'",
    [examB.examId, new Date(startB.getTime() + 20 * 60_000)],
  );
  const laQuestions = await q('SELECT * FROM questions WHERE paper_version_id = $1 ORDER BY no', [laPaper.versionId]);
  const laRubrics = await getRubricsForQuestions(laQuestions.map((x) => x.id));
  const laStudents = STUDENTS.filter((s) => s.cls === 'c2').slice(0, 6);
  const scoreRates = [0.92, 0.85, 0.78, 0.68, 0.58, 0.95];
  for (const [i, s] of laStudents.entries()) {
    const roster = await one<{ id: string }>('SELECT id FROM exam_rosters WHERE exam_id = $1 AND student_id = $2', [
      examB.examId,
      studentIds.get(s.ticket),
    ]);
    const started = new Date(startB.getTime() + 3 * 60_000);
    const submitted = new Date(startB.getTime() + 26 * 60_000);
    const attempt = await insert<{ id: string }>('attempts', {
      id: uuidv7(),
      exam_id: examB.examId,
      roster_id: roster!.id,
      student_id: studentIds.get(s.ticket),
      paper_version_id: laPaper.versionId,
      status: 'submitted',
      started_at: started,
      deadline_at: new Date(started.getTime() + 30 * 60_000),
      submitted_at: submitted,
      submit_type: 'manual',
      revision: 12,
      switch_count: i % 3,
      grade_status: 'published',
      last_saved_at: submitted,
      device_label: 'Chrome · Windows（演示设备）',
      ip: '127.0.0.1',
      published_at: submitted,
    });
    const snapshotQuestions: any[] = [];
    let objectiveTotal = 0;
    let subjectiveTotal = 0;
    for (const qq of laQuestions) {
      let value: unknown;
      let finalScore = 0;
      if (qq.type === 'single') {
        value = i === 2 ? 'A' : 'B';
        const scored = scoreQuestion({ type: 'single', score: Number(qq.score), answer: qq.answer }, value);
        finalScore = scored?.score ?? 0;
        objectiveTotal += finalScore;
      } else if (qq.type === 'judge') {
        value = i === 4 ? 'F' : 'T';
        const scored = scoreQuestion({ type: 'judge', score: Number(qq.score), answer: qq.answer }, value);
        finalScore = scored?.score ?? 0;
        objectiveTotal += finalScore;
      } else if (qq.type === 'fill') {
        value = i === 1 ? ['6', '2.2'] : ['6', '√5'];
        const scored = scoreQuestion(
          { type: 'fill', score: Number(qq.score), answer: qq.answer, fillConfig: qq.fill_config },
          value,
        );
        finalScore = scored?.score ?? 0;
        objectiveTotal += finalScore;
      } else {
        const rubrics = laRubrics.get(qq.id) ?? [];
        value =
          i === 3
            ? '当方程组的系数矩阵秩小于增广矩阵秩时无解。'
            : '当 r(A)<r(A|b) 时无解。例如 x+y=1 与 x+y=2，两直线平行没有交点。';
        const hitCount = i === 3 ? 1 : i === 4 ? 2 : 3;
        finalScore = rubrics.slice(0, hitCount).reduce((acc, r) => acc + Number(r.score), 0);
        subjectiveTotal += finalScore;
        await insert('question_scores', {
          id: uuidv7(),
          attempt_id: attempt.id,
          question_id: qq.id,
          max_score: qq.score,
          objective_score: null,
          ai_suggested_score: finalScore,
          ai_confidence: 0.82,
          ai_hit_rubric_ids: JSON.stringify(rubrics.slice(0, hitCount).map((r) => r.id)),
          teacher_score: finalScore,
          final_score: finalScore,
          confirmed_by: teacher1,
          confirmed_at: submitted,
          diff_flag: false,
          diff_review_status: 'none',
        });
        await insert('grading_tasks', {
          id: uuidv7(),
          exam_id: examB.examId,
          attempt_id: attempt.id,
          question_id: qq.id,
          status: 'final',
          ai_status: 'succeeded',
          assignee_id: teacher1,
        });
        await insert('answers', {
          id: uuidv7(),
          attempt_id: attempt.id,
          question_id: qq.id,
          value: JSON.stringify(value),
          revision: 12,
          client_seq: 12,
          client_updated_at: submitted,
          client_mutation_id: `seed-b-${s.ticket}-${qq.no}`,
          flagged: false,
        });
        snapshotQuestions.push({ questionId: qq.id, no: qq.no, type: qq.type, value, flagged: false });
        continue;
      }
      await insert('question_scores', {
        id: uuidv7(),
        attempt_id: attempt.id,
        question_id: qq.id,
        max_score: qq.score,
        objective_score: finalScore,
        final_score: finalScore,
        confirmed_at: submitted,
      });
      await insert('grading_tasks', {
        id: uuidv7(),
        exam_id: examB.examId,
        attempt_id: attempt.id,
        question_id: qq.id,
        status: 'final',
        ai_status: 'skipped',
        assignee_id: teacher1,
      });
      await insert('answers', {
        id: uuidv7(),
        attempt_id: attempt.id,
        question_id: qq.id,
        value: JSON.stringify(value),
        revision: 12,
        client_seq: 12,
        client_updated_at: submitted,
        client_mutation_id: `seed-b-${s.ticket}-${qq.no}`,
        flagged: false,
      });
      snapshotQuestions.push({ questionId: qq.id, no: qq.no, type: qq.type, value, flagged: false });
    }
    const snapshot = { examId: examB.examId, paperVersionId: laPaper.versionId, submittedAt: submitted.toISOString(), questions: snapshotQuestions };
    await insert('submissions', {
      id: uuidv7(),
      attempt_id: attempt.id,
      exam_id: examB.examId,
      student_id: studentIds.get(s.ticket),
      client_submission_id: `seed-b-${s.ticket}`,
      submit_type: 'manual',
      submitted_at: submitted,
      answers_snapshot: JSON.stringify(snapshot),
      content_hash: contentHash(snapshot),
      ip: '127.0.0.1',
    });
    const total = Math.round((objectiveTotal + subjectiveTotal) * 100) / 100;
    await pool.query('UPDATE attempts SET total_score=$2, objective_score=$3, subjective_score=$4 WHERE id=$1', [
      attempt.id,
      total,
      Math.round(objectiveTotal * 100) / 100,
      Math.round(subjectiveTotal * 100) / 100,
    ]);
    await insert('exam_results', {
      id: uuidv7(),
      exam_id: examB.examId,
      attempt_id: attempt.id,
      student_id: studentIds.get(s.ticket),
      total_score: total,
      objective_score: Math.round(objectiveTotal * 100) / 100,
      subjective_score: Math.round(subjectiveTotal * 100) / 100,
      status: 'published',
      version: 1,
      published_at: submitted,
      published_by: teacher1,
    });
    if (i % 2 === 0) {
      await insert('behavior_events', {
        id: uuidv7(),
        exam_id: examB.examId,
        attempt_id: attempt.id,
        student_id: studentIds.get(s.ticket),
        type: 'page_hidden',
        client_event_id: `seed-event-${s.ticket}`,
        started_at: new Date(started.getTime() + 10 * 60_000),
        ended_at: new Date(started.getTime() + 10 * 60_000 + 8_000),
        duration_ms: 8000,
        ip: '127.0.0.1',
      });
      await insert('attempt_behavior_counters', {
        attempt_id: attempt.id,
        hidden_count: 1,
        last_event_at: new Date(started.getTime() + 10 * 60_000),
      });
      await pool.query('UPDATE attempts SET switch_count = 1 WHERE id = $1', [attempt.id]);
    }
    await recomputeAttemptTotals(pool as any, attempt.id);
  }

  // 公告与权重配置（演示）
  await insert('system_configs', {
    id: uuidv7(),
    school_id: schoolId,
    key: 'notice_home',
    value: JSON.stringify({ text: '本系统仅用于考试流程管理；演示数据均为虚构，请勿录入真实考生信息。' }),
    updated_by: adminId,
  });
  await insert('system_configs', {
    id: uuidv7(),
    school_id: schoolId,
    key: 'password_policy',
    value: JSON.stringify({ minLength: 8, requireChangeOnReset: true }),
    updated_by: adminId,
  });

  console.log('演示数据已生成');
  console.log('--- 考试 A（进行中）---');
  console.log(`考试ID: ${examA.examId}`);
  console.log('口令: K7M2QP  | 学生: 陈知远 2024103001（已有作答现场） / 周砚 2024103006（新考生）');
  console.log('--- 考试 B（已发布成绩）---');
  console.log(`考试ID: ${examB.examId}`);
  console.log('口令: M4QX7B  | 学生: 白露 2024105001');
  console.log('--- 教职工 ---');
  console.log('教师: teacher01 / Exam@2026   管理: admin / Exam@2026');
  await closePool();
}

main().catch(async (err) => {
  console.error('种子数据生成失败', err);
  await closePool();
  process.exit(1);
});
