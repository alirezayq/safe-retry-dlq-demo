import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { plan } from './policy.mjs';

const schema = readFileSync(new URL('schema.sql', import.meta.url), 'utf8');

function checkClock(now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('Invalid clock');
}

export class Queue {
  #db;
  constructor(file = ':memory:') {
    this.#db = new DatabaseSync(file);
    this.#db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;');
    this.#db.exec(schema);
  }

  close() { this.#db.close(); }
  job(id) { return this.#db.prepare('SELECT * FROM jobs WHERE id=?').get(id); }
  alerts() { return this.#db.prepare('SELECT * FROM alerts ORDER BY job_id,cycle').all(); }

  enqueue(orderRef, supportsKey) {
    if (typeof orderRef !== 'string' || !/^order-[0-9]{3,6}$/.test(orderRef) ||
        typeof supportsKey !== 'boolean') throw new TypeError('Expected synthetic order and key mode');
    const key = supportsKey ? 'demo:' + orderRef : null;
    this.#db.prepare('INSERT INTO jobs(order_ref,request_key) VALUES(?,?) ON CONFLICT(order_ref) DO NOTHING')
      .run(orderRef, key);
    const job = this.#db.prepare('SELECT * FROM jobs WHERE order_ref=?').get(orderRef);
    if (job.request_key !== key) throw new Error('Cannot change destination key mode');
    return job;
  }

  claim(now) {
    checkClock(now);
    // A single statement selects and claims one due job. Never hold a DB transaction
    // across a network call. A new sequence invalidates old completion tickets.
    return this.#db.prepare(`
      UPDATE jobs SET state='in_flight', attempts=attempts+1, sequence=sequence+1
      WHERE id=(SELECT id FROM jobs WHERE state IN ('ready','retry') AND due_ms<=?
                ORDER BY due_ms,id LIMIT 1)
      RETURNING *`).get(now);
  }

  finish(ticket, response, now, jitter = Math.random()) {
    // Re-read the authoritative mode and budget; don't trust the caller's snapshot.
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const job = this.job(ticket.id);
      if (job?.state !== 'in_flight' || job.sequence !== ticket.sequence) {
        this.#db.exec('ROLLBACK');
        return null; // stale callback or a duplicate completion
      }
      const decision = plan({ response, supportsKey: job.request_key !== null,
        attempt: job.attempts, now, jitter });
      const due = now + (decision.delayMs ?? decision.holdMs ?? 0);
      this.#db.prepare('UPDATE jobs SET state=?, reason=?, due_ms=? WHERE id=?')
        .run(decision.route, decision.reason, due, job.id);
      if (decision.route === 'dlq' || decision.route === 'parked') {
        this.#db.prepare('INSERT INTO alerts(job_id,cycle,route,reason,attempts) VALUES(?,?,?,?,?)')
          .run(job.id, job.cycle, decision.route, decision.reason, job.attempts);
      }
      this.#db.exec('COMMIT');
      return decision;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // Operator only: stop the old sender first. It may have committed remotely.
  recoverStoppedWorker(now, jitter = Math.random) {
    const pending = this.#db.prepare("SELECT id,sequence FROM jobs WHERE state='in_flight'").all();
    return pending.map(ticket => this.finish(ticket, { timeout: true }, now, jitter()));
  }

  // Operator only: after a fix, one new budget, preserving the destination and key.
  redrive(id, now) {
    checkClock(now);
    return this.#db.prepare(`
      UPDATE jobs SET state='ready', attempts=0, cycle=cycle+1, reason=NULL, due_ms=?
      WHERE id=? AND cycle=1 AND state='dlq' AND reason='attempt_limit' AND due_ms<=?
      RETURNING *`).get(now, id, now);
  }

  // A positive matching receipt can close an unknown outcome; absence is not
  // proof of failure. This method can never schedule another write.
  reconcile(id, receipt) {
    if (!receipt || !Number.isSafeInteger(receipt.id) || receipt.id < 1) return;
    return this.#db.prepare(`
      UPDATE jobs SET state='delivered', reason='receipt_matched'
      WHERE id=? AND state='parked' AND reason='verify_receipt'
        AND order_ref=? AND request_key IS ? RETURNING *`)
      .get(id, receipt.order_ref, receipt.request_key);
  }
}
