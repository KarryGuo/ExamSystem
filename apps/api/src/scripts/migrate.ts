import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, q } from '../db.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', '..', 'migrations');

export async function runMigrations(): Promise<string[]> {
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    const exists = await q('SELECT 1 FROM information_schema.tables WHERE table_name = $1', ['schema_migrations']);
    if (exists.length === 0) {
      const sql = await readFile(join(migrationsDir, file), 'utf8');
      await pool.query(sql);
      applied.push(version);
      continue;
    }
    const done = await q('SELECT 1 FROM schema_migrations WHERE version = $1', [version]);
    if (done.length > 0) continue;
    const sql = await readFile(join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING', [version]);
      await client.query('COMMIT');
      applied.push(version);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  return applied;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runMigrations()
    .then(async (applied) => {
      console.log(applied.length ? `已应用迁移: ${applied.join(', ')}` : '数据库已是最新');
      await pool.end();
    })
    .catch(async (err) => {
      console.error('迁移失败:', err);
      await pool.end();
      process.exit(1);
    });
}
