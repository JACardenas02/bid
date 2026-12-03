// Server-authoritative game logic. One Redis hash per room:
//   meta            JSON { phase, game, round, deck, seen, created } (host writes only)
//   p:{id}          JSON { name, c, token, joined }                  (player record)
//   s:{id}          last-seen timestamp
//   b:{g}:{r}:{id}  a player's bid (HSETNX, so it can't change once locked)
//   rv:{g}:{r}      set once when a round is revealed (HSETNX)
// Scores are derived from bids, so concurrent writes never conflict.
import { randomBytes } from 'node:crypto';
import { redis, storeReady } from './store.js';
import { QUESTIONS } from './questions.js';

export const ROUNDS = 7;
const TTL = 6 * 3600;          // rooms expire 6 hours after last activity
const ACTIVE_MS = 25000;       // a player counts as present if seen in the last 25s
const SEEN_EVERY = 6000;       // write presence at most every 6s per player
const MAX_PLAYERS = 10;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

const K = c => `bid:room:${c}`;
const rid = n => randomBytes(n).toString('hex');
const ok = body => ({ status: 200, body });
const fail = (status, error) => ({ status, body: { error } });
const cleanCode = c => String(c ?? '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
const cleanName = n => String(n ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12);
const bKey = (g, r, id) => `b:${g}:${r}:${id}`;
const rvKey = (g, r) => `rv:${g}:${r}`;

function cleanSeenIds(v) {
  if (!Array.isArray(v)) return [];
  return v.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 32).slice(-1000);
}

function toHash(arr) { const h = {}; if (Array.isArray(arr)) for (let i = 0; i < arr.length; i += 2) h[arr[i]] = arr[i + 1]; return h; }
async function load(code) { const [a] = await redis([['HGETALL', K(code)]]); return toHash(a); }
function playersOf(h) {
  return Object.keys(h).filter(k => k.startsWith('p:'))
    .map(k => ({ id: k.slice(2), ...JSON.parse(h[k]) }))
    .sort((a, b) => a.joined - b.joined);
}
const isActive = (h, id, now) => now - Number(h['s:' + id] || 0) < ACTIVE_MS;
const hostOf = (h, ps, now) => (ps.find(p => isActive(h, p.id, now)) || ps[0] || {}).id;
function bidsOf(h, g, r) {
  const pre = `b:${g}:${r}:`, o = {};
  for (const k in h) if (k.startsWith(pre)) o[k.slice(pre.length)] = Number(h[k]);
  return o;
}
function resultOf(h, meta, r) {
  const q = QUESTIONS[meta.deck[r]], bids = bidsOf(h, meta.game, r);
  let best = -Infinity;
  for (const id in bids) if (bids[id] <= q.ans && bids[id] > best) best = bids[id];
  const winners = Object.keys(bids).filter(id => bids[id] === best);
  const exact = winners.length > 0 && best === q.ans;
  return { q, bids, winners, exact, pts: exact ? 5 : 3 };
}

// Picks ROUNDS question indexes using an unbiased 16-bit Fisher-Yates shuffle,
// ranked by freshness:
//   0: unseen & not in previous deck
//   1: unseen & in previous deck
//   2: seen & not in previous deck
//   3: seen & in previous deck
function pickDeck(prev = [], seenIds = []) {
  const seen = new Set(seenIds);
  const prevSet = new Set(Array.isArray(prev) ? prev : []);
  const idx = QUESTIONS.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = randomBytes(2).readUInt16BE(0) % (i + 1);
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  const rank = i => (seen.has(QUESTIONS[i].id) ? 2 : 0) + (prevSet.has(i) ? 1 : 0);
  idx.sort((a, b) => rank(a) - rank(b));
  return idx.slice(0, ROUNDS);
}

