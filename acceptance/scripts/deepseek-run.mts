/**
 * 真实 DeepSeek 阅卷实跑：提交 5 道主观题，等待 Worker 调用真实接口，
 * 核对服务端按采分点推导建议分、留痕字段与差异复核。输出不含任何密钥。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { q, one, closePool } from '/workspace/exam-system/apps/api/src/db.js';
import { confirmScore } from '/workspace/exam-system/apps/api/src/services/grading.js';

const BASE = 'http://127.0.0.1:3000';
const fixtures = JSON.parse(readFileSync('/tmp/acc-ai/fixtures.json', 'utf8'));

function cookiesFrom(res: any) {
  const jar: Record<string, string> = {};
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return jar;
}
async function req(path: string, { method = 'GET', jar = {}, body }: any = {}) {
  const h: Record<string, string> = { Accept: 'application/json', ...(jar.exam_csrf ? { 'X-CSRF-Token': jar.exam_csrf } : {}) };
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`).join('; ');
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null), jar: { ...jar, ...cookiesFrom(res) } };
}

const adm = await req(`/api/v1/student/exams/${fixtures.examId}/admission`, {
  method: 'POST',
  body: {
    name: fixtures.student.name,
    ticketNo: fixtures.student.ticket,
    accessCode: fixtures.accessCode,
    device: { clientId: 'ai-deepseek-run', label: 'acceptance' },
  },
});
if (adm.status !== 200) throw new Error(`准入失败 ${adm.status} ${JSON.stringify(adm.json)}`);
const jar = adm.jar;
await req(`/api/v1/student/exams/${fixtures.examId}/consent`, { method: 'POST', jar, body: { accepted: true } });
const started = await req(`/api/v1/student/exams/${fixtures.examId}/attempt`, {
  method: 'POST',
  jar,
  body: { clientId: 'ai-deepseek-run', timezone: 'Asia/Shanghai', clientStartedAt: new Date().toISOString() },
});
if (started.status !== 200) throw new Error(`开考失败 ${started.status} ${JSON.stringify(started.json)}`);
const attempt = started.json.data.attempt;
const questions = started.json.data.questions as any[];
const mutations = questions.map((qq, i) => {
  const answer = fixtures.questions.find((f: any) => f.questionId === qq.id)?.answer ?? '';
  return {
    questionId: qq.id,
    value: answer,
    clientSeq: i + 1,
    clientUpdatedAt: new Date().toISOString(),
    clientMutationId: `ai-answer-${i + 1}`,
  };
});
const saved = await req(`/api/v1/student/attempts/${attempt.id}/answers`, {
  method: 'PUT',
  jar,
  body: { baseRevision: 0, mutations },
});
if (saved.status !== 200) throw new Error(`保存失败 ${saved.status} ${JSON.stringify(saved.json)}`);
const submitted = await req(`/api/v1/student/attempts/${attempt.id}/submit`, {
  method: 'POST',
  jar,
  body: { submitType: 'manual', submissionId: crypto.randomUUID() },
});
if (submitted.status !== 200) throw new Error(`交卷失败 ${submitted.status} ${JSON.stringify(submitted.json)}`);
console.log('交卷成功，等待真实 DeepSeek 阅卷…');

const deadline = Date.now() + 180_000;
let tasks: any[] = [];
while (Date.now() < deadline) {
  tasks = await q(
    `SELECT t.id, t.status, t.ai_status, t.error_code, t.question_id, qs.ai_suggested_score, qs.ai_confidence, qs.ai_hit_rubric_ids, qs.final_score
       FROM grading_tasks t JOIN question_scores qs ON qs.attempt_id = t.attempt_id AND qs.question_id = t.question_id
      WHERE t.attempt_id = $1 ORDER BY t.created_at`,
    [attempt.id],
  );
  const done = tasks.length === 5 && tasks.every((t) => !['pending', 'ai_running', 'queued'].includes(t.status));
  if (done) break;
  await new Promise((r) => setTimeout(r, 2000));
}

const invocations = await q(
  `SELECT i.*, t.question_id FROM ai_invocations i JOIN grading_tasks t ON t.id = i.grading_task_id
    WHERE t.attempt_id = $1 ORDER BY i.created_at`,
  [attempt.id],
);
const rubricRows = await q(
  `SELECT r.id, r.description, r.score, qu.no FROM rubrics r JOIN questions qu ON qu.id = r.question_id
    WHERE qu.paper_version_id = $1 ORDER BY qu.no, r.seq`,
  [fixtures.versionId],
);

const rows = fixtures.questions.map((f: any, idx: number) => {
  const task = tasks.find((t) => t.question_id === f.questionId);
  const inv = invocations.find((i) => i.question_id === f.questionId);
  const hitIds: string[] = task?.ai_hit_rubric_ids ?? [];
  const hitRubrics = rubricRows.filter((r: any) => hitIds.includes(r.id));
  const derived = hitRubrics.reduce((a: number, r: any) => a + Number(r.score), 0);
  return {
    no: idx + 1,
    stem: f.stem,
    suggestedScore: task?.ai_suggested_score === null ? null : Number(task?.ai_suggested_score),
    derivedFromHits: derived,
    suggestedEqualsDerived: task?.ai_suggested_score !== null && Math.abs(Number(task?.ai_suggested_score) - derived) < 0.001,
    hitRubricIds: hitIds,
    hitRubrics: hitRubrics.map((r: any) => `${r.description}（${Number(r.score)}分）`),
    finalScoreBeforeConfirm: task?.final_score === null ? null : Number(task?.final_score),
    taskStatus: task?.status,
    aiStatus: task?.ai_status,
    errorCode: task?.error_code,
    provider: inv?.provider ?? null,
    model: inv?.model ?? null,
    modelVersion: inv?.model_version ?? null,
    requestId: inv?.provider_request_id ?? null,
    latencyMs: inv?.latency_ms ?? null,
    tokenUsage: inv?.token_usage ?? null,
    status: inv?.status ?? null,
    flags: inv?.flags ?? null,
    promptHash: inv?.prompt_hash ?? null,
    inputDigest: inv?.input_digest ?? null,
  };
});

const allSucceeded = rows.every((r) => r.aiStatus === 'succeeded' && r.status === 'succeeded');
const allDerived = rows.every((r) => r.suggestedEqualsDerived);
const noFinalWritten = rows.every((r) => r.finalScoreBeforeConfirm === null);

// 差异复核：选第一题，教师给一个明显低于 AI 的分数，超过 20% 阈值
const first = rows[0];
const teacher = await one<any>("SELECT * FROM users WHERE school_id = $1 AND login_name = 'teacher01'", [fixtures.schoolId]);
const target = Math.max(0, Math.round((first.suggestedScore ?? 10) * 0.3));
await confirmScore({
  taskId: tasks.find((t) => t.question_id === fixtures.questions[0].questionId)!.id,
  score: target,
  hitRubricIds: [],
  comment: '验收：教师分与 AI 建议分差异超过阈值',
  actorId: teacher.id,
  actorRole: 'teacher',
  requestId: 'acc-ai-diff',
});
const diffTask = await one<any>('SELECT * FROM grading_tasks WHERE id = $1', [
  tasks.find((t) => t.question_id === fixtures.questions[0].questionId)!.id,
]);
const diffScore = await one<any>('SELECT * FROM question_scores WHERE attempt_id = $1 AND question_id = $2', [
  attempt.id,
  fixtures.questions[0].questionId,
]);

const out = {
  generatedAt: new Date().toISOString(),
  examId: fixtures.examId,
  attemptId: attempt.id,
  provider: rows[0]?.provider,
  model: rows[0]?.model,
  modelVersion: rows[0]?.modelVersion,
  allSucceeded,
  allDerived,
  noFinalWritten,
  rows,
  diffReview: {
    aiSuggestedScore: first.suggestedScore,
    teacherScore: target,
    taskStatus: diffTask.status,
    diffFlag: diffScore.diff_flag,
    diffRatio: diffScore.diff_ratio === null ? null : Number(diffScore.diff_ratio),
    diffReviewStatus: diffScore.diff_review_status,
    pass:
      diffTask.status === 'diff_pending' &&
      diffScore.diff_flag === true &&
      Number(diffScore.diff_ratio) > 0.2 &&
      diffScore.diff_review_status === 'pending',
  },
  ledgerComplete: rows.every(
    (r) => r.requestId && r.promptHash && r.inputDigest && r.latencyMs > 0 && Number(r.tokenUsage?.input) > 0 && Number(r.tokenUsage?.output) > 0,
  ),
};
out.pass = allSucceeded && allDerived && noFinalWritten && out.diffReview.pass && out.ledgerComplete;
mkdirSync('/workspace/exam-system/acceptance/results', { recursive: true });
writeFileSync('/tmp/acc-ai/run.json', JSON.stringify(out, null, 2));
writeFileSync('/workspace/exam-system/acceptance/results/ai-deepseek-run.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await closePool();
