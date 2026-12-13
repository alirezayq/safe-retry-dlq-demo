# Simulated staging acceptance

Run `npm run demo` and `npm test` from the extracted project. No live system
is involved. “Send” means an attempt against a local mock; “write” means a
row in its independent receipts database. The mock uses a unique request key
only when configured. With no key it can write duplicates.

## Three release gates

1. **Recover from an outage without retrying early.** The mock confirms no
   write on 429 and asks for two seconds. Refuse any claim before that time,
   including after reopening the queue. A second, confirmed 503 waits 1,500 ms
   with the fixture jitter. A 201 ends the job: three sends, one write, no
   alerts. Invalid or oversized server waits must park rather than truncate.
2. **Keep failures visible and bounded.** A rejected 422 stops immediately.
   Four rejected 503s stop after four sends. For each stop, expect exactly one
   alert containing only job number, cycle, route, fixed reason and attempt
   count. A repeated callback must not add an alert. The exhausted job can
   re-enter after the hold, once, with the same key. The permanent rejection
   cannot. If the alert insert fails, the stop transition must roll back.
3. **Do not duplicate an ambiguous write.** Commit at the mock, lose the
   response, close both databases, reopen, and recover the stopped worker.
   With a key, the next send must use that key and leave a single receipt.
   Without a key, keep one send and require a matching receipt. A missing or
   wrong receipt must leave the job parked. The negative control deliberately
   skips this rule and produces two unkeyed writes.

## Additional checks

- [Policy tests](../test/policy.test.mjs): jitter bounds, server dates,
  invalid delays, incomplete responses, untrusted status and configuration.
- [Queue tests](../test/queue.test.mjs): two local connections making
  sequential competing claims, stale completion, duplicate intake, rollback,
  key retention across re-drive and a second exhausted cycle.
- [Entry point tests](../test/entrypoints.test.mjs): exact CLI counts plus
  workflow regeneration parity, graph connections and inline JavaScript
  output in a local harness. This harness is not n8n itself.

For a manual n8n check, import the inactive JSON and execute the Manual
Trigger. The eight cases should return three retries (2,000 / 1,500 / 750 ms),
two dead letters, two parked cases and one delivery. A decision is not a send.

## Package checks

The release candidate passed all 17 tests on Node.js 24.24.0. Separate
checks outside this project passed the workflow and node structure validators
in `n8n-workflow` 2.50.8 and the graph round-trip in `@n8n/workflow-sdk`
0.43.8. Neither package is required for the quickstart. These checks verify
the file and its logic; use the manual check above for your own n8n runtime.

## Before a real staging pilot

Use a dedicated test account. Confirm the destination's commit semantics,
key scope and retention in writing. Test the same scenarios with disposable
orders, compare provider receipts with queued jobs and record any unresolved
outcomes. Check alert routing using a non-production sink. Do not enable live
traffic on the strength of the local demo.
