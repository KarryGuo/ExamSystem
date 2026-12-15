import type pg from 'pg';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import mammoth from 'mammoth';
import { dbNow, insert, one, q, Row, tx, uuidv7 } from '../db.js';
import { errors } from '../http/errors.js';
import { auditInTx } from '../audit.js';
import { sha256Of, storage } from '../storage.js';
import { getExam, toIso } from './common.js';
import { parsePaperText, toDraftQuestions } from './parser.js';
import type { QuestionType } from '@exam/shared';

/** 读取 docx（zip）内的指定条目，用于检查公式/图片是否会在纯文本解析中丢失 */
function readZipEntries(buffer: Buffer): Array<{ name: string; data: Buffer }> {
  const EOCD = 0x06054b50;
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 65535);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries: Array<{ name: string; data: Buffer }> = [];
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (localOffset + 30 <= buffer.length && buffer.readUInt32LE(localOffset) === 0x04034b50) {
      const lNameLen = buffer.readUInt16LE(localOffset + 26);
      const lExtraLen = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const raw = buffer.subarray(dataStart, dataStart + compSize);
      let data: Buffer = Buffer.alloc(0);
      if (method === 0) data = raw;
      else if (method === 8) data = inflateRawSync(raw);
      entries.push({ name, data });
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 统计 docx 中的 Word 公式（OMML）和图片数量 */
function inspectDocx(buffer: Buffer): { formulas: number; images: number } {
  const entries = readZipEntries(buffer);
  const media = entries.filter((e) => e.name.startsWith('word/media/')).length;
  const docEntry = entries.find((e) => e.name === 'word/document.xml');
  const xml = docEntry?.data.toString('utf8') ?? '';
  const formulas = (xml.match(/<m:oMath[\s>]/g) ?? []).length;
  const drawings = (xml.match(/<w:drawing[\s>]/g) ?? []).length + (xml.match(/<w:pict[\s>]/g) ?? []).length;
  return { formulas, images: Math.max(media, drawings) };
}

/** 提取 PDF 文本层，并统计图片对象（扫描件通常文本为空、图片很多） */
async function extractPdfText(buffer: Buffer): Promise<{ text: string; images: number }> {
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false }).promise;
  const parts: string[] = [];
  let images = 0;
  const OPS = pdfjs.OPS ?? {};
  const imageOps = new Set(
    Object.keys(OPS)
      .filter((k) => /Image/i.test(k))
      .map((k) => OPS[k]),
  );
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    for (const item of content.items as any[]) {
      if (typeof item.str !== 'string') continue;
      line += item.str;
      if (item.hasEOL) {
        parts.push(line);
        line = '';
      }
    }
    if (line) parts.push(line);
    parts.push('');
    const ops = await page.getOperatorList();
    for (const fn of ops.fnArray as number[]) {
      if (imageOps.has(fn)) images += 1;
    }
  }
  return { text: parts.join('\n'), images };
}

export interface DraftQuestion {
  tempId: string;
  no: number;
  type: QuestionType;
  stem: string;
  options: Array<{ key: string; text: string }>;
  answer: unknown;
  analysis: string;
  score: number;
  allowPartial: boolean;
  fillConfig: Record<string, unknown>;
  rubrics: Array<{ description: string; score: number }>;
}

export interface PaperDraft {
  questions: DraftQuestion[];
  parseNote?: string;
  /** 解析无法还原的内容（公式/图片/缺失分值），必须在校对页明确提示 */
  parseWarnings?: string[];
}

export interface ValidationResult {
  blockers: string[];
  warnings: string[];
  total: number;
  fullScore: number;
}

const OBJECTIVE_TYPES = new Set(['single', 'multiple', 'judge', 'fill']);

