# MyIP Cloudflare Deployment

Production branch: `cloudflare`
Worker: `myip`
Production domain: `ip.qfj-homelab.net`

## Public hostname policy

This deployment is intended to be reachable only through the custom domain `ip.qfj-homelab.net`. The Wrangler configuration explicitly sets:

- `workers_dev: false` — disables the default Worker `*.workers.dev` route.
- `preview_urls: false` — disables Worker Version URLs and `workers.dev` Preview URLs.

Keep these settings in `wrangler.jsonc`; a Dashboard-only change to disable `workers.dev` can be reverted by a later Wrangler deployment if the config does not also say `workers_dev: false`. The custom domain is managed separately and remains enabled.


## MaxMind GeoLite2 databases in R2

The individual MaxMind IP source and Bulk IP Lookup both use local MaxMind database files stored in a private Cloudflare R2 bucket. They do not call a hosted MaxMind API for each lookup and do not consume a per-IP hosted API query quota.

Create (or reuse) a private R2 bucket named `myip-datasets` in **Cloudflare Dashboard → R2 Object Storage**. The Worker binding is:

- Binding name: `MYIP_DATASETS`
- Bucket name: `myip-datasets`

Keep the bucket private. Do not enable public access or attach a public custom domain.

Upload the uncompressed binary database files to the bucket root with these exact object names:

- `GeoLite2-City.mmdb` — required; provides country, city, region and coordinates.
- `GeoLite2-ASN.mmdb` — required; provides ASN and organization.
- `GeoLite2-Country.mmdb` — optional standalone country database, used as a fallback when the City record has no country.

Upload the actual `.mmdb` files, not the downloaded `.tar.gz` archives. The automatic updater maintains all three objects.

The Worker requires City and ASN for the MaxMind source to be enabled. Country is reported separately by the health endpoint and remains optional so the existing MaxMind source continues to operate before the first Country upload. Verify:

- `/api/_worker/health` reports `datasets.maxmind.ready: true`.
- `/api/configs` reports `maxmind: true` and `bulkLookupSource: "maxmind"`.

The Worker lazily loads City and ASN readers and caches them per isolate for up to one hour. The standalone Country database is loaded only when a City lookup has no country record; this keeps its memory cost out of normal lookups. Replacing an R2 object takes effect after the cache expires in an active isolate; a code redeployment is not required.

**Worker memory consideration:** Cloudflare Workers have a 128 MiB memory limit per isolate. The City and ASN readers are loaded into memory; the Country reader is lazy-loaded only when needed. Use GeoLite2 databases (not larger GeoIP2 commercial databases) and monitor Worker Metrics after the first lookups. Large database files or concurrent runtime overhead can cause resource-limit errors.

## IEEE MAC address lookup

The Worker serves `GET /api/macchecker?mac=` using the five IEEE registries MA-L, MA-M, MA-S, IAB and CID. The five CSV snapshots are stored in the existing private `MYIP_DATASETS` R2 bucket alongside the MaxMind databases.

**The request path is read-only.** A MAC lookup reads the five existing R2 CSV objects and caches the parsed registry in the Worker isolate for six hours. It does not call `standards-oui.ieee.org`, does not refresh stale files, and does not write to R2. If an R2 snapshot is missing or invalid, the endpoint returns a database-unavailable response; it does not try a live download during the user's request.

The GitHub Actions workflow `Update IP datasets in Cloudflare R2` checks the five official CSV files from `standards-oui.ieee.org` once per day at 08:00 UTC. It downloads all five files on the GitHub-hosted runner, validates every header, assignment width, trailing newline and minimum row count, and builds the combined registry before it modifies R2. Each file is compared by SHA-256 with its R2 object's custom metadata; unchanged CSVs are not uploaded. Changed files overwrite their existing root object keys, so old daily copies do not accumulate. After a successful check the Action writes the small `oui-registry-status.json` marker, which records the check time and which registries changed.

The health endpoint reports `datasets.oui.files`, `datasets.oui.checkedAt`, and `datasets.oui.changedRegistries`. Existing Worker isolates may continue using their in-memory snapshot for up to six hours after an update; new or expired isolates read the latest R2 files. If IEEE is temporarily unavailable or validation fails, the Action fails and the previous R2 snapshot remains available. No separate API key or additional R2 bucket is required. The first population of the five R2 files must be done by manually running the GitHub Actions workflow once.

