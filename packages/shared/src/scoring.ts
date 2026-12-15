/**
 * 客观题判分纯函数（附录 A）
 * 不依赖数据库与框架，可独立单测；scoringRuleVersion 用于追溯规则版本。
 *
 * 覆盖：单选、多选、判断、填空。
 * 主观题（分析/综合/程序设计）返回 null，由采分点 + AI 建议 + 教师确认处理。
 */

export const SCORING_RULE_VERSION = 'scoring@1.0.0';

export type QuestionType =
  | 'single'
  | 'multiple'
  | 'judge'
  | 'fill'
  | 'analysis'
  | 'comprehensive'
  | 'program';

export interface FillConfig {
  ignoreCase?: boolean;
  /** 数值题容差，如 0.01 */
  numericTolerance?: number;
  /** 数值题单位，匹配时去除 */
  unit?: string;
}

export interface ScoreQuestion {
  type: QuestionType;
  score: number;
  answer: unknown;
  /** 多选漏选是否按命中比例得分（默认关闭） */
  allowPartial?: boolean;
  fillConfig?: FillConfig;
}

export interface ScoreDetail {
  blank?: number;
  expected?: string;
  got?: string;
  hit?: boolean;
}

export interface ScoreResult {
  score: number;
  maxScore: number;
  correct: boolean;
  detail: ScoreDetail[];
}

export function isObjectiveType(type: QuestionType): boolean {
  return type === 'single' || type === 'multiple' || type === 'judge' || type === 'fill';
}

const PUNCT_MAP: Array<[RegExp, string]> = [
  [/[，、]/g, ','],
  [/[。]/g, '.'],
  [/[；]/g, ';'],
  [/[：]/g, ':'],
  [/[！]/g, '!'],
  [/[？]/g, '?'],
  [/[（]/g, '('],
  [/[）]/g, ')'],
  [/[“”„]/g, '"'],
  [/[‘’]/g, "'"],
  [/[【〔]/g, '['],
  [/[】〕]/g, ']'],
  [/[－—–]/g, '-'],
  [/[～]/g, '~'],
];

/** 归一化文本：NFKC、去首尾空白、标点统一、可选忽略大小写 */
export function normalizeText(input: unknown, ignoreCase = false): string {
  if (input === null || input === undefined) return '';
  let s = String(input).normalize('NFKC').trim();
  for (const [re, rep] of PUNCT_MAP) s = s.replace(re, rep);
  s = s.replace(/\s+/g, ' ');
  if (ignoreCase) s = s.toLowerCase();
  return s;
}

function normalizeOptionKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => normalizeText(v).trim().toUpperCase()).filter(Boolean);
  if (typeof value === 'string') {
    // 先做全角/标点归一化，再按选项分隔符切分
    return normalizeText(value)
      .split(/[,;\s]+/)
      .map((v) => v.trim().toUpperCase())
      .filter(Boolean);
  }
  return [];
}

const TRUE_WORDS = new Set(['t', 'true', '1', '对', '正确', '是', '√', 'yes', 'y']);
const FALSE_WORDS = new Set(['f', 'false', '0', '错', '错误', '否', '×', 'no', 'n']);

export function normalizeJudge(value: unknown): 'T' | 'F' | '' {
  if (typeof value === 'boolean') return value ? 'T' : 'F';
  if (value === 1) return 'T';
  if (value === 0) return 'F';
  const s = normalizeText(value, true);
  if (TRUE_WORDS.has(s)) return 'T';
  if (FALSE_WORDS.has(s)) return 'F';
  return '';
}

