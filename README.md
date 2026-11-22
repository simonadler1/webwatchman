# Webwatchman

A daily record of websites coming online. Runs entirely on free tiers.

## How it works

```
GitHub Actions (daily, 07:30 UTC)                    Cloudflare (free plan)
  1. download gTLD zone files from ICANN CZDS
  2. diff against yesterday's domain lists    --->   Worker /ingest  ->  R2
  3. probe each new domain (DNS + one page)          Worker /api     <-  R2
  4. re-probe not-yet-live domains from              static UI (public/)
     1, 3 and 7 days ago
```

- `pipeline/` is plain Node 22 with no dependencies. It shells out to `curl`, `gzip`, `awk`, `sort` and `comm` so a multi-GB zone is streamed, never held in memory.
- `worker/` only streams pre-built files out of R2, which keeps it far inside the free plan's 10 ms CPU limit.
- State (yesterday's domain lists, the last 10 days of probe results) lives in the Actions cache. Nothing derived from zone files is committed to the repo.
- Only live, non-parked sites are published. The full list of new registrations stays in private state.

Each probed domain ends up in one state: `live`, `parked`, `error` (server answered 4xx/5xx), `unreachable`, or `no_dns`.

## Setup

1. **CZDS account.** Register at https://czds.icann.org and request access to the zones you want. Approval is per zone and can take days to weeks. Access expires and has to be renewed per TLD.
2. **Cloudflare.**
   ```sh
   npm install
   npx wrangler r2 bucket create webwatchman
   npx wrangler deploy
   openssl rand -hex 32 | npx wrangler secret put INGEST_TOKEN
   ```
3. **GitHub** (public repo, so Actions minutes are free). Set:
   - secrets `CZDS_USERNAME`, `CZDS_PASSWORD`, `INGEST_TOKEN` (same value as the Worker secret)
   - variable `SITE_URL` (the deployed Worker URL, no trailing slash)
   - optional variable `CZDS_TLDS`, a comma-separated allowlist such as `com,net,org`. Start small.
4. Trigger the `daily` workflow by hand once. The first run for any zone only records a baseline; new domains show up from the second run.

## Run locally

```sh
npm run dev                                   # site on http://localhost:8787
echo 'INGEST_TOKEN=devtoken' > .dev.vars      # once

# against local zone files (<tld>.zone.gz) instead of CZDS:
ZONE_DIR=./zones SITE_URL=http://localhost:8787 INGEST_TOKEN=devtoken npm run pipeline
```

Leave `SITE_URL` unset to write the published files to `./out` instead of uploading. All options are listed at the top of `pipeline/run.mjs`. The same command works from cron on any always-on machine if you would rather not use GitHub Actions.

## Known limits

- **gTLDs only.** Country-code TLDs (about 37% of all domains) do not publish zone files.
- **Up to a day late.** Zone files refresh once per 24 hours, and ICANN allows one download per zone per 24 hours, so a failed run cannot simply be retried.
- **Re-appearing domains look new.** A domain that drops out of the zone (for example on registrar hold) and returns is listed again.
- **Domains registered and deleted within a day are missed.**
- **The parked-page classifier is a keyword list** in `pipeline/probe.mjs` and needs occasional tuning.
- **Free-plan ceilings:** 100k Worker requests/day, 10 GB R2, 100 MB per upload, 6 hours per Actions job, 10 GB Actions cache.
- GitHub disables scheduled workflows after about 60 days without repo activity. Re-enable from the Actions tab.

## Before going public, check

- **CZDS terms on redistribution.** Publishing is limited to probe results for live sites on purpose, but read the zone file access agreement yourself.
- **GitHub's acceptable use policy** for probing third-party hosts from hosted runners. If in doubt, run the pipeline from your own machine.

Plans for the paid tiers: [docs/PAID_PLAN.md](docs/PAID_PLAN.md).
