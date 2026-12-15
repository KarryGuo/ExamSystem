import pg from 'pg';
import { env } from './env.js';

// numeric(6,2) / bigint 统一转为 number，避免接口层出现字符串分数
pg.types.setTypeParser(1700, (v: string) => Number(v));
pg.types.setTypeParser(20, (v: string) => Number(v));

export const pool = new pg.Pool({
  connectionString: env.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  // 连接池空闲连接错误不应导致进程退出
  console.error('[db] idle client error', err.message);
});

export type Db = pg.Pool | pg.PoolClient;
export type Row = Record<string, any>;

export async function q<T = Row>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  const res = await db.query(sql, params as any[]);
  return res.rows as T[];
}

export async function one<T = Row>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T | null> {
  const rows = await q<T>(sql, params, db);
  return rows[0] ?? null;
}

export async function exec(sql: string, params: unknown[] = [], db: Db = pool): Promise<number> {
  const res = await db.query(sql, params as any[]);
  return res.rowCount ?? 0;
}

/** 事务封装：回调内的所有写操作必须使用同一 client，保证审计与业务同事务 */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore rollback error */
    }
    throw err;
  } finally {
    client.release();
  }
}

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

function assertIdent(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`非法字段名: ${name}`);
  return name;
}

/** 简单插入，字段来自服务端白名单对象；返回插入行 */
export async function insert<T = Row>(table: string, data: Row, db: Db = pool): Promise<T> {
  const keys = Object.keys(data);
  const cols = keys.map(assertIdent).join(', ');
  const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
  const values = keys.map((k) => data[k]);
  const rows = await q<T>(`INSERT INTO ${assertIdent(table)} (${cols}) VALUES (${placeholders}) RETURNING *`, values, db);
  return rows[0];
}

/** 按 id 更新，返回更新行 */
export async function update<T = Row>(table: string, id: string, data: Row, db: Db = pool): Promise<T | null> {
  const keys = Object.keys(data);
  if (keys.length === 0) return null;
  const sets = keys.map((k, i) => `${assertIdent(k)} = $${i + 1}`).join(', ');
  const values = keys.map((k) => data[k]);
  values.push(id);
  const rows = await q<T>(`UPDATE ${assertIdent(table)} SET ${sets} WHERE id = $${values.length} RETURNING *`, values, db);
  return rows[0] ?? null;
}

/** 数据库时间：所有关键判断以此为准（R-10） */
export async function dbNow(db: Db = pool): Promise<Date> {
  const row = await one<{ now: Date }>('SELECT now() AS now', [], db);
  return row!.now;
}

/** UUIDv7：时间有序，便于索引与分页 */
export function uuidv7(): string {
  const bytes = new Uint8Array(16);
  const ts = Date.now();
  bytes[0] = (ts / 2 ** 40) & 0xff;
  bytes[1] = (ts / 2 ** 32) & 0xff;
  bytes[2] = (ts / 2 ** 24) & 0xff;
  bytes[3] = (ts / 2 ** 16) & 0xff;
  bytes[4] = (ts / 2 ** 8) & 0xff;
  bytes[5] = ts & 0xff;
  const rand = globalThis.crypto.getRandomValues(new Uint8Array(10));
  bytes.set(rand, 6);
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function closePool(): Promise<void> {
  await pool.end();
}

export { pg };
