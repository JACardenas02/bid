// Tiny Redis client. Uses Upstash Redis over REST in production (no npm packages needed).
// Falls back to in-memory storage for local development (node dev-server.mjs).
const URL_ = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const remote = Boolean(URL_ && TOKEN);

// On Vercel, serverless instances don't share memory, so a real store is required.
export const storeReady = () => remote || !process.env.VERCEL;

export async function redis(cmds) {
  if (!remote) return cmds.map(run);
  const r = await fetch(`${URL_}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds.map(c => c.map(String))),
  });
  if (!r.ok) throw new Error(`Store error ${r.status}`);
  const out = await r.json();
  return out.map(x => { if (x.error) throw new Error(x.error); return x.result; });
}

/* ---------- In-memory fallback (local only) ---------- */
const mem = globalThis.__bidMem || (globalThis.__bidMem = new Map());
function entry(k, create) {
  let e = mem.get(k);
  if (e && e.exp && e.exp < Date.now()) { mem.delete(k); e = null; }
  if (!e && create) { e = { h: new Map(), exp: 0 }; mem.set(k, e); }
  return e;
}
function run([cmd, k, ...a]) {
  switch (String(cmd).toUpperCase()) {
    case 'HGETALL': { const e = entry(k); return e ? [...e.h].flat() : []; }
    case 'HSET': { const e = entry(k, true); let n = 0; for (let i = 0; i < a.length; i += 2) { if (!e.h.has(a[i])) n++; e.h.set(a[i], String(a[i + 1])); } return n; }
    case 'HSETNX': { const e = entry(k, true); if (e.h.has(a[0])) return 0; e.h.set(a[0], String(a[1])); return 1; }
    case 'HDEL': { const e = entry(k); if (!e) return 0; return a.filter(f => e.h.delete(f)).length; }
    case 'EXPIRE': { const e = entry(k); if (!e) return 0; e.exp = Date.now() + Number(a[0]) * 1000; return 1; }
    default: throw new Error(`Unsupported command ${cmd}`);
  }
}
