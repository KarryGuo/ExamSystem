/**
 * 本机开发数据库：无需 Docker，使用 embedded-postgres 启动真实 PostgreSQL。
 * 仅用于开发/演示；生产使用 docker compose 中的 postgres 服务。
 *
 * 用法：pnpm --filter @exam/api db:local
 */
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const dataDir = process.env.LOCAL_PG_DIR ?? join(process.cwd(), '.exam-data', 'pg');
const port = Number(process.env.LOCAL_PG_PORT ?? 55432);
const user = 'exam';
const password = 'exam';

async function main() {
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user,
    password,
    port,
    persistent: true,
  });
  if (!existsSync(join(dataDir, 'PG_VERSION'))) {
    console.log(`[local-db] 初始化数据目录 ${dataDir}`);
    await pg.initialise();
  }
  await pg.start();
  try {
    await pg.createDatabase('exam');
    console.log('[local-db] 已创建数据库 exam');
  } catch (err) {
    if (!/already exists/i.test(String((err as Error).message))) {
      console.warn('[local-db] 创建数据库跳过:', (err as Error).message);
    }
  }
  console.log(`[local-db] PostgreSQL 已启动: postgres://exam:exam@localhost:${port}/exam`);
  console.log('[local-db] Ctrl+C 停止');
  const shutdown = async () => {
    console.log('[local-db] 正在停止...');
    await pg.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  setInterval(() => undefined, 60_000);
}

main().catch((err) => {
  console.error('[local-db] 启动失败', err);
  process.exit(1);
});
