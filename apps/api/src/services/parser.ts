import type { QuestionType } from '@exam/shared';

export interface ParsedQuestion {
  no: number;
  type: QuestionType;
  stem: string;
  options: Array<{ key: string; text: string }>;
  answer: unknown;
  analysis: string;
  /** 未识别到分值时记为 0，由校对页高亮待填，绝不静默赋默认分 */
  score: number;
  allowPartial: boolean;
  fillConfig: Record<string, unknown>;
  rubrics: Array<{ description: string; score: number }>;
}

interface SectionInfo {
  type?: QuestionType;
  scorePerQuestion?: number;
}

const SECTION_PATTERNS: Array<{ re: RegExp; type: QuestionType }> = [
  { re: /多项选择|多选题|多选/, type: 'multiple' },
  { re: /单项选择|单选题|单选/, type: 'single' },
  { re: /判断/, type: 'judge' },
  { re: /填空/, type: 'fill' },
  { re: /程序设计|编程题|程序题/, type: 'program' },
  { re: /综合/, type: 'comprehensive' },
  { re: /分析|简答|问答|论述/, type: 'analysis' },
];

const CIRCLED_NUMBERS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

function circledToNumber(ch: string): number | null {
  const idx = CIRCLED_NUMBERS.indexOf(ch);
  return idx >= 0 ? idx + 1 : null;
}

function detectSectionType(line: string): QuestionType | undefined {
  const isSectionHeader =
    /^\s*第?[一二三四五六七八九十]+\s*[、.．)）]/.test(line) ||
    /^\s*[（(]\s*[一二三四五六七八九十]+\s*[)）]/.test(line) ||
    /^\s*第[一二三四五六七八九十]+部分/.test(line);
  if (!isSectionHeader) return undefined;
  for (const p of SECTION_PATTERNS) if (p.re.test(line)) return p.type;
  return undefined;
}

function sectionScore(line: string): number | undefined {
  const m = line.match(/(?:每(?:小)?题|每小题)\s*(\d+(?:\.\d+)?)\s*分/);
  return m ? Number(m[1]) : undefined;
}

/**
 * 分值标记：括号/方括号内包含“分”即可，允许“（5分，填空题）”这类附加说明。
 */
function extractScore(text: string): number | undefined {
  const patterns = [
    /[（(]\s*(\d+(?:\.\d+)?)\s*分[^）)]*[)）]/,
    /[【[]\s*(\d+(?:\.\d+)?)\s*分[^】\]]*[】\]]/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function stripScoreMarkers(text: string): string {
  return text
    .replace(/[（(]\s*\d+(?:\.\d+)?\s*分[^）)]*[)）]/g, '')
    .replace(/[【[]\s*\d+(?:\.\d+)?\s*分[^】\]]*[】\]]/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .trim();
}

