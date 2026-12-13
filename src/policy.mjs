// Pure decision logic. n8n/build.mjs embeds this exact module in a Code node.
export const MAX_ATTEMPTS = 4; // including the first send
const MAX_SERVER_WAIT_MS = 60_000;

function serverWait(raw, now) {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string' || raw.length > 128) return null;
  const value = raw.trim();
  if (/^[0-9]+$/.test(value)) return Number(value) * 1000;
  // Only canonical IMF-fixdate is supported. Reject Date.parse's loose formats.
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toUTCString() !== value) return null;
  return Math.max(0, parsed - now);
}

export function plan({ response, supportsKey, attempt, now, jitter }) {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_ATTEMPTS ||
      !Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - MAX_SERVER_WAIT_MS ||
      typeof supportsKey !== 'boolean' || !Number.isFinite(jitter) || jitter < 0 || jitter >= 1) {
    throw new RangeError('Bad retry inputs');
  }

  const timeout = response?.timeout === true;
  const status = response?.status;
  const transient = status === 429 || status === 503;
  // A timeout overrides conflicting response metadata. A status alone is not
  // evidence that a remote write never happened.
  if (!timeout && [200, 201, 204].includes(status)) {
    return { route: 'delivered', reason: 'acknowledged' };
  }
  const rejected = !timeout && response?.confirmedNoWrite === true;
  if (rejected && !transient) return { route: 'dlq', reason: 'permanent_rejection' };
  if ((!supportsKey && !rejected) || (!timeout && !transient)) {
    return { route: 'parked', reason: 'verify_receipt' };
  }

  const wait = serverWait(response?.retryAfter, now);
  // Never round a long server minimum down to the local cap, even on re-drive.
  if (wait === null || wait > MAX_SERVER_WAIT_MS) {
    return { route: 'parked', reason: 'review_retry_after' };
  }
  if (attempt === MAX_ATTEMPTS) {
    // Carry a server's minimum through an operator-approved re-drive too.
    return { route: 'dlq', reason: 'attempt_limit', holdMs: wait };
  }

  const cap = Math.min(3000, 1000 * 2 ** (attempt - 1));
  const delayMs = Math.max(wait, Math.floor(cap * (0.5 + jitter / 2)));
  return { route: 'retry', reason: timeout ? 'unknown_with_key' : 'temporary', delayMs };
}
