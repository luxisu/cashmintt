// Cashmint Worker: /api/* runs the server code, everything else is served from public/.
// The scheduled handler runs every 2 minutes (see wrangler.toml) to detect crypto payouts on the blockchain.
import { onRequest, scheduled } from './src/api.js';

let VER = null;
async function assetVersion(env, url) {
  if (VER) return VER;
  try {
    const [js, css] = await Promise.all(['/app.js', '/app.css'].map((p) => env.ASSETS.fetch(new Request(new URL(p, url))).then((r) => r.text())));
    let h = 2166136261; const t = js + css;
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    VER = (h >>> 0).toString(36);
  } catch (e) { VER = String(Date.now()); }
  return VER;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return onRequest({ request, env, params: { path: url.pathname.slice(5).split('/').filter(Boolean) } });
    }
    const res = await env.ASSETS.fetch(request);
    // Stamp app.js / app.css with a version so browsers always load the newest build after a deploy.
    if ((res.headers.get('content-type') || '').includes('text/html')) {
      const v = await assetVersion(env, url);
      const html = (await res.text()).replace('href="/app.css"', 'href="/app.css?v=' + v + '"').replace('src="/app.js"', 'src="/app.js?v=' + v + '"');
      const h = new Headers(res.headers); h.set('cache-control', 'no-cache'); h.delete('content-length'); h.delete('etag');
      return new Response(html, { status: res.status, headers: h });
    }
    return res;
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduled(env));
  },
};
