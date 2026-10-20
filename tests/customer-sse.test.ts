import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/create-app.js';
import { closeDb, getDb } from '../src/db/client.js';
import { emitCustomerEvent } from '../src/lib/events.js';
import { customerSseTiming } from '../src/modules/me/events.js';
import { createUser, loginCookie } from './helpers.js';

let server: Server;
let base: string;

beforeAll(async () => {
  Object.assign(customerSseTiming, { pollMs: 50, streamMs: 3_000, keepAliveMs: 60_000 });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.close();
  await closeDb();
});

async function readCustomerStream(cookie: string, until: RegExp, headers: Record<string, string> = {}) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/v1/me/events`, {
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

describe('customer SSE stream', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await fetch(`${base}/v1/me/events`);
    expect(res.status).toBe(401);
  });

  it('delivers events targeted to the user instantly', async () => {
    const user = await createUser();
    const cookie = await loginCookie(user.id);

    const pending = readCustomerStream(cookie, /event: PURCHASE_VERIFIED/);
    await new Promise((r) => setTimeout(r, 200));

    await getDb().transaction((tx) =>
      emitCustomerEvent(tx, {
        userId: user.id,
        type: 'PURCHASE_VERIFIED',
        payload: {
          purchaseId: 'test-purchase-123',
          paymentReference: 'MGT-XYZ',
          status: 'VERIFIED',
          planTitle: 'Day Pass',
        },
      }),
    );

    const { status, contentType, text } = await pending;
    expect(status).toBe(200);
    expect(contentType).toMatch(/text\/event-stream/);
    expect(text).toMatch(/event: PURCHASE_VERIFIED/);
    expect(text).toMatch(/MGT-XYZ/);
    expect(text).toMatch(/Day Pass/);
  });

  it('does not leak events destined for another customer', async () => {
    const userA = await createUser();
    const userB = await createUser();
    const cookieA = await loginCookie(userA.id);

    const pendingA = readCustomerStream(cookieA, /event: PURCHASE_VERIFIED/);
    await new Promise((r) => setTimeout(r, 200));

    // Emit event for User B only
    await getDb().transaction((tx) =>
      emitCustomerEvent(tx, {
        userId: userB.id,
        type: 'PURCHASE_VERIFIED',
        payload: {
          purchaseId: 'user-b-purchase',
          paymentReference: 'MGT-USER-B',
        },
      }),
    );

    // Wait short time, stream should not receive User B's event
    await new Promise((r) => setTimeout(r, 400));
    
    // Now emit event for User A so stream finishes
    await getDb().transaction((tx) =>
      emitCustomerEvent(tx, {
        userId: userA.id,
        type: 'PURCHASE_VERIFIED',
        payload: {
          purchaseId: 'user-a-purchase',
          paymentReference: 'MGT-USER-A',
        },
      }),
    );

    const { text } = await pendingA;
    expect(text).toMatch(/MGT-USER-A/);
    expect(text).not.toMatch(/MGT-USER-B/);
  });
});
