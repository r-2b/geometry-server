// Node adapter tests: the real server.js handler, node:https-style upstream
// redirected (test-only option) to a local echo server. No external network.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createServer } from '../server.js';

const BIG_BYTES = 24 * 1024 * 1024;
let upstream;
let proxy;
let proxyPort;
let flakyCount = 0;
let postCount = 0;

function bigChunk(i) {
  return Buffer.alloc(64 * 1024, i % 251);
}

function startEcho() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://upstream.invalid');
    if (url.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(BIG_BYTES) });
      let i = 0;
      const total = BIG_BYTES / (64 * 1024);
      const write = () => {
        while (i < total) {
          const ok = res.write(bigChunk(i++));
          if (!ok) return res.once('drain', write);
        }
        res.end();
      };
      write();
      return;
    }
    if (url.pathname === '/gzip') {
      const body = zlib.gzipSync(Buffer.from('compressed hello'));
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': String(body.length) });
      res.end(body);
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: 'https://audio.ngfiles.com/1000/song.mp3?x=1', 'set-cookie': 'a=b' });
      res.end();
      return;
    }
    if (url.pathname === '/flaky') {
      flakyCount++;
      res.writeHead(flakyCount === 1 ? 429 : 200, { 'content-type': 'text/plain' });
      res.end(flakyCount === 1 ? 'slow down' : 'ok');
      return;
    }
    if (url.pathname === '/post-429') {
      postCount++;
      req.resume();
      req.on('end', () => {
        res.writeHead(429);
        res.end('no');
      });
      return;
    }
    // Default: echo what arrived.
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const headers = {};
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers[req.rawHeaders[i].toLowerCase()] = req.rawHeaders[i + 1];
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'tracking=1', 'x-echo': '1' });
      res.end(JSON.stringify({ method: req.method, url: req.url, headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
  });
}

// Plain node:http client: unlike fetch it sends no User-Agent of its own.
function request(path, { method = 'GET', headers = {}, body, hash = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path, method, headers, agent: false }, (res) => {
      const digest = crypto.createHash('sha256');
      const chunks = [];
      let length = 0;
      res.on('data', (c) => {
        length += c.length;
        if (hash) digest.update(c);
        else chunks.push(c);
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: hash ? null : Buffer.concat(chunks),
        length,
        sha256: hash ? digest.digest('hex') : null,
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

before(async () => {
  upstream = startEcho();
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  proxy = createServer({
    env: {},
    upstream: { protocol: 'http:', hostname: '127.0.0.1', port: upstream.address().port },
    retryDelayMs: 5,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  proxyPort = proxy.address().port;
});

after(async () => {
  proxy.closeAllConnections?.();
  upstream.closeAllConnections?.();
  await new Promise((r) => proxy.close(r));
  await new Promise((r) => upstream.close(r));
});

test('node: no User-Agent reaches the upstream when the client sent none', async () => {
  const res = await request('/www.boomlings.com/database/getGJLevels21.php');
  assert.equal(res.status, 200);
  const echo = JSON.parse(res.body);
  assert.equal('user-agent' in echo.headers, false, JSON.stringify(echo.headers));
  assert.equal(echo.headers.host, 'www.boomlings.com');
  assert.equal(echo.url, '/database/getGJLevels21.php');
});

test('node: client User-Agent is passed through exactly', async () => {
  const ua = 'Mozilla/5.0 (X11; Linux x86_64) Test/1.2.3';
  const res = await request('/api.geode-sdk.org/v1/mods', { headers: { 'User-Agent': ua } });
  assert.equal(JSON.parse(res.body).headers['user-agent'], ua);
});

test('node: POST body, content-length and query are forwarded; proxy headers stripped', async () => {
  const form = 'gameVersion=22&binaryVersion=45&secret=Wmfd2893gb7&str=abc';
  const res = await request('/www.boomlings.com/database/getGJLevels21.php?a=1&b=x%20y', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(form)),
      'x-forwarded-for': '9.9.9.9',
      'cf-connecting-ip': '9.9.9.9',
      cookie: 'a=b',
      origin: 'https://game.example',
      referer: 'https://game.example/',
    },
    body: form,
  });
  assert.equal(res.status, 200);
  const echo = JSON.parse(res.body);
  assert.equal(echo.method, 'POST');
  assert.equal(echo.url, '/database/getGJLevels21.php?a=1&b=x%20y');
  assert.equal(echo.body, form);
  assert.equal(echo.headers['content-length'], String(Buffer.byteLength(form)));
  assert.equal(echo.headers['transfer-encoding'], undefined);
  for (const h of ['x-forwarded-for', 'cf-connecting-ip', 'cookie', 'origin', 'referer', 'user-agent']) {
    assert.equal(echo.headers[h], undefined, h);
  }
  assert.equal(res.headers['access-control-allow-origin'], '*');
  assert.equal(res.headers['set-cookie'], undefined);
  assert.equal(res.headers['x-echo'], '1');
});

test('node: chunked (unknown length) POST body is streamed through', async () => {
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/www.boomlings.com/x.php', method: 'POST', agent: false }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))));
    });
    req.on('error', reject);
    req.write('part1&');
    req.end('part2');
  });
  assert.equal(res.body, 'part1&part2');
});

test('node: disallowed host is 403 and never reaches upstream', async () => {
  const res = await request('/example.com/x');
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, 'host not allowed');
});

test('node: health JSON and preflight', async () => {
  const health = await request('/__gd-webport-server');
  assert.equal(health.status, 200);
  const body = JSON.parse(health.body);
  assert.equal(body.service, 'gd-webport-server');
  assert.equal(body.version, 1);
  const pre = await request('/www.boomlings.com/x', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], '*');
});

test('node: redirect Location to an allowlisted host is rewritten', async () => {
  const res = await request('/www.newgrounds.com/redirect', { headers: { host: 'gd-proxy.example:8787' } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, 'http://gd-proxy.example:8787/audio.ngfiles.com/1000/song.mp3?x=1');
  assert.equal(res.headers['set-cookie'], undefined);
});

test('node: GET retried once on 429, POST not retried', async () => {
  flakyCount = 0;
  const res = await request('/www.boomlings.com/flaky');
  assert.equal(res.status, 200);
  assert.equal(flakyCount, 2);

  postCount = 0;
  const post = await request('/www.boomlings.com/post-429', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '3' },
    body: 'a=1',
  });
  assert.equal(post.status, 429);
  assert.equal(postCount, 1);
});

test('node: compressed upstream bodies are forwarded raw with their encoding headers', async () => {
  const res = await request('/www.boomlings.com/gzip', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(Number(res.headers['content-length']), res.body.length);
  assert.equal(zlib.gunzipSync(res.body).toString(), 'compressed hello');
});

test('node: multi-MB body streams through intact', async () => {
  const expected = crypto.createHash('sha256');
  for (let i = 0; i < BIG_BYTES / (64 * 1024); i++) expected.update(bigChunk(i));
  const res = await request('/audio.ngfiles.com/big', { hash: true });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-length'], String(BIG_BYTES));
  assert.equal(res.length, BIG_BYTES);
  assert.equal(res.sha256, expected.digest('hex'));
});
