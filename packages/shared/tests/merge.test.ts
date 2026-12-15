import { describe, expect, it } from 'vitest';
import { clampClientTime, mergeDecision } from '../src/merge.js';
import { generateAccessCode, isPassed, isValidAccessCode, maskTicket, normalizeName } from '../src/index.js';

describe('答案合并（4.3.4）', () => {
  const base = {
    clientSeq: 5,
    clientUpdatedAt: '2026-12-15T01:00:00.000Z',
    clientMutationId: 'm5',
    value: 'A',
  };

  it('clientSeq 大的覆盖小的', () => {
    expect(mergeDecision(base, { ...base, clientSeq: 4, clientMutationId: 'm4', value: 'B' })).toBe('stale');
    expect(mergeDecision(base, { ...base, clientSeq: 6, clientMutationId: 'm6', value: 'B' })).toBe('accept');
  });

  it('同序号按时间戳，时间戳相同按 mutationId 稳定决策', () => {
    expect(
      mergeDecision(base, {
        ...base,
        clientUpdatedAt: '2026-12-15T00:59:00.000Z',
        clientMutationId: 'm4b',
        value: 'B',
      }),
    ).toBe('stale');
    expect(
      mergeDecision(base, {
        ...base,
        clientUpdatedAt: base.clientUpdatedAt,
        clientMutationId: 'm5b',
        value: 'B',
      }),
    ).toBe('accept');
  });

  it('重复 mutation 幂等', () => {
    expect(mergeDecision(base, { ...base })).toBe('duplicate');
    expect(mergeDecision(null, { ...base })).toBe('accept');
  });

  it('客户端时间超前超过 5 分钟时按服务端时间截断', () => {
    const serverNow = new Date('2026-12-15T01:00:00.000Z');
    expect(clampClientTime('2030-01-01T00:00:00.000Z', serverNow)).toBe('2026-12-15T01:05:00.000Z');
    expect(clampClientTime('bad-date', serverNow)).toBe(serverNow.toISOString());
  });
});

describe('口令与名单工具', () => {
  it('口令 6 位且不含易混字符', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateAccessCode();
      expect(code).toHaveLength(6);
      expect(isValidAccessCode(code)).toBe(true);
      expect(code).not.toMatch(/[O0I1]/);
    }
  });

  it('姓名归一化去除全角空格与空白', () => {
    expect(normalizeName(' 陈\u3000知远 ')).toBe('陈知远');
  });

  it('准考证号脱敏', () => {
    expect(maskTicket('2024103001')).toBe('******3001');
  });
});

describe('及格线', () => {
  it('总分 ≥ 满分 60% 为及格', () => {
    expect(isPassed(60, 100)).toBe(true);
    expect(isPassed(59.99, 100)).toBe(false);
    expect(isPassed(30, 50)).toBe(true);
  });
});
