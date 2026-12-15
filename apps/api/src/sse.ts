import type { FastifyReply } from 'fastify';

/**
 * SSE 单向推送：教师考场监控、学生会话控制（被踢/延时/强制收卷）。
 * 首版单 API 实例使用进程内 Hub；多实例扩容时在此接入 Redis pub/sub（接口保持不变）。
 */
interface Client {
  id: string;
  reply: FastifyReply;
  channel: string;
}

const channels = new Map<string, Set<Client>>();
let seq = 0;

export const SSE_CHANNEL = {
  exam: (examId: string) => `exam:${examId}`,
  attempt: (attemptId: string) => `attempt:${attemptId}`,
};

export function openSse(reply: FastifyReply, channel: string): void {
  const res = reply.raw;
  reply.hijack();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  res.write(`event: ready\ndata: ${JSON.stringify({ channel })}\n\n`);

  const client: Client = { id: `sse_${++seq}`, reply, channel };
  if (!channels.has(channel)) channels.set(channel, new Set());
  channels.get(channel)!.add(client);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
    }
  }, 25_000);

  const cleanup = () => {
    clearInterval(heartbeat);
    channels.get(channel)?.delete(client);
    if (channels.get(channel)?.size === 0) channels.delete(channel);
    try {
      res.end();
    } catch {
      /* ignore */
    }
  };
  reply.raw.on('close', cleanup);
  reply.raw.on('error', cleanup);
}

export function publish(channel: string, event: string, data: unknown): void {
  const clients = channels.get(channel);
  if (!clients || clients.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.reply.raw.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function connectionCount(channel?: string): number {
  if (channel) return channels.get(channel)?.size ?? 0;
  let total = 0;
  for (const set of channels.values()) total += set.size;
  return total;
}

export function closeAllSse(): void {
  for (const set of channels.values()) {
    for (const c of set) {
      try {
        c.reply.raw.end();
      } catch {
        /* ignore */
      }
    }
  }
  channels.clear();
}
