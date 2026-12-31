import { isValidIP, isUsablePublicIP, isValidDomain } from "../common/valid-ip.js";
import {
  rdapDomain,
  rdapIp,
  rdapAutnum,
  isAutnumMissing
} from "../server/rdap.js";

export default async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const raw = req.query.q;
  if (typeof raw !== "string" || !raw.trim()) {
    return res.status(400).json({ error: "No address provided" });
  }

  const query = raw.trim();
  const asnMatch = /^AS(\d+)$/i.exec(query);
  if (asnMatch) {
    try {
      return res.json(await rdapAutnum(Number(asnMatch[1])));
    } catch (error) {
      if (isAutnumMissing(error)) {
        return res.status(404).json({ error: error.message });
      }
      console.error("RDAP ASN lookup failed:", error);
      return res.status(502).json({ error: "RDAP lookup failed" });
    }
  }

  if (isValidIP(query)) {
    if (!isUsablePublicIP(query)) {
      return res.status(400).json({ error: "Not a public IP address" });
    }
    try {
      return res.json(await rdapIp(query));
    } catch (error) {
      console.error("RDAP IP lookup failed:", error);
      const status = /not found/i.test(error.message) ? 404 : 502;
      return res.status(status).json({ error: error.message });
    }
  }

  if (!isValidDomain(query)) {
    return res.status(400).json({ error: "Invalid IP or address" });
  }

  try {
    return res.json(await rdapDomain(query));
  } catch (error) {
    console.error("RDAP domain lookup failed:", error);
    const status = /^No RDAP endpoint for /.test(error.message)
      || /^Domain not found:/.test(error.message) ? 404 : 502;
    return res.status(status).json({ error: error.message });
  }
};
