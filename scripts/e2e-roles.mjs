/* global process, console, Buffer, URL, fetch, FormData, Blob, AbortController, AbortSignal, TextDecoder, setTimeout, clearTimeout */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { eq, inArray } from 'drizzle-orm';
import { config } from '../dist/src/config/index.js';
import { createApp } from '../dist/src/create-app.js';
import { getDb, closeDb } from '../dist/src/db/client.js';
import { users, authSessions, checkIns, notificationJobs, purchaseReceipts,
  purchaseSessions, receiptObjectReservations, requestKeys, adminActions } from '../dist/src/db/schema/index.js';
import { createAuthSession, SESSION_COOKIE } from '../dist/src/modules/auth/session.js';
import { businessDate } from '../dist/src/lib/time.js';

// Fixture sessions deliberately bypass Google sign-in. All business steps use HTTP.
// Only a dedicated database provisioned for this harness may be used.
const databaseName = new URL(process.env.DATABASE_URL).pathname.slice(1);
assert.match(databaseName, /^megatron_role_e2e_[a-f0-9]{8}$/);
assert.ok(!process.env.PLUNK_API_KEY, 'This harness must not send real emails.');
assert.ok(process.env.E2E_STORAGE_SCRIPT, 'Provide the local S3 fixture process.');
const runId = randomUUID().slice(0, 8);
const db = getDb();
const originalOverrides = config.schedule.overrides;
const report = {
  runId, commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  startedAt: new Date().toISOString(), status: 'running', steps: [],
  boundaries: {
    login: 'Fixture sessions; real Google credentials are absent.',
    storage: 'S3rver 3.7.1 over HTTP with filesystem bytes; it does not verify SigV4 signatures.',
    email: 'Real provider key is absent; assert queued jobs and deferred delivery.',
    payment: 'Example local bank settings; staff-supplied evidence, no live bank verification.',
    schedule: 'Closed-day and open-day date overrides in this process only.',
  },
};
const reportPath = process.env.E2E_REPORT ?? 'docs/verification/2026-10-11/role-e2e.json';
let storageProcess;
let server;
const streams = [];
const ownedUserIds = [];
let base;

function record(label, method, status, requestId) {
  report.steps.push({ label, method, status, ...(requestId ? { requestId } : {}) });
  console.log('PASS ' + label + ' [' + status + ']');
}

