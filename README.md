# Safe retries for order delivery

A destination can save an order and then time out. Send it again without a
receipt or a working idempotency key and the buyer may get two orders.

This offline demo makes that failure observable. It also shows how to wait
after a rate limit, stop after a bounded number of attempts, and keep failed
jobs in a dead-letter queue (DLQ) with one redacted local alert per stop.
All inputs and both sides of the delivery are synthetic.

![Safe Retry and DLQ 5-Scenario Demo](assets/demo.gif)

## Run it

Use Node.js 22.13+ on the 22.x line or Node.js 24.x with npm. No install,
network, credentials or background services. Some Node versions print an
experimental SQLite warning.

```sh
npm run demo
npm test
```

The demo advances a virtual clock, not a wall clock. Expected results:

| Case | Sends | Destination writes | Local alerts | Outcome |
| --- | ---: | ---: | ---: | --- |
| 429, then 503, then 201 | 3 | 1 | 0 | Delivered after 2,000 ms and 1,500 ms waits |
| Confirmed 422 rejection | 1 | 0 | 1 | DLQ, no automatic replay |
| Four 503s, then operator re-drive | 5 | 1 | 1 | Delivered on the same key |
| Commit, lost ACK, key supported | 2 | 1 | 0 | Existing receipt returned |
| Commit, lost ACK, no key | 1 | 1 | 1 | Parked, then reconciled without resending |

Two lines from the last case:

```text
lost ACK, plain: timeout parked -> reconciled
  sends=1 writes=1 alerts=1 state=delivered
```

The final line prints the local alert outbox. The tests include a negative
control: deliberately replaying the unkeyed write directly against the mock
creates **two** receipts. The queue avoids the second send.

## How it decides

- **Retry:** a confirmed no-write 429/503, or a 429/503 or timeout covered by
  a valid destination key. Four sends total per cycle. Equal jitter picks a
  delay in the upper half of the 1, 2 and 3 second windows. Tests and demo
  inject fixed values. The normal scheduler uses a random sample.
- **Respect the provider:** valid `Retry-After` seconds or a canonical HTTP
  date set a minimum, including across manual re-drive. Malformed values and
  waits above 60 seconds go to review, never to a shorter timer.
- **Stop:** a confirmed permanent rejection goes to the DLQ immediately.
  An exhausted budget goes there too. Only exhaustion permits one explicit
  re-drive, and only after any server hold. There is no infinite retry loop.
- **Park:** a missing receipt without a safe key is not a rejection. A matching
  receipt can close the job. An inconclusive lookup cannot authorize replay.

The fixture adapter marks known pre-commit failures with `confirmedNoWrite`.
A bare HTTP status, a disconnected client or a missing response does **not**
prove there was no write. Unknown results stay under review.

## Try the n8n decision lab

Import [safe-retry.json](n8n/safe-retry.json) into a scratch n8n workspace
using **Import from File**, keep it inactive, and run it manually. The last
node returns `{"retry":3,"dlq":2,"parked":2,"delivered":1}` under `counts`
plus eight individual decisions. It uses a Manual Trigger and three built-in
JavaScript Code nodes. No webhooks, destinations or credentials.

The workflow runs the **policy**, not a persistent queue. The Node demo owns
the storage and the mock provider. After editing [the policy](src/policy.mjs),
use `npm run workflow` to regenerate the import. A test detects drift and
executes the embedded JavaScript against synthetic inputs.

## What this proves, and what it does not

[The queue](src/queue.mjs) and [the destination](src/destination.mjs) use
separate SQLite databases. The demo resets them in memory on every run.
Tests also use temporary files, reopen both sides after a simulated crash gap
and check stale callbacks and alert rollback. These are local checks, not
a load test, exactly-once transport, or proof of an external delivery.

The mock retains keys indefinitely. A real provider must scope a key to the
same account, operation and unchanged payload, and honor it for the **entire**
retry and re-drive window. If the key has expired or its scope is uncertain,
park and reconcile. Stop all prior senders before recovering in-flight jobs.
The local outbox writes rows only; it never emails, pages or calls a service.

- [Simulated staging acceptance checks](docs/acceptance.md)
- [Triage, safe re-drive and rollback](docs/runbook.md)
- [Cloudflare design mapping, not a deployment](docs/cloudflare.md)
- [Synthetic inputs](fixtures/scenarios.json) and [local schema](src/schema.sql)

MIT licensed.
