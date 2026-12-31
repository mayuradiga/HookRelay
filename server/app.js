import express from 'express';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { parseDestination, verify } from './send.js';
import { inbox, INBOX_URL, MODES } from './inbox.js';

const hash = (s) => createHash('sha256').update(s).digest();

export function createApp({ db, apiKey, demoLogin = false, repairAfterMs = 12000 }) {
  let repairTimer;
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  const fail = (res, code, error) => res.status(code).json({ error });
  const toId = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 2147483647 ? Number(v) : null);

  app.get('/config', (req, res) => res.json({ demo: demoLogin }));

  // What a demo visitor may do. Real destination URLs can contain secrets, so visitors only see test ones.
  const demoMayCall = (req) => (req.method === 'GET' && /^\/(stats|endpoints|deliveries(\/\d+)?|demo)$/.test(req.path))
    || (req.method === 'POST' && /^\/demo\/(start|mode)$/.test(req.path));
  const onlyTest = (req) => (req.demo ? `(e.url LIKE 'sink://%' OR e.url LIKE 'inbox://%')` : 'true');

  app.use('/api', (req, res, next) => {
    const given = (req.headers.authorization || '').replace('Bearer ', '');
    // Constant-time comparison, so the key cannot be guessed from response timing.
    if (demoLogin && given === 'demo') {
      if (!demoMayCall(req)) return fail(res, 403, 'The demo can only run the chaos demo and view test data');
      req.demo = true;
    } else if (!timingSafeEqual(hash(given), hash(apiKey))) return fail(res, 401, 'Wrong API key');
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
    const types = String(req.body.eventTypes || '').split(',').map((t) => t.trim()).filter(Boolean).join(',');
    if (types.length > 500) return fail(res, 400, 'The event list is too long');
    const [row] = await db.query(
      'INSERT INTO endpoints (url, secret, rate_per_min, event_types) VALUES ($1, $2, $3, $4) RETURNING id, url',
      [url, secret, rate, types]);
    res.status(201).json({ ...row, secret }); // shown once, never listed again
  });

  app.get('/api/endpoints', async (req, res) => res.json(await db.query(
    `SELECT e.id, e.url, e.rate_per_min, e.event_types, e.enabled, e.failures, COALESCE(e.paused_until > now(), false) AS paused,
       count(a.id)::int AS total, count(a.id) FILTER (WHERE a.status_code BETWEEN 200 AND 299)::int AS ok,
       round(avg(a.ms))::int AS avg_ms
     FROM endpoints e LEFT JOIN attempts a ON a.endpoint_id = e.id WHERE ${onlyTest(req)} GROUP BY e.id ORDER BY e.id`)));

  // Pause or resume by hand. Resuming also closes the circuit breaker.
  app.patch('/api/endpoints/:id', async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') return fail(res, 400, 'enabled must be true or false');
    const rows = await db.query(
      `UPDATE endpoints SET enabled = $2, failures = CASE WHEN $2 THEN 0 ELSE failures END,
         paused_until = CASE WHEN $2 THEN NULL ELSE paused_until END WHERE id = $1 RETURNING id`,
      [toId(req.params.id), req.body.enabled]);
    if (!rows.length) return fail(res, 404, 'No such destination');
    res.json({ ok: true });
  });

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
         WHERE endpoints.event_types = '' OR $1 = ANY(string_to_array(endpoints.event_types, ','))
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
     WHERE ${onlyTest(req)} ORDER BY d.id DESC LIMIT 100`)));

  app.get('/api/deliveries/:id', async (req, res) => {
    const [delivery] = await db.query(
      `SELECT d.id, d.status, d.attempts, v.type, v.payload, v.created_at, e.url
       FROM deliveries d JOIN events v ON v.id = d.event_id JOIN endpoints e ON e.id = d.endpoint_id WHERE d.id = $1 AND ${onlyTest(req)}`,
      [toId(req.params.id)]);
    if (!delivery) return fail(res, 404, 'No such delivery');
    const history = await db.query(
      'SELECT status_code, error, ms, created_at FROM attempts WHERE delivery_id = $1 ORDER BY id', [delivery.id]);
    res.json({ ...delivery, history });
  });

  app.post('/api/deliveries/replay-dead', async (req, res) => {
    const rows = await db.query(
      `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE status = 'dead' RETURNING id`);
    res.json({ replayed: rows.length });
  });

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
    const [totals] = await db.query(
      `SELECT count(*)::int AS attempts, count(*) FILTER (WHERE status_code BETWEEN 200 AND 299)::int AS ok,
         round(avg(ms))::int AS avg_ms FROM attempts`);
    // Attempts in each of the last 15 minutes, including empty minutes.
    const timeline = await db.query(
      `SELECT count(a.id) FILTER (WHERE a.status_code BETWEEN 200 AND 299)::int AS ok,
         count(a.id) FILTER (WHERE a.id IS NOT NULL AND (a.status_code IS NULL OR a.status_code NOT BETWEEN 200 AND 299))::int AS failed
       FROM generate_series(14, 0, -1) AS m(ago)
       LEFT JOIN attempts a ON date_trunc('minute', a.created_at) = date_trunc('minute', now()) - make_interval(mins => m.ago)
       GROUP BY m.ago ORDER BY m.ago DESC`);
    res.json({ ...stats, ...totals, timeline });
  });

  const demoEndpoint = async () => {
    const [found] = await db.query('SELECT id, secret FROM endpoints WHERE url = $1 ORDER BY id LIMIT 1', [INBOX_URL]);
    if (found) return found;
    const [made] = await db.query(
      `INSERT INTO endpoints (url, secret, rate_per_min, event_types) VALUES ($1, $2, 600, 'demo.order') RETURNING id, secret`,
      [INBOX_URL, 'whsec_' + randomBytes(24).toString('hex')]);
    return made;
  };

  app.get('/api/demo', async (req, res) => {
    const [endpoint] = await db.query(
      `SELECT secret, failures, enabled,
         GREATEST(0, ceil(extract(epoch FROM paused_until - now())))::int AS paused_seconds
       FROM endpoints WHERE url = $1 ORDER BY id LIMIT 1`, [INBOX_URL]);
    const log = inbox.log.map((entry) => entry.note ? entry : {
      ...entry,
      signatureValid: Boolean(endpoint) && verify(endpoint.secret, Number(entry.headers['Webhook-Timestamp']), entry.body,
        entry.headers['Webhook-Signature'], Infinity),
    });
    res.json({ mode: inbox.mode, failures: endpoint?.failures ?? 0, pausedSeconds: endpoint?.paused_seconds ?? 0, log });
  });

  app.post('/api/demo/mode', (req, res) => {
    if (!MODES.includes(req.body?.mode)) return fail(res, 400, 'Unknown mode');
    clearTimeout(repairTimer);
    inbox.setMode(req.body.mode);
    res.json({ ok: true });
  });

  // Breaks the receiver, sends five events, then repairs it, so the recovery can be watched.
  app.post('/api/demo/start', async (req, res) => {
    const endpoint = await demoEndpoint();
    clearTimeout(repairTimer);
    // Clear earlier demo runs, so visitors cannot fill the database.
    await db.query(`DELETE FROM events WHERE type = 'demo.order'`);
    await db.query('UPDATE endpoints SET failures = 0, paused_until = NULL, enabled = true WHERE id = $1', [endpoint.id]);
    inbox.log = [];
    inbox.setMode('down');
    for (let order = 1; order <= 5; order++) {
      await db.query(
        `WITH event AS (INSERT INTO events (type, payload) VALUES ('demo.order', $2) RETURNING id)
         INSERT INTO deliveries (event_id, endpoint_id) SELECT id, $1 FROM event`,
        [endpoint.id, JSON.stringify({ orderId: order })]);
    }
    repairTimer = setTimeout(() => inbox.setMode('healthy'), repairAfterMs);
    repairTimer.unref();
    res.json({ ok: true });
  });

  return app;
}
