import { env } from './env.js';
import { claimJob, processJob } from './jobs.js';
import { closePool, q } from './db.js';
import { runMigrations } from './scripts/migrate.js';
import { scanDeadlines } from './services/attempt.js';
import { initRedis } from './ratelimit.js';

const WORKER_ID = `worker-${process.pid}`;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  if (env.autoMigrate) await runMigrations();
  await initRedis();
  console.log(`Worker 已启动: ${WORKER_ID}`);
  let lastScan = 0;
  let running = true;
  process.on('SIGTERM', () => {
    running = false;
  });
  process.on('SIGINT', () => {
    running = false;
  });

  while (running) {
    let didWork = false;
    try {
      const job = await claimJob(WORKER_ID);
      if (job) {
        didWork = true;
        console.log(`[job] ${job.type} ${job.id} (attempt ${job.attempts})`);
        await processJob(job);
      }
    } catch (err) {
      console.error('[worker] 任务处理异常', err);
    }

    // 截止收卷双通道之一（API 进程也会扫描，幂等）
    if (Date.now() - lastScan > 5000) {
      lastScan = Date.now();
      try {
        const count = await scanDeadlines();
        if (count > 0) console.log(`[deadline] 自动收卷 ${count} 份`);
      } catch (err) {
        console.error('[deadline] 扫描失败', (err as Error).message);
      }
    }

    // 清理过期幂等键，避免无限增长
    if (Math.random() < 0.01) {
      await q("DELETE FROM idempotency_keys WHERE expires_at < now()").catch(() => undefined);
    }

    if (!didWork) await sleep(800);
  }
  await closePool();
  process.exit(0);
}

main().catch((err) => {
  console.error('Worker 启动失败', err);
  process.exit(1);
});