async function api(label, method, path, status, headers = {}, body) {
  const multipart = body instanceof FormData;
  const response = await fetch(base + path, {
    method, headers: { ...headers, ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const result = response.status === 204 ? null : await response.json();
  assert.equal(response.status, status, label + ': status=' + response.status + ' code=' + (result?.code ?? 'none'));
  record(label, method, response.status, response.headers.get('x-request-id'));
  return result;
}

async function account(type, name) {
  const email = type.toLowerCase() + '-' + randomUUID() + '@example.invalid';
  const [user] = await db.insert(users).values({ email, emailNormalized: email, type, name }).returning();
  ownedUserIds.push(user.id);
  return user;
}

async function fixtureHeaders(userId, label) {
  const { token } = await createAuthSession(db, userId);
  const cookie = SESSION_COOKIE + '=' + token;
  const response = await fetch(base + '/v1/auth/csrf', { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const value = await response.json();
  const companion = response.headers.getSetCookie().map(value => value.split(';')[0]).find(value => /mg_csrf=/.test(value));
  assert.ok(companion);
  record(label, 'GET', 200, response.headers.get('x-request-id'));
  return { Cookie: cookie + '; ' + companion, Origin: configOrigin(), 'X-CSRF-Token': value.token };
}

function configOrigin() {
  return process.env.WEB_ORIGINS.split(',')[0].trim();
}

function keyed(headers, key = randomUUID()) {
  return { ...headers, 'Idempotency-Key': key };
}

function pdf(note) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const text = 'BT /F1 12 Tf 20 100 Td (' + note + ') Tj ET\n';
  objects.push('<< /Length ' + Buffer.byteLength(text) + ' >>\nstream\n' + text + 'endstream');
  let data = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(data));
    data += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  const xref = Buffer.byteLength(data);
  data += 'xref\n0 6\n0000000000 65535 f \n';
  data += offsets.slice(1).map(value => String(value).padStart(10, '0') + ' 00000 n \n').join('');
  data += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(data);
}

function upload(data, filename = 'receipt.pdf', type = 'application/pdf') {
  const body = new FormData();
  body.set('file', new Blob([data], { type }), filename);
  return body;
}

async function startStorage() {
  storageProcess = spawn(process.execPath, [process.env.E2E_STORAGE_SCRIPT], {
    env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Local storage startup timed out')), 10_000);
    storageProcess.once('exit', () => { clearTimeout(timeout); reject(new Error('Local storage process exited')); });
    storageProcess.stdout.on('data', data => {
      if (data.toString().includes('STORAGE_READY')) { clearTimeout(timeout); resolve(); }
    });
  });
}

async function stream(headers, lastId) {
  const controller = new AbortController();
  const response = await fetch(base + '/v1/admin/events', {
    headers: { Cookie: headers.Cookie, ...(lastId ? { 'Last-Event-ID': lastId } : {}) }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const state = { controller, events: [], buffer: '', task: null };
  state.task = (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        state.buffer += decoder.decode(chunk.value, { stream: true });
        let index;
        while ((index = state.buffer.indexOf('\n\n')) >= 0) {
          const block = state.buffer.slice(0, index);
          state.buffer = state.buffer.slice(index + 2);
          const id = /^id: (.+)$/m.exec(block)?.[1];
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (id && event && data) state.events.push({ id, event, data: JSON.parse(data) });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      await reader.cancel().catch(() => {});
    }
  })();
  streams.push(state);
  return state;
}

async function waitFor(predicate) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for committed SSE events');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

try {
  server = createApp().listen(Number(process.env.PORT), '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  report.instance = { database: databaseName, url: base, storageEndpoint: process.env.S3_ENDPOINT };

  assert.deepEqual(await api('Anonymous health', 'GET', '/v1/health', 200), { ok: true, db: 'up' });
  const catalog = await api('Anonymous catalog', 'GET', '/v1/plans', 200);
  assert.ok(catalog.items.length >= 13);
  await api('Anonymous profile denied', 'GET', '/v1/me', 401);
  await api('Anonymous admin denied', 'GET', '/v1/admin/plans', 401);
  const google = await api('Missing Google client reported', 'GET', '/v1/auth/oauth/google/url?returnPath=/dashboard', 503);
  assert.equal(google.code, 'AUTH_PROVIDER_UNAVAILABLE');

  const admin = await account('ADMIN', 'Role E2E Admin');
  const customer = await account('USER', null);
  const other = await account('USER', 'Other Customer');
  const adminHeaders = await fixtureHeaders(admin.id, 'Admin CSRF issued');
  let customerHeaders = await fixtureHeaders(customer.id, 'Customer CSRF issued');
  const otherHeaders = await fixtureHeaders(other.id, 'Other customer CSRF issued');
  assert.equal((await api('Admin profile role', 'GET', '/v1/me', 200, adminHeaders)).role, 'ADMIN');
  assert.equal((await api('New customer incomplete profile', 'GET', '/v1/me', 200, customerHeaders)).profileComplete, false);
  await api('Customer denied admin list', 'GET', '/v1/admin/users', 403, customerHeaders);
  await api('Customer denied admin SSE', 'GET', '/v1/admin/events', 403, customerHeaders);
  await api('Missing CSRF denied', 'PATCH', '/v1/me', 403, { Cookie: customerHeaders.Cookie, Origin: customerHeaders.Origin }, { name: 'Denied' });
  await api('Forged CSRF denied', 'PATCH', '/v1/me', 403, { ...customerHeaders, 'X-CSRF-Token': 'forged' }, { name: 'Denied' });
  await api('Cross-origin write denied', 'PATCH', '/v1/me', 403, { ...customerHeaders, Origin: 'https://evil.example.invalid' }, { name: 'Denied' });
  const completed = await api('Customer completes profile', 'PATCH', '/v1/me', 200, customerHeaders, { name: 'Role E2E Customer', phone: '+2348000000000', role: 'ADMIN' });
  assert.equal(completed.role, 'USER');
  assert.equal(completed.profileComplete, true);
  await api('Customer clears phone', 'PATCH', '/v1/me', 200, customerHeaders, { phone: null });
  await api('Customer invalid profile rejected', 'PATCH', '/v1/me', 422, customerHeaders, { name: '' });

  const events = await stream(adminHeaders);
  record('Admin live event stream opens', 'GET', 200);
  const title = 'Role E2E ' + runId;
  const planBody = { title, type: 'VIP', priceKobo: 100_000, durationValue: 1, durationUnit: 'HOURS' };
  await api('Customer cannot create plans', 'POST', '/v1/admin/plans', 403, customerHeaders, planBody);
  const plan = await api('Admin creates plan', 'POST', '/v1/admin/plans', 201, adminHeaders, planBody);
  await api('Duplicate plan title rejected', 'POST', '/v1/admin/plans', 409, adminHeaders, planBody);
  assert.equal((await api('Customer sees new plan', 'GET', '/v1/plans?search=' + encodeURIComponent(title), 200, customerHeaders)).items[0].id, plan.id);
  await api('Purchase requires idempotency key', 'POST', '/v1/purchases', 422, customerHeaders, { planId: plan.id });
  const purchaseKey = randomUUID();
  const purchaseHeaders = keyed(customerHeaders, purchaseKey);
  const starts = await Promise.all([
    api('Customer starts purchase', 'POST', '/v1/purchases', 201, purchaseHeaders, { planId: plan.id, priceKobo: 1 }),
    api('Concurrent purchase retry', 'POST', '/v1/purchases', 201, purchaseHeaders, { planId: plan.id, priceKobo: 1 }),
  ]);
  const purchase = starts[0];
  assert.equal(starts[1].id, purchase.id);
  assert.equal(purchase.expectedAmountKobo, 100_000);
  assert.equal(purchase.status, 'AWAITING_RECEIPT');
  await api('Changed keyed purchase input rejected', 'POST', '/v1/purchases', 409, purchaseHeaders, { planId: randomUUID() });
  await api('Other customer cannot read purchase', 'GET', '/v1/me/purchases/' + purchase.id, 404, otherHeaders);

  const bytes = pdf('Role receipt ' + runId);
  const uploadPath = '/v1/purchases/' + purchase.id + '/receipts';
  const uploadKey = randomUUID();
  const unavailable = await api('Unavailable storage produces safe retryable error', 'POST', uploadPath, 503, keyed(customerHeaders, uploadKey), upload(bytes));
  assert.equal(unavailable.code, 'STORAGE_UNAVAILABLE');
  const unchanged = await api('Failed upload leaves purchase unchanged', 'GET', '/v1/me/purchases/' + purchase.id, 200, customerHeaders);
  assert.equal(unchanged.status, 'AWAITING_RECEIPT');
  assert.equal(unchanged.receipts.length, 0);
  assert.equal(unchanged.voucher, null);
  await startStorage();
  await api('Invalid receipt bytes rejected', 'POST', uploadPath, 422, keyed(customerHeaders), upload(Buffer.from('not a receipt')));
  await api('Other customer cannot upload receipt', 'POST', uploadPath, 404, keyed(otherHeaders), upload(bytes));
  const submitted = await api('Customer uploads receipt through S3 HTTP', 'POST', uploadPath, 201, keyed(customerHeaders, uploadKey), upload(bytes));
  assert.equal(submitted.purchase.status, 'PENDING_VERIFICATION');
  assert.equal(submitted.voucher.status, 'UNUSED');
  assert.equal(submitted.isFirstReceipt, true);
  assert.ok(submitted.voucher.code);
  const replayed = await api('Receipt retry replays one voucher', 'POST', uploadPath, 201, keyed(customerHeaders, uploadKey), upload(bytes));
  assert.equal(replayed.purchase.latestReceipt.id, submitted.purchase.latestReceipt.id);
  assert.ok(replayed.voucher.code === submitted.voucher.code);
  const receiptId = submitted.purchase.latestReceipt.id;
  const downloadPath = '/v1/me/purchases/' + purchase.id + '/receipts/' + receiptId + '/url';
  await api('Other customer cannot obtain receipt link', 'GET', downloadPath, 404, otherHeaders);
  const download = await api('Customer obtains receipt download', 'GET', downloadPath, 200, customerHeaders);
  const file = await fetch(download.url, { signal: AbortSignal.timeout(10_000) });
  assert.equal(file.status, 200);
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(bytes));
  assert.match(file.headers.get('content-disposition'), /attachment/);
  record('Stored receipt bytes round-trip', 'GET', 200);

  const resendKey = randomUUID();
  const resendPath = '/v1/admin/vouchers/' + submitted.voucher.id + '/resend';
  await api('Admin queues voucher resend', 'POST', resendPath, 202, keyed(adminHeaders, resendKey));
  await api('Voucher resend retry creates no duplicate', 'POST', resendPath, 202, keyed(adminHeaders, resendKey));
  const replacementBytes = pdf('Replacement receipt ' + runId);
  const replaced = await api('Customer replaces receipt', 'POST', uploadPath, 201, keyed(customerHeaders), upload(replacementBytes));
  assert.equal(replaced.purchase.latestReceipt.version, 2);
  assert.equal(replaced.isFirstReceipt, false);
  assert.ok(replaced.voucher.code === submitted.voucher.code);
  const currentReceipt = replaced.purchase.latestReceipt;
  await api('Admin edits current plan price', 'PATCH', '/v1/admin/plans/' + plan.id, 200, adminHeaders, { priceKobo: 120_000 });
  const frozen = await api('Purchase retains frozen price', 'GET', '/v1/me/purchases/' + purchase.id, 200, customerHeaders);
  assert.equal(frozen.expectedAmountKobo, 100_000);
  assert.equal(frozen.plan.priceKobo, 100_000);
  const bank = { reviewedReceiptId: currentReceipt.id, verifiedPaymentReference: 'ROLE-' + runId,
    verifiedPaymentDestinationId: 'primary', verifiedAmountKobo: 100_000 };
  const reviewPath = '/v1/admin/purchases/' + purchase.id + '/verify';
  await api('Customer cannot verify payment', 'POST', reviewPath, 403, keyed(customerHeaders), bank);
  await api('Stale receipt review rejected', 'POST', reviewPath, 409, keyed(adminHeaders), { ...bank, reviewedReceiptId: receiptId });
  await api('Wrong bank amount rejected', 'POST', reviewPath, 409, keyed(adminHeaders), { ...bank, verifiedAmountKobo: 1 });
  const pending = await api('Admin sees pending purchase', 'GET', '/v1/admin/purchases?status=PENDING_VERIFICATION&userId=' + customer.id, 200, adminHeaders);
  assert.equal(pending.items.length, 1);
  const date = businessDate(new Date());
  const otherDateOverrides = originalOverrides.filter(override => override.date !== date);
  config.schedule.overrides = [...otherDateOverrides, { date, closed: true, note: 'Isolated role HTTP test only' }];
  const closed = await api('Closed-day check-in preview', 'GET', '/v1/admin/check-in/' + submitted.voucher.id, 200, adminHeaders);
  assert.equal(closed.eligibility.canActivate, false);
  assert.ok(closed.eligibility.blockers.some(blocker => blocker.code === 'OUTSIDE_OPENING_HOURS'));
  const activationBody = { voucherId: submitted.voucher.id, reviewedReceiptId: currentReceipt.id,
    verifiedPaymentReference: bank.verifiedPaymentReference, paymentDestinationId: 'primary', receivedAmountKobo: 100_000 };
  const outside = await api('Closed-day activation denied', 'POST', '/v1/admin/check-in/confirm', 409, keyed(adminHeaders), activationBody);
  assert.equal(outside.code, 'OUTSIDE_OPENING_HOURS');
  assert.equal((await api('Closed-day denial preserves pending payment', 'GET', '/v1/me/purchases/' + purchase.id, 200, customerHeaders)).status, 'PENDING_VERIFICATION');
  const reviewKey = randomUUID();
  assert.equal((await api('Admin verifies saved bank evidence', 'POST', reviewPath, 200, keyed(adminHeaders, reviewKey), bank)).status, 'VERIFIED');
  await api('Bank verification retry replays', 'POST', reviewPath, 200, keyed(adminHeaders, reviewKey), bank);

  config.schedule.overrides = [...otherDateOverrides, { date, open: '00:00', close: '23:59', note: 'Isolated role HTTP test only' }];
  assert.equal((await api('Isolated open-day schedule', 'GET', '/v1/info', 200)).today.isOpenNow, true);
  const eligible = await api('Open-day check-in preview', 'GET', '/v1/admin/check-in/' + submitted.voucher.id, 200, adminHeaders);
  assert.equal(eligible.eligibility.canActivate, true);
  if (eligible.proposedAccess.shortened) activationBody.acknowledgedShortenedMinutes = eligible.proposedAccess.grantedMinutes;
  await api('Customer cannot activate access', 'POST', '/v1/admin/check-in/confirm', 403, keyed(customerHeaders), activationBody);
  const activationKey = randomUUID();
  const activated = await api('Admin activates and records first attendance', 'POST', '/v1/admin/check-in/confirm', 201, keyed(adminHeaders, activationKey), activationBody);
  assert.equal(activated.session.effectiveStatus, 'ACTIVE');
  assert.equal(activated.alreadyActivated, false);
  assert.equal(activated.checkIn.businessDate, date);
  const active = await api('Customer sees active access', 'GET', '/v1/me/sessions/active', 200, customerHeaders);
  assert.equal(active.session.id, activated.session.id);
  assert.equal(active.session.progress.attendingToday, true);
  const activationReplay = await api('Activation retry preserves one session', 'POST', '/v1/admin/check-in/confirm', 201, keyed(adminHeaders, activationKey), activationBody);
  assert.equal(activationReplay.session.id, activated.session.id);
  assert.equal(activationReplay.checkIn.id, activated.checkIn.id);
  const activatedAgain = await api('New-key activation returns existing attendance', 'POST', '/v1/admin/check-in/confirm', 201, keyed(adminHeaders), activationBody);
  assert.equal(activatedAgain.alreadyActivated, true);
  const sameDate = await api('Same-day arrival does not duplicate attendance', 'POST', '/v1/admin/sessions/' + activated.session.id + '/check-in', 200, keyed(adminHeaders));
  assert.equal(sameDate.created, false);
  assert.equal(sameDate.checkIn.id, activated.checkIn.id);
  assert.equal((await db.select().from(checkIns).where(eq(checkIns.usageSessionId, activated.session.id))).length, 1);
  assert.equal((await api('Other customer has no active access', 'GET', '/v1/me/sessions/active', 200, otherHeaders)).session, null);
  assert.equal((await api('Admin lists today attendance', 'GET', '/v1/admin/check-ins/today?userId=' + customer.id, 200, adminHeaders)).items.length, 1);

  const second = await api('Customer starts another purchase', 'POST', '/v1/purchases', 201, keyed(customerHeaders), { planId: plan.id });
  const secondReceipt = await api('Customer submits another receipt', 'POST', '/v1/purchases/' + second.id + '/receipts', 201, keyed(customerHeaders), upload(pdf('Second receipt ' + runId)));
  const competing = { ...activationBody, voucherId: secondReceipt.voucher.id, reviewedReceiptId: secondReceipt.purchase.latestReceipt.id,
    verifiedPaymentReference: 'SECOND-' + runId, receivedAmountKobo: 120_000 };
  const activeSlot = await api('Second active session prevented', 'POST', '/v1/admin/check-in/confirm', 409, keyed(adminHeaders), competing);
  assert.equal(activeSlot.code, 'USER_HAS_ACTIVE_SESSION');
  const rejected = await api('Admin rejects another purchase', 'POST', '/v1/admin/purchases/' + second.id + '/reject', 200, keyed(adminHeaders),
    { reviewedReceiptId: secondReceipt.purchase.latestReceipt.id, reason: 'Local role test: payment not received' });
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.voucher.status, 'REVOKED');

  const otherPurchase = await api('Other customer starts own purchase', 'POST', '/v1/purchases', 201, keyed(otherHeaders), { planId: plan.id });
  const otherReceipt = await api('Duplicate receipt remains review evidence', 'POST', '/v1/purchases/' + otherPurchase.id + '/receipts', 201, keyed(otherHeaders), upload(replacementBytes));
  const duplicate = await api('Admin sees duplicate receipt evidence', 'GET', '/v1/admin/purchases/' + otherPurchase.id, 200, adminHeaders);
  assert.equal(duplicate.hasDuplicateReceipt, true);
  assert.ok(duplicate.latestReceipt.duplicateOf.some(value => value.purchaseId === purchase.id));
  const transferReuse = await api('Bank transfer cannot fund two purchases', 'POST', '/v1/admin/purchases/' + otherPurchase.id + '/verify', 409, keyed(adminHeaders),
    { ...bank, reviewedReceiptId: otherReceipt.purchase.latestReceipt.id, verifiedAmountKobo: 120_000 });
  assert.equal(transferReuse.code, 'PAYMENT_ALREADY_USED');
  const revoked = await api('Admin revokes unused voucher', 'POST', '/v1/admin/vouchers/' + otherReceipt.voucher.id + '/revoke', 200, keyed(adminHeaders), { reason: 'Local role test cancellation' });
  assert.equal(revoked.status, 'REVOKED');
  assert.equal((await api('Customer sees cancelled purchase', 'GET', '/v1/me/purchases/' + otherPurchase.id, 200, otherHeaders)).status, 'CANCELLED');

  const terminationKey = randomUUID();
  const terminatePath = '/v1/admin/sessions/' + activated.session.id + '/terminate';
  const termination = await api('Admin ends access', 'POST', terminatePath, 200, keyed(adminHeaders, terminationKey), { reason: 'Local role test complete' });
  assert.equal(termination.status, 'TERMINATED');
  await api('Termination retry preserves history', 'POST', terminatePath, 200, keyed(adminHeaders, terminationKey), { reason: 'Local role test complete' });
  assert.equal((await api('Customer active access clears', 'GET', '/v1/me/sessions/active', 200, customerHeaders)).session, null);
  const history = await api('Customer retains terminated history', 'GET', '/v1/me/sessions?status=TERMINATED', 200, customerHeaders);
  assert.equal(history.items[0].id, activated.session.id);
  const detail = await api('Admin retains payment and attendance history', 'GET', '/v1/admin/sessions/' + activated.session.id, 200, adminHeaders);
  assert.equal(detail.checkIns.length, 1);
  assert.equal(detail.voucher.status, 'REDEEMED');
  assert.equal(detail.purchase.verifiedAmountKobo, 100_000);

  for (const variant of [
    { kind: 'SINGLE_DAY', days: 1, mode: null, price: 180_000 },
    { kind: 'ATTENDANCE_DAYS', days: 3, mode: 'ATTENDANCE_DAYS', price: 240_000 },
  ]) {
    const variantPlan = await api(variant.kind + ': admin creates plan', 'POST', '/v1/admin/plans', 201, adminHeaders,
      { title: title + ' ' + variant.kind, type: 'BASIC', priceKobo: variant.price,
        durationValue: variant.days, durationUnit: 'DAYS', dayCountingMode: variant.mode });
    const variantPurchase = await api(variant.kind + ': customer buys plan', 'POST', '/v1/purchases', 201,
      keyed(customerHeaders), { planId: variantPlan.id });
    const variantReceipt = await api(variant.kind + ': customer submits receipt', 'POST',
      '/v1/purchases/' + variantPurchase.id + '/receipts', 201, keyed(customerHeaders), upload(pdf(variant.kind + ' ' + runId)));
    const preview = await api(variant.kind + ': admin previews activation', 'GET',
      '/v1/admin/check-in/' + variantReceipt.voucher.id, 200, adminHeaders);
    assert.equal(preview.eligibility.canActivate, true);
    assert.equal(preview.proposedAccess.kind, variant.kind);
    const granted = await api(variant.kind + ': admin activates plan', 'POST', '/v1/admin/check-in/confirm', 201,
      keyed(adminHeaders), { voucherId: variantReceipt.voucher.id, reviewedReceiptId: variantReceipt.purchase.latestReceipt.id,
        verifiedPaymentReference: variant.kind + '-' + runId, paymentDestinationId: 'primary', receivedAmountKobo: variant.price });
    assert.equal(granted.session.progress.kind, variant.kind);
    if (variant.kind === 'SINGLE_DAY') assert.equal(granted.session.expiresAt, preview.proposedAccess.closesAt);
    else {
      assert.equal(granted.session.expiresAt, null);
      assert.equal(granted.session.progress.daysUsed, 1);
      assert.equal(granted.session.progress.daysRemaining, 2);
    }
    const visit = await api(variant.kind + ': repeat arrival preserves attendance', 'POST',
      '/v1/admin/sessions/' + granted.session.id + '/check-in', 200, keyed(adminHeaders));
    assert.equal(visit.created, false);
    assert.equal(visit.checkIn.id, granted.checkIn.id);
    if (variant.kind === 'ATTENDANCE_DAYS') assert.equal(visit.session.progress.daysUsed, 1);
    const current = await api(variant.kind + ': customer reads active access', 'GET', '/v1/me/sessions/active', 200, customerHeaders);
    assert.equal(current.session.id, granted.session.id);
    assert.equal(current.session.progress.attendingToday, true);
    await api(variant.kind + ': admin terminates plan', 'POST', '/v1/admin/sessions/' + granted.session.id + '/terminate', 200,
      keyed(adminHeaders), { reason: 'Local role test complete' });
    assert.equal((await api(variant.kind + ': customer access ends', 'GET', '/v1/me/sessions/active', 200, customerHeaders)).session, null);
  }

  await waitFor(() => ['PLAN_CREATED', 'SESSION_STARTED', 'CHECK_IN_RECORDED', 'SESSION_TERMINATED']
    .every(type => events.events.some(event => event.event === type)));
  assert.ok(!JSON.stringify(events.events).includes(submitted.voucher.code));
  record('Committed role changes arrive through SSE without voucher secrets', 'GET', 200);
  report.sseEvents = [...new Set(events.events.map(event => event.event))];
  const lastEvent = events.events.at(-1).id;
  const resumed = await stream(adminHeaders, lastEvent);
  const resumePlan = await api('Admin changes after SSE reconnect', 'POST', '/v1/admin/plans', 201, adminHeaders,
    { ...planBody, title: title + ' reconnect' });
  await waitFor(() => resumed.events.some(event => event.event === 'PLAN_CREATED' && event.data.planId === resumePlan.id));
  assert.ok(resumed.events.every(event => event.id !== lastEvent));
  record('Last-Event-ID reconnect receives new committed changes', 'GET', 200);
  for (const stream of streams) stream.controller.abort();
  await Promise.all(streams.map(stream => stream.task));

  await api('Admin cannot suspend protected admin identity', 'POST', '/v1/admin/users/' + admin.id + '/suspend', 403, keyed(adminHeaders), { reason: 'Forbidden role test' });
  await api('Customer suspension', 'POST', '/v1/admin/users/' + customer.id + '/suspend', 200, keyed(adminHeaders), { reason: 'Local role test suspension' });
  await api('Suspension revokes existing login', 'GET', '/v1/me', 401, customerHeaders);
  const storedSessions = await db.select().from(authSessions).where(eq(authSessions.userId, customer.id));
  assert.ok(storedSessions.every(session => session.revokedAt));
  const suspendedFixture = await createAuthSession(db, customer.id);
  const suspendedCookie = { Cookie: SESSION_COOKIE + '=' + suspendedFixture.token };
  const suspendedProfile = await api('Suspended account denied even with fixture session', 'GET', '/v1/me', 403, suspendedCookie);
  assert.equal(suspendedProfile.code, 'ACCOUNT_INACTIVE');
  await api('Suspended account cannot obtain CSRF', 'GET', '/v1/auth/csrf', 403, suspendedCookie);
  await db.update(authSessions).set({ revokedAt: new Date() }).where(eq(authSessions.userId, customer.id));
  await api('Customer reactivation', 'POST', '/v1/admin/users/' + customer.id + '/reactivate', 200, keyed(adminHeaders), { reason: 'Local role test reactivation' });
  await api('Reactivation does not restore revoked login', 'GET', '/v1/me', 401, customerHeaders);
  customerHeaders = await fixtureHeaders(customer.id, 'Fresh fixture session after reactivation');
  await api('Reactivated customer profile', 'GET', '/v1/me', 200, customerHeaders);
  const added = await api('Admin creates customer without email', 'POST', '/v1/admin/users', 201, keyed(adminHeaders),
    { name: 'Invited Role Customer', email: 'invited-' + runId + '@example.invalid', sendInvitation: false });
  ownedUserIds.push(added.id);
  assert.equal(added.role, 'USER');
  await api('Admin cannot mutate customer role', 'PATCH', '/v1/admin/users/' + added.id, 422, keyed(adminHeaders), { role: 'ADMIN' });
  const invitationKey = randomUUID();
  await api('Admin queues customer invitation', 'POST', '/v1/admin/users/' + added.id + '/invite', 202, keyed(adminHeaders, invitationKey));
  await api('Invitation retry queues once', 'POST', '/v1/admin/users/' + added.id + '/invite', 202, keyed(adminHeaders, invitationKey));

  const jobs = await db.select().from(notificationJobs).where(inArray(notificationJobs.userId, ownedUserIds));
  assert.ok(jobs.length > 0);
  assert.ok(jobs.every(job => job.status === 'PENDING' && job.attemptCount === 0));
  const savedKeys = await db.select().from(requestKeys).where(inArray(requestKeys.actorId, ownedUserIds));
  const actions = await db.select().from(adminActions).where(eq(adminActions.adminId, admin.id));
  assert.ok(!JSON.stringify([...jobs, ...savedKeys, ...actions]).includes(submitted.voucher.code));
  const receipts = await db.select().from(purchaseReceipts).where(eq(purchaseReceipts.purchaseSessionId, purchase.id));
  assert.equal(receipts.length, 2);
  const purchases = await db.select().from(purchaseSessions).where(eq(purchaseSessions.userId, customer.id));
  assert.equal(purchases.length, 4);
  const reservations = await db.select().from(receiptObjectReservations);
  if (reservations.length) await db.update(receiptObjectReservations).set({ expiresAt: new Date(Date.now() - 1000) });
  const maintenance = await api('Cron defers unconfigured email provider', 'GET', '/v1/internal/cron/run', 200,
    { Authorization: 'Bearer ' + process.env.CRON_SECRET });
  assert.equal(maintenance.notificationsDeferred, true);
  const stillPending = await db.select().from(notificationJobs).where(inArray(notificationJobs.userId, ownedUserIds));
  assert.ok(stillPending.every(job => job.status === 'PENDING'));
  record('Database audit: no duplicate purchases/receipts or voucher plaintext in journals', 'DB', 200);
  await api('Customer logout', 'POST', '/v1/auth/logout', 204, customerHeaders);
  await api('Logged-out customer denied', 'GET', '/v1/me', 401, customerHeaders);
  await api('Admin logout', 'POST', '/v1/auth/logout', 204, adminHeaders);
  await api('Logged-out admin denied', 'GET', '/v1/admin/plans', 401, adminHeaders);
  report.status = 'passed';
  report.summary = { checks: report.steps.length, queuedNotifications: jobs.length, auditActions: actions.length,
    planJourneys: ['HOURLY', 'SINGLE_DAY', 'ATTENDANCE_DAYS'] };
} catch (error) {
  report.status = 'failed';
  report.error = error instanceof Error ? error.message : 'Unknown error';
  console.error('FAIL ' + report.error);
  process.exitCode = 1;
} finally {
  config.schedule.overrides = originalOverrides;
  for (const stream of streams) stream.controller.abort();
  await Promise.allSettled(streams.map(stream => stream.task));
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
  await closeDb();
  if (storageProcess && storageProcess.exitCode === null) {
    storageProcess.kill('SIGTERM');
    await Promise.race([once(storageProcess, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
  }
  report.finishedAt = new Date().toISOString();
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, checks: report.steps.length, reportPath }));
}
