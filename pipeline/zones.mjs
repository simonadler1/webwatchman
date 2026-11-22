// Zone files -> sorted domain lists -> "what was added since last run".
// Heavy lifting is streamed through curl/gzip/awk/sort so a multi-GB zone
// never has to fit in memory or be stored uncompressed in full.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const AUTH_URL = 'https://account-api.icann.org/api/authenticate';
const LINKS_URL = 'https://czds-api.icann.org/czds/downloads/links';

function sh(script, env) {
  return new Promise((resolve, reject) => {
    const p = spawn('bash', ['-c', 'set -euo pipefail\n' + script], {
      env: { ...process.env, LC_ALL: 'C', ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(`shell exited with ${code}`)),
    );
  });
}

// Owner names of NS records are the delegated (registered) domains.
const EXTRACT = `
awk -v tld="$TLD" '
  tolower($4) == "ns" {
    n = tolower($1); sub(/\\.$/, "", n)
    if (n != tld && n != "") print n
  }' | sort -u -S "$SORT_MEM" -T "$TMP" > "$NEW"
wc -l < "$NEW"
`;

async function czdsSources({ username, password, only }) {
  const res = await fetch(AUTH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`CZDS authentication failed: HTTP ${res.status}`);
  const { accessToken } = await res.json();
  const linksRes = await fetch(LINKS_URL, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
  });
  if (!linksRes.ok) throw new Error(`CZDS zone list failed: HTTP ${linksRes.status}`);
  const links = await linksRes.json();
  return links
    .map((url) => ({ tld: url.split('/').pop().replace(/\.zone$/, '').toLowerCase(), url }))
    .filter((s) => !only || only.has(s.tld))
    .map((s) => ({
      tld: s.tld,
      // Token goes to curl on stdin so it never appears in a process listing.
      fetch: 'curl -fsSL --retry 3 --retry-delay 15 -H @- "$URL" <<<"Authorization: Bearer $TOKEN" | gzip -dc',
      env: { URL: s.url, TOKEN: accessToken },
    }));
}

// Local zone files (<tld>.zone.gz or <tld>.txt.gz) for testing, or for
// running against zones obtained some other way.
function localSources(dir, only) {
  return fs
    .readdirSync(dir)
    .map((f) => ({ f, m: f.match(/^(.+)\.(zone|txt)\.gz$/) }))
    .filter((x) => x.m && (!only || only.has(x.m[1])))
    .map((x) => ({
      tld: x.m[1].toLowerCase(),
      fetch: 'gzip -dc "$SRC"',
      env: { SRC: path.join(dir, x.f) },
    }));
}

/**
 * Returns { added: [{domain, tld}], zones: [{tld, count, added, note}] }.
 * New lists are written next to the old ones as *.next; call promote() once
 * the run has succeeded so a failed run can be repeated without losing a day.
 */
export async function diffZones({ stateDir, zoneDir, username, password, tlds, sortMem }) {
  const dir = path.join(stateDir, 'zones');
  const tmp = path.join(stateDir, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  const only = tlds?.length ? new Set(tlds) : null;
  const sources = zoneDir
    ? localSources(zoneDir, only)
    : await czdsSources({ username, password, only });
  console.log(`zones: ${sources.length} to process`);

  const added = [];
  const zones = [];
  for (const src of sources) {
    const { tld } = src;
    const old = path.join(dir, `${tld}.txt.gz`);
    const oldCountFile = path.join(dir, `${tld}.count`);
    const fresh = path.join(tmp, `${tld}.txt`);
    const addedFile = path.join(tmp, `${tld}.added`);
    const env = { ...src.env, TLD: tld, SORT_MEM: sortMem, TMP: tmp, NEW: fresh, OLD: old, ADDED: addedFile };
    try {
      const count = Number(await sh(`${src.fetch} | ${EXTRACT}`, env));
      const hadOld = fs.existsSync(old);
      const oldCount = hadOld && fs.existsSync(oldCountFile) ? Number(fs.readFileSync(oldCountFile, 'utf8')) : 0;

      let note = '';
      let n = 0;
      if (count === 0) {
        note = 'empty zone, skipped';
      } else if (hadOld && oldCount > 0 && count < oldCount / 2) {
        // A zone that halves overnight is a truncated download, not reality.
        note = `shrank ${oldCount} -> ${count}, skipped`;
      } else {
        if (hadOld) {
          await sh('comm -13 <(gzip -dc "$OLD") "$NEW" > "$ADDED"', env);
          for (const domain of fs.readFileSync(addedFile, 'utf8').split('\n')) {
            if (domain) { added.push({ domain, tld }); n++; }
          }
        } else {
          note = 'baseline (first run for this zone)';
        }
        await sh('gzip -c "$NEW" > "$OLD.next"', env);
        fs.writeFileSync(`${oldCountFile}.next`, String(count));
      }
      zones.push({ tld, count, added: n, note });
      console.log(`zones: ${tld} ${count} domains, ${n} new${note ? ` (${note})` : ''}`);
    } catch (err) {
      // One zone failing (expired approval, 24h download limit) must not sink the rest.
      zones.push({ tld, count: 0, added: 0, note: `failed: ${err.message}` });
      console.error(`zones: ${tld} failed: ${err.message}`);
    } finally {
      fs.rmSync(fresh, { force: true });
      fs.rmSync(addedFile, { force: true });
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (sources.length && zones.every((z) => z.note.startsWith('failed'))) {
    throw new Error('every zone failed');
  }
  return { added, zones };
}

export function promote(stateDir) {
  const dir = path.join(stateDir, 'zones');
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.next')) fs.renameSync(path.join(dir, f), path.join(dir, f.slice(0, -5)));
  }
}
