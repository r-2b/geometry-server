# gd-webport-server

A small, allowlisted HTTPS reverse proxy for the browser port of Geometry Dash
(GD 2.2091 + Geode mods).

The browser port makes its HTTPS requests from inside the game. When everyone
plays through one shared server, the official servers rate-limit that single IP.
Anyone can deploy their own copy of this proxy for free (Cloudflare Workers,
Vercel, Netlify, Deno Deploy, or any Node/Docker host) and point the game at it,
so requests are spread across many IPs.

It is **not** an open proxy: only a fixed list of Geometry Dash related hosts can
be reached, and only over `https://`.

## URL contract

The game rewrites every request URL

```
https://<host>/<path>?<query>        (or http://...)
```

to

```
<proxyBase>/<host>/<path>?<query>
```

and the proxy forwards it to `https://<host>/<path>?<query>`, streaming the
response back. Examples, with `https://your-proxy.example` as the proxy base:

| Game request | Sent to the proxy as |
| --- | --- |
| `https://www.boomlings.com/database/getGJLevels21.php` | `https://your-proxy.example/www.boomlings.com/database/getGJLevels21.php` |
| `https://audio.ngfiles.com/1000/1000123_Song.mp3?f1` | `https://your-proxy.example/audio.ngfiles.com/1000/1000123_Song.mp3?f1` |
| `https://api.geode-sdk.org/v1/mods?page=1` | `https://your-proxy.example/api.geode-sdk.org/v1/mods?page=1` |

Details:

- The method, query string, body and request headers are forwarded. Headers that
  identify the client or the proxy hop are dropped: hop-by-hop headers, `Host`,
  `Origin`, `Referer`, `Cookie`, `Content-Length` (the runtime sets it),
  `cf-*`, `x-forwarded-*`, `x-real-ip`, `forwarded`, `via`, `cdn-loop`,
  `x-vercel-*`, `x-nf-*`, `x-netlify-*`.
- **User-Agent is passed through exactly. If the client sent none, the upstream
  request carries none.** boomlings.com rejects requests that carry a User-Agent.
  See [User-Agent behaviour](#user-agent-behaviour-per-runtime).
- Redirects are not followed. A `Location` that points at an allowlisted host is
  rewritten to the proxy form (`<proxyBase>/<host>/<path>`); other locations are
  passed unchanged.
- Responses are streamed (songs can be several MB). `Set-Cookie` and hop-by-hop
  headers are dropped; `Access-Control-Allow-Origin: *`,
  `Access-Control-Expose-Headers: *` and `Vary: Origin` are added.
- GET requests are retried once after 400-800 ms on 429/502/503/504 or a network
  error. Other methods are never retried (boomlings POSTs can be writes).
- Upstream response headers must arrive within 30 s (504 otherwise). The body
  itself has no time limit, so slow song downloads are not cut off.
- Request bodies with a `Content-Length` up to 1 MiB are read in full so the
  upstream request gets an exact `Content-Length`; bigger or unknown-length
  bodies are streamed.

### Other routes

- `GET /__gd-webport-server` - health/identification JSON, with CORS. The game's
  companion server probes exactly this path to check that a user-entered URL is a
  real gd-webport-server:

  ```json
  {"service":"gd-webport-server","version":1,"hosts":["www.boomlings.com","..."],"suffixes":[".globed.dev","..."]}
  ```

  `hosts` and `suffixes` are the effective allowlist (after env overrides).
- `GET /` - a short plain-text info page.
- `OPTIONS <any path>` - CORS preflight, `204`.
- Anything else under a host that is not allowlisted - `403` with
  `{"error":"host not allowed","host":"..."}`.

## Allowlist

Exact hosts:

```
www.boomlings.com            boomlings.com
geometrydashfiles.b-cdn.net  audio.ngfiles.com
www.newgrounds.com           newgrounds.com
globed.dev                   levelthumbs.prevter.me
api.geode-sdk.org            geode-sdk.org
github.com                   api.github.com
objects.githubusercontent.com raw.githubusercontent.com
prevter.github.io            api.songfilehub.com
songfilehub.com
```

Suffixes (any subdomain): `.globed.dev`, `.geode-sdk.org`,
`.githubusercontent.com`, `.ngfiles.com`. (`.b-cdn.net` is deliberately not a
suffix: it would allow every BunnyCDN customer.)

Host handling: the host is lowercased and one trailing dot is stripped. Ports,
userinfo (`user@host`), IP literals (IPv4 in any form, IPv6), percent-encoded
hosts, single-label names and `..` path tricks are rejected.

## Environment variables

| Variable | Effect |
| --- | --- |
| `GD_PROXY_EXTRA_HOSTS` | Comma-separated hosts to **add**. Entries starting with `.` are suffixes, e.g. `example.org,.example.net`. |
| `GD_PROXY_HOSTS` | Comma-separated list that **replaces** the default allowlist (same syntax). |
| `GD_PROXY_PUBLIC_URL` | Public base URL used when rewriting redirect `Location`s, if the proxy sits behind something that changes the visible origin. Default: the request's own origin. |
| `PORT` / `HOST` | Node/Docker/Deno listen port (default `8787`) and Node bind address (default `0.0.0.0`). |

Wildcards, bare-TLD suffixes such as `.com`, IP addresses and single-label names
are ignored in both lists, so a typo cannot turn the proxy into an open proxy.

## Pointing the game at your proxy

In the game, open the **gn-math button on the main menu** and set the **server
URL** to your proxy base URL - just the origin, no trailing path, for example:

```
https://gd-webport-server.<you>.workers.dev
```

Check it first by opening `<your proxy>/__gd-webport-server` in a browser; you
should see the JSON above.

## Globed limitation

Globed's realtime game servers use raw TCP/UDP (port 5340) and cannot go through
an HTTP proxy. Only Globed's HTTPS APIs (`globed.dev` and `*.globed.dev`, for
example `argon.globed.dev`) are proxied.

