#!/usr/bin/env node
/**
 * 60 人并发验证脚本（Windows 单机部署 / 局域网）
 *
 * 覆盖：教师创建班级与考试 → 学生准入 → 开考 → 自动保存 → 交卷。
 * 默认通过 Nginx 80 端口访问（http://localhost/api/v1），与真实考试链路一致。
 *
 * 用法：
 *   node scripts/loadtest-60.mjs --base http://192.168.1.20 --teacher teacher01 --password Exam@2026
 *
 * 说明：
 *   - 脚本会自动创建“并发验证班-时间戳”与同名考试，并导入 60 名虚构考生；
 *     考试数据会保留在数据库中，建议在考试日前的验收环境运行。
 *   - 需要教师账号已完成首次改密，且学校内至少有一份已启用试卷。
 *   - 仅使用 Node 内置能力，不引入额外依赖。
 */

import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    base: { type: 'string', default: process.env.EXAM_BASE_URL || 'http://localhost' },
    teacher: { type: 'string', default: process.env.EXAM_TEACHER || 'teacher01' },
    password: { type: 'string', default: process.env.EXAM_PASSWORD || 'Exam@2026' },
    count: { type: 'string', default: '60' },
    paper: { type: 'string', default: '' },
    help: { type: 'boolean', default: false },
  },
});

if (args.help) {
  console.log(`用法：node scripts/loadtest-60.mjs [选项]

  --base     访问入口，默认 http://localhost（可带端口，不要带 /api/v1）
  --teacher  教师账号，默认 teacher01
  --password 教师密码，默认 Exam@2026
  --count    并发考生数，默认 60
  --paper    指定试卷标题包含的关键字；默认自动选择最新可用试卷
`);
  process.exit(0);
}

const ORIGIN = args.base.replace(/\/+$/, '');
const API = `${ORIGIN}/api/v1`;
const COUNT = Number.parseInt(args.count, 10);
if (!Number.isFinite(COUNT) || COUNT < 1 || COUNT > 200) {
  console.error('--count 需为 1~200 的整数');
  process.exit(1);
}

