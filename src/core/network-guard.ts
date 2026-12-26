import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

/**
 * Outbound-network guard shared by web_fetch, http_request, port_check and
 * the optional browser tools.
 *
 * Three separate problems are handled here:
 *  1. literal IPv4/IPv6 addresses in non-public ranges (URL.hostname keeps
 *     brackets for IPv6, which defeated the old net.isIPv6() checks);
 *  2. hostnames that resolve to non-public addresses;
 *  3. DNS rebinding between validation and connect — the socket connects to
 *     the exact address that was validated, while Host/SNI stay unchanged.
 * Redirects are followed manually and every hop is validated again.
 */

export type LookupAddress = { address: string; family: number };
export type HostResolver = (hostname: string) => Promise<LookupAddress[]>;

export class UnsafeNetworkTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeNetworkTargetError';
  }
}

export class SafeHttpError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SafeHttpError';
    this.status = status;
  }
}

function ipv4Octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    values.push(n);
  }
  return values;
}

function ipv4Blocked([a, b, c]: number[]): boolean {
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 0 && c === 2)
    || (a === 192 && b === 88 && c === 99)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224; // multicast + reserved + broadcast
}

function ipv6Words(input: string): number[] | null {
  let s = input.toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (!s || s.includes('%')) return null; // zone identifiers are never public
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const words: number[] = [];
    for (const token of part.split(':')) {
      if (token.includes('.')) {
        const octets = ipv4Octets(token);
        if (!octets) return null;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        words.push(parseInt(token, 16));
      }
    }
    return words;
  };
  if (halves.length === 1) {
    const words = parse(halves[0]);
    return words && words.length === 8 ? words : null;
  }
  const left = parse(halves[0]);
  const right = parse(halves[1]);
  if (!left || !right || left.length + right.length > 7) return null;
  return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
}

function ipv6Blocked(words: number[]): boolean {
  const b = words.flatMap((w) => [w >> 8, w & 0xff]);
  const allZero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (allZero(0, 15) && b[15] <= 1) return true; // :: and ::1
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96).
  if (allZero(0, 10) && ((b[10] === 0xff && b[11] === 0xff) || (b[10] === 0 && b[11] === 0))) {
    return ipv4Blocked([b[12], b[13], b[14], b[15]]);
  }
  // NAT64 well-known prefix 64:ff9b::/96.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && allZero(4, 12)) {
    return ipv4Blocked([b[12], b[13], b[14], b[15]]);
  }
  if ((b[0] & 0xfe) === 0xfc) return true; // unique local fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // deprecated site-local
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x01 && b[1] === 0x00 && allZero(2, 8)) return true; // discard-only 100::/64
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
  // 6to4 2002::/16 embeds IPv4 in bytes 2..5.
  if (b[0] === 0x20 && b[1] === 0x02) return ipv4Blocked([b[2], b[3], b[4], b[5]]);
  // Teredo 2001::/32 can tunnel arbitrary IPv4; no legitimate use here.
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true;
  return false;
}

export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** True when `address` is a valid IP literal in a non-public range. */
export function isBlockedIpLiteral(address: string): boolean {
  const ip = stripIpv6Brackets(address);
  const v4 = ipv4Octets(ip);
  if (v4) return ipv4Blocked(v4);
  const v6 = ipv6Words(ip);
  if (v6) return ipv6Blocked(v6);
  return net.isIP(ip) === 0 ? false : true;
}

export function isBlockedHostname(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname).toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (net.isIP(host)) return isBlockedIpLiteral(host);
  const blocked = ['localhost', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal'];
  return blocked.some((name) => host === name || host.endsWith(`.${name}`))
    || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal');
}

async function defaultResolve(hostname: string): Promise<LookupAddress[]> {
  const rows = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => ({ address: r.address, family: r.family }));
}

/**
 * Validate URL and resolve the hostname to a public address. The returned
 * address is pinned by safeHttpRequest; callers doing their own connect
 * (port_check) must use the same pinned address.
 */
export async function resolvePublicHost(
  hostname: string,
  lookup: HostResolver = defaultResolve,
): Promise<{ host: string; address: string; family: number }> {
  const host = stripIpv6Brackets(hostname).toLowerCase().replace(/\.$/, '');
  if (!host) throw new UnsafeNetworkTargetError('Empty hostname');
  if (isBlockedHostname(host)) throw new UnsafeNetworkTargetError(`Refusing internal/private host ${hostname}`);
  const literal = net.isIP(host);
  if (literal) {
    if (isBlockedIpLiteral(host)) throw new UnsafeNetworkTargetError(`Refusing internal/private host ${hostname}`);
    return { host, address: host, family: literal };
  }
  let rows: LookupAddress[];
  try { rows = await lookup(host); }
  catch (e: any) { throw new SafeHttpError(`DNS lookup failed for ${host}: ${e?.code || e?.message || e}`); }
  if (!rows.length) throw new SafeHttpError(`DNS lookup returned no addresses for ${host}`);
  for (const row of rows) {
    if (isBlockedIpLiteral(row.address)) throw new UnsafeNetworkTargetError(`Refusing ${host}: it resolves to non-public address ${row.address}`);
  }
  return { host, address: rows[0].address, family: rows[0].family };
}

export interface SafeRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  lookup?: HostResolver;
}

export interface SafeResponse {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  truncated: boolean;
  redirects: string[];
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(', ') : value;
}

