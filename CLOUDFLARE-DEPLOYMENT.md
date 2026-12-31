# MyIP Cloudflare Deployment

Production branch: `cloudflare`
Worker: `myip`
Production domain: `ip.qfj-homelab.net`

## Bulk IP Lookup provider

Bulk IP Lookup uses IP2Location.io's hosted IP Geolocation API. It does not download or store MaxMind or other geolocation database files, and it does not require an R2 bucket.

Create a free IP2Location.io account and obtain an API key:
https://www.ip2location.io/sign-up

The IP2Location.io Free plan currently includes 50,000 IP Geolocation API queries per month, basic geolocation fields, daily database updates, and requires attribution. Each IP queried by Bulk IP Lookup consumes one API query. The app displays a provider attribution link beside the Bulk Lookup source note. The Free plan does not support the `lang` parameter, so Worker requests omit it.

This API integration is a separate hosted-service data path, not a way to bypass geographic, export-control, or provider restrictions. Before enabling it from a restricted region or using it for bulk geolocation of U.S. devices, confirm that the provider permits the access and that your use complies with applicable requirements. Do not use a proxy, mirror, or alternate egress location to evade a restriction.

Add the following as a Secret under **Workers & Pages → myip → Settings → Variables and Secrets**:

- `IP2LOCATION_API_KEY`

Do not add the key as a plain-text variable, commit it to Git, or share it in chat. The same key also enables the individual IP2Location.io source in the MyIP IP lookup panel.

The Worker queries up to 40 IPs per request, with five concurrent upstream calls. The frontend automatically splits larger runs into sequential 40-IP requests. This stays below the Cloudflare Workers Free plan's 50 subrequest limit and six simultaneous outgoing connection limit. A bulk run of 2,000 new IPs therefore consumes 2,000 IP2Location.io queries.

## Other provider settings

Add any additional provider keys you use as Secrets:

- `IPLOCATE_IO_API_KEY`
- `BIGDATACLOUD_API_KEY`
- `IPAPIIS_API_KEY`
- `IPCHECKING_API_KEY`

Add `IPCHECKING_API_ENDPOINT` as a plain-text variable containing the base URL supplied by your IPCheck.ing account.

Never commit secret values to Git or expose them in the frontend.

## Current Worker API coverage

Migrated to Workers:

- `/api/configs`
- `/api/iplocate`
- `/api/ipapicom`
- `/api/bigdatacloud`
- `/api/ipapiis`
- `/api/ip2locationio`
- `/api/bulk-lookup` (IP2Location.io hosted API; requires `IP2LOCATION_API_KEY`)
- `/api/whois` (RDAP over HTTPS; raw WHOIS TCP port 43 fallback is unavailable in Workers)
- `/api/dnsresolver` (DoH JSON providers only; UDP resolver queries are unavailable in Workers)
- `/api/ipchecking` (requires IPCheck.ing API key and endpoint)
- `/api/ipblocklist` (requires IPCheck.ing API key and endpoint)
- `/api/github-stars`
- `/api/globalping-probes`
- `/api/ooni-blocking`
- `/api/_worker/health`

Other APIs remain explicitly unavailable until migrated. Health reports whether the IP2Location.io key is configured; it does not consume an API query or verify the key's quota.