function view(code, h, meId, now) {
  const meta = JSON.parse(h.meta), ps = playersOf(h), g = meta.game;
  const score = {}, gain = {};
  if (meta.phase !== 'lobby') {
    const last = meta.phase === 'final' ? ROUNDS - 1 : meta.round;
    for (let r = 0; r <= last; r++) {
      if (!h[rvKey(g, r)]) continue;
      const res = resultOf(h, meta, r);
      res.winners.forEach(id => {
        score[id] = (score[id] || 0) + res.pts;
        if (meta.phase === 'play' && r === meta.round) gain[id] = res.pts;
      });
    }
  }
  const cur = meta.phase === 'play' ? bidsOf(h, g, meta.round) : {};
  const revealed = meta.phase === 'play' && Boolean(h[rvKey(g, meta.round)]);
  let q = null, result = null;
  if (meta.phase === 'play') {
    const Q = QUESTIONS[meta.deck[meta.round]];
    q = { id: Q.id, text: Q.q, unit: Q.unit, min: Q.min, max: Q.max, year: Boolean(Q.yr) };
    if (revealed) {
      const res = resultOf(h, meta, meta.round);
      result = {
        answer: Q.ans, exact: res.exact, winners: res.winners,
        bids: Object.entries(res.bids).map(([id, v]) => {
          const p = ps.find(x => x.id === id);
          return { id, v, name: p ? p.name : 'Gone', c: p ? p.c : 9 };
        }),
      };
    }
  }
  return {
    code, me: meId, host: hostOf(h, ps, now), phase: meta.phase, game: g, round: meta.round, rounds: ROUNDS,
    q, revealed, result, myBid: meId in cur ? cur[meId] : null,
    players: ps.map(p => ({
      id: p.id, name: p.name, c: p.c, active: isActive(h, p.id, now),
      bid: p.id in cur, score: score[p.id] || 0, gain: gain[p.id] || 0,
    })),
  };
}

// Reveal automatically once every present player has bid.
function autoReveal(h, now) {
  const meta = JSON.parse(h.meta);
  if (meta.phase !== 'play' || h[rvKey(meta.game, meta.round)]) return null;
  const cur = bidsOf(h, meta.game, meta.round);
  if (!Object.keys(cur).length) return null;
  const present = playersOf(h).filter(p => isActive(h, p.id, now));
  return present.every(p => p.id in cur) ? rvKey(meta.game, meta.round) : null;
}

