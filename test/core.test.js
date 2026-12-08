// Core handler tests. No network: the upstream fetch is injected via options.fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handle,
  normalizeHost,
  getAllowlist,
  DEFAULT_HOSTS,
  DEFAULT_SUFFIXES,
  HEALTH_PATH,
} from '../src/core.js';

const BASE = 'https://proxy.example';

// Records every upstream call and answers with `respond(url, init, n)`.
function mockFetch(respond = () => new Response('ok', { status: 200 })) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const run = (path, init = {}, options = {}, env = {}) =>
  handle(new Request(BASE + path, init), env, { retryDelayMs: 1, ...options });

test('allowlist: exact and suffix hosts are proxied', async () => {
  for (const host of ['www.boomlings.com', 'audio.ngfiles.com', 'argon.globed.dev', 'a.b.geode-sdk.org', 'objects.githubusercontent.com', 'uploads.ungrounded.ngfiles.com']) {
    const f = mockFetch();
    const res = await run(`/${host}/x/y.php?a=1`, {}, { fetch: f });
    assert.equal(res.status, 200, host);
    assert.equal(f.calls.length, 1, host);
    assert.equal(f.calls[0].url, `https://${host}/x/y.php?a=1`);
  }
});

test('allowlist: host is lowercased and a trailing dot stripped', async () => {
  const f = mockFetch();
  assert.equal((await run('/WWW.Boomlings.COM./database/x.php', {}, { fetch: f })).status, 200);
  assert.equal(f.calls[0].url, 'https://www.boomlings.com/database/x.php');
});

test('allowlist: rejects unlisted hosts, lookalikes, IPs, ports, userinfo and dot tricks', async () => {
  const bad = [
    '/evil.com/x',
    '/boomlings.com.evil.com/x',
    '/evilglobed.dev/x',
    '/globed.dev.evil.com/x',
    '/evil.b-cdn.net/x', // .b-cdn.net is deliberately not a suffix
    '/127.0.0.1/x',
    '/2130706433/x',
    '/0x7f.1/x',
    '/[::1]/x',
    '/www.boomlings.com:8443/x',
    '/user@www.boomlings.com/x',
    '/user:pw@www.boomlings.com/x',
    '/www.boomlings.com/../evil.com/x',
    '/www.boomlings.com/%2e%2e/evil.com/x',
    '/www%2eboomlings%2ecom/x',
    '/localhost/x',
    '/.globed.dev/x',
    '/x..globed.dev/x',
  ];
  for (const path of bad) {
    const f = mockFetch();
    const res = await run(path, {}, { fetch: f });
    assert.equal(res.status, 403, path);
    assert.equal(f.calls.length, 0, path);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.equal(body.error, 'host not allowed');
  }
});

test('normalizeHost', () => {
  assert.equal(normalizeHost('WWW.BOOMLINGS.COM.'), 'www.boomlings.com');
  for (const h of ['1.2.3.4', 'a.b.0x10', 'example.com:80', 'a@b.com', '[::1]', 'a..b', '-a.com', 'single', '', '*', 'b%2ecom']) {
    assert.equal(normalizeHost(h), null, h);
  }
});

test('env: GD_PROXY_EXTRA_HOSTS adds, GD_PROXY_HOSTS replaces, broad entries are ignored', async () => {
  const extra = getAllowlist({ GD_PROXY_EXTRA_HOSTS: ' Example.org , .example.net, *, .com, 10.0.0.1 ' });
  assert.ok(extra.hosts.includes('www.boomlings.com'));
  assert.ok(extra.hosts.includes('example.org'));
  assert.ok(extra.suffixes.includes('.example.net'));
  assert.ok(!extra.suffixes.includes('.com'));
  assert.ok(!extra.hosts.includes('*'));
  assert.ok(!extra.hosts.includes('10.0.0.1'));

  const replaced = getAllowlist({ GD_PROXY_HOSTS: 'only.example.com,.sub.example.com' });
  assert.deepEqual(replaced, { hosts: ['only.example.com'], suffixes: ['.sub.example.com'] });

  const f = mockFetch();
  const env = { GD_PROXY_HOSTS: 'only.example.com' };
  assert.equal((await run('/www.boomlings.com/x', {}, { fetch: f }, env)).status, 403);
  assert.equal((await run('/only.example.com/x', {}, { fetch: f }, env)).status, 200);

  assert.deepEqual(getAllowlist({ GD_PROXY_HOSTS: '   ' }).hosts, [...DEFAULT_HOSTS]);
});

