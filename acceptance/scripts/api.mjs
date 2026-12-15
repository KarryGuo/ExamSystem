/**
 * v0.8 API 边界与导出验收：45 分钟折算、解析警告/缺失分值、扫描件同步拒绝、S5 留场状态、四种成绩导出。
 */
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:3000';
const fixtures = JSON.parse(readFileSync('/tmp/acc-v08/fixtures.json', 'utf8'));
const results = [];
const log = (id, ok, detail) => {
  results.push({ id, result: ok ? 'PASS' : 'FAIL', detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail}`);
};

function cookiesFrom(res) {
  const jar = {};
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return jar;
}
async function req(path, { method = 'GET', jar = {}, body, form } = {}) {
  const h = { Accept: 'application/json', ...(jar.exam_csrf ? { 'X-CSRF-Token': jar.exam_csrf } : {}) };
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers: h, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  return { status: res.status, json: await res.json().catch(() => null), jar: { ...jar, ...cookiesFrom(res) } };
}

// ---------- 45 分钟场次：R-14 折算 ----------
{
  const pub = await req(`/api/v1/public/exams/${fixtures.short.examId}`);
  const w = pub.json?.data?.windows;
  const start = Date.parse(pub.json?.data?.startAt ?? '');
  const ban = (Date.parse(w?.submitLockedUntil ?? '') - start) / 60000;
  const stay = (Date.parse(w?.forceSubmitAt ?? '') - Date.parse(w?.stayRequiredFrom ?? '')) / 60000;
  log(
    'V8-API-45',
    pub.status === 200 && w?.scaled === true && Math.abs(ban - 15) < 0.1 && Math.abs(stay - 15) < 0.1,
    `45 分钟场次 scaled=${w?.scaled}，禁交=${ban} 分钟，停留=${stay} 分钟，强制收卷=${w?.forceSubmitAt}`,
  );
}

// ---------- 教师登录 ----------
const staff = await req('/api/v1/staff/auth/login', { method: 'POST', body: { loginName: 'teacher01', password: 'Exam@2026' } });
const jar = staff.jar;

async function upload(file) {
  const fd = new FormData();
  fd.append('file', new Blob([readFileSync(`/workspace/exam-system/acceptance/samples/${file}`)]), file);
  return req('/api/v1/teacher/papers', { method: 'POST', jar, form: fd });
}
async function waitPaper(paperId, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  let data = null;
  while (Date.now() < end) {
    const r = await req(`/api/v1/teacher/papers/${paperId}`, { jar });
    data = r.json?.data;
    if (data?.draft?.questions?.length || data?.draft?.parseWarnings?.length) return data;
    await new Promise((r2) => setTimeout(r2, 500));
  }
  return data;
}

// ---------- 解析质量 ----------
{
  const up = await upload('manual.docx');
  const data = await waitPaper(up.json?.data?.paperId);
  const types = data?.draft?.questions?.map((q) => q.type).join(',');
  log('V8-API-MANUAL', data?.draft?.questions?.length === 4 && types === 'single,single,fill,judge', `手工编号切题=${data?.draft?.questions?.length}，题型=${types}`);
}
{
  const up = await upload('missing.docx');
  const data = await waitPaper(up.json?.data?.paperId);
  const scores = data?.draft?.questions?.map((q) => q.score).join(',');
  const warnings = data?.draft?.parseWarnings ?? [];
  const validate = await req(`/api/v1/teacher/papers/${up.json?.data?.paperId}/validate`, { method: 'POST', jar });
  const blockers = validate.json?.data?.blockers ?? [];
  log(
    'V8-API-MISSING',
    scores === '0,0,0,0' && warnings.some((w) => w.includes('未识别到分值')) && blockers.some((b) => b.includes('未填写分值')),
    `分值=${scores}，警告=${warnings[0] ?? '-'}，校验阻止=${blockers.filter((b) => b.includes('分值')).join('；')}`,
  );
}
{
  const up = await upload('formula-image.docx');
  const data = await waitPaper(up.json?.data?.paperId);
  const warnings = data?.draft?.parseWarnings ?? [];
  log('V8-API-FORMULA-IMG', warnings.some((w) => w.includes('图片')), `图片丢失警告=${warnings.join('；')}`);
}
{
  const up = await upload('formula-omml.docx');
  const data = await waitPaper(up.json?.data?.paperId);
  const warnings = data?.draft?.parseWarnings ?? [];
  log('V8-API-FORMULA-OMML', warnings.some((w) => w.includes('公式')), `Word 公式警告=${warnings.join('；')}`);
}
{
  const up = await upload('scanned.pdf');
  log(
    'V8-API-SCANNED',
    up.status === 422 && up.json?.error?.details?.reason === 'SCANNED_PDF_UNSUPPORTED',
    `扫描件上传 HTTP=${up.status}，code=${up.json?.error?.code}，reason=${up.json?.error?.details?.reason}，message=${up.json?.error?.message}`,
  );
}

// ---------- S5 留场状态 ----------
{
  const stay = fixtures.stay;
  const login = await req(`/api/v1/student/exams/${stay.examId}/admission`, {
    method: 'POST',
    body: {
      name: stay.student.name,
      ticketNo: stay.student.ticket,
      accessCode: stay.accessCode,
      device: { clientId: 'v8-api-stay', label: 'v8-api' },
    },
  });
  const attemptId = login.json?.error?.details?.attemptId;
  const status = attemptId ? await req(`/api/v1/student/attempts/${attemptId}/status`, { jar: login.jar }) : null;
  log(
    'V8-API-STAY',
    login.status === 409 && login.json?.error?.code === 'ALREADY_SUBMITTED' && status?.json?.data?.staySubmit === true,
    `重进 HTTP=${login.status}，code=${login.json?.error?.code}，status=${status?.json?.data?.status}，staySubmit=${status?.json?.data?.staySubmit}`,
  );
}

// ---------- 成绩导出：XLSX / PDF ----------
{
  const examId = '01a27839-0b5a-7b32-8ed2-b118d98f7ada';
  const checks = [
    { type: 'score_xlsx', magic: '504b', label: '成绩单 XLSX' },
    { type: 'analysis_xlsx', magic: '504b', label: '分析 XLSX' },
    { type: 'answer_sheet_pdf', magic: '25504446', label: '答题卡 PDF' },
    { type: 'analysis_pdf', magic: '25504446', label: '分析报告 PDF' },
  ];
  for (const c of checks) {
    const created = await req(`/api/v1/teacher/exams/${examId}/exports`, { method: 'POST', jar, body: { type: c.type } });
    const id = created.json?.data?.exportId;
    let st = null;
    const end = Date.now() + 120000;
    while (id && Date.now() < end) {
      const r = await req(`/api/v1/teacher/exports/${id}`, { jar });
      st = r.json?.data;
      if (st?.status === 'completed' || st?.status === 'succeeded' || st?.status === 'failed') break;
      await new Promise((r2) => setTimeout(r2, 800));
    }
    let fileOk = false;
    let size = 0;
    if (st?.downloadUrl) {
      const file = await fetch(st.downloadUrl);
      const buf = Buffer.from(await file.arrayBuffer());
      size = buf.length;
      fileOk = buf.subarray(0, c.magic.length / 2).toString('hex') === c.magic;
    }
    log('V8-API-EXPORT-' + c.type, [200, 202].includes(created.status) && fileOk, `${c.label}：创建 HTTP=${created.status}，状态=${st?.status}，文件=${size}B，magic 匹配=${fileOk}`);
  }
}

writeFileSync('/tmp/acc-v08/api-results.json', JSON.stringify({ results }, null, 2));
console.log(JSON.stringify({ results }, null, 2));
