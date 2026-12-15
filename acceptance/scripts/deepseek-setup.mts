/**
 * 真实 DeepSeek 阅卷样卷：5 道主观题、采分点明确、全部虚构。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { insert, one, q, tx, uuidv7, closePool } from '/workspace/exam-system/apps/api/src/db.js';
import { publishExam } from '/workspace/exam-system/apps/api/src/services/exam.js';

const base = await one<any>("SELECT school_id FROM exams WHERE title LIKE '验收-%' ORDER BY created_at DESC LIMIT 1");
if (!base) throw new Error('缺少基础场次');
const SCHOOL = base.school_id;
const teacher = await one<any>("SELECT * FROM users WHERE school_id = $1 AND login_name = 'teacher01'", [SCHOOL]);
const cls = await one<any>("SELECT * FROM classes WHERE school_id = $1 AND name = '高二(3)班'", [SCHOOL]);
if (!teacher || !cls) throw new Error('缺少教师或班级');

const QUESTIONS = [
  {
    stem: '简述栈与队列在数据进出规则上的主要区别，并分别给出一种典型应用场景。',
    answer: '栈是后进先出（LIFO），典型应用如函数调用栈；队列是先进先出（FIFO），典型应用如任务排队。',
    rubrics: [
      { description: '说明栈是后进先出（LIFO）', score: 5 },
      { description: '说明队列是先进先出（FIFO）', score: 5 },
    ],
  },
  {
    stem: '分析快速排序的最坏时间复杂度，并说明在什么输入下会出现该最坏情况。',
    answer: '最坏时间复杂度为 O(n²)；当序列已经有序或逆序时，每次划分极不均衡，会退化为最坏情况。',
    rubrics: [
      { description: '给出最坏时间复杂度 O(n²)', score: 5 },
      { description: '指出有序或逆序输入导致划分不均衡', score: 5 },
    ],
  },
  {
    stem: '列举两种解决哈希冲突的常用方法，并各用一句话说明其基本思想。',
    answer: '开放定址法：冲突时按某种探测序列寻找下一个空槽；链地址法：把同义词链接在同一桶的链表中。',
    rubrics: [
      { description: '说明开放定址法（探测下一个空槽）', score: 5 },
      { description: '说明链地址法（同义词链表）', score: 5 },
    ],
  },
  {
    stem: '简述死锁产生的四个必要条件，并说明缺少任一条件时为何不会发生死锁。',
    answer: '互斥、请求并保持、不可剥夺、循环等待；四个条件同时满足才可能死锁，破坏任一条件即可预防死锁。',
    rubrics: [
      { description: '列出互斥与请求并保持', score: 5 },
      { description: '列出不可剥夺与循环等待，并说明四条件需同时满足', score: 5 },
    ],
  },
  {
    stem: '说明 TCP 三次握手中第三次握手（ACK）的作用。',
    answer: '第三次握手用于确认客户端的接收与发送能力，并防止历史失效的连接请求突然到达服务器。',
    rubrics: [
      { description: '确认客户端接收/发送能力或同步序号', score: 5 },
      { description: '防止历史失效连接请求建立连接', score: 5 },
    ],
  },
];

const answers = [
  '栈遵循后进先出（LIFO），例如函数调用栈；队列遵循先进先出（FIFO），例如打印任务排队。',
  '快速排序最坏时间复杂度是 O(n²)。当输入序列已经有序或完全逆序时，每次划分只减少一个元素，划分极不均衡。',
  '一是开放定址法，发生冲突时按线性探测寻找下一个空槽；二是链地址法，把哈希到同一位置的元素组织成链表。',
  '死锁的四个必要条件是互斥、请求并保持、不可剥夺、循环等待。只有四个条件同时成立才可能死锁，破坏其中任意一个即可预防。',
  '第三次握手主要确认客户端具备接收能力，并同步序号。',
];

const paperId = uuidv7();
const versionId = uuidv7();
const questionIds: string[] = [];
const rubricRows: Array<{ id: string; questionNo: number; seq: number; description: string; score: number }> = [];
for (let i = 0; i < QUESTIONS.length; i += 1) {
  const qid = uuidv7();
  questionIds.push(qid);
  QUESTIONS[i].rubrics.forEach((r, idx) => {
    rubricRows.push({ id: uuidv7(), questionNo: i + 1, seq: idx + 1, description: r.description, score: r.score });
  });
}
const contentHash = `sha256:${createHash('sha256').update(JSON.stringify(QUESTIONS)).digest('hex')}`;

await tx(async (client) => {
  await insert(
    'papers',
    {
      id: paperId,
      school_id: SCHOOL,
      owner_id: teacher.id,
      title: '验收V8-AI阅卷样卷',
      subject: '计算机基础',
      full_score: 50,
      status: 'ready',
      draft: JSON.stringify({ questions: [] }),
      current_version_id: versionId,
      version: 1,
    },
    client,
  );
  await insert(
    'paper_versions',
    {
      id: versionId,
      paper_id: paperId,
      version_no: 1,
      status: 'ready',
      full_score: 50,
      question_count: QUESTIONS.length,
      content_hash: contentHash,
      created_by: teacher.id,
    },
    client,
  );
  for (let i = 0; i < QUESTIONS.length; i += 1) {
    await insert(
      'questions',
      {
        id: questionIds[i],
        paper_version_id: versionId,
        no: i + 1,
        type: 'analysis',
        stem: QUESTIONS[i].stem,
        options: JSON.stringify([]),
        answer: JSON.stringify(QUESTIONS[i].answer),
        score: 10,
        scoring_mode: 'manual',
        allow_partial: true,
        fill_config: JSON.stringify({}),
        meta: JSON.stringify({}),
      },
      client,
    );
    const rubrics = rubricRows.filter((r) => r.questionNo === i + 1);
    for (const r of rubrics) {
      await insert(
        'rubrics',
        {
          id: r.id,
          question_id: questionIds[i],
          seq: r.seq,
          description: r.description,
          score: r.score,
        },
        client,
      );
    }
  }
});

const now = Date.now();
const published = await publishExam({
  schoolId: SCHOOL,
  actorId: teacher.id,
  actorRole: 'teacher',
  paperVersionId: versionId,
  title: '验收V8-真实DeepSeek阅卷',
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

// 只保留一名虚构考生，便于定向验收
await q(
  `DELETE FROM exam_rosters WHERE exam_id = $1 AND ticket_no <> '2024103009'`,
  [published.examId],
);

const fixtures = {
  schoolId: SCHOOL,
  examId: published.examId,
  paperId,
  versionId,
  accessCode: 'A8K3M9',
  student: { name: '许青禾', ticket: '2024103009' },
  questions: QUESTIONS.map((qq, i) => ({
    questionId: questionIds[i],
    stem: qq.stem,
    answer: answers[i],
    rubrics: rubricRows.filter((r) => r.questionNo === i + 1),
  })),
};
mkdirSync('/tmp/acc-ai', { recursive: true });
writeFileSync('/tmp/acc-ai/fixtures.json', JSON.stringify(fixtures, null, 2));
console.log(JSON.stringify({ examId: published.examId, paperId, questionCount: QUESTIONS.length }));
await closePool();
