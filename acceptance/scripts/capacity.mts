/**
 * v0.8 容量验收：500 / 1000 / 2000 名虚构考生并发准入、开考、自动保存，30% 交卷。
 * 断言：准入/开考/保存/交卷无错误，无重复提交，保存 p95 < 300ms，交卷 p95 < 800ms。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { q, closePool } from '/workspace/exam-system/apps/api/src/db.ts';

const BASE = 'http://127.0.0.1:3000';
const fixtures = JSON.parse(readFileSync('/tmp/acc-v08/fixtures.json', 'utf8'));
const results = [];

function cookiesFrom(res) {
  const jar = {};
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return jar;
}
async function req(path, { method = 'GET', jar = {}, body, extra = {} } = {}) {
  const h = { Accept: 'application/json', ...(jar.exam_csrf ? { 'X-CSRF-Token': jar.exam_csrf } : {}), ...extra };
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const started = performance.now();
  const res = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const ms = performance.now() - started;
  return { status: res.status, json: await res.json().catch(() => null), jar: { ...jar, ...cookiesFrom(res) }, ms };
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
}
function summarize(arr) {
  if (!arr.length) return { n: 0, p50: 0, p95: 0, max: 0, avg: 0 };
  return {
    n: arr.length,
    p50: pct(arr, 0.5),
    p95: pct(arr, 0.95),
    max: Math.round(Math.max(...arr)),
    avg: Math.round(arr.reduce((a, b) => a + b, 0) / arr.length),
  };
}
async function mapLimit(items, limit, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const my = idx++;
      await fn(items[my], my);
    }
  });
  await Promise.all(workers);
}
function answerFor(qq) {
  if (qq.type === 'single') return qq.options?.[0]?.key ?? 'A';
  if (qq.type === 'multiple') return [qq.options?.[0]?.key ?? 'A'];
  if (qq.type === 'judge') return 'T';
  if (qq.type === 'fill') return ['x'];
  return '验收作答';
}

for (const [key, target] of [
  ['cap500', 500],
  ['cap1000', 1000],
  ['cap2000', 2000],
]) {
  const exam = fixtures.capacity[key];
  const rosters = await q('SELECT name, ticket_no FROM exam_rosters WHERE exam_id = $1 ORDER BY ticket_no LIMIT $2', [exam.examId, target]);
  const lat = { admit: [], start: [], save: [], submit: [] };
  let admitted = 0;
  let started = 0;
  let saved = 0;
  let submitted = 0;
  let submitErrors = 0;
  let otherErrors = 0;
  const submitTarget = Math.floor(target * 0.3);
  const began = Date.now();

  await mapLimit(rosters as any[], 50, async (r, i) => {
    try {
      const adm = await req(`/api/v1/student/exams/${exam.examId}/admission`, {
        method: 'POST',
        body: {
          name: r.name,
          ticketNo: r.ticket_no,
          accessCode: exam.accessCode,
          device: { clientId: `cap-v8-${i}`, label: 'capacity-v8' },
        },
      });
      if (adm.status !== 200) {
        otherErrors += 1;
        return;
      }
      admitted += 1;
      lat.admit.push(adm.ms);
      const jar = adm.jar;
      await req(`/api/v1/student/exams/${exam.examId}/consent`, { method: 'POST', jar, body: { accepted: true } });
      const st = await req(`/api/v1/student/exams/${exam.examId}/attempt`, {
        method: 'POST',
        jar,
        body: { clientId: `cap-v8-${i}`, timezone: 'Asia/Shanghai', clientStartedAt: new Date().toISOString() },
      });
      if (st.status !== 200) {
        otherErrors += 1;
        return;
      }
      started += 1;
      lat.start.push(st.ms);
      const attempt = st.json?.data?.attempt;
      const question = st.json?.data?.questions?.[0];
      if (!attempt?.id || !question?.id) {
        otherErrors += 1;
        return;
      }
      const save = await req(`/api/v1/student/attempts/${attempt.id}/answers`, {
        method: 'PUT',
        jar,
        body: {
          baseRevision: 0,
          mutations: [
            {
              questionId: question.id,
              value: answerFor(question),
              clientSeq: 1,
              clientUpdatedAt: new Date().toISOString(),
              clientMutationId: `cap-${i}-1`,
            },
          ],
        },
      });
      if (save.status !== 200) {
        otherErrors += 1;
        return;
      }
      saved += 1;
      lat.save.push(save.ms);

      if (i < submitTarget) {
        const sid = crypto.randomUUID();
        const sub = await req(`/api/v1/student/attempts/${attempt.id}/submit`, {
          method: 'POST',
          jar,
          extra: { 'Idempotency-Key': sid },
          body: { submissionId: sid, submitType: 'manual' },
        });
        if (sub.status === 200) {
          submitted += 1;
          lat.submit.push(sub.ms);
        } else {
          submitErrors += 1;
        }
      }
    } catch {
      otherErrors += 1;
    }
  });

  const [attemptRow] = await q('SELECT count(*)::int AS n FROM attempts WHERE exam_id = $1', [exam.examId]);
  const [answerRow] = await q('SELECT count(*)::int AS n FROM answers a JOIN attempts t ON t.id = a.attempt_id WHERE t.exam_id = $1', [exam.examId]);
  const [subRow] = await q('SELECT count(*)::int AS n, count(DISTINCT attempt_id)::int AS d FROM submissions WHERE exam_id = $1', [exam.examId]);
  const latency = {
    admit: summarize(lat.admit),
    start: summarize(lat.start),
    save: summarize(lat.save),
    submit: summarize(lat.submit),
  };
  const out = {
    targetUsers: target,
    admitted,
    started,
    saved,
    submitted,
    submitErrors,
    otherErrors,
    attemptsRows: attemptRow.n,
    answersRows: answerRow.n,
    submissionsRows: subRow.n,
    distinctSubmittedAttempts: subRow.d,
    duplicateSubmissions: subRow.n - subRow.d,
    elapsedSec: Math.round((Date.now() - began) / 1000),
    latency,
    criteria: {
      noErrors: submitErrors === 0 && otherErrors === 0,
      noDuplicates: subRow.n === subRow.d,
      countMatches: admitted === target && started === target && saved === target,
      saveP95Under300: latency.save.p95 < 300,
      submitP95Under800: latency.submit.p95 < 800,
    },
  };
  out.pass = Object.values(out.criteria).every(Boolean);
  results.push(out);
  writeFileSync(`/workspace/exam-system/acceptance/results/capacity-v08-${target}.json`, JSON.stringify(out, null, 2));
  console.log(
    `${target}: 准入 ${admitted}，开考 ${started}，保存 ${saved}，交卷 ${submitted}，错误 ${otherErrors + submitErrors}，保存 p95 ${latency.save.p95}ms，交卷 p95 ${latency.submit.p95}ms → ${out.pass ? 'PASS' : 'FAIL'}`,
  );
}

writeFileSync('/workspace/exam-system/acceptance/results/capacity-v08.json', JSON.stringify({ results }, null, 2));
await closePool();
