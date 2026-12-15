import { env } from './env.js';

/**
 * 应用层精细限流（按准考证号 / 会话，不按共享 NAT 出口 IP 粗暴限流）。
 * Redis 可用时用 INCR/EXPIRE 共享计数；否则退化为进程内计数（单实例足够）。
 */
interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

let redis: any = null;
let redisReady = false;

export async function initRedis(): Promise<void> {
  if (!env.redisUrl) return;
  try {
    const RedisCtor: any = (await import('ioredis')).default;
    redis = new RedisCtor(env.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    await redis.connect();
    redisReady = true;
    redis.on('error', () => {
      redisReady = false;
    });
    redis.on('ready', () => {
      redisReady = true;
    });
  } catch (err) {
    console.warn('[redis] 不可用，限流与会话降级为进程内/数据库:', (err as Error).message);
    redis = null;
    redisReady = false;
  }
}

export async function rateLimit(key: string, limit: number, windowSec = 60): Promise<{ allowed: boolean; retryAfterSec: number }> {
  if (redis && redisReady) {
    try {
      const k = `rl:${key}`;
      const count = await redis.incr(k);
      if (count === 1) await redis.expire(k, windowSec);
      const ttl = await redis.ttl(k);
      return { allowed: count <= limit, retryAfterSec: ttl > 0 ? ttl : windowSec };
    } catch {
      redisReady = false;
    }
  }
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    return { allowed: true, retryAfterSec: windowSec };
  }
  b.count += 1;
  return { allowed: b.count <= limit, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
}

export function resetLocalRateLimits(): void {
  buckets.clear();
}
