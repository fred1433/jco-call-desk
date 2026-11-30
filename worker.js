// Serves site/ under https://theaipipe.com/demos/jco-call-desk/ and routes each visit to its own Durable Object.
export { CallDesk } from './src/do.js';

const BASE = '/demos/jco-call-desk';
const ROBOTS = 'noindex, nofollow';
const API = /^\/api\/s\/([a-z0-9]{8,32})\/(ws|twilio\/[a-z-]+|lab\/[a-z]+)$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === BASE) return Response.redirect(`${url.origin}${BASE}/`, 308);
    if (!url.pathname.startsWith(BASE + '/')) return new Response('Not found', { status: 404 });
    const path = url.pathname.slice(BASE.length) || '/';

    if (path.startsWith('/api/')) {
      const m = API.exec(path);
      if (!m) return new Response('Not found', { status: 404 });
      const [, sid, rest] = m;
      const stub = env.DESK.get(env.DESK.idFromName(rest.startsWith('lab/') ? `${sid}~lab` : sid));
      const headers = new Headers(request.headers);
      headers.set('x-session', sid);
      return stub.fetch(new Request(`https://desk/${rest}${url.search}`, { method: request.method, headers, body: request.body }));
    }

    const res = await env.ASSETS.fetch(new Request(new URL(path, url.origin), request));
    const out = new Response(res.body, res);
    const loc = out.headers.get('Location');
    if (loc && loc.startsWith('/')) out.headers.set('Location', BASE + loc);
    out.headers.set('X-Robots-Tag', ROBOTS);
    if (/\.(html|json)$|\/$/.test(path)) out.headers.set('Cache-Control', 'no-cache');
    return out;
  },
};
