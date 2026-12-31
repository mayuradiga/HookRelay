import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApp } from './app.js';
import { createDb } from './db.js';
import { runWorker } from './worker.js';

const root = fileURLToPath(new URL('..', import.meta.url));
// The API key comes from the environment, or is generated once into a file kept out of Git.
const keyFile = `${root}api-key.txt`;
if (!process.env.API_KEY && !existsSync(keyFile)) writeFileSync(keyFile, randomBytes(16).toString('hex'));
const apiKey = process.env.API_KEY || readFileSync(keyFile, 'utf8').trim();

const db = await createDb(`${root}data`);
const app = createApp({ db, apiKey, demoLogin: process.env.DEMO_LOGIN === 'true' });
app.use(express.static(`${root}public`));

let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await runWorker(db);
  } catch (e) {
    console.error('Worker failed:', e.message);
  } finally {
    busy = false;
  }
}, 1000);

const port = process.env.PORT || 3100;
app.listen(port, () => console.log(`HookRelay is running at http://localhost:${port}`));
