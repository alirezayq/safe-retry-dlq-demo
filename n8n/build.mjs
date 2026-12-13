import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const samples = [
  { label: 'rate limit', response: { status: 429, confirmedNoWrite: true, retryAfter: '2' } },
  { label: 'provider down', response: { status: 503, confirmedNoWrite: true }, attempt: 2 },
  { label: 'lost receipt, keyed', response: { timeout: true }, supportsKey: true },
  { label: 'lost receipt, no key', response: { timeout: true } },
  { label: 'invalid order', response: { status: 422, confirmedNoWrite: true } },
  { label: 'budget spent', response: { status: 503, confirmedNoWrite: true }, attempt: 4 },
  { label: 'accepted', response: { status: 201 } },
  { label: 'long hold', response: { status: 429, confirmedNoWrite: true, retryAfter: '121' } }
];

export function buildWorkflow() {
  const policy = readFileSync(new URL('../src/policy.mjs', import.meta.url), 'utf8').replace(/^export /gm, '');
  const nodes = [
    {
      id: '3ceae668-6543-450f-8c27-0e035db7a261', name: 'Run offline examples',
      type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {}
    },
    code('8acfbb0f-d489-4c2c-90b7-143d84a8ab25', 'Eight synthetic responses', 260,
      'const cases = ' + JSON.stringify(samples, null, 2) + ';\n' +
      'return cases.map(item => ({ json: { now: 1800000000000, jitter: 0.5, supportsKey: false, attempt: 1, ...item } }));'),
    code('5147f1fb-2352-4bf8-b18d-4941504fd45a', 'Choose retry, DLQ, park or finish', 560,
      policy + '\nreturn $input.all().map(({json}) => ({ json: { label: json.label, ...plan(json) } }));'),
    code('7b7bc657-8f1b-41e4-8017-0474e2dcf083', 'Show decisions without sending', 880,
      'const cases = $input.all().map(item => item.json);\n' +
      'const counts = { retry: 0, dlq: 0, parked: 0, delivered: 0 };\n' +
      'for (const item of cases) counts[item.route]++;\nreturn [{ json: { counts, cases } }];')
  ];
  const connections = {};
  for (let i = 0; i < nodes.length - 1; i++) {
    connections[nodes[i].name] = { main: [[{ node: nodes[i + 1].name, type: 'main', index: 0 }]] };
  }
  return { name: 'Safe retry | offline decision lab', active: false, nodes, connections,
    settings: { executionOrder: 'v1' } };
}

function code(id, name, x, jsCode) {
  return { id, name, type: 'n8n-nodes-base.code', typeVersion: 2, position: [x, 0],
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode } };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(new URL('safe-retry.json', import.meta.url), JSON.stringify(buildWorkflow(), null, 2) + '\n');
}