export async function act(b) {
  if (!storeReady()) return fail(503, 'Storage is not connected yet. See the README.');
  const now = Date.now(), action = String(b.action || '');

  /* ---------- Create ---------- */
  if (action === 'create') {
    const name = cleanName(b.name);
    if (!name) return fail(400, 'Add your name first.');
    const meta = { phase: 'lobby', game: 0, round: 0, deck: [], seen: [], created: now };
    let code = null;
    for (let i = 0; i < 12 && !code; i++) {
      const c = Array.from(randomBytes(4), x => LETTERS[x % LETTERS.length]).join('');
      const [r] = await redis([['HSETNX', K(c), 'meta', JSON.stringify(meta)]]);
      if (Number(r) === 1) code = c;
    }
    if (!code) return fail(503, "Couldn't make a room. Try again.");
    const id = rid(6), token = rid(12);
    await redis([
      ['HSET', K(code), 'p:' + id, JSON.stringify({ name, c: 0, token, joined: now }), 's:' + id, String(now)],
      ['EXPIRE', K(code), String(TTL)],
    ]);
    return ok({ you: { id, token }, view: view(code, await load(code), id, now) });
  }

  const code = cleanCode(b.code);
  if (code.length !== 4) return fail(400, 'Room codes are 4 letters.');
  let h = await load(code);
  if (!h.meta) return fail(404, action === 'join' ? 'No room with that code.' : 'gone');
  const k = K(code);

  /* ---------- Join (or rejoin) ---------- */
  if (action === 'join') {
    const name = cleanName(b.name);
    if (!name) return fail(400, 'Add your name first.');
    const ps = playersOf(h), lower = name.toLowerCase();
    const mine = b.id && h['p:' + b.id] ? JSON.parse(h['p:' + b.id]) : null;
    let id, token, rec;
    if (mine && mine.token === b.token) {
      if (ps.some(p => p.id !== b.id && p.name.toLowerCase() === lower)) return fail(409, 'That name is taken in this room.');
      id = b.id; token = b.token; rec = { ...mine, name };
    } else {
      const same = ps.find(p => p.name.toLowerCase() === lower);
      if (same && isActive(h, same.id, now)) return fail(409, 'That name is taken in this room.');
      if (same) { // reclaim your seat (and score) from another device
        id = same.id; token = rid(12);
        rec = { name, c: same.c, token, joined: same.joined };
      } else {
        if (ps.length >= MAX_PLAYERS) return fail(403, 'This room is full.');
        const used = new Set(ps.map(p => p.c));
        const c = [...Array(10).keys()].find(i => !used.has(i)) ?? ps.length % 10;
        id = rid(6); token = rid(12); rec = { name, c, token, joined: now };
      }
    }
    await redis([['HSET', k, 'p:' + id, JSON.stringify(rec), 's:' + id, String(now)], ['EXPIRE', k, String(TTL)]]);
    return ok({ you: { id, token }, view: view(code, await load(code), id, now) });
  }

  /* ---------- Everything else needs a valid seat ---------- */
  const mine = h['p:' + b.id] ? JSON.parse(h['p:' + b.id]) : null;
  if (!mine || mine.token !== b.token) return fail(404, 'gone');
  const meta = JSON.parse(h.meta), ps = playersOf(h);
  const isHost = hostOf(h, ps, now) === b.id;
  const sameRound = Number(b.game) === meta.game && Number(b.round) === meta.round;
  const cmds = [];

  switch (action) {
    case 'state': break;
    case 'start': {
      if (!isHost) return fail(403, 'Only the host can start.');
      if (meta.phase === 'play') break;
      if (ps.length < 2) return fail(400, 'You need at least 2 players.');
      const clientSeen = cleanSeenIds(b.seenIds);
      const mergedSeen = [...new Set([...cleanSeenIds(meta.seen), ...clientSeen])].slice(-1500);
      const deck = pickDeck(meta.deck, mergedSeen);
      const nextSeen = [...new Set([...mergedSeen, ...deck.map(i => QUESTIONS[i].id)])].slice(-1500);
      const m = { ...meta, phase: 'play', game: meta.game + 1, round: 0, deck, seen: nextSeen, started: now };
      cmds.push(['HSET', k, 'meta', JSON.stringify(m)]);
      break;
    }
    case 'bid': {
      if (meta.phase !== 'play' || !sameRound) return fail(409, 'That round already ended.');
      if (h[rvKey(meta.game, meta.round)]) return fail(409, 'Bids are closed.');
      const Q = QUESTIONS[meta.deck[meta.round]];
      let v = Math.round(Number(b.value));
      if (!Number.isFinite(v)) return fail(400, 'Enter a number.');
      v = Math.min(Q.max, Math.max(Q.min, v));
      cmds.push(['HSETNX', k, bKey(meta.game, meta.round, b.id), String(v)]);
      break;
    }
    case 'reveal': {
      if (!isHost) return fail(403, 'Only the host can reveal.');
      if (meta.phase !== 'play') break;
      if (!Object.keys(bidsOf(h, meta.game, meta.round)).length) return fail(400, 'Nobody has bid yet.');
      cmds.push(['HSETNX', k, rvKey(meta.game, meta.round), String(now)]);
      break;
    }
    case 'next': {
      if (!isHost) return fail(403, 'Only the host can move on.');
      if (meta.phase !== 'play' || !sameRound) break; // double tap: already moved on
      if (!h[rvKey(meta.game, meta.round)]) return fail(409, 'Reveal the answer first.');
      const m = { ...meta };
      if (meta.round + 1 >= ROUNDS) m.phase = 'final'; else m.round = meta.round + 1;
      cmds.push(['HSET', k, 'meta', JSON.stringify(m)]);
      break;
    }
    case 'leave':
      await redis([['HDEL', k, 'p:' + b.id, 's:' + b.id]]);
      return ok({ left: true });
    default:
      return fail(400, 'Unknown action.');
  }

  const changed = cmds.length > 0;
  if (changed || now - Number(h['s:' + b.id] || 0) > SEEN_EVERY) {
    cmds.push(['HSET', k, 's:' + b.id, String(now)], ['EXPIRE', k, String(TTL)]);
  }
  if (cmds.length) await redis(cmds);
  if (changed) h = await load(code); else h['s:' + b.id] = String(now);

  const rk = autoReveal(h, now);
  if (rk) { await redis([['HSETNX', k, rk, String(now)]]); h[rk] = h[rk] || String(now); }
  return ok({ view: view(code, h, b.id, now) });
}