test('health endpoint returns the exact JSON shape with CORS', async () => {
  const res = await run(HEALTH_PATH);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['service', 'version', 'hosts', 'suffixes']);
  assert.equal(body.service, 'gd-webport-server');
  assert.equal(body.version, 1);
  assert.deepEqual(body.hosts, [...DEFAULT_HOSTS]);
  assert.deepEqual(body.suffixes, [...DEFAULT_SUFFIXES]);
  assert.ok(!body.suffixes.includes('.b-cdn.net'));
});

test('GET / returns an info page', async () => {
  const res = await run('/');
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /gd-webport-server/);
  assert.match(text, /https:\/\/proxy\.example\/www\.boomlings\.com\/database\/getGJLevels21\.php/);
  assert.match(text, /github\.com\/genizy\/gd-webport-server/);
});

test('OPTIONS preflight returns 204 with CORS headers', async () => {
  const f = mockFetch();
  const res = await run('/www.boomlings.com/database/x.php', {
    method: 'OPTIONS',
    headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, x-custom' },
  }, { fetch: f });
  assert.equal(res.status, 204);
  assert.equal(f.calls.length, 0);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-methods'), /POST/);
  assert.equal(res.headers.get('access-control-allow-headers'), 'content-type, x-custom');
});

test('request headers: proxy/hop-by-hop/identity headers are stripped, others kept', async () => {
  const f = mockFetch();
  await run('/www.boomlings.com/x', {
    headers: {
      accept: '*/*',
      'content-type': 'text/plain',
      'x-custom': 'keep',
      connection: 'keep-alive, x-hop',
      'x-hop': 'drop',
      'keep-alive': 'timeout=5',
      'proxy-authorization': 'secret',
      te: 'trailers',
      upgrade: 'h2c',
      origin: 'https://game.example',
      referer: 'https://game.example/play',
      cookie: 'a=b',
      'cf-connecting-ip': '1.2.3.4',
      'cf-ray': 'abc',
      'x-forwarded-for': '1.2.3.4',
      'x-forwarded-proto': 'https',
      'x-real-ip': '1.2.3.4',
      forwarded: 'for=1.2.3.4',
      via: '1.1 something',
      'cdn-loop': 'cloudflare',
      'x-vercel-id': 'v',
      'x-nf-request-id': 'n',
      'x-netlify-foo': 'n',
    },
  }, { fetch: f });
  const sent = f.calls[0].init.headers;
  assert.deepEqual([...sent.keys()].sort(), ['accept', 'content-type', 'x-custom']);
  assert.equal(sent.get('x-custom'), 'keep');
  assert.equal(f.calls[0].init.redirect, 'manual');
});

test('User-Agent: none added when absent, passed through exactly when present', async () => {
  const f = mockFetch();
  await run('/www.boomlings.com/x', {}, { fetch: f });
  assert.equal(f.calls[0].init.headers.has('user-agent'), false);
  await run('/www.boomlings.com/x', { headers: { 'User-Agent': 'Mozilla/5.0 (Test) GD/2.2091' } }, { fetch: f });
  assert.equal(f.calls[1].init.headers.get('user-agent'), 'Mozilla/5.0 (Test) GD/2.2091');
});

test('POST body and query string are forwarded', async () => {
  const f = mockFetch();
  const form = 'gameVersion=22&binaryVersion=45&secret=Wmfd2893gb7&type=0&str=';
  const res = await run('/www.boomlings.com/database/getGJLevels21.php?x=1&y=a%20b&z', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(form.length) },
    body: form,
  }, { fetch: f });
  assert.equal(res.status, 200);
  const { url, init } = f.calls[0];
  assert.equal(url, 'https://www.boomlings.com/database/getGJLevels21.php?x=1&y=a%20b&z');
  assert.equal(init.method, 'POST');
  assert.equal(new TextDecoder().decode(init.body), form);
  assert.equal(init.headers.has('content-length'), false);
});