## Deploying

Each platform has a thin adapter around the shared core in `src/core.js`.

### Cloudflare Workers (recommended)

Files: `src/worker.js`, `wrangler.toml`.

```sh
npx wrangler login
npx wrangler deploy
```

Your proxy base is then `https://gd-webport-server.<your-subdomain>.workers.dev`.
Local development: `npm run dev:worker` (runs `npx wrangler dev`). Set
`GD_PROXY_EXTRA_HOSTS` etc. under `[vars]` in `wrangler.toml` or in the
dashboard. The free plan allows 100,000 requests per day.

On Workers, GET responses from the immutable audio/thumbnail hosts
(`geometrydashfiles.b-cdn.net`, `audio.ngfiles.com`, `levelthumbs.prevter.me`)
are cached at the edge for a day (`cf: { cacheEverything: true, cacheTtl: 86400 }`).
boomlings.com is never cached. On other platforms upstream cache headers are
simply passed through.

### Vercel (Edge Function)

Files: `api/proxy.js` (Edge runtime), `vercel.json`, `.vercelignore`.

1. Fork or push this repository to GitHub.
2. In Vercel: **Add New... > Project**, import the repository, framework preset
   **Other**, no build command. Deploy.
   Or from a checkout: `npx vercel deploy --prod`.
3. Your proxy base is `https://<project>.vercel.app`.

`vercel.json` rewrites every path to `/api/proxy?__path=<original path>`; the
core rebuilds the original path and query from that and never forwards
`__path`. The Edge runtime is required because Vercel's Node serverless functions
cap response bodies at about 4.5 MB.

### Netlify (Edge Function)

Files: `netlify/edge-functions/proxy.js` (`config.path = "/*"`), `netlify.toml`.

1. Push the repository to GitHub, then in Netlify: **Add new site > Import an
   existing project**, pick the repository, leave the build command empty. Deploy.
   Or from a checkout: `npx netlify-cli deploy --prod`.
2. Your proxy base is `https://<site>.netlify.app`.

An Edge Function is used because regular Netlify Functions cap responses at
6 MB; Edge Functions stream. Set env vars under **Site configuration >
Environment variables**.

### Node.js 18+

```sh
node server.js            # or: npm start
PORT=8080 node server.js
```

No dependencies to install. Put it behind HTTPS (a reverse proxy or a platform
such as Render/Fly/Railway): the game runs on an HTTPS page and browsers block
requests to plain `http://` origins from it. If the TLS terminator sets
`X-Forwarded-Proto: https`, rewritten redirects use `https://`.

### Docker

```sh
docker build -t gd-webport-server .
docker run -d --name gd-webport-server -p 8787:8787 --restart unless-stopped gd-webport-server
```

Pass env vars with `-e GD_PROXY_EXTRA_HOSTS=...`.

### Deno / Deno Deploy

```sh
deno run --allow-net --allow-env deno.js
```

Deno Deploy: create a project from this repository with `deno.js` as the entry
point, or `deployctl deploy --project=<name> deno.js`. See the User-Agent caveat
below before relying on it for boomlings.com.

### Bun

`server.js` runs unchanged under Bun:

```sh
bun server.js
```

## User-Agent behaviour per runtime

The core never adds or changes a User-Agent; it copies the client's header (or
its absence). Whether the runtime's outgoing HTTP client adds one by itself
differs:

| Runtime | Default User-Agent when the client sent none | Status |
| --- | --- | --- |
| Node.js (`server.js`, Docker) | none: upstream requests use `node:https`, which sends only the headers given. (Node's global `fetch`/undici would add `user-agent: node`, which is why it is not used.) | Verified by the test suite against a local echo server |
| Cloudflare Workers | none: Workers subrequests carry no User-Agent unless one is set | Documented platform behaviour, not tested here |
| Deno / Deno Deploy / Netlify Edge (Deno-based) | Deno's `fetch` adds `Deno/<version>` | **boomlings.com will likely reject these requests.** Other hosts work |
| Bun (`bun server.js`) | depends on Bun's `node:https` implementation | Unverified |
| Vercel Edge | depends on the Edge runtime's `fetch` | Unverified |

For the full game (including boomlings.com) prefer **Cloudflare Workers** or
**Node/Docker**. To check another platform, temporarily allow an echo service
(for example `GD_PROXY_EXTRA_HOSTS=httpbin.org`), request
`<proxy>/httpbin.org/headers` with a client that sends no User-Agent
(`curl -A '' ...`), and look for a `User-Agent` line in the output.

Compression: Workers/Deno/Bun/undici `fetch` decompress response bodies, so the
core drops the now-wrong `Content-Encoding`/`Content-Length` in that case. The
Node adapter forwards the raw bytes and keeps both headers.

## Development

```sh
npm test       # node --test, no network access needed
npm start      # node server.js on :8787
```

`test/core.test.js` drives the core with an injected upstream `fetch`;
`test/node.test.js` runs the real Node server against a local echo upstream
(through a test-only option of `createServer`, never reachable from request
input).

## Layout

```
src/core.js                       shared handler (Web APIs only)
src/node-fetch.js                 node:https upstream for Node/Bun
src/worker.js + wrangler.toml     Cloudflare Workers
api/proxy.js + vercel.json        Vercel Edge Function
netlify/edge-functions/proxy.js   Netlify Edge Function (+ netlify.toml)
server.js + Dockerfile            Node.js / Bun / Docker
deno.js                           Deno / Deno Deploy
test/                             node --test suites
```
