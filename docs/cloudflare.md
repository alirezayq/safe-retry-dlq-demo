# Mapping the local design to Cloudflare

This is an implementation plan, **not** a Worker, deployed D1 schema or
tested cloud integration. The demo uses Node's SQLite API. Do not deploy
that module or copy its explicit transaction statements into a Worker.

| Local component | Candidate staging boundary |
| --- | --- |
| `Queue.enqueue` | A Worker validates a synthetic event and confirms durable D1 intake before acknowledging it. Include tenant, provider and operation in a real business key. |
| Due state and `claim` | A scheduled consumer claims a bounded set of eligible jobs with conditional writes. Fence completion with a new sequence on each attempt. |
| `Destination.send` | A provider adapter sends an unchanged payload, using a stable key only under a documented contract. Classify missing replies as ambiguous. |
| `plan` | One retry authority computes the next eligible date. Do not stack platform retries, n8n retries and an independent queue retry loop. |
| DLQ and outbox | Store the stop state and a unique alert event together. Use a transactional batch with the alert insert conditional on the matching job, cycle and sequence. |
| Operator review | Restrict access, show redacted counts and require receipt checks. Log approvals without copying data or keys into alerts. |

Prefer one durable source of truth. If adding a broker for wake-ups, do not
depend on a successful database write followed by a separate publish. Use
an outbox or a periodic scan to recover missed wake-ups. Duplicate wake-ups
must not claim an already active job.

Before relying on this mapping, test concurrent claims in the target runtime,
lost replies, worker restarts, clock skew, key expiry, delayed receipts and a
failed alert delivery. Add bounded lease recovery, authorization, payload
retention limits and monitoring for stale jobs. Give a real alert relay an
idempotent delivery key: one database row does not prove one external message.
