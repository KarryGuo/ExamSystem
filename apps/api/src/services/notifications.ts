import { q, one } from '../db.js';
import { errors } from '../http/errors.js';
import { toIso } from './common.js';

/** 站内信：只读本人消息，支持单条/全部已读 */
export async function listNotifications(userId: string, limit = 50) {
  const rows = await q(
    `SELECT id, type, title, body, read_at, created_at
       FROM notifications
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [userId, Math.min(Math.max(limit, 1), 100)],
  );
  const unread = await one<{ count: number }>(
    'SELECT count(*)::int AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL',
    [userId],
  );
  return {
    unreadCount: unread?.count ?? 0,
    items: rows.map((r: any) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      body: r.body ?? '',
      read: Boolean(r.read_at),
      readAt: r.read_at ? toIso(r.read_at) : null,
      createdAt: toIso(r.created_at),
    })),
  };
}

export async function markNotificationRead(userId: string, notificationId: string) {
  const row = await one<{ id: string }>('SELECT id FROM notifications WHERE id = $1 AND user_id = $2', [
    notificationId,
    userId,
  ]);
  if (!row) throw errors.notFound('消息不存在');
  await q('UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2', [
    notificationId,
    userId,
  ]);
  return { ok: true };
}

export async function markAllNotificationsRead(userId: string) {
  await q('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [userId]);
  return { ok: true };
}
