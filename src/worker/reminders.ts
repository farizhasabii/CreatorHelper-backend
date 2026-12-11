import webpush from 'web-push';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';

export interface ReminderTaskRow {
  id: string;
  user_id: string;
  title: string;
  notes: string;
  platforms: string[];
  due_at: Date;
  h1_notified_at: Date | null;
  h0_notified_at: Date | null;
}

export type ReminderKind = 'h_minus_1' | 'h_day';

export function determineDueReminderKind(
  task: Pick<ReminderTaskRow, 'due_at' | 'h1_notified_at' | 'h0_notified_at'>,
  now = new Date()
): ReminderKind | null {
  const diffMs = task.due_at.getTime() - now.getTime();
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  const THIRTY_HOURS_MS = 30 * 60 * 60 * 1000;

  if (diffMs <= SIX_HOURS_MS && !task.h0_notified_at) {
    return 'h_day';
  }
  if (diffMs > SIX_HOURS_MS && diffMs <= THIRTY_HOURS_MS && !task.h1_notified_at) {
    return 'h_minus_1';
  }
  return null;
}

function buildNotificationCopy(
  task: ReminderTaskRow,
  kind: ReminderKind
): { title: string; body: string } {
  const platformsLabel =
    task.platforms.length > 0 ? ` (${task.platforms.join(', ')})` : '';
  const dueStr = task.due_at.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

  if (kind === 'h_minus_1') {
    return {
      title: `H-1 Reminder: ${task.title}`,
      body: `Due tomorrow (${dueStr})${platformsLabel}. Prep your clip, hook, and caption!`,
    };
  }
  return {
    title: `H-0 Due Today: ${task.title}`,
    body: `Scheduled for ${dueStr}${platformsLabel}. Time to film, upload, or publish!`,
  };
}

async function sendPushToUser(
  pool: DbPool,
  config: AppConfig,
  userId: string,
  payload: { title: string; body: string; url: string; kind: ReminderKind }
): Promise<void> {
  if (!config.vapidPublicKey || !config.vapidPrivateKey) return;

  webpush.setVapidDetails(
    config.vapidSubject ?? 'mailto:admin@shortspublisher.local',
    config.vapidPublicKey,
    config.vapidPrivateKey
  );

  const subRes = await pool.query<{
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  }>(
    `SELECT id, endpoint, p256dh, auth
     FROM push_subscriptions
     WHERE user_id = $1`,
    [userId]
  );

  const jsonPayload = JSON.stringify(payload);

  for (const sub of subRes.rows) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        jsonPayload
      );
    } catch (err) {
      const statusCode = (err as { statusCode?: number }).statusCode;
      if (statusCode === 404 || statusCode === 410) {
        await pool
          .query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id])
          .catch(() => undefined);
      }
    }
  }
}

export async function processDueReminders(
  pool: DbPool,
  config: AppConfig,
  onlyUserId?: string,
  now = new Date()
): Promise<number> {
  const res = await pool.query<ReminderTaskRow>(
    onlyUserId
      ? `SELECT id, user_id, title, notes, platforms, due_at, h1_notified_at, h0_notified_at
         FROM content_tasks
         WHERE user_id = $1
           AND status <> 'done'
           AND due_at <= $2::timestamptz + interval '30 hours'
           AND (h1_notified_at IS NULL OR h0_notified_at IS NULL)
         ORDER BY due_at ASC
         LIMIT 50`
      : `SELECT id, user_id, title, notes, platforms, due_at, h1_notified_at, h0_notified_at
         FROM content_tasks
         WHERE status <> 'done'
           AND due_at <= $1::timestamptz + interval '30 hours'
           AND (h1_notified_at IS NULL OR h0_notified_at IS NULL)
         ORDER BY due_at ASC
         LIMIT 100`,
    onlyUserId ? [onlyUserId, now] : [now]
  );

  let sent = 0;

  for (const task of res.rows) {
    const kind = determineDueReminderKind(task, now);
    if (!kind) continue;

    const copy = buildNotificationCopy(task, kind);
    const stampColumn = kind === 'h_minus_1' ? 'h1_notified_at' : 'h0_notified_at';

    // Atomically stamp the task first so concurrent cron ticks never send duplicates
    const claimRes = await pool.query<{ id: string }>(
      `UPDATE content_tasks
       SET ${stampColumn} = now(), updated_at = now()
       WHERE id = $1 AND ${stampColumn} IS NULL
       RETURNING id`,
      [task.id]
    );
    if (claimRes.rowCount === 0) continue;

    await pool.query(
      `INSERT INTO notifications (user_id, task_id, kind, title, body)
       VALUES ($1, $2, $3, $4, $5)`,
      [task.user_id, task.id, kind, copy.title, copy.body]
    );

    await sendPushToUser(pool, config, task.user_id, {
      title: copy.title,
      body: copy.body,
      url: '/planner',
      kind,
    });

    sent += 1;
  }

  return sent;
}
