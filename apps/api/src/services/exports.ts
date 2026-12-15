import ExcelJS from 'exceljs';
import { existsSync } from 'node:fs';
import { insert, one, q, Row, uuidv7 } from '../db.js';
import { env } from '../env.js';
import { errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { contentKey, sha256Of, storage } from '../storage.js';
import { getExam, toIso } from './common.js';
import { tx } from '../db.js';

const EXPORT_MIME: Record<string, string> = {
  score_xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  analysis_xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  answer_sheet_pdf: 'application/pdf',
  analysis_pdf: 'application/pdf',
};

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function answerText(value: unknown): string {
  if (value === null || value === undefined) return '（未作答）';
  if (Array.isArray(value)) return value.map((v) => String(v)).join(' / ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export async function createExport(opts: {
  examId: string;
  type: keyof typeof EXPORT_MIME;
  scope?: Record<string, unknown>;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  if (!EXPORT_MIME[opts.type]) throw errors.validation('不支持的导出类型');
  return tx(async (client) => {
    const exam = await getExam(opts.examId, client);
    const exportId = uuidv7();
    await insert(
      'exports',
      {
        id: exportId,
        exam_id: opts.examId,
        type: opts.type,
        scope: opts.scope ?? {},
        status: 'queued',
        requested_by: opts.actorId,
      },
      client,
    );
    await insert(
      'jobs',
      {
        id: uuidv7(),
        type: 'export',
        payload: { exportId },
        status: 'queued',
      },
      client,
    );
    await auditInTx(client, {
      schoolId: exam.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'export.create',
      objectType: 'export',
      objectId: exportId,
      examId: opts.examId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { type: opts.type, scope: opts.scope ?? {} },
    });
    return { exportId, status: 'queued' };
  });
}

async function saveFile(opts: {
  schoolId: string;
  buffer: Buffer;
  filename: string;
  mime: string;
  actorId: string;
}): Promise<{ fileId: string; storageKey: string }> {
  const sha = sha256Of(opts.buffer);
  const existing = await one<Row>('SELECT * FROM files WHERE sha256 = $1', [sha]);
  if (existing) return { fileId: existing.id, storageKey: existing.storage_key };
  const key = contentKey(opts.schoolId, sha);
  await storage().put(key, opts.buffer, opts.mime);
  const fileId = uuidv7();
  await insert('files', {
    id: fileId,
    school_id: opts.schoolId,
    kind: 'export',
    storage_key: key,
    filename: opts.filename,
    mime: opts.mime,
    size: opts.buffer.length,
    sha256: sha,
    uploaded_by: opts.actorId,
  });
  return { fileId, storageKey: key };
}

interface ExportData {
  exam: Row;
  schoolName: string;
  actorName: string;
  students: Row[];
}

async function loadExportData(examId: string, actorId: string): Promise<ExportData> {
  const exam = await getExam(examId);
  const school = await one<Row>('SELECT name FROM schools WHERE id = $1', [exam.school_id]);
  const actor = await one<Row>('SELECT name FROM users WHERE id = $1', [actorId]);
  const students = await q<Row>(
    `SELECT a.id AS attempt_id, r.name, r.ticket_no, c.name AS class_name,
            a.total_score, a.objective_score, a.subjective_score, a.status, a.submitted_at,
            a.switch_count, res.version, res.published_at
       FROM attempts a
       JOIN exam_rosters r ON r.id = a.roster_id
       LEFT JOIN classes c ON c.id = r.class_id
       LEFT JOIN exam_results res ON res.attempt_id = a.id AND res.superseded_by IS NULL
      WHERE a.exam_id = $1 AND a.status IN ('submitted','auto_submitted','forced_submitted')
      ORDER BY r.ticket_no`,
    [examId],
  );
  return { exam, schoolName: school?.name ?? '', actorName: actor?.name ?? '', students };
}

async function buildScoreXlsx(data: ExportData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = '在线考试系统';
  const ws = wb.addWorksheet('成绩单');
  const watermark = `${data.schoolName} · ${data.actorName} · ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;

  const questions = await q<Row>('SELECT id, no FROM questions WHERE paper_version_id = $1 ORDER BY no', [
    data.exam.paper_version_id,
  ]);
  ws.mergeCells(1, 1, 1, 6 + questions.length);
  const title = ws.getCell(1, 1);
  title.value = `${data.exam.title} · 成绩单`;
  title.font = { size: 16, bold: true };
  ws.getCell(2, 1).value = watermark;
  ws.getCell(2, 1).font = { size: 9, color: { argb: 'FF6B7280' } };

  const headers = ['姓名', '准考证号', '班级', '总分', '客观分', '主观分', '状态', '交卷时间', ...questions.map((q2) => `第 ${q2.no} 题`)];
  const headerRow = ws.addRow(headers);
  headerRow.font = { bold: true };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF123A5A' } };
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };

  const scoreRows = await q<Row>(
    `SELECT qs.attempt_id, qs.question_id, qs.final_score FROM question_scores qs
       JOIN attempts a ON a.id = qs.attempt_id
      WHERE a.exam_id = $1`,
    [data.exam.id],
  );
  const scoreMap = new Map<string, Map<string, number | null>>();
  for (const s of scoreRows) {
    if (!scoreMap.has(s.attempt_id)) scoreMap.set(s.attempt_id, new Map());
    scoreMap.get(s.attempt_id)!.set(s.question_id, s.final_score);
  }

  for (const st of data.students) {
    const row = ws.addRow([
      st.name,
      st.ticket_no,
      st.class_name ?? '',
      st.total_score === null ? '' : Number(st.total_score),
      st.objective_score === null ? '' : Number(st.objective_score),
      st.subjective_score === null ? '' : Number(st.subjective_score),
      st.status,
      st.submitted_at ? new Date(st.submitted_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '',
      ...questions.map((q2) => scoreMap.get(st.attempt_id)?.get(q2.id) ?? ''),
    ]);
    row.eachCell((cell) => {
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFDDE4EB' } } };
    });
  }
  ws.columns.forEach((col, idx) => {
    col.width = idx === 0 ? 12 : idx === 1 ? 16 : 12;
  });
  ws.getCell('A4').note = watermark;

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

async function buildAnalysisXlsx(data: ExportData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('成绩分析');
  ws.addRow([`${data.exam.title} · 成绩分析`]).font = { bold: true, size: 16 };
  ws.addRow([`${data.schoolName} · ${data.actorName} · ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`]);
  ws.addRow([]);
  const scores = data.students.map((s) => Number(s.total_score ?? 0));
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  ws.addRow(['参与人数', scores.length]);
  ws.addRow(['平均分', Math.round(avg * 100) / 100]);
  ws.addRow(['最高分', scores.length ? Math.max(...scores) : 0]);
  ws.addRow(['最低分', scores.length ? Math.min(...scores) : 0]);
  ws.addRow([]);
  ws.addRow(['姓名', '准考证号', '班级', '总分', '状态']).font = { bold: true };
  for (const s of data.students) {
    ws.addRow([s.name, s.ticket_no, s.class_name ?? '', s.total_score === null ? '' : Number(s.total_score), s.status]);
  }
  ws.columns.forEach((c) => {
    c.width = 16;
  });
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

async function renderPdf(html: string): Promise<Buffer> {
  let chromium: any;
  try {
    chromium = (await import('playwright-core')).chromium;
  } catch {
    throw new Error('PDF 渲染组件不可用');
  }
  const candidates = [
    env.chromiumPath,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
  ].filter(Boolean);
  const executablePath = candidates.find((p) => existsSync(p));
  if (!executablePath) throw new Error('未找到 Chromium，无法生成 PDF（请配置 CHROMIUM_PATH）');
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' } });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}

const PRINT_CSS = `
  body{font-family:"Noto Serif CJK SC","Source Han Serif SC","Songti SC",serif;color:#0F1A24;font-size:11px;line-height:1.7}
  h1{font-size:18px;margin:0 0 4px} .meta{color:#66737F;font-size:10px;margin-bottom:16px}
  .wm{position:fixed;top:45%;left:10%;right:10%;text-align:center;color:rgba(18,58,90,.09);font-size:30px;transform:rotate(-24deg);z-index:0}
  .q{border:1px solid #DDE4EB;padding:10px 12px;margin-bottom:8px;position:relative;z-index:1}
  .q h3{font-size:11.5px;margin:0 0 6px} .ans{white-space:pre-wrap;border-top:1px dashed #DDE4EB;padding-top:6px;margin-top:6px}
  table{width:100%;border-collapse:collapse;font-size:10px} th,td{border:1px solid #DDE4EB;padding:5px 7px;text-align:left}
  th{background:#F5F8FA}
  .page-break{page-break-after:always}
`;

async function buildAnswerSheetPdf(data: ExportData): Promise<Buffer> {
  const questions = await q<Row>('SELECT * FROM questions WHERE paper_version_id = $1 ORDER BY no', [
    data.exam.paper_version_id,
  ]);
  const answers = await q<Row>(
    `SELECT a.attempt_id, a.question_id, a.value FROM answers a
       JOIN attempts at ON at.id = a.attempt_id WHERE at.exam_id = $1`,
    [data.exam.id],
  );
  const scores = await q<Row>(
    `SELECT qs.attempt_id, qs.question_id, qs.final_score FROM question_scores qs
       JOIN attempts a ON a.id = qs.attempt_id WHERE a.exam_id = $1`,
    [data.exam.id],
  );
  const answerMap = new Map<string, unknown>();
  for (const a of answers) answerMap.set(`${a.attempt_id}:${a.question_id}`, a.value);
  const scoreMap = new Map<string, number | null>();
  for (const s of scores) scoreMap.set(`${s.attempt_id}:${s.question_id}`, s.final_score);

  const watermark = `${data.schoolName} · ${data.actorName} · ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;
  const pages = data.students.slice(0, 200).map((st) => {
    const body = questions
      .map((q2) => {
        const val = answerMap.get(`${st.attempt_id}:${q2.id}`);
        const score = scoreMap.get(`${st.attempt_id}:${q2.id}`);
        return `<div class="q"><h3>第 ${q2.no} 题 · ${q2.type} · ${Number(q2.score)} 分${
          score === null || score === undefined ? '' : ` · 得分 ${Number(score)}`
        }</h3><div>${escapeHtml(q2.stem).replace(/\n/g, '<br/>')}</div><div class="ans">${escapeHtml(
          answerText(val),
        ).replace(/\n/g, '<br/>')}</div></div>`;
      })
      .join('');
    return `<div class="page-break"><h1>${escapeHtml(data.exam.title)} · 答题卡</h1>
      <div class="meta">${escapeHtml(st.name)} · ${escapeHtml(st.ticket_no)} · ${escapeHtml(st.class_name ?? '')} · 交卷时间 ${escapeHtml(
        st.submitted_at ? new Date(st.submitted_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '',
      )}</div>${body}</div>`;
  });
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${PRINT_CSS}</style></head><body>
    <div class="wm">${escapeHtml(watermark)}</div>${pages.join('')}</body></html>`;
  return renderPdf(html);
}

async function buildAnalysisPdf(data: ExportData): Promise<Buffer> {
  const scores = data.students.map((s) => Number(s.total_score ?? 0));
  const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const full = await one<{ full_score: number }>('SELECT full_score FROM paper_versions WHERE id = $1', [
    data.exam.paper_version_id,
  ]);
  const fullScore = Number(full?.full_score ?? 0);
  const pass = scores.filter((s) => s >= fullScore * 0.6).length;
  const watermark = `${data.schoolName} · ${data.actorName} · ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`;
  const rows = data.students
    .map(
      (s) =>
        `<tr><td>${escapeHtml(s.name)}</td><td>${escapeHtml(s.ticket_no)}</td><td>${escapeHtml(
          s.class_name ?? '',
        )}</td><td>${s.total_score === null ? '' : Number(s.total_score)}</td></tr>`,
    )
    .join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${PRINT_CSS}</style></head><body>
    <div class="wm">${escapeHtml(watermark)}</div>
    <h1>${escapeHtml(data.exam.title)} · 成绩分析</h1>
    <div class="meta">${escapeHtml(watermark)}</div>
    <table><tr><th>参与人数</th><th>平均分</th><th>最高分</th><th>最低分</th><th>及格率</th></tr>
    <tr><td>${scores.length}</td><td>${Math.round(avg * 100) / 100}</td><td>${scores.length ? Math.max(...scores) : 0}</td>
    <td>${scores.length ? Math.min(...scores) : 0}</td><td>${scores.length ? Math.round((pass / scores.length) * 10000) / 100 : 0}%</td></tr></table>
    <h1 style="font-size:14px;margin-top:18px">学生成绩</h1>
    <table><tr><th>姓名</th><th>准考证号</th><th>班级</th><th>总分</th></tr>${rows}</table>
    </body></html>`;
  return renderPdf(html);
}

/** Worker 执行导出任务 */
export async function runExportJob(exportId: string): Promise<void> {
  const row = await one<Row>('SELECT * FROM exports WHERE id = $1', [exportId]);
  if (!row) throw new Error('导出任务不存在');
  if (row.status === 'completed') return;
  await q("UPDATE exports SET status='running' WHERE id=$1", [exportId]);
  try {
    const data = await loadExportData(row.exam_id, row.requested_by);
    let buffer: Buffer;
    let filename: string;
    if (row.type === 'score_xlsx') {
      buffer = await buildScoreXlsx(data);
      filename = `${data.exam.title}-成绩单.xlsx`;
    } else if (row.type === 'analysis_xlsx') {
      buffer = await buildAnalysisXlsx(data);
      filename = `${data.exam.title}-成绩分析.xlsx`;
    } else if (row.type === 'answer_sheet_pdf') {
      buffer = await buildAnswerSheetPdf(data);
      filename = `${data.exam.title}-答题卡.pdf`;
    } else {
      buffer = await buildAnalysisPdf(data);
      filename = `${data.exam.title}-分析报告.pdf`;
    }
    const saved = await saveFile({
      schoolId: data.exam.school_id,
      buffer,
      filename,
      mime: EXPORT_MIME[row.type],
      actorId: row.requested_by,
    });
    await q("UPDATE exports SET status='completed', file_id=$2, completed_at=now() WHERE id=$1", [exportId, saved.fileId]);
  } catch (err) {
    await q("UPDATE exports SET status='failed', error_code=$2, completed_at=now() WHERE id=$1", [
      exportId,
      (err as Error).message.slice(0, 200),
    ]);
    throw err;
  }
}

export async function exportStatus(exportId: string) {
  const row = await one<Row>('SELECT * FROM exports WHERE id = $1', [exportId]);
  if (!row) throw errors.notFound('导出任务不存在');
  let downloadUrl: string | null = null;
  if (row.file_id) {
    const file = await one<Row>('SELECT * FROM files WHERE id = $1', [row.file_id]);
    if (file) downloadUrl = await storage().signedUrl(file.storage_key, file.filename, 300);
  }
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    errorCode: row.error_code,
    createdAt: toIso(row.created_at),
    completedAt: toIso(row.completed_at),
    downloadUrl,
  };
}

export async function listExports(examId: string) {
  const rows = await q<Row>('SELECT * FROM exports WHERE exam_id = $1 ORDER BY created_at DESC LIMIT 50', [examId]);
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    status: r.status,
    errorCode: r.error_code,
    createdAt: toIso(r.created_at),
    completedAt: toIso(r.completed_at),
  }));
}
