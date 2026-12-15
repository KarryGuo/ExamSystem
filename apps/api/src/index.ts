import { env } from './env.js';
import { buildApp } from './app.js';
import { runMigrations } from './scripts/migrate.js';
import { closePool } from './db.js';
import { scanDeadlines } from './services/attempt.js';
import { initRedis } from './ratelimit.js';
import { closeAllSse } from './sse.js';

async function main() {
  if (env.autoMigrate) {
    const applied = await runMigrations();
    if (applied.length > 0) console.log(`[db] 已应用迁移: ${applied.join(', ')}`);
  }
  await initRedis();
  const app = await buildApp();
  await app.listen({ port: env.port, host: env.host });

  let timer: NodeJS.Timeout | null = null;
  if (env.deadlineScan) {
    timer = setInterval(() => {
      scanDeadlines().catch((err) => app.log.error({ err }, 'deadline scan failed'));
    }, env.deadlineScanIntervalMs);
    timer.unref?.();
  }

  const shutdown = async (signal: string) => {
    app.log.warn(`收到 ${signal}，开始优雅退出`);
    if (timer) clearInterval(timer);
    closeAllSse();
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  console.log(`API 已启动: http://${env.host}:${env.port}`);
}

main().catch((err) => {
  console.error('启动失败', err);
  process.exit(1);
});
