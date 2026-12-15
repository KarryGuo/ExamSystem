import EmbeddedPostgres from 'embedded-postgres';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 集成测试使用真实 PostgreSQL（embedded-postgres，WASM/原生二进制均可），
 * 不依赖 Docker；生产仍使用 docker compose 中的 PostgreSQL 16。
 */
export default async function globalSetup() {
  const dataDir = join(process.cwd(), '.exam-data', 'test-pg');
  await rm(dataDir, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'exam',
    password: 'exam',
    port: 55433,
    persistent: false,
  });
  await pg.initialise();
  await pg.start();
  try {
    await pg.createDatabase('exam_test');
  } catch (err) {
    if (!/already exists/i.test(String((err as Error).message))) throw err;
  }
  return async () => {
    await pg.stop().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  };
}