/** 识别手工编号：1. / 1、/ （2） / ② / 第 3 题 */
function matchQuestionStart(line: string): { no: number; header: string } | null {
  if (/^\s*[A-H]\s*[.、．)]/.test(line)) return null;

  let m = line.match(/^\s*(\d{1,3})\s*[.、．)]\s*(.+)$/);
  if (m && m[2].trim()) return { no: Number(m[1]), header: m[2] };

  m = line.match(/^\s*[（(]\s*(\d{1,3})\s*[)）]\s*(.+)$/);
  if (m && m[2].trim()) return { no: Number(m[1]), header: m[2] };

  m = line.match(/^\s*([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*(.+)$/);
  if (m) {
    const no = circledToNumber(m[1]);
    if (no && m[2].trim()) return { no, header: m[2] };
  }

  m = line.match(/^\s*第\s*(\d{1,3})\s*题\s*[.、．:：]?\s*(.+)$/);
  if (m && m[2].trim()) return { no: Number(m[1]), header: m[2] };

  return null;
}

/**
 * 题型判定：题目内显式标注（填空/判断/多选/简答）优先于章节题型，
 * 这样“选择题”章节中混排的填空题也能被正确识别。
 */
function resolveType(header: string, sectionType?: QuestionType): QuestionType {
  const compact = header.replace(/\s+/g, '');
  if (/填空题?|（填空）|\(填空\)/.test(compact)) return 'fill';
  if (/^判断(题)?[:：]/.test(compact) || /（判断题）|\(判断题\)/.test(compact)) return 'judge';
  if (/多项选择|多选题|多选/.test(compact)) return 'multiple';
  if (/^(简答|论述|问答|分析)/.test(compact) || /（简答题）|\(简答题\)/.test(compact)) return 'analysis';
  return sectionType ?? 'single';
}

function extractAnswer(text: string): { answer: string | null; analysis: string | null } {
  let answer: string | null = null;
  let analysis: string | null = null;
  const answerMatch = text.match(/(?:参考)?答案\s*[：:]\s*([\s\S]*?)(?=(?:解析|评分说明|评分标准)\s*[：:]|$)/);
  if (answerMatch) answer = answerMatch[1].trim();
  const analysisMatch = text.match(/(?:解析|评分说明|评分标准)\s*[：:]\s*([\s\S]*)$/);
  if (analysisMatch) analysis = analysisMatch[1].trim();
  return { answer, analysis };
}

function optionKeyToAnswer(type: QuestionType, raw: string): unknown {
  if (type === 'single') {
    const m = raw.match(/[A-H]/i);
    return m ? m[0].toUpperCase() : raw.trim();
  }
  if (type === 'multiple') {
    const letters = raw.toUpperCase().match(/[A-H]/g) ?? [];
    return Array.from(new Set(letters));
  }
  if (type === 'judge') {
    if (/^(对|正确|是|T|√|true)/i.test(raw.trim())) return 'T';
    if (/^(错|错误|否|F|×|false)/i.test(raw.trim())) return 'F';
    return raw.trim();
  }
  if (type === 'fill') {
    // 多个空用 | 分隔；答案整体再按 `|` 的同义答案规则交给判分函数
    const parts = raw
      .split(/[；;\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length > 1 ? parts : [raw.trim()];
  }
  return raw.trim();
}

/**
 * 规则解析：从 docx/PDF 文本层切题。
 * 解析是“辅助 + 人工校对”，最终以 T1 校对页确认结果为准（R-27）。
 */
export function parsePaperText(rawText: string): ParsedQuestion[] {
  const lines = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\u00a0/g, ' ').trimEnd());

  const questions: ParsedQuestion[] = [];
  let current: ParsedQuestion | null = null;
  let currentLines: string[] = [];
  let section: SectionInfo = {};
  let lastOption: { key: string; text: string } | null = null;

  const flush = () => {
    if (!current) return;
    const joined = currentLines.join('\n');
    const cleaned = joined
      .replace(/(?:参考)?答案\s*[：:][\s\S]*$/m, '')
      .replace(/(?:解析|评分说明|评分标准)\s*[：:][\s\S]*$/m, '');
    const { answer, analysis } = extractAnswer(joined);
    current.stem = stripScoreMarkers(
      cleaned
        .split('\n')
        .filter((l) => !/^\s*[A-H]\s*[.、．)]/.test(l))
        .join('\n')
        .trim(),
    );
    if (answer) current.answer = optionKeyToAnswer(current.type, answer);
    if (analysis) current.analysis = analysis;
    questions.push(current);
    current = null;
    currentLines = [];
    lastOption = null;
  };

  for (const line of lines) {
    if (!line.trim()) {
      if (current) currentLines.push('');
      continue;
    }

    const sectionType = detectSectionType(line);
    if (sectionType && !matchQuestionStart(line)) {
      section = { type: sectionType, scorePerQuestion: sectionScore(line) };
      continue;
    }

    const start = matchQuestionStart(line);
    if (start) {
      flush();
      // 分值缺失时保持 0，由校对页高亮待填（R-27，禁止默认 5 分）
      const score = extractScore(start.header) ?? section.scorePerQuestion ?? 0;
      current = {
        no: start.no,
        type: resolveType(start.header, section.type),
        stem: '',
        options: [],
        answer: null,
        analysis: '',
        score,
        allowPartial: false,
        fillConfig: {},
        rubrics: [],
      };
      currentLines = [start.header];
      continue;
    }

    if (!current) continue;

    // 答案与解析行必须先于选项续行识别，避免被拼接到最后一个选项
    if (/^(?:参考)?答案\s*[：:]/.test(line) || /^(解析|评分说明|评分标准)\s*[：:]/.test(line)) {
      currentLines.push(line);
      lastOption = null;
      continue;
    }

    const optMatch = line.match(/^\s*([A-H])\s*[.、．)]\s*(.+)$/);
    if (optMatch) {
      lastOption = { key: optMatch[1].toUpperCase(), text: optMatch[2].trim() };
      current.options.push(lastOption);
      continue;
    }

    // 续行：接在上一选项或题干之后
    if (lastOption) lastOption.text += line.trim();
    else currentLines.push(line.trim());
  }
  flush();

  for (const q of questions) {
    if (q.options.length >= 2 && (q.type === 'single' || q.type === 'multiple')) {
      // 题型已由 section 决定；若未标注 section，根据选项推断为单选
    } else if (q.type === 'single' && q.options.length === 0) {
      q.type = 'analysis';
    }
    if (q.type === 'fill' && Array.isArray(q.answer) && q.answer.length > 1) {
      q.fillConfig = { ignoreCase: true };
    }
    if (q.analysis) q.options = q.options.filter((o) => !/^解析/.test(o.text));
  }

  return questions;
}

/** 将解析结果转成可编辑草稿结构 */
export function toDraftQuestions(questions: ParsedQuestion[]) {
  return questions
    .sort((a, b) => a.no - b.no)
    .map((q, idx) => ({
      tempId: `q_${idx + 1}`,
      no: idx + 1,
      type: q.type,
      stem: q.stem || `第 ${idx + 1} 题（待补充题干）`,
      options: q.options,
      answer: q.answer,
      analysis: q.analysis ?? '',
      score: q.score,
      allowPartial: q.allowPartial ?? false,
      fillConfig: q.fillConfig ?? {},
      rubrics: [] as Array<{ description: string; score: number }>,
    }));
}
