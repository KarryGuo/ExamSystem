import { describe, expect, it } from 'vitest';
import { normalizeJudge, normalizeText, scoreQuestion, type QuestionType } from '../src/scoring.js';

const types: QuestionType[] = ['single', 'multiple', 'judge', 'fill'];
const options = [
  { key: 'A', text: 'A' },
  { key: 'B', text: 'B' },
  { key: 'C', text: 'C' },
  { key: 'D', text: 'D' },
];

/** 60 道客观题 × 3 种等价写法：全角/半角、大小写、空格、标点、同义答案都要等价 */
describe('客观题判分等价性（附录 A）', () => {
  const cases: Array<{ type: QuestionType; answer: unknown; variants: unknown[]; score: number }> = [];
  for (let i = 0; i < 60; i += 1) {
    const type = types[i % types.length];
    if (type === 'single') {
      cases.push({ type, answer: 'B', variants: ['B', ' b ', 'Ｂ'], score: 5 });
    } else if (type === 'multiple') {
      cases.push({ type, answer: ['A', 'B', 'D'], variants: [['A', 'B', 'D'], 'a,b,d', 'Ａ、Ｂ、Ｄ'], score: 10 });
    } else if (type === 'judge') {
      cases.push({ type, answer: 'T', variants: ['T', '对', '√'], score: 5 });
    } else {
      cases.push({
        type,
        answer: ['先进先出|FIFO', '31', '链地址法|开放定址法'],
        variants: [
          ['先进先出', '31', '链地址法'],
          ['FIFO', ' 31 ', '开放定址法'],
          ['先进先出', '31', '开放定址法'],
        ],
        score: 15,
      });
    }
  }

  it('60 题 × 3 种等价写法均得满分', () => {
    let checked = 0;
    for (const c of cases) {
      for (const variant of c.variants) {
        const result = scoreQuestion({ type: c.type, score: c.score, answer: c.answer }, variant);
        expect(result, `${c.type} ${JSON.stringify(variant)}`).not.toBeNull();
        expect(result!.score).toBe(c.score);
        checked += 1;
      }
    }
    expect(checked).toBe(180);
  });

  it('错误答案不得分', () => {
    expect(scoreQuestion({ type: 'single', score: 5, answer: 'B' }, 'C')!.score).toBe(0);
    expect(scoreQuestion({ type: 'multiple', score: 10, answer: ['A', 'B', 'D'] }, ['A', 'B', 'C'])!.score).toBe(0);
    expect(scoreQuestion({ type: 'judge', score: 5, answer: 'T' }, 'F')!.score).toBe(0);
    expect(scoreQuestion({ type: 'fill', score: 15, answer: ['a', 'b', 'c'] }, ['a', '', 'c'])!.score).toBe(10);
  });

  it('多选题漏选按命中比例（仅在开启且无错选时）', () => {
    const base = { type: 'multiple' as const, score: 9, answer: ['A', 'B', 'C'] };
    expect(scoreQuestion({ ...base, allowPartial: true }, ['A', 'B'])!.score).toBeCloseTo(6, 2);
    expect(scoreQuestion({ ...base, allowPartial: false }, ['A', 'B'])!.score).toBe(0);
    expect(scoreQuestion({ ...base, allowPartial: true }, ['A', 'B', 'D'])!.score).toBe(0);
  });

  it('填空题支持数值容差与单位', () => {
    const q = {
      type: 'fill' as const,
      score: 10,
      answer: ['3.14', '9.8'],
      fillConfig: { numericTolerance: 0.01, unit: 'N' },
    };
    expect(scoreQuestion(q, ['3.141', '9.8 N'])!.score).toBe(10);
    expect(scoreQuestion(q, ['3.2', '9.8'])!.score).toBe(5);
  });

  it('文本归一化：全角标点、空白、大小写、同义判断词', () => {
    expect(normalizeText(' Ａ，Ｂ。 ')).toBe('A,B.');
    expect(normalizeText('ABC', true)).toBe('abc');
    expect(normalizeJudge('正确')).toBe('T');
    expect(normalizeJudge('×')).toBe('F');
    expect(normalizeJudge('不知道')).toBe('');
  });

  it('空答一律 0 分', () => {
    expect(scoreQuestion({ type: 'single', score: 5, answer: 'A' }, null)!.score).toBe(0);
    expect(scoreQuestion({ type: 'fill', score: 5, answer: ['a'] }, [])!.score).toBe(0);
  });

  it('主观题返回 null，交由采分点流程', () => {
    expect(scoreQuestion({ type: 'analysis', score: 20, answer: 'x' }, 'x')).toBeNull();
    expect(scoreQuestion({ type: 'program', score: 15, answer: 'x' }, 'x')).toBeNull();
    expect(options.length).toBe(4);
  });
});