The endpoint preserves the Node implementation's response fields, longest-prefix matching, country extraction, multicast/local/randomized-address flags, and `found: false` behavior for unassigned addresses.

## Automatic IP dataset updates (MaxMind + IEEE MAC)

MaxMind data is stored in the existing private R2 bucket `myip-datasets` under the same object keys used by the Worker:

- `GeoLite2-City.mmdb`
- `GeoLite2-Country.mmdb`
- `GeoLite2-ASN.mmdb`

### City source

The City database is downloaded from the `wp-statistics/GeoLite2-City` GitHub repository, pinned to the latest `master` commit at update time:

`https://github.com/wp-statistics/GeoLite2-City`

The updater downloads the repository's `GeoLite2-City.mmdb.gz`, decompresses it on a GitHub-hosted runner, validates the MaxMind database type and build epoch, and uploads the uncompressed `.mmdb` to R2. It does not download or decompress the 25+ MB archive inside the Worker.

The upstream City mirror updates on Tuesday and Friday at 06:00 UTC. The workflow checks daily at 08:00 UTC, so it detects both City mirror releases without waiting for the next scheduled weekday. The workflow is also manually runnable from GitHub Actions.

### Country source

The standalone Country database is downloaded from MaxMind's official `GeoLite2-Country` endpoint using the same `MAXMIND_LICENSE_KEY` secret. It is independently checked with a `HEAD` request and its `Last-Modified` header; if there is no newer build than the R2 object's recorded build epoch, no archive is downloaded. New archives are extracted on the GitHub runner, validated as `GeoLite2-Country`, SHA-256 checked, and uploaded as `GeoLite2-Country.mmdb` only when the content changes.

The Worker uses this database only as a fallback when a City record has no country. The Country reader is loaded lazily, not at every normal lookup.

### ASN source

ASN is downloaded from MaxMind's official GeoLite2-ASN endpoint. The GitHub Actions secret `MAXMIND_LICENSE_KEY` is required; the workflow checks for it before doing any work and fails clearly if it is missing. Keep the license key only in GitHub Actions Secrets, never in source code, Worker Variables, or a committed file.

Before downloading, the updater sends a MaxMind `HEAD` request and compares the returned `Last-Modified` time with the build epoch recorded on the current R2 object. If MaxMind has not published a newer database, the download is skipped. If a newer version is available, the archive is downloaded, extracted and validated; its SHA-256 is compared with the current R2 metadata, and the R2 object is replaced only if the content changed. MaxMind states that update-check requests do not count toward the GeoLite daily download limit. The workflow checks daily at 08:00 UTC to match MaxMind's daily GeoLite ASN release cadence. The Country edition is released on Tuesday and Friday; the City mirror is also updated Tuesday and Friday. MaxMind's `HEAD` requests do not count toward the daily download limit, and a database archive is downloaded only when a newer build is available. The similarly named `wp-statistics/GeoLite2-ASN` repository is not used because its published README is stale (last updated 2024-07-29).

### One-time GitHub Actions setup

The scheduled workflow must live on the repository's default branch (`main`) because GitHub scheduled workflows run from the default branch. Only the workflow file is added to `main`; the Worker source, updater script, and production deployment remain on `cloudflare`. Cloudflare Workers Builds continues to deploy only the `cloudflare` branch.

In **GitHub → CrazyComputer2008/MyIP → Settings → Secrets and variables → Actions**, create:

Repository variable:

- `CLOUDFLARE_ACCOUNT_ID` — the Cloudflare account ID that owns `myip-datasets`.

Repository secrets:

- `R2_ACCESS_KEY_ID` — the Access Key ID from a Cloudflare R2 S3 API token.
- `R2_SECRET_ACCESS_KEY` — the matching Secret Access Key.

Create the R2 token in **Cloudflare Dashboard → R2 → Manage R2 API Tokens** with **Object Read & Write** permission scoped to the `myip-datasets` bucket only. These are S3 API credentials, not the regular Cloudflare API Token used for Radar/KV.

