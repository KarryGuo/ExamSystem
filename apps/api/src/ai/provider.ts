import { createHash } from 'node:crypto';
import { env } from '../env.js';
import type { AiGradingPayload } from '@exam/shared';

export interface AiCallResult {
  provider: string;
  model: string;
  modelVersion: string;
  providerRequestId: string;
  rawText: string;
  parsed: unknown;
  latencyMs: number;
  tokenUsage: { input: number; output: number };
  costMicros: number;
  /** 实际请求次数（含重试），用于留痕 */
  attempts: number;
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  readonly modelVersion: string;
  grade(payload: AiGradingPayload, prompt: string, systemPrompt?: string): Promise<AiCallResult>;
}

export type AiProviderErrorCode =
  | 'AI_CONFIG_ERROR'
  | 'AI_AUTH_ERROR'
  | 'AI_RATE_LIMITED'
  | 'AI_TIMEOUT'
  | 'AI_NETWORK_ERROR'
  | 'AI_PARSE_ERROR'
  | 'AI_OUT_OF_RANGE'
  | 'AI_PROVIDER_ERROR';

export class AiProviderError extends Error {
  readonly code: AiProviderErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly providerRequestId?: string;
  readonly retryAfterMs?: number;
  attempts = 1;
  latencyMs = 0;

