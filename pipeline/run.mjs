// Daily run: diff zone files, probe what is new, re-probe recent domains that
// were not up yet, publish the results to the site.
//
// Environment:
//   CZDS_USERNAME, CZDS_PASSWORD  ICANN CZDS account (or set ZONE_DIR instead)
//   ZONE_DIR      directory of local <tld>.zone.gz files, bypasses CZDS
//   CZDS_TLDS     optional comma-separated allowlist, e.g. "com,net,org"
//   SITE_URL      deployed Worker, e.g. https://webwatchman.example.workers.dev
//   INGEST_TOKEN  shared secret for the Worker's /ingest endpoint
//   STATE_DIR     where domain lists and recent results are kept (default ./state)
//   OUT_DIR       when SITE_URL is unset, published files are written here (default ./out)
//   CONCURRENCY   parallel probes (default 300)
//   MAX_PROBES    cap on new domains probed per run (default 1500000)
//   SORT_MEM      sort buffer (default 1G)
//   RUN_DATE      override the UTC date label, YYYY-MM-DD (testing)

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { diffZones, promote } from './zones.mjs';
import { probeDomain, pool } from './probe.mjs';

const env = process.env;
const STATE_DIR = path.resolve(env.STATE_DIR || 'state');
const OUT_DIR = path.resolve(env.OUT_DIR || 'out');
const SITE_URL = (env.SITE_URL || '').replace(/\/+$/, '');
const CONCURRENCY = Number(env.CONCURRENCY || 300);
const MAX_PROBES = Number(env.MAX_PROBES || 1500000);
const REPROBE_AFTER_DAYS = [1, 3, 7];
const KEEP_RESULT_DAYS = 10;
const USER_AGENT = `webwatchman/1.0 (+${SITE_URL || 'https://github.com'}/#about)`;
const LIVE_COLS = ['domain', 'title', 'status', 'https', 'ip', 'server', 'online_at', 'url'];

const today = env.RUN_DATE || new Date().toISOString().slice(0, 10);
const shift = (date, days) => new Date(Date.parse(date) - days * 86400000).toISOString().slice(0, 10);

const resultsDir = path.join(STATE_DIR, 'results');
const resultsFile = (date) => path.join(resultsDir, `${date}.ndjson.gz`);