Required repository secret:

- `MAXMIND_LICENSE_KEY` — used only by the GitHub Actions updater to check and download the official GeoLite2-ASN database. Do not add the key to the Worker runtime.

The updater runs on GitHub-hosted runners, so gzip decompression and database validation do not consume Worker CPU time. It writes only the validated database objects to R2. Existing Worker readers keep serving their cached database for up to one hour, then load the newly uploaded object on the next lookup. R2 object metadata records the source commit (City), MaxMind build epoch, and SHA-256; `/api/_worker/health` exposes this metadata under `datasets.maxmind.city`, `datasets.maxmind.country`, and `datasets.maxmind.asn`. The `countryFallbackReady` flag indicates whether the optional Country object is present.

### R2 free-tier impact

This uses the existing `myip-datasets` bucket and overwrites the existing City, Country, and ASN object keys; it does not create dated database copies. The additional Country database consumes only its own MMDB file size in storage. R2 Standard currently includes 10 GB-month of storage, 1 million Class A operations and 10 million Class B operations per month, with no egress charge. The free allocation does not apply to Infrequent Access storage.

The daily updater performs three MaxMind and five IEEE R2 metadata checks (S3 `HeadObject`, Class B) per run, or about 240 Class B operations per 30-day month. It uploads the three MaxMind database files and five IEEE CSV files with `PutObject` (Class A) only when validated data changes. The tiny `oui-registry-status.json` marker is written once per successful daily IEEE check (about 30 Class A writes/month). These counts are negligible compared with the monthly free allowances, excluding normal application health/configuration checks. It does not list the bucket or copy objects, and it does not write an archive to R2. City's source-commit check also skips its download when the upstream repository has not changed. Keep this bucket on Standard storage and avoid storing unrelated large backups in it; R2's 10 GB free storage allowance is shared at the account level across buckets. The script cannot see usage in your other buckets, so confirm total account storage in the R2 Dashboard.

### License and attribution

The `wp-statistics/GeoLite2-City` repository identifies the included data as MaxMind GeoLite2 data, under the GeoLite End User License Agreement incorporating CC BY-SA 4.0. Preserve the MaxMind attribution and comply with the GeoLite EULA and CC BY-SA 4.0 terms when redistributing or using the database.

## Bulk IP Lookup

Bulk IP Lookup uses the same R2-backed MaxMind City and ASN databases, with the optional Country database as a fallback when a City record has no country. Each request accepts up to 40 IPs; the frontend splits larger runs into sequential requests. The 40-IP limit is a request-size guard, not a provider API quota. Bulk lookups do not consume IP2Location.io queries.

## Worker runtime variables and secrets

Workers Builds variables and secrets are available only to the CI build/deploy commands; they are not copied into the deployed Worker runtime by this repository. The deployment uses Wrangler directly and does not include a Build-to-Runtime credential bridge script.

Configure application credentials separately under **Cloudflare Dashboard → Workers & Pages → myip → Settings → Variables and Secrets**. Store API keys and tokens as Runtime Secrets; use plain-text Runtime Variables only for non-sensitive values such as account IDs, namespace IDs and API endpoints.

Some values have separate build-time and runtime roles:

- `NODE_VERSION` — Build configuration only.
- `VITE_SITE_URL` — keep in Build configuration because Vite embeds it into the generated frontend, and in `wrangler.jsonc` for runtime use.
- `CLOUDFLARE_ACCOUNT_ID` — keep in Build configuration when Wrangler uses it to select the deployment account. Add a separate Runtime Variable only when the report-sharing feature needs it.

The Workers Builds deployment API token is separate from application API credentials and must remain configured in the Build settings.

## Optional individual IP lookup provider secrets

Add these only when you want the corresponding provider to appear as an additional individual IP data source. Add keys under **Workers & Pages → myip → Settings → Variables and Secrets** as Secrets, not plain-text variables:

- `IP2LOCATION_API_KEY` — optional IP2Location.io individual lookup source.
- `IPLOCATE_IO_API_KEY`
- `BIGDATACLOUD_API_KEY`
- `IPAPIIS_API_KEY`
- `IPCHECKING_API_KEY`