  constructor(
    code: AiProviderErrorCode,
    message: string,
    opts: { retryable?: boolean; httpStatus?: number; providerRequestId?: string; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'AiProviderError';
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.httpStatus = opts.httpStatus;
    this.providerRequestId = opts.providerRequestId;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

/** 对日志/错误信息中的密钥做脱敏；真实 key 与常见 sk- 形式都不会落盘 */
export function redactSecrets(text: string, secret?: string): string {
  let out = String(text ?? '');
  const key = secret ?? env.ai.apiKey;
  if (key && key.length >= 6) out = out.split(key).join('[REDACTED]');
  return out
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

export interface AiProviderConfig {
  provider: 'mock' | 'deepseek' | 'openai-compatible';
  baseUrl: string;
  apiKey: string;
  model: string;
  modelVersion: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseMs: number;
}

const STOP_TOKENS = new Set([
  '能够',
  '进行',
  '正确',
  '说明',
  '包含',
  '以及',
  '要求',
  '学生',
  '答案',
  '给出',
  '过程',
  '分析',
  '合理',
  '完整',
  '基本',
  '明确',
]);

function tokenize(text: string): string[] {
  const normalized = String(text ?? '').replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, ' ');
  const out = new Set<string>();
  for (const chunk of normalized.split(/\s+/)) {
    if (!chunk) continue;
    if (/^[A-Za-z0-9]+$/.test(chunk)) {
      if (chunk.length >= 2) out.add(chunk.toLowerCase());
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i += 1) {
      const gram = chunk.slice(i, i + 2);
      if (!STOP_TOKENS.has(gram)) out.add(gram);
    }
  }
  return Array.from(out);
}

function hashInt(text: string): number {
  return parseInt(createHash('sha256').update(text).digest('hex').slice(0, 8), 16);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 本地 Mock Provider：测试与未配置真实 key 时的默认实现。
 * 评分依据是采分点关键词的确定性匹配，不发起任何网络请求。
 */
export class MockAiProvider implements AiProvider {
  readonly name = 'mock-cn-cloud-llm';
  readonly model = env.ai.model;
  readonly modelVersion = env.ai.modelVersion;

  async grade(payload: AiGradingPayload, prompt: string): Promise<AiCallResult> {
    const started = Date.now();
    const answer = String(payload.studentAnswer ?? '');
    const answerTokens = new Set(tokenize(answer));
    const hits = payload.rubrics.map((rubric, idx) => {
      const rubricTokens = tokenize(rubric.description);
      const matched = rubricTokens.filter((t) => answerTokens.has(t));
      const ratio = rubricTokens.length ? matched.length / rubricTokens.length : 0;
      const lengthBonus = answer.length > 60 ? 0.12 : 0;
      const hit = ratio >= 0.45 || matched.length >= 3 || (idx === 0 && answer.length > 25);
      const confidence = Math.min(0.96, 0.62 + ratio * 0.3 + lengthBonus);
      return {
        rubricId: rubric.id,
        hit,
        evidence: hit ? answer.slice(0, Math.min(answer.length, 80)) : '',
        reason: hit ? '' : '作答未覆盖该采分点的关键表述',
        confidence: Math.round(confidence * 100) / 100,
      };
    });
    const confidence =
      hits.length > 0 ? Math.round((hits.reduce((a, h) => a + h.confidence, 0) / hits.length) * 100) / 100 : 0.5;
    const parsed = {
      hits: hits.map(({ rubricId, hit, evidence, reason }) => ({ rubricId, hit, evidence, reason })),
      confidence,
      // 模型自报分仅作交叉校验，服务端仍按命中采分点推导建议分
      suggestedScore: hits.filter((h) => h.hit).reduce((acc, h) => acc + Number(payload.rubrics.find((r) => r.id === h.rubricId)?.score ?? 0), 0),
    };
    const inputTokens = Math.ceil((prompt.length + answer.length) / 2);
    const outputTokens = Math.ceil(JSON.stringify(parsed).length / 2);
    await new Promise((r) => setTimeout(r, 5 + (hashInt(answer) % 10)));
    return {
      provider: this.name,
      model: this.model,
      modelVersion: this.modelVersion,
      providerRequestId: `mock_${hashInt(answer + prompt).toString(16)}`,
      rawText: JSON.stringify(parsed),
      parsed,
      latencyMs: Date.now() - started,
      tokenUsage: { input: inputTokens, output: outputTokens },
      costMicros: Math.round((inputTokens + outputTokens) * 1.2),
      attempts: 1,
    };
  }
}

/**
 * DeepSeek / OpenAI 兼容接口：
 * - temperature=0、JSON Object 结构化输出；
 * - 超时、429、5xx、网络错误、空响应与解析失败按指数退避重试；
 * - 鉴权失败、模型自报分/置信度越界不重试，直接转人工；
 * - 错误信息统一脱敏，日志与响应中不会出现 key。
 */
export class OpenAiCompatibleProvider implements AiProvider {
  readonly name: string;
  readonly model: string;
  readonly modelVersion: string;
  private readonly cfg: AiProviderConfig;

  constructor(config?: Partial<AiProviderConfig>) {
    this.cfg = { ...defaultProviderConfig(), ...config };
    this.name = this.cfg.provider === 'deepseek' ? 'deepseek' : 'openai-compatible';
    this.model = this.cfg.model;
    this.modelVersion = this.cfg.modelVersion;
  }

  private fail(
    code: AiProviderErrorCode,
    message: string,
    opts: { retryable?: boolean; httpStatus?: number; providerRequestId?: string; retryAfterMs?: number } = {},
  ): AiProviderError {
    return new AiProviderError(code, redactSecrets(message, this.cfg.apiKey), opts);
  }

  async grade(payload: AiGradingPayload, prompt: string, systemPrompt?: string): Promise<AiCallResult> {
    const started = Date.now();
    const maxRetries = Math.max(0, this.cfg.maxRetries);
    let lastError: AiProviderError | null = null;
    let attempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      attempts += 1;
      try {
        const result = await this.callOnce(payload, prompt, systemPrompt, started, attempts);
        return result;
      } catch (err) {
        const error =
          err instanceof AiProviderError
            ? err
            : this.fail('AI_PROVIDER_ERROR', `AI 调用失败：${(err as Error)?.message ?? String(err)}`);
        lastError = error;
        if (!error.retryable || attempt >= maxRetries) break;
        const backoff = Math.min(this.cfg.retryBaseMs * 2 ** attempt, 4000);
        await sleep(Math.max(backoff, error.retryAfterMs ?? 0));
      }
    }

    const error = lastError ?? this.fail('AI_PROVIDER_ERROR', 'AI 调用失败');
    error.attempts = attempts;
    error.latencyMs = Date.now() - started;
    throw error;
  }

  private async callOnce(
    payload: AiGradingPayload,
    prompt: string,
    systemPrompt: string | undefined,
    started: number,
    attempts: number,
  ): Promise<AiCallResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(100, this.cfg.timeoutMs));

    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt || '只输出 JSON。' },
            { role: 'user', content: prompt },
          ],
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut || (err as Error)?.name === 'AbortError') {
        throw this.fail('AI_TIMEOUT', `AI 请求超时（${this.cfg.timeoutMs}ms）`, { retryable: true });
      }
      throw this.fail('AI_NETWORK_ERROR', `AI 网络请求失败：${(err as Error)?.message ?? String(err)}`, {
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    const requestId = res.headers.get('x-request-id') ?? '';
    if (!res.ok) {
      const retryAfterSec = Number(res.headers.get('retry-after'));
      const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
      const bodyText = await res.text().catch(() => '');
      const safeBody = redactSecrets(bodyText, this.cfg.apiKey).slice(0, 500);
      if (res.status === 401 || res.status === 403) {
        throw this.fail('AI_AUTH_ERROR', `AI 鉴权失败（HTTP ${res.status}）`, {
          httpStatus: res.status,
          providerRequestId: requestId,
        });
      }
      if (res.status === 429) {
        throw this.fail('AI_RATE_LIMITED', `AI 供应商限流（HTTP 429）`, {
          retryable: true,
          httpStatus: res.status,
          providerRequestId: requestId,
          retryAfterMs,
        });
      }
      throw this.fail('AI_PROVIDER_ERROR', `AI 供应商返回 HTTP ${res.status}：${safeBody}`, {
        retryable: res.status >= 500,
        httpStatus: res.status,
        providerRequestId: requestId,
      });
    }

    let json: any;
    try {
      json = await res.json();
    } catch {
      throw this.fail('AI_PARSE_ERROR', 'AI 响应不是合法 JSON', {
        retryable: true,
        httpStatus: res.status,
        providerRequestId: requestId,
      });
    }

    const rawText = json?.choices?.[0]?.message?.content ?? '';
    if (typeof rawText !== 'string' || rawText.trim() === '') {
      throw this.fail('AI_PARSE_ERROR', 'AI 返回内容为空', {
        retryable: true,
        httpStatus: res.status,
        providerRequestId: requestId,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw this.fail('AI_PARSE_ERROR', 'AI 返回内容不是合法 JSON 对象', {
        retryable: true,
        httpStatus: res.status,
        providerRequestId: requestId,
      });
    }

    const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    const rubricSum = payload.rubrics.reduce((acc, r) => acc + Number(r.score ?? 0), 0);
    const maxScore = Math.max(Number(payload.question.maxScore ?? 0), rubricSum);
    if (obj.suggestedScore !== undefined) {
      const selfScore = Number(obj.suggestedScore);
      if (!Number.isFinite(selfScore) || selfScore < 0 || selfScore > maxScore) {
        throw this.fail('AI_OUT_OF_RANGE', 'AI 自报分越界，已转人工', {
          httpStatus: res.status,
          providerRequestId: requestId,
        });
      }
    }
    if (obj.confidence !== undefined) {
      const confidence = Number(obj.confidence);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        throw this.fail('AI_OUT_OF_RANGE', 'AI 置信度越界，已转人工', {
          httpStatus: res.status,
          providerRequestId: requestId,
        });
      }
    }

    const usage = json?.usage ?? {};
    const inputTokens = Number(usage.prompt_tokens ?? 0);
    const outputTokens = Number(usage.completion_tokens ?? 0);
    return {
      provider: this.name,
      model: json?.model ?? this.cfg.model,
      modelVersion: this.cfg.modelVersion,
      providerRequestId: json?.id ?? requestId,
      rawText,
      parsed,
      latencyMs: Date.now() - started,
      tokenUsage: { input: inputTokens, output: outputTokens },
      costMicros: Math.round((inputTokens + outputTokens) * 2),
      attempts,
    };
  }
}

/** 显式选择真实供应商但缺少配置时：立即转人工，绝不偷偷降级 mock */
export class UnavailableAiProvider implements AiProvider {
  readonly name = 'unavailable';
  readonly model = '-';
  readonly modelVersion = '-';

  async grade(): Promise<AiCallResult> {
    throw new AiProviderError('AI_CONFIG_ERROR', 'AI 供应商未配置（缺少 DEEPSEEK_API_KEY 或 base URL），已转人工');
  }
}

function defaultProviderConfig(): AiProviderConfig {
  return {
    provider: env.ai.provider,
    baseUrl: env.ai.baseUrl,
    apiKey: env.ai.apiKey,
    model: env.ai.model,
    modelVersion: env.ai.modelVersion,
    timeoutMs: env.ai.timeoutMs,
    maxRetries: env.ai.maxRetries,
    retryBaseMs: env.ai.retryBaseMs,
  };
}

export function getAiProvider(): AiProvider {
  // 自动化测试强制 mock，任何测试都不得发起真实网络请求
  if (env.nodeEnv === 'test' || env.ai.provider === 'mock') return new MockAiProvider();
  if (!env.ai.apiKey || !env.ai.baseUrl) return new UnavailableAiProvider();
  return new OpenAiCompatibleProvider();
}

export function isMockProvider(): boolean {
  return getAiProvider().name.startsWith('mock');
}