test('GET is retried once on 429/502/503/504 and on network errors', async () => {
  for (const status of [429, 502, 503, 504]) {
    const f = mockFetch((u, i, n) => new Response(n === 1 ? 'slow down' : 'ok', { status: n === 1 ? status : 200 }));
    const res = await run('/www.boomlings.com/x', {}, { fetch: f });
    assert.equal(f.calls.length, 2, String(status));
    assert.equal(res.status, 200);
  }
  const flaky = mockFetch((u, i, n) => {
    if (n === 1) throw new TypeError('fetch failed');
    return new Response('ok');
  });
  assert.equal((await run('/www.boomlings.com/x', {}, { fetch: flaky })).status, 200);
  assert.equal(flaky.calls.length, 2);

  // Only one retry.
  const always = mockFetch(() => new Response('no', { status: 429 }));
  assert.equal((await run('/www.boomlings.com/x', {}, { fetch: always })).status, 429);
  assert.equal(always.calls.length, 2);

  const down = mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  assert.equal((await run('/www.boomlings.com/x', {}, { fetch: down })).status, 502);
  assert.equal(down.calls.length, 2);
});

test('POST is never retried', async () => {
  const f = mockFetch(() => new Response('rate limited', { status: 429 }));
  const res = await run('/www.boomlings.com/database/uploadGJComment21.php', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'a=1',
  }, { fetch: f });
  assert.equal(res.status, 429);
  assert.equal(f.calls.length, 1);

  const failing = mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  const res2 = await run('/www.boomlings.com/x', { method: 'POST', body: 'a=1' }, { fetch: failing });
  assert.equal(res2.status, 502);
  assert.equal(failing.calls.length, 1);
});

test('upstream timeout gives 504 and is not retried', async () => {
  const hang = mockFetch((u, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const res = await run('/www.boomlings.com/x', {}, { fetch: hang, timeoutMs: 20 });
  assert.equal(res.status, 504);
  assert.equal(hang.calls.length, 1);
});

test('redirect Location: allowlisted targets are rewritten to proxy form, others unchanged', async () => {
  const cases = [
    ['https://audio.ngfiles.com/123000/123456_song.mp3?f=1', `${BASE}/audio.ngfiles.com/123000/123456_song.mp3?f=1`],
    ['/database/other.php?q=2', `${BASE}/www.boomlings.com/database/other.php?q=2`],
    ['http://WWW.Newgrounds.com/audio/listen/1', `${BASE}/www.newgrounds.com/audio/listen/1`],
    ['https://evil.example/x', 'https://evil.example/x'],
    ['https://www.boomlings.com:444/x', 'https://www.boomlings.com:444/x'],
  ];
  for (const [location, expected] of cases) {
    const f = mockFetch(() => new Response(null, { status: 302, headers: { location } }));
    const res = await run('/www.boomlings.com/database/x.php', {}, { fetch: f });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), expected, location);
  }
  // GD_PROXY_PUBLIC_URL overrides the origin used for rewriting.
  const f = mockFetch(() => new Response(null, { status: 301, headers: { location: 'https://github.com/a' } }));
  const res = await run('/github.com/b', {}, { fetch: f }, { GD_PROXY_PUBLIC_URL: 'https://public.example/' });
  assert.equal(res.headers.get('location'), 'https://public.example/github.com/a');
});