function splitSynonyms(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  return String(raw)
    .split('|')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function parseNumeric(raw: string, cfg: FillConfig): number | null {
  let s = raw;
  if (cfg.unit) s = s.replace(new RegExp(escapeRegExp(cfg.unit), 'gi'), '');
  s = s.replace(/[,\s]/g, '');
  if (!/^[-+]?(\d+(\.\d+)?|\.\d+)$/.test(s)) return null;
  return Number(s);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchBlank(studentRaw: unknown, correctRaw: unknown, cfg: FillConfig): boolean {
  const ignoreCase = cfg.ignoreCase ?? false;
  const candidates = splitSynonyms(correctRaw);
  const student = normalizeText(studentRaw, ignoreCase);
  if (student.length === 0) return false;

  // 数值题：按容差比较
  if (cfg.numericTolerance !== undefined && cfg.numericTolerance !== null) {
    const sv = parseNumeric(student, cfg);
    if (sv !== null) {
      for (const c of candidates) {
        const cv = parseNumeric(normalizeText(c, ignoreCase), cfg);
        if (cv !== null && Math.abs(sv - cv) <= cfg.numericTolerance + 1e-12) return true;
      }
    }
  }

  for (const c of candidates) {
    if (normalizeText(c, ignoreCase) === student) return true;
  }
  return false;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * 计算单题得分。
 * - 主观题返回 null（交由采分点评分）。
 * - 空答一律 0 分。
 */
export function scoreQuestion(q: ScoreQuestion, rawAnswer: unknown): ScoreResult | null {
  const maxScore = Number(q.score) || 0;
  if (!isObjectiveType(q.type)) return null;

  if (q.type === 'single') {
    const expected = normalizeOptionKeys(q.answer)[0] ?? '';
    const got = normalizeOptionKeys(rawAnswer)[0] ?? '';
    const hit = expected !== '' && got === expected;
    return {
      score: hit ? maxScore : 0,
      maxScore,
      correct: hit,
      detail: [{ expected, got, hit }],
    };
  }

  if (q.type === 'multiple') {
    const expected = Array.from(new Set(normalizeOptionKeys(q.answer))).sort();
    const got = Array.from(new Set(normalizeOptionKeys(rawAnswer))).sort();
    const hitAll = expected.length > 0 && expected.length === got.length && expected.every((v, i) => v === got[i]);
    if (hitAll) {
      return { score: maxScore, maxScore, correct: true, detail: [{ expected: expected.join(','), got: got.join(','), hit: true }] };
    }
    // 漏选得半分（按命中比例）：只在没有错选时生效，默认关闭
    const hasWrong = got.some((g) => !expected.includes(g));
    const hits = got.filter((g) => expected.includes(g)).length;
    if (q.allowPartial && !hasWrong && hits > 0 && expected.length > 0) {
      const partial = round2((hits / expected.length) * maxScore);
      return {
        score: partial,
        maxScore,
        correct: false,
        detail: [{ expected: expected.join(','), got: got.join(','), hit: false }],
      };
    }
    return {
      score: 0,
      maxScore,
      correct: false,
      detail: [{ expected: expected.join(','), got: got.join(','), hit: false }],
    };
  }

  if (q.type === 'judge') {
    const expected = normalizeJudge(q.answer);
    const got = normalizeJudge(rawAnswer);
    const hit = expected !== '' && got === expected;
    return { score: hit ? maxScore : 0, maxScore, correct: hit, detail: [{ expected, got, hit }] };
  }

  // 填空：按空计分，空序固定
  const cfg = q.fillConfig ?? {};
  const expectedBlanks = Array.isArray(q.answer) ? q.answer : [q.answer];
  const gotBlanks = Array.isArray(rawAnswer) ? rawAnswer : rawAnswer === null || rawAnswer === undefined || rawAnswer === '' ? [] : [rawAnswer];
  const blankCount = expectedBlanks.length;
  const per = blankCount > 0 ? round2(maxScore / blankCount) : 0;
  // 末空静态补足差值，保证全对时合计等于题分（与已得分无关）
  const lastBlankScore = blankCount > 0 ? round2(maxScore - per * (blankCount - 1)) : 0;
  let score = 0;
  const detail: ScoreDetail[] = [];
  for (let i = 0; i < blankCount; i += 1) {
    const hit = matchBlank(gotBlanks[i], expectedBlanks[i], cfg);
    const blankScore = hit ? (i === blankCount - 1 ? lastBlankScore : per) : 0;
    if (hit) score = round2(score + blankScore);
    detail.push({ blank: i + 1, expected: splitSynonyms(expectedBlanks[i]).join(' | '), got: String(gotBlanks[i] ?? ''), hit });
  }
  return { score, maxScore, correct: score === maxScore, detail };
}

/** 主观题总分为已确认题目分之和 */
export function sumScores(values: Array<number | null | undefined>): number {
  return round2(values.reduce<number>((acc, v) => acc + (typeof v === 'number' && Number.isFinite(v) ? v : 0), 0));
}

/** 差异比例 = |教师分 - AI 建议分| / 题分 */
export function diffRatio(teacherScore: number, aiScore: number, maxScore: number): number {
  if (!maxScore) return 0;
  return Math.round((Math.abs(teacherScore - aiScore) / maxScore) * 10000) / 10000;
}
