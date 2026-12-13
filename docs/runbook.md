# Triage and rollback

## Local lab

Each demo run starts fresh. The tests clean up their own temporary databases.
There is no service to shut down, subscription to cancel or remote state to
undo. Delete the inactive workflow from the scratch n8n workspace if imported.

## If adapting this pattern to staging

**Pause first.** Stop intake or hold new arrivals in a durable buffer. Disable
retry loops in other tools and stop every sender and scheduler. Preserve the
queue, current alerts, provider receipts and key mappings. Snapshot before
changing state. Never drain a backlog by replaying every item.

Inspect counts and stop reasons without printing order references or payloads:

```sql
SELECT state, reason, count(*) AS jobs
FROM jobs GROUP BY state, reason ORDER BY state, reason;

SELECT job_id, cycle, route, reason, attempts
FROM alerts ORDER BY job_id, cycle;
```

| State or reason | Safe next step |
| --- | --- |
| `in_flight` after a crash | After the old sender is known stopped, treat as an unknown commit. The local `recoverStoppedWorker(now)` models this. Check real key validity first. |
| `verify_receipt` | Look up the exact operation at the destination. Mark delivered only on an authoritative match. Missing, conflicting or delayed results stay parked. |
| `review_retry_after` | Verify upstream limits and server clock. Do not shorten a hold. There is no replay button for this state in the lab. |
| `permanent_rejection` | Fix validation or configuration and review the rejected order. Do not blindly resend or reuse a key with altered content. |
| `attempt_limit` | Resolve the outage first. Check the latest provider receipt, outstanding hold and key validity; only then consider one re-drive. |

**Re-drive one eligible case.** The lab's `redrive(jobId, now)` accepts an
exhausted first cycle only. It preserves the key and total send sequence,
resets the per-cycle budget and leaves the original alert intact. It cannot
re-drive a parked, delivered or permanently rejected order. Use a fresh
operator review for every unresolved case. Never invent a new key to get
past a provider's deduplication check.

**Rollback trigger:** an unexpected second write, early retry, missing alert,
unknown key lifetime or a mismatch between queue state and provider receipts.

1. Keep the new consumer disabled. Retain the current ledger and evidence.
2. Restore the prior application version only if it understands the ledger;
   otherwise remain paused and export redacted reconciliation counts. Do
   not restore an old database over newer successful acknowledgments.
3. Reconcile in-flight and ambiguous cases against authoritative receipts.
   A code rollback cannot undo an external write. Any compensation needs
   separate review and authorization.
4. Verify the three [acceptance gates](acceptance.md), then allow one
   synthetic canary. Resume one scheduler only, with bounded throughput.
   Check receipt counts and stopped jobs before reopening intake.