test('response headers: CORS added, set-cookie and hop-by-hop dropped, decoded encoding stripped', async () => {
  const f = mockFetch(() => new Response('hello', {
    status: 200,
    headers: {
      'content-type': 'text/plain',
      'content-encoding': 'gzip',
      'content-length': '999',
      'set-cookie': 'session=1',
      'keep-alive': 'timeout=5',
      'access-control-allow-origin': 'https://only.example',
      vary: 'Accept-Encoding',
      'x-upstream': 'yes',
    },
  }));
  const res = await run('/www.boomlings.com/x', {}, { fetch: f });
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('access-control-expose-headers'), '*');
  assert.equal(res.headers.get('vary'), 'Accept-Encoding, Origin');
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(res.headers.get('keep-alive'), null);
  assert.equal(res.headers.get('content-encoding'), null);
  assert.equal(res.headers.get('content-length'), null);
  assert.equal(res.headers.get('x-upstream'), 'yes');
  assert.equal(await res.text(), 'hello');

  // With a raw (non-decoding) upstream the encoding headers are kept.
  const raw = await run('/www.boomlings.com/x', {}, { fetch: f, bodyDecoded: false });
  assert.equal(raw.headers.get('content-encoding'), 'gzip');
  assert.equal(raw.headers.get('content-length'), '999');

  // Without content-encoding, content-length is kept even when decoding.
  const plain = mockFetch(() => new Response('abc', { headers: { 'content-length': '3' } }));
  assert.equal((await run('/audio.ngfiles.com/x.mp3', {}, { fetch: plain })).headers.get('content-length'), '3');
});

test('Cloudflare: cf caching only for immutable audio hosts', async () => {
  const f = mockFetch();
  await run('/audio.ngfiles.com/1/song.mp3', {}, { fetch: f, cloudflare: true });
  await run('/geometrydashfiles.b-cdn.net/music/1.ogg', {}, { fetch: f, cloudflare: true });
  await run('/www.boomlings.com/database/getGJSongInfo.php', {}, { fetch: f, cloudflare: true });
  await run('/audio.ngfiles.com/1/song.mp3', {}, { fetch: f });
  assert.deepEqual(f.calls[0].init.cf, { cacheEverything: true, cacheTtl: 86400 });
  assert.deepEqual(f.calls[1].init.cf, { cacheEverything: true, cacheTtl: 86400 });
  assert.equal(f.calls[2].init.cf, undefined);
  assert.equal(f.calls[3].init.cf, undefined);
});

test('Vercel: original path and query are rebuilt from __path, which is not forwarded', async () => {
  const f = mockFetch();
  const opts = { fetch: f, vercel: true };
  await run('/api/proxy?__path=www.boomlings.com%2Fdatabase%2FgetGJLevels21.php&type=2&str=a%2Bb', {}, opts);
  assert.equal(f.calls[0].url, 'https://www.boomlings.com/database/getGJLevels21.php?type=2&str=a%2Bb');

  await run('/api/proxy?type=2&__path=www.boomlings.com/database/x.php', {}, opts);
  assert.equal(f.calls[1].url, 'https://www.boomlings.com/database/x.php?type=2');

  // Health and info pages through the rewrite.
  const health = await run('/api/proxy?__path=__gd-webport-server', {}, opts);
  assert.equal((await health.json()).service, 'gd-webport-server');
  assert.match(await (await run('/api/proxy?__path=', {}, opts)).text(), /gd-webport-server/);

  // Rebuilt paths still go through the allowlist and dot-segment normalisation.
  assert.equal((await run('/api/proxy?__path=www.boomlings.com/../evil.com/x', {}, opts)).status, 403);
  assert.equal((await run('/api/proxy?__path=a&__path=b', {}, opts)).status, 400);

  // A request that was not rewritten is handled as-is.
  await run('/www.boomlings.com/y.php?k=v', {}, opts);
  assert.equal(f.calls.at(-1).url, 'https://www.boomlings.com/y.php?k=v');
  assert.equal(f.calls.length, 3);

  // __path has no special meaning outside Vercel mode.
  await run('/www.boomlings.com/z.php?__path=x', {}, { fetch: f });
  assert.equal(f.calls.at(-1).url, 'https://www.boomlings.com/z.php?__path=x');
});

test('unsupported methods on proxied paths are rejected', async () => {
  const f = mockFetch();
  const res = await run('/www.boomlings.com/x', { method: 'PROPFIND' }, { fetch: f });
  assert.equal(res.status, 405);
  assert.equal(f.calls.length, 0);
});
