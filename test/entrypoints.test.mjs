import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildWorkflow } from '../n8n/build.mjs';

test('the demo exercises all five scenarios, without leaking order references or keys', () => {
  const path = fileURLToPath(new URL('../src/demo.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [path], { encoding: 'utf8' });
  assert.deepEqual(output.trim().split(/\r?\n/).slice(0, 10), [
    'outage: 429 retry +2000ms -> 503 retry +1500ms -> 201 delivered',
    '  sends=3 writes=1 alerts=0 state=delivered',
    'invalid: 422 dlq',
    '  sends=1 writes=0 alerts=1 state=dlq',
    'restored: 503 retry +750ms -> 503 retry +1500ms -> 503 retry +2250ms -> 503 dlq -> re-drive -> 201 delivered',
    '  sends=5 writes=1 alerts=1 state=delivered',
    'lost ACK, keyed: timeout retry +750ms -> 200 delivered',
    '  sends=2 writes=1 alerts=0 state=delivered',
    'lost ACK, plain: timeout parked -> reconciled',
    '  sends=1 writes=1 alerts=1 state=delivered'
  ]);
  assert.doesNotMatch(output, /order-\d+|demo:|request_key/);
  const alerts = JSON.parse(output.split('Local alert outbox: ')[1]);
  assert.deepEqual(alerts.map(a => a.reason), ['permanent_rejection', 'attempt_limit', 'verify_receipt']);
});

test('offline workflow matches source, connects in order and runs the embedded Code bodies', () => {
  const workflow = JSON.parse(readFileSync(new URL('../n8n/safe-retry.json', import.meta.url)));
  assert.deepEqual(workflow, buildWorkflow());
  assert.equal(workflow.active, false);
  const [trigger, ...nodes] = workflow.nodes;
  assert.equal(trigger.type, 'n8n-nodes-base.manualTrigger');
  let previous = trigger;
  let items = [{ json: {} }];
  for (const node of nodes) {
    assert.deepEqual(workflow.connections[previous.name].main, [[{ node: node.name, type: 'main', index: 0 }]]);
    assert.equal(node.type, 'n8n-nodes-base.code');
    assert.ok(!node.credentials);
    const input = items;
    // Local fixture harness, not a substitute for importing in your n8n version.
    items = runInNewContext('(() => {\n' + node.parameters.jsCode + '\n})()',
      { $input: { all: () => input } }, { timeout: 1000 });
    previous = node;
  }
  const result = JSON.parse(JSON.stringify(items[0].json));
  assert.deepEqual(result.counts, { retry: 3, dlq: 2, parked: 2, delivered: 1 });
  assert.deepEqual(result.cases.map(c => c.delayMs).filter(Boolean), [2000, 1500, 750]);
});
