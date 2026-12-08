
import { handle } from '../../src/core.js';

const ENV_KEYS = ['GD_PROXY_HOSTS', 'GD_PROXY_EXTRA_HOSTS', 'GD_PROXY_PUBLIC_URL'];

export default function proxy(request) {
  const env = {};
  for (const key of ENV_KEYS) {
    const value = Netlify.env.get(key);
    if (value !== undefined) env[key] = value;
  }
  return handle(request, env);
}

export const config = { path: '/*' };
