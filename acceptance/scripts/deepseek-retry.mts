/**
 * 真实网络栈下的重试验证：本地 HTTP 桩服务先返回 429 两次，再返回 200。
 * 不访问外部网络，不使用真实 key。
 */
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { OpenAiCompatibleProvider } from '/workspace/exam-system/apps/api/src/ai/provider.js';

let requests = 0;
const server = createServer((req, res) => {
  requests += 1;
  if (requests <= 2) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
    res.end(JSON.stringify({ error: 'rate limited' }));
    return;
  }
  const body = JSON.stringify({
    id: 'retry_local_ok',
    model: 'deepseek-chat',
    choices: [
      {
        message: {
          content: JSON.stringify({
            hits: [
              { rubricId: 'r1', hit: true },
              { rubricId: 'r2', hit: false },
            ],
            confidence: 0.9,
          }),
        },
      },
    ],
    usage: { prompt_tokens: 50, completion_tokens: 20 },
  });
  res.writeHead(200, { 'Content-Type': 'application/json', 'x-request-id': 'retry_local_ok' });
  res.end(body);
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const port = typeof address === 'object' && address ? address.port : 0;
const provider = new OpenAiCompatibleProvider({
  provider: 'deepseek',
  baseUrl: `http://127.0.0.1:${port}`,
  apiKey: 'local-retry-test-key',
  model: 'deepseek-chat',
  modelVersion: 'deepseek-chat',
  timeoutMs: 5000,
  maxRetries: 2,
  retryBaseMs: 10,
});
const payload = {
  question: { stem: '测试重试', type: 'analysis', maxScore: 10 },
  rubrics: [
    { id: 'r1', description: '采分点一', score: 5 },
    { id: 'r2', description: '采分点二', score: 5 },
  ],
  studentAnswer: '测试作答',
};
const result = await provider.grade(payload, '测试提示词');
server.close();
const out = {
  generatedAt: new Date().toISOString(),
  httpRequests: requests,
  attempts: result.attempts,
  status: result.status ?? 'succeeded',
  requestId: result.providerRequestId,
  latencyMs: result.latencyMs,
  tokenUsage: result.tokenUsage,
  pass: requests === 3 && result.attempts === 3,
};
mkdirSync('/workspace/exam-system/acceptance/results', { recursive: true });
writeFileSync('/workspace/exam-system/acceptance/results/ai-retry.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
