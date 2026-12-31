# HookRelay

A webhook delivery service: publish an event once, and it is delivered to every registered destination. Built with AI coding tools.

## Features
- Signed requests (HMAC-SHA256 with a timestamp)
- Idempotency keys, so a repeated publish does not create a second event
- Retries with exponential backoff and jitter, then a dead-letter state with replay
- Per-destination rate limit; `429` and `Retry-After` are respected
- Circuit breaker: 5 failures in a row pause a destination, then one trial request
- Job queue in PostgreSQL (leases and `SKIP LOCKED`)
- SSRF protection on destination URLs
- Dashboard with success rate, response time and a 15-minute activity chart
- Attempt history for every delivery, and replay of all dead deliveries
- Event-type subscriptions, and pause or resume per destination
- Chaos demo: break a built-in receiver and watch retries, the circuit breaker and recovery on a live timeline
- Request inspector with signature verification for the built-in receiver
- Built-in test receivers: `sink://ok`, `sink://fail`, `sink://flaky`, `sink://limited`

## Run it
Needs Node.js 20 or newer. Run `npm install` then `npm start`, and open http://localhost:3100.
The API key is written to `api-key.txt` on first start. `npm test` runs the tests, `npm run loadtest` measures throughput.

## Deploy (Render and Neon)
Create an empty PostgreSQL database, then create a Render Blueprint from this repository and set `DATABASE_URL`.
Render generates `API_KEY`. **Try the demo** lets visitors run the chaos demo without it.

## Publish an event

    POST /api/events
    Authorization: Bearer <API key>
    Idempotency-Key: order-42
    { "type": "order.created", "payload": { "orderId": 42 } }

## Design notes and limits
- Delivery is **at least once**. Receivers should skip a `Webhook-Id` they have already handled.
- Ordering is not guaranteed.
- The rate limit assumes a single worker process.
- One API key; no user accounts.
