import { send, sign } from './send.js';
import { inbox, INBOX_URL } from './inbox.js';

export const MAX_ATTEMPTS = 6;
const BREAKER_AFTER = 5;
const BREAKER_SECONDS = Number(process.env.BREAKER_SECONDS) || 60;

// Exponential backoff with jitter, so failed deliveries do not all retry at once.
export function backoffSeconds(attempt, base = Number(process.env.RETRY_SECONDS) || 10) {
  return base * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);
}

async function claim(db) {
  const endpoints = await db.query(
    `SELECT e.id, e.rate_per_min, e.failures,
       (SELECT count(*)::int FROM attempts a WHERE a.endpoint_id = e.id AND a.created_at > now() - interval '1 minute') AS recent
     FROM endpoints e WHERE e.enabled AND (e.paused_until IS NULL OR e.paused_until <= now())`);
  const claimed = [];
  for (const e of endpoints) {
    // A destination that has been failing gets a single trial request (half-open circuit).
    const allowed = Math.min(e.failures >= BREAKER_AFTER ? 1 : 20, e.rate_per_min - e.recent);
    if (allowed <= 0) continue;
    // The lease hides claimed rows for a minute. If the process dies, they come back.
    claimed.push(...await db.query(
      `UPDATE deliveries SET attempts = attempts + 1, next_attempt_at = now() + interval '1 minute'
       WHERE id IN (SELECT id FROM deliveries WHERE endpoint_id = $1 AND status = 'pending' AND next_attempt_at <= now()
                    ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING id, event_id, endpoint_id, attempts`, [e.id, allowed]));
  }
  return claimed;
}

async function deliver(db, job, transport) {
  const [row] = await db.query(
    `SELECT v.type, v.payload, e.url, e.secret, e.failures FROM events v, endpoints e WHERE v.id = $1 AND e.id = $2`,
    [job.event_id, job.endpoint_id]);
  if (!row) return; // deleted meanwhile
  const body = JSON.stringify({ id: job.event_id, type: row.type, data: JSON.parse(row.payload) });
  const timestamp = Math.floor(Date.now() / 1000);
  const started = Date.now();
  const result = await transport(row.url, body, {
    'Content-Type': 'application/json',
    'Webhook-Id': String(job.event_id), // the same on every retry, so receivers can skip duplicates
    'Webhook-Timestamp': String(timestamp),
    'Webhook-Signature': sign(row.secret, timestamp, body),
  });
  const ok = result.status >= 200 && result.status < 300;
  await db.query('INSERT INTO attempts (delivery_id, endpoint_id, status_code, error, ms) VALUES ($1, $2, $3, $4, $5)',
    [job.id, job.endpoint_id, result.status ?? null, result.error ?? null, Date.now() - started]);

  if (ok) {
    if (row.url === INBOX_URL && row.failures >= BREAKER_AFTER) inbox.note('Trial request worked: circuit closed, delivery resumed');
    await db.query(`UPDATE deliveries SET status = 'delivered' WHERE id = $1`, [job.id]);
    await db.query('UPDATE endpoints SET failures = 0, paused_until = NULL WHERE id = $1', [job.endpoint_id]);
    return;
  }
  const limited = result.status === 429;
  const wait = limited && result.retryAfter ? Math.min(result.retryAfter, 3600) : backoffSeconds(job.attempts);
  await db.query(
    `UPDATE deliveries SET status = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
    [job.id, job.attempts >= MAX_ATTEMPTS ? 'dead' : 'pending', wait]);
  // 429 means "slow down", not "broken": pause as asked without counting a failure.
  const [after] = await db.query(
    limited
      ? 'UPDATE endpoints SET paused_until = now() + make_interval(secs => $2) WHERE id = $1 RETURNING failures'
      : `UPDATE endpoints SET failures = failures + 1,
         paused_until = CASE WHEN failures + 1 >= ${BREAKER_AFTER} THEN now() + make_interval(secs => $2) END WHERE id = $1 RETURNING failures`,
    [job.endpoint_id, limited ? wait : BREAKER_SECONDS]);
  if (row.url === INBOX_URL) {
    if (limited) inbox.note(`Receiver asked to slow down: waiting ${Math.round(wait)} s`);
    else if (after?.failures === BREAKER_AFTER) inbox.note(`${BREAKER_AFTER} failures in a row: circuit opened for ${BREAKER_SECONDS} s`);
  }
}

export async function runWorker(db, transport = send) {
  const jobs = await claim(db);
  await Promise.all(jobs.map((job) => deliver(db, job, transport)
    .catch((e) => console.error(`Delivery ${job.id} will be retried:`, e.message))));
  return jobs.length;
}
