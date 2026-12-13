import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Queue } from '../src/queue.mjs';
import { Destination } from '../src/destination.mjs';

const rejected = { status: 503, confirmedNoWrite: true };
const lost = { kind: 'lose_ack' };
const ok = { kind: 'accept' };

function memory(t) {
  const q = new Queue();
  const api = new Destination();
  t.after(() => { q.close(); api.close(); });
  return { q, api };
}

function files(t) {
  const dir = mkdtempSync(join(tmpdir(), 'retry-proof-'));
  const open = [];
  t.after(() => {
    for (const db of open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    file: join(dir, 'jobs.sqlite'),
    queue() { const db = new Queue(this.file); open.push(db); return db; },
    provider() { const db = new Destination(join(dir, 'provider.sqlite')); open.push(db); return db; },
    stop() { for (const db of open.splice(0)) db.close(); }
  };
}

test('429 then 503: exact due times, no early send after reopening, one committed order', t => {
  const disk = files(t);
  let q = disk.queue();
  const first = q.enqueue('order-101', false);
  q.finish(q.claim(1000), { ...rejected, status: 429, retryAfter: '2' }, 1000, 0.5);
  disk.stop();
  q = disk.queue();
  const api = disk.provider();
  assert.equal(q.claim(2999), undefined);
  const next = q.claim(3000);
  assert.equal(next.id, first.id);
  q.finish(next, rejected, 3000, 0.5);
  assert.equal(q.claim(4499), undefined);
  const last = q.claim(4500);
  assert.equal(q.finish(last, api.send(last, ok), 4500).route, 'delivered');
  assert.equal(q.job(first.id).sequence, 3);
  assert.equal(api.receipts(first.order_ref).length, 1);
  assert.deepEqual(q.alerts(), []);
});

test('two connections cannot take one claim twice; old completions cannot settle a later attempt', t => {
  const disk = files(t);
  const a = disk.queue(), b = disk.queue();
  const row = a.enqueue('order-107', true);
  const first = a.claim(0);
  assert.equal(b.claim(0), undefined);
  assert.equal(b.enqueue(row.order_ref, true).state, 'in_flight');
  a.finish(first, rejected, 0, 0.5);
  const second = b.claim(750);
  assert.equal(a.finish(first, { status: 201 }, 750), null);
  assert.equal(a.job(row.id).state, 'in_flight');
  b.finish(second, { status: 201 }, 750);
  assert.equal(a.enqueue(row.order_ref, true).state, 'delivered');
  assert.equal(a.claim(90000), undefined);
  assert.throws(() => a.enqueue(row.order_ref, false), /key mode/);
  assert.throws(() => a.enqueue('not-an-order', false), /synthetic/);
});

test('422: one permanent DLQ row and a redacted alert; no automatic or manual replay', t => {
  const disk = files(t);
  let q = disk.queue();
  const job = q.enqueue('order-123', true);
  const ticket = q.claim(0);
  const response = { status: 422, confirmedNoWrite: true, body: 'SYNTHETIC_BODY', detail: 'SYNTHETIC_DETAIL' };
  assert.equal(q.finish(ticket, response, 0).route, 'dlq');
  assert.equal(q.finish(ticket, response, 0), null);
  disk.stop();
  q = disk.queue();
  assert.equal(q.claim(90000), undefined);
  assert.equal(q.redrive(job.id, 90000), undefined);
  assert.equal(q.enqueue(job.order_ref, true).state, 'dlq');
  assert.deepEqual(q.alerts().map(a => ({ ...a })), [
    { job_id: job.id, cycle: 1, route: 'dlq', reason: 'permanent_rejection', attempts: 1 }
  ]);
  assert.doesNotMatch(JSON.stringify(q.job(job.id)), /SYNTHETIC_/);
});

test('if outbox insertion fails the stop transition rolls back too', t => {
  const disk = files(t);
  const q = disk.queue();
  const external = new DatabaseSync(disk.file);
  t.after(() => external.close());
  external.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON alerts BEGIN SELECT RAISE(ABORT,'outbox down'); END;");
  const job = q.enqueue('order-333', false);
  const ticket = q.claim(0);
  const response = { status: 422, confirmedNoWrite: true };
  assert.throws(() => q.finish(ticket, response, 0), /outbox down/);
  assert.equal(q.job(job.id).state, 'in_flight');
  assert.equal(q.alerts().length, 0);
  external.exec('DROP TRIGGER fail_insert');
  q.finish(ticket, response, 0);
  assert.equal(q.alerts().length, 1);
});

test('four lost ACKs plus a manual re-drive keep one key, one remote effect, one alert', t => {
  const { q, api } = memory(t);
  const job = q.enqueue('order-105', true);
  let now = 0;
  for (let i = 1; i <= 4; i++) {
    const ticket = q.claim(now);
    assert.equal(ticket.request_key, job.request_key);
    const result = q.finish(ticket, api.send(ticket, lost), now, 0.5);
    assert.equal(result.route, i < 4 ? 'retry' : 'dlq');
    now += result.delayMs ?? 0;
  }
  assert.equal(q.claim(now + 100000), undefined);
  assert.equal(q.redrive(job.id, now).request_key, job.request_key);
  assert.equal(q.redrive(job.id, now), undefined);
  const next = q.claim(now);
  assert.equal(next.sequence, 5);
  assert.equal(next.attempts, 1);
  assert.equal(q.finish(next, api.send(next, ok), now).route, 'delivered');
  assert.equal(api.receipts(job.order_ref).length, 1);
  assert.equal(q.alerts().length, 1);
});

test('server minimum survives DLQ; operator can grant only one extra budget', t => {
  const { q } = memory(t);
  const job = q.enqueue('order-777', true);
  for (let cycle = 1; cycle <= 2; cycle++) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      const now = q.job(job.id).due_ms;
      const ticket = q.claim(now);
      q.finish(ticket, { ...rejected, retryAfter: '5' }, now, 0.5);
    }
    const due = q.job(job.id).due_ms;
    assert.equal(q.redrive(job.id, due - 1), undefined);
    assert.equal(Boolean(q.redrive(job.id, due)), cycle === 1);
  }
  assert.deepEqual(q.alerts().map(a => a.cycle), [1, 2]);
  assert.equal(q.job(job.id).sequence, 8);
});

