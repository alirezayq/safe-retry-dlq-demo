import test from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '../src/policy.mjs';

const now = 1_800_000_000_000;
const refused = { status: 503, confirmedNoWrite: true };
const choose = (response, overrides = {}) => plan({
  response, supportsKey: false, attempt: 1, now, jitter: 0.5, ...overrides
});

test('equal jitter grows, caps at 3 seconds, and stops on send four', () => {
  for (const [attempt, cap] of [[1, 1000], [2, 2000], [3, 3000]]) {
    assert.equal(choose(refused, { attempt, jitter: 0 }).delayMs, cap / 2);
    assert.equal(choose(refused, { attempt, jitter: 0.99999 }).delayMs, cap - 1);
  }
  assert.deepEqual(choose(refused, { attempt: 4 }), { route: 'dlq', reason: 'attempt_limit', holdMs: 0 });
});

test('Retry-After is a minimum: seconds, HTTP date, past date, short and boundary values', () => {
  const delay = retryAfter => choose({ ...refused, status: 429, retryAfter }).delayMs;
  assert.equal(delay('2'), 2000);
  assert.equal(delay(' 60 '), 60000);
  assert.equal(delay('0'), 750);
  assert.equal(delay(new Date(now - 3000).toUTCString()), 750);
  assert.equal(delay(new Date(now + 4000).toUTCString()), 4000);
  assert.equal(choose({ ...refused, retryAfter: '1' }, { attempt: 3 }).delayMs, 2250);
});

test('long, malformed or unsafe waits require review, even on the last attempt', () => {
  for (const retryAfter of ['61', '99999999999999999999', '-1', '0.2', '1e2', '1,2', '2026-03-31',
    'Tue, 31 Feb 2032 15:00:00 GMT', new Date(now + 61000).toUTCString(), 'x'.repeat(200), '', null]) {
    assert.deepEqual(choose({ ...refused, retryAfter }, { attempt: 4 }),
      { route: 'parked', reason: 'review_retry_after' });
  }
});

test('HTTP status is not a guarantee of no write; only trusted confirmations or keys permit replay', () => {
  for (const status of [429, 503]) {
    assert.equal(choose({ status }).route, 'parked');
    assert.equal(choose({ status }, { supportsKey: true }).route, 'retry');
    assert.equal(choose({ status, confirmedNoWrite: true }).route, 'retry');
  }
  assert.equal(choose({ status: 201, timeout: true, confirmedNoWrite: true }).route, 'parked');
  assert.equal(choose({ status: 202 }).route, 'parked');
  assert.equal(choose({ status: 422, confirmedNoWrite: true }).route, 'dlq');
  assert.equal(choose(undefined).route, 'parked');
  assert.equal(choose({ timeout: true }, { supportsKey: true }).route, 'retry');
});

test('invalid clocks, attempts, jitter and destination configuration fail closed', () => {
  for (const invalid of [{ attempt: 0 }, { attempt: 5 }, { attempt: 2.1 }, { now: -1 },
    { now: Number.MAX_SAFE_INTEGER }, { jitter: NaN }, { jitter: -1 }, { jitter: 1 },
    { supportsKey: 'false' }]) {
    assert.throws(() => choose(refused, invalid), RangeError);
  }
});
