import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { createDb } from '../server/db.js';
import { runWorker, MAX_ATTEMPTS } from '../server/worker.js';
import { parseDestination, sign, verify } from '../server/send.js';

test('signatures and SSRF protection', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.ok(verify('s', now, 'body', sign('s', now, 'body')));
  assert.ok(!verify('s', now, 'changed', sign('s', now, 'body')));
  assert.ok(!verify('s', now - 1000, 'body', sign('s', now - 1000, 'body')), 'old messages are rejected');
  for (const url of ['http://localhost/x', 'http://127.0.0.1', 'http://10.0.0.5', 'http://[::1]', 'ftp://example.com']) {
    assert.throws(() => parseDestination(url), url);
  }
});

async function setup(t) {
  const db = await createDb();
  const server = createApp({ db, apiKey: 'key' }).listen(0);
  t.after(async () => { server.close(); await db.close(); });
  const call = async (path, method = 'GET', body, headers = {}, key = 'key') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...headers },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  // Make everything due now, so the tests do not have to wait.
  const skipWaiting = async () => {
    await db.query('UPDATE deliveries SET next_attempt_at = now()');
    await db.query('UPDATE endpoints SET paused_until = NULL');
  };
  return { db, call, skipWaiting };
}

test('delivers once, signs the request and ignores duplicate events', async (t) => {
  const { db, call } = await setup(t);
  assert.equal((await call('/stats', 'GET', undefined, {}, 'wrong')).status, 401);
  const { body: endpoint } = await call('/endpoints', 'POST', { url: 'https://example.com/hook' });
  const first = await call('/events', 'POST', { type: 'a', payload: { n: 1 } }, { 'Idempotency-Key': 'k1' });
  const again = await call('/events', 'POST', { type: 'a', payload: { n: 1 } }, { 'Idempotency-Key': 'k1' });
  assert.equal(first.status, 202);
  assert.deepEqual(again.body, { id: first.body.id, duplicate: true });
  const seen = [];
  const transport = async (url, body, headers) => { seen.push({ body, headers }); return { status: 200 }; };
  await runWorker(db, transport);
  await runWorker(db, transport);
  assert.equal(seen.length, 1);
  assert.ok(verify(endpoint.secret, Number(seen[0].headers['Webhook-Timestamp']), seen[0].body, seen[0].headers['Webhook-Signature']));
  assert.equal((await call('/endpoints')).body[0].secret, undefined);
});

test('retries, moves to the dead-letter list and can replay', async (t) => {
  const { db, call, skipWaiting } = await setup(t);
  await call('/endpoints', 'POST', { url: 'sink://fail' });
  await call('/events', 'POST', { type: 'a' });
  for (let i = 0; i < MAX_ATTEMPTS; i++) { await skipWaiting(); await runWorker(db); }
  const [delivery] = (await call('/deliveries')).body;
  assert.equal(delivery.status, 'dead');
  assert.equal(delivery.attempts, MAX_ATTEMPTS);
  await skipWaiting();
  assert.equal((await call(`/deliveries/${delivery.id}/replay`, 'POST')).status, 200);
  assert.equal(await runWorker(db, async () => ({ status: 204 })), 1);
  assert.equal((await call('/stats')).body.delivered, 1);
});

test('circuit breaker, rate limit and 429', async (t) => {
  const { db, call } = await setup(t);
  await call('/endpoints', 'POST', { url: 'sink://fail' });
  for (let i = 0; i < 5; i++) await call('/events', 'POST', { type: 'a' });
  await runWorker(db);
  assert.equal((await call('/endpoints')).body[0].paused, true);
  await db.query('UPDATE deliveries SET next_attempt_at = now()');
  assert.equal(await runWorker(db), 0, 'nothing is sent while paused');
  await db.query('UPDATE endpoints SET paused_until = now()');
  assert.equal(await runWorker(db), 1, 'only one trial request after the pause');

  await db.query('DELETE FROM endpoints');
  await call('/endpoints', 'POST', { url: 'sink://ok', ratePerMin: 2 });
  for (let i = 0; i < 5; i++) await call('/events', 'POST', { type: 'b' });
  assert.equal(await runWorker(db), 2);
  assert.equal(await runWorker(db), 0, 'rate limit reached');

  await db.query('DELETE FROM endpoints');
  await call('/endpoints', 'POST', { url: 'sink://limited' });
  await call('/events', 'POST', { type: 'c' });
  await runWorker(db);
  const [limited] = (await call('/endpoints')).body;
  assert.equal(limited.paused, true);
  assert.equal(limited.failures, 0, '429 is not counted as a failure');
});

