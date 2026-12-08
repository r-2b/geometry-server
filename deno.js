// Deno / Deno Deploy adapter.
//   deno run --allow-net --allow-env deno.js
// Note: Deno's fetch adds "User-Agent: Deno/<version>" when none is set, which
// boomlings.com rejects. See README ("User-Agent behaviour").
import { handle } from './src/core.js';

const ENV_KEYS = ['GD_PROXY_HOSTS', 'GD_PROXY_EXTRA_HOSTS', 'GD_PROXY_PUBLIC_URL'];
const env = {};
for (const key of ENV_KEYS) {
  const value = Deno.env.get(key);
  if (value !== undefined) env[key] = value;
}

const port = Number(Deno.env.get('PORT')) || 8787;
Deno.serve({ port }, (request) => handle(request, env));