Add `IPCHECKING_API_ENDPOINT` as a plain-text variable containing the base URL supplied by your IPCheck.ing account.

MaxMind itself does not need a Worker API key when using the R2-backed GeoLite2 files. Do not commit secret values to Git or expose them in the frontend.

## Optional API keys and original MyIP features

All provider credentials are read only by the Worker. `/api/configs` returns boolean capability flags; it never returns a token value. The endpoint is cached for one hour, so allow up to one hour for a changed flag to appear at the edge.

### IP geolocation providers

- `IPLOCATE_IO_API_KEY` — existing IPLocate.io source retained for deployments that use it.
- `IPINFO_API_KEY` — IPinfo.io source added to the original IP-source picker. Legacy `IPINFO_API_TOKEN` remains a fallback. Multiple tokens may be comma-separated and are rotated per request. Without a token the API can still make an unkeyed lookup, but the picker keeps IPinfo disabled.
- `IPAPIIS_API_KEY` — IPAPI.is.
- `IP2LOCATION_API_KEY` — IP2Location.io.
- `BIGDATACLOUD_API_KEY` — BigDataCloud.

The IPAPI.is, IP2Location.io, BigDataCloud, and IPLocate.io sources remain separate from MaxMind. Existing numeric IP-source IDs are preserved; IPinfo is appended as a new source.

### Google Static Maps

Set `GOOGLE_MAP_API_KEY` to enable the map button in IP detail cards. Multiple comma-separated keys are supported and rotated per request. Enable Google Maps Static API and billing for the Google Cloud project. The key is used only in the Worker proxy; it is not returned to the browser. Without it, `/api/configs` returns `map: false` and the map button stays hidden.

### Cloudflare Radar and ASN tools

Set `CLOUDFLARE_API_KEY` (legacy alias `CLOUDFLARE_API` is also accepted) to enable:

- ASN Info panel via `/api/cfradar?view=asn`.
- ASN Profile via `/api/asn-profile`.
- BGP prefixes and country footprint via `/api/cfradar?view=bgp-prefixes`.
- Country online-activity heatmap via `/api/cfradar?view=country-traffic`.
- Earth Online outage / anomaly / BGP-hijack feed via `/api/cfradar?view=outages`.

Create a Cloudflare API Token with **Account → Radar → Read** permission. The `cloudFlare` flag is enabled only when the token is present. The Worker queries Radar directly and applies per-view edge cache lifetimes; Radar responses never expose the token.

The original ASN Profile composition is partially degraded in this Worker deployment when the Node-only CAIDA/PeeringDB filesystem snapshots are not available. Radar summaries, BGP prefixes, country shares (using the existing MaxMind R2 City database), RDAP registration, ASRank, and RIPEstat neighbour data are queried by the Worker. PeeringDB and IPCheck.ing reputation sections remain omitted until their original local/private data dependencies are migrated. ASN Connectivity is served from RIPEstat's observed ASN-neighbour data in this Worker; it is not the same multi-hop CAIDA snapshot topology used by the Node deployment. To stay within Workers Free subrequest limits, the displayed name-enriched neighbour list is capped at 24 entries; RIPEstat's overall left/right/uncertain counts are retained. ASN History name enrichment is capped at 30 ASNs; every history row and its visibility score is retained, while rows beyond that enrichment cap simply show no organization name.

### Shareable diagnostic reports

Report sharing is enabled only when all three variables are present:

