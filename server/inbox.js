// A built-in receiver that can be broken on purpose. It keeps the latest requests in memory.
export const INBOX_URL = 'inbox://demo';
export const MODES = ['healthy', 'down', 'limited', 'slow'];

export const inbox = {
  mode: 'healthy',
  log: [],
  nextId: 1,
  add(entry) {
    this.log.unshift({ id: this.nextId++, at: new Date().toISOString(), ...entry });
    this.log.length = Math.min(this.log.length, 100);
  },
  note(text) {
    this.add({ note: text });
  },
  setMode(mode) {
    this.mode = mode;
    this.note(`Receiver is now ${mode}`);
  },
  async receive(body, headers) {
    const status = { healthy: 200, down: 500, limited: 429, slow: 200 }[this.mode];
    if (this.mode === 'slow') await new Promise((done) => setTimeout(done, 1500));
    this.add({ status, body, headers });
    return { status, retryAfter: status === 429 ? 10 : undefined };
  },
};
