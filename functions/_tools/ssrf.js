// SSRF protection for server-side fetching (fetch_page, web_search).
//
// Rules enforced on the initial URL AND on every redirect hop:
//   - http: / https: only; no embedded credentials.
//   - Ports 80/443 only (or the scheme default): no port-scanning
//     arbitrary services on public hosts.
//   - Hostname must be a public FQDN or a public IP literal.
//     Blocked: localhost and *.localhost, *.local / *.internal /
//     *.lan / *.home / *.corp / *.intranet, single-label hostnames
//     (intranet names), cloud metadata names, and every private /
//     loopback / link-local / CGNAT / multicast / reserved /
//     documentation IPv4 and IPv6 range, including IPv4-mapped IPv6.
//     The URL parser normalises exotic IPv4 spellings (decimal, hex,
//     octal, 127.1) to dotted-quad before we see them, so range
//     checks on the normalised form cover those encodings too.
//
// Residual risk (documented, not hidden): DNS rebinding — a public
// hostname whose DNS answer is a private address — cannot be checked
// from a Cloudflare Worker (no resolver API; fetch resolves itself).
// Cloudflare's fetch additionally refuses to connect to private /
// loopback addresses at the platform level, which is the backstop.
// If this code ever runs outside Workers, add resolve-then-pin.

import { ToolError } from "./errors.js";

function blocked(message) {
  return new ToolError(400, "ssrf_blocked", message);
}

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".invalid",
  ".test",
  ".example",
  ".onion",
];

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
]);

// IPv4 ranges that must never be fetched, as [network, prefixBits].
const BLOCKED_V4 = [
  ["0.0.0.0", 8], // "this host" / unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT shared address space
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. 169.254.169.254 metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF special registry
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.31.196.0", 24], // AS112
  ["192.52.193.0", 24], // AMT
  ["192.88.99.0", 24], // 6to4 relay (deprecated)
  ["192.168.0.0", 16], // private
  ["192.175.48.0", 24], // direct delegation AS112
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. 255.255.255.255
];

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n >>> 0;
}

export function isBlockedIpv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // unparseable literal: fail closed
  return BLOCKED_V4.some(([network, bits]) => {
    const base = ipv4ToInt(network);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (base & mask);
  });
}

// Expand an IPv6 literal (without brackets) to 8 hextets, or null.
function parseIpv6(ip) {
  let addr = ip.toLowerCase();
  // Embedded dotted-quad tail, e.g. ::ffff:127.0.0.1 (the URL parser
  // usually rewrites this to hex hextets, but handle both).
  const v4Tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const v4 = ipv4ToInt(v4Tail[1]);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, v4Tail.index)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const missing = 8 - left.length - right.length;
  const hextets = [...left, ...Array(missing).fill("0"), ...right];
  const nums = hextets.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

export function isBlockedIpv6(ip) {
  const h = parseIpv6(ip);
  if (!h) return true; // fail closed
  const [a, b, c, d, e, f, g, i] = h;
  if (h.every((x) => x === 0)) return true; // :: unspecified
  if (h.slice(0, 7).every((x) => x === 0) && i === 1) return true; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) {
    return isBlockedIpv4(`${g >> 8}.${g & 0xff}.${i >> 8}.${i & 0xff}`);
  }
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((a & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // 100::/64 discard
  if (a === 0x2001 && b === 0x0db8) return true; // 2001:db8::/32 documentation
  if (a === 0x2001 && b === 0x0002) return true; // 2001:2::/48 benchmarking
  if (a === 0x2001 && (b & 0xfff0) === 0x0010) return true; // ORCHID
  if (a === 0x0064 && b === 0xff9b) return true; // NAT64 well-known prefix
  if ((a & 0xe000) !== 0x2000) return true; // only global unicast 2000::/3
  return false;
}

export function isBlockedHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (host.startsWith("[") && host.endsWith("]")) {
    return isBlockedIpv6(host.slice(1, -1));
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isBlockedIpv4(host);
  if (!host.includes(".")) return true; // single-label intranet name
  if (/[^a-z0-9.\-]/.test(host)) return true; // underscores etc.: not a public FQDN
  if (host.split(".").some((label) => !label || label.startsWith("-") || label.endsWith("-"))) {
    return true;
  }
  return false;
}

// Validate a URL for server-side fetching. Returns the parsed URL.
// Throws ToolError(ssrf_blocked | invalid_args).
export function assertPublicHttpUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new ToolError(400, "invalid_args", "url must be a valid absolute URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw blocked("Only http and https URLs can be fetched.");
  }
  if (url.username || url.password) {
    throw blocked("URLs with embedded credentials cannot be fetched.");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw blocked("Only ports 80 and 443 can be fetched.");
  }
  if (isBlockedHostname(url.hostname)) {
    throw blocked("That host is not a public address and cannot be fetched.");
  }
  return url;
}
