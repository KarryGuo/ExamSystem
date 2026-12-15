import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiProviderError,
  MockAiProvider,
  OpenAiCompatibleProvider,
  getAiProvider,
} from '../../src/ai/provider.js';
import type { AiGradingPayload } from '@exam/shared';

const payload: AiGradingPayload = {
  question: { stem: '简述栈与队列的区别', type: 'analysis', maxScore: 10 },
  rubrics: [
    { id: 'r1', description: '说明栈后进先出', score: 5 },
    { id: 'r2', description: '说明队列先进先出', score: 5 },
  ],
  studentAnswer: '栈是后进先出，队列是先进先出。',
};

const prompt = '评分提示词';

function completion(content: unknown, extra: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      id: 'req_deepseek_1',
      model: 'deepseek-chat',
      choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }],
      usage: { prompt_tokens: 123, completion_tokens: 45 },
      ...extra,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json', 'x-request-id': 'req_header_1' } },
  );
}

function provider(overrides: Record<string, unknown> = {}) {
  return new OpenAiCompatibleProvider({
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.test',
    apiKey: 'test-only-secret-key',
    model: 'deepseek-chat',
    modelVersion: 'deepseek-chat',
    timeoutMs: 2000,
    maxRetries: 0,
    retryBaseMs: 1,
    ...overrides,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AI Provider：测试默认与真实适配器', () => {
  it('测试环境固定返回 mock，且 mock 不发起网络请求', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('不应发起真实网络请求');
    });
    vi.stubGlobal('fetch', fetchMock);
    const p = getAiProvider();
    expect(p).toBeInstanceOf(MockAiProvider);
    const result = await p.grade(payload, prompt);
    expect(result.provider).toBe('mock-cn-cloud-llm');
    expect(result.attempts).toBe(1);
    // mock 内部即使有模拟延迟，也不得调用 fetch
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('请求 DeepSeek OpenAI 兼容接口：temperature=0、JSON 结构化输出、记录 requestId/token', async () => {
    const calls: Array<{ url: string; body: any; auth: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
        return completion({
          hits: [
            { rubricId: 'r1', hit: true, evidence: '后进先出' },
            { rubricId: 'r2', hit: false, evidence: '' },
          ],
          confidence: 0.88,
        });
      }),
    );
    const result = await provider().grade(payload, prompt);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.deepseek.test/chat/completions');
    expect(calls[0].body.model).toBe('deepseek-chat');
    expect(calls[0].body.temperature).toBe(0);
    expect(calls[0].body.response_format).toEqual({ type: 'json_object' });
    expect(result.provider).toBe('deepseek');
    expect(result.providerRequestId).toBe('req_deepseek_1');
    expect(result.tokenUsage).toEqual({ input: 123, output: 45 });
    expect(result.attempts).toBe(1);
  });

  it('429 限流按指数退避重试，成功后记录实际请求次数', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        n += 1;
        if (n === 1) {
          return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } });
        }
        return completion({ hits: [{ rubricId: 'r1', hit: true }], confidence: 0.9 });
      }),
    );
    const result = await provider({ maxRetries: 1 }).grade(payload, prompt);
    expect(n).toBe(2);
    expect(result.attempts).toBe(2);
  });

  it('限流重试耗尽后抛 AI_RATE_LIMITED，交给上层转人工', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        n += 1;
        return new Response('rate limited', { status: 429 });
      }),
    );
    await expect(provider({ maxRetries: 2 }).grade(payload, prompt)).rejects.toMatchObject({
      code: 'AI_RATE_LIMITED',
      attempts: 3,
    });
    expect(n).toBe(3);
  });

  it('鉴权失败不重试，直接抛出 AI_AUTH_ERROR', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        n += 1;
        return new Response('unauthorized', { status: 401 });
      }),
    );
    await expect(provider({ maxRetries: 2 }).grade(payload, prompt)).rejects.toMatchObject({
      code: 'AI_AUTH_ERROR',
      attempts: 1,
    });
    expect(n).toBe(1);
  });

  it('返回非 JSON 时抛 AI_PARSE_ERROR，由上层转人工', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => completion('这不是 JSON')));
    await expect(provider().grade(payload, prompt)).rejects.toMatchObject({ code: 'AI_PARSE_ERROR' });
  });

  it('模型自报分越界时不重试，抛 AI_OUT_OF_RANGE', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        n += 1;
        return completion({ hits: [{ rubricId: 'r1', hit: true }], confidence: 0.9, suggestedScore: 99 });
      }),
    );
    await expect(provider({ maxRetries: 2 }).grade(payload, prompt)).rejects.toMatchObject({
      code: 'AI_OUT_OF_RANGE',
      attempts: 1,
    });
    expect(n).toBe(1);
  });

  it('超时按配置重试，最终抛 AI_TIMEOUT', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: any) =>
          new Promise((_resolve, reject) => {
            n += 1;
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      ),
    );
    await expect(provider({ timeoutMs: 100, maxRetries: 1 }).grade(payload, prompt)).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
      attempts: 2,
    });
    expect(n).toBe(2);
  });

  it('网络错误信息中的 key 被脱敏', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect failed with test-only-secret-key');
      }),
    );
    try {
      await provider().grade(payload, prompt);
      expect.unreachable('应当抛出错误');
    } catch (err) {
      expect(err).toBeInstanceOf(AiProviderError);
      expect((err as Error).message).not.toContain('test-only-secret-key');
      expect((err as Error).message).toContain('[REDACTED]');
    }
  });
});
