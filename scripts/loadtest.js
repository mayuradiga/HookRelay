// Measures queue throughput with the built-in test receiver (no network involved).
import { createDb } from '../server/db.js';
import { runWorker } from '../server/worker.js';

const COUNT = 1000;
const db = await createDb();
await db.query(`INSERT INTO endpoints (url, secret, rate_per_min) VALUES ('sink://ok', 's', 100000)`);
await db.query(`INSERT INTO events (type, payload) SELECT 'load', '{}' FROM generate_series(1, $1::int)`, [COUNT]);
await db.query('INSERT INTO deliveries (event_id, endpoint_id) SELECT v.id, e.id FROM events v, endpoints e');
const started = Date.now();
let done = 0;
while (done < COUNT) {
  const n = await runWorker(db);
  if (!n) break;
  done += n;
}
const seconds = (Date.now() - started) / 1000;
console.log(`${done} deliveries in ${seconds.toFixed(1)} s = ${Math.round(done / seconds)} per second (local database, fake receiver)`);
await db.close();
