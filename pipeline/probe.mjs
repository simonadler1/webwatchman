// Probe a domain: does it resolve, does it answer HTTP(S), and is what it
// serves a real page or a parking placeholder?

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Resolver } from 'node:dns/promises';

const MAX_BODY = 64 * 1024;
const MAX_HOPS = 5;
const CONNECT_TIMEOUT_MS = 8000;
const DOMAIN_DEADLINE_MS = 20000;
const ITEM_CEILING_MS = 60000;

const resolver = new Resolver({ timeout: 3000, tries: 2 });
resolver.setServers(['1.1.1.1', '8.8.8.8']);

function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const s = ip.toLowerCase();
  return !(s === '::' || s === '::1' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('::ffff:'));
}

async function resolveHost(host) {
  let addrs = [];
  try {
    addrs = (await resolver.resolve4(host)).map((address) => ({ address, family: 4 }));
  } catch {}
  if (!addrs.length) {
    try {
      addrs = (await resolver.resolve6(host)).map((address) => ({ address, family: 6 }));
    } catch {}
  }
  // New domains sometimes point at private or loopback addresses; never connect to those.
  return addrs.filter((a) => isPublicIp(a.address));
}

// Drop-in for dns.lookup that uses our resolver (no libuv threadpool
// bottleneck) and refuses non-public addresses on every hop.
function guardedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  resolveHost(hostname).then((addrs) => {
    if (!addrs.length) return cb(Object.assign(new Error(`no public address for ${hostname}`), { code: 'ENOTFOUND' }));
    if (options.all) cb(null, addrs);
    else cb(null, addrs[0].address, addrs[0].family);
  }, cb);
}

function get(url, userAgent, deadline) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error('deadline'));
    const mod = url.protocol === 'https:' ? https : http;
    let timer;
    const settle = (fn, v) => { clearTimeout(timer); fn(v); };
    const req = mod.get(url, {
      agent: false,
      lookup: guardedLookup,
      timeout: CONNECT_TIMEOUT_MS,
      headers: { 'user-agent': userAgent, accept: 'text/html,*/*;q=0.5', 'accept-encoding': 'identity' },
    }, (res) => {
      const chunks = [];
      let size = 0;
      const done = () => {
        req.destroy();
        settle(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      };
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return done();
      res.on('data', (c) => { chunks.push(c); size += c.length; if (size >= MAX_BODY) done(); });
      res.on('end', done);
      res.on('error', done);
    });
    req.on('timeout', () => { req.destroy(); settle(reject, new Error('timeout')); });
    req.on('error', (e) => settle(reject, e));
    // Reject directly: destroying a request after its response has started
    // does not reliably emit an event, which would leave this promise hanging.
    timer = setTimeout(() => { req.destroy(); settle(reject, new Error('deadline')); }, remaining);
  });
}

async function fetchPage(start, userAgent, deadline) {
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const res = await get(url, userAgent, deadline);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      const next = new URL(res.headers.location, url);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('redirect to non-http');
      url = next;
      continue;
    }
    return { ...res, url };
  }
  throw new Error('too many redirects');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function extractTitle(html) {
  const m = html.match(/<title[^>]*>([^<]*)/i);
  if (!m) return '';
  return m[1]
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
      if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

// Parking, for-sale and default-server pages. Expect to tune this list as
// registrars change their templates.
const PARKING_HOSTS = /(^|\.)(sedoparking\.com|sedo\.com|bodis\.com|parkingcrew\.net|afternic\.com|dan\.com|hugedomains\.com|above\.com|parklogic\.com|domainmarket\.com|uniregistry\.com|squadhelp\.com|atom\.com|undeveloped\.com|namebright\.com|porkbun\.com|godaddy\.com|namecheap\.com|hostinger\.com|ionos\.com|dynadot\.com|spaceship\.com)$/;
const PARKING_TEXT = /domain (name )?(is|may be) for sale|buy this domain|this domain (is|has been) (parked|registered)|parked (free|domain|page)|domain parking|sedoparking|parkingcrew|bodis\.com|hugedomains|afternic|is available for purchase|make an offer on this domain|website (is )?coming soon|coming soon|under construction|site not (found|published)|future home of|default (web ?)?page|welcome to nginx|apache2 (ubuntu|debian) default page|it works!|index of \/|account suspended|launching soon|just another wordpress site/i;

function isParked(domain, page, title) {
  const host = page.url.hostname.toLowerCase();
  if (host !== domain && !host.endsWith('.' + domain) && PARKING_HOSTS.test(host)) return true;
  if (PARKING_TEXT.test(title)) return true;
  const text = page.body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 40 && !title) return true; // blank placeholder
  return PARKING_TEXT.test(text.slice(0, 2000));
}

/**
 * state: live | parked | error | unreachable | no_dns
 *   live        2xx page that does not look like a placeholder
 *   parked      parking, for-sale, coming-soon or default-server page
 *   error       a server answered, with 4xx/5xx
 *   unreachable resolves, but nothing answered on 443 or 80
 *   no_dns      does not resolve
 */
export async function probeDomain(domain, userAgent) {
  const addrs = await resolveHost(domain);
  if (!addrs.length) return { state: 'no_dns' };
  const ip = addrs[0].address;
  const deadline = Date.now() + DOMAIN_DEADLINE_MS;
  let page;
  try {
    page = await fetchPage(`https://${domain}/`, userAgent, deadline);
  } catch {
    try {
      page = await fetchPage(`http://${domain}/`, userAgent, deadline);
    } catch {
      return { state: 'unreachable', ip };
    }
  }
  const title = extractTitle(page.body);
  const out = {
    state: 'live',
    ip,
    status: page.status,
    https: page.url.protocol === 'https:',
    title,
    server: String(page.headers.server ?? '').slice(0, 60),
  };
  if (page.url.hostname.toLowerCase() !== domain) out.url = page.url.origin;
  if (page.status >= 400) out.state = 'error';
  else if (isParked(domain, page, title)) out.state = 'parked';
  return out;
}

/** Runs fn over items with bounded concurrency; results keep input order. */
export async function pool(items, concurrency, fn, label = 'probe') {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      let timer;
      try {
        // Hard ceiling per item, so one stuck lookup or socket can never stall the run.
        results[i] = await Promise.race([
          fn(items[i]),
          new Promise((_, reject) => { timer = setTimeout(reject, ITEM_CEILING_MS, new Error('stuck')); }),
        ]);
      } catch {
        results[i] = { state: 'unreachable' };
      } finally {
        clearTimeout(timer);
      }
      if (++done % 5000 === 0) console.log(`${label}: ${done}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}
