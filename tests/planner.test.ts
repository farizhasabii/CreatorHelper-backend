import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';
import {
  determineDueReminderKind,
  processDueReminders,
} from '../dist/worker/reminders.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 29),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  metaGraphVersion: 'v21.0',
  geminiModel: 'gemini-2.5-flash',
  storageDriver: 'local',
  localUploadDir: './uploads',
  maxVideoBytes: 500 * 1024 * 1024,
  s3Region: 'auto',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
  vapidSubject: 'mailto:test@example.com',
};

test('determineDueReminderKind fires h_minus_1 at H-1 and h_day on due day without duplicates', () => {
  const now = new Date('2026-12-12T10:00:00.000Z');

  // 48h away -> too early
  assert.equal(
    determineDueReminderKind(
      {
        due_at: new Date('2026-12-14T10:00:00.000Z'),
        h1_notified_at: null,
        h0_notified_at: null,
      },
      now
    ),
    null
  );

  // 24h away -> H-1
  assert.equal(
    determineDueReminderKind(
      {
        due_at: new Date('2026-12-13T10:00:00.000Z'),
        h1_notified_at: null,
        h0_notified_at: null,
      },
      now
    ),
    'h_minus_1'
  );

  // Already sent H-1 -> null until H-0 window
  assert.equal(
    determineDueReminderKind(
      {
        due_at: new Date('2026-12-13T10:00:00.000Z'),
        h1_notified_at: now,
        h0_notified_at: null,
      },
      now
    ),
    null
  );

  // 2h away -> H-0
  assert.equal(
    determineDueReminderKind(
      {
        due_at: new Date('2026-12-12T12:00:00.000Z'),
        h1_notified_at: now,
        h0_notified_at: null,
      },
      now
    ),
    'h_day'
  );
});

test('processDueReminders stamps task and inserts H-1 and H-0 notifications', async () => {
  const insertedNotifs: Array<{ kind: string; title: string }> = [];
  const now = new Date('2026-12-12T10:00:00.000Z');

  const stubPool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM content_tasks')) {
        return {
          rows: [
            {
              id: 't-h1',
              user_id: 'u1',
              title: 'Film Coffee Reel',
              notes: '',
              platforms: ['instagram', 'tiktok'],
              due_at: new Date('2026-12-13T08:00:00.000Z'),
              h1_notified_at: null,
              h0_notified_at: null,
            },
            {
              id: 't-h0',
              user_id: 'u1',
              title: 'Post Garlic Potatoes',
              notes: '',
              platforms: ['youtube'],
              due_at: new Date('2026-12-12T12:00:00.000Z'),
              h1_notified_at: new Date('2026-12-11T12:00:00.000Z'),
              h0_notified_at: null,
            },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('UPDATE content_tasks')) {
        return { rows: [{ id: params?.[0] }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO notifications')) {
        insertedNotifs.push({
          kind: String(params?.[2]),
          title: String(params?.[3]),
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const sent = await processDueReminders(stubPool, testConfig, undefined, now);
  assert.equal(sent, 2);
  assert.equal(insertedNotifs[0]?.kind, 'h_minus_1');
  assert.ok(insertedNotifs[0]?.title.includes('H-1'));
  assert.equal(insertedNotifs[1]?.kind, 'h_day');
  assert.ok(insertedNotifs[1]?.title.includes('H-0'));
});

test('POST /api/v1/tasks creates a scheduled content task and GET /api/v1/notifications returns unread count', async () => {
  const now = new Date();
  const stubPool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO content_tasks')) {
        return {
          rows: [
            {
              id: 'aaaa1111-1111-1111-1111-111111111111',
              title: params?.[1],
              notes: params?.[2],
              platforms: params?.[3],
              due_at: params?.[4],
              status: params?.[5],
              h1_notified_at: null,
              h0_notified_at: null,
              created_at: now,
              updated_at: now,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM notifications')) {
        return {
          rows: [
            {
              id: 'bbbb1111-1111-1111-1111-111111111111',
              task_id: 'aaaa1111-1111-1111-1111-111111111111',
              kind: 'h_minus_1',
              title: 'H-1 Reminder: Film Studio Tour',
              body: 'Due tomorrow!',
              read_at: null,
              created_at: now,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const app = await buildApp(testConfig, stubPool);
  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        title: 'Film Studio Tour',
        notes: 'Use wide lens',
        platforms: ['youtube', 'instagram'],
        dueAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      },
    });
    assert.equal(createRes.statusCode, 201);

    const notifRes = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications',
      headers: { cookie: 'sp_session=valid' },
    });
    assert.equal(notifRes.statusCode, 200);
    const body = notifRes.json() as { unreadCount: number; notifications: unknown[] };
    assert.equal(body.unreadCount, 1);
    assert.equal(body.notifications.length, 1);
  } finally {
    await app.close();
  }
});
