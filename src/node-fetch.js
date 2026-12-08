import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

const agents = {
  https: new https.Agent({ keepAlive: true, maxSockets: 128 }),
  http: new http.Agent({ keepAlive: true, maxSockets: 128 }),
};

export function nodeStreamToWeb(source) {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream(
    {
      async pull(controller) {
        const { value, done } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(typeof value === 'string' ? new TextEncoder().encode(value) : value);
      },
      cancel() {
        source.destroy();
      },
    },
    { highWaterMark: 0 },
  );
}

export function createNodeFetch({ connectTo } = {}) {
  return function nodeFetch(input, init = {}) {
    let url;
    try {
      url = new URL(String(input));
    } catch (err) {
      return Promise.reject(err);
    }
    if (url.protocol !== 'https:') return Promise.reject(new TypeError('only https upstreams are supported'));

    const method = String(init.method || 'GET').toUpperCase();
    const headers = {};
    new Headers(init.headers || {}).forEach((value, name) => {
      headers[name] = value;
    });
    headers.host = url.host;

    let body = init.body ?? null;
    if (body instanceof ArrayBuffer) body = Buffer.from(body);
    else if (ArrayBuffer.isView(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    else if (typeof body === 'string') body = Buffer.from(body);
    if (Buffer.isBuffer(body)) headers['content-length'] = String(body.length);

    const plain = Boolean(connectTo) && connectTo.protocol === 'http:';
    const options = {
      method,
      headers,
      hostname: connectTo ? connectTo.hostname : url.hostname,
      port: connectTo ? connectTo.port : url.port || 443,
      path: url.pathname + url.search,
      agent: plain ? agents.http : agents.https,
      signal: init.signal,
    };
    if (!plain) options.servername = url.hostname;

    return new Promise((resolve, reject) => {
      const req = (plain ? http : https).request(options, (res) => {
        try {
          const responseHeaders = new Headers();
          const raw = res.rawHeaders;
          for (let i = 0; i < raw.length; i += 2) {
            try {
              responseHeaders.append(raw[i], raw[i + 1]);
            } catch {
              // skip headers the Headers class refuses
            }
          }
          const status = res.statusCode;
          const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
          if (noBody) res.resume();
          resolve(new Response(noBody ? null : nodeStreamToWeb(res), { status, headers: responseHeaders }));
        } catch (err) {
          res.destroy();
          reject(err);
        }
      });
      req.on('error', reject);
      if (body && !Buffer.isBuffer(body)) {
        const upload = Readable.fromWeb(body);
        upload.on('error', (err) => req.destroy(err));
        upload.pipe(req);
      } else {
        req.end(body || undefined);
      }
    });
  };
}
