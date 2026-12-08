export const SERVICE = 'gd-webport-server';
export const VERSION = 1;
export const REPO_URL = 'https://github.com/genizy/gd-webport-server';
export const HEALTH_PATH = '/__gd-webport-server';

export const DEFAULT_HOSTS = Object.freeze([
  'www.boomlings.com',
  'boomlings.com',
  'geometrydashfiles.b-cdn.net',
  'audio.ngfiles.com',
  'www.newgrounds.com',
  'newgrounds.com',
  'globed.dev',
  'levelthumbs.prevter.me',
  'api.geode-sdk.org',
  'geode-sdk.org',
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'prevter.github.io',
  'api.songfilehub.com',
  'songfilehub.com',
]);

export const DEFAULT_SUFFIXES = Object.freeze([
  '.globed.dev',
  '.geode-sdk.org',
  '.githubusercontent.com',
  '.ngfiles.com',
]);

export const CACHEABLE_HOSTS = Object.freeze([
  'geometrydashfiles.b-cdn.net',
  'audio.ngfiles.com',
  'levelthumbs.prevter.me',
]);

const UPSTREAM_TIMEOUT_MS = 30_000;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

const BUFFER_BODY_LIMIT = 1024 * 1024;
const PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
];
const STRIP_REQUEST = new Set([
  ...HOP_BY_HOP,
  'host',
  'origin',
  'referer',
  'cookie',
  'content-length',
  'x-real-ip',
  'forwarded',
  'via',
  'cdn-loop',
  'true-client-ip',
]);
const STRIP_REQUEST_PREFIXES = ['proxy-', 'cf-', 'x-forwarded-', 'x-vercel-', 'x-nf-', 'x-netlify-'];
const STRIP_RESPONSE = new Set([...HOP_BY_HOP, 'set-cookie', 'set-cookie2', 'alt-svc']);
const STRIP_RESPONSE_PREFIXES = ['access-control-'];

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': '*',
};

export function normalizeHost(raw) {
  if (typeof raw !== 'string') return null;
  let host = raw.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.length > 253) return null;
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) return null;
  }
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) return null;
  return host;
}

function parseHostList(value) {
  const hosts = [];
  const suffixes = [];
  for (const entry of String(value).split(',')) {
    const item = entry.trim().toLowerCase();
    if (!item) continue;
    if (item.startsWith('.')) {
      const name = normalizeHost(item.slice(1));
      if (name && !suffixes.includes('.' + name)) suffixes.push('.' + name);
    } else {
      const name = normalizeHost(item);
      if (name && !hosts.includes(name)) hosts.push(name);
    }
  }
  return { hosts, suffixes };
}

export function getAllowlist(env = {}) {
  env = env || {};
  const replace = typeof env.GD_PROXY_HOSTS === 'string' ? env.GD_PROXY_HOSTS.trim() : '';
  const base = replace
    ? parseHostList(replace)
    : { hosts: [...DEFAULT_HOSTS], suffixes: [...DEFAULT_SUFFIXES] };
  const extraRaw = typeof env.GD_PROXY_EXTRA_HOSTS === 'string' ? env.GD_PROXY_EXTRA_HOSTS : '';
  if (extraRaw.trim()) {
    const extra = parseHostList(extraRaw);
    for (const h of extra.hosts) if (!base.hosts.includes(h)) base.hosts.push(h);
    for (const s of extra.suffixes) if (!base.suffixes.includes(s)) base.suffixes.push(s);
  }
  return base;
}

export function isAllowed(host, allowlist) {
  if (!host) return false;
  if (allowlist.hosts.includes(host)) return true;
  return allowlist.suffixes.some((suffix) => host.endsWith(suffix));
}

export function vercelOriginalPath(url) {
  const raw = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  const keep = [];
  let value = null;
  let count = 0;
  if (raw) {
    for (const part of raw.split('&')) {
      const eq = part.indexOf('=');
      const key = eq === -1 ? part : part.slice(0, eq);
      if (key === '__path') {
        count++;
        value = eq === -1 ? '' : part.slice(eq + 1);
      } else {
        keep.push(part);
      }
    }
  }
  if (count === 0) return { pathname: url.pathname, search: url.search };
  if (count > 1) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  const safe = '/' + decoded.replace(/^\/+/, '').replace(/\?/g, '%3F').replace(/#/g, '%23');
  const reparsed = new URL(safe, 'https://vercel.invalid');
  return { pathname: reparsed.pathname, search: keep.length ? '?' + keep.join('&') : '' };
}

function withCors(headers) {
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  const vary = headers.get('vary');
  if (!vary) {
    headers.set('vary', 'Origin');
  } else if (vary.trim() !== '*' && !vary.toLowerCase().split(',').some((p) => p.trim() === 'origin')) {
    headers.set('vary', vary + ', Origin');
  }
  return headers;
}

function json(status, body, method = 'GET') {
  const headers = withCors(new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }));
  return new Response(method === 'HEAD' ? null : JSON.stringify(body), { status, headers });
}

