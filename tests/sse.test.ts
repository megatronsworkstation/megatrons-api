import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { emitAdminEvent, sseTiming } from '../src/modules/admin/events.js';
import { createUser, loginCookie } from './helpers.js';

let server: Server;
let base: string;

beforeAll(async () => {
  Object.assign(sseTiming, { pollMs: 50, streamMs: 3_000, keepAliveMs: 60_000 });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await closeDb();
});

/** Reads the SSE stream until `until` matches or the timeout passes. */
async function readStream(cookie: string, until: RegExp, headers: Record<string, string> = {}) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/v1/admin/events`, {
    headers: { cookie, ...headers },
    signal: ctrl.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const timeout = setTimeout(() => ctrl.abort(), 2_500);
  try {
    while (!until.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
  } catch {
    // aborted
  } finally {
    clearTimeout(timeout);
    ctrl.abort();
  }
  return { status: res.status, contentType: res.headers.get('content-type'), text };
}

describe('admin SSE stream', () => {
  it('rejects non-admins', async () => {
    const user = await createUser();
    const res = await fetch(`${base}/v1/admin/events`, {
      headers: { cookie: await loginCookie(user.id) },
    });
    expect(res.status).toBe(403);
  });

  it('delivers events committed after connecting, with resumable ids', async () => {
    const admin = await createUser({ type: 'ADMIN' });
    const cookie = await loginCookie(admin.id);

    const pending = readStream(cookie, /event: CHECK_IN_RECORDED/);
    await new Promise((r) => setTimeout(r, 300));
    await getDb().transaction((tx) =>
      emitAdminEvent(tx, 'CHECK_IN_RECORDED', { usageSessionId: 'abc' }),
    );
    const { status, contentType, text } = await pending;

    expect(status).toBe(200);
    expect(contentType).toMatch(/text\/event-stream/);
    expect(text).toMatch(/retry: \d+/);
    const id = /id: (\d+-\d+)\nevent: CHECK_IN_RECORDED\ndata: (.*)\n/.exec(text);
    expect(id).not.toBeNull();
    expect(JSON.parse(id![2]!)).toMatchObject({ type: 'CHECK_IN_RECORDED', usageSessionId: 'abc' });

    // Reconnecting with Last-Event-ID does not replay what was already delivered.
    const resumed = await readStream(cookie, /event: SESSION_STARTED/, {
      'last-event-id': id![1]!,
    });
    expect(resumed.text).not.toMatch(/CHECK_IN_RECORDED/);
  });

  it('never announces events from rolled-back transactions', async () => {
    const admin = await createUser({ type: 'ADMIN' });
    const cookie = await loginCookie(admin.id);
    const pending = readStream(cookie, /event: PURCHASE_VERIFIED/);
    await new Promise((r) => setTimeout(r, 300));
    await getDb()
      .transaction(async (tx) => {
        await emitAdminEvent(tx, 'PURCHASE_REJECTED', { purchaseId: 'rolled-back' });
        throw new Error('rollback');
      })
      .catch(() => undefined);
    await getDb().transaction((tx) =>
      emitAdminEvent(tx, 'PURCHASE_VERIFIED', { purchaseId: 'ok' }),
    );
    const { text } = await pending;
    expect(text).toMatch(/PURCHASE_VERIFIED/);
    expect(text).not.toMatch(/rolled-back/);
  });
});
