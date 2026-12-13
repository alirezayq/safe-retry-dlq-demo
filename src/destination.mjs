import { DatabaseSync } from 'node:sqlite';

// A separate SQLite database models the external commit boundary. No HTTP.
// A NULL request_key does NOT deduplicate writes; only a real key is unique.
export class Destination {
  #db;
  constructor(file = ':memory:') {
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        id INTEGER PRIMARY KEY, order_ref TEXT NOT NULL, request_key TEXT UNIQUE
      ) STRICT;`);
  }
  close() { this.#db.close(); }

  send(ticket, event) {
    if (event.kind === 'reject') {
      return { status: event.status, confirmedNoWrite: true, retryAfter: event.retryAfter };
    }
    if (!['accept', 'lose_ack'].includes(event.kind)) throw new Error('Unknown synthetic event');
    const { changes } = this.#db.prepare(`
      INSERT INTO receipts(order_ref,request_key) VALUES(?,?)
      ON CONFLICT(request_key) DO NOTHING`).run(ticket.order_ref, ticket.request_key);
    if (event.kind === 'lose_ack') return { timeout: true }; // commit happened first
    return { status: changes ? 201 : 200 };
  }

  receipts(orderRef) {
    return this.#db.prepare('SELECT * FROM receipts WHERE order_ref=? ORDER BY id').all(orderRef);
  }
}
