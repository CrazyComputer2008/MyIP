# MyIP Cloudflare Deployment

Production branch: `cloudflare`
Worker: `myip`
Production domain: `ip.qfj-homelab.net`

## MaxMind GeoLite2 databases in R2

The individual MaxMind IP source and Bulk IP Lookup both use local MaxMind database files stored in a private Cloudflare R2 bucket. They do not call a hosted MaxMind API for each lookup and do not consume a per-IP hosted API query quota.

Create (or reuse) a private R2 bucket named `myip-datasets` in **Cloudflare Dashboard → R2 Object Storage**. The Worker binding is:

- Binding name: `MYIP_DATASETS`
- Bucket name: `myip-datasets`

Keep the bucket private. Do not enable public access or attach a public custom domain.

Upload the two uncompressed binary database files to the bucket root with these exact object names:

- `GeoLite2-City.mmdb`
- `GeoLite2-ASN.mmdb`

Upload the actual `.mmdb` files, not the downloaded `.tar.gz` archives. The City database provides country, city, region and coordinates; the ASN database provides ASN and organization. Obtain and use the files in accordance with the applicable MaxMind/GeoLite2 license and attribution requirements.

The Worker checks both R2 object names when it serves `/api/configs`. The MaxMind source is enabled only when both files exist. Verify:

- `/api/_worker/health` reports `datasets.maxmind.ready: true`.
- `/api/configs` reports `maxmind: true` and `bulkLookupSource: "maxmind"`.

The Worker lazily loads both databases and caches parsed readers per isolate for up to one hour. Replacing an R2 object takes effect after the cache expires in an active isolate; a code redeployment is not required.

**Worker memory consideration:** Cloudflare Workers have a 128 MiB memory limit per isolate. The reader loads the two database files into memory, so use the GeoLite2 City and ASN databases (not larger GeoIP2 commercial databases) and monitor Worker Metrics after the first lookup. Large database files or concurrent runtime overhead can cause resource-limit errors.

## Bulk IP Lookup

Bulk IP Lookup uses the same R2-backed MaxMind City and ASN databases. Each request accepts up to 40 IPs; the frontend splits larger runs into sequential requests. The 40-IP limit is a request-size guard, not a provider API quota. Bulk lookups do not consume IP2Location.io queries.

## Optional individual IP lookup provider secrets

Add these only when you want the corresponding provider to appear as an additional individual IP data source. Add keys under **Workers & Pages → myip → Settings → Variables and Secrets** as Secrets, not plain-text variables:

- `IP2LOCATION_API_KEY` — optional IP2Location.io individual lookup source.
- `IPLOCATE_IO_API_KEY`
- `BIGDATACLOUD_API_KEY`
- `IPAPIIS_API_KEY`
- `IPCHECKING_API_KEY`

Add `IPCHECKING_API_ENDPOINT` as a plain-text variable containing the base URL supplied by your IPCheck.ing account.

MaxMind itself does not need a Worker API key when using the R2-backed GeoLite2 files. Do not commit secret values to Git or expose them in the frontend.

## Tor exit node check

The Advanced Tools page `/tools/torexitcheck` queries the Tor Project TorDNSEL DNS exit list through Cloudflare public DoH. It accepts public IPv4 addresses only and reports a match when the A response is `127.0.0.2`; when listed, the page also shows returned relay fingerprints. The API is `/api/tor-exit-check?ip=1.2.3.4`, edge-cached for one hour, and requires no API key or extra binding. A non-match means only that the address was not listed at query time; it does not rule out VPNs, Tor bridges, or other proxies.

## Domain security audit

The Advanced Tools page `/tools/domainsecurity` uses Cloudflare's public DNS-over-HTTPS JSON resolver to inspect A, AAAA, NS, MX, CAA, DNSKEY, SPF, DMARC, MTA-STS and TLS-RPT records. Users may optionally supply a known DKIM selector to check its TXT record; there is no reliable way to enumerate all provider-specific DKIM selectors automatically. The API is `/api/domain-security?domain=example.com`, requires a same-site Referer, and is edge-cached for one hour. No API key or additional Cloudflare binding is required.

DNSSEC status is inferred from DNSKEY presence and the resolver's AD (Authenticated Data) flag. The result is a configuration aid, not a full domain or mail-server security test.

## IPv4 / IPv6 browser diagnostics

The Advanced Tools page `/tools/ipv6diagnostics` probes `api.ipify.org` and IPv6-only `api6.ipify.org` directly from the visitor's browser. It reports the observed public IP and response time per address family. This deliberately tests the visitor's network path, not the Worker egress. A failed probe can also be caused by local filtering, browser extensions, or a temporary endpoint issue; it is not conclusive proof that IPv6 is unavailable.

## RPKI route-origin check

The Advanced Tools page `RPKI Route Origin Check` is available without an API key. It accepts a public IP address, asks RIPEstat `network-info` for the covering BGP prefix and observed origin ASN(s), then calls `rpki-validation` for each origin. It reports `valid`, `invalid_asn`, `invalid_length`, `unknown`, or `unavailable`. Multi-origin responses are capped at five ASNs to keep Worker subrequests bounded. Successful responses are cached at the Worker edge for one hour.

The optional `RIPESTAT_SOURCE_APP` variable identifies the deployment in RIPEstat requests; it is not a credential and is not required. The Worker defaults to `MyIP` when it is absent. Attribute the data to RIPEstat when displaying or reusing it.

Verify after deployment by opening `/tools/rpki` in the site and checking a public IP such as `1.1.1.1`. The JSON API is `/api/rpki-check?ip=1.1.1.1` and, like other `/api` routes, expects a same-site Referer.

## Current Worker API coverage

Migrated to Workers:

- `/api/configs`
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
- `/api/rpki-check` (RIPEstat BGP prefix + RPKI validation; no API key)
- `/api/domain-security` (DNS records and email-security configuration via public DoH; no API key)
- `/api/tor-exit-check` (TorDNSEL IPv4 exit lookup via public DoH; no API key)
- `/api/_worker/health`

Other APIs remain explicitly unavailable until migrated. Health confirms Worker and R2 dataset readiness; it does not validate provider API credentials or MaxMind licensing.