function jsonError(status, error, extra = {}, method = 'GET') {
  return json(status, { error, ...extra }, method);
}

function connectionTokens(headers) {
  const value = headers.get('connection');
  if (!value) return new Set();
  return new Set(value.toLowerCase().split(',').map((t) => t.trim()).filter(Boolean));
}

export function filterRequestHeaders(incoming) {
  const extra = connectionTokens(incoming);
  const out = new Headers();
  for (const [name, value] of incoming) {
    const key = name.toLowerCase();
    if (STRIP_REQUEST.has(key) || extra.has(key)) continue;
    if (STRIP_REQUEST_PREFIXES.some((p) => key.startsWith(p))) continue;
    out.append(key, value);
  }
  return out;
}

export function filterResponseHeaders(incoming) {
  const extra = connectionTokens(incoming);
  const out = new Headers();
  for (const [name, value] of incoming) {
    const key = name.toLowerCase();
    if (STRIP_RESPONSE.has(key) || extra.has(key)) continue;
    if (STRIP_RESPONSE_PREFIXES.some((p) => key.startsWith(p))) continue;
    out.append(key, value);
  }
  return out;
}

function rewriteLocation(location, base, allowlist, proxyOrigin) {
  let target;
  try {
    target = new URL(location, base);
  } catch {
    return location;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return location;
  if (target.port || target.username || target.password) return location;
  const host = normalizeHost(target.hostname);
  if (!host || !isAllowed(host, allowlist)) return location;
  return `${proxyOrigin}/${host}${target.pathname}${target.search}${target.hash}`;
}

function infoPage(origin, allowlist) {
  return [
    `${SERVICE} v${VERSION}`,
    '',
    'HTTPS reverse proxy for the browser port of Geometry Dash (and its Geode mods).',
    'It forwards requests to an allowlist of Geometry Dash related hosts so the',
    "game's traffic does not all come from one rate-limited IP.",
    '',
    'URL format:',
    `  ${origin}/<host>/<path>?<query>   ->   https://<host>/<path>?<query>`,
    '',
    'Example:',
    `  ${origin}/www.boomlings.com/database/getGJLevels21.php`,
    '',
    `Health check (JSON): ${origin}${HEALTH_PATH}`,
    '',
    `Allowed hosts: ${allowlist.hosts.join(', ')}`,
    `Allowed suffixes: ${allowlist.suffixes.join(', ')}`,
    '',
    `Source: ${REPO_URL}`,
    '',
  ].join('\n');
}

function preflight(request) {
  const headers = withCors(new Headers());
  headers.set('access-control-allow-methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set('access-control-allow-headers', request.headers.get('access-control-request-headers') || '*');
  headers.set('access-control-max-age', '86400');
  headers.set('vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  return new Response(null, { status: 204, headers });
}

class UpstreamTimeout extends Error {
  constructor() {
    super('upstream timed out');
    this.name = 'UpstreamTimeout';
  }
}
async function fetchWithTimeout(doFetch, url, init, ms, clientSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort();
    else clientSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  try {
    return await doFetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) throw new UpstreamTimeout();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function discard(response) {
  try {
    const p = response.body && response.body.cancel();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    // ignore
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function handle(request, env = {}, options = {}) {
  env = env || {};
  options = options || {};
  const method = String(request.method || 'GET').toUpperCase();

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return jsonError(400, 'bad request url');
  }

  let pathname = url.pathname;
  let search = url.search;
  if (options.vercel) {
    const original = vercelOriginalPath(url);
    if (!original) return jsonError(400, 'bad __path parameter');
    ({ pathname, search } = original);
  }

  if (method === 'OPTIONS') return preflight(request);

  const allowlist = getAllowlist(env);
  const publicUrl = options.publicOrigin || (typeof env.GD_PROXY_PUBLIC_URL === 'string' ? env.GD_PROXY_PUBLIC_URL.trim() : '');
  const proxyOrigin = (publicUrl || url.origin).replace(/\/+$/, '');

  if (pathname === HEALTH_PATH || pathname === HEALTH_PATH + '/') {
    if (method !== 'GET' && method !== 'HEAD') return jsonError(405, 'method not allowed', {}, method);
    return json(200, { service: SERVICE, version: VERSION, hosts: allowlist.hosts, suffixes: allowlist.suffixes }, method);
  }

  const trimmed = pathname.replace(/^\/+/, '');
  if (trimmed === '') {
    if (method !== 'GET' && method !== 'HEAD') return jsonError(405, 'method not allowed', {}, method);
    const headers = withCors(new Headers({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }));
    return new Response(method === 'HEAD' ? null : infoPage(proxyOrigin, allowlist), { status: 200, headers });
  }

  const slash = trimmed.indexOf('/');
  const rawHost = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const rest = slash === -1 ? '/' : trimmed.slice(slash);
  const host = normalizeHost(rawHost);
  if (!host || !isAllowed(host, allowlist)) {
    return jsonError(403, 'host not allowed', { host: rawHost.slice(0, 255) }, method);
  }
  if (!PROXY_METHODS.has(method)) return jsonError(405, 'method not allowed', {}, method);

  let target;
  try {
    target = new URL(`https://${host}${rest}${search}`);
  } catch {
    return jsonError(400, 'bad upstream url', {}, method);
  }
  if (target.protocol !== 'https:' || target.hostname !== host || target.port || target.username || target.password) {
    return jsonError(403, 'host not allowed', { host: rawHost.slice(0, 255) }, method);
  }

  const headers = filterRequestHeaders(request.headers);
  const init = { method, headers, redirect: 'manual' };

  if (method !== 'GET' && method !== 'HEAD' && request.body) {
    const declared = request.headers.get('content-length');
    const length = declared === null ? NaN : Number(declared);
    if (Number.isFinite(length) && length >= 0 && length <= BUFFER_BODY_LIMIT) {
      init.body = await request.arrayBuffer();
    } else {
      init.body = request.body;
      init.duplex = 'half';
    }
  }

  if (options.cloudflare && method === 'GET' && CACHEABLE_HOSTS.includes(host)) {
    init.cf = { cacheEverything: true, cacheTtl: 86400 };
  }

  const doFetch = options.fetch || ((input, fetchInit) => fetch(input, fetchInit));
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const canRetry = method === 'GET' && options.retry !== false;
  const retryDelay = () => options.retryDelayMs ?? 400 + Math.floor(Math.random() * 400);
  const clientSignal = request.signal;

  let upstream;
  for (let attempt = 0; ; attempt++) {
    const mayRetry = canRetry && attempt === 0;
    try {
      const res = await fetchWithTimeout(doFetch, target.href, init, timeoutMs, clientSignal);
      if (mayRetry && RETRY_STATUSES.has(res.status)) {
        discard(res);
        await sleep(retryDelay());
        continue;
      }
      upstream = res;
      break;
    } catch (err) {
      const timedOut = err instanceof UpstreamTimeout;
      if (clientSignal && clientSignal.aborted) return jsonError(499, 'client closed request', {}, method);
      if (mayRetry && !timedOut) {
        await sleep(retryDelay());
        continue;
      }
      return jsonError(timedOut ? 504 : 502, timedOut ? 'upstream timed out' : 'upstream request failed', { host }, method);
    }
  }

  const status = upstream.status;
  if (status < 200 || status > 599) {
    discard(upstream);
    return jsonError(502, 'bad upstream status', { host }, method);
  }

  const outHeaders = filterResponseHeaders(upstream.headers);
  const encoding = upstream.headers.get('content-encoding');
  if (encoding && encoding.trim().toLowerCase() !== 'identity' && options.bodyDecoded !== false) {
    outHeaders.delete('content-encoding');
    outHeaders.delete('content-length');
  }

  const location = upstream.headers.get('location');
  if (location && status >= 300 && status < 400) {
    outHeaders.set('location', rewriteLocation(location, target, allowlist, proxyOrigin));
  }

  withCors(outHeaders);

  const nullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
  if (nullBody) discard(upstream);
  return new Response(nullBody ? null : upstream.body, {
    status,
    statusText: upstream.statusText || undefined,
    headers: outHeaders,
  });
}

export default { handle };
