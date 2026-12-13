-- The DLQ and the review list are indexed states, not second writes to a broker.
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  order_ref TEXT UNIQUE NOT NULL,
  request_key TEXT UNIQUE,
  state TEXT NOT NULL DEFAULT 'ready'
    CHECK (state IN ('ready','in_flight','retry','delivered','dlq','parked')),
  attempts INTEGER NOT NULL DEFAULT 0,
  cycle INTEGER NOT NULL DEFAULT 1,
  sequence INTEGER NOT NULL DEFAULT 0,
  due_ms INTEGER NOT NULL DEFAULT 0,
  reason TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS due_jobs ON jobs(state, due_ms, id);

-- One redacted notification per stopped job per cycle. No raw errors or bodies.
CREATE TABLE IF NOT EXISTS alerts (
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  cycle INTEGER NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('dlq','parked')),
  reason TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY(job_id, cycle)
) STRICT;
