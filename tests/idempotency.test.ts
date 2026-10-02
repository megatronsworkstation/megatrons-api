import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../src/db/client.js';
import { AppError } from '../src/lib/errors.js';
import { runIdempotent } from '../src/lib/idempotency.js';
import { createUser } from './helpers.js';

afterAll(closeDb);

describe('runIdempotent', () => {
  it('replays the saved result for the same key and input', async () => {
    const user = await createUser();
    let calls = 0;
    const run = () =>
      runIdempotent(
        getDb(),
        { actorId: user.id, operation: 'test', key: 'key-00000001', payload: { a: 1 } },
        async () => {
          calls++;
          return { status: 201, body: { n: calls } };
        },
      );

    const first = await run();
    const second = await run();
    expect(first).toMatchObject({ status: 201, body: { n: 1 }, replayed: false });
    expect(second).toMatchObject({ status: 201, body: { n: 1 }, replayed: true });
    expect(calls).toBe(1);
  });

  it('rejects the same key with different input', async () => {
    const user = await createUser();
    const scope = { actorId: user.id, operation: 'test', key: 'key-00000002' };
    await runIdempotent(getDb(), { ...scope, payload: { a: 1 } }, async () => ({
      status: 200,
      body: {},
    }));
    await expect(
      runIdempotent(getDb(), { ...scope, payload: { a: 2 } }, async () => ({
        status: 200,
        body: {},
      })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('frees the key when the write fails, so a retry can succeed', async () => {
    const user = await createUser();
    const scope = { actorId: user.id, operation: 'test', key: 'key-00000003', payload: {} };
    await expect(
      runIdempotent(getDb(), scope, async () => {
        throw new AppError('INVALID_STATE', 'nope');
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const retry = await runIdempotent(getDb(), scope, async () => ({
      status: 200,
      body: { ok: true },
    }));
    expect(retry.replayed).toBe(false);
  });

  it('runs once under concurrent duplicates', async () => {
    const user = await createUser();
    let calls = 0;
    const scope = { actorId: user.id, operation: 'test', key: 'key-00000004', payload: { x: 1 } };
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        runIdempotent(getDb(), scope, async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 50));
          return { status: 201, body: { id: 'once' } };
        }),
      ),
    );
    expect(calls).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(results.every((r) => (r.body as { id: string }).id === 'once')).toBe(true);
  });
});
