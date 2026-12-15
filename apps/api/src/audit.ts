import { createHash } from 'node:crypto';
import type pg from 'pg';
import { insert, one, uuidv7 } from './db.js';

export interface AuditEntry {
  schoolId: string;
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  objectType?: string | null;
  objectId?: string | null;
  examId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
  result?: 'ok' | 'denied' | 'failed';
  before?: unknown;
  after?: unknown;
}

function canonical(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * 审计写入（append-only + 哈希链）。
 * 必须与业务写在同一个事务内：审计失败则业务失败。
 */
export async function auditInTx(client: pg.PoolClient, entry: AuditEntry): Promise<void> {
  // 同校串行，避免并发分叉哈希链
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`audit:${entry.schoolId}`]);
  const now = await client.query('SELECT now() AS now');
  const occurredAt: Date = now.rows[0].now;
  const prevRow = await client.query(
    'SELECT hash_self FROM audit_logs WHERE school_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1',
    [entry.schoolId],
  );
  const prev: string | null = prevRow.rows[0]?.hash_self ?? null;

  const payload = {
    schoolId: entry.schoolId,
    actorId: entry.actorId ?? null,
    action: entry.action,
    objectType: entry.objectType ?? null,
    objectId: entry.objectId ?? null,
    examId: entry.examId ?? null,
    result: entry.result ?? 'ok',
    before: entry.before ?? null,
    after: entry.after ?? null,
    occurredAt: occurredAt.toISOString(),
  };
  const hashSelf = createHash('sha256')
    .update(`${prev ?? ''}|${canonical(payload)}`)
    .digest('hex');

  await insert(
    'audit_logs',
    {
      id: uuidv7(),
      school_id: entry.schoolId,
      actor_id: entry.actorId ?? null,
      actor_role: entry.actorRole ?? null,
      action: entry.action,
      object_type: entry.objectType ?? null,
      object_id: entry.objectId ?? null,
      exam_id: entry.examId ?? null,
      ip: entry.ip ?? null,
      user_agent: entry.userAgent ?? null,
      request_id: entry.requestId ?? null,
      result: entry.result ?? 'ok',
      before: entry.before ?? null,
      after: entry.after ?? null,
      occurred_at: occurredAt,
      hash_prev: prev,
      hash_self: hashSelf,
    },
    client,
  );
}

export async function verifyAuditChain(schoolId: string): Promise<boolean> {
  const { q } = await import('./db.js');
  const rows = await q<{ hash_prev: string | null; hash_self: string }>(
    'SELECT hash_prev, hash_self FROM audit_logs WHERE school_id = $1 ORDER BY occurred_at ASC, id ASC',
    [schoolId],
  );
  let prev: string | null = null;
  for (const row of rows) {
    if ((row.hash_prev ?? null) !== prev) return false;
    prev = row.hash_self;
  }
  return true;
}

export async function lastAuditHash(schoolId: string): Promise<string | null> {
  const row = await one<{ hash_self: string }>(
    'SELECT hash_self FROM audit_logs WHERE school_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1',
    [schoolId],
  );
  return row?.hash_self ?? null;
}
