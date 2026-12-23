import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { equalToken, invariant, json, jsonBody, loadJSON, publicError, Store } from './common.js';

const keyPattern = /^[A-Za-z0-9+/]{43}=$/;
const endpointPattern = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):([0-9]{1,5})$/;

export function validateMembers(members) {
  invariant(members && typeof members === 'object' && !Array.isArray(members), 'Configure ICTP_CONTROL_MEMBERS');
  const ips = new Set();
  const tokens = new Set();
  for (const [id, member] of Object.entries(members)) {
    invariant(/^[a-zA-Z0-9_-]{1,80}$/.test(id), `Invalid member ID: ${id}`);
    invariant(typeof member?.token === 'string' && member.token.length >= 16, `Invalid token for ${id}`);
    invariant(member.group === undefined || (typeof member.group === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(member.group)),
      `Invalid group for ${id}`);
    invariant(typeof member?.ip === 'string' && /^10\.203\.0\.(?:[1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-4])$/.test(member.ip), `Invalid virtual IP for ${id}`);
    invariant(!ips.has(member.ip) && !tokens.has(member.token), 'Member IPs and tokens must be unique');
    ips.add(member.ip); tokens.add(member.token);
  }
  invariant(ips.size > 0, 'At least one member is required');
  const grouped = Object.values(members).filter(member => member.group !== undefined).length;
  invariant(grouped === 0 || grouped === ips.size, 'Assign a group to every device or omit groups for the entire lab');
  return members;
}

export async function startControl({members, dataDir = 'control-data', host = '127.0.0.1', port = 8791, ttlMs = 30000,
  tunnel, onJoin, resolveEndpoint} = {}) {
  members = validateMembers(members);
  const dir = resolve(dataDir);
  await mkdir(dir, {recursive:true});
  const store = new Store(join(dir, 'registry.json'));
  const registry = await loadJSON(store.path, {});
  const live = new Map();
  const authenticate = (req, id) => {
    invariant(Object.hasOwn(members, id) && equalToken(req.headers.authorization, `Bearer ${members[id].token}`), 'Unauthorized device', 401);
  };
  const server = createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') { json(res, {ok:true}); return; }
      if (req.method === 'POST' && url.pathname === '/api/join') {
        const body = await jsonBody(req, 4096);
        const {id, publicKey, endpoint} = body;
        authenticate(req, id);
        invariant(typeof publicKey === 'string' && keyPattern.test(publicKey) && Buffer.from(publicKey, 'base64').length === 32, 'Invalid WireGuard public key');
        invariant(endpoint === undefined || (typeof endpoint === 'string' && endpointPattern.test(endpoint) && Number(endpoint.match(endpointPattern)[1]) <= 65535 && Number(endpoint.match(endpointPattern)[1]) > 0), 'Invalid UDP endpoint');
        invariant(endpoint || tunnel, 'A UDP endpoint is required');
        invariant(!registry[id] || registry[id] === publicKey, 'Device key is pinned; rotate it explicitly', 409);
        invariant(!Object.entries(registry).some(([other, key]) => other !== id && key === publicKey), 'Public key already belongs to another device', 409);
        if (!registry[id]) { registry[id] = publicKey; await store.save(registry); }
        await onJoin?.({id, ip:members[id].ip, publicKey});
        live.set(id, {id, ip:members[id].ip, publicKey, endpoint, seenAt:Date.now()});
        const peers = [...live.values()].filter(peer => peer.id !== id && members[peer.id].group === members[id].group &&
          Date.now() - peer.seenAt < ttlMs)
          .map(peer => ({...peer, endpoint:resolveEndpoint?.(peer) || peer.endpoint}))
          .filter(peer => peer.endpoint);
        json(res, {id, ip:members[id].ip, peers, ...(tunnel ? {tunnel} : {})});
        return;
      }
      json(res, {error:'Not found'}, 404);
    } catch (error) { json(res, {error:publicError(error)}, error.status || 500); }
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, done); });
  return {server, port:server.address().port, close:() => new Promise(done => server.close(done))};
}