test('event filters, manual pause, history and stats', async (t) => {
  const { db, call } = await setup(t);
  await call('/endpoints', 'POST', { url: 'sink://ok', eventTypes: 'order.created, order.paid' });
  await call('/events', 'POST', { type: 'user.created' });
  assert.equal((await call('/deliveries')).body.length, 0, 'not subscribed');
  await call('/events', 'POST', { type: 'order.paid', payload: { n: 7 } });
  const [endpoint] = (await call('/endpoints')).body;
  await call(`/endpoints/${endpoint.id}`, 'PATCH', { enabled: false });
  assert.equal(await runWorker(db), 0, 'disabled destinations receive nothing');
  await call(`/endpoints/${endpoint.id}`, 'PATCH', { enabled: true });
  assert.equal(await runWorker(db), 1);
  const [delivery] = (await call('/deliveries')).body;
  const detail = (await call(`/deliveries/${delivery.id}`)).body;
  assert.equal(detail.history.length, 1);
  assert.deepEqual(JSON.parse(detail.payload), { n: 7 });
  const stats = (await call('/stats')).body;
  assert.equal(stats.ok, 1);
  assert.equal(stats.timeline.length, 15);
  assert.equal(stats.timeline.reduce((sum, m) => sum + m.ok, 0), 1);
  assert.equal((await call('/deliveries/replay-dead', 'POST')).body.replayed, 0);
});

test('chaos demo: opens the circuit, recovers and every signature is valid', async (t) => {
  const { db, call, skipWaiting } = await setup(t);
  assert.equal((await call('/demo/start', 'POST')).status, 200);
  await runWorker(db);
  let demo = (await call('/demo')).body;
  assert.equal(demo.mode, 'down');
  assert.ok(demo.pausedSeconds > 0);
  assert.ok(demo.log.some((e) => e.note?.includes('circuit opened')));
  await call('/demo/mode', 'POST', { mode: 'healthy' });
  await skipWaiting();
  await runWorker(db);
  await runWorker(db);
  demo = (await call('/demo')).body;
  assert.equal((await call('/stats')).body.delivered, 5);
  assert.ok(demo.log.some((e) => e.note?.includes('circuit closed')));
  const requests = demo.log.filter((e) => !e.note);
  assert.equal(requests.length, 10);
  assert.ok(requests.every((e) => e.signatureValid));
});

test('demo visitors can run the demo but cannot see or change real destinations', async (t) => {
  const db = await createDb();
  const server = createApp({ db, apiKey: 'key', demoLogin: true }).listen(0);
  t.after(async () => { server.close(); await db.close(); });
  const call = async (path, method, key, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  await call('/endpoints', 'POST', 'key', { url: 'https://example.com/private-token' });
  await call('/events', 'POST', 'key', { type: 'real.event' });
  const [real] = (await call('/deliveries', 'GET', 'key')).body;
  assert.equal((await call('/demo/start', 'POST', 'demo')).status, 200);
  assert.ok((await call('/endpoints', 'GET', 'demo')).body.every((e) => e.url.startsWith('inbox://')));
  assert.ok((await call('/deliveries', 'GET', 'demo')).body.every((d) => d.url.startsWith('inbox://')));
  assert.equal((await call(`/deliveries/${real.id}`, 'GET', 'demo')).status, 404);
  for (const [path, method] of [['/endpoints', 'POST'], ['/events', 'POST'], ['/endpoints/1', 'DELETE'], ['/endpoints/1', 'PATCH'], ['/deliveries/replay-dead', 'POST']]) {
    assert.equal((await call(path, method, 'demo', {})).status, 403, `${method} ${path}`);
  }
});