async function readLimited(stream: Readable, maxBytes: number): Promise<{ body: Buffer; truncated: boolean }> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (truncated: boolean) => {
      if (done) return;
      done = true;
      resolve({ body: Buffer.concat(chunks), truncated });
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = maxBytes - total;
      if (room <= 0) { finish(true); stream.destroy(); return; }
      if (buf.length > room) {
        chunks.push(buf.subarray(0, room)); total += room; finish(true); stream.destroy();
      } else {
        chunks.push(buf); total += buf.length;
      }
    });
    stream.once('end', () => finish(false));
    stream.once('error', (error) => { if (!done) { done = true; reject(error); } });
  });
}

function decodedStream(response: http.IncomingMessage): Readable {
  const encoding = String(response.headers['content-encoding'] || '').trim().toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return response.pipe(zlib.createInflate());
  if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
  return response;
}

async function singleRequest(url: URL, options: SafeRequestOptions, pinned: { address: string; family: number }): Promise<{
  status: number; statusText: string; headers: http.IncomingHttpHeaders; body: Buffer; truncated: boolean;
}> {
  const maxBytes = Math.max(1, Math.min(options.maxBytes ?? 512 * 1024, 8 * 1024 * 1024));
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers || {})) {
    const key = k.toLowerCase();
    if (key === 'host' || key === 'connection' || key === 'content-length' || key === 'transfer-encoding' || key.startsWith('proxy-')) continue;
    headers[k] = String(v);
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) headers['Accept-Encoding'] = 'identity';
  const body = options.body;
  if (body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(body));
  const hostHeader = /:(80|443)$/.test(url.host) && ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) ? url.hostname : url.host;
  headers.Host = hostHeader;
  const isHttps = url.protocol === 'https:';
  const requestOptions: https.RequestOptions = {
    hostname: pinned.address,
    family: pinned.family,
    port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
    path: `${url.pathname || '/'}${url.search}`,
    method: options.method || 'GET',
    headers,
    agent: false,
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
  };
  if (isHttps) {
    if (net.isIP(stripIpv6Brackets(url.hostname)) === 0) requestOptions.servername = stripIpv6Brackets(url.hostname);
    requestOptions.checkServerIdentity = (_host, cert) => tls.checkServerIdentity(stripIpv6Brackets(url.hostname), cert);
  }
  return await new Promise((resolve, reject) => {
    const client = isHttps ? https : http;
    const req = client.request(requestOptions, (res) => {
      const status = res.statusCode || 0;
      // Redirect bodies are irrelevant; keep the socket healthy for reuse but
      // close it after this one response (agent:false).
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        resolve({ status, statusText: res.statusMessage || '', headers: res.headers, body: Buffer.alloc(0), truncated: false });
        return;
      }
      readLimited(decodedStream(res), maxBytes).then(({ body: data, truncated }) => {
        res.destroy();
        resolve({ status, statusText: res.statusMessage || '', headers: res.headers, body: data, truncated });
      }).catch((error) => { res.destroy(); reject(error); });
    });
    req.once('error', (error: any) => {
      if (error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') reject(new SafeHttpError(`Request timed out after ${options.timeoutMs ?? 20_000}ms`));
      else reject(error);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Fetch-like public HTTP request with per-hop SSRF validation, pinned DNS,
 * bounded body and manual redirects.
 */
export async function safeHttpRequest(rawUrl: string, options: SafeRequestOptions = {}): Promise<SafeResponse> {
  let current = new URL(rawUrl);
  let method = (options.method || 'GET').toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new SafeHttpError(`Invalid HTTP method: ${options.method}`);
  let headers = { ...(options.headers || {}) };
  let body = options.body;
  const maxRedirects = Math.max(0, options.maxRedirects ?? 5);
  const timeoutMs = options.timeoutMs ?? 20_000;
  const deadline = Date.now() + timeoutMs;
  const redirects: string[] = [];
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SafeHttpError(`Request timed out after ${timeoutMs}ms`);
    if (!['http:', 'https:'].includes(current.protocol)) throw new UnsafeNetworkTargetError(`Protocol ${current.protocol} not allowed`);
    if (current.username || current.password) throw new SafeHttpError('Credentials in URLs are not supported; pass an Authorization header explicitly');
    let pinned;
    try { pinned = await resolvePublicHost(current.hostname, options.lookup); }
    catch (error: any) { throw error instanceof UnsafeNetworkTargetError ? new UnsafeNetworkTargetError(`Refusing ${current.hostname}: internal/private or unresolvable target (${error.message})`) : error; }
    const response = await singleRequest(current, { ...options, timeoutMs: remaining, method, headers, body }, pinned);
    const location = headerValue(response.headers, 'location');
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      if (hop === maxRedirects) throw new SafeHttpError(`Too many redirects (max ${maxRedirects})`);
      const next = new URL(location, current);
      if (!['http:', 'https:'].includes(next.protocol)) throw new UnsafeNetworkTargetError(`Redirect to unsupported protocol ${next.protocol} refused`);
      if (current.protocol === 'https:' && next.protocol === 'http:') throw new UnsafeNetworkTargetError('Refusing HTTPS-to-HTTP redirect downgrade');
      if (next.origin !== current.origin) {
        for (const key of Object.keys(headers)) {
          if (['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase())) delete headers[key];
        }
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
        for (const key of Object.keys(headers)) {
          if (['content-type', 'content-length', 'transfer-encoding'].includes(key.toLowerCase())) delete headers[key];
        }
      }
      redirects.push(next.toString());
      current = next;
      continue;
    }
    const normalized: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(response.headers)) normalized[k.toLowerCase()] = v;
    return { url: current.toString(), status: response.status, statusText: response.statusText, headers: normalized, body: response.body, truncated: response.truncated, redirects };
  }
  throw new SafeHttpError(`Too many redirects (max ${maxRedirects})`);
}