export function validateDraft(draft: PaperDraft, fullScore: number): ValidationResult {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const questions = draft.questions ?? [];
  if (questions.length === 0) blockers.push('试卷没有题目，请先上传解析或手工录入');
  let total = 0;
  for (const q2 of questions) {
    total += Number(q2.score) || 0;
    if (!(Number(q2.score) > 0)) blockers.push(`第 ${q2.no} 题未填写分值（解析未识别到分值时不会自动赋值），请补全`);
    if (!q2.stem || q2.stem.trim().length === 0) blockers.push(`第 ${q2.no} 题缺少题干`);
    if (OBJECTIVE_TYPES.has(q2.type)) {
      const empty =
        q2.answer === null ||
        q2.answer === undefined ||
        (typeof q2.answer === 'string' && q2.answer.trim() === '') ||
        (Array.isArray(q2.answer) && q2.answer.length === 0);
      if (empty) blockers.push(`第 ${q2.no} 题缺少参考答案`);
    } else {
      const rubrics = q2.rubrics ?? [];
      if (rubrics.length === 0) {
        warnings.push(`第 ${q2.no} 题未配置采分点，阅卷时将直接进入人工队列`);
      } else {
        const sum = rubrics.reduce((acc, r) => acc + Number(r.score || 0), 0);
        if (Math.abs(sum - Number(q2.score)) > 0.001) {
          blockers.push(`第 ${q2.no} 题采分点合计 ${sum} 分与题分 ${q2.score} 分不一致`);
        }
      }
    }
  }
  total = Math.round(total * 100) / 100;
  if (Math.abs(total - Number(fullScore)) > 0.001) {
    blockers.push(`题目总分 ${total} 分与试卷满分 ${fullScore} 分不一致`);
  }
  return { blockers, warnings, total, fullScore: Number(fullScore) };
}