test('too-long Retry-After cannot be bypassed by a re-drive or repeat intake', t => {
  const { q } = memory(t);
  const job = q.enqueue('order-666', true);
  q.finish(q.claim(0), { ...rejected, retryAfter: '3600' }, 0);
  assert.equal(q.enqueue(job.order_ref, true).state, 'parked');
  assert.equal(q.redrive(job.id, 1), undefined);
  assert.equal(q.claim(9000000), undefined);
  assert.equal(q.alerts()[0].reason, 'review_retry_after');
});

for (const keyed of [false, true]) {
  test('crash gap after commit: ' + (keyed ? 'replay one stable key' : 'park until matched, never resend'), t => {
    const disk = files(t);
    let q = disk.queue(), api = disk.provider();
    const job = q.enqueue('order-405', keyed);
    const first = q.claim(0);
    api.send(first, lost);
    disk.stop(); // the response never reached finish()
    q = disk.queue();
    api = disk.provider();
    assert.equal(q.claim(500), undefined);
    q.recoverStoppedWorker(500, () => 0.5);
    assert.deepEqual(q.recoverStoppedWorker(500), []);
    if (keyed) {
      assert.equal(q.claim(1249), undefined);
      const retry = q.claim(1250);
      assert.equal(retry.request_key, first.request_key);
      q.finish(retry, api.send(retry, ok), 1250);
      assert.equal(q.alerts().length, 0);
    } else {
      assert.equal(q.job(job.id).state, 'parked');
      assert.equal(q.redrive(job.id, 99000), undefined);
      assert.equal(q.claim(99000), undefined);
      assert.equal(q.reconcile(job.id, undefined), undefined);
      const [receipt] = api.receipts(job.order_ref);
      assert.equal(q.reconcile(job.id, { ...receipt, order_ref: 'order-999' }), undefined);
      assert.equal(q.reconcile(job.id, { ...receipt, request_key: 'different' }), undefined);
      assert.equal(q.job(job.id).state, 'parked');
      assert.equal(q.reconcile(job.id, receipt).state, 'delivered');
      assert.equal(q.alerts().length, 1);
    }
    assert.equal(q.job(job.id).state, 'delivered');
    assert.equal(api.receipts(job.order_ref).length, 1);
  });
}

test('negative control: an unkeyed destination really would commit twice on blind replay', t => {
  const { q, api } = memory(t);
  const job = q.enqueue('order-999', false);
  const ticket = q.claim(0);
  api.send(ticket, lost);
  api.send(ticket, ok); // deliberately bypass the queue, against the local mock only
  assert.equal(api.receipts(job.order_ref).length, 2);
});