function loadResults(date) {
  if (!fs.existsSync(resultsFile(date))) return null;
  return zlib.gunzipSync(fs.readFileSync(resultsFile(date))).toString('utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function saveResults(date, records) {
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(resultsFile(date), zlib.gzipSync(records.map((r) => JSON.stringify(r)).join('\n') + '\n'));
}

async function probeInto(records, label) {
  const results = await pool(records, CONCURRENCY, (r) => probeDomain(r.domain, USER_AGENT), label);
  results.forEach((res, i) => {
    const r = records[i];
    // Replace the probe fields wholesale so stale titles and IPs do not linger.
    for (const k of ['ip', 'status', 'https', 'title', 'server', 'url']) delete r[k];
    Object.assign(r, res, { checked_at: today });
    if (res.state === 'live' && !r.online_at) r.online_at = today;
  });
}

async function put(key, body, { contentType, gzipEncoded = false }) {
  if (!SITE_URL) {
    const file = path.join(OUT_DIR, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return;
  }
  const headers = { authorization: `Bearer ${env.INGEST_TOKEN}`, 'content-type': contentType };
  if (gzipEncoded) headers['x-content-encoding'] = 'gzip';
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${SITE_URL}/ingest/${key}`, { method: 'PUT', headers, body }).catch((e) => e);
    if (res.ok) return;
    const why = res instanceof Error ? res.message : `HTTP ${res.status}`;
    if (attempt === 4 || res.status === 401 || res.status === 400) throw new Error(`upload ${key} failed: ${why}`);
    await new Promise((r) => setTimeout(r, attempt * 5000));
  }
}

async function publishDay(date, records) {
  const states = { live: 0, parked: 0, error: 0, unreachable: 0, no_dns: 0 };
  const tlds = {};
  for (const r of records) {
    states[r.state] = (states[r.state] || 0) + 1;
    const t = (tlds[r.tld] ??= { total: 0, live: 0 });
    t.total++;
    if (r.state === 'live') t.live++;
  }
  const live = records.filter((r) => r.state === 'live').sort((a, b) => (a.domain < b.domain ? -1 : 1));
  const generated_at = new Date().toISOString();
  const summary = { date, generated_at, total: records.length, states, tlds };
  const liveJson = { date, generated_at, cols: LIVE_COLS, rows: live.map((r) => LIVE_COLS.map((c) => r[c] ?? null)) };
  const dump = live.map((r) => JSON.stringify({ ...r, first_seen: date })).join('\n') + '\n';

  const base = `data/days/${date}`;
  await put(`${base}/live.json`, zlib.gzipSync(JSON.stringify(liveJson)), { contentType: 'application/json', gzipEncoded: true });
  await put(`${base}/live.ndjson.gz`, zlib.gzipSync(dump), { contentType: 'application/gzip' });
  await put(`${base}/summary.json`, JSON.stringify(summary), { contentType: 'application/json' });
  console.log(`publish: ${date} total=${records.length} live=${states.live} parked=${states.parked}`);
  return { date, total: records.length, live: states.live };
}

async function loadIndex() {
  if (!SITE_URL) {
    const f = path.join(OUT_DIR, 'data/index.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { days: [] };
  }
  const res = await fetch(`${SITE_URL}/api/index`);
  if (!res.ok) throw new Error(`could not read index: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  if (SITE_URL && !env.INGEST_TOKEN) throw new Error('SITE_URL is set but INGEST_TOKEN is missing');
  if (!env.ZONE_DIR && !(env.CZDS_USERNAME && env.CZDS_PASSWORD)) {
    throw new Error('set CZDS_USERNAME and CZDS_PASSWORD (or ZONE_DIR for local zone files)');
  }
  console.log(`run: ${today} -> ${SITE_URL || OUT_DIR}`);

  const { added, zones } = await diffZones({
    stateDir: STATE_DIR,
    zoneDir: env.ZONE_DIR,
    username: env.CZDS_USERNAME,
    password: env.CZDS_PASSWORD,
    tlds: (env.CZDS_TLDS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    sortMem: env.SORT_MEM || '1G',
  });

  const touched = new Map(); // date -> records

  // Today's new domains. A same-day re-run adds to what is already recorded.
  const todays = loadResults(today) || [];
  const known = new Set(todays.map((r) => r.domain));
  let fresh = added.filter((a) => !known.has(a.domain)).map((a) => ({ domain: a.domain, tld: a.tld }));
  if (fresh.length > MAX_PROBES) {
    console.warn(`run: ${fresh.length} new domains exceeds MAX_PROBES=${MAX_PROBES}; dropping ${fresh.length - MAX_PROBES}`);
    fresh = fresh.slice(0, MAX_PROBES);
  }
  console.log(`run: ${fresh.length} new domains to probe`);
  if (fresh.length) {
    await probeInto(fresh, 'probe new');
    touched.set(today, todays.concat(fresh));
  }

  // Sites often go up days after registration: look again at 1, 3 and 7 days.
  for (const days of REPROBE_AFTER_DAYS) {
    const date = shift(today, days);
    const records = loadResults(date);
    if (!records) continue;
    const pending = records.filter((r) => r.state !== 'live' && r.state !== 'parked' && r.checked_at !== today);
    if (!pending.length) continue;
    console.log(`run: re-probing ${pending.length} from ${date}`);
    await probeInto(pending, `reprobe ${date}`);
    touched.set(date, records);
  }

  const index = await loadIndex();
  const byDate = new Map((index.days || []).map((d) => [d.date, d]));
  for (const [date, records] of touched) {
    saveResults(date, records);
    byDate.set(date, await publishDay(date, records));
  }
  if (touched.size) {
    const days = [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
    await put('data/index.json', JSON.stringify({ updated_at: new Date().toISOString(), days }), { contentType: 'application/json' });
  }

  // Everything is published: make today's domain lists the new baseline.
  promote(STATE_DIR);
  if (fs.existsSync(resultsDir)) {
    const cutoff = shift(today, KEEP_RESULT_DAYS);
    for (const f of fs.readdirSync(resultsDir)) {
      if (f.slice(0, 10) < cutoff) fs.rmSync(path.join(resultsDir, f));
    }
  }
  const failed = zones.filter((z) => z.note.startsWith('failed') || z.note.includes('skipped'));
  console.log(`done: ${zones.length} zones, ${failed.length} with problems, ${touched.size} days published`);
  for (const z of failed) console.log(`  ${z.tld}: ${z.note}`);
}

// If a promise never settles, Node drains its event loop and exits 0 without
// finishing. Make that a loud failure instead of a silent "success".
let finished = false;
process.on('exit', (code) => {
  if (code === 0 && !finished) {
    console.error('run: exited before finishing (a pending operation never completed)');
    process.exitCode = 1;
  }
});

main().then(() => { finished = true; }, (err) => {
  console.error(err);
  process.exit(1);
});
