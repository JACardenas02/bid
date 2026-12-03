# bid

A party game for phones. Everyone joins a room, sees the same question, and secretly bids a number.
The closest bid **without going over** wins 3 points (5 for an exact bid). Seven questions per game, 2 to 10 players.

## Deploy to Vercel (about 5 minutes)

1. **Put the code on GitHub.** Create a new repo and upload everything in this folder.
2. **Import it in Vercel.** vercel.com → Add New → Project → pick the repo.
   - Framework preset: **Other**
   - Build command and output directory: leave empty
   - Click **Deploy**.
3. **Connect storage (required for rooms).** In the project: **Storage** → **Create Database** →
   **Upstash for Redis** (free plan is fine) → connect it to this project.
   Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` automatically.
4. **Redeploy** (Deployments → ⋯ → Redeploy) so the new variables are picked up.

Done. Open your URL, create a room, and share the 4-letter code or the invite link (`your-site.vercel.app/ABCD`).

> Already have an Upstash database? Add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`
> as environment variables instead. Either pair works.

## Run it locally

No installs needed, just Node 18 or newer:

```
node dev-server.mjs
```

Open http://localhost:3000 in two different browsers (or one normal + one private window) to play against yourself.
Local mode keeps rooms in memory, so they reset when you stop the server.

## How it works

```
public/index.html      The whole game UI (HTML, CSS, JS in one file)
public/favicon.svg     Icon
api/room.js            One endpoint: POST /api/room { action, ... }
api/_lib/game.js       Rules, scoring, rooms (server decides everything)
api/_lib/questions.js  Question bank. Add your own here
api/_lib/store.js      Upstash Redis over REST, with an in-memory fallback for local dev
dev-server.mjs         Local server
vercel.json            /ABCD invite links → index.html
```

- **Rooms** are 4-letter codes that expire 6 hours after the last activity.
- **Phones poll** the server every 2.5 seconds during rounds (3.5s in the lobby) and pause automatically when backgrounded.
- **Bids are hidden** from other players until the reveal, and can't be changed once locked.
- **The round reveals itself** when everyone present has bid. The host can also tap **Reveal now** to skip someone who wandered off.
- **Host** is the earliest player still in the room. If the host leaves, the next player takes over automatically.
- **Rejoining:** refreshing or reopening the link puts you back in your seat. Joining from another device with the same name reclaims your seat and score (once the old one has been idle for 25 seconds).

### Add questions

Edit `api/_lib/questions.js`. Each entry:

```js
{ q: 'How many keys are on a standard piano?', unit: 'keys', min: 0, max: 150, ans: 88 }
```

`min` and `max` set the slider range. Add `yr: true` when the answer is a year.
