import { startLocalS3 } from './local-s3.mjs';
import { startLocalMail } from './local-mail.mjs';
/* global fetch, AbortSignal, FormData, Blob, AbortController */
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { setTimeout, clearTimeout } from 'node:timers';
import console from 'node:console';

/** Built-server HTTP verification. Creates and drops its own local database. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

if (process.env.MEGATRON_E2E_CHILD === '1') {
  const { config } = await import('../dist/src/config/index.js');
  const { businessDate } = await import('../dist/src/lib/time.js');
  const { createApp } = await import('../dist/src/create-app.js');
  const { closeDb } = await import('../dist/src/db/client.js');
  const { sseTiming } = await import('../dist/src/modules/admin/events.js');
  const date = businessDate(new Date());
  // The parent exercises both a closed day and an open day without editing business configuration.
  config.schedule.overrides.unshift({ date, closed: true });
  Object.assign(sseTiming, { pollMs: 50, streamMs: 3_000 });
  const server = createApp().listen(0, '127.0.0.1', () =>
    process.send({ port: server.address().port }),
  );
  process.on('message', (message) => {
    if (message === 'open') {
      config.schedule.overrides[0] = { date, open: '00:00', close: '23:59' };
      process.send('opened');
    }
  });
  process.on('SIGTERM', () => server.close(() => void closeDb().then(() => process.exit(0))));
} else {
  await run();
}

async function run() {
  const source = new URL(
    process.env.TEST_DATABASE_URL ?? 'postgres://megatron:megatron@localhost:5432/megatron_test',
  );
  if (!['localhost', '127.0.0.1', '[::1]'].includes(source.hostname))
    throw new Error('E2E creates databases only on local Postgres.');
  if (!/(?:^|[_-])test(?:$|[_-])/.test(source.pathname.slice(1)))
    throw new Error('Use a disposable TEST_DATABASE_URL.');
  const name = `megatron_e2e_${randomUUID().replaceAll('-', '')}_test`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const adminDb = new pg.Pool({ connectionString: adminUrl.href, connectionTimeoutMillis: 5_000 });
  const isolated = new URL(source);
  isolated.pathname = `/${name}`;
  const checks = [];
  const limitations = [
    'Google responses are mocked in Vitest; live Google login was not exercised.',
    'S3rver verifies local storage transport and bytes; production S3 policies and compatibility remain unverified.',
    'A local mail acceptance fixture receives notifications; real mailbox delivery and deployed Vercel/browser cookie behavior were not exercised.',
  ];
  let child;
  let s3;
  let mail;
  let pool;
  let closeDb;
  try {
    await adminDb.query(`create database "${name}"`);
    pool = new pg.Pool({ connectionString: isolated.href });
    await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
    s3 = await startLocalS3();
    mail = await startLocalMail();
    const runtime = {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: isolated.href,
      DATABASE_DIRECT_URL: isolated.href,
      TEST_DATABASE_URL: isolated.href,
      HASH_SECRET: randomUUID() + randomUUID(),
      VOUCHER_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      CRON_SECRET: 'test-cron-secret-123',
      WEB_ORIGINS: 'http://localhost:3000/',
      API_URL: 'http://localhost:4000',
      COOKIE_DOMAIN: '',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      ...s3.settings,
      PLUNK_API_KEY: 'sk_e2e_local',
      PLUNK_API_URL: mail.url,
      LOG_LEVEL: 'silent',
    };
    Object.assign(process.env, runtime);
    const dbModule = await import('../dist/src/db/client.js');
    closeDb = dbModule.closeDb;
    const { createAuthSession, SESSION_COOKIE } =
      await import('../dist/src/modules/auth/session.js');
    const { buildApi } = await import('../dist/src/http/api.js');
    const user = { id: randomUUID(), email: 'customer@e2e.test.local' };
    const admin = { id: randomUUID(), email: 'admin@e2e.test.local' };
    for (const [actor, role] of [
      [user, 'USER'],
      [admin, 'ADMIN'],
    ]) {
      await pool.query(
        'insert into users (id,email,email_normalized,name,phone,type) values ($1,$2,$2,$3,$4,$5)',
        [actor.id, actor.email, 'E2E User', '08012345678', role],
      );
      const { token } = await createAuthSession(dbModule.getDb(), actor.id);
      actor.cookie = `${SESSION_COOKIE}=${token}`;
    }
    child = fork(new URL(import.meta.url), {
      env: { ...runtime, MEGATRON_E2E_CHILD: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let errors = '';
    child.stderr.on('data', (data) => {
      errors = (errors + data).slice(-3000);
    });
    // Drain stdout so logging cannot block the child. Never include cookie/token output in reports.
    child.stdout.resume();
    const [ready] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
      once(child, 'exit').then(() => {
        throw new Error(`E2E server exited: ${errors}`);
      }),
    ]);
    const base = `http://127.0.0.1:${ready.port}`;
    async function http(
      label,
      path,
      expected,
      { actor, body, key, method = 'GET', form, extraHeaders = {} } = {},
    ) {
      const response = await fetch(base + path, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: {
          ...(actor ? { Cookie: actor.cookie, Origin: 'http://localhost:3000' } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...extraHeaders,
        },
        body: form ?? (body ? JSON.stringify(body) : undefined),
      });
      const data = response.headers.get('content-type')?.includes('application/json')
        ? await response.json()
        : null;
      assert.equal(response.status, expected, `${label}: ${data?.code ?? response.status}`);
      checks.push({
        label,
        method,
        path,
        status: response.status,
        ...(data?.code ? { code: data.code } : {}),
      });
      return data;
    }
    await http('Database health', '/v1/health', 200);
    await http('Business hours', '/v1/info', 200);
    await http('Missing session rejected', '/v1/me', 401);
    const me = await http('Customer profile', '/v1/me', 200, { actor: user });
    assert.equal(me.id, user.id);
    await http('Role guard', '/v1/admin/config', 403, { actor: user });
    await http('Admin config', '/v1/admin/config', 200, { actor: admin });
    const plan = await http('Create plan', '/v1/admin/plans', 201, {
      method: 'POST',
      actor: admin,
      body: {
        title: `E2E ${randomUUID()}`,
        type: 'BASIC',
        priceKobo: 100_000,
        durationValue: 1,
        durationUnit: 'HOURS',
      },
    });
    await http('Admin plan details', `/v1/admin/plans/${plan.id}`, 200, { actor: admin });
    await http('Public catalog', '/v1/plans', 200);
    const startedKey = randomUUID();
    const started = await http('Start purchase', '/v1/purchases', 201, {
      actor: user,
      method: 'POST',
      key: startedKey,
      body: { planId: plan.id },
    });
    const replay = await http('Replay purchase', '/v1/purchases', 201, {
      actor: user,
      method: 'POST',
      key: startedKey,
      body: { planId: plan.id },
    });
    assert.deepEqual(replay, started);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9kAAAAASUVORK5CYII=',
      'base64',
    );
    function receipt(field = 'file') {
      const form = new FormData();
      form.append(field, new Blob([png], { type: 'image/png' }), 'receipt.png');
      return form;
    }
    const uploaded = await http(
      'Store receipt bytes',
      `/v1/purchases/${started.id}/receipts`,
      201,
      { actor: user, method: 'POST', key: randomUUID(), form: receipt() },
    );
    assert.equal(uploaded.latestReceipt.version, 1);
    await http('Customer purchases', '/v1/me/purchases', 200, { actor: user });
    const checkoutKey = randomUUID();
    // The customer app's CartDrawer sends the file as `receipt`.
    function cart() {
      const form = receipt('receipt');
      form.append('items', JSON.stringify([{ planId: plan.id, quantity: 2 }]));
      return form;
    }
    const order = await http('Multi-item checkout', '/v1/purchases/checkout', 201, {
      actor: user,
      method: 'POST',
      key: checkoutKey,
      form: cart(),
    });
    const orderRetry = await http('Replay checkout', '/v1/purchases/checkout', 201, {
      actor: user,
      method: 'POST',
      key: checkoutKey,
      form: cart(),
    });
    assert.deepEqual(orderRetry, order);
    assert.equal(order.purchases.length, 2);
    const first = order.purchases[1];
    await http('Reject stale review', `/v1/admin/purchases/${first.id}/verify`, 409, {
      actor: admin,
      method: 'POST',
      key: randomUUID(),
      body: { reviewedReceiptId: randomUUID() },
    });
    const verifyKey = randomUUID();
    const verifyInput = {
      reviewedReceiptId: first.latestReceipt.id,
      verifiedPaymentReference: 'E2E-BANK-REF',
    };
    await http('Verify payment order', `/v1/admin/purchases/${first.id}/verify`, 200, {
      actor: admin,
      method: 'POST',
      key: verifyKey,
      body: verifyInput,
    });
    await http('Replay payment review', `/v1/admin/purchases/${first.id}/verify`, 200, {
      actor: admin,
      method: 'POST',
      key: verifyKey,
      body: verifyInput,
    });
    await http('Admin purchase orders', '/v1/admin/purchases', 200, { actor: admin });
    await http('Pending check-ins', '/v1/admin/sessions/pending', 200, { actor: admin });
    await http('Closed day rejected', '/v1/admin/sessions/check-in', 409, {
      actor: admin,
      method: 'POST',
      body: { purchaseId: first.id },
    });
    const opened = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    child.send('open');
    await opened;
    let session = await http('Check in customer', '/v1/admin/sessions/check-in', 200, {
      actor: admin,
      method: 'POST',
      body: { purchaseId: first.id },
    });
    const again = await http('Repeated check-in', '/v1/admin/sessions/check-in', 200, {
      actor: admin,
      method: 'POST',
      body: { purchaseId: first.id },
    });
    assert.equal(again.session.id, session.session.id);
    const active = await http('Customer active access', '/v1/me/sessions/active', 200, {
      actor: user,
    });
    assert.equal(active.session.id, session.session.id);
    await http('Customer history', '/v1/me/sessions', 200, { actor: user });
    await http('Admin active sessions', '/v1/admin/sessions/active', 200, { actor: admin });
    await http('Second active plan rejected', '/v1/admin/sessions/check-in', 409, {
      actor: admin,
      method: 'POST',
      body: { purchaseId: order.purchases[0].id },
    });
    await http('Terminate access', `/v1/admin/sessions/${session.session.id}/terminate`, 200, {
      actor: admin,
      method: 'POST',
      key: randomUUID(),
      body: { reason: 'E2E complete' },
    });
    const ended = await http('Customer sees ended access', '/v1/me/sessions/active', 200, {
      actor: user,
    });
    assert.equal(ended.session, null);
    await http('Reject remaining pending order', `/v1/admin/purchases/${started.id}/reject`, 200, {
      actor: admin,
      method: 'POST',
      key: randomUUID(),
      body: { reviewedReceiptId: uploaded.latestReceipt.id, reason: 'E2E rejected receipt' },
    });
    // A missing handler or an unexercised former scaffold fails the complete-flow run.
    const unfinished = [];
    for (const [path, methods] of Object.entries(buildApi().document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (operation.description?.includes('_Status: not implemented yet')) {
          unfinished.push({
            method: method.toUpperCase(),
            path,
            operationId: operation.operationId,
          });
        }
      }
    }
    assert.equal(unfinished.length, 0, 'All documented operations must have handlers.');
    await http('Customer purchase details', `/v1/me/purchases/${started.id}`, 200, { actor: user });
    await http('Admin purchase details', `/v1/admin/purchases/${started.id}`, 200, {
      actor: admin,
    });
    for (const [actor, path] of [
      [user, `/v1/me/purchases/${started.id}/receipts/${uploaded.latestReceipt.id}/url`],
      [admin, `/v1/admin/purchases/${started.id}/receipts/${uploaded.latestReceipt.id}/url`],
    ]) {
      const link = await http('Private receipt download link', path, 200, { actor });
      const downloaded = await fetch(link.url);
      assert.equal(downloaded.status, 200);
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
      checks.push({
        label: 'Stored receipt bytes match upload',
        method: 'GET',
        path: '[signed private storage URL]',
        status: 200,
      });
    }
    const managed = await http('Create managed customer', '/v1/admin/users', 201, {
      actor: admin,
      method: 'POST',
      body: {
        name: 'Managed E2E',
        email: 'managed@e2e.test.local',
        phone: '08011111111',
        sendInvitation: true,
      },
    });
    await http('List managed customer', '/v1/admin/users?search=managed%40e2e.test.local', 200, {
      actor: admin,
    });
    await http('Read managed customer', `/v1/admin/users/${managed.id}`, 200, { actor: admin });
    await http('Update managed customer', `/v1/admin/users/${managed.id}`, 200, {
      actor: admin,
      method: 'PATCH',
      body: { name: 'Updated Managed' },
    });
    const newEmail = 'managed-new@e2e.test.local';
    await http('Request verified email change', `/v1/admin/users/${managed.id}`, 200, {
      actor: admin,
      method: 'PATCH',
      body: { email: newEmail },
    });
    await http('Deliver email verification to local provider', '/v1/internal/cron/run', 200, {
      extraHeaders: { Authorization: 'Bearer test-cron-secret-123' },
    });
    const challenge = [...mail.messages.values()].find((m) => m.to === newEmail);
    assert.ok(challenge);
    const token = decodeURIComponent(/token=([^"<&]+)/.exec(challenge.body)[1]);
    await http('Confirm email possession', '/v1/auth/email-change/confirm', 200, {
      method: 'POST',
      body: { token },
    });
    const changed = await http(
      'Verified email visible to admin',
      `/v1/admin/users/${managed.id}`,
      200,
      { actor: admin },
    );
    assert.equal(changed.email, newEmail);
    await http('Suspend managed customer', `/v1/admin/users/${managed.id}/suspend`, 200, {
      actor: admin,
      method: 'POST',
      body: { reason: 'E2E review' },
    });
    await http('Reactivate managed customer', `/v1/admin/users/${managed.id}/reactivate`, 200, {
      actor: admin,
      method: 'POST',
      body: { reason: 'E2E resolved' },
    });
    const newOrder = await http(
      'New order for combined verification',
      '/v1/purchases/checkout',
      201,
      { actor: user, method: 'POST', key: randomUUID(), form: cart() },
    );
    const selected = newOrder.purchases[0];
    await http('Check-in preview', `/v1/admin/check-in/${selected.id}`, 200, { actor: admin });
    const confirmed = await http(
      'Atomic verification and activation',
      '/v1/admin/check-in/confirm',
      201,
      {
        actor: admin,
        method: 'POST',
        key: randomUUID(),
        body: {
          purchaseId: selected.id,
          reviewedReceiptId: selected.latestReceipt.id,
          verifiedPaymentReference: 'E2E-COMBINED-BANK',
          paymentDestinationId: 'primary',
          receivedAmountKobo: newOrder.totalAmountKobo,
        },
      },
    );
    await http('Session details', `/v1/admin/sessions/${confirmed.session.id}`, 200, {
      actor: admin,
    });
    const existing = await http(
      'Existing session attendance',
      `/v1/admin/sessions/${confirmed.session.id}/check-in`,
      200,
      { actor: admin, method: 'POST', key: randomUUID() },
    );
    assert.equal(existing.created, false);
    await http('Today attendance', '/v1/admin/check-ins/today', 200, { actor: admin });
    const history = await http('Admin session history', '/v1/admin/sessions', 200, {
      actor: admin,
    });
    assert.ok(history.items.some((s) => s.id === session.session.id));
    await http('Deactivate managed customer', `/v1/admin/users/${managed.id}/deactivate`, 200, {
      actor: admin,
      method: 'POST',
      body: { reason: 'E2E completed' },
    });
    mail.failOnce();
    await http('Cron retries transient mail failure', '/v1/internal/cron/run', 200, {
      extraHeaders: { Authorization: 'Bearer test-cron-secret-123' },
    });
    await pool.query(
      "update notification_jobs set next_attempt_at = now() where status = 'PENDING'",
    );
    await http('Cron accepts queued notifications', '/v1/internal/cron/run', 200, {
      extraHeaders: { Authorization: 'Bearer test-cron-secret-123' },
    });
    assert.ok(mail.messages.size > 0, 'Notifications must reach the local provider fixture.');
    const ctrl = new AbortController();
    const sse = await fetch(base + '/v1/admin/events', {
      headers: { Cookie: admin.cookie },
      signal: ctrl.signal,
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type'), /text\/event-stream/);
    ctrl.abort();
    checks.push({
      label: 'Admin SSE connects',
      method: 'GET',
      path: '/v1/admin/events',
      status: 200,
    });
    await http('Logout', '/v1/auth/logout', 204, { actor: user, method: 'POST' });
    await http('Revoked session rejected', '/v1/me', 401, { actor: user });
    const counts = (
      await pool.query(
        'select (select count(*)::int from purchase_sessions) purchases, (select count(*)::int from check_ins) check_ins, (select count(*)::int from admin_events) events',
      )
    ).rows[0];
    assert.equal(counts.purchases, 5);
    assert.equal(counts.check_ins, 2);
    const required = [
      'runCron',
      'getMyPurchaseSession',
      'getMyReceiptUrl',
      'addUser',
      'getUser',
      'updateUser',
      'suspendUser',
      'reactivateUser',
      'deleteUser',
      'adminGetPlan',
      'getPurchaseSession',
      'getReceiptUrl',
      'getCheckInDetails',
      'confirmAndCheckIn',
      'checkInExistingSession',
      'listPastSessions',
      'getSession',
      'listTodayCheckIns',
    ];
    const formerScaffoldCoverage = [];
    for (const [path, methods] of Object.entries(buildApi().document.paths))
      for (const [method, operation] of Object.entries(methods)) {
        if (!required.includes(operation.operationId)) continue;
        const pattern = new RegExp('^' + path.replace(/\{[^}]+\}/g, '[^/?]+') + '(?:\\?.*)?$');
        assert.ok(
          checks.some(
            (c) => c.method === method.toUpperCase() && pattern.test(c.path) && c.status < 300,
          ),
          `Operation not exercised: ${operation.operationId}`,
        );
        formerScaffoldCoverage.push(operation.operationId);
      }
    assert.equal(formerScaffoldCoverage.length, 18);
    const report = {
      date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date()),
      baseCommit:
        process.env.E2E_BASE_COMMIT ||
        gitOutput('rev-parse', '--verify', 'main') ||
        gitOutput('rev-parse', '--verify', 'origin/main'),
      branch:
        process.env.GITHUB_HEAD_REF ||
        process.env.GITHUB_REF_NAME ||
        gitOutput('branch', '--show-current'),
      runtime: process.version,
      checksPassed: checks.length,
      checks,
      databaseCounts: counts,
      unfinishedOperations: unfinished,
      formerScaffoldCoverage,
      limitations,
      storedReceiptBytesVerified: true,
      notificationAcceptances: mail.messages.size,
      schedule: 'Closed-day check followed by isolated open-day override in the child process.',
      authentication: 'Seeded customer/admin sessions; real Google login not attempted.',
      database: 'Fresh disposable database migrated from this branch; dropped in finally.',
    };
    const output = process.env.E2E_REPORT ?? '/tmp/megatron-main-e2e.json';
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    console.log(
      JSON.stringify({
        checksPassed: checks.length,
        counts,
        unfinishedOperations: unfinished.length,
        report: output,
      }),
    );
  } finally {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      await exited;
      clearTimeout(timer);
    }
    await s3?.close();
    await mail?.close();
    await closeDb?.();
    await pool?.end();
    try {
      // A pool can resolve end() before Postgres has processed every socket's termination.
      // Wait for disconnection so database removal cannot interrupt a closing idle client.
      const deadline = Date.now() + 5_000;
      while (true) {
        const { rows } = await adminDb.query(
          'select count(*)::int as connections from pg_stat_activity where datname = $1',
          [name],
        );
        if (rows[0].connections === 0) break;
        assert.ok(Date.now() < deadline, 'E2E database connections did not close before cleanup');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await adminDb.query(`drop database if exists "${name}"`);
    } finally {
      await adminDb.end();
    }
  }
}

function gitOutput(...args) {
  try {
    return (
      execFileSync('git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    );
  } catch {
    return null;
  }
}
