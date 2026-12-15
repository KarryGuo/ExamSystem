/**
 * v0.8 全量验收中的 B1/B2 复验：空请求体字段错误、迟到入场立即可交卷。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { q, closePool } from '/workspace/exam-system/apps/api/src/db.ts';

const BASE = 'http://127.0.0.1:3000';
const fixtures = JSON.parse(readFileSync('/tmp/acc-v08/fixtures.json', 'utf8'));
const results: Array<{ id: string; result: string; detail: string }> = [];

function cookiesFrom(res: any) {
  const jar: Record<string, string> = {};
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return jar;
}
async function req(path: string, { method = 'GET', jar = {}, body, rawBody }: any = {}) {
  const h: Record<string, string> = { Accept: 'application/json', ...(jar.exam_csrf ? { 'X-CSRF-Token': jar.exam_csrf } : {}) };
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`).join('; ');
  if (cookie) h.Cookie = cookie;
  if (rawBody !== undefined || body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, {
    method,
    headers: h,
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null), jar: { ...jar, ...cookiesFrom(res) } };
}

// B1
{
  const exam = fixtures.short;
  const login = await req(`/api/v1/student/exams/${exam.examId}/admission`, {
    method: 'POST',
    body: { name: exam.student.name, ticketNo: exam.student.ticket, accessCode: exam.accessCode, device: { clientId: 'v8-b1', label: 'v8' } },
  });
  const jar = login.jar;
  await req(`/api/v1/student/exams/${exam.examId}/consent`, { method: 'POST', jar, body: { accepted: true } });
  const empty = await req(`/api/v1/student/exams/${exam.examId}/attempt`, { method: 'POST', jar, rawBody: '' });
  const blank = await req(`/api/v1/student/exams/${exam.examId}/attempt`, { method: 'POST', jar, body: {} });
  const full = await req(`/api/v1/student/exams/${exam.examId}/attempt`, {
    method: 'POST',
    jar,
    body: { clientId: 'v8-b1', timezone: 'Asia/Shanghai', clientStartedAt: new Date().toISOString() },
  });
  results.push({
    id: 'V8-B1',
    result:
      empty.status === 422 && empty.json?.error?.details?.fields?.[0]?.field === 'body' &&
      blank.status === 422 && blank.json?.error?.details?.fields?.[0]?.field === 'clientId' &&
      full.status === 200
        ? 'PASS'
        : 'FAIL',
    detail: `空请求体 HTTP=${empty.status}（field=${empty.json?.error?.details?.fields?.[0]?.field}），空对象 HTTP=${blank.status}（field=${blank.json?.error?.details?.fields?.[0]?.field}），完整请求体 HTTP=${full.status}`,
  });
}

// B2
{
  const exam = fixtures.capacity.cap1000;
  const [row] = (await q(
    `SELECT r.id AS roster_id, r.name, r.ticket_no, a.id AS attempt_id
       FROM exam_rosters r JOIN attempts a ON a.roster_id = r.id AND a.exam_id = r.exam_id
      WHERE r.exam_id = $1 ORDER BY r.ticket_no OFFSET 700 LIMIT 1`,
    [exam.examId],
  )) as any[];
  const login = await req(`/api/v1/student/exams/${exam.examId}/admission`, {
    method: 'POST',
    body: { name: row.name, ticketNo: row.ticket_no, accessCode: exam.accessCode, device: { clientId: 'v8-b2', label: 'v8' } },
  });
  const submitted = await req(`/api/v1/student/attempts/${row.attempt_id}/submit`, {
    method: 'POST',
    jar: login.jar,
    body: { submitType: 'manual', submissionId: crypto.randomUUID() },
  });
  results.push({
    id: 'V8-B2',
    result: login.status === 200 && submitted.status === 200 ? 'PASS' : 'FAIL',
    detail: `迟到约 40 分钟入场 HTTP=${login.status}，立即交卷 HTTP=${submitted.status}（答卷 ${row.ticket_no}）`,
  });
}

const path = '/tmp/acc-v08/api-results.json';
const prev = JSON.parse(readFileSync(path, 'utf8'));
prev.results.push(...results);
writeFileSync(path, JSON.stringify(prev, null, 2));
writeFileSync('/workspace/exam-system/acceptance/results/api-v08.json', JSON.stringify(prev, null, 2));
console.log(JSON.stringify({ results }, null, 2));
await closePool();
