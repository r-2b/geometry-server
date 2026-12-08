
import { handle } from '../src/core.js';

export const config = { runtime: 'edge' };

export default function proxy(request) {
  return handle(request, process.env, { vercel: true });
}
