// Capacities are Mbps. Every received byte shares a node's downlink; every
// forwarded byte shares its uplink. Positive link costs discourage detours.
export function planNetwork({ nodes, links, sourceRates, sinkId }) {
  const available = nodes.filter(n => n.enabled !== false && n.online !== false);
  if (!available.some(n => n.id === sinkId)) return { rateMbps: 0, routes: [], links: [] };
  const graph = [], ids = new Map();
  const vertex = name => {
    if (!ids.has(name)) { ids.set(name, graph.length); graph.push([]); }
    return ids.get(name);
  };
  const edges = [];
  function add(a, b, capacity, cost = 0, meta) {
    const u = vertex(a), v = vertex(b), cap = Math.max(0, Number(capacity) || 0);
    const f = { to:v, rev:graph[v].length, cap, initial:cap, cost, meta, forward:true };
    const r = { to:u, rev:graph[u].length, cap:0, initial:0, cost:-cost, forward:false };
    graph[u].push(f); graph[v].push(r); edges.push({ u, edge:f });
  }
  const S = vertex('source'), T = vertex('sink'), byId = new Map(available.map(n => [n.id,n]));
  for (const n of available) {
    add('source', `${n.id}:in`, n.allowDownload === false ? 0 : sourceRates[n.id], 0, { kind:'origin', node:n.id });
    add(`${n.id}:in`, `${n.id}:core`, n.downMbps);
    if (n.id === sinkId) add(`${n.id}:core`, 'sink', 1e9);
    else add(`${n.id}:core`, `${n.id}:out`, n.upMbps);
  }
  for (const l of links) {
    if (l.from === l.to || l.from === sinkId || !byId.has(l.from) || !byId.has(l.to)) continue;
    add(`${l.from}:out`, `${l.to}:in`, l.mbps, 1 + Math.max(0,l.latencyMs || 0) / 10000, { kind:'link', from:l.from, to:l.to });
  }
  const EPS = 1e-7; let rateMbps = 0;
  // Successive shortest augmenting paths, including residual reverse edges.
  // SPFA is sufficient for the small peer graphs this first version targets.
  for (let iteration = 0; iteration < 10000; iteration++) {
    const dist = graph.map(() => Infinity), prev = [], queued = graph.map(() => false), queue = [S];
    dist[S] = 0; queued[S] = true;
    for (let head = 0; head < queue.length; head++) {
      const u = queue[head]; queued[u] = false;
      for (let e = 0; e < graph[u].length; e++) {
        const edge = graph[u][e];
        if (edge.cap > EPS && dist[u] + edge.cost < dist[edge.to] - EPS) {
          dist[edge.to] = dist[u] + edge.cost; prev[edge.to] = [u,e];
          if (!queued[edge.to]) { queue.push(edge.to); queued[edge.to] = true; }
        }
      }
    }
    if (!Number.isFinite(dist[T])) break;
    let amount = Infinity;
    for (let v = T; v !== S;) { const [u,e] = prev[v]; amount = Math.min(amount,graph[u][e].cap); v = u; }
    for (let v = T; v !== S;) { const [u,e] = prev[v], edge = graph[u][e]; edge.cap -= amount; graph[v][edge.rev].cap += amount; v = u; }
    rateMbps += amount;
  }
  const flow = graph.map(() => []);
  const plannedLinks = [];
  for (const { u,edge } of edges) {
    const remaining = edge.initial - edge.cap;
    if (remaining > EPS) {
      flow[u].push({ to:edge.to, remaining, meta:edge.meta });
      if (edge.meta?.kind === 'link') plannedLinks.push({ from:edge.meta.from, to:edge.meta.to, mbps:remaining });
    }
  }
  const routes = [];
  function find(u, visited, trail) {
    if (u === T) return trail;
    visited.add(u);
    for (const edge of flow[u]) if (edge.remaining > EPS && !visited.has(edge.to)) {
      const result = find(edge.to, visited, [...trail,edge]); if (result) return result;
    }
    visited.delete(u); return null;
  }
  for (;;) {
    const trail = find(S, new Set(), []); if (!trail) break;
    const mbps = Math.min(...trail.map(e => e.remaining));
    for (const e of trail) e.remaining -= mbps;
    const origin = trail.find(e => e.meta?.kind === 'origin').meta.node;
    const path = [origin, ...trail.filter(e => e.meta?.kind === 'link').map(e => e.meta.to)];
    routes.push({ id:path.join('>'), path, mbps });
  }
  return { rateMbps, routes, links:plannedLinks };
}
