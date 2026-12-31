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

The files must be the actual binary `.mmdb` files, not the downloaded `.tar.gz` archives. Obtain GeoLite2 files through your MaxMind account and comply with MaxMind's license and attribution requirements.

The Worker caches parsed readers in each isolate for up to one hour. Replacing either R2 object therefore takes effect within at most one hour in an active isolate, without a code redeployment.

## Runtime secrets

Add provider keys in **Workers & Pages → myip → Settings → Variables and Secrets** as Secrets, not plain-text variables:

- `IPLOCATE_IO_API_KEY`
- `BIGDATACLOUD_API_KEY`
- `IPAPIIS_API_KEY`
- `IP2LOCATION_API_KEY`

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
- `/api/github-stars`
- `/api/globalping-probes`
- `/api/ooni-blocking`
- `/api/_worker/health`

Other APIs remain explicitly unavailable until migrated. The health endpoint confirms Worker availability; it does not verify the contents of R2 or upstream provider credentials.
