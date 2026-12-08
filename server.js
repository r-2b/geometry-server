#!/usr/bin/env node
// Node.js 18+ adapter: node:http server <-> Web Request/Response, streaming both
// ways. Upstream requests go through node:https (src/node-fetch.js) so no
// User-Agent is ever added. Also works under Bun (`bun server.js`).
//
//   PORT=8787 node server.js

import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { handle } from './src/core.js';
import { createNodeFetch, nodeStreamToWeb } from './src/node-fetch.js';

const VALID_HOST_HEADER = /^[A-Za-z0-9.\-:[\]]+$/;

function firstToken(value) {
  if (Array.isArray(value)) value = value[0];
  return typeof value === 'string' ? value.split(',')[0].trim().toLowerCase() : '';
}

function toWebRequest(req, signal) {
  // Only origin-form request targets ("/path?query").
  if (!req.url || !req.url.startsWith('/')) return null;
  const proto = firstToken(req.headers['x-forwarded-proto']) === 'https' ? 'https' : 'http';
  const hostHeader = req.headers.host && VALID_HOST_HEADER.test(req.headers.host) ? req.headers.host : 'localhost';
  let url;
  try {
    // Concatenate rather than resolve, so "//host/x" stays a path.
    url = new URL(`${proto}://${hostHeader}${req.url}`);
  } catch {
    return null;
  }
  const headers = new Headers();
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    try {
      headers.append(raw[i], raw[i + 1]);
    } catch {
      // skip headers the Headers class refuses
    }
  }
  const method = (req.method || 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  if (!hasBody) req.resume();
  return new Request(url, {
    method,
    headers,
    body: hasBody ? nodeStreamToWeb(req) : undefined,
    duplex: 'half',
    signal,
  });
}

async function sendWebResponse(res, response) {
  const headers = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  try {
    await pipeline(Readable.fromWeb(response.body), res);
  } catch {
    // Client went away or upstream failed mid-stream; pipeline already tore
    // down both sides.
  }
}

/**
 * @param {object} [options]
 * @param {object} [options.env]       environment (default process.env)
 * @param {object} [options.upstream]  TEST ONLY: connect all upstream requests
 *                                     to this {protocol, hostname, port}
 * Other options are passed to core.handle (retryDelayMs, timeoutMs, ...).
 */
export function createServer({ env = process.env, upstream, ...coreOptions } = {}) {
  const fetchImpl = createNodeFetch({ connectTo: upstream });
  return http.createServer(async (req, res) => {
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      let request;
      try {
        request = toWebRequest(req, abort.signal);
      } catch {
        request = null;
      }
      if (!request) {
        res.writeHead(400, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ error: 'bad request' }));
        return;
      }
      const response = await handle(request, env, { ...coreOptions, fetch: fetchImpl, bodyDecoded: false });
      await sendWebResponse(res, response);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ error: 'internal error' }));
      } else {
        res.destroy();
      }
    }
  });
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const entry = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const port = Number(process.env.PORT) || 8787;
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`gd-webport-server listening on http://${host}:${port}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
