import { invariant, webURL, RateGate } from './common.js';

function rangeHeader(response) {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
  invariant(response.status === 206 && m, 'Source must support HTTP Range (206 with Content-Range)');
  invariant(!response.headers.get('content-encoding') || response.headers.get('content-encoding') === 'identity', 'Compressed range responses are unsupported');
  return m.slice(1).map(Number);
}
export async function inspectOrigin(url, signal) {
  url = webURL(url);
  const response = await fetch(url, { headers:{ Range:'bytes=0-0', 'accept-encoding':'identity' }, signal: signal || AbortSignal.timeout(20000) });
  try {
    const [start,end,size] = rangeHeader(response);
    invariant(start === 0 && end === 0 && Number.isSafeInteger(size) && size > 0, 'Source returned an invalid file size or range');
    const etag = response.headers.get('etag');
    return { url, size, etag:etag && !etag.startsWith('W/') ? etag : null, lastModified:response.headers.get('last-modified') };
  } finally { await response.body?.cancel(); }
}
export async function fetchRange(spec, signal) {
  const validator = spec.etag || spec.lastModified;
  const response = await fetch(spec.url, {
    headers:{ Range:`bytes=${spec.start}-${spec.end}`, 'accept-encoding':'identity', ...(validator ? { 'if-range':validator } : {}) },
    signal,
  });
  try {
    const [start,end,size] = rangeHeader(response);
    invariant(start === spec.start && end === spec.end && size === spec.size, 'Source changed, or returned the wrong byte range');
    if (spec.etag) invariant(response.headers.get('etag') === spec.etag, 'Source ETag changed');
    if (!spec.etag && spec.lastModified) invariant(response.headers.get('last-modified') === spec.lastModified, 'Source Last-Modified changed');
    return response;
  } catch (e) { await response.body?.cancel(); throw e; }
}
export async function measureOrigin(spec, bytes, gate = new RateGate(), signal) {
  const end = Math.min(spec.size,bytes) - 1, begin = performance.now();
  const response = await fetchRange({ ...spec,start:0,end }, signal);
  let received = 0;
  for await (const chunk of response.body) { received += chunk.length; invariant(received <= end+1,'Source sent excess data'); await gate.take(chunk.length,signal); }
  invariant(received === end+1,'Source response was truncated');
  const ms = Math.max(1,performance.now()-begin);
  return { mbps:received*8/(ms*1000), bytes:received, ms, measuredAt:Date.now() };
}
