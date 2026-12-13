import { readFileSync } from 'node:fs';
import { Queue } from './queue.mjs';
import { Destination } from './destination.mjs';

const scenarios = JSON.parse(readFileSync(new URL('../fixtures/scenarios.json', import.meta.url)));
const queue = new Queue();
const provider = new Destination();

function run({ name, order, keyed, events }) {
  const job = queue.enqueue(order, keyed);
  let now = 1_800_000_000_000;
  const path = [];
  for (const event of events) {
    if (event.kind === 'redrive') {
      if (!queue.redrive(job.id, now)) throw new Error('Re-drive refused');
      path.push('re-drive');
    } else if (event.kind === 'reconcile') {
      const [receipt] = provider.receipts(order);
      if (!queue.reconcile(job.id, receipt)) throw new Error('No matching receipt');
      path.push('reconciled');
    } else {
      const ticket = queue.claim(now);
      if (ticket?.id !== job.id || ticket.request_key !== job.request_key) throw new Error('Unexpected claim');
      const response = provider.send(ticket, event);
      const decision = queue.finish(ticket, response, now, 0.5);
      const wait = decision.delayMs ? ' +' + decision.delayMs + 'ms' : '';
      path.push((response.status ?? 'timeout') + ' ' + decision.route + wait);
      now += decision.delayMs ?? 0; // virtual clock, no sleeping
    }
  }
  const final = queue.job(job.id);
  const alerts = queue.alerts().filter(item => item.job_id === job.id);
  console.log(name + ': ' + path.join(' -> '));
  console.log('  sends=' + final.sequence + ' writes=' + provider.receipts(order).length +
    ' alerts=' + alerts.length + ' state=' + final.state);
}

try {
  for (const scenario of scenarios) run(scenario);
  console.log('Local alert outbox: ' + JSON.stringify(queue.alerts()));
} finally {
  provider.close();
  queue.close();
}
