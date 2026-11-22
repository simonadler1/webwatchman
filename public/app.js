const PAGE = 200;
const $ = (id) => document.getElementById(id);
const fmt = new Intl.NumberFormat('en');
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

const state = { days: [], date: null, rows: [], filtered: [], shown: 0 };

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

function longDate(date) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
}

function renderDays() {
  $('days').replaceChildren(
    ...state.days.map((d) => {
      const a = el('a', { href: `#${d.date}` }, d.date, el('small', {}, `${fmt.format(d.live)} live`));
      a.setAttribute('aria-current', String(d.date === state.date));
      return a;
    }),
  );
}

function renderStats(s) {
  const items = [
    ['New registrations', s.total, false],
    ['Live websites', s.states.live, true],
    ['Parked or placeholder', s.states.parked, false],
    ['Answering with an error', s.states.error, false],
    ['No response', s.states.unreachable, false],
    ['No DNS yet', s.states.no_dns, false],
  ];
  $('stats').replaceChildren(
    ...items.map(([label, n, hero]) =>
      el('div', { className: hero ? 'hero' : '' }, el('dt', {}, label), el('dd', {}, fmt.format(n || 0))),
    ),
  );
}

function rowNode(r) {
  const link = el('a', {
    href: `${r.https ? 'https' : 'http'}://${r.domain}/`,
    target: '_blank',
    rel: 'noopener noreferrer nofollow',
  }, r.domain);
  const domain = el('td', { className: 'domain', title: r.url ? `Redirects to ${r.url}` : r.domain }, link);
  if (!r.https) domain.append(el('span', { className: 'tag' }, 'http'));
  if (r.url) domain.append(el('span', { className: 'tag' }, 'redirect'));
  return el('tr', {},
    domain,
    el('td', { title: r.title || '' }, r.title || ''),
    el('td', { className: 'dim' }, r.server || ''),
    el('td', { className: 'dim' }, r.online_at || ''),
  );
}

function renderRows(reset) {
  const body = $('rows');
  if (reset) { body.replaceChildren(); state.shown = 0; }
  const next = state.filtered.slice(state.shown, state.shown + PAGE);
  body.append(...next.map(rowNode));
  state.shown += next.length;
  if (!state.filtered.length) {
    const td = el('td', { className: 'none', colSpan: 4 },
      state.rows.length ? 'No sites match these filters.' : 'No live websites found for this day yet.');
    body.replaceChildren(el('tr', {}, td));
  }
  $('more').hidden = state.shown >= state.filtered.length;
  $('count').textContent = `${fmt.format(state.filtered.length)} of ${fmt.format(state.rows.length)} sites`;
}

function applyFilters() {
  const q = $('q').value.trim().toLowerCase();
  const tld = $('tld').value;
  state.filtered = state.rows.filter((r) =>
    (!tld || r.tld === tld) &&
    (!q || r.domain.includes(q) || (r.title && r.title.toLowerCase().includes(q))),
  );
  renderRows(true);
}

async function loadDay(date) {
  state.date = date;
  renderDays();
  $('dayTitle').textContent = longDate(date);
  $('dump').href = `/dumps/${date}.ndjson.gz`;
  const [summary, live] = await Promise.all([
    getJson(`/api/days/${date}/summary`),
    getJson(`/api/days/${date}/live`),
  ]);
  if (state.date !== date) return; // a newer selection won the race
  renderStats(summary);
  state.rows = live.rows.map((row) => {
    const r = Object.fromEntries(live.cols.map((c, i) => [c, row[i]]));
    r.tld = r.domain.slice(r.domain.lastIndexOf('.') + 1);
    return r;
  });
  const counts = new Map();
  for (const r of state.rows) counts.set(r.tld, (counts.get(r.tld) || 0) + 1);
  $('tld').replaceChildren(
    el('option', { value: '' }, 'All TLDs'),
    ...[...counts].sort((a, b) => b[1] - a[1]).map(([t, n]) => el('option', { value: t }, `.${t} (${fmt.format(n)})`)),
  );
  $('q').value = '';
  $('day').hidden = false;
  applyFilters();
}

function route() {
  const wanted = location.hash.slice(1);
  const day = state.days.find((d) => d.date === wanted) || state.days[0];
  if (day && day.date !== state.date) loadDay(day.date).catch(showError);
}

function showError(err) {
  console.error(err);
  $('empty').hidden = false;
  $('empty').replaceChildren(el('h2', {}, 'Could not load data'), el('p', {}, 'Try again in a minute.'));
}

let timer;
$('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(applyFilters, 120); });
$('tld').addEventListener('change', applyFilters);
$('more').addEventListener('click', () => renderRows(false));
addEventListener('hashchange', route);

getJson('/api/index').then((index) => {
  state.days = index.days || [];
  if (!state.days.length) { $('empty').hidden = false; return; }
  renderDays();
  route();
}).catch(showError);