- `CLOUDFLARE_API_KEY` (or legacy `CLOUDFLARE_API`)
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_KV_NAMESPACE_ID` — the hexadecimal namespace ID, not the namespace name.

Create a Workers KV namespace, then grant the same Cloudflare API Token **Workers KV Storage → Edit** in addition to Radar Read. The Worker uses the Cloudflare KV REST API; no extra Wrangler KV binding is needed. With any variable missing, `reportSharing: false`, POST/GET report endpoints answer 503, and the share-link UI remains hidden. Reports are schema-validated, use 22-character random IDs, and expire according to the selected TTL. Read/write responses are not edge-cached. The report endpoints do not have a dedicated rate limiter; use an account-level or Cloudflare edge rate limit before exposing sharing widely.

### RIPEstat source identifier

`RIPESTAT_SOURCE_APP` is not a secret and does not need registration. It is sent as the `sourceapp` parameter on RIPEstat calls. This deployment sets it to `myip-ip.qfj-homelab.net` in `wrangler.jsonc`; ASN History and ASN Connectivity still work without it.

## Current Worker API coverage

Migrated to Workers:

- `/api/configs`
- `/api/ipinfo` (IPinfo.io; `IPINFO_API_KEY` or legacy `IPINFO_API_TOKEN`)
- `/api/iplocate`
- `/api/ipapicom`
- `/api/bigdatacloud`
- `/api/ipapiis`
- `/api/ip2locationio` (optional IP2Location.io source; requires `IP2LOCATION_API_KEY`)
- `/api/maxmind` (requires both R2 objects)
- `/api/bulk-lookup` (uses the same R2-backed MaxMind databases)
- `/api/whois` (RDAP over HTTPS; raw WHOIS TCP port 43 fallback is unavailable in Workers)
- `/api/dnsresolver` (DoH JSON providers only; UDP resolver queries are unavailable in Workers)
- `/api/ipchecking` (requires IPCheck.ing API key and endpoint)
- `/api/ipblocklist` (requires IPCheck.ing API key and endpoint)
- `/api/github-stars`
- `/api/globalping-probes`
- `/api/ooni-blocking`
- `/api/map` (Google Static Maps; `GOOGLE_MAP_API_KEY`)
- `/api/cfradar` (Cloudflare Radar; `CLOUDFLARE_API_KEY`)
- `/api/asn-profile` (Radar + RDAP + ASRank + RIPEstat; see partial-source note above)
- `/api/asn-history` (RIPEstat routing history)
- `/api/asn-connectivity` (RIPEstat ASN neighbours in this Worker deployment)
- `/api/report` and `/api/report/:id` (Cloudflare KV; requires Cloudflare token, Account ID and KV Namespace ID)
- `/api/_worker/health`

Other APIs remain explicitly unavailable until migrated. Health confirms Worker and R2 dataset readiness; it does not validate provider API credentials or MaxMind licensing.


## Service Status in Cloudflare Workers

The Service Status page uses the existing private `MYIP_DATASETS` R2 bucket and the shared snapshot object `service-status/snapshot.json`. R2 stores the last-known-good status and provider details, so a temporary upstream failure does not erase a previously retrieved result.

The page requests a live refresh when it opens, every five minutes while the tool remains active, when a kept-alive page is shown again after five minutes, and when the user presses **Refresh**. The browser-side timer pauses when the user navigates away. A refresh is split into sequential Worker requests so each invocation stays within the Workers Free per-invocation subrequest limits:

- Each invocation refreshes at most five providers.
- Each provider uses at most three upstream calls (summary, incidents, and incident.io structure).
- At most two providers are processed concurrently, so no more than six outgoing connections are waiting for response headers.
- The current list contains 40 providers and is refreshed in eight Worker invocations. Each invocation uses at most 15 direct upstream calls, below the Free plan's 50 external subrequest limit.

A global R2 coordination object, `service-status/refresh-lock.json`, provides a conditional-write lease. The first visitor acquires the lease and walks the eight batches in order; other visitors receive the shared R2 snapshot instead of repeating the same upstream calls. The lease is renewed after each completed batch, expires if a visitor disappears mid-refresh, and applies a one-minute global cooldown after a complete refresh. Failed batches release the lease with a short retry delay. Snapshot writes remain ETag-conditional so updates from separate provider-detail requests cannot overwrite newer data.

Provider details use per-provider coordination objects under `service-status/detail-locks/`. A provider's component and incident data is already saved during the full overview refresh; expanding a recently checked card reuses that R2 data without another upstream request. When its provider-level check is older than one minute, only one visitor refreshes that provider's detail, writes the result back to the shared snapshot, and applies a one-minute per-provider cooldown. Other visitors reuse the latest stored detail.

There is no Cron Trigger for Service Status. Upstream checks run on demand when the tool is opened or refreshed, and concurrent visitors share the same refresh and R2 cache. No new bucket, binding, API key, or paid service is required.
