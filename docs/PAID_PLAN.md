# Paid versions: what to build if this takes off

The free version is a daily batch: zone diff and probing on GitHub Actions, files in R2, a Worker that serves them. This document records the two paid designs that were worked out before the free one, and when to move to each.

Numbers marked *(estimate)* were never measured. Cloudflare prices were checked in November 2026; re-check before committing.

## When to upgrade

| Signal | Move to |
|---|---|
| Traffic nears 100k requests/day, or people ask for search across days | Stage 1 |
| "A day late" is the main complaint, or you want a live feed | Stage 2 |
| Country-code TLDs matter (37% of all domains), or late launches on old domains | Stage 3 |
| GitHub objects to the probing, or the 6-hour job limit is hit | Stage 2 (the Container replaces Actions) |

## Stage 1: Workers Paid, same pipeline (~$5/month)

Smallest step. Keep GitHub Actions and the daily batch.

- Workers Paid ($5 flat) lifts the 100k requests/day and 10 ms CPU limits.
- Add D1 for search across days: one row per live site, written by the pipeline through the Worker. 50M row writes/month are included; an index doubles the write count.
- Custom domain (~$1/month), edge caching, rate limiting.
- Keep publishing the daily `ndjson.gz` dumps from R2.

## Stage 2: real-time go-live detection (~$25 to $50/month)

Zone files say what is new; Certificate Transparency (CT) logs say when it goes live. Only new domains are stored, so there is no seed cost.

```
CZDS -> Container (daily diff) -> D1 "new domains" (30 days) --+
                                                              |
CT logs -> LogTailer DOs (~3) -- Bloom filter of new set ------+-> Queue -> Prober -> D1 -> API/UI
                                                                                    |
                                                                R2 archive  <-------+---> Feed DO (live WebSocket)
```

**Zone differ (Container, daily about 07:00 UTC).** Same logic as `pipeline/zones.mjs`: stream gzip, pull NS owner names, external sort, `comm` against yesterday's list in R2. A Container is needed because .com alone is over 4 GB compressed and a Worker isolate has 128 MB. Size it at 4 vCPU and 12 GiB, and stream; never store the raw zone.

**New-domain set (D1).** Only domains from the zone diff, 30-day window, about 7.5M rows at 250k/day *(estimate, based on what SANS ISC reports for the same sources)*.

**LogTailer (Durable Objects).** On an alarm every ~30 s: read each log's checkpoint, fetch new entries, extract SAN hostnames, reduce to the registrable domain (`tldts`), and check against an in-memory Bloom filter of the new set (about 13 MB *(estimate)*). Hits go to the queue; everything else is dropped, so CT filtering costs no database calls.
- Must speak both the Static CT API (tiles) and RFC 6962. Let's Encrypt shut down its RFC 6962 logs in February 2026; some Google logs still use it.
- Refresh the log list daily from Chrome's `log_list.json`. Shards rotate about every six months.

**Prober (Queue consumer).** Port of `pipeline/probe.mjs`: DoH lookup, GET the home page, classify. Not online yet: requeue with backoff (1 h, 6 h, 24 h, 72 h, 7 d). Keep the attempt count in the message so retries cost no database writes. Queue delays cap at 12 hours, so chain hops.

**Storage.** `sites(domain PK, tld, first_seen_at, source, online_at, http_status, title, ip, issuer, parked)`. Write only on state change. Nightly export to R2 as `ndjson.gz`.

**API and UI.** Add `GET /api/sites?date&tld&status&cursor`, `/api/sites/:domain`, `/api/stats`, and a Feed DO with hibernating WebSockets for the live view.

### The three choices that set the bill

| Choice | Naive | Optimized |
|---|---|---|
| Group CT logs into ~3 tailers instead of one per log (DOs bill on awake time) | ~$55 | ~$7 |
| Batch 100 domains per queue message (each message is 3 billed operations) | ~$36 | ~$1 |
| Rotate the D1 database monthly instead of deleting rows (deletes bill as writes) | up to $25 | $0 |

### Monthly estimate

| Item | Monthly | Driver |
|---|---|---|
| Workers Paid base | $5 | flat |
| CT tailers (Durable Objects) | $7 to $55 | awake time |
| Zone differ (Container) | $10 to $25 | 1 to 2 h/day at 4 vCPU, 12 GiB |
| D1 | $0 to $25 | row writes, including indexes |
| Queues | $1 to $36 | messages per probe |
| Prober CPU | $1 to $3 | ~1M probes/day |
| R2 | under $1 | 10 to 25 GB |
| Domain name | ~$1 | |

Assumptions behind it, all *(estimate)*: ~15 active CT logs, ~60M entries/day, 250k new domains/day at ~4 probes each, zone diff done in 1 to 2 hours, low site traffic.

### Build order

1. LogTailer against one static log, printing domains. Measure CPU per entry.
2. All logs, for 48 hours. This pilot costs under $5 and replaces the biggest guess (tailer cost) with a real number. Do it before anything else.
3. Move the zone diff into a Container, new-domain set into D1, Bloom filter into the tailers.
4. Queue and Prober; retire the GitHub Actions workflow.
5. Search API, live feed.
6. Monitoring: log lag, queue depth, zones that failed to download.

### Still missing at this stage

- Country-code TLDs.
- Domains registered long ago that launch a site today.
- Domains registered and deleted inside one day (at least 1% of registrations).
- Anything if CZDS access lapses: CT alone shows nothing in this design.

One cheap addition: have the tailers write each day's CT domains to an R2 file and join it against the zone diff inside the Container. That recovers certificates issued before the domain reached the zone file, with no row writes.

## Stage 3: full coverage with a seen-set (~$50 to $150/month, plus ~$205 once)

Adds ccTLDs and late launchers by remembering every domain ever seen, so CT can detect "new" on its own.

- **SeenShard:** 64 SQLite Durable Objects, sharded by domain hash. `seen(domain PK, first_seen, source)` with one RPC, `filterNew(domains[])`, that inserts unseen domains and returns them. D1 is not an option here because of its 10 GB cap per database.
- Tailers send every registrable domain to the shards (after a local LRU dedupe); only genuinely unseen ones reach the queue. Dedupe before the queue, or queue costs dominate.
- **Seed:** load every existing gTLD domain from day-0 zone files, marked old. About 253M rows (Verisign Q2 2026: 401.6M total minus 148.6M ccTLD). At $1 per million rows beyond the 50M included, that is about $205, once. Skipping the seed is free but gives roughly three months of false positives.
- **ccTLDs:** no zone files, so label first sightings `ct_first_seen` rather than `new` until 90 days of burn-in have passed or RDAP confirms the creation date. Every record carries a confidence tag: `zone_new` (high) or `ct_first_seen` (lower).
- RDAP lookups to attach registration dates.

## Open questions carried over

- **CZDS redistribution terms** have not been read closely. This matters more once bulk dumps and an API exist.
- **Parked-page classifier** needs ongoing tuning as registrars change templates.
- **Upkeep** is roughly 2 to 4 hours/month *(estimate)*: CZDS renewals per TLD, CT log rotation, classifier tuning.
- **Sanity benchmark:** SANS ISC nets about 250k new domains/day from the same two sources. A count far below that points to a bug.
