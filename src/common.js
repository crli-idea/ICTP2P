import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const MAX_CHUNK = 16 * 1024 * 1024;
export function invariant(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
export function identifier(value) {
  invariant(typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value), 'Invalid identifier');
  return value;
}
export function webURL(value) {
  const u = new URL(value);
  invariant(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.hash, 'Only HTTP(S) URLs without embedded credentials are supported');
  return u.href;
}
export function endpoint(value) {
  const u = new URL(webURL(value));
  invariant(u.pathname === '/' && !u.search, 'Peer URL must be an HTTP(S) origin');
  return u.origin;
}
export function number(value, min, max, label = 'number') {
  invariant(Number.isFinite(value) && value >= min && value <= max, `Invalid ${label}: expected ${min}…${max}`);
  return value;
}
export function equalToken(a, b) {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}
export async function jsonBody(req, limit = 1024 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length; invariant(size <= limit, 'Request is too large', 413); chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
export function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
export function peerRequest(config, url, options) {
  return request(url, config.token, options, config.peerFetch);
}
export async function request(url, token, { body, method = body ? 'POST' : 'GET', signal, timeout = 15000, ...rest } = {}, transport = fetch) {
  const res = await transport(url, {
    ...rest, method, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...rest.headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    throw Object.assign(new Error(`${new URL(url).pathname}: ${res.status} ${(await res.text()).slice(0,400)}`), {httpStatus:res.status});
  }
  return res.json();
}
export async function loadJSON(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export class Store {
  constructor(path) { this.path = path; this.chain = Promise.resolve(); }
  save(value) {
    const data = JSON.stringify(value, null, 2);
    const operation = this.chain.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, data, { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
    });
    this.chain = operation;
    return operation;
  }
}
export class RateGate {
  constructor(mbps = 0) { this.mbps = mbps; this.next = 0; }
  async take(bytes, signal) {
    if (!(this.mbps > 0)) return;
    const now = performance.now();
    const start = Math.max(now, this.next);
    this.next = start + bytes * 8 / (this.mbps * 1000);
    await sleep(Math.max(0, this.next - now), undefined, { signal });
  }
}
export function digest(data) { return createHash('sha256').update(data).digest('hex'); }
export function publicError(error) { return String(error?.message || error).slice(0, 500); }
