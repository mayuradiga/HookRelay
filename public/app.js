let key = '';
let deliveries = [];
const $ = (id) => document.getElementById(id);

async function api(path, method = 'GET', body, headers = {}) {
  const res = await fetch('/api' + path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, ...headers }, body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// Builds elements with textContent only, so values from users are never treated as HTML.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}
const table = (target, headings, rows) => target.replaceChildren(el('tr', {}, ...headings.map((h) => el('th', {}, h))), ...rows);
const row = (cells, onclick) => el('tr', onclick ? { className: 'click', onclick } : {}, ...cells.map((c) => el('td', {}, c)));
const pill = (text, tone) => el('span', { className: 'pill ' + tone }, text);
const tone = { delivered: 'ok', pending: 'warn', dead: 'bad' };
const button = (label, action) => el('button', { onclick: (e) => { e.stopPropagation(); run(action); } }, label);

function renderStats(s) {
  const card = (label, value, cls = '') => el('div', { className: 'card' }, el('span', { className: 'dim' }, label), el('b', { className: cls }, String(value)));
  $('stats').replaceChildren(
    card('Delivered', s.delivered, 'ok'), card('Pending', s.pending, 'warn'), card('Dead', s.dead, 'bad'),
    card('Success rate', s.attempts ? Math.round((s.ok / s.attempts) * 100) + '%' : '–'),
    card('Avg response', s.avg_ms === null ? '–' : s.avg_ms + ' ms'));
  const max = Math.max(1, ...s.timeline.map((m) => m.ok + m.failed));
  $('chart').replaceChildren(...s.timeline.map((m) => {
    const part = (cls, n) => { const i = el('i', { className: cls }); i.style.height = (n / max) * 100 + '%'; return i; };
    return el('div', { className: 'bar', title: `${m.ok} succeeded, ${m.failed} failed` }, part('bad', m.failed), part('ok', m.ok));
  }));
}

function renderEndpoints(list) {
  table($('endpoints'), ['Destination', 'Events', 'Success', 'Avg', 'State', ''], list.map((e) => row([
    e.url, e.event_types || 'All', e.total ? `${Math.round((e.ok / e.total) * 100)}% of ${e.total}` : '–',
    e.avg_ms === null ? '–' : e.avg_ms + ' ms',
    !e.enabled ? pill('Off', '') : e.paused ? pill('Circuit open', 'bad') : e.failures ? pill(`${e.failures} failing`, 'warn') : pill('Healthy', 'ok'),
    el('div', { className: 'row' },
      button(e.enabled && !e.paused ? 'Pause' : 'Resume', () => api('/endpoints/' + e.id, 'PATCH', { enabled: !(e.enabled && !e.paused) })),
      button('Remove', async () => { if (confirm('Remove this destination and its history?')) await api('/endpoints/' + e.id, 'DELETE'); })),
  ])));
}

function renderDeliveries() {
  const status = $('filter').value;
  const text = $('search').value.toLowerCase();
  const shown = deliveries.filter((d) => (!status || d.status === status) && `${d.type} ${d.url}`.toLowerCase().includes(text));
  table($('list'), ['ID', 'Event', 'Destination', 'Status', 'Attempts', 'Last result'], shown.map((d) => row(
    [String(d.id), d.type, d.url, pill(d.status, tone[d.status]), String(d.attempts), String(d.status_code ?? d.error ?? '–')],
    () => run(() => showDetail(d.id)))));
}

async function showDetail(id) {
  const d = await api('/deliveries/' + id);
  const history = el('table');
  table(history, ['When', 'Result', 'Time'], d.history.map((a) => row(
    [new Date(a.created_at).toLocaleTimeString(), String(a.status_code ?? a.error), a.ms + ' ms'])));
  $('detail').replaceChildren(
    el('h2', {}, `Delivery #${d.id}`), el('p', {}, pill(d.status, tone[d.status]), ` ${d.type} → ${d.url}`),
    el('b', {}, 'Payload'), el('pre', {}, JSON.stringify(JSON.parse(d.payload), null, 2)),
    el('b', {}, 'Attempts'), history,
    el('p', { className: 'row' },
      d.status === 'dead' ? button('Replay', async () => { await api(`/deliveries/${d.id}/replay`, 'POST'); $('detail').close(); }) : null,
      el('button', { onclick: () => $('detail').close() }, 'Close')));
  if (!$('detail').open) $('detail').showModal();
}

function renderDemo(d) {
  const state = d.pausedSeconds ? pill(`Circuit open: trial request in ${d.pausedSeconds} s`, 'bad')
    : d.failures ? pill(`${d.failures} failures in a row`, 'warn') : pill('Circuit closed', 'ok');
  $('demoState').replaceChildren('Receiver: ', pill(d.mode, d.mode === 'healthy' ? 'ok' : d.mode === 'down' ? 'bad' : 'warn'), ' ', state);
  const seen = {};
  const items = [...d.log].reverse().map((entry) => {
    const time = new Date(entry.at).toLocaleTimeString();
    if (entry.note) return el('div', { className: 'event note' }, el('span', { className: 'dim' }, time), ' ' + entry.note);
    const id = entry.headers['Webhook-Id'];
    seen[id] = (seen[id] || 0) + 1;
    const attempt = seen[id];
    return el('div', { className: 'event click', onclick: () => inspect(entry) },
      el('span', { className: 'dim' }, time), ' ', pill(String(entry.status), entry.status === 200 ? 'ok' : 'bad'),
      ` Event #${id}${attempt > 1 ? `, retry ${attempt - 1}` : ''} `,
      pill(entry.signatureValid ? 'signature valid' : 'bad signature', entry.signatureValid ? 'ok' : 'bad'));
  });
  $('timeline').replaceChildren(...(items.length ? items.reverse() : [el('p', { className: 'dim' }, 'Nothing yet. Run the chaos demo.')]));
}

function inspect(entry) {
  $('detail').replaceChildren(
    el('h2', {}, 'Received request'),
    el('p', {}, pill(entry.signatureValid ? 'Signature valid' : 'Signature invalid', entry.signatureValid ? 'ok' : 'bad'), ` answered ${entry.status}`),
    el('b', {}, 'Headers'), el('pre', {}, Object.entries(entry.headers).map(([k, v]) => `${k}: ${v}`).join('\n')),
    el('b', {}, 'Body'), el('pre', {}, JSON.stringify(JSON.parse(entry.body), null, 2)),
    el('button', { onclick: () => $('detail').close() }, 'Close'));
  $('detail').showModal();
}

async function load() {
  renderDemo(await api('/demo'));
  const [stats, endpoints, list] = await Promise.all(['/stats', '/endpoints', '/deliveries'].map((p) => api(p)));
  deliveries = list;
  renderStats(stats);
  renderEndpoints(endpoints);
  renderDeliveries();
}

let timer;
function say(text) {
  $('message').textContent = text;
  clearTimeout(timer);
  timer = setTimeout(() => ($('message').textContent = ''), 4000);
}
async function run(action) {
  try { await action(); await load(); } catch (e) { say(e.message); }
}

$('login').onsubmit = (e) => {
  e.preventDefault();
  key = $('key').value.trim();
  run(async () => {
    await api('/stats');
    $('app').hidden = false;
    $('login').hidden = true;
    setInterval(() => load().catch(() => {}), 2000);
  });
};
for (const tab of document.querySelectorAll('[data-page]')) {
  tab.onclick = () => {
    for (const other of document.querySelectorAll('[data-page]')) {
      other.classList.toggle('on', other === tab);
      $(other.dataset.page).hidden = other !== tab;
    }
  };
}
$('startDemo').onclick = () => run(() => api('/demo/start', 'POST'));
for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => run(() => api('/demo/mode', 'POST', { mode: b.dataset.mode }));
$('theme').onclick = () => document.documentElement.classList.toggle('light');
$('filter').onchange = $('search').oninput = renderDeliveries;
$('replayAll').onclick = () => run(async () => say(`Replaying ${(await api('/deliveries/replay-dead', 'POST')).replayed} deliveries`));
fetch('/config').then((r) => r.json()).then((c) => ($('demoLogin').hidden = !c.demo)).catch(() => {});
$('demoLogin').onclick = () => {
  $('key').value = 'demo';
  $('login').requestSubmit();
  document.querySelector('[data-page=chaos]').click();
};
$('add').onsubmit = (e) => {
  e.preventDefault();
  run(async () => {
    const made = await api('/endpoints', 'POST', Object.fromEntries(new FormData(e.target)));
    $('secret').textContent = 'Signing secret (shown once): ' + made.secret;
    e.target.reset();
  });
};
const publish = (type, payload, idem) => api('/events', 'POST', { type, payload }, idem ? { 'Idempotency-Key': idem } : {});
$('publish').onsubmit = (e) => {
  e.preventDefault();
  const form = Object.fromEntries(new FormData(e.target));
  run(async () => {
    let payload;
    try { payload = JSON.parse(form.payload); } catch { throw new Error('The payload is not valid JSON'); }
    const result = await publish(form.type, payload, form.idem.trim());
    say(result.duplicate ? 'Duplicate ignored: this key was already used' : 'Event accepted');
  });
};
$('burst').onclick = () => run(async () => {
  await Promise.all(Array.from({ length: 20 }, (_, n) => publish('order.created', { orderId: n })));
  say('20 events accepted');
});
