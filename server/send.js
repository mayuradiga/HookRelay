// Signs and sends one webhook. Destination URLs are typed in by users, so private
// addresses are blocked (SSRF).
import { createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { inbox, INBOX_URL } from './inbox.js';

const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) {
  blocked.addSubnet(ip, bits, 'ipv4');
}
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
export const isPublicIp = (ip) => (net.isIPv4(ip) ? !blocked.check(ip, 'ipv4')
  : net.isIPv6(ip) && !/^2002:/i.test(ip) && globalV6.check(ip, 'ipv6'));

// Built-in fake receivers, so failures can be demonstrated without another server.
export const TEST_SINKS = { 'sink://ok': 200, 'sink://fail': 500, 'sink://limited': 429, 'sink://flaky': 200 };

export function parseDestination(raw) {
  if (raw in TEST_SINKS || raw === INBOX_URL) return raw;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https URLs are allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || (net.isIP(host) && !isPublicIp(host))) throw new Error('Private addresses are not allowed');
  return url.href;
}

// The receiver recomputes this with the shared secret. The timestamp lets it reject old replays.
export const sign = (secret, timestamp, body) =>
  'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

export function verify(secret, timestamp, body, signature, toleranceSeconds = 300) {
  const expected = Buffer.from(sign(secret, timestamp, body));
  const given = Buffer.from(String(signature));
  return Math.abs(Date.now() / 1000 - timestamp) <= toleranceSeconds
    && expected.length === given.length && timingSafeEqual(expected, given);
}

// Checked inside the DNS lookup, so the verified address is the one connected to.
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.every((a) => isPublicIp(a.address))) return callback(new Error('Private address blocked'));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

// Always resolves: { status, retryAfter } or { error }. Redirects are not followed.
export function send(destination, body, headers) {
  if (destination === INBOX_URL) return inbox.receive(body, headers);
  if (destination in TEST_SINKS) {
    const status = destination === 'sink://flaky' && Math.random() < 0.4 ? 500 : TEST_SINKS[destination];
    return Promise.resolve({ status, retryAfter: destination === 'sink://limited' ? 30 : undefined });
  }
  return new Promise((resolve) => {
    try {
      const url = new URL(parseDestination(destination));
      const req = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'POST', lookup: safeLookup, signal: AbortSignal.timeout(8000),
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        res.destroy();
        resolve({ status: res.statusCode, retryAfter: Number(res.headers['retry-after']) || undefined });
      });
      req.on('error', (e) => resolve({ error: e.message }));
      req.end(body);
    } catch (e) {
      resolve({ error: e.message });
    }
  });
}