const THRESHOLDS = {
  admissionP95: Number(process.env.LOADTEST_ADMISSION_P95_MS || 2000),
  startP95: Number(process.env.LOADTEST_START_P95_MS || 3000),
  saveP95: Number(process.env.LOADTEST_SAVE_P95_MS || 1500),
  submitP95: Number(process.env.LOADTEST_SUBMIT_P95_MS || 5000),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

class Client {
  constructor(label) {
    this.label = label;
    this.cookies = new Map();
  }

  async request(method, path, body) {
    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookies.size) {
      headers.cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const csrf = this.cookies.get('exam_csrf');
    if (csrf && method !== 'GET' && method !== 'HEAD') headers['x-csrf-token'] = csrf;
    const res = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const code = json?.error?.code ? `${json.error.code}: ` : '';
      throw new ApiError(`${method} ${path} -> HTTP ${res.status} ${code}${json?.error?.message ?? text.slice(0, 160)}`, res.status, json);
    }
    return json?.data ?? json;
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, body) {
    return this.request('POST', path, body);
  }

  put(path, body) {
    return this.request('PUT', path, body);
  }
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

async function runPhase(name, students, action, threshold) {
  const gate = Promise.withResolvers ? Promise.withResolvers() : null;
  const start = Date.now();
  const tasks = students.map(async (student) => {
    if (gate) await gate.promise;
    const t0 = performance.now();
    try {
      await action(student);
      return { ok: true, ms: performance.now() - t0 };
    } catch (err) {
      return { ok: false, ms: performance.now() - t0, error: String(err?.message ?? err) };
    }
  });
  if (gate) gate.resolve();
  const rows = await Promise.all(tasks);
  const durations = rows.map((r) => r.ms);
  const failed = rows.filter((r) => !r.ok);
  const result = {
    phase: name,
    total: rows.length,
    success: rows.length - failed.length,
    failed: failed.length,
    p50: Math.round(percentile(durations, 50)),
    p95: Math.round(percentile(durations, 95)),
    max: Math.round(Math.max(...durations)),
    wallMs: Date.now() - start,
    threshold,
    pass: failed.length === 0 && percentile(durations, 95) <= threshold,
    errors: failed.slice(0, 5).map((r) => r.error),
  };
  console.log(
    `${result.pass ? 'PASS' : 'FAIL'} ${name}: ${result.success}/${result.total} 成功，` +
      `p50=${result.p50}ms p95=${result.p95}ms max=${result.max}ms（阈值 p95≤${threshold}ms）`,
  );
  for (const error of result.errors) console.log(`  - ${error}`);
  return result;
}

function answerOf(question) {
  if (!question) return 'A';
  if (question.type === 'multiple') return ['A'];
  if (question.type === 'fill') return ['并发验证'];
  if (question.type === 'analysis') return '并发验证作答内容，用于检查自动保存与交卷链路。';
  return 'A';
}

async function main() {
  console.log(`目标：${API}`);
  console.log(`并发考生：${COUNT}`);

  // 0. 服务健康检查
  const health = await fetch(`${API}/health/ready`, { signal: AbortSignal.timeout(8000) });
  if (!health.ok) throw new Error(`健康检查失败：HTTP ${health.status}，请确认服务已启动`);
  console.log('PASS 健康检查');

  // 1. 教师登录并准备班级、考生、考试
  const teacher = new Client('teacher');
  const login = await teacher.post('/staff/auth/login', { loginName: args.teacher, password: args.password });
  if (login?.user?.mustChangePassword) {
    throw new Error('教师账号尚未完成首次改密，请先在浏览器登录并修改密码');
  }
  console.log(`PASS 教师登录：${args.teacher}`);

  const grades = await teacher.get('/teacher/grades');
  if (!Array.isArray(grades) || grades.length === 0) throw new Error('没有可用年级，请先执行演示数据初始化');
  const papers = await teacher.get('/teacher/papers');
  const candidates = (Array.isArray(papers) ? papers : []).filter(
    (p) => p.currentVersionId && p.status !== 'draft' && (!args.paper || String(p.title).includes(args.paper)),
  );
  if (candidates.length === 0) {
    throw new Error('没有可用试卷（需已启用），请先在教师端上传并启用试卷，或执行演示数据初始化');
  }
  const paper = candidates[0];

  const stampText = stamp();
  const className = `并发验证班-${stampText}`;
  const cls = await teacher.post('/teacher/classes', { name: className, gradeId: grades[0].id });
  console.log(`PASS 创建班级：${className}`);

  const rows = Array.from({ length: COUNT }, (_, i) => {
    const no = String(i + 1).padStart(2, '0');
    return { 姓名: `并发考生${no}`, 准考证号: `LT${stampText.slice(-6)}${no}` };
  });
  const imported = await teacher.post(`/teacher/classes/${cls.id}/import`, { rows });
  if (Number(imported?.failed ?? 0) > 0) {
    throw new Error(`考生导入存在失败行：${JSON.stringify(imported.rows?.filter((r) => r.status === 'failed').slice(0, 3))}`);
  }
  console.log(`PASS 导入考生：${COUNT} 人`);

  const startAt = new Date(Date.now() - 35 * 60_000).toISOString();
  const examTitle = `并发验证-${stampText}`;
  const published = await teacher.post('/teacher/exams', {
    paperVersionId: paper.currentVersionId,
    title: examTitle,
    subject: paper.subject || '并发验证',
    classIds: [cls.id],
    startAt,
    durationMin: 90,
    lateEntryLimitEnabled: false,
    authConfirmed: true,
    policy: { autoSubmit: false, switchThreshold: 3, diffThreshold: 0.2, adminSampleRatio: 0.1 },
  });
  const examId = published.examId;
  const accessCode = published.accessCode;
  if (!examId || !accessCode) throw new Error('发布考试未返回 examId 或 accessCode');
  console.log(`PASS 发布考试：${examId}，口令 ${accessCode}，名单 ${published.rosterCount} 人`);

  const students = rows.map((row, i) => {
    const no = String(i + 1).padStart(2, '0');
    return {
      index: i,
      name: row.姓名,
      ticket: row.准考证号,
      clientId: `loadtest-${stampText}-${no}`,
      client: new Client(`student-${no}`),
      attemptId: '',
      question: null,
    };
  });

  // 2. 准入
  const admission = await runPhase(
    '准入',
    students,
    async (s) => {
      const res = await s.client.post(`/student/exams/${examId}/admission`, {
        name: s.name,
        ticketNo: s.ticket,
        accessCode,
        device: { clientId: s.clientId, label: 'loadtest' },
      });
      if (!res?.candidate?.name) throw new Error('准入响应缺少考生信息');
    },
    THRESHOLDS.admissionP95,
  );

  // 3. 开考（先确认须知，再创建答卷）
  const start = await runPhase(
    '开考',
    students,
    async (s) => {
      await s.client.post(`/student/exams/${examId}/consent`, { accepted: true });
      const bundle = await s.client.post(`/student/exams/${examId}/attempt`, {
        clientId: s.clientId,
        deviceLabel: 'loadtest',
        timezone: 'Asia/Shanghai',
      });
      if (!bundle?.attempt?.id) throw new Error('开考响应缺少 attemptId');
      s.attemptId = bundle.attempt.id;
      s.question = bundle.questions?.[0] ?? null;
    },
    THRESHOLDS.startP95,
  );

  // 4. 自动保存
  const save = await runPhase(
    '自动保存',
    students,
    async (s) => {
      if (!s.attemptId || !s.question) throw new Error('缺少答卷或题目，无法保存');
      const res = await s.client.put(`/student/attempts/${s.attemptId}/answers`, {
        mutations: [
          {
            questionId: s.question.id,
            value: answerOf(s.question),
            clientSeq: 1,
            clientUpdatedAt: new Date().toISOString(),
            clientMutationId: `loadtest-${s.index}-1`,
          },
        ],
      });
      if (!Array.isArray(res?.accepted) || !res.accepted.includes(s.question.id)) {
        throw new Error('自动保存未被接受');
      }
    },
    THRESHOLDS.saveP95,
  );

  // 5. 交卷
  const submit = await runPhase(
    '交卷',
    students,
    async (s) => {
      if (!s.attemptId) throw new Error('缺少答卷，无法交卷');
      const res = await s.client.post(`/student/attempts/${s.attemptId}/submit`, {
        submitType: 'manual',
        submissionId: `loadtest-${s.ticket}`,
      });
      if (res?.status !== 'submitted') throw new Error(`交卷状态异常：${res?.status}`);
    },
    THRESHOLDS.submitP95,
  );

  const phases = [admission, start, save, submit];
  const failed = phases.filter((p) => !p.pass);
  console.log('\n================ 汇总 ================');
  console.log(`考试：${examTitle}（${examId}）`);
  console.log(`口令：${accessCode}`);
  console.log(`班级：${className}`);
  console.log('--------------------------------------');
  for (const p of phases) {
    console.log(`${p.phase.padEnd(6)} 成功 ${String(p.success).padStart(3)}/${p.total}  p95 ${String(p.p95).padStart(5)}ms  阈值 ${p.threshold}ms  ${p.pass ? 'PASS' : 'FAIL'}`);
  }
  console.log('--------------------------------------');
  console.log('通过标准：四个阶段 0 失败、无 5xx，且 p95 不超过上表阈值。');
  console.log('观察项：');
  console.log('  - docker stats 中 api/db 的 CPU、内存是否持续逼近上限；');
  console.log('  - docker compose -f docker-compose.lite.yml logs api --since 10m 是否出现 5xx、超时或连接池耗尽；');
  console.log('  - 教师端考场监控的在线人数、最近保存时间是否正常刷新；');
  console.log('  - 交卷后成绩页/阅卷队列是否可正常打开。');
  if (failed.length > 0) {
    console.log(`\n结果：FAIL（${failed.map((p) => p.phase).join('、')} 未达标）`);
    process.exitCode = 1;
  } else {
    console.log(`\n结果：PASS，${COUNT} 人并发链路达到通过标准。`);
  }
}

main().catch((err) => {
  console.error(`\n[FAIL] ${err?.message ?? err}`);
  if (err?.body) console.error(JSON.stringify(err.body).slice(0, 600));
  process.exit(1);
});
