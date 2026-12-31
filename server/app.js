import express from 'express';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { parseDestination } from './send.js';

const hash = (s) => createHash('sha256').update(s).digest();

export function createApp({ db, apiKey }) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  const fail = (res, code, error) => res.status(code).json({ error });
  const toId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 2147483647 ? Number(v) : null);

  app.use('/api', (req, res, next) => {
    const given = (req.headers.authorization || '').replace('Bearer ', '');
    // Constant-time comparison, so the key cannot be guessed from response timing.
    if (!timingSafeEqual(hash(given), hash(apiKey))) return fail(res, 401, 'Wrong API key');
    next();
  });

  app.post('/api/endpoints', async (req, res) => {
    const rate = req.body?.ratePerMin === undefined || req.body.ratePerMin === '' ? 60 : Number(req.body.ratePerMin);
    if (!Number.isInteger(rate) || rate < 1 || rate > 100000) return fail(res, 400, 'Rate must be a whole number from 1 to 100000');
    let url;
    try {
      url = parseDestination(req.body?.url);
    } catch (e) {
      return fail(res, 400, e.message);
    }
    const secret = 'whsec_' + randomBytes(24).toString('hex');
    const [row] = await db.query('INSERT INTO endpoints (url, secret, rate_per_min) VALUES ($1, $2, $3) RETURNING id, url', [url, secret, rate]);
    res.status(201).json({ ...row, secret }); // shown once, never listed again
  });

  app.get('/api/endpoints', async (req, res) => res.json(await db.query(
    `SELECT id, url, rate_per_min, failures, COALESCE(paused_until > now(), false) AS paused FROM endpoints ORDER BY id`)));

  app.delete('/api/endpoints/:id', async (req, res) => {
    await db.query('DELETE FROM endpoints WHERE id = $1', [toId(req.params.id)]);
    res.json({ ok: true });
  });

  app.post('/api/events', async (req, res) => {
    const { type, payload = {} } = req.body ?? {};
    const key = req.headers['idempotency-key'] || null;
    if (typeof type !== 'string' || !type.trim() || type.length > 100) return fail(res, 400, 'An event type is required');
    if (key && key.length > 200) return fail(res, 400, 'Idempotency-Key is too long');
    // One statement: the event and all its deliveries are saved together or not at all.
    const [created] = await db.query(
      `WITH event AS (
         INSERT INTO events (type, payload, idempotency_key) VALUES ($1, $2, $3)
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id
       ), queued AS (
         INSERT INTO deliveries (event_id, endpoint_id) SELECT event.id, endpoints.id FROM event, endpoints
       )
       SELECT id FROM event`,
      [type.trim(), JSON.stringify(payload), key]);
    if (created) return res.status(202).json({ id: created.id, duplicate: false });
    const [existing] = await db.query('SELECT id FROM events WHERE idempotency_key = $1', [key]);
    res.status(200).json({ id: existing.id, duplicate: true });
  });

  app.get('/api/deliveries', async (req, res) => res.json(await db.query(
    `SELECT d.id, d.status, d.attempts, v.type, e.url, a.status_code, a.error
     FROM deliveries d JOIN events v ON v.id = d.event_id JOIN endpoints e ON e.id = d.endpoint_id
     LEFT JOIN LATERAL (SELECT status_code, error FROM attempts WHERE delivery_id = d.id ORDER BY id DESC LIMIT 1) a ON true
     ORDER BY d.id DESC LIMIT 100`)));

  app.post('/api/deliveries/:id/replay', async (req, res) => {
    const rows = await db.query(
      `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE id = $1 AND status = 'dead' RETURNING id`,
      [toId(req.params.id)]);
    if (!rows.length) return fail(res, 409, 'Only dead deliveries can be replayed');
    res.json({ ok: true });
  });

  app.get('/api/stats', async (req, res) => {
    const [stats] = await db.query(
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
         count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
         count(*) FILTER (WHERE status = 'dead')::int AS dead FROM deliveries`);
    res.json(stats);
  });

  return app;
}
