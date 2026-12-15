import { insert, one, q, Row, uuidv7 } from './db.js';
import { runParseJob } from './services/paper.js';
import { runAiGradingTask } from './services/grading.js';
import { runExportJob } from './services/exports.js';

/**
 * 任务队列：DB 为唯一事实来源，Redis 故障不影响任务。
 * Worker 通过 FOR UPDATE SKIP LOCKED 抢占，多实例安全；失败按 3 次重试退避。
 */
export async function claimJob(workerId: string): Promise<Row | null> {
  const rows = await q<Row>(
    `UPDATE jobs
        SET status = 'running', attempts = attempts + 1, locked_at = now(), locked_by = $1, started_at = COALESCE(started_at, now())
      WHERE id = (
        SELECT id FROM jobs
         WHERE status = 'queued' AND run_at <= now()
         ORDER BY run_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING *`,
    [workerId],
  );
  return rows[0] ?? null;
}

export async function processJob(job: Row): Promise<void> {
  try {
    if (job.type === 'parse_paper') {
      await runParseJob(job.payload.parseJobId);
    } else if (job.type === 'ai_grade') {
      await runAiGradingTask(job.payload.taskId);
    } else if (job.type === 'export') {
      await runExportJob(job.payload.exportId);
    } else {
      throw new Error(`未知任务类型 ${job.type}`);
    }
    await q("UPDATE jobs SET status='succeeded', finished_at=now(), error=NULL WHERE id=$1", [job.id]);
  } catch (err) {
    const attempts = Number(job.attempts ?? 1);
    if (attempts < 3) {
      await q(
        `UPDATE jobs SET status='queued', run_at = now() + ($2 || ' seconds')::interval, error=$3, locked_at=NULL
          WHERE id = $1`,
        [job.id, String(attempts * 20), (err as Error).message.slice(0, 500)],
      );
    } else {
      await q("UPDATE jobs SET status='failed', finished_at=now(), error=$2, locked_at=NULL WHERE id=$1", [
        job.id,
        (err as Error).message.slice(0, 500),
      ]);
    }
  }
}

/** 测试与演示：同步消费当前队列（不启动常驻 Worker） */
export async function runPendingJobs(limit = 50): Promise<{ processed: number; failed: number }> {
  let processed = 0;
  let failed = 0;
  for (let i = 0; i < limit; i += 1) {
    const job = await claimJob('inline');
    if (!job) break;
    await processJob(job);
    const after = await one<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [job.id]);
    processed += 1;
    if (after?.status === 'failed' || after?.status === 'queued') failed += 1;
  }
  return { processed, failed };
}

export async function enqueue(type: string, payload: Record<string, unknown>): Promise<string> {
  const id = uuidv7();
  await insert('jobs', { id, type, payload, status: 'queued' });
  return id;
}