function paperHash(questions: Array<Row | DraftQuestion>, rubricsByQuestion: Map<string, Row[]>): string {
  const canonical = questions.map((qAny: any) => ({
    no: qAny.no,
    type: qAny.type,
    stem: qAny.stem,
    options: qAny.options ?? [],
    answer: qAny.answer ?? null,
    score: Number(qAny.score),
    rubrics: (rubricsByQuestion.get(qAny.id) ?? (qAny.rubrics ?? [])).map((r: any) => ({
      seq: r.seq,
      description: r.description,
      score: Number(r.score),
    })),
  }));
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

export async function createPaperFromUpload(opts: {
  schoolId: string;
  ownerId: string;
  filename: string;
  mime: string;
  buffer: Buffer;
  ip?: string | null;
  requestId?: string | null;
}) {
  const ext = opts.filename.toLowerCase().split('.').pop() ?? '';
  if (!['docx', 'pdf'].includes(ext)) {
    throw errors.validation('仅支持 docx 与文字型 PDF；扫描件、图片与 doc 格式暂不支持');
  }
  if (opts.buffer.length > 20 * 1024 * 1024) throw errors.validation('文件不得超过 20MB');
  if (ext === 'pdf') {
    const head = opts.buffer.subarray(0, 5).toString('latin1');
    if (!head.startsWith('%PDF')) throw errors.validation('文件内容不是有效的 PDF');
    // 扫描件没有文本层，必须在上传时同步拒绝，不能先入队再异步失败
    let text = '';
    try {
      text = (await extractPdfText(opts.buffer)).text;
    } catch {
      throw errors.validation('PDF 无法读取，请确认文件未损坏后重试');
    }
    if (text.replace(/\s+/g, '').length < 20) {
      throw errors.validation('该 PDF 未检测到文本层（疑似扫描件或图片版），暂不支持；请上传可选中文字的 PDF 或 docx', {
        reason: 'SCANNED_PDF_UNSUPPORTED',
      });
    }
  } else {
    const magic = opts.buffer.subarray(0, 2).toString('hex');
    if (magic !== '504b') throw errors.validation('文件内容不是有效的 docx');
  }

  const sha = sha256Of(opts.buffer);
  let file = await one<Row>('SELECT * FROM files WHERE sha256 = $1', [sha]);
  if (!file) {
    const key = `${opts.schoolId}/papers/${sha}`;
    await storage().put(key, opts.buffer, opts.mime || 'application/octet-stream');
    file = await insert('files', {
      id: uuidv7(),
      school_id: opts.schoolId,
      kind: 'paper_source',
      storage_key: key,
      filename: opts.filename,
      mime: opts.mime || 'application/octet-stream',
      size: opts.buffer.length,
      sha256: sha,
      uploaded_by: opts.ownerId,
    });
  }

  if (!file) throw errors.validation('文件保存失败');

  const baseName = opts.filename.replace(/\.(docx|pdf)$/i, '');
  const paperId = uuidv7();
  const paper = await insert<Row>('papers', {
    id: paperId,
    school_id: opts.schoolId,
    owner_id: opts.ownerId,
    title: baseName,
    subject: '未设置',
    full_score: 100,
    status: 'draft',
    draft: JSON.stringify({ questions: [] }),
    source_file_id: file.id,
  });
  const job = await insert<Row>('parse_jobs', {
    id: uuidv7(),
    paper_id: paperId,
    file_id: file.id,
    status: 'queued',
    progress: 0,
    steps: JSON.stringify([{ name: 'uploaded', at: new Date().toISOString() }]),
  });
  await insert('jobs', {
    id: uuidv7(),
    type: 'parse_paper',
    payload: { parseJobId: job.id, paperId, fileId: file.id },
    status: 'queued',
  });
  await tx(async (client) => {
    await auditInTx(client, {
      schoolId: opts.schoolId,
      actorId: opts.ownerId,
      actorRole: 'teacher',
      action: 'paper.upload',
      objectType: 'paper',
      objectId: paperId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { filename: opts.filename, size: opts.buffer.length },
    });
  });
  return { paperId, fileId: file.id, parseJobId: job.id, paper };
}

/** Worker：解析试卷（docx / 文字型 PDF） */
export async function runParseJob(parseJobId: string): Promise<void> {
  const job = await one<Row>('SELECT * FROM parse_jobs WHERE id = $1', [parseJobId]);
  if (!job) throw new Error('解析任务不存在');
  if (job.status === 'succeeded') return;
  await q("UPDATE parse_jobs SET status='running', started_at=now(), progress=10 WHERE id=$1", [parseJobId]);

  try {
    const file = await one<Row>('SELECT * FROM files WHERE id = $1', [job.file_id]);
    if (!file) throw new Error('源文件不存在');
    const buffer = await storage().get(file.storage_key);
    let text = '';
    const parseWarnings: string[] = [];
    if (file.filename.toLowerCase().endsWith('.docx')) {
      const result = await mammoth.extractRawText({ buffer });
      text = result.value;
      const info = inspectDocx(buffer);
      if (info.formulas > 0) {
        parseWarnings.push(`检测到 ${info.formulas} 处 Word 公式，纯文本解析无法还原，请在题干中人工补全`);
      }
      if (info.images > 0) {
        parseWarnings.push(`检测到 ${info.images} 张图片（公式/图形），未进入文本，请逐题核对题干`);
      }
    } else {
      const extracted = await extractPdfText(buffer);
      text = extracted.text;
      if (extracted.images > 0) {
        parseWarnings.push(`检测到 ${extracted.images} 个图片对象，若其中包含公式/图形，请逐题核对题干`);
      }
    }
    await q("UPDATE parse_jobs SET progress=55, steps=$2::jsonb WHERE id=$1", [
      parseJobId,
      JSON.stringify([
        { name: 'uploaded', at: new Date().toISOString() },
        { name: 'text_extracted', chars: text.length, at: new Date().toISOString() },
      ]),
    ]);
    if (text.trim().length < 20) {
      await q("UPDATE parse_jobs SET status='failed', error_code='SCANNED_PDF_UNSUPPORTED', progress=100, finished_at=now() WHERE id=$1", [
        parseJobId,
      ]);
      return;
    }
    const parsed = parsePaperText(text);
    const draftQuestions = toDraftQuestions(parsed);
    const missingScores = draftQuestions.filter((d) => !(Number(d.score) > 0)).length;
    if (missingScores > 0) {
      parseWarnings.push(`有 ${missingScores} 题未识别到分值，已留空并高亮待填，请逐题补全`);
    }
    await q("UPDATE parse_jobs SET progress=85 WHERE id=$1", [parseJobId]);
    await q('UPDATE papers SET draft = $2, updated_at = now(), version = version + 1 WHERE id = $1', [
      job.paper_id,
      JSON.stringify({
        questions: draftQuestions,
        parseNote: `识别 ${draftQuestions.length} 题，请在校对页确认`,
        parseWarnings,
      }),
    ]);
    await q("UPDATE parse_jobs SET status='succeeded', progress=100, finished_at=now(), steps=$2::jsonb WHERE id=$1", [
      parseJobId,
      JSON.stringify([
        { name: 'uploaded', at: new Date().toISOString() },
        { name: 'text_extracted', chars: text.length, at: new Date().toISOString() },
        { name: 'questions_split', count: draftQuestions.length, at: new Date().toISOString() },
        { name: 'draft_saved', at: new Date().toISOString() },
      ]),
    ]);
  } catch (err) {
    await q("UPDATE parse_jobs SET status='failed', error_code=$2, progress=100, finished_at=now() WHERE id=$1", [
      parseJobId,
      (err as Error).message.slice(0, 120),
    ]);
    throw err;
  }
}

export async function getPaper(paperId: string, ownerId?: string) {
  const paper = await one<Row>('SELECT * FROM papers WHERE id = $1', [paperId]);
  if (!paper) throw errors.notFound('试卷不存在');
  if (ownerId && paper.owner_id !== ownerId) throw errors.forbidden('无权访问该试卷');
  const drafts = (paper.draft?.questions ?? []) as DraftQuestion[];
  const questions = drafts.map((d) => ({
    ...d,
    score: Number(d.score),
    rubrics: (d.rubrics ?? []).map((r, idx) => ({ ...r, seq: idx + 1, score: Number(r.score) })),
  }));
  return {
    id: paper.id,
    title: paper.title,
    subject: paper.subject,
    fullScore: Number(paper.full_score),
    status: paper.status,
    version: paper.version,
    currentVersionId: paper.current_version_id,
    sourceFileId: paper.source_file_id,
    draft: { questions, parseNote: paper.draft?.parseNote ?? null, parseWarnings: paper.draft?.parseWarnings ?? [] },
    updatedAt: toIso(paper.updated_at),
  };
}

export async function savePaperDraft(opts: {
  paperId: string;
  actorId: string;
  actorRole: string;
  title?: string;
  subject?: string;
  fullScore?: number;
  questions: DraftQuestion[];
  version: number;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const paper = await one<Row>('SELECT * FROM papers WHERE id = $1 FOR UPDATE', [opts.paperId], client);
    if (!paper) throw errors.notFound('试卷不存在');
    if (paper.status === 'locked') throw errors.conflict('PAPER_INVALID', '试卷已锁定，请新建版本');
    // 只有草稿可编辑；已启用版本不可变，需先「新建版本」复制草稿
    if (paper.status !== 'draft') throw errors.conflict('PAPER_NOT_DRAFT', '试卷已启用，请新建版本后再修改');
    if (Number(paper.version) !== Number(opts.version)) {
      throw errors.conflict('VERSION_CONFLICT', '试卷已被修改，请刷新后重试');
    }
    const fullScore = opts.fullScore ?? Number(paper.full_score);
    const normalized = (opts.questions ?? []).map((q2, idx) => ({
      ...q2,
      tempId: q2.tempId || `q_${idx + 1}`,
      no: idx + 1,
      score: Number(q2.score),
      rubrics: (q2.rubrics ?? []).map((r) => ({ description: r.description, score: Number(r.score) })),
    }));
    await client.query(
      `UPDATE papers SET title = $2, subject = $3, full_score = $4, draft = $5, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [
        opts.paperId,
        opts.title ?? paper.title,
        opts.subject ?? paper.subject,
        fullScore,
        JSON.stringify({
          questions: normalized,
          parseNote: paper.draft?.parseNote ?? null,
          parseWarnings: paper.draft?.parseWarnings ?? [],
        }),
      ],
    );
    await auditInTx(client, {
      schoolId: paper.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'paper.draft_save',
      objectType: 'paper',
      objectId: opts.paperId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { questionCount: normalized.length, fullScore },
    });
    return { version: Number(paper.version) + 1 };
  });
}

export async function validatePaper(paperId: string) {
  const paper = await one<Row>('SELECT * FROM papers WHERE id = $1', [paperId]);
  if (!paper) throw errors.notFound('试卷不存在');
  return validateDraft(paper.draft as PaperDraft, Number(paper.full_score));
}

/** 生成不可变版本（R-26） */
export async function enablePaper(opts: {
  paperId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const paper = await one<Row>('SELECT * FROM papers WHERE id = $1 FOR UPDATE', [opts.paperId], client);
    if (!paper) throw errors.notFound('试卷不存在');
    if (paper.status === 'locked') throw errors.conflict('PAPER_INVALID', '试卷已被考试引用并锁定');
    const draft = paper.draft as PaperDraft;
    const validation = validateDraft(draft, Number(paper.full_score));
    if (validation.blockers.length > 0) {
      throw errors.validation('试卷校验未通过', { blockers: validation.blockers, warnings: validation.warnings });
    }
    const versionNo = Number(
      (await one<{ v: number }>('SELECT COALESCE(MAX(version_no),0) + 1 AS v FROM paper_versions WHERE paper_id = $1', [
        opts.paperId,
      ], client))?.v ?? 1,
    );
    const versionId = uuidv7();
    // 先建版本行以满足题目外键；题目落库后再回填内容哈希
    await insert(
      'paper_versions',
      {
        id: versionId,
        paper_id: opts.paperId,
        version_no: versionNo,
        status: 'ready',
        full_score: Number(paper.full_score),
        question_count: draft.questions.length,
        content_hash: 'sha256:pending',
        source_file_id: paper.source_file_id,
        created_by: opts.actorId,
      },
      client,
    );
    const questionRows: Row[] = [];
    const rubricMap = new Map<string, Row[]>();
    for (const dq of draft.questions) {
      const qid = uuidv7();
      const row = await insert<Row>(
        'questions',
        {
          id: qid,
          paper_version_id: versionId,
          no: dq.no,
          type: dq.type,
          stem: dq.stem,
          options: JSON.stringify(dq.options ?? []),
          answer: JSON.stringify(dq.answer ?? null),
          score: Number(dq.score),
          analysis: dq.analysis ?? '',
          scoring_mode: OBJECTIVE_TYPES.has(dq.type) ? 'auto' : 'rubric',
          allow_partial: Boolean(dq.allowPartial),
          fill_config: JSON.stringify(dq.fillConfig ?? {}),
          source: 'upload',
        },
        client,
      );
      questionRows.push(row);
      const rubrics: Row[] = [];
      for (const [idx, r] of (dq.rubrics ?? []).entries()) {
        const rr = await insert<Row>(
          'rubrics',
          {
            id: uuidv7(),
            question_id: qid,
            seq: idx + 1,
            description: r.description,
            score: Number(r.score),
          },
          client,
        );
        rubrics.push(rr);
      }
      rubricMap.set(qid, rubrics);
    }
    const hash = paperHash(questionRows, rubricMap);
    await client.query('UPDATE paper_versions SET content_hash = $2 WHERE id = $1', [versionId, hash]);
    await client.query(
      "UPDATE papers SET status = 'ready', current_version_id = $2, updated_at = now(), version = version + 1 WHERE id = $1",
      [opts.paperId, versionId],
    );
    await auditInTx(client, {
      schoolId: paper.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'paper.enable',
      objectType: 'paper',
      objectId: opts.paperId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { versionId, versionNo, contentHash: hash, questionCount: questionRows.length },
    });
    return { versionId, versionNo, contentHash: hash, questionCount: questionRows.length };
  });
}

/** 新版版本：从当前版本复制为草稿，不影响已发布考试与旧版本 */
export async function reopenPaper(opts: {
  paperId: string;
  actorId: string;
  actorRole: string;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const paper = await one<Row>('SELECT * FROM papers WHERE id = $1 FOR UPDATE', [opts.paperId], client);
    if (!paper) throw errors.notFound('试卷不存在');
    if (!paper.current_version_id) throw errors.validation('试卷尚未启用');
    const questions = await q<Row>('SELECT * FROM questions WHERE paper_version_id = $1 ORDER BY no', [
      paper.current_version_id,
    ], client);
    const rubrics = await q<Row>('SELECT * FROM rubrics WHERE question_id = ANY($1::uuid[]) ORDER BY seq', [
      questions.map((x) => x.id),
    ], client);
    const draftQuestions: DraftQuestion[] = questions.map((qq, idx) => ({
      tempId: `q_${idx + 1}`,
      no: qq.no,
      type: qq.type,
      stem: qq.stem,
      options: qq.options,
      answer: qq.answer,
      analysis: qq.analysis ?? '',
      score: Number(qq.score),
      allowPartial: qq.allow_partial,
      fillConfig: qq.fill_config ?? {},
      rubrics: rubrics.filter((r) => r.question_id === qq.id).map((r) => ({ description: r.description, score: Number(r.score) })),
    }));
    await client.query(
      "UPDATE papers SET status = 'draft', draft = $2, version = version + 1, updated_at = now() WHERE id = $1",
      [paper.id, JSON.stringify({ questions: draftQuestions, parseNote: '由当前版本复制，新建版本不影响已发布考试' })],
    );
    await auditInTx(client, {
      schoolId: paper.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'paper.reopen',
      objectType: 'paper',
      objectId: paper.id,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { fromVersionId: paper.current_version_id },
    });
    return { version: Number(paper.version) + 1 };
  });
}

export async function listPapers(actorId: string, role: string) {
  const rows =
    role === 'school_admin' || role === 'super_admin'
      ? await q<Row>('SELECT * FROM papers ORDER BY created_at DESC')
      : await q<Row>('SELECT * FROM papers WHERE owner_id = $1 ORDER BY created_at DESC', [actorId]);
  return rows.map((p) => ({
    id: p.id,
    title: p.title,
    subject: p.subject,
    fullScore: Number(p.full_score),
    status: p.status,
    questionCount: (p.draft?.questions ?? []).length,
    currentVersionId: p.current_version_id,
    updatedAt: toIso(p.updated_at),
  }));
}

export async function parseJobStatus(jobId: string) {
  const job = await one<Row>('SELECT * FROM parse_jobs WHERE id = $1', [jobId]);
  if (!job) throw errors.notFound('解析任务不存在');
  return {
    id: job.id,
    paperId: job.paper_id,
    status: job.status,
    progress: job.progress,
    steps: job.steps ?? [],
    errorCode: job.error_code,
    startedAt: toIso(job.started_at),
    finishedAt: toIso(job.finished_at),
  };
}

export async function versionDetail(versionId: string) {
  const version = await one<Row>('SELECT * FROM paper_versions WHERE id = $1', [versionId]);
  if (!version) throw errors.notFound('试卷版本不存在');
  const questions = await q<Row>('SELECT * FROM questions WHERE paper_version_id = $1 ORDER BY no', [versionId]);
  const rubrics = await q<Row>('SELECT * FROM rubrics WHERE question_id = ANY($1::uuid[]) ORDER BY seq', [
    questions.map((x) => x.id),
  ]);
  const paper = await one<Row>('SELECT * FROM papers WHERE id = $1', [version.paper_id]);
  return {
    id: version.id,
    paperId: version.paper_id,
    title: paper?.title ?? '',
    subject: paper?.subject ?? '',
    versionNo: version.version_no,
    status: version.status,
    fullScore: Number(version.full_score),
    questionCount: version.question_count,
    contentHash: version.content_hash,
    questions: questions.map((qq) => ({
      id: qq.id,
      no: qq.no,
      type: qq.type,
      stem: qq.stem,
      options: qq.options,
      answer: qq.answer,
      score: Number(qq.score),
      analysis: qq.analysis,
      rubrics: rubrics.filter((r) => r.question_id === qq.id).map((r) => ({
        id: r.id,
        seq: r.seq,
        description: r.description,
        score: Number(r.score),
      })),
    })),
  };
}

/** 仅草稿可改采分点；已启用/锁定版本 403（AC-T2-01） */
export async function updateVersionRubrics(opts: {
  versionId: string;
  actorId: string;
  actorRole: string;
  questionId: string;
  rubrics: Array<{ description: string; score: number }>;
  ip?: string | null;
  requestId?: string | null;
}) {
  return tx(async (client) => {
    const version = await one<Row>('SELECT * FROM paper_versions WHERE id = $1', [opts.versionId], client);
    if (!version) throw errors.notFound('试卷版本不存在');
    if (version.status !== 'draft') {
      throw errors.forbidden('试卷版本已启用，采分点不可修改；请新建版本');
    }
    const question = await one<Row>('SELECT * FROM questions WHERE id = $1 AND paper_version_id = $2', [
      opts.questionId,
      opts.versionId,
    ], client);
    if (!question) throw errors.notFound('题目不存在');
    const sum = opts.rubrics.reduce((a, r) => a + Number(r.score), 0);
    if (Math.abs(sum - Number(question.score)) > 0.001) {
      throw errors.validation(`采分点合计 ${sum} 分与题分 ${Number(question.score)} 分不一致`);
    }
    await client.query('DELETE FROM rubrics WHERE question_id = $1', [opts.questionId]);
    for (const [idx, r] of opts.rubrics.entries()) {
      await insert(
        'rubrics',
        { id: uuidv7(), question_id: opts.questionId, seq: idx + 1, description: r.description, score: Number(r.score) },
        client,
      );
    }
    const paper = await one<Row>('SELECT * FROM papers WHERE id = $1', [version.paper_id], client);
    await auditInTx(client, {
      schoolId: paper!.school_id,
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      action: 'paper.rubric_update',
      objectType: 'question',
      objectId: opts.questionId,
      ip: opts.ip,
      requestId: opts.requestId,
      after: { rubrics: opts.rubrics },
    });
    return { ok: true };
  });
}

export { paperHash };
