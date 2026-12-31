# MyIP Cloudflare Deployment

Production branch: `cloudflare`
Worker: `myip`
Production domain: `ip.qfj-homelab.net`

## R2 dataset storage

The Worker reads MaxMind databases from a private R2 bucket. The Wrangler binding is:

- Binding: `MYIP_DATASETS`
- Bucket: `myip-datasets`

Create the bucket in Cloudflare Dashboard under **R2 Object Storage**, with the exact name `myip-datasets`. Keep the bucket private; do not enable public access.

Upload the two uncompressed MaxMind database files to the bucket root, using these exact object names:

- `GeoLite2-City.mmdb`
- `GeoLite2-ASN.mmdb`

The files must be the actual binary `.mmdb` files, not the downloaded `.tar.gz` archives. Obtain GeoLite2 files through a free MaxMind account: https://www.maxmind.com/en/geolite2/signup. In the account portal, download the binary MMDB versions of GeoLite2 City and GeoLite2 ASN, then extract the `.mmdb` files before uploading. Review the current GeoLite EULA and attribution requirements before publishing results.

MaxMind says GeoLite users must keep their data up-to-date and delete databases within 30 days of a new release. This first R2 version uses manual uploads; a scheduled authenticated updater is a separate follow-up task. Do not leave the same database version in place indefinitely.

The Worker caches parsed readers in each isolate for up to one hour. Replacing either R2 object therefore takes effect within at most one hour in an active isolate, without a code redeployment.

After deployment, `/api/_worker/health` reports `maxmindR2.configured`, `maxmindR2.ready`, and the presence and byte size of each object. This check uses R2 object metadata only; the first MaxMind lookup additionally validates that both MMDB files can be parsed.

## Runtime secrets

Add provider credentials in **Workers & Pages → myip → Settings → Variables and Secrets**:

**Secrets**
- `IPLOCATE_IO_API_KEY`
- `BIGDATACLOUD_API_KEY`
- `IPAPIIS_API_KEY`
- `IP2LOCATION_API_KEY`
- `IPCHECKING_API_KEY`

**Plain-text variable**
- `IPCHECKING_API_ENDPOINT` — the base URL supplied by your IPCheck.ing account.

Never commit secret values to Git or expose them in the frontend.

## Current Worker API coverage

Migrated to Workers:

- `/api/configs`
- `/api/iplocate`
- `/api/ipapicom`
- `/api/bigdatacloud`
- `/api/ipapiis`
- `/api/ip2locationio`
- `/api/maxmind` (requires both R2 objects)
- `/api/bulk-lookup` (requires both R2 objects)
- `/api/whois` (RDAP over HTTPS; raw WHOIS TCP port 43 fallback is unavailable in Workers)
- `/api/dnsresolver` (DoH JSON providers only; UDP resolver queries are unavailable in Workers)
- `/api/ipchecking` (requires IPCheck.ing API key and endpoint)
- `/api/ipblocklist` (requires IPCheck.ing API key and endpoint)
- `/api/github-stars`
- `/api/globalping-probes`
- `/api/ooni-blocking`
- `/api/_worker/health`

Other APIs remain explicitly unavailable until migrated. The health endpoint confirms Worker availability; it does not verify the contents of R2 or upstream provider credentials.
