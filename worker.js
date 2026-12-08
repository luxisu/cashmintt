// Cashmint Worker: /api/* runs the server code, everything else is served from public/.
// The scheduled handler runs every 2 minutes (see wrangler.toml) to detect crypto payouts on the blockchain.
import { onRequest, scheduled } from './src/api.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return onRequest({ request, env, params: { path: url.pathname.slice(5).split('/').filter(Boolean) } });
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduled(env));
  },
};
